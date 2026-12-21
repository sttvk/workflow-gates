// SessionStart hook: gives the main session the workflow rules (rules/orchestrator.md) with this
// project's values filled in, since a plugin can't ship a CLAUDE.md. It runs again after /clear
// and compaction, so the rules are never lost. It also warns when the git hook that guards main
// is missing or out of date, and starts (or reuses) the owner's dashboard when dashboard.autoStart is on.
// No .claude/workflow.json in the project: one line saying the plugin is off here.
import { readFileSync } from "node:fs";
import path from "node:path";
import { readInput, loadConfig, logEvent, actorOf, gitHookProblems, PLUGIN_ROOT, SCRIPTS_DIR, scriptCmd } from "./lib.mjs";

const input = readInput();
const dir = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const out = (systemMessage, context) => {
  process.stdout.write(JSON.stringify({
    ...(systemMessage ? { systemMessage } : {}),
    ...(context ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } } : {}),
  }));
  process.exit(0);
};

let cfg;
try {
  cfg = loadConfig(dir);
} catch (err) {
  out(`workflow-gates: the project's config is broken (${err.message}). Every gated tool call will be blocked until the owner fixes it.`,
    `The workflow-gates config is broken: ${err.message}. Tell the owner; don't try to fix .claude/workflow.json yourself.`);
}
if (!cfg) out("workflow-gates: not active here (no .claude/workflow.json). Type /workflow-gates:setup to turn it on.");

const list = (items) => (items.length ? items.map((d) => `\`${d}\``).join(", ") : "(none listed)");
const values = {
  project: cfg.projectName,
  main: cfg.mainBranch,
  specs: cfg.specsDir,
  sep: cfg.ticketSeparator,
  worktrees: cfg.worktreesDir,
  staging: cfg.stagingDir,
  scriptsDir: SCRIPTS_DIR,
  docs: list(cfg.projectDocs),
  rulesDocs: list(cfg.rulesDocs),
  extraGates: cfg.extraGatePaths.map((p) => `, \`${p}\``).join(""),
  agents: Object.entries(cfg.agents).map(([a, m]) => `\`${a}\`${m ? ` (${m})` : ""}`).join(", "),
  guarded: `code (${cfg.code.extensions.map((e) => `.${e}`).join(", ")}), scripts (${cfg.code.alsoGuarded.map((e) => `.${e}`).join(", ") || "none"}) and project/test config (the patterns in \`.claude/workflow.json\`)`,
};
for (const a of ["planner", "implementer", "operator", "gate-engineer"]) {
  values[`model.${a}`] = a in cfg.agents ? (cfg.agents[a] ?? "its default") : "not allowed in this project";
}
for (const s of ["review-plan", "review-worktree", "merge", "review-gates"]) values[`cmd.${s}`] = scriptCmd(s);

values.specReviewers = cfg.review.specReviewers.filter((r) => !(cfg.review.specReview.skipAdvisory && r.advisory))
  .map((r) => `${r.name} (${cfg.review.specReview.designModel ?? r.model}${r.advisory ? ", advice only" : ""})`).join(", ") || "none configured";
// Each code reviewer's own rating rule, for implementer briefs: fewer failed rounds, fewer runs.
values.reviewerRules = cfg.review.reviewers.map((r) =>
  `- **${r.name}**${r.advisory ? " (advice only, never blocks)" : ""}: ${String(r.rating ?? "").replace(/\{docs\}/g, cfg.projectDocs.join(", ") || "none listed")} Blocks on: ${r.advisory ? "owner decisions only" : r.blocking}.`).join("\n") || "- no code reviewers configured";
const sr = cfg.review.specReview;
values.specRoundRules = [
  sr.maxLines ? `A spec over ${sr.maxLines} lines fails at once, before any reviewer reads it.` : null,
  sr.designAfterSpec ? "The design reviewers run only once the spec reviewer passes." : null,
  sr.maxRounds ? `After ${sr.maxRounds} failed rounds in a row the review stops: tell the owner what still blocks, recommend narrowing or splitting the feature, and wait for them to type \`continue <feature>\`.` : null,
].filter(Boolean).join(" ");
values.reviewers = cfg.review.reviewers.map((r) => `${r.name} (${r.model}${r.advisory ? ", advice only" : ""})`).join(", ") || "none configured";

// The small-change lane, described only when the project has one.
const sc = cfg.smallChanges;
const prefixes = sc.prefixes.map((p) => `\`${p}<name>\``).join(" or ");
values.smallGate = sc.prefixes.length ? `, or on a small-change branch (${prefixes}) whose note is approved` : "";
values.configTests = cfg.tests.firstForConfig
  ? "This includes project and test config."
  : "Config files (package.json, tsconfig, ...) don't need a new test, but every change needs passing tests to merge.";
values.smallLane = !sc.prefixes.length ? "" : [
  `**Small changes.** A bug fix, a dependency or config update, or a small internal improvement that changes nothing customers see takes the short lane instead of steps 1-6:`,
  `- The operator creates a worktree for a branch named ${prefixes} from \`${cfg.mainBranch}\` (\`git worktree add ${cfg.worktreesDir}/<name> -b fix/<name>\`).`,
  `- The planner writes a short note at \`${cfg.specsDir}/<branch>.md\` with the sections ${sc.sections.map((x) => `\`${x}\``).join(", ")}, and the operator runs the spec review on it (it uses the lighter note reviewer).`,
  sc.autoApprove
    ? "- A passing note review approves it; tell the owner in one line what is being fixed. The owner can still type `revoke <branch>`."
    : "- When it passes, give the owner the brief in one or two lines and ask them to type `approve <branch>`.",
  "- An implementer makes the change test-first on that branch (no tickets), then the code review and merge as in steps 5 and 6.",
  `- The code review fails a small change over ${sc.maxFiles} files or ${sc.maxLines} changed lines (not counting tests and lockfiles). Anything bigger, or anything customers would notice, is a feature: use steps 1-6.`,
].join("\n");

const template = readFileSync(path.join(PLUGIN_ROOT, "rules", "orchestrator.md"), "utf8");
const rules = template.replace(/\{\{([\w.-]+)\}\}/g, (m, key) => values[key] ?? m);
const warnings = gitHookProblems(cfg);

// The owner's dashboard: started in the background (or the running one reused), never for the
// headless reviewers the review scripts start. A failure here never stops the rules loading.
let dashboard = null;
let dashboardRules = "";
if (cfg.dashboard.autoStart && !process.env[cfg.reviewerEnv]) {
  const manual = `node "${path.join(SCRIPTS_DIR, "dashboard.mjs")}" "${cfg.main}" --open`;
  try {
    const { ensureDashboard, stopCommand } = await import("../scripts/lib/dashboard-service.mjs");
    const { url } = await ensureDashboard(cfg);
    dashboard = `dashboard at ${url} (type "dashboard" any time to see it again)`;
    dashboardRules = `\n\n## The owner's dashboard\nA read-only dashboard of this project's work runs at ${url}. Give the owner that address when they ask ` +
      `(typing \`dashboard\` on its own also shows it, and starts it again if it was stopped) ` +
      `where to watch progress. It keeps running after this session. To stop it, the owner runs this in their own terminal ` +
      `(you can't run it): \`${stopCommand(cfg)}\``;
  } catch (err) {
    dashboard = `${err.message}. Start it in your own terminal: ${manual}`;
  }
}

logEvent(cfg.main, cfg, { kind: "session", ...actorOf(input, cfg), source: input.source ?? null, cwd: input.cwd ?? dir, warnings, dashboard });
const notices = [dashboard, ...warnings].filter(Boolean);
out(
  notices.length ? notices.map((n) => `workflow-gates: ${n}`).join("\n") : null,
  `${rules}${dashboardRules}${warnings.length ? `\n\n## Setup problems to tell the owner about\n${warnings.map((w) => `- ${w}`).join("\n")}` : ""}`,
);
