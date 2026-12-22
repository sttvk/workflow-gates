// Review a proposed change to the gates before the owner applies it.
//
//   node <plugin>/scripts/review-gates.mjs [--staging <dir>]   project gate files staged in <stagingDir>/
//   node <plugin>/scripts/review-gates.mjs --plugin <dir>      a new version of this plugin (its source folder)
//
// A reviewer compares the proposal with the live gates and explains each change in plain words,
// tagging anything that loosens a check [weakens]. The owner reads only that summary.
// Project gate files: the owner then runs apply-gates.mjs, which refuses changes nobody reviewed.
// A plugin version: the owner bumps its version and updates the plugin (see the README); the
// review is advice for that decision, nothing applies it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { planReceipt, reviewDir, logEvent, PLUGIN_ROOT, readPlainFileWithMode, existsAt } from "../hooks/lib.mjs";
import { listFiles, stagingDir, stagedFiles, snapshotStaged } from "./lib/gates.mjs";
import { runReview } from "./lib/reviewers.mjs";
import { die, openProject } from "./lib/project.mjs";

const { root, cfg } = openProject(process.cwd());
const pluginAt = process.argv.indexOf("--plugin");

/**
 * `git diff --no-index` of two paths, as the reviewer reads it. Run in `dir` (a fresh, empty folder
 * outside any repository) with no inherited GIT_* settings, no system, global or repository config
 * and no attributes, so nothing outside these two paths can change what the diff shows. Returns the
 * diff ("" when the two are the same); stops the review if git fails or the output is cut off.
 */
function isolatedDiff(dir, left, right, extra = []) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  Object.assign(env, { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ATTR_NOSYSTEM: "1", GIT_CEILING_DIRECTORIES: path.dirname(dir), GIT_DIR: path.join(dir, "no-repo") });
  const run = spawnSync("git", ["-c", "core.attributesFile=/dev/null", "diff", "--no-index", "--text", "--no-ext-diff", "--no-textconv", ...extra, "--", left, right],
    { cwd: dir, env, encoding: "utf8", maxBuffer: 256 << 20 });
  // Status 0 is no change, 1 is a diff; anything else (or a cut-off output) means the reviewer can't see it all.
  if (run.error || (run.status !== 0 && run.status !== 1)) die(`Couldn't show the change to ${right} in full: ${run.error?.message ?? run.stderr}`);
  return run.status === 0 ? "" : run.stdout;
}

let files, hash, diff, what;
if (pluginAt >= 0) {
  // A new plugin version against the installed one.
  const proposed = path.resolve(process.argv[pluginAt + 1] ?? die("Give the new plugin folder after --plugin."));
  if (!existsSync(path.join(proposed, ".claude-plugin", "plugin.json"))) die(`${proposed} is not a plugin folder (no .claude-plugin/plugin.json).`);
  files = [...new Set([...listFiles(proposed), ...listFiles(PLUGIN_ROOT)])].sort();
  // Each entry stands alone (path and its own content hash), so no two different versions share a hash.
  const listing = files.map((f) => {
    const full = path.join(proposed, f);
    const read = readPlainFileWithMode(full);
    if (read === null && existsAt(full)) die(`${f} in the new plugin folder must be a plain file, not a link or anything else.`);
    return [f, read ? createHash("sha256").update(read.bytes).digest("hex") : null, read?.executable ?? null];
  });
  hash = `plugin-${createHash("sha256").update(JSON.stringify(listing)).digest("hex")}`;
  const empty = mkdtempSync(path.join(os.tmpdir(), "gate-diff-"));
  try {
    diff = isolatedDiff(empty, PLUGIN_ROOT, proposed);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  what = `a new version of the workflow-gates plugin (installed: ${PLUGIN_ROOT}, proposed: ${proposed})`;
} else {
  const staging = stagingDir(root, cfg, process.argv);
  try {
    files = stagedFiles(staging, cfg);
  } catch (err) {
    die(err.message);
  }
  if (!files.length) die(`Nothing staged in ${staging}. Put proposed gate files there at their real paths.`);
  // Read once: the hash, the reviewer's diff and (later) the apply all use these exact bytes.
  let snapshot;
  try {
    snapshot = snapshotStaged(staging, files);
  } catch (err) {
    die(err.message);
  }
  hash = snapshot.hash;
  // The diff the reviewer judges: each staged file, as copied into the review's records, against the live one (or new).
  // Both sides are copied into a fresh folder outside the project, as a/<file> and b/<file>, and diffed
  // there by those names (see isolatedDiff): git's output is shown as it is, never edited afterwards.
  const proposedDir = path.join(reviewDir(root, cfg, `gates-${hash}`), "proposed");
  const sides = mkdtempSync(path.join(os.tmpdir(), "gate-diff-"));
  try {
    diff = snapshot.files.map(({ file, bytes, mode }) => {
      const copy = path.join(proposedDir, file);
      mkdirSync(path.dirname(copy), { recursive: true });
      writeFileSync(copy, bytes);
      chmodSync(copy, mode);
      const side = (ab, b, m) => {
        const full = path.join(sides, ab, file);
        mkdirSync(path.dirname(full), { recursive: true });
        writeFileSync(full, b);
        chmodSync(full, m);
        return `${ab}/${file}`;
      };
      const after = side("b", bytes, mode);
      const live = readPlainFileWithMode(path.join(root, file));
      if (live === null && existsAt(path.join(root, file))) die(`${file} in the project is not a plain file, so the change to it can't be shown in full.`);
      const before = live ? side("a", live.bytes, live.executable ? 0o755 : 0o644) : "/dev/null"; // a new file shows in full
      return isolatedDiff(sides, before, after, ["--no-prefix"]) || `(no change: ${file})`;
    }).join("\n");
  } finally {
    rmSync(sides, { recursive: true, force: true });
  }
  what = "the project's gate files";
}
if (!diff.trim()) die("The proposal is identical to what is live; nothing to review.");

const outDir = reviewDir(root, cfg, `gates-${hash}`);
mkdirSync(outDir, { recursive: true });
const r = cfg.review.plan.gates;
const prompt = [
  r.instructions,
  `You are an independent reviewer. You must not edit any files. The change is to ${what}. ` +
    "The proposed change, as a diff from the live files:",
  "```diff\n" + diff + "\n```",
  "The last line of your answer must be exactly: VERDICT: weakens=<number of [weakens] changes>",
].join("\n\n");

console.log(`Reviewing ${files.length} gate file(s) (${hash.slice(0, 19)}) [${r.model}]\n`);
const { output, verdict, sessionId } = await runReview({ name: "gates", model: r.model, prompt, cwd: root, outDir, keys: ["weakens"], cfg, label: pluginAt >= 0 ? "gates (plugin version)" : "gates",
  meta: { target: "the gate change", script: "review-gates" } });
if (!verdict) die(`The reviewer gave no VERDICT line, so it can't be trusted. Report: ${path.join(outDir, "gates-review.md")}`);

writeFileSync(planReceipt(root, cfg, "gates", hash), JSON.stringify({
  kind: "gates", hash, files, weakens: verdict.weakens, passed: verdict.weakens === 0, at: new Date().toISOString(), sessionId, model: r.model,
}, null, 2));
logEvent(root, cfg, {
  kind: "review", script: pluginAt >= 0 ? "review-gates --plugin" : "review-gates", reviewer: "gates", model: r.model, session: sessionId ?? null,
  target: files.join(", "), hash,
  decision: verdict.weakens === 0 ? "pass" : "fail", reason: `${verdict.weakens} change(s) weaken a check`,
});

console.log(output.trim());
console.log(`\nReport: ${path.join(outDir, "gates-review.md")}`);
const apply = `node "${path.join(PLUGIN_ROOT, "scripts", "apply-gates.mjs")}"`;
if (pluginAt >= 0) {
  console.log(verdict.weakens === 0
    ? "\n✓ No check gets weaker. Give the owner the summary above; they bump the plugin version and update it themselves."
    : `\n⚠ ${verdict.weakens} change(s) weaken a check. Tell the owner which ones and why, in plain words, before they update the plugin.`);
} else {
  console.log(verdict.weakens === 0
    ? `\n✓ No check gets weaker. Give the owner the summary above and ask them to run, in their own terminal:\n  ${apply}`
    : `\n⚠ ${verdict.weakens} change(s) weaken a check. Tell the owner which ones and why, in plain words. ` +
      `They apply it only if they agree, in their own terminal:\n  ${apply} --accept-weakening`);
}
