import {UsageError} from '../shared/usage-error.js'
import {githubRef, linearRef, type PrdRef} from '../spec/prd-ref.js'
import {optionalString, type ParsedArgs} from './args.js'

/** The flags every PRD-addressed command accepts: `--gh <N>` or `--linear <ID>`, plus `--snapshot`. */
export const PRD_REF_FLAGS = ['gh', 'linear', 'snapshot', 'issue'] as const

/**
 * Parse the one PRD reference. `--snapshot <path>` is the runner-written Linear snapshot:
 * required with `--linear` where `snapshot` is `'required'`, and refused everywhere else.
 */
export function parsePrdRefArgs(
    args: ParsedArgs,
    opts: {snapshot: 'required' | 'forbidden'}
): {ref: PrdRef; snapshot?: string} {
    if (args.has('issue')) {
        throw new UsageError(
            '--issue was replaced: use --gh <N> for a GitHub issue or --linear <ID> for a Linear issue'
        )
    }
    const gh = optionalString(args.flag('gh'))
    const linear = optionalString(args.flag('linear'))
    if ((gh === undefined) === (linear === undefined)) {
        throw new UsageError('exactly one of --gh <N> or --linear <ID> is required')
    }
    const snapshot = optionalString(args.flag('snapshot'))
    let ref: PrdRef
    try {
        ref = gh !== undefined ? githubRef(gh) : linearRef(linear ?? '')
    } catch (error) {
        throw new UsageError(
            `${gh !== undefined ? '--gh' : '--linear'}: ${error instanceof Error ? error.message : String(error)}`
        )
    }
    if (ref.source === 'linear' && opts.snapshot === 'required') {
        if (snapshot === undefined) {
            throw new UsageError('--linear requires --snapshot <path> (the runner writes it from the Linear MCP)')
        }
        return {ref, snapshot}
    }
    if (snapshot !== undefined) {
        throw new UsageError('--snapshot applies only to --linear on spec resolve and run create')
    }
    return {ref}
}
