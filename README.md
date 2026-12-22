# workflow-gates

A Claude Code plugin that makes agents follow one way of working: plan, get your approval, write
tests first, pass AI review, and only then reach your main branch. Hooks block any step taken out
of order, so it doesn't rely on Claude remembering the rules.

You make the business decisions; agents plan, write, review and merge the code. The plugin does
nothing in a project until you turn it on there.

## Install

In Claude Code, once per machine:

```
/plugin marketplace add sttvk/workflow-gates
/plugin install workflow-gates@workflow-gates-marketplace
```

## Set up a project

In Claude Code, inside the project (it must be a git repo):

```
/workflow-gates:setup
```

It detects your main branch, tests, lint and type checks, and code folders, writes
`.claude/workflow.json`, and commits it. Then restart Claude Code (or type `/clear`).

**Optional, recommended:** turn on the git hook that keeps unreviewed code off main. Setup prints
the command; run it in your own terminal, not in Claude:

```sh
node "<plugin folder>/scripts/init.mjs" --set-hooks-path
```

## Use it

**A feature:**

```
plan invoice-export: customers can download their invoices as a CSV file
```

Claude asks you business questions, then agents write and review a spec. You get a short brief
with any decisions to make. When it's ready, approve it:

```
approve feat/invoice-export
```

From there, agents split the work into tickets, build each one test-first, run the tests and five
AI reviewers (correctness, security, architecture, clean code, performance), and merge to main.
You're only asked business questions. `revoke feat/invoice-export` takes an approval back.

If the spec review fails 3 rounds in a row, it stops so tokens aren't spent on an endless loop.
Claude tells you what's still blocking and suggests how to narrow the feature. To let the agents
keep going, type `continue feat/invoice-export`.

**A small fix** (bug fix, dependency update, small internal change):

```
small fix: the login page shows the wrong message for a locked account
```

It gets a short note instead of a full spec. Approve it with `approve fix/<name>`. Anything over
5 files or 80 changed lines is treated as a feature.

## Dashboard

Each session starts the dashboard and shows its address:

```
workflow-gates: dashboard at http://127.0.0.1:4317/ (type "dashboard" any time to see it again)
```

To get the address later, type `dashboard` (or `/workflow-gates:dashboard`) as a message. The
plugin answers it at once without Claude, so it costs no tokens, and starts the dashboard again
if it was stopped.

It has three tabs:
- **Agents:** a board of every task (each spec, each ticket) in To do, In progress, Waiting for you or Done, with the agents that worked on it, the tokens each used and one line on what each did.
- **Plans:** each feature's spec, where it stands (in review, waiting for your approval, approved),
  the reviewer's brief for you, and the decisions you made.
- **Tickets:** the tickets each spec was split into, each with its full text and how far it has got.

It only shows; you still approve in Claude.

It keeps running in the background, shared by all sessions in the project. Click **Stop
dashboard** at the top of the page to stop it; it starts again with your next session, or when
you type `dashboard`.

## Settings

Settings live in `.claude/workflow.json`. Agents can't edit it: ask Claude for a "gate change", or
edit and commit it yourself. The ones you're most likely to change:

| Setting | What it does |
|---|---|
| `projectDocs` | Docs agents read first, e.g. `["PRD.md"]` |
| `testCommand` | How to run the tests |
| `structure` | Allowed code folders and import rules |
| `smallChanges` | The small-fix lane: size limits, auto-approve |
| `review.reviewers` | The AI reviewers and what they block on |
| `review.specReview` | Spec size limit (300 lines), rounds before asking you (3), and token savers |
| `dashboard` | `{"autoStart": false}` stops it starting on its own |

All options: [REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md#configuration).
Example: [examples/web-app](plugins/workflow-gates/examples/web-app/).

## When something is blocked

Usually the process is working as intended. Agents stop and tell you.

| Message | Means |
|---|---|
| `Blocked: you are on main.` | Code never goes straight on main. |
| `Blocked (approval): ...` | The spec needs your `approve <feature>`, or changed since. |
| `Blocked: write a failing test before ...` | Tests come first. |
| `Blocked: <file> is a gate file.` | Agents can't change `.claude/`, `CLAUDE.md` and similar. |
| `Blocked (not allowed): ...` | A way around the review, like `git merge`. |
| `You may not finish until the tests pass.` | An agent tried to stop with failing tests. |
| `[review gate] main can only move to reviewed code` | The git hook refused unreviewed code. |

Full list: [REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md#what-gets-blocked).

## Update

```
/plugin marketplace update workflow-gates-marketplace
```

Then update the plugin from `/plugin` and restart Claude Code.

## Turn it off

- **One project:** delete `.claude/workflow.json`, or disable the plugin in `/plugin`.
- **One session:** `claude --settings '{"disableAllHooks": true}'`.
- **The git hook, one command (emergency):** `git -c core.hooksPath=/dev/null merge --ff-only <branch>`.

## Limits

- It stops mistakes, not a determined attacker: everything runs as your user. For a hard
  guarantee, add branch protection and CI on your git server.
- Not yet tested in a live Claude Code session, or on Windows. See
  [REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md#not-tested-yet).
