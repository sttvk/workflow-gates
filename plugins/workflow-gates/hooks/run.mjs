// Entry point for every hook in hooks.json: `node run.mjs <hook-name>`.
// It loads the hook's module itself, so a broken or missing file can't fail open:
// node exiting 1 would let the tool call through, so the gating hooks exit 2 instead.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const HOOKS = new Set(["pre-tool-gate", "stop-tests", "owner-commands", "session-rules"]);
const FAIL_CLOSED = new Set(["pre-tool-gate", "stop-tests"]);
const name = process.argv[2];

/** Has this project opted in? Checked with plain file reads, so it works even if lib.mjs is broken. */
function optedIn() {
  const dir = process.env.CLAUDE_PROJECT_DIR || process.cwd();
  if (existsSync(path.join(dir, ".claude", "workflow.json"))) return true;
  try {
    // A worktree's .git is a file "gitdir: <main>/.git/worktrees/<name>": check the main checkout too.
    const gitdir = readFileSync(path.join(dir, ".git"), "utf8").match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
    const main = gitdir && path.resolve(dir, gitdir).split(/[\\/]\.git[\\/]worktrees[\\/]/)[0];
    return !!main && existsSync(path.join(main, ".claude", "workflow.json"));
  } catch {
    return false;
  }
}

function fail(err) {
  const msg = `workflow-gates: the ${name} hook failed (${err?.message ?? err}).`;
  if (FAIL_CLOSED.has(name) && optedIn()) {
    process.stderr.write(`Blocked: ${msg} Tell the user; don't work around it.\n`);
    process.exit(2);
  }
  process.stdout.write(JSON.stringify({ systemMessage: `${msg} Nothing was recorded.` }));
  process.exit(0);
}

process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);
if (!HOOKS.has(name)) fail(new Error(`unknown hook "${name}"`));
await import(`./${name}.mjs`).catch(fail);
