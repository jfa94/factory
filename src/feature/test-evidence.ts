import type {ProcResult} from '../verifier/deterministic/tools.js'
import {isTestPath} from '../verifier/deterministic/scope.js'
import {stripVTControlCharacters} from 'node:util'
import {dirname, isAbsolute, normalize, relative, resolve} from 'node:path'
import {z} from 'zod'

/** A test suite that failed to load: the unresolved import and the absolute path of the file importing it. */
export interface LoadFailure {
    specifier: string
    importer: string
}

export interface TestEvidence {
    executed: number
    assertionFailure: boolean
    /** Present only when every failed suite of a run with zero executed tests is a recognized load failure. */
    loadFailures?: LoadFailure[]
}

// The forms observed for a suite that cannot load (direct or transitive import): Vitest 3 names
// an absolute importer (a non-relative specifier adds a final period); Vitest 4 (Vite 8) one relative
// to the Vitest root. Fixtures: test-evidence.test.ts.
const LOAD_FAILURE =
    /^Error: (?:Cannot find (?:module|package) '([^']+)' imported from '([^']+)'\.?|Failed to resolve import "([^"]+)" from "([^"]+)"\. Does the file exist\?)$/gm

/** The test files a Vitest run reports as failed (its `FAIL  <file>` rows), once each in report order. */
export function failedTestFiles(proc: ProcResult): string[] {
    const output = stripVTControlCharacters(`${proc.stdout}\n${proc.stderr}`)
    return [...new Set([...output.matchAll(/^\s*FAIL\s+(\S+)/gm)].map((match) => match[1] ?? ''))]
}

function loadFailures(output: string): LoadFailure[] | undefined {
    const failed = /^\s*Test Files\s+(\d+) failed/m.exec(output)?.[1]
    const rows = [...output.matchAll(LOAD_FAILURE)].map((m) => ({
        specifier: m[1] ?? m[3] ?? '',
        importer: m[2] ?? m[4] ?? '',
    }))
    return rows.length > 0 && rows.length === Number(failed) ? rows : undefined
}

/** Sum passed and failed counts in a summary, skipping skipped/todo/ignored. */
const counted = (summary: string): number =>
    [...summary.matchAll(/(\d+)\s+(?:passed|failed)/g)].reduce((sum, match) => sum + Number(match[1]), 0)

// Vitest's `Tests` summary, optionally behind a workspace prefix (`pkgs/a test:`, turbo's `a:test:`).
const VITEST_SUMMARY = /^(.*?)\bTests[ \t]+(\d.*)$/gm
// Deno's final line: `ok | 2 passed | 0 failed (3ms)` or `FAILED | 1 passed | 1 failed (2ms)`.
const DENO_SUMMARY = /^(?:ok|FAILED) \| (\d+) passed \| (\d+) failed\b/gm

/**
 * Recognize executed tests, never an exit code alone. Unknown reporters fail closed; a
 * recognized reporter that ran zero tests reports `executed: 0` for the caller to fail.
 */
export function testEvidence(proc: ProcResult): TestEvidence {
    if (proc.truncated) {
        throw new Error('test evidence was truncated')
    }
    const output = stripVTControlCharacters(`${proc.stdout}\n${proc.stderr}`)
    let executed = 0
    let recognized = false
    // Jest/Vitest JSON reporters.
    try {
        const value: unknown = JSON.parse(proc.stdout)
        if (
            typeof value === 'object' &&
            value !== null &&
            'numPassedTests' in value &&
            'numFailedTests' in value &&
            typeof value.numPassedTests === 'number' &&
            typeof value.numFailedTests === 'number'
        ) {
            executed = value.numPassedTests + value.numFailedTests
            recognized = true
        }
    } catch {
        /* Human-readable reporters below. */
    }
    // Node's TAP/spec summary. Tests marked skipped are excluded by pass + fail.
    const passed = /^(?:#|ℹ) pass (\d+)\s*$/m.exec(output)
    const failed = /^(?:#|ℹ) fail (\d+)\s*$/m.exec(output)
    if (passed && failed) {
        executed = Number(passed[1]) + Number(failed[1])
        recognized = true
    }
    // The last summary per workspace prefix wins, so a test printing a fake summary is ignored.
    const vitest = new Map<string, string>()
    for (const match of output.matchAll(VITEST_SUMMARY)) {
        const prefix = (match[1] ?? '').trim()
        if (prefix === '' || prefix.endsWith(':')) {
            vitest.set(prefix, match[2] ?? '')
        }
    }
    if (vitest.size > 0) {
        executed = [...vitest.values()].reduce((sum, summary) => sum + counted(summary), 0)
        recognized = true
    }
    const deno = [...output.matchAll(DENO_SUMMARY)].at(-1)
    if (deno) {
        executed = Number(deno[1]) + Number(deno[2])
        recognized = true
    }
    if (!Number.isInteger(executed) || executed <= 0) {
        if (proc.code !== 0) {
            // A failed run that reports no tests (a suite that could not load) is a producer
            // failure to repair, not an unverifiable pass; only a "success" without evidence is.
            const failures = loadFailures(output)
            return {executed: 0, assertionFailure: false, ...(failures ? {loadFailures: failures} : {})}
        }
        if (recognized) {
            return {executed: 0, assertionFailure: false}
        }
        throw new Error(
            'test command provided no recognized executed-test evidence; configure a TAP, Node, Jest JSON, Vitest or Deno reporter'
        )
    }
    return {
        executed,
        assertionFailure:
            proc.code !== 0 && /AssertionError|ERR_ASSERTION|expected .+ to |toEqual|toBe\(/i.test(output),
    }
}

const EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']

/** tsconfig `paths`: pattern → repo-relative targets. */
export type PathAliases = Readonly<Record<string, readonly string[]>>

const PathAliasesSchema = z.record(z.string(), z.array(z.string()))

/** The alias table a successful `TscTool.pathAliases` run printed, or undefined for any failure. */
export function parsePathAliases(proc: ProcResult): PathAliases | undefined {
    if (proc.code !== 0) {
        return undefined
    }
    try {
        const parsed = PathAliasesSchema.safeParse(JSON.parse(proc.stdout))
        return parsed.success && Object.keys(parsed.data).length > 0 ? parsed.data : undefined
    } catch {
        return undefined
    }
}

/**
 * The targets a specifier maps to under tsconfig's rules: an exact pattern wins, otherwise the
 * single-`*` pattern with the longest prefix, its match substituted into each target.
 */
export function aliasTargets(specifier: string, aliases: PathAliases): readonly string[] {
    const exact = Object.hasOwn(aliases, specifier) && !specifier.includes('*') ? aliases[specifier] : undefined
    if (exact) {
        return exact
    }
    let best: {prefix: string; match: string; targets: readonly string[]} | undefined
    for (const [pattern, targets] of Object.entries(aliases)) {
        const parts = pattern.split('*')
        const [prefix = '', suffix = ''] = parts
        if (
            parts.length === 2 &&
            specifier.length >= prefix.length + suffix.length &&
            specifier.startsWith(prefix) &&
            specifier.endsWith(suffix) &&
            (best === undefined || prefix.length > best.prefix.length)
        ) {
            best = {prefix, match: specifier.slice(prefix.length, specifier.length - suffix.length), targets}
        }
    }
    return best ? best.targets.map((target) => target.replace('*', best.match)) : []
}

function moduleCandidates(target: string): string[] {
    if (target === '' || target.startsWith('..') || isAbsolute(target)) {
        return []
    }
    const stem = target.replace(/\.(?:ts|tsx|js|jsx|mjs|cjs)$/, '')
    return [target, ...EXTENSIONS.flatMap((ext) => [`${stem}${ext}`, `${target}/index${ext}`])]
}

/**
 * The declared non-test task file a load failure names, or undefined when it names none. A relative
 * specifier resolves against the importing file inside `root`; any other only through tsconfig
 * `paths` (not bundler aliases or package `imports`). Any listed extension, or `/index.<ext>`.
 */
export function declaredModule(
    failure: LoadFailure,
    root: string,
    files: readonly string[],
    aliases?: PathAliases
): string | undefined {
    let targets: readonly string[]
    if (/^\.\.?\//.test(failure.specifier)) {
        if (failure.importer === '') {
            return undefined
        }
        // ponytail: a relative importer is taken as relative to `root`; wrong if Vitest's root is a subdirectory.
        const importer = resolve(root, failure.importer)
        targets = [relative(root, resolve(dirname(importer), failure.specifier))]
    } else {
        targets = aliases ? aliasTargets(failure.specifier, aliases).map((target) => normalize(target)) : []
    }
    const candidates = new Set(targets.flatMap(moduleCandidates))
    return files.map((file) => file.replace(/^\.\//, '')).find((file) => candidates.has(file) && !isTestPath(file))
}

/** RED by load failure: every failure names a declared non-test task file that is absent at the task base. */
export async function missingDeclaredModules(
    failures: readonly LoadFailure[],
    root: string,
    files: readonly string[],
    existsAtBase: (path: string) => Promise<boolean>,
    aliases?: PathAliases
): Promise<boolean> {
    for (const failure of failures) {
        const path = declaredModule(failure, root, files, aliases)
        if (path === undefined || (await existsAtBase(path))) {
            return false
        }
    }
    return failures.length > 0
}
