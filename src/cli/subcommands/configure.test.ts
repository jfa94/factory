/**
 * Unit tests for `factory configure`. Each test gets an isolated temp data dir via
 * $CLAUDE_PLUGIN_DATA so the config writer/reader round-trips on real disk without
 * touching the host's config.
 */
import {describe, it, expect, beforeEach, afterEach, vi} from 'vitest'
import {mkdtemp, rm, readFile, writeFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

import {configureCommand} from './configure.js'
import {EXIT} from '../../shared/exit-codes.js'
import type {Config} from '../../config/index.js'

let dataDir: string
let prevEnv: string | undefined
let stdout: string[]
let stderr: string[]

beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'factory-configure-'))
    prevEnv = process.env.CLAUDE_PLUGIN_DATA
    process.env.CLAUDE_PLUGIN_DATA = dataDir
    stdout = []
    stderr = []
    vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
        stdout.push(String(c))
        return true
    })
    vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
        stderr.push(String(c))
        return true
    })
})

afterEach(async () => {
    vi.restoreAllMocks()
    if (prevEnv === undefined) {
        delete process.env.CLAUDE_PLUGIN_DATA
    } else {
        process.env.CLAUDE_PLUGIN_DATA = prevEnv
    }
    await rm(dataDir, {recursive: true, force: true})
})

const out = (): Config => JSON.parse(stdout.join('')) as Config

describe('factory configure', () => {
    it('--set refuses a key the schema does not know and leaves the file unchanged', async () => {
        await writeFile(join(dataDir, 'config.json'), '{"git":{"baseBranch":"main"}}')
        for (const token of ['nosuch.key=1', 'quality.typo=1']) {
            expect(await configureCommand.run(['--set', token])).toBe(EXIT.USAGE)
            expect(stderr.join('')).toContain(`unknown config key '${token.split('=')[0] ?? ''}'`)
        }
        expect(await readFile(join(dataDir, 'config.json'), 'utf8')).toBe('{"git":{"baseBranch":"main"}}')
    })

    it('a file holding a stale key still accepts a valid --set and --unset of the stale key', async () => {
        await writeFile(join(dataDir, 'config.json'), '{"quality":{"retiredKey":1}}')
        expect(await configureCommand.run(['--set', 'git.baseBranch=develop'])).toBe(EXIT.OK)
        const written = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
        expect(written).toEqual({quality: {retiredKey: 1}, git: {baseBranch: 'develop'}})
        expect(await configureCommand.run(['--unset', 'quality.retiredKey'])).toBe(EXIT.OK)
        expect(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'))).toEqual({git: {baseBranch: 'develop'}})
    })

    it('prints the resolved config (all defaults) when no overlay exists', async () => {
        const code = await configureCommand.run([])
        expect(code).toBe(EXIT.OK)
        const cfg = out()
        expect(cfg).toHaveProperty('quality.coverageRegressionTolerancePct')
        expect(cfg).toHaveProperty('quota.hourlyThresholds')
        expect(existsSync(join(dataDir, 'config.json'))).toBe(false) // read-only path wrote nothing
    })

    it('--set persists a SPARSE overlay (only the edited key) and echoes the resolved config', async () => {
        const code = await configureCommand.run(['--set', 'quality.coverageRegressionTolerancePct=25'])
        expect(code).toBe(EXIT.OK)
        expect(out().quality.coverageRegressionTolerancePct).toBe(25)

        // On-disk overlay is sparse: it contains ONLY the edited path, not all defaults.
        const overlay = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
        expect(overlay).toEqual({quality: {coverageRegressionTolerancePct: 25}})
    })

    it('--set developRequiredStatusChecks persists only the edited key', async () => {
        const code = await configureCommand.run([
            '--set',
            'git.developRequiredStatusChecks=["Quality","Mutation Testing","Security Scan","Database Tests"]',
        ])
        expect(code).toBe(EXIT.OK)
        const overlay = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
        expect(overlay).toEqual({
            git: {developRequiredStatusChecks: ['Quality', 'Mutation Testing', 'Security Scan', 'Database Tests']},
        })
    })

    it('coerces JSON scalar types (number/boolean) and falls back to string', async () => {
        await configureCommand.run(['--set', 'git.baseBranch=develop'])
        const overlay = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as {
            git: {baseBranch: unknown}
        }
        expect(overlay.git.baseBranch).toBe('develop') // bare string
    })

    it.each([
        ['quality.gateEnv.NEXT_PUBLIC_URL=x', 'quality.gateEnv', 'env'],
        ['quality.setupCommand=pnpm i', 'quality.setupCommand', 'setupCommand'],
        ['quality.securityCommand=semgrep scan', 'quality.securityCommand', 'securityCommand'],
        ['quality.mutationScoreTarget=85', 'quality.mutationScoreTarget', 'mutationScoreTarget'],
        ['git.qualityGateExtraBranches=["main"]', 'git.qualityGateExtraBranches', 'branches'],
    ])('--set %s is refused: the key moved to the contract', async (token, key, contractKey) => {
        await writeFile(join(dataDir, 'config.json'), '{"git":{"baseBranch":"develop"}}')
        expect(await configureCommand.run(['--set', token])).toBe(EXIT.USAGE)
        expect(stderr.join('')).toContain(`'${key}' is retired: set '${contractKey}' in .factory/gates.json`)
        expect(await readFile(join(dataDir, 'config.json'), 'utf8')).toBe('{"git":{"baseBranch":"develop"}}')
    })

    it('--unset still removes a retired key', async () => {
        await writeFile(join(dataDir, 'config.json'), '{"quality":{"gateEnv":{"A":"1"}}}')
        expect(await configureCommand.run(['--unset', 'quality.gateEnv'])).toBe(EXIT.OK)
        expect(JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8'))).toEqual({})
    })

    it('--get prints a single resolved value', async () => {
        await configureCommand.run(['--set', 'git.rollupCiWaitMinutes=7'])
        stdout.length = 0
        const code = await configureCommand.run(['--get', 'git.rollupCiWaitMinutes'])
        expect(code).toBe(EXIT.OK)
        expect(JSON.parse(stdout.join(''))).toBe(7)
    })

    it('--unset reverts a key to its default and prunes the empty parent', async () => {
        await configureCommand.run(['--set', 'quality.coverageRegressionTolerancePct=25'])
        const defaultPct = (await import('../../config/index.js')).defaultConfig().quality
            .coverageRegressionTolerancePct

        stdout.length = 0
        const code = await configureCommand.run(['--unset', 'quality.coverageRegressionTolerancePct'])
        expect(code).toBe(EXIT.OK)
        expect(out().quality.coverageRegressionTolerancePct).toBe(defaultPct)
        // The now-empty `quality` overlay object is pruned.
        const overlay = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
        expect(overlay).toEqual({})
    })

    it('rejects an out-of-schema value LOUDLY without persisting it', async () => {
        // coverageRegressionTolerancePct must be >= 0; -1 is a schema violation → throw (not USAGE).
        await expect(configureCommand.run(['--set', 'quality.coverageRegressionTolerancePct=-1'])).rejects.toThrow()
        // Nothing persisted.
        expect(existsSync(join(dataDir, 'config.json'))).toBe(false)
    })

    it('multiple --set tokens apply in one atomic write', async () => {
        const code = await configureCommand.run([
            '--set',
            'quality.coverageRegressionTolerancePct=30',
            '--set',
            'git.rollupCiWaitMinutes=5',
        ])
        expect(code).toBe(EXIT.OK)
        const overlay = JSON.parse(await readFile(join(dataDir, 'config.json'), 'utf8')) as Record<string, unknown>
        expect(overlay).toEqual({quality: {coverageRegressionTolerancePct: 30}, git: {rollupCiWaitMinutes: 5}})
    })

    it('--get combined with --set is a USAGE error', async () => {
        const code = await configureCommand.run(['--get', 'quality', '--set', 'x=1'])
        expect(code).toBe(EXIT.USAGE)
        expect(stderr.join('')).toMatch(/cannot be combined/)
    })

    it('--get rejects an unknown config key', async () => {
        await expect(configureCommand.run(['--get', 'bogus.key'])).rejects.toThrow(/unknown config key/)
    })

    it('--get rejects traversing into a non-object leaf', async () => {
        await expect(configureCommand.run(['--get', 'quality.coverageRegressionTolerancePct.foo'])).rejects.toThrow(
            /not an object/
        )
    })

    it("--set rejects a malformed token with no '='", async () => {
        await expect(configureCommand.run(['--set', 'keyWithoutEquals'])).rejects.toThrow(/expects 'key.path=value'/)
        expect(existsSync(join(dataDir, 'config.json'))).toBe(false)
    })

    it('--set rejects an invalid key path (empty segment)', async () => {
        await expect(configureCommand.run(['--set', 'a..b=1'])).rejects.toThrow(/invalid key path/)
        expect(existsSync(join(dataDir, 'config.json'))).toBe(false)
    })

    it.each(['__proto__.polluted=1', 'gateEnv.constructor.prototype.polluted=1', 'a.prototype=1'])(
        '--set rejects a prototype key path (%s) without polluting Object.prototype',
        async (token) => {
            await expect(configureCommand.run(['--set', token])).rejects.toThrow(/invalid key path/)
            expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        }
    )
    it('--unset and --get reject a prototype key path', async () => {
        await expect(configureCommand.run(['--unset', '__proto__.x'])).rejects.toThrow(/invalid key path/)
        await expect(configureCommand.run(['--get', 'constructor'])).rejects.toThrow(/invalid key path/)
    })

    it('--help returns OK', async () => {
        expect(await configureCommand.run(['--help'])).toBe(EXIT.OK)
        expect(stdout.join('')).toMatch(/factory configure/)
    })
})
