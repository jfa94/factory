/**
 * Tests for rendering the managed quality-gate.yml from a repo's resolved gate
 * contract (Decision 53). Pure string render over the shipped template: the
 * `# factory:setup` / `# factory:gates` / `# factory:mutation-*` markers become
 * per-stack steps; mutation waived → vacuous-green "Mutation Testing" aggregator;
 * non-npm stacks refuse loud. Runs against the REAL shipped template so a template
 * restructure that breaks the render contract fails here first.
 */
import {describe, it, expect, beforeAll} from 'vitest'
import {readFile} from 'node:fs/promises'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {parseDocument} from 'yaml'
import {
    renderQualityGate,
    renderMutationNightly,
    CI_RENDERED_GATES,
    LOCAL_ONLY_GATES,
    type RenderQualityGateOpts,
} from './render-quality-gate.js'
import {injectGateEnvIntoWorkflow} from './inject-gate-env.js'
import {resolveTemplatesDir} from '../cli/subcommands/scaffold.js'
import {GATE_IDS, type GateId} from '../verifier/deterministic/gate-id.js'
import type {GateContract} from '../verifier/deterministic/gate-contract.js'

let template: string

beforeAll(async () => {
    template = await readFile(join(resolveTemplatesDir(), '.github', 'workflows', 'quality-gate.yml'), 'utf8')
})

/** A full npm contract; override entries per test. */
function npmContract(overrides: Partial<GateContract['gates']> = {}): GateContract {
    return {
        version: 1,
        stack: 'npm',
        gates: {
            test: {contracted: true},
            tdd: {contracted: true},
            coverage: {contracted: true},
            mutation: {contracted: true},
            sast: {contracted: false, reason: 'no quality.securityCommand configured'},
            type: {contracted: true},
            lint: {contracted: true},
            build: {contracted: true},
            ...overrides,
        },
    }
}

const NPM_OPTS: RenderQualityGateOpts = {
    baseBranch: 'develop',
    contract: npmContract(),
    packageManager: 'npm',
    hasLockfile: true,
    scripts: {build: 'tsc -p .'},
    hasNextDep: false,
    nodeRuntime: {versionFile: 'package.json'},
}

const PNPM_OPTS: RenderQualityGateOpts = {
    baseBranch: 'develop',
    contract: npmContract(),
    packageManager: 'pnpm',
    hasLockfile: true,
    scripts: {
        typecheck: 'tsc --noEmit',
        lint: 'eslint .',
        test: 'vitest run',
        build: 'next build',
        'deps:validate': 'depcruise src',
    },
    hasNextDep: true,
    nodeRuntime: {versionFile: '.nvmrc'},
}

describe('renderQualityGate — npm stack', () => {
    it.each(['main', 'release/canary', 'release"quoted'])(
        'targets only configured base %s in both workflows',
        async (baseBranch) => {
            const opts = {...NPM_OPTS, baseBranch}
            const quality = parseDocument(renderQualityGate(template, opts)).toJS() as {
                on: {pull_request: {branches: string[]}}
                jobs: Record<string, {if?: string}>
            }
            expect(quality.on.pull_request.branches).toEqual([baseBranch])
            expect(quality.jobs['mutation-scope']?.if).toBeUndefined()
            const nightly = await readFile(
                join(resolveTemplatesDir(), '.github/workflows/mutation-nightly.yml'),
                'utf8'
            )
            const full = parseDocument(renderMutationNightly(nightly, opts) ?? '').toJS() as {
                jobs: Record<string, {steps: {uses?: string; with?: {ref?: string}}[]}>
            }
            const checkouts = Object.values(full.jobs)
                .flatMap((job) => job.steps)
                .filter((step) => step.uses?.startsWith('actions/checkout@') === true)
            expect(checkouts).toHaveLength(2)
            expect(checkouts.map((step) => step.with?.ref)).toEqual([baseBranch, baseBranch])
        }
    )

    it('adds git.qualityGateExtraBranches to the PR trigger only, not the nightly checkout', async () => {
        const opts = {...NPM_OPTS, baseBranch: 'develop', extraBranches: ['main', 'release"x']}
        const quality = parseDocument(renderQualityGate(template, opts)).toJS() as {
            on: {pull_request: {branches: string[]}}
        }
        expect(quality.on.pull_request.branches).toEqual(['develop', 'main', 'release"x'])
        const nightly = await readFile(join(resolveTemplatesDir(), '.github/workflows/mutation-nightly.yml'), 'utf8')
        const full = parseDocument(renderMutationNightly(nightly, opts) ?? '').toJS() as {
            jobs: Record<string, {steps: {uses?: string; with?: {ref?: string}}[]}>
        }
        const refs = Object.values(full.jobs)
            .flatMap((job) => job.steps)
            .filter((step) => step.uses?.startsWith('actions/checkout@') === true)
            .map((step) => step.with?.ref)
        expect(refs).toEqual(['develop', 'develop'])
    })

    it('de-duplicates an extra branch equal to the base', () => {
        const opts = {...NPM_OPTS, baseBranch: 'develop', extraBranches: ['develop']}
        const quality = parseDocument(renderQualityGate(template, opts)).toJS() as {
            on: {pull_request: {branches: string[]}}
        }
        expect(quality.on.pull_request.branches).toEqual(['develop'])
    })
    it('keys concurrency by head AND base so PRs from one head into two targets do not cancel', () => {
        const out = parseDocument(renderQualityGate(template, {...NPM_OPTS, extraBranches: ['main']})).toJS() as {
            concurrency: {group: string}
        }
        expect(out.concurrency.group).toBe('quality-${{ github.head_ref }}-${{ github.base_ref }}')
    })

    it('renders npm setup: setup-node with npm cache + npm ci; no pnpm anywhere', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).toContain('cache: npm')
        expect(out.match(/node-version-file: 'package\.json'/g)).toHaveLength(2)
        expect(out).not.toContain('node-version: 20')
        expect(out).toContain('- run: npm ci')
        expect(out).not.toContain('pnpm')
    })

    it('renders install without cache + npm install when there is no lockfile', () => {
        const out = renderQualityGate(template, {...NPM_OPTS, hasLockfile: false})
        expect(out).toContain('- run: npm install --no-audit --no-fund')
        expect(out).not.toContain('cache: npm')
        expect(out).not.toContain('npm ci')
        expect(out.match(/node-version-file: 'package\.json'/g)).toHaveLength(2)
    })

    it('renders the GateRunner built-ins (local/CI parity)', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).toContain('- run: npx tsc --noEmit')
        expect(out).toContain('- run: npx eslint . --max-warnings 0')
        expect(out).toContain('- run: npx vitest run')
        expect(out).toContain('- run: npm run build')
    })

    it('S2: the CI/local-only partition is a total, disjoint cover of GATE_IDS (drift alarm)', () => {
        // The two enforcers (CI render + local GateRunner) must agree on which gate
        // runs where. Adding a 9th GATE_ID without classifying it here fails this test —
        // that is what kills the local-green ≠ CI-green drift class.
        const partition = [...CI_RENDERED_GATES, ...LOCAL_ONLY_GATES]
        expect([...partition].sort()).toEqual([...GATE_IDS].sort())
        // Disjoint: no gate is claimed by both halves.
        const local = new Set<GateId>(LOCAL_ONLY_GATES)
        expect(CI_RENDERED_GATES.filter((id) => local.has(id))).toEqual([])
    })

    it('S2: a fully-contracted contract renders exactly the CI_RENDERED gates and no LOCAL_ONLY gate', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        // Every CI-rendered gate emits its command (mutation via its own region → the job name).
        const rendered: Record<Exclude<GateId, never>, string> = {
            type: '- run: npx tsc --noEmit',
            lint: '- run: npx eslint . --max-warnings 0',
            test: '- run: npx vitest run',
            build: '- run: npm run build',
            mutation: 'Mutation Testing',
            coverage: '',
            sast: '',
        }
        for (const id of CI_RENDERED_GATES) {
            expect(out).toContain(rendered[id])
        }
        // No local-only gate leaks a step into the CI yaml.
        expect(out).not.toContain('# factory:tdd')
        expect(out).not.toMatch(/- run:.*coverage/)
        expect(out).not.toMatch(/- run:.*(semgrep|sast)/i)
    })

    it('S2: an uncontracted CI-rendered gate degrades to its audit comment, not a step', () => {
        // Render parity must survive an uncontracted rendered gate: comment, never a run step.
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            contract: npmContract({type: {contracted: false, reason: 'no tsconfig'}}),
        })
        expect(out).toContain('# type gate uncontracted: no tsconfig')
        expect(out).not.toContain('- run: npx tsc --noEmit')
    })

    it('IGNORES package.json scripts — the local gate never runs them, so CI must not either', () => {
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            scripts: {typecheck: 't', lint: 'l', test: 'vitest run', build: 'b'},
        })
        expect(out).toContain('- run: npx tsc --noEmit')
        expect(out).toContain('- run: npx eslint . --max-warnings 0')
        expect(out).toContain('- run: npx vitest run')
        expect(out).not.toContain('- run: npm run typecheck')
        expect(out).not.toContain('- run: npm test')
    })

    it('a contracted command override wins over built-ins', () => {
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            contract: npmContract({test: {contracted: true, command: 'vitest run --pool=forks'}}),
            scripts: {test: 'vitest run', build: 'b'},
        })
        expect(out).toContain('- run: vitest run --pool=forks')
        expect(out).not.toContain('- run: npx vitest run')
    })

    it('omits an uncontracted gate, leaving its reason as an audit comment', () => {
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            contract: npmContract({lint: {contracted: false, reason: 'no eslint config'}}),
        })
        expect(out).not.toContain('npx eslint')
        expect(out).not.toContain('npm run lint')
        expect(out).toContain('# lint gate uncontracted: no eslint config')
    })

    it('adds the Next.js typegen + deps:validate steps only when present', () => {
        const plain = renderQualityGate(template, NPM_OPTS)
        expect(plain).not.toContain('next typegen')
        expect(plain).not.toContain('deps:validate')

        const next = renderQualityGate(template, {
            ...NPM_OPTS,
            hasNextDep: true,
            scripts: {...NPM_OPTS.scripts, 'deps:validate': 'depcruise src'},
        })
        expect(next).toContain('npx next typegen')
        expect(next).toContain('- run: npm run deps:validate')
    })

    it('keeps the mutation jobs (npm-ified) when mutation is contracted', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).toContain('mutation-scope:')
        expect(out).toContain('npx stryker run \\')
        expect(out).toContain('name: Mutation Testing')
        expect(out).not.toContain('# factory:mutation-begin')
        expect(out).not.toContain('# factory:mutation-end')
        expect(out).not.toContain('# factory:mutation-setup')
        expect(out).not.toContain('Mutation testing skipped')
    })

    it.each([
        ['pnpm', PNPM_OPTS],
        ['npm', NPM_OPTS],
    ] as const)('mutation scope waits on Quality (%s)', (_label, opts) => {
        const doc = parseDocument(renderQualityGate(template, opts))
        expect(doc.getIn(['jobs', 'mutation-scope', 'needs'])).toBe('quality')
    })

    it.each([
        ['skipped', 'skipped', 1],
        ['success', 'skipped', 1],
        ['success', 'success', 0],
        ['success', 'cancelled', 1],
        ['success', 'failure', 1],
        ['failure', 'skipped', 1],
        ['cancelled', 'skipped', 1],
    ])(
        'aggregator: scope %s + mutation %s exits %i (a cancelled or timed-out shard fails)',
        (scope, mutation, code) => {
            const doc = parseDocument(renderQualityGate(template, NPM_OPTS))
            const script = doc.getIn(['jobs', 'mutation-testing', 'steps', 0, 'run'])
            expect(typeof script).toBe('string')
            const res = spawnSync('bash', ['-c', script as string], {
                env: {PATH: process.env.PATH ?? '', SCOPE_RESULT: scope, MUTATION_RESULT: mutation},
                encoding: 'utf8',
            })
            expect(res.status).toBe(code)
        }
    )

    it('replaces the mutation jobs with a vacuous-green Mutation Testing job when waived', () => {
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            contract: npmContract({mutation: {contracted: false, reason: 'waived via --waive mutation'}}),
        })
        // The required-check context survives — universal across factory repos.
        expect(out).toContain('name: Mutation Testing')
        expect(out).toContain('waived via --waive mutation')
        // The real mutation machinery is gone.
        expect(out).not.toContain('mutation-scope:')
        expect(out).not.toContain('stryker')
        expect(out).not.toContain('shard-mutation-scope.mjs')
    })
})

describe('renderQualityGate — contract setup_steps (Decision 73)', () => {
    const optsWithSteps: RenderQualityGateOpts = {
        ...NPM_OPTS,
        contract: {
            ...npmContract(),
            setup_steps: [
                {uses: 'supabase/setup-cli@v1', with: {version: 'latest'}},
                {name: 'Boot Supabase', run: 'supabase start'},
            ],
        },
    }

    it('renders uses-steps (with inputs) and named run-steps after the quality-job package setup', () => {
        const out = renderQualityGate(template, optsWithSteps)
        expect(out).toContain('- uses: "supabase/setup-cli@v1"')
        expect(out).toContain('"version": "latest"')
        expect(out).toContain('- name: "Boot Supabase"')
        expect(out).toContain('run: "supabase start"')
        // After the package-manager install, before the gates.
        expect(out.indexOf('- run: npm ci')).toBeLessThan(out.indexOf('- uses: "supabase/setup-cli@v1"'))
        expect(out.indexOf('supabase start')).toBeLessThan(out.indexOf('- run: npx tsc --noEmit'))
    })

    it('renders the steps in the mutation shard job too (it boots the test suite as well)', () => {
        const out = renderQualityGate(template, optsWithSteps)
        expect(out.match(/supabase\/setup-cli@v1/g)).toHaveLength(2)
        expect(out.match(/supabase start/g)).toHaveLength(2)
    })

    it('renders nothing extra when setup_steps is absent', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).not.toContain('supabase')
    })

    it('preserves YAML-sensitive strings in every quality and mutation setup job', () => {
        const setup_steps = [
            {name: 'Boot: database', run: 'echo "Status: ready # now"\nsupabase start\n'},
            {run: 'echo "hello # world"'},
            {uses: 'example/setup@v1', with: {version: '1.20', on: 'false', 'a: b': '${{ vars.INPUT }}'}},
        ]
        const out = renderQualityGate(template, {...NPM_OPTS, contract: {...npmContract(), setup_steps}})
        const document = parseDocument(out)
        expect(document.errors).toEqual([])
        const jobs = document.get('jobs', true)
        const rendered = String(jobs)
        expect(rendered).toContain('supabase start')
        const workflow = document.toJS() as {jobs: Record<string, {steps?: unknown[]}>}
        const steps = Object.values(workflow.jobs).flatMap((job) => job.steps ?? [])
        for (const step of setup_steps) {
            expect(
                steps.filter((value) => {
                    if (typeof value !== 'object' || value === null) {
                        return false
                    }
                    const row = value as Record<string, unknown>
                    return Object.entries(step).every(
                        ([key, expected]) => JSON.stringify(row[key]) === JSON.stringify(expected)
                    )
                })
            ).toHaveLength(2)
        }
    })
})

describe('renderQualityGate — structure invariants', () => {
    it('emits the three protection contexts and no auto-merge job', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).toContain('name: Quality')
        expect(out).toContain('name: Security Scan')
        expect(out).toContain('name: Mutation Testing')
        expect(out).not.toContain('auto-merge')
        expect(out).not.toContain('gh pr merge')
    })

    it('defaults to the develop integration branch only', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        expect(out).toContain('branches: ["develop"]')
    })

    it('leaves no factory markers behind except the two job-level gate-env markers', () => {
        const out = renderQualityGate(template, NPM_OPTS)
        const markers = out.match(/# factory:[a-z-]+/g) ?? []
        expect(markers).toEqual(['# factory:gate-env', '# factory:gate-env'])
    })

    it('composes with injectGateEnvIntoWorkflow (the scaffold pipeline)', () => {
        const out = injectGateEnvIntoWorkflow(renderQualityGate(template, NPM_OPTS), {API_URL: 'http://x'})
        expect(out).not.toContain('# factory:gate-env')
        const doc = parseDocument(out)
        expect(doc.getIn(['jobs', 'quality', 'env', 'API_URL'])).toBe('http://x')
        expect(doc.getIn(['jobs', 'mutation', 'env', 'API_URL'])).toBe('http://x')
    })

    it.each([
        ['pnpm', PNPM_OPTS, 'pnpm audit --prod --audit-level=high'],
        ['npm', NPM_OPTS, 'npm audit --omit=dev --audit-level=high'],
    ] as const)('renders a blocking %s audit of production dependencies at high severity', (_pm, opts, command) => {
        const lines = renderQualityGate(template, opts).split('\n')
        const run = lines.findIndex((line) => line.trim() === `run: ${command}`)
        expect(run).toBeGreaterThan(-1)
        expect(lines[run - 1]).toContain('production dependencies, high severity')
        expect(lines[run + 1] ?? '').not.toContain('continue-on-error')
        const out = lines.join('\n')
        expect(out).not.toContain('non-blocking')
        expect(out).not.toContain('410')
    })

    it('renders the contracted auditCommand as a valid YAML step', () => {
        const command = 'pnpm audit --prod --audit-level=critical # keep: "quoted"'
        const out = renderQualityGate(template, {
            ...PNPM_OPTS,
            contract: {...PNPM_OPTS.contract, auditCommand: command},
        })
        expect(out).toContain('- name: Audit (auditCommand in .factory/gates.json)')
        expect(out).not.toContain('pnpm audit --prod --audit-level=high')
        const quality = parseDocument(out).toJS() as {jobs: {quality: {steps: {name?: string; run?: string}[]}}}
        const step = quality.jobs.quality.steps.find((s) => s.name === 'Audit (auditCommand in .factory/gates.json)')
        expect(step?.run).toBe(command)
    })

    it('renders no audit step when the contract sets auditCommand to null', () => {
        const out = renderQualityGate(template, {...NPM_OPTS, contract: {...NPM_OPTS.contract, auditCommand: null}})
        expect(out).not.toContain('npm audit')
        expect(out).not.toContain('Audit (auditCommand')
    })

    it('is deterministic: same inputs render byte-identical output', () => {
        expect(renderQualityGate(template, PNPM_OPTS)).toBe(renderQualityGate(template, PNPM_OPTS))
    })
})

describe('renderQualityGate — pnpm stack', () => {
    it('renders pnpm setup + built-in gate steps (the outsidey shape: scripts ≡ built-ins)', () => {
        const out = renderQualityGate(template, PNPM_OPTS)
        expect(out).toContain('pnpm/action-setup')
        expect(out).toContain('cache: pnpm')
        expect(out).toContain('- run: pnpm install --frozen-lockfile')
        expect(out).toContain('- run: pnpm exec tsc --noEmit')
        expect(out).toContain('- run: pnpm exec eslint . --max-warnings 0')
        expect(out).toContain('- run: pnpm exec vitest run')
        expect(out).toContain('- run: pnpm run build')
        expect(out).toContain('run: pnpm next typegen')
        expect(out).toContain('- run: pnpm deps:validate')
        expect(out).toContain('pnpm exec stryker run \\')
        expect(out.match(/node-version-file: '\.nvmrc'/g)).toHaveLength(2)
        expect(out).not.toContain('node-version: 20')
    })
})

describe('renderQualityGate — non-npm stacks refuse', () => {
    it('throws loud for a deno contract', () => {
        const deno: GateContract = {
            version: 1,
            stack: 'deno',
            gates: {
                test: {contracted: true, command: 'deno test'},
                tdd: {contracted: true},
                coverage: {contracted: false, reason: 'waived-by-stack'},
                mutation: {contracted: false, reason: 'waived-by-stack'},
                sast: {contracted: false, reason: 'none'},
                type: {contracted: true, command: 'deno check .'},
                lint: {contracted: true, command: 'deno lint'},
                build: {contracted: false, reason: 'waived-by-stack'},
            },
        }
        expect(() => renderQualityGate(template, {...NPM_OPTS, contract: deno})).toThrow(/deno/)
    })
})

describe('mutation roots substitution (A4) + renderMutationNightly (A2)', () => {
    let nightly: string
    beforeAll(async () => {
        nightly = await readFile(join(resolveTemplatesDir(), '.github', 'workflows', 'mutation-nightly.yml'), 'utf8')
    })

    const rootsOpts = (roots: [string, ...string[]] | undefined): RenderQualityGateOpts => ({
        ...NPM_OPTS,
        contract: npmContract({mutation: roots === undefined ? {contracted: true} : {contracted: true, roots}}),
    })

    it('renderQualityGate passes contracted roots to diff mode', () => {
        const out = renderQualityGate(template, rootsOpts(['app', 'utils']))
        expect(out).toContain("diff \"origin/$BASE_REF\" 'app' 'utils'")
        expect(out).not.toContain('__MUTATION_ROOTS__')
    })

    it("default roots (['src'] / omitted) render the src helper argument", () => {
        const out = renderQualityGate(template, rootsOpts(undefined))
        expect(out).toContain('diff "origin/$BASE_REF" \'src\'')
    })

    it('renderMutationNightly: contracted → rendered with setup, roots, npm rewrite', () => {
        const out = renderMutationNightly(nightly, {...rootsOpts(['app']), packageManager: 'npm'})
        expect(out).not.toBeNull()
        expect(out).toContain("shard-mutation-scope.mjs full 'app'")
        expect(out).not.toContain('# factory:mutation-setup')
        expect(out).toContain('npx stryker run --mutate')
        expect(out).not.toContain('pnpm exec stryker')
        expect(out).toContain('actions/cache/save')
    })

    it('renderMutationNightly: pnpm keeps pnpm exec and disables verify-deps inside the stryker sandbox', () => {
        const out = renderMutationNightly(nightly, {...PNPM_OPTS})
        expect(out).toContain('pnpm exec stryker run --mutate')
        expect(out).toContain('pnpm_config_verify_deps_before_run: "false"')
        expect(renderQualityGate(template, PNPM_OPTS)).toContain('pnpm_config_verify_deps_before_run: "false"')
    })

    it('renderMutationNightly: mutation waived → null (no nightly workflow)', () => {
        const out = renderMutationNightly(nightly, {
            ...NPM_OPTS,
            contract: npmContract({mutation: {contracted: false, reason: 'waived via --waive mutation'}}),
        })
        expect(out).toBeNull()
    })

    it('renderMutationNightly refuses non-npm stacks loud', () => {
        const contract = {...npmContract(), stack: 'deno' as const}
        expect(() => renderMutationNightly(nightly, {...NPM_OPTS, contract})).toThrow(/not supported/)
    })

    it('PR mutation is cold while full caches use stable restore prefixes and unique save keys', () => {
        const pr = renderQualityGate(template, PNPM_OPTS)
        const full = renderMutationNightly(nightly, PNPM_OPTS) ?? ''
        expect(pr).not.toContain('actions/cache/restore')
        expect(pr).not.toContain('--incrementalFile')
        expect(full).toContain('${{ runner.os }}-stryker-shard-${{ matrix.shard }}-')
        expect(full).toContain('${{ steps.source.outputs.sha }}-${{ github.run_id }}-${{ github.run_attempt }}')
        expect(full).toContain('restore-keys:')
    })

    it('full workflow is manual-only and chunks sequentially with partial-progress saves', () => {
        const out = renderMutationNightly(nightly, PNPM_OPTS) ?? ''
        expect(out).toContain('name: Mutation Full (Manual)')
        expect(out).toContain('workflow_dispatch:')
        expect(out).not.toContain('schedule:')
        expect(out).not.toContain('cron:')
        expect(out).toContain('CHUNK: 8')
        expect(out).toContain('CAP_MIN: 330')
        expect(out).toContain('if [ "$i" -gt 0 ]')
        expect(out).toContain('if: always() && steps.slice.outputs.slice')
    })
})

describe('workflow hardening (permissions, waived timeout, roots guard, lockfile audit, gate env)', () => {
    let nightly: string
    beforeAll(async () => {
        nightly = await readFile(join(resolveTemplatesDir(), '.github', 'workflows', 'mutation-nightly.yml'), 'utf8')
    })
    const waived = {...NPM_OPTS, contract: npmContract({mutation: {contracted: false, reason: 'waived'}})}

    it.each([
        ['pnpm', PNPM_OPTS],
        ['npm with lockfile', NPM_OPTS],
        ['npm without lockfile', {...NPM_OPTS, hasLockfile: false}],
        ['mutation waived', waived],
    ] as const)('renders parseable YAML with read-only permissions for %s', (_label, opts) => {
        const doc = parseDocument(renderQualityGate(template, opts))
        expect(doc.errors.map((e) => e.message)).toEqual([])
        expect(doc.getIn(['permissions', 'contents'])).toBe('read')
    })

    it('nightly renders parseable YAML with read-only permissions and job-level gate env', () => {
        const out = injectGateEnvIntoWorkflow(renderMutationNightly(nightly, PNPM_OPTS) ?? '', {API_URL: 'x'})
        const doc = parseDocument(out)
        expect(doc.errors.map((e) => e.message)).toEqual([])
        expect(doc.getIn(['permissions', 'contents'])).toBe('read')
        expect(doc.getIn(['jobs', 'mutation', 'env', 'API_URL'])).toBe('x')
    })

    it('the waived Mutation Testing job is bounded and does not wait on Quality', () => {
        const doc = parseDocument(renderQualityGate(template, waived))
        expect(doc.getIn(['jobs', 'mutation-testing', 'timeout-minutes'])).toBe(5)
        expect(doc.getIn(['jobs', 'mutation-testing', 'needs'])).toBeUndefined()
    })

    it("the waived step echoes a reason holding ': ' and a quote verbatim", () => {
        const reason = "owner's call: no mutants"
        const doc = parseDocument(
            renderQualityGate(template, {...NPM_OPTS, contract: npmContract({mutation: {contracted: false, reason}})})
        )
        expect(doc.errors.map((e) => e.message)).toEqual([])
        const script = doc.getIn(['jobs', 'mutation-testing', 'steps', 0, 'run'])
        const res = spawnSync('bash', ['-c', String(script)], {encoding: 'utf8'})
        expect(res.stdout).toBe(`Mutation testing waived (gate contract): ${reason}\n`)
    })

    it('throws when the template lacks the mutation roots placeholder', () => {
        const broken = template.replaceAll('__MUTATION_ROOTS__', 'src')
        expect(() => renderQualityGate(broken, NPM_OPTS)).toThrow(/__MUTATION_ROOTS__/)
    })

    it('renders no audit step without a tracked lockfile, whatever the contract says', () => {
        const out = renderQualityGate(template, {
            ...NPM_OPTS,
            hasLockfile: false,
            contract: {...npmContract(), auditCommand: 'npm audit --omit=dev'},
        })
        expect(out).not.toContain('npm audit')
        expect(out).not.toContain('name: Audit')
    })
})
