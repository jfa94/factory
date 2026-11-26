/**
 * Render the contract's `env` INTO the managed `quality-gate.yml` so one
 * contract is the single source of truth for both the factory's local merge gate and
 * the repo's GitHub CI. `factory scaffold` genericized the shipped CI template (a
 * shared plugin template can't carry one project's placeholders), leaving job-level
 * marker comments; this fills each with a real `env:` block.
 *
 * Operates on the TEMPLATE text (which still carries the marker), so it is a pure,
 * deterministic, idempotent render — applied every scaffold as part of producing the
 * managed file (scaffold compares the rendered template against the target for drift,
 * so an injected file stays byte-identical across re-runs).
 */

import {nonNull} from '../shared/index.js'

/** The job-level marker line(s); each is replaced in place by the `env:` block. */
const SENTINEL = '# factory:gate-env'

/**
 * Replace every `# factory:gate-env` marker line with a job-level `env:` block from
 * `gateEnv`, at the marker's indentation. Empty `gateEnv` removes the markers. Keys are
 * POSIX-validated upstream; values are quoted with `JSON.stringify` (a valid YAML scalar).
 */
export function injectGateEnvIntoWorkflow(text: string, gateEnv: Record<string, string>): string {
    const keys = Object.keys(gateEnv).sort()
    return text
        .split('\n')
        .flatMap((line) => {
            if (line.trim() !== SENTINEL) {
                return [line]
            }
            const indent = nonNull(/^[ \t]*/.exec(line))[0]
            return keys.length === 0
                ? []
                : [`${indent}env:`, ...keys.map((k) => `${indent}  ${k}: ${JSON.stringify(nonNull(gateEnv[k]))}`)]
        })
        .join('\n')
}
