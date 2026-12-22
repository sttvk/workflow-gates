// What the dashboard shows, read from places the gates already write. Read-only: nothing here
// changes a file, a branch or a record.
//
//   buildState    the workflow per feature: spec, review, approval, tickets, and per ticket its
//                 branch, review and merge; plus pending gate changes and setup health
//   readEvents    the event log the hooks and scripts append to (<git common dir>/<prefix>-events/)
//   listSessions  Claude Code's own transcripts for every checkout of the project: the main
//                 session's prompts and tool calls, and each subagent's
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {
  git, allCheckouts, worktreeOf, featureOf, specPaths, readJson, approvalFile, planReceipt, reviewDir,
  recordsDir, gitHookProblems, blobOfFile, isSmallChange, revokedFile, ticketOf, PLUGIN_ROOT,
} from "../../hooks/lib.mjs";
import { listFiles, stagedHash } from "./gates.mjs";

const lines = (out) => (out ? out.split("\n").filter(Boolean) : []);

// ---------- the workflow ----------

/** Review reports (*.md, tests.log) saved next to a receipt, as names the dashboard can ask for. */
function reports(root, cfg, dirName) {
  const dir = path.join(recordsDir(root, cfg, "reviews"), dirName);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /\.(md|log)$/.test(f)).map((file) => ({ dir: dirName, file }));
}

/** Every feature: from branches (feature and ticket branches) and from specs already on main. */
function featureNames(root, cfg, branches) {
  const names = new Set(branches.filter((b) => b !== cfg.mainBranch).map((b) => featureOf(b, cfg)));
  const onMain = lines(git(["ls-tree", "-r", "--name-only", cfg.mainBranch, "--", `${cfg.specsDir}/`], root));
  for (const f of onMain) {
    const m = f.match(new RegExp(`^${cfg.specsDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(.+)\\.md$`));
    if (m && !m[1].includes("/tickets/")) names.add(m[1]);
  }
  return [...names].sort();
}

/** Last commit on a ref: short hash, subject and time. */
function lastCommit(root, ref) {
  const out = git(["log", "-1", "--format=%h%x00%s%x00%cI", ref], root);
  if (!out) return null;
  const [hash, subject, at] = out.split("\0");
  return { hash, subject, at };
}

/** When tests last passed in a checkout (stop-tests' record), or null. */
function lastGreen(root, cfg, checkout) {
  const file = path.join(recordsDir(root, cfg, "state"), `last-green-${createHash("sha256").update(checkout).digest("hex").slice(0, 16)}.json`);
  return readJson(file)?.at ?? null;
}

function ticketState(root, cfg, branch, nn, slug, file, branches, mergedBranches) {
  const exists = branches.includes(branch);
  const t = { nn, slug, file, branch, exists, worktree: null, commit: null, ahead: 0, behind: 0, merged: false, review: null, reports: [], lastGreen: null, tree: null };
  // A branch deleted after merging: the merge script's event says it reached main.
  if (!exists) return mergedBranches.has(branch) ? { ...t, merged: true, review: { passed: true, at: null, failed: [] } } : t;
  t.worktree = worktreeOf(root, branch);
  t.commit = lastCommit(root, branch);
  const [behind, ahead] = (git(["rev-list", "--left-right", "--count", `${cfg.mainBranch}...${branch}`], root) ?? "0 0").split(/\s+/).map(Number);
  Object.assign(t, { ahead, behind });
  const tree = git(["rev-parse", `${branch}^{tree}`], root);
  const receipt = tree && readJson(path.join(reviewDir(root, cfg, tree), "receipt.json"));
  // Merged: main contains it, and it was reviewed (a branch just made from main isn't "merged").
  t.merged = !!receipt?.passed && git(["merge-base", "--is-ancestor", branch, cfg.mainBranch], root) !== null;
  t.tree = tree;
  if (receipt) {
    t.review = {
      passed: !!receipt.passed, at: receipt.at,
      failed: (receipt.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`),
      // Each AI reviewer's verdict and Claude session (receipts from 0.4.0 on).
      reviewers: receipt.reviewers ?? [],
    };
  }
  t.reports = tree ? reports(root, cfg, tree) : [];
  if (t.worktree) t.lastGreen = lastGreen(root, cfg, t.worktree);
  return t;
}

/** One feature's whole path through the workflow. */
function featureState(root, cfg, feature, branches, mergedBranches) {
  const { spec, tickets } = specPaths(feature, cfg);
  const branchExists = branches.includes(feature);
  const ref = branchExists ? feature : cfg.mainBranch;
  const worktree = branchExists ? worktreeOf(root, feature) : null;

  // The spec as the approval hook sees it: the feature worktree's file, else the committed one.
  const committedBlob = git(["rev-parse", "-q", "--verify", `${ref}:${spec}`], root);
  const blob = (worktree && blobOfFile(worktree, spec)) || committedBlob;
  const specReview = blob ? readJson(planReceipt(root, cfg, "spec", blob)) : null;
  const approvalRecord = blob ? readJson(approvalFile(root, cfg, blob)) : null;
  const small = isSmallChange(feature, cfg);
  // Small changes may be approved by their passing note review (smallChanges.autoApprove), unless revoked.
  const autoApproved = small && cfg.smallChanges.autoApprove && specReview?.passed && !existsSync(revokedFile(root, cfg, blob));
  const approval = approvalRecord?.feature === feature ? approvalRecord : autoApproved ? { at: specReview.at, auto: true } : null;

  const ticketsTree = git(["rev-parse", "-q", "--verify", `${ref}:${tickets}`], root);
  const ticketsReview = ticketsTree ? readJson(planReceipt(root, cfg, "tickets", ticketsTree)) : null;
  const files = lines(git(["ls-tree", "--name-only", `${ref}:${tickets}`], root)).filter((f) => f.endsWith(".md"));
  const prefix = `${feature}${cfg.ticketSeparator}`;
  const list = small
    // A small change is built on its own branch: one lane, no tickets.
    ? [ticketState(root, cfg, feature, "", "the change", null, branches, mergedBranches)]
    : files.map((f) => {
      const m = f.match(/^(\d+)-(.+)\.md$/);
      return ticketState(root, cfg, `${prefix}${m?.[1] ?? f}`, m?.[1] ?? f, m?.[2] ?? f, `${tickets}/${f}`, branches, mergedBranches);
    });
  // Ticket branches with no ticket file (the plan gate blocks their code, but they exist).
  for (const b of small ? [] : branches.filter((x) => x.startsWith(prefix))) {
    const nn = b.slice(prefix.length);
    if (!list.some((t) => t.nn === nn)) list.push({ ...ticketState(root, cfg, b, nn, "(no ticket file)", null, branches, mergedBranches), orphan: true });
  }

  const step = (state, detail) => ({ state, detail });
  const steps = {
    spec: blob
      ? step("done", worktree && committedBlob && committedBlob !== blob ? "written, not committed yet" : "written")
      : step(branchExists ? "active" : "todo", branchExists ? "the planner is writing it" : "not started"),
    specReview: !blob ? step("todo", "")
      : !specReview ? step("active", "not reviewed yet")
        : specReview.passed ? step("done", `passed ${specReview.at ?? ""}`.trim())
          : step("failed", `${specReview.blocking ?? "?"} blocking, ${specReview.decisions ?? "?"} owner decision(s)`),
    approval: approval ? step("done", approval.auto ? `approved by its passing review (small change) ${approval.at}` : `approved ${approval.at}`)
      : specReview?.passed ? step("owner", `waiting for you to type: approve ${feature}`)
        : step("todo", ""),
    tickets: files.length ? step("done", `${files.length} ticket(s)`) : step(approval ? "active" : "todo", approval ? "the planner is writing them" : ""),
    ticketsReview: !ticketsTree ? step("todo", "")
      : !ticketsReview ? step("active", "not reviewed yet")
        : ticketsReview.passed ? step("done", "passed")
          : step("failed", `${ticketsReview.blocking ?? "?"} blocking, ${ticketsReview.decisions ?? "?"} owner decision(s)`),
  };
  const merged = list.filter((t) => t.merged).length;
  return {
    reviewSessions: { spec: specReview?.sessionId ?? null, tickets: ticketsReview?.sessionId ?? null },
    // The spec reviewer and the design reviewers that read this spec version (0.5.0 on).
    specReviewers: specReview?.reviewers ?? [], specReviewDir: blob ? `spec-${blob}` : null,
    feature, lane: small ? "small" : "feature", branch: branchExists ? feature : null, worktree, spec, blob, ownerDecisions: specReview?.ownerDecisions ?? null,
    steps, tickets: list, merged, done: list.length > 0 && merged === list.length,
    reports: [...(blob ? reports(root, cfg, `spec-${blob}`) : []), ...(ticketsTree ? reports(root, cfg, `tickets-${ticketsTree}`) : [])],
    lastActivity: lastCommit(root, ref)?.at ?? null,
  };
}

/** Proposed gate changes waiting in the staging folder, and whether they were reviewed. */
function gateChanges(root, cfg) {
  const staging = path.join(cfg.main, cfg.stagingDir);
  const files = listFiles(staging);
  if (!files.length) return null;
  let hash;
  try {
    hash = stagedHash(staging, files);
  } catch (err) {
    return { files, hash: null, review: null, reports: [], problem: err.message }; // e.g. a staged link: it can't be reviewed
  }
  const review = readJson(planReceipt(root, cfg, "gates", hash));
  return {
    files, hash,
    review: review ? { weakens: review.weakens, passed: review.passed, at: review.at } : null,
    reports: reports(root, cfg, `gates-${hash}`),
  };
}

/** Everything the workflow board shows. */
export function buildState(root, cfg) {
  const branches = lines(git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], root));
  const mergedBranches = new Set(readEvents(root, cfg, { days: 3650, limit: Infinity })
    .filter((e) => e.kind === "merge" && e.decision === "allow").map((e) => e.target));
  return {
    project: cfg.projectName,
    main: { branch: cfg.mainBranch, commit: lastCommit(root, cfg.mainBranch) },
    checkouts: allCheckouts(root),
    health: gitHookProblems(cfg),
    plugin: { root: PLUGIN_ROOT, version: readJson(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"))?.version ?? null },
    agentsAllowed: cfg.agents,
    features: featureNames(root, cfg, branches).map((f) => featureState(root, cfg, f, branches, mergedBranches))
      .sort((a, b) => String(b.lastActivity).localeCompare(String(a.lastActivity))),
    gateChanges: gateChanges(root, cfg),
    at: new Date().toISOString(),
  };
}

/** A review report's text, only from the review records folder. null when the name isn't one. */
export function readReport(root, cfg, dir, file) {
  if (!/^[\w.-]+$/.test(dir) || dir.startsWith(".") || !/^[\w.-]+\.(md|log)$/.test(file)) return null;
  const full = path.join(recordsDir(root, cfg, "reviews"), dir, file);
  return existsSync(full) ? readFileSync(full, "utf8") : null;
}

// ---------- the event log ----------

const eventCache = new Map(); // file -> { key, events }

/** One day's events, parsed again only when the file changed. */
function eventFile(file) {
  const st = statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = eventCache.get(file);
  if (hit?.key === key) return hit.events;
  const events = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try { events.push(JSON.parse(line)); } catch { /* a line cut short by a crash */ }
  }
  eventCache.set(file, { key, events });
  return events;
}

/** The newest `limit` events from the last `days` days, oldest first. */
export function readEvents(root, cfg, { days = 3, limit = 1000 } = {}) {
  const dir = recordsDir(root, cfg, "events");
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().slice(-days);
  const out = [];
  for (const f of files) out.push(...eventFile(path.join(dir, f)));
  return out.slice(-limit);
}

// ---------- Claude Code transcripts ----------
//
// Claude Code keeps each session in ~/.claude/projects/<folder>/<session>.jsonl, where <folder> is
// the session's starting folder with every character other than a letter or digit turned into "-".
// Subagents (newer versions) get <session>/subagents/agent-<id>.jsonl, with agent-<id>.meta.json
// naming the agent type and the parent's tool call that started it.

/** The transcript folder for a checkout. */
export const transcriptFolder = (projectsDir, checkout) => path.join(projectsDir, checkout.replace(/[^A-Za-z0-9]/g, "-"));

const cache = new Map(); // file -> { key, value }: parsed once per change

/** One line of text for a tool call. */
function summarize(name, input = {}) {
  if (name === "Bash" || name === "PowerShell") return input.description ? `${input.description}: ${input.command}` : input.command;
  if (name === "Agent" || name === "Task") return `${input.subagent_type ?? "general-purpose"}: ${input.description ?? ""}`;
  if (name === "SendMessage") return `to ${input.to ?? "an agent"}: ${input.summary ?? String(input.message ?? "").split("\n")[0]}`;
  if (name === "SubagentHandback") return "reported back";
  if (input.file_path || input.notebook_path) return input.file_path ?? input.notebook_path;
  if (input.pattern) return `${input.pattern}${input.path ? ` in ${input.path}` : ""}`;
  if (input.url) return input.url;
  if (input.skill) return input.skill;
  const text = JSON.stringify(input);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

const textOf = (content) => (typeof content === "string" ? content
  : Array.isArray(content) ? content.map((c) => (typeof c === "string" ? c : c?.text ?? "")).join("\n") : "");

/**
 * A transcript as { steps, models, first, last, title, cwd, branch }. Steps are the person's prompts,
 * tool calls (with their result once it arrived) and the assistant's text, in order.
 */
export function readTranscript(file) {
  const st = statSync(file);
  const key = `${st.size}:${st.mtimeMs}`;
  const hit = cache.get(file);
  if (hit?.key === key) return hit.value;

  const steps = [];
  const byId = new Map();
  const models = new Set();
  let first = null, last = null, title = null, cwd = null, branch = null, entrypoint = null;
  const usageById = new Map(); // message id -> { model, usage }: a message spans several lines, each repeating its usage
  const places = new Map(); // folders and paths the session worked in -> times seen (to tell which ticket it was on)
  const seen = (p) => p && places.set(p, (places.get(p) ?? 0) + 1);
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === "ai-title" && e.aiTitle) title = e.aiTitle;
    if (e.type !== "user" && e.type !== "assistant") continue;
    const at = e.timestamp ?? null;
    first ??= at;
    last = at ?? last;
    cwd ??= e.cwd ?? null;
    entrypoint ??= e.entrypoint ?? null;
    branch = e.gitBranch ?? branch;
    seen(e.cwd);
    const content = e.message?.content;
    if (e.type === "assistant") {
      if (e.message?.model && !e.message.model.startsWith("<")) models.add(e.message.model);
      if (e.message?.usage) usageById.set(e.message.id ?? `${usageById.size}`, { model: e.message.model ?? "unknown", usage: e.message.usage });
      for (const c of Array.isArray(content) ? content : []) {
        if (c?.type === "tool_use") {
          const step = { kind: "tool", id: c.id, name: c.name, summary: summarize(c.name, c.input), at, result: null };
          seen(c.input?.file_path ?? c.input?.notebook_path ?? c.input?.path);
          if (typeof c.input?.command === "string") for (const m of c.input.command.matchAll(/(?:^|[\s"'=])(\/[^\s"';|&)]+)/g)) seen(m[1]);
          if (c.name === "Agent" || c.name === "Task") {
            Object.assign(step, { agentType: c.input?.subagent_type ?? "general-purpose", description: c.input?.description ?? "", model: c.input?.model ?? null, prompt: String(c.input?.prompt ?? "").slice(0, 3000) });
          }
          steps.push(step);
          byId.set(c.id, step);
        } else if (c?.type === "text" && c.text?.trim()) {
          steps.push({ kind: "say", text: c.text.slice(0, 3000), at });
        }
      }
    } else if (Array.isArray(content) && content.some((c) => c?.type === "tool_result")) {
      for (const c of content.filter((x) => x?.type === "tool_result")) {
        const step = byId.get(c.tool_use_id);
        if (step) step.result = { error: !!c.is_error, text: textOf(c.content).slice(0, 2000), at };
        const res = e.toolUseResult;
        if (step && res && typeof res === "object" && res.agentId) step.agentId = res.agentId;
      }
    } else if (!e.isMeta) {
      const text = textOf(content).trim();
      // Slash-command plumbing and system reminders aren't something the person typed.
      // In a subagent's own transcript the first message is the brief the orchestrator gave it.
      if (text && !text.startsWith("<")) steps.push({ kind: e.isSidechain ? "brief" : "prompt", text: text.slice(0, 3000), at });
    }
  }
  const usage = {};
  for (const { model, usage: u } of usageById.values()) addUsage(usage, model, u);
  const value = { steps, models: [...models], first, last, title, cwd, branch, entrypoint, usage, places: [...places] };
  cache.set(file, { key, value });
  return value;
}

// ---------- token use ----------
//
// Each assistant message records its tokens: fresh input, cache writes (5-minute or 1-hour),
// cache reads and output. They cost very different amounts, so besides the raw counts there is
// one "weighted" figure: every token counted at its price relative to a fresh input token, with
// the ratios Anthropic's API prices use (cache write 1.25x or 2x, cache read 0.1x, output 5x).
// Model prices differ on top of that, so totals are also split by model.

export const WEIGHTS = { input: 1, cacheWrite5m: 1.25, cacheWrite1h: 2, cacheRead: 0.1, output: 5 };
const blank = () => ({ input: 0, cacheWrite: 0, cacheRead: 0, output: 0, weighted: 0 });

/** Add one message's usage to `into[model]` (counts by model). */
function addUsage(into, model, u) {
  const t = (into[model] ??= blank());
  const write = u.cache_creation_input_tokens ?? 0;
  const write1h = Math.min(u.cache_creation?.ephemeral_1h_input_tokens ?? 0, write);
  t.input += u.input_tokens ?? 0;
  t.cacheWrite += write;
  t.cacheRead += u.cache_read_input_tokens ?? 0;
  t.output += u.output_tokens ?? 0;
  t.weighted += (u.input_tokens ?? 0) * WEIGHTS.input + write1h * WEIGHTS.cacheWrite1h + (write - write1h) * WEIGHTS.cacheWrite5m
    + (u.cache_read_input_tokens ?? 0) * WEIGHTS.cacheRead + (u.output_tokens ?? 0) * WEIGHTS.output;
}

/** Sum counts (one object, or counts by model) into `into`. */
export function sumUsage(into, ...parts) {
  for (const p of parts) {
    if (!p) continue;
    const list = "weighted" in p ? [p] : Object.values(p);
    for (const x of list) for (const k of Object.keys(blank())) into[k] = (into[k] ?? 0) + (x[k] ?? 0);
  }
  return into;
}
export const totalUsage = (...parts) => sumUsage(blank(), ...parts);

/** Just what the agents panel needs: counts, the latest few steps, and nothing heavy. */
function overview(t, extra) {
  const tools = t.steps.filter((s) => s.kind === "tool");
  return {
    ...extra, title: t.title, cwd: t.cwd, branch: t.branch, models: t.models, first: t.first, last: t.last, places: t.places,
    tokens: Math.round(totalUsage(t.usage).weighted),
    toolCalls: tools.length, errors: tools.filter((s) => s.result?.error).length,
    pending: tools.filter((s) => !s.result).length,
    recent: tools.slice(-4).map(({ name, summary, at, result }) => ({ name, summary, at, error: !!result?.error, done: !!result })),
  };
}

/**
 * The reviewer runs the review scripts recorded: session id -> { name, target, model, decision }.
 * Each run is logged as it starts ("review-start", no decision yet) and again with its result;
 * events are read oldest first, so the result replaces the start.
 */
export function reviewerRuns(root, cfg) {
  const runs = new Map();
  if (!cfg) return runs;
  for (const e of readEvents(root, cfg, { days: 30, limit: Infinity })) {
    if ((e.kind === "review" || e.kind === "review-start") && e.session && e.reviewer) {
      runs.set(e.session, { name: e.reviewer, target: e.target, model: e.model, decision: e.decision, detail: e.reason, branch: e.branch ?? null, script: e.script, stage: e.stage ?? null });
    }
  }
  return runs;
}

/**
 * Sessions of this project changed in the last `days` days, newest first, each with its subagents.
 * Headless reviewer runs are marked with `reviewer`. `projectsDir` is ~/.claude/projects (a
 * parameter so tests can point elsewhere); `cfg` lets reviewer runs be named from the event log.
 */
export function listSessions(root, { days = 2, projectsDir = path.join(os.homedir(), ".claude", "projects"), cfg = null } = {}) {
  const since = Date.now() - days * 86_400_000;
  const runs = reviewerRuns(root, cfg);
  const sessions = [];
  for (const checkout of allCheckouts(root)) {
    const folder = transcriptFolder(projectsDir, checkout);
    if (!existsSync(folder)) continue;
    for (const f of readdirSync(folder).filter((x) => x.endsWith(".jsonl"))) {
      const file = path.join(folder, f);
      const mtime = statSync(file).mtimeMs;
      if (mtime < since) continue;
      const id = f.slice(0, -6);
      const t = readTranscript(file);
      if (!t.steps.length) continue;
      const agentCalls = new Map(t.steps.filter((s) => s.kind === "tool" && s.agentType).map((s) => [s.id, s]));
      const subDir = path.join(folder, id, "subagents");
      const subagents = existsSync(subDir) ? readdirSync(subDir).filter((x) => /^agent-.+\.jsonl$/.test(x)).map((x) => {
        const subFile = path.join(subDir, x);
        const agentId = x.slice(6, -6);
        const meta = readJson(path.join(subDir, `agent-${agentId}.meta.json`)) ?? {};
        const call = agentCalls.get(meta.toolUseId) ?? [...agentCalls.values()].find((s) => s.agentId === agentId);
        const sub = readTranscript(subFile);
        const subMtime = statSync(subFile).mtimeMs;
        const finished = meta.finished === true || !!call?.result;
        return overview(sub, {
          agentId, type: meta.agentType ?? call?.agentType ?? "subagent", description: meta.description ?? call?.description ?? "",
          finished, active: !finished && Date.now() - subMtime < 5 * 60_000, updated: new Date(subMtime).toISOString(),
          task: sub.steps.find((st) => st.kind === "brief")?.text.slice(0, 400) ?? "",
        });
      }).sort((a, b) => String(a.first).localeCompare(String(b.first))) : [];
      const firstPrompt = t.steps.find((s) => s.kind === "prompt")?.text ?? "";
      const reviewer = runs.get(id)
        ?? (t.entrypoint && t.entrypoint !== "cli" && /You are an independent reviewer/.test(firstPrompt) ? { name: "reviewer", target: t.branch, model: t.models[0] ?? null, decision: null } : null);
      sessions.push(overview(t, {
        reviewer,
        session: id, checkout, updated: new Date(mtime).toISOString(), active: Date.now() - mtime < 5 * 60_000,
        prompts: t.steps.filter((s) => s.kind === "prompt").slice(-3).map((s) => s.text.slice(0, 400)),
        subagents,
      }));
    }
  }
  return sessions.sort((a, b) => b.updated.localeCompare(a.updated));
}

/** Every step of one session, or of one of its subagents. null if it isn't this project's. */
export function sessionDetail(root, session, agentId, { projectsDir = path.join(os.homedir(), ".claude", "projects") } = {}) {
  if (!/^[\w-]+$/.test(session) || (agentId && !/^[\w-]+$/.test(agentId))) return null;
  for (const checkout of allCheckouts(root)) {
    const folder = transcriptFolder(projectsDir, checkout);
    const file = agentId ? path.join(folder, session, "subagents", `agent-${agentId}.jsonl`) : path.join(folder, `${session}.jsonl`);
    if (existsSync(file)) return readTranscript(file);
  }
  return null;
}

/** Which project branch a session worked on, from the places it used; null if none stands out. */
export function branchFinder(root, cfg, knownFeatures) {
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

// ---------- the agents page ----------

const firstLine = (text, n = 160) => {
  const line = String(text ?? "").split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  return line.length > n ? `${line.slice(0, n)}…` : line;
};
const agentName = (type) => String(type ?? "agent").replace(/^workflow-gates:/, "");
/** Absolute paths shortened to their last three parts: "…/feat-api--01/src/api.ts". */
const shortPaths = (text) => text.replace(/(?:[A-Za-z]:)?(?:[\\/][^\s\\/"'`:;|&]+){4,}/g, (p) => `…/${p.split(/[\\/]/).slice(-3).join("/")}`);
const latestStep = (x) => {
  const step = x.recent?.at(-1);
  return step ? { text: firstLine(shortPaths(`${step.name}: ${step.summary}`)), at: step.at, error: step.error } : null;
};

/** What a reviewer run checks: "spec", "note", "tickets", "code", or null if unknown. */
function reviewKind(r) {
  return r.stage ?? r.script?.match(/^review-plan (spec|note|tickets)$/)?.[1] ?? (r.script === "reviewer" && r.branch ? "code" : null);
}

/** "the spec of ", "the tickets of ", "the code of " ... for a reviewer's brief. */
function reviewWhat(r) {
  const kind = reviewKind(r);
  return kind ? `the ${kind} of ` : "";
}

/**
 * What the dashboard shows: every session of the last `days` days (main sessions and headless
 * reviewers), each with its subagents. Each has a name, model, weighted tokens, a one-line brief
 * of its job, its latest step, and whether it is running. Running sessions first.
 */
export function listAgents(root, { days = 1, projectsDir, cfg = null } = {}) {
  // The branch each subagent worked on, from the folders and files its tool calls used (as token use counts it).
  const branchOf = cfg ? branchFinder(root, cfg, new Set()) : () => null;
  const sessions = listSessions(root, { days, projectsDir, cfg }).map((s) => {
    const agents = s.subagents.map((a) => ({
      id: a.agentId, name: agentName(a.type), model: a.models.at(-1) ?? null, tokens: a.tokens,
      brief: firstLine(a.description) || firstLine(a.task) || agentName(a.type), now: latestStep(a), active: a.active, updated: a.updated,
      workedOn: branchOf(a.places),
    }));
    const r = s.reviewer;
    const onBranch = s.branch && s.branch !== "HEAD" && s.branch !== cfg?.mainBranch ? s.branch : null;
    return {
      workedOn: r ? (r.branch ?? null) : onBranch,
      review: r ? { kind: reviewKind(r), target: r.target ?? null } : null,
      // A reviewer recognised only by its prompt (started by an older plugin version) has no name yet.
      id: s.session, kind: r ? "reviewer" : "session", name: r ? (r.name === "reviewer" ? "AI reviewer" : `${r.name} reviewer`) : "Main session",
      model: s.models.at(-1) ?? null, tokens: s.tokens, branch: s.branch ?? null,
      brief: r ? `Reviewing ${reviewWhat(r)}${r.target ?? s.branch ?? "the project"}`
        : firstLine(s.title) || firstLine(s.prompts.at(-1)) || "Waiting for your first message",
      now: latestStep(s), active: s.active || agents.some((a) => a.active), updated: s.updated, agents,
    };
  });
  return { sessions: sessions.sort((a, b) => Number(b.active) - Number(a.active) || b.updated.localeCompare(a.updated)) };
}

// ---------- the plans and tickets tabs ----------

// The Plans and Tickets tabs never read the worktree: only git's objects and the review records,
// which the review scripts write. So a link, a hard link or a special file an agent puts in place of
// a spec or ticket can't make the dashboard show another file or hang.

/** A committed file's exact text, from git's objects (a committed link shows only the path it names). */
function committedText(root, ref, rel) {
  const r = spawnSync("git", ["show", `${ref}:${rel}`], { cwd: root, encoding: "utf8", maxBuffer: 16 << 20 });
  return r.status === 0 ? r.stdout : null;
}

/** The newest version of `feature`'s spec that the spec review read, from its records: { version, text, at }. */
function lastReviewedSpec(root, cfg, feature, current) {
  const dir = recordsDir(root, cfg, "reviews");
  const copy = (name) => path.join(dir, name, "spec.md");
  // The current version first: the one the owner approves.
  if (current && existsSync(copy(`spec-${current}`))) return { version: current, text: readFileSync(copy(`spec-${current}`), "utf8") };
  if (!existsSync(dir)) return null;
  const reviewed = readdirSync(dir).filter((d) => /^spec-[0-9a-f]+$/.test(d))
    .map((d) => ({ d, r: readJson(path.join(dir, d, "receipt.json")) }))
    .filter(({ d, r }) => r?.feature === feature && existsSync(copy(d)))
    .sort((a, b) => String(b.r.at).localeCompare(String(a.r.at)));
  return reviewed.length ? { version: reviewed[0].d.slice(5), text: readFileSync(copy(reviewed[0].d), "utf8") } : null;
}

/**
 * Which spec text the Plans tab shows: the version last reviewed, else the committed one. `draft` is
 * true when the worktree holds a newer version that hasn't been reviewed yet.
 */
function shownSpec(root, cfg, f) {
  const reviewed = lastReviewedSpec(root, cfg, f.feature, f.blob);
  if (reviewed) return { ...reviewed, source: "reviewed", draft: !!f.blob && f.blob !== reviewed.version };
  const ref = f.branch ?? cfg.mainBranch;
  const text = committedText(root, ref, f.spec);
  const version = text === null ? null : git(["rev-parse", "-q", "--verify", `${ref}:${f.spec}`], root);
  return { version, text, source: text === null ? null : "committed", draft: !!f.blob && f.blob !== version };
}

/** Where a ticket is, in words: not started, being built, in review, passed, on main. */
function ticketStatus(t) {
  if (t.merged) return { state: "done", text: "On main" };
  if (t.review?.passed) return { state: "done", text: "Passed review, waiting to merge" };
  if (t.review) return { state: "failed", text: "Review found problems; being fixed" };
  if (t.exists) return { state: "active", text: t.commit ? "Being built" : "Started" };
  return { state: "todo", text: "Not started" };
}

/** Where a spec is, in words, and whether it waits for the owner. */
function specStatus(f, paused) {
  const s = f.steps;
  if (s.approval.state === "done") return { state: "done", text: s.approval.detail.startsWith("approved by") ? "Approved by its review (small change)" : "Approved by you" };
  if (s.approval.state === "owner") return { state: "owner", text: `Waiting for you: type approve ${f.feature}` };
  if (paused) return { state: "owner", text: `Review stopped after too many failed rounds: type continue ${f.feature} to let it go on` };
  if (s.specReview.state === "failed") return { state: "failed", text: `Review found problems (${s.specReview.detail}); the planner is fixing them` };
  if (s.specReview.state === "active") return { state: "active", text: "Written; waiting for its review" };
  return { state: "active", text: "The planner is writing it" };
}

/**
 * The Plans and Tickets tabs: per feature, its spec's text and where it stands, the reviewer's brief
 * for the current version, the owner's recorded decisions, and every ticket with its text and status.
 * Features still in progress first, then finished ones by latest activity.
 */
export function listPlans(root, cfg, { paused = () => false } = {}) {
  const features = buildState(root, cfg).features.map((f) => {
    const shown = shownSpec(root, cfg, f);
    const brief = shown.source === "reviewed" ? readReport(root, cfg, `spec-${shown.version}`, "spec-review.md") : null;
    const ref = f.branch ?? cfg.mainBranch;
    return {
      feature: f.feature, lane: f.lane, done: f.done, lastActivity: f.lastActivity,
      spec: {
        path: f.spec, version: shown.version ? shown.version.slice(0, 8) : null, text: shown.text, source: shown.source, draft: shown.draft,
        status: specStatus(f, f.steps.approval.state !== "done" && paused(f.feature)),
        brief: brief ? brief.replace(/\n*^\s*\**VERDICT:.*$/gim, "").trim() : null,
        ownerDecisions: f.ownerDecisions || null,
      },
      tickets: f.lane === "small" ? [] : f.tickets.filter((t) => t.file).map((t) => {
        const text = committedText(root, ref, t.file); // as committed: what the tickets review checked
        return {
          nn: t.nn, path: t.file, branch: t.branch, text,
          title: text?.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? t.slug.replace(/-/g, " "),
          status: ticketStatus(t),
        };
      }),
      ticketsReview: f.steps.ticketsReview,
    };
  });
  return { features: features.sort((a, b) => Number(a.done) - Number(b.done) || String(b.lastActivity).localeCompare(String(a.lastActivity))) };
}

// ---------- the board ----------

const COLUMNS = [
  { id: "todo", title: "To do" },
  { id: "doing", title: "In progress" },
  { id: "owner", title: "Waiting for you" },
  { id: "done", title: "Done" },
];
const columnOf = { todo: "todo", active: "doing", failed: "doing", owner: "owner", done: "done" };
const BOARD_DONE_DAYS = 3; // a finished feature stays on the board this long after its last commit
const LOOSE_DONE_LIMIT = 12; // finished agents not on any task, newest first

/** Where a feature's planning stands: its spec first, then its tickets. */
function planStatus(f, paused) {
  if (f.steps.approval.state !== "done") return specStatus(f, paused);
  if (f.lane === "small") return { state: "done", text: "Approved" };
  const s = f.steps;
  if (s.ticketsReview.state === "done") return { state: "done", text: `Approved; ${f.tickets.filter((t) => t.file).length} ticket(s) reviewed` };
  if (s.ticketsReview.state === "failed") return { state: "failed", text: `Tickets review found problems (${s.ticketsReview.detail}); the planner is fixing them` };
  if (s.ticketsReview.state === "active") return { state: "active", text: "Tickets written; waiting for their review" };
  return { state: "active", text: "Approved; the planner is writing the tickets" };
}

const taskCache = new Map(); // root -> { at, tasks }

/** The board's tasks: each feature's plan and each ticket, with where it stands. */
function boardTasks(root, cfg, paused) {
  const cards = new Map();
  const since = Date.now() - BOARD_DONE_DAYS * 86_400_000;
  for (const f of buildState(root, cfg).features) {
    if (f.done && f.lastActivity && new Date(f.lastActivity).getTime() < since) continue;
    const ref = f.branch ?? cfg.mainBranch;
    cards.set(`plan:${f.feature}`, {
      id: `plan:${f.feature}`, kind: "plan", feature: f.feature,
      title: f.lane === "small" ? "Change note" : "Spec and tickets",
      status: planStatus(f, f.steps.approval.state !== "done" && paused(f.feature)),
    });
    for (const t of f.tickets) {
      const text = t.file ? committedText(root, ref, t.file) : null;
      cards.set(`ticket:${t.branch}`, {
        id: `ticket:${t.branch}`, kind: "ticket", feature: f.feature, nn: t.nn || null,
        title: f.lane === "small" ? "Build the change" : (text?.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? t.slug.replace(/-/g, " ")),
        status: ticketStatus(t),
      });
    }
  }
  return [...cards.values()];
}

/**
 * The Agents tab as a board: one card per task (each feature's spec and tickets, and each ticket),
 * in the column for where it stands, with every agent that worked on it today: the planner, the
 * implementer, the operator, the reviewers. Agents not on any task (the main session coordinating,
 * a gate change) get a card of their own. Also returns the sessions, for the list view.
 */
export function listBoard(root, cfg, { paused = () => false, projectsDir, days = 1, tasksCacheMs = 0 } = {}) {
  const { sessions } = listAgents(root, { days, projectsDir, cfg });
  // Tasks change slowly and cost git calls to read; agents change by the second. The server reuses
  // the task list for a few seconds (tasksCacheMs), while the agents on it are always fresh.
  const cached = taskCache.get(root);
  const tasks = tasksCacheMs && cached && Date.now() - cached.at < tasksCacheMs ? cached.tasks : boardTasks(root, cfg, paused);
  if (tasksCacheMs && tasks !== cached?.tasks) taskCache.set(root, { at: Date.now(), tasks });
  const cards = new Map(tasks.map((t) => [t.id, { ...t, agents: [] }]));

  // Which card an agent's work belongs on, or null.
  const cardFor = (a, review) => {
    if (review?.kind === "spec" || review?.kind === "note" || review?.kind === "tickets") {
      return cards.has(`plan:${review.target}`) ? `plan:${review.target}` : null;
    }
    const b = a.workedOn;
    if (!b) return null;
    // A planner's work is the plan, even on a small change's branch (where the build has the same branch).
    const order = a.name === "planner" ? [`plan:${b}`, `ticket:${b}`] : [`ticket:${b}`, `plan:${b}`];
    return order.find((id) => cards.has(id)) ?? (cards.has(`plan:${featureOf(b, cfg)}`) && !ticketOf(b, cfg) ? `plan:${featureOf(b, cfg)}` : null);
  };
  const entry = (a, role) => ({ id: a.id, name: a.name, role, model: a.model, tokens: a.tokens, brief: a.brief, now: a.now, active: a.active, updated: a.updated });
  const loose = [];
  for (const s of sessions) {
    const own = entry(s, s.kind);
    const at = cardFor(s, s.review);
    if (at) cards.get(at).agents.push(own);
    for (const a of s.agents) {
      const id = cardFor(a, null);
      if (id) cards.get(id).agents.push(entry(a, "subagent"));
      else loose.push({ ...entry(a, "subagent"), from: s.name });
    }
    // The main session itself coordinates: its own card, unless it worked in one task's worktree.
    if (!at) loose.push(own);
  }

  const columns = COLUMNS.map((c) => ({ ...c, cards: [] }));
  const byId = Object.fromEntries(columns.map((c) => [c.id, c]));
  const byNewest = (a, b) => String(b.updated).localeCompare(String(a.updated));
  for (const card of cards.values()) {
    const agents = card.agents.sort((a, b) => Number(b.active) - Number(a.active) || byNewest(a, b));
    const active = agents.some((a) => a.active);
    let col = columnOf[card.status.state] ?? "doing";
    if (col === "todo" && active) col = "doing"; // an agent has started on it
    byId[col].cards.push({
      ...card, agents, active,
      tokens: agents.reduce((n, a) => n + (a.tokens ?? 0), 0),
      updated: agents.map((a) => a.updated).sort().at(-1) ?? null,
    });
  }
  const looseCard = (a) => ({
    id: `agent:${a.id}`, kind: "agent", feature: null, title: a.brief,
    status: { state: a.active ? "active" : "done", text: a.active ? "Running" : "Finished" },
    agents: [a], active: a.active, tokens: a.tokens ?? 0, updated: a.updated,
  });
  byId.doing.cards.push(...loose.filter((a) => a.active).map(looseCard));
  byId.done.cards.push(...loose.filter((a) => !a.active).sort(byNewest).slice(0, LOOSE_DONE_LIMIT).map(looseCard));

  // Tasks in workflow order (feature, then ticket number); in progress and done, the latest work first.
  const order = (a, b) => String(a.feature ?? "~").localeCompare(String(b.feature ?? "~")) || (a.kind === "plan" ? -1 : b.kind === "plan" ? 1 : 0) || String(a.nn).localeCompare(String(b.nn));
  for (const c of columns) {
    c.cards.sort(c.id === "todo" || c.id === "owner" ? order : (a, b) => Number(b.active) - Number(a.active) || byNewest(a, b) || order(a, b));
  }
  return { columns, sessions };
}
