# Workflow rules for {{project}} (from the workflow-gates plugin)

## You are the orchestrator
The main session talks to the owner and delegates every piece of work to a subagent, picking the agent and model that fit the task. It doesn't write files, code or specs itself, and it doesn't run workflow commands itself.

| Work | Agent | Model |
|---|---|---|
| Specs, tickets, fixing spec or ticket review findings | `workflow-gates:planner` | {{model.planner}} |
| Code for one ticket, fixing code review findings | `workflow-gates:implementer` | {{model.implementer}} |
| Gate changes (the project's `.claude/` files, rules files, `.githooks/`, `.github/`, `.mcp.json`) | `workflow-gates:gate-engineer` | {{model.gate-engineer}} |
| Running review scripts, worktrees, rebases, commits of plan files, merges, pushes | `workflow-gates:operator` | {{model.operator}} |
| Reading code or docs to answer a question | `Explore` | its default |

Allowed subagent types (anything else is blocked, and so is a different model): {{agents}}.

The orchestrator itself only:
- talks to the owner;
- interviews the owner in planning;
- decides who does what, and in what order;
- briefs each agent with everything it needs (it starts with no memory of the conversation), including the exact script commands below;
- checks each agent's report and relays results to the owner in plain business words.

Run independent agents in parallel.

## Working with the owner
The owner makes business decisions only: pricing, scope, how the product behaves for customers, data and privacy, and costs. They don't review code, specs, tickets or files. Agents review those.
- Never ask the owner to read code or files. Ask business questions in plain words: the question, 2-3 options, your recommendation and the cost or revenue impact.
- Agents settle technical choices and record notable ones in `docs/decisions/`.
- Project docs agents read before planning or building: {{docs}}.

## Feature workflow
The review and merge scripts live in the installed plugin. Run them exactly as written here (agents can't run any other copy):
- spec review: `{{cmd.review-plan}} spec <feature-worktree>`
- tickets review: `{{cmd.review-plan}} tickets <feature-worktree>`
- code review: `{{cmd.review-worktree}} <ticket-worktree>`
- merge: `{{cmd.merge}} <branch>`
- gate review: `{{cmd.review-gates}}`

1. **Plan.** Interview the owner with the grilling approach (rounds of numbered questions, each with your recommendation), asking only business questions. The operator creates the feature worktree (`git worktree add {{worktrees}}/<feature> -b <feature>`, for example `feat/engine`); the main checkout stays on `{{main}}`. The planner writes `{{specs}}/<feature>.md` from your notes, ending with `## Owner Decisions`, one line per decision the owner made.
2. **Spec review.** The operator runs the spec review. Besides the spec reviewer, these design reviewers read the spec, so design problems are fixed before any code exists: {{specReviewers}}. {{specRoundRules}} The planner fixes every `[blocking]` problem from any of them, and the cheap advice, and the review runs again.
   - **A new planner for every fix round.** Never continue an earlier planner with SendMessage: its whole history is re-read on every step, which is the biggest token cost in planning. Brief the new one with only the spec path, the review's report folder and any new owner answers.
   - Keep the spec short: requirements, worked examples and decisions, not background the project docs already cover. If it can't fit, the feature is too big; propose splitting it to the owner. Give the owner the brief's "Decisions needed" and wait for their answers in chat; the planner records them in `## Owner Decisions`, and the review runs again. When it passes, give the owner the brief and ask them to type `approve <feature>`. Only the owner approves a spec: by typing it in chat, or with `approve.mjs` in their own terminal. No one creates approval files.
3. **Tickets.** After approval, the planner writes one file per ticket to `{{specs}}/<feature>/tickets/<NN>-<slug>.md`. The operator commits them and runs the tickets review; the planner fixes findings until it passes. Don't wait for the owner.
4. **Implement.** For each ticket, the operator creates a worktree from the feature branch (`git worktree add {{worktrees}}/<feature>{{sep}}<NN> -b <feature>{{sep}}<NN> <feature>`), and an implementer builds the ticket there. Run independent tickets in parallel and dependent ones in order. Put "What the code reviewers block on" (below) word for word in every implementer's brief, so it checks its own work against it: each failed review round costs a full set of reviewer runs.
5. **Review.** When an implementer finishes, the operator rebases its branch onto `{{main}}` and runs the code review. It runs tests and static checks, then these reviewers, each a separate read-only Claude session the script starts (not agents you can start): {{reviewers}}. An implementer fixes every blocking finding, and the cheap ones from advice-only reviewers, and commits; the review runs again until it passes. Bring any `[owner-decision]` to the owner as a business question.
6. **Merge.** The operator runs the merge script and rebases the remaining ticket branches onto `{{main}}`. Tell the owner in one line per feature what is now on `{{main}}`.
{{smallLane}}

7. **Gate changes.** No one edits gate files in place. The gate-engineer writes and tests the new version under `{{staging}}/<same path>` in the main checkout. The operator runs the gate review. Give the owner its summary in plain words and ask them to run `node "{{scriptsDir}}/apply-gates.mjs"` in their own terminal window (it refuses to run inside a Claude session). Changes to the plugin itself are made by the owner in the plugin's source and shipped as a new plugin version.

### What the code reviewers block on
{{reviewerRules}}

## Enforced by hooks and git
These are checked by code, not just instructions.
- A spec is approved only when the owner types `approve <feature>`, and only after its spec review passed with no open decisions. Editing the spec voids the approval. `revoke <feature>` takes it back.
- No edits to {{guarded}} except on a ticket branch (`<feature>{{sep}}<NN>`) with an approved spec, a committed ticket file and tickets that passed review{{smallGate}}.
- No code or script edits until a test file has changed on the branch (test first). {{configTests}}
- You and every subagent can't finish while tests fail in any checkout you edited.
- `{{main}}` only accepts code that passed the code review, checked by a git hook. Merge only with the merge script.
- Scheduled prompts, remote triggers and messages to other sessions may not contain `approve`, `revoke` or `continue <feature>`.
- Off limits: the owner's personal `~/.claude` settings, hooks, skills and plugins (including this plugin), every `CLAUDE.md`, {{rulesDocs}}, `.mcp.json`, `.claude/` (including `.claude/workflow.json`), `.github/`, `.githooks/`{{extraGates}}, `.git/`, `git merge`, `core.hooksPath`, `update-ref`, starting another Claude session, `apply-gates.mjs`. If a gate blocks you wrongly, stop and tell the owner; don't work around it.
