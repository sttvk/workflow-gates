# Example: a small web app

`workflow.json` here is a filled-in config for a made-up TypeScript web app:

```
src/server/   the API (Node)
src/web/      the browser front end
src/shared/   types and rules used by both
tests/        unit and integration tests
```

What it shows:

- **Fewer code types.** Only TypeScript and JavaScript count as code; shell scripts are guarded.
- **A faster finish check.** Agents run `npm run test:unit` before they may finish
  (`stopTestCommand`); the code review still runs the full `npm test`.
- **Folder rules.** Code may only live in the four folders plus two config files.
- **Import rules.** `src/shared/` may not import the server or the front end, and the front end
  may not import the server. The code review fails a change that breaks either rule.
- **An extra gate folder.** `scripts/deploy/` only changes through the gate review, like `.claude/`.
- **Project docs.** Agents and reviewers read `docs/PRODUCT.md` and `docs/ARCHITECTURE.md`.

Everything left out keeps its default; `templates/workflow.json` lists every option.

To use it as a starting point, run `/workflow-gates:setup` first, then ask Claude for a gate
change that copies the parts you want into `.claude/workflow.json`.
