/**
 * `factory` executable entry — THE only place that sets the CLI's exit code.
 *
 * Deliberately thin: it imports the importable dispatch logic and translates its
 * result/throw into an exit code. Keeping that here (not in `src/cli/main.ts`)
 * means tests can import `dispatch` without changing the test process's exit
 * code. esbuild bundles THIS file into `dist/factory.js`.
 */
import {dispatch} from '../cli/main.js'
import {EXIT} from '../shared/exit-codes.js'

// exitCode, not exit(): exit() would cut off stdout still draining into a pipe.
dispatch(process.argv.slice(2))
    .then((code) => {
        process.exitCode = code
    })
    .catch((err: unknown) => {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        process.stderr.write(detail + '\n')
        process.exitCode = EXIT.ERROR
    })
