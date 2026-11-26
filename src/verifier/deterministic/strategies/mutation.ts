/**
 * WS6 — mutation gate strategy (blob-scoped rollup, Δ O).
 *
 * Ported from bin/pipeline-mutation-gate + templates/.github/workflows/
 * quality-gate.yml. Scope is narrower than CI's shard helper (`.ts` only, no repo
 * exclude list; Decision 75 amendment, 2026-10-29):
 *   1. Compute scope from `diff --diff-filter=AM origin/<base>...HEAD` glob
 *      `src/**\/*.ts` MINUS the exclusions (test/spec/d.ts, types/, data/, index.ts).
 *      EMPTY scope ⇒ SKIP "no-mutable-changes" (exit 0 in bash; here a GateSkip so
 *      it is excluded from the conjunction, never a default pass).
 *   2. Require origin/<base> to exist (else fail-closed "base-missing").
 *   3. Run stryker --mutate <csv>. A DERIVABLE score is authoritative over the exit
 *      code: a present report with a non-null score is compared against the target
 *      regardless of stryker's `break` exit (the factory's target, not CI's bar).
 *   4. Only when NO score is derivable does the exit matter: non-zero ⇒
 *      "stryker-failed"; else (green) no report ⇒ "no-report", report w/o derivable
 *      score ⇒ "no-score" (both fail-closed — bash A2/T4d).
 *   5. STRICT float compare (no half-up rounding): score < target ⇒
 *      "score-below-target"; score >= target ⇒ pass (T4b2/T4b3/T4b4 boundaries).
 *      The score is DERIVED in-engine from the stock json report's per-file mutant
 *      tally (extractMutationScore) — the stock reporter emits no `.metrics`.
 *
 * Target comes from `quality.mutationScoreTarget` (the ONE config).
 *
 * Applicability (Δ skip): a project that never opted into stryker must NOT
 * fail-close every task. The gate is applicable ONLY when BOTH the stryker binary
 * resolves in the worktree AND a stryker config is present; otherwise it SKIPS
 * (mirroring the sast "no-security-command" precedent). Checked BEFORE base/scope
 * so a repo without mutation tooling skips cleanly rather than driving `npx stryker`
 * into a not-installed failure.
 */
import type {GateOutcome, GateStrategy, StrategyContext} from '../strategy.js'
import {ran, skip} from '../strategy.js'
import {mutationScope} from '../scope.js'
import {MUTATION_TIMEOUT_MS, timeoutNote, type GateTools} from '../tools.js'
import {mutationRoots} from '../gate-contract.js'
import {STRYKER_CONFIG_BASENAMES} from '../../../shared/gate-config-names.js'
import {excerpt} from './proc-strategy.js'

/** Strict float compare: pass IFF score >= target (no rounding). */
export function scorePasses(score: number, target: number): boolean {
    return score >= target
}

/**
 * Stryker config filenames that mark mutation testing as opted-in. Re-points at
 * the shared {@link STRYKER_CONFIG_BASENAMES} (Stryker's full discovery set) so
 * the gate recognizes EVERY config Stryker could load — a repo whose only config
 * is e.g. `.stryker.config.mjs` is no longer silently skipped `no-mutation-config`
 * while CI runs Stryker. Same list backs the TCB write-protection (jfa94#11).
 */
export const STRYKER_CONFIGS = STRYKER_CONFIG_BASENAMES

/** Worktree-relative path the stryker binary resolves to after `npm install`. */
export const STRYKER_BIN = 'node_modules/.bin/stryker'

/** Names the mutants a repair must kill; capped so the feedback stays readable. */
function undetected(survivors: readonly string[]): string {
    if (survivors.length === 0) {
        return ''
    }
    const more =
        survivors.length > 20 ? `; +${String(survivors.length - 20)} more (reports/mutation/mutation.json)` : ''
    return `; undetected mutants: ${survivors.slice(0, 20).join('; ')}${more}`
}

export const mutationStrategy: GateStrategy<GateTools> = {
    id: 'mutation',
    async run(ctx: StrategyContext<GateTools>): Promise<GateOutcome> {
        const target = ctx.config.quality.mutationScoreTarget
        const opts = {cwd: ctx.worktree}

        // Applicability first: no stryker tooling/config ⇒ NOT APPLICABLE (skip).
        if (!(await ctx.tools.fs.exists(STRYKER_BIN, opts))) {
            return skip('mutation', 'no-mutation-binary')
        }
        if (!(await ctx.tools.fs.existsAny(STRYKER_CONFIGS, opts))) {
            return skip('mutation', 'no-mutation-config')
        }

        const base = /^[a-f0-9]{40,64}$/.test(ctx.baseRef) ? ctx.baseRef : `origin/${ctx.baseRef}`

        // Fail-closed if the base ref is absent — without it we cannot reproduce CI's
        // scope (bin/pipeline-mutation-gate:77-80).
        if (!(await ctx.tools.git.refExists(base, opts))) {
            return ran('mutation', false, `base-missing: ${base} not found`)
        }

        const changed = await ctx.tools.git.changedFiles(base, opts)
        const scope = mutationScope(changed, mutationRoots(ctx.contract))
        if (scope.length === 0) {
            return skip('mutation', 'no-mutable-changes')
        }

        const result = await ctx.tools.stryker.run(scope, opts)
        if (result.proc.truncated) {
            throw new Error('mutation gate: stryker report truncated — refusing to parse a clipped payload')
        }
        const report = result.report
        if (report.report === 'stale') {
            return ran('mutation', false, `stale-report-removal-failed: ${report.error}`)
        }
        // A present, derivable score is AUTHORITATIVE — compare against the factory's
        // own `mutationScoreTarget` regardless of stryker's exit code. Target repos gate
        // CI via stryker's `break: N` threshold (a non-zero exit when CI's bar isn't
        // met); that bar must NOT double-gate the factory's independent target here. Only
        // when no score is derivable does the exit code matter (a crash before scoring).
        if (report.report === 'present' && report.mutationScore !== null) {
            const score = report.mutationScore
            return scorePasses(score, target)
                ? ran('mutation', true, `mutation score ${score} >= ${target} (scope ${scope.length})`)
                : ran(
                      'mutation',
                      false,
                      `score-below-target: ${score} < ${target}${undetected(report.survivors ?? [])}`
                  )
        }
        // No derivable score. A non-zero exit means stryker crashed BEFORE producing one.
        if (result.proc.code !== 0) {
            // Stryker prints the failing initial test run last: keep the tail.
            const output = excerpt(result.proc.stderr || result.proc.stdout, 'tail')
            const exit = `stryker-failed: exit=${result.proc.code ?? 'null'}`
            const detail = result.proc.timedOut === true ? `${timeoutNote(MUTATION_TIMEOUT_MS)}; ${exit}` : exit
            return ran('mutation', false, output ? `${detail}: ${output}` : detail)
        }
        // Green exit but still no score: scope is non-empty, so an absent / unparseable /
        // score-less report is an anomaly → fail-closed (bash A2 / T4d), never a waive.
        if (report.report === 'absent') {
            return ran('mutation', false, 'no-report: stryker produced no report despite mutable files')
        }
        if (report.report === 'unparseable') {
            return ran('mutation', false, 'unparseable-report: stryker report JSON did not parse')
        }
        return ran('mutation', false, 'no-score: report has no derivable mutation score')
    },
}
