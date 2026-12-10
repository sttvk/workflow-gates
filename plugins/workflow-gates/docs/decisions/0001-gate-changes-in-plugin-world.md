# 0001: How gate changes work once the gates live in a plugin

Status: accepted (0.1.0)

## Context
Before the plugin, every gate lived in the project: hooks in `.claude/hooks/`, review scripts in
`scripts/review/`, agents in `.claude/agents/`. Agents could never edit them in place; a change was
written to `gate-staging/`, reviewed by `review-gates.mjs` (an Opus reviewer that tags anything that
weakens a check), and applied by the owner with `apply-gates.mjs` in their own terminal.

With the plugin, gate code splits in two:
- **Plugin code**: hooks, review and merge scripts, agent definitions, the injected rules. Shared by
  every project, installed under `~/.claude/plugins/`, versioned by `plugin.json`.
- **Project gate files**: `.claude/workflow.json`, `.claude/settings.json`, every `CLAUDE.md`, the
  rules docs, `.mcp.json`, `.githooks/`, `.github/` and any `extraGatePaths`.

## Decision
1. **Project gate files keep the old flow.** The gate-engineer stages them under the project's
   `gate-staging/`, the operator runs the plugin's `review-gates.mjs`, the owner runs the plugin's
   `apply-gates.mjs` in their own terminal. Same receipts, same `--accept-weakening`.
2. **Plugin code changes in the plugin's source repo, as a new version.** The owner (or a Claude
   session opened in the plugin's source folder, which is not gated) edits the source, runs
   `tests/run.mjs`, bumps `version` in `plugin.json`, and updates the plugin in each project.
   Agents working in a project can't change the plugin: its installed folder (`~/.claude/plugins/`)
   and its own folder are blocked, and the source folder should be listed in `protectedPaths`.
3. **Optional review of a plugin version.** `review-gates.mjs --plugin <new plugin folder>` has the
   same gate reviewer explain the difference from the installed version and tag what weakens a
   check. It is advice for the owner's update decision; nothing applies it automatically.

## Why
- Running review/apply against the plugin's source repo would need that repo to be a gated project
  itself, and the scripts would have to know where the source lives on each machine. Updating a
  plugin is already an explicit owner action (version bump + update), which is the same
  "owner applies" step `apply-gates.mjs` gave us.
- Keeping one flow for project files means nothing changes for the owner day to day.

## Consequences
- A plugin update is trusted the moment the owner installs it. The `--plugin` review is the only
  automated check on it, and only if someone runs it.
- Because one plugin serves every project, a plugin bug or weakening affects all of them at once;
  run the test suite before every version bump.
