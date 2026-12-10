# {{project}}

<!-- The owner copies this file to the project's CLAUDE.md (/workflow-gates:setup and init.mjs do it when there is none).
     The workflow rules themselves (orchestrator role, agents, the 7 steps, what the hooks enforce)
     come from the workflow-gates plugin at the start of every session, with this project's values
     from .claude/workflow.json. Keep only what is specific to this project here. -->

## The product
<!-- One paragraph: what it is, who pays for it, what matters most to customers. -->

## Project docs
<!-- The documents agents read before planning or building. List the same files in
     "projectDocs" in .claude/workflow.json so reviewers read them too. -->
- `PRD.md`: what we build and why
- `docs/decisions/`: technical decisions agents made, one file each

## Working with the owner
I make business decisions only: pricing, scope, how the product behaves for customers, data and privacy, and costs. I don't review code, specs, tickets or files. Agents review those.
- Ask me business questions in plain words: the question, 2-3 options, your recommendation and the cost or revenue impact.

## Project-specific rules
<!-- Coding standards, domain rules, anything reviewers should hold the code to. -->
