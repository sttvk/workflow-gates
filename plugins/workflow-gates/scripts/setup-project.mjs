// Set a project up for the workflow-gates plugin from a Claude session (/workflow-gates:setup).
// Claude runs it with the Bash tool in the project's main checkout:
//
//   node <plugin>/scripts/setup-project.mjs
//
// It detects the main branch, test command, static checks and code folders; writes
// .claude/workflow.json; merges the plugin and its deny list into .claude/settings.json; writes
// CLAUDE.md, the git hook copy and the .gitignore line where missing; and commits only those files.
// It refuses when the project already has a config (and from then on the gate blocks agents from
// running it). It never turns the git hook on: that stays the owner's step, in their own terminal.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { git, mainCheckout, SCRIPTS_DIR } from "../hooks/lib.mjs";
import { setupFromSession } from "./lib/setup.mjs";

const die = (msg) => { console.error(`✗ Setup stopped: ${msg}`); process.exit(1); };
const start = path.resolve(process.env.CLAUDE_PROJECT_DIR || process.cwd());
const root = mainCheckout(start) ?? start;

let result;
try {
  result = setupFromSession(root);
} catch (err) {
  die(err.message);
}
const { log, written, detected: d } = result;

console.log(`workflow-gates setup for ${root}\n`);
console.log("Detected:");
console.log(`  main branch:   ${d.mainBranch}`);
console.log(`  test command:  ${d.testCommand ?? "none found (set testCommand in .claude/workflow.json)"}`);
const checks = [...d.staticChecks.npmScripts.map((s) => `npm run ${s}`), ...d.staticChecks.commands.map((c) => c.command)];
console.log(`  static checks: ${checks.join(", ") || "none found"}`);
console.log(`  code folders:  ${[...d.codeFolders, ...d.codeFiles].join(", ") || "none yet (no folder rule)"}`);
console.log(`  test folders:  ${d.testFolders.join(", ") || "none found"}`);
console.log("");
for (const line of log) console.log(line);

// Commit only the files this run wrote; anything else staged stays as it was.
let committed = null;
try {
  const run = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  run(["add", "--", ...written]);
  run(["commit", "-q", "-m", "Set up workflow-gates", "--", ...written]);
  committed = git(["rev-parse", "--short", "HEAD"], root);
} catch (err) {
  console.log(`\n✗ Could not commit (${String(err.stderr || err.message).trim().split("\n").pop()}).`);
  console.log(`  The files are written. Commit them yourself: git add ${written.join(" ")} && git commit -m "Set up workflow-gates"`);
}
const branch = git(["symbolic-ref", "-q", "--short", "HEAD"], root);
if (committed) {
  console.log(`\n✓ committed ${written.length} file(s) as ${committed} on ${branch ?? "a detached HEAD"}`);
  if (branch !== d.mainBranch) console.log(`  Note: that is not ${d.mainBranch}. Bring the commit to ${d.mainBranch} before turning the git hook on.`);
}

console.log(`
Next:
  1. Restart Claude Code (or type /clear) so the workflow rules load. The session then starts the
     read-only dashboard in the background and shows its address (http://127.0.0.1:...).
  2. Optional, recommended: turn on the git hook that keeps unreviewed code off ${d.mainBranch}.
     The owner runs this in their own terminal (not in Claude), in ${root}:
       node "${path.join(SCRIPTS_DIR, "init.mjs")}" --set-hooks-path
  3. To change a setting later, ask Claude for a gate change; .claude/ is now protected.`);
process.exit(committed ? 0 : 1);
