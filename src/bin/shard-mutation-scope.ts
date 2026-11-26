/**
 * Compute and stable-hash shard mutation scope for CI.
 *
 *   shard-mutation-scope diff <base-ref> <root...>
 *   shard-mutation-scope full <root...>
 *
 * Scope rules live in `verifier/deterministic/mutation-scope.ts` (shared with the local
 * gate); this entry returns the static eight-shard JSON array the managed workflows read.
 */
import {pathToFileURL} from 'node:url'

import {
    defaultGit,
    diffScope,
    fullScope,
    loadExcluded,
    readUtf8,
    shardScope,
} from '../verifier/deterministic/mutation-scope.js'

export {
    EXCLUDE_FILE,
    HUNK_PADDING,
    SHARD_COUNT,
    diffScope,
    filterMutablePatterns,
    fullScope,
    isMutablePath,
    loadExcluded,
    parseDiffToRanges,
    parseFullFileList,
    shardScope,
} from '../verifier/deterministic/mutation-scope.js'

function usage(): never {
    throw new Error('usage: shard-mutation-scope.mjs diff <base-ref> <root...> | full <root...>')
}

export function run(args: readonly string[]): string[] {
    const [mode, ...rest] = args
    if (mode === 'diff') {
        const [baseRef, ...roots] = rest
        return shardScope(diffScope(baseRef ?? '', roots, defaultGit, readUtf8, loadExcluded()))
    }
    if (mode === 'full') {
        return shardScope(fullScope(rest, defaultGit, readUtf8, loadExcluded()))
    }
    return usage()
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    try {
        process.stdout.write(JSON.stringify(run(process.argv.slice(2))) + '\n')
    } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
        process.exitCode = 1
    }
}
