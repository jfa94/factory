import {appendFile, mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink} from 'node:fs/promises'
import {dirname, isAbsolute, join} from 'node:path'
import {tmpdir} from 'node:os'
import {afterEach, describe, expect, it, vi} from 'vitest'
import fc from 'fast-check'
import {exec, execOrThrow, type ExecResult} from '../shared/exec.js'
import {at} from '../shared/assert.js'
import {decideFeatureGuard, decideFeatureStop} from '../hooks/feature-guards.js'
import {fileURLToPath} from 'node:url'
import {defaultConfig} from '../config/schema.js'
import {FeatureStore} from './store.js'
import {FeatureEngine} from './engine.js'
import {LocalFeatureRuntime} from './runtime.js'
import {TransientFailure} from './ports.js'
import {digest, validateFeatureSpec, type FeatureAction, type FeatureResult} from './schema.js'
import {readBrief} from './test-fixtures.js'

const dirs: string[] = []
afterEach(async () => {
    for (const path of dirs.splice(0)) {
        await rm(path, {recursive: true})
    }
})
const git = async (cwd: string, ...args: string[]) => (await execOrThrow('git', args, {cwd})).stdout.trim()

async function fixture(
    mode: 'live' | 'no-ship' | 'local' = 'no-ship',
    exempt = true,
    identity: {issue_number: number} | {linear_id: string} = {issue_number: 17}
) {
    const dir = await mkdtemp(join(tmpdir(), 'feature-v2-'))
    dirs.push(dir)
    const root = join(dir, 'repo'),
        remote = join(dir, 'remote.git')
    await mkdir(root)
    await git(root, 'init', '-b', 'develop')
    await git(root, 'config', 'user.name', 'Fixture')
    await git(root, 'config', 'user.email', 'fixture@example.invalid')
    await git(root, 'config', 'commit.gpgsign', 'false')
    await git(root, 'init', '--bare', remote)
    await git(root, 'remote', 'add', 'origin', remote)
    await mkdir(join(root, '.factory'))
    const gates = Object.fromEntries(
        ['test', 'tdd', 'type', 'lint', 'build', 'coverage', 'mutation', 'sast'].map((id) => [
            id,
            id === 'test'
                ? {contracted: true, command: 'npm run test'}
                : {contracted: false, reason: 'plain JavaScript fixture'},
        ])
    )
    await writeFile(join(root, '.factory/gates.json'), JSON.stringify({version: 1, stack: 'npm', gates}))
    await writeFile(join(root, '.gitignore'), '.claude/\nnode_modules/\n')
    await writeFile(
        join(root, 'package.json'),
        JSON.stringify({type: 'module', scripts: {test: 'node --test'}, factory: {tddExempt: exempt}})
    )
    await writeFile(join(root, 'value.js'), 'export const value = 0\n')
    await writeFile(
        join(root, 'value.test.js'),
        "import {test} from 'node:test'\nimport {ok} from 'node:assert/strict'\nimport {value} from './value.js'\ntest('value is nonnegative', () => ok(value >= 0))\n"
    )
    await git(root, 'add', '.')
    await git(root, 'commit', '-m', 'fixture baseline')
    await git(root, 'push', '-u', 'origin', 'develop')
    const sha = await git(root, 'rev-parse', 'HEAD')
    const task = (id: string, depends_on: string[]) => ({
        task_id: id,
        slice_id: id,
        requirement_ids: ['R1'],
        title: `Deliver value ${id}`,
        description: 'Update the value with an independently tested checkpoint.',
        files: ['value.js', 'value.test.js', 'double.js', 'double.test.js', 'README.md', 'notes.md'],
        acceptance_criteria: ['Value is available and tests pass.'],
        tests_to_write: ['Test the updated value.'],
        depends_on,
        risk_tier: 'low',
        risk_rationale: 'Local example',
    })
    const spec = validateFeatureSpec({
        version: 2,
        revision: 1,
        base_sha: sha,
        contracts: {},
        prd: {
            ...identity,
            title: 'Deliver values',
            body: '- Value is available and tests pass.',
            labels: [],
            body_truncated: false,
        },
        spec_md: 'Two ordered slices share the value interface.',
        tasks: [task('first', []), task('second', ['first'])],
    })
    const store = new FeatureStore(join(dir, 'data'))
    const runtime = new LocalFeatureRuntime(defaultConfig(), {
        read: () => Promise.reject(new Error('quota disabled')),
    })
    const deliveries: string[] = []
    runtime.mergedDelivery = () => Promise.resolve(undefined)
    runtime.closeIssue = () => Promise.resolve()
    runtime.deliver = async (run) => {
        const head = await runtime.head(run.worktree)
        await git(run.worktree, 'push', '-u', 'origin', `HEAD:refs/heads/${run.branch}`)
        deliveries.push(head)
        return {
            kind: run.ship_mode === 'no-ship' ? 'review' : 'pending',
            number: 1,
            url: 'https://example.invalid/pr/1',
            head,
        }
    }
    const engine = new FeatureEngine(store, runtime)
    const run = await engine.create({
        runId: 'run',
        repo: 'example/app',
        root,
        spec,
        baseBranch: 'develop',
        remote: 'origin',
        ignoreQuota: true,
        shipMode: mode,
    })
    return {dir, root, store, runtime, engine, run, deliveries}
}

function result(action: FeatureAction, extra: Partial<FeatureResult> = {}): FeatureResult {
    if (action.kind !== 'execute') {
        throw new Error(`expected execute, got ${JSON.stringify(action)}`)
    }
    return {status: 'done', ...extra}
}

type Fixture = Awaited<ReturnType<typeof fixture>>

/** Switch the fixture to the native Vitest gate, re-basing the run before the feature worktree exists. */
async function nativeVitest(f: Fixture, extra: Record<string, string> = {}): Promise<void> {
    await symlink(fileURLToPath(new URL('../../node_modules', import.meta.url)), join(f.root, 'node_modules'), 'dir')
    const contract = JSON.parse(await readFile(join(f.root, '.factory/gates.json'), 'utf8')) as {
        gates: Record<string, unknown>
    }
    contract.gates.test = {contracted: true}
    await writeFile(join(f.root, '.factory/gates.json'), JSON.stringify(contract))
    const files: Record<string, string> = {
        'value.test.js':
            "import {test, expect} from 'vitest'\nimport {value} from './value.js'\ntest('value is nonnegative', () => expect(value).toBeGreaterThanOrEqual(0))\n",
        ...extra,
    }
    for (const [path, body] of Object.entries(files)) {
        await writeFile(join(f.root, path), body)
    }
    await git(f.root, 'add', '.factory/gates.json', ...Object.keys(files))
    await git(f.root, 'commit', '-m', 'configure native test runner')
    const run = await f.store.read('run')
    run.accepted_sha = run.task_base_sha = run.slice_base_sha = await git(f.root, 'rev-parse', 'HEAD')
    run.spec.base_sha = run.accepted_sha
    run.spec_digest = digest(run.spec)
    await f.store.write(run)
}

async function commit(worktree: string, files: Record<string, string>, message: string): Promise<void> {
    for (const [path, body] of Object.entries(files)) {
        await mkdir(dirname(join(worktree, path)), {recursive: true})
        await writeFile(join(worktree, path), body)
    }
    await git(worktree, 'add', ...Object.keys(files))
    await git(worktree, 'commit', '-m', message)
}

function executing(action: FeatureAction, stage: string) {
    if (action.kind !== 'execute' || action.attempt.stage !== stage) {
        throw new Error(`expected ${stage}, got ${JSON.stringify(action)}`)
    }
    return action
}

/** Write each role's agent-shaped part (its own claims, no identity) to the in-flight staged paths. */
async function stage(f: Fixture, response: FeatureResult): Promise<Record<string, string>> {
    const attempt = (await f.store.read('run')).in_flight
    if (!attempt) {
        throw new Error('nothing in flight')
    }
    const paths = await f.store.stage('run', attempt)
    for (const [role, path] of Object.entries(paths)) {
        const {reviews, ...rest} = response
        const part = reviews ? {...rest, claims: reviews.find((row) => row.reviewer === role)?.claims} : rest
        await writeFile(path, JSON.stringify(part))
    }
    return paths
}
async function submit(f: Fixture, response: FeatureResult): Promise<FeatureAction> {
    await stage(f, response)
    return new FeatureEngine(f.store, f.runtime).advance('run')
}

async function respond(f: Fixture, action: FeatureAction, noChange = false): Promise<FeatureAction> {
    if (action.kind !== 'execute') {
        return action
    }
    const {attempt} = action
    const response = result(action)
    if (attempt.stage === 'implement') {
        if (noChange) {
            response.status = 'already-satisfied'
        } else {
            const run = await f.store.read('run')
            const value = run.task_index + 1
            await writeFile(join(attempt.worktree, 'value.js'), `export const value = ${value}\n`)
            await git(attempt.worktree, 'add', 'value.js')
            await git(
                attempt.worktree,
                'commit',
                '-m',
                `[${at(run.spec.tasks, run.task_index).task_id}] value ${value}`
            )
        }
    } else if (attempt.stage.endsWith('review')) {
        response.reviews = attempt.roles.map((reviewer) => ({reviewer, claims: []}))
    } else if (attempt.stage === 'acceptance') {
        const run = await f.store.read('run')
        const ids = run.candidate_satisfied
            ? [`${at(run.spec.tasks, run.task_index).task_id}:AC1`]
            : ['R1', 'first:AC1', 'second:AC1']
        response.acceptance = ids.map((id) => ({
            id,
            met: true,
            evidence: 'value.test.js executes the current value behavior successfully',
        }))
    }
    return submit(f, response)
}

describe('sequential feature execution with real Git', {timeout: 30_000}, () => {
    it('parks after exactly three repair passes and preserves all committed work', async () => {
        const f = await fixture()
        f.runtime.checks = () => Promise.resolve({passed: false, observed: 1, details: ['type error']})
        let action = await f.engine.advance('run')
        for (let pass = 0; pass < 4; pass++) {
            if (action.kind !== 'execute') {
                throw new Error('repair ended too early')
            }
            await writeFile(join(action.attempt.worktree, 'value.js'), `export const value = ${pass + 1}\n`)
            await git(action.attempt.worktree, 'add', 'value.js')
            await git(action.attempt.worktree, 'commit', '-m', `[first] repair attempt ${pass}`)
            action = await submit(f, result(action))
        }
        expect(action).toMatchObject({kind: 'park'})
        const run = await f.store.read('run')
        expect(run.attempts['task:first']).toBe(3)
        expect(run.stop_reason?.message).toContain('3 repair passes exhausted')
        expect(await git(run.worktree, 'rev-list', '--count', `${run.spec.base_sha}..HEAD`)).toBe('4')
    })

    it('waits on a first flake at a HEAD and repairs on a second at the same HEAD', async () => {
        const f = await fixture()
        let flaky = true
        const checks = f.runtime.checks.bind(f.runtime)
        f.runtime.checks = (run, stage) =>
            flaky && stage === 'task-check'
                ? Promise.resolve({
                      passed: false,
                      observed: 1,
                      details: ['value.test.js failed'],
                      flaky: ['value.test.js'],
                  })
                : checks(run, stage)
        let action = await f.engine.advance('run')
        action = await respond(f, action)
        expect(action).toMatchObject({kind: 'wait'})
        expect((action as {reason: string}).reason).toContain('value.test.js failed, then passed on rerun')
        const head = await f.runtime.head((await f.store.read('run')).worktree)
        expect((await f.store.read('run')).flaky_head).toBe(head)
        action = await f.engine.advance('run')
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        expect(await readBrief(action)).toContain('order dependency or shared state): value.test.js')
        expect((await f.store.read('run')).flaky_head).toBeUndefined()
        if (action.kind !== 'execute') {
            throw new Error('repair attempt missing')
        }
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 2\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] repair')
        action = await submit(f, result(action))
        expect(action).toMatchObject({kind: 'wait'})
        const moved = await f.store.read('run')
        expect(moved.flaky_head).toBe(await f.runtime.head(moved.worktree))
        expect(moved.flaky_head).not.toBe(head)
        flaky = false
        action = await f.engine.advance('run')
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'task-review'}})
        expect((await f.store.read('run')).flaky_head).toBeUndefined()
    })

    it('drops repair feedback from later prompts once the repaired checks pass', async () => {
        const f = await fixture()
        let failing = true
        const checks = f.runtime.checks.bind(f.runtime)
        f.runtime.checks = (run, stage) =>
            failing ? Promise.resolve({passed: false, observed: 1, details: ['type error']}) : checks(run, stage)
        let action = await f.engine.advance('run')
        action = await respond(f, action) // implement → failing task-check → repair scheduled
        expect(await readBrief(action)).toContain('type error')
        failing = false
        if (action.kind !== 'execute') {
            throw new Error('repair attempt missing')
        }
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 2\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] repair')
        action = await submit(f, result(action))
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'task-review'}})
        expect(await readBrief(action)).not.toContain('type error')
        expect((await f.store.read('run')).feedback).toEqual([])
    })

    it('parks at the CI deadline and gives explicit resume a fresh wait window', async () => {
        const f = await fixture('live')
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 1\n')
        await git(run.worktree, 'add', 'value.js')
        await git(run.worktree, 'commit', '-m', '[first] CI fixture')
        run.verified_feature = {head_sha: await f.runtime.head(run.worktree), spec_digest: run.spec_digest}
        await f.store.write(run)
        let clock = Date.parse('2026-09-05T00:00:00Z')
        f.runtime.now = () => new Date(clock).toISOString()
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        clock += (f.runtime.ciWaitMinutes + 1) * 60_000
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'park',
            reason: 'CI/merge wait deadline reached; work preserved, resume to recheck',
        })
        expect((await f.store.read('run')).attempts).toEqual({})
        await f.engine.resume('run')
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
    })

    it('names the last wait reason when the CI deadline parks the run', async () => {
        const f = await fixture('live')
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 1\n')
        await git(run.worktree, 'add', 'value.js')
        await git(run.worktree, 'commit', '-m', '[first] CI fixture')
        run.verified_feature = {head_sha: await f.runtime.head(run.worktree), spec_digest: run.spec_digest}
        await f.store.write(run)
        const reason = 'required checks passed, but the base branch policy still refuses the merge'
        f.runtime.deliver = async (current) => ({
            kind: 'pending',
            number: 1,
            url: 'https://example.invalid/pr/1',
            head: await f.runtime.head(current.worktree),
            reason,
        })
        let clock = Date.parse('2026-09-05T00:00:00Z')
        f.runtime.now = () => new Date(clock).toISOString()
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        clock += (f.runtime.ciWaitMinutes + 1) * 60_000
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({kind: 'park'})
        expect((parked as {reason: string}).reason).toContain(reason)
        expect((parked as {reason: string}).reason).toContain('resume to recheck')
    })

    it('parks environment on the fifth unavailable quota reading; resume can ignore quota', async () => {
        const f = await fixture()
        const run = await f.store.read('run')
        run.ignore_quota = false
        await f.store.write(run)
        let reads = 0
        f.runtime.quota = () => {
            reads++
            return Promise.reject(
                new TransientFailure('usage unavailable: usage-cache-missing; run `factory scaffold`')
            )
        }
        for (const seconds of [60, 120, 240, 480]) {
            expect(await f.engine.advance('run')).toMatchObject({kind: 'wait', retry_after_seconds: seconds})
        }
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({kind: 'park'})
        expect((parked as {reason: string}).reason).toContain('factory scaffold')
        expect((await f.store.read('run')).stop_reason?.kind).toBe('environment')
        await f.engine.resume('run', {ignoreQuota: true})
        const resumed = await f.store.read('run')
        expect(resumed.ignore_quota).toBe(true)
        expect(resumed.audit.some((row) => row.event === 'quota pacing disabled')).toBe(true)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'execute'})
        expect(reads).toBe(5)
    })

    async function atDelivery(f: Awaited<ReturnType<typeof fixture>>) {
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 1\n')
        await git(run.worktree, 'add', 'value.js')
        await git(run.worktree, 'commit', '-m', '[first] CI fixture')
        run.verified_feature = {head_sha: await f.runtime.head(run.worktree), spec_digest: run.spec_digest}
        await f.store.write(run)
        let clock = Date.parse('2026-09-05T00:00:00Z')
        f.runtime.now = () => new Date(clock).toISOString()
        let running = false
        let calls = 0
        f.runtime.deliver = async (current) => {
            calls++
            return {
                kind: 'pending',
                number: 1,
                url: 'https://example.invalid/pr/1',
                head: await f.runtime.head(current.worktree),
                reason: running ? 'running: build' : 'queued: build',
                running,
            }
        }
        return {
            tick: (minutes: number) => (clock += minutes * 60_000),
            setRunning: (value: boolean) => (running = value),
            calls: () => calls,
        }
    }

    it('never parks while a required check is running', async () => {
        const f = await fixture('live')
        const d = await atDelivery(f)
        d.setRunning(true)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.tick(f.runtime.ciWaitMinutes * 4)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        expect((await f.store.read('run')).wait_since).toBeUndefined()
    })

    it('restarts the idle clock when a check runs between queued polls', async () => {
        const f = await fixture('live')
        const d = await atDelivery(f)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.tick(f.runtime.ciWaitMinutes - 1)
        d.setRunning(true)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.setRunning(false)
        d.tick(f.runtime.ciWaitMinutes - 1)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.tick(f.runtime.ciWaitMinutes - 1)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.tick(2)
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({kind: 'park'})
        expect((parked as {reason: string}).reason).toContain('queued: build')
        expect((await f.store.read('run')).stop_reason?.kind).toBe('ci')
    })

    it('parks ci at once when the base branch policy refuses the merge', async () => {
        const f = await fixture('live')
        await atDelivery(f)
        const reason = 'merge refused: review REVIEW_REQUIRED, state BLOCKED (https://example.invalid/pr/1)'
        f.runtime.deliver = async (current) => ({
            kind: 'refused',
            number: 1,
            url: 'https://example.invalid/pr/1',
            head: await f.runtime.head(current.worktree),
            reason,
        })
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({kind: 'park'})
        expect((parked as {reason: string}).reason).toContain(reason)
        expect((parked as {reason: string}).reason).toContain('resume to recheck')
        expect((await f.store.read('run')).stop_reason?.kind).toBe('ci')
    })

    it('re-checks delivery first when a ci park is resumed', async () => {
        const f = await fixture('live')
        const d = await atDelivery(f)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        d.tick(f.runtime.ciWaitMinutes + 1)
        expect(await f.engine.advance('run')).toMatchObject({kind: 'park'})
        await f.engine.resume('run')
        const before = d.calls()
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        expect(d.calls()).toBe(before + 1)
        const run = await f.store.read('run')
        expect(run.attempts).toEqual({})
        expect(run.in_flight).toBeUndefined()
    })

    it('recovers a lost PR-create response without creating another PR or changing protection', async () => {
        const f = await fixture('live')
        await f.engine.advance('run')
        const run = await f.store.read('run')
        const head = await f.runtime.head(run.worktree)
        let created = false
        let merged = false
        const calls: string[][] = []
        const reply = (value: unknown, code = 0): ExecResult => ({
            stdout: JSON.stringify(value),
            stderr: '',
            code,
            signal: null,
            truncated: false,
        })
        const runtime = new LocalFeatureRuntime(
            defaultConfig(),
            {read: () => Promise.reject(new Error('quota unused'))},
            async (name, args, cwd) => {
                if (name !== 'gh') {
                    return exec(name, args, {cwd})
                }
                calls.push([...args])
                if (
                    args.length === 2 &&
                    args[0] === 'api' &&
                    args[1] === 'repos/example/app/branches/develop/protection/required_status_checks'
                ) {
                    return reply({strict: true, contexts: ['Quality'], checks: [{context: 'Quality', app_id: null}]})
                }
                if (args[0] === 'repo' && args[1] === 'view') {
                    return reply({squashMergeAllowed: true, mergeCommitAllowed: false, rebaseMergeAllowed: false})
                }
                if (args[0] !== 'pr') {
                    throw new Error('unexpected protection/API mutation')
                }
                if (args[1] === 'list') {
                    return reply(
                        created && (!args.includes('merged') || merged)
                            ? [
                                  {
                                      number: 12,
                                      url: 'https://example.invalid/pr/12',
                                      state: merged ? 'MERGED' : 'OPEN',
                                      headRefOid: head,
                                      baseRefName: 'develop',
                                  },
                              ]
                            : []
                    )
                }
                if (args[1] === 'create') {
                    created = true
                    return reply('lost response after server accepted create', 1)
                }
                if (args[1] === 'checks') {
                    return reply([
                        {
                            bucket: 'pass',
                            name: 'Quality',
                            state: 'SUCCESS',
                            link: 'https://github.com/example/app/actions/runs/1/job/2',
                            workflow: 'Quality Gate',
                        },
                    ])
                }
                if (args[1] === 'merge') {
                    return reply({})
                }
                throw new Error(`unexpected gh command ${args.join(' ')}`)
            }
        )
        await expect(runtime.deliver(run)).rejects.toThrow('lost response')
        expect(await runtime.deliver(run)).toMatchObject({kind: 'pending', number: 12})
        expect(calls.filter((args) => args[1] === 'create')).toHaveLength(1)
        merged = true
        expect(await runtime.mergedDelivery(run)).toMatchObject({kind: 'merged', number: 12, head})
        expect(await git(run.worktree, 'rev-parse', `origin/${run.branch}`)).toBe(head)
    })

    it('never merges into main: a live run stops at a PR ready for review', async () => {
        const f = await fixture('live')
        await f.engine.advance('run')
        const run = {...(await f.store.read('run')), base_branch: 'main'}
        const head = await f.runtime.head(run.worktree)
        const calls: string[] = []
        const runtime = new LocalFeatureRuntime(
            defaultConfig(),
            {read: () => Promise.reject(new Error('quota unused'))},
            async (name, args, cwd) => {
                if (name !== 'gh') {
                    return exec(name, args, {cwd})
                }
                calls.push(args.slice(0, 2).join(' '))
                const pr = {number: 7, url: 'https://example.invalid/pr/7', state: 'OPEN', headRefOid: head}
                return {
                    stdout: JSON.stringify([{...pr, baseRefName: 'main'}]),
                    stderr: '',
                    code: 0,
                    signal: null,
                    truncated: false,
                }
            }
        )
        expect(await runtime.deliver(run)).toMatchObject({kind: 'review', number: 7})
        expect(calls).not.toContain('pr merge')
        expect(calls).not.toContain('pr checks')
    })

    it('refreshes an existing PR after a repair push and waits for delayed HEAD propagation', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        let observed = await f.runtime.head(run.worktree)
        await git(run.worktree, 'push', '-u', 'origin', `HEAD:refs/heads/${run.branch}`)
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 4\n')
        await git(run.worktree, 'add', 'value.js')
        await git(run.worktree, 'commit', '-m', '[first] repair existing PR')
        const repaired = await f.runtime.head(run.worktree)
        let propagate = false
        let lists = 0
        const runtime = new LocalFeatureRuntime(
            defaultConfig(),
            {
                read: () => Promise.reject(new Error('quota unused')),
            },
            async (name, args, cwd) => {
                if (name !== 'gh') {
                    const response = await exec(name, args, {cwd})
                    if (args[0] === 'push' && propagate) {
                        observed = repaired
                    }
                    return response
                }
                if (args[0] !== 'pr' || args[1] !== 'list') {
                    throw new Error('must reuse the existing PR')
                }
                lists++
                return {
                    stdout: JSON.stringify([
                        {
                            number: 12,
                            url: 'https://example.invalid/pr/12',
                            state: 'OPEN',
                            headRefOid: observed,
                            baseRefName: 'develop',
                        },
                    ]),
                    stderr: '',
                    code: 0,
                    signal: null,
                    truncated: false,
                }
            }
        )
        expect(await runtime.deliver(run)).toMatchObject({kind: 'pending', number: 12, head: repaired})
        expect(lists).toBe(2)
        propagate = true
        expect(await runtime.deliver(run)).toMatchObject({kind: 'review', number: 12, head: repaired})
        expect(lists).toBe(4)
    })

    /** A test that fails on its first run and passes on every later one. */
    const flakyOnce = async () => {
        const dir = await mkdtemp(join(tmpdir(), 'flaky-'))
        dirs.push(dir)
        const marker = JSON.stringify(join(dir, 'ran'))
        return {
            'value.test.js':
                `import {test, expect} from 'vitest'\nimport {existsSync, writeFileSync} from 'node:fs'\n` +
                `test('flaky once', () => {\n  const first = !existsSync(${marker})\n` +
                `  writeFileSync(${marker}, '')\n  expect(first).toBe(false)\n})\n`,
        }
    }
    const atTests = async (extra: Record<string, string> = {}) => {
        const f = await fixture()
        await nativeVitest(f, extra)
        await f.engine.advance('run')
        return {f, run: await f.store.read('run')}
    }

    it('executes the native Vitest gate and counts its real test evidence', async () => {
        const {f, run} = await atTests()
        const checks = await f.runtime.checks(run, 'task-check')
        expect(checks.passed).toBe(true)
        expect(checks.details.join('\n')).toContain('"executed_tests":1')
    })

    it('marks a check failure that passes when its failing files rerun as flaky', async () => {
        const {f, run} = await atTests(await flakyOnce())
        await expect(f.runtime.checks(run, 'task-check')).resolves.toMatchObject({
            passed: false,
            flaky: ['value.test.js'],
        })
        await expect(f.runtime.checks(run, 'task-check')).resolves.toMatchObject({passed: true})
    })

    it('marks a flaky pre-test baseline as flaky', async () => {
        const {f, run} = await atTests(await flakyOnce())
        await expect(f.runtime.checks(run, 'tests')).resolves.toMatchObject({passed: false, flaky: ['value.test.js']})
    })

    it('keeps a failure that repeats on rerun, and never reruns a RED tests stage', async () => {
        const failing = await atTests({
            'value.test.js':
                "import {test, expect} from 'vitest'\nimport {value} from './value.js'\ntest('value is one', () => expect(value).toBe(1))\n",
        })
        expect((await failing.f.runtime.checks(failing.run, 'task-check')).passed).toBe(false)
        const red = await atTests(await flakyOnce())
        await commit(red.run.worktree, {'red.txt': 'test commit\n'}, 'test: red')
        expect((await red.f.runtime.checks(red.run, 'tests')).passed).toBe(false)
    })

    it('requires executed, unskipped e2e evidence at the feature boundary', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        run.e2e = true
        let stats = {expected: 2, unexpected: 0, skipped: 0, flaky: 0}
        let truncated = false
        const runtime = new LocalFeatureRuntime(
            defaultConfig(),
            {
                read: () => Promise.reject(new Error('quota unused')),
            },
            async (name, args, cwd) =>
                name === 'pnpm'
                    ? {
                          stdout: JSON.stringify({stats}),
                          stderr: '',
                          code: 0,
                          signal: null,
                          truncated,
                      }
                    : exec(name, args, {cwd})
        )
        expect((await runtime.checks(run, 'feature-check')).passed).toBe(true)
        stats = {...stats, skipped: 1}
        expect((await runtime.checks(run, 'feature-check')).passed).toBe(false)
        stats = {...stats, skipped: 0, expected: 0}
        expect((await runtime.checks(run, 'feature-check')).passed).toBe(false)
        truncated = true
        await expect(runtime.checks(run, 'feature-check')).rejects.toThrow('E2E evidence was truncated')
    })

    it('requires an actual failing test commit before a nonexempt implementation', async () => {
        const f = await fixture('no-ship', false)
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'tests') {
            throw new Error('missing test phase')
        }
        const worktree = action.attempt.worktree
        await writeFile(
            join(worktree, 'value.test.js'),
            "import {test} from 'node:test'\nimport {equal} from 'node:assert/strict'\nimport {value} from './value.js'\ntest('value is one', () => equal(value, 1))\n"
        )
        await git(worktree, 'add', 'value.test.js')
        await git(worktree, 'commit', '-m', '[first] failing value assertion')
        action = await submit(f, result(action))
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        action = await respond(f, action)
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'task-review'}})
    }, 30_000)

    it('schedules a tests repair with the check details when the RED suite executed no tests', async () => {
        const f = await fixture('no-ship', false)
        const checks = f.runtime.checks.bind(f.runtime)
        f.runtime.checks = async (run, stage) =>
            stage === 'tests' && (await f.runtime.head(run.worktree)) !== run.task_base_sha
                ? {passed: false, observed: 0, details: ['executed_tests: 0']}
                : checks(run, stage)
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'tests') {
            throw new Error('missing test phase')
        }
        const worktree = action.attempt.worktree
        await writeFile(join(worktree, 'value.test.js'), "import {value} from './missing.js'\n")
        await git(worktree, 'add', 'value.test.js')
        await git(worktree, 'commit', '-m', '[first] test that cannot load')
        action = await submit(f, result(action))
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'tests'}})
        expect(await readBrief(action)).toContain('executed_tests: 0')
        expect((await f.store.read('run')).status).toBe('running')
    }, 30_000)

    it('accepts already-satisfied from the tests stage after a passing tests-only commit', async () => {
        const f = await fixture('no-ship', false)
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'tests') {
            throw new Error('missing test phase')
        }
        const worktree = action.attempt.worktree
        await appendFile(join(worktree, 'value.test.js'), "test('value is already delivered', () => ok(value === 0))\n")
        await git(worktree, 'add', 'value.test.js')
        await git(worktree, 'commit', '-m', '[first] pin delivered value')
        const head = await f.runtime.head(worktree)
        action = await submit(f, result(action, {status: 'already-satisfied'}))
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'task-review', head_sha: head}})
        action = await respond(f, action)
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'acceptance'}})
        expect(await readBrief(action)).toContain('## Ids to evaluate (exactly these)\n\nfirst:AC1\n')
        action = await respond(f, action)
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'slice-review'}})
        const run = await f.store.read('run')
        expect(run.checkpoints.map((row) => row.task_id)).toEqual(['first'])
        expect(run.candidate_satisfied).toBe(false)
    }, 30_000)

    it('parks a tests-stage already-satisfied that committed an implementation file (D1: not repairable by the test-writer)', async () => {
        const f = await fixture('no-ship', false)
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'tests') {
            throw new Error('missing test phase')
        }
        const worktree = action.attempt.worktree
        await writeFile(join(worktree, 'value.js'), 'export const value = 1\n')
        await git(worktree, 'add', 'value.js')
        await git(worktree, 'commit', '-m', '[first] implementation smuggled into the tests stage')
        action = await submit(f, result(action, {status: 'already-satisfied'}))
        expect(action).toMatchObject({
            kind: 'park',
            reason: expect.stringContaining('tagged test-only commits') as string,
        })
        const run = await f.store.read('run')
        expect(run.stop_reason?.kind).toBe('producer')
        expect(run.candidate_satisfied).toBe(false)
        expect(run.attempts['task:first'] ?? 0).toBe(0)
    }, 30_000)

    it('parks a tests-stage done result that committed an implementation file, spending no pass', async () => {
        const f = await fixture('no-ship', false)
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'tests') {
            throw new Error('missing test phase')
        }
        const worktree = action.attempt.worktree
        await writeFile(join(worktree, 'value.js'), 'export const value = 1\n')
        await git(worktree, 'add', 'value.js')
        await git(worktree, 'commit', '-m', '[first] implementation smuggled into the tests stage')
        action = await submit(f, result(action))
        expect(action).toMatchObject({
            kind: 'park',
            reason: expect.stringContaining('tagged test-only commits') as string,
        })
        const run = await f.store.read('run')
        expect(run.stop_reason?.kind).toBe('producer')
        expect(run.attempts['task:first'] ?? 0).toBe(0)
    }, 30_000)

    it('hands each role a two-line prompt naming its absolute brief beside the staged result', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        const lines = (action.prompts.implementer ?? '').split('\n')
        expect(lines).toHaveLength(2)
        expect(lines[0]).toBe('Factory pipeline-runner dispatch for example/app, as role implementer.')
        const brief = join(dirname(action.staged.implementer ?? ''), 'implementer.brief.md')
        expect(isAbsolute(brief)).toBe(true)
        expect(lines[1]).toBe(
            `Read your brief at ${brief} and follow it; write the JSON result to the file it names, then reply with only the line it specifies.`
        )
        const text = await readFile(brief, 'utf8')
        expect(text).toContain('- Role: implementer')
        expect(text).toContain(
            `to \`${action.staged.implementer}\`, replacing any file there. Then reply with only \`wrote ${action.staged.implementer}\`.`
        )
    })

    it('re-issues an already-satisfied implement result whose checkpoint moved (decision 4)', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        if (action.kind !== 'execute' || action.attempt.stage !== 'implement') {
            throw new Error('missing implement phase')
        }
        const worktree = action.attempt.worktree
        await writeFile(join(worktree, 'value.js'), 'export const value = 1\n')
        await git(worktree, 'add', 'value.js')
        await git(worktree, 'commit', '-m', '[first] moved checkpoint')
        const attempt = action.attempt
        action = await submit(f, result(action, {status: 'already-satisfied'}))
        expect(action).toMatchObject({kind: 'execute', attempt: {id: attempt.id, roles: ['implementer']}})
        expect(await readBrief(action)).toContain(
            '## Previous result rejected\n\nThe engine rejected an earlier result for this role. Fix every reason below; a third rejection parks the run for a human.\n\n- already-satisfied requires an unchanged task checkpoint'
        )
        const staged = f.store.stagedPaths('run', attempt).implementer ?? ''
        expect(await readFile(staged.replace(/\.json$/, '.rejected-1.json'), 'utf8')).toContain('already-satisfied')
        expect((await f.store.read('run')).attempts).toEqual({})
    }, 30_000)

    it('consumes a durable result after a crash without repeating the producer', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 3\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] durable producer result')
        await stage(f, result(action))
        await f.engine.stop('run')
        const recovered = await new FeatureEngine(f.store, f.runtime).resume('run', {recover: true})
        expect(recovered.status).toBe('running')
        expect(recovered.stage).toBe('task-check')
        expect(recovered.in_flight).toBeUndefined()
        expect(recovered.audit.some((row) => row.event === 'durable result recovered')).toBe(true)
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'execute',
            attempt: {stage: 'task-review'},
        })
    })

    it('lets a fresh driver consume a staged result without recovery and journals it', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        expect(Object.keys(action.staged)).toEqual(['implementer'])
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 4\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] result staged by an earlier session')
        expect(await submit(f, result(action))).toMatchObject({
            kind: 'execute',
            attempt: {stage: 'task-review'},
        })
        const run = await f.store.read('run')
        expect(run.audit.some((row) => row.event === 'result recorded')).toBe(true)
        expect(
            JSON.parse(await readFile(join(f.store.dir('run'), 'results', `${action.attempt.id}.json`), 'utf8'))
        ).toEqual({status: 'done'})
    })

    it('blocks the owning session once while a complete staged result awaits consumption', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        const run = await f.store.read('run')
        run.owner_session = 'owner'
        await f.store.write(run)
        const runs = () => f.store.list()
        const stop = async (input: {session_id?: string; stop_hook_active?: boolean}) =>
            (await decideFeatureStop(input, await runs(), f.store)).action
        // The brief beside the staged path is not a result.
        expect(await readBrief(action)).toContain('- Role: implementer')
        expect(await stop({session_id: 'owner'})).toBe('allow')
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 5\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] finished but never submitted')
        await stage(f, result(action))
        expect(await stop({session_id: 'other'})).toBe('allow')
        expect(await stop({session_id: 'owner', stop_hook_active: true})).toBe('allow')
        const blocked = await decideFeatureStop({session_id: 'owner'}, await runs(), f.store)
        expect(blocked).toMatchObject({
            action: 'deny',
            reason: expect.stringContaining('factory next-action --run run') as string,
        })
        await f.engine.stop('run')
        expect(await stop({session_id: 'owner'})).toBe('allow')
        await f.engine.resume('run', {recover: true})
        expect(await stop({session_id: 'owner'})).toBe('allow')
    })

    it('re-issues a schema-invalid staged file and reads the corrected one through a markdown fence (decision 4)', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        const path = at(Object.values(action.staged), 0)
        await writeFile(join(action.attempt.worktree, 'value.js'), 'export const value = 4\n')
        await git(action.attempt.worktree, 'add', 'value.js')
        await git(action.attempt.worktree, 'commit', '-m', '[first] fenced result')
        await writeFile(path, JSON.stringify({...result(action), status: 'finished'}))
        const reissued = await f.engine.advance('run')
        expect(reissued).toMatchObject({kind: 'execute', attempt: {id: action.attempt.id, roles: ['implementer']}})
        expect(await readBrief(reissued)).toContain('- implementer: status')
        expect((await f.store.read('run')).in_flight?.id).toBe(action.attempt.id)
        await writeFile(path, 'Done.\n```json\n' + JSON.stringify(result(action)) + '\n```\n')
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'execute',
            attempt: {stage: 'task-review'},
        })
    })

    it.each([
        ['half-written', '{"status": "do'],
        ['prose', 'Done, all tests pass.'],
    ])('rejects a %s staged file instead of awaiting it (decision 4)', async (_kind, body) => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        const path = at(Object.values(action.staged), 0)
        await writeFile(path, body)
        const reissued = await f.engine.advance('run')
        expect(reissued).toMatchObject({kind: 'execute', attempt: {id: action.attempt.id, roles: ['implementer']}})
        expect(await readBrief(reissued)).toContain('- implementer: unparseable JSON')
        expect(await readFile(path.replace(/\.json$/, '.rejected-1.json'), 'utf8')).toBe(body)
        // Explicit recovery is unchanged: with the file moved aside the attempt is retired.
        await f.engine.stop('run')
        const recovered = await f.engine.resume('run', {recover: true})
        expect(recovered.in_flight).toBeUndefined()
        expect(recovered.rejections).toBeUndefined()
        expect(recovered.audit.at(-2)?.event).toBe('interrupted attempt retired; work retained')
    })

    it.each(['', '  \n'])('awaits an empty staged file %j: it is not yet a submission', async (body) => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        const path = at(Object.values(action.staged), 0)
        await writeFile(path, body)
        expect(await f.store.stagedPresent('run', action.attempt)).toEqual([])
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        expect((await f.store.read('run')).rejections).toBeUndefined()
        expect(await readFile(path, 'utf8')).toBe(body)
    })

    it('parks environment when a dispatched attempt outlives its timeout, and a re-issue restarts the age', async () => {
        const f = await fixture()
        let clock = Date.parse('2026-09-05T00:00:00Z')
        f.runtime.now = () => new Date(clock).toISOString()
        const limit = f.runtime.attemptTimeoutMinutes
        const action = await f.engine.advance('run')
        if (action.kind !== 'execute') {
            throw new Error('missing attempt')
        }
        clock += (limit - 1) * 60_000
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        // A rejected result re-issues the role on the same attempt with a fresh dispatch time.
        await writeFile(at(Object.values(action.staged), 0), 'not json')
        expect(await f.engine.advance('run')).toMatchObject({kind: 'execute'})
        clock += (limit - 1) * 60_000
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        clock += 2 * 60_000
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({kind: 'park'})
        const reason = (parked as {reason: string}).reason
        expect(reason).toContain(action.attempt.id)
        expect(reason).toContain('implementer')
        expect(reason).toContain('resume --run run --recover')
        const run = await f.store.read('run')
        expect(run.stop_reason?.kind).toBe('environment')
        expect(run.in_flight?.id).toBe(action.attempt.id)
        expect(run.attempts).toEqual({})
    })

    it('keeps a partial review panel on the same attempt and redispatches only the missing roles', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        action = await respond(f, action)
        action = await respond(f, action)
        if (action.kind !== 'execute' || action.attempt.stage !== 'slice-review') {
            throw new Error(`expected slice review, got ${JSON.stringify(action)}`)
        }
        const {attempt} = action
        const [done, ...missing] = attempt.roles
        const paths = await stage(f, result(action, {reviews: [{reviewer: done ?? '', claims: []}]}))
        for (const [role, path] of Object.entries(paths)) {
            if (role !== done) {
                await rm(path)
            }
        }
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        await f.engine.stop('run')
        for (const role of missing) {
            await writeFile(f.store.briefPath('run', attempt, role), 'stale brief')
        }
        const recovered = await f.engine.resume('run', {recover: true})
        expect(recovered.in_flight).toMatchObject({id: attempt.id, roles: attempt.roles, redispatch: missing})
        const redispatch = await f.engine.advance('run')
        expect(redispatch).toMatchObject({kind: 'execute', attempt: {id: attempt.id, roles: missing}})
        if (redispatch.kind !== 'execute') {
            throw new Error('missing redispatch')
        }
        expect(Object.keys(redispatch.staged)).toEqual(missing)
        expect(Object.keys(redispatch.prompts)).toEqual(missing)
        for (const role of missing) {
            expect(await readBrief(redispatch, role)).toContain(`- Role: ${role}`)
        }
        expect((await f.store.read('run')).in_flight?.redispatch).toBeUndefined()
        // D1: a partial redispatch keeps the snapshot; accepting the whole panel removes it.
        expect((await stat(attempt.worktree)).isDirectory()).toBe(true)
        for (const path of Object.values(redispatch.staged)) {
            await writeFile(path, JSON.stringify({status: 'done', claims: []}))
        }
        expect(await f.engine.advance('run')).toMatchObject({kind: 'execute'})
        expect((await f.store.read('run')).checkpoints.map((row) => row.task_id)).toEqual(['first'])
        await expect(stat(attempt.worktree)).rejects.toThrow('ENOENT')
    }, 30_000)

    it('re-issues invalid review evidence twice, parks on the third, and recovers without losing work (decision 4)', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        action = await respond(f, action)
        if (action.kind !== 'execute' || action.attempt.stage !== 'task-review') {
            throw new Error('missing review')
        }
        let paths: Record<string, string> = {}
        for (let n = 1; n <= 2; n++) {
            paths = await stage(f, result(action, {reviews: []}))
            const reissued = await f.engine.advance('run')
            expect(reissued).toMatchObject({kind: 'execute', attempt: {id: action.attempt.id}})
            expect((await f.store.read('run')).rejections?.['quality-reviewer']).toHaveLength(n)
        }
        await stage(f, result(action, {reviews: []}))
        const parked = await f.engine.advance('run')
        expect(parked).toMatchObject({
            kind: 'park',
            reason: expect.stringContaining('quality-reviewer: result rejected 3 times') as string,
        })
        const run = await f.store.read('run')
        expect(run.stop_reason?.kind).toBe('producer')
        expect(run.attempts).toEqual({})
        expect(run.in_flight?.id).toBe(action.attempt.id)
        expect(run.audit.filter((row) => row.event === 'result rejected')).toHaveLength(3)
        const path = at(Object.values(paths), 0)
        for (const n of [1, 2, 3]) {
            expect(JSON.parse(await readFile(path.replace(/\.json$/, `.rejected-${n}.json`), 'utf8'))).toEqual({
                status: 'done',
            })
        }
        // A rejection never un-parks the run.
        expect(await f.engine.advance('run')).toMatchObject({kind: 'park'})
        // D1: recovery removes the retired snapshot, so retained work is read from the feature worktree.
        const head = await f.runtime.head(run.worktree)
        expect(head).toBe(action.attempt.head_sha)
        const recovered = await f.engine.resume('run', {recover: true})
        expect(recovered.in_flight).toBeUndefined()
        expect(recovered.rejections).toBeUndefined()
        expect(recovered.status).toBe('running')
        expect(recovered.stage).toBe('task-review')
        expect(recovered.audit.at(-2)?.event).toBe('interrupted attempt retired; work retained')
        expect(await f.runtime.head(run.worktree)).toBe(head)
        await expect(stat(action.attempt.worktree)).rejects.toThrow()
        const next = await f.engine.advance('run')
        expect(next).toMatchObject({kind: 'execute', attempt: {stage: 'task-review'}})
        if (next.kind !== 'execute') {
            throw new Error('missing recovered review')
        }
        expect(next.attempt.id).not.toBe(action.attempt.id)
    })

    it('recovers through fresh built CLI processes without discarding committed work', async () => {
        const f = await fixture()
        const binary = fileURLToPath(new URL('../../dist/factory.js', import.meta.url))
        const call = async (...args: string[]): Promise<unknown> =>
            JSON.parse(
                (
                    await execOrThrow(process.execPath, [binary, ...args], {
                        cwd: f.root,
                        env: {CLAUDE_PLUGIN_DATA: f.store.dataDir},
                    })
                ).stdout
            ) as unknown
        expect(await call('next-action', '--run', 'run', '--driver', 'old')).toMatchObject({kind: 'execute'})
        const run = await f.store.read('run')
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 9\n')
        await git(run.worktree, 'add', 'value.js')
        await git(run.worktree, 'commit', '-m', '[first] interrupted producer checkpoint')
        const head = await git(run.worktree, 'rev-parse', 'HEAD')
        expect(await call('next-action', '--run', 'run', '--driver', 'new')).toMatchObject({kind: 'wait'})
        await call('run', 'stop', '--run', 'run')
        expect(await call('next-action', '--run', 'run', '--driver', 'new')).toMatchObject({kind: 'park'})
        await call('resume', '--run', 'run', '--recover')
        expect(await call('next-action', '--run', 'run', '--driver', 'new')).toMatchObject({
            kind: 'execute',
            attempt: {head_sha: head},
        })
        expect(await git(run.worktree, 'rev-parse', 'HEAD')).toBe(head)
    })

    it('guards owned feature paths while allowing an unrelated session', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        const attempt = run.in_flight
        if (!attempt) {
            throw new Error('missing fixture attempt')
        }
        attempt.stage = 'tests'
        const edit = (file_path: string) => ({tool_name: 'Edit', cwd: run.worktree, tool_input: {file_path}})
        expect(decideFeatureGuard(edit('value.js'), [run]).action).toBe('deny')
        expect(decideFeatureGuard(edit('value.test.js'), [run]).action).toBe('allow')
        expect(
            decideFeatureGuard({tool_name: 'Bash', cwd: run.worktree, tool_input: {command: 'git push origin HEAD'}}, [
                run,
            ]).action
        ).toBe('deny')
        expect(
            decideFeatureGuard({tool_name: 'Edit', cwd: '/unrelated', tool_input: {file_path: 'value.js'}}, [run])
                .action
        ).toBe('allow')
        for (const gate of ['.github/workflows/ci.yml', '.factory/gates.json', '.stryker.config.json']) {
            expect(decideFeatureGuard(edit(gate), [run]).action, gate).toBe('deny')
        }
        attempt.stage = 'task-review'
        expect(decideFeatureGuard(edit('value.test.js'), [run]).action).toBe('deny')
    })

    it('protects v2 engine stores for owned workers across all write tools', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        const paths = [
            'runs-v2/run/state.json',
            'runs-v2/run/results/attempt.json',
            'v2/specs/repo/17/feature.json',
            'locks-v2/repo',
        ]
        for (const path of paths) {
            const file_path = join(f.store.dataDir, path)
            const inputs = [
                {tool_name: 'Edit', tool_input: {file_path}},
                {tool_name: 'Write', tool_input: {file_path}},
                {tool_name: 'MultiEdit', tool_input: {edits: [{file_path}]}},
                {tool_name: 'Bash', tool_input: {command: `printf x > ${file_path}`}},
            ]
            for (const input of inputs) {
                const owned = {...input, cwd: run.worktree}
                expect(decideFeatureGuard(owned, [run], f.store.dataDir).action).toBe('deny')
            }
        }
    })

    it('does not let producer edits change the gate contract', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        await writeFile(join(run.worktree, '.factory/gates.json'), '{not json')
        const checks = await f.runtime.checks(run, 'task-check')
        expect(checks.passed, checks.details.join('\n')).toBe(true)
    })

    it('does not let producer edits change the baseline TDD exemption', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        await writeFile(join(run.worktree, 'package.json'), JSON.stringify({factory: {tddExempt: false}}))
        expect(await f.runtime.exempt(run)).toBe(true)
    })

    it('rechecks a clean base integration without spending a producer repair pass', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await f.store.write(run)
        f.runtime.reconcileBase = () => Promise.resolve('merged')
        const action = await f.engine.advance('run')
        expect(action.kind === 'execute' && action.attempt.stage).toBe('feature-review')
        expect((await f.store.read('run')).attempts).toEqual({})
    })

    it('reverifies a base merge completed before the delivery checkpoint was persisted', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        run.verified_feature = {head_sha: await f.runtime.head(run.worktree), spec_digest: run.spec_digest}
        await f.store.write(run)
        await writeFile(join(f.root, 'base-change.txt'), 'new base contract\n')
        await git(f.root, 'add', 'base-change.txt')
        await git(f.root, 'commit', '-m', 'advance base')
        await git(f.root, 'push', 'origin', 'develop')
        expect(await f.runtime.reconcileBase(run)).toBe('merged')
        expect((await f.store.read('run')).stage).toBe('deliver')
        expect(await f.runtime.reconcileBase(run)).toBe('unchanged')
        const action = await new FeatureEngine(f.store, f.runtime).advance('run')
        expect(action).toMatchObject({kind: 'execute', attempt: {stage: 'feature-review'}})
        const recovered = await f.store.read('run')
        expect(recovered.audit.some((row) => row.event === 'checks executed')).toBe(true)
        expect(recovered.attempts).toEqual({})
        expect(f.deliveries).toHaveLength(0)
    })

    it('preserves a confirmed merge across recovery and rejects stopping a terminal run', async () => {
        const f = await fixture('live')
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await f.store.write(run)
        f.runtime.mergedDelivery = () =>
            Promise.resolve({
                kind: 'merged',
                number: 7,
                url: 'https://example.invalid/pr/7',
                head: run.accepted_sha,
            })
        f.runtime.reconcileBase = () => Promise.reject(new Error('merged delivery must be observed first'))
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'terminal',
            delivery: {outcome: 'merged', pr_number: 7},
        })
        await expect(f.engine.stop('run')).rejects.toThrow('terminal run')
        expect((await f.store.read('run')).status).toBe('completed')
    })

    async function mergeAtDeliver(f: Fixture): Promise<FeatureAction> {
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        run.stage = 'deliver'
        await f.store.write(run)
        f.runtime.mergedDelivery = () =>
            Promise.resolve({kind: 'merged', number: 7, url: 'https://example.invalid/pr/7', head: run.accepted_sha})
        return f.engine.advance('run')
    }

    it('closes a GitHub PRD through the runtime and emits no Linear write-back', async () => {
        const f = await fixture('live')
        const closed = vi.fn(() => Promise.resolve())
        f.runtime.closeIssue = closed
        const action = await mergeAtDeliver(f)
        expect(action).toMatchObject({kind: 'terminal', delivery: {outcome: 'merged'}})
        expect(action).not.toHaveProperty('prd_writeback')
        expect(closed).toHaveBeenCalledTimes(1)
    })

    it('asks the runner to comment on and finish a Linear PRD once, without a GitHub close', async () => {
        const f = await fixture('live', true, {linear_id: 'COM-123'})
        const closed = vi.fn(() => Promise.resolve())
        f.runtime.closeIssue = closed
        const action = await mergeAtDeliver(f)
        expect(action).toMatchObject({
            kind: 'terminal',
            prd_writeback: {linear_id: 'COM-123', comment: expect.stringContaining('#7') as string},
        })
        expect(closed).not.toHaveBeenCalled()
        // Re-entry on the terminal run must not repeat the write-back.
        expect(await f.engine.advance('run')).not.toHaveProperty('prd_writeback')
    })

    it('parks a verified local run before any remote write until resume --ship authorizes delivery', async () => {
        const f = await fixture('local')
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        await writeFile(join(run.worktree, 'value.js'), 'export const value = 5\n')
        await git(run.worktree, 'commit', '-am', '[first] deliverable change')
        run.stage = 'deliver'
        run.verified_feature = {head_sha: await f.runtime.head(run.worktree), spec_digest: run.spec_digest}
        await f.store.write(run)
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'park',
            reason: expect.stringContaining('resume --ship') as string,
        })
        expect((await f.store.read('run')).stop_reason?.kind).toBe('authorization')
        expect(f.deliveries).toHaveLength(0)
        await expect(f.engine.resume('run')).resolves.toMatchObject({status: 'running'})
        expect((await f.engine.advance('run')).kind).toBe('park')
        expect(f.deliveries).toHaveLength(0)
        await f.engine.resume('run', {ship: 'no-ship'})
        expect(await f.engine.advance('run')).toMatchObject({kind: 'terminal', status: 'ready-for-review'})
        expect(f.deliveries).toHaveLength(1)
        const delivered = await f.store.read('run')
        expect(delivered.ship_mode).toBe('no-ship')
        expect(delivered.audit.some((row) => row.event === 'delivery authorized')).toBe(true)
    })

    it('refuses --ship on a run that was not created local', async () => {
        const f = await fixture('live')
        await expect(f.engine.resume('run', {ship: 'no-ship'})).rejects.toThrow(
            'only authorizes delivery for a local run'
        )
        expect((await f.store.read('run')).ship_mode).toBe('live')
    })

    it('integrates dependent shared-file slices on one branch and leaves one complete no-ship PR', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        const stages: string[] = []
        for (let step = 0; step < 30 && action.kind === 'execute'; step++) {
            stages.push(action.attempt.stage)
            action = await respond(f, action)
        }
        expect(action).toMatchObject({kind: 'terminal', status: 'ready-for-review'})
        expect(stages.filter((stage) => stage === 'implement')).toHaveLength(2)
        expect(stages.filter((stage) => stage === 'slice-review')).toHaveLength(2)
        expect(stages.filter((stage) => stage === 'feature-review')).toHaveLength(1)
        expect(f.deliveries).toHaveLength(1)
        const run = await f.store.read('run')
        expect(run.checkpoints.map((row) => row.task_id)).toEqual(['first', 'second'])
        expect(await readFile(join(run.worktree, 'value.js'), 'utf8')).toContain('value = 2')
        expect(await git(f.root, 'show', 'origin/develop:value.js')).toContain('value = 0')
    }, 30_000)

    it('requires independent evidence for unchanged work, then finishes without an empty PR', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        let evaluations = 0
        for (let step = 0; step < 30 && action.kind === 'execute'; step++) {
            if (action.attempt.stage === 'acceptance') {
                evaluations++
            }
            action = await respond(f, action, true)
        }
        expect(action).toMatchObject({kind: 'terminal', status: 'completed', delivery: {outcome: 'no-change'}})
        expect(evaluations).toBe(3)
        expect(f.deliveries).toEqual([])
    }, 30_000)

    it('retains answers, prevents duplicate spawns, and ignores a result staged for a retired attempt', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        expect(await f.engine.advance('run')).toMatchObject({kind: 'wait'})
        // User decision 3: self-heal. A producer question goes to spec repair; only its question parks.
        const repair = await submit(f, result(action, {status: 'needs-context', message: 'Which endpoint?'}))
        expect(repair).toMatchObject({kind: 'execute', attempt: {stage: 'spec-repair'}})
        expect(await submit(f, result(repair, {status: 'needs-context', message: 'Which endpoint?'}))).toMatchObject({
            kind: 'park',
        })
        await f.engine.resume('run', {answer: 'Use the local endpoint'})
        const resumed = await f.engine.advance('run')
        expect(await readBrief(resumed)).toContain('Use the local endpoint')
        await f.engine.stop('run')
        expect(await f.engine.advance('run')).toMatchObject({kind: 'park'})
        await f.engine.resume('run', {recover: true})
        const recovered = await f.engine.advance('run')
        expect(await readBrief(recovered)).toContain('Use the local endpoint')
        if (resumed.kind !== 'execute') {
            throw new Error('missing resumed attempt')
        }
        await writeFile(at(Object.values(resumed.staged), 0), JSON.stringify(result(resumed)))
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'wait',
            reason: expect.stringContaining('awaiting spec-generator') as string,
        })
        expect((await f.store.read('run')).answers).toHaveLength(1)
    }, 30_000)

    it('goes RED on a missing declared module, then GREEN, with no repair pass (decision 2)', async () => {
        const f = await fixture('no-ship', false)
        await nativeVitest(f)
        let action = executing(await f.engine.advance('run'), 'tests')
        await commit(
            action.attempt.worktree,
            {
                'double.test.js':
                    "import {test, expect} from 'vitest'\nimport {double} from './double.js'\ntest('doubles', () => expect(double(2)).toBe(4))\n",
            },
            '[first] double tests'
        )
        action = executing(await submit(f, result(action)), 'implement')
        expect((await f.store.read('run')).audit.find((row) => row.event === 'red observed')?.details).toMatchObject({
            kind: 'missing-declared-module',
        })
        await commit(action.attempt.worktree, {'double.js': 'export const double = (n) => n * 2\n'}, '[first] double')
        action = executing(await submit(f, result(action)), 'task-review')
        const run = await f.store.read('run')
        expect(run.attempts).toEqual({})
        expect(run.feedback).toEqual([])
    }, 60_000)

    it('goes RED on a declared module imported through a tsconfig alias (decision 24)', async () => {
        const f = await fixture('no-ship', false)
        await nativeVitest(f, {
            'tsconfig.json': JSON.stringify({compilerOptions: {paths: {'@/*': ['./*']}}}),
            'vitest.config.mjs':
                "import {fileURLToPath} from 'node:url'\nexport default {resolve: {alias: {'@': fileURLToPath(new URL('.', import.meta.url))}}}\n",
        })
        let action = executing(await f.engine.advance('run'), 'tests')
        await commit(
            action.attempt.worktree,
            {
                'double.test.js':
                    "import {test, expect} from 'vitest'\nimport {double} from '@/double.js'\ntest('doubles', () => expect(double(2)).toBe(4))\n",
            },
            '[first] double tests'
        )
        action = executing(await submit(f, result(action)), 'implement')
        expect((await f.store.read('run')).audit.find((row) => row.event === 'red observed')?.details).toMatchObject({
            kind: 'missing-declared-module',
        })
        await commit(action.attempt.worktree, {'double.js': 'export const double = (n) => n * 2\n'}, '[first] double')
        action = executing(await submit(f, result(action)), 'task-review')
        expect((await f.store.read('run')).feedback).toEqual([])
    }, 60_000)

    it('delegates a pgTAP-only RED to CI and reaches task-check without parking (decision 7)', async () => {
        const f = await fixture('no-ship', false)
        await nativeVitest(f)
        let action = executing(await f.engine.advance('run'), 'tests')
        await commit(
            action.attempt.worktree,
            {'supabase/tests/value.test.sql': 'select plan(1);\nselect ok(true);\n'},
            '[first] value pgTAP test'
        )
        action = executing(await submit(f, result(action)), 'implement')
        const red = (await f.store.read('run')).audit.find((row) => row.event === 'red observed')
        expect(red?.details).toMatchObject({
            kind: 'delegated-to-ci',
            details: expect.arrayContaining(['Delegated to CI: supabase/tests/value.test.sql']) as string[],
        })
        await commit(action.attempt.worktree, {'value.js': 'export const value = 1\n'}, '[first] value 1')
        action = executing(await submit(f, result(action)), 'task-review')
        const run = await f.store.read('run')
        expect(run.status).toBe('running')
        expect(run.attempts).toEqual({})
        expect(run.audit.map((row) => row.stage)).toContain('task-check')
    }, 60_000)

    it('repairs an unrelated regression at task-check instead of parking at the next baseline', async () => {
        const f = await fixture()
        await nativeVitest(f, {
            'bound.test.js':
                "import {test, expect} from 'vitest'\nimport {value} from './value.js'\ntest('value stays small', () => expect(value).toBeLessThan(5))\n",
        })
        let action = executing(await f.engine.advance('run'), 'implement')
        await commit(action.attempt.worktree, {'value.js': 'export const value = 9\n'}, '[first] value 9')
        action = executing(await submit(f, result(action)), 'implement')
        const run = await f.store.read('run')
        expect(run.status).toBe('running')
        expect(run.attempts).toEqual({'task:first': 1})
        expect(run.feedback.join('\n')).toContain('bound.test.js')
        // Decision 5: a gate repair never scopes the next review.
        expect(run.rereview).toBeUndefined()
    }, 60_000)

    it('re-reviews only the repair diff, then clears the scope and removes accepted snapshots (decision 5, D1)', async () => {
        const f = await fixture()
        let action = executing(await respond(f, await f.engine.advance('run')), 'task-review')
        const reviewed = action.attempt
        const claim = {
            severity: 'important' as const,
            file: 'value.js',
            line: 1,
            quote: 'export const value = 1',
            claim: 'The value must be two',
        }
        action = executing(
            await submit(
                f,
                result(action, {
                    reviews: [
                        {reviewer: 'quality-reviewer', claims: [{...claim, id: 'x', reviewer: 'quality-reviewer'}]},
                    ],
                })
            ),
            'confirm'
        )
        await expect(stat(reviewed.worktree)).rejects.toThrow('ENOENT')
        const id = at((await f.store.read('run')).claims, 0).id
        action = executing(
            await submit(
                f,
                result(action, {confirmations: [{id, confirmed: true, evidence: 'value.js exports one, not two'}]})
            ),
            'implement'
        )
        expect((await f.store.read('run')).rereview).toEqual({
            boundary: 'task-review',
            base: reviewed.head_sha,
            claims: [{file: 'value.js', line: 1, claim: 'The value must be two'}],
        })
        await commit(action.attempt.worktree, {'value.js': 'export const value = 2\n'}, '[first] value 2')
        action = executing(await submit(f, result(action)), 'task-review')
        expect(action.attempt.base_sha).toBe(reviewed.head_sha)
        const brief = await readBrief(action)
        expect(brief).toContain('This is a re-review of a repair.')
        expect(brief).toContain('- value.js:1: The value must be two')
        await respond(f, action)
        expect((await f.store.read('run')).rereview).toBeUndefined()
        expect((await f.store.read('run')).checkpoints.map((row) => row.task_id)).toEqual(['first'])
    }, 60_000)

    it('bases the feature range on the merge-base with the upstream branch (C5)', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        const run = await f.store.read('run')
        expect(await f.runtime.featureBase(run)).toBe(run.spec.base_sha)
        await writeFile(join(f.root, 'notes.md'), 'upstream\n')
        await git(f.root, 'add', 'notes.md')
        await git(f.root, 'commit', '-m', 'upstream change')
        await git(f.root, 'push', 'origin', 'develop')
        const upstream = await git(f.root, 'rev-parse', 'HEAD')
        await git(run.worktree, 'fetch', 'origin')
        await git(run.worktree, 'merge', '--no-edit', 'origin/develop')
        expect(await f.runtime.featureBase(run)).toBe(upstream)
    })
})

const CLAIM = {
    severity: 'important' as const,
    file: 'value.js',
    line: 1,
    quote: 'export const value = 1',
    claim: 'The value must be two',
}

/** Drive the first task to task-review with its budget spent, then confirm one claim so repair exhausts. */
async function exhaustAtTaskReview(f: Fixture): Promise<FeatureAction> {
    const review = executing(await respond(f, await f.engine.advance('run')), 'task-review')
    const run = await f.store.read('run')
    run.attempts['task:first'] = 3
    await f.store.write(run)
    return confirmClaim(f, review)
}

async function confirmClaim(f: Fixture, review: FeatureAction): Promise<FeatureAction> {
    const confirm = executing(
        await submit(
            f,
            result(review, {
                reviews: [{reviewer: 'quality-reviewer', claims: [{...CLAIM, id: 'x', reviewer: 'quality-reviewer'}]}],
            })
        ),
        'confirm'
    )
    const id = at((await f.store.read('run')).claims, 0).id
    return submit(f, result(confirm, {confirmations: [{id, confirmed: true, evidence: 'value.js exports one'}]}))
}

describe('exhausted repair passes (decision 5)', {timeout: 60_000}, () => {
    it('records the exhausted boundary and asks how to continue', async () => {
        const f = await fixture()
        expect(await exhaustAtTaskReview(f)).toMatchObject({kind: 'park'})
        const run = await f.store.read('run')
        expect(run.exhausted).toEqual({
            scope: 'task:first',
            boundary: 'task-review',
            feedback: ['value.js:1: The value must be two'],
        })
        expect(run.question).toContain('resume --answer <guidance>')
        expect(run.question).toContain('--accept')
        await expect(f.engine.resume('run')).rejects.toThrow('answer required')
    })

    it('grants one final pass that can pass the review', async () => {
        const f = await fixture()
        await exhaustAtTaskReview(f)
        await f.engine.resume('run', {answer: 'Return two'})
        let run = await f.store.read('run')
        expect(run).toMatchObject({stage: 'implement', final_pass: true, attempts: {'task:first': 3}})
        expect(run.exhausted).toBeUndefined()
        expect(run.audit.some((row) => row.event === 'repair pass granted')).toBe(true)
        const action = executing(await f.engine.advance('run'), 'implement')
        expect(await readBrief(action)).toContain('Return two')
        await commit(action.attempt.worktree, {'value.js': 'export const value = 2\n'}, '[first] value 2')
        await respond(f, executing(await submit(f, result(action)), 'task-review'))
        run = await f.store.read('run')
        expect(run.checkpoints.map((row) => row.task_id)).toEqual(['first'])
    })

    it('parks again with a new question when the granted pass fails review', async () => {
        const f = await fixture()
        await exhaustAtTaskReview(f)
        await f.engine.resume('run', {answer: 'Return two'})
        const action = executing(await f.engine.advance('run'), 'implement')
        await commit(action.attempt.worktree, {'value.js': 'export const value = 1\n// still one\n'}, '[first] retry')
        const review = executing(await submit(f, result(action)), 'task-review')
        expect(await confirmClaim(f, review)).toMatchObject({kind: 'park'})
        const run = await f.store.read('run')
        expect(run.attempts['task:first']).toBe(3)
        expect(run.exhausted?.boundary).toBe('task-review')
        expect(run.question).toContain('--accept')
    })

    it('accepts the remaining confirmed claims and continues past the review', async () => {
        const f = await fixture()
        await exhaustAtTaskReview(f)
        await f.engine.resume('run', {answer: 'Good enough for now', accept: true})
        const run = await f.store.read('run')
        expect(run.checkpoints.map((row) => row.task_id)).toEqual(['first'])
        expect(run.stage).toBe('slice-check')
        expect(run.feedback).toEqual([])
        expect(run.audit.find((row) => row.event === 'residual claims accepted')?.details).toEqual({
            boundary: 'task-review',
            claims: ['value.js:1: The value must be two'],
            answer: 'Good enough for now',
        })
    })

    it('refuses --accept outside an exhausted review and leaves the run file untouched', async () => {
        const f = await fixture()
        f.runtime.checks = () => Promise.resolve({passed: false, observed: 1, details: ['type error']})
        let action = await f.engine.advance('run')
        for (let pass = 0; pass < 4; pass++) {
            const attempt = executing(action, 'implement').attempt
            await commit(attempt.worktree, {'value.js': `export const value = ${pass + 1}\n`}, `[first] pass ${pass}`)
            action = await submit(f, result(action))
        }
        expect(action).toMatchObject({kind: 'park'})
        const run = await f.store.read('run')
        expect(run.exhausted?.boundary).toBe('task-check')
        expect(run.question).not.toContain('--accept')
        const file = join(f.store.dir('run'), 'state.json')
        const before = await readFile(file, 'utf8')
        await expect(f.engine.resume('run', {answer: 'ship it', accept: true})).rejects.toThrow(
            'accept applies only to a review whose repair passes are exhausted'
        )
        await expect(f.engine.resume('run', {accept: true})).rejects.toThrow('--accept requires --answer')
        expect(await readFile(file, 'utf8')).toBe(before)
    })

    it('grants a spec-scope pass as one spec repair', async () => {
        const f = await fixture()
        const action = await f.engine.advance('run')
        const run = await f.store.read('run')
        run.attempts.spec = 3
        await f.store.write(run)
        expect(await submit(f, result(action, {status: 'spec-defect', message: 'contradiction'}))).toMatchObject({
            kind: 'park',
        })
        expect((await f.store.read('run')).exhausted).toMatchObject({scope: 'spec', boundary: 'spec-repair'})
        await f.engine.resume('run', {answer: 'Prefer the PRD'})
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'execute',
            attempt: {stage: 'spec-repair'},
        })
    })

    it('keeps a granted candidate-acceptance pass task-scoped (E2)', async () => {
        const f = await fixture()
        let action = await f.engine.advance('run')
        action = await respond(f, action, true) // already-satisfied → task-check → task-review
        action = executing(await respond(f, action), 'acceptance')
        const run = await f.store.read('run')
        run.attempts['task:first'] = 3
        await f.store.write(run)
        const acceptance = [{id: 'first:AC1', met: false, evidence: 'value is still zero'}]
        expect(await submit(f, result(action, {acceptance}))).toMatchObject({kind: 'park'})
        const parked = await f.store.read('run')
        expect(parked.exhausted).toMatchObject({scope: 'task:first', boundary: 'task-review'})
        expect(parked.question).not.toContain('--accept')
        await expect(f.engine.resume('run', {answer: 'x', accept: true})).rejects.toThrow('accept applies only')
        const granted = await f.engine.resume('run', {answer: 'Set the value'})
        expect(granted).toMatchObject({stage: 'implement', attempts: {'task:first': 3}})
        expect(granted.attempts.feature).toBeUndefined()
    })

    it('restarts the delivery clock when a repair is scheduled (E3)', async () => {
        const f = await fixture()
        const review = executing(await respond(f, await f.engine.advance('run')), 'task-review')
        const run = await f.store.read('run')
        run.wait_since = '2026-01-01T00:00:00Z'
        await f.store.write(run)
        expect(await confirmClaim(f, review)).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        expect((await f.store.read('run')).wait_since).toBeUndefined()
    })

    it('keeps refusing --answer on an exhausted park written before the record existed', async () => {
        const f = await fixture()
        await exhaustAtTaskReview(f)
        const run = await f.store.read('run')
        delete run.exhausted
        delete run.question
        await f.store.write(run)
        await expect(f.engine.resume('run', {answer: 'more'})).rejects.toThrow('answer requires a pending question')
        expect((await f.engine.resume('run')).status).toBe('running')
    })

    it('never exceeds the budget and keeps exhausted parks answerable (property)', async () => {
        const f = await fixture()
        await exhaustAtTaskReview(f)
        const parked = await f.store.read('run')
        await fc.assert(
            fc.asyncProperty(fc.boolean(), fc.integer({min: 0, max: 3}), async (accept, used) => {
                const run = structuredClone(parked)
                run.attempts['task:first'] = used
                await f.store.write(run)
                const resumed = await f.engine.resume('run', {answer: 'go', accept})
                expect(resumed.attempts['task:first'] ?? 0).toBeLessThanOrEqual(3)
                expect(resumed.exhausted).toBeUndefined()
                expect(resumed.in_flight).toBeUndefined()
                expect(resumed.status).toBe('running')
            }),
            {numRuns: 12}
        )
    })
})

describe('recovery keeps what it cannot judge (E5)', {timeout: 30_000}, () => {
    it('rethrows an infrastructure error and keeps the staged result and the run', async () => {
        const f = await fixture()
        const action = executing(await f.engine.advance('run'), 'implement')
        await commit(action.attempt.worktree, {'value.js': 'export const value = 3\n'}, '[first] value 3')
        const paths = await stage(f, result(action))
        await f.engine.stop('run')
        const file = join(f.store.dir('run'), 'state.json')
        const before = await readFile(file, 'utf8')
        f.store.recordResult = () => Promise.reject(new Error('disk full'))
        await expect(f.engine.resume('run', {recover: true})).rejects.toThrow('disk full; the staged result is kept')
        expect(await readFile(file, 'utf8')).toBe(before)
        await expect(stat(at(Object.values(paths), 0))).resolves.toBeDefined()
    })

    it('retires an invalid staged file as an invalid result with its reason as feedback', async () => {
        const f = await fixture()
        const action = executing(await f.engine.advance('run'), 'implement')
        await writeFile(at(Object.values(action.staged), 0), '{not json')
        await f.engine.stop('run')
        const run = await f.engine.resume('run', {recover: true})
        expect(run.in_flight).toBeUndefined()
        expect(
            run.audit.some((row) => row.event === 'invalid durable result retired; evidence and work retained')
        ).toBe(true)
        expect(run.feedback.join('\n')).toContain('implementer: unparseable JSON')
    })

    it('resumes without --recover when every role has a staged result', async () => {
        const f = await fixture()
        const action = executing(await f.engine.advance('run'), 'implement')
        await commit(action.attempt.worktree, {'value.js': 'export const value = 3\n'}, '[first] value 3')
        await stage(f, result(action))
        await f.engine.stop('run')
        expect((await f.engine.resume('run')).in_flight?.id).toBe(action.attempt.id)
        expect(await f.engine.advance('run')).toMatchObject({
            kind: 'execute',
            attempt: {stage: 'task-review'},
        })
    })

    it('still requires --recover while a role has no staged result', async () => {
        const f = await fixture()
        await f.engine.advance('run')
        await f.engine.stop('run')
        await expect(f.engine.resume('run')).rejects.toThrow('resume --recover')
    })

    it('removes the in-flight review snapshot when the run is cancelled', async () => {
        const f = await fixture()
        const review = executing(await respond(f, await f.engine.advance('run')), 'task-review')
        await f.engine.resume('run', {cancel: true})
        await expect(stat(review.attempt.worktree)).rejects.toThrow('ENOENT')
    })
})

describe('repair returns to the boundary that raised it', {timeout: 60_000}, () => {
    it('rejects already-satisfied for a repair of an accepted task', async () => {
        const f = await fixture()
        const checks = f.runtime.checks.bind(f.runtime)
        f.runtime.checks = (run, stage) =>
            stage === 'slice-check'
                ? Promise.resolve({passed: false, observed: 1, details: ['slice regression']})
                : checks(run, stage)
        let action = await f.engine.advance('run')
        for (let step = 0; step < 6 && (await f.store.read('run')).checkpoints.length === 0; step++) {
            action = await respond(f, action)
        }
        const repair = executing(action, 'implement')
        expect((await f.store.read('run')).checkpoints).toHaveLength(1)
        const next = await submit(f, result(repair, {status: 'already-satisfied'}))
        expect(next).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        const run = await f.store.read('run')
        expect(run.checkpoints).toHaveLength(1)
        expect(run.audit.find((row) => row.event === 'result rejected')?.details).toMatchObject({
            reason: expect.stringContaining('already-satisfied applies only to an unaccepted task') as string,
        })
    })

    async function specReview(f: Fixture, checkpointed: boolean): Promise<FeatureAction> {
        await f.engine.advance('run')
        const run = await f.store.read('run')
        delete run.in_flight
        if (checkpointed) {
            run.checkpoints.push({task_id: 'first', head_sha: run.accepted_sha, spec_digest: run.spec_digest})
        }
        run.repaired_spec = structuredClone(run.spec)
        run.stage = 'spec-review'
        await f.store.write(run)
        const review = executing(await f.engine.advance('run'), 'spec-review')
        return submit(f, result(review))
    }

    it('returns a slice-boundary spec defect to slice-check', async () => {
        const f = await fixture()
        expect(await specReview(f, true)).toMatchObject({kind: 'execute', attempt: {stage: 'slice-review'}})
        const run = await f.store.read('run')
        expect(run.task_index).toBe(0)
        expect(run.audit.some((row) => row.event === 'checks executed' && row.stage === 'slice-check')).toBe(true)
    })

    it('returns a mid-task spec defect to the task it halted', async () => {
        const f = await fixture()
        expect(await specReview(f, false)).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        expect((await f.store.read('run')).task_index).toBe(0)
    })
})

describe('a stop requested during a check', () => {
    it('parks before the next step and clears the request', async () => {
        const f = await fixture()
        const first = await f.engine.advance('run')
        expect(first).toMatchObject({kind: 'execute', attempt: {stage: 'implement'}})
        const checks = f.runtime.checks.bind(f.runtime)
        f.runtime.checks = async (...args) => {
            await f.store.requestStop('run')
            return checks(...args)
        }
        const parked = await respond(f, first)
        expect(parked.kind).toBe('park')
        expect(parked.kind === 'park' && parked.reason).toContain('Explicit stop')
        const run = await f.store.read('run')
        expect(run.stop_reason?.kind).toBe('operator')
        expect(run.audit.some((row) => row.event === 'checks executed')).toBe(true)
        expect(await f.store.stopRequested('run')).toBe(false)
    })
})
