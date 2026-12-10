// Checks with a fixed answer, run before any AI reviewer: spec sections, folder layout,
// import boundaries, and the project's own static check commands (typecheck, lint, ...).
// Rules come from the "structure" and "staticChecks" options in .claude/workflow.json.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { isCode, readJson } from "../../hooks/lib.mjs";

/**
 * @param root     worktree root
 * @param changed  repo-relative paths changed on the branch (vs main)
 * @param spec     repo-relative spec path
 * @param cfg      the project's config
 * @param sections the headings the spec needs (a small change's note has its own)
 * @returns        [{ name, ok, detail }]
 */
export function runStaticChecks(root, changed, spec, cfg, sections = cfg.structure.specSections) {
  const present = changed.filter((f) => existsSync(path.join(root, f))); // skip deletions
  const code = present.filter((f) => isCode(f, cfg));
  return [
    checkSpecSections(root, spec, sections),
    checkFolders(code, cfg.structure),
    checkImports(root, code, cfg.structure.importRules),
    ...cfg.staticChecks.npmScripts.map((s) => runNpmScript(root, s)),
    ...cfg.staticChecks.commands.map(({ name, command }) => runCommand(root, name, command)),
  ];
}

/** The spec has every required section, including Owner Decisions. */
export function checkSpecSections(root, spec, sections) {
  const file = path.join(root, spec);
  if (!existsSync(file)) return { name: "spec sections", ok: false, detail: `${spec} not found` };
  const headings = [...readFileSync(file, "utf8").matchAll(/^#{1,3}\s+(.+?)\s*$/gm)].map((m) => m[1].toLowerCase());
  const missing = sections.filter((s) => !headings.includes(s.toLowerCase()));
  return missing.length
    ? { name: "spec sections", ok: false, detail: `${spec} is missing: ${missing.join(", ")}` }
    : { name: "spec sections", ok: true, detail: "all sections present" };
}

/** Code files only live in the allowed folders (no rule when codeFolders is empty). */
function checkFolders(code, { codeFolders, codeFiles }) {
  if (!codeFolders.length) return { name: "folder structure", ok: true, detail: "no folder rule configured" };
  const stray = code.filter((f) => !codeFiles.includes(f) && !codeFolders.some((d) => f.startsWith(d)));
  return stray.length
    ? { name: "folder structure", ok: false, detail: `code outside the allowed folders: ${stray.join(", ")}` }
    : { name: "folder structure", ok: true, detail: code.length ? `${code.length} code file(s) in allowed folders` : "no code changed" };
}

/** No file imports something its folder's rule denies. */
function checkImports(root, code, importRules) {
  const IMPORT = /\bfrom\s+["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']|\brequire\s*\(\s*["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gm;
  const problems = [];
  for (const file of code) {
    const rule = importRules.find((r) => file.startsWith(r.from));
    if (!rule) continue;
    const source = readFileSync(path.join(root, file), "utf8");
    for (const m of source.matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4];
      // Relative imports become repo paths; package imports stay as written.
      const target = spec.startsWith(".")
        ? path.posix.normalize(path.posix.join(path.posix.dirname(file), spec))
        : spec;
      const denied = rule.deny.find((d) => target.startsWith(d));
      if (denied) problems.push(`${file} imports "${spec}" (${rule.from} may not use ${denied}: ${rule.why})`);
    }
  }
  return problems.length
    ? { name: "import boundaries", ok: false, detail: problems.join("; ") }
    : { name: "import boundaries", ok: true, detail: "no forbidden imports" };
}

/** Run an npm script if the project defines it; skip (pass) until it exists. */
function runNpmScript(root, script) {
  const scripts = readJson(path.join(root, "package.json"))?.scripts ?? {};
  if (!scripts[script]) return { name: script, ok: true, detail: `skipped: no "${script}" script in package.json yet` };
  return runCommand(root, script, `npm run ${script}`);
}

function runCommand(root, name, command) {
  const run = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", timeout: 600_000 });
  const tail = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().split("\n").slice(-15).join("\n");
  return run.status === 0
    ? { name, ok: true, detail: `${command} passed` }
    : { name, ok: false, detail: `${command} failed:\n${tail}` };
}
