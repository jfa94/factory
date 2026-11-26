/**
 * Render the managed quality-gate.yml from the target repo's resolved gate
 * contract (Decision 53) — ONE source of truth for the local GateRunner and CI.
 * Pure, deterministic text render over the shipped template: the `# factory:setup`
 * / `# factory:gates` / `# factory:mutation-setup` markers become per-stack steps,
 * and the `# factory:mutation-begin/end` region collapses to a vacuous-green
 * "Mutation Testing" aggregator when mutation is waived (the required-check
 * context stays universal across factory repos). The job-level `# factory:gate-env`
 * markers are left for `injectGateEnvIntoWorkflow`.
 *
 * npm-stack only (covers both npm and pnpm package managers). deno/custom throw
 * loud — scaffold skips the CI net for them with a per-stack reason.
 */
import {mutationRoots} from '../verifier/deterministic/gate-contract.js'
import type {GateContract, GateContractEntry, SetupStep} from '../verifier/deterministic/gate-contract.js'
import type {GateId} from '../verifier/deterministic/gate-id.js'
import type {NodeRuntime} from './node-runtime.js'

/**
 * The GATE_IDS partition between the two enforcers, pinned so the two lists can
 * never silently drift (the render-parity + partition cross-check test asserts
 * `[...CI_RENDERED_GATES, ...LOCAL_ONLY_GATES]` === GATE_IDS). Adding a gate id
 * forces a classification here or the test fails — that is the whole point.
 *
 * `mutation` renders via its own begin/end region, not `gatesBlock`; the other
 * three run as plain `- run:` steps in the quality job.
 */
export const CI_RENDERED_GATES: readonly GateId[] = ['type', 'lint', 'test', 'build', 'mutation'] as const

/**
 * Gates the local GateRunner enforces but CI does NOT render:
 *   - tdd:      needs the pre-squash task branch (commit ordering) — CI only ever
 *               sees the squashed merge, so the check can't run there.
 *   - coverage: per-tree-SHA local store keyed off the task worktree — no CI analogue.
 *   - sast:     deliberately local for now (a plain command gate, so a future CI
 *               step is possible — a classification choice, not a hard constraint).
 */
export const LOCAL_ONLY_GATES: readonly GateId[] = ['coverage', 'sast'] as const

/**
 * The builtin CI command for each non-mutation rendered gate (override wins via
 * `gateCommand`). Keyed only by the gates in CI_RENDERED_GATES minus mutation — a
 * lookup miss on any other id is an unclassified-gate bug the caller throws on.
 */
function ciBuiltins(run: string, pm: 'pnpm' | 'npm'): Partial<Record<GateId, string>> {
    return {
        type: `${run} tsc --noEmit`,
        lint: `${run} eslint . --max-warnings 0`,
        test: `${run} vitest run`,
        build: `${pm} run build`,
    }
}

export interface RenderQualityGateOpts {
    /** Integration branch; also controls the manual full-mutation checkout. */
    readonly baseBranch: string
    /** The contract's `branches`: more PR targets for the quality gate only (e.g. a release branch). */
    readonly extraBranches?: readonly string[]
    /** The repo's resolved gate contract (`.factory/gates.json`). */
    readonly contract: GateContract
    /** Lockfile-detected package manager (pnpm-lock.yaml → pnpm, else npm). */
    readonly packageManager: 'pnpm' | 'npm'
    /** Whether git tracks the lockfile (npm without one → `npm install`, no cache; no audit step). */
    readonly hasLockfile: boolean
    /** The target package.json `scripts` map — read ONLY for the optional deps:validate step, never for gate commands. */
    readonly scripts: Readonly<Record<string, string>>
    /** Whether `next` is a dependency (adds the typegen step). */
    readonly hasNextDep: boolean
    /** Committed target-repo Node runtime source consumed directly by setup-node. */
    readonly nodeRuntime: NodeRuntime
}

/** Pinned action refs shared by the generated setup blocks (keep in sync with the template). */
const SETUP_NODE = 'actions/setup-node@48b55a011bda9f5d6aeb4c2d9c7362e8dae4041e # v6.4.0'
const PNPM_SETUP = 'pnpm/action-setup@0e279bb959325dab635dd2c09392533439d90093 # v6.0.8'

/** setup-node `with:` block shared by the quality and mutation jobs. */
function nodeSetupInputs(runtime: NodeRuntime, cache?: 'pnpm' | 'npm'): readonly string[] {
    return [
        '  with:',
        `      node-version-file: '${runtime.versionFile}'`,
        ...(cache === undefined ? [] : [`      cache: ${cache}`]),
    ]
}

/** Replace the single line whose trimmed content is `marker` with `block` lines at the marker's indent. */
function replaceMarker(lines: string[], marker: string, block: readonly string[]): string[] {
    const idx = lines.findIndex((l) => l.trim() === marker)
    if (idx === -1) {
        throw new Error(`renderQualityGate: template is missing the '${marker}' marker`)
    }
    const indentMatch = /^[ \t]*/.exec(lines[idx] ?? '')
    const indent = indentMatch ? indentMatch[0] : ''
    return [...lines.slice(0, idx), ...block.map((b) => (b === '' ? '' : indent + b)), ...lines.slice(idx + 1)]
}

/**
 * The command a contracted COMMAND gate runs in CI: override > GateRunner built-in —
 * exactly the two tiers the local GateRunner resolves, so CI and the local gate run
 * the SAME command. There is deliberately NO package.json-script tier: the local
 * gate never consults scripts, so rendering them here was the one channel where CI
 * could diverge (a repo's `test` script running something the merge gate never ran).
 * The sanctioned custom-command path is the `.factory/gates.json` override
 * (Decision 46), honored by both consumers. `builtin` arrives package-manager-ready
 * (build's built-in IS `npm run build`/`pnpm run build` — the local DefaultBuildTool
 * runs the script by name).
 */
function gateCommand(entry: GateContractEntry, builtin: string): string {
    if (entry.contracted && entry.command !== undefined) {
        return entry.command
    }
    return builtin
}

/** One `- run:` step (or the uncontracted audit comment) for a quality-job gate. */
function gateStep(id: GateId, opts: RenderQualityGateOpts, builtin: string): readonly string[] {
    const entry = opts.contract.gates[id]
    if (!entry.contracted) {
        return [`# ${id} gate uncontracted: ${entry.reason}`]
    }
    return [`- run: ${gateCommand(entry, builtin)}`]
}

/** The checkout-adjacent package-manager setup steps for the quality job. */
function setupBlock(opts: RenderQualityGateOpts): readonly string[] {
    const extra = contractSetupSteps(opts.contract.setup_steps ?? [])
    if (opts.packageManager === 'pnpm') {
        return [
            `- uses: ${PNPM_SETUP}`,
            `- uses: ${SETUP_NODE}`,
            ...nodeSetupInputs(opts.nodeRuntime, 'pnpm'),
            '- run: pnpm install --frozen-lockfile',
            ...extra,
        ]
    }
    if (opts.hasLockfile) {
        return [`- uses: ${SETUP_NODE}`, ...nodeSetupInputs(opts.nodeRuntime, 'npm'), '- run: npm ci', ...extra]
    }
    return [
        `- uses: ${SETUP_NODE}`,
        ...nodeSetupInputs(opts.nodeRuntime),
        '- run: npm install --no-audit --no-fund',
        ...extra,
    ]
}

/**
 * Render the contract's `setup_steps` (Decision 73) as workflow steps. `cond`
 * (the mutation shard's slice guard) is threaded onto each step in the mutation
 * job so a custom env boot is skipped exactly like the package setup when the
 * shard has no mutants.
 */
function contractSetupSteps(steps: readonly SetupStep[], cond?: string): readonly string[] {
    const lines: string[] = []
    for (const step of steps) {
        if (step.uses !== undefined) {
            lines.push(...(step.name === undefined ? [] : [`- name: ${JSON.stringify(step.name)}`]))
            lines.push(
                step.name === undefined
                    ? `- uses: ${JSON.stringify(step.uses)}`
                    : `  uses: ${JSON.stringify(step.uses)}`
            )
            if (cond !== undefined) {
                lines.push(`  ${cond}`)
            }
            if (step.with !== undefined) {
                lines.push(
                    '  with:',
                    ...Object.entries(step.with).map(([k, v]) => `      ${JSON.stringify(k)}: ${JSON.stringify(v)}`)
                )
            }
        } else {
            const head = step.name === undefined ? undefined : `- name: ${JSON.stringify(step.name)}`
            if (head !== undefined) {
                lines.push(
                    head,
                    ...(cond === undefined ? [] : [`  ${cond}`]),
                    `  run: ${JSON.stringify(step.run ?? '')}`
                )
            } else if (cond !== undefined) {
                lines.push(`- ${cond}`, `  run: ${JSON.stringify(step.run ?? '')}`)
            } else {
                lines.push(`- run: ${JSON.stringify(step.run ?? '')}`)
            }
        }
    }
    return lines
}

/** The gate steps for the quality job: typegen?, type, lint, test, build, deps:validate?, audit?. */
function gatesBlock(opts: RenderQualityGateOpts): readonly string[] {
    const pm = opts.packageManager
    const lines: string[] = []
    if (opts.hasNextDep) {
        lines.push(
            '- name: Generate Next.js type declarations',
            `  run: ${pm === 'pnpm' ? 'pnpm next typegen' : 'npx next typegen'}`
        )
    }
    const run = pm === 'pnpm' ? 'pnpm exec' : 'npx'
    const builtins = ciBuiltins(run, pm)
    // Iterate the pinned CI partition (skip mutation — its own region renders it) so a
    // gate added to CI_RENDERED_GATES actually emits a step, and the cross-check test
    // that compares rendered gates to the partition stays honest.
    for (const id of CI_RENDERED_GATES) {
        if (id === 'mutation') {
            continue
        }
        const builtin = builtins[id]
        if (builtin === undefined) {
            throw new Error(`renderQualityGate: no builtin CI command for rendered gate '${id}'`)
        }
        lines.push(...gateStep(id, opts, builtin))
    }
    if (opts.scripts['deps:validate'] !== undefined) {
        lines.push(`- run: ${pm === 'pnpm' ? 'pnpm deps:validate' : 'npm run deps:validate'}`)
    }
    // Without a committed lockfile an audit would grade whatever CI happened to resolve.
    const audit = opts.hasLockfile ? opts.contract.auditCommand : null
    if (audit === undefined) {
        lines.push(
            `- name: ${pm} audit (production dependencies, high severity)`,
            pm === 'pnpm'
                ? '  run: pnpm audit --prod --audit-level=high'
                : '  run: npm audit --omit=dev --audit-level=high'
        )
    } else if (audit !== null) {
        lines.push('- name: Audit (auditCommand in .factory/gates.json)', `  run: ${JSON.stringify(audit)}`)
    }
    return lines
}

/** The conditioned package-manager setup steps for the mutation shard job. */
function mutationSetupBlock(opts: RenderQualityGateOpts): readonly string[] {
    const cond = "if: steps.slice.outputs.slice != ''"
    const extra = contractSetupSteps(opts.contract.setup_steps ?? [], cond)
    if (opts.packageManager === 'pnpm') {
        return [
            `- uses: ${PNPM_SETUP}`,
            `  ${cond}`,
            `- uses: ${SETUP_NODE}`,
            `  ${cond}`,
            ...nodeSetupInputs(opts.nodeRuntime, 'pnpm'),
            `- ${cond}`,
            '  run: pnpm install --frozen-lockfile',
            ...extra,
        ]
    }
    if (opts.hasLockfile) {
        return [
            `- uses: ${SETUP_NODE}`,
            `  ${cond}`,
            ...nodeSetupInputs(opts.nodeRuntime, 'npm'),
            `- ${cond}`,
            '  run: npm ci',
            ...extra,
        ]
    }
    return [
        `- uses: ${SETUP_NODE}`,
        `  ${cond}`,
        ...nodeSetupInputs(opts.nodeRuntime),
        `- ${cond}`,
        '  run: npm install --no-audit --no-fund',
        ...extra,
    ]
}

/** The vacuous-green aggregator that replaces the mutation region when the gate is waived. */
function waivedMutationBlock(reason: string): readonly string[] {
    // Shell-quote the reason, then YAML-quote the whole command: a bare `: ` breaks the mapping.
    const command = `echo 'Mutation testing waived (gate contract): ${reason.replace(/'/g, "'\\''")}'`
    return [
        `# Mutation testing is waived in this repo's gate contract: ${reason}.`,
        '# The aggregator job is kept so the required status check "Mutation Testing"',
        '# stays a universal context across factory repos; it reports green without',
        '# running any mutants.',
        'mutation-testing:',
        '  name: Mutation Testing',
        '  runs-on: ubuntu-latest',
        '  timeout-minutes: 5',
        '  steps:',
        `    - run: ${JSON.stringify(command)}`,
    ]
}

/**
 * Replace the helper's roots placeholder with shell-quoted contracted roots.
 * Gate-contract root validation restricts these to plain relative directories;
 * quoting still keeps the generated command robust and reviewable.
 */
const MUTATION_ROOTS_PLACEHOLDER = '__MUTATION_ROOTS__'

function rootsArgs(roots: readonly string[]): string {
    return roots.map((r) => `'${r}'`).join(' ')
}

function applyMutationRoots(lines: string[], contract: GateContract): string[] {
    if (!lines.some((line) => line.includes(MUTATION_ROOTS_PLACEHOLDER))) {
        throw new Error(`renderQualityGate: template is missing the '${MUTATION_ROOTS_PLACEHOLDER}' placeholder`)
    }
    const args = rootsArgs(mutationRoots(contract))
    return lines.map((line) => line.replace(MUTATION_ROOTS_PLACEHOLDER, args))
}

/** Collapse the `# factory:mutation-begin` … `# factory:mutation-end` region. */
function renderMutationRegion(lines: string[], opts: RenderQualityGateOpts): string[] {
    const begin = lines.findIndex((l) => l.trim() === '# factory:mutation-begin')
    const end = lines.findIndex((l) => l.trim() === '# factory:mutation-end')
    if (begin === -1 || end === -1 || end < begin) {
        throw new Error("renderQualityGate: template is missing the '# factory:mutation-begin/end' region")
    }
    const mutation = opts.contract.gates.mutation
    if (!mutation.contracted) {
        const indentMatch = /^[ \t]*/.exec(lines[begin] ?? '')
        const indent = indentMatch ? indentMatch[0] : ''
        const block = waivedMutationBlock(mutation.reason).map((b) => (b === '' ? '' : indent + b))
        return [...lines.slice(0, begin), ...block, ...lines.slice(end + 1)]
    }
    // Contracted: keep the region, drop the marker lines, fill the shard setup.
    let kept = [...lines.slice(0, begin), ...lines.slice(begin + 1, end), ...lines.slice(end + 1)]
    kept = replaceMarker(kept, '# factory:mutation-setup', mutationSetupBlock(opts))
    kept = applyMutationRoots(kept, opts.contract)
    if (opts.packageManager === 'npm') {
        kept = npmify(kept)
    }
    return kept
}

/**
 * Render the manually dispatched full-surface mutation workflow. Returns null
 * when the contract waives mutation, so scaffold writes no full workflow.
 */
export function renderMutationNightly(template: string, opts: RenderQualityGateOpts): string | null {
    if (opts.contract.stack !== 'npm') {
        throw new Error(
            `renderMutationNightly: stack '${opts.contract.stack}' is not supported — the CI quality gate ` +
                'renders for npm-stack repos only (deno/custom repos rely on the local GateRunner)'
        )
    }
    if (!opts.contract.gates.mutation.contracted) {
        return null
    }
    let lines = renderBranches(template, [opts.baseBranch]).split('\n')
    lines = replaceMarker(lines, '# factory:mutation-setup', mutationSetupBlock(opts))
    lines = applyMutationRoots(lines, opts.contract)
    if (opts.packageManager === 'npm') {
        lines = npmify(lines)
    }
    return lines.join('\n')
}

/** npm repos: `npx stryker`, and no pnpm-only sandbox setting. */
function npmify(lines: string[]): string[] {
    return lines
        .filter((l) => !l.includes('pnpm_config_verify_deps_before_run'))
        .map((l) => l.replace('pnpm exec stryker run', 'npx stryker run'))
}

/**
 * Render the quality-gate workflow template for one repo. Throws loud for a
 * non-npm contract stack — the caller (scaffold) skips the CI net for those
 * with a per-stack reason instead of writing a broken workflow.
 */
export function renderQualityGate(template: string, opts: RenderQualityGateOpts): string {
    if (opts.contract.stack !== 'npm') {
        throw new Error(
            `renderQualityGate: stack '${opts.contract.stack}' is not supported — the CI quality gate ` +
                'renders for npm-stack repos only (deno/custom repos rely on the local GateRunner)'
        )
    }
    const branches = [...new Set([opts.baseBranch, ...(opts.extraBranches ?? [])])]
    let lines = renderBranches(template, branches).split('\n')
    lines = replaceMarker(lines, '# factory:setup', setupBlock(opts))
    lines = replaceMarker(lines, '# factory:gates', gatesBlock(opts))
    lines = renderMutationRegion(lines, opts)
    return lines.join('\n')
}

const BASE_BRANCH_PLACEHOLDER = '__FACTORY_BASE_BRANCH__'

function renderBranches(template: string, branches: readonly string[]): string {
    return template.replaceAll(BASE_BRANCH_PLACEHOLDER, branches.map((b) => JSON.stringify(b)).join(', '))
}
