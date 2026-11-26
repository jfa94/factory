/** `factory wait --seconds n`: sleep, so the runner's backoff needs no shell loop permission. */
import {setTimeout as sleep} from 'node:timers/promises'
import {EXIT, type ExitCode} from '../../shared/exit-codes.js'
import {parseArgs, UsageError} from '../args.js'
import {emitHelp} from '../io.js'
import {withUsageGuard, type Subcommand} from '../registry-types.js'

const HELP = `factory wait --seconds <n>

Sleep for n seconds (an integer from 1 to 3600), then exit 0.`

export async function runWait(argv: string[], delay: (ms: number) => Promise<unknown> = sleep): Promise<ExitCode> {
    const args = parseArgs(argv, {allowed: ['seconds']})
    if (args.flag('help') === true) {
        return emitHelp(HELP)
    }
    const raw = args.requireFlag('seconds')
    const seconds = /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
        throw new UsageError('--seconds must be an integer from 1 to 3600')
    }
    await delay(seconds * 1000)
    return EXIT.OK
}

export const waitCommand: Subcommand = {
    describe: 'Sleep for --seconds n (1-3600), then exit 0',
    run: withUsageGuard('wait', (argv) => runWait(argv)),
}
