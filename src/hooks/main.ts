/**
 * Factory hook dispatcher — importable `dispatchHook()` + a name-keyed registry.
 *
 * Invoked (via the built `dist/factory-hook.js`) from `hooks/hooks.json` as
 * `factory-hook <name>`. The registry is a FROZEN seam: WS9 registers each guard
 * by adding `{ name: { describe, run } }` whose `run` delegates to an importable
 * `src/hooks/<name>.ts` function — so every guard is unit-testable in isolation.
 *
 * Conventions mirror the CLI:
 *   - `--help` / `-h` / no args → list hooks, return EXIT.OK.
 *   - unknown hook             → stderr, return EXIT.USAGE.
 *
 * The thin entry `src/bin/factory-hook.ts` is the only place that sets the exit code.
 */
import {EXIT, type ExitCode} from '../shared/exit-codes.js'
import {nonNull} from '../shared/index.js'
import type {Hook} from './registry-types.js'
import {runBranchProtection} from './branch-protection.js'
import {runWriteProtection} from './write-protection.js'
import {runSecretGuard} from './secret-guard.js'
import {runSessionStart} from './session-start.js'
import {runFeatureGuard, runFeatureStop} from './feature-guards.js'

/** The mutable hook registry. WS9 registers the real guards here. */
export const hookRegistry: Record<string, Hook> = {
    'feature-guards': {describe: 'PreToolUse: v2 producer scope and publication ownership', run: runFeatureGuard},
    'feature-stop': {
        describe: 'Stop: report owned v2 runs; block once when a complete staged result is unconsumed',
        run: runFeatureStop,
    },
    'branch-protection': {
        describe: 'PreToolUse Bash: block destructive git ops on protected branches',
        run: (argv) => runBranchProtection(argv),
    },
    'write-protection': {
        describe: 'PreToolUse Edit|Write|MultiEdit: deny writes to hardcoded TCB paths (Δ W)',
        run: (argv) => runWriteProtection(argv),
    },
    'secret-guard': {
        describe: 'PreToolUse Bash: block git commit/push staging a known secret shape (Δ B)',
        run: (argv) => runSecretGuard(argv),
    },
    'session-start': {
        describe:
            'SessionStart (resume, compact): inside a live run, re-inject its id, status, next command and the runner skill path',
        run: (argv) => runSessionStart(argv),
    },
}

function printHelp(): void {
    const names = Object.keys(hookRegistry).sort()
    const width = names.reduce((m, n) => Math.max(m, n.length), 0)
    const lines: string[] = [
        'factory-hook — factory plugin hook dispatcher',
        '',
        'Usage: factory-hook <hook-name> [args]',
        '',
        'Hooks:',
        ...names.map((n) => `  ${n.padEnd(width)}  ${nonNull(hookRegistry[n]).describe}`),
    ]
    process.stdout.write(lines.join('\n') + '\n')
}

/**
 * Dispatch a factory-hook invocation. `argv` is `process.argv.slice(2)`.
 * Returns the exit code; never sets the exit code itself.
 */
export async function dispatchHook(argv: string[]): Promise<ExitCode> {
    const [name, ...rest] = argv

    if (name === undefined || name === '--help' || name === '-h') {
        printHelp()
        return EXIT.OK
    }

    const hook = hookRegistry[name]
    if (!hook) {
        process.stderr.write(`factory-hook: unknown hook '${name}'. Run \`factory-hook --help\` for the list.\n`)
        return EXIT.USAGE
    }

    return hook.run(rest)
}
