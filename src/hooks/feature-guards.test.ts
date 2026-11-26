import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, it, vi} from 'vitest'
import {runFeatureGuard, runFeatureStop, decideFeatureGuard, inside} from './feature-guards.js'
import {FeatureStore} from '../feature/store.js'
import {readHookInput} from './hook-io.js'
import type * as HookIo from './hook-io.js'

vi.mock('./hook-io.js', async (original) => ({
    ...(await original<typeof HookIo>()),
    readHookInput: vi.fn(),
}))
afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
})
describe('v2 hook entry points', () => {
    it('allows a tool when no feature owns the session', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', '/tmp/feature-hook-unused')
        vi.spyOn(FeatureStore.prototype, 'listWithSkipped').mockResolvedValue({runs: [], skipped: []})
        vi.mocked(readHookInput).mockResolvedValue({tool_name: 'Edit', cwd: '/unrelated'})
        expect(await runFeatureGuard()).toBe(0)
        expect(decideFeatureGuard(null, []).action).toBe('allow')
    })
    it('fails closed and surfaces unreadable feature state', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', '/tmp/feature-hook-unused')
        vi.spyOn(FeatureStore.prototype, 'listWithSkipped').mockRejectedValue(new Error('corrupt feature state'))
        vi.mocked(readHookInput).mockResolvedValue({tool_name: 'Edit'})
        const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
        expect(await runFeatureGuard()).toBe(1)
        expect(output.mock.calls.flat().join('')).toContain('corrupt feature state')
    })
    it('locks only the worktrees of a run whose state is unreadable', async () => {
        const edit = (path: string, cwd = '/elsewhere') => ({tool_name: 'Edit', cwd, tool_input: {file_path: path}})
        const decide = (input: ReturnType<typeof edit>) => decideFeatureGuard(input, [], undefined, ['bad']).action
        expect(decide(edit('/repo/.claude/worktrees/feature-bad/a.ts'))).toBe('deny')
        expect(decide(edit('/repo/.claude/worktrees/review-bad-a1/a.ts'))).toBe('deny')
        expect(decide(edit('/repo/src/a.ts', '/repo/.claude/worktrees/feature-bad'))).toBe('deny')
        expect(decide(edit('/repo/.claude/worktrees/feature-badge/a.ts'))).toBe('allow')
        expect(decide(edit('/repo/src/feature-bad/a.ts'))).toBe('allow')
        expect(decideFeatureGuard(edit('/repo/.claude/worktrees/feature-bad/a.ts'), []).action).toBe('allow')
        const dataDir = await mkdtemp(join(tmpdir(), 'feature-guard-'))
        try {
            await mkdir(join(dataDir, 'runs-v2', 'bad'), {recursive: true})
            await writeFile(join(dataDir, 'runs-v2', 'bad', 'state.json'), '{')
            vi.stubEnv('CLAUDE_PLUGIN_DATA', dataDir)
            vi.spyOn(process.stderr, 'write').mockReturnValue(true)
            const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
            vi.mocked(readHookInput).mockResolvedValue(edit('/repo/src/a.ts'))
            expect(await runFeatureGuard()).toBe(0)
            vi.mocked(readHookInput).mockResolvedValue(edit('/repo/.claude/worktrees/feature-bad/a.ts'))
            expect(await runFeatureGuard()).toBe(1)
            expect(output.mock.calls.flat().join('')).toContain('run bad has unreadable state')
        } finally {
            await rm(dataDir, {recursive: true, force: true})
        }
    })
    it('fails closed on malformed hook input', async () => {
        vi.mocked(readHookInput).mockRejectedValue(new Error('malformed input'))
        vi.spyOn(process.stdout, 'write').mockReturnValue(true)
        expect(await runFeatureGuard()).toBe(1)
    })
    it('never advances state on Stop with an absent or unrelated session', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', '/tmp/feature-hook-unused')
        const list = vi.spyOn(FeatureStore.prototype, 'list').mockResolvedValue([])
        vi.mocked(readHookInput).mockResolvedValue(null)
        expect(await runFeatureStop()).toBe(0)
        expect(list).not.toHaveBeenCalled()
        vi.mocked(readHookInput).mockResolvedValue({session_id: 'unrelated'})
        expect(await runFeatureStop()).toBe(0)
        expect(list).toHaveBeenCalledOnce()
    })
    it('emits no block on a Stop re-entry (stop_hook_active) even when a staged result awaits', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', '/tmp/feature-hook-unused')
        vi.mocked(readHookInput).mockResolvedValue({session_id: 'owner', stop_hook_active: true})
        const attempt = {
            id: 'attempt',
            stage: 'implement' as const,
            base_sha: 'a'.repeat(40),
            head_sha: 'a'.repeat(40),
            spec_digest: 'digest',
            worktree: '/wt',
            roles: ['implementer'],
            issued_at: '2026-09-07T00:00:00Z',
        }
        vi.spyOn(FeatureStore.prototype, 'list').mockResolvedValue([
            {run_id: 'run', owner_session: 'owner', status: 'running', in_flight: attempt} as never,
        ])
        const staged = vi.spyOn(FeatureStore.prototype, 'stagedPresent').mockResolvedValue(['implementer'])
        const output = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
        vi.spyOn(process.stderr, 'write').mockReturnValue(true)
        expect(await runFeatureStop()).toBe(0)
        expect(output).not.toHaveBeenCalled()
        expect(staged).not.toHaveBeenCalled()
        vi.mocked(readHookInput).mockResolvedValue({session_id: 'owner'})
        expect(await runFeatureStop()).toBe(0)
        expect(output.mock.calls.flat().join('')).toContain('"decision":"block"')
    })
    it('allows when the data directory does not exist yet (no runs)', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', join(tmpdir(), 'factory-no-such-data-dir'))
        vi.mocked(readHookInput).mockResolvedValue({tool_name: 'Edit', cwd: '/tmp', tool_input: {file_path: 'a'}})
        expect(await runFeatureGuard()).toBe(0)
    })
    it('reports a Stop state error without mutating the run', async () => {
        vi.stubEnv('CLAUDE_PLUGIN_DATA', '/tmp/feature-hook-unused')
        vi.mocked(readHookInput).mockResolvedValue({session_id: 'owner'})
        vi.spyOn(FeatureStore.prototype, 'list').mockRejectedValue(new Error('state unavailable'))
        const output = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
        expect(await runFeatureStop()).toBe(1)
        expect(output.mock.calls.flat().join('')).toContain('state unavailable')
    })
})

describe('feature guard rules', () => {
    const wt = '/repo/.claude/worktrees/feature-r'
    const snapshot = '/repo/.claude/worktrees/review-r-a1'
    function run(stage: string, worktree = wt) {
        return {
            run_id: 'r',
            status: 'running',
            root: '/repo',
            worktree: wt,
            owner_session: 'owner',
            in_flight: {stage, worktree},
        } as never
    }
    const bash = (command: string, cwd = wt) => ({tool_name: 'Bash', cwd, tool_input: {command}})

    it('applies the tests-stage rule to Bash write targets', () => {
        expect(decideFeatureGuard(bash('echo x > src/a.ts'), [run('tests')]).action).toBe('deny')
        expect(decideFeatureGuard(bash('echo x > src/a.test.ts'), [run('tests')]).action).toBe('allow')
        expect(decideFeatureGuard(bash('cd src && echo x > a.ts'), [run('tests')]).action).toBe('deny')
        expect(decideFeatureGuard(bash('echo x > /tmp/out.txt'), [run('tests')]).action).toBe('allow')
        expect(decideFeatureGuard(bash('cd "$TMPDIR" && echo x > out.txt'), [run('tests')]).action).toBe('allow')
    })

    it('lets the docs stage write only under docs/, never docs/design/', () => {
        const edit = (path: string) => ({tool_name: 'Edit', cwd: wt, tool_input: {file_path: path}})
        const write = (path: string) => ({tool_name: 'Write', cwd: wt, tool_input: {file_path: path}})
        const decide = (stage: string, input: ReturnType<typeof edit> | ReturnType<typeof bash>) =>
            decideFeatureGuard(input, [run(stage)]).action
        expect(decide('docs', edit(`${wt}/docs/reference/cli.md`))).toBe('allow')
        expect(decide('docs', edit(`${wt}/README.md`))).toBe('deny')
        expect(decide('docs', edit(`${wt}/src/x.ts`))).toBe('deny')
        expect(decide('docs', edit(`${wt}/docs/design/a.md`))).toBe('deny')
        expect(decide('docs', bash('echo x > README.md'))).toBe('deny')
        expect(decide('docs', bash('echo x > /tmp/out.txt'))).toBe('allow')
        expect(decide('docs', write('/data/staged-v2/r/a1/scribe.json'))).toBe('allow')
        expect(decide('implement', edit(`${wt}/README.md`))).toBe('allow')
    })

    it('keeps review snapshots read-only to Bash writes', () => {
        const reviewer = run('task-review', snapshot)
        expect(decideFeatureGuard(bash('echo x > a.ts', snapshot), [reviewer]).action).toBe('deny')
        expect(decideFeatureGuard(bash('cat a.ts', snapshot), [reviewer]).action).toBe('allow')
    })

    it('lets a reviewer write its own staged result but nothing in its snapshot', () => {
        const reviewer = run('task-review', snapshot)
        const write = (file_path: string) => ({tool_name: 'Write', cwd: snapshot, tool_input: {file_path}})
        const staged = '/data/staged-v2/r/a1/quality-reviewer.json'
        expect(decideFeatureGuard(write(staged), [reviewer], '/data').action).toBe('allow')
        expect(decideFeatureGuard(write(`${snapshot}/src/a.ts`), [reviewer], '/data').action).toBe('deny')
    })

    it('denies a subtree write that contains engine state', () => {
        expect(decideFeatureGuard(bash('rm -rf /data'), [run('implement')], '/data').action).toBe('deny')
        expect(decideFeatureGuard(bash('rm -rf /data/staged-v2'), [run('implement')], '/data').action).toBe('allow')
    })

    it('judges publication per segment by command word', () => {
        const decide = (command: string) => decideFeatureGuard(bash(command), [run('implement')]).action
        const pub = ['pu', 'sh'].join('')
        expect(decide(`git -C . ${pub}`)).toBe('deny')
        expect(decide(`git status && git ${pub} origin feature`)).toBe('deny')
        expect(decide('GH_TOKEN=x gh pr create --fill')).toBe('deny')
        expect(decide('gh pr merge 1')).toBe('deny')
        expect(decide('gh api repos/o/r/pulls -f title=x')).toBe('deny')
        expect(decide('gh api -X POST repos/o/r/pulls')).toBe('deny')
        expect(decide('gh api --method=PATCH repos/o/r')).toBe('deny')
        expect(decide('gh api repos/o/r/pulls')).toBe('allow')
        expect(decide('gh api -X GET repos/o/r/pulls')).toBe('allow')
        expect(decide('gh pr view 1')).toBe('allow')
        expect(decide(`echo "then git ${pub}"`)).toBe('allow')
        expect(decide('git status')).toBe('allow')
    })

    it('protects every TCB category for a session that owns the run', () => {
        const owned = [run('implement')]
        for (const rel of ['.github/workflows/x.yml', '.factory/gates.json', '.stryker.config.json']) {
            const path = `${wt}/${rel}`
            for (const tool of ['Edit', 'Write']) {
                const input = {tool_name: tool, cwd: wt, tool_input: {file_path: path}}
                expect(decideFeatureGuard(input, owned).action).toBe('deny')
            }
            expect(decideFeatureGuard(bash(`echo x > ${rel}`), owned).action).toBe('deny')
            const foreign = {
                tool_name: 'Edit',
                cwd: '/elsewhere',
                session_id: 'other',
                tool_input: {file_path: `/other/${rel}`},
            }
            expect(decideFeatureGuard(foreign, owned).action).toBe('allow')
        }
        expect(decideFeatureGuard(bash('rm -rf .github'), owned).action).toBe('deny')
        expect(decideFeatureGuard(bash('rm -rf node_modules'), owned).action).toBe('allow')
        expect(decideFeatureGuard(bash('cd "$TMPDIR" && echo x > out.txt'), owned).action).toBe('allow')
    })

    it('anchors the hooks rule to the plugin root, not the target repository', () => {
        const edit = (path: string) => ({tool_name: 'Edit', cwd: wt, tool_input: {file_path: path}})
        const owned = [run('implement')]
        expect(decideFeatureGuard(edit('/plugin/hooks/hooks.json'), owned, undefined, [], '/plugin').action).toBe(
            'deny'
        )
        expect(decideFeatureGuard(edit(`${wt}/hooks/pre-commit.sh`), owned, undefined, [], '/plugin').action).toBe(
            'allow'
        )
    })

    it('lets only the e2e-author write the e2e suite, and only in the feature worktree', () => {
        const edit = (path: string) => ({tool_name: 'Edit', cwd: wt, tool_input: {file_path: path}})
        const decide = (stage: string, input: ReturnType<typeof edit> | ReturnType<typeof bash>) =>
            decideFeatureGuard(input, [run(stage)]).action
        expect(decide('implement', edit(`${wt}/e2e/login.spec.ts`))).toBe('deny')
        expect(decide('tests', edit(`${wt}/e2e/login.spec.ts`))).toBe('deny')
        expect(decide('e2e-author', edit(`${wt}/e2e/login.spec.ts`))).toBe('allow')
        expect(decide('e2e-author', edit('/repo/e2e/login.spec.ts'))).toBe('deny')
        expect(decide('implement', bash('rm -rf e2e'))).toBe('deny')
        expect(decide('implement', bash('rm -rf ../feature-r'))).toBe('deny')
        expect(decide('implement', edit(`${wt}/src/e2e-helpers.ts`))).toBe('allow')
    })

    it("protects the base contract's e2e directory instead of e2e/", () => {
        const edit = (path: string) => ({tool_name: 'Edit', cwd: wt, tool_input: {file_path: path}})
        const dirs = new Map([['r', 'tests/e2e']])
        const decide = (stage: string, path: string) =>
            decideFeatureGuard(edit(path), [run(stage)], undefined, [], undefined, dirs).action
        expect(decide('implement', `${wt}/tests/e2e/login.spec.ts`)).toBe('deny')
        expect(decide('e2e-author', `${wt}/tests/e2e/login.spec.ts`)).toBe('allow')
        expect(decide('implement', `${wt}/e2e/login.spec.ts`)).toBe('allow')
    })

    it('compares worktree paths case-insensitively on darwin and win32 only', () => {
        expect(inside('/Repo/WT', '/repo/wt/a.ts', 'darwin')).toBe(true)
        expect(inside('/Repo/WT', '/repo/wt/a.ts', 'win32')).toBe(true)
        expect(inside('/Repo/WT', '/repo/wt/a.ts', 'linux')).toBe(false)
    })
})
