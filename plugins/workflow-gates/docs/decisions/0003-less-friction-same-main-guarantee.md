# 0003: Less friction, same guarantee on main

Status: accepted (0.3.0)

## Context
Every change paid the full price: a one-line fix needed a spec, the owner's approval, tickets and
two reviews. Config edits needed a "test" to unlock the test-first gate. Each rebase after another
merge re-ran every AI reviewer. Finishing ran the full suite. Approving needed the Claude session.

## Decision
The guarantee that matters stays exactly as it was: main only moves to a tree with a passing review
receipt, and that review always runs the tests and static checks on the exact code. Around it:

1. **Small-change lane** (`smallChanges`). `fix/` and `chore/` branches: a short note reviewed by a
   cheaper reviewer instead of a spec and tickets, code on the branch itself, and a hard size limit
   in the code review. The note reviewer escalates customer-visible changes as owner decisions, which
   keeps the note from passing. The owner still approves by default; `autoApprove` makes the passing
   review the approval, and the owner's `revoke` still stops it (a revocation marker for that exact
   note version).
2. **Test-first for code and scripts only.** Config has no test of its own; the tests still have to
   pass to merge. `tests.firstForConfig` restores the old rule.
3. **Reused reviews after a rebase** (`reuseReviewsAfterRebase`). A reviewer's pass is kept when the
   branch's git patch-id, the reviewer's model and prompt, and the spec, ticket, CLAUDE.md and project
   docs are all unchanged. Tests and static checks always run again, and main still needs a receipt
   for the new tree.
4. **`stopTestCommand`**: a faster command for agents finishing. The review runs the full suite.
5. **`approve.mjs`**: the owner can approve from any terminal of theirs. It runs the same checks as
   the chat command (shared code in `hooks/approvals.mjs`) and refuses inside a Claude session.

## What this loosens, plainly
- Small changes skip the ticket breakdown and the Opus spec review. Bounded by the size limit and
  the note reviewer's escalation.
- With `autoApprove` on, small changes reach code without the owner. Off by default.
- A reused review didn't see the new main. A semantic clash with code merged in between is caught
  only by the tests, not by a reviewer.
- Config edits no longer force a test change first.

## Consequences
- The lane is on by default (with owner approval), so a project whose features are named `fix/...`
  should change `smallChanges.prefixes`.
- Reuse records live in `.git/<prefix>-reviews/reused/`, out of agents' reach like every record.
