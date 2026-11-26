import {describe, expect, it} from 'vitest'
import {z} from 'zod'
import {DefaultGhClient, parseGhJson} from './gh-client.js'
import type {ExecResult} from '../shared/index.js'
import type {GhRunner} from './exec-tools.js'

function result(over: Partial<ExecResult>): ExecResult {
    return {stdout: '', stderr: '', code: 0, signal: null, truncated: false, ...over}
}

describe('gh truncation safety (reuses ExecResult.truncated seam)', () => {
    it('parseGhJson FAILS LOUD when truncated, rather than parsing a clipped payload', () => {
        const clipped = result({stdout: '[{"number":1,', truncated: true})
        expect(() => parseGhJson(clipped, z.array(z.unknown()), 'gh pr list')).toThrow(/TRUNCATED/)
    })

    it('repoProtection maps a 404 to enabled:false (a normal answer, not an error)', async () => {
        const runner: GhRunner = (args) => {
            // protection endpoint → 404; rulesets endpoint → also absent
            if (args.includes('rules')) {
                return Promise.resolve(result({code: 1, stderr: 'Not Found (404)'}))
            }
            return Promise.resolve(result({code: 1, stderr: 'HTTP 404: Branch not protected'}))
        }
        const gh = new DefaultGhClient(runner)
        const state = await gh.repoProtection('o', 'r', 'staging')
        expect(state.enabled).toBe(false)
        expect(state.strictUpToDate).toBe(false)
    })

    it("repoProtection throws on a non-404 failure (auth/network is NOT silently 'unprotected')", async () => {
        const runner: GhRunner = () => Promise.resolve(result({code: 1, stderr: 'HTTP 401: Bad credentials'}))
        const gh = new DefaultGhClient(runner)
        await expect(gh.repoProtection('o', 'r', 'staging')).rejects.toThrow(/401|failed/i)
    })

    it('repoProtection reads strict + contexts on a 200', async () => {
        const runner = protectionRunner(
            result({stdout: JSON.stringify({required_status_checks: {strict: true, contexts: ['Quality']}})}),
            result({stdout: '[]'})
        )
        await expect(new DefaultGhClient(runner).repoProtection('o', 'r', 'develop')).resolves.toEqual({
            enabled: true,
            requiredStatusChecks: ['Quality'],
            strictUpToDate: true,
        })
    })

    it('repoProtection throws on a truncated 200 body', async () => {
        const runner: GhRunner = () => Promise.resolve(result({stdout: '{"required_', truncated: true}))
        await expect(new DefaultGhClient(runner).repoProtection('o', 'r', 'develop')).rejects.toThrow(/truncated/i)
    })

    it('repoProtection carries enforce_admins from classic protection', async () => {
        const runner = protectionRunner(
            result({
                stdout: JSON.stringify({
                    required_status_checks: {strict: true, contexts: ['Quality']},
                    enforce_admins: {enabled: false},
                }),
            }),
            result({stdout: '[]'})
        )
        const state = await new DefaultGhClient(runner).repoProtection('o', 'r', 'develop')
        expect(state.enforceAdmins).toBe(false)
    })

    it('repoProtection reads a ruleset-only branch as protected', async () => {
        const runner = protectionRunner(result({code: 1, stderr: 'HTTP 404: Branch not protected'}), RULESET_200)
        await expect(new DefaultGhClient(runner).repoProtection('o', 'r', 'canary')).resolves.toEqual({
            enabled: true,
            requiredStatusChecks: ['thank you, next', 'Vercel Security Review'],
            strictUpToDate: false,
        })
    })

    it('repoProtection unions classic protection and rulesets', async () => {
        const runner = protectionRunner(
            result({stdout: JSON.stringify({required_status_checks: {strict: true, contexts: ['Quality']}})}),
            RULESET_200
        )
        const state = await new DefaultGhClient(runner).repoProtection('o', 'r', 'canary')
        expect(state.requiredStatusChecks).toEqual(['Quality', 'thank you, next', 'Vercel Security Review'])
        expect(state.strictUpToDate).toBe(true)
    })

    it('repoProtection throws when the ruleset read fails', async () => {
        const runner = protectionRunner(
            result({stdout: JSON.stringify({required_status_checks: {strict: true, contexts: ['Quality']}})}),
            result({code: 1, stderr: 'HTTP 401: Bad credentials'})
        )
        await expect(new DefaultGhClient(runner).repoProtection('o', 'r', 'develop')).rejects.toThrow(/401/)
    })
})

/** Classic protection reply first, then the `rules/branches` reply. */
function protectionRunner(classic: ExecResult, rules: ExecResult): GhRunner {
    return (args) => Promise.resolve(args.some((a) => a.includes('/rules/branches/')) ? rules : classic)
}

// Captured from `gh api repos/vercel/next.js/rules/branches/canary` (2026-11-26), trimmed to two rules and two contexts.
const RULESET_200 = result({
    stdout: JSON.stringify([
        {type: 'deletion', ruleset_source_type: 'Organization', ruleset_source: 'vercel', ruleset_id: 16241782},
        {
            parameters: {
                do_not_enforce_on_create: false,
                required_status_checks: [
                    {context: 'thank you, next', integration_id: 15368},
                    {context: 'Vercel Security Review', integration_id: 8329},
                ],
                strict_required_status_checks_policy: false,
            },
            ruleset_id: 15507172,
            ruleset_source: 'vercel/next.js',
            ruleset_source_type: 'Repository',
            type: 'required_status_checks',
        },
    ]),
})

describe('putProtection (the --provision PUT body)', () => {
    it('strengthens only status checks while preserving existing app bindings', async () => {
        const calls: {args: readonly string[]; input: string | Uint8Array | undefined}[] = []
        const runner: GhRunner = (args, opts) => {
            calls.push({args, input: opts?.input})
            return Promise.resolve(result({stdout: JSON.stringify({checks: [{context: 'Team CI', app_id: 42}]})}))
        }
        await new DefaultGhClient(runner).strengthenStatusChecks('acme', 'widgets', 'develop', ['Team CI', 'Quality'])
        expect(calls.map((call) => call.args)).toEqual([
            ['api', 'repos/acme/widgets/branches/develop/protection/required_status_checks'],
            [
                'api',
                '--method',
                'PATCH',
                'repos/acme/widgets/branches/develop/protection/required_status_checks',
                '--input',
                '-',
            ],
        ])
        expect(JSON.parse(String(calls[1]?.input))).toEqual({
            strict: true,
            checks: [
                {context: 'Team CI', app_id: 42},
                {context: 'Quality', app_id: -1},
            ],
        })
    })
    it('sends allow_deletions:true so a leftover per-run staging branch stays hand-deletable (D55)', async () => {
        let payload: string | Uint8Array | undefined
        const runner: GhRunner = (_args, opts) => {
            payload = opts?.input
            return Promise.resolve(result({}))
        }
        const gh = new DefaultGhClient(runner)
        await gh.putProtection('acme', 'widgets', 'staging-run-1', {
            requiredStatusChecks: ['quality-gate'],
            strict: true,
        })
        const body = JSON.parse(String(payload ?? '{}')) as Record<string, unknown>
        expect(body.allow_deletions).toBe(true)
        expect(body.enforce_admins).toBe(true)
        expect(body.required_status_checks).toEqual({strict: true, contexts: ['quality-gate']})
    })
})
