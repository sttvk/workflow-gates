// PreToolUse hook: runs before Write/Edit/MultiEdit/NotebookEdit/Bash/PowerShell/Agent and the
// tools that put messages into a session.
//   A. Plan gate      - code edits need an owner-approved spec, a ticket branch and reviewed tickets
//   B. Test-first     - implementation edits need a changed test file on the branch
//   D. Self-protect   - never touch the gates, this plugin, .git/ (reviews, approvals) or *.approved,
//                       and never get around the review gate on main
//   E. Agents         - only allowed subagent types, each pinned to its model
//   F. Messages       - scheduled prompts and messages may not carry "approve"/"revoke"/"continue"
// Exit 0 = allow. Exit 2 = block; stderr is shown to Claude as the reason.
// No .claude/workflow.json in the project: everything is allowed (the plugin is off there).
import { existsSync, globSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readInput, block, existingDir, repoRoot, currentBranch, changedFiles, relPath, isGuarded, isTest, needsTestFirst,
  isProtected, isPersonalGate, isOutsideGate, coversProtected, allCheckouts, planChecks, realPath,
  loadConfig, escapeRe, expandHome, isInside, scriptCmd, PLUGIN_ROOT, PLUGIN_NAME, PLUGIN_AGENTS,
  trackEvents, logEvent, actorOf,
} from "./lib.mjs";

// ---------- D. shell commands ----------

// The workflow scripts Claude may run: the installed plugin's copies only, with no shell
// operators in the arguments. A copy anywhere else (a worktree, /tmp) is not trusted.
const ALLOWED_SCRIPTS = ["review-worktree", "review-plan", "review-gates", "merge"];
const ALLOWED_SCRIPT = /^[ \t]*node[ \t]+(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"']+))([ \t]+[^;&|<>`$\r\n]*)?$/;

function isAllowedScript(command, cwd) {
  const m = command.match(ALLOWED_SCRIPT);
  if (!m) return false;
  const abs = realPath(path.resolve(cwd, expandHome(m[1] ?? m[2] ?? m[3])));
  return ALLOWED_SCRIPTS.some((s) => abs.toLowerCase() === path.join(PLUGIN_ROOT, "scripts", `${s}.mjs`).toLowerCase());
}

// Commands that would get around the review gate. Blocked even when "read-only".
function bypassRules(cfg) {
  return [
    [/core\.hooksPath/i, "changing or overriding core.hooksPath"],
    [/\bupdate-ref\b/, "git update-ref"],
    [new RegExp(`${escapeRe(cfg.bypassEnv)}|${escapeRe(cfg.reviewerEnv)}`), "the review bypass variables"],
    [/\bgit\b[^;&|]*\bmerge(?![-\w])/, `git merge (merge with: ${scriptCmd("merge")} <branch>)`],
    [new RegExp(`\\b${escapeRe(cfg.recordsPrefix)}-(reviews|approvals|state|events)\\b`), "the review and approval records"],
    // "claude" as a program (claude, /path/to/claude, any case), not CLAUDE.md or ~/.claude/.
    [/(^|[^.\w-])claude(?![\w./-])|claude-code|CLAUDE_CODE_EXECPATH/i, "starting another Claude session (only the review scripts start reviewers)"],
    [/apply-gates/, "applying gate changes (only the owner does that)"],
    // Any other copy of the review scripts: only the plugin's own copy may run (allowed above).
    [/\bnode\b[^;&|]*\breview-(worktree|plan|gates)\.mjs\b/,`a copy of the review scripts (run ${scriptCmd("review-worktree")} and friends from the installed plugin)`],
  ];
}
// First words of commands that only read.
const READ_ONLY = new Set(["ls", "dir", "cat", "type", "head", "tail", "grep", "rg", "wc", "test", "[", "stat", "file", "cd", "echo"]);
// Git subcommands that don't change file contents ("add" only stages).
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show", "ls-files", "blame", "add"]);

// ---------- commit messages ----------

// A commit message is text git stores, not a command or a path, so "Co-Authored-By: Claude" or
// "update CLAUDE.md" must not count as starting Claude or touching a gate. The text bash or zsh
// would hand to `git commit` as its message is skipped, also in `cd x && git add . && git commit ...`,
// but only when nothing in the same command could read that text back and run it:
//   - every command in the chain is `cd` or a git subcommand in SAFE_GIT (no sh, xargs, find, ./x ...);
//   - no pipe, and no redirect except to /dev/null or a copy of another output (2>&1);
//   - nothing the reader doesn't fully understand: $(...), backticks, ${...}, $'...', $= and other
//     $ forms, ( ) { }, comments, here-strings, !, zsh's =cmd, or an unclosed quote.
// Otherwise nothing is skipped, so every check still sees the whole command.
// A message holding $ or backticks is never skipped (it can run commands), except the fixed form
// "$(cat <<'EOF' ... EOF)" with plain text (see CAT_TEXT), and a here-document only when its
// delimiter is quoted or it holds no $ ` \, and no line of it starts with the delimiter.

// Git subcommands that may share a line with a skipped message: none runs a program from the command line.
const SAFE_GIT = new Set(["add", "commit", "status", "log", "rev-parse"]);
// The opening of -m "$(cat <<'EOF' ... EOF)", with a single-quoted delimiter only.
const CAT_HEREDOC = /^"\$\([ \t]*cat[ \t]+<<[ \t]*'([\w.-]+)'[ \t]*\n/;
// Text inside that form that every shell reads the same way. macOS's bash 3.2 finds the end of
// $( ... ) by matching parentheses and quotes before it knows about the here-document, so the
// text may hold none of: ( ) ' " $ ` \ # !
const CAT_TEXT = /^[^()'"$`\\#!]*$/;
/** True if a line of a here-document's text starts with its delimiter (some shells may end it there). */
const delimLine = (body, delim) => body.split("\n").some((l) => l.replace(/^\t+/, "").startsWith(delim));
// A $ the reader understands: $name or $1. Anything else ($(, ${, $', $=, $#, ...) means give up.
const plainDollar = (next) => /[A-Za-z_0-9]/.test(next ?? "");

/** Where the here-document starting at `pos` ends: { bodyEnd, next }, or null with no delimiter line. */
function findDelim(s, pos, delim, dash) {
  while (pos < s.length) {
    const eol = s.indexOf("\n", pos) < 0 ? s.length : s.indexOf("\n", pos);
    const line = s.slice(pos, eol);
    if ((dash ? line.replace(/^\t+/, "") : line) === delim) return { bodyEnd: pos, next: Math.min(eol + 1, s.length) };
    pos = eol + 1;
  }
  return null;
}

/**
 * A shell command as a list of simple commands { words, heredocs, inputs }, read with the quoting
 * rules bash and zsh share. Each word and here-document keeps its place in the text and whether it
 * is plain text (`plain`). null for anything this reader doesn't fully understand, and for any pipe
 * or redirect that could carry output somewhere.
 */
function parseShell(s) {
  const out = [];
  let cmd = { words: [], heredocs: [], inputs: 0 };
  let pending = []; // here-documents whose text starts after the next line break
  let i = 0;
  const end = () => {
    if (cmd.words.length || cmd.heredocs.length) out.push(cmd);
    cmd = { words: [], heredocs: [], inputs: 0 };
  };
  const blanks = () => { while (s[i] === " " || s[i] === "\t") i++; };

  function word() {
    const start = i;
    let text = "", catEnd = -1;
    while (i < s.length && !" \t\n;&|<>".includes(s[i])) {
      const c = s[i];
      if ("(){}`!".includes(c) || ("#=".includes(c) && i === start)) return null;
      if (c === "$" && !plainDollar(s[i + 1])) return null;
      if (c === "\\") {
        if (i + 1 >= s.length) return null;
        if (s[i + 1] !== "\n") text += s[i + 1];
        i += 2;
      } else if (c === "'") {
        const e = s.indexOf("'", i + 1);
        if (e < 0) return null;
        text += s.slice(i + 1, e);
        i = e + 1;
      } else if (c === '"') {
        const m = i === start ? CAT_HEREDOC.exec(s.slice(i)) : null;
        if (m) {
          const d = findDelim(s, i + m[0].length, m[1], false);
          const body = d && s.slice(i + m[0].length, d.bodyEnd);
          const close = d && /^[ \t\n]*\)"/.exec(s.slice(d.next));
          if (!close || !CAT_TEXT.test(body) || delimLine(body, m[1])) return null;
          i = catEnd = d.next + close[0].length;
          continue;
        }
        for (i++; s[i] !== '"'; ) {
          if (i >= s.length || s[i] === "`" || s[i] === "!" || (s[i] === "$" && !plainDollar(s[i + 1]))) return null;
          if (s[i] === "\\") { text += /[$`"\\\n]/.test(s[i + 1] ?? "") ? s[i + 1] : s.slice(i, i + 2); i += 2; }
          else text += s[i++];
        }
        i++;
      } else {
        text += c;
        i++;
      }
    }
    return { text, start, end: i, with: "MSG", plain: catEnd === i || !/[$`]/.test(s.slice(start, i)) };
  }

  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "\\" && s[i + 1] === "\n") { i += 2; continue; }
    if (c === "\n") {
      end();
      i++;
      for (const h of pending) {
        const d = findDelim(s, i, h.delim, h.dash);
        if (!d) return null;
        const body = s.slice(i, d.bodyEnd);
        Object.assign(h, { start: i, end: d.bodyEnd - 1, with: "MSG", plain: body !== "" && !delimLine(body, h.delim) && (h.quoted || !/[$`\\]/.test(body)) });
        i = d.next;
      }
      pending = [];
      continue;
    }
    if (c === "|") {
      if (s[i + 1] !== "|") return null; // a pipe (also |&) could feed git's output to another program
      end(); i += 2; continue;
    }
    if (c === ";" || (c === "&" && s[i + 1] !== ">")) { end(); i++; continue; }
    if (c === "<" || c === ">" || c === "&") {
      if (s.startsWith("<<<", i)) return null;
      if (s.startsWith("<<", i)) {
        i += 2;
        const dash = s[i] === "-";
        if (dash) i++;
        blanks();
        const w = word();
        if (!w || !/^[\w.-]+$/.test(w.text)) return null;
        const h = { delim: w.text, dash, quoted: s.slice(w.start, w.end) !== w.text };
        cmd.heredocs.push(h);
        pending.push(h);
        cmd.inputs++;
        continue;
      }
      const opStart = i;
      while (i < s.length && "<>&|".includes(s[i])) i++;
      const op = s.slice(opStart, i);
      blanks();
      const w = word(); // the file (or fd) the redirect points at
      if (!w || w.start === w.end) return null;
      // Only output thrown away (>/dev/null) or copied to another output (2>&1) is understood.
      // Not &> or >&file: in POSIX sh `a &>/dev/null b` runs `a` in the background, then `b`.
      const harmless = ((op === ">" || op === ">>") && w.text === "/dev/null") || (op === ">&" && /^(\d+|-)$/.test(w.text));
      if (!harmless) return null;
      continue;
    }
    const w = word();
    if (!w || w.start === w.end) return null;
    cmd.words.push(w);
  }
  end();
  return pending.length ? null : out;
}

/** cd, or git [-C dir] with a subcommand in SAFE_GIT. */
function safeCommand(w) {
  if (w[0] === "cd") return w.length <= 2;
  const at = w[0] === "git" && w[1] === "-C" ? 3 : 1;
  return w[0] === "git" && SAFE_GIT.has(w[at]);
}

/** Bash/zsh: the command with each `git commit` message replaced by MSG, or unchanged when unsure. */
function stripCommitMessages(command) {
  const parsed = parseShell(command);
  if (!parsed || !parsed.every((c) => safeCommand(c.words.map((x) => x.text)))) return command;
  const spans = [];
  for (const { words, heredocs, inputs } of parsed) {
    const w = words.map((x) => x.text);
    const at = w[1] === "-C" ? 3 : 1;
    if (w[0] !== "git" || w[at] !== "commit") continue;
    let fromStdin = false;
    for (let k = at + 1; k < w.length && w[k] !== "--"; k++) {
      if (/^(-[anqsv]*m|--message)$/.test(w[k])) {
        if (words[k + 1]) spans.push(words[++k]);
      } else if (/^(-m|--message=)./.test(w[k])) {
        spans.push(words[k]);
      } else if (w[k] === "-F" || w[k] === "--file") {
        if (w[++k] === "-") fromStdin = true;
      } else if (w[k] === "-F-" || w[k] === "--file=-") {
        fromStdin = true;
      }
    }
    // git commit -F - <<'EOF': the here-document is the message, if it is the only input.
    if (fromStdin && heredocs.length === 1 && inputs === 1) spans.push(heredocs[0]);
  }
  let out = command;
  for (const sp of spans.filter((x) => x.plain).sort((a, b) => b.start - a.start)) {
    out = out.slice(0, sp.start) + sp.with + out.slice(sp.end);
  }
  return out;
}

/** PowerShell quotes differently: only a command that is one single `git commit` is read. */
function stripPowerShellCommit(command) {
  const isCommit = /^\s*git\s+(-C\s+\S+\s+)?commit\b[^;&|\n]*$/.test(command);
  return isCommit ? command.replace(/(?<=\s)(-m|--message)(=|\s+)("[^"$`]*"|'[^']*')/g, "$1 MSG") : command;
}

/** Names that mark a protected path in command text, wherever a link or alias makes it lead. */
function protectedNames(cfg) {
  const docs = cfg.rulesDocs.map((d) => escapeRe(path.posix.basename(d.replace(/\\/g, "/"))));
  const extra = cfg.extraGatePaths.map((p) => escapeRe(p.replace(/\\/g, "/").replace(/\/+$/, "")).replace(/\//g, "[\\\\/]"));
  return new RegExp([
    escapeRe(cfg.stagingDir),
    "\\.claude[\\\\/](settings|hooks|agents|skills|plugins|commands|state|workflow\\.json)",
    "\\.githooks\\b", "\\.agents[\\\\/]skills",
    `${escapeRe(cfg.recordsPrefix)}-(reviews|approvals|state|events)`,
    `[\\\\/](claude\\.md|\\.mcp\\.json${docs.map((d) => `|${d}`).join("")})\\b`,
    ...extra.map((e) => `(^|[\\s\\\\/"'=])${e}([\\\\/\\s"']|$)`),
  ].join("|"), "i");
}

function checkShell(command, cwd, shell, cfg) {
  if (isAllowedScript(command, cwd)) return;

  // A commit message is text, not a command or a path (see "commit messages" above).
  const scanned = shell === "PowerShell" ? stripPowerShellCommit(command) : stripCommitMessages(command);

  const withVars = scanned.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, v) => process.env[v] ?? m);
  // The shell removes quotes and backslashes before running, so `apply-ga""tes` is apply-gates.
  const dequoted = withVars.replace(/["'\\]/g, "");
  for (const [re, what] of bypassRules(cfg)) {
    if (re.test(scanned) || re.test(withVars) || re.test(dequoted)) block(`Blocked (not allowed): ${what}. If you need this, stop and tell the user.`);
  }
  // Running a script from any other copy of this plugin (its source, a worktree, /tmp): a copy can
  // be changed to skip checks, so only the installed copy (allowed above) is trusted.
  if (/\bnode\b/.test(dequoted)) {
    for (const w of dequoted.split(/[\s;&|()<>`=,]+/).filter((x) => /\.mjs$/i.test(x))) {
      const abs = realPath(path.resolve(cwd, expandHome(w)));
      if (isInside(abs, PLUGIN_ROOT)) continue; // the installed copy: its owner-only scripts are blocked below
      if (existsSync(path.join(path.dirname(abs), "..", "hooks", "pre-tool-gate.mjs")) ||
          existsSync(path.join(path.dirname(abs), "..", "..", "hooks", "pre-tool-gate.mjs"))) {
        block(`Blocked (not allowed): running ${w} from a copy of the ${PLUGIN_NAME} plugin. Run the installed plugin's scripts exactly as the rules give them.`);
      }
    }
  }

  // Does any word in the command point at a protected file or folder in ANY checkout of
  // this project (the main one and every worktree), wherever the command runs from?
  // Words are resolved like the shell would (relative to cwd, ~ = home).
  const projectDir = process.env.CLAUDE_PROJECT_DIR || cwd;
  const roots = [...new Set([...allCheckouts(projectDir), ...allCheckouts(cwd)].map(realPath))];

  // Expand what the shell would: $(pwd), `pwd`, $VAR and ${VAR} (PWD is the command's folder).
  const expanded = scanned
    .replace(/\$\(\s*pwd\s*\)|`\s*pwd\s*`/g, cwd)
    .replace(/\$\{?([A-Za-z_]\w*)\}?/g, (m, v) => (v === "PWD" ? cwd : process.env[v] ?? m));
  // Backstop: anything still unexpanded ($x, $(...), backticks) next to a protected name counts as touching it.
  const unresolved = /[$`]/.test(expanded) && (
    /\.claude\b|\.githooks|\.github|\.git\b|\.agents|workflow-gates/i.test(expanded) ||
    new RegExp(`${escapeRe(cfg.recordsPrefix)}-(reviews|approvals|state|events)`, "i").test(expanded));
  // Second backstop: protected names in the text, wherever the path really leads.
  // The staging folder is written with the Write tool only; no shell command may touch or run it.
  const NAMES = protectedNames(cfg);
  const named = NAMES.test(expanded) || NAMES.test(expanded.replace(/["'\\]/g, ""));

  // Words as the shell would see them: quotes removed, and * ? [ patterns expanded to real files.
  const rawWords = expanded.replace(/["'\\]/g, "").split(/[\s;&|()<>`=,]+/).filter(Boolean);
  const words = rawWords.flatMap((w) => {
    if (!/[*?[]/.test(w)) return [w];
    try {
      return [w, ...globSync(path.resolve(cwd, expandHome(w)))];
    } catch {
      return [w];
    }
  });
  // Resolve words from the hook's cwd and from every folder the command cd's into.
  const dirs = [cwd, ...[...expanded.matchAll(/\b(?:cd|pushd)\s+([^\s;&|]+)/g)].map((m) => path.resolve(cwd, expandHome(m[1])))];
  const touches = unresolved || named || words.some((w) => {
    if (/\.approved$/i.test(w)) return true;
    return dirs.some((d) => {
      const abs = realPath(path.resolve(d, expandHome(w))); // follow links to where it really points
      if (isPersonalGate(abs, os.homedir()) || isOutsideGate(abs, cfg)) return true;
      return roots.some((root) => {
        const rel = relPath(root.toLowerCase(), abs.toLowerCase()); // ~/Projects == ~/projects on macOS
        return !rel.startsWith("..") && !path.isAbsolute(rel) && coversProtected(rel, cfg);
      });
    });
  });
  if (!touches) return;

  // Ignore harmless redirects like 2>&1 and 2>/dev/null, then any ">" left is a write.
  const cleaned = expanded.replace(/\d*>&\d+/g, "").replace(/\d*>\s*\/dev\/null/g, "");
  const writes = /[>]|--output\b/.test(cleaned);
  const allReadOnly = cleaned.split(/&&|\|\||;|\||\r?\n/).every((part) => {
    const [first, second] = part.trim().split(/\s+/);
    return READ_ONLY.has(first) || (first === "git" && READ_ONLY_GIT.has(second));
  });
  if (writes || !allReadOnly) {
    block(
      "Blocked: this command changes or runs a protected path (the project's .claude/, .githooks/, .github/, " +
        `rules files or .git/, the ${PLUGIN_NAME} plugin, or the owner's ~/.claude settings, hooks, skills or plugins). ` +
        `To change a project gate, write the new version under ${cfg.stagingDir}/ and run ${scriptCmd("review-gates")}. ` +
        "Personal settings and the plugin itself: ask the owner."
    );
  }
}

// ---------- A, B, D. file edits ----------

function checkFileEdit(file, sessionCfg) {
  if (!file) return;
  file = realPath(file); // a link or alias can't hide where the file really is

  // Git internals, including the shared .git folder seen from a worktree.
  if (path.resolve(file).toLowerCase().split(path.sep).includes(".git")) {
    block("Blocked: files inside .git/ (including reviews and approvals) may not be edited.");
  }
  // The owner's personal Claude settings, hooks, skills and plugins also bind every session.
  if (isPersonalGate(path.resolve(file), os.homedir())) {
    block("Blocked: the owner's personal Claude settings, hooks, skills and plugins may not be edited. Ask the owner.");
  }
  if (isOutsideGate(path.resolve(file), sessionCfg)) {
    block(`Blocked: ${file} belongs to the ${PLUGIN_NAME} plugin (or a path the project protects). Ask the owner.`);
  }

  const root = repoRoot(existingDir(file));
  if (!root) return; // not inside a git repo: nothing to guard
  // Another repo with its own config uses its own rules; otherwise this project's rules apply.
  const cfg = loadConfig(root) ?? sessionCfg;

  // D. Protected files, in any checkout, however the path is capitalised.
  const lower = (p) => path.resolve(p).toLowerCase();
  const protectedHit = [root, ...allCheckouts(root)].map(realPath).some((r) => {
    const rl = relPath(lower(r), lower(file));
    return !rl.startsWith("../") && !path.isAbsolute(rl) && isProtected(rl, cfg);
  });
  const rel = relPath(root, file);
  if (protectedHit) {
    block(
      `Blocked: ${rel} is a gate file. Write the new version to ${cfg.stagingDir}/${rel} instead, ` +
        `run ${scriptCmd("review-gates")} and give the owner its summary.`
    );
  }

  if (rel.startsWith("../")) return; // outside this repo (and not a protected path above)
  if (!isGuarded(rel, cfg)) return; // specs and docs: always allowed
  if (rel.toLowerCase().startsWith(`${cfg.stagingDir.toLowerCase()}/`)) return; // proposed gate files: the gate reviewer checks these

  // A. Plan gate.
  const branch = currentBranch(root);
  if (!branch) block("Blocked: HEAD is detached. Check out a ticket branch before editing code.");
  if (branch === cfg.mainBranch || branch === "main" || branch === "master") {
    const lane = cfg.smallChanges.prefixes.length ? `, or a small-change branch (${cfg.smallChanges.prefixes.map((p) => `${p}<name>`).join(", ")})` : "";
    block(`Blocked: you are on ${branch}. Code goes on a ticket branch (<feature>${cfg.ticketSeparator}<NN>)${lane} in its own worktree.`);
  }
  const failed = planChecks(root, branch, cfg, { committed: false, code: true }).find((c) => !c.ok);
  if (failed) block(`Blocked (${failed.name}): ${failed.detail}`);

  // B. Test-first gate for code and scripts (test files themselves are always allowed once A passes).
  // Config (package.json, tsconfig, ...) has no test of its own; the tests still must pass to merge.
  if (isTest(rel, cfg) || !needsTestFirst(rel, cfg)) return;
  if (!changedFiles(root, cfg).some((f) => isTest(f, cfg))) {
    block(`Blocked: write a failing test before changing ${rel}. Add or change a test file first, then make it pass.`);
  }
}

// ---------- E. subagents ----------

/** "workflow-gates:planner" -> "planner"; other names unchanged. Both forms name the plugin's agent. */
function agentKey(type) {
  const prefix = `${PLUGIN_NAME}:`;
  return type.startsWith(prefix) && PLUGIN_AGENTS.includes(type.slice(prefix.length)) ? type.slice(prefix.length) : type;
}

function checkAgent({ subagent_type: type = "general-purpose", model }, cfg) {
  // Headless reviewers (started by the review scripts) may use their skills' own subagents.
  if (process.env[cfg.reviewerEnv] === "1") return;
  const key = agentKey(String(type));
  if (!Object.hasOwn(cfg.agents, key)) {
    block(
      `Blocked: subagent type "${type}" is not allowed here. Implementation goes to the "${PLUGIN_NAME}:implementer" ` +
        `agent; reviews go through the review scripts. Allowed: ${Object.keys(cfg.agents).join(", ")}.`
    );
  }
  const required = cfg.agents[key];
  if (required && model && model !== required) {
    block(`Blocked: the ${key} agent runs on ${required}. Leave out "model" or set it to "${required}".`);
  }
}

// ---------- F. tools that put messages into a session ----------

const MESSAGE_TOOLS = new Set(["CronCreate", "ScheduleWakeup", "RemoteTrigger", "SendMessage"]);

/** Every string inside the tool's input. */
function strings(value) {
  if (typeof value === "string") return [value];
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

function checkMessageTool(tool, args) {
  // Same shape the approval hook accepts: the word at the start of any line, then whitespace.
  // "continue" only with a branch name (continue feat/x), so "continue with ticket 02" still goes through.
  if (strings(args).some((s) => /(^|[\r\n])[\s﻿​]*((approve|revoke)\s+\S|continue\s+\S*\/)/i.test(s))) {
    block(`Blocked: ${tool} may not send "approve", "revoke" or "continue". Only the owner types those.`);
  }
}

// ---------- event log ----------

/** What a tool call is about, in a few fields people can read in the dashboard. */
function describeTool(tool, args) {
  if (tool === "Bash" || tool === "PowerShell") return { target: args.command ?? "", detail: args.description ?? null };
  if (tool === "Agent" || tool === "Task") {
    return { target: args.subagent_type ?? "general-purpose", detail: args.description ?? null, model: args.model ?? null };
  }
  if (MESSAGE_TOOLS.has(tool)) return { target: strings(args).join(" ").slice(0, 300) };
  return { target: args.file_path ?? args.notebook_path ?? "" };
}

// ---------- main ----------

const input = readInput();
const tool = input.tool_name ?? "";
const args = input.tool_input ?? {};
const cwd = input.cwd || process.cwd();
try {
  const cfg = loadConfig(process.env.CLAUDE_PROJECT_DIR || cwd);
  if (!cfg) process.exit(0); // the project hasn't opted in
  const event = { kind: "tool", tool, ...actorOf(input, cfg), cwd, ...describeTool(tool, args) };
  trackEvents(cfg.main, cfg, event); // every block() below is recorded with its reason
  if (tool === "Bash" || tool === "PowerShell") checkShell(args.command ?? "", cwd, tool, cfg);
  else if (tool === "Agent" || tool === "Task") checkAgent(args, cfg);
  else if (MESSAGE_TOOLS.has(tool)) checkMessageTool(tool, args);
  else checkFileEdit(args.file_path ?? args.notebook_path, cfg);
  logEvent(cfg.main, cfg, { ...event, decision: "allow" });
} catch (err) {
  // Fail closed: a crashing gate must block, not silently allow (exit 1 would allow).
  block(`Blocked: the workflow gate hook crashed (${err.message}). Tell the user.`);
}
process.exit(0);
