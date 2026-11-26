/**
 * Tests for the E1 (F-perm) target-repo settings emit + merge — SPLIT across two
 * files (Decision 17, corrected):
 *
 *   - `.claude/settings.json` (COMMITTED, git-safe): only worktree.baseRef:"head"
 *     (plus stripping dead path-form `Write(...)` rules). It never gains allow
 *     rules or `permissions.additionalDirectories`.
 *   - `.claude/settings.local.json` (GITIGNORED, per-machine): the factory allow
 *     rules (package-manager tailored) + the BAKED TILDE-form data-dir allow
 *     globs, unioned; and the ABSOLUTE baked `additionalDirectories` entry,
 *     prune-then-add — any stale factory-managed entry (a literal
 *     `${CLAUDE_PLUGIN_DATA}` placeholder, a tilde form, or a previously-baked
 *     path that moved) is stripped and replaced; the user's own entries are kept.
 *
 * `ensureTargetSettings` writes (or idempotently MERGES into) both, so an
 * interactive `/factory:run` stops prompting per call. Invariants under test:
 *   - emit: a fresh repo gets both files with the invariants above.
 *   - NO literal `${CLAUDE_PLUGIN_DATA}` placeholder is ever emitted (it does not
 *     resolve — env-var interpolation is undocumented and the var is hijackable).
 *   - NO statusLine (would clobber the user's own statusline — E2 territory).
 *   - merge: existing files keep the user's other keys; the local allow-list is
 *     UNIONed (no duplicates, nothing removed); worktree.baseRef is set;
 *     additionalDirectories is prune-then-add (see {@link mergeLocalSettings}).
 *   - idempotent: re-running reports "present", makes no further change to
 *     either file.
 */
import {mkdtemp, rm, readFile, writeFile, mkdir} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import fc from 'fast-check'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'

import {
    FACTORY_TARGET_BASE_ALLOWLIST,
    targetBaseAllowlist,
    buildTargetDataDirRules,
    mergeTargetSettings,
    mergeLocalSettings,
    ensureTargetSettings,
    factoryStatusLineCommand,
    mergeLocalStatusLine,
    userStatusLine,
    type TargetDataDirRules,
} from './target-settings.js'

// A data dir UNDER $HOME → the baked rules use the git-safe tilde form. This is
// the canonical shape `resolveDataDir()` produces (corrects the env-var leak).
const HOME = '/Users/jo'
const DATA_DIR = '/Users/jo/.claude/plugins/data/factory-jfa94'
const TILDE_BASE = '~/.claude/plugins/data/factory-jfa94'
const RULES: TargetDataDirRules = buildTargetDataDirRules({dataDir: DATA_DIR, home: HOME})

const BAKED_ALLOW = [`Read(${TILDE_BASE}/**)`, `Edit(${TILDE_BASE}/**)`]

let root: string

beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'factory-target-settings-'))
})

afterEach(async () => {
    await rm(root, {recursive: true, force: true})
})

const settingsPath = (): string => join(root, '.claude', 'settings.json')
const localSettingsPath = (): string => join(root, '.claude', 'settings.local.json')

async function readSettings(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(settingsPath(), 'utf8')) as Record<string, unknown>
}

async function readLocalSettings(): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(localSettingsPath(), 'utf8')) as Record<string, unknown>
}

const PLUGIN_ROOT = '/Users/jo/.claude/plugins/cache/jfa94/factory/2.0.0'
const OURS = `${PLUGIN_ROOT}/bin/factory statusline`
const homeDir = (): string => join(root, 'home')
const opts = () => ({
    targetRoot: root,
    dataDirRules: RULES,
    packageManager: 'pnpm' as const,
    pluginRoot: PLUGIN_ROOT,
    home: homeDir(),
})

async function writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(join(path, '..'), {recursive: true})
    await writeFile(path, JSON.stringify(value), 'utf8')
}

describe('FACTORY_TARGET_BASE_ALLOWLIST', () => {
    it('covers the factory CLI, git/gh, and the agent tools', () => {
        // The pipeline shells `factory <subcommand>` and runs git/gh; reviewers and
        // producers use the agent tools.
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Bash(factory:*)')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Bash(git:*)')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Bash(gh:*)')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Agent')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Read')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Write')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Edit')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Grep')
        expect(FACTORY_TARGET_BASE_ALLOWLIST).toContain('Glob')
    })

    it('carries NO data-dir-scoped rule (those are baked per-install, not constant)', () => {
        // The data-dir globs must come from buildTargetDataDirRules, never a literal
        // placeholder hard-coded into the base list.
        for (const entry of FACTORY_TARGET_BASE_ALLOWLIST) {
            expect(entry).not.toContain('${CLAUDE_PLUGIN_DATA}')
            expect(entry).not.toContain('/**')
        }
    })

    it('carries no statusLine rule (the statusLine is a local-file key, not an allow rule)', () => {
        for (const entry of FACTORY_TARGET_BASE_ALLOWLIST) {
            expect(entry.toLowerCase()).not.toContain('statusline')
        }
    })

    it('has no duplicate entries', () => {
        expect(new Set(FACTORY_TARGET_BASE_ALLOWLIST).size).toBe(FACTORY_TARGET_BASE_ALLOWLIST.length)
    })

    it('carries no package-manager rule (those follow the detected package manager)', () => {
        expect(FACTORY_TARGET_BASE_ALLOWLIST.filter((e) => /^Bash\(np[mx]:|^Bash\(pnpm:/.test(e))).toEqual([])
    })
})

describe('targetBaseAllowlist', () => {
    it('pnpm: the shared list plus Bash(pnpm:*), and no npm/npx rule', () => {
        const list = targetBaseAllowlist('pnpm')
        expect(list).toEqual([...FACTORY_TARGET_BASE_ALLOWLIST, 'Bash(pnpm:*)'])
    })

    it('npm: the shared list plus the npm and npx rules, and no pnpm rule', () => {
        const list = targetBaseAllowlist('npm')
        expect(list).toEqual([...FACTORY_TARGET_BASE_ALLOWLIST, 'Bash(npm:*)', 'Bash(npx:*)'])
    })
})

describe('buildTargetDataDirRules', () => {
    it('uses the git-safe tilde form for the allow globs when the data dir is under $HOME', () => {
        expect(RULES.allowGlobBase).toBe(TILDE_BASE)
    })

    it('ALWAYS bakes additionalDir absolute — ~/ does not expand in additionalDirectories', () => {
        // Verified live: the tilde form left the working-directory-boundary prompt
        // firing on out-of-tree task-worktree writes (run-20260630-095544).
        expect(RULES.additionalDir).toBe(DATA_DIR)
    })

    it('falls back to the absolute path when the data dir is OUTSIDE $HOME', () => {
        const abs = buildTargetDataDirRules({dataDir: '/var/lib/factory-x', home: HOME})
        expect(abs.allowGlobBase).toBe('/var/lib/factory-x')
        expect(abs.additionalDir).toBe('/var/lib/factory-x')
    })
})

describe('mergeTargetSettings', () => {
    it('from empty: sets only worktree.baseRef:head — no permissions, no statusLine', () => {
        const {settings, changed} = mergeTargetSettings({})
        expect(changed).toBe(true)
        expect(settings).toEqual({worktree: {baseRef: 'head'}})
    })

    it("adds no allow rule and keeps the user's other keys", () => {
        const existing = {
            env: {MY_VAR: '1'},
            permissions: {allow: ['Bash(docker:*)'], deny: ['Bash(rm -rf /)']},
            worktree: {baseRef: 'fresh', other: 'keep-me'},
            statusLine: {type: 'command', command: 'my-own-statusline'},
        }
        const {settings} = mergeTargetSettings(existing)

        expect(settings.env).toEqual({MY_VAR: '1'})
        expect(settings.permissions).toEqual({allow: ['Bash(docker:*)'], deny: ['Bash(rm -rf /)']})
        const wt = settings.worktree as {baseRef: string; other: string}
        expect(wt.baseRef).toBe('head')
        expect(wt.other).toBe('keep-me')
        expect(settings.statusLine).toEqual({type: 'command', command: 'my-own-statusline'})
    })

    it('leaves factory entries an older scaffold committed in place (never removes them)', () => {
        const allow = ['Bash(factory:*)', 'Bash(npm:*)', `Read(${TILDE_BASE}/**)`]
        const {settings, changed} = mergeTargetSettings({permissions: {allow}, worktree: {baseRef: 'head'}})
        expect(changed).toBe(false)
        expect((settings.permissions as {allow: string[]}).allow).toEqual(allow)
    })

    it('is a no-op on a committed file that keeps allow rules out (permissions.deny + baseRef:head)', () => {
        const existing = {permissions: {deny: ['Read(.env)']}, worktree: {baseRef: 'head'}}
        const {settings, changed} = mergeTargetSettings(existing)
        expect(changed).toBe(false)
        expect(settings).toEqual(existing)
    })

    it('is idempotent: merging an already-merged settings reports no change', () => {
        const {settings: once} = mergeTargetSettings({})
        const {changed} = mergeTargetSettings(once)
        expect(changed).toBe(false)
    })

    it('strips a dead path-form Write(...) rule an older scaffold baked, keeping bare Write', () => {
        // Claude Code matches only Edit(path) rules for file-editing tools; a
        // Write(path) rule is dead and triggers a session-start warning.
        const existing = {
            permissions: {allow: ['Write', `Write(${TILDE_BASE}/**)`, 'Write(/tmp/**)']},
        }
        const {settings, changed} = mergeTargetSettings(existing)
        expect(changed).toBe(true)
        expect((settings.permissions as {allow: string[]}).allow).toEqual(['Write'])
    })

    it('NEVER writes permissions.additionalDirectories — that entry belongs ONLY in settings.local.json', () => {
        // additionalDirectories is always absolute (Claude Code never expands `~/`
        // there), so it would leak $HOME/username into a COMMITTED file. The
        // committed-file merge must not add one, nor touch an existing entry.
        expect(mergeTargetSettings({}).settings).not.toHaveProperty('permissions')

        const withStale = mergeTargetSettings({permissions: {additionalDirectories: ['/my/extra/dir']}}).settings
        expect((withStale.permissions as {additionalDirectories?: unknown}).additionalDirectories).toEqual([
            '/my/extra/dir',
        ])
    })

    it('reports changed when baseRef was not yet head', () => {
        const {changed, settings} = mergeTargetSettings({worktree: {baseRef: 'fresh'}})
        expect(changed).toBe(true)
        expect((settings.worktree as {baseRef: string}).baseRef).toBe('head')
    })

    it('REPLACES a non-object worktree value with a fresh {baseRef:head}', () => {
        // The worktree value is not an object (a corrupt/hand-edited settings): it must
        // be replaced wholesale, not merged onto. Covers the E3 fresh-object branch for
        // every non-object shape (string / null / array).
        for (const bad of ['foo', null, [1, 2]] as const) {
            const {changed, settings} = mergeTargetSettings({worktree: bad})
            expect(changed).toBe(true)
            expect(settings.worktree).toEqual({baseRef: 'head'})
        }
    })
})

describe('mergeLocalSettings', () => {
    it('from empty: declares the ABSOLUTE baked data dir in permissions.additionalDirectories', () => {
        // Absolute form only — `~/` does not expand in additionalDirectories.
        const {settings, changed} = mergeLocalSettings({}, RULES, 'pnpm')
        expect(changed).toBe(true)
        const dirs = (settings.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).toContain(DATA_DIR)
        expect(dirs).not.toContain(TILDE_BASE)
        expect(dirs).not.toContain('${CLAUDE_PLUGIN_DATA}')
    })

    it("unions additionalDirectories, preserving the user's own entries", () => {
        const existing = {permissions: {additionalDirectories: ['/my/extra/dir']}}
        const {settings, changed} = mergeLocalSettings(existing, RULES, 'pnpm')
        expect(changed).toBe(true)
        const dirs = (settings.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).toContain('/my/extra/dir') // user entry kept
        expect(dirs).toContain(DATA_DIR) // baked entry added
    })

    it('prunes a stale literal ${CLAUDE_PLUGIN_DATA} placeholder and bakes the resolved dir in its place', () => {
        const existing = {permissions: {additionalDirectories: ['${CLAUDE_PLUGIN_DATA}', '/my/extra/dir']}}
        const {settings, changed} = mergeLocalSettings(existing, RULES, 'pnpm')
        expect(changed).toBe(true)
        const dirs = (settings.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).not.toContain('${CLAUDE_PLUGIN_DATA}')
        expect(dirs).toContain(DATA_DIR)
        expect(dirs).toContain('/my/extra/dir') // unrelated user entry survives the prune
    })

    it('prunes a stale tilde-form entry (never valid here — additionalDirectories does not expand ~/)', () => {
        const existing = {permissions: {additionalDirectories: [TILDE_BASE]}}
        const {settings, changed} = mergeLocalSettings(existing, RULES, 'pnpm')
        expect(changed).toBe(true)
        const dirs = (settings.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).not.toContain(TILDE_BASE)
        expect(dirs).toEqual([DATA_DIR])
    })

    it('is idempotent: merging an already-merged settings reports no change + no dupes', () => {
        const {settings: once} = mergeLocalSettings({}, RULES, 'pnpm')
        const {settings: twice, changed} = mergeLocalSettings(once, RULES, 'pnpm')
        expect(changed).toBe(false)
        const dirs = (twice.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(new Set(dirs).size).toBe(dirs.length)
    })

    it('from empty: carries the pnpm allow rules + the baked data-dir globs', () => {
        const {settings} = mergeLocalSettings({}, RULES, 'pnpm')
        expect((settings.permissions as {allow: string[]}).allow).toEqual([
            ...targetBaseAllowlist('pnpm'),
            ...BAKED_ALLOW,
        ])
    })

    it('npm: carries the npm and npx rules and no pnpm rule', () => {
        const allow = (mergeLocalSettings({}, RULES, 'npm').settings.permissions as {allow: string[]}).allow
        expect(allow).toContain('Bash(npm:*)')
        expect(allow).toContain('Bash(npx:*)')
        expect(allow).not.toContain('Bash(pnpm:*)')
    })

    it('pnpm: carries Bash(pnpm:*) and neither the npm nor the npx rule', () => {
        const allow = (mergeLocalSettings({}, RULES, 'pnpm').settings.permissions as {allow: string[]}).allow
        expect(allow).toContain('Bash(pnpm:*)')
        expect(allow).not.toContain('Bash(npm:*)')
        expect(allow).not.toContain('Bash(npx:*)')
    })

    it('never emits a path-form Write(...) rule or the literal ${CLAUDE_PLUGIN_DATA}', () => {
        const {settings} = mergeLocalSettings({}, RULES, 'npm')
        const allow = (settings.permissions as {allow: string[]}).allow
        expect(allow.filter((e) => /^Write\(.+\)$/.test(e))).toEqual([])
        expect(JSON.stringify(settings)).not.toContain('${CLAUDE_PLUGIN_DATA}')
    })

    it("keeps the user's allow entries first, appends the factory rules once, and is idempotent", () => {
        const existing = {permissions: {allow: ['Bash(make:*)', 'Bash(git:*)']}}
        const once = mergeLocalSettings(existing, RULES, 'pnpm')
        expect(once.changed).toBe(true)
        const allow = (once.settings.permissions as {allow: string[]}).allow
        expect(allow.slice(0, 2)).toEqual(['Bash(make:*)', 'Bash(git:*)'])
        expect(allow.filter((e) => e === 'Bash(git:*)')).toHaveLength(1)
        expect(mergeLocalSettings(once.settings, RULES, 'pnpm').changed).toBe(false)
    })

    it('property: the user list is an unchanged prefix, every factory rule is present, nothing re-added', () => {
        const factoryRules = [...targetBaseAllowlist('npm'), 'Bash(pnpm:*)', ...BAKED_ALLOW]
        fc.assert(
            fc.property(
                fc.array(fc.oneof(fc.string(), fc.constantFrom(...factoryRules))),
                fc.constantFrom('pnpm' as const, 'npm' as const),
                (original, pm) => {
                    const once = mergeLocalSettings({permissions: {allow: original}}, RULES, pm)
                    const allow = (once.settings.permissions as {allow: string[]}).allow
                    expect(allow.slice(0, original.length)).toEqual(original)
                    for (const rule of [...targetBaseAllowlist(pm), ...BAKED_ALLOW]) {
                        expect(allow).toContain(rule)
                    }
                    const appended = allow.slice(original.length)
                    expect(appended.filter((e) => original.includes(e))).toEqual([])
                    expect(new Set(appended).size).toBe(appended.length)
                    expect(mergeLocalSettings(once.settings, RULES, pm).changed).toBe(false)
                }
            )
        )
    })

    it("unions without clobbering the user's other keys", () => {
        const existing = {env: {MY_VAR: '1'}, permissions: {deny: ['Bash(rm -rf /)']}}
        const {settings} = mergeLocalSettings(existing, RULES, 'pnpm')
        expect(settings.env).toEqual({MY_VAR: '1'})
        expect((settings.permissions as {deny: string[]}).deny).toEqual(['Bash(rm -rf /)'])
    })
})

describe('ensureTargetSettings', () => {
    it('creates .claude/settings.json on a fresh repo and reports it created', async () => {
        const result = await ensureTargetSettings(opts())
        expect(result.created).toBe(true)
        expect(existsSync(settingsPath())).toBe(true)
        const written = await readSettings()
        // The committed file carries only baseRef: no allow rules, no
        // additionalDirectories (both live ONLY in settings.local.json), no statusLine.
        expect(written).toEqual({worktree: {baseRef: 'head'}})
    })

    it('creates the sibling .claude/settings.local.json with the ABSOLUTE additionalDirectories entry', async () => {
        const result = await ensureTargetSettings(opts())
        expect(result.local.created).toBe(true)
        expect(result.local.path).toBe(localSettingsPath())
        expect(existsSync(localSettingsPath())).toBe(true)
        const written = await readLocalSettings()
        const dirs = (written.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).toEqual([DATA_DIR])
        const allow = (written.permissions as {allow: string[]}).allow
        expect(allow).toContain('Bash(factory:*)')
        expect(allow).toContain('Bash(pnpm:*)')
        expect(allow).toContain(`Read(${TILDE_BASE}/**)`)
    })

    it('leaves a committed file that keeps allow rules out byte-for-byte untouched', async () => {
        await mkdir(join(root, '.claude'), {recursive: true})
        const raw = JSON.stringify({permissions: {deny: ['Read(.env)']}, worktree: {baseRef: 'head'}}, null, 4) + '\n'
        await writeFile(settingsPath(), raw, 'utf8')
        const result = await ensureTargetSettings(opts())
        expect(result.changed).toBe(false)
        expect(await readFile(settingsPath(), 'utf8')).toBe(raw)
        expect((await readLocalSettings()).permissions).toHaveProperty('allow')
    })

    it("prunes a stale additionalDirectories entry from an older scaffold on disk, keeping the user's own entry", async () => {
        await mkdir(join(root, '.claude'), {recursive: true})
        await writeFile(
            localSettingsPath(),
            JSON.stringify({permissions: {additionalDirectories: ['${CLAUDE_PLUGIN_DATA}', '/my/extra/dir']}}),
            'utf8'
        )
        const result = await ensureTargetSettings(opts())
        expect(result.local.created).toBe(false)
        expect(result.local.changed).toBe(true)
        const written = await readLocalSettings()
        const dirs = (written.permissions as {additionalDirectories: string[]}).additionalDirectories
        expect(dirs).not.toContain('${CLAUDE_PLUGIN_DATA}')
        expect(dirs).toContain(DATA_DIR)
        expect(dirs).toContain('/my/extra/dir')
    })

    it('is idempotent on disk for BOTH files: a second run reports no change to either', async () => {
        await ensureTargetSettings(opts())
        const second = await ensureTargetSettings(opts())
        expect(second.changed).toBe(false)
        expect(second.local.changed).toBe(false)
    })

    it('writes NO literal ${CLAUDE_PLUGIN_DATA} to disk on a fresh emit', async () => {
        await ensureTargetSettings(opts())
        expect(await readFile(settingsPath(), 'utf8')).not.toContain('${CLAUDE_PLUGIN_DATA}')
        expect(await readFile(localSettingsPath(), 'utf8')).not.toContain('${CLAUDE_PLUGIN_DATA}')
    })

    it('merges non-destructively into an existing settings.json', async () => {
        await mkdir(join(root, '.claude'), {recursive: true})
        await writeFile(
            settingsPath(),
            JSON.stringify({statusLine: {command: 'mine'}, permissions: {allow: ['Bash(make:*)']}}),
            'utf8'
        )
        const result = await ensureTargetSettings(opts())
        expect(result.created).toBe(false)
        expect(result.changed).toBe(true)
        const written = await readSettings()
        expect(written.statusLine).toEqual({command: 'mine'}) // untouched
        expect((written.permissions as {allow: string[]}).allow).toEqual(['Bash(make:*)']) // nothing added
    })

    it('is idempotent on disk: a second run reports no change', async () => {
        await ensureTargetSettings(opts())
        const second = await ensureTargetSettings(opts())
        expect(second.created).toBe(false)
        expect(second.changed).toBe(false)
    })

    it('WARNS (not silently coerces) when an existing settings.json is valid JSON but not an object', async () => {
        // A non-object settings.json (here a JSON array) is about to be REPLACED by the
        // merged object — that destructive overwrite must be surfaced, not swallowed.
        await mkdir(join(root, '.claude'), {recursive: true})
        await writeFile(settingsPath(), JSON.stringify(['not', 'an', 'object']), 'utf8')
        const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            const result = await ensureTargetSettings(opts())
            expect(result.created).toBe(false)
            // The factory settings object replaced the array.
            const written = await readSettings()
            expect((written.worktree as {baseRef: string}).baseRef).toBe('head')
            // The replacement warned, naming the path + that it's being replaced.
            const warned = spy.mock.calls.map((c) => String(c[0])).join('')
            expect(warned).toMatch(/not an object/i)
            expect(warned).toContain('settings.json')
        } finally {
            spy.mockRestore()
        }
    })
})

describe('statusline in settings.local.json', () => {
    it('userStatusLine skips any version of the Factory writer and tilde-expands the first own command', () => {
        const old = '/Users/jo/.claude/plugins/cache/jfa94/factory/1.0.0/bin/factory statusline'
        expect(userStatusLine([old, undefined, '~/bin/mine --x'], HOME)).toBe('/Users/jo/bin/mine --x')
        expect(userStatusLine([OURS, 'factory statusline', '  '], HOME)).toBeUndefined()
        expect(userStatusLine([`${PLUGIN_ROOT}/bin/factory state`], HOME)).toBe(`${PLUGIN_ROOT}/bin/factory state`)
    })

    it('mergeLocalStatusLine sets the three keys, keeps other env keys, and is idempotent', () => {
        const first = mergeLocalStatusLine(
            {env: {FOO: '1'}, statusLine: {type: 'command', command: 'mine', padding: 0}},
            {command: OURS, dataDir: DATA_DIR, original: 'mine'}
        )
        expect(first.changed).toBe(true)
        expect(first.settings.statusLine).toEqual({type: 'command', command: OURS, padding: 0})
        expect(first.settings.env).toEqual({FOO: '1', FACTORY_DATA_DIR: DATA_DIR, FACTORY_ORIGINAL_STATUSLINE: 'mine'})
        const again = mergeLocalStatusLine(first.settings, {command: OURS, dataDir: DATA_DIR, original: 'mine'})
        expect(again.changed).toBe(false)
        const cleared = mergeLocalStatusLine(first.settings, {command: OURS, dataDir: DATA_DIR, original: undefined})
        expect(cleared.settings.env).toEqual({FOO: '1', FACTORY_DATA_DIR: DATA_DIR})
    })

    it('scaffold writes the statusLine and FACTORY_DATA_DIR locally; the committed file gets no statusLine', async () => {
        expect(factoryStatusLineCommand(PLUGIN_ROOT)).toBe(OURS)
        await ensureTargetSettings(opts())
        const local = await readLocalSettings()
        expect(local.statusLine).toEqual({type: 'command', command: OURS})
        expect(local.env).toEqual({FACTORY_DATA_DIR: DATA_DIR})
        expect(await readSettings()).not.toHaveProperty('statusLine')
    })

    it("chains the local file's own statusline and keeps chaining it on a second run", async () => {
        await writeJson(localSettingsPath(), {statusLine: {type: 'command', command: '~/bin/mine'}})
        await ensureTargetSettings(opts())
        const expected = {FACTORY_DATA_DIR: DATA_DIR, FACTORY_ORIGINAL_STATUSLINE: `${homeDir()}/bin/mine`}
        expect((await readLocalSettings()).env).toEqual(expected)
        const second = await ensureTargetSettings(opts())
        expect(second.local.changed).toBe(false)
        expect((await readLocalSettings()).env).toEqual(expected)
    })

    it('chains the committed statusline before the user one, and leaves the committed file untouched', async () => {
        await writeJson(settingsPath(), {statusLine: {command: 'repo-line'}, worktree: {baseRef: 'head'}})
        await writeJson(join(homeDir(), '.claude', 'settings.json'), {statusLine: {command: 'user-line'}})
        await ensureTargetSettings(opts())
        expect((await readLocalSettings()).env).toHaveProperty('FACTORY_ORIGINAL_STATUSLINE', 'repo-line')
        expect((await readSettings()).statusLine).toEqual({command: 'repo-line'})
    })

    it("chains the user's own statusline, and never a Factory one from a previous plugin version", async () => {
        const stale = '/Users/jo/.claude/plugins/cache/jfa94/factory/1.0.0/bin/factory statusline'
        await writeJson(localSettingsPath(), {statusLine: {type: 'command', command: stale}})
        await writeJson(join(homeDir(), '.claude', 'settings.json'), {statusLine: {command: 'user-line'}})
        await ensureTargetSettings(opts())
        const local = await readLocalSettings()
        expect(local.statusLine).toEqual({type: 'command', command: OURS})
        expect(local.env).toHaveProperty('FACTORY_ORIGINAL_STATUSLINE', 'user-line')
    })

    it('an unreadable user settings file warns and chains nothing', async () => {
        await mkdir(join(homeDir(), '.claude'), {recursive: true})
        await writeFile(join(homeDir(), '.claude', 'settings.json'), '{not json', 'utf8')
        const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        try {
            await ensureTargetSettings(opts())
            expect((await readLocalSettings()).env).toEqual({FACTORY_DATA_DIR: DATA_DIR})
            expect(spy.mock.calls.map((c) => String(c[0])).join('')).toContain('unreadable')
        } finally {
            spy.mockRestore()
        }
    })
})
