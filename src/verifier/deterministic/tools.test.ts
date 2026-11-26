/**
 * WS6 — tools.ts unit vectors for the pure parsers + the git-probe commit walk.
 *
 *  - extractMutationScore: pulls `.metrics.mutationScore` (finite number) or null.
 *  - parseCoverageSummary: dual-shape (`{pct}` object OR bare scalar) total parse,
 *    null when ANY of the four metrics is missing.
 *  - DefaultGitProbe.commits: OLDEST-FIRST reversal of `git log` + merge classified
 *    against its FIRST parent + `[task-id]` tag detection (exec is mocked — no git).
 */
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import type * as SharedIndex from '../../shared/index.js'

vi.mock('../../shared/index.js', async (importOriginal) => {
    const actual = await importOriginal<typeof SharedIndex>()
    return {...actual, exec: vi.fn()}
})

import {exec, at, nonNull, type ExecResult} from '../../shared/index.js'
import {
    DefaultBuildTool,
    DefaultCoverageTool,
    DefaultEslintTool,
    DefaultFsProbe,
    DefaultGitProbe,
    DefaultArgvRunner,
    DefaultStrykerTool,
    DefaultTscTool,
    DefaultVitestTool,
    defaultGateTools,
    defaultLocalBinResolver,
    extractMutationScore,
    mutationSurvivors,
    parseCoverageSummary,
    resolveLocalBin,
    type LocalBinResolver,
    GATE_TIMEOUT_MS,
    MUTATION_TIMEOUT_MS,
} from './tools.js'

const execMock = vi.mocked(exec)

function res(stdout: string, code = 0, truncated = false): ExecResult {
    return {stdout, stderr: '', code, signal: null, truncated}
}

describe('mutationSurvivors', () => {
    it('lists undetected mutants as file:line mutator -> replacement, in report order', () => {
        const report = {
            files: {
                'src/a.ts': {
                    mutants: [
                        {status: 'Killed', mutatorName: 'X', replacement: 'x', location: {start: {line: 1}}},
                        {
                            status: 'Survived',
                            mutatorName: 'EqualityOperator',
                            replacement: 'left <= right',
                            location: {start: {line: 17}},
                        },
                        {status: 'NoCoverage', mutatorName: 'BlockStatement', location: {start: {line: 30}}},
                    ],
                },
            },
        }
        expect(mutationSurvivors(report)).toEqual([
            'src/a.ts:17 EqualityOperator -> left <= right',
            'src/a.ts:30 BlockStatement',
        ])
    })

    it('returns [] for a report without files', () => {
        expect(mutationSurvivors({})).toEqual([])
        expect(mutationSurvivors(null)).toEqual([])
    })
})

describe('extractMutationScore', () => {
    it('returns the finite metrics.mutationScore', () => {
        expect(extractMutationScore({metrics: {mutationScore: 85.4}})).toBe(85.4)
        expect(extractMutationScore({metrics: {mutationScore: 0}})).toBe(0)
    })

    it('returns null when the score is absent / non-numeric / non-finite', () => {
        expect(extractMutationScore({metrics: {}})).toBeNull()
        expect(extractMutationScore({metrics: {mutationScore: '80'}})).toBeNull()
        expect(extractMutationScore({metrics: {mutationScore: Number.NaN}})).toBeNull()
        expect(extractMutationScore({metrics: {mutationScore: Number.POSITIVE_INFINITY}})).toBeNull()
    })

    it('returns null when the shape is wrong (no metrics / not an object)', () => {
        expect(extractMutationScore({})).toBeNull()
        expect(extractMutationScore({metrics: null})).toBeNull()
        expect(extractMutationScore(null)).toBeNull()
        expect(extractMutationScore('nope')).toBeNull()
    })
})

describe('extractMutationScore — derive from schema-1.0 mutants (stock json reporter)', () => {
    // Build a schema-1.0 report shape: { files: { <path>: { mutants: [{ status }] } } }.
    // The stock stryker `json` reporter emits NO top-level `.metrics`, so the gate must
    // compute the score from the per-file mutant tally (Stryker's own formula:
    //   detected = killed + timeout; valid = detected + survived + noCoverage;
    //   score = detected / valid * 100).
    function report(...statuses: string[]) {
        return {files: {'a.ts': {mutants: statuses.map((status) => ({status}))}}}
    }

    it('computes detected/valid*100 from mutant statuses (no metrics field)', () => {
        // 3 killed + 1 survived → detected 3, valid 4 → 75.
        expect(extractMutationScore(report('Killed', 'Killed', 'Killed', 'Survived'))).toBe(75)
    })

    it('all detected (killed/timeout) → 100', () => {
        expect(extractMutationScore(report('Killed', 'Timeout', 'Killed'))).toBe(100)
    })

    it('all undetected (survived/noCoverage) → 0', () => {
        expect(extractMutationScore(report('Survived', 'NoCoverage'))).toBe(0)
    })

    it('excludes CompileError/RuntimeError/Ignored/Pending from `valid`', () => {
        // 1 killed + 1 survived = 50; the four non-valid statuses must NOT move it.
        const score = extractMutationScore(
            report('Killed', 'Survived', 'CompileError', 'RuntimeError', 'Ignored', 'Pending')
        )
        expect(score).toBe(50)
    })

    it('returns null when there are zero VALID mutants (only ignored/errored)', () => {
        expect(extractMutationScore(report('CompileError', 'RuntimeError', 'Ignored', 'Pending'))).toBeNull()
    })

    it('tallies status strings case-insensitively', () => {
        // killed, KILLED, Survived → detected 2, valid 3 → 66.67.
        expect(extractMutationScore(report('killed', 'KILLED', 'Survived'))).toBeCloseTo(200 / 3, 10)
    })

    it('aggregates across multiple files', () => {
        const multi = {
            files: {
                'a.ts': {mutants: [{status: 'Killed'}, {status: 'Survived'}]},
                'b.ts': {mutants: [{status: 'Killed'}, {status: 'Timeout'}]},
            },
        }
        // detected = 3 (2 killed + 1 timeout), valid = 4 → 75.
        expect(extractMutationScore(multi)).toBe(75)
    })

    it('prefers a finite .metrics.mutationScore (fast path) even when files are present', () => {
        // metrics wins: 42 is returned, NOT the 100 the all-killed files would compute.
        const withBoth = {metrics: {mutationScore: 42}, ...report('Killed', 'Killed')}
        expect(extractMutationScore(withBoth)).toBe(42)
    })

    it('falls through to the mutant tally when .metrics.mutationScore is non-finite', () => {
        const withNaN = {metrics: {mutationScore: Number.NaN}, ...report('Killed', 'Survived')}
        expect(extractMutationScore(withNaN)).toBe(50)
    })

    it('ignores files whose `mutants` is missing or not an array', () => {
        const messy = {
            files: {
                'a.ts': {mutants: [{status: 'Killed'}, {status: 'Survived'}]},
                'b.ts': {}, // no mutants
                'c.ts': {mutants: 'nope'}, // wrong type
            },
        }
        expect(extractMutationScore(messy)).toBe(50)
    })
})

describe('parseCoverageSummary (dual-shape)', () => {
    it('parses the {pct} object shape', () => {
        const r = parseCoverageSummary({
            total: {
                lines: {pct: 90},
                branches: {pct: 80},
                functions: {pct: 70},
                statements: {pct: 60},
            },
        })
        expect(r).toEqual({lines: 90, branches: 80, functions: 70, statements: 60})
    })

    it('parses the bare-scalar shape', () => {
        const r = parseCoverageSummary({
            total: {lines: 90, branches: 80, functions: 70, statements: 60},
        })
        expect(r).toEqual({lines: 90, branches: 80, functions: 70, statements: 60})
    })

    it('returns null when any metric is missing', () => {
        expect(parseCoverageSummary({total: {lines: 90, branches: 80, functions: 70}})).toBeNull()
    })

    it('returns null on a wrong outer shape', () => {
        expect(parseCoverageSummary(null)).toBeNull()
        expect(parseCoverageSummary({})).toBeNull()
        expect(parseCoverageSummary({total: null})).toBeNull()
    })

    it('returns null on an out-of-range percentage (>100 or negative) — a corrupt metric is not a measurement', () => {
        expect(parseCoverageSummary({total: {lines: 101, branches: 80, functions: 70, statements: 60}})).toBeNull()
        expect(parseCoverageSummary({total: {lines: 90, branches: -1, functions: 70, statements: 60}})).toBeNull()
        expect(
            parseCoverageSummary({
                total: {lines: {pct: 250}, branches: {pct: 80}, functions: {pct: 70}, statements: {pct: 60}},
            })
        ).toBeNull()
    })
})

describe('resolveLocalBin + defaultLocalBinResolver against a REAL filesystem', () => {
    // Exercises the PRODUCTION resolver path — the real `pathExists` (fs.access),
    // the real walk-up, and the filesystem-root termination — none of which the
    // injected-predicate unit tests below touch. A regression in the production
    // wiring (wrong path segment, walk-up that never terminates) would pass every
    // mocked test yet break every gate; this is the only test that would catch it.
    let root: string
    let bare: string

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), 'factory-localbin-'))
        bare = await mkdtemp(join(tmpdir(), 'factory-nobin-'))
    })
    afterEach(async () => {
        await rm(root, {recursive: true, force: true})
        await rm(bare, {recursive: true, force: true})
    })

    it("finds a tool planted in a PARENT's node_modules/.bin, walking up from a nested cwd", async () => {
        const binPath = join(root, 'node_modules', '.bin', 'tsc')
        await mkdir(join(root, 'node_modules', '.bin'), {recursive: true})
        await writeFile(binPath, '#!/bin/sh\n')
        const nested = join(root, 'packages', 'app')
        await mkdir(nested, {recursive: true})

        expect(await resolveLocalBin(nested, 'tsc')).toBe(binPath)
        // defaultLocalBinResolver wires opts.cwd → the real resolveLocalBin/pathExists.
        expect(await defaultLocalBinResolver('tsc', {cwd: nested})).toBe(binPath)
    })

    it('returns null when no node_modules/.bin holds the tool up to the filesystem root (real termination)', async () => {
        expect(await resolveLocalBin(bare, 'vitest')).toBeNull()
        expect(await defaultLocalBinResolver('vitest', {cwd: bare})).toBeNull()
    })
})

describe('resolveLocalBin (walk-up node_modules/.bin)', () => {
    const existsIn = (paths: readonly string[]): ((p: string) => Promise<boolean>) => {
        const set = new Set(paths)
        return (p: string) => Promise.resolve(set.has(p))
    }

    it("resolves the bin in the cwd's own node_modules/.bin", async () => {
        const bin = '/repo/wt/node_modules/.bin/vitest'
        expect(await resolveLocalBin('/repo/wt', 'vitest', existsIn([bin]))).toBe(bin)
    })

    it("walks up to a parent's node_modules/.bin (monorepo/workspace root)", async () => {
        const bin = '/repo/node_modules/.bin/vitest'
        expect(await resolveLocalBin('/repo/packages/app', 'vitest', existsIn([bin]))).toBe(bin)
    })

    it('returns null when no node_modules/.bin holds the tool up to the root', async () => {
        expect(await resolveLocalBin('/repo/wt', 'vitest', existsIn([]))).toBeNull()
    })
})

describe('Default command tools: local-bin resolution + test-gate coverage', () => {
    // NB: brace body — a bare `() => execMock.mockReset()` RETURNS the mock, which
    // vitest would register as a teardown callback and invoke (see the probe describe).
    beforeEach(() => {
        execMock.mockReset()
    })

    const found =
        (bin: string): LocalBinResolver =>
        () =>
            Promise.resolve(bin)
    const missing: LocalBinResolver = () => Promise.resolve(null)
    const lastCall = (): readonly [string, readonly string[] | undefined] => {
        const call = at(execMock.mock.calls, execMock.mock.calls.length - 1)
        return [call[0], call[1]]
    }

    it('DefaultTscTool execs the resolved local tsc with --noEmit (never npx)', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultTscTool(found('/wt/node_modules/.bin/tsc')).typecheck({cwd: '/wt'})
        const [cmd, args] = lastCall()
        expect(cmd).toBe('/wt/node_modules/.bin/tsc')
        expect(args).toEqual(['--noEmit'])
    })

    it('DefaultTscTool FAILS CLOSED (no exec, never npx) when no local bin exists', async () => {
        // The whole reason this code exists: a bare `npx tsc` under corepack+pnpm
        // resolves a REMOTE registry decoy. So a missing local bin must NOT shell out
        // to npx — it returns a synthetic non-zero result that fails the gate closed,
        // naming the tool, without touching a subprocess or the network.
        const result = await new DefaultTscTool(missing).typecheck({cwd: '/wt'})
        expect(execMock).not.toHaveBeenCalled()
        expect(result.code).toBe(127)
        expect(result.stderr).toContain('tsc')
    })

    it('DefaultVitestTool DISABLES coverage on the diff-scoped test gate', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultVitestTool(found('/wt/node_modules/.bin/vitest')).run(['a.test.ts'], {
            cwd: '/wt',
        })
        const [cmd, args] = lastCall()
        expect(cmd).toBe('/wt/node_modules/.bin/vitest')
        expect(args).toEqual(['run', '--coverage.enabled=false', '--allowOnly=false', 'a.test.ts'])
    })

    it('DefaultVitestTool also FAILS CLOSED when no local vitest bin exists (never npx)', async () => {
        const result = await new DefaultVitestTool(missing).run([], {cwd: '/wt'})
        expect(execMock).not.toHaveBeenCalled()
        expect(result.code).toBe(127)
        expect(result.stderr).toContain('vitest')
    })

    it('DefaultEslintTool execs the resolved local eslint over `.` with zero warnings allowed', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultEslintTool(found('/wt/node_modules/.bin/eslint')).lint({cwd: '/wt'})
        const [cmd, args] = lastCall()
        expect(cmd).toBe('/wt/node_modules/.bin/eslint')
        expect(args).toEqual(['.', '--max-warnings', '0'])
    })

    it('DefaultStrykerTool execs the resolved local stryker with the mutate CSV', async () => {
        execMock.mockResolvedValue(res('')) // report read fails → absent; we assert only the argv
        await new DefaultStrykerTool(found('/wt/node_modules/.bin/stryker')).run(['a.ts', 'b.ts'], {
            cwd: '/wt',
        })
        const strykerCall = nonNull(execMock.mock.calls.find((c) => c[0].endsWith('stryker')))
        expect(strykerCall[0]).toBe('/wt/node_modules/.bin/stryker')
        expect(strykerCall[1]).toEqual(['run', '--mutate', 'a.ts,b.ts', '--cleanTempDir', 'always'])
    })

    it('DefaultStrykerTool escapes glob metacharacters in dynamic-route paths', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultStrykerTool(found('/wt/node_modules/.bin/stryker')).run(
            ['src/app/feedback/[token]/actions.ts'],
            {cwd: '/wt'}
        )
        const strykerCall = nonNull(execMock.mock.calls.find((c) => c[0].endsWith('stryker')))
        expect(strykerCall[1]).toEqual([
            'run',
            '--mutate',
            'src/app/feedback/[[]token[]]/actions.ts',
            '--cleanTempDir',
            'always',
        ])
    })
})

describe('Stryker report freshness', () => {
    let cwd: string
    beforeEach(async () => {
        execMock.mockReset()
        cwd = await mkdtemp(join(tmpdir(), 'factory-stryker-fresh-'))
        await mkdir(join(cwd, 'reports/mutation'), {recursive: true})
        await writeFile(join(cwd, DefaultStrykerTool.REPORT_PATH), JSON.stringify({metrics: {mutationScore: 99}}))
    })
    afterEach(async () => {
        await rm(cwd, {recursive: true})
    })

    it.each([0, 1])(
        'does not reuse an earlier report when the next process exits %s without a report',
        async (code) => {
            execMock.mockResolvedValue(res('', code))
            const result = await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker')).run(['new.ts'], {cwd})
            expect(result.proc.code).toBe(code)
            expect(result.report).toEqual({report: 'absent'})
        }
    )

    it('a signal-killed run (code null) yields no report and never a reused score', async () => {
        execMock.mockResolvedValue(res('', null as unknown as number))
        const result = await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker')).run(['new.ts'], {cwd})
        expect(result.proc.code).toBeNull()
        expect(result.report).toEqual({report: 'absent'})
    })

    it('reports a stale report it cannot remove as evidence instead of throwing, without running stryker', async () => {
        await rm(join(cwd, DefaultStrykerTool.REPORT_PATH))
        await mkdir(join(cwd, DefaultStrykerTool.REPORT_PATH, 'nested'), {recursive: true}) // unlink → EISDIR/EPERM
        const result = await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker')).run(['new.ts'], {cwd})
        expect(result.report).toMatchObject({
            report: 'stale',
            error: expect.stringContaining('mutation.json') as string,
        })
        expect(result.proc.code).toBeNull()
        expect(execMock).not.toHaveBeenCalled()
    })

    it('disables pnpm verify-deps inside the stryker sandbox, letting configured gateEnv override', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker')).run(['new.ts'], {cwd})
        expect(at(execMock.mock.calls, 0)[2]).toEqual({
            cwd,
            env: {pnpm_config_verify_deps_before_run: 'false'},
            timeoutMs: MUTATION_TIMEOUT_MS,
        })
        await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker'), {
            pnpm_config_verify_deps_before_run: 'install',
        }).run(['new.ts'], {cwd})
        expect(at(execMock.mock.calls, 1)[2]).toEqual({
            cwd,
            env: {pnpm_config_verify_deps_before_run: 'install'},
            timeoutMs: MUTATION_TIMEOUT_MS,
        })
    })

    it('accepts a freshly produced score even when the configured threshold makes Stryker exit nonzero', async () => {
        execMock.mockImplementation(async () => {
            await writeFile(join(cwd, DefaultStrykerTool.REPORT_PATH), JSON.stringify({metrics: {mutationScore: 82}}))
            return res('', 1)
        })
        const result = await new DefaultStrykerTool(() => Promise.resolve('/fake/stryker')).run(['new.ts'], {cwd})
        expect(result.report).toEqual({report: 'present', mutationScore: 82, survivors: []})
    })
})

describe('gate env injection (CI parity — quality.gateEnv)', () => {
    beforeEach(() => {
        execMock.mockReset()
    })

    const found =
        (bin: string): LocalBinResolver =>
        () =>
            Promise.resolve(bin)
    const lastOpts = (): Record<string, unknown> => {
        const call = at(execMock.mock.calls, execMock.mock.calls.length - 1)
        return (call[2] ?? {}) as Record<string, unknown>
    }

    const GATE_ENV = {NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54321'}

    it('a runTool-backed tool (vitest) spawns with the injected env merged', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultVitestTool(found('/wt/node_modules/.bin/vitest'), GATE_ENV).run([], {
            cwd: '/wt',
        })
        expect(lastOpts()).toEqual({cwd: '/wt', env: GATE_ENV, timeoutMs: GATE_TIMEOUT_MS})
    })

    it('DefaultBuildTool spawns `npm run build` with the injected env', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultBuildTool(GATE_ENV).build({cwd: '/wt'})
        const [cmd, args] = [at(execMock.mock.calls, 0)[0], at(execMock.mock.calls, 0)[1]]
        expect(cmd).toBe('npm')
        expect(args).toEqual(['run', 'build'])
        expect(lastOpts()).toEqual({cwd: '/wt', env: GATE_ENV, timeoutMs: GATE_TIMEOUT_MS})
    })

    it('DefaultBuildTool runs the build with pnpm in a pnpm worktree', async () => {
        const wt = await mkdtemp(join(tmpdir(), 'factory-build-'))
        try {
            await writeFile(join(wt, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
            execMock.mockResolvedValue(res(''))
            await new DefaultBuildTool(GATE_ENV).build({cwd: wt})
            expect(at(execMock.mock.calls, 0)[0]).toBe('pnpm')
            expect(at(execMock.mock.calls, 0)[1]).toEqual(['run', 'build'])
        } finally {
            await rm(wt, {recursive: true, force: true})
        }
    })

    it('DefaultArgvRunner spawns the security command with the injected env', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultArgvRunner(GATE_ENV).run(['semgrep', '--config', 'auto'], {cwd: '/wt'})
        const [cmd, args] = [at(execMock.mock.calls, 0)[0], at(execMock.mock.calls, 0)[1]]
        expect(cmd).toBe('semgrep')
        expect(args).toEqual(['--config', 'auto'])
        expect(lastOpts()).toEqual({cwd: '/wt', env: GATE_ENV, timeoutMs: GATE_TIMEOUT_MS})
    })

    it('defaultGateTools(env) bakes the env into every spawning tool (build proof)', async () => {
        execMock.mockResolvedValue(res(''))
        const tools = defaultGateTools(GATE_ENV)
        await tools.build.build({cwd: '/wt'})
        expect(lastOpts()).toEqual({cwd: '/wt', env: GATE_ENV, timeoutMs: GATE_TIMEOUT_MS})
    })

    it('defaults to an empty env when none is configured (no surprise vars)', async () => {
        execMock.mockResolvedValue(res(''))
        await new DefaultBuildTool().build({cwd: '/wt'})
        expect(lastOpts()).toEqual({cwd: '/wt', env: {}, timeoutMs: GATE_TIMEOUT_MS})
    })

    it('tsc and eslint run under the gate timeout and report a timeout as timedOut', async () => {
        execMock.mockResolvedValue({...res('', 1), code: null, timedOut: true})
        const typed = await new DefaultTscTool(found('/wt/node_modules/.bin/tsc')).typecheck({cwd: '/wt'})
        expect(lastOpts()).toEqual({cwd: '/wt', env: {}, timeoutMs: GATE_TIMEOUT_MS})
        expect(typed.timedOut).toBe(true)
        const linted = await new DefaultEslintTool(found('/wt/node_modules/.bin/eslint')).lint({cwd: '/wt'})
        expect(lastOpts()).toEqual({cwd: '/wt', env: {}, timeoutMs: GATE_TIMEOUT_MS})
        expect(linted.timedOut).toBe(true)
    })

    it('coverage commands run under the gate timeout; the limits are 60 and 120 minutes', async () => {
        execMock.mockResolvedValue(res('', 1))
        await new DefaultCoverageTool().measure({kind: 'argv', argv: ['pnpm', 'coverage']}, {cwd: '/wt'})
        expect(lastOpts()).toEqual({cwd: '/wt', env: {}, timeoutMs: GATE_TIMEOUT_MS})
        await new DefaultCoverageTool(found('/wt/node_modules/.bin/vitest')).measure(
            {kind: 'vitest', args: ['run', '--coverage']},
            {cwd: '/wt'}
        )
        expect(lastOpts()).toEqual({cwd: '/wt', env: {}, timeoutMs: GATE_TIMEOUT_MS})
        expect([GATE_TIMEOUT_MS, MUTATION_TIMEOUT_MS]).toEqual([60 * 60_000, 120 * 60_000])
    })

    it('a finished command carries no timedOut flag', async () => {
        execMock.mockResolvedValue(res('', 1))
        const out = await new DefaultBuildTool().build({cwd: '/wt'})
        expect('timedOut' in out).toBe(false)
    })
})

describe('DefaultGitProbe.commits (oldest-first + merge first-parent + tag)', () => {
    beforeEach(() => {
        // NB: a brace body — `() => execMock.mockReset()` would RETURN the mock, which
        // vitest registers as a teardown callback and invokes (a bare exec()) at cleanup.
        execMock.mockReset()
    })

    /**
     * Script the git calls the probe makes. `shasNewestFirst` is what `git log`
     * emits; `parents`/`files`/`message` are keyed by sha.
     */
    function scriptGit(spec: {
        shasNewestFirst: string[]
        parents: Record<string, string>
        files: Record<string, string[]>
        message: Record<string, string>
    }): void {
        execMock.mockImplementation((_cmd: string, args: readonly string[] = []) => {
            const a = args.join(' ')
            if (a.startsWith('log --format=%H')) {
                return Promise.resolve(res(spec.shasNewestFirst.join('\n')))
            }
            if (a.startsWith('show -s --format=%P')) {
                const sha = at(args, args.length - 1)
                return Promise.resolve(res(spec.parents[sha] ?? ''))
            }
            if (a.startsWith('diff-tree')) {
                const sha = at(args, args.length - 1) // last arg is the commit in both shapes
                return Promise.resolve(res((spec.files[sha] ?? []).join('\n')))
            }
            if (a.startsWith('log -1 --format=%s%n%b')) {
                const sha = at(args, args.length - 1)
                return Promise.resolve(res(spec.message[sha] ?? ''))
            }
            throw new Error(`unexpected git call: git ${a}`)
        })
    }

    it('reverses git log to OLDEST-FIRST and detects the [task-id] tag', async () => {
        scriptGit({
            shasNewestFirst: ['c3', 'c2', 'c1'],
            parents: {c1: 'p0', c2: 'c1', c3: 'c2'},
            files: {c1: ['a.test.ts'], c2: ['a.ts'], c3: ['b.ts']},
            message: {c1: 'test [T1]', c2: 'impl [T1]', c3: 'chore no tag'},
        })
        const probe = new DefaultGitProbe()
        const out = await probe.commits('base', 'T1', {cwd: '/wt'})

        expect(out.map((c) => c.sha)).toEqual(['c1', 'c2', 'c3']) // oldest-first
        expect(out.map((c) => c.tagged)).toEqual([true, true, false])
        expect(at(out, 0).files).toEqual(['a.test.ts'])
    })

    it('classifies a merge against its FIRST parent (parentCount > 1)', async () => {
        // m is a merge of first-parent f1 and second-parent f2.
        scriptGit({
            shasNewestFirst: ['m'],
            parents: {m: 'f1 f2'},
            files: {m: ['merged.ts']},
            message: {m: 'merge [T1]'},
        })
        const probe = new DefaultGitProbe()
        const out = await probe.commits('base', 'T1', {cwd: '/wt'})

        expect(out).toHaveLength(1)
        expect(at(out, 0).parentCount).toBe(2)
        expect(at(out, 0).files).toEqual(['merged.ts'])
        // The merge diff-tree was invoked with the FIRST parent (f1), not f2.
        const diffTreeCall = execMock.mock.calls.find((c) => c[1]?.join(' ').startsWith('diff-tree') ?? false)
        expect(diffTreeCall?.[1]).toContain('f1')
        expect(diffTreeCall?.[1]).not.toContain('f2')
    })

    it('throws LOUD when git log output is truncated', async () => {
        execMock.mockImplementation((_cmd, args: readonly string[] = []) => {
            if (args.join(' ').startsWith('log --format=%H')) {
                return Promise.resolve(res('c1', 0, true))
            }
            return Promise.resolve(res(''))
        })
        const probe = new DefaultGitProbe()
        await expect(probe.commits('base', 'T1', {cwd: '/wt'})).rejects.toThrow(/truncated/i)
    })
})

describe('DefaultGitProbe ref/diff probes', () => {
    beforeEach(() => {
        execMock.mockReset()
    })

    it('refExists answers from the rev-parse --verify exit code', async () => {
        execMock.mockResolvedValueOnce(res('abc\n')).mockResolvedValueOnce(res('', 1))
        const probe = new DefaultGitProbe()
        await expect(probe.refExists('origin/main', {cwd: '/wt'})).resolves.toBe(true)
        await expect(probe.refExists('gone', {cwd: '/wt'})).resolves.toBe(false)
        expect(execMock).toHaveBeenNthCalledWith(1, 'git', ['rev-parse', '--verify', '--quiet', 'origin/main'], {
            cwd: '/wt',
        })
    })

    it('treeSha resolves HEAD^{tree}; revParse throws on a non-zero exit', async () => {
        execMock.mockResolvedValueOnce(res('tree1\n')).mockResolvedValueOnce(res('', 128))
        const probe = new DefaultGitProbe()
        await expect(probe.treeSha({cwd: '/wt'})).resolves.toBe('tree1')
        await expect(probe.revParse('nope', {cwd: '/wt'})).rejects.toThrow(/rev-parse nope failed/)
    })

    it('changedFiles throws on a failed diff', async () => {
        execMock.mockResolvedValueOnce(res('', 128))
        await expect(new DefaultGitProbe().changedFiles('base', {cwd: '/wt'})).rejects.toThrow(/git diff vs base/)
    })

    it('commits throws when any per-commit git read fails', async () => {
        const failing = ['log --format=%H', 'show -s', 'diff-tree', 'log -1']
        for (const step of failing) {
            execMock.mockReset()
            execMock.mockImplementation((_cmd: string, args: readonly string[] = []) => {
                const a = args.join(' ')
                if (a.startsWith(step)) {
                    return Promise.resolve(res('', 1))
                }
                return Promise.resolve(res(a.startsWith('show -s') ? 'p1 p2' : 'c1'))
            })
            await expect(new DefaultGitProbe().commits('base', 'T1', {cwd: '/wt'})).rejects.toThrow(/failed/)
        }
        execMock.mockImplementation((_cmd: string, args: readonly string[] = []) => {
            const a = args.join(' ')
            if (a.startsWith('diff-tree')) {
                return Promise.resolve(res('', 1))
            }
            return Promise.resolve(res(a.startsWith('show -s') ? 'p1' : 'c1'))
        })
        await expect(new DefaultGitProbe().commits('base', 'T1', {cwd: '/wt'})).rejects.toThrow(/diff-tree failed/)
    })
})

describe('DefaultFsProbe against a real directory', () => {
    let dir: string
    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), 'fs-probe-'))
        await writeFile(join(dir, 'present.json'), '{}')
    })
    afterEach(async () => {
        await rm(dir, {recursive: true, force: true})
    })

    it('exists and existsAny resolve paths under cwd', async () => {
        const probe = new DefaultFsProbe()
        await expect(probe.exists('present.json', {cwd: dir})).resolves.toBe(true)
        await expect(probe.exists('absent.json', {cwd: dir})).resolves.toBe(false)
        await expect(probe.existsAny(['absent.json', 'present.json'], {cwd: dir})).resolves.toBe(true)
        await expect(probe.existsAny(['absent.json'], {cwd: dir})).resolves.toBe(false)
    })
})

describe('DefaultArgvRunner', () => {
    it('rejects an empty command', async () => {
        await expect(new DefaultArgvRunner().run([], {cwd: '/wt'})).rejects.toThrow(/empty command/)
    })
})
