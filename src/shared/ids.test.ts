import {describe, it, expect} from 'vitest'
import {validateId, slugify, SLUG_MAX_LENGTH} from './ids.js'

describe('validateId', () => {
    it('accepts the documented charset and length', () => {
        for (const id of ['run-20260604-120000', 'task_1', 'A'.repeat(64)]) {
            expect(validateId(id)).toBe(id)
        }
    })
    it('rejects empty, too-long, and bad-charset ids', () => {
        expect(() => validateId('', 'run-id')).toThrow(/run-id: empty/)
        for (const id of ['A'.repeat(65), 'has space', 'slash/here', 'dot.here']) {
            expect(() => validateId(id, 'task-id')).toThrow(/task-id: invalid/)
        }
    })
})

describe('slugify', () => {
    it('lowercases, replaces non-alphanumerics, collapses and trims dashes', () => {
        expect(slugify('Checkout Redesign!')).toBe('checkout-redesign')
        expect(slugify('  Multiple   Spaces  ')).toBe('multiple-spaces')
        expect(slugify('a__b--c')).toBe('a-b-c')
        expect(slugify('---leading-trailing---')).toBe('leading-trailing')
    })
    it('caps length at SLUG_MAX_LENGTH', () => {
        const out = slugify('x'.repeat(200))
        expect(out.length).toBe(SLUG_MAX_LENGTH)
    })
    it('returns empty string when there are no alphanumerics', () => {
        expect(slugify('!!!')).toBe('')
    })
})
