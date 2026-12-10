// OWNER ONLY. Set a project up for the workflow-gates plugin. Run it in the project's main
// checkout, in your own terminal window (it refuses to run inside a Claude session).
//
//   node <plugin>/scripts/init.mjs [--set-hooks-path] [--update-git-hook]
//
// Writes, only where missing: .claude/workflow.json, .claude/settings.json, CLAUDE.md,
// .githooks/reference-transaction(.mjs), and the staging folder in .gitignore.
//   --set-hooks-path   also run `git config core.hooksPath <main checkout>/.githooks`
//   --update-git-hook  replace .githooks/reference-transaction(.mjs) with this plugin version's
// Then review .claude/workflow.json, commit the new files on main, and restart Claude Code.
import path from "node:path";
import { startedByClaude } from "../hooks/lib.mjs";
import { setupProject } from "./lib/setup.mjs";

const die = (msg) => { console.error(`✗ ${msg}`); process.exit(1); };
const why = startedByClaude();
if (why) die(`init must be run by the owner in their own terminal window: ${why}.`);

try {
  const log = setupProject(path.resolve(process.cwd()), {
    setHooksPath: process.argv.includes("--set-hooks-path"),
    updateGitHook: process.argv.includes("--update-git-hook"),
  });
  for (const line of log) console.log(line);
  console.log("\nNext: check .claude/workflow.json, commit these files on main, and restart Claude Code.");
} catch (err) {
  die(err.message);
}
