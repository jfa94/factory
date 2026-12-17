/**
 * Durable spec store.
 *
 * The spec lives only at `<dataDir>/specs/<repo-key>/<spec-id>/` (out-of-repo,
 * Decision 5), found by the stable PRD issue number (the first segment of
 * `spec_id = "<issue>-<slug>"`). A run records only a {@link SpecPointer}, never
 * the spec body.
 *
 * All paths go through `paths.ts` (traversal-safe `specDir` / `specsRoot` /
 * `repoKey`). Writes go through the atomic-write seam.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- fs on internal derived paths (run/spec/state/repo/data dirs), never external input; runtime write-danger is covered by the TCB write-deny hook */
import {readFile, readdir, rm} from 'node:fs/promises'
import {isEnoent} from '../shared/fs-errors.js'
import {join} from 'node:path'
import {atomicWriteFile} from '../shared/atomic-write.js'
import {parseJson, stringifyJson} from '../shared/json.js'
import {slugify, validateId} from '../shared/ids.js'
import {at} from '../shared/index.js'
import {createLogger} from '../shared/logging.js'
import {resolveDataDir, type DataDirOptions} from '../config/index.js'
import {specDir, specsRoot, repoKey} from './paths.js'
import {identityOf, parseSpecId, prdKey, prdLabel, type PrdRef} from './prd-ref.js'
import type {Prd} from './schema.js'
import {parseSpecManifest, parseSpecTasks, type SpecManifest, type SpecPointer} from './schema.js'

const log = createLogger('spec:store')

const SPEC_MD_FILE = 'spec.md'
const TASKS_FILE = 'tasks.json'
const PRD_FILE = 'prd.json'

/**
 * Construct a `spec_id` from the (stable) PRD key + a human slug.
 * `makeSpecId(githubRef(123), "Checkout Redesign") === "123-checkout-redesign"`,
 * and `COM-123-checkout-redesign` for a Linear PRD.
 * The PRD key is the rerun lookup key; the slug is derived once at creation
 * and is never re-derived on a rerun (resolveByIssue wins).
 */
export function makeSpecId(ref: PrdRef, slug: string): string {
    const safeSlug = slugify(slug)
    if (safeSlug.length === 0) {
        throw new Error(`makeSpecId: slug '${slug}' has no usable characters`)
    }
    const specId = `${prdKey(ref)}-${safeSlug}`
    // Validate the final id charset (defense in depth; also catches an oversized
    // composite that would later be rejected by specDir()).
    validateId(specId, 'spec-id')
    return specId
}

/** True when the `spec_id` was minted for this PRD (same key, any slug). */
function matchesRef(specId: string, ref: PrdRef): boolean {
    const keyed = parseSpecId(specId)
    return keyed !== null && prdKey(keyed.ref) === prdKey(ref)
}

/** The durable spec store. */
export class SpecStore {
    private readonly dataDir: string

    constructor(opts: DataDirOptions = {}) {
        this.dataDir = resolveDataDir(opts)
    }

    /**
     * Resolve an existing spec for `(repo, ref)`. Scans the repo's spec
     * dir for a `spec_id` starting with `<key>-` and returns its parsed
     * request, else null. The PRD key (not the slug) is the lookup key.
     *
     * @throws if a matching dir exists but its request/tasks are unreadable or
     *         invalid (a corrupt durable spec is loud, never silently a miss).
     */
    async resolveByRef(repo: string, ref: PrdRef): Promise<SpecManifest | null> {
        const repoRoot = join(specsRoot(this.dataDir), repoKey(repo))

        let entries: string[]
        try {
            entries = await readdir(repoRoot)
        } catch (err) {
            if (isEnoent(err)) {
                return null
            }
            throw err
        }

        const matches = entries.filter((e) => matchesRef(e, ref))
        if (matches.length === 0) {
            return null
        }
        if (matches.length > 1) {
            // Two dirs for the same stable issue key is a store-integrity defect (one
            // spec per issue). Fail loud rather than arbitrarily pick one.
            throw new Error(`resolveByRef: multiple specs for ${prdLabel(ref)} in ${repo}: ${matches.join(', ')}`)
        }

        const specId = at(matches, 0)
        return this.read(repo, specId)
    }

    /**
     * Delete the canonical spec dir for `(repo, ref)`, if one exists.
     * Called by `storeSpec` immediately before writing a spec, so a regeneration
     * replaces the old spec only AFTER the new one passed gate + review (the old
     * spec, and any run pointing at it, survives the whole regen loop). Returns
     * `true` when a dir was deleted, `false` when nothing matched.
     */
    async deleteByRef(repo: string, ref: PrdRef): Promise<boolean> {
        const repoRoot = join(specsRoot(this.dataDir), repoKey(repo))

        let entries: string[]
        try {
            entries = await readdir(repoRoot)
        } catch (err) {
            if (isEnoent(err)) {
                return false
            }
            throw err
        }

        const matches = entries.filter((e) => matchesRef(e, ref))
        if (matches.length === 0) {
            return false
        }

        for (const specId of matches) {
            await rm(specDir(this.dataDir, repo, specId), {recursive: true, force: true})
        }
        log.info(`deleted spec(s) for ${prdLabel(ref)} in ${repo}: ${matches.join(', ')}`)
        return true
    }

    /** Read + validate the request for a known `(repo, spec_id)`. */
    async read(repo: string, specId: string): Promise<SpecManifest> {
        const dir = specDir(this.dataDir, repo, specId)
        const tasksRaw = await readFile(join(dir, TASKS_FILE), 'utf8')
        const tasks = parseSpecTasks(parseJson(tasksRaw, join(dir, TASKS_FILE)))

        // The request header is reconstructed from the durable on-disk facts: the
        // tasks.json is the bare task array (the canonical consumer contract), and
        // the header fields are intrinsic to the dir identity. This keeps tasks.json
        // a single source of truth rather than duplicating tasks in a separate file.
        const meta = await this.readMeta(dir)
        const keyed = parseSpecId(specId)
        return parseSpecManifest({
            spec_id: specId,
            ...(keyed ? identityOf(keyed.ref) : {issue_number: meta.issue_number}),
            slug: keyed ? keyed.slug : specId,
            repo,
            generated_at: meta.generated_at,
            tasks,
        })
    }

    /**
     * Durably write a spec: `spec.md` + the bare `tasks.json` array. The request
     * header is persisted as a holdout so {@link read} can reconstruct
     * `generated_at` without re-running the generator.
     *
     * `prd` is REQUIRED: the PRD snapshot the spec was generated from is kept
     * beside it as an audit record.
     */
    async write(request: SpecManifest, specMd: string, prd: Prd): Promise<SpecPointer> {
        const parsed = parseSpecManifest(request)
        const dir = specDir(this.dataDir, parsed.repo, parsed.spec_id)
        const tasksJson = stringifyJson(parsed.tasks)

        await atomicWriteFile(join(dir, SPEC_MD_FILE), specMd)
        // tasks.json is the BARE array — the canonical consumer contract.
        await atomicWriteFile(join(dir, TASKS_FILE), tasksJson)
        await atomicWriteFile(join(dir, PRD_FILE), stringifyJson(prd))
        await atomicWriteFile(
            join(dir, META_FILE),
            stringifyJson({
                issue_number: parsed.issue_number,
                linear_id: parsed.linear_id,
                slug: parsed.slug,
                repo: parsed.repo,
                generated_at: parsed.generated_at,
            })
        )

        log.info(`wrote spec ${parsed.spec_id} (${parsed.tasks.length} tasks) to ${dir}`)
        return this.toPointer(parsed)
    }

    /** Build the run-facing {@link SpecPointer} from a request. */
    toPointer(request: SpecManifest): SpecPointer {
        return {
            repo: request.repo,
            spec_id: request.spec_id,
            ...(request.issue_number !== undefined ? {issue_number: request.issue_number} : {}),
            ...(request.linear_id !== undefined ? {linear_id: request.linear_id} : {}),
        }
    }

    private async readMeta(dir: string): Promise<{issue_number: number; generated_at: string}> {
        const raw = await readFile(join(dir, META_FILE), 'utf8')
        const parsed = parseJson(raw, join(dir, META_FILE))
        const meta: Record<string, unknown> =
            parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
        const issueNumber = typeof meta.issue_number === 'number' ? meta.issue_number : 0
        const generatedAt = typeof meta.generated_at === 'string' ? meta.generated_at : ''
        if (generatedAt.length === 0) {
            throw new Error(`spec meta at ${dir} is missing generated_at`)
        }
        return {issue_number: issueNumber, generated_at: generatedAt}
    }
}

const META_FILE = 'spec.meta.json'
