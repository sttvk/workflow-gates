// Shared helpers for the workflow gates (Claude hooks, review scripts).
// Node only, no dependencies, so it runs the same on Windows, macOS and Linux.
//
// Every project-specific value comes from the project's .claude/workflow.json, read from the
// project's MAIN checkout (never from a worktree's copy, which a branch could change).
// No config file means the plugin is off for that project.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLUGIN_NAME = "workflow-gates";
/** The installed plugin folder these files run from: the only trusted copy of the review scripts. */
export const PLUGIN_ROOT = realPath(path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
export const SCRIPTS_DIR = path.join(PLUGIN_ROOT, "scripts");
/** The command line for one of the plugin's scripts, as agents must type it. */
export const scriptCmd = (name) => `node "${path.join(SCRIPTS_DIR, `${name}.mjs`)}"`;
/** The plugin's own agents, which Claude Code names "<plugin>:<agent>". */
export const PLUGIN_AGENTS = ["planner", "implementer", "operator", "gate-engineer"];

// ---------- hook I/O ----------

/** Read the JSON that Claude Code sends on stdin. */
export function readInput() {
  try {
    return JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

/** Block the action: exit 2 sends this message to Claude. Recorded in the event log when a hook tracks events. */
export function block(message) {
  if (tracked) logEvent(tracked.dir, tracked.cfg, { ...tracked.event, decision: "block", reason: message.trim() });
  process.stderr.write(message.trim() + "\n");
  process.exit(2);
}

// ---------- event log (read by the dashboard) ----------
//
// One JSON line per gate decision, owner command, stop check and script result, in
// <git common dir>/<prefix>-events/<YYYY-MM-DD>.jsonl. Agents can't write there (the pre-tool gate
// blocks .git/ and the records' names). Logging never changes a gate's answer: any failure is ignored.

let tracked = null;

/** From now on, block() also records `event` (the tool call being judged) with decision "block". */
export function trackEvents(dir, cfg, event) {
  tracked = { dir, cfg, event };
}

/**
 * Who acted, from the JSON Claude Code sends a hook. Subagent fields are there only in newer
 * versions. A headless reviewer started by the review scripts carries its name in <reviewerEnv>_NAME.
 */
export function actorOf(input, cfg) {
  return {
    session: input.session_id ?? null,
    agent: input.agent_id ?? null,
    agentType: input.agent_type ?? null,
    reviewer: cfg && process.env[cfg.reviewerEnv] === "1" ? process.env[`${cfg.reviewerEnv}_NAME`] || "reviewer" : null,
  };
}

/** Append one event. Never throws. */
export function logEvent(dir, cfg, event) {
  try {
    const common = commonDir(dir);
    if (!common) return;
    const at = new Date();
    const folder = path.join(common, `${cfg.recordsPrefix}-events`);
    mkdirSync(folder, { recursive: true });
    const clip = (v) => (typeof v === "string" && v.length > 4000 ? `${v.slice(0, 4000)}…` : v);
    const record = Object.fromEntries(Object.entries({ at: at.toISOString(), ...event }).map(([k, v]) => [k, clip(v)]));
    appendFileSync(path.join(folder, `${at.toISOString().slice(0, 10)}.jsonl`), JSON.stringify(record) + "\n");
  } catch {
    /* the log is for people watching; it must never break a gate */
  }
}

// ---------- paths and git ----------

/** Run git in `cwd`; return trimmed stdout, or null if git fails. */
export function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/**
 * The real location of a path, following symbolic links and macOS's /System/Volumes/Data
 * alias, even when the file doesn't exist yet: the deepest existing folder is resolved and
 * the rest appended. So a link like /tmp/x -> the repo can't hide a protected path.
 */
export function realPath(p) {
  let dir = path.resolve(p);
  const rest = [];
  while (!existsSync(dir) && path.dirname(dir) !== dir) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  let real;
  try { real = realpathSync(dir); } catch { real = dir; }
  real = real.replace(/^\/System\/Volumes\/Data(?=\/)/, "");
  return path.join(real, ...rest);
}

/** "~/x" -> "<home>/x". */
export const expandHome = (p) => (p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? path.join(os.homedir(), p.slice(1)) : p);

/** True if `abs` is `dir` or inside it (case ignored: macOS and Windows ignore it too). */
export function isInside(abs, dir) {
  const rel = path.relative(dir.toLowerCase(), abs.toLowerCase());
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Closest existing folder for a path (new files may live in folders not created yet). */
export function existingDir(p) {
  let dir = path.dirname(path.resolve(p));
  while (!existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  return dir;
}

/** Root of the git worktree containing `dir`, or null. Worktrees each get their own root. */
export const repoRoot = (dir) => git(["rev-parse", "--show-toplevel"], dir);

/** The .git folder shared by all worktrees of this repo (absolute path). */
export const commonDir = (dir) => git(["rev-parse", "--path-format=absolute", "--git-common-dir"], dir);

/** Current branch name, also on a fresh repo with no commits. null when detached. */
export const currentBranch = (root) => git(["symbolic-ref", "--short", "-q", "HEAD"], root);

const lines = (out) => (out ? out.split("\n").filter(Boolean) : []);

/** Every checkout of the project: the main one first, then all worktrees (absolute paths). */
export function allCheckouts(dir) {
  const list = git(["worktree", "list", "--porcelain"], dir) ?? "";
  return [...list.matchAll(/^worktree (.+)$/gm)].map((m) => m[1]);
}

/** The main checkout (git always lists it first), or null outside a repo. */
export const mainCheckout = (dir) => allCheckouts(dir)[0] ?? null;

/** The worktree where `branch` is checked out, or null. */
export function worktreeOf(dir, branch) {
  const list = git(["worktree", "list", "--porcelain"], dir) ?? "";
  for (const entry of list.split("\n\n")) {
    if (entry.split("\n").includes(`branch refs/heads/${branch}`)) return entry.match(/^worktree (.+)$/m)?.[1] ?? null;
  }
  return null;
}

/** Path relative to the repo root, always with forward slashes. */
export const relPath = (root, file) => path.relative(root, path.resolve(file)).split(path.sep).join("/");

/** Parsed JSON file, or null when missing or unreadable. */
export function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// ---------- configuration ----------

const OWNER_DECISIONS = [
  "Some questions belong to the owner, who makes business decisions only and never reads code, specs or files:",
  "pricing, tiers and licensing; adding, dropping or changing a user story; how the product behaves as customers see it;",
  "what data is stored, for how long, or where it goes; new paid services or other costs; and contradictions between the project docs.",
  "Tag each such question [owner-decision] and give: the question in plain business words, 2-3 options,",
  "your recommendation, and the cost or revenue impact in one line. Decisions already recorded in the spec's",
  "Owner Decisions section are settled: don't raise them again. Everything technical is your call; never escalate it.",
].join(" ");

/** Every option and its default. templates/workflow.json and docs/REFERENCE.md explain each one. */
export const DEFAULTS = {
  projectName: null,          // default: the main checkout's folder name
  mainBranch: "main",
  specsDir: "specs",
  ticketSeparator: "--",
  worktreesDir: null,         // default: ../<projectName>-worktrees
  recordsPrefix: "workflow",  // .git/<prefix>-reviews, -approvals, -state
  reviewerEnv: "WORKFLOW_REVIEWER",
  bypassEnv: "WORKFLOW_REVIEW_BYPASS",
  stagingDir: "gate-staging",
  rulesDocs: ["docs/WORKFLOW.md"],
  extraGatePaths: [],
  protectedPaths: [],
  projectDocs: [],
  tddSkill: null,
  code: {
    extensions: ["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "cs", "fs", "go", "rs", "java", "kt", "kts", "scala",
      "rb", "php", "swift", "c", "h", "cc", "cpp", "hpp", "m", "mm", "dart", "lua", "ex", "exs", "vue", "svelte"],
    alsoGuarded: ["sh", "bash", "zsh", "ps1", "psm1", "bat", "cmd"],
    guardedConfig: [
      "(^|/)(package(-lock)?\\.json|pnpm-lock\\.yaml|yarn\\.lock|\\.npmrc)$",
      "(^|/)tsconfig[\\w.-]*\\.json$",
      "(^|/)(vitest|jest|vite|webpack|rollup|babel|eslint|prettier)\\.config\\.\\w+$",
      "(^|/)\\.(eslintrc|babelrc|prettierrc)[\\w.]*$",
      "(^|/)[\\w.-]+\\.(csproj|fsproj|sln|slnx)$",
      "(^|/)Directory\\.Build\\.\\w+$",
      "(^|/)(pyproject\\.toml|setup\\.cfg|pytest\\.ini|tox\\.ini|requirements[\\w.-]*\\.txt)$",
      "(^|/)(go\\.(mod|sum)|Cargo\\.(toml|lock)|Gemfile(\\.lock)?|pom\\.xml|build\\.gradle(\\.kts)?|settings\\.gradle(\\.kts)?)$",
      "(^|/)(Makefile|Dockerfile|manifest\\.ya?ml)$",
    ],
  },
  tests: {
    patterns: ["\\.(test|spec)\\.[^/]+$", "(^|/)test_[^/]+\\.py$", "_test\\.(go|py)$"],
    folders: ["tests", "test", "__tests__", "spec"],
    folderSuffixes: [".tests"],
    firstForConfig: false,    // true: config edits (package.json, tsconfig, ...) also wait for a changed test
  },
  testCommand: null,          // null: detect npm / dotnet / go / cargo / pytest
  stopTestCommand: null,      // what agents run before they may finish. null: testCommand. The review always runs testCommand.
  reuseReviewsAfterRebase: true, // keep AI reviewers' passes when a rebase leaves the branch's own change identical
  smallChanges: {
    prefixes: ["fix/", "chore/"], // branches in the small-change lane (empty: no lane)
    autoApprove: false,       // true: a passing note review is the approval; false: the owner types "approve <branch>"
    maxFiles: 5,              // changed files, not counting tests and uncounted files
    maxLines: 80,             // changed lines (added + removed), same counting
    uncounted: ["(^|/)(package-lock\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock|Cargo\\.lock|go\\.sum|Gemfile\\.lock|poetry\\.lock|composer\\.lock|packages\\.lock\\.json)$"],
    sections: ["Problem", "Change", "How it is tested"],
  },
  staticChecks: { npmScripts: ["typecheck", "lint"], commands: [] },
  dashboard: {
    autoStart: true,          // the session-start hook starts the read-only dashboard in the background
    port: 4317,               // first port tried; a busy one moves on to the next free port
  },
  structure: {
    codeFolders: [],          // empty: no folder rule
    codeFiles: [],
    importRules: [],
    specSections: ["Problem Statement", "Solution", "User Stories", "Implementation Decisions",
      "Testing Decisions", "Out of Scope", "Owner Decisions"],
  },
  agents: {
    planner: "opus", "gate-engineer": "opus", implementer: "sonnet", operator: "haiku",
    Explore: null, Plan: null, "claude-code-guide": null, "web-fetch": null,
  },
  ownerDecisions: OWNER_DECISIONS,
  review: {
    reviewers: [
      {
        name: "correctness", model: "sonnet", skill: null,
        instructions: "Read the project's docs first ({docs}). Look for correctness bugs, weak or missing tests, and anything that doesn't do what the ticket and spec ask.",
        focus: "the ticket at {ticket}, the spec at {spec}, test quality, and correctness bugs",
        rating: "Tag every finding [critical], [major] or [minor]. Critical means: the change fails the ticket's or spec's main purpose, has a bug that would cause real harm in normal use, loses data, or has a security hole. Edge cases with limited impact are major, not critical.",
        blocking: "the number of [critical] findings",
      },
      {
        name: "security", model: "opus", skill: null,
        instructions: "Look for security vulnerabilities this change introduces or exposes: injection, broken authentication or authorisation, secrets in code or logs, unsafe handling of input, files or network data, and risky dependencies. Do not write any files.",
        focus: "security vulnerabilities introduced or exposed by these changes",
        rating: "Give each finding a severity (critical, high, medium, low) and say whether it is confirmed or needs validation.",
        blocking: "the number of confirmed findings with severity high or critical",
      },
      {
        name: "architecture", model: "sonnet", skill: null,
        instructions: "Read the project's CLAUDE.md, its docs ({docs}) and docs/decisions/ if it exists. They describe the architecture this code must follow: where code lives, which parts may depend on which, the patterns the project uses, and its Must rules. Check that the change fits them: new code in the right place, no dependency the documents rule out, the project's existing patterns reused instead of a second way of doing the same thing, and no recorded decision silently reversed. Folder layout and import rules from .claude/workflow.json are already checked by a script; don't repeat them. If the documents say nothing about something, it is not a finding.",
        focus: "fit with the documented architecture, patterns, decisions and Must rules",
        rating: "Tag [blocking] only a finding that breaks something the documents state, and quote the line you rely on. Everything else is [advisory].",
        blocking: "the number of [blocking] findings",
      },
      {
        name: "clean-code", model: "sonnet", skill: null,
        instructions: "Review how easy this change is to read and to change safely, against the conventions in the project's CLAUDE.md and the code around it. Tag [blocking]: logic duplicated where the copies must stay in sync; names that say something different from what the code does; dead or commented-out code left behind; a function or file that mixes unrelated jobs so changing one risks the others; and breaking a Must rule in CLAUDE.md. Style preferences, anything a linter or formatter covers, and small naming choices are [advisory].",
        focus: "readability, duplication, naming and the project's conventions",
        rating: "Tag every finding [blocking] or [advisory] as described. Only [blocking] holds up the merge.",
        blocking: "the number of [blocking] findings",
      },
      {
        name: "performance", model: "sonnet", skill: null, advisory: true,
        instructions: "Look for performance problems this change introduces at the scale the project's docs ({docs}) describe: queries or API calls inside loops (N+1), loading whole tables or lists without a limit or pagination, work repeated on every request that could be done once, blocking calls on hot paths, unbounded memory growth, and new queries without a fitting index. Say how often the code runs and what it costs, with numbers where you can.",
        focus: "performance at the project's expected scale",
        rating: "Tag each finding [major] (slow or costly at the expected scale) or [minor]. Your findings are advice for the implementer; they don't block the merge.",
        blocking: "the number of [major] findings",
      },
    ],
    // Design reviewers for a feature's spec, run beside the spec reviewer (review.plan.spec) by
    // review-plan.mjs. Same fields as reviewers. Catching a design problem in the spec is cheaper
    // than in code. Small-change notes skip them.
    specReviewers: [
      {
        name: "security", model: "opus", skill: null,
        instructions: "Read the spec at {spec} and the project docs ({docs}). Look for security problems in the design before it is built: data that needs protecting and how the spec protects it; who can see or change what (authentication and authorisation for every new action, screen or endpoint); input from users or other systems that the design trusts without checks; secrets; and new third-party services or data leaving the system.",
        focus: "the security of the design",
        rating: "Tag [blocking] a gap an implementer would otherwise build insecurely, and say what the spec must add. Everything else is [advisory]. What data is stored, kept or shared is the owner's decision.",
        blocking: "the number of [blocking] findings",
      },
      {
        name: "architecture", model: "sonnet", skill: null,
        instructions: "Read the spec at {spec}, the project's CLAUDE.md, its docs ({docs}) and docs/decisions/ if it exists. Check that the design fits the documented architecture: where the new parts go, which existing parts they use, that existing modules and patterns are reused instead of a second way of doing the same thing, and that no recorded decision is reversed without saying so.",
        focus: "fit with the documented architecture and decisions",
        rating: "Tag [blocking] a conflict with something the documents state (quote the line), or a design choice the spec leaves to the implementer that the architecture depends on, such as where data lives or which module owns a rule. If the documents say nothing about it, it is not a finding. Everything else is [advisory].",
        blocking: "the number of [blocking] findings",
      },
      {
        name: "clean-code", model: "sonnet", skill: null,
        instructions: "Read the spec at {spec}. Judge whether the design will be simple to build and to change: one clear name per concept, used the same way throughout the spec; no two mechanisms for the same job; responsibilities clearly split; and nothing designed only for imagined future needs.",
        focus: "the simplicity and clarity of the design",
        rating: "Tag [blocking] two names for one concept (or one name for two), and two mechanisms for the same job. Everything else is [advisory].",
        blocking: "the number of [blocking] findings",
      },
      {
        name: "performance", model: "sonnet", skill: null, advisory: true,
        instructions: "Read the spec at {spec} and the project docs ({docs}). Work out the scale the design must handle (users, records, requests, how often jobs run) and point out designs that won't hold up: per-item calls that become N+1, lists or exports without paging or limits, work on every request that could be done once, and jobs whose cost grows with all the data. If the expected volume matters and nobody wrote it down, ask for it: that is an owner question only when it depends on business plans.",
        focus: "whether the design holds up at the expected scale",
        rating: "Tag each finding [major] (slow or costly at the expected scale) or [minor]. Your findings are advice for the planner; they don't hold up approval.",
        blocking: "the number of [major] findings",
      },
    ],
    // Fix rounds: a reviewer that passed the round before is not run again when the fix since its
    // own last real run is at most maxLines changed lines, only in files it already reviewed, and
    // its prompt and documents are unchanged. alwaysRerun names reviewers that run every round.
    // maxLines 0 runs every reviewer every round.
    fixRounds: { maxLines: 40, alwaysRerun: ["security"] },
    // How a feature's spec review spends tokens (review-plan.mjs spec; small-change notes skip it).
    specReview: {
      maxLines: 300,          // a longer spec fails at once, before any AI reviewer runs. 0: no limit
      designAfterSpec: true,  // the design reviewers (specReviewers) run only once the spec reviewer passes
      maxRounds: 3,           // after this many failed AI rounds the review stops until the owner types "continue <feature>". 0: no limit
      carryOverLines: 0,      // >0: a design reviewer that passed isn't run again while the spec changed by at most this many lines since
      designModel: null,      // e.g. "sonnet": every design reviewer runs on this model instead of its own
      skipAdvisory: false,    // true: advice-only design reviewers (performance) don't run on specs
    },
    plan: {
      spec: {
        model: "opus",
        instructions: "You review the spec at {spec} before the owner approves it. Read it, then the project docs ({docs}) and docs/decisions/ if it exists. Tag [blocking] anything an implementer would have to guess: missing or vague requirements, contradictions with the docs that aren't owner questions, user stories without testable acceptance criteria, and rules or calculations without worked examples (concrete inputs and the expected result). Check that the spec follows every decision in its Owner Decisions section.\n\nThen write a brief for the owner in plain business language: no code, no file paths, no jargon. Use exactly these sections:\n## What the customer gets\n(3 lines at most)\n## Decisions needed\n(D1, D2, ... each with the question, options, your recommendation and the cost or revenue impact; or 'None')\n## Decisions already recorded\n(one line each, from the Owner Decisions section; or 'None')\n## Worked examples the owner signs off\n(3-6 examples from the spec in business terms)\n## Problems the agents will fix first\n(one line per [blocking] item; or 'None')",
      },
      note: {
        model: "sonnet",
        instructions: "You review a small-change note at {spec} before any code is written. A small change is a bug fix, a dependency or config update, or a small internal improvement; it skips the full spec and tickets. Read the note and the project docs ({docs}) as needed. Tag [blocking] if the problem or the change is too vague to check, or if 'How it is tested' doesn't name a test that would fail before the change and pass after it (a dependency or config update may say which existing tests cover it). Tag [owner-decision] if the change does more than restore intended behaviour: it changes how the product behaves as customers see it, adds a user story, stores or sends different data, or adds a cost. Tag [blocking] if it is too big for one small change and needs a full feature spec.\n\nThen write a brief for the owner in plain business language with exactly these sections:\n## What changes\n(2 lines at most)\n## Why\n(1-2 lines)\n## Risk\n(1 line: what could go wrong for customers, or 'None')",
      },
      tickets: {
        model: "opus",
        instructions: "You review the tickets in {tickets}/ against the approved spec at {spec}. Tag [blocking]: a user story or worked example that no ticket covers; a ticket that can't be built and tested on its own; missing or wrong 'Blocked by' edges; a ticket too big for one focused working session; two tickets that would change the same code in parallel with no dependency between them; a ticket that does something the spec doesn't ask for. Only scope changes are [owner-decision] here. End with a table: ticket, what it delivers, blocked by, and which tickets can run in parallel.",
      },
      gates: {
        model: "opus",
        instructions: "You review a proposed change to this project's workflow gates: the workflow-gates plugin's hooks and scripts, the git hook, agent definitions, the project's .claude/ settings and workflow config, and the agents' rules files. They force every agent to follow the project's workflow. The owner never reads code, so explain each change in one plain sentence they can follow. Tag a change [weakens] if it removes or loosens a check, opens a way around one, lets agents approve their own work or change their own rules, changes which model runs a step, or lowers what reviewers block on. Tag everything else [safe]. Start with a 3-line summary for the owner, then list each change.",
      },
    },
  },
};

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

/** Where the project's config lives: <main checkout>/.claude/workflow.json. null outside a repo. */
export function configFile(dir) {
  const main = mainCheckout(dir);
  return main ? path.join(main, ".claude", "workflow.json") : null;
}

/**
 * The project's config with defaults filled in, or null when the project hasn't opted in
 * (no config file). Throws when the file exists but can't be used, so callers fail closed.
 */
export function loadConfig(dir) {
  const file = configFile(dir);
  if (!file || !existsSync(file)) return null;
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${err.message})`);
  }
  return resolveConfig(raw, path.dirname(path.dirname(file)));
}

/** Defaults + the project's values. Keys starting with "_" are comments. */
export function resolveConfig(raw, main) {
  if (!isObj(raw)) throw new Error("workflow.json must hold a JSON object");
  const cfg = structuredClone(DEFAULTS);
  for (const [key, value] of Object.entries(raw)) {
    if (key.startsWith("_")) continue;
    if (!(key in DEFAULTS)) throw new Error(`workflow.json has an unknown option "${key}"`);
    // Objects merge one level deep (code, tests, ...); "agents" is the full allow-list, so it replaces.
    cfg[key] = isObj(value) && isObj(DEFAULTS[key]) && key !== "agents" && key !== "review"
      ? { ...DEFAULTS[key], ...value }
      : value;
  }
  if (raw.review) {
    cfg.review = {
      reviewers: raw.review.reviewers ?? DEFAULTS.review.reviewers,
      specReviewers: raw.review.specReviewers ?? DEFAULTS.review.specReviewers,
      fixRounds: { ...DEFAULTS.review.fixRounds, ...(raw.review.fixRounds ?? {}) },
      specReview: { ...DEFAULTS.review.specReview, ...(raw.review.specReview ?? {}) },
      plan: { ...DEFAULTS.review.plan, ...(raw.review.plan ?? {}) },
    };
  }
  const sr = cfg.review.specReview;
  const count = (n) => Number.isInteger(n) && n >= 0;
  if (!count(sr.maxLines) || !count(sr.maxRounds) || !count(sr.carryOverLines) || typeof sr.designAfterSpec !== "boolean" ||
      typeof sr.skipAdvisory !== "boolean" || !(sr.designModel === null || (typeof sr.designModel === "string" && sr.designModel))) {
    throw new Error("review.specReview: maxLines, maxRounds and carryOverLines must be whole numbers (0 or more), designAfterSpec and skipAdvisory true or false, designModel a model name or null");
  }
  if (!/^[\w.-]+$/.test(cfg.recordsPrefix)) throw new Error("recordsPrefix may only hold letters, digits, . _ -");
  if (!/^[A-Za-z_]\w*$/.test(cfg.reviewerEnv) || !/^[A-Za-z_]\w*$/.test(cfg.bypassEnv)) throw new Error("reviewerEnv and bypassEnv must be variable names");
  if (!cfg.ticketSeparator || /[\s/]/.test(cfg.ticketSeparator)) throw new Error("ticketSeparator must be non-empty, without spaces or /");
  cfg.main = main;
  cfg.projectName ??= path.basename(main);
  cfg.worktreesDir ??= `../${cfg.projectName}-worktrees`;
  // Compiled forms, built once. A bad pattern throws here, so the gates fail closed.
  const ext = (list) => new RegExp(`\\.(${list.map(escapeRe).join("|")})$`, "i");
  cfg.re = {
    code: ext(cfg.code.extensions),
    alsoGuarded: cfg.code.alsoGuarded.length ? ext(cfg.code.alsoGuarded) : /(?!)/,
    config: cfg.code.guardedConfig.map((p) => new RegExp(p, "i")),
    tests: cfg.tests.patterns.map((p) => new RegExp(p, "i")),
    uncounted: cfg.smallChanges.uncounted.map((p) => new RegExp(p, "i")),
  };
  if (typeof cfg.dashboard.autoStart !== "boolean" || !Number.isInteger(cfg.dashboard.port) || cfg.dashboard.port < 0 || cfg.dashboard.port > 65535) {
    throw new Error("dashboard.autoStart must be true or false, and dashboard.port a number from 0 to 65535");
  }
  if (!Array.isArray(cfg.smallChanges.prefixes) || cfg.smallChanges.prefixes.some((p) => typeof p !== "string" || !p || p.includes(cfg.ticketSeparator))) {
    throw new Error("smallChanges.prefixes must be non-empty strings without the ticket separator");
  }
  return cfg;
}

export const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------- records in the shared .git folder ----------

/** <git common dir>/<prefix>-<kind>: reviews, approvals or state. */
export const recordsDir = (dir, cfg, kind) => path.join(commonDir(dir), `${cfg.recordsPrefix}-${kind}`);
/** Where review results for one exact tree (file contents) are stored. */
export const reviewDir = (dir, cfg, tree) => path.join(recordsDir(dir, cfg, "reviews"), tree);
/** The owner's approval of one exact spec version (git blob hash of its contents). */
export const approvalFile = (dir, cfg, blob) => path.join(recordsDir(dir, cfg, "approvals"), `${blob}.json`);
/** The owner revoked this exact spec version: its passing review no longer counts as an automatic approval. */
export const revokedFile = (dir, cfg, blob) => path.join(recordsDir(dir, cfg, "approvals"), `revoked-${blob}.json`);
/** A feature's spec review rounds: failed AI rounds, the rounds allowed, and each design reviewer's last pass. */
export const specRoundsFile = (dir, cfg, feature) =>
  path.join(recordsDir(dir, cfg, "reviews"), "spec-rounds", `${createHash("sha256").update(feature).digest("hex").slice(0, 32)}.json`);
/** Receipt of a spec, tickets or gates review for one exact content hash. */
export const planReceipt = (dir, cfg, kind, hash) => path.join(reviewDir(dir, cfg, `${kind}-${hash}`), "receipt.json");

// ---------- file classification ----------

/** Source or test code (used for folder rules and test detection). */
export const isCode = (rel, cfg) => cfg.re.code.test(rel);

/** Everything the plan, test-first and tests-green gates guard: code, scripts and project/test config. */
export const isGuarded = (rel, cfg) =>
  isCode(rel, cfg) || cfg.re.alsoGuarded.test(rel) || cfg.re.config.some((re) => re.test(rel));

/** Edits that wait for a changed test (test-first): code and scripts, and config only when tests.firstForConfig is on. */
export const needsTestFirst = (rel, cfg) =>
  isCode(rel, cfg) || cfg.re.alsoGuarded.test(rel) || (cfg.tests.firstForConfig && cfg.re.config.some((re) => re.test(rel)));

/** Test code: a test file name pattern, or under a test folder. */
export function isTest(rel, cfg) {
  if (!isCode(rel, cfg)) return false;
  if (cfg.re.tests.some((re) => re.test(rel))) return true;
  const folders = rel.toLowerCase().split("/").slice(0, -1);
  return folders.some((f) => cfg.tests.folders.some((t) => f === t.toLowerCase()) ||
    cfg.tests.folderSuffixes.some((s) => f.endsWith(s.toLowerCase())));
}

const trimSlash = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();

/** Folders (and files) whose contents are gate files, lower case, repo-relative. */
export const gatePaths = (cfg) => [".claude", ".githooks", ".github", ...cfg.extraGatePaths.map(trimSlash)];

/**
 * The gate files: only the owner changes them, through the staging folder and apply-gates.
 * Everything under .claude/ (settings, workflow.json, agents, ...), .githooks/, .github/, the
 * agents' rulebook (every CLAUDE.md, the rules docs, .mcp.json) and the project's extra gate paths.
 * Case is ignored: on macOS and Windows ".Claude" is the same folder as ".claude".
 */
export function isGateFile(rel, cfg) {
  rel = rel.toLowerCase();
  return (
    rel === "claude.md" || rel.endsWith("/claude.md") || rel === ".mcp.json" ||
    cfg.rulesDocs.some((d) => rel === trimSlash(d)) ||
    gatePaths(cfg).some((g) => rel === g || rel.startsWith(`${g}/`))
  );
}

/** Files Claude must never change: the gates, git internals (reviews, approvals) and old approval files. */
export function isProtected(rel, cfg) {
  rel = rel.toLowerCase();
  return isGateFile(rel, cfg) || rel === ".git" || rel.startsWith(".git/") || /\.approved$/i.test(rel);
}

/**
 * True if `rel` is a protected file, a protected folder, or a folder that contains one
 * (e.g. "docs"). The checkout root itself doesn't count, so `cd <worktree> && npm test` works.
 */
export function coversProtected(rel, cfg) {
  if (rel === "" || rel === ".") return false;
  rel = rel.toLowerCase();
  const dirs = [...gatePaths(cfg), ".git", ...cfg.rulesDocs.map(trimSlash)];
  return isProtected(rel, cfg) || isProtected(`${rel}/`, cfg) || dirs.some((d) => d.startsWith(`${rel}/`));
}

/**
 * Files outside the repo that control every session, including reviewers: personal settings
 * (one line there turns off all hooks), personal hooks, and the skills and plugins (this plugin's
 * installed copy lives in ~/.claude/plugins).
 */
export function isPersonalGate(abs, home) {
  const rel = path.relative(home.toLowerCase(), abs.toLowerCase()).split(path.sep).join("/");
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  if (rel === ".claude" || rel === ".agents" || rel === ".agents/skills") return true;
  return (
    /^\.claude\/settings[^/]*$/.test(rel) ||
    /^\.claude\/(hooks|skills|plugins|agents|commands)(\/|$)/.test(rel) ||
    /^\.agents\/skills(\/|$)/.test(rel)
  );
}

/** This plugin's own folder, or a path the project lists in protectedPaths (e.g. the plugin's source). */
export function isOutsideGate(abs, cfg) {
  const dirs = [PLUGIN_ROOT, ...cfg.protectedPaths.map((p) => realPath(expandHome(p)))];
  return dirs.some((d) => isInside(abs, d));
}

// ---------- features, tickets and specs ----------
//
// A feature branch (e.g. feat/engine) holds the spec and tickets.
// Each ticket gets its own branch "<feature><sep><NN>" (e.g. feat/engine--01) in its own worktree.

export const featureOf = (branch, cfg) => branch.split(cfg.ticketSeparator)[0];

/**
 * A branch in the small-change lane (e.g. fix/login-typo): a short note at <specsDir>/<branch>.md
 * instead of a feature spec, no tickets, code on the branch itself, and a size limit at review.
 */
export const isSmallChange = (branch, cfg) =>
  !!branch && !branch.includes(cfg.ticketSeparator) && cfg.smallChanges.prefixes.some((p) => branch.startsWith(p));
export const ticketOf = (branch, cfg) => (branch.includes(cfg.ticketSeparator) ? branch.split(cfg.ticketSeparator)[1] : null);

/** Where a feature's spec and ticket files live. */
export const specPaths = (feature, cfg) => ({
  spec: `${cfg.specsDir}/${feature}.md`,
  tickets: `${cfg.specsDir}/${feature}/tickets`,
});

/** Content hash of a file in the working tree (same hash git gives it once committed). */
/**
 * A file's bytes, only if it is a plain file: null for a link, a folder, a pipe or anything else, and
 * for a missing file. Files agents can replace (specs, staged gate files) are read only this way, so a
 * link can't stand in for another file's contents and a pipe can't hang the reader.
 */
export function readPlainFile(full) {
  return readPlainFileWithMode(full)?.bytes ?? null;
}

/** As readPlainFile, with whether the file is executable, both from the one open file: { bytes, executable } or null. */
export function readPlainFileWithMode(full) {
  let st;
  try { st = lstatSync(full); } catch { return null; }
  if (!st.isFile()) return null;
  let fd = null;
  try {
    fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const fst = fstatSync(fd);
    return fst.isFile() ? { bytes: readFileSync(fd), executable: (fst.mode & 0o111) !== 0 } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Whether something (a file, folder, link or anything else) is at this path. */
export function existsAt(full) {
  try { lstatSync(full); return true; } catch { return false; }
}

/** Git's hash of these exact bytes (no filters), as review-plan records it. */
export function hashBytes(bytes, cwd) {
  const r = spawnSync("git", ["hash-object", "--stdin"], { cwd, input: bytes, encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** A plain file's content hash in git's terms, or null (missing, or not a plain file: see readPlainFile). */
export function blobOfFile(root, rel) {
  const bytes = readPlainFile(path.join(root, rel));
  return bytes === null ? null : hashBytes(bytes, root);
}

/** Content hash of a file as committed at HEAD. */
export const blobAtHead = (root, rel) => git(["rev-parse", "-q", "--verify", `HEAD:${rel}`], root);

/** The ticket file for ticket NN, as committed at HEAD (repo-relative), or null. */
export function ticketFile(root, feature, ticket, cfg) {
  const { tickets } = specPaths(feature, cfg);
  const names = lines(git(["ls-tree", "--name-only", `HEAD:${tickets}`], root));
  const name = names.find((n) => n.startsWith(`${ticket}-`) && n.endsWith(".md"));
  return name ? `${tickets}/${name}` : null;
}

/**
 * Files changed on this branch compared with main: committed, staged,
 * unstaged and untracked. Without a main branch, every file counts.
 */
export function changedFiles(root, cfg) {
  const untracked = lines(git(["ls-files", "--others", "--exclude-standard"], root));
  const base = git(["merge-base", "HEAD", cfg.mainBranch], root);
  const changed = base ? lines(git(["diff", "--name-only", base], root)) : lines(git(["ls-files"], root));
  return [...new Set([...changed, ...untracked])];
}

/**
 * Is this branch allowed to have code? Returns [{ name, ok, detail }] in order:
 * spec exists, owner approved this exact spec, and (for code) it's a ticket branch
 * whose ticket exists and whose tickets passed review.
 *   committed: check what is committed (review) instead of the working tree (edit gate)
 *   code:      the branch changes code, so the ticket checks apply
 */
export function planChecks(root, branch, cfg, { committed, code }) {
  const feature = featureOf(branch, cfg);
  const ticket = ticketOf(branch, cfg);
  const { spec, tickets } = specPaths(feature, cfg);
  const out = [];
  const add = (name, ok, detail) => out.push({ name, ok, detail });

  const blob = committed ? blobAtHead(root, spec) : blobOfFile(root, spec);
  add("spec", !!blob, blob ? spec : `${spec} ${committed ? "is not committed" : "does not exist"}. The planner writes it.`);
  if (!blob) return out;

  const small = isSmallChange(branch, cfg);
  const record = readJson(approvalFile(root, cfg, blob));
  // A small change's passing note review is its approval when the owner turned autoApprove on.
  const noteReview = small && cfg.smallChanges.autoApprove && !existsSync(revokedFile(root, cfg, blob))
    ? readJson(planReceipt(root, cfg, "spec", blob)) : null;
  const approval = record?.feature === feature ? record
    : noteReview?.passed && noteReview.feature === feature ? { at: noteReview.at, auto: true } : null;
  add("approval", !!approval, approval
    ? approval.auto ? `the note passed its review (${approval.at}); small changes are approved automatically here`
      : `the owner approved this ${small ? "note" : "spec"} version (${approval.at})`
    : small && cfg.smallChanges.autoApprove
      ? `${spec} hasn't passed its review. Run \`${scriptCmd("review-plan")} spec <worktree>\`.`
      : `the owner has not approved this version of ${spec}. Run \`${scriptCmd("review-plan")} spec <${small ? "" : "feature-"}worktree>\`, ` +
        `give the owner the brief, and ask them to type: approve ${feature}`);
  if (!approval || !code) return out;
  if (small) {
    add("small change", true, "small-change lane: no tickets; the review checks its size");
    return out;
  }

  if (!ticket) {
    add("ticket branch", false, `code goes on a ticket branch named ${feature}${cfg.ticketSeparator}<NN>, one per file in ${tickets}/`);
    return out;
  }
  const file = ticketFile(root, feature, ticket, cfg);
  add("ticket", !!file, file ?? `no ticket file ${tickets}/${ticket}-*.md is committed on this branch`);

  const tree = git(["rev-parse", "-q", "--verify", `HEAD:${tickets}`], root);
  const review = tree && readJson(planReceipt(root, cfg, "tickets", tree));
  // The tickets were reviewed against one spec version; it must be the approved one.
  const ticketsOk = !!review?.passed && review.specBlob === blob;
  add("tickets review", ticketsOk, ticketsOk
    ? "the tickets passed review"
    : review?.passed
      ? `the tickets in ${tickets}/ were reviewed against an older version of ${spec}. Run ` +
        `\`${scriptCmd("review-plan")} tickets <feature-worktree>\` again, then branch the ticket from that commit.`
      : `the tickets in ${tickets}/ have not passed review. Commit them on ${feature} and run ` +
      `\`${scriptCmd("review-plan")} tickets <feature-worktree>\`, then branch the ticket from that commit.`);
  return out;
}

// ---------- tests ----------

/** The project's test command: the configured one, or detected (npm, dotnet, go, cargo, pytest). null: none yet. */
export function detectTestCommand(dir, cfg) {
  if (cfg?.testCommand) return cfg.testCommand;
  const pkg = readJson(path.join(dir, "package.json"));
  const script = pkg?.scripts?.test ?? "";
  if (script && !script.includes("no test specified")) return "npm test";
  if (findFile(dir, /\.(sln|slnx|csproj|fsproj)$/i, 3)) return "dotnet test";
  if (existsSync(path.join(dir, "go.mod"))) return "go test ./...";
  if (existsSync(path.join(dir, "Cargo.toml"))) return "cargo test";
  if (["pytest.ini", "tox.ini", "conftest.py"].some((f) => existsSync(path.join(dir, f))) ||
      /\[tool\.pytest/.test(existsSync(path.join(dir, "pyproject.toml")) ? readFileSync(path.join(dir, "pyproject.toml"), "utf8") : "")) {
    return "python -m pytest";
  }
  return null;
}

/** True if a file matching `re` exists within `depth` folders, skipping build output. */
function findFile(dir, re, depth) {
  const skip = new Set(["node_modules", ".git", "bin", "obj", "dist", "target", ".venv"]);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isFile() && re.test(entry.name)) return true;
    if (entry.isDirectory() && depth > 0 && !skip.has(entry.name) &&
        findFile(path.join(dir, entry.name), re, depth - 1)) return true;
  }
  return false;
}

// ---------- setup health ----------

/** Problems with the git hook that keeps unreviewed code off main (empty when it's on and current). */
export function gitHookProblems(cfg) {
  const init = `node "${path.join(SCRIPTS_DIR, "init.mjs")}"`;
  const hooksPath = git(["config", "core.hooksPath"], cfg.main);
  const want = path.join(cfg.main, ".githooks");
  if (!hooksPath) return [`git hook off (optional): ${cfg.mainBranch} isn't guarded by git. To turn it on, in your own terminal: ${init} --set-hooks-path`];
  if (path.resolve(cfg.main, hooksPath) !== want) return [`core.hooksPath is ${hooksPath}, not ${want}.`];
  const installed = path.join(want, "reference-transaction.mjs");
  const shipped = path.join(SCRIPTS_DIR, "git-hooks", "reference-transaction.mjs");
  if (!existsSync(installed) || !existsSync(path.join(want, "reference-transaction"))) return [`the main-branch git hook is missing from .githooks/. Owner, in your own terminal: ${init}`];
  if (readFileSync(installed, "utf8") !== readFileSync(shipped, "utf8")) return [`the main-branch git hook in .githooks/ differs from this plugin version's. Owner, in your own terminal: ${init} --update-git-hook`];
  return [];
}

// ---------- owner-only scripts ----------

/**
 * The reason this process may not act for the owner, or null. Refuses when any process above
 * this one is Claude Code (an agent's shell, or `!` inside a Claude session).
 */
export function startedByClaude() {
  if (process.platform === "win32") return null; // no ps; documented as a known limit
  for (let pid = process.ppid, i = 0; pid > 1 && i < 40; i++) {
    let out = "";
    try {
      out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8" }).trim();
    } catch {
      return null;
    }
    const [ppid, ...comm] = out.split(/\s+/);
    const name = comm.join(" ");
    if (path.basename(name) === "claude" || name.includes("/claude/versions/")) return "it was started from inside a Claude session";
    pid = Number(ppid);
  }
  return null;
}
