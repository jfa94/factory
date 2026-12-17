import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {LinearSnapshotReader, LinearSnapshotError} from './linear.js'

let root: string
let reader: LinearSnapshotReader

const snapshot = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'COM-12',
    title: 'Add export',
    description: '- Export a CSV.',
    labels: ['b', 'a'],
    comments: [],
    attachments: [],
    ...over,
})

async function stage(content: unknown, name = 'linear-COM-12.json'): Promise<string> {
    const path = join(root, name)
    await mkdir(root, {recursive: true})
    await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content))
    return path
}

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'linear-'))
    reader = new LinearSnapshotReader({root, bodyMaxBytes: 100})
})
afterEach(async () => {
    await rm(root, {recursive: true, force: true})
})

describe('LinearSnapshotReader', () => {
    it('builds a Prd from the description, omitting empty comments and attachments', async () => {
        const path = await stage(snapshot())
        const prd = await reader.readPrd('com-12', path)
        expect(prd).toEqual({
            linear_id: 'COM-12',
            title: 'Add export',
            body: '- Export a CSV.',
            labels: ['a', 'b'],
            body_truncated: false,
        })
        expect(Object.keys(prd)).not.toContain('comments')
        expect(Object.keys(prd)).not.toContain('attachments')
    })

    it('consumes the snapshot so it cannot satisfy a later freshness check', async () => {
        const path = await stage(snapshot())
        await reader.readPrd('COM-12', path)
        expect(existsSync(path)).toBe(false)
        await expect(reader.readPrd('COM-12', path)).rejects.toThrow(/cannot read Linear snapshot/)
    })

    it('keeps comments and referenced attachments, ordered by time, out of the body', async () => {
        const path = await stage(
            snapshot({
                comments: [
                    {author: 'b', created_at: '2026-01-02T00:00:00Z', body: 'second see https://l/doc'},
                    {author: 'a', created_at: '2026-01-01T00:00:00Z', body: 'first'},
                ],
                attachments: [
                    {ref: 'https://l/doc', title: 'Doc', content: 'text'},
                    {ref: 'https://l/doc', title: 'Shot'},
                ],
            })
        )
        const prd = await reader.readPrd('COM-12', path)
        expect(prd.comments?.map((c) => c.author)).toEqual(['a', 'b'])
        expect(prd.attachments).toHaveLength(2)
        expect(prd.body).toBe('- Export a CSV.')
    })

    it('truncates an over-long description and records the original size', async () => {
        const path = await stage(snapshot({description: 'x'.repeat(150)}))
        const prd = await reader.readPrd('COM-12', path)
        expect(prd.body_truncated).toBe(true)
        expect(prd.body_bytes).toBe(150)
        expect(prd.body).toHaveLength(100)
    })

    it.each([
        ['an id for another issue', {id: 'COM-13'}, /COM-13, expected COM-12/],
        ['a malformed id', {id: 'nope'}, /not a Linear issue id/],
        ['an empty title', {title: '  '}, /empty title/],
        ['an unknown key', {extra: 1}, /invalid Linear snapshot/],
        ['a missing field', {labels: undefined}, /invalid Linear snapshot/],
        ['an attachment nothing references', {attachments: [{ref: 'https://l/doc', title: 'Doc'}]}, /not referenced/],
    ])('fails closed on %s and keeps the file', async (_name, over, message) => {
        const path = await stage(snapshot(over))
        await expect(reader.readPrd('COM-12', path)).rejects.toThrow(message)
        expect(existsSync(path)).toBe(true)
    })

    it('fails closed on malformed JSON', async () => {
        const path = await stage('{nope')
        await expect(reader.readPrd('COM-12', path)).rejects.toThrow()
        expect(await readFile(path, 'utf8')).toBe('{nope')
    })

    it('fails closed on a missing file with the remedy', async () => {
        await expect(reader.readPrd('COM-12', join(root, 'absent.json'))).rejects.toThrow(/Linear MCP/)
    })

    it('rejects a snapshot outside the scratch root', async () => {
        const outside = await mkdtemp(join(tmpdir(), 'outside-'))
        const path = join(outside, 's.json')
        await writeFile(path, JSON.stringify(snapshot()))
        await expect(reader.readPrd('COM-12', path)).rejects.toBeInstanceOf(LinearSnapshotError)
        expect(existsSync(path)).toBe(true)
        await rm(outside, {recursive: true, force: true})
    })

    it('rejects an invalid requested id', async () => {
        const path = await stage(snapshot())
        await expect(reader.readPrd('12', path)).rejects.toThrow(/TEAM-123/)
    })
})
