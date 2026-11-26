import {describe, expect, it, vi} from 'vitest'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {validContract} from '../verifier/deterministic/gate-contract.test.js'
import {defaultConfig} from '../config/schema.js'
import type {ExecResult} from '../shared/exec.js'
import {provisionWorktree} from '../git/provision.js'
import {defaultGateTools, GATE_TIMEOUT_MS} from '../verifier/deterministic/tools.js'
import {FakeVitest, makeFakeTools, proc} from '../verifier/deterministic/fakes.js'
import type * as Tools from '../verifier/deterministic/tools.js'
import {TransientFailure} from './ports.js'
import {classifyChecks, LocalFeatureRuntime, mergeFlag} from './runtime.js'
import {at} from '../shared/assert.js'
import fc from 'fast-check'
import {readFileSync} from 'node:fs'
import {FeatureRunSchema} from './schema.js'

vi.mock('../git/provision.js', () => ({provisionWorktree: vi.fn()}))
vi.mock('../verifier/deterministic/tools.js', async (importOriginal) => {
    const real = await importOriginal<typeof Tools>()
    return {...real, defaultGateTools: vi.fn(real.defaultGateTools)}
})

const sha = 'a'.repeat(40)
interface CapturedCheck {
    bucket: string
    name: string
    state: string
    link: string
    workflow: string
}
const ghFixture = JSON.parse(readFileSync(new URL('./fixtures/gh-delivery.json', import.meta.url), 'utf8')) as {
    checks: Record<
        'passed' | 'skipped' | 'failed' | 'running' | 'status-pending' | 'cancelled' | 'none' | 'missing-pr',
        {code: number; stdout: CapturedCheck[]; stderr: string}
    >
    prView: {reviewDecision: string; mergeStateStatus: string; url: string}
    repoView: Record<string, boolean>
}
const run = FeatureRunSchema.parse({
    version: 2,
    run_id: 'run',
    repo: 'owner/repo',
    root: '/repo',
    branch: 'factory/1-run',
    worktree: '/repo/feature',
    base_branch: 'develop',
    remote: 'origin',
    ship_mode: 'live',
    debug: false,
    e2e: false,
    ignore_quota: false,
    status: 'running',
    stage: 'deliver',
    task_index: 0,
    accepted_sha: sha,
    task_base_sha: sha,
    slice_base_sha: sha,
    attempts: {},
    checkpoints: [],
    answers: [],
    feedback: [],
    claims: [],
    candidate_satisfied: false,
    delivery: {},
    audit: [],
    spec_digest: 'fixture',
    spec: {
        version: 2,
        revision: 1,
        base_sha: sha,
        contracts: {},
        spec_md: 'Return a value.',
        prd: {issue_number: 1, title: 'Value', body: '- Return a value.', labels: [], body_truncated: false},
        tasks: [
            {
                task_id: 'value',
                slice_id: 'slice',
                requirement_ids: ['R1'],
                title: 'Return value',
                description: 'Return a value.',
                files: ['value.ts'],
                acceptance_criteria: ['Return a value.'],
                tests_to_write: ['Assert a value.'],
                depends_on: [],
                risk_tier: 'low',
                risk_rationale: 'Local behavior',
            },
        ],
    },
})
const response = (stdout = '', code = 0, truncated = false): ExecResult => ({
    stdout,
    code,
    truncated,
    stderr: '',
    signal: null,
})
const reply = (...args: Parameters<typeof response>) => Promise.resolve(response(...args))
const pr = {number: 1, url: 'https://example.invalid/1', state: 'OPEN', headRefOid: sha, baseRefName: 'develop'}

function setup() {
    const command = vi.fn((_name: string, args: readonly string[]) => reply(args[0] === 'rev-parse' ? sha : ''))
    const usage = {read: vi.fn().mockResolvedValue({kind: 'unavailable', reason: 'usage-cache-missing'})}
    return {command, usage, runtime: new LocalFeatureRuntime(defaultConfig(), usage, command)}
}
describe('feature runtime external evidence', () => {
    it.each([
        [[pr, pr], 'multiple'],
        [[{...pr, state: 'CLOSED'}], 'closed'],
        [[{...pr, state: 'MERGED', headRefOid: 'b'.repeat(40)}], 'reviewed HEAD'],
    ])('refuses ambiguous or incompatible existing PRs: %j', async (prs, error) => {
        const f = setup()
        f.command.mockImplementation((name) => reply(name === 'gh' ? JSON.stringify(prs) : sha))
        await expect(f.runtime.deliver(run)).rejects.toThrow(error)
        expect(f.command.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false)
    })
    interface Scenario {
        checks: ExecResult
        required?: string[]
        protection?: ExecResult
        merge?: ExecResult
        after?: 'MERGED' | 'OPEN' | 'changed'
        allowed?: Record<string, boolean>
    }
    function deliverWith(scenario: Scenario) {
        const f = setup()
        const merges: (readonly string[])[] = []
        f.command.mockImplementation((name, args) => {
            if (name === 'git') {
                return reply(args[0] === 'rev-parse' ? sha : '')
            }
            if (args[0] === 'api') {
                // A plain GET of the base branch's classic required checks; never a write.
                expect(args).toEqual(['api', 'repos/owner/repo/branches/develop/protection/required_status_checks'])
                const required = scenario.required ?? []
                return Promise.resolve(
                    scenario.protection ??
                        response(JSON.stringify({strict: true, checks: required.map((context) => ({context}))}))
                )
            }
            if (args[1] === 'list') {
                const merged = merges.length > 0
                const after = scenario.after ?? 'MERGED'
                return reply(
                    JSON.stringify([
                        {
                            ...pr,
                            state: merged && after === 'MERGED' ? 'MERGED' : 'OPEN',
                            headRefOid: merged && after === 'changed' ? 'b'.repeat(40) : sha,
                        },
                    ])
                )
            }
            if (args[1] === 'checks') {
                expect(args).toEqual(
                    expect.arrayContaining(['--required', '--json', 'bucket,name,state,link,workflow'])
                )
                return Promise.resolve(scenario.checks)
            }
            if (args[0] === 'repo') {
                return reply(JSON.stringify(scenario.allowed ?? ghFixture.repoView))
            }
            if (args[1] === 'view') {
                return reply(JSON.stringify(ghFixture.prView))
            }
            if (args[1] === 'merge') {
                // Repos may disable auto-merge; required checks are already verified above.
                expect(args).not.toContain('--auto')
                expect(args).toEqual(expect.arrayContaining(['--match-head-commit', sha]))
                merges.push(args)
                return Promise.resolve(scenario.merge ?? response())
            }
            throw new Error(`unexpected command ${name} ${args.join(' ')}`)
        })
        return {f, merges, delivery: f.runtime.deliver(run)}
    }
    const captured = (name: keyof typeof ghFixture.checks, truncated = false): ExecResult => {
        const entry = ghFixture.checks[name]
        return {
            code: entry.code,
            stdout: entry.stdout.length > 0 ? JSON.stringify(entry.stdout) : '',
            stderr: entry.stderr,
            signal: null,
            truncated,
        }
    }
    const namesOf = (name: keyof typeof ghFixture.checks) => ghFixture.checks[name].stdout.map((check) => check.name)

    it('merges when every required check passed and reported', async () => {
        const {merges, delivery} = deliverWith({checks: captured('passed'), required: namesOf('passed')})
        expect(await delivery).toMatchObject({kind: 'merged'})
        expect(merges).toHaveLength(1)
    })
    it('counts a skipped required check as passed and names it', async () => {
        const {merges, delivery} = deliverWith({checks: captured('skipped'), required: namesOf('skipped')})
        const skipped = ghFixture.checks.skipped.stdout.filter((check) => check.bucket === 'skipping')
        expect(await delivery).toMatchObject({kind: 'merged', skipped: skipped.map((check) => check.name)})
        expect(merges).toHaveLength(1)
    })
    it('a failed check names its workflow and log link and how to read the log', async () => {
        const {merges, delivery} = deliverWith({checks: captured('failed')})
        const failed = at(ghFixture.checks.failed.stdout, 0)
        const result = await delivery
        expect(result.kind).toBe('failed')
        expect(result.reason).toContain(`${failed.name} (${failed.workflow}) ${failed.link}`)
        expect(result.reason).toContain('gh run view <id> --log-failed')
        expect(merges).toHaveLength(0)
    })
    it.each([
        ['running', true, 'running: '],
        ['status-pending', false, 'queued: '],
        ['cancelled', false, 'cancelled (needs a re-run): '],
        ['none', false, 'no required checks reported yet'],
    ] as const)('%s checks are pending; running=%s', async (name, running, text) => {
        const {merges, delivery} = deliverWith({checks: captured(name)})
        const result = await delivery
        expect(result).toMatchObject({kind: 'pending', running})
        expect(result.reason).toContain(text)
        expect(merges).toHaveLength(0)
    })
    it('a required context that has not reported is pending and named', async () => {
        const {merges, delivery} = deliverWith({
            checks: captured('passed'),
            required: [...namesOf('passed'), 'Mutation Testing'],
        })
        const result = await delivery
        expect(result).toMatchObject({kind: 'pending', running: false})
        expect(result.reason).toContain('not reported: Mutation Testing')
        expect(merges).toHaveLength(0)
    })
    it.each([
        ['a gh error', captured('missing-pr')],
        ['truncated output', captured('passed', true)],
        ['malformed JSON', response('[{"bucket":')],
        ['an unexpected shape', response(JSON.stringify([{bucket: 'pass'}]))],
    ])('reading checks through %s is transient', async (_label, checks) => {
        await expect(deliverWith({checks}).delivery).rejects.toBeInstanceOf(TransientFailure)
    })
    it.each([
        ['unavailable', response('', 1)],
        ['malformed', response('{"checks": "nope"}')],
    ])('%s required contexts are transient', async (_label, protection) => {
        const {merges, delivery} = deliverWith({checks: captured('passed'), protection})
        await expect(delivery).rejects.toBeInstanceOf(TransientFailure)
        expect(merges).toHaveLength(0)
    })
    it('malformed PR list JSON is transient', async () => {
        const f = setup()
        f.command.mockImplementation((name) => reply(name === 'gh' ? 'not json' : sha))
        await expect(f.runtime.deliver(run)).rejects.toBeInstanceOf(TransientFailure)
        await expect(f.runtime.mergedDelivery(run)).rejects.toBeInstanceOf(TransientFailure)
    })
    it('a policy refusal is reported with the review decision, merge state and URL', async () => {
        const {delivery} = deliverWith({
            checks: captured('passed'),
            required: namesOf('passed'),
            merge: {
                ...response('', 1),
                stderr: 'X Pull request jfa94/asset-generator#9 is not mergeable: the base branch policy prohibits the merge.\n',
            },
        })
        const result = await delivery
        expect(result.kind).toBe('refused')
        expect(result.reason).toContain(`reviewDecision ${ghFixture.prView.reviewDecision}`)
        expect(result.reason).toContain(`mergeStateStatus ${ghFixture.prView.mergeStateStatus}`)
        expect(result.reason).toContain(ghFixture.prView.url)
    })
    it('a PR whose HEAD changed during the merge is refused', async () => {
        const {delivery} = deliverWith({checks: captured('passed'), required: namesOf('passed'), after: 'changed'})
        await expect(delivery).rejects.toThrow('PR changed during merge request')
    })
    it('merges with the method the repository allows', async () => {
        const {merges, delivery} = deliverWith({
            checks: captured('passed'),
            required: namesOf('passed'),
            allowed: {squashMergeAllowed: false, mergeCommitAllowed: true, rebaseMergeAllowed: false},
        })
        await delivery
        expect(merges[0]).toContain('--merge')
    })
    it.each([
        [true, true, true, '--squash'],
        [true, false, false, '--squash'],
        [true, true, false, '--squash'],
        [true, false, true, '--squash'],
        [false, true, false, '--merge'],
        [false, true, true, '--merge'],
        [false, false, true, '--rebase'],
        [false, false, false, '--squash'],
    ])('merge method squash=%s merge=%s rebase=%s -> %s', (squash, merge, rebase, flag) => {
        expect(mergeFlag({squashMergeAllowed: squash, mergeCommitAllowed: merge, rebaseMergeAllowed: rebase})).toBe(
            flag
        )
    })
    it('classification follows: any failure, then unfinished or unreported, else merge', () => {
        const check = fc.record({
            bucket: fc.constantFrom('pass', 'fail', 'pending', 'skipping', 'cancel'),
            name: fc.string(),
            state: fc.constantFrom('SUCCESS', 'FAILURE', 'IN_PROGRESS', 'PENDING', 'QUEUED', 'SKIPPED', 'CANCELLED'),
            link: fc.string(),
            workflow: fc.string(),
        })
        fc.assert(
            fc.property(fc.array(check), fc.array(fc.string(), {maxLength: 2}), (checks, absent) => {
                const verdict = classifyChecks(checks, absent)
                const buckets = checks.map((c) => c.bucket)
                if (buckets.includes('fail')) {
                    expect(verdict.kind).toBe('failed')
                } else if (
                    checks.length === 0 ||
                    absent.length > 0 ||
                    buckets.some((b) => b === 'pending' || b === 'cancel')
                ) {
                    expect(verdict).toMatchObject({
                        kind: 'pending',
                        running: checks.some(
                            (c) => c.bucket !== 'pass' && c.bucket !== 'skipping' && c.state === 'IN_PROGRESS'
                        ),
                    })
                } else {
                    expect(verdict).toEqual({
                        kind: 'pass',
                        skipped: checks.filter((c) => c.bucket === 'skipping').map((c) => c.name),
                    })
                }
            })
        )
    })
    it('reads required checks for a slashed base branch through its URL-encoded name', async () => {
        const f = setup()
        const slashed = {...run, base_branch: 'release/2026'}
        f.command.mockImplementation((name, args) => {
            if (name === 'git') {
                return reply(args[0] === 'rev-parse' ? sha : '')
            }
            if (args[1] === 'list') {
                return reply(JSON.stringify([{...pr, baseRefName: 'release/2026'}]))
            }
            if (args[1] === 'checks') {
                return Promise.resolve(captured('passed'))
            }
            if (args[0] === 'api') {
                return reply(JSON.stringify({strict: true, checks: [{context: 'Build'}]}))
            }
            throw new Error('unexpected command')
        })
        expect(await f.runtime.deliver(slashed)).toMatchObject({kind: 'pending'})
        expect(f.command).toHaveBeenCalledWith(
            'gh',
            ['api', 'repos/owner/repo/branches/release%2F2026/protection/required_status_checks'],
            expect.anything()
        )
    })
    it('recognizes an already merged reviewed PR without pushing again', async () => {
        const f = setup()
        f.command.mockImplementation((name) => reply(name === 'gh' ? JSON.stringify([{...pr, state: 'MERGED'}]) : sha))
        expect(await f.runtime.deliver(run)).toMatchObject({kind: 'merged', head: sha})
        expect(await f.runtime.mergedDelivery(run)).toMatchObject({kind: 'merged', head: sha})
        expect(f.command.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false)
    })
    it('closes the PRD issue with a comment naming the merged PR and base', async () => {
        const f = setup()
        f.command.mockImplementation(() => reply(''))
        await f.runtime.closeIssue(run, 7)
        expect(f.command).toHaveBeenCalledWith(
            'gh',
            ['issue', 'close', '1', '--repo', 'owner/repo', '--comment', 'Delivered by #7, merged into develop.'],
            expect.anything()
        )
    })
    it('rejects a merged PR at another HEAD and treats no merged PR as absent', async () => {
        const f = setup()
        f.command.mockImplementation((name) => reply(name === 'gh' ? '[]' : sha))
        expect(await f.runtime.mergedDelivery(run)).toBeUndefined()
        f.command.mockImplementation((name) =>
            reply(name === 'gh' ? JSON.stringify([{...pr, headRefOid: 'b'.repeat(40)}]) : sha)
        )
        await expect(f.runtime.mergedDelivery(run)).rejects.toThrow('differs')
    })
    it('preserves active merge conflicts and surfaces unrelated merge failures', async () => {
        const f = setup()
        f.command.mockImplementation((_name, args) => {
            if (args[0] === 'merge-base') {
                return reply('', 1)
            }
            if (args[0] === 'merge') {
                return reply('merge failed', 1)
            }
            if (args[0] === 'diff') {
                return reply('value.ts')
            }
            return reply(sha)
        })
        expect(await f.runtime.reconcileBase(run)).toBe('conflict')
        expect(f.command.mock.calls.some(([, args]) => args.includes('--abort'))).toBe(false)
        f.command.mockImplementation((_name, args) =>
            reply('', ['merge-base', 'merge'].includes(args[0] ?? '') ? 1 : 0)
        )
        await expect(f.runtime.reconcileBase(run)).rejects.toThrow('base integration failed')
    })
    it('rejects failed/truncated Git evidence rather than interpreting absence', async () => {
        const f = setup()
        f.command.mockResolvedValue(response('', 2))
        await expect(f.runtime.ancestor('/repo', sha, sha)).rejects.toThrow('ancestry')
        await expect(f.runtime.noChanges(run)).rejects.toThrow()
        f.command.mockResolvedValue(response('partial', 0, true))
        await expect(f.runtime.head('/repo')).rejects.toThrow('failed')
    })
    it('checks citations against committed source and detects database changes', async () => {
        const f = setup()
        f.command.mockResolvedValue(response('first line\nreturn requestedValue\nlast line'))
        const claim = {
            id: 'c',
            reviewer: 'quality-reviewer',
            severity: 'important' as const,
            file: 'value.ts',
            line: 2,
            quote: 'return requestedValue',
            claim: 'Wrong value',
        }
        expect(await f.runtime.citation('/repo', claim)).toBe(true)
        expect(await f.runtime.citation('/repo', {...claim, quote: 'not present in source'})).toBe(false)
        expect(await f.runtime.citation('/repo', {...claim, file: '../outside'})).toBe(false)
        expect(await f.runtime.citation('/repo', {...claim, quote: '  return\t  requestedValue\n'})).toBe(true)
        expect(await f.runtime.citation('/repo', {...claim, quote: 'line\n   return requestedValue'})).toBe(true)
        expect(await f.runtime.citation('/repo', {...claim, quote: ' '.repeat(10)})).toBe(false)
        f.command.mockImplementation((_name, args) => reply(args[0] === 'ls-tree' ? '' : 'return requestedValue'))
        expect(await f.runtime.citation('/repo', claim)).toBe(false)
        f.command.mockResolvedValue(response('supabase/migrations/001.sql'))
        expect(await f.runtime.databaseChanged(run, sha)).toBe(true)
    })
    it.each([
        ['git fetch', (args: readonly string[]) => args[0] === 'fetch', 'reconcile'],
        ['gh pr list', (args: readonly string[]) => args[1] === 'list', 'deliver'],
        ['git push', (args: readonly string[]) => args[0] === 'push', 'deliver'],
        ['gh pr create', (args: readonly string[]) => args[1] === 'create', 'deliver'],
        ['gh pr list', (args: readonly string[]) => args[1] === 'list', 'merged'],
    ] as const)('classifies a failed %s as transient (%s)', async (_label, failing, call) => {
        const f = setup()
        f.command.mockImplementation((name, args) =>
            failing(args) ? reply('network down', 1) : reply(name === 'gh' ? '[]' : sha)
        )
        const pending =
            call === 'reconcile'
                ? f.runtime.reconcileBase(run)
                : call === 'merged'
                  ? f.runtime.mergedDelivery(run)
                  : f.runtime.deliver(run)
        await expect(pending).rejects.toBeInstanceOf(TransientFailure)
    })
    it('treats a PR missing after push and unreadable checks as transient, an ambiguous PR as fatal', async () => {
        const f = setup()
        f.command.mockImplementation((name) => reply(name === 'gh' ? '[]' : sha))
        await expect(f.runtime.deliver(run)).rejects.toThrow(
            new TransientFailure('feature PR identity is missing after push')
        )
        let lists = 0
        f.command.mockImplementation((name, args) =>
            reply(name === 'gh' && args[1] === 'list' ? JSON.stringify(lists++ ? [pr, pr] : []) : sha)
        )
        const ambiguous = f.runtime.deliver(run)
        await expect(ambiguous).rejects.toThrow('ambiguous after push')
        await expect(ambiguous).rejects.not.toBeInstanceOf(TransientFailure)
        f.command.mockImplementation((name, args) =>
            args[1] === 'checks' ? reply('', 2) : reply(name === 'gh' ? JSON.stringify([pr]) : sha)
        )
        await expect(f.runtime.deliver(run)).rejects.toBeInstanceOf(TransientFailure)
    })
    it('removes a snapshot whose provisioning failed and reports the failure as transient', async () => {
        const f = setup()
        vi.mocked(provisionWorktree).mockRejectedValueOnce(new Error('pnpm install failed'))
        await expect(f.runtime.snapshot(run, 'a1', sha)).rejects.toThrow(
            new TransientFailure('worktree setup failed: pnpm install failed')
        )
        const target = '/repo/.claude/worktrees/review-run-a1'
        expect(f.command).toHaveBeenLastCalledWith('git', ['worktree', 'remove', '--force', target], '/repo')
        vi.mocked(provisionWorktree).mockResolvedValueOnce(undefined)
        expect(await f.runtime.snapshot(run, 'a2', sha)).toBe('/repo/.claude/worktrees/review-run-a2')
    })
    it('removes a snapshot worktree from the run root and reads the feature base in the feature worktree', async () => {
        const f = setup()
        await f.runtime.removeSnapshot(run, '/repo/.claude/worktrees/review-run-a1')
        expect(f.command).toHaveBeenLastCalledWith(
            'git',
            ['worktree', 'remove', '--force', '/repo/.claude/worktrees/review-run-a1'],
            '/repo'
        )
        f.command.mockImplementation(() => reply(`${sha}\n`))
        expect(await f.runtime.featureBase(run)).toBe(sha)
        expect(f.command).toHaveBeenLastCalledWith('git', ['merge-base', 'HEAD', 'origin/develop'], '/repo/feature')
    })
    it('reports a failed feature worktree provision as transient', async () => {
        const f = setup()
        f.command.mockImplementation((_name, args) => reply(args[0] === 'symbolic-ref' ? 'factory/1-run' : sha))
        vi.mocked(provisionWorktree).mockRejectedValueOnce('offline')
        const error = await f.runtime.prepare({...run, root: '/repo', worktree: '/repo'}).catch((e: unknown) => e)
        expect(error).toBeInstanceOf(TransientFailure)
        expect((error as Error).message).toBe('worktree setup failed: offline')
    })
    // Captured from real installs whose lockfile no longer matches package.json.
    const PNPM_OUTDATED =
        '[ERR_PNPM_OUTDATED_LOCKFILE] Cannot install with "frozen-lockfile" because pnpm-lock.yaml is not up to date with <ROOT>/package.json'
    const NPM_CI_OUT_OF_SYNC =
        'npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync. Please update your lock file with `npm install` before continuing.'
    it.each([PNPM_OUTDATED, NPM_CI_OUT_OF_SYNC, 'remote: HTTP 401 Unauthorized'])(
        'parks a provision that fails on %j at once with the remedy',
        async (output) => {
            const f = setup()
            f.command.mockImplementation((_name, args) => reply(args[0] === 'symbolic-ref' ? 'factory/1-run' : sha))
            vi.mocked(provisionWorktree).mockRejectedValueOnce(new Error(`install failed\n${output}`))
            const error = await f.runtime.prepare({...run, root: '/repo', worktree: '/repo'}).catch((e: unknown) => e)
            expect(error).toBeInstanceOf(Error)
            expect(error).not.toBeInstanceOf(TransientFailure)
            expect((error as Error).message).toMatch(/then resume the run/)
        }
    )
    it.each([
        'git@github.com: Permission denied (publickey).',
        'fatal: Authentication failed for https://github.com/example/app.git/',
        "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
        'HTTP 401: Bad credentials (https://api.github.com/graphql)\nTry authenticating with:  gh auth login',
        'ERROR: Repository not found.',
    ])('parks a git or gh call that fails on %j at once', async (stderr) => {
        const f = setup()
        f.command.mockResolvedValueOnce({...response('', 128), stderr})
        const error = await f.runtime.checked('git', ['push', 'origin'], '/repo', true).catch((e: unknown) => e)
        expect(error).not.toBeInstanceOf(TransientFailure)
        expect((error as Error).message).toContain('gh auth status')
    })
    it('keeps an unmatched or rate-limited git or gh failure transient', async () => {
        const f = setup()
        for (const stderr of ['HTTP 403: API rate limit exceeded', 'Could not resolve host: github.com']) {
            f.command.mockResolvedValueOnce({...response('', 1), stderr})
            await expect(f.runtime.checked('gh', ['pr', 'view'], '/repo', true)).rejects.toBeInstanceOf(
                TransientFailure
            )
        }
    })
    it('uses quota evidence unless the run explicitly overrides it', async () => {
        const f = setup()
        expect(await f.runtime.quota({...run, ignore_quota: true})).toBeUndefined()
        expect(f.usage.read).not.toHaveBeenCalled()
        await expect(f.runtime.quota(run)).rejects.toBeInstanceOf(TransientFailure)
        expect(f.usage.read).toHaveBeenCalledOnce()
    })
    it.each([
        // [5h elapsed in window, 7d utilization, expected seconds]
        [600, 0, 3000], // next window-hour boundary
        [3590, 0, 60], // clamped up to 60
        [600, 100, 3600], // 7d breach: next window-day is a day away, clamped to 3600
    ])('waits until the next quota window boundary (elapsed %i, 7d %i%%)', async (elapsed, weekly, seconds) => {
        const f = setup()
        const now = 1_000_000
        f.usage.read.mockResolvedValue({
            kind: 'available',
            fiveHour: {utilizationPct: 100, resetsAtEpoch: now + 18_000 - elapsed},
            sevenDay: {utilizationPct: weekly, resetsAtEpoch: now + 86_400},
            capturedAt: now,
        })
        expect(await f.runtime.quota(run, now)).toMatchObject({seconds})
    })
    it('unavailable quota evidence is transient and names the remedy', async () => {
        const quota = setup().runtime.quota(run)
        await expect(quota).rejects.toBeInstanceOf(TransientFailure)
        await expect(quota).rejects.toThrow('usage unavailable: usage-cache-missing')
        await expect(quota).rejects.toThrow('factory scaffold')
        await expect(quota).rejects.toThrow(`factory resume --run ${run.run_id} --ignore-quota`)
    })
    it('validates spec repair against the unchanged PRD', async () => {
        const f = setup()
        await expect(f.runtime.validateRepair(run, {...run.spec, tasks: []})).rejects.toThrow()
        await expect(f.runtime.validateRepair(run, run.spec)).resolves.toBeUndefined()
    })
    it('a timed-out e2e run fails the feature check under the gate timeout', async () => {
        const f = setup()
        f.command.mockImplementation((name: string, args: readonly string[]) =>
            name === 'pnpm'
                ? Promise.resolve({...response('{"stats":', 1), code: null, timedOut: true})
                : reply(
                      args[0] === 'rev-parse' || args[0] === 'merge-base'
                          ? sha
                          : args[0] === 'ls-tree'
                            ? '.factory/gates.json'
                            : args[0] === 'show'
                              ? JSON.stringify(validContract())
                              : ''
                  )
        )
        vi.mocked(defaultGateTools).mockReturnValueOnce(
            makeFakeTools({vitest: new FakeVitest(proc(0, 'Tests  1 passed'))})
        )
        const worktree = await mkdtemp(join(tmpdir(), 'factory-e2e-'))
        await mkdir(join(worktree, '.factory'))
        await writeFile(join(worktree, '.factory', 'gates.json'), '{not json')
        const result = await f.runtime.checks({...run, e2e: true, worktree}, 'feature-check')
        await rm(worktree, {recursive: true, force: true})
        expect(f.command).toHaveBeenCalledWith(
            'pnpm',
            ['exec', 'playwright', 'test', '--reporter=json'],
            worktree,
            GATE_TIMEOUT_MS
        )
        expect(result.passed).toBe(false)
        expect(result.details).toContain('E2E: timed out after 60 min')
    })
    it('fails a check whose test command ran zero tests', async () => {
        const f = setup()
        f.command.mockImplementation((_name: string, args: readonly string[]) =>
            reply(
                args[0] === 'rev-parse' || args[0] === 'merge-base'
                    ? sha
                    : args[0] === 'ls-tree'
                      ? '.factory/gates.json'
                      : args[0] === 'show'
                        ? JSON.stringify(validContract())
                        : ''
            )
        )
        vi.mocked(defaultGateTools).mockReturnValueOnce(
            makeFakeTools({vitest: new FakeVitest(proc(0, '      Tests  3 skipped (3)'))})
        )
        const result = await f.runtime.checks(run, 'feature-check')
        expect(result.passed).toBe(false)
        expect(result.details).toContain('No test executed: the test command ran zero tests.')
    })
    it('reads the gate contract from the spec base, never the worktree copy', async () => {
        const f = setup()
        vi.mocked(defaultGateTools).mockReturnValueOnce(
            makeFakeTools({vitest: new FakeVitest(proc(0, 'Tests  1 passed'))})
        )
        const worktree = await mkdtemp(join(tmpdir(), 'factory-contract-'))
        await mkdir(join(worktree, '.factory'))
        await writeFile(join(worktree, '.factory', 'gates.json'), JSON.stringify(validContract()))
        await expect(f.runtime.checks({...run, worktree}, 'task-check')).rejects.toThrow('no .factory/gates.json')
        await rm(worktree, {recursive: true, force: true})
        expect(f.command).toHaveBeenCalledWith(
            'git',
            ['ls-tree', '--name-only', sha, '--', '.factory/gates.json'],
            run.root
        )
    })
    it('names the full subcommand when a git or gh command fails', async () => {
        const fail = vi.fn().mockResolvedValue({stdout: '', stderr: 'boom', code: 1, signal: null, truncated: false})
        const runtime = new LocalFeatureRuntime(defaultConfig(), setup().usage, fail)
        await expect(runtime.checked('gh', ['pr', 'merge', '7'], '/repo')).rejects.toThrow('gh pr merge failed: boom')
        await expect(runtime.checked('git', ['push', 'origin'], '/repo')).rejects.toThrow('git push failed: boom')
    })
    /** A runtime whose git answers serve `contract` as the base snapshot's gate contract. */
    function withBaseContract(contract: Record<string, unknown>) {
        const f = setup()
        f.command.mockImplementation((name: string, args: readonly string[]) =>
            name === 'git'
                ? reply(
                      args[0] === 'rev-parse' || args[0] === 'merge-base'
                          ? sha
                          : args[0] === 'ls-tree'
                            ? '.factory/gates.json'
                            : args[0] === 'show'
                              ? JSON.stringify(contract)
                              : ''
                  )
                : reply('{"stats":{"expected":1,"unexpected":0,"skipped":0,"flaky":0}}')
        )
        return f
    }
    it('runs gate tools with the base contract env; a worktree edit has no effect', async () => {
        const f = withBaseContract({...validContract(), env: {DATABASE_URL: 'postgres://gate'}})
        vi.mocked(defaultGateTools).mockReturnValueOnce(
            makeFakeTools({vitest: new FakeVitest(proc(0, 'Tests  1 passed'))})
        )
        const worktree = await mkdtemp(join(tmpdir(), 'factory-env-'))
        await mkdir(join(worktree, '.factory'))
        await writeFile(join(worktree, '.factory', 'gates.json'), JSON.stringify({...validContract(), env: {X: 'y'}}))
        await f.runtime.checks({...run, worktree}, 'task-check')
        await rm(worktree, {recursive: true, force: true})
        expect(defaultGateTools).toHaveBeenLastCalledWith({DATABASE_URL: 'postgres://gate'})
    })
    it("titles a new PR from the base contract's prTitle", async () => {
        const f = setup()
        const contract = {...validContract(), prTitle: 'feat(#<issue>): <title>'}
        f.command.mockImplementation((name: string, args: readonly string[]) =>
            name === 'gh'
                ? reply('[]')
                : reply(
                      args[0] === 'ls-tree'
                          ? '.factory/gates.json'
                          : args[0] === 'show'
                            ? JSON.stringify(contract)
                            : sha
                  )
        )
        await expect(f.runtime.deliver(run)).rejects.toBeInstanceOf(TransientFailure)
        const create = f.command.mock.calls.find(([name, args]) => name === 'gh' && args[1] === 'create')
        const args = create?.[1] ?? []
        expect(args[args.indexOf('--title') + 1]).toBe(`feat(#${run.spec.prd.issue_number}): ${run.spec.prd.title}`)
    })
    it('runs the e2e suite the base contract names', async () => {
        const f = withBaseContract({...validContract(), e2e: {command: 'pnpm run e2e', dir: 'tests/e2e'}})
        vi.mocked(defaultGateTools).mockReturnValueOnce(
            makeFakeTools({vitest: new FakeVitest(proc(0, 'Tests  1 passed'))})
        )
        await f.runtime.checks({...run, e2e: true}, 'feature-check')
        expect(f.command).toHaveBeenCalledWith('pnpm', ['run', 'e2e'], run.worktree, GATE_TIMEOUT_MS)
    })
})
