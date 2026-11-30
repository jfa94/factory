/**
 * `factory scaffold` — prepare a target repo to be run by the factory.
 *
 *   factory scaffold [--repo <owner/name>] [--provision]
 *
 * `--repo` is OPTIONAL (Prompt G / F-repo): auto-derived from the `origin` remote
 * when omitted (the CLI is always cwd-rooted in the target repo).
 *
 * Idempotently copies the per-repo COMMITTED artifacts the new design consumes —
 * the CI net (`.github/workflows/quality-gate.yml`) and the gate configs
 * (`.stryker.config.json` mutation, `.dependency-cruiser.cjs` arch, `eslint.config.mjs`
 * lint baseline) the GateRunner runs in the target worktree — plus a `.gitignore`
 * guard, then PROBES branch protection on `develop` (the integration base):
 * refuse-to-run when it is missing, unless `--provision` is opted in to
 * write it. Per-run staging branches (`staging-<run-id>`) are minted at `run create`
 * — scaffold no longer creates or protects a shared `staging` branch.
 *
 * Run/spec STATE is never written here (it lives outside the repo under the data
 * dir). The bash-era progress files + init.sh are dropped — the new code does not
 * read them.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- fs on internal derived paths (run/spec/state/repo/data dirs), never external input; runtime write-danger is covered by the TCB write-deny hook */
import {readFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {homedir} from 'node:os'
import {dirname, join, relative} from 'node:path'
import {fileURLToPath} from 'node:url'

import {EXIT, type ExitCode} from '../../shared/exit-codes.js'
import {provisionStableProtection} from '../../git/protection.js'
import {diskWriter, describePlan, RecordingWriter, type ScaffoldWriter} from './scaffold-writer.js'
import {parseArgs, optionalString} from '../args.js'
import {emitJson, emitHelp, emitLine} from '../io.js'
import {createLogger, nonNull} from '../../shared/index.js'
import {STRYKER_CONFIG_BASENAMES} from '../../shared/gate-config-names.js'
import {detectPackageManager} from '../../shared/package-manager.js'
import {exec} from '../../shared/exec.js'
import {
    DefaultGitClient,
    DefaultGhClient,
    probeProtection,
    requireProtectionOrRefuse,
    warnAdminBypass,
    effectiveProfiles,
    resolveRepo,
    splitRepoSlug,
    type GitClient,
    type GhClient,
} from '../../git/index.js'
import {loadConfig, resolveDataDir, type Config} from '../../config/index.js'
import {resolveBaseBranch} from '../../git/base-branch.js'
import {
    injectGateEnvIntoWorkflow,
    renderQualityGate,
    renderMutationNightly,
    resolveNodeRuntimeDeclarations,
    NODE_VERSION_FILE,
    NVMRC_FILE,
    type NodeRuntime,
    type NodeRuntimeDeclarations,
} from '../../ci/index.js'
import {FeatureStore} from '../../feature/store.js'
import {terminal} from '../../feature/schema.js'
import {ensureTargetSettings, buildTargetDataDirRules, type TargetDataDirRules} from './target-settings.js'
import {ensureGateContract, preflightGateContract, recommendFastCheck, type ContractSeed} from './scaffold-gates.js'
import {loadScaffoldLock, renderScaffoldLock, sha256Hex, SCAFFOLD_LOCK_REL, type ScaffoldLock} from './scaffold-lock.js'
import {GATE_CONTRACT_REL, mutationRoots, requiredCheckExtras} from '../../verifier/deterministic/gate-contract.js'
import type {GateContract, GateContractStack} from '../../verifier/deterministic/gate-contract.js'
import {UsageError} from '../../shared/usage-error.js'
import {withUsageGuard, type Subcommand} from '../registry-types.js'

const log = createLogger('scaffold')

const HELP = `factory scaffold — prepare a repo for Factory v2

Usage:
  factory scaffold [--repo <owner/name>] [--provision] [--waive mutation|coverage] [--force-managed] [--dry-run]

Writes the committed gate contract and CI workflows for the base branch: git.baseBranch,
else develop when origin has it, else origin's default branch. Requires stable strict branch protection with the configured required
checks. --provision creates or strengthens protection; it never downgrades it.
Runs do not change protection. One PRD produces one feature branch and one PR.

Options:
  --repo <owner/name>   Defaults to origin; a mismatch refuses.
  --provision          Create or strengthen strict protection (external write).
  --waive mutation     Explicitly waive mutation in a new gate contract.
  --waive coverage     Explicitly waive coverage in a new gate contract.
  --force-managed      Re-adopt customized managed files. Never deletes a
                       customized stale workflow.
  --dry-run            Write nothing and change no protection; print each file
                       scaffold would create, update or remove, with diffs.

Commit .factory/gates.json, .factory/scaffold.lock and generated workflows before
creating a run. Existing valid contracts and customized seed configs are preserved.
Pristine managed files update automatically; customized managed files refuse before
writes unless --force-managed is supplied. Playwright seeds require a declared
@playwright/test dependency; scaffold does not install it.
Build environment comes from the contract's env.`
/**
 * The `.gitignore` lines scaffold guarantees. Two invariants drive the list:
 *
 *   - The TRACKED/IGNORED split inside `.claude/` is made EXPLICIT — each ignored
 *     `.claude/` child (per-machine local state) is enumerated individually so the
 *     guarantee never relies on a wildcard, a global `core.excludesfile`, or Claude
 *     Code's own gitignore management. Crucially `.claude/` is NOT ignored wholesale
 *     and `.claude/settings.json` is NOT listed, so the factory-emitted
 *     `.claude/settings.json` stays TRACKED while `.claude/settings.local.json`
 *     (per-machine overrides) is IGNORED.
 *   - Factory + worktree state (`.claude-plugin-data/`, `*.worktree`) must never be
 *     committed.
 */
const GITIGNORE_ENTRIES = [
    '# Claude Code local state (factory scaffold guarantee)',
    '.claude/worktrees/',
    '.claude/plugins/',
    '.claude/file-history/',
    '.claude/backups/',
    '.claude/debug/',
    '.claude/todos/',
    '.claude/plans/',
    '.claude/memory/',
    '.claude/statsig/',
    '.claude/cache/',
    '.claude/paste-cache/',
    '.claude/projects/',
    '.claude/shell-snapshots/',
    '.claude/tasks/',
    '.claude/telemetry/',
    '.claude/workflows/',
    '.claude/history.jsonl',
    '.claude/CLAUDE.local.md',
    '.claude/settings.local.json',
    '# factory plugin state',
    '.claude-plugin-data/',
    '*.worktree',
    '# factory gate output',
    'coverage/',
    'reports/mutation/',
]

/** Injectable inputs to the scaffold CORE (the `run(argv)` wrapper wires real ones). */
export interface ScaffoldOptions {
    /** The repo working tree to scaffold (defaults to cwd in the CLI wrapper). */
    readonly targetRoot: string
    /** The plugin `templates/` dir (resolved from the bundle location by default). */
    readonly templatesDir: string
    readonly owner: string
    readonly repo: string
    readonly config: Config
    /** The resolved base branch (decision 8); the CLI wrapper resolves it, config keeps the raw value. */
    readonly baseBranch: string
    readonly ghClient: GhClient
    /**
     * The baked, CLI-resolved data-dir permission rules for the target repo's
     * `.claude/settings.json` (from {@link buildTargetDataDirRules}). Injected at
     * the command boundary — `run(argv)` resolves the canonical data dir via
     * `resolveDataDir()` (which corrects the foreign-plugin env-var leak) so the
     * emitted rules never carry the broken `${CLAUDE_PLUGIN_DATA}` placeholder.
     */
    readonly dataDirRules: TargetDataDirRules
    /** `$HOME`: the user's settings are read for a statusline to chain. */
    readonly home: string
    /** --provision: write protection when missing instead of refusing. */
    readonly provision: boolean
    /**
     * Answers "does ANY non-terminal run exist for this repo?" (D74). Guards the
     * run-scoped `--provision` PUT: writing the baseline while a run is active
     * would downgrade the escalated strict profile mid-run. The CLI wrapper wires
     * {@link hasActiveFeatureRun}; omitted (tests without run state) → treated as no
     * active run.
     */
    readonly hasActiveRun?: () => Promise<boolean>
    /** --waive mutation: record the mutation gate as waived instead of refusing. */
    readonly waiveMutation?: boolean
    /** --waive coverage: record the coverage gate as waived instead of refusing. */
    readonly waiveCoverage?: boolean
    /** --force-managed: re-adopt conflicted managed files (overwrite + re-record hashes). */
    readonly forceManaged?: boolean
    /** Every write and delete goes through this; a {@link RecordingWriter} makes the run a dry run. */
    readonly writer?: ScaffoldWriter
    /** The running plugin's version, stamped into the scaffold lock. */
    readonly pluginVersion?: string
}

/** Machine-readable scaffold report (emitted as JSON). */
export interface ScaffoldReport {
    readonly repo: string
    readonly files_created: string[]
    readonly files_present: string[]
    /**
     * Template files AUTO-OVERWRITTEN on this run because they were outdated:
     * plugin-MANAGED files (the CI net) that drifted from the shipped template,
     * plus PRISTINE seeds (bytes still matching their `.factory/scaffold.lock`
     * hash) whose shipped template moved. Git is the safety net (the change
     * shows in `git diff`); customized seeds are never touched.
     */
    readonly files_updated: string[]
    /**
     * Managed files DELETED this run (5c): currently only a stale
     * `.github/workflows/mutation-nightly.yml` whose bytes provably match the
     * scaffold lock while the contract records mutation as uncontracted. Always
     * present (empty when nothing was removed).
     */
    readonly files_removed: string[]
    readonly protection: {
        readonly enabled: boolean
        readonly strict_up_to_date: boolean
        readonly required_status_checks: string[]
        readonly provisioned: boolean
        /** Dry run only: why a real run without --provision would refuse. */
        readonly refusal?: string
    }
    /**
     * E1 (F-perm): the gitignored `.claude/settings.local.json` emit/merge — whether
     * it was freshly created and whether its merge altered it. Stops the per-call
     * permission prompts for interactive `/factory:run` in this repo.
     */
    readonly settings: {
        readonly local: {readonly created: boolean; readonly changed: boolean}
    }
    /** Detected stack driving the gate-contract resolution (S7, Decision 46). */
    readonly stack: GateContractStack
    /** Whether `.factory/gates.json` was freshly resolved+written or already present. */
    readonly gates_contract: 'created' | 'present'
}

/**
 * Resolve the plugin `templates/` directory from this module's runtime location.
 * The build inlines this module into `dist/factory.js` (repo root → `templates/`);
 * in dev it runs from `src/cli/subcommands/` (four up → `templates/`). Walk up
 * until a dir with the CI template is found.
 */
export function resolveTemplatesDir(): string {
    let dir = dirname(fileURLToPath(import.meta.url))
    for (let i = 0; i < 6; i++) {
        const candidate = join(dir, 'templates')
        if (existsSync(join(candidate, '.github', 'workflows', 'quality-gate.yml'))) {
            return candidate
        }
        const parent = dirname(dir)
        if (parent === dir) {
            break
        }
        dir = parent
    }
    throw new Error('scaffold: could not locate the plugin templates/ directory')
}

/**
 * Per-file scaffold policy (the user's "plugin-managed vs user-owned" split):
 *
 *   - `managed` — the plugin is the SOLE author (the CI net + its helper script).
 *     Auto-updated on template drift ONLY when provably safe (S10): the on-disk
 *     bytes match the lock's recorded managed hash (pristine) or the new render.
 *     A customized managed file is a files_conflict refusal — zero writes —
 *     unless `--force-managed` explicitly re-adopts it.
 *   - `seed` — write-once (Decision 25): copied when ABSENT, never touched once
 *     present. Delete the file and re-scaffold to take a newer baseline.
 */
type TemplatePolicy = 'managed' | 'seed'

interface TemplateEntry {
    /** Path relative to BOTH `templatesDir` and `targetRoot` (forward-slashed). */
    readonly rel: string
    readonly policy: TemplatePolicy
    /** Only scaffold this file when the target is a Node package (has package.json). */
    readonly nodeOnly?: boolean
    /** Only seed this file when the target declares this package; scaffold never installs it. */
    readonly requires?: string
}

/**
 * The committed per-repo artifacts the factory consumes. The CI workflow and its
 * cost-aware shard helper are MANAGED (plugin-authored, auto-updated); the gate
 * configs are SEED (a starting point the project then owns + tunes).
 */
/** The managed CI workflow — also the render/injection target (the only transformed file). */
const QUALITY_GATE_REL = '.github/workflows/quality-gate.yml'

/** The manual full-surface workflow — rendered only when mutation is contracted. */
const MUTATION_NIGHTLY_REL = '.github/workflows/mutation-nightly.yml'

/** The stryker seed — deferred to pass 2a: its `mutate` globs render from the contract's roots. */
const STRYKER_SEED_REL = '.stryker.config.json'

/** The managed CI net: rendered from the gate contract in pass 2 (npm stack only). */
const CI_NET_RELS: readonly string[] = [
    QUALITY_GATE_REL,
    '.github/scripts/shard-mutation-scope.mjs',
    MUTATION_NIGHTLY_REL,
]

/** Shipped as a managed file until rc.16; nothing ran it in target repos. */
const RETIRED_SHARD_TEST_REL = '.github/scripts/shard-mutation-scope.node-test.mjs'

const TEMPLATE_MANIFEST: readonly TemplateEntry[] = [
    {rel: QUALITY_GATE_REL, policy: 'managed'},
    {rel: '.github/scripts/shard-mutation-scope.mjs', policy: 'managed'},
    {rel: MUTATION_NIGHTLY_REL, policy: 'managed'},
    {rel: STRYKER_SEED_REL, policy: 'seed', nodeOnly: true},
    {rel: '.dependency-cruiser.cjs', policy: 'seed', nodeOnly: true},
    {rel: 'eslint.config.mjs', policy: 'seed', nodeOnly: true, requires: 'typescript-eslint'},
    // e2e (Decision 39): the config's webServer.command is a TODO the project fills in.
    // testDir here matches the contract's default e2e dir ("e2e").
    {rel: 'playwright.config.ts', policy: 'seed', nodeOnly: true, requires: '@playwright/test'},
    {rel: 'e2e/example.spec.ts', policy: 'seed', nodeOnly: true, requires: '@playwright/test'},
]

/** Mutable file buckets a scaffold run accumulates, surfaced in the report. */
interface FileLists {
    readonly created: string[]
    readonly present: string[]
    readonly updated: string[]
    readonly removed: string[]
}

/** Mutable scaffold-lock state threaded through the managed passes (see scaffold-lock.ts). */
interface LockState {
    readonly managed: Record<string, string>
    dirty: boolean
}

/** What every template application needs; one per scaffold run. */
interface ApplyContext {
    readonly templatesDir: string
    readonly targetRoot: string
    readonly lists: FileLists
    readonly lock: LockState
    readonly writer: ScaffoldWriter
}

/**
 * Apply one {@link TemplateEntry}, landing it in exactly one bucket:
 *   - absent           → write the rendered template (`created`; managed files
 *                        record their hash into the scaffold lock)
 *   - present + seed    → write-once (Decision 25): project-owned, never touched
 *   - present + managed → refresh on drift vs the rendered template (`updated`),
 *                        else `present`
 *
 * `transform` renders the template text before write/compare. Because drift is
 * measured against the RENDERED template, a managed file stays byte-identical
 * across re-runs.
 */
async function applyTemplate(
    entry: TemplateEntry,
    ctx: ApplyContext,
    transform?: (text: string) => string
): Promise<void> {
    const segs = entry.rel.split('/')
    const src = join(ctx.templatesDir, ...segs)
    const dest = join(ctx.targetRoot, ...segs)
    if (!existsSync(src)) {
        log.warn(`template missing, skipping: ${src}`)
        return
    }
    const render = async (): Promise<string> => {
        const text = await readFile(src, 'utf8')
        return transform ? transform(text) : text
    }
    if (!existsSync(dest)) {
        const rendered = await render()
        await ctx.writer.write(dest, rendered)
        if (entry.policy === 'managed') {
            ctx.lock.managed[entry.rel] = sha256Hex(rendered)
            ctx.lock.dirty = true
        }
        ctx.lists.created.push(entry.rel)
        return
    }
    if (entry.policy === 'seed') {
        ctx.lists.present.push(entry.rel)
        return
    }
    // MANAGED: the S10 preflight has ALREADY proven this overwrite safe (pristine
    // per the lock, byte-equal to a render, or --force-managed) before any write.
    const [rendered, destText] = await Promise.all([render(), readFile(dest, 'utf8')])
    const renderedHash = sha256Hex(rendered)
    if (ctx.lock.managed[entry.rel] !== renderedHash) {
        ctx.lock.managed[entry.rel] = renderedHash
        ctx.lock.dirty = true
    }
    if (rendered === destText) {
        ctx.lists.present.push(entry.rel)
        return
    }
    await ctx.writer.write(dest, rendered)
    ctx.lists.updated.push(entry.rel)
}

/** The repo facts (beyond the contract) the workflow render needs (Decision 53). */
interface WorkflowFacts {
    readonly packageManager: 'pnpm' | 'npm'
    readonly hasLockfile: boolean
    readonly scripts: Readonly<Record<string, string>>
    readonly hasNextDep: boolean
    readonly nodeRuntime: NodeRuntime
}

/** Whether git tracks `rel` in `targetRoot`; CI sees only tracked files. */
async function gitTracks(targetRoot: string, rel: string): Promise<boolean> {
    const res = await exec('git', ['ls-files', '--', rel], {cwd: targetRoot})
    if (res.code !== 0) {
        throw new Error(`scaffold: git ls-files ${rel} failed: ${res.stderr.trim()}`)
    }
    return res.stdout.trim() !== ''
}

/** Lockfile-detect the package manager + read the scripts/next facts from package.json. */
async function readWorkflowFacts(targetRoot: string): Promise<WorkflowFacts> {
    const pnpm = detectPackageManager(targetRoot) === 'pnpm'
    const raw = await readFile(join(targetRoot, 'package.json'), 'utf8')
    let pkg: {
        scripts?: Record<string, string>
        dependencies?: Record<string, string>
        devDependencies?: Record<string, string>
        engines?: unknown
        volta?: unknown
        devEngines?: unknown
    }
    try {
        pkg = JSON.parse(raw) as typeof pkg
    } catch (err) {
        throw new Error(`scaffold: package.json is not valid JSON: ${(err as Error).message}`)
    }
    const declarations: {
        nodeVersion?: string
        nvmrc?: string
        enginesNode?: unknown
        packageJsonRuntimeShadows?: string[]
    } = {}
    if (existsSync(join(targetRoot, NODE_VERSION_FILE))) {
        declarations.nodeVersion = await readFile(join(targetRoot, NODE_VERSION_FILE), 'utf8')
    }
    if (existsSync(join(targetRoot, NVMRC_FILE))) {
        declarations.nvmrc = await readFile(join(targetRoot, NVMRC_FILE), 'utf8')
    }
    if (typeof pkg.engines === 'object' && pkg.engines !== null && Object.hasOwn(pkg.engines, 'node')) {
        declarations.enginesNode = (pkg.engines as {node?: unknown}).node
    }
    const packageJsonRuntimeShadows: string[] = []
    if (typeof pkg.volta === 'object' && pkg.volta !== null) {
        if (Object.hasOwn(pkg.volta, 'node')) {
            packageJsonRuntimeShadows.push('volta.node')
        }
        if (Object.hasOwn(pkg.volta, 'extends')) {
            packageJsonRuntimeShadows.push('volta.extends')
        }
    }
    if (typeof pkg.devEngines === 'object' && pkg.devEngines !== null && Object.hasOwn(pkg.devEngines, 'runtime')) {
        packageJsonRuntimeShadows.push('devEngines.runtime')
    }
    declarations.packageJsonRuntimeShadows = packageJsonRuntimeShadows

    return {
        packageManager: pnpm ? 'pnpm' : 'npm',
        hasLockfile: await gitTracks(targetRoot, pnpm ? 'pnpm-lock.yaml' : 'package-lock.json'),
        scripts: pkg.scripts ?? {},
        hasNextDep: pkg.dependencies?.next !== undefined || pkg.devDependencies?.next !== undefined,
        nodeRuntime: resolveNodeRuntimeDeclarations(declarations satisfies NodeRuntimeDeclarations),
    }
}

/**
 * Append any of `entries` missing from `<root>/<filename>`, creating it if absent. A `#` entry
 * heads the entries after it and is appended only alongside one of them, never on its own.
 */
async function ensureIgnoreFile(
    root: string,
    filename: string,
    entries: readonly string[],
    lists: FileLists,
    writer: ScaffoldWriter
): Promise<void> {
    const path = join(root, filename)
    const rel = relative(root, path)
    if (!existsSync(path)) {
        await writer.write(path, entries.join('\n') + '\n')
        lists.created.push(rel)
        return
    }
    const current = await readFile(path, 'utf8')
    const lines = current.split('\n')
    const missing: string[] = []
    let header: string | undefined
    for (const entry of entries) {
        if (entry.startsWith('#')) {
            header = entry
            continue
        }
        if (lines.includes(entry)) {
            continue
        }
        if (header !== undefined && !lines.includes(header)) {
            missing.push(header)
        }
        header = undefined
        missing.push(entry)
    }
    if (missing.length === 0) {
        lists.present.push(rel)
        return
    }
    const sep = current.endsWith('\n') ? '' : '\n'
    await writer.write(path, current + sep + missing.join('\n') + '\n')
    lists.present.push(rel)
}

/** Append any missing {@link GITIGNORE_ENTRIES} to the target `.gitignore`. */
async function ensureGitignore(root: string, lists: FileLists, writer: ScaffoldWriter): Promise<void> {
    await ensureIgnoreFile(root, '.gitignore', GITIGNORE_ENTRIES, lists, writer)
}

/**
 * `.github/scripts/shard-mutation-scope.mjs` is an esbuild bundle (see
 * `templates/.github/scripts/shard-mutation-scope.mjs` — generated, not
 * hand-formatted); it never matches a target repo's own prettier style.
 * The plugin repo itself `.prettierignore`s the equivalent path for the same
 * reason — scaffold must guarantee the same exclusion in the target so
 * `prettier --check .` stays clean there too.
 */
const PRETTIERIGNORE_ENTRIES = [
    '# factory plugin: generated bundle (esbuild output, not hand-formatted)',
    '.github/scripts/',
    '# factory plugin: rendered by `factory scaffold`, kept byte-identical to its template',
    QUALITY_GATE_REL,
    MUTATION_NIGHTLY_REL,
    '.factory/',
]

/** Append any missing {@link PRETTIERIGNORE_ENTRIES} to the target `.prettierignore`. */
async function ensurePrettierignore(root: string, lists: FileLists, writer: ScaffoldWriter): Promise<void> {
    await ensureIgnoreFile(root, '.prettierignore', PRETTIERIGNORE_ENTRIES, lists, writer)
}

/** The retired install-wide config values (Decision 18) that scaffold seeds into the contract. */
function contractSeed(config: Config): ContractSeed {
    return {
        branches: config.git.qualityGateExtraBranches,
        env: config.quality.gateEnv,
        setupCommand: config.quality.setupCommand,
        securityCommand: config.quality.securityCommand,
        mutationScoreTarget: config.quality.mutationScoreTarget,
    }
}

/** The render transform for a managed CI-net file (shared by preflight + pass 2b). */
function managedTransform(
    rel: string,
    contract: GateContract,
    facts: WorkflowFacts,
    baseBranch: string
): ((text: string) => string) | undefined {
    if (rel === QUALITY_GATE_REL) {
        const extraBranches = contract.branches ?? []
        return (text) =>
            injectGateEnvIntoWorkflow(
                renderQualityGate(text, {contract, ...facts, baseBranch, extraBranches}),
                contract.env ?? {}
            )
    }
    if (rel === MUTATION_NIGHTLY_REL) {
        return (text) =>
            injectGateEnvIntoWorkflow(
                nonNull(renderMutationNightly(text, {contract, ...facts, baseBranch})),
                contract.env ?? {}
            )
    }
    return undefined
}

/**
 * S10 MANAGED-FILE PREFLIGHT — runs before ANY write of the scaffold run, so a
 * conflict aborts with ZERO partial writes (no seeds, no gates.json, no lock, no
 * protection change). Decision table per managed file:
 *
 *   - absent, or bytes ≡ the new render          → safe (create / no-op)
 *   - bytes ≡ the lock's recorded managed hash    → pristine, safe auto-update
 *   - anything else (customized, or a legacy lock
 *     with no managed entry)                      → files_conflict: refuse loud
 *
 * `--force-managed` re-adopts conflicted files: the overwrite proceeds and the
 * new render's hash is recorded, restoring pristine tracking.
 *
 * `contract` is the READ-ONLY preflight contract (5b): resolved with this run's
 * to-be-seeded files projected as present, so it matches the post-seed
 * authoritative resolution and the renders compared here are the renders pass 2b
 * will write.
 *
 * 5c: when mutation is UNCONTRACTED, an existing nightly workflow is stale.
 * Bytes matching the lock's managed hash make it eligible for deletion (the
 * returned hash is re-proven immediately before the delete); anything else is a
 * files_conflict that even `--force-managed` cannot resolve — force authorizes
 * overwriting TOWARD the shipped template, never deleting unproven content. A
 * customized stale nightly is tracked SEPARATELY from other managed conflicts
 * (`--force-managed` re-adopts everything else; the nightly note above is the
 * one thing it can never authorize).
 */
async function preflightManagedFiles(
    opts: ScaffoldOptions,
    lock: LockState,
    contract: GateContract,
    lockInvalid: boolean
): Promise<string | undefined> {
    if (contract.stack !== 'npm') {
        return undefined // no CI net is written for non-npm stacks
    }
    const facts = await readWorkflowFacts(opts.targetRoot)
    const conflicts: string[] = []
    let nightlyConflict = false
    let staleNightlyHash: string | undefined
    for (const entry of TEMPLATE_MANIFEST) {
        if (entry.policy !== 'managed') {
            continue
        }
        const segs = entry.rel.split('/')
        const dest = join(opts.targetRoot, ...segs)
        const src = join(opts.templatesDir, ...segs)
        if (entry.rel === MUTATION_NIGHTLY_REL && !contract.gates.mutation.contracted) {
            if (!existsSync(dest)) {
                continue // nothing rendered, nothing stale
            }
            const destHash = sha256Hex(await readFile(dest, 'utf8'))
            if (destHash === lock.managed[entry.rel]) {
                staleNightlyHash = destHash
            } else {
                nightlyConflict = true
            }
            continue
        }
        if (!existsSync(dest) || !existsSync(src)) {
            continue
        }
        const destText = await readFile(dest, 'utf8')
        const transform = managedTransform(entry.rel, contract, facts, opts.baseBranch)
        const text = await readFile(src, 'utf8')
        const rendered = transform ? transform(text) : text
        if (destText === rendered) {
            continue
        }
        if (sha256Hex(destText) === lock.managed[entry.rel]) {
            continue
        }
        conflicts.push(entry.rel)
    }
    if (conflicts.length === 0 && !nightlyConflict) {
        return staleNightlyHash
    }
    const nightlyNote =
        `Note: ${MUTATION_NIGHTLY_REL} is STALE (mutation is uncontracted) and its bytes don't match ` +
        `the recorded scaffold hash — --force-managed cannot authorize DELETING unproven content; ` +
        `restore it (git checkout) or delete the file yourself.`
    if (opts.forceManaged === true) {
        if (conflicts.length > 0) {
            log.warn(`--force-managed: re-adopting customized managed file(s): ${conflicts.join(', ')}`)
        }
        if (nightlyConflict) {
            log.warn(`--force-managed: ${nightlyNote}`)
        }
        // force never re-adopts the nightly — it stays out of scope for deletion,
        // so staleNightlyHash is never set on this path.
        return undefined
    }
    const allConflicts = nightlyConflict ? [...conflicts, MUTATION_NIGHTLY_REL] : conflicts
    throw new UsageError(
        `files_conflict: managed file(s) differ from both the shipped template and the recorded ` +
            `scaffold hash: ${allConflicts.join(', ')}. Nothing was written (no seeds, gate contract, ` +
            `lock, or protection changes). Managed files are plugin-authored by contract — restore ` +
            `them (git checkout) or pass --force-managed to overwrite them with the plugin template ` +
            `and re-record their hashes.` +
            (nightlyConflict ? ` ${nightlyNote}` : '') +
            (lockInvalid
                ? ` ${SCAFFOLD_LOCK_REL} is unreadable, so every managed file reads as customized; ` +
                  'restore the lock from git or pass --force-managed.'
                : '')
    )
}

/**
 * Delete a pristine managed file (the stale nightly, the retired node test),
 * re-proving pristineness IMMEDIATELY before the unlink: `expectedHash` is what
 * preflight saw — if the file changed in between, fail without deleting.
 */
export async function removeProvenManaged(
    targetRoot: string,
    rel: string,
    expectedHash: string,
    lists: FileLists,
    lock: LockState,
    writer: ScaffoldWriter = diskWriter
): Promise<void> {
    const dest = join(targetRoot, ...rel.split('/'))
    const current = sha256Hex(await readFile(dest, 'utf8'))
    if (current !== expectedHash) {
        throw new Error(`scaffold: ${rel} changed since preflight — not deleting; re-run factory scaffold`)
    }
    await writer.remove(dest)
    Reflect.deleteProperty(lock.managed, rel)
    lock.dirty = true
    lists.removed.push(rel)
}

/**
 * Read-only: the retired node test's hash when it is provably pristine (bytes
 * match the lock's managed hash), else undefined. An edited copy is never deleted.
 */
async function preflightRetiredShardTest(targetRoot: string, lock: LockState): Promise<string | undefined> {
    const dest = join(targetRoot, ...RETIRED_SHARD_TEST_REL.split('/'))
    if (!existsSync(dest)) {
        return undefined
    }
    const hash = sha256Hex(await readFile(dest, 'utf8'))
    return hash === lock.managed[RETIRED_SHARD_TEST_REL] ? hash : undefined
}

/**
 * Refuse package managers the CI net cannot set up, before any write: yarn and
 * bun have no install step, and the pinned pnpm/action-setup needs
 * `packageManager` to pick a pnpm version.
 */
async function refuseUnsupportedPackageManager(targetRoot: string): Promise<void> {
    const has = (f: string): boolean => existsSync(join(targetRoot, f))
    const unsupported = ['yarn.lock', 'bun.lockb', 'bun.lock'].filter(has)
    if (unsupported.length > 0 && !has('pnpm-lock.yaml') && !has('package-lock.json')) {
        throw new UsageError(
            `unsupported package manager: found ${unsupported.join(', ')}; Factory supports npm and pnpm only`
        )
    }
    if (detectPackageManager(targetRoot) !== 'pnpm') {
        return
    }
    const pkg = JSON.parse(await readFile(join(targetRoot, 'package.json'), 'utf8')) as {packageManager?: unknown}
    if (typeof pkg.packageManager !== 'string' || !pkg.packageManager.startsWith('pnpm@')) {
        throw new UsageError(
            'pnpm-lock.yaml found but package.json has no "packageManager": "pnpm@<version>" field; ' +
                'the CI setup needs it to install pnpm. Add it (`corepack use pnpm@<version>` writes it) and re-run.'
        )
    }
}

/**
 * The scaffold CORE: copy templates, probe/refuse/provision protection on
 * `develop` (the integration base). Pure of `process`/argv — driven by
 * {@link ScaffoldOptions} so units exercise it with fakes + temp dirs. Throws
 * loud on a protection shortfall when `--provision` is not set.
 *
 * Per-run staging branches (`staging-<run-id>`) are minted at `run create` —
 * scaffold no longer creates or protects a shared `staging` branch.
 */
export async function runScaffold(opts: ScaffoldOptions): Promise<ScaffoldReport> {
    const lists: FileLists = {created: [], present: [], updated: [], removed: []}
    const writer = opts.writer ?? diskWriter
    const dryRun = opts.writer instanceof RecordingWriter

    const isNodePackage = existsSync(join(opts.targetRoot, 'package.json'))
    const pkg = isNodePackage
        ? (JSON.parse(await readFile(join(opts.targetRoot, 'package.json'), 'utf8')) as {
              dependencies?: Record<string, string>
              devDependencies?: Record<string, string>
          })
        : undefined
    const declared = (name: string): boolean =>
        pkg?.dependencies?.[name] !== undefined || pkg?.devDependencies?.[name] !== undefined
    // May throw: a lock with an unsupported version refuses before any write.
    const lockLoad = await loadScaffoldLock(opts.targetRoot)
    const previousVersion = lockLoad.lock.plugin_version
    if (lockLoad.existed && previousVersion !== opts.pluginVersion) {
        log.info(
            `${SCAFFOLD_LOCK_REL} was written by plugin ${previousVersion ?? '(unknown)'}; ` +
                `this is ${opts.pluginVersion ?? '(unknown)'}`
        )
    }
    const lock: LockState = {
        managed: {...lockLoad.lock.managed},
        dirty: lockLoad.invalid || lockLoad.legacySeeds || (lockLoad.existed && previousVersion !== opts.pluginVersion),
    }
    const ctx: ApplyContext = {templatesDir: opts.templatesDir, targetRoot: opts.targetRoot, lists, lock, writer}

    // 0a. READ-ONLY preflight: every refusal propagates HERE, before any write.
    //     Seeds this run will create are projected as present so the contract
    //     resolves the same before and after they land (a seeded eslint config
    //     flips the lint gate) — and the dry run resolves it without writing.
    const projectedSeedFiles = TEMPLATE_MANIFEST.filter(
        (e) =>
            e.policy === 'seed' &&
            (e.nodeOnly !== true || isNodePackage) &&
            (e.requires === undefined || declared(e.requires)) &&
            existsSync(join(opts.templatesDir, ...e.rel.split('/'))) &&
            !existsSync(join(opts.targetRoot, ...e.rel.split('/')))
    ).map((e) => e.rel)
    const contractOptions = {
        targetRoot: opts.targetRoot,
        seed: contractSeed(opts.config),
        waiveMutation: opts.waiveMutation === true,
        waiveCoverage: opts.waiveCoverage === true,
        projectedSeedFiles,
    }
    const preflightContract = await preflightGateContract(contractOptions)
    if (isNodePackage && preflightContract.stack === 'npm') {
        await refuseUnsupportedPackageManager(opts.targetRoot)
    }
    const staleNightlyHash = await preflightManagedFiles(opts, lock, preflightContract, lockLoad.invalid)
    const retiredShardTestHash = await preflightRetiredShardTest(opts.targetRoot, lock)

    // 0b. Protection, read-only, before any write. Without --provision a shortfall
    //     refuses here; with it, provisioning runs after the files are written.
    const branch = opts.baseBranch
    const required = effectiveProfiles(opts.config.git, requiredCheckExtras(preflightContract)).run
    let state = await probeProtection({ghClient: opts.ghClient, owner: opts.owner, repo: opts.repo, branch})
    let protectionRefusal: string | undefined
    if (dryRun) {
        try {
            requireProtectionOrRefuse(state, required, branch)
        } catch (err) {
            protectionRefusal = (err as Error).message
        }
    } else if (!opts.provision) {
        requireProtectionOrRefuse(state, required, branch)
    }
    warnAdminBypass(state, branch)

    let lockReported = false
    const reportLock = (saved: boolean): void => {
        if (lockReported) {
            return
        }
        if (saved) {
            lockReported = true
            if (lockLoad.existed) {
                lists.present.push(SCAFFOLD_LOCK_REL)
            } else {
                lists.created.push(SCAFFOLD_LOCK_REL)
                if (!dryRun) {
                    log.info(`wrote ${SCAFFOLD_LOCK_REL} (pristine-tracking) — COMMIT it alongside the seeds`)
                }
            }
        } else if (lockLoad.existed) {
            lists.present.push(SCAFFOLD_LOCK_REL)
            lockReported = true
        }
    }
    const persistLock = async (): Promise<void> => {
        if (!lock.dirty) {
            return
        }
        const toSave: ScaffoldLock =
            opts.pluginVersion === undefined
                ? {version: 1, managed: lock.managed}
                : {version: 1, managed: lock.managed, plugin_version: opts.pluginVersion}
        await writer.write(join(opts.targetRoot, SCAFFOLD_LOCK_REL), renderScaffoldLock(toSave))
        lock.dirty = false
        reportLock(true)
    }

    // 1. SEED template artifacts: written when absent, never touched once present.
    for (const entry of TEMPLATE_MANIFEST) {
        if (CI_NET_RELS.includes(entry.rel) || entry.rel === STRYKER_SEED_REL) {
            continue // the managed CI net + stryker seed render AFTER the contract (pass 2)
        }
        if (entry.nodeOnly === true && !isNodePackage) {
            continue
        }
        if (entry.requires !== undefined && !declared(entry.requires)) {
            log.info(`not seeding ${entry.rel}: ${entry.requires} is not declared; install it and re-scaffold`)
            continue
        }
        await applyTemplate(entry, ctx)
    }
    await persistLock()
    reportLock(false)

    // 2. The GATE CONTRACT (Decision 46): resolve + write `.factory/gates.json`.
    const gates = await ensureGateContract(contractOptions, writer)
    if (gates.seeded.length > 0) {
        lists.updated.push(GATE_CONTRACT_REL)
        if (!dryRun) {
            log.info(
                `seeded ${gates.seeded.join(', ')} into ${GATE_CONTRACT_REL} from the retired install-wide config — ` +
                    'COMMIT it, then remove those config keys'
            )
        }
    } else if (gates.status === 'created') {
        lists.created.push(GATE_CONTRACT_REL)
        if (!dryRun) {
            log.info(
                `wrote ${GATE_CONTRACT_REL} (stack: ${gates.stack}) — COMMIT it; 'factory run' requires the contract tracked`
            )
        }
    } else {
        lists.present.push(GATE_CONTRACT_REL)
    }

    // 2a. The stryker SEED, deferred until the contract exists: its `mutate` globs
    //     render from the contracted mutation roots, and seeding is SHADOW-GUARDED:
    //     any OTHER Stryker config means the project owns mutation config.
    if (isNodePackage) {
        const present = STRYKER_CONFIG_BASENAMES.filter((b) => existsSync(join(opts.targetRoot, b)))
        const others = present.filter((b) => b !== STRYKER_SEED_REL)
        if (others.length > 0) {
            log.warn(
                `not seeding ${STRYKER_SEED_REL}: found existing Stryker config(s) ${others.join(', ')} — ` +
                    `discovery order loads '${nonNull(present[0])}'; consolidate into ONE config ` +
                    `(shadowed siblings are silently ignored by Stryker)`
            )
        } else {
            const roots = mutationRoots(gates.contract)
            const includes = roots.map((r) => `"${r}/**/*.ts"`).join(',\n        ')
            const entry = nonNull(TEMPLATE_MANIFEST.find((e) => e.rel === STRYKER_SEED_REL))
            await applyTemplate(entry, ctx, (text) => text.replace('"src/**/*.ts"', includes))
        }
    }

    // 2b. The managed CI net, RENDERED from the contract (Decision 53). Non-npm
    //     stacks get no CI net — the render supports npm-stack repos only.
    if (gates.contract.stack === 'npm') {
        const facts = await readWorkflowFacts(opts.targetRoot)
        if (!facts.hasLockfile) {
            log.info('no committed lockfile: the CI audit step is off until one is committed')
        }
        for (const entry of TEMPLATE_MANIFEST) {
            if (!CI_NET_RELS.includes(entry.rel)) {
                continue
            }
            // The manual full-surface workflow exists only where mutation is contracted.
            if (entry.rel === MUTATION_NIGHTLY_REL && !gates.contract.gates.mutation.contracted) {
                continue
            }
            await applyTemplate(entry, ctx, managedTransform(entry.rel, gates.contract, facts, opts.baseBranch))
        }
        // Persist the CI-net hashes before the stale-nightly removal below can throw.
        await persistLock()
        if (!gates.contract.gates.mutation.contracted && staleNightlyHash !== undefined) {
            await removeProvenManaged(opts.targetRoot, MUTATION_NIGHTLY_REL, staleNightlyHash, lists, lock, writer)
        }
        // The shard script is an esbuild bundle — exclude it from the target's prettier pass.
        await ensurePrettierignore(opts.targetRoot, lists, writer)
    } else {
        log.info(
            `skipping the CI net (${CI_NET_RELS.join(', ')}) — the quality-gate workflow renders for ` +
                `npm-stack repos only; stack '${gates.stack}' relies on the local GateRunner`
        )
    }
    if (retiredShardTestHash !== undefined) {
        await removeProvenManaged(opts.targetRoot, RETIRED_SHARD_TEST_REL, retiredShardTestHash, lists, lock, writer)
    } else if (lock.managed[RETIRED_SHARD_TEST_REL] !== undefined) {
        Reflect.deleteProperty(lock.managed, RETIRED_SHARD_TEST_REL)
        lock.dirty = true
        if (!dryRun && existsSync(join(opts.targetRoot, ...RETIRED_SHARD_TEST_REL.split('/')))) {
            log.warn(
                `${RETIRED_SHARD_TEST_REL} is no longer managed by Factory and was left in place because it ` +
                    'was edited; delete it by hand'
            )
        }
    }
    await persistLock()
    if (lists.updated.length > 0) {
        log.info(`auto-updated ${lists.updated.length} outdated scaffold file(s): ${lists.updated.join(', ')}`)
    }
    if (lists.removed.length > 0) {
        log.info(`removed ${lists.removed.length} stale scaffold file(s): ${lists.removed.join(', ')}`)
    }
    // Advisory only: fast-check unlocks the test-writer's property-based tests.
    if (await recommendFastCheck(opts.targetRoot)) {
        log.info(
            "property-based testing: fast-check not installed — consider 'npm i -D fast-check' " +
                'so the test-writer can write property tests (advisory only)'
        )
    }

    // 3. .gitignore guard (factory state must never be committed).
    await ensureGitignore(opts.targetRoot, lists, writer)

    // 3b. The gitignored `.claude/settings.local.json` (allow-list, data-dir rules,
    //     statusline). A user's other keys are kept.
    const settings = await ensureTargetSettings({
        targetRoot: opts.targetRoot,
        dataDirRules: opts.dataDirRules,
        packageManager: detectPackageManager(opts.targetRoot),
        pluginRoot: dirname(opts.templatesDir),
        home: opts.home,
        writer,
    })
    if (settings.committed.changed) {
        lists.updated.push(relative(opts.targetRoot, settings.committed.path))
    }

    // One stable strict profile; provisioning never downgrades existing policy.
    if (opts.provision && !dryRun) {
        state = await provisionStableProtection({
            ghClient: opts.ghClient,
            owner: opts.owner,
            repo: opts.repo,
            branch,
            requiredChecks: required,
            provision: true,
        })
        requireProtectionOrRefuse(state, required, branch)
    }
    return {
        repo: `${opts.owner}/${opts.repo}`,
        files_created: lists.created,
        files_present: lists.present,
        files_updated: lists.updated,
        files_removed: lists.removed,
        protection: {
            enabled: state.enabled,
            strict_up_to_date: state.strictUpToDate,
            required_status_checks: state.requiredStatusChecks,
            provisioned: opts.provision && !dryRun,
            ...(protectionRefusal === undefined ? {} : {refusal: protectionRefusal}),
        },
        settings: {
            local: {created: settings.local.created, changed: settings.local.changed},
        },
        stack: gates.stack,
        gates_contract: gates.status,
    }
}

/**
 * Test seam for {@link run}'s repo resolution: inject the git seam + cwd so the
 * auto-derive path (Prompt G) is exercised with a fake remote. Production passes
 * the real {@link DefaultGitClient} + `process.cwd()`.
 */
export interface ScaffoldRepoOverrides {
    readonly gitClient?: GitClient
    readonly cwd?: string
}

/**
 * Resolve the scaffold target's `<owner>/<name>` — `--repo` is OPTIONAL (Prompt G),
 * auto-derived from the origin remote when omitted; an explicit value that
 * disagrees with the remote fails loud.
 */
export async function resolveScaffoldRepo(
    args: ReturnType<typeof parseArgs>,
    overrides: ScaffoldRepoOverrides = {}
): Promise<{owner: string; repo: string}> {
    const slug = await resolveRepo({
        explicit: optionalString(args.flag('repo')),
        cwd: overrides.cwd ?? process.cwd(),
        gitClient: overrides.gitClient ?? new DefaultGitClient(),
    })
    return splitRepoSlug(slug)
}

async function run(argv: string[]): Promise<ExitCode> {
    const args = parseArgs(argv, {
        booleans: ['provision', 'force-managed', 'dry-run'],
        allowed: ['repo', 'provision', 'waive', 'force-managed', 'dry-run', 'help', 'h'],
    })
    if (args.flag('help') === true) {
        return emitHelp(HELP)
    }

    // --waive takes exactly "mutation" or "coverage" (the scaffold-waivable gates).
    const waived = args.all('waive').map(String)
    for (const w of waived) {
        if (w !== 'mutation' && w !== 'coverage') {
            throw new UsageError(`--waive accepts only 'mutation' or 'coverage' (got '${w}')`)
        }
    }

    const {owner, repo} = await resolveScaffoldRepo(args)
    // Resolve the CANONICAL data dir ONCE at the command boundary (corrects the
    // foreign-plugin env-var leak). resolveDataDir() throwing on an unresolvable dir
    // is the correct loud failure — there is deliberately no placeholder fallback.
    const dataDir = resolveDataDir()
    const config = loadConfig()
    const templatesDir = resolveTemplatesDir()
    const recorder = args.flag('dry-run') === true ? new RecordingWriter() : undefined
    const report = await runScaffold({
        targetRoot: process.cwd(),
        templatesDir,
        pluginVersion: await readPluginVersion(dirname(templatesDir)),
        ...(recorder === undefined ? {} : {writer: recorder}),
        owner,
        repo,
        config,
        baseBranch: await resolveBaseBranch(process.cwd(), config.git.baseBranch),
        ghClient: new DefaultGhClient(),
        // Bake the resolved data dir into the target permission rules.
        dataDirRules: buildTargetDataDirRules({dataDir, home: homedir()}),
        home: homedir(),
        provision: args.flag('provision') === true,
        hasActiveRun: () => hasActiveFeatureRun(dataDir, `${owner}/${repo}`),
        waiveMutation: waived.includes('mutation'),
        waiveCoverage: waived.includes('coverage'),
        forceManaged: args.flag('force-managed') === true,
    })
    if (recorder === undefined) {
        emitJson(report)
        return EXIT.OK
    }
    const plan = await describePlan(process.cwd(), recorder)
    emitLine(plan === '' ? 'nothing to write' : plan)
    const refusal = report.protection.refusal
    if (refusal === undefined) {
        emitLine(`protection on '${report.repo}': sufficient`)
    } else if (args.flag('provision') === true) {
        emitLine(`protection: --provision would create or strengthen it:\n${refusal}`)
    } else {
        emitLine(`protection: a real run would refuse:\n${refusal}`)
    }
    return EXIT.OK
}

/** The running plugin's version from `.claude-plugin/plugin.json` beside the templates. */
async function readPluginVersion(pluginRoot: string): Promise<string> {
    const path = join(pluginRoot, '.claude-plugin', 'plugin.json')
    const raw = JSON.parse(await readFile(path, 'utf8')) as {version?: unknown}
    if (typeof raw.version !== 'string') {
        throw new Error(`${path} has no version string`)
    }
    return raw.version
}

/** True iff a non-terminal v2 run exists for `repo` ("owner/name") in the data dir. */
export async function hasActiveFeatureRun(dataDir: string, repo: string): Promise<boolean> {
    return (await new FeatureStore(dataDir).list()).some((run) => run.repo === repo && !terminal(run))
}

export const scaffoldCommand: Subcommand = {
    describe: 'Prepare a repo (templates + base-branch protection) for the pipeline',
    run: withUsageGuard('scaffold', run),
}
