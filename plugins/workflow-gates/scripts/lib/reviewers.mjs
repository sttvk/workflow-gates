// Runs one AI reviewer as a separate, headless, read-only Claude session on a fixed model.
// Shared by review-worktree.mjs (code), review-plan.mjs (spec, tickets) and review-gates.mjs.
//
// Reviewers are not subagents: no agent starts them, so nobody can steer their verdict. To keep
// them visible, each run gets a known session id and a name ("review: security (feat/x--01)"),
// and the hooks see the reviewer's name in <reviewerEnv>_NAME, so the dashboard and the event log
// can say which reviewer did what.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { logEvent } from "../../hooks/lib.mjs";

/** Fill {spec}, {tickets}, {ticket} and {docs} in a reviewer's text. */
export function fill(text, values) {
  return (text ?? "").replace(/\{(spec|tickets|ticket|docs)\}/g, (m, k) => values[k] ?? m);
}

/** Read-only settings for reviewer sessions: they may read and run read-only git, never edit. */
export function reviewerSettings(outDir) {
  const file = path.join(outDir, "reviewer-settings.json");
  writeFileSync(file, JSON.stringify({
    permissions: {
      allow: ["Read", "Grep", "Glob", "Skill", "Agent",
        "Bash(git diff:*)", "Bash(git log:*)", "Bash(git show:*)", "Bash(git status:*)",
        "Bash(git merge-base:*)", "Bash(git rev-parse:*)", "Bash(git ls-files:*)", "Bash(git ls-tree:*)"],
      deny: ["Edit", "Write", "NotebookEdit"],
    },
  }, null, 2));
  return file;
}

let flags = null;
/** Which session flags this claude supports (older versions have neither). Asked once. */
function cliFlags() {
  if (!flags) {
    const r = spawnSync("claude", ["--help"], { encoding: "utf8", shell: process.platform === "win32", timeout: 30_000 });
    const help = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    flags = { sessionId: /--session-id\b/.test(help), name: /--name\b/.test(help) };
  }
  return flags;
}

/**
 * Run one reviewer and save its report as <outDir>/<name>-review.md.
 * The prompt must ask for a last line "VERDICT: key=<n> key=<n>"; `keys` lists the keys.
 * Returns { output, verdict, sessionId, report }: verdict is { key: number }, or null if the line
 * is missing; sessionId is the reviewer's Claude session (null if this claude can't be given one).
 * `label` names the run for people, e.g. "security (feat/x--01)". `meta` ({ target, branch, stage,
 * script }) is logged as the run starts, so the dashboard can name a reviewer that is still running
 * (its result is logged by the caller when it ends).
 */
export async function runReview({ name, model, prompt, cwd, outDir, keys, cfg, label = name, meta = {} }) {
  if (!model) throw new Error(`reviewer "${name}" has no model in .claude/workflow.json`);
  const sessionId = cliFlags().sessionId ? randomUUID() : null;
  const title = cliFlags().name ? `review: ${label}` : null;
  if (sessionId) {
    logEvent(cfg.main, cfg, {
      kind: "review-start", reviewer: name, model, session: sessionId, target: meta.target ?? null, branch: meta.branch ?? null,
      stage: meta.stage ?? null, script: meta.script ?? "reviewer",
    });
  }
  const { output, ok } = await runClaude(prompt, model, cwd, reviewerSettings(outDir), cfg.reviewerEnv, { sessionId, title, name });
  const report = `${name}-review.md`;
  writeFileSync(path.join(outDir, report), output);
  // A reviewer that crashed or timed out fails, even if its partial output has a VERDICT line.
  if (!ok) return { output, verdict: null, sessionId, report };

  const line = [...output.matchAll(/^\s*\**VERDICT:\**(.*)$/gim)].pop()?.[1] ?? "";
  const verdict = {};
  for (const key of keys) {
    const m = line.match(new RegExp(`\\b${key}\\s*=\\s*(\\d+)`, "i"));
    if (!m) return { output, verdict: null, sessionId, report };
    verdict[key] = Number(m[1]);
  }
  return { output, verdict, sessionId, report };
}

/** `claude -p` on a fixed model, prompt on stdin. Resolves with { output, ok: exited cleanly }. */
function runClaude(prompt, model, cwd, settingsFile, reviewerEnv, { sessionId, title, name }) {
  const win = process.platform === "win32";
  const q = (s) => (win ? `"${s.replace(/"/g, "")}"` : s);
  const args = ["-p", "--model", model, "--output-format", "text", "--settings", q(settingsFile)];
  if (sessionId) args.push("--session-id", sessionId);
  if (title) args.push("--name", q(title));
  return new Promise((resolve) => {
    const child = spawn("claude", args, {
      cwd, shell: win, timeout: 1_800_000,
      // Lets the hooks know this is a read-only reviewer, and which one.
      env: { ...process.env, [reviewerEnv]: "1", [`${reviewerEnv}_NAME`]: name },
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => resolve({ output: `claude could not start: ${e.message}`, ok: false }));
    child.on("close", (code) => resolve(code === 0
      ? { output: out, ok: true }
      : { output: `${out}\n\n[claude exited ${code}]\n${err}`, ok: false }));
    child.stdin.end(prompt);
  });
}
