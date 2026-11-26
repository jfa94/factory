import {join} from 'node:path'
import {ESLint} from 'eslint'
import {describe, expect, it} from 'vitest'
import {resolveTemplatesDir} from './scaffold.js'

describe('seeded eslint.config.mjs', () => {
    it('parses TypeScript syntax and keeps its baseline rules', async () => {
        const templatesDir = resolveTemplatesDir()
        const eslint = new ESLint({cwd: templatesDir, overrideConfigFile: join(templatesDir, 'eslint.config.mjs')})
        const code = [
            'interface Point { x: number; y: number }',
            'const origin = {x: 0, y: 0} satisfies Point',
            'export function move(p: Point, dx: number): Point { return {...p, x: p.x + dx} }',
            'export {origin}',
            'var legacy = 1',
            'export {legacy}',
        ].join('\n')
        const [result] = await eslint.lintText(code, {filePath: join(templatesDir, 'sample.ts')})
        expect(result?.messages.filter((m) => m.fatal === true)).toEqual([])
        expect(result?.messages.map((m) => m.ruleId)).toEqual(['no-var'])
    })
})
