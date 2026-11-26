/**
 * WS6 — unit-test gate strategy (Δ O diff-scoped unit).
 *
 * Runs vitest scoped to the CHANGED test files (diff-scoped unit). observed = the
 * run exited 0. There is no "package.json" probe here in the pure-tools model —
 * applicability is decided by the runner's enablement config; this strategy
 * reports the machine result. When there are no changed test files the run is
 * un-scoped (full suite), matching "un-scoped integration" semantics.
 */
import {contractCommand} from '../gate-contract.js'
import type {GateOutcome, GateStrategy, StrategyContext} from '../strategy.js'
import {ran, skip} from '../strategy.js'
import {diffScopedTestFiles, hasTestSuffix} from '../scope.js'
import {GATE_TIMEOUT_MS, timeoutNote, type GateTools} from '../tools.js'
import {excerpt, procOutcome} from './proc-strategy.js'

/**
 * Can vitest execute this file? Only the JS/TS family. pgTAP (`*.test.sql`),
 * Go (`*_test.go`), etc. pass {@link import("../scope.js").isTestPath} (the tdd
 * gate classifies them as test commits) but vitest can't run them.
 * Declaration files (`.d.ts`) match `.ts$` but contain no test blocks → exit 1.
 */
export function isVitestRunnable(file: string): boolean {
    return /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(file) && !file.endsWith('.d.ts')
}

/** A scoped test vitest cannot run but CI can: a real test suffix outside the JS family. */
export function isDelegableTest(file: string): boolean {
    return !isVitestRunnable(file) && hasTestSuffix(file)
}

export const testStrategy: GateStrategy<GateTools> = {
    id: 'test',
    async run(ctx: StrategyContext<GateTools>): Promise<GateOutcome> {
        // Gate contract (S7, Decision 46): a contracted `command` override runs the
        // FULL suite — no vitest diff-scoping (`deno test` etc. cannot be scoped by
        // vitest file rules, and scoping to zero files must never read as "passed").
        const command = contractCommand(ctx.contract, 'test')
        if (command !== undefined) {
            return procOutcome(
                'test',
                `contract:${command.join(' ')}`,
                await ctx.tools.command.run(command, {cwd: ctx.worktree})
            )
        }
        const base = /^[a-f0-9]{40,64}$/.test(ctx.baseRef) ? ctx.baseRef : `origin/${ctx.baseRef}`
        // An integrated check runs the whole suite: no scoping, and its label says so.
        const scoped =
            ctx.full === true ? [] : diffScopedTestFiles(await ctx.tools.git.changedFiles(base, {cwd: ctx.worktree}))
        const runnable = scoped.filter(isVitestRunnable)
        // Only non-JS tests changed (pgTAP, Go): vitest cannot run them, so they are left to
        // the repo's CI. Fixtures, notes and declaration files are not tests: with nothing
        // runnable or delegable the suite runs un-scoped, and "nothing ran" never passes.
        if (runnable.length === 0 && scoped.some(isDelegableTest)) {
            return skip('test', 'no-vitest-runnable-tests-in-scope')
        }
        const result = await ctx.tools.vitest.run(runnable, {cwd: ctx.worktree})
        if (result.truncated) {
            throw new Error('test gate: vitest output truncated — refusing to judge a clipped run')
        }
        const observed = result.code === 0
        const skipped = scoped.length - runnable.length
        const scope =
            ctx.full === true
                ? 'full-suite'
                : runnable.length > 0
                  ? `diff-scoped (${runnable.length} test file(s))`
                  : 'un-scoped'
        const detail =
            (result.timedOut === true ? `${timeoutNote(GATE_TIMEOUT_MS)}; ` : '') +
            `vitest exit=${result.code ?? 'null'} ${scope}` +
            (skipped > 0 ? `; ${skipped} non-vitest file(s) not executed` : '')
        if (observed) {
            return ran('test', true, detail)
        }
        // vitest's default reporter writes the failing-assertion summary to STDOUT (stderr
        // carries Node warnings/uncaught errors) — stdout-first, stderr only as a fallback
        // (proc-strategy merges both streams for tsc/eslint/build). Without this the fix-forward channel (composeFixFindings
        // → fixInstructions) has nothing but the bare exit code to hand the next producer rung.
        const output = excerpt(result.stdout || result.stderr)
        return ran('test', false, output ? `${detail}: ${output}` : detail)
    },
}
