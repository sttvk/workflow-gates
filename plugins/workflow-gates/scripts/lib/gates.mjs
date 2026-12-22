// Shared by review-gates.mjs and apply-gates.mjs: what is staged, its exact hash, and applying it.
//
// Proposed project gate files live in <stagingDir>/ (git-ignored) at their real paths,
// e.g. gate-staging/.claude/workflow.json replaces .claude/workflow.json.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { git, currentBranch, isGateFile, planReceipt, readJson, readPlainFileWithMode, recordsDir, reviewDir } from "../../hooks/lib.mjs";

/** --staging <dir> from the arguments, else <root>/<stagingDir>. */
export function stagingDir(root, cfg, argv) {
  const i = argv.indexOf("--staging");
  return path.resolve(i >= 0 ? argv[i + 1] : path.join(root, cfg.stagingDir));
}

/** Every file under `dir` as relative paths with forward slashes (sorted), skipping .git and OS clutter. */
export function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules" || e.name === ".DS_Store") continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else out.push(path.relative(dir, full).split(path.sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

/** Staged files as repo-relative paths (sorted). Throws if one isn't a gate file. */
export function stagedFiles(staging, cfg) {
  const out = listFiles(staging);
  const notGates = out.filter((f) => !isGateFile(f, cfg));
  if (notGates.length) throw new Error(`only gate files belong in ${cfg.stagingDir}/: ${notGates.join(", ")}`);
  return out;
}

/**
 * The staged change read once: each file's bytes and one hash over every path and its contents.
 * Review and apply both use these bytes (never a second read), and each must be a plain file: a
 * link would be reviewed as a link but applied as whatever it points to. Throws otherwise.
 */
export function snapshotStaged(staging, files) {
  const out = files.map((f) => {
    const read = readPlainFileWithMode(path.join(staging, f));
    if (read === null) throw new Error(`${f} in the staging folder must be a plain file, not a link or anything else.`);
    // Only two modes, as git has: 755 if executable, else 644. The reviewer sees which in its diff.
    return { file: f, bytes: read.bytes, mode: read.executable ? 0o755 : 0o644 };
  });
  // Each entry stands alone (path, its own content hash, mode), so no two different sets of files share a hash.
  const listing = out.map(({ file, bytes, mode }) => [file, createHash("sha256").update(bytes).digest("hex"), mode.toString(8)]);
  return { files: out, hash: createHash("sha256").update(JSON.stringify(listing)).digest("hex") };
}

/** One hash for the exact staged change: every path and its contents. Throws as snapshotStaged does. */
export const stagedHash = (staging, files) => snapshotStaged(staging, files).hash;

/**
 * OWNER ONLY (apply-gates.mjs checks who runs it). Copies the reviewed staged files into the
 * main checkout and commits them on main with a receipt for that exact tree, so the git hook
 * accepts the commit. Throws with the reason when it refuses. Returns log lines.
 */
export function applyGates(root, cfg, staging, { acceptWeakening = false, commit = true } = {}) {
  const log = [];
  const files = stagedFiles(staging, cfg);
  if (!files.length) throw new Error(`Nothing staged in ${staging}.`);
  const snapshot = snapshotStaged(staging, files);
  const hash = snapshot.hash;

  const review = readJson(planReceipt(root, cfg, "gates", hash));
  const sameFiles = JSON.stringify(review?.files ?? null) === JSON.stringify(files);
  if (!review || !sameFiles) throw new Error("These staged files haven't been reviewed (or changed since). Ask Claude to run review-gates.mjs.");
  if (review.weakens > 0 && !acceptWeakening) {
    throw new Error(`The gate reviewer found ${review.weakens} change(s) that weaken a check. ` +
      `Read ${path.join(reviewDir(root, cfg, `gates-${hash}`), "gates-review.md")}, and if you agree, rerun with --accept-weakening.`);
  }

  // The bytes that were hashed and checked against the review, not a second read of the staging folder.
  for (const { file, bytes, mode } of snapshot.files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), bytes);
    chmodSync(path.join(root, file), mode);
  }
  const hook = path.join(root, ".githooks", "reference-transaction");
  if (existsSync(hook)) chmodSync(hook, 0o755);
  log.push(`✓ Applied ${files.length} gate file(s).`);

  if (commit) {
    if (currentBranch(root) !== cfg.mainBranch) {
      log.push(`Not on ${cfg.mainBranch}, so not committed. Commit these files on ${cfg.mainBranch} yourself.`);
    } else if (git(["rev-parse", "-q", "--verify", "HEAD"], root) === null) {
      log.push(`${cfg.mainBranch} has no commits yet, so not committed. Make the first commit yourself.`);
    } else if (git(["diff", "--cached", "--name-only"], root)) {
      log.push(`Other changes are staged on ${cfg.mainBranch}, so not committed. Unstage them, then commit these files yourself.`);
    } else {
      // The gate review is this commit's review: a receipt for the exact tree being committed,
      // so the main-branch git hook accepts it without any bypass.
      spawnSync("git", ["add", "--", ...files], { cwd: root, stdio: "ignore" });
      const tree = git(["write-tree"], root);
      mkdirSync(reviewDir(root, cfg, tree), { recursive: true });
      writeFileSync(path.join(reviewDir(root, cfg, tree), "receipt.json"), JSON.stringify({
        passed: true, kind: "gates", gateReview: hash, weakens: review.weakens, tree, at: new Date().toISOString(),
      }, null, 2));
      const msg = `Apply gate change ${hash.slice(0, 12)} (gate review: ${review.weakens} weakening)`;
      const c = spawnSync("git", ["commit", "-q", "-m", msg], { cwd: root, encoding: "utf8" });
      log.push(c.status === 0 ? `✓ Committed on ${cfg.mainBranch}: ${msg}` : `✗ Commit failed; the files are applied but not committed.\n${c.stderr}`);
    }
  }

  // If main already exists, record it, so deleting and recreating main later also needs a review.
  if (git(["rev-parse", "-q", "--verify", `refs/heads/${cfg.mainBranch}`], root)) {
    const marker = path.join(recordsDir(root, cfg, "reviews"), "main-has-existed");
    mkdirSync(path.dirname(marker), { recursive: true });
    if (!existsSync(marker)) writeFileSync(marker, new Date().toISOString());
  }
  if (staging === path.join(root, cfg.stagingDir)) rmSync(staging, { recursive: true, force: true });
  return log;
}
