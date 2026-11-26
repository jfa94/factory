import {execFileSync} from 'node:child_process'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'

import {afterEach, describe, expect, it} from 'vitest'

import {DefaultGitProbe} from './tools.js'

const lines = (n: number, tag = 'x'): string =>
    Array.from({length: n}, (_, i) => `export const ${tag}${String(i)} = ${String(i)}`).join('\n') + '\n'

let repo = ''

afterEach(async () => {
    if (repo !== '') {
        await rm(repo, {recursive: true, force: true})
        repo = ''
    }
})

async function put(rel: string, text: string): Promise<void> {
    await mkdir(dirname(join(repo, rel)), {recursive: true})
    await writeFile(join(repo, rel), text)
}

function git(...args: string[]): string {
    return execFileSync('git', args, {cwd: repo, encoding: 'utf8'})
}

describe('DefaultGitProbe.mutationScope (CI scope in a worktree)', () => {
    it('ranges modified hunks, takes added and renamed files, drops excluded and quarantined ones', async () => {
        repo = await mkdtemp(join(tmpdir(), 'factory-mutation-scope-'))
        git('init', '-q', '-b', 'main')
        git('config', 'user.email', 't@example.com')
        git('config', 'user.name', 't')
        await put('src/a.ts', lines(40))
        await put('src/old-name.ts', lines(20, 'r'))
        await put('src/quarantined.ts', '// Stryker disable all\n' + lines(5))
        await put('src/excluded.ts', lines(5))
        await put('other/z.ts', lines(5))
        git('add', '.')
        git('commit', '-q', '-m', 'base')
        const base = git('rev-parse', 'HEAD').trim()

        const a = lines(40).split('\n')
        a[19] = 'export const changed = 1'
        await put('src/a.ts', a.join('\n'))
        await put('src/view.tsx', 'export const View = () => null\n')
        git('mv', 'src/old-name.ts', 'src/new-name.ts')
        await put('src/quarantined.ts', '// Stryker disable all\n' + lines(6))
        await put('src/excluded.ts', lines(6))
        await put('src/a.test.ts', lines(3))
        await put('other/z.ts', lines(6))
        await put('.factory/mutation-exclude.json', JSON.stringify(['src/excluded.ts']))
        git('add', '.')
        git('commit', '-q', '-m', 'change')

        const scope = await new DefaultGitProbe().mutationScope(base, ['src'], {cwd: repo})
        expect([...scope].sort()).toEqual(['src/a.ts:18-22', 'src/view.tsx'])
    })

    it('a renamed file with edits is ranged under its new name', async () => {
        repo = await mkdtemp(join(tmpdir(), 'factory-mutation-scope-'))
        git('init', '-q', '-b', 'main')
        git('config', 'user.email', 't@example.com')
        git('config', 'user.name', 't')
        await put('src/old.ts', lines(30))
        git('add', '.')
        git('commit', '-q', '-m', 'base')
        const base = git('rev-parse', 'HEAD').trim()
        git('mv', 'src/old.ts', 'src/new.ts')
        const body = lines(30).split('\n')
        body[9] = 'export const edited = 1'
        await put('src/new.ts', body.join('\n'))
        git('add', '.')
        git('commit', '-q', '-m', 'rename')

        const scope = await new DefaultGitProbe().mutationScope(base, ['src'], {cwd: repo})
        expect(scope).toEqual(['src/new.ts:8-12'])
    })

    it('keeps a non-ASCII file name as written, even with core.quotePath on', async () => {
        repo = await mkdtemp(join(tmpdir(), 'factory-mutation-scope-'))
        git('init', '-q', '-b', 'main')
        git('config', 'user.email', 't@example.com')
        git('config', 'user.name', 't')
        git('config', 'core.quotePath', 'true')
        await put('src/keep.ts', lines(1))
        git('add', '.')
        git('commit', '-q', '-m', 'base')
        const base = git('rev-parse', 'HEAD').trim()
        await put('src/café.ts', lines(3))
        git('add', '.')
        git('commit', '-q', '-m', 'add')

        const scope = await new DefaultGitProbe().mutationScope(base, ['src'], {cwd: repo})
        expect(scope).toEqual(['src/café.ts'])
    })
})
