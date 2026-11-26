/** CLI arg helpers — unit tests. */
import fc from 'fast-check'
import {describe, it, expect} from 'vitest'

import {isUsageError, optionalString, parseArgs} from './args.js'

describe('optionalString', () => {
    it('returns a non-empty string flag unchanged', () => {
        expect(optionalString('owner/name')).toBe('owner/name')
    })

    it('treats an empty string as absent (→ undefined)', () => {
        expect(optionalString('')).toBeUndefined()
    })

    it('treats a bare boolean flag as absent (→ undefined)', () => {
        // `--repo` with no value parses to `true`; that is NOT a usable string.
        expect(optionalString(true)).toBeUndefined()
        expect(optionalString(false)).toBeUndefined()
    })

    it('treats a missing flag as absent (→ undefined)', () => {
        expect(optionalString(undefined)).toBeUndefined()
    })
})

describe('parseArgs', () => {
    it('reads --flag=true and --flag=false on a declared boolean', () => {
        expect(parseArgs(['--e2e=true'], {booleans: ['e2e']}).flag('e2e')).toBe(true)
        const off = parseArgs(['--e2e=false'], {booleans: ['e2e']})
        expect(off.has('e2e')).toBe(false)
        expect(off.flag('e2e')).toBeUndefined()
    })

    it('rejects any other value on a declared boolean', () => {
        for (const v of ['yes', '1', '', 'FALSE']) {
            let err: unknown
            try {
                parseArgs([`--e2e=${v}`], {booleans: ['e2e']})
            } catch (e) {
                err = e
            }
            expect(isUsageError(err)).toBe(true)
        }
    })

    it('takes a single-dash token as a value', () => {
        expect(parseArgs(['--answer', '-1']).flag('answer')).toBe('-1')
        expect(parseArgs(['--answer', '-text', 'x']).flag('answer')).toBe('-text')
        expect(parseArgs(['--answer', '-text', 'x']).positionals).toEqual(['x'])
    })

    it('does not consume a following -- flag', () => {
        const a = parseArgs(['--repo', '--local'], {booleans: ['local']})
        expect(a.flag('repo')).toBe(true)
        expect(a.flag('local')).toBe(true)
    })

    it('--name value and --name=value parse to the same value', () => {
        const name = fc.stringMatching(/^[a-z][a-z-]{0,15}$/).filter((n) => n !== 'h' && n !== 'help')
        const value = fc.string().filter((v) => !v.startsWith('--'))
        fc.assert(
            fc.property(name, value, (n, v) => {
                expect(parseArgs([`--${n}`, v]).flag(n)).toBe(parseArgs([`--${n}=${v}`]).flag(n))
            })
        )
    })
})
