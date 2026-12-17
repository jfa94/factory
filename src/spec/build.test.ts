/**
 * Spec-build cores (./build.ts), tested DIRECTLY — the resolveSpec / gateSpec /
 * storeSpec envelope contracts against a real SpecStore temp dir with a fake gh.
 * The `factory spec <verb>` CLI dispatch over these (usage edges, repo
 * auto-derive, exit-code mapping) lives in src/cli/subcommands/spec.test.ts.
 */
import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest'
import {rm, mkdir, mkdtemp, writeFile, readFile, access} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {resolveSpec, gateSpec, storeSpec, buildManifest, type SpecBuildDeps} from './build.js'
import {SpecStore} from './store.js'
import type {GhClient} from './gh.js'
import type {Prd} from './schema.js'
import {githubRef} from './prd-ref.js'
import {fakeUsageSignal, type UsageReading} from '../quota/index.js'
import {loadConfig, SPEC_DEFAULTS} from '../config/index.js'
import {stringifyJson} from '../shared/json.js'
import {specBuildDir} from './paths.js'
import {at} from '../shared/index.js'
import {extractPrdRequirements} from './gates.js'

const REPO = 'owner/app'
const ISSUE = 123
const REF = githubRef(ISSUE)

/**
 * A HEALTHY PRD (S9: passes the specifiability gate — ≥200 chars of content,
 * extractable requirements, an AC-shaped section) whose every extractable
 * requirement is fully covered by the passing task's criterion.
 */
const PRD_BODY = [
    '## Summary',
    '',
    'Shoppers authenticate to the application with their email address and password. ' +
        'A successful login issues a session token the client stores and presents on ' +
        'subsequent requests to the application programming interface.',
    '',
    '## Requirements',
    '',
    '- Users must be able to log in with email and password and receive a session token',
    '',
    '## Acceptance Criteria',
    '',
    '- User logs in with valid email and password and receives a session token',
].join('\n')

/** A body the specifiability gate refuses on all three checks. */
const TRIVIAL_BODY = 'Make login better please.'

/** The durable PRD snapshot matching PRD_BODY (S9 — SpecStore.write's third param). */
const PRD: Prd = {
    issue_number: ISSUE,
    title: 'Login',
    body: PRD_BODY,
    labels: [],
    body_truncated: false,
}

const PASS_TASK = {
    task_id: 'T1',
    title: 'Email/password login',
    description: 'Implement email and password login issuing a session token',
    files: ['src/auth/login.ts'],
    acceptance_criteria: ['User logs in with valid email and password and receives a session token'],
    tests_to_write: ['Test login with valid email and password returns a session token'],
    depends_on: [] as string[],
    risk_tier: 'medium' as const,
    risk_rationale: 'auth is security-sensitive',
}

const PASS_GENERATED = {
    specMd: '# Login spec\n\nEmail/password login.',
    slug: 'email-login',
    tasks: [PASS_TASK],
}

/** A vague criterion trips the deterministic testability gate. */
const FAIL_GENERATED = {
    ...PASS_GENERATED,
    tasks: [{...PASS_TASK, acceptance_criteria: ['works well'], tests_to_write: ['smoke test']}],
}

const PASS_VERDICT = {
    decision: 'PASS',
    score: 60,
    per_dimension: {
        granularity: 10,
        dependencies: 10,
        acceptance_criteria: 10,
        tests: 10,
        vertical_slices: 10,
        alignment: 10,
    },
    blockers: [] as string[],
    concerns: [] as string[],
}

/** granularity 5 ≤ floor (5) → NEEDS_REVISION regardless of total. */
const FAIL_VERDICT = {
    decision: 'NEEDS_REVISION',
    score: 45,
    per_dimension: {
        granularity: 5,
        dependencies: 8,
        acceptance_criteria: 8,
        tests: 8,
        vertical_slices: 8,
        alignment: 8,
    },
    blockers: ['granularity too coarse'],
    concerns: [] as string[],
}

let dataDir: string

/** Frozen epoch SECONDS — the unit the quota pacer windows are computed in. */
const NOW = 1_700_000_000

/** Build a usage reading; both windows fresh + future-reset unless overridden. */
function usageReading(opts: {five: number; seven: number}): UsageReading {
    return {
        kind: 'available',
        fiveHour: {utilizationPct: opts.five, resetsAtEpoch: NOW + 18_000},
        sevenDay: {utilizationPct: opts.seven, resetsAtEpoch: NOW + 604_800},
        capturedAt: NOW,
    }
}

const USAGE_OK = usageReading({five: 0, seven: 0})
const USAGE_OVER_5H = usageReading({five: 21, seven: 0}) // hour-1 cap 20, 21 > 20 → pause
const USAGE_OVER_7D = usageReading({five: 0, seven: 21}) // day-1 cap 20, 21 > 20 → suspend
const USAGE_UNAVAILABLE: UsageReading = {kind: 'unavailable', reason: 'usage-cache-missing'}

/** A fake gh that returns the fixed PRD without spawning the real binary. */
const fakeGh: GhClient = {
    fetchPrd(issueNumber: number): Promise<Prd> {
        return Promise.resolve({
            issue_number: issueNumber,
            title: 'Login',
            body: PRD_BODY,
            labels: [],
            body_truncated: false,
        })
    },
}

function deps(): SpecBuildDeps {
    return {
        store: new SpecStore({dataDir}),
        gh: fakeGh,
        config: loadConfig({dataDir}),
        usage: fakeUsageSignal(USAGE_OK),
        now: () => NOW,
        // Scratch root shares the test's own tmp dataDir (fine here — tests don't
        // need scratch/durable separated, just isolated per-test, which dataDir
        // already is). Production wires this to defaultSpecBuildRoot() instead.
        scratchRoot: dataDir,
    }
}

/** Deps whose usage signal returns a fixed (typically over-quota) reading. */
function depsWithUsage(reading: UsageReading): SpecBuildDeps {
    return {...deps(), usage: fakeUsageSignal(reading)}
}

/** Deps whose gh returns a custom PRD body (specifiability-gate tests). */
function depsWithBody(body: string): SpecBuildDeps {
    return {
        ...deps(),
        gh: {
            fetchPrd(issueNumber: number): Promise<Prd> {
                return Promise.resolve({
                    issue_number: issueNumber,
                    title: 'Login',
                    body,
                    labels: [],
                    body_truncated: false,
                })
            },
        },
    }
}

/** The context JSON an agent reads from its brief (the envelope carries only the path). */
async function briefContext(spawn: {brief_path: string}): Promise<Record<string, unknown>> {
    const brief = await readFile(spawn.brief_path, 'utf8')
    const json = /```json\n([\s\S]*?)\n```/.exec(brief)?.[1]
    if (json === undefined) {
        throw new Error(`no context block in ${spawn.brief_path}`)
    }
    return JSON.parse(json) as Record<string, unknown>
}

/** Write a scratch file into the (repo, issue) build dir. */
async function writeScratch(name: string, value: unknown): Promise<void> {
    const dir = specBuildDir(dataDir, REPO, REF)
    await mkdir(dir, {recursive: true})
    await writeFile(join(dir, name), stringifyJson(value), 'utf8')
}

beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'spec-seam-'))
})
afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true})
})

describe('resolveSpec', () => {
    it('emits the apex-pinned generate spawn + writes prd.json when no spec exists', async () => {
        const env = await resolveSpec(deps(), REPO, REF)
        expect(env.kind).toBe('generate')
        if (env.kind !== 'generate') {
            throw new Error('unreachable')
        }

        expect(env.spawn.role).toBe('spec-generator')
        expect(env.spawn.model).toBe('opus')
        expect(env.spawn.effort).toBe('xhigh')
        expect(env.max_iterations).toBe(SPEC_DEFAULTS.maxRegenIterations)
        expect(env.generated_path.endsWith('generated.json')).toBe(true)

        // The bulky context rides in a brief file; the runner pastes a two-line prompt.
        expect('context' in env.spawn).toBe(false)
        expect(env.spawn.prompt.split('\n')).toEqual([
            `Factory pipeline-runner dispatch for ${REPO}, as role spec-generator.`,
            `Read your brief at ${env.spawn.brief_path} and follow it; it names the file your JSON result goes to.`,
        ])
        expect((await briefContext(env.spawn)).body).toBe(PRD_BODY)
        expect(await readFile(env.spawn.brief_path, 'utf8')).toContain(env.generated_path)

        // prd.json was persisted for the gate step to read.
        const prd = JSON.parse(await readFile(env.prd_path, 'utf8')) as Prd
        expect(prd.issue_number).toBe(ISSUE)
        expect(prd.body).toBe(PRD_BODY)
    })
})

describe('resolveSpec specifiability refusal (S9 — Δ pre-generation, zero agent cost)', () => {
    it('a truncated PRD body ends generation, naming the setting and both sizes', async () => {
        const base = depsWithBody(PRD_BODY)
        const env = await resolveSpec(
            {
                ...base,
                gh: {
                    fetchPrd: async (n: number) => ({
                        ...(await base.gh.fetchPrd(n)),
                        body_truncated: true,
                        body_bytes: 70_000,
                    }),
                },
            },
            REPO,
            REF
        )
        expect(env).toMatchObject({kind: 'unspecifiable'})
        const blocker = env.kind === 'unspecifiable' ? env.blockers.join('') : ''
        expect(blocker).toContain('spec.prdBodyMaxBytes')
        expect(blocker).toContain('70000')
        expect(blocker).toContain(String(base.config.spec.prdBodyMaxBytes))
    })

    it('refuses a PRD whose discussion exceeds the size cap instead of truncating it', async () => {
        const base = depsWithBody(PRD_BODY)
        const max = base.config.spec.prdBodyMaxBytes
        const env = await resolveSpec(
            {
                ...base,
                gh: {
                    fetchPrd: async (n: number) => ({
                        ...(await base.gh.fetchPrd(n)),
                        comments: [{author: 'a', created_at: '2026-01-01T00:00:00Z', body: 'x'.repeat(max + 1)}],
                    }),
                },
            },
            REPO,
            REF
        )
        expect(env).toMatchObject({kind: 'unspecifiable'})
        const blocker = env.kind === 'unspecifiable' ? env.blockers.join('') : ''
        expect(blocker).toContain('PRD comments and attachments')
    })

    it('Δ an unspecifiable PRD emits the refusal envelope instead of generate', async () => {
        const env = await resolveSpec(depsWithBody(TRIVIAL_BODY), REPO, REF)
        expect(env.kind).toBe('unspecifiable')
        if (env.kind !== 'unspecifiable') {
            throw new Error('unreachable')
        }

        expect(env.repo).toBe(REPO)
        expect(env.prd).toBe('#123')
        expect(env.blockers.length).toBe(3)
        expect(env.blockers.every((b) => b.startsWith('specifiability:'))).toBe(true)
        // No spawn — the refusal is free.
        expect('spawn' in env).toBe(false)

        // prd.json was still written (inspection aid for the PRD author).
        const prd = JSON.parse(await readFile(env.prd_path, 'utf8')) as Prd
        expect(prd.body).toBe(TRIVIAL_BODY)
    })
})

describe('resolveSpec over an existing spec', () => {
    it('emits generate even when a spec is already stored', async () => {
        const store = new SpecStore({dataDir})
        await store.write(buildManifest(REPO, REF, PASS_GENERATED), PASS_GENERATED.specMd, PRD)

        const env = await resolveSpec(deps(), REPO, REF)
        expect(env.kind).toBe('generate')
    })

    it('the old durable spec SURVIVES resolve — replaced only when store persists the new one', async () => {
        // A mid-loop failure (crash, quota pause) must leave the old spec — and any
        // active run pointing at it — intact. Deletion happens at storeSpec time.
        const store = new SpecStore({dataDir})
        await store.write(buildManifest(REPO, REF, PASS_GENERATED), PASS_GENERATED.specMd, PRD)

        await resolveSpec(deps(), REPO, REF)
        expect((await store.resolveByRef(REPO, REF))?.spec_id).toBe(`${ISSUE}-email-login`)
    })

    it('storeSpec replaces a different-slug old spec — no two-dirs integrity error', async () => {
        // Regen slug drift: the old spec is `123-email-login`, the regenerated one
        // comes back `123-login-rework`. Store must atomically-adjacently swap them.
        const store = new SpecStore({dataDir})
        await store.write(buildManifest(REPO, REF, PASS_GENERATED), PASS_GENERATED.specMd, PRD)

        await resolveSpec(deps(), REPO, REF) // writes scratch prd.json
        await writeScratch('generated.json', {...PASS_GENERATED, slug: 'login-rework'})
        await writeScratch('verdict.json', PASS_VERDICT)

        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('stored')
        if (env.kind !== 'stored') {
            throw new Error('unreachable')
        }
        expect(env.pointer.spec_id).toBe(`${ISSUE}-login-rework`)
        // Exactly one dir remains for the issue — the new one (resolveByRef would
        // throw loud on two).
        expect((await store.resolveByRef(REPO, REF))?.spec_id).toBe(`${ISSUE}-login-rework`)
    })
})

describe('gateSpec', () => {
    it('carries frozen contracts and requirement IDs through malformed-output revisions', async () => {
        const v2 = {
            ...deps(),
            snapshot: () =>
                Promise.resolve({
                    base_sha: 'a'.repeat(40),
                    contracts: {'docs/architecture/overview.md': 'Use the existing auth service'},
                }),
        }
        await resolveSpec(v2, REPO, REF)
        await writeScratch('generated.json', {invalid: 'keep this prior output'})
        const revision = await gateSpec(v2, REPO, REF)
        expect(revision.kind).toBe('revise')
        if (revision.kind !== 'revise') {
            throw new Error('missing revision')
        }
        const context = JSON.stringify(await briefContext(revision.spawn))
        expect(context).toContain('Use the existing auth service')
        expect(context).toContain('keep this prior output')
        expect(context).toContain('R1')
    })

    it('rejects uncovered v2 requirements during generation instead of at run creation', async () => {
        const v2 = {...deps(), snapshot: () => Promise.resolve({base_sha: 'a'.repeat(40), contracts: {}})}
        await resolveSpec(v2, REPO, REF)
        await writeScratch('generated.json', {
            ...PASS_GENERATED,
            tasks: [{...PASS_TASK, slice_id: 'login', requirement_ids: ['R1']}],
        })
        const revision = await gateSpec(v2, REPO, REF)
        expect(revision).toMatchObject({kind: 'revise'})
        if (revision.kind !== 'revise') {
            throw new Error('missing revision')
        }
        expect(revision.blockers.join(' ')).toContain('uncovered requirement')
    })

    it('reports every structural violation once in a single revision', async () => {
        const v2 = {...deps(), snapshot: () => Promise.resolve({base_sha: 'a'.repeat(40), contracts: {}})}
        await resolveSpec(v2, REPO, REF)
        await writeScratch('generated.json', {
            ...PASS_GENERATED,
            tasks: [
                {...PASS_TASK, slice_id: 'login', requirement_ids: ['R9'], files: ['src/a.ts', 'src/a.ts']},
                {...PASS_TASK, task_id: 'T2', slice_id: 'login', requirement_ids: ['R1'], depends_on: ['T9']},
            ],
        })
        const revision = await gateSpec(v2, REPO, REF)
        if (revision.kind !== 'revise') {
            throw new Error('missing revision')
        }
        for (const violation of [
            'T1: lists the same file more than once',
            'T2: unknown dependency: T9',
            'T1: unknown requirement R9',
        ]) {
            expect(revision.blockers.filter((blocker) => blocker === violation)).toHaveLength(1)
        }
    })

    it('refuses to store output changed after the v2 gate/review snapshot', async () => {
        const v2 = {...deps(), snapshot: () => Promise.resolve({base_sha: 'a'.repeat(40), contracts: {}})}
        await resolveSpec(v2, REPO, REF)
        const generated = {
            ...PASS_GENERATED,
            tasks: [
                {
                    ...PASS_TASK,
                    slice_id: 'login',
                    requirement_ids: extractPrdRequirements(PRD_BODY).map((_, index) => `R${index + 1}`),
                },
            ],
        }
        await writeScratch('generated.json', generated)
        expect(await gateSpec(v2, REPO, REF)).toMatchObject({kind: 'review'})
        await writeScratch('verdict.json', PASS_VERDICT)
        await writeScratch('generated.json', {...generated, specMd: '# Replaced after review'})
        await expect(storeSpec(v2, REPO, REF)).rejects.toThrow('changed')
    })

    it('resolves the repository snapshot (and so the base branch) once per spec build', async () => {
        const snapshot = vi.fn(() => Promise.resolve({base_sha: 'a'.repeat(40), contracts: {}}))
        const v2 = {...deps(), snapshot}
        await resolveSpec(v2, REPO, REF)
        await writeScratch('generated.json', {
            ...PASS_GENERATED,
            tasks: [
                {
                    ...PASS_TASK,
                    slice_id: 'login',
                    requirement_ids: extractPrdRequirements(PRD_BODY).map((_, index) => `R${index + 1}`),
                },
            ],
        })
        expect(await gateSpec(v2, REPO, REF)).toMatchObject({kind: 'review'})
        await writeScratch('verdict.json', PASS_VERDICT)
        expect(await storeSpec(v2, REPO, REF)).toMatchObject({kind: 'stored'})
        expect(snapshot).toHaveBeenCalledOnce()
    })

    it('gates and stores a fenced generator reply and a fenced verdict with an identical digest', async () => {
        const v2 = {...deps(), snapshot: () => Promise.resolve({base_sha: 'a'.repeat(40), contracts: {}})}
        await resolveSpec(v2, REPO, REF)
        const generated = {
            ...PASS_GENERATED,
            tasks: [
                {
                    ...PASS_TASK,
                    slice_id: 'login',
                    requirement_ids: extractPrdRequirements(PRD_BODY).map((_, index) => `R${index + 1}`),
                },
            ],
        }
        const dir = specBuildDir(dataDir, REPO, REF)
        const fenced = (value: unknown) => `Here is the result:\n\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\`\n`
        await writeFile(join(dir, 'generated.json'), fenced(generated), 'utf8')
        expect(await gateSpec(v2, REPO, REF)).toMatchObject({kind: 'review'})
        await writeFile(join(dir, 'verdict.json'), fenced(PASS_VERDICT), 'utf8')
        expect(await storeSpec(v2, REPO, REF)).toMatchObject({kind: 'stored'})
    })

    it('emits revise(source=gate) when a deterministic gate blocks', async () => {
        await resolveSpec(deps(), REPO, REF) // writes prd.json
        await writeScratch('generated.json', FAIL_GENERATED)

        const env = await gateSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        if (env.kind !== 'revise') {
            throw new Error('unreachable')
        }
        expect(env.source).toBe('gate')
        expect(env.blockers.length).toBeGreaterThan(0)

        // The revise envelope re-spawns the generator with the PRIOR spec + blockers
        // embedded, so the agent patches it instead of re-authoring from the PRD.
        expect(env.spawn.role).toBe('spec-generator')
        expect(env.spawn.model).toBe('opus')
        const context = await briefContext(env.spawn)
        expect(context.prior_spec_md).toBe(FAIL_GENERATED.specMd)
        expect(context.prior_tasks).toEqual(FAIL_GENERATED.tasks)
        expect(context.review_feedback).toEqual(env.blockers)
    })

    it('emits the apex-pinned review spawn when gates pass', async () => {
        await resolveSpec(deps(), REPO, REF) // writes prd.json
        await writeScratch('generated.json', PASS_GENERATED)

        const env = await gateSpec(deps(), REPO, REF)
        expect(env.kind).toBe('review')
        if (env.kind !== 'review') {
            throw new Error('unreachable')
        }
        expect(env.spawn.role).toBe('spec-reviewer')
        expect(env.spawn.model).toBe('opus')
        expect(env.verdict_path.endsWith('verdict.json')).toBe(true)
        expect((await briefContext(env.spawn)).spec_md).toBe(PASS_GENERATED.specMd)
        expect(await readFile(env.spawn.brief_path, 'utf8')).toContain(env.verdict_path)
    })

    it('a generator that wrote no result file gets a bounded revision, not a crash', async () => {
        await resolveSpec(deps(), REPO, REF)
        const env = await gateSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        if (env.kind !== 'revise') {
            throw new Error('unreachable')
        }
        expect(env.blockers.join(' ')).toContain(`No generated output was written to ${env.generated_path}`)
    })

    it('each dispatch clears the result file it asks the agent to write (no stale result is re-read)', async () => {
        await writeScratch('generated.json', PASS_GENERATED)
        const generate = await resolveSpec(deps(), REPO, REF)
        if (generate.kind !== 'generate') {
            throw new Error('unreachable')
        }
        await expect(access(generate.generated_path)).rejects.toThrow()

        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', FAIL_VERDICT)
        const review = await gateSpec(deps(), REPO, REF)
        if (review.kind !== 'review') {
            throw new Error('unreachable')
        }
        await expect(access(review.verdict_path)).rejects.toThrow()
    })

    it('returns invalid generated output through bounded revision with its validation errors', async () => {
        await resolveSpec(deps(), REPO, REF)
        // A resurrected legacy classifier value must parse-fail, never silently coerce.
        await writeScratch('generated.json', {
            ...PASS_GENERATED,
            tasks: [{...PASS_TASK, risk_tier: 'routine'}],
        })
        const result = await gateSpec(deps(), REPO, REF)
        expect(result.kind).toBe('revise')
        if (result.kind !== 'revise') {
            throw new Error('expected revision')
        }
        expect(result.blockers.join(' ')).toContain('risk_tier')
        expect((await briefContext(result.spawn)).prior_spec_md).toContain('routine')
    })
})

describe('storeSpec', () => {
    it('emits revise(source=review) when the verdict trips the dimension floor', async () => {
        await resolveSpec(deps(), REPO, REF) // writes prd.json (the revise spawn embeds the PRD)
        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', FAIL_VERDICT)

        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        if (env.kind !== 'revise') {
            throw new Error('unreachable')
        }
        expect(env.source).toBe('review')
        expect(env.reason).toMatch(/floor/)
        expect(env.blockers).toContain('granularity too coarse')

        // Same as the gate path: the prior spec + reviewer blockers ride along for a patch.
        expect(env.spawn.role).toBe('spec-generator')
        const context = await briefContext(env.spawn)
        expect(context.prior_spec_md).toBe(PASS_GENERATED.specMd)
        expect(context.prior_tasks).toEqual(PASS_GENERATED.tasks)
        expect(context.review_feedback).toEqual(env.blockers)
    })

    it('throws LOUD when the revise path needs prd.json but resolve never wrote it', async () => {
        // This diff makes storeSpec's revise branch depend on prd.json for the FIRST time
        // (resolve writes it; the doc calls it durable across the loop). With no prd.json on
        // disk the read must fail attributably, not silently degrade the patch context.
        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', FAIL_VERDICT) // NEEDS_REVISION → reads prd.json
        // NOTE: no resolveSpec(), so prd.json is absent.
        await expect(storeSpec(deps(), REPO, REF)).rejects.toThrow(/prd\.json|ENOENT/)
    })

    it('synthesizes [decision.reason] into review_feedback when the reviewer lists no blockers', async () => {
        await resolveSpec(deps(), REPO, REF) // writes prd.json
        await writeScratch('generated.json', PASS_GENERATED)
        // The dimension floor (granularity 5 ≤ 5) trips NEEDS_REVISION even with an empty
        // blockers array — exercising the `[decision.reason]` fallback the truthy-branch test misses.
        await writeScratch('verdict.json', {...FAIL_VERDICT, blockers: []})

        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        if (env.kind !== 'revise') {
            throw new Error('unreachable')
        }
        expect(env.reason).toMatch(/floor/)
        // The fallback reason (not an empty array) is what rides into the patch spawn's feedback.
        expect(env.blockers).toEqual([env.reason])
        expect((await briefContext(env.spawn)).review_feedback).toEqual(env.blockers)
    })

    it('persists the spec on PASS (incl. the durable PRD snapshot) and returns a reusable pointer', async () => {
        await resolveSpec(deps(), REPO, REF) // writes scratch prd.json (S9: store snapshots it)
        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', PASS_VERDICT)

        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('stored')
        if (env.kind !== 'stored') {
            throw new Error('unreachable')
        }
        expect(env.pointer.spec_id).toBe(`${ISSUE}-email-login`)

        // The durable spec is now readable.
        const store = new SpecStore({dataDir})
        const request = await store.read(REPO, env.pointer.spec_id)
        expect(request.tasks).toHaveLength(1)
        expect(at(request.tasks, 0).task_id).toBe('T1')
    })

    it('a reviewer that wrote no verdict is re-dispatched within the regen bound', async () => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', PASS_GENERATED)
        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('review')
        if (env.kind !== 'review') {
            throw new Error('unreachable')
        }
        expect(await readFile(env.spawn.brief_path, 'utf8')).toContain(env.verdict_path)
        expect(JSON.parse(await readFile(join(specBuildDir(dataDir, REPO, REF), 'attempts.json'), 'utf8'))).toEqual({
            iterations: 1,
        })
    })

    it.each([
        ['missing a rubric dimension', 'schema'],
        ['that is not JSON', 'json'],
    ])('re-dispatches the reviewer for a verdict %s, spending one revision', async (_name, kind) => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', PASS_GENERATED)
        const {alignment, ...missingDim} = PASS_VERDICT.per_dimension
        void alignment
        const dir = specBuildDir(dataDir, REPO, REF)
        if (kind === 'schema') {
            await writeScratch('verdict.json', {...PASS_VERDICT, per_dimension: missingDim})
        } else {
            await writeFile(join(dir, 'verdict.json'), '{"decision": ', 'utf8')
        }
        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('review')
        await expect(readFile(join(dir, 'verdict.json'), 'utf8')).rejects.toThrow()
        expect(JSON.parse(await readFile(join(dir, 'attempts.json'), 'utf8'))).toEqual({iterations: 1})
    })
})

// ---------------------------------------------------------------------------
// Entry quota gate (resolveSpec ONLY) — no apex spend STARTS over quota; the
// loop's continuation cost is bounded by attempts.json, never mid-loop gated.
// ---------------------------------------------------------------------------

describe('resolveSpec quota gate (entry-only)', () => {
    it('over the 7d curve on a fresh PRD → pause scope 7d with the reset horizon (no spawn)', async () => {
        const env = await resolveSpec(depsWithUsage(USAGE_OVER_7D), REPO, REF)
        expect(env).toMatchObject({
            kind: 'pause',
            repo: REPO,
            prd: '#123',
            scope: '7d',
            resets_at_epoch: NOW + 604_800,
        })
        expect('spawn' in env).toBe(false)
    })

    it('over the 5h curve → pause scope 5h', async () => {
        const env = await resolveSpec(depsWithUsage(USAGE_OVER_5H), REPO, REF)
        expect(env).toMatchObject({kind: 'pause', scope: '5h', resets_at_epoch: NOW + 18_000})
    })

    it('an unavailable usage reading fails CLOSED → pause scope unavailable, no reset horizon', async () => {
        const env = await resolveSpec(depsWithUsage(USAGE_UNAVAILABLE), REPO, REF)
        expect(env.kind).toBe('pause')
        if (env.kind !== 'pause') {
            throw new Error('unreachable')
        }
        expect(env.scope).toBe('unavailable')
        expect(env.resets_at_epoch).toBeUndefined()
        expect(Object.keys(env).sort()).toEqual(['kind', 'prd', 'reason', 'repo', 'scope'])
    })

    it('an unspecifiable PRD beats the pause (the author learns the PRD is broken even over quota)', async () => {
        const env = await resolveSpec({...depsWithBody(TRIVIAL_BODY), usage: fakeUsageSignal(USAGE_OVER_7D)}, REPO, REF)
        expect(env.kind).toBe('unspecifiable')
    })

    it('ignoreQuota:true skips the gate entirely → generate', async () => {
        const env = await resolveSpec(depsWithUsage(USAGE_OVER_7D), REPO, REF, {ignoreQuota: true})
        expect(env.kind).toBe('generate')
    })

    it('gate and store are NOT quota-gated (a mid-loop pause would waste the paid generator spawn)', async () => {
        await resolveSpec(deps(), REPO, REF) // healthy entry
        await writeScratch('generated.json', PASS_GENERATED)
        expect((await gateSpec(depsWithUsage(USAGE_OVER_7D), REPO, REF)).kind).toBe('review')

        await writeScratch('verdict.json', PASS_VERDICT)
        expect((await storeSpec(depsWithUsage(USAGE_OVER_7D), REPO, REF)).kind).toBe('stored')
    })
})

// ---------------------------------------------------------------------------
// Engine-owned regen bound (attempts.json) — Model A: the ENGINE cuts the loop,
// the runner counts nothing.
// ---------------------------------------------------------------------------

describe('engine-owned regen bound (attempts.json)', () => {
    function depsWithMaxRegens(max: number): SpecBuildDeps {
        const base = deps()
        return {...base, config: {...base.config, spec: {...base.config.spec, maxRegenIterations: max}}}
    }

    async function readAttemptsFile(): Promise<unknown> {
        return JSON.parse(await readFile(join(specBuildDir(dataDir, REPO, REF), 'attempts.json'), 'utf8'))
    }

    it('each revise increments the counter (gate source)', async () => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)

        expect((await gateSpec(deps(), REPO, REF)).kind).toBe('revise')
        expect(await readAttemptsFile()).toEqual({iterations: 1})
        expect((await gateSpec(deps(), REPO, REF)).kind).toBe('revise')
        expect(await readAttemptsFile()).toEqual({iterations: 2})
    })

    it('over maxRegenIterations → terminal spec-defect with iterations + blockers', async () => {
        const d = depsWithMaxRegens(1)
        await resolveSpec(d, REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)

        expect((await gateSpec(d, REPO, REF)).kind).toBe('revise') // 1/1 consumed
        const env = await gateSpec(d, REPO, REF) // would be regen #2 > 1
        expect(env.kind).toBe('spec-defect')
        if (env.kind !== 'spec-defect') {
            throw new Error('unreachable')
        }
        expect(env.source).toBe('gate')
        expect(env.iterations).toBe(1)
        expect(env.max_iterations).toBe(1)
        expect(env.blockers.length).toBeGreaterThan(0)
        // Terminal: no spawn rides along.
        expect('spawn' in env).toBe(false)
    })

    it('gate and review revises share ONE counter (bounds TOTAL regenerations)', async () => {
        const d = depsWithMaxRegens(2)
        await resolveSpec(d, REPO, REF)

        await writeScratch('generated.json', FAIL_GENERATED)
        expect((await gateSpec(d, REPO, REF)).kind).toBe('revise') // gate: 1/2

        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', FAIL_VERDICT)
        expect((await storeSpec(d, REPO, REF)).kind).toBe('revise') // review: 2/2

        await writeScratch('generated.json', PASS_GENERATED) // the revised spec
        const env = await storeSpec(d, REPO, REF) // regen #3 > 2
        expect(env.kind).toBe('spec-defect')
        if (env.kind !== 'spec-defect') {
            throw new Error('unreachable')
        }
        expect(env.source).toBe('review')
        expect(env.iterations).toBe(2)
    })

    it('a fresh resolve emitting generate RESETS the counter', async () => {
        const d = depsWithMaxRegens(1)
        await resolveSpec(d, REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)
        expect((await gateSpec(d, REPO, REF)).kind).toBe('revise') // 1/1 consumed

        // A new build loop for the same issue starts at zero.
        await resolveSpec(d, REPO, REF)
        expect(await readAttemptsFile()).toEqual({iterations: 0})
        expect((await gateSpec(d, REPO, REF)).kind).toBe('revise')
    })

    it('a missing attempts.json counts as 0 (scratch wipe already breaks the loop via generated.json)', async () => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)
        await rm(join(specBuildDir(dataDir, REPO, REF), 'attempts.json'), {force: true})

        expect((await gateSpec(deps(), REPO, REF)).kind).toBe('revise')
        expect(await readAttemptsFile()).toEqual({iterations: 1})
    })

    it('the spec-defect envelope carries EXACTLY {kind, repo, prd, source, iterations, max_iterations, reason, blockers}', async () => {
        const d = depsWithMaxRegens(0)
        await resolveSpec(d, REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)

        const env = await gateSpec(d, REPO, REF)
        expect(env.kind).toBe('spec-defect')
        expect(Object.keys(env).sort()).toEqual([
            'blockers',
            'iterations',
            'kind',
            'max_iterations',
            'prd',
            'reason',
            'repo',
            'source',
        ])
    })
})

// ---------------------------------------------------------------------------
// Envelope exact shapes + durable round-trip (WS-D gap-fill)
// ---------------------------------------------------------------------------

describe('envelope exact shapes (runner contract)', () => {
    it('Δ the unspecifiable envelope carries EXACTLY {kind, repo, prd, prd_path, blockers}', async () => {
        const env = await resolveSpec(depsWithBody(TRIVIAL_BODY), REPO, REF)
        expect(env.kind).toBe('unspecifiable')
        expect(Object.keys(env).sort()).toEqual(['blockers', 'kind', 'prd', 'prd_path', 'repo'])
    })

    it('the gate-failure revise envelope carries EXACTLY {kind, repo, prd, source, reason, blockers, spawn, generated_path}', async () => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', FAIL_GENERATED)

        const env = await gateSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        expect(Object.keys(env).sort()).toEqual([
            'blockers',
            'generated_path',
            'kind',
            'prd',
            'reason',
            'repo',
            'source',
            'spawn',
        ])
    })

    it('the review-failure revise envelope has the SAME shape as the gate one (single revise contract)', async () => {
        await resolveSpec(deps(), REPO, REF)
        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', FAIL_VERDICT)

        const env = await storeSpec(deps(), REPO, REF)
        expect(env.kind).toBe('revise')
        expect(Object.keys(env).sort()).toEqual([
            'blockers',
            'generated_path',
            'kind',
            'prd',
            'reason',
            'repo',
            'source',
            'spawn',
        ])
    })

    it('the stored spec is durable — the round-trip survives scratch-dir deletion (reads never touch scratch)', async () => {
        await resolveSpec(deps(), REPO, REF) // seeds scratch prd.json via the resolve path
        await writeScratch('generated.json', PASS_GENERATED)
        await writeScratch('verdict.json', PASS_VERDICT)
        const env = await storeSpec(deps(), REPO, REF)
        if (env.kind !== 'stored') {
            throw new Error('unreachable')
        }

        // Scratch is transient: nuke the whole build dir, then read everything back
        // from the durable store alone.
        await rm(specBuildDir(dataDir, REPO, REF), {recursive: true, force: true})

        const store = new SpecStore({dataDir})
        const request = await store.read(REPO, env.pointer.spec_id)
        expect(request.tasks).toHaveLength(1)
        expect(at(request.tasks, 0).task_id).toBe('T1')
    })
})
