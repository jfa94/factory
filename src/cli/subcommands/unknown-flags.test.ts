import {afterEach, describe, expect, it, vi} from 'vitest'
import {EXIT} from '../../shared/exit-codes.js'
import {configureCommand} from './configure.js'
import {scaffoldCommand} from './scaffold.js'
import {specCommand} from './spec.js'
import {statuslineCommand} from './statusline.js'

afterEach(() => {
    vi.restoreAllMocks()
})

describe('commands refuse flags they do not read', () => {
    it.each([
        ['configure', configureCommand, ['--sett', 'git.baseBranch=x']],
        ['spec', specCommand, ['resolve', '--issue', '1', '--supersede']],
        ['scaffold', scaffoldCommand, ['--dry-runn']],
        ['statusline', statuslineCommand, ['--verbose']],
    ] as const)('%s: an unknown flag is a usage error naming it', async (_name, command, argv) => {
        const stderr: string[] = []
        vi.spyOn(process.stderr, 'write').mockImplementation((c: unknown) => {
            stderr.push(String(c))
            return true
        })
        expect(await command.run([...argv])).toBe(EXIT.USAGE)
        expect(stderr.join('')).toMatch(/unsupported --/)
    })
})
