/**
 * The SCAFFOLD LOCK — `.factory/scaffold.lock`.
 *
 * Records the sha256 of each MANAGED file (the CI net) as scaffold last rendered
 * it, so a re-scaffold can prove a managed file is pristine before auto-updating
 * it, and the plugin version that wrote it. Seeds are write-once (Decision 25)
 * and are not tracked; a `seeds` key from rc.15 and earlier is read and dropped.
 *
 * The file is COMMITTED (alongside `.factory/gates.json`) and TCB-protected
 * (`scaffold-lock` rule): a forged managed hash would let scaffold overwrite a
 * customized workflow without a files_conflict.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- fs on internal derived paths, never external input */
import {createHash} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {existsSync} from 'node:fs'
import {join} from 'node:path'

export const SCAFFOLD_LOCK_REL = '.factory/scaffold.lock'

export interface ScaffoldLock {
    readonly version: 1
    /**
     * MANAGED files (the CI net): rel path → sha256 of the content scaffold last
     * RENDERED and either wrote or safely adopted byte-for-byte. A mismatch (or no
     * entry) is a files_conflict — never a silent clobber.
     */
    readonly managed: Record<string, string>
    /** The plugin version of the scaffold that last wrote the lock. */
    readonly plugin_version?: string
}

/** A loaded lock: `legacySeeds` marks an rc.15-shaped lock to rewrite without its `seeds` key. */
export interface LoadedScaffoldLock {
    readonly lock: ScaffoldLock
    readonly existed: boolean
    readonly invalid: boolean
    readonly legacySeeds: boolean
}

export function sha256Hex(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * Load the target repo's scaffold lock. A missing lock, or one that is not a JSON
 * object, degrades to an EMPTY one (every managed file then reads as customized —
 * fail safe); `invalid` flags an existing-but-garbage lock so the caller rewrites
 * it. The ONE throw: a lock declaring a version this engine does not support.
 */
export async function loadScaffoldLock(targetRoot: string): Promise<LoadedScaffoldLock> {
    const path = join(targetRoot, SCAFFOLD_LOCK_REL)
    const empty: ScaffoldLock = {version: 1, managed: {}}
    if (!existsSync(path)) {
        return {lock: empty, existed: false, invalid: false, legacySeeds: false}
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(await readFile(path, 'utf8'))
    } catch {
        return {lock: empty, existed: true, invalid: true, legacySeeds: false}
    }
    // A null version is malformed v1 content (degrade), not a newer engine's lock.
    if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed) ||
        ('version' in parsed && parsed.version === null)
    ) {
        return {lock: empty, existed: true, invalid: true, legacySeeds: false}
    }
    const raw = parsed as {version?: unknown; managed?: unknown; seeds?: unknown; plugin_version?: unknown}
    if (raw.version !== undefined && raw.version !== 1) {
        throw new UnsupportedLockVersionError(raw.version)
    }
    const managed: Record<string, string> = {}
    if (typeof raw.managed === 'object' && raw.managed !== null) {
        for (const [rel, hash] of Object.entries(raw.managed)) {
            if (typeof hash === 'string') {
                managed[rel] = hash
            }
        }
    }
    const lock: ScaffoldLock =
        typeof raw.plugin_version === 'string'
            ? {version: 1, managed, plugin_version: raw.plugin_version}
            : {version: 1, managed}
    return {lock, existed: true, invalid: false, legacySeeds: raw.seeds !== undefined}
}

/** A well-formed lock declaring an unsupported version — refuse rather than relabel/rewrite it. */
export class UnsupportedLockVersionError extends Error {
    constructor(version: unknown) {
        super(
            `scaffold: ${SCAFFOLD_LOCK_REL} declares version ${JSON.stringify(version)}, but this engine ` +
                `supports only version 1 — upgrade the factory plugin (or delete the lock to re-adopt seeds). ` +
                `Nothing was written.`
        )
        this.name = 'UnsupportedLockVersionError'
    }
}

/** Serialize the lock (stable key order + trailing newline for a quiet git diff). */
export function renderScaffoldLock(lock: ScaffoldLock): string {
    const managed: Record<string, string> = {}
    for (const [rel, hash] of Object.entries(lock.managed).sort(([a], [b]) => a.localeCompare(b))) {
        managed[rel] = hash
    }
    return JSON.stringify({version: 1, managed, plugin_version: lock.plugin_version}, null, 2) + '\n'
}
