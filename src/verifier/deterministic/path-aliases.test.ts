import {mkdir, mkdtemp, rm, symlink, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'

import {afterEach, describe, expect, it} from 'vitest'

import {parsePathAliases} from '../../feature/test-evidence.js'
import {DefaultTscTool} from './tools.js'

let repo = ''

afterEach(async () => {
    if (repo !== '') {
        await rm(repo, {recursive: true, force: true})
        repo = ''
    }
})

async function project(files: Record<string, string>): Promise<string> {
    repo = await mkdtemp(join(tmpdir(), 'factory-path-aliases-'))
    await symlink(fileURLToPath(new URL('../../../node_modules', import.meta.url)), join(repo, 'node_modules'), 'dir')
    for (const [rel, body] of Object.entries(files)) {
        await mkdir(join(repo, rel, '..'), {recursive: true})
        await writeFile(join(repo, rel), body)
    }
    return repo
}

const aliases = async (cwd: string) => parsePathAliases(await new DefaultTscTool().pathAliases({cwd}))

describe('DefaultTscTool.pathAliases (the repo TypeScript reads tsconfig)', () => {
    it('rebases paths inherited through extends onto the config that declared them', async () => {
        const cwd = await project({
            'cfg/base.json': JSON.stringify({
                compilerOptions: {paths: {'@/*': ['../src/*'], '#lib': ['../src/lib/index.ts']}},
            }),
            // JSONC: tsconfig allows comments and trailing commas.
            'tsconfig.json': '{\n  // shared settings\n  "extends": "./cfg/base.json",\n}\n',
        })
        expect(await aliases(cwd)).toEqual({'@/*': ['src/*'], '#lib': ['src/lib/index.ts']})
    }, 30_000)

    it('resolves targets from baseUrl when one is set', async () => {
        const cwd = await project({
            'tsconfig.json': JSON.stringify({compilerOptions: {baseUrl: 'app', paths: {'~/*': ['*']}}}),
        })
        expect(await aliases(cwd)).toEqual({'~/*': ['app/*']})
    }, 30_000)

    it('yields no aliases without paths, without a tsconfig, or with a broken one', async () => {
        expect(await aliases(await project({'tsconfig.json': '{"compilerOptions": {"strict": true}}'}))).toBeUndefined()
        await rm(repo, {recursive: true, force: true})
        expect(await aliases(await project({}))).toBeUndefined()
        await rm(repo, {recursive: true, force: true})
        expect(await aliases(await project({'tsconfig.json': '{"extends": "./missing.json"}'}))).toBeUndefined()
    }, 30_000)
})
