---
name: dashboard
description: Show the address of this project's workflow-gates dashboard, starting it again if it was stopped.
disable-model-invocation: true
---

# Show the dashboard address

The plugin's hook normally answers this command itself, before it reaches you. If you are reading
this, the hook didn't answer it (the plugin is off here, or this Claude Code version didn't pass
the command to the hook).

- If your rules include "The owner's dashboard" with an address, give the owner that address in
  one line.
- Otherwise tell the owner to type `dashboard` on its own as a message, which shows the address and
  starts the dashboard if it isn't running.
- Don't run any of the plugin's scripts yourself; the hooks block them.
