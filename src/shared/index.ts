/**
 * `src/shared` — cross-domain primitives barrel. This is a FROZEN seam set:
 * other modules import from here. Do not break these signatures post-freeze.
 */
export {createLogger, log} from './logging.js'

export {exec, execOrThrow, ExecError} from './exec.js'
export type {ExecResult, ExecOptions} from './exec.js'

export {atomicWriteFile} from './atomic-write.js'

export {parseJson, readJsonFile, stringifyJson, JsonParseError} from './json.js'

export {nowIso, nowEpoch} from './time.js'

export {
    SECRET_CONTENT_PATTERNS,
    SECRET_REDACTION_PATTERNS,
    REDACTION_TOKEN,
    redactSecrets,
    detectSecrets,
} from './secret-patterns.js'

export {validateId, slugify} from './ids.js'

export {tildeShorten} from './paths.js'

export {withFileLock, DEFAULT_FILE_LOCK_TUNING} from './file-lock.js'
export type {FileLockTuning} from './file-lock.js'

export {UsageError, isUsageError} from './usage-error.js'

export {nonNull, at, assertNever} from './assert.js'

export {isEnoent} from './fs-errors.js'

export {pathExists, canonicalizePath} from './fs.js'
