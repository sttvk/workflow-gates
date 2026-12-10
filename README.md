# workflow-gates

A Claude Code plugin that makes every agent follow one way of working:

1. Agents plan a feature and you approve the plan.
2. Agents write the tests first, then the code.
3. Separate AI reviewers check the work.
4. Only then does the code reach your main branch.

The rules aren't just instructions Claude might skip. Hooks block any step taken out of order, and
an optional git hook stops unreviewed code from landing on main.

You make the business decisions. Agents plan, write, review and merge the code.

The plugin does nothing in a project until you turn it on there.

Full details: [docs/REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md).

## Quick start

Inside Claude Code, run these once per machine:

```
/plugin marketplace add <github-user>/workflow-gates-marketplace
/plugin install workflow-gates@workflow-gates-marketplace
```

Then, in each project you want to gate (it must be a git repo):

```
/workflow-gates:setup
```

Setup:

- detects your main branch, test command, lint and type checks, and code folders;
- writes `.claude/workflow.json` (your settings) and turns the plugin on in `.claude/settings.json`;
- commits only the files it wrote.

Restart Claude Code (or type `/clear`) so the rules load.

**Optional, recommended:** turn on the git hook that keeps unreviewed code off main. Setup prints
the exact command. Run it in **your own terminal**, not inside Claude:

```sh
node "<plugin folder>/scripts/init.mjs" --set-hooks-path
```

Until you do, each session starts with a one-line reminder.

## How a feature flows

You type, for example:

```
plan invoice-export: customers can download their invoices as a CSV file
```

1. **Questions.** Claude asks you a few rounds of business questions, each with a recommendation.
2. **Spec.** A planner agent writes the spec on its own branch.
3. **Spec review.** AI reviewers read it. You get a short brief: what the customer gets, the
   decisions you need to make, and worked examples to sign off.
4. **You approve.** When the review passes, type exactly:
   ```
   approve feat/invoice-export
   ```
   Changing the spec later cancels the approval. To take it back: `revoke feat/invoice-export`.
5. **Tickets.** The planner splits the work into tickets, which get their own review.
6. **Build.** An implementer agent builds each ticket on its own branch, tests first.
   Independent tickets run at the same time.
7. **Code review.** A script runs your tests and checks, then five AI reviewers: correctness,
   security, architecture, clean code, and performance (advice only).
8. **Merge.** Reviewed code goes onto main. You get one line per feature.

You're only asked about business questions. Technical choices are left to the agents.

## Small changes

Bug fixes, dependency updates and small internal changes take a shorter path:

```
small fix: the login page shows the wrong message for a locked account
```

- The work goes on a `fix/<name>` or `chore/<name>` branch with a short note (problem, change,
  how it's tested) instead of a full spec and tickets.
- You type `approve fix/<name>` after the note is reviewed. Turn on `smallChanges.autoApprove`
  to skip this step.
- Same code review as a feature, but limited to 5 files and 80 changed lines (not counting tests and
  lockfiles). Anything bigger, or anything customers would notice, is a feature.

## Key settings

Your settings live in `.claude/workflow.json`. Agents can't edit it. To change a setting, ask
Claude for a "gate change": an agent proposes the edit, a reviewer explains it, and you apply it in
your own terminal. You can also edit the file yourself and commit it.

| Setting | What it does |
|---|---|
| `projectDocs` | Docs agents and reviewers read first, e.g. `["PRD.md"]` |
| `testCommand` | How to run the tests (setup detects it) |
| `stopTestCommand` | A faster test run agents must pass before they finish |
| `staticChecks` | Lint and type checks run before the AI reviewers |
| `structure` | Allowed code folders and import rules |
| `smallChanges` | The `fix/` and `chore/` lane: prefixes, size limits, auto-approve |
| `review.reviewers` | The AI code reviewers, their models and what they block on |
| `protectedPaths` | Folders outside the project agents may not change |

Every option and its default: [docs/REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md#configuration).
A filled-in example: [examples/web-app](plugins/workflow-gates/examples/web-app/).

## When something is blocked

Most blocks mean the process is working. Agents are told to stop and tell you, not to work around it.

| Message starts with | Means |
|---|---|
| `Blocked: you are on main.` | Code is never written straight on main. Claude should plan a feature or a small change. |
| `Blocked (approval): the owner has not approved ...` | The spec needs your `approve <feature>` (or it changed since). |
| `Blocked: write a failing test before changing ...` | Tests first. The agent writes the test, then the code. |
| `Blocked: <file> is a gate file.` | Agents can't change `.claude/`, `CLAUDE.md` and similar. Ask for a gate change. |
| `Blocked (not allowed): ...` | A way around the review, such as `git merge` or changing git hooks. Merges go through the review. |
| `Blocked: subagent type "..." is not allowed here.` | Only the plugin's agents (and a few read-only ones) may run. |
| `You may not finish until the tests pass.` | An agent tried to stop with failing tests. |
| `[review gate] main can only move to reviewed code` | The git hook refused to move main to code with no passing review. |

The full list and what to do for each: [docs/REFERENCE.md](plugins/workflow-gates/docs/REFERENCE.md#what-gets-blocked).

## Updating

```
/plugin marketplace update workflow-gates-marketplace
```

Then update the plugin from `/plugin` and restart Claude Code. If the session start says the git
hook "differs from this plugin version's", run this in your own terminal, in the project:
`node "<plugin folder>/scripts/init.mjs" --update-git-hook`.

New versions may add settings whose defaults are less strict. The decisions behind each change are in
[docs/decisions](plugins/workflow-gates/docs/decisions/).

## Turning it off

You can do any of these yourself. Agents are blocked from doing them.

- **For one project:** delete `.claude/workflow.json`, or disable the plugin for the project in `/plugin`.
- **Every hook for one session:** `claude --settings '{"disableAllHooks": true}'`.
- **The git hook for one command (emergency bypass):** `git -c core.hooksPath=/dev/null merge --ff-only <branch>`.
  Say why in the commit message.

## Limits

- **It stops mistakes, not a determined attacker.** Everything runs under your user account. An
  agent that writes its own script could still get around the checks. For a hard guarantee, add
  branch protection and CI on your git server.
- **Code written by shell commands isn't caught as it's written.** The review still catches it
  before main.
- **The main session's model is your choice.** Only the agents and reviewers are pinned to models.
- **Windows** is untested, and the owner-only checks can't tell whether Claude started them there.

**Not yet tested in a live Claude Code session** (the plugin's own code is covered by
`node plugins/workflow-gates/tests/run.mjs`, which never starts Claude):

- installing from GitHub, install scopes, `/plugin marketplace update` and `/reload-plugins`;
- `/workflow-gates:setup` (including whether `${CLAUDE_PLUGIN_ROOT}` is filled in inside a skill);
- hooks firing in a real session, and what `/plugin`, `/agents` and `/hooks` show;
- real AI reviewers (`claude -p`) run by the review scripts;
- which agent names and fields Claude Code passes to hooks;
- plugin paths with spaces, and Windows.
