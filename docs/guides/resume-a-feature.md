# Resume a v2 feature

Inspect the persisted reason and attempt before acting:

```sh
factory state --run <id> --ledger
```

Some failures do not need you. A transient git, `gh` or worktree provisioning
failure, an unavailable quota reading, or a test failure that passes when its files rerun, leaves the run `waiting` and is retried with exponential backoff (60, 120, 240,
then 480 seconds, about 15 minutes in total); only the fifth consecutive failure
parks it as `environment`. An invalid agent result is
re-issued to that role with the reason, at most twice; a third rejection parks the
run as `producer`. An agent reporting `blocked` is re-issued the same way; a third
`blocked` parks the run as `environment`. A `needs-context` question is first sent
to spec repair. See [result validation](../reference/state-model.md#result-validation).

For an explicit stop or a resolved environment/CI problem:

```sh
factory resume --run <id>
```

For a pending question (a `context` park, or a `spec` park where spec repair was
blocked), supply a nonempty answer; `resume` refuses without one. Answers remain in
future prompts and the audit ledger:

```sh
factory resume --run <id> --answer "The requested behavior is ..."
```

When a task, slice, feature or spec runs out of repair passes, the run parks with a
question. Answer it with guidance to grant one more, final pass:

```sh
factory resume --run <id> --answer "Fix the parser first; the fixture is correct"
```

If the park happened while review claims were being confirmed, you may instead
accept the remaining confirmed claims and continue past that review:

```sh
factory resume --run <id> --answer "Accepted: the claim is out of scope" --accept
```

A run parked as `environment` because quota readings were unavailable needs a
statusline: run `factory scaffold` in the repository, keep a Claude Code session
open, then resume. To continue without pacing, resume with `--ignore-quota`; it
turns quota pacing off for the run and is audited.

An attempt that produced no result within `run.attemptTimeoutMinutes` (default 90)
parks as `environment`, naming the missing roles. Once that agent has stopped,
recover as below.

If an attempt is still leased, first stop its worker. Then recover explicitly:

```sh
factory resume --run <id> --recover
```

Recovery preserves committed and uncommitted work. It consumes a complete staged
result, re-issues only the missing roles of a partial review panel, or retires the
interrupted attempt. A finished agent's output can still be written verbatim to its
staged path (shown in the ledger) before recovering. Rejected evidence stays on disk
and the rejection reason is audited; the replacement attempt must provide valid
evidence. The next action must still pass all checks and independent review.
Never run two workers for the same attempt.

If `resume` or `run cancel` exits 1 with "run is busy", a check holds the
repository lock; retry when it finishes. `run stop` in the same situation records
a request, and the run parks when the check finishes.

Continue through `/factory:resume --run <id>` or the
[next-action protocol](../../skills/pipeline-runner/SKILL.md). An ordinary Stop
event never resumes an operator park; quota recovery does not override it either.

`factory run cancel --run <id>` retains artifacts and Git work. Terminal runs need
a fresh run. V1 rescue, reconcile, reset, supersede and garbage-collection commands
are retired; v1 artifacts remain available for diagnosis and are not migrated or
deleted by v2.
