/**
 * E1 (F-perm) — TARGET-repo `.claude/settings.json` + `.claude/settings.local.json`
 * emit + idempotent merge (Decision 17, corrected).
 *
 * `factory scaffold` calls {@link ensureTargetSettings} so an interactive
 * `/factory:run` in the scaffolded repo runs the CLI + agents WITHOUT a
 * permission prompt per call. It writes (or non-destructively MERGES into) TWO
 * files, split by what is safe to commit:
 *   - `.claude/settings.json` (COMMITTED): only forces `worktree.baseRef: "head"`
 *     (the staging-determinism invariant, Decision 12) and strips dead path-form
 *     `Write(...)` rules. It never gains allow rules: scaffold re-runs before every
 *     run, and repos that keep allow rules out of git had to remove them each time.
 *   - `.claude/settings.local.json` (GITIGNORED, per-machine): unions
 *     {@link targetBaseAllowlist} (package-manager tailored) + the baked, TILDE-form
 *     data-dir allow globs (from {@link buildTargetDataDirRules}) into
 *     `permissions.allow`, and holds the factory-managed
 *     `permissions.additionalDirectories` entry, ALWAYS ABSOLUTE. Claude Code does
 *     not expand `~/` there (verified live: the tilde form left the
 *     working-directory-boundary prompt firing on task-worktree writes,
 *     run-20260630-095544), so this entry necessarily leaks `$HOME`/username and
 *     is wrong on any other machine/CI — it must never land in the committed file.
 *     It also sets `statusLine` to this plugin's `factory statusline` (by absolute
 *     path), `env.FACTORY_DATA_DIR`, and `env.FACTORY_ORIGINAL_STATUSLINE` when the
 *     user has a statusline of their own, which `factory statusline` then chains.
 * Both merges leave every other user key untouched; the committed file never gains
 * a `statusLine`.
 *
 * Why this allow-list and not a coarse `Bash(*)`: a human is present (Decision 17
 * "Scope"). We grant the concrete command families the pipeline genuinely invokes —
 * the `factory` CLI, git/gh plumbing, the agent tools, and the data-dir reads/writes —
 * and nothing wider; a human approves anything the pipeline didn't anticipate.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- fs seam: paths are internal derived run/spec/state/repo paths, never external input; runtime write-danger is covered by the TCB write-deny hook */
import {mkdir, readFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {join} from 'node:path'

import {atomicWriteFile} from '../../shared/atomic-write.js'
import {stringifyJson} from '../../shared/json.js'
import {createLogger} from '../../shared/logging.js'
import {tildeShorten} from '../../shared/paths.js'

const log = createLogger('cli:target-settings')

/**
 * The data-dir- and package-manager-INDEPENDENT part of the permission allow-list
 * an interactive factory run needs in the TARGET repo. Each entry maps to a
 * concrete pipeline action:
 *
 *   - `Bash(factory:*)`        — the runner shells `factory next-action/…`.
 *   - `Bash(git:*)` / `Bash(gh:*)` — preflight `git rev-parse`, reviewer
 *                                 `git -C <wt> diff`, scaffold's `gh repo view`,
 *                                 plus producers' commit/branch plumbing.
 *   - `Read`/`Write`/`Edit`/`Grep`/`Glob`/`Agent` — the agent tools every
 *                                 producer + reviewer (and the runner's
 *                                 Agent() spawns) use.
 *
 * The package-manager rule (producers run the project test runner) is added by
 * {@link targetBaseAllowlist}. The data-dir-SCOPED rules (`Read|Edit(<data-dir>/**)`)
 * are baked per-install by {@link buildTargetDataDirRules} (see below for why).
 */
export const FACTORY_TARGET_BASE_ALLOWLIST: readonly string[] = [
    'Bash(factory:*)',
    'Bash(git:*)',
    'Bash(gh:*)',
    'Read',
    'Write',
    'Edit',
    'Grep',
    'Glob',
    'Agent',
]

/** The base allow-list for the repo's lockfile-detected package manager. */
export function targetBaseAllowlist(packageManager: 'pnpm' | 'npm'): readonly string[] {
    const manager = packageManager === 'pnpm' ? ['Bash(pnpm:*)'] : ['Bash(npm:*)', 'Bash(npx:*)']
    return [...FACTORY_TARGET_BASE_ALLOWLIST, ...manager]
}

/**
 * The verbs scoped to the data dir in the baked `Read|Edit(<dir>/**)` rules.
 * No `Write`: Claude Code's file permission checks match only `Edit(path)` rules
 * (they cover ALL file-editing tools); a path-form `Write(...)` rule is dead and
 * triggers a session-start warning.
 */
const DATA_DIR_VERBS = ['Read', 'Edit'] as const

/** Path-form `Write(...)` rules — dead (see {@link DATA_DIR_VERBS}), stripped on merge. */
const DEAD_WRITE_RULE = /^Write\(.+\)$/

/**
 * The baked, per-install data-dir permission strings. Built from the CLI-resolved
 * canonical data dir (which already CORRECTS the foreign-plugin env-var leak via
 * `resolveDataDir`), NOT from the runtime `${CLAUDE_PLUGIN_DATA}` placeholder — so
 * the rules keep matching even when another plugin has hijacked the env var.
 */
export interface TargetDataDirRules {
    /**
     * Base path for the `Read|Edit(<base>/**)` allow globs. The `~`-tilde
     * form when the data dir is under `$HOME` (git-safe in a committed
     * `.claude/settings.json` — no username leaked; Claude Code expands `~/` in
     * Read/Write/Edit globs), else the absolute path.
     */
    readonly allowGlobBase: string
    /**
     * The `permissions.additionalDirectories` value — ALWAYS the absolute path.
     * Claude Code does not expand `~/` in `additionalDirectories` (verified live:
     * the tilde form left the working-directory-boundary prompt firing on task
     * worktree writes, run-20260630-095544), so this entry trades the `$HOME`
     * leak for a rule that actually matches.
     */
    readonly additionalDir: string
}

/**
 * Build the {@link TargetDataDirRules} for a CLI-resolved data dir. The allow
 * globs prefer the `~`-tilde form (documented to expand; keeps a committed target
 * `.claude/settings.json` free of `$HOME`), falling back to the absolute path when
 * the data dir is outside `$HOME` (e.g. a custom `CLAUDE_PLUGIN_DATA`).
 * `additionalDir` is ALWAYS absolute — see {@link TargetDataDirRules.additionalDir}.
 */
export function buildTargetDataDirRules(opts: {
    /** The absolute, canonical data dir (from `resolveDataDir()`). */
    readonly dataDir: string
    /** `$HOME`, for the tilde shortening. */
    readonly home: string
}): TargetDataDirRules {
    return {
        allowGlobBase: tildeShorten(opts.dataDir, opts.home),
        additionalDir: opts.dataDir,
    }
}

/** The baked `Read|Edit(<base>/**)` allow rules for a resolved dir. */
function dataDirAllowRules(allowGlobBase: string): string[] {
    return DATA_DIR_VERBS.map((verb) => `${verb}(${allowGlobBase}/**)`)
}

/** `factory statusline` by absolute path: plugin `bin/` is documented on the Bash tool's PATH only. */
export function factoryStatusLineCommand(pluginRoot: string): string {
    return `${pluginRoot}/bin/factory statusline`
}

function tildeExpand(value: string, home: string): string {
    return value.startsWith('~') ? home + value.slice(1) : value
}

/** Any version's `.../bin/factory statusline`: chaining one would recurse. */
function isFactoryStatusLine(command: string, home: string): boolean {
    const [path = '', sub] = tildeExpand(command.trim(), home).split(/\s+/)
    return (path === 'factory' || path.endsWith('/bin/factory')) && sub === 'statusline'
}

function statusLineCommandOf(settings: Record<string, unknown>): string | undefined {
    const command = isObject(settings.statusLine) ? settings.statusLine.command : undefined
    return typeof command === 'string' && command.trim().length > 0 ? command : undefined
}

/**
 * The user's own statusline to chain: the first non-Factory command among the local
 * file's statusLine, its previously chained original, the committed file and the
 * user's settings. Tilde-expanded, because it runs through a shell from any cwd.
 */
export function userStatusLine(candidates: readonly (string | undefined)[], home: string): string | undefined {
    const own = candidates.find((c) => c !== undefined && c.trim().length > 0 && !isFactoryStatusLine(c, home))
    return own === undefined ? undefined : tildeExpand(own.trim(), home)
}

/**
 * Point the local file's `statusLine` at `command` and set the two env keys the
 * statusline reads. Pure and idempotent; other `statusLine` and `env` keys are kept.
 */
export function mergeLocalStatusLine(
    existing: Record<string, unknown>,
    opts: {readonly command: string; readonly dataDir: string; readonly original: string | undefined}
): MergeResult {
    const settings: Record<string, unknown> = structuredClone(existing)
    const before = JSON.stringify([settings.statusLine, settings.env])
    const statusLine = isObject(settings.statusLine) ? settings.statusLine : {}
    settings.statusLine = {...statusLine, type: 'command', command: opts.command}
    const env = isObject(settings.env) ? settings.env : {}
    env.FACTORY_DATA_DIR = opts.dataDir
    if (opts.original === undefined) {
        delete env.FACTORY_ORIGINAL_STATUSLINE
    } else {
        env.FACTORY_ORIGINAL_STATUSLINE = opts.original
    }
    settings.env = env
    return {settings, changed: JSON.stringify([settings.statusLine, settings.env]) !== before}
}

/** Result of an idempotent {@link mergeTargetSettings}. */
export interface MergeResult {
    /** The merged settings object (a NEW object; the input is not mutated). */
    readonly settings: Record<string, unknown>
    /** Whether the merge actually altered anything (false ⇒ already complete). */
    readonly changed: boolean
}

/** On-disk merge result for one settings file (shared shape for the committed + local files). */
export interface EnsureFileResult extends MergeResult {
    /** Absolute path to the written file. */
    readonly path: string
    /** Whether the file did not exist before (a fresh emit vs. a merge). */
    readonly created: boolean
}

/** Result of {@link ensureTargetSettings} (the on-disk wrapper). */
export interface EnsureResult extends EnsureFileResult {
    /** The sibling, GITIGNORED `.claude/settings.local.json` (allow rules + additionalDirectories). */
    readonly local: EnsureFileResult
}

function isObject(v: unknown): v is Record<string, unknown> {
    return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** String entries of `permissions.allow`, or `[]` when absent/malformed. */
function allowEntries(permissions: Record<string, unknown>): string[] {
    return Array.isArray(permissions.allow) ? permissions.allow.filter((e): e is string => typeof e === 'string') : []
}

/**
 * Force `worktree.baseRef:"head"` in `existing` (the COMMITTED `.claude/settings.json`)
 * and strip any dead path-form `Write(...)` allow rule an older scaffold baked
 * ({@link DEAD_WRITE_RULE} — bare `Write` is kept). Adds NO allow rule and removes
 * nothing else, so a committed file that keeps allow rules out stays untouched.
 * Pure: clones the input and never mutates it. Idempotent.
 *
 * Deliberately does NOT touch `permissions.additionalDirectories` — that entry is
 * always absolute (never tilde-expanded by Claude Code) and so must never land in
 * this COMMITTED file; see {@link mergeLocalSettings}.
 */
export function mergeTargetSettings(existing: Record<string, unknown>): MergeResult {
    // Structured clone so the caller's object is never mutated (test isolation +
    // safe re-merge of an already-merged object).
    const settings: Record<string, unknown> = structuredClone(existing)
    let changed = false

    if (isObject(settings.permissions) && Array.isArray(settings.permissions.allow)) {
        const currentAllow = allowEntries(settings.permissions)
        const keptAllow = currentAllow.filter((e) => !DEAD_WRITE_RULE.test(e))
        if (keptAllow.length !== currentAllow.length) {
            settings.permissions.allow = keptAllow
            changed = true
        }
    }

    // worktree.baseRef: "head" — the staging-determinism invariant. Only mutate when
    // baseRef is not already "head": bind the (possibly fresh) worktree object AND
    // flip baseRef together inside the change branch, so an existing `{baseRef:"head"}`
    // is a true no-op (no redundant self-assignment).
    const worktree = isObject(settings.worktree) ? settings.worktree : {}
    if (worktree.baseRef !== 'head') {
        worktree.baseRef = 'head'
        settings.worktree = worktree
        changed = true
    }

    return {settings, changed}
}

/**
 * Entries in `permissions.additionalDirectories` considered factory-managed and
 * eligible for pruning: the raw `${CLAUDE_PLUGIN_DATA}` placeholder some older
 * scaffold left literally (never resolved), the tilde form (never valid here —
 * Claude Code doesn't expand `~/` in `additionalDirectories`), and a
 * previously-baked absolute path that may no longer match after a data-dir move.
 * Anything else is a user's own entry and is preserved verbatim.
 */
function staleLocalDirs(dataDirRules: TargetDataDirRules): Set<string> {
    return new Set(['${CLAUDE_PLUGIN_DATA}', dataDirRules.allowGlobBase, dataDirRules.additionalDir])
}

/**
 * Merge the factory permission rules into `existing` (the target repo's GITIGNORED
 * `.claude/settings.local.json`):
 *   - `permissions.allow` UNIONS {@link targetBaseAllowlist} for `packageManager`
 *     + the baked data-dir rules: user entries first, additions appended, nothing
 *     removed.
 *   - `permissions.additionalDirectories` is prune-then-add: strips any
 *     {@link staleLocalDirs} entry, then appends the current absolute
 *     `dataDirRules.additionalDir`. User-added directories are kept, in place.
 * Pure: clones the input and never mutates it. Idempotent: a second merge against
 * its own output reports `changed:false`.
 */
export function mergeLocalSettings(
    existing: Record<string, unknown>,
    dataDirRules: TargetDataDirRules,
    packageManager: 'pnpm' | 'npm'
): MergeResult {
    const settings: Record<string, unknown> = structuredClone(existing)
    const permissions = isObject(settings.permissions) ? settings.permissions : {}
    let changed = false

    const currentAllow = allowEntries(permissions)
    const have = new Set(currentAllow)
    const additions = [...targetBaseAllowlist(packageManager), ...dataDirAllowRules(dataDirRules.allowGlobBase)].filter(
        (e) => !have.has(e)
    )
    if (additions.length > 0) {
        permissions.allow = [...currentAllow, ...additions]
        changed = true
    }

    const currentDirs = Array.isArray(permissions.additionalDirectories)
        ? permissions.additionalDirectories.filter((e): e is string => typeof e === 'string')
        : []
    const stale = staleLocalDirs(dataDirRules)
    const nextDirs = [...currentDirs.filter((e) => !stale.has(e)), dataDirRules.additionalDir]
    if (JSON.stringify(nextDirs) !== JSON.stringify(currentDirs)) {
        permissions.additionalDirectories = nextDirs
        changed = true
    }

    // Attach a possibly fresh permissions object only when either part changed.
    if (changed) {
        settings.permissions = permissions
    }
    return {settings, changed}
}

/**
 * Read + parse an existing settings JSON file, if present. Valid-JSON-but-not-an-object
 * content (array / number / string) is treated as absent — we're about to write a
 * merged settings object, which REPLACES the file, so warn loudly that the
 * overwrite is destructive (the non-JSON case already throws via `JSON.parse`;
 * this is the silently-coerced gap). Shared by the committed + local files.
 */
/** The user's `~/.claude/settings.json`, read only for its statusLine: unreadable reads as `{}`. */
async function readUserSettings(home: string): Promise<Record<string, unknown>> {
    try {
        return await readExistingSettings(join(home, '.claude', 'settings.json'))
    } catch (error) {
        log.warn(`~/.claude/settings.json is unreadable; no user statusline to chain: ${(error as Error).message}`)
        return {}
    }
}

async function readExistingSettings(path: string): Promise<Record<string, unknown>> {
    if (!existsSync(path)) {
        return {}
    }
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = raw.trim().length > 0 ? JSON.parse(raw) : {}
    if (isObject(parsed)) {
        return parsed
    }
    log.warn(
        `${path} is valid JSON but not an object (${
            Array.isArray(parsed) ? 'array' : typeof parsed
        }); replacing it with the factory settings object`
    )
    return {}
}

/**
 * Read the target repo's `.claude/settings.json` + `.claude/settings.local.json`
 * (if any), merge the factory rules into each, and write back atomically. Creates
 * `.claude/` as needed. Idempotent: a second call reports `changed:false` on both
 * and rewrites nothing.
 *
 * The split (Decision 17, corrected and amended 2026-11-13): `.claude/settings.json`
 * is COMMITTED (`worktree.baseRef` only, via {@link mergeTargetSettings});
 * `.claude/settings.local.json` is GITIGNORED and per-machine (the allow-list, the
 * tilde-form data-dir globs and the absolute `additionalDirectories` entry, via
 * {@link mergeLocalSettings}) — Claude Code doesn't expand `~/` in
 * `additionalDirectories`, so that entry leaks `$HOME`/username and must never be
 * committed.
 *
 * @param opts.targetRoot   The target repo working tree.
 * @param opts.dataDirRules The baked, CLI-resolved data-dir permission rules
 *   (from {@link buildTargetDataDirRules}). REQUIRED — there is no placeholder
 *   fallback by design, so a misresolved dir fails loud instead of silently
 *   re-emitting the broken `${CLAUDE_PLUGIN_DATA}` rule.
 * @param opts.packageManager Lockfile-detected package manager; picks the
 *   `Bash(pnpm:*)` vs `Bash(npm:*)`/`Bash(npx:*)` allow rules.
 * @param opts.pluginRoot This plugin's root; the statusLine runs its `bin/factory`.
 * @param opts.home `$HOME`, for the user's settings and tilde expansion.
 */
export async function ensureTargetSettings(opts: {
    readonly targetRoot: string
    readonly dataDirRules: TargetDataDirRules
    readonly packageManager: 'pnpm' | 'npm'
    readonly pluginRoot: string
    readonly home: string
}): Promise<EnsureResult> {
    const dir = join(opts.targetRoot, '.claude')
    const path = join(dir, 'settings.json')
    const localPath = join(dir, 'settings.local.json')
    const created = !existsSync(path)
    const localCreated = !existsSync(localPath)

    const [existing, existingLocal, user] = await Promise.all([
        readExistingSettings(path),
        readExistingSettings(localPath),
        readUserSettings(opts.home),
    ])
    const {settings, changed} = mergeTargetSettings(existing)
    const permissions = mergeLocalSettings(existingLocal, opts.dataDirRules, opts.packageManager)
    const chainedBefore = isObject(existingLocal.env) ? existingLocal.env.FACTORY_ORIGINAL_STATUSLINE : undefined
    const original = userStatusLine(
        [
            statusLineCommandOf(existingLocal),
            typeof chainedBefore === 'string' ? chainedBefore : undefined,
            statusLineCommandOf(existing),
            statusLineCommandOf(user),
        ],
        opts.home
    )
    const statusLine = mergeLocalStatusLine(permissions.settings, {
        command: factoryStatusLineCommand(opts.pluginRoot),
        dataDir: opts.dataDirRules.additionalDir,
        original,
    })
    const localSettings = statusLine.settings
    const localChanged = permissions.changed || statusLine.changed

    // Write when creating OR when the merge altered something. A no-op merge of an
    // existing file leaves the file byte-for-byte untouched (idempotent on disk).
    if (created || changed || localCreated || localChanged) {
        await mkdir(dir, {recursive: true})
    }
    if (created || changed) {
        await atomicWriteFile(path, stringifyJson(settings))
    }
    if (localCreated || localChanged) {
        await atomicWriteFile(localPath, stringifyJson(localSettings))
    }

    return {
        settings,
        changed,
        created,
        path,
        local: {settings: localSettings, changed: localChanged, created: localCreated, path: localPath},
    }
}
