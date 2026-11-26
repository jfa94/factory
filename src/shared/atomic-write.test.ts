import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {atomicWriteFile} from './atomic-write.js'

let dir: string

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'factory-atomic-'))
})
afterEach(() => {
    rmSync(dir, {recursive: true, force: true})
})

/** No `.tmp` residue should remain in `dir`. */
function assertNoTempResidue() {
    const leftover = readdirSync(dir).filter((f) => f.endsWith('.tmp'))
    expect(leftover).toEqual([])
}

describe('atomicWriteFile', () => {
    it('round-trips content', async () => {
        const target = join(dir, 'a.json')
        await atomicWriteFile(target, '{"hello":"world"}')
        expect(readFileSync(target, 'utf8')).toBe('{"hello":"world"}')
        assertNoTempResidue()
    })

    it('creates parent directories', async () => {
        const target = join(dir, 'nested', 'deep', 'f.txt')
        await atomicWriteFile(target, 'x')
        expect(readFileSync(target, 'utf8')).toBe('x')
    })

    it('atomically overwrites an existing file', async () => {
        const target = join(dir, 'b.txt')
        writeFileSync(target, 'old')
        await atomicWriteFile(target, 'new')
        expect(readFileSync(target, 'utf8')).toBe('new')
        assertNoTempResidue()
    })

    it('accepts binary (Uint8Array) data', async () => {
        const target = join(dir, 'bin')
        const data = new Uint8Array([0, 1, 2, 255])
        await atomicWriteFile(target, data)
        expect(new Uint8Array(readFileSync(target))).toEqual(data)
    })

    it('leaves no temp residue across many writes', async () => {
        const target = join(dir, 'c.txt')
        for (let i = 0; i < 25; i++) {
            await atomicWriteFile(target, `v${i}`)
        }
        expect(readFileSync(target, 'utf8')).toBe('v24')
        assertNoTempResidue()
    })
})

describe('atomicWriteFile (async)', () => {
    it('round-trips and overwrites with no residue', async () => {
        const target = join(dir, 'd.txt')
        await atomicWriteFile(target, 'first')
        await atomicWriteFile(target, 'second')
        expect(readFileSync(target, 'utf8')).toBe('second')
        assertNoTempResidue()
    })
})

describe('a failed rename', () => {
    // A non-empty directory at the target makes rename() fail on every platform.
    function blockedTarget(): string {
        const target = join(dir, 'occupied')
        mkdirSync(join(target, 'child'), {recursive: true})
        return target
    }

    it('async: rejects and removes the temp file', async () => {
        await expect(atomicWriteFile(blockedTarget(), 'x')).rejects.toThrow()
        assertNoTempResidue()
    })
})
