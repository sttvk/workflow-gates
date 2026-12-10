// Review a feature's plan before any code: the spec (before the owner approves it)
// or the tickets (instead of the owner reviewing the breakdown).
//
//   node <plugin>/scripts/review-plan.mjs spec    [worktree-path]
//   node <plugin>/scripts/review-plan.mjs tickets [worktree-path]
//
// On a small-change branch (smallChanges.prefixes, e.g. fix/x) "spec" reviews its short note with
// the note reviewer and the note's sections; small changes have no tickets.
//
// spec:    checks the sections, then a reviewer finds problems for the agents ([blocking])
//          and questions for the owner ([owner-decision]) and writes the owner's brief.
//          Passes with 0 of each. Keyed by the spec's exact contents.
// tickets: needs the approved spec and committed tickets; a reviewer checks coverage,
//          order and size. Keyed by the exact committed tickets folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  git, currentBranch, reviewDir, featureOf, specPaths, blobOfFile, approvalFile, planReceipt, readJson, scriptCmd, logEvent, isSmallChange,
} from "../hooks/lib.mjs";
import { checkSpecSections } from "./lib/static-checks.mjs";
import { fill, runReview } from "./lib/reviewers.mjs";
import { die, openProject } from "./lib/project.mjs";

const kind = process.argv[2];
if (kind !== "spec" && kind !== "tickets") die(`Usage: ${scriptCmd("review-plan")} spec|tickets [worktree]`);
const { root, cfg } = openProject(process.argv[3] ?? process.cwd());
const branch = currentBranch(root);
if (!branch || branch === cfg.mainBranch) die(`Run this in the feature's worktree, not on ${cfg.mainBranch}.`);
const feature = featureOf(branch, cfg);
const { spec, tickets } = specPaths(feature, cfg);
const small = isSmallChange(branch, cfg);
if (small && kind === "tickets") die(`${branch} is a small change: it has no tickets. Review its note with: ${scriptCmd("review-plan")} spec <worktree>`);
const specBlob = blobOfFile(root, spec) ?? die(`${spec} does not exist. The planner writes it first.`);
const autoApproved = () => small && cfg.smallChanges.autoApprove;

// ---------- what exactly is reviewed ----------

let hash;
if (kind === "spec") {
  hash = specBlob;
} else {
  if (!existsSync(approvalFile(root, cfg, specBlob))) {
    die(`The owner hasn't approved this version of ${spec}. Review the spec and get "approve ${feature}" first.`);
  }
  if (git(["status", "--porcelain", "--", tickets], root)) die(`Commit the tickets in ${tickets}/ first.`);
  hash = git(["rev-parse", "-q", "--verify", `HEAD:${tickets}`], root) ?? die(`No tickets committed in ${tickets}/.`);
}

const outDir = reviewDir(root, cfg, `${kind}-${hash}`);
const receiptFile = planReceipt(root, cfg, kind, hash);
const old = readJson(receiptFile);
if (old?.passed) {
  // Mark it as the newest review again, so "approve" picks this version.
  writeFileSync(receiptFile, JSON.stringify({ ...old, at: new Date().toISOString() }, null, 2));
  console.log(`✓ Already reviewed and passed: ${receiptFile}`);
  if (kind === "spec") console.log(autoApproved() ? "\nSmall changes are approved by this review here: the implementer can start." : `\nAsk the owner to type: approve ${feature}`);
  process.exit(0);
}
mkdirSync(outDir, { recursive: true });
console.log(`Reviewing the ${kind} of ${feature} (${hash.slice(0, 12)})\n`);

// ---------- free checks ----------

const problems = [];
if (kind === "spec") {
  const c = checkSpecSections(root, spec, small ? cfg.smallChanges.sections : cfg.structure.specSections);
  if (!c.ok) problems.push(c.detail);
} else {
  const files = (git(["ls-tree", "--name-only", `HEAD:${tickets}`], root) ?? "").split("\n").filter(Boolean);
  const bad = files.filter((f) => !/^\d{2}-[\w.-]+\.md$/.test(f));
  if (!files.length) problems.push(`no ticket files in ${tickets}/`);
  if (bad.length) problems.push(`ticket files must be named NN-slug.md: ${bad.join(", ")}`);
}
if (problems.length) {
  for (const p of problems) console.log(`✗ ${p}`);
  writeReceipt({ passed: false, blocking: problems.length, decisions: 0, problems });
  die("Fix these first. The AI reviewer was not run.");
}

// ---------- AI reviewers ----------
//
// The plan reviewer (spec, note or tickets) finds gaps and writes the owner's brief. A feature's
// spec is also read, in parallel, by the design reviewers (review.specReviewers: security,
// architecture, clean-code, performance by default), so design problems are caught before code.
// The review passes only when every non-advisory reviewer has 0 [blocking] and nobody has an open
// [owner-decision].

const values = { spec, tickets, docs: cfg.projectDocs.join(", ") || "none listed" };
const VERDICT = "The last line of your answer must be exactly: VERDICT: blocking=<BLOCKING> owner_decisions=<number of [owner-decision] items>";
const r = cfg.review.plan[small ? "note" : kind];
const lead = {
  name: kind, model: r.model, advisory: false, label: `${small ? "note" : kind} of ${feature}`,
  prompt: [
    fill(r.instructions, values),
    "You are an independent reviewer. You did not write this, and you must not edit any files.",
    "Tag every problem [blocking] or [advisory]. Blocking means an implementer would build the wrong thing or have to guess.",
    cfg.ownerDecisions,
    VERDICT.replace("<BLOCKING>", "<number of [blocking] items>"),
  ].join("\n\n"),
};
const design = kind === "spec" && !small ? cfg.review.specReviewers.map((d) => ({
  name: d.name, model: d.model, advisory: !!d.advisory, label: `${d.name} (spec of ${feature})`,
  prompt: [
    d.skill ? `Use the ${d.skill} skill to review the design in the spec at ${spec}.` : null,
    fill(d.instructions, values),
    `Focus on ${fill(d.focus, values)}.`,
    "You review a spec before any code is written. You did not write it, and you must not edit any files. " +
      "Judge the design it describes: problems caught now are cheap to fix in the spec. Decisions already in its Owner Decisions section are settled.",
    d.advisory ? "Your findings are advice for the planner; only your owner decisions hold up approval." : null,
    d.rating,
    cfg.ownerDecisions,
    VERDICT.replace("<BLOCKING>", `<${d.blocking}>`),
  ].filter(Boolean).join("\n\n"),
})) : [];

const runs = await Promise.all([lead, ...design].map(async (x) => {
  if (!x.model) return { ...x, ok: false, verdict: null, output: "", detail: `no model set for "${x.name}" in .claude/workflow.json` };
  const res = await runReview({ name: x.name, model: x.model, prompt: x.prompt, cwd: root, outDir, keys: ["blocking", "owner_decisions"], cfg, label: x.label });
  const v = res.verdict;
  const ok = !!v && v.owner_decisions === 0 && (x.advisory || v.blocking === 0);
  const detail = !v ? `no VERDICT line, so it can't be trusted (report: ${res.report})`
    : x.advisory ? `${v.blocking} finding(s) to consider (advice only), ${v.owner_decisions} owner decision(s) [${x.model}] (report: ${res.report})`
      : `${v.blocking} blocking, ${v.owner_decisions} owner decision(s) [${x.model}] (report: ${res.report})`;
  return { ...x, ...res, ok, detail };
}));

// Totals: a missing verdict counts as one blocking problem; advisory findings don't count.
const blocking = runs.reduce((n, x) => n + (!x.verdict ? 1 : x.advisory ? 0 : x.verdict.blocking), 0);
const decisions = runs.reduce((n, x) => n + (x.verdict?.owner_decisions ?? 0), 0);
const passed = runs.every((x) => x.ok);
const reviewers = runs.map(({ name, model, advisory, ok, detail, sessionId, report }) => ({ name, model, advisory, ok, detail, sessionId: sessionId ?? null, report }));
writeReceipt({ passed, blocking, decisions, sessionId: runs[0].sessionId ?? null, model: r.model, reviewers });
for (const x of runs.slice(1)) {
  logEvent(root, cfg, {
    kind: "review", script: "reviewer", stage: "spec", reviewer: x.name, model: x.model, target: feature, branch,
    session: x.sessionId ?? null, decision: x.ok ? "pass" : "fail", reason: x.detail,
  });
}

console.log(runs[0].output.trim());
for (const x of runs.slice(1)) {
  console.log(`\n\n## ${x.name} reviewer on the design (${x.model}${x.advisory ? ", advice only" : ""}): ${x.ok ? "passed" : "not passed"}\n`);
  console.log(x.output.trim());
}
console.log(`\nReports: ${outDir}`);
for (const x of runs) console.log(`${x.ok ? "✓" : "✗"} ${x.name}: ${x.detail}`);
console.log(`${passed ? "✓ PASSED" : "✗ FAILED"}: ${blocking} blocking, ${decisions} owner decision(s)`);
if (kind === "spec") {
  console.log(passed
    ? autoApproved() ? "\n✓ Approved automatically (small-change lane). Give the owner the brief above in one line; the implementer can start."
      : `\nGive the owner the brief above and ask them to type: approve ${feature}`
    : "\nFix the blocking items from every reviewer above. Ask the owner each [owner-decision], from the brief's 'Decisions needed' " +
      "and from the design reviewers, in plain business terms with your recommendation; record their answers in the spec's " +
      "Owner Decisions section, and run this review again.");
} else if (passed) {
  console.log(`\nCreate one worktree per ticket from this commit: git worktree add <path> -b ${feature}${cfg.ticketSeparator}<NN>`);
}
process.exit(passed ? 0 : 1);

function writeReceipt(fields) {
  const ownerDecisions = kind === "spec" ? ownerDecisionsSection() : undefined;
  writeFileSync(receiptFile, JSON.stringify({
    kind, feature, blob: kind === "spec" ? specBlob : undefined, hash, branch,
    at: new Date().toISOString(), ownerDecisions, ...fields,
  }, null, 2));
  logEvent(root, cfg, {
    kind: "review", script: `review-plan ${small ? "note" : kind}`, reviewer: fields.sessionId ? (small ? "note" : kind) : null,
    model: fields.model ?? null, session: fields.sessionId ?? null, target: feature, branch, hash, decision: fields.passed ? "pass" : "fail",
    reason: fields.problems?.join("; ") ?? (fields.blocking === null ? "no VERDICT line" : `${fields.blocking} blocking, ${fields.decisions} owner decision(s)`),
  });
}

/** The spec's Owner Decisions section, shown to the owner when they approve. */
function ownerDecisionsSection() {
  const text = readFileSync(path.join(root, spec), "utf8");
  const m = text.match(/^#{1,3}\s+Owner Decisions\s*$([\s\S]*?)(?=^#{1,3}\s|(?![\s\S]))/im);
  return m?.[1].trim() ?? "";
}
