import {describe, it, expect, vi, afterEach} from 'vitest'
import {dispatch, cliRegistry} from './main.js'
import {EXIT} from '../shared/exit-codes.js'

describe('cli dispatch', () => {
    afterEach(() => vi.restoreAllMocks())

    it.each(['config-defaults', 'next-task', 'rescue', 'reconcile', 'score', 'miss'])(
        'retired command %s is an unknown subcommand',
        async (name) => {
            vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
            expect(await dispatch([name, '--help'])).toBe(EXIT.USAGE)
        }
    )

    it('--help returns OK', async () => {
        vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
        expect(await dispatch(['--help'])).toBe(EXIT.OK)
        expect(await dispatch([])).toBe(EXIT.OK)
    })

    it('unknown subcommand returns USAGE (2)', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        expect(await dispatch(['definitely-not-a-command'])).toBe(EXIT.USAGE)
    })

    it('registry is an extensible seam (downstream can register)', async () => {
        cliRegistry['__test-ext'] = {describe: 'test', run: () => EXIT.OK}
        try {
            expect(await dispatch(['__test-ext'])).toBe(EXIT.OK)
        } finally {
            delete cliRegistry['__test-ext']
        }
    })

    it('top-level resume --help returns OK and emits resume help', async () => {
        const chunks: string[] = []
        vi.spyOn(process.stdout, 'write').mockImplementation((c: unknown) => {
            chunks.push(String(c))
            return true
        })
        const code = await dispatch(['resume', '--help'])
        expect(code).toBe(EXIT.OK)
        expect(chunks.join('')).toContain('resume --run <id> [--answer <text> [--accept]] [--recover]')
    })

    it("'run resume' is no longer an alias — usage error at dispatch", async () => {
        expect(await dispatch(['run', 'resume', '--help'])).toBe(EXIT.USAGE)
    })
})
