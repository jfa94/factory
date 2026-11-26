# Design Decisions: v1 archive

The v1 execution engine was deleted in v2; its source is preserved at the git tag
`archive/v1-engine`. The decisions below describe only that machinery. They were
moved here verbatim, in number order, from [the decision record](decisions.md), which
keeps each heading.

## Decision 14: CI Integration and Conflict Handling

**Choice:** `pipeline-wait-pr` polls both PR merge status AND CI checks. On CI failure, attempt up to 2 automated fixes. On merge conflicts, attempt one rebase.

**CI failure retry limit (2):**

CI failures from pipeline output should be rare (automated gates run first). Two attempts handle transient issues. Beyond that, human judgment is needed.

**Rebase-once strategy:**

One rebase resolves most simple conflicts. If it still fails, the conflict is likely semantic and requires human review.

---

## Decision 16: Asymmetric Auto-Merge Strategy

**Choice:** Task PRs (→ staging) auto-merge with `--squash`. The final run-rollup PR (staging → develop) auto-merges with `--merge` (true merge commit).

**Why:**

- Squashing the rollup PR severs staging↔develop ancestry. Next run's `staging-init` cannot FF-reconcile, replays already-shipped work, or aborts on conflict.
- A merge commit on develop keeps staging tip as an ancestor of develop tip. `staging-init` fast-forwards in one step.
- Per-task squash on staging is still desired: collapses the test-writer + implementer commit pair into one logical commit on the integration branch.

**Workflow gate:** `templates/.github/workflows/quality-gate.yml` checks `github.base_ref` to pick the strategy. Repo settings must permit merge commits on `develop`.

**`--delete-branch` on develop-target merges:**

The workflow uses `gh pr merge --merge --auto --delete-branch` for staging-to-develop rollup PRs. This deletes the `staging` branch after the PR merges. This is safe because:

- `bin/pipeline-branch staging-init` checks whether `origin/staging` exists (line 41) and recreates it from `origin/develop` (or the configured base branch) when missing (lines 85-106).
- The concern in this section is about merge _strategy_ preserving history within develop, not about the `staging` ref persisting between runs.

**Migration:** Already-scaffolded repos retain the old single-squash workflow. To pick up both this fix and the Node 24 action-runtime upgrade: delete `.github/workflows/quality-gate.yml` and re-run `pipeline-scaffold`, or patch the file manually to match the new template (asymmetric auto-merge + `checkout@v6`, `setup-node@v6`, `pnpm/action-setup@v6`, `cache@v5`).

---

## Decision 33: Per-Run Staging Branch (Replaces the Single Shared Staging Branch)

**Status:** Implemented (2026-06-18). Supersedes the single-shared-`staging` model assumed by Decisions 12 and 32. `runStagingBranch(runId)` (`src/git/run-staging.ts`) is the single branch-name source; `run create` cuts + protects `staging-<run-id>` from `develop`; ship/handlers/serializer/rollup/finalize target it; scaffold now protects `develop` instead of a shared `staging`; finalize forward-reconciles `develop` into the run branch before rollup.

**Choice:** Each run integrates its tasks on its own private branch `staging-<run-id>`, cut from the current tip of develop at `run create`, instead of all runs sharing one long-lived `staging` branch. Task PRs target the run's own `staging-<run-id>`; that work is invisible to develop and to every other run until the run completes.

**Why:**

- **Confinement makes recovery non-destructive.** An unfinished run's work lives only on its private branch, so superseding, resuming, or rescuing it never touches develop and never reaches for a force-push (forbidden by construction — `GitClient` exposes no force method, `src/git/git-client.ts`).
- **It removes the cross-PRD contamination hazard** of the shared branch: two concurrent runs no longer pile onto one integration line, so cleaning up one never disturbs another.
- **"Start from scratch" becomes literally true and safe:** a fresh run gets a clean branch from current develop; the abandoned attempt is just a branch nobody continues.

**Mechanics:**

- Cut `staging-<run-id>` from current `origin/develop` at `run create`, so staging starts up-to-date with develop.
- Before the completion rollup merges to develop, reconcile forward if develop advanced in the meantime — integrate develop into the run branch (forward-only; never rebase-publish or force-push). The exact sequence (fast-forward vs merge-develop-in to satisfy a "branches up to date" requirement) is an implementation detail, but it is always forward-only and bounded to once per run, at completion.
- `superseded` deletes its `staging-<run-id>` immediately (auto-closing its open task PRs). `failed` KEEPS its branch so rescue can reopen and resume the work already banked on it. Branches orphaned by a fresh start (rather than supersede) are cleaned up manually.

**Amendment (2026-06-19) — flat `-` delimiter, not `/`.** The per-run branch is `staging-<run-id>`, not `staging/<run-id>`. Git stores refs as files (`refs/heads/…`), so a slashed `staging/<run-id>` requires `staging` to be a _directory_ — which collides with a target repo's long-lived `refs/heads/staging` release branch (the common `develop → staging → main` flow). That collision is config-unfixable (the prefix is hardcoded) and blocks every `run create` in such a repo. A flat `staging-<run-id>` shares no path segment with `refs/heads/staging`, so the two coexist regardless of the target repo's branch layout. `runStagingBranch(runId)` (`src/git/run-staging.ts`) builds the name construct-only — nothing parses it — so no callers changed. Runs created before this change live on the old slashed name; they are ephemeral, so supersede/restart rather than migrate.

**Amendment (2026-06-19) — pin the branch name in `RunState`, don't recompute it.** The branch name is now **pinned once at `run create`** into `RunState.staging_branch` (`src/core/state/schema.ts`) and read everywhere through a new pure resolver `resolveStagingBranch(runId, pinned?)` (`src/git/run-staging.ts`): it returns the pinned name when present, else falls back to `runStagingBranch(runId)`. `run create` computes the name once and threads it through `state.create({…, staging_branch})`; every read site — preflight base, the verify gate `baseRef`, ship's PR base + `MergeSerializer` staging (`src/orchestrator/handlers.ts`, `src/orchestrator/ship.ts`), the spawn envelope's `base_ref` (`src/orchestrator/orchestrator.ts`), the holdout validator baseRef (`src/orchestrator/record.ts`), and the finalize rollup + branch GC (`src/orchestrator/finalize.ts`) — resolves through it. _Why:_ recomputing the name on every read silently desyncs the gate base ref / worktree fork point from the branch already pushed to origin if the naming scheme changes mid-run (as the flat-delimiter amendment above just did) or the repo branch layout shifts. A pinned identity is the run's git provenance — an immutable fact about what was created, not a recomputed verdict — so storing it does **not** violate derive-don't-store, which governs only re-derivable quality verdicts (gate pass/fail, the merge gate). The resolver keeps a pure `(string, string?) => string` signature with no `RunState` import, so the git layer stays independent of `core/state`. Legacy runs created before the field fall back to the recomputed name, so nothing breaks.

**Trade-off:** Per-run branches diverge from develop over their lifetime, so a run that completes after another has merged to develop must reconcile forward before its rollup — integration work the single forward-only shared branch did not need. Accepted: the reconciliation is forward-only and bounded, and it buys the confinement that makes the whole recovery model safe.

**Relationship:** Keystone for Decisions 34 and 35; replaces the shared-`staging` assumption in Decision 12's worktree-base invariant and Decision 32's per-task merge-into-staging; preserves the no-force-push global rule.

---

## Decision 36: A Failed Run Comments the PRD Issue; Per-Task Failure Issues Are Retired

**Status:** Implemented (2026-06-22). Removes the per-failed-task GitHub-issue surface (`fileFailureIssues` + the gh-client `issueCreate`/`issueList` methods and their types) from `finalize`. On a `failed` run, finalize now posts ONE comment on the originating PRD issue listing every failed task; the PRD stays open.

**Choice:** GitHub issues represent **PRDs**, not run-internal task outcomes. A `failed` run's fails are surfaced as a single comment on the PRD issue (`commentFailuresOnPrd`, `src/orchestrator/finalize.ts`, step 5) carrying fails-only content — for each failed task: id, title, `failure_class`, `failure_reason`, and its full (all-unmet) acceptance criteria. The renderer (`renderFailureComment`, `src/scoring/partial-report.ts`) leads the body with a hidden marker `<!-- factory:run-failed:<run-id> -->`; finalize scans existing PRD comments (new `GhClient.listIssueComments`) for that marker and skips if present, so a resumed finalize (a crash before the terminal flip) never double-posts.

**Why:**

- **Issues = PRDs.** A previous run filed several `[factory] … failed` issues, polluting the issue namespace with run-internal state. Per-task status is **already** authoritative locally — `RunState.tasks[id].status` (`done`/`failed` + `failure_class` + `failure_reason`) plus the durable `report.md`. The fix replaces a redundant, namespace-polluting GitHub surface, not local tracking (which was never missing).
- **Symmetric with the success path.** A `completed` run already comments + closes the PRD (Decision 34); a `failed` run now comments + leaves it open. One PRD-comment surface for both outcomes, keyed off the same `report.issue_number`.
- **One comment, not N issues.** A run that fails K tasks produces ONE consolidated comment, not K issues a human must triage and close. A later successful re-run simply adds its own comment and closes the PRD — no stale open issues to reap.

**Trade-off:** Loses the per-task issue as an independently-assignable/closable work item. Accepted: the PRD is the unit of work in this model, the local run state is the authoritative per-task ledger, and the fails-only comment gives a human everything needed to decide rescue/resume/abandon without a parallel issue namespace to maintain. CLI consequence: the `finalized` envelope emits `failure_comment_posted: boolean` in place of `issues_filed: number`.

**Relationship:** Refines Decision 34's failure path (which left the PRD open but said nothing about how fails were surfaced) and Decision 22's "loud, classified fail" (the comment IS the loud handback). Reuses the same `FailureLine[]` the partial report already derives.

---

## Decision 38 — Defective-RED-Test Recovery: the Implementer Reports It, the Test-Writer Regenerates It

A workflow run dead-ended on a DB-migration task that had **no executable RED test**:
the test-writer, unable to assert behavior against a SQL migration with no RED-time
runner, fell back to a **source-presence pin** — `toContain("<impl literal>")` over
the migration file — which locked the _first_ implementation guess in as "the
contract." When reviewers later found that guess wrong, the immutable test (the
implementer may never edit a test, Iron Law) made it unfixable. The implementer's
only exit was `BLOCKED — escalate`, which classifies as a **terminal `spec-defect`**
(Decision 25, Rule 1) — and stateless rescue
regenerated the same pin. There was no path for a wrong _test_ (as opposed to a wrong
_spec_) to self-heal.

**Choice:** add a recoverable producer outcome, `test-defective`, that resumes the
task **at the `tests` phase** so the **test-writer** regenerates the RED test — the
implementer never touches it.

- **Signal.** The implementer raises `STATUS: BLOCKED — escalate: test requires
revision <reason>`. `parseProducerStatus` (`src/producer/agents.ts`) promotes a
  `BLOCKED — escalate` line to the `test-defective` outcome **only** when it carries
  the _contiguous_ uppercased substring `TEST REQUIRES REVISION`; otherwise the line
  stays `blocked-escalate` (terminal spec-defect). Contiguity is deliberate — a
  genuine spec contradiction that merely mentions "the criterion the test verifies"
  must stay terminal.
- **Classification.** `test-defective` classifies as `{action:"retry"}` →
  `capability` (`src/producer/classify.ts`), **not** the terminal `spec-defect` that
  `blocked-escalate` maps to. `classify.ts` stays phase-agnostic.
- **Routing.** `applyProducerOutcome` (`src/orchestrator/transitions.ts`) accepts the
  outcome only from the `exec` phase (only the implementer may raise it), persists the
  defect reason on the transient task field `test_revision_feedback`, then
  `escalateOrFail(..., "tests")` — resuming at `tests`, not the implementer's own
  `exec` phase. A `test-defective` from a non-exec role (the parser is role-blind) is
  reclassified as a producer **error** and escalated/capped rather than thrown, so it
  never escapes `next-action`'s catch.
- **Feedback.** The `tests` handler (`src/orchestrator/handlers.ts`) injects a
  specific revision note into the regenerating test-writer's `priorFailures` whenever
  `test_revision_feedback` is set — **gated on the field, not the rung dial**, so it
  reaches the test-writer even at rung 1 (where the generic prior-failure note is
  still off). The field is cleared once the test-writer returns `done`, and
  `resetTaskRow` clears it on rescue.
- **Bounding.** The recovery shares the single `escalation_rung` budget (Decision 25,
  Rule 3); a persistent re-pin climbs to `ESCALATION_CAP` then fails
  `capability-budget` — a clean dead-end, never an infinite test↔impl loop.

**Prevention (markdown surface).** `agents/test-writer.md` now forbids source-presence
pins outright (Iron Law 6) and steers a non-executable artifact (e.g. a SQL migration
with no RED-time runner) to a behavior probe or a `STATUS: NEEDS_CONTEXT` defer —
`tdd_exempt` / `.quality.redTestCommand` remain the sanctioned escapes for exotic or
deferred runners, never a text pin. `agents/implementer.md` promotes `test requires
revision` into its sanctioned Final-status menu as the recoverable signal, distinct
from the terminal `BLOCKED — escalate`.

**Trade-off:** one more outcome on the closed producer union and one more transient
task field — the cost of converting a class of dead-ends (wrong test, not wrong spec)
into a self-healing path instead of a loud fail. See
producer-ladder.md.

---

## Decision 41 — Runtime Circuit-Breaker: Idle Never Counts, and a Runtime Trip Suspends

> **Superseded (2026-07-03, [Decision 42](decisions.md#decision-42--one-runner-workflow-mode-deleted-runquota-presence-is-the-suspend-discriminant)).** The runtime arm and the whole idle-crediting apparatus (`paused_minutes`, `idleGapCredit`, `ACTIVE_GAP_CAP_MINUTES`, `maxRuntimeMinutes`, scope `"runtime-budget"`) were deleted with workflow mode; the circuit breaker is **failures-only**. Kept for history.

**Date:** 2026-07-03

**Context:** The workflow-mode runtime circuit breaker (`src/orchestrator/circuit-breaker.ts`)
trips on effective runtime `(wall − paused) >= maxRuntimeMinutes` (default 480). Its
`paused` term relied on `paused_minutes` being banked at scattered sites — resume and
rescue-reopen — which only fire when someone drives the loop. A workflow run that a human
simply walked away from for three days accrued **zero** paused credit: the pause was
counted as runtime, tripped the breaker (`max runtime reached (4211min >= 480min)`), and
the trip's HARD-abort behavior cascade-failed 28 otherwise-healthy tasks. Two defects
compounded: idle time was mis-credited, and even a correct runtime trip was treated as a
pathology rather than a recoverable budget stop.

**Decision:**

- **`StateManager.update()` is the SOLE writer of `paused_minutes`** (`src/core/state/manager.ts`).
  Every state write banks `max(0, gap_since_last_write − ACTIVE_GAP_CAP_MINUTES)` as idle,
  where the cap is 60 minutes (exported `ACTIVE_GAP_CAP_MINUTES` + pure `idleGapCredit()`).
  A legitimate workflow step (spawn write → agent stage → results write) stays under the
  cap; a human pause writes nothing for hours-to-days, so its whole gap-minus-cap is banked
  the moment the next write lands. **Counted runtime is therefore Σ min(gap, 60)** —
  activity time, not wall-clock. The two old scattered crediting sites (rescue-reopen in
  `src/rescue/apply.ts`, resume in `src/cli/subcommands/run.ts`) were **deleted** — one
  writer, no double-count.
- **Read-side pending-gap term.** `nextTask` evaluates the breaker _before_ any post-pause
  write lands, so the breaker gate (`src/orchestrator/circuit-breaker-gate.ts`) adds the
  same `idleGapCredit(run.updated_at, now)` for the still-pending gap since the last write.
  The persisted credit plus this read-side term give an exact idle deduction at evaluation
  time.
- **Arm-tagged verdicts with different severities.** `CircuitBreakerResult`'s tripped
  variant now carries `arm: "runtime" | "failures" | "fail-closed"`. `nextTask`
  (`src/orchestrator/next.ts`) maps severity:
    - **`runtime`** → the run is **suspended** (not failed) and returns a `kind:"pause"`
      envelope with the new scope `"runtime-budget"`; the reason tells the operator to raise
      `maxRuntimeMinutes` in `config.json` and resume. Resuming without raising the cap simply
      re-suspends here. This preserves the 28 healthy tasks the old cascade-fail destroyed.
    - **`failures` / `fail-closed`** → unchanged HARD abort: every remaining non-terminal task
      is failed `capability-budget` (loud, classified) and the run falls through to
      all-terminal → finalize → `failed`, reusing the Decision-34 wedge-fail path.
- **Resume clears unconditionally in workflow mode.** A `runtime-budget` suspend is
  non-quota by construction — workflow mode never quota-pauses (Decision 24) — so
  `planResume` (`src/quota/resume.ts`) force-clears the checkpoint without consulting the
  usage pacer, exactly like `--ignore-quota`.

**Consequences:** A parked workflow run no longer self-destructs: idle is excluded from the
runtime ceiling by construction (single-writer + read-side term), and a genuine runtime
exhaustion is a resumable budget stop the operator clears by raising the cap, not a
28-task cascade failure. Following derive-don't-store, no breaker counter is persisted —
`paused_minutes` is the only new durable field and it is written in exactly one place.

---

## Decision 48 — `factory recover` + Bounded Auto-Rescue (Self-Heal)

**Date:** 2026-07-04

**Context:** Redesign session S10. Repairing a stalled run demanded the operator
know WHICH of three verbs applied (`resume` for parks, `rescue` for stuck/failed
tasks, neither for dead-ends) — triage knowledge the engine already has. And a
transient failure (a flaky environment) that failed a run stayed failed until a
human typed the rescue incantation, even when the engine knew the reset was safe.

**Decision:**

- **`factory recover` — ONE self-routing repair verb.** Pure ROUTING over the
  existing seams (`scanRun`, `assessWork`, `applyRescue`, `applyResume`) — zero
  new pipeline logic. Routes in order: no run → `{kind:"nothing"}`;
  completed/superseded → nothing (+ `--recheck-rollup` hint when a rollup is
  armed); paused/suspended + clean scan → resume, the envelope naming the
  DERIVED awaiting cause (`quota|e2e|traceability|docs|spec-approval` via pure
  `deriveAwaiting` — never a stored reason field); resettable work → rescue
  apply + clear any surviving park, with `reconcile:true` when the git probe
  flags drift (recorded branch gone / staging base unresolvable — the COMMAND
  doc then spawns rescue-reconciler; the CLI never spawns agents); dead-ends/e2e
  only → `{kind:"page"}` with exact `rescue apply` hint commands. Every envelope
  is EXIT.OK — a page is a routed outcome, not a CLI failure. `--dry-run` emits
  scan + route, writing nothing; `factory rescue scan` is now an alias of it.
  `resume`/`rescue` stay registered as the flag-rich escape hatches.
- **`--auto` — ONE bounded self-heal cycle per run.** Fired by the runner ONCE
  after a failed finalize. The auto-safe set is `effectiveAutoResets`:
  `scan.resettable` (stuck ∪ recoverable) filtered to tasks ACTIONABLE
  POST-RESET — simulate all candidates `pending`, keep a task iff no task in its
  transitive `depends_on` closure remains failed/missing. A candidate downstream
  of a dead-end is excluded (its reset would just re-cascade and re-finalize — a
  pure quota burn). Dead-ends, e2e verdicts, and rollup rechecks are NEVER auto
  (each needs a human assertion the cause is fixed). Targets + gating are
  computed INSIDE the locked `applyRescue` mutator; `auto` is mutually exclusive
  with every manual option (LOUD error).
- **`self_heal` stored-event exception.** `{attempts, last_at}` on RunState —
  a sanctioned exception to derive-don't-store (precedent: the retired
  `paused_minutes`): "how many self-heal cycles already ran" is history no
  state/git re-derivation can recover. `--auto` requires `attempts === 0`,
  bounding the loop to ONE cycle; a blocked auto never spends the cycle.
  ([Decision 60](#decision-60--autonomous-forward-only-adoption-write-side) later
  raises this bound to three cycles — `attempts < SELF_HEAL_MAX_ATTEMPTS` — once
  forward-only adoption removes the merged-work-loss hazard.)
- **Loud page.** A blocked `--auto` posts ONE comment on the originating PRD
  (deduped via `selfHealCommentMarker`, same contract as the failure comment) —
  the runner is unattended, stdout reaches nobody. The finalize failure comment
  gains a "self-heal runs next" line iff eligible (attempts=0 ∧ non-empty
  effective set), so the PRD reader knows whether to wait or triage.

**Consequences:** `factory recover` is the only verb an operator needs to
remember; transient failures clear themselves exactly once with no human in the
loop; and a run can never ping-pong between finalize and self-heal — the
attempts ledger caps the cycle at one, after which a human is paged with exact
repair commands.

---

## Decision 54 — Review-Remediation Sweep: Honest Failure Classes and Non-Masking Recovery

**Date:** 2026-07-07

**Context:** A comprehensive-review pass surfaced a cluster of correctness
defects where a failure was **misclassified** (poisoning a downstream signal) or a
cleanup path **masked** the original fault. None is a new capability — each restores
an invariant an existing decision already assumed.

**Decision (the coherent fixes):**

1. **The circuit-breaker trip sweep fails `blocked-environmental`, not
   `capability-budget`** (`src/orchestrator/next.ts`). When the breaker (Decisions
   34/45) trips, it sweeps every remaining non-terminal task. Those tasks are
   **consequences** of the trip, not independent capability failures — so they now
   carry the breaker-**excluded** class (like the wedge cascade), matching the
   breaker's own derive-don't-store signal (`circuit-breaker-gate.ts` counts only
   genuine `capability-budget` fails). A `capability-budget` sweep counted its own
   output: a partial `rescue apply --task <genuine-failures>` reopen would re-trip on
   the leftover swept rows before any agent ran. The class also makes swept tasks
   rescue-**recoverable** (they never ran).

2. **Block-mode cross-vendor absence is a terminal `blocked-environmental` fail, not
   a burned escalation ladder** (`src/orchestrator/handlers.ts`,
   `src/orchestrator/record.ts`). With `review.requireCrossVendor=block` and codex
   absent, the merge gate can never pass — and the vendor probe is **process-sticky**,
   so no producer re-run can repair a missing binary. Both the verify-reporter and the
   record path now short-circuit to a terminal failure instead of climbing all four
   escalation rungs to `capability-budget`. Recovery: `rescue apply` reset → `factory
resume` in a **fresh process** re-probes codex.

3. **Finalize's forward-reconcile conflict persists a durable marker and stays
   recoverable** (`src/orchestrator/finalize.ts`). Step 6 now uses `tryMergeNoForce`
   (abort-clean — never leave the tree mid-merge); on conflict it writes `run.rollup
{merged:false, reason}` (with `number` **absent**, distinguishing it from an
   armed-but-not-landed rollup PR — `RollupMarker.number` is now optional in
   `schema.ts`) and throws with resolution instructions. The run stays **non-terminal**;
   `rescue scan` flags it (`rollup_pending`) and the summary branches on run status —
   terminal → `--recheck-rollup`, non-terminal → resolve-conflict-then-`resume`. This
   extends Decision 33's forward-reconcile without a silent data-loss window.

4. **Cleanup and detection stop masking real errors.** `gh deleteRemoteBranch`
   (`src/git/gh-client.ts`) tightened its tolerated-stderr regex to `/Reference does
not exist|Not Found|HTTP 404/i` — a **refused 422** (ruleset-protected ref) now
   throws instead of masquerading as already-gone. A shared `removeWorktreeBestEffort`
   (`src/git/worktree.ts`) replaces ten ad-hoc teardowns: it never throws (cleanup
   paths must not mask the original failure) but **warns** on a nonzero exit with the
   path still on disk (never silently leaks). `readCurrentForCwd` (`src/cli/current.ts`)
   narrowed its catch to `UsageError → null`; a broken git env now **rethrows** rather
   than reporting "no current run".

**Also in this sweep (non-behavioral):** a single composition site for the
deterministic-gate context + holdout evidence (`src/orchestrator/gate-context.ts`,
shared by the verify reporter and `applyRecordReviews`); `resyncShipRetry` extracted
from `nextAction`; `--ignore-quota` documented in `factory resume` help; and the
Decision 53 amendment above (no package.json-script tier in the CI render).

---

## Decision 57 — Runs Are Born Whole (Atomic Seeding + Stale-Run Sweep)

**Date:** 2026-07-07

**Context:** `factory run create` (2026-07-07 incident, PRD jfa94/outsidey#288)
crashed between its two state writes: `create()` wrote a valid `running` run
with `tasks: {}`, then the follow-up `update()` seeding tasks never ran because
`pointCurrentAt` had already thrown — the per-repo `current` pointer still named
a schema-v2 run and the clobber guard's read is loud on unparseable state. The
half-created run looked completable: `next-task`'s `every()` was vacuously true
on zero tasks (silent finalize routing), `rescue scan` reported it healthy
(`needs_rescue: false, total: 0`), and the v2 wreckage itself was invisible to
`rescue gc` (which only sees `listRuns()`' parsed output).

**Decision:** Five folds. (a) **Atomic seeding** — `StateManager.create()`
accepts `tasks` + `human_touches` (an omitted touch `at` is stamped with the
birth timestamp, so `at === started_at` holds exactly); `createRunFromManifest`
passes the seeded map in the create payload and the follow-up `update()` is
deleted — one write births a complete run. (b) **Pointer-liveness tolerance** —
in `pointCurrentAt` only, an unparseable pointer target is _stale_ (warn +
repoint), mirroring `listRuns`' tolerate-loudly precedent; every targeted read
keeps its loud contract. (c) **Empty-set guard** — `next-task` on a `running`
run with zero tasks throws a `UsageError` naming it half-created (the third and
last `every`-on-empty site, after `deriveAllGatesVerdict` and `decideFinalize`).
(d) `rescue scan` reports `empty_task_map`, folded into `needs_rescue`. (e)
`rescue gc` sweeps unparseable run dirs: `StateManager.listStaleRunDirs()`
(schema-v≠3 / corrupt-json, best-effort branch+repo extraction) feeds a `stale`
section in the gc report; `--apply --run <id>` routes stale ids to
`gcApplyStale` — protection→branch teardown when extractable, then
`deleteRun()` (dir + any `current` pointer naming it).

**Consequences:** A run either exists whole (tasks + launch touch) or not at
all; an empty run can never pass anything. The incident is a regression test
(`lifecycle.test.ts`), create is provably single-write, and the v2 wreckage
class that caused B1 is now visible and sweepable. Deliberately skipped: a
parse-level "running ⇒ tasks non-empty" schema invariant — it would brick
_reading_ (thus cancelling) existing wreckage.

---

## Decision 60 — Autonomous Forward-Only Adoption (Write Side)

**Date:** 2026-07-08

**Context:** [Decision 59](decisions.md#decision-59--the-engine-sees-github-truth-read-only-reconcile)
gave the engine EYES on GitHub truth but no HANDS: every repair — recording a merged-but-lost
PR as `done`, re-pushing a branch the remote dropped, reopening a run whose rollup landed under
an armed `merged:false` marker — still needed a human or the `rescue-reconciler` agent. Worse,
one of those drifts was actively **dangerous**: a task whose PR is MERGED on GitHub but whose
state still reads `executing`/`reviewing`/`shipping`/`failed` classifies as `resettable`, so a
default `rescue apply`/`auto` would reset it to `pending` and **clobber already-merged work**.
The July 2026 design review called for the engine
to close the loop itself: forward-only, autonomous, no agent round-trip.

**Decision (five parts):**

1. **An adoption module** (`src/rescue/adopt.ts`): `planAdoption(run, report)` is **pure** over
   a Decision-59 `ReconcileReport` — it names only forward-only, non-destructive repairs
   (`merged-unrecorded` → `done`; `stale-pr-number` → rebind or clear `pr_number`;
   `branch-missing` → re-push a branch that still exists locally; `rollup-landed` **or** every
   task now `done` → reopen the completed run). `adoptRun`/`adoptFromReport` execute the plan
   under the state lock, **re-verifying each write on the locked snapshot** (a raced-away
   condition just leaves the field untouched — forward-only, finalize recomputes either way).
   Re-pushes run OUTSIDE the lock via a plain `git push` — **never** `--force`; a branch gone
   locally is skipped and `surfaced` for a human, not reconstructed.

2. **The hazard is closed at the source.** Adoption runs BEFORE any reset path can fire:
   `rescue apply`/`auto` adopt first, so a merged-unrecorded task is recorded `done` and is no
   longer `resettable` by the time reset logic runs. A merged PR can never again be reset to
   `pending`.

3. **Adoptions are FREE.** They never spend the `self_heal.attempts` budget and never append a
   `human_touch` — recording truth the engine can prove from GitHub is not a recovery attempt
   and not human intervention. Only genuine resets/re-attempts spend the budget.

4. **Three auto-invocation sites**, each with its own gh-outage policy:
    - **`rescue apply` / `rescue auto`** — adopt, then reset the (now smaller) resettable set.
    - **`next-task`** — when the ready result carries a **stale `shipping`** task (a crashed ship
      retains its `verify`-phase `spawn_in_flight`, so it can go stale), probe gh and adopt
      before handing the runner a spurious "work" verdict. Non-shipping stale tasks never trigger
      a probe (no gh cost on the hot path).
    - **`reconcile --adopt`** — apply the forward-only repairs against the SAME report the read
      pass produced (no second probe).
      Every site **degrades** on a gh outage: adoption returns `{ok:false, error}` and the caller
      proceeds (resume still resumes, next-task still reports) — adoption is additive, never a gate.
      `reconcile --adopt` alone stays loud (its whole job is GitHub).

5. **The self-heal bound rises to `< 3`** (`SELF_HEAL_MAX_ATTEMPTS = 3`, flat count). With
   merged-work loss removed, the runner can retry a recoverable failure up to three cycles
   before paging a human, instead of once. Both gates read the one constant:
   `finalize` stays eligible while `attempts < 3`; `rescue apply`'s `auto` refuses at `>= 3`.

**Consequences:** The `rescue-reconciler` agent is **demoted** to LOCAL-git residue only —
a run branch behind its base needing a forward-merge (conflict → blocked), a branch gone BOTH
locally and remotely, orphan worktrees, an unresolvable staging base. PR↔state agreement and
re-pushing a still-local branch are now engine adoption, so the agent is spawned only when a
post-apply scan still reports `reconcile: true`. `reconcile` is now a **reporter + writer**
(read-only without `--adopt`). Adoption telemetry emits one `adoption` metric event per action;
self-heal cycles emit `self_heal`. The write surface stays deliberately forward-only: nothing
here resets, force-pushes, closes a PR, or deletes a branch — those remain consent-gated
(`/factory:resume`) or agent-surfaced.

---

## Decision 66 — Hung-Spawn Hard Wall Clock + Bounded Re-Drive Budget

**Date:** 2026-07-10

**Context:** The stall TTL (S1) is advisory: `next-task` flags an aged in-flight spawn in
`work.stale`, and the runner liveness-checks it — if ANY tracked agent still runs, it is
left alone, forever (the false-positive guard; deliberately, because the only re-drive
mechanism resets the task worktree and would destroy a live agent's work). A **hung-but-alive
agent is therefore never reaped**, and the failure compounds structurally: the hung task keeps
the run permanently non-terminal, so it never reaches finalize — which is the only gate that
fires `rescue auto` (Decision 48/60) — locking out every escalation mechanism the system has.
Re-drives also incremented no counter, so even the dead-spawn kill→respawn loop was unbounded.
Stalls are the #1 operational pain (the July 2026 design review).

**Decision:** Two disjoint age bands on the `work` envelope, both engine-computed:

- `stale` — the ADVISORY band, `stallTtlMinutes < age ≤ hungSpawnMinutes` (defaults 15/120;
  the TTL default also dropped 20 → 15 to tighten heartbeat-driven recovery). Runner behavior
  unchanged: liveness-check first, touch only all-dead spawns.
- `hung` — the HARD band, `age > hungSpawnMinutes`. The runner TaskStops the spawn's agents
  **even if alive** (past the hard cap, aliveness IS the failure) and re-drives.

The kill→respawn→hang loop is bounded engine-side: `spawn_in_flight.redrives` (default 0,
so pre-existing checkpoints parse with a full budget) is incremented on every matching
`(phase, rung)` re-entry; a re-entry that would exceed `SPAWN_REDRIVE_CAP` (2,
`orchestrator.ts`) instead fails the task `blocked-environmental` — the same over-cap shape
as the merge re-sync budget — which is rescue-`recoverable`, so finalize → `rescue auto`
(≤3 cycles) → page owns the escalation from there. Worst case is finite by construction.
The stale-shipping adoption probe (Decision 60) gates on the UNION of both bands — a
crashed-before-recording spawn is typically ancient, so it surfaces as `hung`.

**Consequences:** `redrives` counts ALL matching re-entries, including pause-resume and
legitimate dead-spawn re-drives (the engine cannot know why the runner re-entered without
anti-Model-A flags; a re-drive looping at the same `(phase, rung)` is "no progress" evidence
regardless of cause). The counter resets on every phase/rung advance (a fresh checkpoint is
written with 0) and on rescue reset. Quota-pause recovery deliberately does NOT refresh
`spawned_at`: PAUSE CONVERGENCE TaskStops all in-flight agents before waiting, so a
post-pause `hung` flag correctly re-drives already-dead spawns, and refreshing would mask a
genuinely pre-pause-hung spawn for another full window. `hungSpawnMinutes` must exceed
`stallTtlMinutes` (schema `superRefine`). A legacy untimed checkpoint (`spawned_at` 0) now
lands in `hung` rather than `stale` — still "never silently trust an untimed spawn," but the
recovery is now kill+re-drive instead of liveness-check.

**Relationship:** Closes the last structural stall in the Close-the-Loop line
(Decision 61/62): S1/3c handled silent DEATH; this handles silent HANGING. Mirrors the
`MERGE_RESYNC_CAP` bounded-budget shape and hands over to Decision 48/60's bounded self-heal.

**Addendum (2026-07-16, goodbyespy live-run finding #6):** The runner skill's `stale`
branch previously treated ABSENCE of information as death — "TaskList shows nothing for
the tracked agents" fell into the re-drive leg, and since TaskList does not reliably
track background `Agent()` spawns, that read routinely killed LIVE work (the re-drive
resets the task worktree to its checkpoint tip). The skill now requires **positive
evidence of death for every tracked agent** before a stale re-drive: a completion/error
task-notification received, an unfed results file on disk, or an explicit terminal
TaskList entry. No information → do not touch the task; the `hung` hard band above is
the backstop for a truly wedged spawn. The same rule applies to the
stale-not-in-table compaction fallthrough. Accepted cost: a genuinely dead spawn with no
evidence now waits out `hungSpawnMinutes` before recovery — the price of never killing
live work on a guess. Skill-only change (`skills/pipeline-runner/SKILL.md`); no engine
change.

---

## Decision 71 — Dead Spawns Spend Redrives, Not Rungs; Repeated Identical Gate Failures Rederive the Tests

**Date:** 2026-07-16

**Context:** goodbyespy live-run defect P1 (two heads of one waste pattern). (a) A spawn
that died without a parseable STATUS was classified `error` → `escalateOrFail` burned a
rung on ZERO information — three infrastructure hiccups exhausted a ladder. (b) The
merge-gate send-back loop always routed to `exec`: when the TESTS were the defect (a
degenerate assertion no implementation can satisfy), the implementer was re-spawned
against the same failing gate set forever, burning the ladder without ever touching the
actual defect.

**Decision:**

- **C2 — `error` is a re-drive, not an escalation.** `applyProducerOutcome` on `error`
  logs and returns same-phase/same-rung; the next `next-action` re-entry hits the
  matching-checkpoint branch, increments `redrives`, and past `SPAWN_REDRIVE_CAP` (2)
  fails `blocked-environmental` (Decision 66's exact outcome, message widened to name
  "no parseable STATUS"). The nonsensical non-exec `test-defective` branch routes the
  same way; `FailureSignal`'s producer union shrank to `'blocked-escalate' |
'test-defective'` with loud guards.
- **C1 — same failing gates twice → rederive the tests.** The merge-gate send-back leg
  records the sorted failing-gate set (minus `holdout` — a leak guard, and tests cannot
  fix a holdout miss) in transient `task.last_failing_gates`. If the next verdict fails
  with the IDENTICAL set and the task is not `tdd_exempt`, the task escalates to `tests`
  with `test_revision_feedback` naming the repeated set — the Decision 38 machinery
  end-to-end (the regenerating test-writer clears the feedback on done). `fix_findings`
  is cleared (stale against regenerated tests); `review_dispositions` survives. Cleared
  on advance, rescue reset, and done.

**Consequences:** Infrastructure noise can no longer masquerade as capability failure;
the degenerate-test loop breaks after exactly two identical gate failures instead of
never. A rung still burns on the tests route — rederiving tests IS an escalation.

**Relationship:** C2 completes Decision 66 (one bounded budget for ALL dead-spawn
shapes); C1 reuses Decision 38's test-revision channel rather than adding a new one.
