// OWNER ONLY. Apply the reviewed gate change in the staging folder. Claude is blocked from running this.
//
//   node <plugin>/scripts/apply-gates.mjs [--accept-weakening] [--no-commit] [--staging <dir>]
//
// Run it in the project's main checkout, in your own terminal window. Refuses unless
// review-gates.mjs reviewed these exact files. If the reviewer found a change that weakens a
// check, it also needs --accept-weakening. Then it copies the files in and commits them on main
// with a receipt for that exact tree (gate changes are reviewed here, not by review-worktree.mjs).
import { startedByClaude, logEvent } from "../hooks/lib.mjs";
import { applyGates, stagingDir } from "./lib/gates.mjs";
import { die, openProject } from "./lib/project.mjs";

const why = startedByClaude();
if (why) die(`apply-gates must be run by the owner in their own terminal window: ${why}.`);

const { root, cfg } = openProject(process.cwd());
const flag = (f) => process.argv.includes(f);
try {
  const log = applyGates(root, cfg, stagingDir(root, cfg, process.argv), {
    acceptWeakening: flag("--accept-weakening"), commit: !flag("--no-commit"),
  });
  for (const line of log) console.log(line);
  logEvent(root, cfg, { kind: "gates", script: "apply-gates", decision: "allow", reason: log.join("\n") });
} catch (err) {
  logEvent(root, cfg, { kind: "gates", script: "apply-gates", decision: "refused", reason: err.message });
  die(err.message);
}
