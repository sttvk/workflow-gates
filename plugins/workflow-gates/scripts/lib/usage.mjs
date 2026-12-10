// Token use for the dashboard: where this project's tokens went, from Claude Code's transcripts.
// Read-only, like the rest of the dashboard.
//
// Every session of the project counts: the orchestrator, its subagents, and the headless reviewer
// runs. Each is put in one stage (planning, building, reviews, ...) and, where possible, on the
// feature and ticket it worked on:
//   - a reviewer run: the branch the review scripts logged for its session id;
//   - a subagent: the worktree it worked in, from the folders and files its tool calls used;
//   - anything else in the main checkout: "Coordination", not on any feature.
// A session counts in full if it was active in the period.
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { allCheckouts, featureOf, ticketOf, isSmallChange, readJson, git } from "../../hooks/lib.mjs";
import { readTranscript, transcriptFolder, reviewerRuns, totalUsage, sumUsage, WEIGHTS } from "./dashboard-data.mjs";

const AGENT_STAGES = { planner: "Planning", implementer: "Building", operator: "Operating", "gate-engineer": "Gate changes" };

/** The stage a reviewer run belongs to, from what the review scripts logged. */
function reviewStage(run) {
  if (!run?.script) return "Reviews";
  if (run.script.startsWith("review-gates")) return "Gate reviews";
  if (run.script.startsWith("review-plan") || run.stage === "spec") return "Plan reviews";
  return "Code reviews";
}

/** Folders that may hold this project's transcripts, including worktrees deleted since. */
function folders(root, cfg, projectsDir) {
  const checkouts = allCheckouts(root);
  const out = new Set(checkouts.map((c) => transcriptFolder(projectsDir, c)));
  const wtRoot = transcriptFolder(projectsDir, path.resolve(checkouts[0] ?? root, cfg.worktreesDir));
  if (existsSync(projectsDir)) {
    for (const f of readdirSync(projectsDir)) if (f.startsWith(`${path.basename(wtRoot)}-`)) out.add(path.join(projectsDir, f));
  }
  return [...out].filter((f) => existsSync(f));
}

/** Which project branch a session worked on, from the places it used; null if none stands out. */
function branchFinder(root, cfg, knownFeatures) {
  const list = git(["worktree", "list", "--porcelain"], root) ?? "";
  const byPath = [];
  for (const entry of list.split("\n\n")) {
    const wt = entry.match(/^worktree (.+)$/m)?.[1];
    const br = entry.match(/^branch refs\/heads\/(.+)$/m)?.[1];
    if (wt && br) byPath.push([wt, br]);
  }
  const main = byPath[0]?.[0] ?? root;
  const wtRoot = path.resolve(main, cfg.worktreesDir);
  const known = (b) => /^[^/]+$/.test(ticketOf(b, cfg) ?? "/") || isSmallChange(b, cfg) || knownFeatures.has(b);
  return (places) => {
    const score = new Map();
    for (const [place, n] of places) {
      let branch = null;
      for (const [wt, br] of byPath) if (wt !== main && (place === wt || place.startsWith(`${wt}/`)) && (!branch || wt.length > branch[0].length)) branch = [wt, br];
      let b = branch?.[1] ?? null;
      if (!b && place.startsWith(`${wtRoot}/`)) {
        // A worktree that is gone: its folder name is the branch name, which may contain "/".
        const parts = place.slice(wtRoot.length + 1).split("/");
        // Shortest name first: feat/x--02/src/a.ts is the branch feat/x--02, not "feat/x--02/src/a.ts".
        for (let k = 1; k <= parts.length && !b; k++) if (known(parts.slice(0, k).join("/"))) b = parts.slice(0, k).join("/");
      }
      if (b) score.set(b, (score.get(b) ?? 0) + n);
    }
    return [...score].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  };
}

/**
 * Token use of sessions active in the last `days` days. Weighted figures count every token at
 * its price relative to a fresh input token (see WEIGHTS); counts by model are raw.
 */
export function buildUsage(root, cfg, { days = 7, projectsDir = path.join(os.homedir(), ".claude", "projects"), features = [] } = {}) {
  const since = Date.now() - days * 86_400_000;
  const runs = reviewerRuns(root, cfg);
  const branchOf = branchFinder(root, cfg, new Set(features));
  const total = totalUsage();
  const byModel = {}, byStage = {}, reviewers = new Map(), byFeature = new Map(), bySession = {}, bySubagent = {};
  let sessions = 0;

  const count = (usage, stage, branch) => {
    sumUsage(total, usage);
    for (const [m, u] of Object.entries(usage)) sumUsage((byModel[m] ??= totalUsage()), u);
    const w = totalUsage(usage).weighted;
    byStage[stage] = (byStage[stage] ?? 0) + w;
    if (branch === "HEAD" || branch === cfg.mainBranch) branch = null; // detached or main: not a feature
    const feature = branch ? featureOf(branch, cfg) : null;
    const f = byFeature.get(feature ?? "") ?? { feature, weighted: 0, byStage: {}, tickets: {} };
    f.weighted += w;
    f.byStage[stage] = (f.byStage[stage] ?? 0) + w;
    const nn = branch ? ticketOf(branch, cfg) : null;
    if (nn) f.tickets[nn] = (f.tickets[nn] ?? 0) + w;
    byFeature.set(feature ?? "", f);
    return w;
  };

  for (const folder of folders(root, cfg, projectsDir)) {
    for (const name of readdirSync(folder).filter((x) => x.endsWith(".jsonl"))) {
      const file = path.join(folder, name);
      if (statSync(file).mtimeMs < since) continue;
      const id = name.slice(0, -6);
      const t = readTranscript(file);
      sessions++;
      const run = runs.get(id) ?? (t.entrypoint && t.entrypoint !== "cli" && /You are an independent reviewer/.test(t.steps.find((x) => x.kind === "prompt")?.text ?? "") ? {} : null);
      if (run) {
        const stage = reviewStage(run);
        const w = count(t.usage, stage, run.branch ?? t.branch);
        bySession[id] = Math.round(w);
        const key = `${run.name ?? "reviewer"}|${stage}`;
        const r = reviewers.get(key) ?? { name: run.name ?? "unnamed reviewer", stage, runs: 0, blocked: 0, weighted: 0, models: new Set() };
        r.runs++;
        if (run.decision === "fail") r.blocked++;
        r.weighted += w;
        for (const m of t.models) r.models.add(m);
        reviewers.set(key, r);
        continue;
      }
      const own = count(t.usage, "Coordination", t.branch);
      let all = own;
      const subDir = path.join(folder, id, "subagents");
      for (const x of existsSync(subDir) ? readdirSync(subDir).filter((y) => /^agent-.+\.jsonl$/.test(y)) : []) {
        const agentId = x.slice(6, -6);
        const sub = readTranscript(path.join(subDir, x));
        const type = readJson(path.join(subDir, `agent-${agentId}.meta.json`))?.agentType ?? "subagent";
        const w = count(sub.usage, AGENT_STAGES[type] ?? "Other agents", branchOf(sub.places));
        bySubagent[agentId] = Math.round(w);
        all += w;
      }
      bySession[id] = Math.round(all);
    }
  }

  const round = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Math.round(v)]));
  return {
    days, sessions, weights: WEIGHTS,
    total: round(total),
    byModel: Object.fromEntries(Object.entries(byModel).map(([m, u]) => [m, round(u)]).sort((a, b) => b[1].weighted - a[1].weighted)),
    byStage: round(byStage),
    reviewers: [...reviewers.values()].map((r) => ({ ...r, weighted: Math.round(r.weighted), perRun: Math.round(r.weighted / r.runs), models: [...r.models] }))
      .sort((a, b) => b.weighted - a.weighted),
    features: [...byFeature.values()].filter((f) => f.feature).map((f) => ({ ...f, weighted: Math.round(f.weighted), byStage: round(f.byStage), tickets: round(f.tickets) }))
      .sort((a, b) => b.weighted - a.weighted),
    unassigned: Math.round(byFeature.get("")?.weighted ?? 0),
    bySession, bySubagent,
  };
}
