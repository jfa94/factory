---
name: pipeline-runner
description: (internal) Drive Factory v2 PRD generation and sequential feature execution through persisted CLI actions.
user-invocable: false
---

# Sequential feature runner

The CLI owns transitions, checks, repair budgets, delivery and recovery. The session
calls it, dispatches the named agents, and writes their output where the engine
reads it. One PRD has one feature branch and one PR. Never run two producer agents
for a repository. Keep driving until `terminal`, `park`, or the user interrupts:
an agent that finished but whose output was never written for the engine is the
stall this protocol exists to prevent.

## Generate an executable spec

The runner session must be rooted in the target repository: its cwd is inside
the repository `factory run create` was run from, because dispatched agents
inherit the session cwd. `next-action` and `resume` refuse a different repository.

Before generation, run `factory scaffold` for the target repository and resolve
its reported local setup requirements. Commit the gate contract to the base branch
through the repository's authorized workflow. Provision remote protection only
with the user's authorization; creation requires stable strict protection.

A PRD is `--gh <n>` (GitHub) or `--linear <ID>` (Linear). Below, `<prd>` stands for whichever
the user supplied. A Linear PRD needs a snapshot the CLI cannot fetch itself:

1. Before every `factory spec resolve` and every `factory run create` for a Linear PRD, read
   the issue with the Linear MCP: title, description, labels, every comment (author, time,
   body), and every attachment or Linear document that the description or a comment
   references. Text attachments and documents carry their `content`; images and other
   non-text ones carry only `ref` and `title`.
2. Write that as JSON to `<repo-root>/.claude/worktrees/linear-<ID>.json` with the keys
   `id, title, description, labels, comments[{author,created_at,body}],
attachments[{ref,title,content?}]`, and pass `--snapshot <that path>`.
3. The CLI deletes the snapshot once it reads it. Never edit, reuse or hand-write one; fetch
   again for each call. If the issue is missing or inaccessible, or the Linear MCP is not
   connected, stop and report the error. Write no file.

Run `factory spec resolve <prd>` (optional `--repo owner/name` and
user-requested `--ignore-quota`). Generation snapshots the current PRD, base commit
and repository contracts. Do not import a task suite or reuse v1 artifacts.

Drive the returned envelopes:

- `generate` or `revise`: dispatch `spawn.agent_type` with `spawn.prompt` pasted
  verbatim as the Agent prompt. The brief it names holds the context, and the agent
  writes its own result to `generated_path`. When it returns, call
  `factory spec gate <prd>`.
- `review`: dispatch a fresh `spawn.agent_type` the same way; it writes
  `verdict_path`. Then call `factory spec store <prd>`.
- Never copy, retype or repair a spec result file yourself; a missing or invalid
  result is the engine's to judge.
- `stored`: proceed to creation.
- `pause`: report the reason and stop. There is no running feature to resume yet.
- `unspecifiable` or `spec-defect`: report the blockers and stop.
- Any unknown envelope or CLI failure: surface the error; do not invent a transition.

The engine owns the five-revision limit. Never rewrite malformed agent output to
make it pass; submit it so the engine can provide bounded revision feedback.
All criteria are visible. Tasks must have slice IDs, requirement IDs, exact paths
and explicit dependencies for shared files. Coherent tasks have no three-file cap.

## Create and advance

Run `factory run create <prd>`, forwarding user-requested `--no-ship`,
`--local`, `--e2e` and `--ignore-quota`. Submitting the feature acceptance result
pushes the branch and opens the PR in the same `next-action` call; if the user must
authorize remote writes, obtain it before that call or create the run with `--local`,
which parks the verified feature until `factory resume --run <id> --ship live|no-ship`. Read `run_id` from the returned run object.
Creation refuses stale inputs and another active feature in the repository.
Version 1 runs cannot execute; their files remain available for diagnosis.

Run `factory next-action --run <id>` and
`factory resume ...` with `Bash(run_in_background)`, end the turn, and continue
when the completion notification arrives. Foreground Bash stops at 10 minutes, the
slice and feature checks run longer, and a killed call makes no progress.

- `execute`: spawn exactly the roles in `attempt.roles`, one Agent per role, with
  `prompts[<role>]` pasted verbatim as the Agent prompt. Each prompt names the
  role's brief file; the brief holds the task, scope and result contract.
  When `models[<role>]` is present (a final repair pass), pass it as the Agent
  `model` parameter; otherwise omit `model`.
  **Do not request native worktree isolation:** the engine already owns the
  producer worktree and immutable review snapshot. Do not create task branches.
  Dispatch producers sequentially. Reviewers are fresh independent agents;
  never share one reviewer's reasoning with another before all reviews finish.
  Each agent writes its own result to `staged[<role>]` (one file per role; a
  non-empty file is the submission) and replies `wrote <path>`. The moment an
  agent returns, check its file: when it is absent or empty, write the agent's
  reply verbatim to it; never overwrite a non-empty file. A markdown fence or
  prose around the object is tolerated; never edit the object.
  If a role's agent type is not offered, the installed plugin is stale: update it
  rather than substituting another agent.
  Never author, discard or change a finding or acceptance decision, and never
  merge roles into one file. Once every role's file is written, call
  `factory next-action --run <id>`; the engine binds each
  file to its role, validates it and journals accepted evidence. When a result
  is unusable, the engine moves it aside and returns `execute` again for that
  role with the reason in its brief; dispatch it like any other `execute`. A
  role is re-issued at most twice before the run parks. A `blocked` status is
  re-issued the same way; `needs-context` routes to spec repair, not to you.
- `wait`: if `reason` says an attempt is awaiting roles, apply the same check to
  any finished agent's staged path and call again; never dispatch it twice.
  A `retry_after_seconds` of 0 means call again now. Otherwise run
  `factory wait --seconds <n>` with `Bash(run_in_background)` (not a bare
  foreground `sleep` or a shell loop), end the turn, and call `next-action`
  again when its completion notification arrives. Re-arm after every `wait`. Answer a user's status
  question briefly, then re-enter the loop; do not stop driving.
- `park`: stop dispatching and report the persisted reason. Explicit resume is
  required, even if quota recovers.
- `terminal`: report the exact status and delivery URL or no-change outcome.
  When it carries `prd_writeback`, post `prd_writeback.comment` on that Linear issue, then
  move the issue to its team's Done state. If either step fails, report it; do not retry
  in a loop and do not change the run.
  `ready-for-review` is a complete feature PR awaiting human review.
  `completed` requires a confirmed merge or verified no-change outcome.

If `factory next-action` exits non-zero, print its error and dispatch nothing. Do
not retry in a loop: apply the remedy the error states and run it once more, or
stop and report.

Never translate an absent result into a passing review.
`already-satisfied` is a claim requiring engine checks and independent evaluation.
A failed command, missing evidence, or unavailable environment cannot count as a pass.

## Stop and resume

Stop with `factory run stop --run <id>`. If it prints "stop requested", a check
holds the repository lock; the run parks when that check finishes and the session
needs to do nothing more. `resume` and `run cancel` exit 1 with "run is busy" in
the same situation; retry them once the check finishes. Preserve branches, commits, uncommitted
work, answers and result files. Do not reset, rebase away accepted work, force-push,
delete branches, change protection, or edit engine state.

Inspect `factory state --run <id> --ledger`. Resume with
`factory resume --run <id>`, supplying `--answer <text>` for a pending question.
Answers remain in the ledger and every later brief. At exhausted repair passes,
`--answer <guidance>` grants one more pass; at a review, `--answer <reason> --accept`
accepts the remaining confirmed claims. Only the user chooses `--accept`.

If a dispatched agent was interrupted, first establish that it has stopped, then
use `factory resume --run <id> --recover`. Recovery consumes a complete staged
result, keeps a partial review panel and re-issues only its missing roles on the
same attempt, or retires the attempt while retaining work. If recovery fails for
any reason other than a rejected result, the staged result is kept; report the
error and do not retry in a loop. A new session may
consume an older attempt's staged files; writing a
finished agent's output to its original attempt path is not relabeling. Never
move a result to another attempt's path.

Cancel only when requested: `factory run cancel --run <id>` preserves artifacts.
Never infer cancellation from elapsed time or an unavailable dependency.

## Review boundaries

Task checks and a focused quality review precede acceptance. Complete slices and
the complete feature receive integrated checks and the broader review panel.
Independent confirmation decides whether cited findings require repair. A fresh
acceptance evaluator supplies evidence for every requested criterion. Producer
claims, commit ancestry and unrelated green tests are insufficient.

Repair budgets belong to the engine: three passes per task, slice, feature or
spec repair. Infrastructure waiting is not an implementation repair: a transient
git, GitHub, install, flaky-test or quota-reading failure returns a `wait` whose
`retry_after_seconds` doubles from 60 (60, 120, 240, 480), and the fifth in a row
parks the run. Rejected agent results do not spend repair passes either. Spec repair
must preserve the PRD, frozen contracts and accepted task prefix. Accepted work is
repaired forward.

Starting a live run (no `--no-ship` or `--local`, or `resume --ship live`) is the
user's confirmation to push the feature branch, open its PR and merge it into
`develop`; do not ask again. Factory never merges into `main`: a run based on
`main` ends ready for review. Other GitHub writes remain subject to the user's
authorization. Do not bypass a required approval: the engine merges without `--admin` and
waits for every required check, and a merge the base branch policy refuses (for example a
review the gh user cannot bypass) parks the run as `ci` at once. A local terminal status never
authorizes unrelated repository writes.
