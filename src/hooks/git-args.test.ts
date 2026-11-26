/**
 * Unit tests for the git-invocation tokenizer's `envNames` capture (Theme A) — the
 * field secret-guard reads to deny the index/repo-redirection env family. The rest
 * of parseGitInvocation is exercised through branch-protection's tests.
 */
import {describe, it, expect} from 'vitest'
import fc from 'fast-check'
import {parseGitInvocation} from './git-args.js'

describe('parseGitInvocation — envNames', () => {
    it('is empty when no env-var prefixes are present', () => {
        expect(parseGitInvocation('git commit -m x').envNames).toEqual([])
    })

    it('records a single stripped env-var name (and still parses the subcommand)', () => {
        const inv = parseGitInvocation('GIT_INDEX_FILE=/tmp/evil.idx git commit -m x')
        expect(inv.envNames).toEqual(['GIT_INDEX_FILE'])
        expect(inv.subcommand).toBe('commit')
    })

    it('records multiple env-var names in order', () => {
        const inv = parseGitInvocation('GIT_DIR=/d GIT_WORK_TREE=/w git push origin main')
        expect(inv.envNames).toEqual(['GIT_DIR', 'GIT_WORK_TREE'])
        expect(inv.subcommand).toBe('push')
    })

    it("captures the NAME only — the value (even one containing '=') is dropped", () => {
        const inv = parseGitInvocation('GIT_SSH_COMMAND=ssh-k=v git push')
        expect(inv.envNames).toEqual(['GIT_SSH_COMMAND'])
    })

    it('does not treat a `-C` dir or a refspec as an env prefix', () => {
        const inv = parseGitInvocation('git -C /repo push origin develop:main')
        expect(inv.envNames).toEqual([])
        expect(inv.workDir).toBe('/repo')
        expect(inv.destBranches).toEqual(['main'])
    })
})

describe('parseGitInvocation — global options and arguments', () => {
    const globals = fc.constantFrom(
        ['-C', '/r'],
        ['-c', 'user.name=x'],
        ['--git-dir', '/r/.git'],
        ['--git-dir=/r/.git'],
        ['--work-tree', '/r'],
        ['--work-tree=/r'],
        ['--namespace', 'ns'],
        ['--namespace=ns'],
        ['--super-prefix', 'p/'],
        ['--config-env=a.b=E'],
        ['--attr-source', 'HEAD'],
        ['--attr-source=HEAD'],
        ['--exec-path', '/x'],
        ['--exec-path=/x'],
        ['--list-cmds=main'],
        ['--no-pager'],
        ['-p'],
        ['--bare'],
        ['--literal-pathspecs']
    )
    it('prefixing global options never changes the parsed subcommand', () => {
        fc.assert(
            fc.property(fc.array(globals, {maxLength: 5}), fc.constantFrom('push', 'reset', 'status'), (opts, sub) => {
                const inv = parseGitInvocation(['git', ...opts.flat(), sub, 'origin', 'main'].join(' '))
                expect(inv.subcommand).toBe(sub)
            })
        )
    })

    it('collects every push destination and delete name', () => {
        expect(parseGitInvocation('git push origin a b:c +d refs/heads/e').destBranches).toEqual(['a', 'c', 'd', 'e'])
        expect(parseGitInvocation('git push --delete origin x y').deleteNames).toEqual(['x', 'y'])
        expect(parseGitInvocation('git branch -D x y').deleteNames).toEqual(['x', 'y'])
    })

    it('records the arguments after the subcommand, unquoted', () => {
        expect(parseGitInvocation('git restore -- "a.ts" b.ts').args).toEqual(['--', 'a.ts', 'b.ts'])
    })
})
