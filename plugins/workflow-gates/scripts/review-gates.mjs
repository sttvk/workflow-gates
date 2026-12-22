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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { planReceipt, reviewDir, logEvent, PLUGIN_ROOT } from "../hooks/lib.mjs";
import { listFiles, stagingDir, stagedFiles, snapshotStaged } from "./lib/gates.mjs";
import { runReview } from "./lib/reviewers.mjs";
import { die, openProject } from "./lib/project.mjs";

const { root, cfg } = openProject(process.cwd());
const pluginAt = process.argv.indexOf("--plugin");

let files, hash, diff, what;
if (pluginAt >= 0) {
  // A new plugin version against the installed one.
  const proposed = path.resolve(process.argv[pluginAt + 1] ?? die("Give the new plugin folder after --plugin."));
  if (!existsSync(path.join(proposed, ".claude-plugin", "plugin.json"))) die(`${proposed} is not a plugin folder (no .claude-plugin/plugin.json).`);
  files = [...new Set([...listFiles(proposed), ...listFiles(PLUGIN_ROOT)])].sort();
  const h = createHash("sha256");
  for (const f of files) h.update(f + "\0").update(existsSync(path.join(proposed, f)) ? readFileSync(path.join(proposed, f)) : "<deleted>").update("\0");
  hash = `plugin-${h.digest("hex")}`;
  diff = spawnSync("git", ["diff", "--no-index", "--", PLUGIN_ROOT, proposed], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout;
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
  const proposedDir = path.join(reviewDir(root, cfg, `gates-${hash}`), "proposed");
  diff = snapshot.files.map(({ file, bytes }) => {
    const copy = path.join(proposedDir, file);
    mkdirSync(path.dirname(copy), { recursive: true });
    writeFileSync(copy, bytes);
    const live = path.join(root, file);
    const before = existsSync(live) ? live : "/dev/null"; // a new file shows in full
    const run = spawnSync("git", ["diff", "--no-index", "--text", "--no-ext-diff", "--no-textconv", "--", before, copy], { encoding: "utf8" });
    return (run.stdout || `(no change: ${file})`).replaceAll(copy, path.join(staging, file));
  }).join("\n");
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
