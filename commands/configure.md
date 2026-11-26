---
description: 'Inspect or edit factory pipeline settings'
argument-hint: '[--get <key>] [--set <key=value>] [--unset <key>]'
arguments:
    - name: '--get'
      description: 'Print one resolved value (dotted key path)'
      required: false
    - name: '--set'
      description: 'Set a value (key=value, repeatable), validate, persist'
      required: false
    - name: '--unset'
      description: 'Revert a key to its default (repeatable)'
      required: false
---

# /factory:configure

View and edit the factory config. Every operation goes through one deterministic CLI —
`factory configure` — which validates the whole config against the canonical Zod schema
**before** it touches disk and persists only a sparse overlay (so future default changes
stay visible). You never hand-edit `config.json`.

## Inspect

```bash
factory configure                 # print the full resolved config (defaults + overlay) as JSON
factory configure --get <key>     # print one resolved value, e.g. --get git.rollupCiWaitMinutes
```

## Change

```bash
factory configure --set <key>=<value>   # repeatable; validates + persists; prints the resolved config
factory configure --unset <key>         # repeatable; reverts the key to its default
```

`<value>` parses as JSON when it can (numbers, booleans, arrays — `25`, `true`,
`'["a","b"]'`); otherwise as a bare string. A value that fails schema validation is a loud
error and **nothing is written**. Examples:

```bash
factory configure --set quality.coverageRegressionTolerancePct=1
factory configure --set git.rollupCiWaitMinutes=45
factory configure --unset quality.securityCommand   # a retired key: unset still works
```

## The settings (canonical keys + defaults)

These are the keys the schema actually reads. Run `factory configure` to see live values.

### Quality gates (`quality.*`)

| Key                              | Default | Meaning                                                      |
| -------------------------------- | ------- | ------------------------------------------------------------ |
| `coverageRegressionTolerancePct` | 0.5     | Max coverage drop (pp) before the gate fails                 |
| `securityAllowFailures`          | false   | Treat findings (exit 1) as non-blocking; a crash still fails |
| `securityRedactFindings`         | true    | Redact secrets from the persisted findings artifact          |

> **Moved to the repository contract.** `quality.gateEnv`, `quality.setupCommand`,
> `quality.securityCommand`, `quality.mutationScoreTarget` and `git.qualityGateExtraBranches`
> are retired: set `env`, `setupCommand`, `securityCommand`, `mutationScoreTarget` and
> `branches` in the repo's committed `.factory/gates.json` instead (see
> `docs/reference/configuration.md`). `--set` refuses them; `--unset` removes them. While one
> is still set, `factory scaffold` copies it into a contract that lacks the key, once.

### Spec apex gate (`spec.*`)

| Key                   | Default | Meaning                                             |
| --------------------- | ------- | --------------------------------------------------- |
| `passReviewThreshold` | 56      | Spec-review pass threshold out of 60                |
| `dimensionFloor`      | 5       | Any rubric dimension ≤ this auto-fails the spec     |
| `maxRegenIterations`  | 5       | Max generate→review revisions before a loud give-up |
| `prdBodyMaxBytes`     | 65536   | Max PRD body bytes retained before truncation       |

> The Decision-21 apex pin (spec generator + reviewer model/effort) is NOT config —
> it is invariant by construction, hard consts in `src/spec/agents.ts`.

### Quota pacer (`quota.*`)

`hourlyThresholds` ([20,40,60,80,90]) and `dailyThresholds` ([20,40,60,80,95,95,95]).

### Git (`git.*`)

| Key                           | Default                                  | Meaning                                                                                                                                                                                                                                                                                                |
| ----------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `baseBranch`                  | unset                                    | Feature base and PR target; unset uses `develop` if origin has it, else origin's default branch. An explicit value must exist on origin                                                                                                                                                                |
| `developRequiredStatusChecks` | Quality, Mutation Testing, Security Scan | Checks scaffold and run preflight require on the base branch                                                                                                                                                                                                                                           |
| `rollupCiWaitMinutes`         | 30                                       | Minutes delivery waits with no required check running before parking the run as `ci`; a running check restarts the clock                                                                                                                                                                               |

### Run (`run.*`)

| Key                     | Default | Meaning                                                                                              |
| ----------------------- | ------- | ---------------------------------------------------------------------------------------------------- |
| `attemptTimeoutMinutes` | 90      | Minutes a dispatched attempt may lack a result before the run parks as `environment` (no pass spent) |

> Retired (locked decision 5 — human gates removed): `humanReviewLevel`,
> `review.routineRounds/featureRounds/securityRounds`, `review.preferCodex`, the
> `safety.*` block, `execution.*`. These keys no longer exist; do not write them.
>
> Retired with v1 execution: `quality.holdoutPercent/holdoutPassRate`,
> `quota.producerModels`, the `review.*`, `codex.*` and `e2e.*` blocks,
> `git.stagingRequiredStatusChecks/provision/branchPrefix/developProtection`,
> `maxConsecutiveFailures`, `maxParallelTasks`, `stallTtlMinutes` and
> `hungSpawnMinutes`. An existing config carrying them still loads; they are ignored.

## Interactive

With no flags, print the full config, ask the user what to change, and apply each change
with a `--set`/`--unset` call, confirming the resolved value after each.
