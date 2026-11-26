/**
 * `factory-hook` executable entry — THE only place that sets the hook
 * dispatcher's exit code. Thin by design (mirror of `src/bin/factory.ts`): imports the
 * importable `dispatchHook` and translates result/throw into an exit code.
 * esbuild bundles THIS file into `dist/factory-hook.js`.
 */
import {dispatchHook} from '../hooks/main.js'
import {EXIT} from '../shared/exit-codes.js'

// exitCode, not exit(): exit() would cut off stdout still draining into a pipe.
dispatchHook(process.argv.slice(2))
    .then((code) => {
        process.exitCode = code
    })
    .catch((err: unknown) => {
        const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
        process.stderr.write(detail + '\n')
        process.exitCode = EXIT.ERROR
    })
