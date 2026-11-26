import {afterEach, describe, expect, it, vi} from 'vitest'
import {EXIT} from '../../shared/exit-codes.js'
import {runWait, waitCommand} from './wait.js'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('factory wait', () => {
    it.each([['0'], ['3601'], ['1.5'], ['-1'], ['ten'], ['']])('refuses --seconds %j', async (value) => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        expect(await waitCommand.run(['--seconds', value])).toBe(EXIT.USAGE)
    })

    it('refuses a missing --seconds and an unknown flag', async () => {
        vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
        expect(await waitCommand.run([])).toBe(EXIT.USAGE)
        expect(await waitCommand.run(['--seconds', '1', '--forever'])).toBe(EXIT.USAGE)
    })

    it('sleeps the requested seconds at both bounds', async () => {
        const delays: number[] = []
        const delay = (ms: number) => {
            delays.push(ms)
            return Promise.resolve()
        }
        expect(await runWait(['--seconds', '1'], delay)).toBe(EXIT.OK)
        expect(await runWait(['--seconds', '3600'], delay)).toBe(EXIT.OK)
        expect(delays).toEqual([1000, 3_600_000])
    })

    it('really waits one second and exits 0', async () => {
        const start = Date.now()
        expect(await waitCommand.run(['--seconds', '1'])).toBe(EXIT.OK)
        expect(Date.now() - start).toBeGreaterThanOrEqual(990)
    })
})
