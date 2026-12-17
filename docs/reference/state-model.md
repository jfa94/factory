# V2 state model

Engine state lives under the plugin data directory (`$CLAUDE_PLUGIN_DATA`), outside
the target repository. Schemas are in `src/feature/schema.ts`; persistence is in
`src/feature/store.ts`.

## Layout

| Path                                                       | Contents                                                                                                               |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `runs-v2/<run-id>/state.json`                              | The run (schema below). Written atomically; schema-validated on every write.                                           |
| `runs-v2/<run-id>/ledger.md`                               | Readable projection: status, in-flight attempt, checkpoints, answers, audit.                                           |
| `runs-v2/<run-id>/results/<attempt-id>.json`               | Journal of accepted, merged attempt results.                                                                           |
| `staged-v2/<run-id>/<attempt-id>/<role>.brief.md`          | The brief the role's agent reads.                                                                                      |
| `staged-v2/<run-id>/<attempt-id>/<role>.json`              | The agent's raw result, written by the agent (the runner's fallback: its reply). A blank file is not yet a submission. |
| `staged-v2/<run-id>/<attempt-id>/<role>.rejected-<n>.json` | A rejected reply, kept as evidence.                                                                                    |
| `locks-v2/<digest(repo)>`                                  | Per-repository lock serializing all transitions.                                                                       |
| `v2/specs/<repo-key>/<spec-id>/`                           | Durable stored specs (`feature.json`).                                                                                 |

`runs-v2/`, `locks-v2/` and the spec store are engine-owned and write-protected
from agents (see [hooks.md](./hooks.md)). Staged files sit outside `runs-v2/` so
the driver session can write them. A run whose `state.json` is missing, invalid or
of another version cannot be read; `state --list` skips it with a warning.

## Run fields

| Field                                             | Meaning                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `run_id`, `repo`, `root`               | Schema version 2, run id, `owner/name`, repository root.                                                                            |
| `branch`, `worktree`                              | Feature branch `factory/<prd-key>-<id>` and its worktree `.claude/worktrees/feature-<id>`.                                          |
| `base_branch`, `remote`                           | Resolved base branch and remote (`origin`).                                                                                         |
| `ship_mode`                                       | `live`, `no-ship` or `local`.                                                                                                       |
| `debug`, `e2e`, `ignore_quota`                    | Creation flags; `resume --ignore-quota` also sets `ignore_quota`.                                                                   |
| `owner_session`                                   | Claude Code session currently driving the run.                                                                                      |
| `spec`, `spec_digest`                             | Frozen spec snapshot and its digest; a mismatch makes the run unreadable.                                                           |
| `status`, `stop_reason`, `wait_since`             | Lifecycle (below).                                                                                                                  |
| `stage`, `task_index`                             | Current stage and task.                                                                                                             |
| `accepted_sha`, `task_base_sha`, `slice_base_sha` | Last accepted HEAD and the bases of the current task and slice.                                                                     |
| `verified_feature`                                | HEAD and spec digest recorded by final acceptance; delivery must match both.                                                        |
| `attempts`                                        | Repair passes spent per scope (`task:<id>`, `slice:<id>`, `feature`, `spec`).                                                       |
| `in_flight`                                       | The outstanding attempt (below).                                                                                                    |
| `checkpoints`                                     | Accepted tasks with their HEAD.                                                                                                     |
| `question`, `answers`                             | Pending question (spec loop or exhausted repair budget) and recorded answers.                                                       |
| `exhausted`                                       | `{scope, boundary, feedback}` of a repair budget that ran out; cleared by `resume`.                                                 |
| `feedback`                                        | Repair feedback carried into the next producer brief.                                                                               |
| `rejections`                                      | Per-role rejection reasons since the last accepted result.                                                                          |
| `transient_failures`                              | Consecutive transient infrastructure failures.                                                                                      |
| `flaky_head`                                      | HEAD at which a flaky test was last seen; a second flake at the same HEAD is a failure.                                             |
| `final_pass`                                      | The scheduled repair is its scope's last pass; its producer runs on Opus.                                                           |
| `rereview`                                        | `{boundary, base, claims}` for a repair's scoped re-review.                                                                         |
| `claims`, `confirmed_claims`, `after_confirm`     | Review claims awaiting confirmation, confirmed blockers, and the review boundary (also the boundary a scheduled repair returns to). |
| `candidate_satisfied`                             | The current task was reported already satisfied and is being verified.                                                              |
| `repaired_spec`                                   | A spec revision awaiting review.                                                                                                    |
| `delivery`                                        | `pr_number`, `head_sha`, `url`, `outcome` (`merged`, `no-change`, `review`).                                                        |
| `audit`                                           | Append-only events: `at`, `event`, `stage`, `head_sha`, `details`.                                                                  |

`<prd-key>` is the GitHub issue number (`123`) or the Linear id (`COM-123`); stored
spec ids have the form `<prd-key>-<slug>`.

## PRD snapshot

`spec.prd` freezes the PRD the spec was generated from (`PrdSchema`,
`src/spec/schema.ts`). Its digest is compared with the live PRD at `run create`.

| Field                          | Meaning                                                                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `issue_number` \| `linear_id`  | Exactly one: a GitHub issue number, or a Linear id matching `TEAM-123` (upper case).                                                                      |
| `title`, `labels`              | Issue title and label names (Linear labels sorted).                                                                                                       |
| `body`                         | The description, capped at `spec.prdBodyMaxBytes`; the only source of requirements.                                                                       |
| `body_truncated`, `body_bytes` | Whether the description was clipped, and its unclipped UTF-8 size (present only when clipped).                                                            |
| `comments`                     | Optional, both sources: `{author, created_at, body}[]` ordered by `created_at`. Context, not requirements. Omitted when empty.                            |
| `attachments`                  | Optional, Linear only: `{ref, title, content?}[]`, each referenced by the description or a comment; non-text ones carry no `content`. Omitted when empty. |

Optional fields are omitted rather than empty, so a PRD without comments or
attachments has the same digest as before they existed.

## Stages

`prepare`, `tests`, `implement`, `task-check`, `task-review`, `slice-check`,
`slice-review`, `docs`, `e2e-author`, `feature-check`, `feature-review`,
`acceptance`, `confirm`, `spec-repair`, `spec-review`, `deliver`.

## Statuses and stop reasons

| Status             | Terminal | Meaning                                                                                    |
| ------------------ | -------- | ------------------------------------------------------------------------------------------ |
| `running`          | no       | Advancing.                                                                                 |
| `waiting`          | no       | Waiting on quota (never in `deliver`) or a transient failure; `next-action` rechecks.      |
| `awaiting-merge`   | no       | PR open; waiting for required checks and merge.                                            |
| `parked`           | no       | Stopped until `factory resume`.                                                            |
| `ready-for-review` | yes      | No-ship, debug or `main`-based live delivery finished.                                     |
| `completed`        | yes      | Merge observed (GitHub PRD closed, or Linear write-back requested), or verified no-change. |
| `cancelled`        | yes      | Cancelled; branch and work preserved.                                                      |

`stop_reason.kind` is one of `operator`, `quota`, `ci`, `environment`, `producer`,
`spec`, `context`, `authorization`.

## Attempts

An attempt (`in_flight`) records `id`, `stage`, `base_sha`, `head_sha`,
`spec_digest`, `worktree`, `roles`, `issued_at`, and optional `redispatch` and
`models` (a per-role Agent model override, set on a final repair pass).
Producer stages use the feature worktree. Review stages use a detached snapshot at
`.claude/worktrees/review-<run>-<attempt>`, removed after the attempt is accepted
or retired; a failed removal is audited and does not block the run.

While any role's staged file is missing, `next-action` returns `wait` and never
dispatches the attempt twice. Any session may consume a finished attempt; an older
`--driver` flag is accepted and ignored.

An attempt older than `run.attemptTimeoutMinutes` (default 90) with a role still
missing parks the run as `environment`, naming the attempt, the missing roles and
the dispatch time; once the agent has stopped, `resume --recover` continues. No
repair pass is spent. Re-issuing a role (a rejected result, or a partial panel's
`redispatch`) refreshes `issued_at`.

## Agent results

What one agent writes (`AgentResultSchema`):

| Field           | Type                                                                   |
| --------------- | ---------------------------------------------------------------------- |
| `status`        | `done`, `already-satisfied`, `needs-context`, `spec-defect`, `blocked` |
| `message`       | string, optional                                                       |
| `claims`        | reviewers: `{severity, file, line, quote, claim}[]`                    |
| `confirmations` | finding-verifier: `{id, confirmed, evidence}[]`                        |
| `acceptance`    | acceptance-evaluator: `{id, met, evidence}[]`                          |
| `repaired_spec` | spec-generator at `spec-repair`                                        |

Results carry no identity fields; unknown keys are stripped. The role comes from
the staged path, and the store assigns claim ids `<role>.<n>`. A Markdown fence or
prose around the JSON object is tolerated on read.

### Result validation

A staged file is rejected when it is unparseable or schema-invalid, or when the
engine rejects its content (missing `claims`, an invalid citation, incomplete
confirmations or acceptance rows, uncommitted work, an already-satisfied report on
a changed checkpoint). On rejection the file is renamed to
`<role>.rejected-<n>.json`, the reason is appended to `rejections[role]`, and the
role is re-issued on the same attempt with the reason. The third rejection of a
role parks the run as `producer`. Rejections do not spend repair passes and are
cleared when a result is accepted or the run is resumed.

A `blocked` status outside `spec-repair` is treated as a rejection with the reason
`agent reported blocked: <message>`; when it exhausts the role's re-issues the run
parks as `environment` instead of `producer`.

### Status routing

When a review panel merges, the first non-`done` role's status and message become
the attempt's result (`halted_role` names that role) and the other reviewers'
claims are dropped.

| Status          | Stage                                                    | Effect                                                                              |
| --------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `needs-context` | any except `spec-repair`/`spec-review`                   | Spec repair with feedback `<role> needs context: <question>`; spends a `spec` pass. |
| `needs-context` | `spec-repair`, `spec-review`, or `spec` passes all spent | Sets `question`; parks as `context`.                                                |
| `blocked`       | any except `spec-repair`                                 | Re-issued as a rejection (above).                                                   |
| `blocked`       | `spec-repair`                                            | Sets `question` to the message; parks as `spec`.                                    |
| `spec-defect`   | any                                                      | Spec repair.                                                                        |

While `question` is set, `resume` requires `--answer`; the answer is appended to
`answers` and the question is cleared.

When a scope's repair passes run out, the run parks (`producer`, or `spec` for the
spec scope) with `exhausted` and a `question`. `resume --answer <guidance>` grants
one pass: the scope's count drops to two and the recorded repair is scheduled as
its final pass, so another failure parks and asks again. When the park happened
while confirming review claims (stage `confirm`), `resume --answer <reason> --accept`
instead accepts the remaining confirmed claims and continues past that review.
`--accept` is refused anywhere else. Both choices are audited (`repair pass granted`,
`residual claims accepted`). A run parked by rc.15 or earlier has no `exhausted`
record; cancel and rerun it.

If a review snapshot was modified, the attempt is retired and a fresh one with a
new snapshot is issued.

## Repairs and transient failures

Each repair scope has three passes (`REPAIR_PASSES`); spec repair is bounded the
same way and spec generation by `spec.maxRegenIterations`. After a confirmed
review finding, `rereview` limits the next review at that boundary to
`base..HEAD` plus the prior claims; repeated repairs keep the first base.

Scheduling a scope's third pass sets `final_pass`; the producer attempt issued for
it carries `models: {<producer role>: "opus"}` and audits `model escalated`. The
flag clears when that producer's result is recorded.

An accepted spec revision resumes at the first unaccepted task with `claims`,
`confirmed_claims`, `rereview` and `candidate_satisfied` cleared. When the last
accepted task ended its slice, it returns to `slice-check` instead. When the current
task had not been accepted, `task_base_sha` returns to the last accepted
checkpoint (`accepted_sha`), so commits made before the repair are judged with the
restarted task instead of forming its baseline.

Transient failures (git fetch and push, `gh` PR and check calls, worktree
provisioning, unavailable quota readings, and a first flaky test) set `status: waiting`
with an `environment` stop reason and return a wait of `60 * 2^(n-1)` seconds for the
nth consecutive failure (60, 120, 240, 480; about 15 minutes in total). The fifth
consecutive failure parks the run. A clean call resets the count.

An authentication failure (`Authentication failed`, `Permission denied (publickey)`,
`could not read Username`, `HTTP 401`, `gh auth login`, `Repository not found`) or an
install whose lockfile does not match `package.json` (`ERR_PNPM_…LOCKFILE`, or
`npm ci`'s "can only install packages when your package.json and package-lock.json …
are in sync") parks `environment` at once with the remedy; waiting cannot fix
either. `HTTP 403` stays transient, because GitHub uses it for rate limits.

A flaky test is a native Vitest test-gate failure, with executed tests, on an
expected-green tree (any check stage except `tests`, or the `tests` baseline while
HEAD equals `task_base_sha`) whose failing files (Vitest `FAIL  <file>` rows) pass
when rerun alone. The first flake at a HEAD records `flaky_head` and waits with
`flaky tests: <files> failed, then passed on rerun`. A second flake at the same HEAD
is an ordinary failure: it spends a repair pass, with feedback that these tests fail
in the full suite and pass alone (order dependency or shared state). A flake at a
new HEAD waits again, and a passing check clears `flaky_head`. A failure that
repeats on rerun spends a repair pass. Contract-command test gates are not rerun.

At the `tests` stage, a `done` result whose commits since `task_base_sha` are not
all tagged test-only parks the run as `producer` at once: the test-writer cannot
undo an implementation commit, so a repair pass would only spend budget.

## Delivery

At `deliver` the engine pushes, opens or finds the PR, and reads its required checks
(`gh pr checks --required`) on every `next-action`:

| Checks                                                               | Effect                                                                                                   |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Any failed                                                           | CI repair at the feature boundary; feedback names each check, its workflow, link and log command.        |
| Any running, queued or cancelled, none yet, or a required one absent | `awaiting-merge` wait. A running check keeps `wait_since` unset; otherwise it records when idling began. |
| All passed or skipped                                                | Merge with the first method the repository enables (squash, merge commit, rebase); skips are audited.    |

The run parks `ci` when `wait_since` is older than `git.rollupCiWaitMinutes`, or at
once when the base branch policy refuses the merge (the reason quotes the PR's review
decision, merge state and URL). Resume re-checks delivery before anything else.
Unreadable `gh` output is a transient failure.

## Recovery

`resume --recover`, after the previous agent stopped, either consumes a complete
staged result, re-issues only the missing roles of a partial panel on the same
attempt (`redispatch`), or retires the attempt. An invalid durable result is
retired with its reason added to `feedback`. Git work is never reset.

See [architecture](../architecture/overview.md) and [CLI](cli.md). The v1 state
model is preserved at the git tag `archive/v1-engine`
(`git show archive/v1-engine:docs/reference/state-model.md`).
