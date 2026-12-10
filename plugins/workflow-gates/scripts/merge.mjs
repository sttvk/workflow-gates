// Move main forward to a branch that passed review. The only way Claude merges.
//
//   node <plugin>/scripts/merge.mjs <branch>
//
// Fast-forward only, so main ends up with exactly the reviewed files. The git hook
// (.githooks/reference-transaction.mjs) checks the receipt again on its own.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { git, reviewDir, worktreeOf, readJson, scriptCmd, logEvent } from "../hooks/lib.mjs";
import { die, openProject } from "./lib/project.mjs";

/** git with its output shown, so a refusal from the review gate is visible. */
const run = (args, cwd) => spawnSync("git", args, { cwd, stdio: "inherit" }).status === 0;

const branch = process.argv[2] ?? die(`Usage: ${scriptCmd("merge")} <branch>`);
const { root, cfg } = openProject(process.cwd());
const main = cfg.mainBranch;
const refuse = (msg) => {
  logEvent(root, cfg, { kind: "merge", script: "merge", target: branch, decision: "refused", reason: msg });
  die(msg);
};
if (branch === main) refuse(`Name the branch to merge into ${main}.`);
git(["rev-parse", "-q", "--verify", `refs/heads/${branch}`], root) ?? refuse(`No branch named ${branch}.`);

const tree = git(["rev-parse", `${branch}^{tree}`], root);
if (!readJson(path.join(reviewDir(root, cfg, tree), "receipt.json"))?.passed) {
  refuse(`${branch} has no passing review for its current code. Run review-worktree.mjs on it first.`);
}
if (git(["merge-base", "--is-ancestor", main, branch], root) === null) {
  refuse(`${branch} is behind ${main}. Rebase it (git rebase ${main} in its worktree), review it again, then merge.`);
}

const mainWorktree = worktreeOf(root, main);
let ok;
if (mainWorktree) {
  // main is checked out: update it there so its files match.
  if (git(["status", "--porcelain", "--untracked-files=no"], mainWorktree)) {
    refuse(`The main checkout (${mainWorktree}) has uncommitted changes. They must be moved to a branch first.`);
  }
  ok = run(["merge", "--ff-only", branch], mainWorktree);
} else {
  // main isn't checked out anywhere: fast-forward the branch pointer only.
  ok = run(["fetch", "-q", ".", `${branch}:${main}`], root);
}
if (!ok) refuse("git refused the fast-forward (see git's message above).");
logEvent(root, cfg, { kind: "merge", script: "merge", target: branch, tree, decision: "allow", reason: `${main} moved to ${git(["rev-parse", "--short", main], root)}` });
console.log(`✓ ${main} is now at ${git(["rev-parse", "--short", main], root)} (${branch}).`);
console.log(`Rebase the other open ticket branches onto ${main} before reviewing them.`);
