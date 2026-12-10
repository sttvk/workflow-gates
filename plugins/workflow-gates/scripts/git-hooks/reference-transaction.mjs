// Git reference-transaction hook (installed by the workflow-gates plugin's init.mjs into the
// project's .githooks/): the main branch may only point at code that passed review.
//
// Git calls this with the state ("preparing" | "prepared" | "committed" | "aborted")
// and, on stdin, one "<old> <new> <ref>" line per ref being changed. A non-zero
// exit while "prepared" cancels the whole change. This covers every way main
// can move: merge, fast-forward, squash commit, reset, cherry-pick, update-ref.
//
// "Reviewed" means: a receipt exists for the exact file contents (tree hash) main would
// point at, in <git common dir>/<recordsPrefix>-reviews/<tree>/receipt.json. The plugin's
// review-worktree.mjs and apply-gates.mjs write receipts.
//
// Deleting main is allowed (git pack-refs/gc look exactly like a delete), but
// once main has existed, creating it again needs a review like any other move.
//
// Self-contained on purpose: it doesn't depend on where the plugin is installed. It reads
// mainBranch and recordsPrefix from the main checkout's .claude/workflow.json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const state = process.argv[2];
if (state !== "prepared" && state !== "committed") process.exit(0);

const cwd = process.cwd();
const fail = (msg) => {
  process.stderr.write(`\n[review gate] ${msg}\n\n`);
  process.exit(1);
};
const git = (args) => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

// The project's settings, from the main checkout (git lists it first). A broken file fails closed.
const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const main = (git(["worktree", "list", "--porcelain"]) ?? "").match(/^worktree (.+)$/m)?.[1];
const configFile = main && path.join(main, ".claude", "workflow.json");
let cfg = {};
if (configFile && existsSync(configFile)) {
  try { cfg = JSON.parse(readFileSync(configFile, "utf8")); } catch { fail(`${configFile} is not valid JSON, so the main branch can't be checked.`); }
}
const mainBranch = cfg.mainBranch ?? "main";
const prefix = cfg.recordsPrefix ?? "workflow";
if (!common || !/^[\w.-]+$/.test(prefix)) fail("can't find the git folder or the records prefix is invalid.");
const reviews = path.join(common, `${prefix}-reviews`);
const marker = path.join(reviews, "main-has-existed");
const isZero = (oid) => /^0+$/.test(oid);

const updates = readFileSync(0, "utf8").split("\n").filter(Boolean).map((l) => l.split(" "));

for (const [, newOid, ref] of updates) {
  // Lower case: on macOS and Windows "refs/heads/Main" is the same file as "refs/heads/main".
  if (ref.toLowerCase() !== `refs/heads/${mainBranch}`.toLowerCase() || isZero(newOid)) continue; // deletes are harmless

  // After the change is done: remember that main exists, so it can't be recreated freely.
  if (state === "committed") {
    if (!existsSync(marker)) {
      mkdirSync(path.dirname(marker), { recursive: true });
      writeFileSync(marker, new Date().toISOString());
    }
    continue;
  }

  // Compare with where main points right now; git's <old> can be all zeros when unchecked.
  const current = git(["rev-parse", "--verify", "-q", `refs/heads/${mainBranch}`]);
  if (newOid === current) continue;                   // not a move (e.g. pack-refs rewriting it)
  if (!current && !existsSync(marker)) continue;      // the repo's very first commit

  // No override variable: an agent could set one through quoting tricks or a fake terminal.
  // In an emergency the owner turns the hook off for one command (see the plugin README).
  const tree = git(["rev-parse", `${newOid}^{tree}`]);
  const receiptFile = tree && path.join(reviews, tree, "receipt.json");
  let receipt = null;
  try { receipt = JSON.parse(readFileSync(receiptFile, "utf8")); } catch { /* no receipt */ }

  if (!receipt?.passed) {
    fail(
      `${mainBranch} can only move to reviewed code, and tree ${String(tree).slice(0, 12)} has no passing review.\n` +
        `  1. Rebase the branch onto ${mainBranch}:   git rebase ${mainBranch}\n` +
        "  2. Review it:   node <workflow-gates plugin>/scripts/review-worktree.mjs <worktree>\n" +
        "  3. Merge it:    node <workflow-gates plugin>/scripts/merge.mjs <branch>\n" +
        "Emergency only (the owner, in their own terminal): see 'Emergency bypass' in the plugin README"
    );
  }
}
process.exit(0);
