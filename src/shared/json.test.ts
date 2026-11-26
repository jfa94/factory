import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {parseJson, JsonParseError, readJsonFile, stringifyJson} from './json.js'

let dir: string
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'factory-json-'))
})
afterEach(() => {
    rmSync(dir, {recursive: true, force: true})
})

describe('parseJson', () => {
    it('parses valid JSON', () => {
        expect(parseJson('{"a":1}')).toEqual({a: 1})
    })
    it('throws a typed JsonParseError with the source path on bad JSON', () => {
        try {
            parseJson('{not json', '/some/path.json')
            throw new Error('should have thrown')
        } catch (e) {
            expect(e).toBeInstanceOf(JsonParseError)
            expect((e as JsonParseError).path).toBe('/some/path.json')
        }
    })
})

describe('json file round-trip', () => {
    it('readJsonFile reads what stringifyJson wrote', async () => {
        const p = join(dir, 'x.json')
        const value = {nested: {arr: [1, 2, 3]}, s: 'hi'}
        writeFileSync(p, stringifyJson(value))
        expect(await readJsonFile(p)).toEqual(value)
    })

    it('stringifyJson is pretty with a trailing newline', () => {
        expect(stringifyJson({a: 1})).toBe('{\n  "a": 1\n}\n')
    })
})
