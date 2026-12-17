import {describe, expect, it} from 'vitest'
import {UsageError} from '../shared/usage-error.js'
import {parseArgs} from './args.js'
import {PRD_REF_FLAGS, parsePrdRefArgs} from './prd-ref-args.js'

const parse = (argv: string[], snapshot: 'required' | 'forbidden' = 'required') =>
    parsePrdRefArgs(parseArgs(argv, {allowed: PRD_REF_FLAGS}), {snapshot})

describe('parsePrdRefArgs', () => {
    it('accepts --gh without a snapshot', () => {
        expect(parse(['--gh', '12'])).toEqual({ref: {source: 'github', number: 12}})
    })

    it('accepts --linear with a snapshot and normalises the id', () => {
        expect(parse(['--linear', 'com-3', '--snapshot', '/s.json'])).toEqual({
            ref: {source: 'linear', id: 'COM-3'},
            snapshot: '/s.json',
        })
    })

    it.each([
        [['--issue', '1'], '--gh'],
        [[], 'exactly one'],
        [['--gh', '1', '--linear', 'COM-1'], 'exactly one'],
        [['--gh', '0'], '--gh'],
        [['--linear', 'nope', '--snapshot', '/s'], '--linear'],
        [['--linear', 'COM-1'], '--snapshot'],
        [['--gh', '1', '--snapshot', '/s'], '--snapshot'],
    ])('rejects %j', (argv, message) => {
        expect(() => parse(argv)).toThrow(UsageError)
        expect(() => parse(argv)).toThrow(message)
    })

    it('forbids --snapshot where the command only reads scratch files', () => {
        expect(() => parse(['--linear', 'COM-1', '--snapshot', '/s'], 'forbidden')).toThrow('--snapshot')
        expect(parse(['--linear', 'COM-1'], 'forbidden').ref).toEqual({source: 'linear', id: 'COM-1'})
    })
})
