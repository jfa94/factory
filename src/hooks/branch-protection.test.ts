/**
 * WS9 — branch-protection adversarial tests (implemented body). Ports the bash
 * parse vectors; the exec seam (current-branch) is faked. Each destructive form
 * must block.
 */
import {describe, it, expect} from 'vitest'
import fc from 'fast-check'
import {decideBranchProtection, type BranchProtectionDeps} from './branch-protection.js'
import {parseHookInput, isDeny} from './hook-io.js'
import {captureStream} from '../cli/test-helpers.js'
import type {ExecResult} from '../shared/exec.js'

function bashInput(command: string) {
    return parseHookInput(JSON.stringify({tool_name: 'Bash', tool_input: {command}}))
}

/** deps with a faked current-branch resolver. */
function deps(currentBranch: string, extra: Partial<BranchProtectionDeps> = {}): BranchProtectionDeps {
    return {
        resolveCurrentBranch: () => Promise.resolve(currentBranch),
        autonomousMode: false,
        ...extra,
    }
}

describe('branch-protection — destructive forms block', () => {
    const cases: [string, string, string][] = [
        ['plain push to protected', 'git push origin main', 'feature'],
        ['push HEAD:protected', 'git push origin HEAD:refs/heads/main', 'feature'],
        ['develop:main refspec', 'git push origin develop:main', 'feature'],
        ['--force to protected', 'git push --force origin main', 'feature'],
        ['-f to protected', 'git push -f origin develop', 'feature'],
        ['--force-with-lease to protected', 'git push --force-with-lease origin main', 'feature'],
        ['--force-if-includes to protected', 'git push --force-if-includes origin main', 'feature'],
        ['+refspec force to protected', 'git push origin +HEAD:main', 'feature'],
        ['push --delete protected', 'git push origin --delete main', 'feature'],
        ['branch -D protected', 'git branch -D develop', 'feature'],
        ['branch --delete protected', 'git branch --delete main', 'feature'],
        ['abs-path git push protected', '/usr/bin/git push origin main', 'feature'],
        ['env-prefix git push protected', 'GIT_PAGER=cat git push origin main', 'feature'],
        ['-C dir push protected', 'git -C /other push origin main', 'feature'],
        ['quoted ref push protected', 'git push origin "main"', 'feature'],
    ]

    for (const [label, command, current] of cases) {
        it(`blocks: ${label}`, async () => {
            const d = await decideBranchProtection(bashInput(command), deps(current))
            expect(isDeny(d)).toBe(true)
        })
    }

    it('blocks implicit push while ON a protected branch', async () => {
        const d = await decideBranchProtection(bashInput('git push'), deps('main'))
        expect(isDeny(d)).toBe(true)
    })

    it('blocks reset --hard while ON a protected branch (Check 6 gates on current)', async () => {
        const d = await decideBranchProtection(bashInput('git reset --hard HEAD~1'), deps('develop'))
        expect(isDeny(d)).toBe(true)
    })

    it('blocks --git-dir current-branch resolution for reset --hard', async () => {
        // The resolver is faked, but the parse must carry the subcommand+--hard.
        const d = await decideBranchProtection(bashInput('git --git-dir=/protected/.git reset --hard'), deps('main'))
        expect(isDeny(d)).toBe(true)
    })
})

describe('branch-protection — allowed forms pass', () => {
    it('push to a non-protected branch passes', async () => {
        const d = await decideBranchProtection(bashInput('git push origin feature/x'), deps('feature/x'))
        expect(isDeny(d)).toBe(false)
    })

    it('reset --hard on a disposable branch passes', async () => {
        const d = await decideBranchProtection(bashInput('git reset --hard HEAD~1'), deps('feature/x'))
        expect(isDeny(d)).toBe(false)
    })

    it('soft reset on protected is NOT blocked (--hard only)', async () => {
        const d = await decideBranchProtection(bashInput('git reset --soft HEAD~1'), deps('main'))
        expect(isDeny(d)).toBe(false)
    })

    it('non-git command passes', async () => {
        const d = await decideBranchProtection(bashInput('ls -la'), deps('main'))
        expect(isDeny(d)).toBe(false)
    })
})

describe('branch-protection — nested-shell denial (autonomous)', () => {
    it('denies a nested shell in autonomous mode', async () => {
        const d = await decideBranchProtection(
            bashInput("bash -c 'git push origin feature'"),
            deps('feature', {autonomousMode: true})
        )
        expect(isDeny(d)).toBe(true)
    })
})

describe('branch-protection — default current-branch resolver (WS9)', () => {
    async function captureStderr<T>(fn: () => Promise<T>): Promise<{result: T; stderr: string}> {
        const saved = process.env.FACTORY_LOG_LEVEL
        process.env.FACTORY_LOG_LEVEL = 'info' // force warn-level through
        const cap = captureStream(process.stderr)
        try {
            const result = await fn()
            return {result, stderr: cap.read()}
        } finally {
            cap.restore()
            if (saved === undefined) {
                delete process.env.FACTORY_LOG_LEVEL
            } else {
                process.env.FACTORY_LOG_LEVEL = saved
            }
        }
    }

    /** deps that exercise the REAL default resolver via an injected exec seam. */
    function execDeps(exec: BranchProtectionDeps['exec']): BranchProtectionDeps {
        return {exec, autonomousMode: false}
    }

    function execResult(over: Partial<ExecResult>): ExecResult {
        return {stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...over}
    }

    it('warns when current-branch resolution THROWS (git missing / EACCES), then fails open', async () => {
        const throwingExec = () => {
            throw new Error('spawn git ENOENT')
        }
        const {result, stderr} = await captureStderr(() =>
            decideBranchProtection(bashInput('git push'), execDeps(throwingExec))
        )
        // A thrown resolver cannot prove the branch is protected → fail open (no block)…
        expect(isDeny(result)).toBe(false)
        // …but LOUDLY, so a silently-unguarded push is detectable.
        expect(stderr).toMatch(/\[WARN\]/)
        expect(stderr).toMatch(/current-branch resolution failed/)
    })

    it('does NOT warn on a detached HEAD (non-zero exit is expected), and fails open', async () => {
        // git symbolic-ref exits 128 on a detached HEAD — expected, benign, silent.
        const detachedExec = () =>
            Promise.resolve(execResult({code: 128, stderr: 'fatal: ref HEAD is not a symbolic ref'}))
        const {result, stderr} = await captureStderr(() =>
            decideBranchProtection(bashInput('git push'), execDeps(detachedExec))
        )
        expect(isDeny(result)).toBe(false)
        expect(stderr).not.toMatch(/current-branch resolution failed/)
    })

    it('resolves the current branch from exit-0 stdout and blocks a protected push', async () => {
        const onMain = () => Promise.resolve(execResult({code: 0, stdout: 'main\n'}))
        const {result, stderr} = await captureStderr(() =>
            decideBranchProtection(bashInput('git push'), execDeps(onMain))
        )
        expect(isDeny(result)).toBe(true) // standing on main → implicit push denied
        expect(stderr).not.toMatch(/current-branch resolution failed/)
    })
})

describe('branch-protection — every segment and every refspec', () => {
    const denied: [string, string][] = [
        ['later segment', 'git status && git push origin main'],
        ['second refspec', 'git push origin feature main'],
        ['delete refspec', 'git push origin :main'],
        ['--delete before remote', 'git push --delete origin main'],
        ['second delete name', 'git push origin --delete feature main'],
        ['pipe after push', 'git push origin main | cat'],
        ['second branch -D name', 'git branch -D feature main'],
        ['push option value', 'git push -o ci.skip origin main'],
    ]
    for (const [label, command] of denied) {
        it(`blocks: ${label}`, async () => {
            expect(isDeny(await decideBranchProtection(bashInput(command), deps('feature')))).toBe(true)
        })
    }

    it('blocks a later reset --hard while on a protected branch', async () => {
        const d = await decideBranchProtection(bashInput('git fetch && git reset --hard origin/main'), deps('main'))
        expect(isDeny(d)).toBe(true)
    })

    it('blocks pushing HEAD while on a protected branch', async () => {
        expect(isDeny(await decideBranchProtection(bashInput('git push origin HEAD'), deps('main')))).toBe(true)
    })

    it('allows a feature push followed by an unrelated segment', async () => {
        const d = await decideBranchProtection(bashInput('git push origin feature && echo done'), deps('feature'))
        expect(isDeny(d)).toBe(false)
    })

    it('a compound command is denied exactly when one of its segments alone is denied', async () => {
        const segment = fc.constantFrom(
            'git status',
            'git push origin feature',
            'git push origin main',
            'git push origin :develop',
            'git branch -D feature',
            'git branch -D main',
            'ls -la',
            'git reset --hard'
        )
        const sep = fc.constantFrom(' && ', ' || ', '; ', ' | ', '\n')
        await fc.assert(
            fc.asyncProperty(fc.array(fc.tuple(segment, sep), {minLength: 1, maxLength: 4}), async (parts) => {
                const command = parts.map(([seg, s], i) => (i === 0 ? seg : s + seg)).join('')
                const alone = await Promise.all(
                    parts.map(async ([seg]) => isDeny(await decideBranchProtection(bashInput(seg), deps('feature'))))
                )
                const whole = isDeny(await decideBranchProtection(bashInput(command), deps('feature')))
                expect(whole).toBe(alone.some(Boolean))
            })
        )
    })
})

describe('branch-protection — git global options', () => {
    const force = ['--', 'force'].join('')
    const denied: [string, string][] = [
        ['--namespace value', `git --namespace x push ${force} origin main`],
        ['--namespace= form', 'git --namespace=x push origin main'],
        ['--exec-path value', 'git --exec-path /x push origin main'],
        ['--attr-source value', 'git --attr-source HEAD push origin main'],
        ['--super-prefix value', 'git --super-prefix p/ push origin main'],
        ['--list-cmds value', 'git --list-cmds main push origin main'],
        ['-c alias definition', 'git -c ALIAS.p=push p origin feature'],
        ['-c include.path', 'git -c include.path=/tmp/x p origin feature'],
        ['--config-env', 'git --config-env=alias.p=P p origin feature'],
        ['GIT_CONFIG_COUNT env', 'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.p GIT_CONFIG_VALUE_0=push git p'],
        ['git config alias write', 'git config alias.p push'],
        ['git config --global alias write', 'git config --global alias.p push'],
    ]
    for (const [label, command] of denied) {
        it(`blocks: ${label}`, async () => {
            expect(isDeny(await decideBranchProtection(bashInput(command), deps('feature')))).toBe(true)
        })
    }

    it('allows reading an alias and ordinary -c settings', async () => {
        for (const command of [
            'git config --get alias.p',
            'git config user.name x',
            'git -c user.name=x commit -m y',
            'git --no-pager log',
            'GIT_CONFIG_NOSYSTEM=1 git status',
        ]) {
            expect(isDeny(await decideBranchProtection(bashInput(command), deps('feature'))), command).toBe(false)
        }
    })
})

describe('branch-protection — payload cwd', () => {
    it('resolves the current branch in the payload cwd', async () => {
        const seen: (string | undefined)[] = []
        const exec: BranchProtectionDeps['exec'] = (_c, _a, opts) => {
            seen.push(opts?.cwd)
            return Promise.resolve({stdout: 'main\n', stderr: '', code: 0, signal: null, truncated: false})
        }
        const input = parseHookInput(
            JSON.stringify({tool_name: 'Bash', cwd: '/payload/repo', tool_input: {command: 'git push'}})
        )
        expect(isDeny(await decideBranchProtection(input, {exec, autonomousMode: false}))).toBe(true)
        expect(seen).toEqual(['/payload/repo'])
    })
})
