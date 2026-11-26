---
description: 'Resume a persisted feature checkpoint while preserving work and answers'
argument-hint: '--run <id> [--answer <text> [--accept]] [--recover] [--ignore-quota] [--ship live|no-ship]'
---

# /factory:resume

Load `skills/pipeline-runner/SKILL.md`. Run from a session whose cwd is the
target repository. Require an explicit run ID and inspect
`factory state --run <id> --ledger`. Call `factory resume --run <id>`, forwarding
`--answer` for a pending question. Answers remain in the audit ledger.

A park for exhausted repair passes asks a question. `--answer <guidance>` grants
one more repair pass. When the park was at a review, `--answer <reason> --accept`
accepts the remaining confirmed claims instead; ask the user which they want and
never choose `--accept` yourself.

When an attempt was interrupted, establish that its agent has stopped before
using `--recover`. Recovery consumes a durable result if present; otherwise it
retires the attempt lease and retains all Git work. An error other than a rejected
result keeps the staged result: fix the cause and run `--recover` again. A run whose
every role already has a staged result resumes without `--recover`. Never reset or
delete work.

Continue the next-action loop with the current session's stable driver identity.
Park and terminal envelopes end dispatch. `--ship live|no-ship` authorizes delivery
for a run created with `--local` and is the only way resume changes ship intent;
it never changes spec acceptance. A run parked because quota readings were
unavailable names two remedies: run `factory scaffold` in the repository and keep a
Claude Code session open so the statusline reports, then resume; or, only when the
user asks, resume with `--ignore-quota`, which turns quota pacing off for the run.
Legacy runs require a fresh v2 run.
