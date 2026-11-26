import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {afterEach, describe, expect, it} from 'vitest'
import {exec} from '../shared/exec.js'
import {digest, FeatureRunSchema} from '../feature/schema.js'
import {FeatureStore} from '../feature/store.js'

const dist = (file: string): string => fileURLToPath(new URL(`../../dist/${file}`, import.meta.url))
const sha = 'a'.repeat(40)
let dataDir: string | undefined

afterEach(async () => {
    if (dataDir !== undefined) {
        await rm(dataDir, {recursive: true, force: true})
        dataDir = undefined
    }
})

function longRun(): Record<string, unknown> {
    const task = {
        task_id: 'value',
        slice_id: 'slice',
        requirement_ids: ['R1'],
        title: 'Return value',
        description: 'Return a value.',
        files: ['value.ts'],
        acceptance_criteria: ['Return a value.'],
        tests_to_write: ['Assert a value.'],
        depends_on: [],
        risk_tier: 'low',
        risk_rationale: 'Local behavior',
    }
    return {
        version: 2,
        run_id: 'run',
        repo: 'owner/repo',
        root: '/repo',
        branch: 'factory/1-run',
        worktree: '/repo/feature',
        base_branch: 'develop',
        remote: 'origin',
        ship_mode: 'live',
        debug: false,
        e2e: false,
        ignore_quota: false,
        status: 'running',
        stage: 'deliver',
        task_index: 0,
        accepted_sha: sha,
        task_base_sha: sha,
        slice_base_sha: sha,
        attempts: {},
        checkpoints: [],
        answers: [],
        feedback: [],
        claims: [],
        candidate_satisfied: false,
        delivery: {},
        audit: Array.from({length: 600}, (_, i) => ({
            at: '2026-11-26T00:00:00.000Z',
            event: `event ${i}`,
            stage: 'deliver',
            head_sha: sha,
            details: 'x'.repeat(200),
        })),
        spec_digest: 'fixture',
        spec: {
            version: 2,
            revision: 1,
            base_sha: sha,
            contracts: {},
            spec_md: 'Return a value.',
            prd: {issue_number: 1, title: 'Value', body: '- Return a value.', labels: [], body_truncated: false},
            tasks: [task],
        },
    }
}

describe('built entry points flush piped output and exit on their own', () => {
    it('factory state pipes more than 64 KiB of JSON in full and exits within 5 s', async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'factory-entry-'))
        const run = FeatureRunSchema.parse(longRun())
        await new FeatureStore(dataDir).write({...run, spec_digest: digest(run.spec)})
        const started = Date.now()
        const r = await exec(process.execPath, [dist('factory.js'), 'state', '--run', 'run'], {
            env: {CLAUDE_PLUGIN_DATA: dataDir},
            timeoutMs: 20_000,
        })
        expect(r.timedOut).toBeUndefined()
        expect(r.code, r.stderr).toBe(0)
        expect(r.stdout.length).toBeGreaterThan(64 * 1024)
        expect((JSON.parse(r.stdout) as {audit: unknown[]}).audit).toHaveLength(600)
        expect(Date.now() - started).toBeLessThan(5_000)
    })

    it('factory-hook writes its complete deny payload and exits within 2 s', async () => {
        const payload = JSON.stringify({
            hook_event_name: 'PreToolUse',
            tool_name: 'Bash',
            cwd: tmpdir(),
            tool_input: {command: 'git push --force origin main'},
        })
        const started = Date.now()
        const r = await exec(process.execPath, [dist('factory-hook.js'), 'branch-protection'], {
            input: payload,
            timeoutMs: 20_000,
        })
        expect(r.timedOut).toBeUndefined()
        expect(JSON.stringify(JSON.parse(r.stdout))).toContain('deny')
        expect(Date.now() - started).toBeLessThan(2_000)
    })
})
