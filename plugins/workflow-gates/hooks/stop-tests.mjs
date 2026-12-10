// Stop and SubagentStop hook (tests-green gate): Claude, and each subagent, may only finish when
// tests pass in every checkout it worked in.
// 1. Find the checkouts: its current folder, plus every repo it edited files in (read from its
//    own transcript, so an implementer in a ticket worktree is tested there, not in the main checkout).
// 2. Per checkout, fingerprint the code and config. Unchanged since the last green run: skip.
// 3. Otherwise run its tests. Any failure -> exit 2, so the agent keeps working and sees the output.
//
// No stop_hook_active escape: that would let Claude stop after one failed try.
// Claude Code's own cap (8 blocks in a row, reset by any tool call) prevents endless loops.
// No .claude/workflow.json in the project: the hook does nothing.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  readInput, block, git, repoRoot, existingDir, isGuarded, detectTestCommand, loadConfig, recordsDir, readJson,
  trackEvents, logEvent, actorOf,
} from "./lib.mjs";

const input = readInput();
const here = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
const sessionCfg = loadConfig(process.env.CLAUDE_PROJECT_DIR || here);
if (!sessionCfg) process.exit(0); // the project hasn't opted in

// Headless reviewers (started by the review scripts) can't edit files and the tests already ran.
if (process.env[sessionCfg.reviewerEnv] === "1") process.exit(0);

// ---------- 1. which checkouts ----------

/** Repos this agent edited files in, from its transcript (its own one for a subagent). */
function editedRoots(transcript) {
  if (!transcript || !existsSync(transcript)) return [];
  const roots = new Set();
  for (const line of readFileSync(transcript, "utf8").split("\n")) {
    if (!line.includes('"tool_use"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const item of entry?.message?.content ?? []) {
      if (item?.type !== "tool_use") continue;
      const file = item.input?.file_path ?? item.input?.notebook_path;
      if (file) {
        const root = repoRoot(existingDir(file));
        if (root) roots.add(root);
      }
    }
  }
  return [...roots];
}

const transcript = input.agent_transcript_path ?? input.transcript_path;
const roots = [...new Set([repoRoot(here), ...editedRoots(transcript)].filter(Boolean))];

// ---------- 2 + 3. per checkout ----------

const failures = [];
const checked = []; // what happened in each checkout, for the event log
for (const root of roots) {
  const cfg = loadConfig(root) ?? sessionCfg; // another repo with its own config uses its own rules
  const files = (git(["ls-files", "-co", "--exclude-standard"], root) ?? "").split("\n").filter((f) => f && isGuarded(f, cfg)).sort();
  if (files.length === 0) { checked.push(`no code: ${root}`); continue; }

  const hash = createHash("sha256");
  for (const f of files) {
    hash.update(f + "\0");
    const full = path.join(root, f);
    hash.update(existsSync(full) ? readFileSync(full) : "<deleted>");
  }
  const fingerprint = hash.digest("hex");

  // The "tests last passed" record lives in the shared .git folder, one file per checkout,
  // where agents can't write (the pre-tool gate blocks .git/ and the records' names).
  const stateFile = path.join(recordsDir(root, cfg, "state"),
    `last-green-${createHash("sha256").update(root).digest("hex").slice(0, 16)}.json`);
  if (readJson(stateFile)?.fingerprint === fingerprint) { checked.push(`unchanged since green: ${root}`); continue; }

  // stopTestCommand: a faster subset (e.g. unit tests) for finishing; the code review runs the full suite.
  const command = cfg.stopTestCommand ?? detectTestCommand(root, cfg);
  if (!command) { checked.push(`no test command: ${root}`); continue; } // code but no test runner set up yet

  const run = spawnSync(command, { cwd: root, shell: true, encoding: "utf8", timeout: 540_000 });
  if (run.status !== 0) {
    const tail = `${run.stdout ?? ""}${run.stderr ?? ""}`.split("\n").slice(-60).join("\n");
    failures.push(`Tests are failing in ${root} (\`${command}\`, exit ${run.status ?? "timeout"}):\n${tail}`);
    checked.push(`failing: ${root}`);
    continue;
  }
  mkdirSync(path.dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ root, fingerprint, command, at: new Date().toISOString() }, null, 2));
  checked.push(`green: ${root}`);
}

const stopEvent = {
  kind: "stop", hook: input.hook_event_name ?? (input.agent_transcript_path ? "SubagentStop" : "Stop"),
  ...actorOf(input, sessionCfg), cwd: here, target: checked.join("\n") || "no checkout to test",
};
trackEvents(sessionCfg.main, sessionCfg, stopEvent); // the block below is recorded with the failures

if (failures.length) {
  block(`You may not finish until the tests pass. Fix the code, not the tests, unless a test is wrong.\n\n${failures.join("\n\n")}`);
}
logEvent(sessionCfg.main, sessionCfg, { ...stopEvent, decision: "allow" });
process.exit(0);
