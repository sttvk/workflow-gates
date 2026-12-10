# 0004: Fewer reviewer runs, and showing where the tokens go

Status: accepted (0.6.0)

## Context
With five code reviewers and four design reviewers on every spec, reviewer runs are most of the
project's token use. A ticket that needs three review rounds pays for fifteen runs, though the
second and third rounds usually fix one reviewer's findings in a few lines. Implementers only
learned what a reviewer blocks on by failing its review. And nobody could see which reviewer,
stage or ticket the tokens went to.

## Decision
1. **Implementers get each reviewer's rule in their brief.** The session rules list every code
   reviewer's own rating rule ("What the code reviewers block on"); the orchestrator puts it in
   every implementer's brief, and the implementer checks its work against it before finishing.
2. **Fix rounds carry passes over** (`review.fixRounds`). A reviewer that passed in the branch's
   previous review isn't run again when, since the commit it last really judged (its `basis`):
   - the branch's own change differs by at most `maxLines` lines (default 40), counted per file
     against each file's fork point, so a rebase alone counts as nothing;
   - no file was added to the change that the reviewer hasn't seen;
   - its prompt, model, spec, ticket, CLAUDE.md and project docs are unchanged;
   - it isn't in `alwaysRerun` (default `["security"]`).
   The limit counts from the reviewer's own last real run, not from the last round, so small fixes
   can't add up across rounds to a large unreviewed change. The receipt marks each carried pass and
   its basis; the dashboard and the log say "not run again".
3. **Token use on the dashboard.** Counted from Claude Code's transcripts, each message once,
   weighted by price relative to a fresh input token, and split by model, stage, reviewer (with how
   often it blocked), feature and ticket.

## What this changes on main
Before, every AI reviewer had judged the exact code that reached main. Now a reviewer may have
judged a version up to `maxLines` lines older, in files it had already reviewed; the failed
reviewers, the `alwaysRerun` reviewers, the tests and the static checks still run on the exact code.
`maxLines: 0` restores the old behaviour. Changing these settings is a gate change, which the gate
reviewer flags.

## Not done
Dollar figures: prices differ by plan (subscription or API) and change over time, so the dashboard
shows weighted tokens by model rather than guessing a price.
