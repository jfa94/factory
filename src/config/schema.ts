/**
 * THE canonical config schema and defaults home — frozen seam.
 *
 * This is the ONE place every config default lives (Decision: "one Zod schema
 * with ALL defaults centralized"). It kills the scattered-`read_config`-drift
 * the bash code suffered, where the same key had different defaults at different
 * call sites.
 *
 * The keys were seeded from the bash `read_config` audit; each domain EXTENDS
 * its slice here rather than re-inventing keys. The seam contract is "all
 * defaults live in this file".
 *
 * RETIRED keys (locked decision 5 — human gates removed) are deliberately
 * ABSENT and must NOT be carried forward: `humanReviewLevel`, `NEEDS_DISCUSSION`,
 * exit-42. The old `execution.*` block is superseded by the unified producer
 * dial and is intentionally not ported here.
 *
 * Every field uses `.default(...)`, so `ConfigSchema.parse({})` yields a fully
 * populated, typed config with no missing keys.
 */
import {z} from 'zod'
import {at} from '../shared/index.js'

/** Quality gate thresholds. Defaults from the bash gate scripts. */
export const QualitySchema = z
    .object({
        /** Retired: `mutationScoreTarget` in `.factory/gates.json`; read only to seed it. */
        mutationScoreTarget: z.number().min(0).max(100).optional(),
        /** Allowed coverage regression (percentage points) before the gate fails. */
        coverageRegressionTolerancePct: z.number().min(0).default(0.5),
        /** Retired: `securityCommand` in `.factory/gates.json`; read only to seed it. */
        securityCommand: z.string().optional(),
        /** Treat security findings as non-blocking when true. */
        securityAllowFailures: z.boolean().default(false),
        /** Redact secrets from the persisted findings artifact (on by default). */
        securityRedactFindings: z.boolean().default(true),
        /** Retired: `setupCommand` in `.factory/gates.json`; read only to seed it. */
        setupCommand: z.string().optional(),
        /** Retired: `env` in `.factory/gates.json`; read only to seed it. */
        gateEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'valid POSIX env name'), z.string()).optional(),
    })
    .default({})

/** A utilization curve must never step down — a later checkpoint below an earlier one would un-spend budget. */
function nonDecreasing(xs: readonly number[]): boolean {
    return xs.every((x, i) => i === 0 || x >= at(xs, i - 1))
}

/**
 * Two-window quota pacer config. `hourlyThresholds` is the 5h curve
 * (per window-hour); `dailyThresholds` the 7d curve (per window-day). The 7d window
 * is rolling (not calendar-aligned): "window-day N" is a position in the rolling
 * window, not a weekday. The default ramps to 95% by day 5 then plateaus, giving a
 * 5-workday spend pattern with a 5% end-of-window reserve.
 */
export const QuotaSchema = z
    .object({
        /** 5h-window utilization checkpoints by hour 1..5 (% caps, non-decreasing). */
        hourlyThresholds: z
            .array(z.number().min(0).max(100))
            .length(5)
            .refine(nonDecreasing, {message: 'thresholds must be non-decreasing'})
            .default([20, 40, 60, 80, 90]),
        /** 7d-window utilization checkpoints by day 1..7 (% caps, non-decreasing). Ramps to 95% by day 5, plateaus through days 6–7 (5% end-of-window reserve). */
        dailyThresholds: z
            .array(z.number().min(0).max(100))
            .length(7)
            .refine(nonDecreasing, {message: 'thresholds must be non-decreasing'})
            .default([20, 40, 60, 80, 95, 95, 95]),
    })
    .default({})

/**
 * Spec-pipeline config. Migrated here from the staged `src/spec/config-
 * defaults.ts` per the seam contract ("ALL config defaults live in this file").
 *
 * Every key is operator-tunable; the engine threads them off the
 * resolved config into the spec pipeline. The Decision-21 apex pin (spec
 * generator + reviewer model/effort) is deliberately NOT here — it is invariant
 * by construction, hard consts in `src/spec/agents.ts`.
 */
export const SpecSchema = z
    .object({
        /**
         * The SINGLE spec-review pass threshold out of 60 (the legacy
         * 54-vs-56 conflict resolved in favor of 56). `total >= passReviewThreshold` is a
         * candidate PASS, still subject to the per-dimension floor below.
         */
        passReviewThreshold: z.number().int().min(0).max(60).default(56),
        /**
         * Any-dimension auto-fail floor: a single rubric dimension scoring
         * `<= dimensionFloor` forces NEEDS_REVISION regardless of the total.
         */
        dimensionFloor: z.number().int().min(0).max(10).default(5),
        /** Max spec generate→review revision iterations before a loud give-up. */
        maxRegenIterations: z.number().int().positive().default(5),
        /** Max bytes of PRD body retained from `gh issue view` before truncation. */
        prdBodyMaxBytes: z
            .number()
            .int()
            .positive()
            .default(64 * 1024),
    })
    .default({})

/** Fully-resolved spec config (all defaults applied). */
export type SpecConfig = z.infer<typeof SpecSchema>

/**
 * The frozen spec defaults — the fallback the spec pipeline functions use when
 * the orchestrator passes no override.
 */
export const SPEC_DEFAULTS: Readonly<SpecConfig> = Object.freeze(SpecSchema.parse({}))

/**
 * Git / PR I/O config. Centralizes the base branch and the
 * required-status-checks contract the run refuses to start without.
 *
 * Per the seam contract ("all defaults live in this file"), this sub-schema
 * replaces branch/protection literals scattered across src/git.
 */
export const GitSchema = z
    .object({
        /**
         * The feature PR's base branch. Unset resolves at use (decision 8, see
         * `git/base-branch.ts`): `develop` if the remote has it, else the remote HEAD.
         */
        baseBranch: z.string().min(1).optional(),
        /** Retired: `branches` in `.factory/gates.json`; read only to seed it. */
        qualityGateExtraBranches: z
            .array(
                z
                    .string()
                    .regex(
                        /^[^!\s]\S*$/,
                        'qualityGateExtraBranches: branch names must not start with ! or contain whitespace'
                    )
            )
            .optional(),
        /**
         * Required status-check contexts of the resolved base branch's protection
         * profile, asserted by scaffold and run preflight and provisioned with `--provision`.
         * Defaults to the three contexts the rendered quality-gate workflow
         * always reports (Decision 53) — the rollup PR cannot merge red.
         */
        developRequiredStatusChecks: z.array(z.string()).default(['Quality', 'Mutation Testing', 'Security Scan']),
        /**
         * Minutes delivery waits with no required check running before parking
         * as `ci`; a running check restarts the clock. Resume rechecks.
         */
        rollupCiWaitMinutes: z.number().int().positive().default(30),
    })
    .default({})

const RunSchema = z
    .object({
        /** Minutes a dispatched attempt may lack a result before the run parks as `environment`. */
        attemptTimeoutMinutes: z.number().int().positive().default(90),
    })
    .default({})

/**
 * The single root config schema. Every sub-block defaults, so an empty object
 * (or a missing config file) parses to a complete config.
 */
export const ConfigSchema = z
    .object({
        quality: QualitySchema,
        quota: QuotaSchema,
        spec: SpecSchema,
        git: GitSchema,
        run: RunSchema,
    })
    .default({})

/** Fully-resolved, typed config (all defaults applied). */
export type Config = z.infer<typeof ConfigSchema>

/** Convenience: the default config (equivalent to `ConfigSchema.parse({})`). */
export function defaultConfig(): Config {
    return ConfigSchema.parse({})
}
