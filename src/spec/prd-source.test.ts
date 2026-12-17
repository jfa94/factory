import {describe, expect, it, vi} from 'vitest'
import type {GhClient} from './gh.js'
import type {LinearClient} from './linear.js'
import {discussionSize, fetchPrd} from './prd-source.js'
import {githubRef, linearRef} from './prd-ref.js'
import type {Prd} from './schema.js'

const prd = (over: Partial<Prd> = {}): Prd => ({
    issue_number: 1,
    title: 'T',
    body: 'B',
    labels: [],
    body_truncated: false,
    ...over,
})

function sources() {
    const ghFetch = vi.fn(() => Promise.resolve(prd()))
    const linearRead = vi.fn(() => Promise.resolve(prd({issue_number: undefined, linear_id: 'COM-1'})))
    const gh = {fetchPrd: ghFetch} as unknown as GhClient
    const linear: LinearClient = {readPrd: linearRead}
    return {gh, linear, ghFetch, linearRead}
}

describe('fetchPrd', () => {
    it('routes GitHub refs to gh with the repo', async () => {
        const s = sources()
        await fetchPrd(githubRef(7), s, {repo: 'o/n'})
        expect(s.ghFetch).toHaveBeenCalledWith(7, {repo: 'o/n'})
        expect(s.linearRead).not.toHaveBeenCalled()
    })

    it('refuses a snapshot for a GitHub ref', async () => {
        await expect(fetchPrd(githubRef(7), sources(), {snapshot: '/x'})).rejects.toThrow('Linear')
    })

    it('routes Linear refs to the snapshot reader', async () => {
        const s = sources()
        await fetchPrd(linearRef('com-1'), s, {snapshot: '/snap.json'})
        expect(s.linearRead).toHaveBeenCalledWith('COM-1', '/snap.json')
        expect(s.ghFetch).not.toHaveBeenCalled()
    })

    it('fails loudly for a Linear ref with no snapshot or no reader', async () => {
        await expect(fetchPrd(linearRef('COM-1'), sources(), {})).rejects.toThrow('--snapshot')
        await expect(fetchPrd(linearRef('COM-1'), {gh: sources().gh}, {snapshot: '/x'})).rejects.toThrow('wired')
    })
})

describe('discussionSize', () => {
    it('is zero without discussion and counts UTF-8 bytes of comments and attachment text', () => {
        expect(discussionSize(prd())).toBe(0)
        expect(
            discussionSize(
                prd({
                    comments: [{author: 'a', created_at: '2026-01-01T00:00:00Z', body: 'é'}],
                    attachments: [
                        {ref: 'r', title: 't', content: 'abc'},
                        {ref: 'i', title: 'img'},
                    ],
                })
            )
        ).toBe(5)
    })
})
