import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {featureCommand} from './cli.js'
import {FeatureStore} from './store.js'
import {LockBusyError} from '../shared/file-lock.js'
import {existsSync, readFileSync} from 'node:fs'
import {specDir} from '../spec/paths.js'
import {validateFeatureSpec} from './schema.js'

const fake = vi.hoisted(() => ({
    root: '',
    sha: 'a'.repeat(40),
    resolve: vi.fn(),
    prd: vi.fn(),
    snapshot: vi.fn(),
    preflight: vi.fn(),
    clean: vi.fn(),
    diff: vi.fn<() => string>(),
    ancestor: vi.fn<() => boolean>(),
}))
vi.mock('../git/index.js', () => ({DefaultGitClient: vi.fn(), resolveRepo: () => Promise.resolve('owner/repo')}))
vi.mock('../spec/store.js', () => ({
    SpecStore: class {
        resolveByIssue = fake.resolve
    },
}))
vi.mock('../spec/gh.js', () => ({
    RealGhClient: class {
        fetchPrd = fake.prd
    },
}))
vi.mock('../git/base-branch.js', () => ({resolveBaseBranch: () => Promise.resolve('develop')}))
vi.mock('../spec/snapshot.js', () => ({repositorySnapshot: fake.snapshot}))
vi.mock('./preflight.js', () => ({assertFeatureEnvironment: fake.preflight}))
vi.mock('./runtime.js', () => ({
    LocalFeatureRuntime: class {
        now = () => '2026-09-07T00:00:00Z'
        checked = (_name: string, args: string[]) =>
            Promise.resolve(args.includes('--show-toplevel') ? fake.root : args[0] === 'diff' ? fake.diff() : fake.sha)
        head = () => Promise.resolve(fake.sha)
        clean = fake.clean
        ancestor = () => Promise.resolve(fake.ancestor())
        prepare = () => Promise.resolve(undefined)
        exempt = () => Promise.resolve(true)
        quota = () => Promise.resolve(undefined)
        checks = () => Promise.resolve({passed: true, observed: 1, details: []})
        removeSnapshot = () => Promise.resolve(undefined)
        featureBase = () => Promise.resolve(fake.sha)
        snapshot = () => Promise.resolve(join(fake.root, 'review'))
        databaseChanged = () => Promise.resolve(false)
    },
}))

let dir = '',
    dataDir = '',
    output = '',
    errors = ''
beforeEach(async () => {
    vi.clearAllMocks()
    dir = await mkdtemp(join(tmpdir(), 'feature-cli-'))
    dataDir = join(dir, 'data')
    fake.root = dir
    vi.stubEnv('CLAUDE_PLUGIN_DATA', dataDir)
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'owner-session')
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        output += String(chunk)
        return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        errors += String(chunk)
        return true
    })
    output = ''
    errors = ''
    fake.clean.mockResolvedValue(true)
    fake.diff.mockReturnValue('value.ts')
    fake.ancestor.mockReturnValue(true)
    fake.preflight.mockResolvedValue(undefined)
    const spec = validateFeatureSpec({
        version: 2,
        revision: 1,
        base_sha: fake.sha,
        contracts: {},
        prd: {issue_number: 1, title: 'Value', body: '- Return a value.', labels: [], body_truncated: false},
        spec_md: 'Return a value.',
        tasks: [
            {
                task_id: 'value',
                slice_id: 'slice',
                requirement_ids: ['R1'],
                title: 'Return value',
                description: 'Return the requested value.',
                files: ['value.ts'],
                acceptance_criteria: ['Return a value.'],
                tests_to_write: ['Assert the value.'],
                depends_on: [],
                risk_tier: 'low',
                risk_rationale: 'Local value',
            },
        ],
    })
    const path = specDir(join(dataDir, 'v2'), 'owner/repo', '1-value')
    await mkdir(path, {recursive: true})
    await writeFile(join(path, 'feature.json'), JSON.stringify(spec))
    fake.resolve.mockResolvedValue({spec_id: '1-value'})
    fake.prd.mockResolvedValue(spec.prd)
    fake.snapshot.mockResolvedValue({base_sha: fake.sha, contracts: {}})
})
afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(dir, {recursive: true})
})
const call = (name: string, ...args: string[]) => featureCommand(name).run(args)

describe('v2 CLI contract', () => {
    describe('while a check holds the repository lock', () => {
        const marker = () => join(dataDir, 'runs-v2', 'run', 'stop-requested')
        const state = () => readFileSync(join(dataDir, 'runs-v2', 'run', 'state.json'), 'utf8')
        const hold = () =>
            vi.spyOn(FeatureStore.prototype, 'withRepo').mockRejectedValue(new LockBusyError('owner/repo'))

        it('next-action waits, resume and cancel refuse without a state change', async () => {
            expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
            const before = state()
            hold()
            output = ''
            expect(await call('next-action', '--run', 'run', '--driver', 'driver')).toBe(0)
            expect(JSON.parse(output)).toEqual({
                kind: 'wait',
                run_id: 'run',
                reason: 'the repository lock is held by a running check',
                retry_after_seconds: 30,
            })
            await expect(call('resume', '--run', 'run', '--recover')).rejects.toThrow(
                'run is busy; retry when the current check finishes'
            )
            await expect(call('run', 'cancel', '--run', 'run')).rejects.toThrow('run is busy')
            expect(state()).toBe(before)
        })

        it('stop leaves a request that the next advance honours, then clears', async () => {
            expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
            const held = hold()
            output = ''
            expect(await call('run', 'stop', '--run', 'run')).toBe(0)
            expect(output).toBe('stop requested; the run parks when the current check finishes\n')
            expect(existsSync(marker())).toBe(true)
            held.mockRestore()
            output = ''
            expect(await call('next-action', '--run', 'run', '--driver', 'driver')).toBe(0)
            const parked = JSON.parse(output) as {kind: string; reason: string}
            expect(parked.kind).toBe('park')
            expect(parked.reason).toContain('Explicit stop')
            expect(existsSync(marker())).toBe(false)
            expect((await new FeatureStore(dataDir).read('run')).stop_reason?.kind).toBe('operator')
        })

        it('resume clears a stale stop request; an idle stop leaves none', async () => {
            expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
            expect(await call('run', 'stop', '--run', 'run')).toBe(0)
            expect(existsSync(marker())).toBe(false)
            await new FeatureStore(dataDir).requestStop('run')
            expect(await call('resume', '--run', 'run')).toBe(0)
            expect(existsSync(marker())).toBe(false)
            output = ''
            expect(await call('next-action', '--run', 'run', '--driver', 'driver')).toBe(0)
            expect((JSON.parse(output) as {kind: string}).kind).not.toBe('park')
        })

        it('a busy stop of a terminal run is refused and leaves no request', async () => {
            expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
            expect(await call('run', 'cancel', '--run', 'run')).toBe(0)
            hold()
            await expect(call('run', 'stop', '--run', 'run')).rejects.toThrow('terminal run cannot be stopped')
            expect(existsSync(marker())).toBe(false)
        })
    })

    it('refuses next-action and resume from a session rooted in another repository', async () => {
        expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
        fake.root = join(dir, 'elsewhere')
        await mkdir(fake.root)
        expect(await call('next-action', '--run', 'run', '--driver', 'driver')).toBe(2)
        expect(errors).toContain('belongs to')
        expect(await call('resume', '--run', 'run', '--recover')).toBe(2)
    })

    it('hands run ownership to the session that drives next-action or resume', async () => {
        expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
        const store = new FeatureStore(dataDir)
        vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'second-session')
        expect(await call('next-action', '--run', 'run', '--driver', 'driver')).toBe(0)
        expect((await store.read('run')).owner_session).toBe('second-session')
        vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'third-session')
        await call('run', 'stop', '--run', 'run')
        expect(await call('resume', '--run', 'run', '--recover')).toBe(0)
        const run = await store.read('run')
        expect(run.owner_session).toBe('third-session')
        expect(run.audit.filter((row) => row.event === 'owner session changed').map((row) => row.details)).toEqual([
            {from: 'owner-session', to: 'second-session'},
            {from: 'second-session', to: 'third-session'},
        ])
    })

    it('creates a fresh run with persisted flags, lists it, dispatches, stops and recovers', async () => {
        expect(
            await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship', '--e2e', '--ignore-quota')
        ).toBe(0)
        expect(fake.preflight).toHaveBeenCalledOnce()
        const store = new FeatureStore(dataDir)
        expect(await store.read('run')).toMatchObject({
            ship_mode: 'no-ship',
            e2e: true,
            ignore_quota: true,
            owner_session: 'owner-session',
        })
        output = ''
        expect(await call('state', '--list')).toBe(0)
        expect(JSON.parse(output)).toMatchObject([{run_id: 'run'}])
        output = ''
        await call('next-action', '--run', 'run', '--driver', 'driver')
        const action = JSON.parse(output) as {attempt: {id: string; spec_digest: string}; staged: {implementer: string}}
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        expect(action.staged.implementer).toBe(join(dataDir, 'staged-v2', 'run', action.attempt.id, 'implementer.json'))
        await writeFile(
            action.staged.implementer,
            JSON.stringify({
                attempt_id: action.attempt.id,
                spec_digest: action.attempt.spec_digest,
                head_sha: fake.sha,
                status: 'needs-context',
                message: 'Which value?',
            })
        )
        // User decision 3: self-heal. The implementer's question routes to spec repair; its question parks.
        output = ''
        await call('next-action', '--run', 'run', '--driver', 'driver')
        const repair = JSON.parse(output) as {attempt: {stage: string}; staged: {'spec-generator': string}}
        expect(repair.attempt.stage).toBe('spec-repair')
        await writeFile(
            repair.staged['spec-generator'],
            JSON.stringify({status: 'needs-context', message: 'Which value?'})
        )
        await call('next-action', '--run', 'run', '--driver', 'driver')
        await call('resume', '--run', 'run', '--answer', 'Use 5')
        await call('next-action', '--run', 'run', '--driver', 'next-driver')
        await call('run', 'stop', '--run', 'run')
        output = ''
        await call('state', '--run', 'run', '--ledger')
        expect(output).toContain('Use 5')
        expect(output).toContain(
            'In flight: spec-repair [spec-generator] issued 2026-09-07T00:00:00Z (0m ago). Staged results: 0/1.'
        )
        expect(output).toContain('Next: factory resume --run run --recover')
        await call('resume', '--run', 'run', '--recover')
        output = ''
        await call('state', '--run', 'run', '--ledger')
        expect(output).toContain('Next: factory next-action --run run --driver <session>')
        await call('run', 'cancel', '--run', 'run')
        output = ''
        await call('state', '--run', 'run')
        expect(JSON.parse(output)).toMatchObject({status: 'cancelled'})
    })
    it('persists a local ship mode and rejects conflicting or malformed ship flags', async () => {
        expect(await call('run', 'create', '--issue', '1', '--run-id', 'both', '--no-ship', '--local')).toBe(2)
        expect(await call('run', 'create', '--issue', '1', '--run-id', 'local', '--local', '--ignore-quota')).toBe(0)
        expect(await new FeatureStore(dataDir).read('local')).toMatchObject({ship_mode: 'local'})
        expect(await call('resume', '--run', 'local', '--ship', 'merge')).toBe(2)
        expect(await call('resume', '--run', 'local', '--ship', 'live')).toBe(0)
        await expect(call('resume', '--run', 'local', '--accept')).rejects.toThrow('--accept requires --answer')
        expect(await new FeatureStore(dataDir).read('local')).toMatchObject({ship_mode: 'live'})
    })
    it('resume --ignore-quota turns quota pacing off for the run', async () => {
        expect(await call('run', 'create', '--issue', '1', '--run-id', 'paced')).toBe(0)
        expect(await new FeatureStore(dataDir).read('paced')).toMatchObject({ignore_quota: false})
        expect(await call('resume', '--run', 'paced', '--ignore-quota')).toBe(0)
        expect(await new FeatureStore(dataDir).read('paced')).toMatchObject({ignore_quota: true})
    })
    it('creates a debug review from a committed diff without authorizing merge', async () => {
        expect(await call('debug', 'create', '--base', 'develop', '--run-id', 'debug', '--ignore-quota')).toBe(0)
        const run = await new FeatureStore(dataDir).read('debug')
        expect(run).toMatchObject({debug: true, ship_mode: 'no-ship', accepted_sha: fake.sha})
        expect(run.spec.tasks[0]?.files).toEqual(['value.ts'])
        expect(fake.preflight).not.toHaveBeenCalled()
        output = ''
        await call('next-action', '--run', 'debug', '--driver', 'driver')
        expect(JSON.parse(output)).toMatchObject({kind: 'execute', attempt: {stage: 'feature-review'}})
    })
    it.each(['dirty', 'empty'])('rejects a non-reviewable debug diff: %s', async (kind) => {
        if (kind === 'dirty') {
            fake.clean.mockResolvedValue(false)
        } else {
            fake.diff.mockReturnValue('')
        }
        await expect(call('debug', 'create', '--base', 'develop')).rejects.toThrow(
            kind === 'dirty' ? 'commit or stash' : 'nonempty'
        )
        expect(await new FeatureStore(dataDir).list()).toEqual([])
    })
    it.each(['missing', 'changed-prd', 'changed-base', 'protection'])(
        'refuses unusable reviewed inputs: %s',
        async (kind) => {
            if (kind === 'missing') {
                fake.resolve.mockResolvedValue(undefined)
            }
            if (kind === 'changed-prd') {
                fake.prd.mockResolvedValue({body: 'changed'})
            }
            if (kind === 'changed-base') {
                fake.snapshot.mockResolvedValue({base_sha: 'b'.repeat(40), contracts: {}})
            }
            if (kind === 'protection') {
                fake.preflight.mockRejectedValue(new Error('protection missing'))
            }
            await expect(call('run', 'create', '--issue', '1')).rejects.toThrow()
            expect(await new FeatureStore(dataDir).list()).toEqual([])
        }
    )
    describe('when the base moved after spec review', () => {
        const NEW_BASE = 'b'.repeat(40)
        const stored = () =>
            readFileSync(join(specDir(join(dataDir, 'v2'), 'owner/repo', '1-value'), 'feature.json'), 'utf8')
        beforeEach(() => {
            fake.snapshot.mockResolvedValue({base_sha: NEW_BASE, contracts: {}})
        })

        it.each([
            ['a task file', 'value.ts', 'changed value.ts'],
            ['a file under a task entry', 'value.ts/inner.ts', 'changed value.ts/inner.ts'],
            ['the gate contract', '.factory/gates.json', 'changed .factory/gates.json'],
        ])('refuses when the change touches %s', async (_label, changed, message) => {
            fake.diff.mockReturnValue(`other.ts\n${changed}`)
            await expect(call('run', 'create', '--issue', '1')).rejects.toThrow(message)
            expect(await new FeatureStore(dataDir).list()).toEqual([])
        })

        it('refuses when the reviewed base is not an ancestor of the current one', async () => {
            fake.ancestor.mockReturnValue(false)
            fake.diff.mockReturnValue('other.ts')
            await expect(call('run', 'create', '--issue', '1')).rejects.toThrow('base changed after spec review')
            expect(await new FeatureStore(dataDir).list()).toEqual([])
        })

        it('creates the run at the current base when the change is unrelated', async () => {
            fake.diff.mockReturnValue('other.ts\nCLAUDE.md')
            fake.snapshot.mockResolvedValue({base_sha: NEW_BASE, contracts: {'CLAUDE.md': 'current rules'}})
            const before = stored()
            expect(await call('run', 'create', '--issue', '1', '--run-id', 'run', '--no-ship')).toBe(0)
            const run = await new FeatureStore(dataDir).read('run')
            expect(run.spec.base_sha).toBe(NEW_BASE)
            expect(run.spec.contracts).toEqual({'CLAUDE.md': 'current rules'})
            expect([run.accepted_sha, run.task_base_sha, run.slice_base_sha]).toEqual([NEW_BASE, NEW_BASE, NEW_BASE])
            expect(stored()).toBe(before)
        })
    })
    it('rejects malformed flags and unsupported operations while retaining help', async () => {
        expect(await call('run', '--help')).toBe(0)
        expect(output).toContain('Factory v2')
        expect(await call('run', 'reset')).toBe(2)
        expect(await call('run', 'create', '--issue', '0')).toBe(2)
        expect(await call('run', 'create', '--issue', '1', '--supersede')).toBe(2)
        expect(await call('next-action', '--run', 'run', '--driver', 'driver', '--results', 'x.json')).toBe(2)
        expect(await call('debug', 'unsupported', '--run-id', 'run')).toBe(2)
    })
})
