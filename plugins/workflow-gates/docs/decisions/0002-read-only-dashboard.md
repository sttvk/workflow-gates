# 0002: The dashboard only shows; it never acts

Status: accepted (0.2.0)

## Context
The owner wants to see what the agents and subagents are doing and which workflow steps each
feature has passed. Everything needed already exists or is cheap to add: receipts and approvals in
`.git/`, Claude Code's transcripts in `~/.claude/projects/`, and the hooks see every gated tool call.

## Decision
1. **Read-only.** `scripts/dashboard.mjs` serves a page on 127.0.0.1 with GET endpoints only. No
   approve, revoke, merge or apply buttons. The approval's whole value is that it can only come
   from the owner typing in an interactive Claude Code session; a button on a local web server
   would be reachable by any process on the machine, including an agent's shell.
2. **An event log written by the gates themselves.** The hooks and scripts append one JSON line per
   decision to `.git/<recordsPrefix>-events/<date>.jsonl`. It lives with the other records, so
   agents can't write (or read) it. Logging never changes a gate's answer: any error is swallowed.
3. **Owner only to run.** Like `init` and `apply-gates`, agents can't start it (the pre-tool gate
   blocks every plugin script except the review and merge scripts).
4. **No build, no dependencies.** Plain HTML, CSS and JS served from `dashboard/`, as the rest of the
   plugin is plain Node.

## Consequences
- The page is only as current as its 3-second poll.
- Subagent names in the gate log depend on Claude Code sending `agent_id`/`agent_type` to hooks;
  the agents panel reads transcripts instead and doesn't depend on it.
- The event log holds commands and paths agents ran. It stays in the local `.git` folder, which git
  never pushes.
