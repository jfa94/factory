import {describe, expect, it} from 'vitest'
import fc from 'fast-check'
import {githubRef, linearRef, parseSpecId, prdKey, prdLabel, prdRefOf} from './prd-ref.js'

const linearId = fc
    .tuple(fc.stringMatching(/^[A-Z][A-Z0-9]{0,9}$/), fc.integer({min: 1, max: 999_999_999}))
    .map(([team, n]) => `${team}-${n}`)

describe('prd-ref', () => {
    it('keys and labels a GitHub issue as before', () => {
        expect(prdKey(githubRef(123))).toBe('123')
        expect(prdLabel(githubRef('123'))).toBe('#123')
    })

    it('canonicalises Linear ids to upper case', () => {
        const ref = linearRef(' com-123 ')
        expect(prdKey(ref)).toBe('COM-123')
        expect(prdLabel(ref)).toBe('COM-123')
    })

    it.each(['', '123', 'COM', 'COM-', 'COM-0', 'COM-012', '1COM-1', 'CO_M-1', 'COM-1-2', 'A'.repeat(11) + '-1'])(
        'rejects Linear id %j',
        (raw) => {
            expect(() => linearRef(raw)).toThrow(/TEAM-123/)
        }
    )

    it.each(['0', '-1', '1.5', 'abc', '', '12a'])('rejects GitHub number %j', (raw) => {
        expect(() => githubRef(raw)).toThrow(/positive integer/)
    })

    it('derives the ref from stored identity and requires exactly one field', () => {
        expect(prdRefOf({issue_number: 7})).toEqual({source: 'github', number: 7})
        expect(prdRefOf({linear_id: 'COM-7'})).toEqual({source: 'linear', id: 'COM-7'})
        expect(() => prdRefOf({})).toThrow(/exactly one/)
        expect(() => prdRefOf({issue_number: 7, linear_id: 'COM-7'})).toThrow(/exactly one/)
    })

    it('round-trips any Linear id through a spec id', () => {
        fc.assert(
            fc.property(linearId, fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,20}$/), (id, slug) => {
                const ref = linearRef(id)
                expect(parseSpecId(`${prdKey(ref)}-${slug}`)).toEqual({ref, slug})
            })
        )
    })

    it('round-trips any GitHub number through a spec id', () => {
        fc.assert(
            fc.property(
                fc.integer({min: 1, max: 2_000_000_000}),
                fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/),
                (n, slug) => {
                    expect(parseSpecId(`${n}-${slug}`)).toEqual({ref: githubRef(n), slug})
                }
            )
        )
    })

    it('never gives a GitHub and a Linear PRD the same key', () => {
        fc.assert(
            fc.property(fc.integer({min: 1, max: 2_000_000_000}), linearId, (n, id) => {
                expect(prdKey(githubRef(n))).not.toBe(prdKey(linearRef(id)))
            })
        )
    })

    it('returns null for a spec id without a PRD key', () => {
        expect(parseSpecId('no-key')).toBeNull()
    })
})
