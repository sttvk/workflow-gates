// Sets a project up for the plugin. Two callers:
//   - init.mjs (owner only, own terminal): writes missing files, can turn the git hook on.
//   - setup-project.mjs (run by Claude for /workflow-gates:setup): detects the project's values,
//     writes the config, merges the plugin into .claude/settings.json. It never touches
//     core.hooksPath and refuses once a config exists (from then on the gate also blocks it).
// Never overwrites a project file except the git hook (only with updateGitHook) and
// .claude/settings.json (only merged, and only by setup-project).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  git, mainCheckout, realPath, recordsDir, resolveConfig, readJson, isCode, isTest, isGateFile, PLUGIN_ROOT, SCRIPTS_DIR,
} from "../../hooks/lib.mjs";

const TEMPLATES = path.join(PLUGIN_ROOT, "templates");
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const readTemplate = (name) => readFileSync(path.join(TEMPLATES, name), "utf8");

/** The main checkout `root` belongs to, or an error saying why setup can't run there. */
function checkRoot(root) {
  const main = mainCheckout(root);
  if (!main) throw new Error(`${root} is not inside a git repo. Run git init first.`);
  if (realPath(main) !== realPath(root)) throw new Error(`Run this in the main checkout (${main}), not a worktree or subfolder.`);
}

/**
 * Owner setup (init.mjs).
 * @param root  the project's main checkout
 * @param opts  { updateGitHook, setHooksPath }
 * @returns     log lines
 */
export function setupProject(root, { updateGitHook = false, setHooksPath = false } = {}) {
  checkRoot(root);
  const template = JSON.parse(readTemplate("workflow.json"));
  template.projectName = path.basename(root);
  const { log } = writeProjectFiles(root, {
    config: JSON.stringify(template, null, 2) + "\n",
    settings: { text: readTemplate("settings.json"), replace: false },
    updateGitHook,
  });

  // Turn the git hook on (a full path, so every worktree uses the main checkout's hook).
  if (setHooksPath) {
    git(["config", "core.hooksPath", path.join(root, ".githooks")], root);
    log.push(`✓ core.hooksPath = ${git(["config", "core.hooksPath"], root)}`);
  } else {
    log.push("- core.hooksPath not changed (add --set-hooks-path to turn the main-branch git hook on).");
  }
  return log;
}

/**
 * Setup from a Claude session (setup-project.mjs). Checks everything before writing anything.
 * @returns { log, written: repo-relative paths it wrote, detected }
 */
export function setupFromSession(root) {
  checkRoot(root);
  if (existsSync(path.join(root, ".claude", "workflow.json"))) {
    throw new Error("this project already has .claude/workflow.json. To change it, ask for a gate change; " +
      "to start over, the owner deletes it by hand first.");
  }
  const settingsFile = path.join(root, ".claude", "settings.json");
  const settings = mergeSettings(existsSync(settingsFile) ? readFileSync(settingsFile, "utf8") : null);
  const detected = detectProject(root);

  const config = JSON.parse(readTemplate("workflow.json"));
  config.projectName = path.basename(root);
  config.mainBranch = detected.mainBranch;
  config.testCommand = detected.testCommand;
  config.staticChecks = detected.staticChecks;
  config.structure.codeFolders = detected.codeFolders;
  config.structure.codeFiles = detected.codeFiles;

  const result = writeProjectFiles(root, {
    config: JSON.stringify(config, null, 2) + "\n",
    settings: { text: JSON.stringify(settings, null, 2) + "\n", replace: true },
  });
  return { ...result, detected };
}

/** Write the project files; returns log lines and the paths written. */
function writeProjectFiles(root, { config, settings, updateGitHook = false }) {
  const log = [];
  const written = [];
  const put = (rel, text) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    written.push(rel);
    log.push(`✓ wrote ${rel}`);
  };
  const write = (rel, text, what) => {
    if (existsSync(path.join(root, rel))) return log.push(`- ${rel} exists; left as it is${what ? ` (${what})` : ""}.`);
    put(rel, text);
  };

  // 1. The project's config.
  write(".claude/workflow.json", config);
  const cfg = resolveConfig(JSON.parse(readFileSync(path.join(root, ".claude", "workflow.json"), "utf8")), root); // throws if broken

  // 2. Settings: turn the plugin on and deny edits to the gate files.
  const settingsFile = path.join(root, ".claude", "settings.json");
  if (!settings.replace) {
    write(".claude/settings.json", settings.text, "merge enabledPlugins and permissions.deny from the plugin's templates/settings.json yourself");
  } else if (!existsSync(settingsFile) || readFileSync(settingsFile, "utf8") !== settings.text) {
    put(".claude/settings.json", settings.text);
  }

  // 3. The agents' rulebook for this project (the workflow rules come from the plugin at session start).
  write("CLAUDE.md", readTemplate("project-rules.md").replaceAll("{{project}}", cfg.projectName));

  // 4. The git hook that keeps unreviewed code off main. A copy in the project, so it doesn't
  //    depend on where (or which version of) the plugin is installed. Inert until core.hooksPath is set.
  for (const name of ["reference-transaction", "reference-transaction.mjs"]) {
    const rel = `.githooks/${name}`;
    if (existsSync(path.join(root, rel)) && !updateGitHook) {
      log.push(`- ${rel} exists; left as it is (use --update-git-hook to replace it).`);
      continue;
    }
    mkdirSync(path.join(root, ".githooks"), { recursive: true });
    copyFileSync(path.join(SCRIPTS_DIR, "git-hooks", name), path.join(root, rel));
    if (!name.endsWith(".mjs")) chmodSync(path.join(root, rel), 0o755);
    written.push(rel);
    log.push(`✓ wrote ${rel}`);
  }

  // 5. Proposed gate changes are never committed.
  const ignore = path.join(root, ".gitignore");
  const ignored = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  if (!ignored.split(/\r?\n/).includes(`${cfg.stagingDir}/`)) {
    writeFileSync(ignore, `${ignored}${ignored && !ignored.endsWith("\n") ? "\n" : ""}${cfg.stagingDir}/\n`);
    written.push(".gitignore");
    log.push(`✓ added ${cfg.stagingDir}/ to .gitignore`);
  }

  // 6. If main already exists, deleting and recreating it later also needs a review.
  if (git(["rev-parse", "-q", "--verify", `refs/heads/${cfg.mainBranch}`], root)) {
    const marker = path.join(recordsDir(root, cfg, "reviews"), "main-has-existed");
    mkdirSync(path.dirname(marker), { recursive: true });
    if (!existsSync(marker)) writeFileSync(marker, new Date().toISOString());
  }
  return { log, written };
}

// ---------- settings ----------

/**
 * `text` (the project's .claude/settings.json, or null) with the plugin turned on and the
 * template's deny list added. Everything else is kept. Throws on anything it can't merge safely.
 */
export function mergeSettings(text) {
  let settings = {};
  if (text != null) {
    try {
      settings = JSON.parse(text);
    } catch (err) {
      throw new Error(`.claude/settings.json is not valid JSON (${err.message}). Fix it, then run setup again.`);
    }
  }
  const bad = (what) => new Error(`.claude/settings.json: ${what}. Fix it, then run setup again.`);
  if (!isObj(settings)) throw bad("it must hold a JSON object");
  if (settings.enabledPlugins != null && !isObj(settings.enabledPlugins)) throw bad('"enabledPlugins" must be an object');
  if (settings.permissions != null && !isObj(settings.permissions)) throw bad('"permissions" must be an object');
  if (settings.permissions?.deny != null && !Array.isArray(settings.permissions.deny)) throw bad('"permissions.deny" must be a list');

  const template = JSON.parse(readTemplate("settings.json"));
  const deny = settings.permissions?.deny ?? [];
  return {
    ...settings,
    enabledPlugins: { ...settings.enabledPlugins, ...template.enabledPlugins },
    permissions: { ...settings.permissions, deny: [...deny, ...template.permissions.deny.filter((d) => !deny.includes(d))] },
  };
}

// ---------- detection ----------

/** The project's main branch, test command, static checks, and code folders from its tracked files. */
export function detectProject(root) {
  const has = (rel) => existsSync(path.join(root, rel));
  const read = (rel) => (has(rel) ? readFileSync(path.join(root, rel), "utf8") : "");
  const files = (git(["ls-files", "-z"], root) ?? "").split("\0").filter(Boolean);
  const pyproject = read("pyproject.toml");
  const pkg = readJson(path.join(root, "package.json"));
  const scripts = isObj(pkg?.scripts) ? pkg.scripts : {};
  const runner = has("bun.lockb") || has("bun.lock") ? "bun" : has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : "npm";

  // Main branch: origin's default, else the current branch, else main or master.
  const origin = git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"], root);
  const mainBranch = (origin?.startsWith("origin/") && origin.slice("origin/".length)) ||
    git(["symbolic-ref", "-q", "--short", "HEAD"], root) ||
    ["main", "master"].find((b) => git(["rev-parse", "-q", "--verify", `refs/heads/${b}`], root)) ||
    "main";

  // Test command.
  const testScript = typeof scripts.test === "string" && !scripts.test.includes("no test specified");
  const testCommand =
    testScript ? (runner === "bun" ? "bun run test" : `${runner} test`) :
    files.some((f) => /\.(sln|slnx|csproj|fsproj)$/i.test(f)) ? "dotnet test" :
    has("go.mod") ? "go test ./..." :
    has("Cargo.toml") ? "cargo test" :
    ["pytest.ini", "tox.ini", "conftest.py"].some(has) || /\[tool\.pytest/.test(pyproject) || /\[tool:pytest\]/.test(read("setup.cfg")) ||
      files.some((f) => /(^|\/)test_[^/]+\.py$|_test\.py$/.test(f)) ? "python -m pytest" :
    has("pom.xml") ? (has("mvnw") ? "./mvnw test" : "mvn test") :
    has("build.gradle") || has("build.gradle.kts") ? (has("gradlew") ? "./gradlew test" : "gradle test") :
    null;

  // Static checks: package.json's typecheck and lint (npm runs them itself; other package
  // managers get commands), go vet, ruff and mypy when configured.
  const present = ["typecheck", "lint"].filter((s) => typeof scripts[s] === "string");
  const staticChecks = {
    npmScripts: runner === "npm" ? present : [],
    commands: runner === "npm" ? [] : present.map((s) => ({ name: s, command: `${runner} run ${s}` })),
  };
  if (has("go.mod")) staticChecks.commands.push({ name: "go vet", command: "go vet ./..." });
  if (has("ruff.toml") || has(".ruff.toml") || /\[tool\.ruff/.test(pyproject)) staticChecks.commands.push({ name: "ruff", command: "ruff check ." });
  if (has("mypy.ini") || has(".mypy.ini") || /\[tool\.mypy/.test(pyproject) || /^\[mypy\]/m.test(read("setup.cfg"))) {
    staticChecks.commands.push({ name: "mypy", command: "python -m mypy ." });
  }

  // Code folders: the top-level folders holding tracked code (tests included), and the code
  // files at the top level. Nothing tracked yet: no folder rule.
  const cfg = resolveConfig(JSON.parse(readTemplate("workflow.json")), root);
  const code = files.filter((f) => isCode(f, cfg) && !isGateFile(f, cfg));
  const top = (f) => `${f.split("/")[0]}/`;
  const codeFiles = code.filter((f) => !f.includes("/")).sort();
  const nested = code.filter((f) => f.includes("/"));
  const codeFolders = [...new Set(nested.map(top))].sort();
  const testFolders = [...new Set(nested.filter((f) => isTest(f, cfg)).map(top))].sort();
  return { mainBranch, runner: pkg ? runner : null, testCommand, staticChecks, codeFolders, codeFiles, testFolders };
}
