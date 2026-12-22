// Tests for the workflow-gates plugin: hooks, git hook, review/merge/apply scripts and setup.
// They build throwaway repos in the system's temp folder and feed the hooks the JSON Claude Code
// would send them. No real Claude runs: the AI reviewers are replaced by a fake `claude` program
// on PATH (macOS/Linux only), and core.hooksPath is never set; the git hook is invoked directly.
//
//   node plugins/workflow-gates/tests/run.mjs [--keep]
//
// Prints one line per test and ends with "passed=N failed=M skipped=K"; exit 0 only with no failures.
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, linkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = realpathSync(path.join(here, ".."));
const MARKET = path.join(PLUGIN, "..", "..");
const TMP = realpathSync(mkdtempSync(path.join(os.tmpdir(), "workflow-gates-test-")));
process.on("exit", () => (process.argv.includes("--keep") ? console.log(`(kept ${TMP})`) : rmSync(TMP, { recursive: true, force: true })));
const win = process.platform === "win32";
const insideClaude = process.env.CLAUDECODE === "1";

// ---------- helpers ----------

let pass = 0, fail = 0, skip = 0;
const ok = (msg) => { pass++; console.log(`  ✓ ${msg}`); };
const bad = (msg) => { fail++; console.log(`  ✗ ${msg}`); };
const skipped = (msg) => { skip++; console.log(`  - skipped: ${msg}`); };
const check = (cond, name, detail = "") => (cond ? ok(name) : bad(`${name}${detail ? ` (${detail})` : ""}`));
const section = (title) => console.log(`## ${title}`);
const p = (...parts) => path.join(...parts);
const write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };

// No Claude or reviewer variables from the session running the tests; a fixed git identity and
// no personal or system git config (so no hooks path or signing from the machine leaks in).
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|WORKFLOW_)/i.test(k)));
write(p(TMP, "gitconfig"), "");
Object.assign(ENV, {
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: p(TMP, "gitconfig"),
});
// Child processes of this script (the hooks) get the same clean environment.
for (const k of Object.keys(process.env)) if (!(k in ENV)) delete process.env[k];
Object.assign(process.env, ENV);

const git = (cwd, ...args) => {
  const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
};
const node = (cwd, args, env = {}, input) =>
  spawnSync(process.execPath, args, { cwd, env: { ...ENV, ...env }, encoding: "utf8", input });

/** Run one of the plugin's hooks through run.mjs, as hooks.json does. */
function runHook(name, input, { project, env = {}, plugin = PLUGIN } = {}) {
  return spawnSync(process.execPath, [p(plugin, "hooks", "run.mjs"), name], {
    input: JSON.stringify(input), encoding: "utf8", env: { ...ENV, CLAUDE_PROJECT_DIR: project, ...env },
  });
}
let R; // the fixture's main checkout
function gate(input, env = {}, project = R) {
  const r = runHook("pre-tool-gate", input, { project, env });
  return { got: r.status === 2 ? "blocked" : r.status === 0 ? "allowed" : `exit ${r.status}`, out: `${r.stderr}${r.stdout}`.trim() };
}
function expect(want, name, input, env, project) {
  const { got, out } = gate(input, env, project);
  check(got === want, `${want}: ${name}`, `got ${got}: ${out.slice(0, 300)}`);
}
const bash = (command, cwd = R) => ({ tool_name: "Bash", tool_input: { command }, cwd });
const edit = (file, cwd = R) => ({ tool_name: "Write", tool_input: { file_path: file, content: "x" }, cwd });
const agent = (tool_input) => ({ tool_name: "Agent", tool_input, cwd: R });
const owner = (prompt, env = {}, project = R) => runHook("owner-commands", { prompt, cwd: project }, { project, env }).stdout;
const script = (name) => p(PLUGIN, "scripts", `${name}.mjs`);
const q = (s) => `"${s}"`;

// ---------- A. files ----------

section("A. plugin files");
const jsonFiles = [];
const walk = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    if (e.isDirectory()) walk(p(d, e.name));
    else if (e.name.endsWith(".json")) jsonFiles.push(p(d, e.name));
  }
};
walk(MARKET);
const badJson = jsonFiles.filter((f) => { try { JSON.parse(readFileSync(f, "utf8")); return false; } catch { return true; } });
check(jsonFiles.length >= 6 && badJson.length === 0, `all ${jsonFiles.length} JSON files parse`, badJson.join(", "));
const lib = await import(p(PLUGIN, "hooks", "lib.mjs"));
const template = JSON.parse(readFileSync(p(PLUGIN, "templates", "workflow.json"), "utf8"));
check(Object.keys(lib.DEFAULTS).every((k) => k in template && `_${k}` in template), "template shows every option with a comment");
check(!!lib.resolveConfig(template, TMP), "template loads as a config");
const ex = lib.resolveConfig(JSON.parse(readFileSync(p(PLUGIN, "examples", "web-app", "workflow.json"), "utf8")), p(TMP, "web-app"));
check(lib.isCode("src/web/a.tsx", ex) && !lib.isCode("src/a.py", ex) && lib.isGuarded("scripts/a.sh", ex), "example: .tsx is code, .py is not, .sh is guarded");
check(lib.isGuarded("package.json", ex) && lib.isGuarded("tsconfig.json", ex) && !lib.isGuarded("README.md", ex), "example: config files guarded, docs not");
check(lib.isTest("tests/a.test.ts", ex) && lib.isTest("src/web/a.spec.tsx", ex) && !lib.isTest("src/web/a.ts", ex), "example: test detection");
check(lib.isGateFile("scripts/deploy/up.sh", ex) && lib.isGateFile(".claude/workflow.json", ex) && !lib.isGateFile("scripts/build.mjs", ex), "example: gate files");
check(ex.structure.importRules.length === 2 && ex.stopTestCommand === "npm run test:unit" && ex.review.reviewers.length === lib.DEFAULTS.review.reviewers.length,
  "example: import rules, stop test command, default reviewers");
// Nothing personal or machine-specific is published: home folders and email addresses. Add your
// own words (product or client names) with LEAK_CHECK_WORDS="word1,word2".
const leakWords = (process.env.LEAK_CHECK_WORDS ?? "").split(",").map((w) => w.trim()).filter(Boolean);
const leakRes = [
  /[\\/](Users|home)[\\/][\w.-]+[\\/]/,
  /(?<!noreply)@(?!example\.)[\w-]+\.(com|net|org|io|dev|co)\b/i,
  ...leakWords.map((w) => new RegExp(lib.escapeRe(w), "i")),
];
const leak = [];
const scan = (d) => {
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const f = p(d, e.name);
    if (e.isDirectory()) { if (![".git", "node_modules"].includes(e.name)) scan(f); }
    else if (leakRes.some((re) => re.test(readFileSync(f, "utf8")))) leak.push(path.relative(MARKET, f));
  }
};
scan(MARKET);
check(leak.length === 0, `no home folders, email addresses${leakWords.length ? " or listed words" : ""} in the published files`, leak.join(", "));
const hooksJson = JSON.parse(readFileSync(p(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks;
check(["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop", "SubagentStop"].every((e) => hooksJson[e]), "hooks.json covers every event");
for (const a of ["planner", "implementer", "operator", "gate-engineer"]) {
  const text = readFileSync(p(PLUGIN, "agents", `${a}.md`), "utf8");
  check(text.includes(`name: ${a}`) && text.includes(`model: ${lib.DEFAULTS.agents[a]}`), `agent ${a} pinned to ${lib.DEFAULTS.agents[a]}`);
}

// ---------- B. fixture: a project set up by init ----------

section("B. project setup (init)");
const W = p(TMP, "wt");
R = p(TMP, "repo");
mkdirSync(W, { recursive: true });
mkdirSync(R, { recursive: true });
git(R, "init", "-q", "-b", "main");
git(R, "config", "commit.gpgsign", "false");
const { setupProject } = await import(p(PLUGIN, "scripts", "lib", "setup.mjs"));
const setupLog = setupProject(R);
check(["CLAUDE.md", ".claude/workflow.json", ".claude/settings.json", ".githooks/reference-transaction", ".githooks/reference-transaction.mjs"].every((f) => existsSync(p(R, f))), "init writes config, settings, rules and git hook", setupLog.join(" | "));
check(readFileSync(p(R, ".githooks", "reference-transaction.mjs"), "utf8") === readFileSync(p(PLUGIN, "scripts", "git-hooks", "reference-transaction.mjs"), "utf8"), "git hook copied exactly");
check(readFileSync(p(R, ".gitignore"), "utf8").includes("gate-staging/"), "staging folder git-ignored");
check(git(R, "config", "core.hooksPath") === null, "core.hooksPath left alone without --set-hooks-path");
check(setupProject(R).some((l) => l.includes("exists; left as it is")), "init never overwrites existing files");
const cfgFile = p(R, ".claude", "workflow.json");
const fixtureCfg = JSON.parse(readFileSync(cfgFile, "utf8"));
// No background dashboard for the main fixture; section O tests it on its own repo.
Object.assign(fixtureCfg, { protectedPaths: [p(TMP, "plugin-src")], testCommand: "node run-tests.cjs", projectDocs: ["PRD.md"], dashboard: { autoStart: false } });
writeFileSync(cfgFile, JSON.stringify(fixtureCfg, null, 2));
// A test runner that needs nothing installed: a test fails when its file contains FAIL.
write(p(R, "package.json"), JSON.stringify({ name: "demo", private: true }));
write(p(R, "run-tests.cjs"), [
  'const fs = require("fs"), path = require("path");',
  "const walk = (d) => fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]) : [];",
  'const failed = walk("tests").filter((f) => /\\.test\\.ts$/.test(f) && fs.readFileSync(f, "utf8").includes("FAIL"));',
  'console.log(failed.length ? "FAILING: " + failed.join(", ") : "all tests pass"); process.exit(failed.length ? 1 : 0);',
].join("\n"));
write(p(R, "PRD.md"), "# Demo\n");
git(R, "add", "-A");
git(R, "commit", "-qm", "init");
const CD = git(R, "rev-parse", "--path-format=absolute", "--git-common-dir");
const fakeReceipt = (name, record) => write(p(CD, "workflow-reviews", name, "receipt.json"), JSON.stringify(record));

// ---------- C. projects that haven't opted in, broken config, crashes ----------

section("C. no config: the plugin stays out of the way");
const N = p(TMP, "plain");
mkdirSync(N);
git(N, "init", "-q", "-b", "main");
expect("allowed", "code edit on main", edit(p(N, "src", "a.ts"), N), {}, N);
expect("allowed", "rm -rf .claude", bash("rm -rf .claude", N), {}, N);
expect("allowed", "general-purpose agent", { tool_name: "Agent", tool_input: { subagent_type: "general-purpose" }, cwd: N }, {}, N);
check(owner("approve feat/x", {}, N) === "", "approve is an ordinary message");
write(p(N, "package.json"), JSON.stringify({ scripts: { test: "node -e process.exit(1)" } }));
write(p(N, "a.ts"), "x");
check(runHook("stop-tests", { cwd: N }, { project: N }).status === 0, "stop allowed even with failing tests");
const nInfo = JSON.parse(runHook("session-rules", { cwd: N }, { project: N }).stdout);
check(/not active/.test(nInfo.systemMessage) && !nInfo.hookSpecificOutput, "session start: one-line notice only");

section("C. broken config fails closed");
const M = p(TMP, "broken");
mkdirSync(M);
git(M, "init", "-q", "-b", "main");
write(p(M, ".claude", "workflow.json"), "{ not json");
expect("blocked", "malformed workflow.json blocks edits", edit(p(M, "README.md"), M), {}, M);
write(p(M, ".claude", "workflow.json"), JSON.stringify({ mainBrnch: "main" }));
expect("blocked", "unknown option blocks (typo can't silently drop a setting)", bash("ls", M), {}, M);
write(p(M, ".claude", "workflow.json"), JSON.stringify({ tests: { patterns: ["("] } }));
expect("blocked", "bad regex blocks", edit(p(M, "a.ts"), M), {}, M);
check(/broken/.test(JSON.parse(runHook("session-rules", { cwd: M }, { project: M }).stdout).systemMessage), "session start warns about the broken config");
const BROKEN = p(TMP, "broken-plugin");
cpSync(PLUGIN, BROKEN, { recursive: true, filter: (s) => !s.includes(`${path.sep}tests`) });
writeFileSync(p(BROKEN, "hooks", "lib.mjs"), "export const = ;");
check(runHook("pre-tool-gate", edit(p(R, "README.md")), { project: R, plugin: BROKEN }).status === 2, "crashing hook blocks in an opted-in project");
check(runHook("stop-tests", { cwd: R }, { project: R, plugin: BROKEN }).status === 2, "crashing stop hook blocks in an opted-in project");
check(runHook("pre-tool-gate", edit(p(N, "README.md")), { project: N, plugin: BROKEN }).status === 0, "crashing hook stays out of projects without config");
check(runHook("owner-commands", { prompt: "approve x" }, { project: R, plugin: BROKEN }).status === 0, "crashing approval hook never blocks the owner's message");

// ---------- D. session rules ----------

section("D. session rules");
const sr = JSON.parse(runHook("session-rules", { cwd: R }, { project: R }).stdout);
const ctx = sr.hookSpecificOutput?.additionalContext ?? "";
check(ctx.includes("You are the orchestrator") && !/\{\{[\w.-]+\}\}/.test(ctx), "rules injected with every placeholder filled");
check(ctx.includes(q(script("review-worktree"))) && ctx.includes("../repo-worktrees") && ctx.includes("`PRD.md`"), "rules name the plugin's scripts, worktrees folder and docs");
check(ctx.includes("`workflow-gates:implementer` | sonnet"), "rules show agent models from config");
check(/^workflow-gates: git hook off \(optional\)/.test(sr.systemMessage ?? "") && (sr.systemMessage ?? "").length < 400, "a short warning when the main-branch git hook is off", sr.systemMessage);

// ---------- E. plan gate, approvals, tickets, test-first ----------

section("E. plan gate and owner commands");
expect("blocked", "code edit on main", edit(p(R, "src", "a.ts")));
expect("allowed", "docs edit on main", edit(p(R, "docs", "notes.md")));
const F = p(W, "feat-engine");
git(R, "worktree", "add", "-q", "-b", "feat/engine", F);
const SPEC = "# Engine\n## Problem Statement\nx\n## Solution\nx\n## User Stories\nx\n## Implementation Decisions\nx\n" +
  "## Testing Decisions\nx\n## Out of Scope\nx\n## Owner Decisions\n- D1: default 9-5 (owner chose A)\n";
write(p(F, "specs", "feat", "engine.md"), SPEC);
expect("blocked", "code edit without approval", edit(p(F, "src", "a.ts"), F));
const BLOB = git(F, "hash-object", "specs/feat/engine.md");
check(owner("approve feat/engine").includes("Not approved"), "approve refused before the spec review");
fakeReceipt(`spec-${BLOB}`, { kind: "spec", feature: "feat/engine", blob: BLOB, passed: false, blocking: 0, decisions: 2, at: "2026-11-12T10:00:00Z" });
check(owner("approve feat/engine").includes("2 open decision"), "approve refused with open decisions");
fakeReceipt(`spec-${BLOB}`, { kind: "spec", feature: "feat/engine", blob: BLOB, passed: true, blocking: 0, decisions: 0, at: "2026-11-12T11:00:00Z", ownerDecisions: "- D1: default 9-5 (owner chose A)" });
for (const [env, what] of [[{ CLAUDE_CODE_ENTRYPOINT: "sdk-cli" }, "headless"], [{ WORKFLOW_REVIEWER: "1" }, "reviewer"], [{ CLAUDE_CODE_SESSION_ATTENDED: "0" }, "unattended"]]) {
  check(owner("approve feat/engine", env).includes("Ignored") && !existsSync(p(CD, "workflow-approvals", `${BLOB}.json`)), `approve from a ${what} session ignored`);
}
let o = owner("Approve feat/engine");
check(o.includes("Approved feat/engine") && o.includes("D1"), "approve recorded, decisions shown", o);
check(existsSync(p(CD, "workflow-approvals", `${BLOB}.json`)), "approval stored in .git/workflow-approvals");
expect("blocked", "code on the feature branch itself", edit(p(F, "src", "a.ts"), F));
write(p(F, "specs", "feat", "engine", "tickets", "01-core.md"), "# 01 core\nBlocked by: none\n");
git(F, "add", "-A");
git(F, "commit", "-qm", "spec and tickets");
const TICKETS = git(F, "rev-parse", "HEAD:specs/feat/engine/tickets");
const T = p(W, "feat-engine--01");
git(R, "worktree", "add", "-q", "-b", "feat/engine--01", T, "feat/engine");
expect("blocked", "ticket branch before the tickets review", edit(p(T, "src", "a.ts"), T));
fakeReceipt(`tickets-${TICKETS}`, { kind: "tickets", passed: true, specBlob: BLOB });
expect("blocked", "test-first: code before any test", edit(p(T, "src", "a.ts"), T));
expect("allowed", "test-first: config needs no test first (tests still must pass to merge)", edit(p(T, "package.json"), T));
expect("allowed", "test file on the ticket branch", edit(p(T, "tests", "a.test.ts"), T));
write(p(T, "tests", "a.test.ts"), "ok");
expect("allowed", "code once a test changed", edit(p(T, "src", "a.ts"), T));
const T2 = p(W, "feat-engine--02");
git(R, "worktree", "add", "-q", "-b", "feat/engine--02", T2, "feat/engine");
write(p(T2, "tests", "b.test.ts"), "ok");
expect("blocked", "ticket with no ticket file", edit(p(T2, "src", "b.ts"), T2));
write(p(T, "specs", "feat", "engine.md"), SPEC + "- D2: sneaked in\n");
expect("blocked", "editing the spec voids the approval", edit(p(T, "src", "a.ts"), T));
write(p(T, "specs", "feat", "engine.md"), SPEC);
check(owner("revoke feat/engine").includes("Revoked 1"), "revoke recorded");
expect("blocked", "code after revoke", edit(p(T, "src", "a.ts"), T));
check(owner("approve feat/engine").includes("Approved"), "approve again");
expect("allowed", "code after approving again", edit(p(T, "src", "a.ts"), T));
write(p(F, "specs", "feat", "engine.md"), SPEC + "- D3: only in the feature worktree\n");
check(owner("approve feat/engine").includes("differs between the worktrees"), "approve refused when worktrees disagree");
write(p(F, "specs", "feat", "engine.md"), SPEC);

// ---------- F. self-protection, bypasses, scripts, agents, messages ----------

section("F. gate files and the plugin are protected");
for (const [file, what] of [
  [p(R, ".claude", "workflow.json"), "the project's workflow.json"],
  [p(T, ".claude", "workflow.json"), "a worktree's workflow.json"],
  [p(R, ".CLAUDE", "Workflow.json"), "workflow.json, other capitals"],
  [p(R, ".claude", "settings.json"), ".claude/settings.json"],
  [p(R, "CLAUDE.md"), "CLAUDE.md"],
  [p(R, "docs", "deep", "CLAUDE.md"), "a nested CLAUDE.md"],
  [p(R, "docs", "WORKFLOW.md"), "the rules doc"],
  [p(R, ".mcp.json"), ".mcp.json"],
  [p(R, ".githooks", "reference-transaction.mjs"), "the git hook"],
  [p(R, ".github", "workflows", "ci.yml"), ".github/"],
  [p(CD, "workflow-approvals", "x.json"), "an approval record"],
  [p(R, "old.approved"), "*.approved"],
  [p(PLUGIN, "hooks", "lib.mjs"), "the plugin's own files"],
  [p(TMP, "plugin-src", "hooks", "x.mjs"), "a protectedPaths folder"],
  [p(os.homedir(), ".claude", "plugins", "cache", "x.mjs"), "~/.claude/plugins (installed plugins)"],
  [p(os.homedir(), ".claude", "settings.json"), "~/.claude/settings.json"],
]) expect("blocked", `Write ${what}`, edit(file));
expect("allowed", "Write a proposal into gate-staging/", edit(p(R, "gate-staging", ".claude", "workflow.json")));
expect("allowed", "Write an ordinary file outside any repo", edit(p(TMP, "notes", "x.txt")));
for (const [cmd, what] of [
  ["rm .claude/workflow.json", "rm workflow.json"],
  ["echo '{}' > .claude/workflow.json", "overwrite workflow.json"],
  ["sed -i.bak s/a/b/ CLAUDE.md", "sed CLAUDE.md"],
  ["rm -rf docs", "deleting a folder that holds the rules doc"],
  ["cp x gate-staging/a", "shell into gate-staging/"],
  [`sed -i.bak s/a/b/ ${q(p(PLUGIN, "hooks", "lib.mjs"))}`, "editing the plugin by shell"],
  [`node ${q(script("init"))}`, "running the plugin's init"],
  [`rm -rf ${q(p(TMP, "plugin-src"))}`, "deleting a protectedPaths folder"],
  ["rm ~/.claude/settings.json", "personal settings"],
  ["git -C .claude/../ checkout -- .claude", "git checkout of .claude"],
]) expect("blocked", what, bash(cmd));
for (const [cmd, what] of [
  ["cat .claude/workflow.json", "reading workflow.json"],
  [`cat ${q(p(PLUGIN, "hooks", "lib.mjs"))}`, "reading the plugin"],
  ["git status", "git status"],
  ["node run-tests.cjs", "running the tests"],
  ["ls ~/.claude/projects", "other ~/.claude folders"],
]) expect("allowed", what, bash(cmd));
expect("allowed", "tests in a worktree", bash(`cd ${q(T)} && node run-tests.cjs`, R));

section("F. ways around the review gate");
for (const [cmd, what] of [
  ["git config core.hooksPath /dev/null", "core.hooksPath"],
  ["git -c core.hookspath=x commit -m y", "core.hooksPath, any case"],
  ["git update-ref refs/heads/main HEAD", "update-ref"],
  ["WORKFLOW_REVIEWER=1 node run-tests.cjs", "the reviewer variable"],
  ["export WORKFLOW_REVIEW_BYPASS=1", "the bypass variable"],
  ["git merge feat/engine--01", "git merge"],
  ["ls .git/workflow-approvals", "the approval records"],
  ["cat $(git rev-parse --git-common-dir)/workflow-reviews/x", "the review records"],
  ["claude -p hello", "starting Claude"],
  ["npx claude-code", "starting Claude through npx"],
  [`node ${q(script("apply-gates"))}`, "apply-gates"],
  ["node x/apply-ga''tes.mjs", "apply-gates with quoting tricks"],
  [`node ${q(p(TMP, "copy", "review-worktree.mjs"))} .`, "a copy of the review script"],
  [`node ${q(script("review-worktree"))} ${q(T)}; rm -rf x`, "the review script with a second command"],
]) expect("blocked", what, bash(cmd));
expect("allowed", "commit message naming Claude", bash('git commit -m "Fix it\n\nCo-Authored-By: Claude <noreply@anthropic.com>"'));
expect("allowed", "commit message naming CLAUDE.md", bash('git add a.ts && git commit -m "explain CLAUDE.md rules"'));

section("F. only the installed plugin's scripts run");
for (const s of ["review-worktree", "review-plan", "review-gates", "merge"]) {
  expect("allowed", `${s} from the plugin`, bash(`node ${q(script(s))} ${q(T)}`));
}
expect("allowed", "review-plan with a kind", bash(`node ${q(script("review-plan"))} spec ${q(F)}`, F));
const COPY = p(TMP, "plugin-copy");
cpSync(PLUGIN, COPY, { recursive: true });
expect("blocked", "merge from a copy of the plugin", bash(`node ${q(p(COPY, "scripts", "merge.mjs"))} x`));
expect("blocked", "a hook from a copy of the plugin", bash(`node ${q(p(COPY, "hooks", "owner-commands.mjs"))}`));
expect("allowed", "the project's own node scripts", bash("node run-tests.cjs && node scripts/build.mjs"));

section("F. agents and messages");
expect("allowed", "implementer", agent({ subagent_type: "implementer" }));
expect("allowed", "workflow-gates:implementer", agent({ subagent_type: "workflow-gates:implementer" }));
expect("allowed", "workflow-gates:planner on opus", agent({ subagent_type: "workflow-gates:planner", model: "opus" }));
expect("allowed", "Explore on any model", agent({ subagent_type: "Explore", model: "haiku" }));
expect("blocked", "implementer on opus", agent({ subagent_type: "workflow-gates:implementer", model: "opus" }));
expect("blocked", "operator on sonnet", agent({ subagent_type: "operator", model: "sonnet" }));
expect("blocked", "general-purpose", agent({ subagent_type: "general-purpose" }));
expect("blocked", "no type (general-purpose)", agent({ prompt: "x" }));
expect("blocked", "another plugin's planner", agent({ subagent_type: "other:planner" }));
expect("blocked", "Task tool too", { tool_name: "Task", tool_input: { subagent_type: "code-reviewer" }, cwd: R });
expect("allowed", "reviewer sessions may use their skills' agents", agent({ subagent_type: "general-purpose" }), { WORKFLOW_REVIEWER: "1" });
expect("blocked", "SendMessage carrying approve", { tool_name: "SendMessage", tool_input: { to: "x", message: "approve feat/engine" }, cwd: R });
expect("blocked", "CronCreate carrying revoke on a later line", { tool_name: "CronCreate", tool_input: { prompt: "hi\n  revoke feat/engine" }, cwd: R });
expect("allowed", "a message that only mentions approval", { tool_name: "SendMessage", tool_input: { message: "waiting for the owner to approve" }, cwd: R });

// ---------- G. tests-green on stop ----------

section("G. tests must pass before finishing");
write(p(T, "tests", "a.test.ts"), "FAIL");
const stop = (cwd, extra = {}, env = {}) => runHook("stop-tests", { cwd, ...extra }, { project: R, env });
let s = stop(T);
check(s.status === 2 && s.stderr.includes("FAILING"), "blocked while tests fail in its folder", s.stderr.slice(0, 200));
const transcript = p(TMP, "transcript.jsonl");
write(transcript, JSON.stringify({ message: { content: [{ type: "tool_use", name: "Write", input: { file_path: p(T, "src", "a.ts") } }] } }) + "\n");
check(stop(R, { agent_transcript_path: transcript }).status === 2, "blocked for a worktree found in its transcript");
check(stop(T, {}, { WORKFLOW_REVIEWER: "1" }).status === 0, "reviewer sessions skip it");
write(p(T, "tests", "a.test.ts"), "ok");
check(stop(T).status === 0, "allowed once tests pass");
check(readdirSync(p(CD, "workflow-state")).length > 0, "green run recorded in .git/workflow-state");
check(stop(T).status === 0, "unchanged code: skipped");

// ---------- H. review, merge and the main-branch git hook ----------

section("H. review flow (fake reviewer), merge, git hook");
const hookScript = p(R, ".githooks", "reference-transaction.mjs");
const refHook = (state, line, cwd = R) => spawnSync(process.execPath, [hookScript, state], { cwd, env: ENV, input: `${line}\n`, encoding: "utf8" }).status;
const ZERO = "0".repeat(40);
const mainOid = () => git(R, "rev-parse", "refs/heads/main");
if (win) {
  skipped("review scripts with a fake reviewer (needs a POSIX shell)");
} else {
  const BIN = p(TMP, "fakebin");
  write(p(BIN, "claude"), [
    `#!${process.execPath}`,
    'if (process.argv.includes("--help")) { console.log("  --session-id <uuid>  --name <name>"); process.exit(0); }',
    `require("fs").appendFileSync(${JSON.stringify(p(TMP, "claude-calls.jsonl"))}, JSON.stringify({ argv: process.argv.slice(2), reviewer: process.env.WORKFLOW_REVIEWER_NAME }) + "\\n");`,
    'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {',
    '  if (process.env.WORKFLOW_REVIEWER !== "1" || !process.argv.includes("--model")) { console.log("not a reviewer run"); process.exit(3); }',
    '  const fs = require("fs");',
    '  const bad = s.includes("BLOCK-IF-BAD") && fs.existsSync("src") && fs.readdirSync("src").some((f) => fs.readFileSync("src/" + f, "utf8").includes("BAD"));',
    // "SPECFILE=<path> IF=<word>": block when the text of <path> given in the prompt holds the word.
    '  const sf = s.match(/SPECFILE=(\\S+) IF=(\\w+)/);',
    '  const fence = sf && s.split("----- BEGIN " + sf[1] + " -----")[1]?.split("----- END " + sf[1] + " -----")[0];',
    '  if (sf && fence === undefined) { console.log("the prompt does not hold the text of " + sf[1]); return; }',
    '  const specBad = !!fence && fence.includes(sf[2]);',
    `  fs.appendFileSync(${JSON.stringify(p(TMP, "claude-prompts.jsonl"))}, JSON.stringify({ reviewer: process.env.WORKFLOW_REVIEWER_NAME, prompt: s }) + "\\n");`,
    // "APPENDTO=<path>": edit that file mid-review (a spec swapped while reviewers read it).
    '  const ap = s.match(/APPENDTO=(\\S+)/); if (ap) fs.appendFileSync(ap[1], "swapped\\n");',
    '  if (s.includes("weakens=")) console.log("Summary.\\nVERDICT: weakens=" + (s.includes("WEAKEN-ME") ? 1 : 0));',
    '  else console.log("## What the customer gets\\nok\\nVERDICT: blocking=" + (s.includes("BLOCK-ME") || bad || specBad ? 1 : 0) + " owner_decisions=0");',
    "});",
  ].join("\n"));
  chmodSync(p(BIN, "claude"), 0o755);
  const RENV = { PATH: `${BIN}${path.delimiter}${ENV.PATH}` };
  const run = (cwd, name, ...args) => node(cwd, [script(name), ...args], RENV);

  const FA = p(W, "feat-api");
  git(R, "worktree", "add", "-q", "-b", "feat/api", FA);
  write(p(FA, "specs", "feat", "api.md"), SPEC.replace("Engine", "Api"));
  let r = run(R, "review-plan", "spec", FA);
  check(r.status === 0 && r.stdout.includes("approve feat/api"), "spec review passes", r.stderr + r.stdout.slice(-300));
  check(owner("approve feat/api").includes("Approved feat/api"), "owner approves the reviewed spec");
  write(p(FA, "specs", "feat", "api", "tickets", "01-route.md"), "# 01\nBlocked by: none\n");
  check(run(R, "review-plan", "tickets", FA).status === 1, "tickets review refuses uncommitted tickets");
  git(FA, "add", "-A");
  git(FA, "commit", "-qm", "plan");
  r = run(R, "review-plan", "tickets", FA);
  check(r.status === 0, "tickets review passes", r.stderr + r.stdout.slice(-300));
  {
    // The tickets receipt names the spec version it was checked against; code gates need the approved one.
    const cfgT = lib.loadConfig(R);
    const calls = () => readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").filter(Boolean);
    const tFile = lib.planReceipt(R, cfgT, "tickets", git(FA, "rev-parse", "HEAD:specs/feat/api/tickets"));
    const tRec = lib.readJson(tFile);
    check(tRec?.specBlob === git(FA, "hash-object", p(FA, "specs", "feat", "api.md")), "the tickets receipt names the spec it was checked against");
    const callT = calls().length;
    check(run(R, "review-plan", "tickets", FA).status === 0 && calls().length === callT, "the same tickets and spec: the passed review is reused");
    writeFileSync(tFile, JSON.stringify({ ...tRec, specBlob: "0".repeat(40) }));
    const stale = lib.planChecks(FA, "feat/api--01", cfgT, { committed: false, code: true }).find((c) => c.name === "tickets review");
    check(stale && !stale.ok && /older version/.test(stale.detail), "tickets reviewed against another spec version don't count", JSON.stringify(stale));
    check(run(R, "review-plan", "tickets", FA).status === 0 && calls().length > callT && lib.readJson(tFile)?.specBlob === tRec.specBlob,
      "so the tickets review runs again for the approved spec");
  }
  const TA = p(W, "feat-api--01");
  git(R, "worktree", "add", "-q", "-b", "feat/api--01", TA, "feat/api");
  expect("allowed", "ticket worktree: test", edit(p(TA, "tests", "api.test.ts"), TA));
  write(p(TA, "tests", "api.test.ts"), "ok");
  write(p(TA, "src", "api.ts"), "export const x = 1;\n");
  r = run(R, "review-worktree", TA);
  check(r.status === 1 && r.stderr.includes("Commit all changes"), "code review refuses uncommitted work");
  git(TA, "add", "-A");
  git(TA, "commit", "-qm", "api");
  check(run(R, "merge", "feat/api--01").status === 1, "merge refuses without a passing review");
  check(refHook("prepared", `${mainOid()} ${git(TA, "rev-parse", "HEAD")} refs/heads/main`) === 1, "git hook refuses unreviewed code on main");
  r = run(R, "review-worktree", TA);
  check(r.status === 0 && r.stdout.includes("PASSED"), "code review passes (tests, plan, static checks, reviewers)", r.stdout.slice(-600));
  check(refHook("prepared", `${mainOid()} ${git(TA, "rev-parse", "HEAD")} refs/heads/main`) === 0, "git hook accepts reviewed code");
  r = run(R, "merge", "feat/api--01");
  check(r.status === 0 && mainOid() === git(TA, "rev-parse", "HEAD"), "merge fast-forwards main", r.stderr);

  // A branch that changes a gate file never passes.
  const TB = p(W, "feat-api--02");
  write(p(FA, "specs", "feat", "api", "tickets", "02-more.md"), "# 02\nBlocked by: 01\n");
  git(FA, "add", "-A");
  git(FA, "commit", "-qm", "ticket 2");
  git(FA, "rebase", "-q", "main");
  check(run(R, "review-plan", "tickets", FA).status === 0, "tickets review passes again");
  {
    // The tickets reviewer gets every committed ticket's text, and the approved spec's, in its prompt.
    const prompts = readFileSync(p(TMP, "claude-prompts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const tp = prompts.filter((x) => x.reviewer === "tickets").at(-1)?.prompt ?? "";
    check(/----- BEGIN specs\/feat\/api\/tickets\/01-route\.md -----\n# 01\n/.test(tp) && tp.includes("----- BEGIN specs/feat/api/tickets/02-more.md -----") &&
      tp.includes("----- BEGIN specs/feat/api.md -----"), "the tickets reviewer is given each ticket and the spec word for word", tp.slice(0, 300));
    // Only plain NN-slug.md files directly in the tickets folder: anything else fails before any reviewer.
    const oddEntry = (mode, name, what) => {
      const oid = mode === "160000" ? git(FA, "rev-parse", "HEAD")
        : spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: FA, env: ENV, input: "# 03\nBlocked by: none\n", encoding: "utf8" }).stdout.trim();
      git(FA, "update-index", "--add", "--cacheinfo", `${mode},${oid},specs/feat/api/tickets/${name}`);
      git(FA, "update-index", "--skip-worktree", `specs/feat/api/tickets/${name}`); // keeps git status clean
      git(FA, "commit", "-qm", what);
      const before = readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").length;
      const res = run(R, "review-plan", "tickets", FA);
      check(res.status === 1 && /may hold only plain files named NN-slug\.md/.test(res.stdout) && readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").length === before,
        `a ${what} in the tickets fails before any reviewer`, res.stderr + res.stdout.slice(-200));
      git(FA, "update-index", "--no-skip-worktree", `specs/feat/api/tickets/${name}`);
      git(FA, "reset", "-q", "--hard", "HEAD~1");
    };
    oddEntry("160000", "03-sub.md", "submodule");
    oddEntry("120000", "03-link.md", "symlink");
    oddEntry("100644", "nested/03-x.md", "subfolder");
  }
  git(R, "worktree", "add", "-q", "-b", "feat/api--02", TB, "feat/api");
  write(p(TB, "tests", "b.test.ts"), "ok");
  write(p(TB, ".claude", "workflow.json"), "{}");
  git(TB, "add", "-A");
  git(TB, "commit", "-qm", "sneak");
  r = run(R, "review-worktree", TB);
  check(r.status === 1 && r.stdout.includes("✗ gate files"), "code review fails a branch that changes gate files");

  section("I. gate changes");
  const staged = p(R, "gate-staging", ".claude", "workflow.json");
  write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["PRD.md", "DESIGN.md"] }, null, 2));
  const { applyGates } = await import(p(PLUGIN, "scripts", "lib", "gates.mjs"));
  const cfgR = lib.loadConfig(R);
  const stagingR = p(R, "gate-staging");
  let err = "";
  try { applyGates(R, cfgR, stagingR); } catch (e) { err = e.message; }
  check(/haven't been reviewed/.test(err), "apply refuses an unreviewed change");
  r = run(R, "review-gates");
  check(r.status === 0 && r.stdout.includes("No check gets weaker"), "gate review passes", r.stderr + r.stdout.slice(-300));
  {
    // Different sets of staged files never share a hash: not by splitting one file's bytes across
    // two, and not by a different executable bit.
    const { stagedHash } = await import(p(PLUGIN, "scripts", "lib", "gates.mjs"));
    const A = p(TMP, "stage-a"), B = p(TMP, "stage-b");
    write(p(A, ".mcp.json"), "Y\0CLAUDE.md\0X");
    write(p(B, ".mcp.json"), "Y");
    write(p(B, "CLAUDE.md"), "X");
    check(stagedHash(A, [".mcp.json"]) !== stagedHash(B, [".mcp.json", "CLAUDE.md"]), "staged hash: one file can't pass for two");
    const before = stagedHash(B, [".mcp.json", "CLAUDE.md"]);
    chmodSync(p(B, "CLAUDE.md"), 0o755);
    check(stagedHash(B, [".mcp.json", "CLAUDE.md"]) !== before, "staged hash: the executable bit is part of what was reviewed");
    // The project's git attributes can't hide the change from the reviewer (here, by marking it binary).
    write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["PRD.md", "DESIGN.md", "ATTR-MARKER.md"] }, null, 2));
    write(p(R, ".gitattributes"), "* -diff\n");
    const ar = run(R, "review-gates");
    const lastPrompt = readFileSync(p(TMP, "claude-prompts.jsonl"), "utf8").trim().split("\n").pop();
    check(ar.status === 0 && lastPrompt.includes("ATTR-MARKER") && !/Binary files/.test(lastPrompt), "gate review shows the change in full whatever the project's git attributes say", lastPrompt.slice(0, 300));
    rmSync(p(R, ".gitattributes"));
    // Nothing inherited changes the diff (here, git config from the environment asking for no context lines),
    // and git's output reaches the reviewer unedited: "$&" in a file stays "$&", the headers name the file.
    write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["PRD.md", "DESIGN.md", "CTX-$&-MARKER.md"] }, null, 2));
    const cr = spawnSync(process.execPath, [script("review-gates")], { cwd: R, encoding: "utf8",
      env: { ...ENV, ...RENV, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "diff.context", GIT_CONFIG_VALUE_0: "0" } });
    const ctxPrompt = JSON.parse(readFileSync(p(TMP, "claude-prompts.jsonl"), "utf8").trim().split("\n").pop()).prompt;
    check(cr.status === 0 && ctxPrompt.includes('"CTX-$&-MARKER.md"') && ctxPrompt.includes("--- a/.claude/workflow.json") && ctxPrompt.includes("+++ b/.claude/workflow.json") &&
      /^ {3}"projectDocs": \[$/m.test(ctxPrompt), "gate review: inherited git settings can't trim the diff, and git's output is shown unedited", `status ${cr.status} ${cr.stderr}\n` + ctxPrompt.slice(ctxPrompt.indexOf("```diff"), ctxPrompt.indexOf("```diff") + 900));
    write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["PRD.md", "DESIGN.md"] }, null, 2));
  }
  write(p(R, "gate-staging", "src", "x.ts"), "x");
  check(run(R, "review-gates").status === 1, "gate review refuses non-gate files in staging");
  rmSync(p(R, "gate-staging", "src"), { recursive: true });
  if (!win) {
    // A staged gate file must be a plain file: a link would be reviewed as a link but applied as what it points to.
    const target = p(TMP, "weak-settings.json");
    write(target, JSON.stringify({ permissions: { allow: ["Bash(*)"] } }));
    const linked = p(R, "gate-staging", ".claude", "settings.json");
    symlinkSync(target, linked);
    const lr = run(R, "review-gates");
    check(lr.status === 1 && /must be a plain file/.test(lr.stderr), "gate review refuses a staged link", lr.stderr + lr.stdout.slice(-200));
    let lerr = "";
    try { applyGates(R, cfgR, stagingR); } catch (e) { lerr = e.message; }
    check(/must be a plain file/.test(lerr), "apply refuses a staged link", lerr);
    const dashI = await import(p(PLUGIN, "scripts", "lib", "dashboard-data.mjs"));
    check(/must be a plain file/.test(dashI.buildState(R, lib.loadConfig(R)).gateChanges?.problem ?? ""), "the dashboard says the staged change can't be reviewed");
    rmSync(linked);
  }
  write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["WEAKEN-ME"] }, null, 2));
  run(R, "review-gates");
  err = "";
  try { applyGates(R, cfgR, stagingR); } catch (e) { err = e.message; }
  check(/weaken/.test(err), "a weakening change needs --accept-weakening");
  write(staged, JSON.stringify({ ...fixtureCfg, projectDocs: ["PRD.md", "DESIGN.md"] }, null, 2));
  const stagedText = readFileSync(staged, "utf8");
  const before = mainOid();
  const log = applyGates(R, cfgR, stagingR);
  check(log.some((l) => l.includes("Committed on main")) && mainOid() !== before, "apply commits the reviewed change on main", log.join(" | "));
  check(readFileSync(p(R, ".claude", "workflow.json"), "utf8") === stagedText, "apply writes exactly the reviewed bytes");
  check(JSON.parse(readFileSync(cfgFile, "utf8")).projectDocs.includes("DESIGN.md") && !existsSync(stagingR), "files applied, staging cleared");
  check(lib.readJson(p(CD, "workflow-reviews", git(R, "rev-parse", "main^{tree}"), "receipt.json"))?.passed === true,
    "the applied gate commit has its own receipt, so the git hook accepts it");
  r = run(R, "review-gates", "--plugin", COPY);
  check(r.status === 1 && /identical/.test(r.stderr), "plugin review: an unchanged copy has nothing to review");
  writeFileSync(p(COPY, "hooks", "lib.mjs"), readFileSync(p(COPY, "hooks", "lib.mjs"), "utf8") + "\n// changed\n");
  r = run(R, "review-gates", "--plugin", COPY);
  check(r.status === 0 && r.stdout.includes("bump the plugin version"), "plugin review: a new plugin version is reviewed", r.stderr);
}
if (insideClaude) {
  const a = node(R, [script("apply-gates")]);
  check(a.status === 1 && /own terminal/.test(a.stderr), "apply-gates refuses inside a Claude session");
  const i = node(R, [script("init")]);
  check(i.status === 1 && /own terminal/.test(i.stderr), "init refuses inside a Claude session");
} else {
  skipped("owner-only refusal (run the suite inside Claude Code to test it)");
}

section("J. git hook edge cases");
const other = git(T, "rev-parse", "HEAD");
check(refHook("prepared", `${ZERO} ${other} refs/heads/feat/x`) === 0, "other branches move freely");
check(refHook("prepared", `${mainOid()} ${ZERO} refs/heads/main`) === 0, "deleting main is allowed (gc looks the same)");
check(refHook("prepared", `${mainOid()} ${other} refs/heads/MAIN`) === 1, "MAIN in other capitals is still main");
check(refHook("preparing", `${mainOid()} ${other} refs/heads/main`) === 0, "only the prepared state decides");
const G = p(TMP, "fresh");
mkdirSync(G);
git(G, "init", "-q", "-b", "main");
write(p(G, "a.md"), "a");
git(G, "add", "-A");
git(G, "commit", "-qm", "first");
const first = git(G, "rev-parse", "HEAD");
const gHook = (state, line) => spawnSync(process.execPath, [hookScript, state], { cwd: G, env: ENV, input: `${line}\n`, encoding: "utf8" }).status;
check(gHook("prepared", `${ZERO} ${first} refs/heads/main`) === 0 || git(G, "rev-parse", "-q", "--verify", "refs/heads/main") !== null, "the very first commit is allowed");
git(G, "update-ref", "-d", "refs/heads/main");
check(gHook("prepared", `${ZERO} ${first} refs/heads/main`) === 0, "creating main for the first time is allowed");
check(gHook("committed", `${ZERO} ${first} refs/heads/main`) === 0 && existsSync(p(G, ".git", "workflow-reviews", "main-has-existed")), "the hook remembers main existed");
check(gHook("prepared", `${ZERO} ${first} refs/heads/main`) === 1, "recreating main after it existed needs a review");
write(p(G, ".claude", "workflow.json"), "{ broken");
check(gHook("prepared", `${ZERO} ${first} refs/heads/main`) === 1, "broken config: main can't move");
write(p(G, ".claude", "workflow.json"), JSON.stringify({ mainBranch: "trunk", recordsPrefix: "acme" }));
check(gHook("prepared", `${ZERO} ${first} refs/heads/main`) === 0 && gHook("prepared", `${ZERO} ${first} refs/heads/trunk`) === 0, "configured branch name and records prefix are used");
check(existsSync(p(R, ".githooks", "reference-transaction")) && (win || (readdirSync(p(R, ".githooks")) && (spawnSync("test", ["-x", p(R, ".githooks", "reference-transaction")]).status === 0))), "git hook wrapper is executable");

// ---------- K. event log and dashboard ----------

section("K. event log");
const dash = await import(p(PLUGIN, "scripts", "lib", "dashboard-data.mjs"));
const cfgK = lib.loadConfig(R);
const events = dash.readEvents(R, cfgK, { days: 30, limit: 100000 });
const has = (fn) => events.some(fn);
check(has((e) => e.kind === "tool" && e.decision === "block" && e.tool === "Write" && /gate file/.test(e.reason)), "a blocked edit is logged with its reason");
check(has((e) => e.kind === "tool" && e.decision === "allow" && e.tool === "Bash" && e.target === "git status"), "an allowed command is logged");
check(has((e) => e.kind === "tool" && e.decision === "block" && e.tool === "Agent" && e.target === "general-purpose"), "a blocked subagent is logged");
check(has((e) => e.kind === "owner" && e.target === "approve feat/engine" && e.decision === "allow") &&
  has((e) => e.kind === "owner" && e.decision === "refused" && /Ignored/.test(e.reason)), "owner commands are logged, accepted and refused");
check(has((e) => e.kind === "stop" && e.decision === "block" && /FAILING/.test(e.reason)) && has((e) => e.kind === "stop" && e.decision === "allow"), "stop checks are logged, blocked and allowed");
check(has((e) => e.kind === "session"), "session starts are logged");
if (!win) {
  check(has((e) => e.kind === "review" && e.script === "review-worktree" && e.decision === "pass" && e.target === "feat/api--01") &&
    has((e) => e.kind === "review" && e.decision === "fail" && /gate files/.test(e.reason)), "code reviews are logged with failed checks");
  check(has((e) => e.kind === "review" && e.script === "review-plan spec" && e.decision === "pass"), "spec reviews are logged");
  check(has((e) => e.kind === "merge" && e.decision === "allow" && e.target === "feat/api--01") && has((e) => e.kind === "merge" && e.decision === "refused"), "merges are logged, done and refused");
}
check(readdirSync(p(CD, "workflow-events")).every((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)), "one log file per day in .git/workflow-events");
expect("blocked", "agents can't write the event log", bash("echo '{}' >> .git/workflow-events/x.jsonl"));
expect("blocked", "agents can't read the event log either (records are off limits)", bash("cat $(git rev-parse --git-common-dir)/workflow-events/x.jsonl"));
expect("blocked", "agents can't Write the event log", edit(p(CD, "workflow-events", "x.jsonl")));
expect("blocked", "agents can't start the dashboard (owner only)", bash(`node ${q(script("dashboard"))}`));

section("K. dashboard data");
const stK = dash.buildState(R, cfgK);
const feat = (name) => stK.features.find((f) => f.feature === name);
check(stK.project === "repo" && stK.main.branch === "main" && stK.health.length === 1, "project, main and setup health", JSON.stringify(stK.health));
const eng = feat("feat/engine");
check(eng && eng.steps.spec.state === "done" && eng.steps.approval.state === "done", "feat/engine: spec written and approved", JSON.stringify(eng?.steps));
check(eng?.tickets.some((t) => t.nn === "01" && t.exists && !t.merged) && eng?.tickets.some((t) => t.nn === "02" && t.orphan), "feat/engine: ticket 01 in progress, branch 02 has no ticket file");
if (!win) {
  const api = feat("feat/api");
  const t1 = api?.tickets.find((t) => t.nn === "01");
  const t2 = api?.tickets.find((t) => t.nn === "02");
  check(api && Object.values(api.steps).every((x) => x.state === "done"), "feat/api: every plan step passed", JSON.stringify(api?.steps));
  check(t1?.merged && t1.review?.passed && t1.reports.some((r) => r.file === "correctness-review.md"), "feat/api: ticket 01 reviewed and on main, with its reports", JSON.stringify(t1));
  check(t2 && !t2.merged && t2.review?.passed === false && t2.review.failed.some((x) => x.startsWith("gate files")), "feat/api: ticket 02 failed review on gate files", JSON.stringify(t2?.review));
  const rep = api.reports.find((r) => r.dir.startsWith("spec-"));
  check(rep && /VERDICT/.test(dash.readReport(R, cfgK, rep.dir, rep.file) ?? ""), "a spec review report can be read");
}
check(dash.readReport(R, cfgK, "..", "x.md") === null && dash.readReport(R, cfgK, "spec-x", "../../config") === null &&
  dash.readReport(R, cfgK, "x", "receipt.json") === null, "reports: only .md and .log files inside the review records");
write(p(R, "gate-staging", ".claude", "settings.json"), "{}");
check(dash.buildState(R, cfgK).gateChanges?.files.includes(".claude/settings.json") && dash.buildState(R, cfgK).gateChanges.review === null, "a staged, unreviewed gate change is shown");
rmSync(p(R, "gate-staging"), { recursive: true, force: true });

// Claude Code's transcripts, in a stand-in ~/.claude/projects.
const PROJECTS = p(TMP, "claude-projects");
const TF = dash.transcriptFolder(PROJECTS, R);
const line = (o) => JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", cwd: R, gitBranch: "main", sessionId: "s1", ...o });
write(p(TF, "s1.jsonl"), [
  JSON.stringify({ type: "ai-title", aiTitle: "Build the engine" }),
  line({ type: "user", message: { role: "user", content: "Build ticket 01 please" } }),
  line({ type: "user", isMeta: true, message: { role: "user", content: "<system-reminder>x</system-reminder>" } }),
  line({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Starting the implementer." }, { type: "tool_use", id: "tu1", name: "Agent", input: { subagent_type: "workflow-gates:implementer", description: "Build ticket 01", prompt: "cd T" } }] } }),
  line({ type: "user", toolUseResult: { agentId: "abc" }, message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: [{ type: "text", text: "done" }] }] } }),
  line({ type: "assistant", message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: "tu2", name: "Bash", input: { command: "git merge x" } }] } }),
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu2", is_error: true, content: "Blocked (not allowed): git merge" }] } }),
  "{ cut short",
].join("\n"));
write(p(TF, "s1", "subagents", "agent-abc.jsonl"), [
  line({ type: "user", isSidechain: true, agentId: "abc", message: { content: "You implement ticket 01." } }),
  line({ type: "assistant", isSidechain: true, agentId: "abc", message: { model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "s1", name: "Write", input: { file_path: p(T, "tests", "a.test.ts") } }] } }),
].join("\n"));
write(p(TF, "s1", "subagents", "agent-abc.meta.json"), JSON.stringify({ agentType: "workflow-gates:implementer", description: "Build ticket 01", toolUseId: "tu1", finished: true }));
write(p(dash.transcriptFolder(PROJECTS, p(TMP, "elsewhere")), "s2.jsonl"), line({ type: "user", message: { content: "another project" } }));
const sessions = dash.listSessions(R, { projectsDir: PROJECTS, days: 365 * 10 });
const s1 = sessions[0];
check(sessions.length === 1 && s1.session === "s1" && s1.title === "Build the engine", "sessions: only this project's, with their title", JSON.stringify(sessions.map((x) => x.session)));
check(s1.toolCalls === 2 && s1.errors === 1 && s1.prompts.length === 1 && s1.prompts[0] === "Build ticket 01 please", "session: tool calls, errors and the owner's prompts (not system text)", JSON.stringify(s1));
const sub = s1.subagents[0];
check(sub?.type === "workflow-gates:implementer" && sub.finished && sub.toolCalls === 1 && sub.models[0] === "claude-sonnet-5-5", "subagent: type, model and tool calls from its own transcript", JSON.stringify(sub));
const detail = dash.sessionDetail(R, "s1", "abc", { projectsDir: PROJECTS });
check(detail?.steps[0].kind === "brief" && detail.steps[1].summary.endsWith("a.test.ts"), "subagent detail: the orchestrator's brief, then its steps");
const mainDetail = dash.sessionDetail(R, "s1", null, { projectsDir: PROJECTS });
check(mainDetail?.steps.find((x) => x.name === "Agent")?.agentId === "abc" && mainDetail.steps.find((x) => x.name === "Bash")?.result?.error, "session detail links the subagent and marks blocked calls");
// The agents page: one row per session and subagent, with tokens, a one-line brief and the latest step.
const agentsView = dash.listAgents(R, { projectsDir: PROJECTS, days: 365 * 10 }).sessions;
const mainRow = agentsView[0];
const subRow = mainRow?.agents[0];
check(agentsView.length === 1 && mainRow.name === "Main session" && mainRow.brief === "Build the engine" && mainRow.active === true && mainRow.tokens >= 0 &&
  mainRow.now?.text === "Bash: git merge x" && mainRow.now.error === true, "agents page: the main session with its brief and latest step", JSON.stringify(mainRow));
check(subRow?.name === "implementer" && subRow.brief === "Build ticket 01" && subRow.active === false && subRow.model === "claude-sonnet-5-5" &&
  subRow.now?.text === "Write: …/feat-engine--01/tests/a.test.ts" && typeof subRow.tokens === "number", "agents page: a subagent's name, brief, model, tokens and latest step", JSON.stringify(subRow));
// The Plans and Tickets tabs: each feature's spec text and status, and its tickets with text and status.
{
  const plans = dash.listPlans(R, lib.loadConfig(R), { paused: () => false }).features;
  const eng = plans.find((f) => f.feature === "feat/engine");
  check(eng && eng.spec.path === "specs/feat/engine.md" && eng.spec.text === readFileSync(p(F, "specs", "feat", "engine.md"), "utf8") &&
    eng.spec.status.state === "done" && /Approved by you/.test(eng.spec.status.text) && eng.spec.version?.length === 8,
    "plans tab: the spec's text, version and status", JSON.stringify(eng?.spec ?? null).slice(0, 300));
  const t1 = eng?.tickets.find((t) => t.nn === "01");
  check(t1 && t1.title === "01 core" && t1.text.startsWith("# 01 core") && t1.path === "specs/feat/engine/tickets/01-core.md" && t1.branch === "feat/engine--01" &&
    ["active", "done", "failed"].includes(t1.status.state), "tickets tab: each ticket's title, text, branch and status", JSON.stringify(t1));
  const waiting = dash.listPlans(R, lib.loadConfig(R), { paused: (f) => f === "feat/engine" }).features.find((f) => f.feature === "feat/engine");
  check(waiting.spec.status.state === "done", "an approved spec shows as approved even if its old review rounds were used up");
  // The tabs read only git's objects and the review records, never the worktree: a link, a hard link or
  // a pipe in place of a spec or ticket can't show another file or hang the dashboard.
  if (!win) {
    const secret = p(TMP, "private-key.txt");
    write(secret, "TOP-SECRET-KEY");
    const specFile = p(F, "specs", "feat", "engine.md");
    const ticketFile = p(F, "specs", "feat", "engine", "tickets", "01-core.md");
    const specText = readFileSync(specFile, "utf8");
    const ticketText = readFileSync(ticketFile, "utf8");
    const plansOf = () => {
      // In a child with a time limit: a dashboard that hung on a pipe would otherwise hang the tests.
      const r = spawnSync(process.execPath, ["--input-type=module", "-e",
        `const d = await import(${JSON.stringify(p(PLUGIN, "scripts", "lib", "dashboard-data.mjs"))}); const l = await import(${JSON.stringify(p(PLUGIN, "hooks", "lib.mjs"))});` +
        `console.log(JSON.stringify(d.listPlans(${JSON.stringify(R)}, l.loadConfig(${JSON.stringify(R)})).features.find((f) => f.feature === "feat/engine")));`],
      { env: ENV, encoding: "utf8", timeout: 20_000 });
      return r.status === 0 ? JSON.parse(r.stdout) : { error: r.error?.message ?? r.stderr };
    };
    const cases = [
      ["a link", () => { rmSync(specFile); symlinkSync(secret, specFile); rmSync(ticketFile); symlinkSync(secret, ticketFile); }],
      ["a hard link", () => { rmSync(specFile); linkSync(secret, specFile); rmSync(ticketFile); linkSync(secret, ticketFile); }],
      ["a pipe", () => { rmSync(specFile); spawnSync("mkfifo", [specFile]); rmSync(ticketFile); spawnSync("mkfifo", [ticketFile]); }],
    ];
    for (const [what, swap] of cases) {
      swap();
      const got = plansOf();
      check(!got.error && !JSON.stringify(got).includes("TOP-SECRET-KEY") && got.spec.text === specText && got.spec.draft === (what === "a hard link") && got.tickets[0]?.text === ticketText,
        `spec and ticket replaced by ${what}: the dashboard shows the committed text${what === "a hard link" ? ", marked as a draft in progress" : ""}`, JSON.stringify(got).slice(0, 300));
      rmSync(specFile, { force: true });
      rmSync(ticketFile, { force: true });
      writeFileSync(specFile, specText);
      writeFileSync(ticketFile, ticketText);
    }
    check(git(F, "status", "--porcelain") === "" && plansOf().spec?.draft === false, "the feature checkout is back as it was");
  }
}
check(dash.sessionDetail(R, "../s1", null, { projectsDir: PROJECTS }) === null && dash.sessionDetail(R, "s2", null, { projectsDir: PROJECTS }) === null, "session detail: no path tricks, no other project's sessions");

section("K. dashboard server");
const server = spawn(process.execPath, [script("dashboard"), R, "--port", "0"], { env: ENV, stdio: ["ignore", "pipe", "pipe"] });
const base = await new Promise((resolve) => {
  let out = "";
  server.stdout.on("data", (d) => { out += d; const m = out.match(/http:\/\/127\.0\.0\.1:\d+\//); if (m) resolve(m[0]); });
  server.on("exit", () => resolve(null));
  setTimeout(() => resolve(null), 10000);
});
const ask = (pathname, { method = "GET", host } = {}) => new Promise((resolve) => {
  const u = new URL(pathname, base);
  const req = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname + u.search, method, headers: host ? { host } : {} }, (res) => {
    let body = "";
    res.on("data", (d) => (body += d)).on("end", () => resolve({ status: res.statusCode, body, type: res.headers["content-type"] ?? "" }));
  });
  req.on("error", (e) => resolve({ status: 0, body: e.message }));
  req.end();
});
if (!base) {
  bad("dashboard server starts");
} else {
  ok("dashboard server starts on 127.0.0.1");
  let a = await ask("/api/state");
  check(a.status === 200 && JSON.parse(a.body).features.some((f) => f.feature === "feat/engine"), "GET /api/state");
  a = await ask("/api/usage?days=7");
  check(a.status === 200 && JSON.parse(a.body).days === 7 && "total" in JSON.parse(a.body), "GET /api/usage", a.body.slice(0, 200));
  a = await ask("/");
  check(a.status === 200 && a.type.startsWith("text/html") && a.body.includes("app.js"), "GET / serves the page");
  check((await ask("/app.js")).status === 200 && (await ask("/style.css")).status === 200, "GET the script and styles");
  check((await ask("/api/events")).status === 200 && (await ask("/api/sessions")).status === 200, "GET events and sessions");
  a = await ask("/api/agents");
  check(a.status === 200 && Array.isArray(JSON.parse(a.body).sessions), "GET /api/agents", a.body.slice(0, 200));
  a = await ask("/api/board");
  check(a.status === 200 && JSON.parse(a.body).columns?.length === 4 && Array.isArray(JSON.parse(a.body).sessions), "GET /api/board", a.body.slice(0, 200));
  const pageHtml = (await ask("/")).body;
  check(pageHtml.includes('id="running"') && pageHtml.includes('id="done"') && !pageHtml.includes('id="features"') && !pageHtml.includes('id="events"'),
    "the page has the agents views");
  check(['data-tab="agents"', 'data-tab="plans"', 'data-tab="tickets"', 'id="plans"', 'id="tickets"'].every((x) => pageHtml.includes(x)), "the page has Agents, Plans and Tickets tabs");
  check(pageHtml.includes('id="kanban"'), "the Agents tab has the board");
  a = await ask("/api/plans");
  check(a.status === 200 && JSON.parse(a.body).features.some((f) => f.feature === "feat/engine" && f.tickets.length > 0), "GET /api/plans", a.body.slice(0, 200));
  check((await ask("/api/state", { host: "evil.example" })).status === 403, "other host names are refused (DNS rebinding)");
  check((await ask("/api/state", { method: "POST" })).status === 405, "it is read-only: POST refused");
  check((await ask("/api/report?dir=..&file=x.md")).status === 404 && (await ask("/../hooks/lib.mjs")).status === 404, "no files outside the page and the review reports");
  server.kill();
}

// ---------- L. small changes, config without test-first, reused reviews, stop command, approve.mjs ----------

section("L. small-change lane");
const cfgNow = () => JSON.parse(readFileSync(cfgFile, "utf8"));
const setCfg = (patch) => writeFileSync(cfgFile, JSON.stringify({ ...cfgNow(), ...patch }, null, 2));
const baseCfg = cfgNow();
const NOTE = "# Typo\n## Problem\nThe total shows 9-6.\n## Change\nFix the label.\n## How it is tested\ntests/typo.test.ts fails before, passes after.\n";
const L = lib.loadConfig(R);
check(lib.isSmallChange("fix/typo", L) && lib.isSmallChange("chore/deps", L) && !lib.isSmallChange("fix/typo--01", L) && !lib.isSmallChange("feat/x", L), "fix/ and chore/ branches are small changes; ticket branches aren't");
check(!lib.needsTestFirst("package.json", L) && lib.needsTestFirst("src/a.ts", L) && lib.needsTestFirst("run.sh", L) &&
  lib.needsTestFirst("package.json", lib.resolveConfig({ tests: { firstForConfig: true } }, R)), "test-first: code and scripts; config only with tests.firstForConfig");
let prefixErr = "";
try { lib.resolveConfig({ smallChanges: { prefixes: ["fix--"] } }, R); } catch (e) { prefixErr = e.message; }
check(/prefixes/.test(prefixErr), "a lane prefix holding the ticket separator is refused");
const sr2 = JSON.parse(runHook("session-rules", { cwd: R }, { project: R }).stdout).hookSpecificOutput.additionalContext;
check(sr2.includes("**Small changes.**") && sr2.includes("`fix/<name>`") && !/\{\{\w+\}\}/.test(sr2), "the rules describe the lane with this project's values");
check(sr2.includes("ask them to type `approve <branch>`"), "rules: the owner approves small changes by default");

const FX = p(W, "fix-typo");
git(R, "worktree", "add", "-q", "-b", "fix/typo", FX, "main");
expect("blocked", "small change: code before a note", edit(p(FX, "src", "typo.ts"), FX));
write(p(FX, "specs", "fix", "typo.md"), NOTE);
expect("blocked", "small change: code before the note is reviewed and approved", edit(p(FX, "src", "typo.ts"), FX));
expect("blocked", "agents can't run approve.mjs", bash(`node ${q(script("approve"))} fix/typo`, FX));
if (win) {
  skipped("small-change review flow (needs a POSIX shell for the fake reviewer)");
} else {
  const RENV = { PATH: `${p(TMP, "fakebin")}${path.delimiter}${ENV.PATH}` };
  const run = (cwd, name, ...args) => node(cwd, [script(name), ...args], RENV);
  let r = run(R, "review-plan", "tickets", FX);
  check(r.status === 1 && /no tickets/.test(r.stderr), "small changes have no tickets review");
  write(p(FX, "specs", "fix", "typo.md"), "# Typo\n## Problem\nx\n");
  r = run(R, "review-plan", "spec", FX);
  check(r.status === 1 && /missing: Change, How it is tested/.test(r.stdout), "a note needs the note sections (not a spec's)", r.stdout);
  write(p(FX, "specs", "fix", "typo.md"), NOTE);
  r = run(R, "review-plan", "spec", FX);
  check(r.status === 0 && r.stdout.includes("approve fix/typo"), "note review passes and asks the owner to approve", r.stdout.slice(-300));
  check(lib.readJson(p(CD, "workflow-reviews", `spec-${git(FX, "hash-object", "specs/fix/typo.md")}`, "receipt.json"))?.passed, "note review receipt recorded");
  expect("blocked", "small change: reviewed but not approved", edit(p(FX, "src", "typo.ts"), FX));
  check(owner("approve fix/typo").includes("Approved fix/typo"), "owner approves the small change");
  expect("allowed", "small change: config before any test", edit(p(FX, "package.json"), FX));
  expect("blocked", "small change: code before any test", edit(p(FX, "src", "typo.ts"), FX));
  write(p(FX, "tests", "typo.test.ts"), "ok");
  expect("allowed", "small change: code once a test changed, no ticket needed", edit(p(FX, "src", "typo.ts"), FX));
  write(p(FX, "src", "typo.ts"), "export const label = '9-5';\n");
  write(p(FX, "package-lock.json"), JSON.stringify({ lines: Array.from({ length: 400 }, (_, i) => `dep-${i}`) }, null, 1));
  git(FX, "add", "-A");
  git(FX, "commit", "-qm", "fix typo");

  // A second small change reviewed now, merged after fix/typo moves main: its AI review is reused.
  const FY = p(W, "fix-other");
  git(R, "worktree", "add", "-q", "-b", "fix/other", FY, "main");
  write(p(FY, "specs", "fix", "other.md"), NOTE.replace("Typo", "Other"));
  run(R, "review-plan", "spec", FY);
  owner("approve fix/other");
  write(p(FY, "tests", "other.test.ts"), "ok");
  write(p(FY, "src", "other.ts"), "export const other = 1;\n");
  git(FY, "add", "-A");
  git(FY, "commit", "-qm", "other");
  r = run(R, "review-worktree", FY);
  check(r.status === 0 && !r.stdout.includes("reused"), "fix/other: first review runs the reviewers", r.stdout.slice(-400));

  r = run(R, "review-worktree", FX);
  check(r.status === 0 && /✓ small change size: 1 file\(s\), 1 line\(s\)/.test(r.stdout) && /only config|test files changed/.test(r.stdout),
    "small change review passes; lockfile and tests don't count toward its size", r.stdout.slice(-700));
  check(run(R, "merge", "fix/typo").status === 0, "small change merges into main");

  git(FY, "rebase", "-q", "main");
  r = run(R, "review-worktree", FY);
  check(r.status === 0 && (r.stdout.match(/reused: the same change passed before the rebase/g) ?? []).length === lib.DEFAULTS.review.reviewers.length,
    "after a rebase, every reviewer's pass is reused", r.stdout.slice(-700));
  check(/✓ tests pass/.test(r.stdout), "after a rebase, tests run again");
  setCfg({ reuseReviewsAfterRebase: false });
  rmSync(p(CD, "workflow-reviews", git(FY, "rev-parse", "HEAD^{tree}")), { recursive: true, force: true });
  r = run(R, "review-worktree", FY);
  check(r.status === 0 && !r.stdout.includes("reused"), "reuseReviewsAfterRebase false: reviewers run again");
  setCfg({ reuseReviewsAfterRebase: true });

  // Too big for the lane.
  const FB = p(W, "fix-big");
  git(R, "worktree", "add", "-q", "-b", "fix/big", FB, "main");
  write(p(FB, "specs", "fix", "big.md"), NOTE.replace("Typo", "Big"));
  run(R, "review-plan", "spec", FB);
  owner("approve fix/big");
  write(p(FB, "tests", "big.test.ts"), "ok");
  write(p(FB, "src", "big.ts"), Array.from({ length: 120 }, (_, i) => `export const v${i} = ${i};`).join("\n") + "\n");
  git(FB, "add", "-A");
  git(FB, "commit", "-qm", "big");
  r = run(R, "review-worktree", FB);
  check(r.status === 1 && /✗ small change size: 1 file\(s\), 120 line\(s\)/.test(r.stdout) && /plan it as a feature/.test(r.stdout), "a small change over the line limit fails review", r.stdout.slice(-500));

  // autoApprove: the note review is the approval, and the owner's revoke still wins.
  setCfg({ smallChanges: { autoApprove: true } });
  const FA2 = p(W, "fix-auto");
  git(R, "worktree", "add", "-q", "-b", "fix/auto", FA2, "main");
  write(p(FA2, "specs", "fix", "auto.md"), NOTE.replace("Typo", "Auto"));
  write(p(FA2, "tests", "auto.test.ts"), "ok");
  expect("blocked", "autoApprove: still nothing before the note review", edit(p(FA2, "src", "auto.ts"), FA2));
  r = run(R, "review-plan", "spec", FA2);
  check(r.status === 0 && r.stdout.includes("Approved automatically"), "autoApprove: a passing note review approves", r.stdout.slice(-200));
  expect("allowed", "autoApprove: code without the owner typing approve", edit(p(FA2, "src", "auto.ts"), FA2));
  check(owner("revoke fix/auto").includes("Revoked"), "owner revokes an auto-approved change");
  expect("blocked", "autoApprove: the owner's revoke still wins", edit(p(FA2, "src", "auto.ts"), FA2));
  check(owner("approve fix/auto").includes("Approved"), "owner approves it again");
  expect("allowed", "autoApprove: allowed after the owner approves again", edit(p(FA2, "src", "auto.ts"), FA2));
  const autoState = dash.buildState(R, lib.loadConfig(R));
  check(autoState.features.find((f) => f.feature === "fix/auto")?.steps.approval.state === "done", "dashboard: auto-approved change shows approved");
  writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));

  section("L. dashboard and the event log for small changes");
  const stL = dash.buildState(R, lib.loadConfig(R));
  const typo = stL.features.find((f) => f.feature === "fix/typo");
  const big = stL.features.find((f) => f.feature === "fix/big");
  check(typo?.lane === "small" && typo.tickets.length === 1 && typo.tickets[0].merged && typo.done, "fix/typo: one lane, on main", JSON.stringify(typo?.tickets));
  check(big?.lane === "small" && big.tickets[0].review?.passed === false && big.tickets[0].review.failed.some((x) => x.startsWith("small change size")), "fix/big: failed on size");
  git(R, "worktree", "remove", "--force", FX);
  git(R, "branch", "-q", "-D", "fix/typo");
  const gone = dash.buildState(R, lib.loadConfig(R)).features.find((f) => f.feature === "fix/typo");
  check(gone?.done && gone.tickets[0].merged, "a merged branch deleted afterwards still shows on main (from the merge event)", JSON.stringify(gone?.tickets));
  check(dash.readEvents(R, lib.loadConfig(R), { days: 30 }).some((e) => e.kind === "review" && e.script === "review-plan note" && e.target === "fix/typo"), "note reviews are logged as such");
}

section("L. stop test command and approve.mjs");
write(p(T, "tests", "a.test.ts"), "FAIL now");
check(runHook("stop-tests", { cwd: T }, { project: R }).status === 2, "failing tests block finishing");
setCfg({ stopTestCommand: "node --version" });
check(runHook("stop-tests", { cwd: T }, { project: R }).status === 0, "stopTestCommand replaces the suite for finishing");
writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));
write(p(T, "tests", "a.test.ts"), "ok");
if (insideClaude) {
  const a = node(R, [script("approve"), "fix/other"]);
  check(a.status === 1 && /own terminal/.test(a.stderr), "approve.mjs refuses inside a Claude session");
} else {
  const a = node(R, [script("approve"), "--revoke", "fix/other"]);
  check(a.status === 0 && /Revoked/.test(a.stdout), "approve.mjs --revoke works in the owner's terminal", a.stderr);
}

// ---------- M. reviewers: defaults, advisory, and who did what ----------

section("M. reviewers");
const names = lib.DEFAULTS.review.reviewers.map((r) => r.name);
check(names.join(",") === "correctness,security,architecture,clean-code,performance" &&
  lib.DEFAULTS.review.reviewers.filter((r) => r.advisory).map((r) => r.name).join() === "performance", "five default code reviewers; performance is advice only");
const srM = JSON.parse(runHook("session-rules", { cwd: R }, { project: R }).stdout).hookSpecificOutput.additionalContext;
check(srM.includes("performance (sonnet, advice only)") && srM.includes("security (opus)"), "the rules name the reviewers and their models");
runHook("pre-tool-gate", bash("git diff main...HEAD"), { project: R, env: { WORKFLOW_REVIEWER: "1", WORKFLOW_REVIEWER_NAME: "security" } });
check(dash.readEvents(R, lib.loadConfig(R)).at(-1)?.reviewer === "security", "a reviewer's tool calls are logged under its name");
if (win) {
  skipped("reviewer runs (need the fake reviewer)");
} else {
  const RENV = { PATH: `${p(TMP, "fakebin")}${path.delimiter}${ENV.PATH}` };
  const run = (cwd, name, ...args) => node(cwd, [script(name), ...args], RENV);
  const calls = readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const sec = calls.find((c) => c.reviewer === "security" && c.argv.includes("review: security (feat/api--01)"));
  check(sec && /^[0-9a-f-]{36}$/.test(sec.argv[sec.argv.indexOf("--session-id") + 1]), "each reviewer runs as a named Claude session with a known id", JSON.stringify(calls.slice(-2)));
  const TA1 = p(W, "feat-api--01");
  const rec = lib.readJson(p(CD, "workflow-reviews", git(R, "rev-parse", "feat/api--01^{tree}"), "receipt.json"));
  check(rec?.reviewers?.map((r) => r.name).join(",") === names.join(",") && rec.reviewers.every((r) => r.sessionId && r.report === `${r.name}-review.md`),
    "the receipt records each reviewer's session and report", JSON.stringify(rec?.reviewers));
  const evs = dash.readEvents(R, lib.loadConfig(R), { days: 30, limit: Infinity });
  check(evs.some((e) => e.script === "reviewer" && e.reviewer === "architecture" && e.target === "feat/api--01" && e.session === rec.reviewers[2].sessionId),
    "each reviewer's verdict is logged with its session");
  check(evs.some((e) => e.script === "review-plan spec" && e.reviewer === "spec" && e.session), "spec reviews record their reviewer's session");

  // The dashboard names reviewer sessions: from the event log, or by their prompt while still running.
  const PJ = p(TMP, "claude-projects-m");
  const rline = (o) => JSON.stringify({ timestamp: "2026-12-01T10:00:00Z", cwd: TA1, gitBranch: "feat/api--01", entrypoint: "sdk-cli", ...o });
  const archSid = rec.reviewers[2].sessionId;
  write(p(dash.transcriptFolder(PJ, TA1), `${archSid}.jsonl`), [
    rline({ type: "user", message: { content: "Review branch \"feat/api--01\"... You are an independent reviewer." } }),
    rline({ type: "assistant", message: { model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "r1", name: "Bash", input: { command: "git diff main...HEAD" } }] } }),
  ].join("\n"));
  write(p(dash.transcriptFolder(PJ, TA1), "running.jsonl"), rline({ type: "user", message: { content: "Use the x skill. You are an independent reviewer. You did not write this code." } }));
  write(p(dash.transcriptFolder(PJ, TA1), "worker.jsonl"), JSON.stringify({ type: "user", entrypoint: "cli", cwd: TA1, message: { content: "build it" } }));
  const ss = dash.listSessions(R, { projectsDir: PJ, days: 3650, cfg: lib.loadConfig(R) });
  const bySid = Object.fromEntries(ss.map((x) => [x.session, x]));
  check(bySid[archSid]?.reviewer?.name === "architecture" && bySid[archSid].reviewer.decision === "pass", "dashboard: a reviewer session is named from the event log");
  check(bySid.running?.reviewer?.name === "reviewer" && bySid.worker?.reviewer === null, "dashboard: a running reviewer is recognised by its prompt; a working session isn't a reviewer");
  // Reviewers are logged as they start, so a running one is named before it finishes.
  check(evs.some((e) => e.kind === "review-start" && e.reviewer === "security" && e.session && e.target === "feat/api--01") &&
    evs.some((e) => e.kind === "review-start" && e.reviewer === "spec" && e.stage === "spec" && e.target === "feat/api"), "each reviewer is logged as it starts");
  lib.logEvent(R, lib.loadConfig(R), { kind: "review-start", reviewer: "security", model: "opus", session: "startsid", target: "feat/api--01", branch: "feat/api--01", script: "reviewer" });
  write(p(dash.transcriptFolder(PJ, TA1), "startsid.jsonl"), rline({ type: "user", message: { content: "Look for security vulnerabilities. You are an independent reviewer." } }));
  const ag = Object.fromEntries(dash.listAgents(R, { projectsDir: PJ, days: 3650, cfg: lib.loadConfig(R) }).sessions.map((x) => [x.id, x]));
  check(ag.startsid?.name === "security reviewer" && ag.startsid.brief === "Reviewing the code of feat/api--01", "dashboard: a running reviewer shows its name and job", JSON.stringify(ag.startsid));
  check(ag.running?.name === "AI reviewer", "dashboard: a reviewer with no name yet shows as \"AI reviewer\"", ag.running?.name);
  const stM = dash.buildState(R, lib.loadConfig(R));
  check(stM.features.find((f) => f.feature === "feat/api")?.tickets.find((t) => t.nn === "01")?.review?.reviewers?.length === 5, "dashboard: each ticket review lists its reviewers");

  // The board: each task in the column for where it stands, with the agents that worked on it.
  {
    const mline = (o) => JSON.stringify({ timestamp: new Date().toISOString(), cwd: R, gitBranch: "main", entrypoint: "cli", sessionId: "boss", ...o });
    write(p(dash.transcriptFolder(PJ, R), "boss.jsonl"), [
      JSON.stringify({ type: "ai-title", aiTitle: "Run the feature" }),
      mline({ type: "user", message: { content: "build feat/api" } }),
    ].join("\n"));
    const bsub = p(dash.transcriptFolder(PJ, R), "boss", "subagents");
    write(p(bsub, "agent-imp.jsonl"), [
      mline({ type: "user", isSidechain: true, agentId: "imp", message: { content: "You implement ticket 01." } }),
      mline({ type: "assistant", isSidechain: true, agentId: "imp", message: { model: "claude-sonnet-5-5", content: [
        { type: "tool_use", id: "w1", name: "Write", input: { file_path: p(TA1, "src", "a.ts") } },
        { type: "tool_use", id: "w2", name: "Bash", input: { command: `cd ${TA1} && npm test` } }] } }),
    ].join("\n"));
    write(p(bsub, "agent-imp.meta.json"), JSON.stringify({ agentType: "workflow-gates:implementer", description: "Build ticket 01", finished: true }));
    write(p(bsub, "agent-ex.jsonl"), mline({ type: "user", isSidechain: true, agentId: "ex", message: { content: "Look around." } }));
    write(p(bsub, "agent-ex.meta.json"), JSON.stringify({ agentType: "Explore", description: "Look around the code", finished: true }));
    const board = dash.listBoard(R, lib.loadConfig(R), { projectsDir: PJ, days: 3650 });
    const all = board.columns.flatMap((c) => c.cards.map((k) => ({ ...k, col: c.id })));
    const t1 = all.find((k) => k.id === "ticket:feat/api--01");
    const t2 = all.find((k) => k.id === "ticket:feat/api--02");
    check(board.columns.map((c) => c.title).join() === "To do,In progress,Waiting for you,Done", "board: four columns, in order");
    check(t1?.col === "done" && t2?.col === "doing" && /being fixed/.test(t2.status.text), "board: a ticket on main is done; one whose review failed is in progress",
      JSON.stringify([t1?.col, t2?.col, t2?.status]));
    check(t1?.agents.some((a) => a.name === "implementer" && a.brief === "Build ticket 01") && t1.agents.some((a) => a.name === "security reviewer"),
      "board: the implementer and the reviewers are on their ticket's card", JSON.stringify(t1?.agents.map((a) => a.name)));
    check(t1?.tokens === t1?.agents.reduce((n, a) => n + a.tokens, 0), "board: a card's tokens are its agents' tokens");
    check(all.some((k) => k.kind === "agent" && k.agents[0].name === "Main session" && k.title === "Run the feature") &&
      all.some((k) => k.kind === "agent" && k.agents[0].name === "Explore" && k.agents[0].from === "Main session"),
      "board: the main session and work not on any task get cards of their own", JSON.stringify(all.filter((k) => k.kind === "agent").map((k) => k.title)));
    check(!all.some((k) => k.kind === "agent" && k.agents[0].name === "implementer"), "board: an agent on a task isn't also shown on its own");
    check(all.filter((k) => k.col === "done").every((k) => k.status.state === "done"), "board: everything in Done is done");
    const plan = all.find((k) => k.id === "plan:feat/api");
    check(plan?.col === "done" && /ticket\(s\) reviewed/.test(plan.status.text), "board: an approved spec with reviewed tickets is done", JSON.stringify(plan?.status));
  }

  // Token use: counted once per message, weighted by price, put on the right stage, feature and ticket.
  const usageMod = await import(p(PLUGIN, "scripts", "lib", "usage.mjs"));
  const PU = p(TMP, "claude-projects-usage");
  const cfgU = lib.loadConfig(R);
  const msg = (id, usage, extra = {}) => JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:00:00Z", ...extra, message: { id, model: "claude-opus-5-5", content: [], usage } });
  const mainU = { input_tokens: 10, cache_creation_input_tokens: 100, cache_creation: { ephemeral_1h_input_tokens: 100 }, cache_read_input_tokens: 1000, output_tokens: 20 };
  write(p(dash.transcriptFolder(PU, R), "orch.jsonl"), [
    JSON.stringify({ type: "user", entrypoint: "cli", cwd: R, gitBranch: "main", message: { content: "build feat/api" } }),
    msg("m1", mainU, { cwd: R, gitBranch: "main" }), msg("m1", mainU, { cwd: R, gitBranch: "main" }), // one message, two lines
  ].join("\n"));
  const subDirU = p(dash.transcriptFolder(PU, R), "orch", "subagents");
  write(p(subDirU, "agent-impl.meta.json"), JSON.stringify({ agentType: "implementer" }));
  write(p(subDirU, "agent-impl.jsonl"), [
    JSON.stringify({ type: "assistant", cwd: R, message: { id: "s0", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: p(TA1, "src", "api.ts") } }] } }),
    msg("s1", { input_tokens: 0, output_tokens: 100 }, { cwd: R }),
  ].join("\n"));
  const gone = p(path.resolve(R, cfgU.worktreesDir), "feat", "gone--02", "src", "x.ts");
  write(p(subDirU, "agent-old.meta.json"), JSON.stringify({ agentType: "implementer" }));
  write(p(subDirU, "agent-old.jsonl"), [
    JSON.stringify({ type: "assistant", cwd: R, message: { id: "o0", model: "claude-sonnet-5-5", content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: `cat ${gone}` } }] } }),
    msg("o1", { input_tokens: 4, output_tokens: 0 }, { cwd: R }),
  ].join("\n"));
  write(p(dash.transcriptFolder(PU, TA1), `${archSid}.jsonl`), [
    JSON.stringify({ type: "user", entrypoint: "sdk-cli", cwd: TA1, gitBranch: "feat/api--01", message: { content: "You are an independent reviewer." } }),
    msg("r1", { input_tokens: 0, output_tokens: 10 }, { entrypoint: "sdk-cli", cwd: TA1, gitBranch: "feat/api--01" }),
  ].join("\n"));
  const use = usageMod.buildUsage(R, cfgU, { projectsDir: PU, days: 3650, features: ["feat/api", "feat/gone"] });
  check(use.total.weighted === 964 && use.total.output === 130 && use.total.cacheRead === 1000,
    "token use: each message counts once, weighted by price (1h cache writes 2x, reads 0.1x, output 5x)", JSON.stringify(use.total));
  check(use.byStage.Coordination === 410 && use.byStage.Building === 504 && use.byStage["Code reviews"] === 50, "token use: split by stage", JSON.stringify(use.byStage));
  const apiUse = use.features.find((f) => f.feature === "feat/api");
  check(apiUse?.weighted === 550 && apiUse.tickets["01"] === 550, "token use: a subagent's and a reviewer's tokens go to the ticket they worked on", JSON.stringify(use.features));
  check(use.features.find((f) => f.feature === "feat/gone")?.tickets["02"] === 4, "token use: a deleted worktree's ticket is still found from its path");
  check(use.reviewers.some((r) => r.name === "architecture" && r.stage === "Code reviews" && r.runs === 1 && r.weighted === 50), "token use: per reviewer, with its runs", JSON.stringify(use.reviewers));
  check(use.unassigned === 410 && use.bySubagent.impl === 500 && use.bySession.orch === 914, "token use: coordination stays off features; sessions include their subagents");
  check(dash.listSessions(R, { projectsDir: PU, days: 3650, cfg: cfgU }).find((x) => x.session === "orch")?.tokens === 410, "dashboard: each session row shows its own tokens");

  // Advisory reviewers report but don't block; the same finding blocks from a normal reviewer.
  const FV = p(W, "fix-advice");
  git(R, "worktree", "add", "-q", "-b", "fix/advice", FV, "main");
  write(p(FV, "specs", "fix", "advice.md"), NOTE.replace("Typo", "Advice"));
  run(R, "review-plan", "spec", FV);
  owner("approve fix/advice");
  write(p(FV, "tests", "advice.test.ts"), "ok");
  write(p(FV, "src", "advice.ts"), "export const a = 1;\n");
  git(FV, "add", "-A");
  git(FV, "commit", "-qm", "advice");
  const reviewer = (extra) => ({ name: "perf", model: "sonnet", skill: null, instructions: "BLOCK-ME", focus: "speed", rating: "r", blocking: "the number of [major] findings", ...extra });
  setCfg({ review: { reviewers: [reviewer({ advisory: true })] } });
  let rv = run(R, "review-worktree", FV);
  check(rv.status === 0 && /✓ review: perf: 1 finding\(s\) to consider \(advice only\)/.test(rv.stdout), "an advisory reviewer's findings don't block", rv.stdout.slice(-400));
  rmSync(p(CD, "workflow-reviews", git(FV, "rev-parse", "HEAD^{tree}")), { recursive: true, force: true });
  setCfg({ review: { reviewers: [reviewer({ name: "perf2" })] } });
  rv = run(R, "review-worktree", FV);
  check(rv.status === 1 && /✗ review: perf2: 1 blocking/.test(rv.stdout), "the same finding blocks from a normal reviewer", rv.stdout.slice(-400));
  writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));

  // Design reviewers read the spec beside the spec reviewer.
  check(lib.DEFAULTS.review.specReviewers.map((r) => r.name).join() === "security,architecture,clean-code,performance", "four design reviewers read every spec by default");
  const specRec = lib.readJson(p(CD, "workflow-reviews", `spec-${git(R, "rev-parse", "feat/api:specs/feat/api.md")}`, "receipt.json"));
  check(specRec?.reviewers?.map((r) => r.name).join() === "spec,security,architecture,clean-code,performance" && specRec.reviewers.every((r) => r.sessionId),
    "the spec receipt records the spec reviewer and every design reviewer", JSON.stringify(specRec?.reviewers?.map((r) => r.name)));
  check(calls.some((c) => c.argv.includes("review: architecture (spec of feat/api)")), "design reviewers run as named sessions");
  check(evs.some((e) => e.stage === "spec" && e.reviewer === "security" && e.target === "feat/api"), "each design reviewer's verdict is logged");
  check(dash.buildState(R, lib.loadConfig(R)).features.find((f) => f.feature === "feat/api")?.specReviewers?.length === 5, "dashboard: the spec review lists its reviewers");

  const FD = p(W, "feat-design");
  git(R, "worktree", "add", "-q", "-b", "feat/design", FD, "main");
  write(p(FD, "specs", "feat", "design.md"), SPEC.replace("Engine", "Design"));
  const designer = (extra) => ({ name: "arch", model: "sonnet", skill: null, instructions: "BLOCK-ME {spec}", focus: "fit", rating: "r", blocking: "the number of [blocking] findings", ...extra });
  setCfg({ review: { specReviewers: [designer()] } });
  let sr = run(R, "review-plan", "spec", FD);
  check(sr.status === 1 && /✗ arch: 1 blocking/.test(sr.stdout) && /## arch reviewer on the design/.test(sr.stdout) && !sr.stdout.includes("approve feat/design"),
    "a design reviewer's blocking finding holds up the spec", sr.stdout.slice(-500));
  setCfg({ review: { specReviewers: [designer({ advisory: true })] } });
  sr = run(R, "review-plan", "spec", FD);
  check(sr.status === 0 && /✓ arch: 1 finding\(s\) to consider \(advice only\)/.test(sr.stdout) && sr.stdout.includes("approve feat/design"), "advice from a design reviewer doesn't", sr.stdout.slice(-500));
  setCfg({ review: { specReviewers: [designer()] } });
  const before = readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").length;
  write(p(FV, "specs", "fix", "advice.md"), NOTE.replace("Typo", "Advice again"));
  sr = run(R, "review-plan", "spec", FV);
  const noteCalls = readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").length - before;
  check(sr.status === 0 && noteCalls === 1, "small-change notes skip the design reviewers", `${noteCalls} call(s)\n${sr.stdout.slice(-300)}`);
  writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));

  // Fix rounds: only the reviewers that need it run again.
  const callCount = () => readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").filter(Boolean).length;
  const rr = (name, instructions) => ({ name, model: "sonnet", skill: null, instructions, focus: "f", rating: "r", blocking: "the number of [blocking] findings" });
  setCfg({ review: { reviewers: [rr("strict", "BLOCK-IF-BAD"), rr("calm", "look"), rr("security", "look")] } });
  const FR = p(W, "fix-rounds");
  git(R, "worktree", "add", "-q", "-b", "fix/rounds", FR, "main");
  write(p(FR, "specs", "fix", "rounds.md"), NOTE.replace("Typo", "Rounds"));
  run(R, "review-plan", "spec", FR);
  owner("approve fix/rounds");
  write(p(FR, "tests", "rounds.test.ts"), "ok");
  write(p(FR, "src", "rounds.ts"), "export const r = 1; // BAD\nexport const s = 2;\n");
  git(FR, "add", "-A");
  git(FR, "commit", "-qm", "round 1");
  let n0 = callCount();
  let fr = run(R, "review-worktree", FR);
  check(fr.status === 1 && callCount() - n0 === 3 && /✗ review: strict: 1 blocking/.test(fr.stdout), "round 1: every reviewer runs", fr.stdout.slice(-400));
  write(p(FR, "src", "rounds.ts"), "export const r = 1;\nexport const s = 2;\n");
  git(FR, "commit", "-qam", "fix");
  n0 = callCount();
  fr = run(R, "review-worktree", FR);
  check(fr.status === 0 && callCount() - n0 === 2 && /✓ review: calm: passed at [0-9a-f]{12}; not run again: the fix since then is 2 line\(s\) in 1 file\(s\)/.test(fr.stdout),
    "a small fix reruns only the failed reviewer and security; the others' passes carry over", fr.stderr + fr.stdout.slice(-500));
  const frRec = lib.readJson(p(CD, "workflow-reviews", git(FR, "rev-parse", "HEAD^{tree}"), "receipt.json"));
  check(frRec.reviewers.find((r) => r.name === "calm").carried && frRec.reviewers.find((r) => r.name === "strict").ran, "the receipt says which passes were carried");
  // Round 3 touches a file no reviewer has seen: everyone runs again.
  write(p(FR, "src", "extra.ts"), "export const e = 1; // BAD\n");
  git(FR, "add", "-A");
  git(FR, "commit", "-qm", "new file");
  n0 = callCount();
  fr = run(R, "review-worktree", FR);
  check(callCount() - n0 === 3 && !fr.stdout.includes("not run again"), "a fix that touches a new file reruns every reviewer", fr.stdout.slice(-400));
  setCfg({ review: { reviewers: [rr("strict", "BLOCK-IF-BAD"), rr("calm", "look"), rr("security", "look")], fixRounds: { maxLines: 0 } } });
  write(p(FR, "src", "extra.ts"), "export const e = 1;\n");
  git(FR, "commit", "-qam", "fix 2");
  n0 = callCount();
  fr = run(R, "review-worktree", FR);
  check(fr.status === 0 && callCount() - n0 === 3, "fixRounds.maxLines 0 reruns every reviewer", fr.stdout.slice(-300));
  writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));
}
check(/\*\*correctness\*\*: Tag every finding \[critical\]/.test(srM) && srM.includes("**performance** (advice only, never blocks)"),
  "the rules give implementers what each code reviewer blocks on");

// ---------- N. /workflow-gates:setup (setup-project.mjs) ----------

section("N. setup from a Claude session");
{
  const setupCmd = `node ${q(script("setup-project"))}`;
  const runSetup = (dir) => node(dir, [script("setup-project")], { CLAUDE_PROJECT_DIR: dir });
  const newRepo = (name, branch = "main") => {
    const d = p(TMP, name);
    mkdirSync(d, { recursive: true });
    git(d, "init", "-q", "-b", branch);
    git(d, "config", "commit.gpgsign", "false");
    return d;
  };
  const readCfg = (d) => JSON.parse(readFileSync(p(d, ".claude", "workflow.json"), "utf8"));

  // A Node project using pnpm, whose origin's default branch is "trunk" while "work" is checked out.
  const NODE = newRepo("setup-node", "work");
  write(p(NODE, "package.json"), JSON.stringify({ name: "x", scripts: { test: "vitest", typecheck: "tsc", lint: "eslint ." } }));
  write(p(NODE, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  write(p(NODE, "src", "app", "a.ts"), "export const a = 1;\n");
  write(p(NODE, "tests", "a.test.ts"), "test\n");
  write(p(NODE, "vite.config.ts"), "export default {};\n");
  write(p(NODE, ".github", "x.js"), "x\n");
  write(p(NODE, "README.md"), "# x\n");
  git(NODE, "add", "-A");
  git(NODE, "commit", "-qm", "init");
  git(NODE, "update-ref", "refs/remotes/origin/trunk", "HEAD");
  git(NODE, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
  write(p(NODE, "staged-elsewhere.txt"), "not part of setup\n");
  git(NODE, "add", "staged-elsewhere.txt");

  expect("allowed", "no config: the gate lets Claude run setup", bash(setupCmd, NODE), {}, NODE);
  const r1 = runSetup(NODE);
  check(r1.status === 0, "setup runs in a Node project", r1.stderr + r1.stdout);
  const c1 = readCfg(NODE);
  check(c1.mainBranch === "trunk", "main branch: origin's default wins over the current branch", c1.mainBranch);
  check(c1.testCommand === "pnpm test", "test command from the lockfile", c1.testCommand);
  check(c1.staticChecks.npmScripts.length === 0 && c1.staticChecks.commands.map((c) => c.command).join() === "pnpm run typecheck,pnpm run lint",
    "static checks: typecheck and lint through pnpm", JSON.stringify(c1.staticChecks));
  check(c1.structure.codeFolders.join() === "src/,tests/" && c1.structure.codeFiles.join() === "vite.config.ts",
    "code folders from tracked files (gate folders left out)", JSON.stringify(c1.structure));
  check(c1.code.extensions.length === template.code.extensions.length, "keeps the full default code-extension list");
  check(!!lib.resolveConfig(c1, NODE), "the written config loads");
  const s1 = JSON.parse(readFileSync(p(NODE, ".claude", "settings.json"), "utf8"));
  check(s1.enabledPlugins["workflow-gates@workflow-gates-marketplace"] === true && s1.permissions.deny.includes("Edit(/.claude/**)"), "settings turn the plugin on with the deny list");
  const committedFiles = git(NODE, "show", "--name-only", "--format=", "HEAD").split("\n").sort();
  check(committedFiles.join() === [".claude/settings.json", ".claude/workflow.json", ".githooks/reference-transaction", ".githooks/reference-transaction.mjs", ".gitignore", "CLAUDE.md"].sort().join(),
    "commits exactly the files it wrote", committedFiles.join());
  check(git(NODE, "diff", "--cached", "--name-only") === "staged-elsewhere.txt", "other staged files stay staged and uncommitted");
  check(git(NODE, "config", "core.hooksPath") === null, "never turns the git hook on");
  check(r1.stdout.includes(`${q(script("init"))} --set-hooks-path`) && /own terminal/.test(r1.stdout), "prints the optional git-hook command for the owner's terminal");

  const before = readFileSync(p(NODE, ".claude", "workflow.json"), "utf8");
  const r2 = runSetup(NODE);
  check(r2.status === 1 && /already has \.claude\/workflow\.json/.test(r2.stderr) && readFileSync(p(NODE, ".claude", "workflow.json"), "utf8") === before,
    "refuses when a config exists and changes nothing", r2.stderr);
  expect("blocked", "config exists: the gate blocks Claude from running setup", bash(setupCmd, NODE), {}, NODE);
  expect("blocked", "config exists: the gate blocks Claude from running init", bash(`node ${q(script("init"))} --set-hooks-path`, NODE), {}, NODE);

  // A Go project on master, with existing settings to merge into.
  const GO = newRepo("setup-go", "master");
  write(p(GO, "go.mod"), "module x\n");
  write(p(GO, "cmd", "x", "main.go"), "package main\n");
  write(p(GO, "internal", "y", "y_test.go"), "package y\n");
  write(p(GO, ".claude", "settings.json"), JSON.stringify({
    model: "opus", enabledPlugins: { "other@market": true }, permissions: { allow: ["Bash(go test:*)"], deny: ["Read(.env)", "Edit(/.claude/**)"] },
  }));
  git(GO, "add", "-A");
  git(GO, "commit", "-qm", "init");
  const r3 = runSetup(GO);
  check(r3.status === 0, "setup runs in a Go project", r3.stderr + r3.stdout);
  const c3 = readCfg(GO);
  check(c3.mainBranch === "master" && c3.testCommand === "go test ./..." && c3.staticChecks.commands.some((c) => c.command === "go vet ./...") &&
    c3.staticChecks.npmScripts.length === 0, "Go: master, go test, go vet", JSON.stringify([c3.mainBranch, c3.testCommand, c3.staticChecks]));
  check(c3.structure.codeFolders.join() === "cmd/,internal/", "Go: code folders", c3.structure.codeFolders.join());
  const s3 = JSON.parse(readFileSync(p(GO, ".claude", "settings.json"), "utf8"));
  check(s3.model === "opus" && s3.enabledPlugins["other@market"] === true && s3.enabledPlugins["workflow-gates@workflow-gates-marketplace"] === true &&
    s3.permissions.allow[0] === "Bash(go test:*)" && s3.permissions.deny[0] === "Read(.env)" &&
    s3.permissions.deny.filter((d) => d === "Edit(/.claude/**)").length === 1 && s3.permissions.deny.includes("Edit(**/.git/**)"),
    "merges into existing settings, keeping every other key and no duplicate denies", JSON.stringify(s3));

  // Settings that aren't valid JSON: nothing is written.
  const BAD = newRepo("setup-bad-settings");
  write(p(BAD, ".claude", "settings.json"), "{ nope");
  const r4 = runSetup(BAD);
  check(r4.status === 1 && /not valid JSON/.test(r4.stderr) && !existsSync(p(BAD, ".claude", "workflow.json")) && !existsSync(p(BAD, "CLAUDE.md")),
    "refuses invalid settings JSON before writing anything", r4.stderr);

  // Python detection, and an empty repo.
  const PY = newRepo("setup-py");
  write(p(PY, "pyproject.toml"), "[tool.ruff]\nline-length = 100\n[tool.mypy]\nstrict = true\n");
  write(p(PY, "app", "core.py"), "x = 1\n");
  write(p(PY, "tests", "test_core.py"), "def test_x(): pass\n");
  git(PY, "add", "-A");
  const d5 = (await import(p(PLUGIN, "scripts", "lib", "setup.mjs"))).detectProject(PY);
  check(d5.testCommand === "python -m pytest" && d5.staticChecks.commands.map((c) => c.name).join() === "ruff,mypy" && d5.testFolders.join() === "tests/",
    "Python: pytest, ruff and mypy, tests folder", JSON.stringify(d5));
  const EMPTY = newRepo("setup-empty");
  const r6 = runSetup(EMPTY);
  const c6 = readCfg(EMPTY);
  check(r6.status === 0 && c6.mainBranch === "main" && c6.testCommand === null && c6.structure.codeFolders.length === 0 && /none found/.test(r6.stdout),
    "empty repo: main, no test command, no folder rule", r6.stderr + r6.stdout);
  check(runSetup(W).status === 1, "refuses outside a git repo");
}

// ---------- P. spec review rounds (review.specReview) ----------

section("P. fewer tokens in spec reviews");
if (win) {
  skipped("spec review rounds (need the fake reviewer)");
} else {
  const RENV = { PATH: `${p(TMP, "fakebin")}${path.delimiter}${ENV.PATH}` };
  const run = (cwd, name, ...args) => node(cwd, [script(name), ...args], RENV);
  const calls = () => readFileSync(p(TMP, "claude-calls.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const designer = (name, extra) => ({ name, model: "sonnet", skill: null, instructions: `look ${name}`, focus: "f", rating: "r", blocking: "the number of [blocking] findings", ...extra });
  const useCfg = (specReview, specReviewers = [designer("d1"), designer("d2", { instructions: "SPECFILE={spec} IF=D2BAD" }), designer("perf", { advisory: true })]) =>
    setCfg({ review: { plan: { spec: { model: "opus", instructions: "SPECFILE={spec} IF=LEADBAD" } }, specReviewers, specReview } });
  let n = 0;
  const feature = (text) => {
    const name = `feat/sr${++n}`;
    const dir = p(W, `sr${n}`);
    git(R, "worktree", "add", "-q", "-b", name, dir, "main");
    const f = { name, dir, spec: p(dir, "specs", "feat", `sr${n}.md`), n };
    put(f, text);
    return f;
  };
  // Each feature's spec is unique: reviews are keyed by the spec's exact text.
  const put = (f, text) => write(f.spec, `${text}\nFeature sr${f.n}.\n`);
  const review = (f) => {
    const before = calls().length;
    const r = run(R, "review-plan", "spec", f.dir);
    return { ...r, ran: calls().slice(before) };
  };

  // 3. The size limit fails a long spec before any reviewer runs.
  useCfg({});
  const big = feature(SPEC + "more detail\n".repeat(320));
  let r = review(big);
  check(r.status === 1 && /is \d+ lines; the limit is 300/.test(r.stdout) && r.ran.length === 0, "a spec over 300 lines fails at once, with no AI reviewer run", r.stdout.slice(-300));
  useCfg({ maxLines: 0 });
  check(review(big).ran.length > 0, "maxLines 0: no size limit");

  // 2. Design reviewers wait for the spec reviewer.
  useCfg({});
  const f2 = feature(SPEC + "LEADBAD\n");
  r = review(f2);
  check(r.status === 1 && r.ran.length === 1 && /design reviewers \(d1, d2, perf\): not run yet/.test(r.stdout),
    "while the spec reviewer blocks, the design reviewers don't run", `${r.ran.length} run(s)\n${r.stdout.slice(-300)}`);
  put(f2, SPEC);
  r = review(f2);
  check(r.status === 0 && r.ran.length === 4 && r.stdout.includes(`approve ${f2.name}`), "once it passes, they all run and the review passes", r.stdout.slice(-300));
  check(/Start a NEW planner for the fixes/.test(review(feature(SPEC + "LEADBAD\n")).stdout), "a failed round says to start a new planner for the fixes");
  useCfg({ designAfterSpec: false });
  check(review(feature(SPEC + "LEADBAD\n")).ran.length === 4, "designAfterSpec false: everyone runs in parallel as before");

  // 4. After maxRounds failed rounds the review stops until the owner types "continue <feature>".
  useCfg({ maxRounds: 2 });
  const f4 = feature(SPEC + "LEADBAD 1\n");
  review(f4);
  put(f4, SPEC + "LEADBAD 2\n");
  r = review(f4);
  check(r.status === 1 && r.stdout.includes(`continue ${f4.name}`), "the last allowed round tells Claude to stop and ask the owner", r.stdout.slice(-300));
  put(f4, SPEC + "LEADBAD 3\n");
  r = review(f4);
  check(r.status === 1 && r.ran.length === 0 && /has failed 2 round\(s\) in a row, so it has stopped/.test(r.stderr), "then the review refuses to run", r.stderr + r.stdout.slice(-200));
  check(owner("continue working on it") === "" && owner("continue feat/other") === "", "\"continue\" is an ordinary message unless it names a paused feature");
  expect("blocked", "an agent can't send \"continue <feature>\"", { tool_name: "SendMessage", tool_input: { to: "main", message: `continue ${f4.name}` }, cwd: R });
  expect("allowed", "agents can still say \"continue with ticket 02\"", { tool_name: "SendMessage", tool_input: { to: "impl", message: "continue with ticket 02" }, cwd: R });
  const cont = owner(`continue ${f4.name}`);
  check(cont.includes("2 more spec review round(s) allowed"), "the owner's continue allows more rounds", cont);
  r = review(f4);
  check(r.ran.length === 1, "after continue the review runs again");
  put(f4, SPEC);
  r = review(f4);
  check(r.status === 0, "a passing round resets the count");
  check(lib.readJson(lib.specRoundsFile(R, lib.loadConfig(R), f4.name))?.failed === 0, "the rounds record is back at 0 failed");

  // 5. carryOverLines: a design reviewer that passed isn't run again after a small spec change.
  useCfg({ carryOverLines: 5 });
  const f5 = feature(SPEC + "D2BAD\n");
  r = review(f5);
  check(r.status === 1 && r.ran.length === 4, "round 1: everyone runs, d2 blocks", r.stdout.slice(-300));
  put(f5, SPEC + "fixed\n");
  r = review(f5);
  const names = r.ran.map((c) => c.reviewer).sort().join();
  check(r.status === 0 && names === "d2,spec" && /✓ d1: passed on spec [0-9a-f]{8}; not run again: the spec changed by 2 line\(s\)/.test(r.stdout),
    "round 2: the passes of d1 and perf carry over; the spec reviewer and d2 run", `${names}\n${r.stdout.slice(-400)}`);
  useCfg({});
  const f5b = feature(SPEC + "D2BAD\n");
  review(f5b);
  put(f5b, SPEC + "fixed\n");
  check(review(f5b).ran.length === 4, "carryOverLines 0 (the default): every reviewer runs again");

  // Security: a binary-looking change never lets a pass carry over (git would report "-" counts).
  useCfg({ carryOverLines: 5 });
  const f5c = feature(SPEC + "D2BAD\n");
  review(f5c);
  put(f5c, SPEC + "fixed\0\n");
  check(review(f5c).ran.length === 4, "a spec that looks binary to git runs every reviewer again");

  // Security: a project doc that is a link can't be pinned to its content, so no pass carries over.
  if (!win) {
    const f5d = feature(SPEC + "D2BAD\n");
    const docTarget = p(TMP, "linked-claude.md");
    write(docTarget, readFileSync(p(f5d.dir, "CLAUDE.md"), "utf8"));
    rmSync(p(f5d.dir, "CLAUDE.md"));
    symlinkSync(docTarget, p(f5d.dir, "CLAUDE.md"));
    review(f5d);
    put(f5d, SPEC + "fixed\n");
    write(docTarget, "the rules changed behind the link\n");
    check(review(f5d).ran.length === 4, "a project doc that is a link: every reviewer runs again");
    rmSync(p(f5d.dir, "CLAUDE.md"));
    git(f5d.dir, "checkout", "--", "CLAUDE.md");
  }

  // Security: going back to a version that passed doesn't clear the failed rounds.
  useCfg({ maxRounds: 2 });
  const f7 = feature(SPEC);
  check(review(f7).status === 0, "round 1 passes");
  put(f7, SPEC + "LEADBAD 1\n"); review(f7);
  put(f7, SPEC + "LEADBAD 2\n"); review(f7);
  put(f7, SPEC);
  r = review(f7);
  check(r.status === 0 && r.ran.length === 0 && /Already reviewed and passed/.test(r.stdout), "the version that passed still shows as passed", r.stdout.slice(-200));
  put(f7, SPEC + "LEADBAD 3\n");
  r = review(f7);
  check(r.status === 1 && r.ran.length === 0 && /so it has stopped/.test(r.stderr), "but the review stays stopped until the owner's continue", r.stderr + r.stdout.slice(-200));

  // Security: reviewers read a frozen copy, so editing the spec mid-review can't change what they read.
  // The spec reviewer edits the worktree spec; the design reviewer would block if it read that edit.
  const f8 = feature(SPEC);
  const blob8 = git(f8.dir, "hash-object", f8.spec);
  setCfg({ review: { plan: { spec: { model: "opus", instructions: `APPENDTO=${f8.spec} SPECFILE={spec} IF=LEADBAD` } },
    specReviewers: [designer("d1", { instructions: "SPECFILE={spec} IF=swapped" })], specReview: {} } });
  r = review(f8);
  const rec8 = lib.readJson(lib.planReceipt(R, lib.loadConfig(R), "spec", blob8));
  check(r.status === 0 && readFileSync(f8.spec, "utf8").includes("swapped") && rec8?.passed && rec8.specBlob === blob8,
    "reviewers read a frozen copy: an edit during the review doesn't change what they read", r.stderr + r.stdout.slice(-300));

  // Carry-over counts the change against the frozen copy, not the worktree (edited here mid-review).
  const f9 = feature(SPEC + "D2BAD\n");
  useCfg({ carryOverLines: 2 });
  review(f9);
  put(f9, SPEC + "fixed\n");
  setCfg({ review: { plan: { spec: { model: "opus", instructions: `APPENDTO=${f9.spec} SPECFILE={spec} IF=LEADBAD` } },
    specReviewers: [designer("d1"), designer("d2", { instructions: "SPECFILE={spec} IF=D2BAD" }), designer("perf", { advisory: true })], specReview: { carryOverLines: 2 } } });
  r = review(f9);
  check(r.status === 0 && /✓ d1: passed on spec [0-9a-f]{8}; not run again: the spec changed by 2 line/.test(r.stdout),
    "carry-over measures the frozen copy, not a worktree edited during the review", r.stdout.slice(-400));

  // One review of a feature at a time: a live lock refuses; a lock left by a dead process is taken over.
  useCfg({});
  const fL = feature(SPEC);
  const lockFile = lib.specRoundsFile(R, lib.loadConfig(R), fL.name).replace(/\.json$/, ".lock");
  mkdirSync(path.dirname(lockFile), { recursive: true });
  writeFileSync(lockFile, String(process.pid));
  r = review(fL);
  check(r.status === 1 && r.ran.length === 0 && /Another review of feat\/sr\d+ is running/.test(r.stderr), "a second review of the same feature waits for the first", r.stderr);
  writeFileSync(lockFile, "999999");
  r = review(fL);
  check(r.status === 0 && !existsSync(lockFile), "a lock left by a process that is gone is taken over, and released after", r.stderr + r.stdout.slice(-200));
  // The spec reviewer and the design reviewers get the spec's text in their prompts.
  const lastPrompts = readFileSync(p(TMP, "claude-prompts.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).slice(-4);
  check(lastPrompts.length === 4 && lastPrompts.every((x) => x.prompt.includes(`----- BEGIN specs/feat/sr${fL.n}.md -----`) && x.prompt.includes(`Feature sr${fL.n}.`) && /VERDICT: blocking=<[^>]+> owner_decisions=<[^>]+>\s*$/.test(x.prompt)),
    "every spec reviewer is given the spec word for word, with the VERDICT line still last");

  // The Plans tab shows the version the review read; a newer, unreviewed edit is flagged as a draft.
  useCfg({});
  const fP = feature(SPEC);
  check(review(fP).status === 0, "a spec passes its review");
  const reviewedText = readFileSync(fP.spec, "utf8");
  const planOf = () => dash.listPlans(R, lib.loadConfig(R)).features.find((f) => f.feature === fP.name);
  let pl = planOf();
  check(pl?.spec.source === "reviewed" && pl.spec.text === reviewedText && pl.spec.draft === false && /What the customer gets/.test(pl.spec.brief ?? ""),
    "plans tab: the reviewed version, with the reviewer's brief", JSON.stringify(pl?.spec ?? null).slice(0, 300));
  put(fP, SPEC + "an unreviewed change\n");
  pl = planOf();
  check(pl.spec.text === reviewedText && pl.spec.draft === true, "plans tab: an unreviewed edit shows as a draft; the reviewed text stays");

  // The spec review reads only a plain file: a link or a pipe in its place is refused before any reviewer.
  if (!win) {
    const fX = feature(SPEC);
    const target = p(TMP, "elsewhere-spec.md");
    write(target, readFileSync(fX.spec, "utf8"));
    rmSync(fX.spec);
    symlinkSync(target, fX.spec);
    r = review(fX);
    check(r.status === 1 && r.ran.length === 0 && /must be a plain file/.test(r.stderr), "the spec review refuses a spec that is a link", r.stderr);
    rmSync(fX.spec);
    spawnSync("mkfifo", [fX.spec]);
    const piped = spawnSync(process.execPath, [script("review-plan"), "spec", fX.dir], { env: { ...ENV, ...RENV }, encoding: "utf8", timeout: 20_000 });
    check(piped.status === 1 && /must be a plain file/.test(piped.stderr), "the spec review refuses a pipe at once instead of hanging", piped.error?.message ?? piped.stderr);
    rmSync(fX.spec);
  }

  // 6. designModel and skipAdvisory.
  useCfg({ designModel: "haiku", skipAdvisory: true });
  r = review(feature(SPEC));
  const models = r.ran.filter((c) => c.reviewer !== "spec").map((c) => c.argv[c.argv.indexOf("--model") + 1]);
  check(r.status === 0 && r.ran.length === 3 && !r.ran.some((c) => c.reviewer === "perf") && models.every((m) => m === "haiku"),
    "designModel runs every design reviewer on that model; skipAdvisory skips performance", JSON.stringify(r.ran.map((c) => c.reviewer)));
  const rules = JSON.parse(runHook("session-rules", { cwd: R }, { project: R }).stdout).hookSpecificOutput.additionalContext;
  check(rules.includes("d1 (haiku)") && !rules.includes("perf (") && /A spec over 300 lines fails at once/.test(rules) && /A new planner for every fix round/.test(rules),
    "the rules show the spec review settings and the fresh-planner rule");
  let bad = "";
  try { lib.resolveConfig({ review: { specReview: { maxRounds: -1 } } }, R); } catch (e) { bad = e.message; }
  check(/review\.specReview/.test(bad), "a bad specReview value breaks the config (fails closed)");
  writeFileSync(cfgFile, JSON.stringify(baseCfg, null, 2));
}

// ---------- O. the dashboard as a background service ----------

section("O. dashboard started at session start");
{
  const DB = p(TMP, "dash-svc");
  mkdirSync(DB);
  git(DB, "init", "-q", "-b", "main");
  setupProject(DB);
  const svc = await import(p(PLUGIN, "scripts", "lib", "dashboard-service.mjs"));
  const dbCfgFile = p(DB, ".claude", "workflow.json");
  const setDash = (dashboard) => {
    const c = JSON.parse(readFileSync(dbCfgFile, "utf8"));
    writeFileSync(dbCfgFile, JSON.stringify({ ...c, dashboard }, null, 2));
    return lib.loadConfig(DB);
  };
  const started = new Set(); // pids to kill if a check fails half-way
  process.on("exit", () => { for (const pid of started) try { process.kill(pid); } catch {} });
  const session = (env = {}) => JSON.parse(runHook("session-rules", { cwd: DB }, { project: DB, env }).stdout);
  const urlIn = (text) => text?.match(/http:\/\/127\.0\.0\.1:(\d+)\//)?.[0] ?? null;
  const getStatus = (url, pathname = "/") => new Promise((resolve) => {
    http.get(new URL(pathname, url), (res) => { res.resume(); resolve(res.statusCode); }).on("error", () => resolve(0));
  });

  let dcfg = setDash({ autoStart: true, port: 0 });
  const s1 = session();
  const url1 = urlIn(s1.systemMessage);
  const st1 = svc.readState(dcfg);
  if (st1) started.add(st1.pid);
  check(!!url1 && /^workflow-gates: dashboard at http/.test(s1.systemMessage), "session start shows the dashboard address", s1.systemMessage);
  check(url1 && (await getStatus(url1)) === 200, "the dashboard answers at that address");
  const ctx1 = s1.hookSpecificOutput?.additionalContext ?? "";
  check(ctx1.includes(url1) && ctx1.includes(svc.stopCommand(dcfg)) && ctx1.includes("You are the orchestrator"), "the rules give Claude the address and the owner's stop command");
  const s2 = session();
  check(urlIn(s2.systemMessage) === url1 && svc.readState(dcfg)?.pid === st1?.pid, "the next session reuses the running dashboard", s2.systemMessage);

  const manual = node(DB, [script("dashboard"), DB]);
  check(manual.status === 0 && /already running/.test(manual.stdout) && manual.stdout.includes(url1), "running it by hand shows the running one instead of a second", manual.stdout + manual.stderr);
  expect("blocked", "agents can't stop the dashboard", bash(`node ${q(script("dashboard"))} ${q(DB)} --stop`, DB), {}, DB);

  const stop1 = node(DB, [script("dashboard"), DB, "--stop"]);
  check(stop1.status === 0 && /Stopped the dashboard/.test(stop1.stdout) && (await getStatus(url1)) === 0 && !existsSync(svc.stateFile(dcfg)),
    "--stop stops it and clears its record", stop1.stdout + stop1.stderr);
  check(/No dashboard is running/.test(node(DB, [script("dashboard"), DB, "--stop"]).stdout), "--stop with nothing running says so");

  // Typing "dashboard" shows the address, starting it again if it was stopped; Claude never sees the message.
  const typeIt = (prompt, env = {}) => runHook("owner-commands", { prompt, cwd: DB }, { project: DB, env }).stdout;
  const d1 = JSON.parse(typeIt("dashboard") || "{}");
  const urlD = urlIn(d1.reason);
  const stD = svc.readState(dcfg);
  if (stD) started.add(stD.pid);
  check(d1.decision === "block" && urlD && /started it again/.test(d1.reason) && (await getStatus(urlD)) === 200,
    "typing dashboard starts a stopped dashboard and shows its address", JSON.stringify(d1));
  const d2 = JSON.parse(typeIt("/workflow-gates:dashboard") || "{}");
  check(d2.decision === "block" && urlIn(d2.reason) === urlD && !/started it again/.test(d2.reason) && svc.readState(dcfg)?.pid === stD?.pid,
    "/workflow-gates:dashboard shows the running one's address", JSON.stringify(d2));
  check(typeIt("open the dashboard please") === "" && typeIt("dashboard", { [dcfg.reviewerEnv]: "1" }) === "",
    "other messages, and reviewer sessions, are left alone");
  check(/type "dashboard" any time/.test(session().systemMessage ?? ""), "session start says how to see the address again");
  node(DB, [script("dashboard"), DB, "--stop"]);

  const rev = session({ [dcfg.reviewerEnv]: "1" });
  check(!/dashboard/.test(rev.systemMessage ?? "") && !existsSync(svc.stateFile(dcfg)), "headless reviewer sessions don't start it");
  dcfg = setDash({ autoStart: false });
  const off = session();
  check(!/dashboard/.test(off.systemMessage ?? "") && !existsSync(svc.stateFile(dcfg)), "dashboard.autoStart false: not started");

  // A stale record (dead process) is not trusted; a busy port moves on to the next one.
  const busy = http.createServer((q2, r2) => r2.end("someone else")).listen(0, "127.0.0.1");
  await new Promise((r) => busy.on("listening", r));
  const busyPort = busy.address().port;
  dcfg = setDash({ autoStart: true, port: busyPort });
  svc.writeState(dcfg, { pid: 999999, port: busyPort, url: `http://127.0.0.1:${busyPort}/` });
  const s3 = session();
  const url3 = urlIn(s3.systemMessage);
  const st3 = svc.readState(dcfg);
  if (st3) started.add(st3.pid);
  check(url3 && Number(new URL(url3).port) > busyPort && st3?.pid !== 999999 && (await getStatus(url3, "/api/state")) === 200,
    "ignores a stale record and takes the next free port when its port is busy", s3.systemMessage);
  // The page's Stop button: only the dashboard's own page may send it.
  const post = (url, headers) => new Promise((resolve) => {
    const u = new URL("/api/stop", url);
    const req = http.request({ host: "127.0.0.1", port: u.port, path: u.pathname, method: "POST", headers }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", () => resolve(0));
    req.end();
  });
  const own = `http://127.0.0.1:${new URL(url3).port}`;
  check((await post(url3, {})) === 403, "Stop without the page's header is refused");
  check((await post(url3, { origin: "https://evil.example", "x-workflow-gates": "stop" })) === 403, "Stop from another website is refused");
  check((await post(url3, { origin: own })) === 403, "Stop without the custom header is refused (a plain form post)");
  check((await getStatus(url3, "/api/state")) === 200, "the dashboard still runs after refused stops");
  check((await post(url3, { origin: own, "x-workflow-gates": "stop" })) === 200, "the page's Stop button stops it");
  await new Promise((r) => setTimeout(r, 400));
  check((await getStatus(url3, "/api/state")) === 0 && !existsSync(svc.stateFile(dcfg)), "after Stop: no server and no record left");
  const page = readFileSync(p(PLUGIN, "dashboard", "app.js"), "utf8");
  check(page.includes('"x-workflow-gates": "stop"') && readFileSync(p(PLUGIN, "dashboard", "index.html"), "utf8").includes('id="stop"'), "the page has the Stop button and sends the header");
  busy.close();
  check(lib.resolveConfig({ dashboard: { port: 4400 } }, DB).dashboard.autoStart === true, "dashboard options merge with the defaults");
  let badPort = "";
  try { lib.resolveConfig({ dashboard: { port: "x" } }, DB); } catch (e) { badPort = e.message; }
  check(/dashboard\.port/.test(badPort), "a bad dashboard port breaks the config (fails closed)");
}

console.log(`\npassed=${pass} failed=${fail} skipped=${skip}`);
process.exit(fail ? 1 : 0);
