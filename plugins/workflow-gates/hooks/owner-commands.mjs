// UserPromptSubmit hook: the owner's commands, typed in chat.
//
//   approve <feature>   approve the newest version of <specsDir>/<feature>.md that passed the spec review
//   revoke <feature>    take back every approval of that feature's spec
//   continue <feature>  allow more spec review rounds after review.specReview.maxRounds failed
//   dashboard           show the dashboard's address (starting it if it isn't running). Answered
//                       here, so the message never reaches Claude and costs no tokens.
//
// This hook only runs on messages the owner types, so no agent can approve a spec.
// An approval is tied to the spec's exact contents: any later edit needs a new review and approval.
// No .claude/workflow.json in the project: the hook does nothing.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { readInput, repoRoot, featureOf, loadConfig, logEvent, actorOf, SCRIPTS_DIR } from "./lib.mjs";
import { approveSpec, continueSpecReview, revokeSpec, specReviewPaused } from "./approvals.mjs";

let logged = null; // { cfg, event }: the owner command being handled, for the event log

/** Show `forOwner` in the terminal and give `forClaude` to Claude. Never blocks the message. */
function reply(forOwner, forClaude = forOwner) {
  if (logged) logEvent(logged.cfg.main, logged.cfg, { ...logged.event, decision: forOwner.startsWith("✓") ? "allow" : "refused", reason: forOwner });
  process.stdout.write(JSON.stringify({
    systemMessage: forOwner,
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: forClaude },
  }));
  process.exit(0);
}

/**
 * Is a person typing in an interactive session? Headless sessions (`claude -p`) report
 * entrypoint "sdk-cli" and attended "0"; a session started by another Claude session
 * (e.g. from its shell) has a `claude` process above it. Both are refused.
 */
function ownerAtKeyboard(cfg) {
  const env = process.env;
  if (env[cfg.reviewerEnv] === "1") return "a reviewer session";
  if (env.CLAUDE_CODE_ENTRYPOINT && env.CLAUDE_CODE_ENTRYPOINT !== "cli") return `a ${env.CLAUDE_CODE_ENTRYPOINT} session`;
  if (env.CLAUDE_CODE_SESSION_ATTENDED === "0") return "an unattended session";
  if (process.platform === "win32") return null; // no ps; the checks above still apply
  // Walk up from this session's own claude process; any claude above it means it was started by Claude.
  let pid = env.CLAUDE_PID ? parentOf(env.CLAUDE_PID) : null;
  for (let i = 0; pid && pid > 1 && i < 30; i++, pid = parentOf(pid)) {
    const comm = execFileSync("ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    if (path.basename(comm) === "claude" || comm.includes("/claude/versions/")) return "a session started by another Claude session";
  }
  return null;
}

function parentOf(pid) {
  try {
    return Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim()) || null;
  } catch {
    return null;
  }
}

/**
 * "dashboard": answer with its address and stop the message there (it never reaches Claude).
 * A stopped dashboard is started again, even with dashboard.autoStart off: the owner asked for it.
 */
async function showDashboard(cfg) {
  let reason;
  try {
    const { ensureDashboard } = await import("../scripts/lib/dashboard-service.mjs");
    const { url, started } = await ensureDashboard(cfg);
    reason = `workflow-gates: dashboard at ${url}${started ? " (started it again)" : ""}`;
  } catch (err) {
    reason = `workflow-gates: ${err.message}. Start it in your own terminal: node "${path.join(SCRIPTS_DIR, "dashboard.mjs")}" "${cfg.main}" --open`;
  }
  process.stdout.write(JSON.stringify({ decision: "block", reason }));
  process.exit(0);
}

try {
  const input = readInput();
  const typed = (input.prompt ?? "").trim();
  if (/^(\/workflow-gates:)?dashboard$/i.test(typed)) {
    const cfg = loadConfig(process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd());
    if (!cfg || process.env[cfg.reviewerEnv]) process.exit(0); // not active here: an ordinary message
    await showDashboard(cfg);
  }
  const m = typed.match(/^(approve|revoke|continue)\s+(\S+)$/i);
  if (!m) process.exit(0); // an ordinary message
  const dir = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  const cfg = loadConfig(process.env.CLAUDE_PROJECT_DIR || dir);
  if (!cfg) process.exit(0); // the project hasn't opted in
  // "continue <x>" is an ordinary message unless <x> is a feature whose spec review is paused.
  if (m[1].toLowerCase() === "continue") {
    if (!m[2].includes("/")) process.exit(0);
    const r0 = repoRoot(dir);
    if (!r0 || !specReviewPaused(r0, featureOf(m[2], cfg), cfg)) process.exit(0);
  }
  logged = { cfg, event: { kind: "owner", ...actorOf(input, cfg), target: `${m[1].toLowerCase()} ${m[2]}`, cwd: dir } };
  const notOwner = ownerAtKeyboard(cfg);
  if (notOwner) {
    reply(`✗ Ignored "${m[1]}": it came from ${notOwner}, not from the owner typing.`,
      `"${m[1]} ${m[2]}" came from ${notOwner} and was NOT recorded. Only the owner can approve, revoke or continue, in their own session.`);
  }
  const root = repoRoot(dir);
  if (!root) reply("✗ Not inside the project's git repo, so nothing was recorded.");
  const feature = featureOf(m[2], cfg);
  const command = m[1].toLowerCase();
  const r = command === "approve" ? approveSpec(root, feature, cfg, "owner, typed in chat")
    : command === "revoke" ? revokeSpec(root, feature, cfg)
      : continueSpecReview(root, feature, cfg);
  reply(r.forOwner, r.forClaude);
} catch (err) {
  reply(`✗ The approval hook failed (${err.message}). Nothing was recorded.`);
}
