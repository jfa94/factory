/**
 * The identity of a PRD: a GitHub issue number or a Linear issue id.
 * `prdKey` is the single string used in spec ids, scratch dirs and branch names;
 * `prdLabel` is the human spelling used in PR text and messages.
 */
export type PrdRef =
    | {readonly source: 'github'; readonly number: number}
    | {readonly source: 'linear'; readonly id: string}

/** The persisted PRD identity fields; exactly one is set on a valid PRD. */
export interface PrdIdentity {
    readonly issue_number?: number | undefined
    readonly linear_id?: string | undefined
}

const LINEAR_ID = /^[A-Z][A-Z0-9]{0,9}-[1-9]\d{0,8}$/
const SPEC_ID_REF = /^(?:(\d+)|([A-Z][A-Z0-9]{0,9}-[1-9]\d{0,8}))-/

export function githubRef(raw: string | number): PrdRef {
    const n = typeof raw === 'number' ? raw : /^\d+$/.test(raw) ? Number(raw) : Number.NaN
    if (!Number.isSafeInteger(n) || n <= 0) {
        throw new Error(`GitHub issue number must be a positive integer, got '${String(raw)}'`)
    }
    return {source: 'github', number: n}
}

/** Case-insensitive on input; the canonical id is upper case. */
export function linearRef(raw: string): PrdRef {
    const id = raw.trim().toUpperCase()
    if (!LINEAR_ID.test(id)) {
        throw new Error(`Linear issue id must look like TEAM-123, got '${raw}'`)
    }
    return {source: 'linear', id}
}

export function prdKey(ref: PrdRef): string {
    return ref.source === 'github' ? String(ref.number) : ref.id
}

export function prdLabel(ref: PrdRef): string {
    return ref.source === 'github' ? `#${ref.number}` : ref.id
}

export function prdRefOf(identity: PrdIdentity): PrdRef {
    if (identity.linear_id !== undefined && identity.issue_number === undefined) {
        return linearRef(identity.linear_id)
    }
    if (identity.issue_number !== undefined && identity.linear_id === undefined) {
        return githubRef(identity.issue_number)
    }
    throw new Error('PRD must carry exactly one of issue_number and linear_id')
}

/** Split `"<key>-<slug>"` back into its PRD ref and slug; null when the id has no PRD key. */
export function parseSpecId(specId: string): {ref: PrdRef; slug: string} | null {
    const m = SPEC_ID_REF.exec(specId)
    if (!m) {
        return null
    }
    const key = m[1] ?? m[2]
    if (key === undefined) {
        return null
    }
    return {ref: m[1] !== undefined ? githubRef(key) : linearRef(key), slug: specId.slice(m[0].length)}
}

/** The persisted identity field for a ref (the inverse of {@link prdRefOf}). */
export function identityOf(ref: PrdRef): {issue_number: number} | {linear_id: string} {
    return ref.source === 'github' ? {issue_number: ref.number} : {linear_id: ref.id}
}
