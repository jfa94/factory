# Run a v2 feature

Prepare the target repository with `/factory:scaffold`. Commit its gate configuration
and ensure the base branch has strict required checks. Provisioning remote branch
protection requires authorization. Run execution does not weaken that protection.

Start from a GitHub or Linear PRD issue:

```text
/factory:run (--gh <number> | --linear <ID>) [--repo owner/name] [--no-ship | --local] [--e2e]
```

For a Linear PRD, connect the Linear MCP in the session first: the runner reads the
issue through it before generating the spec and again before creating the run, and
stops with an error when the MCP is unavailable or the issue cannot be read. Write
the requirements in the issue description; comments and attachments are passed on
as context and never become requirements.

The command generates a fresh spec from the PRD and committed repository contracts.
The bounded generation loop checks requirement coverage, dependency order, shared
file ownership and contiguous slices. It allows five revisions. A failed spec
must be corrected before a feature run starts.

Run from a session whose cwd is the target repository: the run binds to that
repository and dispatched agents inherit the session cwd.

One repository has at most one active run. One run uses one feature branch and
worktree, executes tasks sequentially and opens one PR. Independent reviewers use
detached snapshots. Task checks cover tests, types and lint; slice and feature
boundaries run broader checks and review. Final acceptance covers every PRD
requirement and task criterion.

The runner follows execute, wait, park and terminal envelopes from
`factory next-action`. It never invents a transition. Three repair passes are
available at each execution boundary; waiting does not spend a repair pass.

`--no-ship` ends with the feature PR ready for review. Live execution completes only
after observing the reviewed HEAD merged. Starting a live run is the confirmation to
push, open the PR and merge into `develop`; the runner does not ask again. A run
based on `main` is never merged and ends ready for review. Factory never forces a merge: it
waits until every required check of the base branch has reported and passed (a skipped
check counts as passed), then sends a plain merge with the first method the repository
enables: squash, merge commit, rebase (never `--admin`). If the base branch requires a
review, the gh user must be allowed to merge without one (the pull-request bypass list);
otherwise the merge is refused and the run parks as `ci` at once with the reason. The CI
deadline counts only minutes with no required check running. No-change completion requires independent
acceptance evidence and creates no empty PR. After an observed merge, a GitHub PRD
is closed by the engine; for a Linear PRD the runner comments on the issue and moves
it to Done. `--e2e` adds test authoring and an
executed Playwright suite before final acceptance. Ship and quota policy persist.

Inspect progress with `factory state --run <id> --ledger`. To stop, use
`factory run stop --run <id>`; stopping preserves the branch and all work. Follow
[the recovery guide](resume-a-feature.md) to continue.

See [the CLI reference](../reference/cli.md) and
[the runner protocol](../../skills/pipeline-runner/SKILL.md) for exact arguments
and result contracts. V1 runs and imported specs cannot execute through v2.
