# 0005: Cheaper spec reviews

Status: accepted (0.9.0)

## Context
One project's token report over 30 days: 19M weighted tokens, nearly all on a single feature that
never passed its spec review.
- **Planner: 39%.** One planner was continued through every fix round: 160 turns, its context
  growing to 364k tokens, all of it re-read on every step.
- **Spec reviews: 29%.** 6 rounds × 5 reviewers, 140k-220k tokens a run. The spec reviewer failed
  every round, yet the four design reviewers ran every time.
- **The root cause under both:** the spec had grown to 1,143 lines. Every reviewer read all of it
  and the docs, always found something, and each fix made it longer.

## Decision
`review.specReview`, for feature specs only (small-change notes are already short and cheap):
1. **Size limit** (`maxLines: 300`): a longer spec fails before any AI reviewer runs.
2. **Spec reviewer first** (`designAfterSpec: true`): design reviewers run once it passes.
3. **Round limit** (`maxRounds: 3`): after that many failed rounds in a row, the review stops until
   the owner types `continue <feature>`. Recorded only from a message the owner types, like
   `approve`; agents can't send it.
4. **A new planner per fix round:** an orchestrator rule, since hooks can't see which agent a
   message goes to.
5. Off by default, because they weaken the review a little: `carryOverLines` (keep a design
   reviewer's pass after a small spec change), `designModel` (one cheaper model for all design
   reviewers), `skipAdvisory` (skip advice-only design reviewers).

## Consequences
- An existing spec over the limit fails its next review until it is shortened or split. The
  owner can raise `maxLines` (or set it to 0) through a gate change.
- With the defaults, every design reviewer still judges the spec that is approved; only runs that
  would have been repeated are saved.
- The round count lives in `.git/<recordsPrefix>-reviews/spec-rounds/`, where agents can't write.
