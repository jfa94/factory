# Architecture overview

Factory v2 delivers one PRD on one feature branch, with sequential tasks and one
PR. It separates agent judgment from durable control flow. The CLI owns all state
transitions; the session runner dispatches the exact persisted attempt.

```mermaid
flowchart LR
  PRD[GitHub or Linear PRD] --> Spec[Snapshot and validate spec]
  Spec --> Task[Sequential task checks and review]
  Task --> Slice[Integrated slice checks and review]
  Slice --> Task
  Slice --> Feature[Docs, optional journeys, full feature checks]
  Feature --> Review[Independent review and acceptance evidence]
  Review --> Delivery[One PR or verified no-change]
```

## Durable state

`$CLAUDE_PLUGIN_DATA/runs-v2/<id>/state.json` stores the complete spec, accepted
checkpoints, active attempt, answers, repair counters and delivery observation.
Atomic state writes are serialized by a repository lock. Agents write their raw results
per role under `staged-v2/`, validated, and journaled once accepted.
`ledger.md` is the human-readable audit.

An attempt binds its stage, spec digest, base SHA, HEAD SHA, worktree and roles.
Repeated next-action calls wait for the existing attempt. A fresh process or
session resumes from disk and may consume the staged results of an earlier one. Explicit
recovery consumes a complete staged result, redispatches only a partial panel's
missing roles, or retires a stopped worker's lease, preserving work. Stale
results are rejected.
A parked run never resumes merely because time elapsed or quota recovered.

## Specs and integration

Production specs live under `$CLAUDE_PLUGIN_DATA/v2/specs/`. Each `feature.json`
freezes the PRD, base commit, repository contracts and task graph. The base branch
is `git.baseBranch` when set, and it must exist on origin. When unset it is `develop`
if origin has it, else origin's default branch. The resolved name is recorded on
the run and never written back to config. The spec generator and reviewer read an
engine-written brief and write their own JSON result file; the runner never copies
it, and a missing result spends one bounded regeneration. A result may arrive
wrapped in a fence or prose; the parser reads the JSON object inside and the file
stays verbatim. A review verdict that lists any blocker fails, whatever its
scores. A PRD body over `spec.prdBodyMaxBytes` is refused rather than specified
from a truncated copy.

A PRD is a GitHub issue, fetched with `gh`, or a Linear issue. The CLI never calls
Linear: the runner reads the issue through the Linear MCP and writes a snapshot under
`<repo>/.claude/worktrees/`, which the CLI validates strictly and deletes once read.
The frozen PRD holds the title, description and labels, plus the comments of either
source and, for Linear, the attachments and documents the description or a comment
references. Only the description yields requirements and feeds the specifiability
and traceability gates. Comments and attachments reach the spec agents, and every
brief that shows the PRD, as a separate discussion marked as context rather than
requirements. A
discussion larger than `spec.prdBodyMaxBytes` makes the PRD unspecifiable.

Run creation revalidates the live PRD, comments and attachments included; when the base has
moved since review, the run starts from a copy of the spec at the current base
unless the change touched a task file (or a path under a task entry) or
`.factory/gates.json`, or the reviewed base is not an ancestor of the current one.
Every requirement has an ID and coverage mapping.
Tasks have exact safe paths (no `.git` component, no repeats, no case-only
variants), explicit shared-file dependencies and contiguous slice membership.
Every structural violation is reported in the same revision. There is no
file-count ceiling.

One worktree at `.claude/worktrees/feature-<id>` accumulates accepted work.
Review attempts receive detached snapshots of exact commits. A snapshot is removed
once its attempt is accepted or retired; a failed removal is audited and never
blocks the run. The runner must not request native Agent worktree isolation.
Accepted work is never reset.

## Verification and repairs

Nonexempt tasks establish a passing baseline, commit meaningful failing assertions,
then implement. The tests stage is RED in three ways. The first is a failing
assertion. The second is a load failure whose missing import (relative, or through
a tsconfig `paths` alias) is a task-declared file absent at the task base. The third is tests vitest cannot run (pgTAP, Go),
which waives RED with an audit row and leaves their pass/fail to the PR's CI.
GREEN still requires the same tests to pass. TDD is checked on the unsquashed history. The exemption comes from
the frozen task spec or baseline package manifest, not producer-edited settings.
Executed-test counts are required; unsupported reporters stop with a clear error.

Tasks receive tests/type/lint and quality review. task-check runs the full vitest
suite, so an unrelated regression is repaired at its task rather than parked later. Slice and feature boundaries
run broader integrated gates and the review panel, adding database review when
the diff requires it. Citations are checked before independent confirmation.
Confirmation runs in batches of two claims per finding-verifier attempt; confirmed
blockers accumulate in state until the last batch decides repair or pass. A
tests-stage `already-satisfied` is accepted only when every commit since the task
checkpoint is a tagged test-only commit (none is fine); otherwise the run parks as
a producer failure, because the test-writer cannot undo an implementation commit.
The ordering check is then skipped because there is no implementation commit to
order.
After a repair, the re-review at that boundary judges only the repair diff and
whether the prior confirmed claims are resolved. Repeated repairs keep the first
repair's base, so the diff spans every round. When a confirmed claim cites a test,
the implementer may strengthen that test but never loosen or remove an assertion.
Task and slice reviews cover their own ranges. Feature review and acceptance
cover the range from the merge-base with the base branch, so upstream changes
merged during the run are not reviewed as feature code.
Acceptance evaluation is independent, covers every requested ID, and sees all
criteria. Producer claims and unrelated green tests cannot establish acceptance.

Execution has three repair passes per boundary; spec generation has five revisions.
An exhausted boundary parks with a question: `resume --answer` grants one more pass,
and at a review `--answer <reason> --accept` accepts the remaining confirmed claims.
The producer dispatch of a boundary's final repair pass runs on Opus; the attempt
records the override, re-issues keep it, and the ledger audits it.

Agent statuses self-heal. `needs-context` from any role routes to spec repair,
spending the spec repair budget: the spec generator receives the asking role and
its question and makes the spec decide. A question raised during spec repair or
spec review, or once the spec budget is spent, parks for `resume --answer`. In a
review panel any non-done status wins and the other reviewers' claims are dropped.
`blocked` re-issues the role like an invalid result; a third `blocked` parks as
an environment failure. A spec generator `blocked` during spec repair parks as a
spec failure whose question `resume --answer` supplies. `spec-defect` routes to
spec repair.
A clean base merge triggers full verification without spending a producer repair
pass. Conflicts preserve both sides for forward repair. CI waiting has a deadline
and consumes no implementation pass.

Final acceptance persists the verified feature HEAD and spec digest. Delivery must
match both, including after an interruption between Git integration and the state
write. An invalid staged result is set aside and re-issued with the reason, at most
twice, then parked. Its files are retained, and repair passes are not spent.
Transient failures are waited out with exponential backoff (60, 120, 240, then 480
seconds) and retried, up to five in a row, before the run parks. These include git fetch and push, gh PR and check reads, worktree
installs and flaky tests. Authentication failures and an install whose lockfile does
not match `package.json` park as `environment` at once, because waiting cannot fix
them. An attempt with a role still missing after `run.attemptTimeoutMinutes` parks
the same way. A Vitest test-gate failure with executed tests on an
expected-green tree (any check stage except a RED tests stage; the pre-test
baseline counts) reruns only the failing test files. If they pass, the whole check
is retried as transient; a second such flake at the same HEAD, or a failure that
repeats on rerun, spends a repair pass. The gate passes
only on a clean full run, and contract-command test gates are not rerun. A clean
call resets the count. Quota waits last until the next
usage-window boundary, clamped to 60 to 3600 seconds. Unreadable usage is a transient failure with the same
backoff; the fifth in a row parks the run as `environment`, naming the remedy.
Quota is checked only when work is outside the `deliver` stage. Delivery dispatches
no agent and never waits on quota, while a CI-failure repair that leaves delivery is
checked first.
Explicit recovery consumes a corrected result or retires the attempt and schedules
replacement evidence without discarding work.

## Delivery and protection

The engine recovers PR identity by branch, pushes normally and observes the exact
reviewed HEAD. A live merge waits until every `gh pr checks --required` check has
passed and every classic required status check of the base branch has reported;
an absent check keeps the run pending and an unreadable protection reply is a
transient failure. The merge uses the first method the repository enables
(squash, merge commit, rebase), never `--admin`; a policy refusal (for example a
required review) parks the run as `ci` at once. Waiting parks at the CI deadline,
counted in minutes with no required check running. Live runs complete only after an observed merge. Factory never
merges into `main`: a live run based on `main` ends ready for review, as do no-ship
and debug runs. Local runs park after full verification and before any
remote write until resume authorizes live or no-ship delivery. A verified empty feature completes without an empty PR.
Merge observation precedes no-change detection, including after interrupted delivery.
After an observed merge, the engine closes a GitHub PRD issue with a comment naming
the PR and base, because GitHub auto-closes issues only on default-branch merges. A
failed close is audited (`issue close failed`) and does not park the run. For a
Linear PRD the engine audits `linear write-back requested` and returns the comment
as `prd_writeback` on the terminal action of that merge transition only; the runner
posts it and moves the issue to Done. A write-back the runner fails to post is
reported, not retried, and does not change the run. Debug runs and ready-for-review
deliveries leave the PRD open.

Scaffolding requires a stable strict branch profile. Existing sufficient protection
is untouched. Strengthening updates only required status checks and preserves
existing check app bindings and unrelated review/admin/restriction policy.
No run lifecycle transition changes branch protection.

## Version boundary

This is a clean major break. Old run/spec artifacts remain available but cannot
execute or migrate automatically. The v1 source has been removed; it is preserved
at the git tag `archive/v1-engine`.
See [CLI reference](../reference/cli.md) and [release ledger](../proposals/sequential-feature-delivery.md).
