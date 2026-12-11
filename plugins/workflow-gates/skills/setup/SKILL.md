---
name: setup
description: Turn workflow-gates on for this project. Detects the main branch, test command, static checks and code folders, writes .claude/workflow.json, adds the plugin to .claude/settings.json, and commits those files.
disable-model-invocation: true
---

# Set up workflow-gates for this project

Run the setup script once with the **Bash tool**, from the project's main checkout. Type it exactly like this:

```
node "${CLAUDE_PLUGIN_ROOT}/scripts/setup-project.mjs"
```

- Use the Bash tool, not a `!` line. A Bash tool call goes through the plugin's hooks; a `!` line does not.
- Don't add `cd`, `&&`, pipes or other commands to it.
- If node reports the file is not found, the plugin path wasn't filled in. Find the installed copy with
  `find ~/.claude/plugins -path '*workflow-gates*/scripts/setup-project.mjs'` and run that path the same way.

The script does everything itself. Don't create or edit `.claude/workflow.json`, `.claude/settings.json`,
`CLAUDE.md` or `.githooks/` yourself, before or after it runs.

## Afterwards

Tell the user, in a few plain lines:

1. What it detected (main branch, test command, static checks, code folders), and that they can change
   any of it later by asking for a gate change.
2. If it says it refused (for example because the project is already set up, or `.claude/settings.json`
   is not valid JSON), the reason, word for word. Don't try to work around it.
3. To restart Claude Code (or type `/clear`) so the workflow rules load. The new session starts the
   read-only dashboard and shows its address.
4. The optional git-hook command the script printed. **The user runs it in their own terminal, not
   in Claude.** Never run it yourself: it is refused inside a Claude session.
