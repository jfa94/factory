/**
 * Unit tests for `factory scaffold`. Drives the injectable {@link runScaffold} core
 * with fake git/gh clients + a temp target repo + the REAL templates dir, so the
 * template copy, staging-ensure, and protection probe/refuse/provision are all
 * exercised without touching the host repo or the network.
 */
import {describe, it, expect, beforeEach, afterEach} from 'vitest'
import {mkdtemp, rm, readFile, readdir, writeFile, mkdir, cp, symlink} from 'node:fs/promises'
import {captureStream} from '../test-helpers.js'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname, join, relative} from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

import {
    runScaffold,
    resolveTemplatesDir,
    scaffoldCommand,
    resolveScaffoldRepo,
    removeProvenManaged,
    hasActiveFeatureRun,
} from './scaffold.js'
import {sha256Hex} from './scaffold-lock.js'
import {describePlan, RecordingWriter} from './scaffold-writer.js'
import {parseArgs} from '../args.js'
import {EXIT} from '../../shared/exit-codes.js'
import {defaultConfig} from '../../config/index.js'
import {buildTargetDataDirRules} from './target-settings.js'
import {FakeGitClient, FakeGhClient} from '../../git/fakes.js'
import {FeatureStore} from '../../feature/store.js'
import {featureRunFixture} from '../../feature/test-fixtures.js'
import type {ProtectionApiResult} from '../../git/index.js'

const cfg = defaultConfig()
const BASE = 'develop'
const execFileAsync = promisify(execFile)

/** Baked data-dir permission rules injected into runScaffold (E1, F-perm). */
const DATA_DIR_RULES = buildTargetDataDirRules({
    dataDir: '/Users/jo/.claude/plugins/data/factory-jfa94',
    home: '/Users/jo',
})
/** A home with no `~/.claude/settings.json`, so the real user statusline never leaks in. */
const TEST_HOME = join(tmpdir(), 'factory-scaffold-test-home-absent')

/** Protection state that satisfies requireProtectionOrRefuse (the default develop contexts, Decision 53). */
const PROTECTED: ProtectionApiResult = {
    enabled: true,
    requiredStatusChecks: ['Quality', 'Mutation Testing', 'Security Scan'],
    strictUpToDate: true,
}

/** Pragmatic read-back shape for a written gates.json fixture (not the full discriminated union). */
interface GateEntryFixture {
    contracted: boolean
    command?: string
    reason?: string
}
interface GateContractFixture {
    // The scaffolder always emits an entry per known gate, so these are required
    // (not `Record<string, …>` — that would make every `.contracted` read `| undefined`).
    gates: Record<'test' | 'type' | 'build' | 'mutation' | 'coverage' | 'sast' | 'lint', GateEntryFixture> & {
        tdd?: unknown
    }
    securityCommand?: string
    mutationScoreTarget?: number
    setupCommand?: string
    branches?: string[]
    env?: Record<string, string>
}

let root: string
let templatesDir: string

/**
 * A minimal npm fixture that satisfies the gate-contract FLOOR (S7, Decision 46):
 * vitest (test), tsconfig.json (type), scripts.build (build) + stryker (mutation).
 * Without it every runScaffold call would refuse on the 'custom'/below-floor stack.
 */
/** Declares the ESLint seed's packages and links this repo's node_modules so the seed can load. */
async function declareTsEslint(dir: string): Promise<void> {
    const path = join(dir, 'package.json')
    const pkg = JSON.parse(await readFile(path, 'utf8')) as {devDependencies: Record<string, string>}
    pkg.devDependencies.eslint = '^9.0.0'
    pkg.devDependencies['typescript-eslint'] = '^8.0.0'
    await writeFile(path, JSON.stringify(pkg), 'utf8')
    await symlink(join(process.cwd(), 'node_modules'), join(dir, 'node_modules'), 'dir')
}

async function seedNpmFixture(dir: string): Promise<void> {
    await execFileAsync('git', ['init', '-q'], {cwd: dir})
    await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
            name: 'fixture',
            engines: {node: '>=22'},
            scripts: {build: 'tsc -p .'},
            devDependencies: {
                vitest: '^2.0.0',
                '@stryker-mutator/core': '^8.0.0',
                '@vitest/coverage-v8': '^2.0.0',
                '@playwright/test': '^1.0.0',
            },
        }) + '\n',
        'utf8'
    )
    await writeFile(join(dir, 'tsconfig.json'), '{}\n', 'utf8')
    // Mutation roots detection (A4): a mutable src/ file so contracting mutation
    // doesn't trip the no-roots loud refusal.
    await mkdir(join(dir, 'src'), {recursive: true})
    await writeFile(join(dir, 'src', 'main.ts'), 'export const one = 1\n', 'utf8')
}

async function setPackageManager(dir: string, value: string): Promise<void> {
    const path = join(dir, 'package.json')
    const pkg = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify({...pkg, packageManager: value}) + '\n', 'utf8')
}

/** Path → sha256 of every file under `dir`, for "nothing was written" assertions. */
async function treeHashes(dir: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {}
    for (const entry of await readdir(dir, {recursive: true, withFileTypes: true})) {
        if (entry.isFile()) {
            const path = join(entry.parentPath, entry.name)
            out[path.slice(dir.length + 1)] = sha256Hex(await readFile(path, 'utf8'))
        }
    }
    return out
}

function scaffoldOptions(extra: Partial<Parameters<typeof runScaffold>[0]> = {}): Parameters<typeof runScaffold>[0] {
    return {
        targetRoot: root,
        templatesDir,
        owner: 'acme',
        repo: 'widgets',
        config: cfg,
        baseBranch: BASE,
        dataDirRules: DATA_DIR_RULES,
        home: TEST_HOME,
        ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
        provision: false,
        ...extra,
    }
}

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'factory-scaffold-'))
    templatesDir = resolveTemplatesDir()
    await seedNpmFixture(root)
})

afterEach(async () => {
    await rm(root, {recursive: true, force: true})
})

describe('runScaffold', () => {
    it('does not introduce Playwright imports when the target does not declare Playwright', async () => {
        const path = join(root, 'package.json')
        const pkg = JSON.parse(await readFile(path, 'utf8')) as {devDependencies: Record<string, string>}
        delete pkg.devDependencies['@playwright/test']
        await writeFile(path, JSON.stringify(pkg))
        const options = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: 'main',
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {main: PROTECTED}}),
            provision: false,
        }
        const report = await runScaffold(options)
        expect(report.files_created).not.toContain('playwright.config.ts')
        expect(existsSync(join(root, 'e2e/example.spec.ts'))).toBe(false)
        const workflow = await readFile(join(root, '.github/workflows/quality-gate.yml'), 'utf8')
        expect(workflow).toContain('branches: ["main"]')
        expect(workflow).not.toContain("if: github.base_ref == 'develop'")
        expect((await runScaffold(options)).files_updated).toEqual([])
    })
    it('copies the CI template + manages .gitignore, and reports protection on develop', async () => {
        await declareTsEslint(root)
        const report = await runScaffold({
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        })

        expect(existsSync(join(root, '.github', 'workflows', 'quality-gate.yml'))).toBe(true)
        expect(existsSync(join(root, '.gitignore'))).toBe(true)
        expect(report.files_created).toContain('.github/workflows/quality-gate.yml')
        // The cost-aware shard helper is a plugin-MANAGED file shipped with the CI net.
        expect(report.files_created).toContain('.github/scripts/shard-mutation-scope.mjs')
        expect(existsSync(join(root, '.github', 'scripts', 'shard-mutation-scope.mjs'))).toBe(true)
        expect(report.files_created).not.toContain('.github/scripts/shard-mutation-scope.node-test.mjs')
        expect(existsSync(join(root, '.github', 'scripts', 'shard-mutation-scope.node-test.mjs'))).toBe(false)
        expect(report.files_updated).toEqual([])
        // files_removed is ALWAYS present (5c) — empty on a plain run.
        expect(report.files_removed).toEqual([])
        // The advisory `files_outdated` bucket was retired with the project-owned SEED
        // model (Decision 15) — a SEED file is either created or present, never "outdated".
        expect(report).not.toHaveProperty('files_outdated')
        // Per-run staging is no longer scaffold's concern — report carries no staging field.
        expect(report).not.toHaveProperty('staging')
        expect(report.protection.enabled).toBe(true)
        expect(report.protection.provisioned).toBe(false)

        const gitignore = await readFile(join(root, '.gitignore'), 'utf8')
        expect(gitignore).toMatch(/\.claude-plugin-data\//)

        // The shard script is an esbuild bundle in the plugin's own style — the target
        // must .prettierignore it too, or `prettier --check .` flags it (bug #1).
        expect(report.files_created).toContain('.prettierignore')
        expect(existsSync(join(root, '.prettierignore'))).toBe(true)
        const prettierignore = await readFile(join(root, '.prettierignore'), 'utf8')
        expect(prettierignore).toMatch(/\.github\/scripts\//)
        // Every file scaffold renders keeps the plugin's style, not the target's.
        for (const managed of [
            '.github/workflows/quality-gate.yml',
            '.github/workflows/mutation-nightly.yml',
            '.factory/',
        ]) {
            expect(prettierignore.split('\n')).toContain(managed)
        }

        // The seeded e2e spec must not disable a rule for a plugin scaffold never
        // installs/configures (bug #1, `playwright/no-skipped-test`).
        const e2eSpec = await readFile(join(root, 'e2e', 'example.spec.ts'), 'utf8')
        expect(e2eSpec).not.toContain('playwright/no-skipped-test')
        await expect(
            execFileAsync(join(process.cwd(), 'node_modules', '.bin', 'eslint'), ['e2e/example.spec.ts'], {cwd: root})
        ).resolves.toMatchObject({stderr: ''})

        // Feature/review worktrees and Stryker sandboxes hold copies of the repo; linting them is noise.
        for (const nested of ['.claude/worktrees/feature-x', '.stryker-tmp/sandbox-1']) {
            await mkdir(join(root, nested), {recursive: true})
            await writeFile(join(root, nested, 'bad.js'), 'let unused = (\n', 'utf8')
        }
        await expect(
            execFileAsync(join(process.cwd(), 'node_modules', '.bin', 'eslint'), ['.'], {cwd: root})
        ).resolves.toMatchObject({stderr: ''})

        // Decision 40 D11: no e2e job in CI — it would gate CI merges on infra CI
        // can't boot (seed DB, auth, services). The run-level e2e phase is the gate.
        // Decision 53: no auto-merge job either — the engine owns both merge points.
        const gate = await readFile(join(root, '.github', 'workflows', 'quality-gate.yml'), 'utf8')
        expect(gate).not.toContain('E2E Tests')
        expect(gate).not.toContain('auto-merge')
        expect(gate).toContain('name: Mutation Testing')

        // E1: the COMMITTED .claude/settings.json carries only worktree.baseRef:"head" —
        // no allow rules, no statusLine, no literal ${CLAUDE_PLUGIN_DATA}, and NO
        // additionalDirectories (Decision 17, corrected + 2026-11-13 amendment: allow
        // rules and the absolute data-dir entry live ONLY in the gitignored
        // settings.local.json).
        expect(existsSync(join(root, '.claude', 'settings.json'))).toBe(false)
        expect(report.files_created).not.toContain('.claude/settings.json')
        // settings.local.json is gitignored — never listed as a committable file.
        expect(report.files_created).not.toContain('.claude/settings.local.json')

        // The sibling GITIGNORED .claude/settings.local.json carries the allow rules
        // (npm here: no pnpm lockfile) and the ABSOLUTE additionalDirectories entry.
        expect(report.settings.local.created).toBe(true)
        const localRaw = await readFile(join(root, '.claude', 'settings.local.json'), 'utf8')
        const local = JSON.parse(localRaw) as Record<string, unknown>
        const dirs = (local.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).toContain(DATA_DIR_RULES.additionalDir)
        const localAllow = (local.permissions as {allow: string[]}).allow
        expect(localAllow).toContain('Bash(factory:*)')
        expect(localAllow).toContain('Bash(npx:*)')
        expect(localAllow).toContain(`Read(${DATA_DIR_RULES.allowGlobBase}/**)`) // baked, resolved dir
    })

    it('E1: leaves an existing committed allow-list alone and tailors local rules to pnpm', async () => {
        await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8')
        await setPackageManager(root, 'pnpm@10.0.0')
        await mkdir(join(root, '.claude'), {recursive: true})
        await writeFile(
            join(root, '.claude', 'settings.json'),
            JSON.stringify({statusLine: {command: 'mine'}, permissions: {allow: ['Bash(make:*)', 'Write(/x/**)']}}),
            'utf8'
        )
        const report = await runScaffold({
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        })
        const settings = JSON.parse(await readFile(join(root, '.claude', 'settings.json'), 'utf8')) as Record<
            string,
            unknown
        >
        expect(settings.statusLine).toEqual({command: 'mine'}) // user's own kept
        expect((settings.permissions as {allow: string[]}).allow).toEqual(['Bash(make:*)']) // nothing added
        expect(report.files_updated).toContain('.claude/settings.json')
        const local = JSON.parse(await readFile(join(root, '.claude', 'settings.local.json'), 'utf8')) as {
            permissions: {allow: string[]}
        }
        expect(local.permissions.allow).toContain('Bash(pnpm:*)')
        expect(local.permissions.allow).not.toContain('Bash(npx:*)')
    })

    it('copies the Node gate configs ONLY when package.json exists', async () => {
        // No package.json → stryker/depcruise are skipped; the run then REFUSES on the
        // 'custom' stack (gate-contract floor, S7) — but the nodeOnly skip already
        // happened (templates run before the contract step) and is observable on disk.
        const bare = await mkdtemp(join(tmpdir(), 'factory-scaffold-bare-'))
        try {
            await expect(
                runScaffold({
                    targetRoot: bare,
                    templatesDir,
                    owner: 'acme',
                    repo: 'widgets',
                    config: cfg,
                    baseBranch: BASE,
                    dataDirRules: DATA_DIR_RULES,
                    home: TEST_HOME,
                    ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
                    provision: false,
                })
            ).rejects.toThrow(/custom/)
            expect(existsSync(join(bare, '.stryker.config.json'))).toBe(false)
            expect(existsSync(join(bare, 'eslint.config.mjs'))).toBe(false)
            expect(existsSync(join(bare, 'playwright.config.ts'))).toBe(false)
        } finally {
            await rm(bare, {recursive: true, force: true})
        }

        // With package.json (the fixture) → the gate configs are copied.
        const withPkg = await runScaffold({
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        })
        expect(withPkg.files_created).toContain('.stryker.config.json')
        expect(withPkg.files_created).toContain('.dependency-cruiser.cjs')
        // The ESLint seed imports typescript-eslint, which the fixture does not declare.
        expect(withPkg.files_created).not.toContain('eslint.config.mjs')
        expect(withPkg.files_created).toContain('playwright.config.ts')
        expect(withPkg.files_created).toContain('e2e/example.spec.ts')
    })

    it('is idempotent: a second run reports the files as present, not created', async () => {
        const args = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        }
        await runScaffold(args)
        const second = await runScaffold(args)
        expect(second.files_created).toEqual([])
        expect(second.files_present).toContain('.github/workflows/quality-gate.yml')
        // An UNCHANGED managed file is `present`, not `updated`.
        expect(second.files_updated).toEqual([])
    })

    it('refuses to overwrite an unrecognized MANAGED file (files_conflict, zero writes) and re-adopts with --force-managed', async () => {
        const args = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        }
        // An already-present customized workflow with NO recorded managed hash —
        // scaffold cannot prove it authored it, so it must not clobber (S10).
        const wf = join(root, '.github', 'workflows', 'quality-gate.yml')
        await mkdir(dirname(wf), {recursive: true})
        const customized = 'name: stale round-robin workflow\n'
        await writeFile(wf, customized, 'utf8')

        await expect(runScaffold(args)).rejects.toThrow(/files_conflict/)

        // Zero partial writes: file untouched, no seeds, no gate contract, no lock.
        expect(await readFile(wf, 'utf8')).toBe(customized)
        expect(existsSync(join(root, '.factory', 'gates.json'))).toBe(false)
        expect(existsSync(join(root, '.factory', 'scaffold.lock'))).toBe(false)
        expect(existsSync(join(root, '.gitignore'))).toBe(false)

        // Explicit re-adoption overwrites and records the managed hash.
        const report = await runScaffold({...args, forceManaged: true})
        expect(report.files_updated).toContain('.github/workflows/quality-gate.yml')
        const refreshed = await readFile(wf, 'utf8')
        expect(refreshed).toContain('name: Quality Gate')
        expect(refreshed).toContain('npm')
        const lock = JSON.parse(await readFile(join(root, '.factory', 'scaffold.lock'), 'utf8')) as {
            managed: Record<string, string>
        }
        expect(lock.managed['.github/workflows/quality-gate.yml']).toMatch(/^[0-9a-f]{64}$/)
    })

    it('treats an existing SEED config as project-owned: present, never overwritten, never re-flagged', async () => {
        const args = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        }
        await runScaffold(args) // seeds .stryker.config.json (root is the npm fixture)

        // The project grows its own (user-owned) gate config — exactly the outsidey
        // case where the repo's config has diverged into a richer superset.
        const stryker = join(root, '.stryker.config.json')
        const customized = '{ "thresholds": { "break": 95 } }\n'
        await writeFile(stryker, customized, 'utf8')

        const second = await runScaffold(args)
        // A present SEED file is project-owned: reported `present`, NOT created/updated,
        // and there is no advisory "outdated" bucket to land in.
        expect(second.files_present).toContain('.stryker.config.json')
        expect(second.files_created).not.toContain('.stryker.config.json')
        expect(second.files_updated).not.toContain('.stryker.config.json')
        expect(second).not.toHaveProperty('files_outdated')
        // Customization is preserved — SEED files are never overwritten.
        expect(await readFile(stryker, 'utf8')).toBe(customized)
    })

    it('guarantees the explicit TRACKED/IGNORED .gitignore split', async () => {
        const args = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        }
        await runScaffold(args)
        const gitignore = await readFile(join(root, '.gitignore'), 'utf8')
        const lines = gitignore.split('\n')

        // IGNORED: per-machine local state + factory/worktree state are guaranteed.
        for (const entry of [
            '.claude/settings.local.json',
            '.claude/worktrees/',
            '.claude/projects/',
            '.claude-plugin-data/',
            '*.worktree',
            'coverage/',
            'reports/mutation/',
        ]) {
            expect(lines).toContain(entry)
        }
        // TRACKED: `.claude/settings.json` must NOT be ignored — neither by an exact
        // line nor by a wholesale `.claude/` rule. The split is explicit, never reliant
        // on enumerating siblings or a global excludes file.
        expect(lines).not.toContain('.claude/settings.json')
        expect(lines).not.toContain('.claude/')
        expect(lines).not.toContain('.claude/*')

        // Idempotent + non-duplicating: a second run appends nothing.
        await runScaffold(args)
        expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(gitignore)
    })

    it('appends the shard-script exclusion to an existing .prettierignore, and is idempotent', async () => {
        await writeFile(join(root, '.prettierignore'), 'dist/\n', 'utf8')
        const args = {
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        }
        const report = await runScaffold(args)
        expect(report.files_created).not.toContain('.prettierignore') // appended, not (re)created
        const prettierignore = await readFile(join(root, '.prettierignore'), 'utf8')
        expect(prettierignore).toMatch(/^dist\/$/m) // user's existing entry preserved
        expect(prettierignore).toMatch(/^\.github\/scripts\/$/m)

        await runScaffold(args)
        expect(await readFile(join(root, '.prettierignore'), 'utf8')).toBe(prettierignore)
    })

    it('never appends a .prettierignore comment header whose entries are already present', async () => {
        const patternsOnly = [
            '.github/scripts/',
            '.github/workflows/quality-gate.yml',
            '.github/workflows/mutation-nightly.yml',
            '.factory/',
        ]
        // Only the second group is incomplete: its header comes back, the first group's does not.
        await writeFile(join(root, '.prettierignore'), `${patternsOnly.slice(0, 2).join('\n')}\n`, 'utf8')
        await runScaffold({
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
            provision: false,
        })
        const lines = (await readFile(join(root, '.prettierignore'), 'utf8')).split('\n')
        expect(lines).not.toContain('# factory plugin: generated bundle (esbuild output, not hand-formatted)')
        expect(lines.filter((line) => line.startsWith('#'))).toEqual([
            '# factory plugin: rendered by `factory scaffold`, kept byte-identical to its template',
        ])
        for (const pattern of patternsOnly) {
            expect(lines.filter((line) => line === pattern)).toHaveLength(1)
        }
    })

    it('REFUSES loudly when develop protection is missing and --provision is off', async () => {
        const before = await treeHashes(root)
        await expect(
            runScaffold({
                targetRoot: root,
                templatesDir,
                owner: 'acme',
                repo: 'widgets',
                config: cfg,
                baseBranch: BASE,
                dataDirRules: DATA_DIR_RULES,
                home: TEST_HOME,
                ghClient: new FakeGhClient(), // no protection seeded → disabled
                provision: false,
            })
        ).rejects.toThrow(/refuses to start|protection/i)
        // The probe runs before any write.
        expect(await treeHashes(root)).toEqual(before)
    })

    it('warns when administrators can bypass the required checks', async () => {
        const cap = captureStream(process.stderr)
        try {
            await runScaffold(
                scaffoldOptions({
                    ghClient: new FakeGhClient({protection: {[BASE]: {...PROTECTED, enforceAdmins: false}}}),
                })
            )
        } finally {
            cap.restore()
        }
        expect(cap.read()).toMatch(/lets administrators bypass the required checks/)
    })

    describe('v2 stable develop protection', () => {
        const scaffoldArgs = (gh: FakeGhClient, extra: Partial<Parameters<typeof runScaffold>[0]> = {}) => ({
            targetRoot: root,
            templatesDir,
            owner: 'acme',
            repo: 'widgets',
            config: cfg,
            baseBranch: BASE,
            dataDirRules: DATA_DIR_RULES,
            home: TEST_HOME,
            ghClient: gh,
            provision: false,
            ...extra,
        })

        it('--provision enables the complete strict profile on an unprotected branch', async () => {
            const gh = new FakeGhClient() // starts unprotected
            const report = await runScaffold(scaffoldArgs(gh, {provision: true}))
            expect(gh.protectionPuts).toEqual([
                {
                    branch: BASE,
                    body: {requiredStatusChecks: ['Quality', 'Mutation Testing', 'Security Scan'], strict: true},
                },
            ])
            expect(report.protection.provisioned).toBe(true)
            expect(report.protection.strict_up_to_date).toBe(true)
            expect(report.protection.required_status_checks).toEqual(['Quality', 'Mutation Testing', 'Security Scan'])
        })

        it('--provision preserves a sufficient existing profile without any PUT', async () => {
            const gh = new FakeGhClient({protection: {[BASE]: PROTECTED}})
            const report = await runScaffold(scaffoldArgs(gh, {provision: true}))
            expect(gh.protectionPuts).toEqual([])
            expect(report.protection.strict_up_to_date).toBe(true)
        })

        it('refuses the old relaxed baseline without --provision', async () => {
            const gh = new FakeGhClient({
                protection: {
                    [BASE]: {
                        enabled: true,
                        requiredStatusChecks: ['Quality', 'Security Scan'],
                        strictUpToDate: false, // would REFUSE under the permanent gate
                    },
                },
            })
            await expect(runScaffold(scaffoldArgs(gh))).rejects.toThrow(/strict/i)
            expect(gh.protectionPuts).toEqual([]) // probe-only, nothing written
        })

        it('refuses when a baseline context is missing (enablement alone is not enough)', async () => {
            const gh = new FakeGhClient({
                protection: {
                    [BASE]: {
                        enabled: true,
                        requiredStatusChecks: ['Quality'],
                        strictUpToDate: true,
                    },
                },
            })
            await expect(runScaffold(scaffoldArgs(gh))).rejects.toThrow(/Security Scan/)
        })

        it('still refuses an unprotected develop without --provision', async () => {
            await expect(runScaffold(scaffoldArgs(new FakeGhClient()))).rejects.toThrow(/protection/i)
        })

        it('--provision preserves strict protection even while a feature is active', async () => {
            const gh = new FakeGhClient({protection: {[BASE]: PROTECTED}})
            const report = await runScaffold(
                scaffoldArgs(gh, {provision: true, hasActiveRun: () => Promise.resolve(true)})
            )
            expect(report.protection.strict_up_to_date).toBe(true)
            expect(gh.protectionPuts).toEqual([])
        })
    })

    const baseArgs = (config = cfg) => ({
        targetRoot: root,
        templatesDir,
        owner: 'acme',
        repo: 'widgets',
        config,
        baseBranch: BASE,
        dataDirRules: DATA_DIR_RULES,
        home: TEST_HOME,
        ghClient: new FakeGhClient({protection: {[BASE]: PROTECTED}}),
        provision: false,
    })

    /** cfg with a configured gateEnv (manual-only: `factory configure --set quality.gateEnv.*`). */
    const GATEENV_CFG = {
        ...cfg,
        quality: {...cfg.quality, gateEnv: {NEXT_PUBLIC_SUPABASE_URL: 'http://localhost:54321'}},
    }

    it('renders the configured gateEnv into the WRITTEN managed quality-gate.yml (CI parity)', async () => {
        await runScaffold(baseArgs(GATEENV_CFG))

        const written = await readFile(join(root, '.github', 'workflows', 'quality-gate.yml'), 'utf8')
        // The marker became a real env: block carrying the configured value (quoted).
        expect(written).not.toContain('# factory:gate-env')
        expect(written).toContain('    env:\n      NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321"')
    })

    it('removes the gate-env markers and renders no env block when no gateEnv is configured', async () => {
        await runScaffold(baseArgs())
        const written = await readFile(join(root, '.github', 'workflows', 'quality-gate.yml'), 'utf8')
        expect(written).not.toContain('# factory:gate-env')
        expect(written).not.toMatch(/^ {4}env:/m)
    })

    it('re-scaffold re-renders a byte-identical file (idempotent round-trip, no spurious update)', async () => {
        await runScaffold(baseArgs(GATEENV_CFG))
        const wf = join(root, '.github', 'workflows', 'quality-gate.yml')
        const first = await readFile(wf, 'utf8')

        const second = await runScaffold(baseArgs(GATEENV_CFG))
        expect(await readFile(wf, 'utf8')).toBe(first)
        expect(second.files_updated).not.toContain('.github/workflows/quality-gate.yml')
    })

    it('contract setup_steps render into the workflow and stay drift-stable across re-scaffolds (Decision 73)', async () => {
        await runScaffold(baseArgs())
        const gatesPath = join(root, '.factory', 'gates.json')
        const contract = JSON.parse(await readFile(gatesPath, 'utf8')) as Record<string, unknown>
        contract.setup_steps = [{uses: 'supabase/setup-cli@v1'}, {run: 'supabase start'}]
        await writeFile(gatesPath, JSON.stringify(contract, null, 2) + '\n', 'utf8')

        const second = await runScaffold(baseArgs())
        expect(second.files_updated).toContain('.github/workflows/quality-gate.yml')
        const wf = join(root, '.github', 'workflows', 'quality-gate.yml')
        const written = await readFile(wf, 'utf8')
        expect(written.match(/supabase\/setup-cli@v1/g)).toHaveLength(2) // quality + mutation jobs
        expect(written.match(/supabase start/g)).toHaveLength(2)

        // The whole point: the render is now contract-sourced, so a third scaffold
        // sees zero drift (no more auto-update arms race against hand edits).
        const third = await runScaffold(baseArgs())
        expect(await readFile(wf, 'utf8')).toBe(written)
        expect(third.files_updated).not.toContain('.github/workflows/quality-gate.yml')
    })

    describe('stack-adaptive CI render (Decision 53)', () => {
        const wfPath = () => join(root, '.github', 'workflows', 'quality-gate.yml')

        it('renders npm steps and the configured integration branch without auto-merge', async () => {
            await runScaffold(baseArgs())
            const wf = await readFile(wfPath(), 'utf8')
            // The fixture has no lockfile → plain npm install; no scripts beyond build.
            expect(wf).toContain('- run: npm install --no-audit --no-fund')
            expect(wf).toContain('- run: npx tsc --noEmit')
            expect(wf).toContain('- run: npx vitest run')
            expect(wf).toContain('- run: npm run build')
            expect(wf).not.toContain('pnpm')
            expect(wf).not.toContain('next typegen')
            // eslint is not installed in the fixture → lint gate uncontracted → audit comment.
            expect(wf).toContain('# lint gate uncontracted:')
            // Engine owns merges; feature PRs target the integration branch.
            expect(wf).not.toContain('gh pr merge')
            expect(wf).toContain('branches: ["develop"]')
            // Mutation contracted (stryker devDep) → real mutation jobs, npm-ified.
            expect(wf).toContain('npx stryker run \\')
            expect(wf.match(/node-version-file: 'package\.json'/g)).toHaveLength(2)
        })

        it('uses the declared runtime with stable precedence and idempotent re-rendering', async () => {
            await writeFile(join(root, '.nvmrc'), '24\n', 'utf8')
            await runScaffold(baseArgs())
            expect((await readFile(wfPath(), 'utf8')).match(/node-version-file: '\.nvmrc'/g)).toHaveLength(2)

            await writeFile(join(root, '.node-version'), '24\n', 'utf8')
            const promoted = await runScaffold(baseArgs())
            expect(promoted.files_updated).toContain('.github/workflows/quality-gate.yml')
            expect((await readFile(wfPath(), 'utf8')).match(/node-version-file: '\.node-version'/g)).toHaveLength(2)

            const stable = await runScaffold(baseArgs())
            expect(stable.files_updated).not.toContain('.github/workflows/quality-gate.yml')
        })

        it('renders the audit step only when git tracks the lockfile', async () => {
            await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion": 3}\n', 'utf8')
            await runScaffold(baseArgs())
            const untracked = await readFile(wfPath(), 'utf8')
            expect(untracked).not.toContain('npm audit')
            expect(untracked).toContain('- run: npm install --no-audit --no-fund')

            await execFileAsync('git', ['add', 'package-lock.json'], {cwd: root})
            await runScaffold(baseArgs())
            const tracked = await readFile(wfPath(), 'utf8')
            expect(tracked).toContain('run: npm audit --omit=dev --audit-level=high')
            expect(tracked).toContain('- run: npm ci')
        })

        it('rejects missing, malformed, and conflicting runtime declarations', async () => {
            const packagePath = join(root, 'package.json')
            const pkg = JSON.parse(await readFile(packagePath, 'utf8')) as Record<string, unknown>
            delete pkg.engines
            await writeFile(packagePath, JSON.stringify(pkg), 'utf8')
            await expect(runScaffold(baseArgs())).rejects.toThrow(/Node runtime is undeclared/)

            await writeFile(join(root, '.nvmrc'), '22\n24\n', 'utf8')
            await expect(runScaffold(baseArgs())).rejects.toThrow(/exactly one Node version line/)

            await writeFile(join(root, '.nvmrc'), '22\n', 'utf8')
            await writeFile(join(root, '.node-version'), '24\n', 'utf8')
            await expect(runScaffold(baseArgs())).rejects.toThrow(/\.node-version.*\.nvmrc.*disagree/)
        })

        it('rejects package fields that setup-node would prefer over engines.node', async () => {
            const packagePath = join(root, 'package.json')
            const pkg = JSON.parse(await readFile(packagePath, 'utf8')) as Record<string, unknown>
            pkg.volta = {node: '20'}
            await writeFile(packagePath, JSON.stringify(pkg), 'utf8')

            await expect(runScaffold(baseArgs())).rejects.toThrow(/engines\.node is shadowed by volta\.node/)

            await writeFile(join(root, '.nvmrc'), '24\n', 'utf8')
            await expect(runScaffold(baseArgs())).resolves.toMatchObject({stack: 'npm'})
        })

        it('renders the vacuous-green Mutation Testing aggregator when mutation is waived', async () => {
            await writeFile(
                join(root, 'package.json'),
                JSON.stringify({
                    name: 'x',
                    engines: {node: '>=22'},
                    scripts: {build: 'b'},
                    devDependencies: {vitest: '^2.0.0', '@vitest/coverage-v8': '^2.0.0'},
                }),
                'utf8'
            )
            await runScaffold({...baseArgs(), waiveMutation: true})
            const wf = await readFile(wfPath(), 'utf8')
            expect(wf).toContain('name: Mutation Testing') // context survives for protection
            expect(wf).toContain('waived via --waive mutation')
            expect(wf).not.toContain('stryker')
            expect(wf).not.toContain('mutation-scope:')
        })

        it('skips the CI net for a deno target (npm-stack render only), loud in the log', async () => {
            const deno = await mkdtemp(join(tmpdir(), 'factory-scaffold-deno-ci-'))
            try {
                await writeFile(join(deno, 'deno.json'), JSON.stringify({tasks: {}}) + '\n', 'utf8')
                const report = await runScaffold({...baseArgs(), targetRoot: deno})
                expect(existsSync(join(deno, '.github', 'workflows', 'quality-gate.yml'))).toBe(false)
                expect(existsSync(join(deno, '.github', 'scripts', 'shard-mutation-scope.mjs'))).toBe(false)
                expect(existsSync(join(deno, '.github', 'scripts', 'shard-mutation-scope.node-test.mjs'))).toBe(false)
                expect(report.files_created).not.toContain('.github/workflows/quality-gate.yml')
            } finally {
                await rm(deno, {recursive: true, force: true})
            }
        })
    })

    describe('scaffold lock — write-once seeds (Decision 25)', () => {
        const lockPath = () => join(root, '.factory', 'scaffold.lock')
        const readLock = async () => JSON.parse(await readFile(lockPath(), 'utf8')) as Record<string, unknown>

        /** A private mutable copy of the real templates dir, for "the plugin shipped a newer template" cases. */
        async function copyTemplates(): Promise<string> {
            const dir = await mkdtemp(join(tmpdir(), 'factory-templates-'))
            await cp(templatesDir, dir, {recursive: true})
            return dir
        }

        it('first scaffold writes a lock with managed hashes, no seeds, and the plugin version', async () => {
            const report = await runScaffold({...baseArgs(), pluginVersion: '9.9.9'})
            expect(report.files_created).toContain('.factory/scaffold.lock')
            const lock = await readLock()
            expect(lock).not.toHaveProperty('seeds')
            expect(lock.plugin_version).toBe('9.9.9')
            expect(Object.keys(lock.managed as object)).toContain('.github/workflows/quality-gate.yml')
        })

        it('a present seed is never rewritten when the shipped template moves, with or without a lock entry', async () => {
            await runScaffold(baseArgs())
            const seeded = await readFile(join(root, '.stryker.config.json'), 'utf8')
            // An rc.15 lock still records the seed's hash: it no longer makes the seed refreshable.
            const lock = await readLock()
            await writeFile(
                lockPath(),
                JSON.stringify({...lock, seeds: {'.stryker.config.json': sha256Hex(seeded)}}) + '\n',
                'utf8'
            )
            const mutated = await copyTemplates()
            try {
                await writeFile(join(mutated, '.stryker.config.json'), '{ "new": true }\n', 'utf8')
                const report = await runScaffold({...baseArgs(), templatesDir: mutated})
                expect(report.files_updated).not.toContain('.stryker.config.json')
                expect(report.files_present).toContain('.stryker.config.json')
                expect(await readFile(join(root, '.stryker.config.json'), 'utf8')).toBe(seeded)
            } finally {
                await rm(mutated, {recursive: true, force: true})
            }
        })

        it('an rc.15 lock with seeds loads and is rewritten without them', async () => {
            await runScaffold(baseArgs())
            const lock = await readLock()
            await writeFile(lockPath(), JSON.stringify({...lock, seeds: {'eslint.config.mjs': 'a'.repeat(64)}}), 'utf8')
            await runScaffold(baseArgs())
            const rewritten = await readLock()
            expect(rewritten).not.toHaveProperty('seeds')
            expect(rewritten.managed).toEqual(lock.managed)
        })

        it('restamps the plugin version when a different plugin wrote the lock', async () => {
            await runScaffold({...baseArgs(), pluginVersion: '1.0.0'})
            await runScaffold({...baseArgs(), pluginVersion: '2.0.0'})
            expect((await readLock()).plugin_version).toBe('2.0.0')
        })

        it('a GARBAGE lock is rewritten valid and leaves seeds untouched', async () => {
            await runScaffold(baseArgs())
            await writeFile(lockPath(), 'not json{{{', 'utf8')
            const mutated = await copyTemplates()
            try {
                await writeFile(join(mutated, '.stryker.config.json'), '{ "new": true }\n', 'utf8')
                // Managed files read as customized against a garbage lock; adopt them explicitly.
                const report = await runScaffold({...baseArgs(), templatesDir: mutated, forceManaged: true})
                expect(report.files_updated).not.toContain('.stryker.config.json')
                const lock = await readLock()
                expect(lock.version).toBe(1)
                expect(lock).not.toHaveProperty('seeds')
            } finally {
                await rm(mutated, {recursive: true, force: true})
            }
        })

        it('REFUSES a well-formed lock with an unsupported version before any write (5d)', async () => {
            // A future engine wrote version 2 — silently reading it as v1 (or
            // rewriting it) would destroy unknown data. Refuse before writes.
            await mkdir(join(root, '.factory'), {recursive: true})
            const v2 = JSON.stringify({version: 2, seeds: {}, managed: {}, future: {shape: 'unknown'}}) + '\n'
            await writeFile(lockPath(), v2, 'utf8')

            await expect(runScaffold(baseArgs())).rejects.toThrow(/version 2/)
            expect(await readFile(lockPath(), 'utf8')).toBe(v2) // preserved byte-for-byte
            expect(existsSync(join(root, 'eslint.config.mjs'))).toBe(false) // zero writes
            expect(existsSync(join(root, '.gitignore'))).toBe(false)
        })

        it('distinguishes malformed v1 content (degrade) from an unsupported version (refuse) (5d)', async () => {
            await mkdir(join(root, '.factory'), {recursive: true})
            // version 1 but garbage seeds → the existing fail-safe degrade, no throw.
            await writeFile(lockPath(), JSON.stringify({version: 1, seeds: 'garbage'}), 'utf8')
            await expect(runScaffold(baseArgs())).resolves.toBeDefined()
        })

        it('REFUSES a non-numeric version string before any write (5d)', async () => {
            // A string "2" must not fall through the numeric-only guard and be
            // silently read as v1.
            await mkdir(join(root, '.factory'), {recursive: true})
            const stringVersion = JSON.stringify({version: '2', seeds: {}, managed: {}}) + '\n'
            await writeFile(lockPath(), stringVersion, 'utf8')

            await expect(runScaffold(baseArgs())).rejects.toThrow(/version "2"/)
            expect(await readFile(lockPath(), 'utf8')).toBe(stringVersion) // preserved byte-for-byte
            expect(existsSync(join(root, 'eslint.config.mjs'))).toBe(false) // zero writes
        })

        it('a null version degrades to the fail-safe empty lock (5d)', async () => {
            await mkdir(join(root, '.factory'), {recursive: true})
            await writeFile(lockPath(), JSON.stringify({version: null, seeds: {}, managed: {}}), 'utf8')
            await expect(runScaffold(baseArgs())).resolves.toBeDefined()
        })

        it('delete-and-rescaffold writes the seed again', async () => {
            await runScaffold(baseArgs())
            await rm(join(root, '.stryker.config.json'))
            const report = await runScaffold(baseArgs())
            expect(report.files_created).toContain('.stryker.config.json')
        })

        it('non-node target: no seeds apply → no lock file is written', async () => {
            const deno = await mkdtemp(join(tmpdir(), 'factory-scaffold-deno-lock-'))
            try {
                await writeFile(join(deno, 'deno.json'), JSON.stringify({tasks: {}}) + '\n', 'utf8')
                await runScaffold({...baseArgs(), targetRoot: deno})
                expect(existsSync(join(deno, '.factory', 'scaffold.lock'))).toBe(false)
            } finally {
                await rm(deno, {recursive: true, force: true})
            }
        })

        it('a gate-contract refusal is PREFLIGHTED: zero writes — no seeds, no lock (5b)', async () => {
            // npm fixture WITHOUT stryker → the read-only contract preflight refuses
            // BEFORE any seed or lock write lands.
            await writeFile(
                join(root, 'package.json'),
                JSON.stringify({
                    name: 'x',
                    engines: {node: '>=22'},
                    scripts: {build: 'b'},
                    devDependencies: {vitest: '^2.0.0', '@vitest/coverage-v8': '^2.0.0'},
                }),
                'utf8'
            )
            await expect(runScaffold(baseArgs())).rejects.toThrow(/--waive mutation/)
            expect(existsSync(lockPath())).toBe(false)
            expect(existsSync(join(root, 'eslint.config.mjs'))).toBe(false)
            expect(existsSync(join(root, '.gitignore'))).toBe(false)
        })

        it('is idempotent: a second unchanged run leaves the lock byte-identical', async () => {
            await runScaffold(baseArgs())
            const first = await readFile(lockPath(), 'utf8')
            const second = await runScaffold(baseArgs())
            expect(second.files_updated).toEqual([])
            expect(second.files_present).toContain('.factory/scaffold.lock')
            expect(await readFile(lockPath(), 'utf8')).toBe(first)
        })
    })

    describe('managed-file ownership — fail-safe preflight (S10)', () => {
        const SCRIPT_REL = '.github/scripts/shard-mutation-scope.mjs'
        const scriptPath = () => join(root, '.github', 'scripts', 'shard-mutation-scope.mjs')
        const lockPath = () => join(root, '.factory', 'scaffold.lock')
        const readLock = async () => JSON.parse(await readFile(lockPath(), 'utf8')) as {managed: Record<string, string>}

        async function copyTemplates(): Promise<string> {
            const dir = await mkdtemp(join(tmpdir(), 'factory-templates-'))
            await cp(templatesDir, dir, {recursive: true})
            return dir
        }

        it('first scaffold records a hash per managed file; second run is quiet', async () => {
            await runScaffold(baseArgs())
            const lock = await readLock()
            expect(lock.managed[SCRIPT_REL]).toBe(sha256Hex(await readFile(scriptPath(), 'utf8')))
            expect(lock.managed['.github/workflows/quality-gate.yml']).toMatch(/^[0-9a-f]{64}$/)
            const second = await runScaffold(baseArgs())
            expect(second.files_updated).toEqual([])
        })

        it('auto-updates a PRISTINE managed file when the shipped template moves; re-records the hash', async () => {
            await runScaffold(baseArgs())
            const mutated = await copyTemplates()
            try {
                const newTemplate = '// v2 shard helper\n'
                await writeFile(join(mutated, ...SCRIPT_REL.split('/')), newTemplate, 'utf8')

                const report = await runScaffold({...baseArgs(), templatesDir: mutated})
                expect(report.files_updated).toContain(SCRIPT_REL)
                expect(await readFile(scriptPath(), 'utf8')).toBe(newTemplate)
                expect((await readLock()).managed[SCRIPT_REL]).toBe(sha256Hex(newTemplate))
                const third = await runScaffold({...baseArgs(), templatesDir: mutated})
                expect(third.files_updated).toEqual([])
            } finally {
                await rm(mutated, {recursive: true, force: true})
            }
        })

        it('a CUSTOMIZED managed file (hash mismatch) conflicts even against unchanged templates', async () => {
            await runScaffold(baseArgs())
            const customized = '// locally patched shard helper\n'
            await writeFile(scriptPath(), customized, 'utf8')
            const lockBefore = await readFile(lockPath(), 'utf8')

            await expect(runScaffold(baseArgs())).rejects.toThrow(/files_conflict.*shard-mutation-scope/s)
            expect(await readFile(scriptPath(), 'utf8')).toBe(customized)
            expect(await readFile(lockPath(), 'utf8')).toBe(lockBefore)
        })

        it('a GARBAGE lock + moved template conflicts (cannot prove pristine)', async () => {
            await runScaffold(baseArgs())
            await writeFile(lockPath(), 'not json', 'utf8')
            const mutated = await copyTemplates()
            try {
                await writeFile(join(mutated, ...SCRIPT_REL.split('/')), '// v2\n', 'utf8')
                await expect(runScaffold({...baseArgs(), templatesDir: mutated})).rejects.toThrow(
                    /files_conflict[\s\S]*\.factory\/scaffold\.lock is unreadable/
                )
            } finally {
                await rm(mutated, {recursive: true, force: true})
            }
        })

        it('persists a byte-equal managed adoption even when nothing was created/updated (5a)', async () => {
            await runScaffold(baseArgs())
            // Strip the managed entries — a legacy lock predating S10.
            const lock = JSON.parse(await readFile(lockPath(), 'utf8')) as Record<string, unknown>
            lock.managed = {}
            await writeFile(lockPath(), JSON.stringify(lock) + '\n', 'utf8')

            // Re-scaffold with UNCHANGED templates: every managed file is byte-equal
            // to its render → nothing lands in created/updated, but the adoption
            // (the recorded hashes) must still persist.
            const second = await runScaffold(baseArgs())
            expect(second.files_updated).toEqual([])
            const relock = await readLock()
            expect(relock.managed[SCRIPT_REL]).toBe(sha256Hex(await readFile(scriptPath(), 'utf8')))

            // The re-adopted hash makes the NEXT template move a conflict-free
            // pristine auto-update.
            const mutated = await copyTemplates()
            try {
                await writeFile(join(mutated, ...SCRIPT_REL.split('/')), '// v2 shard helper\n', 'utf8')
                const third = await runScaffold({...baseArgs(), templatesDir: mutated})
                expect(third.files_updated).toContain(SCRIPT_REL)
            } finally {
                await rm(mutated, {recursive: true, force: true})
            }
        })

        it('--force-managed re-adopts a customized managed file; subsequent runs are quiet', async () => {
            await runScaffold(baseArgs())
            await writeFile(scriptPath(), '// locally patched\n', 'utf8')

            const report = await runScaffold({...baseArgs(), forceManaged: true})
            expect(report.files_updated).toContain(SCRIPT_REL)
            const restored = await readFile(scriptPath(), 'utf8')
            expect(restored).not.toContain('locally patched')
            expect((await readLock()).managed[SCRIPT_REL]).toBe(sha256Hex(restored))
            const after = await runScaffold(baseArgs())
            expect(after.files_updated).toEqual([])
        })
    })

    describe('gate contract (S7, Decision 46)', () => {
        const gatesPath = () => join(root, '.factory', 'gates.json')

        it('writes the npm contract: floor gates contracted, waivers carry reasons', async () => {
            const report = await runScaffold(baseArgs())
            expect(report.stack).toBe('npm')
            expect(report.gates_contract).toBe('created')
            expect(report.files_created).toContain('.factory/gates.json')
            const contract = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            expect(contract.gates.test).toEqual({contracted: true})
            expect(contract.gates.type).toEqual({contracted: true})
            expect(contract.gates.build).toEqual({contracted: true})
            expect(contract.gates.tdd).toBeUndefined()
            expect(contract.gates.mutation).toEqual({contracted: true}) // stryker devDep in fixture
            expect(contract.gates.coverage).toEqual({contracted: true}) // coverage-v8 devDep (S8)
            expect(contract.gates.sast.contracted).toBe(false) // no securityCommand configured
            // typescript-eslint is not declared, so no ESLint seed and no config to lint with.
            expect(report.files_created).not.toContain('eslint.config.mjs')
            expect(contract.gates.lint.contracted).toBe(false)
            expect(contract.gates.lint.reason).toMatch(/install eslint and typescript-eslint/)
        })

        it('contracts sast when quality.securityCommand is configured', async () => {
            const secured = {
                ...cfg,
                quality: {...cfg.quality, securityCommand: 'semgrep --config auto --error'},
            }
            const report = await runScaffold({...baseArgs(), config: secured})
            expect(report.gates_contract).toBe('created')
            const contract = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            expect(contract.gates.sast).toEqual({contracted: true})
            expect(contract.securityCommand).toBe('semgrep --config auto --error')
        })

        it('seeds only the absent contract keys from retired config and reports them', async () => {
            await runScaffold(baseArgs())
            const before = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            await writeFile(gatesPath(), JSON.stringify({...before, mutationScoreTarget: 70}), 'utf8')
            const legacy = {
                ...cfg,
                quality: {...cfg.quality, mutationScoreTarget: 90, setupCommand: 'pnpm i', gateEnv: {API_URL: 'x'}},
            }
            const report = await runScaffold({...baseArgs(), config: legacy})
            expect(report.gates_contract).toBe('present')
            expect(report.files_updated).toContain('.factory/gates.json')
            const after = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            expect(after.mutationScoreTarget).toBe(70)
            expect(after.setupCommand).toBe('pnpm i')
            expect(after.env).toEqual({API_URL: 'x'})
            expect(after.branches).toBeUndefined()

            const again = await runScaffold({...baseArgs(), config: legacy})
            expect(again.files_updated).not.toContain('.factory/gates.json')
        })

        it('refuses an invalid retired value instead of writing it into the contract', async () => {
            const bad = {...cfg, git: {...cfg.git, qualityGateExtraBranches: ['!main']}}
            await expect(runScaffold({...baseArgs(), config: bad})).rejects.toThrow(/cannot be seeded[\s\S]*branches/)
            expect(existsSync(gatesPath())).toBe(false)
        })

        it('REFUSES below the npm floor, naming every shortfall; writes nothing', async () => {
            await writeFile(join(root, 'package.json'), JSON.stringify({name: 'x'}), 'utf8')
            await rm(join(root, 'tsconfig.json'))
            await expect(runScaffold(baseArgs())).rejects.toThrow(/vitest[\s\S]*tsconfig\.json[\s\S]*scripts\.build/)
            expect(existsSync(gatesPath())).toBe(false)
            // Zero-write preflight (5b): the refusal lands BEFORE any seed or lock.
            expect(existsSync(join(root, 'eslint.config.mjs'))).toBe(false)
            expect(existsSync(join(root, '.factory', 'scaffold.lock'))).toBe(false)
            expect(existsSync(join(root, '.gitignore'))).toBe(false)
        })

        it('projects the eslint seed into preflight resolution: eslint + typescript-eslint, no config → lint contracted', async () => {
            await declareTsEslint(root)

            const report = await runScaffold(baseArgs())
            expect(report.files_created).toContain('eslint.config.mjs')
            const contract = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            // The freshly seeded eslint.config.mjs participates in resolution — the
            // persisted contract carries lint CONTRACTED, not "no eslint config".
            expect(contract.gates.lint).toEqual({contracted: true})
        })

        it('an unexpected resolver error (garbage package.json) also writes nothing (5b)', async () => {
            await writeFile(join(root, 'package.json'), 'not json{{{', 'utf8')
            await expect(runScaffold(baseArgs())).rejects.toThrow(/not valid JSON/)
            expect(existsSync(join(root, 'eslint.config.mjs'))).toBe(false)
            expect(existsSync(join(root, '.factory', 'scaffold.lock'))).toBe(false)
            expect(existsSync(join(root, '.gitignore'))).toBe(false)
        })

        it('npm without stryker REFUSES naming install-or-waive; --waive mutation records the waiver', async () => {
            await writeFile(
                join(root, 'package.json'),
                JSON.stringify({
                    name: 'x',
                    engines: {node: '>=22'},
                    scripts: {build: 'b'},
                    devDependencies: {vitest: '^2.0.0', '@vitest/coverage-v8': '^2.0.0'},
                }),
                'utf8'
            )
            await expect(runScaffold(baseArgs())).rejects.toThrow(/--waive mutation/)
            expect(existsSync(gatesPath())).toBe(false)

            const report = await runScaffold({...baseArgs(), waiveMutation: true})
            expect(report.gates_contract).toBe('created')
            const contract = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            expect(contract.gates.mutation).toEqual({
                contracted: false,
                reason: 'waived via --waive mutation',
            })
        })

        it('npm without a coverage provider REFUSES; --waive coverage records the waiver (S8)', async () => {
            await writeFile(
                join(root, 'package.json'),
                JSON.stringify({
                    name: 'x',
                    engines: {node: '>=22'},
                    scripts: {build: 'b'},
                    devDependencies: {vitest: '^2.0.0', '@stryker-mutator/core': '^8.0.0'},
                }),
                'utf8'
            )
            await expect(runScaffold(baseArgs())).rejects.toThrow(/@vitest\/coverage-v8.*--waive coverage/s)
            expect(existsSync(gatesPath())).toBe(false)

            const report = await runScaffold({...baseArgs(), waiveCoverage: true})
            expect(report.gates_contract).toBe('created')
            const contract = JSON.parse(await readFile(gatesPath(), 'utf8')) as GateContractFixture
            expect(contract.gates.coverage).toEqual({
                contracted: false,
                reason: 'waived via --waive coverage',
            })
        })

        it('advises fast-check on npm when not a dep; silent when present (S8 PBT)', async () => {
            const err: string[] = []
            const spy = (c: unknown): boolean => (err.push(String(c)), true)
            const orig = process.stderr.write.bind(process.stderr)
            ;(process.stderr as unknown as {write: typeof spy}).write = spy
            try {
                await runScaffold(baseArgs()) // fixture has no fast-check
            } finally {
                process.stderr.write = orig
            }
            expect(err.join('')).toMatch(/fast-check not installed/)

            const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
                devDependencies: Record<string, string>
            }
            pkg.devDependencies['fast-check'] = '^3.0.0'
            await writeFile(join(root, 'package.json'), JSON.stringify(pkg), 'utf8')
            const err2: string[] = []
            const spy2 = (c: unknown): boolean => (err2.push(String(c)), true)
            ;(process.stderr as unknown as {write: typeof spy2}).write = spy2
            try {
                await runScaffold(baseArgs())
            } finally {
                process.stderr.write = orig
            }
            expect(err2.join('')).not.toMatch(/fast-check/)
        })

        it('deno target: command overrides, build waived-by-stack, nodeOnly seeds skipped', async () => {
            const deno = await mkdtemp(join(tmpdir(), 'factory-scaffold-deno-'))
            try {
                await writeFile(join(deno, 'deno.json'), JSON.stringify({tasks: {}}) + '\n', 'utf8')
                const report = await runScaffold({...baseArgs(), targetRoot: deno})
                expect(report.stack).toBe('deno')
                expect(report.gates_contract).toBe('created')
                const contract = JSON.parse(
                    await readFile(join(deno, '.factory', 'gates.json'), 'utf8')
                ) as GateContractFixture
                expect(contract.gates.test).toEqual({contracted: true, command: 'deno test'})
                expect(contract.gates.type).toEqual({contracted: true, command: 'deno check .'})
                expect(contract.gates.lint).toEqual({contracted: true, command: 'deno lint'})
                expect(contract.gates.build.contracted).toBe(false)
                expect(contract.gates.build.reason).toMatch(/waived-by-stack/)
                expect(contract.gates.mutation.reason).toMatch(/waived-by-stack/)
                expect(contract.gates.coverage.reason).toMatch(/waived-by-stack/)
                // A deno target is not a Node package — nodeOnly seeds are skipped.
                expect(existsSync(join(deno, '.stryker.config.json'))).toBe(false)
                expect(existsSync(join(deno, 'eslint.config.mjs'))).toBe(false)
            } finally {
                await rm(deno, {recursive: true, force: true})
            }
        })

        it("is idempotent: an existing VALID contract is project-owned — untouched, 'present'", async () => {
            await runScaffold(baseArgs())
            const first = await readFile(gatesPath(), 'utf8')
            const second = await runScaffold(baseArgs())
            expect(second.gates_contract).toBe('present')
            expect(second.files_created).not.toContain('.factory/gates.json')
            expect(second.files_present).toContain('.factory/gates.json')
            expect(await readFile(gatesPath(), 'utf8')).toBe(first)
        })

        it('REFUSES on a present-but-INVALID contract (fix or delete, never regenerate)', async () => {
            await mkdir(join(root, '.factory'), {recursive: true})
            await writeFile(gatesPath(), '{"version": 1}', 'utf8')
            await expect(runScaffold(baseArgs())).rejects.toThrow(/INVALID/)
            // The corrupt file is left for the user — scaffold never clobbers it.
            expect(await readFile(gatesPath(), 'utf8')).toBe('{"version": 1}')
        })
    })

    describe('mutation roots + nightly + shadow guard (A2/A4/A5)', () => {
        it('writes the managed mutation-nightly.yml when mutation is contracted', async () => {
            const report = await runScaffold(baseArgs())
            expect(report.files_created).toContain('.github/workflows/mutation-nightly.yml')
            const nightly = await readFile(join(root, '.github', 'workflows', 'mutation-nightly.yml'), 'utf8')
            expect(nightly).toContain('workflow_dispatch')
            expect(nightly).not.toContain('schedule:')
            expect(nightly).not.toContain('cron:')
            expect(nightly).not.toContain('# factory:mutation-setup')
        })

        it('skips mutation-nightly.yml when mutation is waived', async () => {
            // Remove stryker from the fixture → --waive mutation path.
            await writeFile(
                join(root, 'package.json'),
                JSON.stringify({
                    name: 'x',
                    engines: {node: '>=22'},
                    scripts: {build: 'b'},
                    devDependencies: {vitest: '^2.0.0', '@vitest/coverage-v8': '^2.0.0'},
                }),
                'utf8'
            )
            const report = await runScaffold({...baseArgs(), waiveMutation: true})
            expect(report.files_created).not.toContain('.github/workflows/mutation-nightly.yml')
            expect(existsSync(join(root, '.github', 'workflows', 'mutation-nightly.yml'))).toBe(false)
        })

        it('non-src roots flow into the stryker seed mutate globs, the workflow pathspec, and the nightly', async () => {
            await rm(join(root, 'src'), {recursive: true, force: true})
            await mkdir(join(root, 'app'), {recursive: true})
            await writeFile(join(root, 'app', 'page.ts'), 'export const p = 1\n', 'utf8')
            await mkdir(join(root, 'db'), {recursive: true})
            await writeFile(join(root, 'db', 'schema.ts'), 'export const s = 1\n', 'utf8')
            await runScaffold(baseArgs())

            const contract = JSON.parse(await readFile(join(root, '.factory', 'gates.json'), 'utf8')) as {
                gates: {mutation: {roots?: string[]}}
            }
            expect(contract.gates.mutation.roots).toEqual(['app', 'db'])

            const stryker = JSON.parse(await readFile(join(root, '.stryker.config.json'), 'utf8')) as {
                mutate: string[]
            }
            expect(stryker.mutate).toContain('app/**/*.ts')
            expect(stryker.mutate).toContain('db/**/*.ts')
            expect(stryker.mutate).not.toContain('src/**/*.ts')

            const wf = await readFile(join(root, '.github', 'workflows', 'quality-gate.yml'), 'utf8')
            expect(wf).toContain("diff \"origin/$BASE_REF\" 'app' 'db'")
            const nightly = await readFile(join(root, '.github', 'workflows', 'mutation-nightly.yml'), 'utf8')
            expect(nightly).toContain("shard-mutation-scope.mjs full 'app' 'db'")
        })

        it('shadow guard: an existing sibling stryker config blocks seeding (A5)', async () => {
            await writeFile(join(root, '.stryker.config.mjs'), 'export default {}\n', 'utf8')
            const report = await runScaffold(baseArgs())
            expect(existsSync(join(root, '.stryker.config.json'))).toBe(false)
            expect(report.files_created).not.toContain('.stryker.config.json')
        })

        it('removes a PRISTINE stale nightly when mutation becomes uncontracted (5c)', async () => {
            await runScaffold(baseArgs()) // mutation contracted → nightly written + lock-tracked
            const nightlyPath = join(root, '.github', 'workflows', 'mutation-nightly.yml')
            expect(existsSync(nightlyPath)).toBe(true)

            // The project later waives mutation in its committed contract.
            const gatesPath = join(root, '.factory', 'gates.json')
            const contract = JSON.parse(await readFile(gatesPath, 'utf8')) as {
                gates: {mutation: unknown}
            }
            contract.gates.mutation = {contracted: false, reason: 'waived via --waive mutation'}
            await writeFile(gatesPath, JSON.stringify(contract, null, 2) + '\n', 'utf8')

            const report = await runScaffold(baseArgs())
            expect(report.files_removed).toEqual(['.github/workflows/mutation-nightly.yml'])
            expect(existsSync(nightlyPath)).toBe(false)
            const lock = JSON.parse(await readFile(join(root, '.factory', 'scaffold.lock'), 'utf8')) as {
                managed: Record<string, string>
            }
            expect(lock.managed).not.toHaveProperty('.github/workflows/mutation-nightly.yml')

            // Idempotent: a third run has nothing to remove.
            const third = await runScaffold(baseArgs())
            expect(third.files_removed).toEqual([])
        })

        it('a CUSTOMIZED stale nightly is a files_conflict — untouched, zero writes (5c)', async () => {
            await runScaffold(baseArgs())
            const gatesPath = join(root, '.factory', 'gates.json')
            const contract = JSON.parse(await readFile(gatesPath, 'utf8')) as {gates: {mutation: unknown}}
            contract.gates.mutation = {contracted: false, reason: 'waived via --waive mutation'}
            await writeFile(gatesPath, JSON.stringify(contract, null, 2) + '\n', 'utf8')

            const nightlyPath = join(root, '.github', 'workflows', 'mutation-nightly.yml')
            const customized = 'name: my own nightly\n'
            await writeFile(nightlyPath, customized, 'utf8')
            const lockBefore = await readFile(join(root, '.factory', 'scaffold.lock'), 'utf8')

            await expect(runScaffold(baseArgs())).rejects.toThrow(/files_conflict.*mutation-nightly/s)
            expect(await readFile(nightlyPath, 'utf8')).toBe(customized)
            expect(await readFile(join(root, '.factory', 'scaffold.lock'), 'utf8')).toBe(lockBefore)

            // --force-managed does NOT authorize DELETING a customized file (5c):
            // re-adoption overwrites toward the template; deletion of unproven
            // content stays refused. It also does not throw — a nightly-only
            // conflict warns and proceeds, leaving the file untouched.
            const cap = captureStream(process.stderr)
            let report
            try {
                report = await runScaffold({...baseArgs(), forceManaged: true})
            } finally {
                cap.restore()
            }
            expect(report.files_removed).toEqual([])
            expect(await readFile(nightlyPath, 'utf8')).toBe(customized)
            expect(cap.read()).toMatch(/mutation-nightly.*cannot authorize DELETING/s)
        })

        it('--force-managed re-adopts an unrelated drifted managed file even with a customized stale nightly present (5c)', async () => {
            await runScaffold(baseArgs())
            const gatesPath = join(root, '.factory', 'gates.json')
            const contract = JSON.parse(await readFile(gatesPath, 'utf8')) as {gates: {mutation: unknown}}
            contract.gates.mutation = {contracted: false, reason: 'waived via --waive mutation'}
            await writeFile(gatesPath, JSON.stringify(contract, null, 2) + '\n', 'utf8')

            const nightlyPath = join(root, '.github', 'workflows', 'mutation-nightly.yml')
            const customizedNightly = 'name: my own nightly\n'
            await writeFile(nightlyPath, customizedNightly, 'utf8')

            const qualityGatePath = join(root, '.github', 'workflows', 'quality-gate.yml')
            await writeFile(qualityGatePath, 'name: my own quality gate\n', 'utf8')

            // Without force: still refuses (zero writes), naming both conflicts.
            await expect(runScaffold(baseArgs())).rejects.toThrow(/files_conflict/)
            expect(await readFile(qualityGatePath, 'utf8')).toBe('name: my own quality gate\n')

            // With force: the unrelated file is re-adopted, the nightly is left alone.
            const report = await runScaffold({...baseArgs(), forceManaged: true})
            expect(report.files_updated).toContain('.github/workflows/quality-gate.yml')
            expect(await readFile(qualityGatePath, 'utf8')).not.toBe('name: my own quality gate\n')
            expect(await readFile(nightlyPath, 'utf8')).toBe(customizedNightly)
        })

        it('removeProvenManaged re-proves pristineness immediately before deletion (TOCTOU guard, 5c)', async () => {
            const nightlyPath = join(root, '.github', 'workflows', 'mutation-nightly.yml')
            await mkdir(dirname(nightlyPath), {recursive: true})
            await writeFile(nightlyPath, 'changed after preflight\n', 'utf8')
            const lists = {created: [], present: [], updated: [], removed: []}
            const lock = {seeds: {}, managed: {'.github/workflows/mutation-nightly.yml': 'stale'}, dirty: false}

            await expect(
                removeProvenManaged(
                    root,
                    '.github/workflows/mutation-nightly.yml',
                    sha256Hex('what preflight saw\n'),
                    lists,
                    lock
                )
            ).rejects.toThrow(/changed since preflight/)
            expect(existsSync(nightlyPath)).toBe(true)
            expect(lists.removed).toEqual([])

            await removeProvenManaged(
                root,
                '.github/workflows/mutation-nightly.yml',
                sha256Hex('changed after preflight\n'),
                lists,
                lock
            )
            expect(existsSync(nightlyPath)).toBe(false)
            expect(lists.removed).toEqual(['.github/workflows/mutation-nightly.yml'])
            expect(lock.managed).toEqual({})
            expect(lock.dirty).toBe(true)
        })

        it('re-scaffold with roots is idempotent (seed stays pristine-tracked, no spurious update)', async () => {
            await rm(join(root, 'src'), {recursive: true, force: true})
            await mkdir(join(root, 'app'), {recursive: true})
            await writeFile(join(root, 'app', 'page.ts'), 'export const p = 1\n', 'utf8')
            await runScaffold(baseArgs())
            const second = await runScaffold(baseArgs())
            expect(second.files_updated).toEqual([])
            expect(second.files_present).toContain('.stryker.config.json')
            expect(second.files_present).toContain('.github/workflows/mutation-nightly.yml')
        })
    })
})

describe('scaffoldCommand.run', () => {
    it('--help returns OK', async () => {
        const out: string[] = []
        const spy = (c: unknown): boolean => (out.push(String(c)), true)
        const orig = process.stdout.write.bind(process.stdout)
        ;(process.stdout as unknown as {write: typeof spy}).write = spy
        try {
            expect(await scaffoldCommand.run(['--help'])).toBe(EXIT.OK)
        } finally {
            process.stdout.write = orig
        }
        expect(out.join('')).toMatch(/factory scaffold/)
    })

    it("--waive with anything but 'mutation'/'coverage' is a USAGE error", async () => {
        const err: string[] = []
        const spy = (c: unknown): boolean => (err.push(String(c)), true)
        const orig = process.stderr.write.bind(process.stderr)
        ;(process.stderr as unknown as {write: typeof spy}).write = spy
        try {
            expect(await scaffoldCommand.run(['--waive', 'lint'])).toBe(EXIT.USAGE)
        } finally {
            process.stderr.write = orig
        }
        expect(err.join('')).toMatch(/--waive accepts only 'mutation' or 'coverage'/)
    })

    it('--waive coverage passes the allowlist (fails later on the malformed --repo, not on --waive)', async () => {
        const err: string[] = []
        const spy = (c: unknown): boolean => (err.push(String(c)), true)
        const orig = process.stderr.write.bind(process.stderr)
        ;(process.stderr as unknown as {write: typeof spy}).write = spy
        try {
            expect(await scaffoldCommand.run(['--waive', 'coverage', '--repo', 'no-slash'])).toBe(EXIT.USAGE)
        } finally {
            process.stderr.write = orig
        }
        expect(err.join('')).not.toMatch(/--waive accepts only/)
    })

    it('a malformed --repo is a USAGE error', async () => {
        const err: string[] = []
        const spy = (c: unknown): boolean => (err.push(String(c)), true)
        const orig = process.stderr.write.bind(process.stderr)
        ;(process.stderr as unknown as {write: typeof spy}).write = spy
        try {
            expect(await scaffoldCommand.run(['--repo', 'no-slash'])).toBe(EXIT.USAGE)
        } finally {
            process.stderr.write = orig
        }
        expect(err.join('')).toMatch(/owner.*name/i)
    })
})

describe('resolveScaffoldRepo (auto-derive --repo from origin)', () => {
    function gitWithOrigin(slug: string | null): FakeGitClient {
        const git = new FakeGitClient()
        if (slug !== null) {
            git.setRemoteUrl('origin', `git@github.com:${slug}.git`)
        }
        return git
    }

    it('no --repo flag → derives owner/name from the origin remote', async () => {
        const {owner, repo} = await resolveScaffoldRepo(parseArgs(['--provision'], {booleans: ['provision']}), {
            gitClient: gitWithOrigin('acme/widgets'),
            cwd: '/wherever',
        })
        expect(owner).toBe('acme')
        expect(repo).toBe('widgets')
    })

    it('an explicit --repo that MISMATCHES the origin fails LOUD naming both', async () => {
        await expect(
            resolveScaffoldRepo(parseArgs(['--repo', 'acme/other']), {
                gitClient: gitWithOrigin('acme/widgets'),
                cwd: '/wherever',
            })
        ).rejects.toThrow(/acme\/other.*acme\/widgets|acme\/widgets.*acme\/other/s)
    })

    it('no --repo and NO origin → fails LOUD telling the user to pass --repo', async () => {
        await expect(
            resolveScaffoldRepo(parseArgs([]), {gitClient: gitWithOrigin(null), cwd: '/wherever'})
        ).rejects.toThrow(/--repo/)
    })
})

describe('dependency-cruiser template content', () => {
    it('seeds the architectural boundary rules, incl. lib-not-to-app + components-no-app', async () => {
        const cjs = await readFile(join(resolveTemplatesDir(), '.dependency-cruiser.cjs'), 'utf8')
        expect(cjs).toContain('lib-not-to-app')
        expect(cjs).toContain('components-no-app')
        // The exemption that keeps Next.js server actions a legal cross-layer boundary.
        expect(cjs).toContain('^src/app/actions')
    })
})

describe('runScaffold package-manager refusals', () => {
    it.each(['yarn.lock', 'bun.lockb', 'bun.lock'])('refuses a %s-only repo and writes nothing', async (lockfile) => {
        await writeFile(join(root, lockfile), '', 'utf8')
        const before = await treeHashes(root)
        await expect(runScaffold(scaffoldOptions())).rejects.toThrow(
            new RegExp(`unsupported package manager: found ${lockfile.replace('.', '\\.')}`)
        )
        expect(await treeHashes(root)).toEqual(before)
    })

    it('scaffolds as npm when package-lock.json sits beside yarn.lock', async () => {
        await writeFile(join(root, 'yarn.lock'), '', 'utf8')
        await writeFile(join(root, 'package-lock.json'), '{}\n', 'utf8')
        expect((await runScaffold(scaffoldOptions())).stack).toBe('npm')
    })

    it.each([undefined, 'npm@10.0.0'])('refuses pnpm without a pnpm packageManager (%s)', async (value) => {
        await writeFile(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n", 'utf8')
        if (value !== undefined) {
            await setPackageManager(root, value)
        }
        const before = await treeHashes(root)
        await expect(runScaffold(scaffoldOptions())).rejects.toThrow(
            /no "packageManager": "pnpm@<version>"[\s\S]*corepack use/
        )
        expect(await treeHashes(root)).toEqual(before)
    })
})

describe('retired shard node test', () => {
    const rel = '.github/scripts/shard-mutation-scope.node-test.mjs'
    const path = (): string => join(root, ...rel.split('/'))
    const lockPath = (): string => join(root, '.factory', 'scaffold.lock')
    const readLock = async (): Promise<{managed: Record<string, string>}> =>
        JSON.parse(await readFile(lockPath(), 'utf8')) as {managed: Record<string, string>}

    /** An rc.16-scaffolded repo: the node test on disk, optionally tracked in the lock. */
    async function plantRetired(content: string, lockHash: string | null): Promise<void> {
        await runScaffold(scaffoldOptions())
        await writeFile(path(), content, 'utf8')
        if (lockHash !== null) {
            const lock = JSON.parse(await readFile(lockPath(), 'utf8')) as {managed: Record<string, string>}
            lock.managed[rel] = lockHash
            await writeFile(lockPath(), JSON.stringify(lock, null, 2) + '\n', 'utf8')
        }
    }

    it('removes a pristine copy, drops its lock entry, and is a no-op afterwards', async () => {
        await plantRetired('// rc.16 node test\n', sha256Hex('// rc.16 node test\n'))
        const report = await runScaffold(scaffoldOptions())
        expect(report.files_removed).toEqual([rel])
        expect(existsSync(path())).toBe(false)
        expect((await readLock()).managed).not.toHaveProperty(rel)

        const again = await runScaffold(scaffoldOptions())
        expect(again.files_removed).toEqual([])
    })

    it('leaves an edited copy in place, drops its lock entry, and says so without refusing', async () => {
        await plantRetired('// edited by hand\n', sha256Hex('// rc.16 node test\n'))
        const cap = captureStream(process.stderr)
        let report
        try {
            report = await runScaffold(scaffoldOptions())
        } finally {
            cap.restore()
        }
        expect(report.files_removed).toEqual([])
        expect(await readFile(path(), 'utf8')).toBe('// edited by hand\n')
        expect((await readLock()).managed).not.toHaveProperty(rel)
        expect(cap.read()).toContain(`${rel} is no longer managed by Factory and was left in place`)
    })

    it('ignores a copy with no lock entry', async () => {
        await plantRetired('// untracked\n', null)
        const cap = captureStream(process.stderr)
        let report
        try {
            report = await runScaffold(scaffoldOptions())
        } finally {
            cap.restore()
        }
        expect(report.files_removed).toEqual([])
        expect(await readFile(path(), 'utf8')).toBe('// untracked\n')
        expect(cap.read()).not.toContain('no longer managed by Factory')
    })

    it('--dry-run plans the removal and writes nothing', async () => {
        await plantRetired('// rc.16 node test\n', sha256Hex('// rc.16 node test\n'))
        const before = await treeHashes(root)
        const recorder = new RecordingWriter()
        await runScaffold(scaffoldOptions({writer: recorder}))
        expect(await treeHashes(root)).toEqual(before)
        expect(await describePlan(root, recorder)).toMatch(
            /^remove \.github\/scripts\/shard-mutation-scope\.node-test\.mjs$/m
        )
    })
})

describe('runScaffold --dry-run', () => {
    /** Paths whose bytes differ between two tree snapshots (added, changed or removed). */
    function changed(before: Record<string, string>, after: Record<string, string>): string[] {
        const keys = new Set([...Object.keys(before), ...Object.keys(after)])
        return [...keys].filter((k) => before[k] !== after[k]).sort()
    }

    /** The planned paths the real run would change on disk. */
    async function plannedChanges(recorder: RecordingWriter): Promise<string[]> {
        const out: string[] = []
        for (const [path, content] of recorder.planned) {
            const onDisk = existsSync(path) ? await readFile(path, 'utf8') : null
            if (onDisk !== content) {
                out.push(relative(root, path))
            }
        }
        return out.sort()
    }

    it('writes nothing on a fresh repo and plans exactly what the real run writes', async () => {
        const before = await treeHashes(root)
        const recorder = new RecordingWriter()
        const cap = captureStream(process.stderr)
        try {
            await runScaffold(scaffoldOptions({writer: recorder, pluginVersion: '9.9.9'}))
        } finally {
            cap.restore()
        }
        expect(cap.read()).not.toMatch(/\bwrote\b/)
        expect(await treeHashes(root)).toEqual(before)
        const planned = await plannedChanges(recorder)
        expect(await describePlan(root, recorder)).toMatch(/^create \.factory\/gates\.json$/m)

        await runScaffold(scaffoldOptions({pluginVersion: '9.9.9'}))
        const after = await treeHashes(root)
        expect(planned).toEqual(changed(before, after))
        for (const [path, content] of recorder.planned) {
            expect(await readFile(path, 'utf8')).toBe(content)
        }
    })

    it('on a scaffolded repo, lists only the moved managed file with a diff and writes nothing', async () => {
        await runScaffold(scaffoldOptions())
        const mutated = await mkdtemp(join(tmpdir(), 'factory-templates-'))
        try {
            await cp(templatesDir, mutated, {recursive: true})
            const rel = '.github/scripts/shard-mutation-scope.mjs'
            await writeFile(join(mutated, ...rel.split('/')), '// v2 shard helper\n', 'utf8')
            const before = await treeHashes(root)
            const recorder = new RecordingWriter()
            await runScaffold(scaffoldOptions({templatesDir: mutated, writer: recorder}))
            expect(await treeHashes(root)).toEqual(before)
            // The statusline command follows the (copied) plugin root, so the local settings move too.
            expect(await plannedChanges(recorder)).toEqual([
                '.claude/settings.local.json',
                '.factory/scaffold.lock',
                rel,
            ])
            const plan = await describePlan(root, recorder)
            expect(plan).toMatch(new RegExp(`^update ${rel.replaceAll('.', '\\.')}$`, 'm'))
            expect(plan).toContain('+// v2 shard helper')
            // A file whose bytes already match is never written, so it is not in the plan.
            expect(plan).not.toMatch(/^\w+ \.github\/workflows\/quality-gate\.yml$/m)
        } finally {
            await rm(mutated, {recursive: true, force: true})
        }
    })

    it('reports insufficient protection instead of refusing, and never provisions', async () => {
        const gh = new FakeGhClient()
        const before = await treeHashes(root)
        const report = await runScaffold(
            scaffoldOptions({ghClient: gh, provision: true, writer: new RecordingWriter()})
        )
        expect(report.protection.refusal).toMatch(/no branch protection is configured/)
        expect(report.protection.provisioned).toBe(false)
        expect(gh.protectionPuts).toEqual([])
        expect(await treeHashes(root)).toEqual(before)
    })
})

describe('hasActiveFeatureRun (the --provision active-run guard, D74)', () => {
    let dataDir: string
    beforeEach(async () => {
        dataDir = await mkdtemp(join(tmpdir(), 'scaffold-active-run-'))
    })
    afterEach(async () => {
        await rm(dataDir, {recursive: true, force: true})
    })

    it('detects a non-terminal v2 run for the repo', async () => {
        await new FeatureStore(dataDir).write(featureRunFixture({repo: 'acme/widgets', status: 'parked'}))
        await expect(hasActiveFeatureRun(dataDir, 'acme/widgets')).resolves.toBe(true)
    })

    it('ignores a terminal run for the repo', async () => {
        await new FeatureStore(dataDir).write(featureRunFixture({repo: 'acme/widgets', status: 'ready-for-review'}))
        await expect(hasActiveFeatureRun(dataDir, 'acme/widgets')).resolves.toBe(false)
    })

    it("ignores another repo's active run", async () => {
        await new FeatureStore(dataDir).write(featureRunFixture({repo: 'acme/other'}))
        await expect(hasActiveFeatureRun(dataDir, 'acme/widgets')).resolves.toBe(false)
    })

    it('is false when no v2 run store exists', async () => {
        await expect(hasActiveFeatureRun(dataDir, 'acme/widgets')).resolves.toBe(false)
    })
})
