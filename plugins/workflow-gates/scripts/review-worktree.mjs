// Review one ticket branch and, if everything passes, write the receipt that lets
// the git hook move main to this exact code.
//
//   node <plugin>/scripts/review-worktree.mjs [worktree-path]
//
// Checks, in order: clean and rebased on main -> no gate files changed -> approved spec,
// ticket and reviewed tickets -> tests changed and passing -> static checks -> AI reviewers
// from .claude/workflow.json (parallel, headless, read-only, fixed models; only if everything
// before passed, to save usage). A reviewer passes with 0 blocking findings and 0 open owner decisions.
// Small changes (smallChanges.prefixes) also have a size limit.
// After a rebase that leaves the branch's own change identical (same git patch-id, same spec,
// ticket, docs and reviewer prompt), an AI reviewer's earlier pass is reused instead of run again
// (reuseReviewsAfterRebase). Tests and static checks always run again.
// In a fix round, a reviewer that passed before is carried over instead of run again when the fix
// since its own last real run is small and only in files it already reviewed (review.fixRounds).
// Reports and the receipt go to <.git>/<prefix>-reviews/<tree-hash>/, shared by all worktrees.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  git, currentBranch, reviewDir, specPaths, featureOf, ticketOf, ticketFile, planChecks,
  isGuarded, isTest, isGateFile, detectTestCommand, readJson, scriptCmd, logEvent, needsTestFirst, isSmallChange, recordsDir,
} from "../hooks/lib.mjs";
import { runStaticChecks } from "./lib/static-checks.mjs";
import { fill, runReview } from "./lib/reviewers.mjs";
import { die, openProject } from "./lib/project.mjs";

// ---------- 1. what are we reviewing? ----------

const { root, cfg } = openProject(process.argv[2] ?? process.cwd());
const main = cfg.mainBranch;
const branch = currentBranch(root);
if (!branch || branch === main) die(`Run this on a ticket branch or worktree, not ${main}.`);
if (git(["status", "--porcelain"], root)) die("Commit all changes first. Only committed code can be reviewed.");
if (git(["merge-base", "--is-ancestor", main, "HEAD"], root) === null) {
  die(`Branch is behind ${main}. Run \`git rebase ${main}\` first, so the reviewed code is exactly what lands on ${main}.`);
}

const head = git(["rev-parse", "HEAD"], root);
const tree = git(["rev-parse", "HEAD^{tree}"], root);
const outDir = reviewDir(root, cfg, tree);
const receiptFile = path.join(outDir, "receipt.json");
if (readJson(receiptFile)?.passed) {
  console.log(`✓ Already reviewed and passed: ${receiptFile}`);
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });
console.log(`Reviewing ${branch} @ ${head.slice(0, 12)} (tree ${tree.slice(0, 12)})\n`);

// The branch's previous review, for fix rounds: reviews/branches/<hash of branch>.json points to it.
const pointerFile = path.join(recordsDir(root, cfg, "reviews"), "branches", `${createHash("sha256").update(branch).digest("hex").slice(0, 32)}.json`);
const previous = (() => {
  const p = readJson(pointerFile);
  const r = p?.tree && p.tree !== tree ? readJson(path.join(reviewDir(root, cfg, p.tree), "receipt.json")) : null;
  return r?.branch === branch ? r : null;
})();

const fixes = new Map(); // fixSince() results by basis commit

const checks = [];
const record = (name, ok, detail) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "✓" : "✗"} ${name}: ${detail}`);
};

const changed = (git(["diff", "--name-only", `${main}...HEAD`], root) ?? "").split("\n").filter(Boolean);
const codeChanged = changed.some((f) => isGuarded(f, cfg)); // code, scripts, or project/test config
const feature = featureOf(branch, cfg);
const { spec, tickets } = specPaths(feature, cfg);
const small = isSmallChange(branch, cfg);
// A small change's note plays the ticket's part for the reviewers.
const ticket = small ? spec : ticketOf(branch, cfg) && ticketFile(root, feature, ticketOf(branch, cfg), cfg);

// ---------- 2. gates, plan, tests ----------

const gateChanges = changed.filter((f) => isGateFile(f, cfg));
record("gate files", gateChanges.length === 0, gateChanges.length
  ? `gate files may only change through ${cfg.stagingDir}/ and apply-gates.mjs: ${gateChanges.join(", ")}`
  : "unchanged");

// A docs-only branch with no spec (e.g. a README fix) needs no plan; anything else does.
if (codeChanged || git(["cat-file", "-e", `HEAD:${spec}`], root) !== null) {
  for (const c of planChecks(root, branch, cfg, { committed: true, code: codeChanged })) record(c.name, c.ok, c.detail);
} else {
  record("plan", true, "no code and no spec on this branch, so no plan is needed");
}

if (codeChanged) {
  if (changed.some((f) => needsTestFirst(f, cfg))) {
    const testsChanged = changed.some((f) => isTest(f, cfg));
    record("tests written", testsChanged, testsChanged ? "test files changed" : "code changed but no test file did");
  } else {
    record("tests written", true, "only config changed, so no new test is required (the tests still run)");
  }

  const command = detectTestCommand(root, cfg);
  if (!command) {
    record("tests pass", false, "code changed but there is no test command (set testCommand in .claude/workflow.json)");
  } else {
    const run = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", timeout: 900_000 });
    writeFileSync(path.join(outDir, "tests.log"), `${run.stdout ?? ""}${run.stderr ?? ""}`);
    record("tests pass", run.status === 0, `\`${command}\` exit ${run.status ?? "timeout"} (log: tests.log)`);
  }
} else {
  record("tests", true, "no code or config changes, so no tests required");
}

if (small) {
  // Tests and lockfiles don't count: a dependency bump or a well-tested fix stays small.
  const { maxFiles, maxLines } = cfg.smallChanges;
  let files = 0, lines = 0;
  for (const row of (git(["diff", "--numstat", `${main}...HEAD`], root) ?? "").split("\n").filter(Boolean)) {
    const [add, del, file] = row.split("\t");
    if (isTest(file, cfg) || cfg.re.uncounted.some((re) => re.test(file)) || file === spec) continue;
    files++;
    lines += (Number(add) || 0) + (Number(del) || 0); // "-" for binary files counts as 0 lines, 1 file
  }
  record("small change size", files <= maxFiles && lines <= maxLines,
    `${files} file(s), ${lines} line(s) changed outside tests (limit ${maxFiles} and ${maxLines})` +
      (files <= maxFiles && lines <= maxLines ? "" : `. Too big for the small-change lane: plan it as a feature (spec and tickets).`));
}

// ---------- 3. static checks ----------

const hasSpec = existsSync(path.join(root, spec));
for (const c of runStaticChecks(root, changed, spec, cfg, small ? cfg.smallChanges.sections : undefined)) {
  if (c.name === "spec sections" && !hasSpec && !codeChanged) continue; // docs-only branch
  record(c.name, c.ok, c.detail);
}

// ---------- 4. AI reviewers ----------

// Free checks first: if any failed, don't spend usage on reviews that must be redone anyway.
const cheapFailed = checks.some((c) => !c.ok);
const reviews = await Promise.all(cfg.review.reviewers.map((r) => {
  if (cheapFailed) return { name: r.name, model: r.model, advisory: !!r.advisory, ok: false, detail: "not run: fix the checks above first" };
  if (r.paths && !changed.some((f) => r.paths.some((p) => f.startsWith(p)))) {
    return { name: r.name, model: r.model, advisory: !!r.advisory, ok: true, detail: `skipped: nothing changed under ${r.paths.join(", ")}` };
  }
  return reviewCode(r);
}));
for (const r of reviews) {
  record(`review: ${r.name}`, r.ok, r.detail);
  if (r.ran || r.reused || r.carried) {
    logEvent(root, cfg, {
      kind: "review", script: "reviewer", reviewer: r.name, model: r.model, target: branch, branch, tree,
      session: r.sessionId ?? null, decision: r.ok ? "pass" : "fail", reason: r.detail,
    });
  }
}

// ---------- 5. receipt ----------

const passed = checks.every((c) => c.ok);
// Which reviewer ran in which Claude session, so people can open each one's report and transcript.
// basis: the commit the reviewer last really judged (fix rounds measure from there).
const reviewers = reviews.map(({ name, model, ok, advisory, detail, sessionId, report, reused, ran, carried, basis, promptKey }) =>
  ({ name, model: model ?? null, ok, advisory: !!advisory, detail, sessionId: sessionId ?? null, report: report ?? null,
    reused: !!reused, ran: !!ran, carried: !!carried, basis: basis ?? null, promptKey: promptKey ?? null }));
writeFileSync(receiptFile, JSON.stringify({ passed, branch, head, tree, at: new Date().toISOString(), checks, reviewers }, null, 2));
mkdirSync(path.dirname(pointerFile), { recursive: true });
writeFileSync(pointerFile, JSON.stringify({ branch, tree, at: new Date().toISOString() }, null, 2));
logEvent(root, cfg, {
  kind: "review", script: "review-worktree", target: branch, branch, tree, decision: passed ? "pass" : "fail",
  reason: checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join("\n") || "every check passed",
});

console.log(`\nReports: ${outDir}`);
const decisions = reviews.some((r) => r.decisions > 0);
console.log(passed
  ? `\n✓ PASSED. Merge it with: ${scriptCmd("merge")} ${branch}`
  : decisions
    ? "\n✗ FAILED with open owner decisions. Ask the owner each [owner-decision] question from the reports in plain business terms, record their answers in the spec's Owner Decisions section (this needs a new spec review and approval), then review again."
    : "\n✗ FAILED. Fix the items above, commit, and run this review again.");
process.exit(passed ? 0 : 1);

// ---------- helpers ----------

/**
 * Run one code reviewer with its skill or, without one, its own "instructions".
 * Each reviewer defines in .claude/workflow.json how it rates findings and which ones block.
 */
async function reviewCode({ name, model, skill, instructions, focus, rating, blocking, advisory = false }) {
  if (!skill && !instructions) {
    return { name, ok: false, detail: `not configured. Set "skill" or "instructions" for "${name}" in .claude/workflow.json` };
  }
  const values = { spec, tickets, ticket: ticket || "(no ticket)", docs: cfg.projectDocs.join(", ") || "none listed" };
  const what = `branch "${branch}" against ${main} (the changes in \`git diff ${main}...HEAD\`)`;
  const prompt = [
    skill ? `Use the ${skill} skill to review ${what}.` : `Review ${what}.`,
    fill(instructions, values),
    `Focus on ${fill(focus, values)}.`,
    advisory ? "Your findings are advice: the implementer fixes the cheap ones, and they don't hold up the merge. Owner decisions still go to the owner." : null,
    "You are an independent reviewer. You did not write this code, and you must not edit any files.",
    rating,
    cfg.ownerDecisions,
    `The last line of your answer must be exactly: VERDICT: blocking=<${blocking}> owner_decisions=<the number of [owner-decision] items>`,
  ].filter(Boolean).join("\n");
  const docs = [spec, ticket, "CLAUDE.md", ...cfg.projectDocs].filter(Boolean)
    .map((d) => `${d}=${git(["rev-parse", "-q", "--verify", `HEAD:${d}`], root) ?? "-"}`);
  const promptKey = createHash("sha256").update(JSON.stringify({ model, prompt, docs })).digest("hex");
  const base = { name, model, advisory, promptKey };

  const reuseFile = cfg.reuseReviewsAfterRebase ? reuseKey(model, prompt) : null;
  const earlier = reuseFile && readJson(reuseFile);
  if (earlier?.passed) {
    return {
      ...base, ok: true, decisions: 0, reused: true, sessionId: earlier.sessionId ?? null, report: null, basis: head,
      detail: `${earlier.detail}; reused: the same change passed before the rebase (tree ${earlier.tree.slice(0, 12)})`,
    };
  }
  const carried = carryOver(name, promptKey);
  if (carried) return { ...base, ...carried };

  const { verdict, sessionId, report } = await runReview({
    name, model, prompt, cwd: root, outDir, keys: ["blocking", "owner_decisions"], cfg, label: `${name} (${branch})`,
    meta: { target: branch, branch, script: "reviewer" },
  });
  if (!verdict) return { ...base, ran: true, basis: head, sessionId, report, ok: false, detail: `no VERDICT line, so it can't be trusted (report: ${report})` };
  const { blocking: b, owner_decisions: d } = verdict;
  // An advisory reviewer (e.g. performance) never blocks on its findings, only on owner decisions.
  const ok = advisory ? d === 0 : b === 0 && d === 0;
  const detail = advisory
    ? `${b} finding(s) to consider (advice only), ${d} owner decision(s) [${model}] (report: ${report})`
    : `${b} blocking, ${d} owner decision(s) [${model}] (report: ${report})`;
  if (reuseFile && ok) {
    mkdirSync(path.dirname(reuseFile), { recursive: true });
    writeFileSync(reuseFile, JSON.stringify({ passed: true, reviewer: name, tree, detail, sessionId, at: new Date().toISOString() }, null, 2));
  }
  return { ...base, ran: true, basis: head, sessionId, report, ok, decisions: d, findings: b, detail };
}

/**
 * A pass from the previous round that still holds, or null to run the reviewer. It holds when the
 * reviewer passed with the same prompt and documents, isn't in fixRounds.alwaysRerun, and the fix
 * since the commit it last really judged is small and only in files it already saw.
 */
function carryOver(name, promptKey) {
  const { maxLines, alwaysRerun } = cfg.review.fixRounds;
  if (!previous || !(maxLines > 0) || alwaysRerun.includes(name)) return null;
  const was = previous.reviewers?.find((x) => x.name === name);
  if (!was?.ok || !was.basis || was.promptKey !== promptKey || !(was.ran || was.reused || was.carried)) return null;
  const fix = fixSince(was.basis);
  if (!fix || fix.added.length || fix.lines > maxLines) return null;
  if (!fix.files && !cfg.reuseReviewsAfterRebase) return null; // a pure rebase, and the owner turned reuse off
  return {
    ok: true, decisions: 0, carried: true, basis: was.basis, sessionId: was.sessionId ?? null, report: was.report ?? null,
    detail: `passed at ${was.basis.slice(0, 12)}; not run again: the fix since then is ${fix.lines} line(s) in ${fix.files} file(s) it already reviewed (limit ${maxLines})`,
  };
}

/**
 * What changed in the branch's own change since `basis`: { files, lines, added }, where added are
 * files the branch now changes that it didn't at basis. Each file's patch against its own fork
 * point is compared, so a rebase alone changes nothing; lines are counted between the two commits.
 * null if basis is gone.
 */
function fixSince(basis) {
  if (fixes.has(basis)) return fixes.get(basis);
  let out = null;
  const oldBase = git(["cat-file", "-e", `${basis}^{commit}`], root) !== null && git(["merge-base", main, basis], root);
  const newBase = git(["merge-base", main, "HEAD"], root);
  if (oldBase && newBase) {
    const names = (a, b) => (git(["diff", "--name-only", a, b], root) ?? "").split("\n").filter(Boolean);
    const before = new Set(names(oldBase, basis));
    const now = names(newBase, "HEAD");
    // Line numbers and blob ids move with a rebase; the edits themselves don't.
    const patch = (a, b, f) => (spawnSync("git", ["diff", "--no-color", a, b, "--", f], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).stdout ?? "")
      .split("\n").filter((l) => !l.startsWith("index ")).map((l) => (l.startsWith("@@") ? "@@" : l)).join("\n");
    const touched = [...new Set([...before, ...now])].filter((f) => patch(oldBase, basis, f) !== patch(newBase, "HEAD", f));
    let lines = 0;
    if (touched.length) {
      for (const row of (git(["diff", "--numstat", basis, "HEAD", "--", ...touched], root) ?? "").split("\n").filter(Boolean)) {
        const [add, del] = row.split("\t");
        lines += (Number(add) || 0) + (Number(del) || 0);
      }
    }
    out = { files: touched.length, lines, added: touched.filter((f) => !before.has(f)) };
  }
  fixes.set(basis, out);
  return out;
}

/**
 * Where a reviewer's pass is kept for reuse: one file per (reviewer prompt and model, the
 * branch's own change, and every document the reviewer judges it against). The change is its
 * git patch-id: the same edits after a rebase give the same id, wherever main has moved.
 * null when there is no change to identify.
 */
function reuseKey(model, prompt) {
  const base = git(["merge-base", main, "HEAD"], root);
  const diff = base && spawnSync("git", ["diff", "--no-color", "--full-index", base, "HEAD"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout;
  const patchId = diff && spawnSync("git", ["patch-id", "--stable"], { cwd: root, input: diff, encoding: "utf8" }).stdout.split(" ")[0];
  if (!patchId) return null;
  const docs = [spec, ticket, "CLAUDE.md", ...cfg.projectDocs].filter(Boolean)
    .map((d) => `${d}=${git(["rev-parse", "-q", "--verify", `HEAD:${d}`], root) ?? "-"}`);
  const key = createHash("sha256").update(JSON.stringify({ model, prompt, patchId, docs })).digest("hex");
  return path.join(recordsDir(root, cfg, "reviews"), "reused", `${key}.json`);
}
