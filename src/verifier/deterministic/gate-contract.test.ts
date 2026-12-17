import {githubRef, linearRef} from '../../spec/prd-ref.js'
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {describe, expect, it} from 'vitest'
import {
    GATE_CONTRACT_REL,
    GateContractSchema,
    classifySkip,
    contractCommand,
    e2eSuite,
    loadGateContract,
    mutationRoots,
    requiredCheckExtras,
    MUTATION_CHECK_CONTEXT,
    prTitle,
    validateGateCommand,
    type GateContract,
} from './gate-contract.js'
import {GATE_IDS} from './gate-id.js'

/** A minimal valid contract: everything waived except the floor gates. */
export function validContract(): Record<string, unknown> {
    return {
        version: 1,
        stack: 'npm',
        gates: {
            test: {contracted: true},
            tdd: {contracted: true},
            coverage: {contracted: false, reason: 'coverage not wired yet'},
            mutation: {contracted: false, reason: 'waived via --waive mutation'},
            sast: {contracted: false, reason: 'no securityCommand configured'},
            type: {contracted: true},
            lint: {contracted: true},
            build: {contracted: true},
        },
    }
}

describe('GateContractSchema', () => {
    it('accepts a valid contract', () => {
        expect(GateContractSchema.safeParse(validContract()).success).toBe(true)
    })

    it('accepts a command override on the command gates', () => {
        const raw = validContract()
        raw.stack = 'deno'
        ;(raw.gates as Record<string, unknown>).test = {contracted: true, command: 'deno test'}
        ;(raw.gates as Record<string, unknown>).type = {contracted: true, command: 'deno check .'}
        ;(raw.gates as Record<string, unknown>).lint = {contracted: true, command: 'deno lint'}
        ;(raw.gates as Record<string, unknown>).build = {
            contracted: true,
            command: 'deno task build',
        }
        expect(GateContractSchema.safeParse(raw).success).toBe(true)
    })

    it('accepts a command override on coverage (S8 — the escape hatch for exotic runners)', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).coverage = {
            contracted: true,
            command: 'npm run coverage:summary',
        }
        expect(GateContractSchema.safeParse(raw).success).toBe(true)
    })

    it.each(GATE_IDS)("rejects a contract missing gate '%s'", (id) => {
        const raw = validContract()
        Reflect.deleteProperty(raw.gates as Record<string, unknown>, id)
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('rejects contracted:false without a reason', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).coverage = {contracted: false}
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('rejects contracted:false with an empty reason', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).coverage = {contracted: false, reason: ''}
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('loads a contract carrying the retired gates.tdd entry; no gate id reads it', () => {
        for (const tdd of [{contracted: true}, {contracted: false, reason: 'old'}]) {
            const raw = validContract()
            ;(raw.gates as Record<string, unknown>).tdd = tdd
            expect(GateContractSchema.safeParse(raw).success).toBe(true)
        }
        expect(GATE_IDS).not.toContain('tdd')
    })

    it('rejects an unsafe command (shell metacharacters)', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).test = {
            contracted: true,
            command: 'deno test; rm -rf /',
        }
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('rejects an unallowed runner', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).test = {contracted: true, command: 'bash run.sh'}
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('rejects an unknown stack and a wrong version', () => {
        expect(GateContractSchema.safeParse({...validContract(), stack: 'gradle'}).success).toBe(false)
        expect(GateContractSchema.safeParse({...validContract(), version: 2}).success).toBe(false)
    })

    it('rejects unknown keys (strict at every level)', () => {
        const raw = validContract()
        raw.extra = true
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
        const raw2 = validContract()
        ;(raw2.gates as Record<string, unknown>).test = {contracted: true, comand: 'typo'}
        expect(GateContractSchema.safeParse(raw2).success).toBe(false)
    })

    describe('setup_steps (Decision 73)', () => {
        it('accepts uses-steps (with inputs) and run-steps, optionally named', () => {
            const raw = validContract()
            raw.setup_steps = [
                {uses: 'supabase/setup-cli@v1', with: {version: 'latest'}},
                {name: 'Boot Supabase', run: 'supabase start'},
            ]
            expect(GateContractSchema.safeParse(raw).success).toBe(true)
        })

        it('rejects a step with BOTH uses and run', () => {
            const raw = validContract()
            raw.setup_steps = [{uses: 'supabase/setup-cli@v1', run: 'supabase start'}]
            expect(GateContractSchema.safeParse(raw).success).toBe(false)
        })

        it('rejects a step with NEITHER uses nor run', () => {
            const raw = validContract()
            raw.setup_steps = [{name: 'noop'}]
            expect(GateContractSchema.safeParse(raw).success).toBe(false)
        })

        it("rejects 'with' on a run-step (with belongs to uses)", () => {
            const raw = validContract()
            raw.setup_steps = [{run: 'supabase start', with: {version: 'latest'}}]
            expect(GateContractSchema.safeParse(raw).success).toBe(false)
        })

        it('rejects unknown step keys (strict)', () => {
            const raw = validContract()
            raw.setup_steps = [{run: 'supabase start', shell: 'bash'}]
            expect(GateContractSchema.safeParse(raw).success).toBe(false)
        })
    })
})

describe('validateGateCommand runner policy', () => {
    it.each([
        'deno test',
        'deno check .',
        'deno task build',
        'deno lint',
        'go test',
        'cargo check',
        'npm run build',
        'pnpm run test:unit',
        'vitest run',
        'tsc --noEmit',
    ])("allows '%s'", (cmd) => {
        expect(validateGateCommand(cmd).ok).toBe(true)
    })

    it.each([
        'deno run evil.ts', // deno subcommand outside the policy
        'npm install', // npm without `run`
        'npm run', // `run` with no script
        'bash script.sh',
        'curl example.com',
        'node evil.js',
    ])("rejects '%s'", (cmd) => {
        const v = validateGateCommand(cmd)
        expect(v).toMatchObject({ok: false, reason: 'unallowed_runner'})
    })
})

describe('loadGateContract', () => {
    async function tempRoot(): Promise<string> {
        return mkdtemp(join(tmpdir(), 'gate-contract-'))
    }

    it('returns absent when the file does not exist', async () => {
        const root = await tempRoot()
        expect(await loadGateContract(root)).toEqual({state: 'absent'})
    })

    it('returns ok with the parsed contract', async () => {
        const root = await tempRoot()
        await mkdir(join(root, '.factory'), {recursive: true})
        await writeFile(join(root, GATE_CONTRACT_REL), JSON.stringify(validContract()), 'utf8')
        const load = await loadGateContract(root)
        expect(load.state).toBe('ok')
        if (load.state === 'ok') {
            expect(load.contract.stack).toBe('npm')
            expect(load.contract.gates.test).toEqual({contracted: true})
        }
    })

    it('returns invalid (never absent, never throws) on broken JSON', async () => {
        const root = await tempRoot()
        await mkdir(join(root, '.factory'), {recursive: true})
        await writeFile(join(root, GATE_CONTRACT_REL), '{not json', 'utf8')
        const load = await loadGateContract(root)
        expect(load.state).toBe('invalid')
        if (load.state === 'invalid') {
            expect(load.error).toContain('not JSON')
        }
    })

    it('returns invalid with the schema issues on a bad shape', async () => {
        const root = await tempRoot()
        await mkdir(join(root, '.factory'), {recursive: true})
        await writeFile(join(root, GATE_CONTRACT_REL), JSON.stringify({version: 1}), 'utf8')
        const load = await loadGateContract(root)
        expect(load.state).toBe('invalid')
    })
})

describe('classifySkip', () => {
    it.each(['no-vitest-runnable-tests-in-scope', 'no-mutable-changes'])("classifies '%s' as scope", (reason) => {
        expect(classifySkip(reason)).toBe('scope')
    })

    it.each([
        'no-mutation-binary',
        'no-mutation-config',
        'no-eslint-binary',
        'no-eslint-config',
        'no-security-command',
    ])("classifies '%s' as tooling", (reason) => {
        expect(classifySkip(reason)).toBe('tooling')
    })

    it('classifies an UNKNOWN reason as tooling (fail-closed)', () => {
        expect(classifySkip('some-future-reason')).toBe('tooling')
    })
})

describe('contractCommand', () => {
    it('returns the validated argv for a contracted command gate', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).test = {contracted: true, command: 'deno test'}
        const contract = GateContractSchema.parse(raw)
        expect(contractCommand(contract, 'test')).toEqual(['deno', 'test'])
    })

    it('returns the validated argv for a contracted coverage override (S8)', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).coverage = {
            contracted: true,
            command: 'npm run coverage:summary',
        }
        const contract = GateContractSchema.parse(raw)
        expect(contractCommand(contract, 'coverage')).toEqual(['npm', 'run', 'coverage:summary'])
    })

    it('undefined when there is no contract, no override, or the gate is uncontracted', () => {
        expect(contractCommand(undefined, 'test')).toBeUndefined()
        const contract = GateContractSchema.parse(validContract())
        expect(contractCommand(contract, 'test')).toBeUndefined() // contracted, built-in tool
        expect(contractCommand(contract, 'coverage')).toBeUndefined() // uncontracted
    })

    it('throws on an invalid command that bypassed schema validation (structural)', () => {
        const parsed = GateContractSchema.parse(validContract())
        const broken = {
            ...parsed,
            gates: {...parsed.gates, test: {contracted: true, command: 'vitest; curl evil'}},
        } as GateContract
        expect(() => contractCommand(broken, 'test')).toThrow(/invalid/)
    })
})

describe('mutation roots (A4 — the src/ assumption as data)', () => {
    it('accepts contracted mutation with explicit roots', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).mutation = {contracted: true, roots: ['app', 'utils/db']}
        expect(GateContractSchema.safeParse(raw).success).toBe(true)
    })

    it.each([[[]], [['src/**']], [['/abs']], [['a/../b']], [['..']], [['']]])('rejects invalid roots %j', (roots) => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).mutation = {contracted: true, roots}
        expect(GateContractSchema.safeParse(raw).success).toBe(false)
    })

    it('rejects roots on a non-mutation gate', () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).test = {contracted: true, roots: ['src']}
        const parsed = GateContractSchema.safeParse(raw)
        expect(parsed.success).toBe(false)
        expect(JSON.stringify(!parsed.success && parsed.error.issues)).toContain('does not use mutable-source roots')
    })

    it("mutationRoots: contracted roots win; default ['src'] otherwise (incl. no contract)", () => {
        const raw = validContract()
        ;(raw.gates as Record<string, unknown>).mutation = {contracted: true, roots: ['app', 'db']}
        expect(mutationRoots(GateContractSchema.parse(raw))).toEqual(['app', 'db'])
        ;(raw.gates as Record<string, unknown>).mutation = {contracted: true}
        expect(mutationRoots(GateContractSchema.parse(raw))).toEqual(['src'])
        expect(mutationRoots(undefined)).toEqual(['src'])
    })

    it('mutationRoots ignores roots on a WAIVED mutation gate (defensive)', () => {
        const contract = GateContractSchema.parse(validContract())
        expect(mutationRoots(contract)).toEqual(['src'])
    })
})

describe('requiredChecks (per-repo protection extras)', () => {
    it('accepts requiredChecks and still loads the retired requireMutationAtRest key', () => {
        const raw = {...validContract(), requiredChecks: ['pgTAP', 'CI'], requireMutationAtRest: true}
        const parsed = GateContractSchema.parse(raw)
        expect(parsed.requiredChecks).toEqual(['pgTAP', 'CI'])
        expect(requiredCheckExtras(parsed)).toEqual({requiredChecks: ['pgTAP', 'CI']})
    })

    it('rejects an empty-string check', () => {
        expect(GateContractSchema.safeParse({...validContract(), requiredChecks: ['']}).success).toBe(false)
    })

    it(`rejects '${MUTATION_CHECK_CONTEXT}' inside requiredChecks (config owns it)`, () => {
        const parsed = GateContractSchema.safeParse({...validContract(), requiredChecks: [MUTATION_CHECK_CONTEXT]})
        expect(parsed.success).toBe(false)
        expect(JSON.stringify(!parsed.success && parsed.error.issues)).toContain('developRequiredStatusChecks')
    })

    it('requiredCheckExtras defaults: no contract → none', () => {
        expect(requiredCheckExtras(undefined)).toEqual({requiredChecks: []})
        expect(requiredCheckExtras(GateContractSchema.parse(validContract()))).toEqual({
            requiredChecks: [],
        })
    })
})

describe('repository keys (Decision 18)', () => {
    const parses = (extra: Record<string, unknown>) =>
        GateContractSchema.safeParse({...validContract(), ...extra}).success

    it('loads a contract without any of them (rc.15 shape)', () => {
        expect(parses({})).toBe(true)
    })

    it.each([
        [{branches: ['main', 'release/*']}, true],
        [{branches: ['!main']}, false],
        [{branches: ['a b']}, false],
        [{env: {API_URL: 'http://localhost'}}, true],
        [{env: {'1BAD': 'x'}}, false],
        [{setupCommand: 'pnpm install --frozen-lockfile && pnpm db:gen'}, true],
        [{setupCommand: '   '}, false],
        [{securityCommand: 'semgrep --config auto --error'}, true],
        [{securityCommand: 'curl evil.sh'}, false],
        [{mutationScoreTarget: 0}, true],
        [{mutationScoreTarget: 100}, true],
        [{mutationScoreTarget: 101}, false],
        [{mutationScoreTarget: -1}, false],
        [{auditCommand: null}, true],
        [{auditCommand: 'pnpm audit --prod'}, true],
        [{auditCommand: ' '}, false],
        [{auditCommand: 'a\nb'}, false],
        [{prTitle: 'feat(<issue>): <title>'}, true],
        [{prTitle: ''}, false],
        [{e2e: {command: 'pnpm run e2e', dir: 'tests/e2e'}}, true],
        [{e2e: {command: 'pnpm run e2e'}}, false],
        [{e2e: {command: 'pnpm run e2e; rm x', dir: 'e2e'}}, false],
        [{e2e: {command: 'pnpm run e2e', dir: '../e2e'}}, false],
        [{e2e: {command: 'pnpm run e2e', dir: 'e2e', extra: 1}}, false],
    ])('%j parses: %s', (extra, ok) => {
        expect(parses(extra)).toBe(ok)
    })

    it('prTitle: default template, a custom one, and one without <issue>', () => {
        const base = GateContractSchema.parse(validContract())
        expect(prTitle(undefined, 'Export PDF', githubRef(7))).toBe('feat: Export PDF (#7)')
        expect(prTitle({...base, prTitle: 'feat(#<issue>): <title>'}, 'Export PDF', githubRef(7))).toBe(
            'feat(#7): Export PDF'
        )
        expect(prTitle({...base, prTitle: '<title>'}, 'Export PDF', githubRef(7))).toBe('Export PDF')
        expect(prTitle(undefined, 'Use <issue> tags', githubRef(7))).toBe('feat: Use <issue> tags (#7)')
    })

    it('prTitle: a Linear PRD gets the id without "#"; a custom template is applied unchanged', () => {
        const base = GateContractSchema.parse(validContract())
        expect(prTitle(undefined, 'Export PDF', linearRef('com-7'))).toBe('feat: Export PDF (COM-7)')
        expect(prTitle({...base, prTitle: 'feat(#<issue>): <title>'}, 'Export PDF', linearRef('COM-7'))).toBe(
            'feat(#COM-7): Export PDF'
        )
    })

    it('e2eSuite: Playwright under e2e/ by default; the contracted command and dir otherwise', () => {
        const base = GateContractSchema.parse(validContract())
        expect(e2eSuite(undefined)).toEqual({
            argv: ['pnpm', 'exec', 'playwright', 'test', '--reporter=json'],
            dir: 'e2e',
        })
        expect(e2eSuite({...base, e2e: {command: 'pnpm run e2e', dir: 'tests/e2e'}})).toEqual({
            argv: ['pnpm', 'run', 'e2e'],
            dir: 'tests/e2e',
        })
    })
})
