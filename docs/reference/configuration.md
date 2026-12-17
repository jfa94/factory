# Configuration Schema

All configuration lives in one Zod schema, `src/config/schema.ts`, where every
field carries a default. `ConfigSchema.parse({})` yields a complete, typed config,
so a missing config file is equivalent to all-defaults. Inspect and edit the
overlay with `factory configure` (see [cli.md](./cli.md)); `factory configure`
with no arguments prints the resolved config.

Edits are persisted as a **sparse overlay** — only the keys you set are written,
so unset keys continue to track future default changes.

Key paths are dotted (e.g. `quality.coverageRegressionTolerancePct`, `git.baseBranch`).

## Data dir (`CLAUDE_PLUGIN_DATA`)

Run/spec state lives OUTSIDE the target repo, under the data dir resolved by
`resolveDataDir()` (`src/config/load.ts`). The canonical dir for this install is:

```
~/.claude/plugins/data/factory-jfa94
```

`factory-<marketplace-id>`, where `jfa94` is this marketplace's id
(`.claude-plugin/marketplace.json` `name`). Production callers set it via the
`CLAUDE_PLUGIN_DATA` env var; if it is unset, state-using commands loud-fail with
a message pointing at the `factory-<your-marketplace-id>` form.

Resolution order:

| Order | Source               | Behaviour                                                                                                 |
| ----- | -------------------- | --------------------------------------------------------------------------------------------------------- |
| 1     | Explicit override    | A non-empty `dataDir` option passed to `resolveDataDir()` is used as-is (resolved to an absolute path).   |
| 2     | `FACTORY_DATA_DIR`   | When non-empty, used as-is (resolved to an absolute path). No foreign-plugin canonicalization is applied. |
| 3     | `CLAUDE_PLUGIN_DATA` | Subject to the foreign-plugin canonicalization below; loud failure when unset (see above).                |

An empty `FACTORY_DATA_DIR` is treated as unset. `factory scaffold` sets it per
repository in the gitignored `.claude/settings.local.json` `env`, so the
statusline (which is not a plugin process and gets no `CLAUDE_PLUGIN_DATA`) and
every factory CLI call in that repository agree on one directory.

### The foreign-plugin leak (benign, self-corrected)

Another plugin (e.g. `codex`) can set `CLAUDE_PLUGIN_DATA` to **its own** data dir
(under `~/.claude/plugins/data/`). The source of the leak is outside factory's
control. Factory self-corrects: when `CLAUDE_PLUGIN_DATA` points at a foreign
plugin's dir, `resolveDataDir()` derives the canonical `factory-jfa94` dir (from
the cache-install layout, falling back to `marketplace.json`) and uses that
instead — so state is never written into another plugin's dir.

A **successful** redirect emits a **single DEBUG notice per distinct redirect per
process** (keyed on the `current → corrected` pair; `resolveDataDir()` is called
~20×/command, so the notice is deduplicated rather than spammed). It was demoted
from WARN to DEBUG (Fix 8): a self-correcting redirect is benign, so it no longer
clutters normal output — only a **real** problem inside the expected data dir (an
unparseable `marketplace.json`) still emits a WARN. The notice states that another
plugin set the var, that factory auto-redirected to its canonical dir, that no
action is required for correctness, and — if you want to silence it permanently —
to set `CLAUDE_PLUGIN_DATA` to factory's own `factory-<your-marketplace-id>` dir.
The redirect **behavior** is unconditional and unaffected by the notice
rate-limiting.

Why the leak happens, why it is benign, and why the notice repeats across
commands is explained in
[the plugin-data-dir explanation](../explanation/plugin-data-dir.md).

## `quality`

Quality-gate thresholds.

| Key                              | Type      | Default | Meaning                                                                                  |
| -------------------------------- | --------- | ------- | ---------------------------------------------------------------------------------------- |
| `coverageRegressionTolerancePct` | number ≥0 | `0.5`   | Allowed coverage regression (percentage points) before the gate fails.                   |
| `securityAllowFailures`          | boolean   | `false` | Treat security findings (exit 1) as non-blocking; a scanner that cannot run still fails. |
| `securityRedactFindings`         | boolean   | `true`  | Redact secrets from the scanner output recorded in gate evidence.                        |

The repository-specific keys that used to live here (`mutationScoreTarget`,
`securityCommand`, `setupCommand`, `gateEnv`) moved to the
[repository contract](#repository-contract-factorygatesjson).

## Repository contract (`.factory/gates.json`)

Values that differ between repositories live in the committed gate contract,
not in the install-wide config. `factory scaffold` writes the contract. Local gates and runs read the contract **from the run's
base commit** (`git show <base>:.factory/gates.json`), never from the feature
worktree, so a producer cannot change them mid-run. `factory scaffold` reads the
working-tree copy when it renders CI.

The contract is strict: an unknown key at the top level, in `gates`, in a gate
entry or in `e2e` fails to load. Three keys are required:

| Key       | Type                    | Meaning                                                                                                                                                                                                                                                                                                                  |
| --------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version` | `1`                     | Contract schema version.                                                                                                                                                                                                                                                                                                 |
| `stack`   | `npm`, `deno`, `custom` | The repository stack. Only `npm` gets the managed CI net.                                                                                                                                                                                                                                                                |
| `gates`   | object                  | One entry per gate id (`test`, `coverage`, `mutation`, `sast`, `type`, `lint`, `build`): `{"contracted": true}` with an optional `command` (only on `test`, `type`, `build`, `lint`, `coverage`) and `roots` (only on `mutation`), or `{"contracted": false, "reason": "<why>"}`. A `tdd` entry is accepted and ignored. |

The optional [`setup_steps`](./automated-gates.md#extra-ci-setup-steps-setup_steps) and
[`requiredChecks`](./automated-gates.md#per-repo-required-checks-requiredchecks) are
described with the gates. The
remaining keys are optional, so an older contract still loads:

| Key                   | Type                          | Absent means                                                                       | Meaning                                                                                                                                                                                                                                                                                                           |
| --------------------- | ----------------------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `branches`            | string[]                      | no extra branches                                                                  | Extra pull-request target branches for the managed `quality-gate.yml` trigger (e.g. `["main"]` for release PRs). The base branch is always included. GitHub globs such as `release/*` pass through; a leading `!` or whitespace is rejected. The PR mutation job also runs on these targets.                      |
| `env`                 | record<string,string>         | none                                                                               | Name→value placeholders merged into every local gate command and rendered into the managed workflow. **Placeholders only — not a secret store.** See [below](#env--ci-parity-placeholders).                                                                                                                       |
| `setupCommand`        | non-blank string              | lockfile install                                                                   | Provisioning command run in each new feature worktree and review snapshot before any gate. Without it a lockfile is detected (`pnpm-lock.yaml` → `pnpm install --frozen-lockfile`, `yarn.lock` → `yarn install --frozen-lockfile`, `package-lock.json`/`npm-shrinkwrap.json` → `npm ci`); no lockfile is a no-op. |
| `securityCommand`     | string                        | the `sast` gate skips                                                              | SAST command for the `sast` gate, validated against the security token and runner allowlist.                                                                                                                                                                                                                      |
| `mutationScoreTarget` | number 0–100                  | `80`                                                                               | Minimum mutation score (%) for the mutation gate.                                                                                                                                                                                                                                                                 |
| `auditCommand`        | single-line string, or `null` | `pnpm audit --prod --audit-level=high` / `npm audit --omit=dev --audit-level=high` | The CI dependency-audit step. `null` renders no audit step.                                                                                                                                                                                                                                                       |
| `prTitle`             | single-line string            | `feat: <title> (#<issue>)`                                                         | Title template for the feature PR. `<title>` is the PRD title and `<issue>` its number or Linear id (the default is `feat: <title> (<issue>)`, without `#`, for a Linear PRD); nothing else is substituted. Applied only when the PR is created.                                                                  |
| `e2e`                 | `{command, dir}`              | `pnpm exec playwright test --reporter=json` under `e2e`                            | The end-to-end suite: a gate command that prints Playwright's JSON report, and the repo-relative directory that holds it. Only the `e2e-author` stage may write that directory.                                                                                                                                   |

**Trust.** `setupCommand` is a shell command that runs on the operator's machine.
Committed in the repository, it has the same trust as the repository's own
`package.json` scripts, which the gates already run. Review a change to it as you
would a change to those scripts.

### `env` — CI-parity placeholders

A repo whose CI supplies placeholder env vars for a build (for example a Next.js
static prerender that needs `NEXT_PUBLIC_*` defined) declares them in the
contract:

```json
"env": {"NEXT_PUBLIC_SUPABASE_URL": "http://localhost:54321", "NEXT_PUBLIC_SUPABASE_KEY": "ci-placeholder"}
```

Keys must be valid POSIX env names and values strings.

**Rendering.** `injectGateEnvIntoWorkflow` (`src/ci/inject-gate-env.ts`) replaces
every `# factory:gate-env` marker with a job-level `env:` block built from the map: on
the `quality` and `mutation` jobs of `quality-gate.yml` and the `mutation` job of
`mutation-nightly.yml`. The values reach every step of those jobs, install included.
Re-run `factory scaffold` after editing it. An empty map renders no block.

**Local gates.** The feature runtime merges the map over `process.env` for every
local gate command, so local and CI builds see the same placeholders.

This is **CI parity, not secrets**: the values sit in plaintext in the committed
contract and workflow. Never put a real credential here.

### Seeding from the retired install-wide keys

`quality.gateEnv`, `quality.setupCommand`, `quality.securityCommand`,
`quality.mutationScoreTarget` and `git.qualityGateExtraBranches` are retired.
While one is still set in the install config, `factory scaffold` copies it into
the contract when the matching key (`env`, `setupCommand`, `securityCommand`,
`mutationScoreTarget`, `branches`) is absent, and reports the keys it seeded. A
key present in the contract is never overwritten. An invalid value refuses the
scaffold with nothing written. Commit the contract, then remove the install key
(`factory configure --unset <key>`); `--set` refuses the retired keys.

## `quota`

The two-window quota pacer.

| Key                | Type      | Default                  | Meaning                                                                                                                                                                                                                                                 |
| ------------------ | --------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hourlyThresholds` | number[5] | `[20,40,60,80,90]`       | 5h-window utilization caps by hour 1..5 (%).                                                                                                                                                                                                            |
| `dailyThresholds`  | number[7] | `[20,40,60,80,95,95,95]` | 7d-window utilization caps by day 1..7 (%). Ramps to 95% by window-day 5 (a 5-workday spend pattern) then plateaus through days 6–7, leaving a 5% end-of-window reserve. "Window-day N" is a position in the rolling 7d window, not a calendar weekday. |

Each `hourlyThresholds` / `dailyThresholds` element is validated as a percentage in
`[0, 100]`, and the array as a whole must be **non-decreasing** (a later checkpoint may
not cap lower than an earlier one) — an out-of-range or descending value is a loud config
error, never persisted.

## `spec`

The spec-build pipeline.

| Key                   | Type     | Default | Meaning                                                                                                                                                                                            |
| --------------------- | -------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `passReviewThreshold` | int 0–60 | `56`    | The single spec-review pass threshold out of 60.                                                                                                                                                   |
| `dimensionFloor`      | int 0–10 | `5`     | Any rubric dimension scoring `≤` this forces NEEDS_REVISION regardless of total.                                                                                                                   |
| `maxRegenIterations`  | int >0   | `5`     | Max generate ⇄ review revision iterations before a loud give-up.                                                                                                                                   |
| `prdBodyMaxBytes`     | int >0   | `65536` | Max bytes of PRD body retained before truncation. Also the limit for the PRD discussion (comment bodies plus attachment content); a larger discussion makes `spec resolve` return `unspecifiable`. |

The Decision-21 apex pin (the model/effort the spec generator AND reviewer run at)
is deliberately **not** a config key: it is an _unconditional_ pin, hard consts in
`src/spec/agents.ts` — invariant by construction.

## `git`

Branch and protection contract.

| Key                           | Type     | Default                                            | Meaning                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------- | -------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `baseBranch`                  | string   | unset                                              | The integration base: the feature branch forks from it, its PR targets it, and scaffold protects it. Unset resolves per command and is never saved: `develop` when origin has it, else origin's default branch. An explicit value must exist on origin.                                                                                                                       |
| `developRequiredStatusChecks` | string[] | `["Quality", "Mutation Testing", "Security Scan"]` | Status checks required on the resolved base branch. Scaffold `--provision` strengthens protection to this list; `run create` and `debug create` refuse when protection does not satisfy it. A repo's `.factory/gates.json` can add contexts via `requiredChecks` (additive-only); see [per-repo required checks](automated-gates.md#per-repo-required-checks-requiredchecks). |
| `rollupCiWaitMinutes`         | int >0   | `30`                                               | Minutes with nothing running: how long delivery waits while no required check is in progress (queued, cancelled or not yet reported) before parking the run as `ci`. A running check restarts the clock. The park message includes the last wait reason. Work is preserved and resume rechecks first.                                                                         |

## `run`

| Key                     | Type   | Default | Meaning                                                                                                                                             |
| ----------------------- | ------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attemptTimeoutMinutes` | int >0 | `90`    | Minutes a dispatched attempt may lack a role's result before the run parks as `environment`. No repair pass is spent; `resume --recover` continues. |

## Retired keys

The following bash-era keys are deliberately **absent** and must not be carried
forward (human-review gates are retired — Decision 5/19; the review-depth axis was
removed — Decision 25): `humanReviewLevel`, `NEEDS_DISCUSSION`, the exit-42 code,
and the per-tier review caps.

`loadConfig` warns loudly (once per process per file) when a raw overlay still
carries one of these keys:

| Retired key                    | Why it is gone                                                                           | Replacement                                                        |
| ------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `git.stagingBranch`            | v2 has no staging branch; each run uses one feature branch `factory/<prd-key>-<run-id>`. | none                                                               |
| `e2e.testDir`                  | It could only ever hold `e2e`.                                                           | `e2e.dir` in the [contract](#repository-contract-factorygatesjson) |
| `quality.gateEnv`              | Repository-specific, but install-wide.                                                   | `env` in the contract                                              |
| `quality.setupCommand`         | Repository-specific, but install-wide.                                                   | `setupCommand` in the contract                                     |
| `quality.securityCommand`      | Repository-specific, but install-wide.                                                   | `securityCommand` in the contract                                  |
| `quality.mutationScoreTarget`  | Repository-specific, but install-wide.                                                   | `mutationScoreTarget` in the contract                              |
| `git.qualityGateExtraBranches` | Repository-specific, but install-wide.                                                   | `branches` in the contract                                         |

The last five still parse so scaffold can seed the contract from them; each warning
names the contract key.

Keys retired with v1 execution are ignored silently when an existing overlay still
carries them: `quality.holdoutPercent`, `quality.holdoutPassRate`,
`quota.producerModels`, the `review`, `codex` and `e2e` blocks,
`git.stagingRequiredStatusChecks`, `git.provision`, `git.branchPrefix`,
`git.developProtection`, `git.developBaselineStatusChecks`, `maxConsecutiveFailures`, `maxParallelTasks`,
`stallTtlMinutes` and `hungSpawnMinutes`.

Remove the warned keys from your overlay:

```bash
factory configure --unset git.stagingBranch
factory configure --unset e2e.testDir
```
