# workflow-gates reference

The details behind the [README](../../../README.md). Placeholders used below:

- `<plugin>`: the installed plugin folder, inside Claude Code's plugin cache under `~/.claude/plugins/`.
  `/workflow-gates:setup` prints the exact path. You can also find it with
  `find ~/.claude/plugins -path '*workflow-gates*/scripts/init.mjs'`.
- `<project>`: your project's main checkout (its top folder, not a worktree).
- `feat/invoice-export`, `fix/<name>`, `<feature>`, `<branch>`, `<worktree>`: the work in progress.

## Contents
- [Setting up a project](#setting-up-a-project)
- [Checking it's active](#checking-its-active)
- [Day-to-day use](#day-to-day-use)
- [What gets blocked](#what-gets-blocked)
- [Configuration](#configuration)
- [The gates](#the-gates)
- [Reviewers](#reviewers)
- [Small changes](#small-changes)
- [Dashboard](#dashboard)
- [Changing the gates](#changing-the-gates)
- [Updating the plugin](#updating-the-plugin)
- [Troubleshooting](#troubleshooting)
- [Emergency bypass](#emergency-bypass)
- [Known limits](#known-limits)
- [What's in the folder](#whats-in-the-folder)
- [Tests](#tests)
- [Not tested yet](#not-tested-yet)

## Setting up a project

### With `/workflow-gates:setup` (recommended)
Type `/workflow-gates:setup` in a Claude session in the project. Claude runs
`node "${CLAUDE_PLUGIN_ROOT}/scripts/setup-project.mjs"` with its Bash tool, so the plugin's
hooks see the command. A `!` line would bypass them.

The script:
1. Refuses if the main checkout already has `.claude/workflow.json`.
2. Detects:
   - **main branch:** origin's default branch, else the current branch, else `main` or `master`;
   - **test command:** `npm`/`pnpm`/`yarn`/`bun` test (picked from the lockfile, when
     `package.json` has a `test` script), `dotnet test`, `go test ./...`, `cargo test`,
     `python -m pytest`, `mvn test` (or `./mvnw`), `gradle test` (or `./gradlew`);
   - **static checks:** the `typecheck` and `lint` scripts in `package.json`, `go vet`, and `ruff`
     and `mypy` when configured;
   - **code folders:** the top-level folders holding git-tracked code (tests included), plus code
     files at the top level. A repo with no tracked code gets no folder rule.
3. Writes `.claude/workflow.json` from `templates/workflow.json` with those values. Every other
   option keeps its default, including the full list of code file types.
4. Merges `enabledPlugins` and the `permissions.deny` list into `.claude/settings.json`, keeping
   everything else. It refuses, and writes nothing, if that file isn't valid JSON.
5. Writes `CLAUDE.md` and the git hook copy in `.githooks/` where missing, and adds `gate-staging/`
   to `.gitignore`.
6. Commits only the files it wrote (`git commit -- <files>`). Anything else you had staged stays staged.
7. Prints the optional `init.mjs --set-hooks-path` command for your own terminal.

**Why Claude may run it:** with no config, the plugin is off and its hooks let everything
through. As soon as the config exists, the gate blocks agents from running any plugin script
except the four review and merge scripts, including this one. So an agent can't re-run setup to
rewrite its own rules. It never sets `core.hooksPath`; only you do that, from your own terminal.

### By hand, from your own terminal
```sh
cd <project>
node "<plugin>/scripts/init.mjs"
```
`init.mjs` refuses to run inside a Claude session. It writes the same files from the templates
**only where they don't exist yet** and detects nothing: `projectName` is the folder name, and
everything else is a default. If `.claude/settings.json` already exists, copy `enabledPlugins` and
`permissions.deny` from `<plugin>/templates/settings.json` into it yourself. A plugin can't ship
permissions.

Then commit the files on main:
`git add .claude CLAUDE.md .githooks .gitignore && git commit -m "Set up workflow-gates"`.

### Turning the git hook on
```sh
node "<plugin>/scripts/init.mjs" --set-hooks-path
```
This runs `git config core.hooksPath <project>/.githooks`, and writes any missing setup file.
Commit the setup files **first**: once the hook is on, main only accepts reviewed code. Git doesn't
copy `core.hooksPath` when cloning, so run it again in each new clone.

### Install scope
`/plugin install` asks for a scope. *(Scope behaviour is Claude Code's, per its docs: not yet tested in a live session.)*

| Scope | Where it's turned on | Pick it when |
|---|---|---|
| `user` | your `~/.claude/settings.json` | You want it available everywhere. It stays silent in projects without a config (one line at session start). |
| `project` | the project's `.claude/settings.json` (committed) | Everyone who opens the project gets it. Setup adds this anyway. |
| `local` | `.claude/settings.local.json` (not committed) | You're trying it on one project alone. |

## Checking it's active

| State | What you see at session start |
|---|---|
| On, healthy | `workflow-gates: dashboard at http://127.0.0.1:4317/` (nothing with `dashboard.autoStart: false`). Ask "what are your workflow rules?" and Claude describes the orchestrator role and the steps. |
| On, git hook off | `workflow-gates: git hook off (optional): main isn't guarded by git. To turn it on, in your own terminal: node "<plugin>/scripts/init.mjs" --set-hooks-path` |
| On, git hook missing or outdated | `... the main-branch git hook is missing from .githooks/ ...` or `... differs from this plugin version's ... --update-git-hook` |
| Off (no config) | `workflow-gates: not active here (no .claude/workflow.json). Type /workflow-gates:setup to turn it on.` |
| Broken config | `workflow-gates: the project's config is broken (<reason>). Every gated tool call will be blocked until the owner fixes it.` |

**Quick live check:** on main, ask Claude to create `src/hello.ts`. It should be refused with
`Blocked: you are on main. ...`. If the file gets written, the hooks aren't running; see
[Troubleshooting](#troubleshooting).

In Claude Code's own views *(not yet tested in a live session)*:
- `/plugin` lists `workflow-gates` as enabled;
- `/agents` shows `workflow-gates:planner`, `:implementer`, `:operator` and `:gate-engineer`;
- `/hooks` lists the plugin's SessionStart, UserPromptSubmit, PreToolUse, Stop and SubagentStop hooks.

## Day-to-day use

### Your session is the orchestrator
At every session start (and after `/clear` or compaction), the plugin gives the main session
`rules/orchestrator.md` with your project's values. The rules tell it to talk to you, hand all
work to subagents, brief each one fully, and report back in business terms. Use a strong model
for the main session; its model is your choice.

| Agent | Model | Does |
|---|---|---|
| `workflow-gates:planner` | opus | Specs, tickets, small-change notes, fixes for plan review findings |
| `workflow-gates:implementer` | sonnet | Code for one ticket, test-first, and fixes for code review findings |
| `workflow-gates:operator` | haiku | Runs the review and merge scripts, worktrees, rebases, commits of plan files |
| `workflow-gates:gate-engineer` | opus | Changes to the project's gate files, written to `gate-staging/` |
| `Explore`, `Plan`, `claude-code-guide`, `web-fetch` | their default | Reading and research |

Any other subagent type is blocked, and so is starting one of these on a different model. The list
comes from `agents` in `.claude/workflow.json`. Both `workflow-gates:planner` and plain `planner`
are accepted.

### A feature, step by step
1. **Interview:** rounds of numbered business questions, each with a recommendation.
2. **Feature worktree:** the operator runs
   `git worktree add ../<projectName>-worktrees/feat/invoice-export -b feat/invoice-export`.
   The main checkout stays on main.
3. **Spec:** the planner writes `specs/feat/invoice-export.md`, ending with `## Owner Decisions`.
4. **Spec review:** the operator runs `node "<plugin>/scripts/review-plan.mjs" spec <worktree>`.
   - A spec over 300 lines fails at once, before any AI reviewer reads it.
   - An Opus spec reviewer reads it first. Once it passes, four design reviewers read it: security,
     architecture, clean code, and performance (advice only).
   - You get a brief: what the customer gets, decisions needed, decisions recorded, worked examples,
     and problems the agents will fix.
   - A **new** planner fixes the problems each round; your answers go into the spec; the review runs again.
   - After 3 failed rounds in a row the review stops. Claude tells you what's still blocking and
     suggests narrowing the feature; `continue feat/invoice-export` allows 3 more rounds.
   - See [Spec reviews and tokens](#spec-reviews-and-tokens).
5. **Approval:** you type `approve feat/invoice-export`. You see `✓ Approved ...` and the decisions you
   approved. Any later edit to the spec cancels it. `revoke feat/invoice-export` takes it back.
   Approving before the review passes gets `✗ Not approved: ...` with the reason.
6. **Tickets:** the planner writes `specs/feat/invoice-export/tickets/01-<slug>.md`, `02-...`. The
   operator commits them and runs `review-plan.mjs tickets <worktree>`. You aren't asked.
7. **Build:** per ticket, a worktree on `feat/invoice-export--01` from the feature branch. An implementer
   builds it there, tests first. Independent tickets run in parallel.
8. **Code review:** the operator rebases the ticket onto main and runs
   `node "<plugin>/scripts/review-worktree.mjs" <worktree>`. The review checks, in order:
   1. no gate files changed;
   2. the plan holds;
   3. a test changed and the tests pass;
   4. the static checks pass;
   5. then the AI reviewers run.

   Blocking findings go back to an implementer. An `[owner-decision]` comes to you as a business
   question.
9. **Merge:** `node "<plugin>/scripts/merge.mjs" <branch>`. It merges fast-forward only, and only
   with a passing review receipt for that exact code. The git hook checks the receipt again.

Agents may only run those four scripts (`review-plan`, `review-worktree`, `review-gates`,
`merge`), typed exactly that way: one command, no `cd`, `&&`, pipes or redirects.

### Approving from a terminal
```sh
node "<plugin>/scripts/approve.mjs" feat/invoice-export
node "<plugin>/scripts/approve.mjs" --revoke feat/invoice-export
node "<plugin>/scripts/approve.mjs" --continue feat/invoice-export
```
Same checks as typing `approve` (or `revoke`, `continue`) in chat. Refuses inside a Claude session; agents are blocked from it.

## What gets blocked

Agents are told: **if a gate blocks, stop and tell the owner; never work around it.**

| Message starts with | Means | What you do |
|---|---|---|
| `Blocked: you are on main. Code goes on a ticket branch ...` | Code edits on main are never allowed | Nothing: Claude should plan a feature or a small change. |
| `Blocked (spec): specs/<feature>.md does not exist.` | Code on a branch with no spec | Let the planner write it. |
| `Blocked (approval): the owner has not approved this version of specs/...` | No approval, or the spec changed after it | Wait for the review, then `approve <feature>`. |
| `Blocked (ticket branch): code goes on a ticket branch named ...` | Code on the feature branch itself | Nothing: code belongs in ticket worktrees. |
| `Blocked (ticket): no ticket file ...` / `Blocked (tickets review): ...` | The ticket branch is ahead of its plan | The operator commits and reviews the tickets first. |
| `Blocked: write a failing test before changing <file>.` | Test-first | Nothing. |
| `Blocked: HEAD is detached.` | No branch checked out | Check out the ticket branch. |
| `Blocked: <file> is a gate file. Write the new version to gate-staging/<file> instead ...` | `.claude/`, `CLAUDE.md`, rules docs, `.githooks/` and similar | Use the [gate-change flow](#changing-the-gates). |
| `Blocked: files inside .git/ ...` | Records, approvals and git internals | Nothing. |
| `Blocked: the owner's personal Claude settings, hooks, skills and plugins may not be edited.` | `~/.claude` is yours | Change it yourself if you mean to. |
| `Blocked: <file> belongs to the workflow-gates plugin (or a path the project protects).` | The plugin or a `protectedPaths` folder | Change the plugin yourself. |
| `Blocked: this command changes or runs a protected path ...` | A shell command that writes to, deletes or runs something protected (reading is fine), including owner-only plugin scripts | Nothing, or the gate-change flow. |
| `Blocked (not allowed): <reason>` | A way around the review: `core.hooksPath`, `git update-ref`, the reviewer or bypass variables, `git merge`, the review records, starting another Claude session, `apply-gates`, a copy of the review scripts or plugin | Nothing. Merges go through `merge.mjs`. |
| `Blocked: subagent type "<type>" is not allowed here.` / `Blocked: the <agent> agent runs on <model>.` | Agent allow-list and model pins | Nothing, or change `agents` through a gate change. |
| `Blocked: <tool> may not send "approve", "revoke" or "continue".` | Scheduled prompts and messages can't carry your commands | Only you type them. |
| `✗ specs/<feature>.md is N lines; the limit is 300` (spec review) | The spec is too long to review cheaply | Nothing: the planner shortens it or proposes a split. |
| `The spec review of <feature> has failed N round(s) in a row, so it has stopped` | The round limit | Hear what's blocking, narrow the scope if you like, then type `continue <feature>`. |
| `You may not finish until the tests pass.` | Tests-green gate on Stop and SubagentStop | Nothing: the agent fixes the code. Claude Code stops re-blocking after 8 tries in a row. |
| `Blocked: the workflow gate hook crashed (...)` / `Blocked: workflow-gates: the <hook> hook failed (...)` | A gate failed, so it blocks rather than allows | Usually a broken `.claude/workflow.json` or plugin install. |
| `[review gate] main can only move to reviewed code ...` (from git) | The git hook refused a commit, merge or reset on main | Review and merge through the scripts. Emergency: [bypass](#emergency-bypass). |
| `✗ Ignored "approve": it came from ...` | An approve from a headless, unattended or Claude-started session | Type it yourself, or use `approve.mjs`. |
| `✗ Not approved: ...` | Not reviewed, open decisions, or the spec differs between worktrees | Let the agents finish the review first. |

## Configuration
`.claude/workflow.json` is read from the **main checkout** only, so a branch can't change its own
rules. Keys starting with `_` are comments. A broken file (bad JSON, an unknown option, a bad
pattern) blocks every gated action until fixed. `templates/workflow.json` lists every option with
its default and a comment; [examples/web-app](../examples/web-app/) shows a filled-in one.

| Option | Default | What it does |
|---|---|---|
| `projectName` | folder name | Shown in the rules; default worktrees folder |
| `mainBranch` | `main` | The branch only reviewed code may reach |
| `specsDir` | `specs` | `specs/<feature>.md`, `specs/<feature>/tickets/NN-slug.md` |
| `ticketSeparator` | `--` | Ticket branches `<feature>--<NN>` |
| `worktreesDir` | `../<projectName>-worktrees` | Where agents put worktrees |
| `recordsPrefix` | `workflow` | `.git/workflow-reviews`, `-approvals`, `-state`, `-events` |
| `reviewerEnv`, `bypassEnv` | `WORKFLOW_REVIEWER`, `WORKFLOW_REVIEW_BYPASS` | Variable names agents may not mention |
| `stagingDir` | `gate-staging` | Where gate changes are proposed |
| `rulesDocs` | `["docs/WORKFLOW.md"]` | Rulebook files (besides every CLAUDE.md and .mcp.json) |
| `extraGatePaths` | `[]` | More files or folders that only change through the gate review |
| `protectedPaths` | `[]` | Absolute paths outside the project agents can't change (`~` allowed) |
| `projectDocs` | `[]` | Docs agents and reviewers read |
| `tddSkill` | `null` | Skill the implementer uses for test-first work |
| `code` | many languages | `extensions` (code), `alsoGuarded` (scripts), `guardedConfig` (config patterns) |
| `tests` | `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.go`, `tests/` ... | What counts as a test; `firstForConfig: true` makes config edits wait for a test too |
| `testCommand` | detect | npm test / dotnet test / go test / cargo test / pytest at run time (setup writes what it found) |
| `stopTestCommand` | `null` (uses `testCommand`) | What agents run before they may finish; the code review always runs `testCommand` |
| `reuseReviewsAfterRebase` | `true` | Keep AI reviewers' passes when a rebase leaves the branch's own change identical |
| `smallChanges` | `fix/`, `chore/`; `autoApprove: false`; 5 files, 80 lines | `prefixes` (`[]` turns the lane off), `autoApprove`, `maxFiles`, `maxLines`, `uncounted`, note `sections` |
| `staticChecks` | npm `typecheck`, `lint` | Run before AI reviewers; `commands: [{"name","command"}]` always run |
| `structure` | no folder rule | `codeFolders`, `codeFiles`, `importRules`, `specSections` |
| `agents` | planner opus, gate-engineer opus, implementer sonnet, operator haiku, Explore, Plan, claude-code-guide, web-fetch | Subagent allow-list and model pins (replaces the default list if set) |
| `ownerDecisions` | generic | What reviewers escalate to the owner |
| `dashboard` | `autoStart: true`, `port: 4317` | Start the read-only dashboard at session start; the first port tried |
| `review` | see [Reviewers](#reviewers) | `reviewers`, `specReviewers`, `fixRounds`, `specReview` ([spec reviews and tokens](#spec-reviews-and-tokens)), `plan` (spec, note, tickets, gates) |

## The gates
| When | Gate | Blocks |
|---|---|---|
| Session starts | Rules | Injects the workflow rules; warns if the git hook is off or outdated |
| Owner types a message | Approvals | Records `approve` / `revoke`; refuses unreviewed specs and non-interactive sessions |
| Claude edits a file | Plan gate | Code, scripts and project config, except on a ticket branch with an approved spec, a committed ticket and reviewed tickets, or a small-change branch with an approved note |
| Claude edits a file | Test-first | Code and script edits until a test file changed on the branch |
| Claude edits or runs a command | Self-protection | Gate files in any checkout, `.git/` and the records, the plugin's folder and `protectedPaths`, your `~/.claude` settings, hooks, skills, plugins, agents and commands |
| Claude runs a command | Review bypasses | `git merge`, `core.hooksPath`, `update-ref`, the bypass variables, the records, starting Claude, `apply-gates`, any copy of the plugin's scripts |
| Claude starts a subagent | Agents | Any type not in `agents`, or a different model than pinned |
| Claude sends a scheduled prompt or message | Messages | Text starting a line with `approve` or `revoke` |
| Claude or a subagent finishes | Tests green | Finishing while tests fail (`stopTestCommand` if set) |
| Anything moves main | Git hook | Any commit, merge, reset or update-ref to code with no passing review |
| Code review of a small change | Size limit | Over `maxFiles` files or `maxLines` changed lines |

Gate files in a project: `.claude/` (including `workflow.json`), `.githooks/`, `.github/`, every
`CLAUDE.md`, the `rulesDocs`, `.mcp.json`, and `extraGatePaths`.

## Reviewers
Reviewers aren't subagents. The review scripts start each one as its own headless, read-only
`claude -p` session on a fixed model, so no agent can steer a verdict. Each must end with a
`VERDICT:` line; a missing or crashed verdict fails.

Spec and tickets reviewers are given the exact text they judge in their prompts: the spec's bytes
as hashed, and each ticket as committed (read from git by the tree's hash). Nothing is copied to
disk, so editing the worktree during a review can't change what they judge or what the receipt
names. The tickets folder may hold only plain files named `NN-slug.md`, directly in it: a subfolder,
symlink or submodule fails the review before any reviewer runs. A tickets review counts only for the
spec version it was checked against; after the spec changes and is approved again, review the
tickets again. One review of a feature runs at a time; a second one started meanwhile stops and
says so. Each reviewer is logged as it starts, so the dashboard names it while it runs.

| Code reviewer | Model | Blocks the merge on |
|---|---|---|
| correctness | Sonnet | `[critical]`: fails the ticket's purpose, real harm, data loss |
| security | Opus | confirmed high or critical vulnerabilities |
| design | Sonnet | breaking something CLAUDE.md, the project docs or `docs/decisions/` state (quoted); duplication that must stay in sync, misleading names, dead code, mixed-up jobs, a Must rule in CLAUDE.md |

A reviewer marked `advisory: true` gives advice only and never blocks; none is by default.

- **Specs** get an Opus spec reviewer plus the four design reviewers in `review.specReviewers`.
  Small-change notes get only a Sonnet note reviewer. Tickets get an Opus tickets reviewer, and gate
  changes an Opus gate reviewer.
- **Any reviewer's `[owner-decision]` fails the review** until you answer it.
- **Fewer reviewer runs:**
  - Implementers get each reviewer's blocking rule in their brief.
  - In a fix round, a reviewer that already passed isn't run again if the fix since its last run is
    at most `review.fixRounds.maxLines` lines (40), in files it already reviewed. `alwaysRerun`
    reviewers (security) always run again, and so do the tests and static checks.
  - After a rebase that leaves the change identical, passes are reused (`reuseReviewsAfterRebase`).
  - `maxLines: 0` and `reuseReviewsAfterRebase: false` make every reviewer judge the final code.
    See decisions 0003 and 0004.

### Spec reviews and tokens
Spec reviews are where planning tokens go: every round, every reviewer reads the whole spec and the
project docs. `review.specReview` (decision 0005) keeps that down. Small-change notes skip all of it.

| Setting | Default | What it does |
|---|---|---|
| `maxLines` | `300` | A longer spec fails at once, before any AI reviewer runs, and the planner has to shorten it or split the feature. `0`: no limit. |
| `designAfterSpec` | `true` | The design reviewers run only once the spec reviewer passes, instead of alongside it every round. |
| `maxRounds` | `3` | After this many failed AI rounds in a row the review refuses to run until you type `continue <feature>` (or run `approve.mjs --continue <feature>`), which allows that many more. A passing round resets the count. `0`: no limit. |
| `carryOverLines` | `0` (off) | Above 0: a design reviewer that passed isn't run again while the spec changed by at most this many lines since its pass, with the same prompt, model and docs. |
| `designModel` | `null` (off) | A model, e.g. `"sonnet"`, that every design reviewer runs on instead of its own. |
| `skipAdvisory` | `false` (off) | `true`: advice-only design reviewers (performance by default) don't run on specs. |

The last three trade some review strength for tokens, so they're off unless you turn them on.

`continue` counts as a command only when it's followed by a branch name with a `/`
(`continue feat/x`) and that feature's review is paused; "continue working" is an ordinary
message. Agents can't send `continue <branch>` to another session.

The rules also tell the orchestrator to brief a **new planner for every fix round**, with only the
spec, the review reports and any new owner answers. A planner continued round after round re-reads
its whole history on every step; that was the largest single cost measured. This is an instruction,
not a hook: Claude Code doesn't tell hooks which agent a message goes to.

## Small changes
- **Branches:** names starting with a `smallChanges.prefixes` entry (`fix/`, `chore/`), without
  the ticket separator.
- **Note:** `specs/<branch>.md` with the sections Problem, Change, How it is tested.
- **Approval:** the note reviewer, then you (or automatically with `autoApprove`; `revoke` still works).
- **Code:** on the branch itself, test-first; the normal code review plus the size limit.
- **Anything bigger** is a feature.

## Dashboard
**Started for you.** With `dashboard.autoStart` on (the default), every session start makes sure
the project's dashboard runs:
- It starts it in the background, or reuses the one already running, and shows the address:
  `workflow-gates: dashboard at http://127.0.0.1:4317/`. Claude also gets the address, so you can ask for it.
- It tries `dashboard.port` (4317) first; if that's busy (another project's dashboard, say) it takes
  the next free port, up to 20 further.
- One dashboard per project, shared by all its sessions. It keeps running after the session ends.
- Headless reviewer sessions never start it.
- A dashboard from an older plugin version is replaced by the current one.
- If it can't start, the session start says so and gives the command to start it by hand.

**Getting the address later.** Type `dashboard` on its own (or `/workflow-gates:dashboard`) as a
message. The plugin's UserPromptSubmit hook answers with the address and drops the message, so it
never reaches Claude and costs no tokens. If the dashboard isn't running (stopped, or
`autoStart` is off), it starts it first. Any other message mentioning the dashboard goes to Claude
as usual; Claude also has the address in its rules.

Where it runs is recorded in `.git/<recordsPrefix>-state/dashboard.json` (its log is
`dashboard.log` next to it). Before reusing or stopping it, the plugin asks the server itself
(`/api/whoami`) whether it is this project's dashboard, so a stale record is never trusted and an
unrelated process is never stopped.

**By hand, in your own terminal:**
```sh
node "<plugin>/scripts/dashboard.mjs" <project> [--port 4317] [--open] [--transcripts <dir>]
node "<plugin>/scripts/dashboard.mjs" <project> --stop
```
- Without `--port` or `--transcripts`, a running background dashboard is reused: you get its address
  (and the browser with `--open`) instead of a second server.
- `--stop` stops the background dashboard. Agents are blocked from running either command.

**The Stop button.** The page's **Stop dashboard** button stops it too. It's the page's only action.
The server accepts it only from the dashboard's own page: the request must come from the page's
own address (its `Origin`) and carry an `x-workflow-gates: stop` header. Another website can't send
that header without a permission check (a CORS preflight) that the server never grants, so it can't
stop your dashboard. A program on your machine could stop it, which only closes the view.

**What it is:**
- Serves `http://127.0.0.1:<port>/`, GET only, to requests addressed to `127.0.0.1` or `localhost`.
  It refreshes every 3 seconds.
- **Agents tab, the board:** four columns: To do, In progress, Waiting for you, Done. One card per
  task: each feature's spec and tickets, and each ticket, in the column for where it stands (a task
  an agent has started moves to In progress). On each card, every agent that worked on it in the
  past 24 hours: running ones in full, finished ones folded into one line ("7 planner, 4 operator,
  spec reviewer"), and the card's total tokens. An agent is put on a task by what it worked on:
  a reviewer by what the review scripts logged; a subagent by the worktree its files and commands
  used (the same rule token use counts by); a session started in a ticket's worktree by its branch.
  Anything else (the main session coordinating, a quick look around) gets a card of its own. Below
  the board, the same agents as a list:
- **Running now:** every agent working in the project: your Claude Code sessions, their subagents
  (planner, implementer, operator…) under them, and headless reviewers. For each: its model, the
  tokens it has used so far, a one-line brief of its job (the subagent's task, the reviewer's target,
  or the session's title), and its latest step. An agent counts as running if its transcript changed
  in the last 5 minutes.
- **Finished today:** the last 12 agents that stopped in the past 24 hours, in the same form.
- **Plans tab:** one card per feature, features in progress first. Its spec's status in words (being
  written, in review, review found problems, waiting for `approve <feature>`, review stopped and
  waiting for `continue <feature>`, approved), the spec reviewer's brief for the current version,
  the Owner Decisions recorded in it, and the full spec. The spec shown is the version last reviewed
  (the review keeps a copy in `.git`), else the committed one; a newer version the planner hasn't had
  reviewed yet is flagged as a draft in progress.
- **Tickets tab:** per feature, every ticket as committed (what the tickets review checked), with its full text and status (not started, being built,
  review found problems, passed review, on main), and how many are on main.
- Specs and tickets are shown formatted (headings, lists, tables, code), built from text only, so
  nothing in a file can run in the page. The tabs read only git and the review records, never the
  working folders, so a link or special file put in place of a spec can't make the page show another
  file or hang. Nothing can be edited there: an edit to a spec cancels its
  approval, so changes go through Claude. Plans refresh every 10 seconds while their tab is open.
- Tokens are weighted: each counted at its price relative to a fresh input token (cache reads 0.1x,
  cache writes 1.25x or 2x, output 5x). No dollar figures. Totals by model, stage, reviewer, feature
  and ticket are still served as JSON at `/api/usage?days=7` (1 to 90 days).

Data comes from Claude Code's transcripts in `~/.claude/projects/` and, to name reviewers, the event
log in `.git/<recordsPrefix>-events/`. The event log can hold commands and file paths;
it stays in your local `.git`, which git never pushes. There are no approve or merge buttons (decision 0002).

## Changing the gates
**Project gate files** (`.claude/workflow.json` and the rest). Ask Claude, e.g. "add
`docs/architecture.md` to projectDocs".
1. The gate-engineer writes the new version under `gate-staging/`.
2. The operator runs `node "<plugin>/scripts/review-gates.mjs"` from the main checkout.
3. You read the summary, then in your own terminal, in the main checkout:
   `node "<plugin>/scripts/apply-gates.mjs"` (add `--accept-weakening` if the reviewer flagged one).
   It refuses unreviewed or changed files, then commits them on main with their own receipt.

**The plugin itself** changes only in its source folder, never from inside a project (decision 0001).

## Updating the plugin
1. To change the plugin: edit the source, run `node plugins/workflow-gates/tests/run.mjs`, and bump
   `version` in `plugins/workflow-gates/.claude-plugin/plugin.json`.
2. Optional: in a project, have the operator run
   `node "<plugin>/scripts/review-gates.mjs" --plugin <new plugin source folder>`. An Opus reviewer
   explains what changed and flags anything that weakens a check. It's advice only.
3. In Claude Code: `/plugin marketplace update workflow-gates-marketplace`, update the plugin from
   `/plugin`, and restart.
4. If `scripts/git-hooks/` changed, the session start says the git hook "differs". In each project,
   in your own terminal: `node "<plugin>/scripts/init.mjs" --update-git-hook`, then commit
   `.githooks/` through the gate-change flow.

New versions can add options whose defaults loosen a check (see `docs/decisions/`). To keep the
stricter behaviour, set those options through a gate change before you update.

## Troubleshooting
**Hooks don't fire** (Claude writes code on main without a block):
- Check `/plugin` (installed and enabled?) and `/hooks` (listed?), then restart Claude Code.
- Check `.claude/workflow.json` exists in the **main checkout**; a worktree's copy isn't read.
- Check `node` is on the PATH Claude Code uses.

**Agents aren't in `/agents`:** restart; look for the `workflow-gates:` prefix.

**"the project's config is broken":** invalid JSON, an unknown option (typos count), or a bad
regular expression. Every gated action is blocked until you fix it in your editor.

**Setup refuses:**
- "already has .claude/workflow.json": the project is set up. Change settings through a gate change,
  or delete the file yourself to start over.
- ".claude/settings.json is not valid JSON": fix that file, then run setup again.
- "not inside a git repo" / "Run this in the main checkout": run `git init`, or open Claude in
  the main checkout's top folder.

**Setup couldn't commit:** usually no git user name or email. The files are written; commit
them yourself with the command it printed.

**`git commit` on main refused right after setup:** the git hook was turned on before the setup
files were committed. Commit them with the [emergency bypass](#emergency-bypass), or through the
gate-change flow.

**Turn the plugin off for one project:** delete `.claude/workflow.json`, disable it in `/plugin`,
or set `"workflow-gates@workflow-gates-marketplace": false` under `enabledPlugins` in
`.claude/settings.json`. Only you can; agents are blocked from those files.

## Emergency bypass
In your own terminal, rarely, and say why in the commit message:
- **Main-branch git hook, one command:** `git -c core.hooksPath=/dev/null merge --ff-only <branch>`.
- **All Claude hooks for one session:** `claude --settings '{"disableAllHooks": true}'`.

## Known limits
- **A determined agent can still get through.** Everything runs under your user account, so an
  agent that writes its own script could fake a receipt. Only a server check (branch protection
  plus CI that reruns the review) is out of its reach.
- **Shell-written code isn't caught at edit time.** The edit gates check Claude's Write and Edit
  tools. The review still requires a plan, tests and passing reviews before main.
- **Deleting `.claude/workflow.json` turns the plugin off.** Only you can, since agents are blocked
  from it.
- **Permissions don't ship with the plugin.** The deny list must be in each project's
  `.claude/settings.json` (setup merges it in).
- **Plain files only where it matters.** A spec, and every staged gate file, must be a plain file:
  the spec review and the gate review refuse a link or special file, and apply writes exactly the
  bytes that were reviewed, with the executable bit the reviewer saw. The gate reviewer's diff is
  made outside the project with git's config and attributes turned off, so nothing in the project
  can change how it reads; a diff that fails or is too long stops the review. Other checks (static checks on source files, the tests-passed record)
  still read the working folder as it is; a special file there can only stall that agent's own run.
- **Reviewers read text an agent wrote.** A spec or ticket could carry wording aimed at the
  reviewer. The reviewers are told to judge it, not follow it, and you approve after reading the
  brief, but no check can rule this out.
- **Delegation is an instruction, not a hook.** Only subagents and reviewers are pinned to models.
- **The dashboard is readable by any local process while it runs** (specs and tickets included, which
  are files those processes can read anyway), including an agent's shell,
  and with `autoStart` it runs until you stop it or restart the computer. It is read-only.
  Set `dashboard.autoStart: false` if that matters to you.
- **Windows:** the owner-only checks (approve, apply-gates, init) can't inspect the process tree,
  and the hooks are untested there.

## What's in the folder
```
.claude-plugin/marketplace.json        marketplace "workflow-gates-marketplace", one plugin
plugins/workflow-gates/
  .claude-plugin/plugin.json           name and version
  agents/                              planner, implementer, operator, gate-engineer
  skills/setup/                        /workflow-gates:setup
  hooks/hooks.json, run.mjs, *.mjs     the gates; run.mjs fails closed if a gate can't load
  rules/orchestrator.md                the workflow rules, injected at session start
  scripts/                             agents run: review-plan, review-worktree, review-gates, merge
                                       setup: setup-project (from a session, before any config)
                                       owner only: init, approve, apply-gates, dashboard
                                       git-hooks/: the main-branch guard copied into .githooks/
  dashboard/                           the dashboard page (no build, no dependencies)
  templates/                           workflow.json (every option), settings.json, project-rules.md
  examples/web-app/                    a filled-in config for a made-up web app
  docs/                                this file and decisions/
  tests/run.mjs                        the test suite
```

## Tests
```sh
node plugins/workflow-gates/tests/run.mjs          # add --keep to keep the temp repos
```
The tests build throwaway repos, feed the hooks the JSON Claude Code sends, run the scripts with a
fake reviewer program, and call the git hook directly. They never start Claude or set
`core.hooksPath`. They also check that no published file holds a home folder path or an email
address. Add your own words to that check with `LEAK_CHECK_WORDS="word1,word2"`.

## Not tested yet
Check these by hand in a live Claude Code session:
- `claude plugin validate`, installing from the marketplace (local path or GitHub), install scopes,
  `/plugin marketplace update`, `/reload-plugins`, and what `/plugin`, `/agents` and `/hooks` show.
- `/workflow-gates:setup`: the skill showing up, `${CLAUDE_PLUGIN_ROOT}` being filled in inside
  the skill, and `disable-model-invocation` keeping Claude from starting it on its own.
- Hooks firing in a real session: rules at start, a real Write blocked, a subagent stop blocked on failing tests.
- The background dashboard: how its address shows at session start, and that it keeps running after
  Claude Code closes.
- Typing `/workflow-gates:dashboard`: whether Claude Code passes the slash command to the
  UserPromptSubmit hook (then the hook answers it) or only runs the skill (then Claude gives the
  address from its rules). Plain `dashboard` goes through the hook either way.
- Real AI reviewers (`claude -p`) through the review scripts.
- Whether hooks get plugin agent names as `workflow-gates:<name>` or `<name>` (both are allowed),
  and whether subagent hook input carries `agent_id` and `agent_type`.
- Plugin paths with spaces and Windows.
