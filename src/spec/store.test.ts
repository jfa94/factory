import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import {mkdtemp, rm, readFile, mkdir, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {githubRef} from './prd-ref.js'
import {SpecStore, makeSpecId} from './store.js'
import {specDir} from './paths.js'
import {parseSpecManifest, SpecPointerSchema, type SpecManifest, type SpecTask} from './schema.js'
import type {Prd} from './schema.js'
import {at, nonNull} from '../shared/index.js'

/** The durable PRD snapshot every S9 write persists beside spec.md. */
const PRD: Prd = {
    issue_number: 123,
    title: 'Checkout Redesign',
    body: '## Requirements\n\n- checkout must work\n\n## Acceptance Criteria\n\n- returns 201',
    labels: ['prd'],
    body_truncated: false,
}

let dataDir: string

beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ws5-store-'))
})
afterEach(async () => {
    await rm(dataDir, {recursive: true, force: true})
})

function newStore(): SpecStore {
    return new SpecStore({dataDir})
}

function request(over: Partial<SpecManifest> = {}): SpecManifest {
    return parseSpecManifest({
        spec_id: '123-checkout',
        issue_number: 123,
        slug: 'checkout',
        repo: 'owner/name',
        generated_at: '2026-06-04T00:00:00.000Z',
        tasks: [
            {
                task_id: 'task_1',
                title: 'Add checkout',
                description: 'checkout flow',
                files: ['src/checkout.ts'],
                acceptance_criteria: ['returns 201'],
                tests_to_write: ['returns 201'],
                depends_on: [],
                risk_tier: 'medium',
                risk_rationale: 'payment',
            },
        ],
        ...over,
    })
}

describe('makeSpecId — issue is the stable key, slug via shared slugify', () => {
    it("spec-id construction: makeSpecId(githubRef(123),'Checkout Redesign') === '123-checkout-redesign'", () => {
        expect(makeSpecId(githubRef(123), 'Checkout Redesign')).toBe('123-checkout-redesign')
    })
    it('rejects a non-positive issue', () => {
        expect(() => makeSpecId(githubRef(0), 'x')).toThrow()
    })
    it('rejects a slug with no usable characters', () => {
        expect(() => makeSpecId(githubRef(1), '!!!')).toThrow()
    })
})

describe('SpecStore.write — durable bare-array tasks.json + pointer', () => {
    it('writes spec.md + a BARE tasks.json array and returns a SpecPointer', async () => {
        const store = newStore()
        const m = request()
        const pointer = await store.write(m, '# Checkout spec', PRD)

        const dir = specDir(dataDir, m.repo, m.spec_id)
        expect(await readFile(join(dir, 'spec.md'), 'utf8')).toBe('# Checkout spec')

        const tasksRaw = JSON.parse(await readFile(join(dir, 'tasks.json'), 'utf8')) as SpecTask[]
        expect(Array.isArray(tasksRaw)).toBe(true) // BARE array, not {tasks:[...]}
        expect(at(tasksRaw, 0).task_id).toBe('task_1')

        expect(SpecPointerSchema.parse(pointer)).toEqual({
            repo: 'owner/name',
            spec_id: '123-checkout',
            issue_number: 123,
        })
    })
})

describe('SpecStore PRD snapshot (S9, Decision 47)', () => {
    it('write persists prd.json beside spec.md', async () => {
        const store = newStore()
        const m = request()
        await store.write(m, '# spec', PRD)

        const dir = specDir(dataDir, m.repo, m.spec_id)
        const persisted = JSON.parse(await readFile(join(dir, 'prd.json'), 'utf8')) as Prd
        expect(persisted).toEqual(PRD)
    })
})

describe('SpecStore.resolveByRef — lookup by issue number', () => {
    it('Δ X: returns an existing request for a known issue number', async () => {
        const store = newStore()
        await store.write(request(), '# spec', PRD)

        const found = await store.resolveByRef('owner/name', githubRef(123))
        expect(found).not.toBeNull()
        expect(nonNull(found).spec_id).toBe('123-checkout')
        expect(at(nonNull(found).tasks, 0).task_id).toBe('task_1')
    })

    it('Δ X: looks up by ISSUE NUMBER even when the slug would differ', async () => {
        const store = newStore()
        // Stored slug is "checkout"; a rerun would never re-derive it — issue is the key.
        await store.write(request({spec_id: '123-checkout', slug: 'checkout'}), '# spec', PRD)
        const found = await store.resolveByRef('owner/name', githubRef(123))
        expect(nonNull(found).spec_id).toBe('123-checkout')
    })

    it('returns null when no spec exists for the issue', async () => {
        const store = newStore()
        expect(await store.resolveByRef('owner/name', githubRef(999))).toBeNull()
    })

    it('returns null when the repo dir does not exist', async () => {
        const store = newStore()
        expect(await store.resolveByRef('nobody/nothing', githubRef(1))).toBeNull()
    })

    it('does not confuse issue 12 with issue 123 (exact issue match)', async () => {
        const store = newStore()
        await store.write(request({spec_id: '123-checkout', issue_number: 123}), '# spec', PRD)
        expect(await store.resolveByRef('owner/name', githubRef(12))).toBeNull()
    })

    it('throws loudly on two dirs for the same issue (store-integrity defect)', async () => {
        const store = newStore()
        await store.write(request({spec_id: '123-checkout'}), '# spec', PRD)
        await store.write(request({spec_id: '123-checkout-v2', slug: 'checkout-v2'}), '# spec', PRD)
        await expect(store.resolveByRef('owner/name', githubRef(123))).rejects.toThrow(/multiple specs/)
    })

    it('a non-positive issue number cannot form a ref', () => {
        expect(() => githubRef(0)).toThrow(/positive integer/)
    })
})

describe('SpecStore.read — round-trips through the durable store', () => {
    it('reconstructs the request from the on-disk bare array + holdout', async () => {
        const store = newStore()
        const m = request()
        await store.write(m, '# spec', PRD)
        const read = await store.read('owner/name', '123-checkout')
        expect(read.issue_number).toBe(123)
        expect(read.slug).toBe('checkout')
        expect(read.generated_at).toBe('2026-06-04T00:00:00.000Z')
        expect(read.tasks).toEqual(m.tasks)
    })

    it('fails loud on a corrupt durable spec rather than treating it as a miss', async () => {
        const store = newStore()
        const dir = specDir(dataDir, 'owner/name', '123-broken')
        await mkdir(dir, {recursive: true})
        // Write an invalid tasks.json (legacy risk value) + a holdout.
        await writeFile(join(dir, 'tasks.json'), JSON.stringify([{task_id: 'x', risk_tier: 'security'}]))
        await writeFile(
            join(dir, 'spec.meta.json'),
            JSON.stringify({issue_number: 123, slug: 'broken', repo: 'owner/name', generated_at: 't'})
        )
        await expect(store.resolveByRef('owner/name', githubRef(123))).rejects.toThrow()
    })
})

describe('SpecStore.deleteByRef — spec replacement', () => {
    it('deletes the canonical spec dir and returns true when a spec exists', async () => {
        const store = newStore()
        await store.write(request(), '# spec', PRD)

        const deleted = await store.deleteByRef('owner/name', githubRef(123))
        expect(deleted).toBe(true)
        // resolveByRef must return null after deletion (the dir is gone)
        expect(await store.resolveByRef('owner/name', githubRef(123))).toBeNull()
    })

    it('returns false (no-op) when no spec exists for the issue', async () => {
        const store = newStore()
        expect(await store.deleteByRef('owner/name', githubRef(999))).toBe(false)
    })

    it('returns false (no-op) when the repo dir does not exist', async () => {
        const store = newStore()
        expect(await store.deleteByRef('nobody/nothing', githubRef(1))).toBe(false)
    })

    it('is idempotent — a second call returns false and does not throw', async () => {
        const store = newStore()
        await store.write(request(), '# spec', PRD)
        await store.deleteByRef('owner/name', githubRef(123))
        expect(await store.deleteByRef('owner/name', githubRef(123))).toBe(false)
    })

    it('a non-positive issue number cannot form a ref', () => {
        expect(() => githubRef(0)).toThrow(/positive integer/)
    })
})
