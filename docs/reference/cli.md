# Factory v2 CLI

The `factory` binary (`dist/factory.js`) is the deterministic engine. It owns every
state transition and never spawns an agent; the session runner
([pipeline-runner skill](../../skills/pipeline-runner/SKILL.md)) dispatches the
agents it names. Commands print one JSON document on stdout unless noted.
Exit codes are listed in [exit-codes.md](./exit-codes.md).

## Commands

| Command                                                                                                      | Purpose                                                                     |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `factory spec resolve <prd> [--ignore-quota]`                                                                | Fetch the PRD and emit the generate spawn.                                  |
| `factory spec gate <prd>`                                                                                    | Run the deterministic spec gates; emit revise blockers or the review spawn. |
| `factory spec store <prd>`                                                                                   | Adjudicate the review; emit revise or persist the v2 feature spec.          |
| `factory run create <prd> [--no-ship \| --local] [--e2e] [--ignore-quota]`                                   | Create a fresh sequential feature run from the stored spec.                 |
| `factory next-action --run <id>`                                                                             | Consume staged results, advance, or return the outstanding attempt.         |
| `factory run stop --run <id>`                                                                                | Park the run explicitly (`operator`) without discarding work.               |
| `factory resume --run <id> [--answer <text> [--accept]] [--recover] [--ignore-quota] [--ship live\|no-ship]` | Resume a parked run.                                                        |
| `factory run cancel --run <id>`                                                                              | Cancel, retaining artifacts and Git work.                                   |
| `factory state --run <id> [--ledger]`                                                                        | Print run state as JSON, or the Markdown audit ledger.                      |
| `factory state --list`                                                                                       | List readable v2 runs.                                                      |
| `factory debug create --base <ref> [--ignore-quota]`                                                         | Review and repair a clean committed diff; ends ready for review.            |
| `factory scaffold [--provision] [--waive mutation\|coverage] [--force-managed] [--dry-run]`                  | Write the gate contract and managed workflows; check branch protection.     |
| `factory configure [--get <k> \| --set <k=v>... \| --unset <k>...]`                                          | Inspect or edit the global config overlay.                                  |
| `factory statusline`                                                                                         | Statusline writer: caches piped rate limits and shows feature progress.     |
| `factory wait --seconds <n>`                                                                                 | Sleep n seconds (1–3600), then exit 0; the runner's `wait` timer.           |

`<prd>` is exactly one PRD reference:

| Form                              | PRD                                                                                                                                           |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `--gh <n>`                        | GitHub issue `n`, fetched with `gh` (title, body, labels, comments).                                                                          |
| `--linear <ID>`                   | Linear issue `ID` (`TEAM-123`, case-insensitive; stored upper case).                                                                          |
| `--linear <ID> --snapshot <path>` | Required form on `spec resolve` and `run create`: the Linear snapshot the runner wrote under `<repo>/.claude/worktrees/` from the Linear MCP. |

`--snapshot` is refused with `--gh` and on `spec gate` and `spec store`. The CLI
never calls Linear. It reads the snapshot only from under the repository's
`.claude/worktrees/`, requires its `id` to match `<ID>`, a non-empty title, and every
attachment to be referenced by the description or a comment, then deletes it, so
each call needs a fresh snapshot. The retired `--issue` is a usage error naming
`--gh` and `--linear`.

The snapshot is a JSON object with exactly these keys:

| Key           | Type                           |
| ------------- | ------------------------------ |
| `id`          | string, the Linear id          |
| `title`       | string                         |
| `description` | string                         |
| `labels`      | string[]                       |
| `comments`    | `{author, created_at, body}[]` |
| `attachments` | `{ref, title, content?}[]`     |

`spec`, `run create`, `debug create` and `scaffold` accept `--repo <owner/name>`.
It defaults to the `origin` remote; a mismatch with the remote fails.
An http(s) or git:// remote on a host other than github.com or `$GH_HOST` cannot
supply the default: pass `--repo`, or set `GH_HOST` for GitHub Enterprise. An SSH
remote on another host only warns, because it may be an alias for github.com.
`run create` and `debug create` accept `--run-id <id>`; otherwise a UUID is used.

Unknown flags and unknown subcommands fail with a usage error.
A value flag takes the next argument unless it starts with `--`, so `--answer -1`
passes `-1`. A boolean flag accepts `--flag=true` or `--flag=false`; any other value
is a usage error.

## Base branch resolution

`run create`, `debug create`, `spec resolve` and `scaffold` resolve the base branch
the same way (`resolveBaseBranch`, `src/git/base-branch.ts`):

1. `git.baseBranch`, when set. It must exist on `origin`, otherwise the command fails.
2. Otherwise `develop`, if `origin` has it.
3. Otherwise `origin`'s default (HEAD) branch.

The resolved name is recorded on the run and is never written back to config.

## `spec`

`resolve` always generates a new spec; a stored spec for the PRD is replaced
only after the new one passes gate and review.
Generation is bounded by `spec.maxRegenIterations`; exceeding it is a terminal
spec defect (exit 1). Resolve is quota-gated; `--ignore-quota` overrides.
Scratch files live in the target repo under
`.claude/worktrees/spec-build/<repo-key>/<prd-key>/`. Stored specs live under
`<dataDir>/v2/specs/<repo-key>/<spec-id>/`, where `<spec-id>` is
`<prd-key>-<slug>`. `<prd-key>` is the issue number or the Linear id.

### Spec envelopes

`resolve`, `gate` and `store` each print one envelope. The `generate`, `revise`
and `review` kinds carry a `spawn` object:

| Field        | Meaning                                                              |
| ------------ | -------------------------------------------------------------------- |
| `role`       | `spec-generator` (generate, revise) or `spec-reviewer` (review).     |
| `agent_type` | Agent to dispatch.                                                   |
| `model`      | Pinned model.                                                        |
| `effort`     | Pinned effort.                                                       |
| `brief_path` | `<role>.brief.md` in the scratch dir: context JSON and result rules. |
| `prompt`     | Two-line prompt naming the brief; the runner pastes it verbatim.     |

`spawn` carries no context; the brief holds it. Before emitting the envelope
the engine writes the brief and deletes any stale result file. The agent writes
its own JSON result: `generated_path` (`generated.json`) for generate and revise,
`verdict_path` (`verdict.json`) for review. The runner never copies results.

A missing `generated.json` at `gate` yields a `revise` envelope; a missing
`verdict.json` at `store` re-emits `review`; so does one that is not JSON or fails
the verdict schema. Each consumes one iteration of `spec.maxRegenIterations`, the
same counter invalid output and blocked reviews use. A verdict with any non-blank
blocker is a revision, whatever its scores. `resolve` refuses a PRD body over
`spec.prdBodyMaxBytes` with an `unspecifiable` envelope, and likewise a discussion
(comment bodies plus attachment content) larger than `spec.prdBodyMaxBytes`.

PRD extraction preserves wrapped list items and `R1.`-style requirements through
the next item, paragraph or heading. Fenced examples are excluded from extraction.
Requirements are extracted from the description only. The complete PRD remains
visible to generation, review and acceptance; comments and attachments are passed
as a separate discussion field and rendered in briefs under "Discussion (context,
not requirements)".

## `run create`

Requires a stored spec for the PRD. Creation fails when the live PRD (for Linear,
the `--snapshot` just written) differs from the spec snapshot, comments and
attachments included, and when preflight fails (missing gate contract, or
base-branch protection that does not satisfy the required checks). When the base
has moved since review, creation fails if the reviewed base is not an ancestor of
the current one, or if the change touched a task file, a path under a task entry,
or `.factory/gates.json` (the error names them). Otherwise the run starts from a
copy of the spec with the current base commit and repository contracts; the stored
spec is not rewritten. It prints the created run, including `run_id`.

| Flag             | Effect                                                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| (none)           | Ship mode `live`: open the PR and complete only after an observed merge. Base `main`: end `ready-for-review` (never merged). |
| `--no-ship`      | End `ready-for-review` with an open PR.                                                                                      |
| `--local`        | Park as `authorization` after full verification, before any remote write.                                                    |
| `--e2e`          | Add the `e2e-author` stage and Playwright evidence at feature-check.                                                         |
| `--ignore-quota` | Skip quota waits for this run.                                                                                               |

`--no-ship` and `--local` are mutually exclusive. Ship mode and quota policy
persist on the run. One active feature run is allowed per repository.

## `next-action`

Must run from the repository the run was created in, otherwise it fails with a
usage error. When `CLAUDE_CODE_SESSION_ID` (or `CLAUDE_SESSION_ID`) is set, the
session becomes the run's owner. It returns exactly one action; every action
also carries `run_id`:

| `kind`     | Fields                                                      | Meaning                                                                  |
| ---------- | ----------------------------------------------------------- | ------------------------------------------------------------------------ |
| `execute`  | `run_id`, `attempt`, `staged`, `prompts`, optional `models` | Dispatch one agent per role.                                             |
| `wait`     | `reason`, `retry_after_seconds`                             | Call again after the delay (quota, CI, transient failure, live attempt). |
| `park`     | `reason`                                                    | Stop; a human resumes with `factory resume`.                             |
| `terminal` | `status`, `delivery`, optional `prd_writeback`              | `completed`, `ready-for-review` or `cancelled`.                          |

In an `execute` action, `prompts[role]` is a two-line prompt naming the role's
brief file (`<dataDir>/staged-v2/<run>/<attempt>/<role>.brief.md`), and
`staged[role]` is the path the agent writes its JSON result to; it then replies
`wrote <path>`. When the file is absent or blank after the agent returns, the
runner writes the reply there verbatim; it never overwrites a non-empty file. A
blank file counts as missing. The next call consumes every staged file. A result that fails validation is renamed to
`<role>.rejected-<n>.json` and the role is re-issued with the reason. A role is
re-issued at most twice before the run parks; see [state-model.md](./state-model.md#result-validation).

`models[role]`, when present, is the Agent `model` to dispatch that role on
(`opus`). It is set only for the producer of a scope's final repair pass and
mirrors `attempt.models`; when absent, the runner omits `model`.

`prd_writeback` (`{linear_id, comment}`) appears only for a Linear PRD, on the
terminal action of the transition that observed the merge; later calls do not
repeat it. The runner posts `comment` on the Linear issue and moves it to Done. A
GitHub PRD is closed by the engine instead.

The feature PR body reads `Implements #<n>.` or `Implements <ID>.`; the default title
is in [configuration.md](./configuration.md) (`prTitle`).

Submitting the accepted acceptance result pushes and opens the PR in the same call.

## Busy runs

A check runs while `next-action` holds the repository lock. A second process that
cannot take the lock within about 20 seconds does not fail:

- `next-action` returns a 30-second `wait`.
- `resume` and `run cancel` exit 1 with "run is busy; retry when the current check
  finishes" and change nothing.
- `run stop` records a stop request, prints "stop requested; the run parks when the
  current check finishes" and exits 0. The running `next-action` parks the run
  (`operator`) before its next step. Any `resume` discards a pending request.

## `resume`

Must run from the run's repository, like `next-action`.

| Flag                   | Effect                                                                                                                                                                              |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--answer <text>`      | Answer the pending question (a `context` park, a `spec` park from a blocked spec repair, or exhausted repair passes, where it grants one more pass). Required while one is pending. |
| `--accept`             | With `--answer`, at exhausted passes during review confirmation: accept the remaining confirmed claims instead of a pass.                                                           |
| `--recover`            | After the previous agent stopped: consume a complete staged result, redispatch missing panel roles, or retire the attempt. Not needed when every role has a staged result.          |
| `--ignore-quota`       | Turn quota pacing off for this run (audited); how a run parked on unavailable quota readings continues without a statusline.                                                        |
| `--ship live\|no-ship` | Authorize delivery of a `--local` run parked for `authorization`.                                                                                                                   |

A parked run never resumes on its own; elapsed time and recovered quota do not
unpark it.

## `debug create`

Requires a clean working tree and a non-empty committed diff `<base>...HEAD`. It
creates a single TDD-exempt task covering the changed files, uses ship mode
`no-ship`, and never auto-merges.

## `scaffold`

| Flag                         | Effect                                                                                         |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `--provision`                | Create or strengthen strict protection on the base branch (external write).                    |
| `--waive mutation\|coverage` | Record the gate as waived in a new gate contract instead of refusing.                          |
| `--force-managed`            | Re-adopt customized managed files. Never deletes a customized stale workflow.                  |
| `--dry-run`                  | Print planned creates, updates (with diffs), removes and the protection result; write nothing. |

Scaffold renders the PR trigger and the manual mutation checkout from the resolved
base branch. Mutation runs on every PR targeting that branch. Playwright configs
and example tests are seeded only when the target declares `@playwright/test`.
Protection is checked before any write and never downgraded; ruleset-required checks count. Seeds are write-once. The workflow's extra branches and gate env come
from the contract's `branches` and `env`. When a retired install-wide key
(`quality.gateEnv`, `quality.setupCommand`, `quality.securityCommand`,
`quality.mutationScoreTarget`, `git.qualityGateExtraBranches`) is still set and the
contract lacks the matching key, scaffold copies it in and lists the contract under
updated files. See [Scaffold a repo](../guides/scaffold-a-repo.md).

## `configure`

Values parse as JSON when possible, otherwise as a bare string. `--get` cannot be
combined with `--set` or `--unset`. `--set` refuses a key the config schema does
not know, so a typo is not saved; `--unset` accepts any key, so a stale one can be
removed. `--set` also refuses the retired keys that moved to `.factory/gates.json`,
naming the contract key. Keys are listed in [configuration.md](./configuration.md).

## `statusline`

Reads Claude Code's statusline JSON on stdin, writes the usage cache that quota
pacing reads, and displays feature progress. It is not a state-report command.
`factory scaffold` wires it into the repository's `.claude/settings.local.json`
by absolute path; a statusline you already had is chained through
`FACTORY_ORIGINAL_STATUSLINE` and its output shown.
