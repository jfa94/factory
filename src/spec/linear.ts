/**
 * Linear PRD source. The runner session fetches the issue through the Linear MCP and
 * writes a snapshot file; the CLI never talks to Linear. This module validates that
 * snapshot and turns it into a {@link Prd}. Invalid or foreign input fails closed.
 */
/* eslint-disable security/detect-non-literal-fs-filename -- the snapshot path is confined to the scratch root below */
import {readFile, rm} from 'node:fs/promises'
import {relative, resolve, isAbsolute} from 'node:path'
import {z} from 'zod'
import {parseJson} from '../shared/json.js'
import {capBody, sortComments} from './gh.js'
import {linearRef, prdKey} from './prd-ref.js'
import {PrdAttachmentSchema, PrdCommentSchema, type Prd} from './schema.js'

const SnapshotSchema = z
    .object({
        id: z.string(),
        title: z.string(),
        description: z.string(),
        labels: z.array(z.string()),
        comments: z.array(PrdCommentSchema),
        attachments: z.array(PrdAttachmentSchema),
    })
    .strict()

/** The injectable Linear PRD boundary (the CLI-side half of the MCP fetch). */
export interface LinearClient {
    /** Validate and consume the runner-written snapshot for `id`. */
    readPrd(id: string, snapshotPath: string): Promise<Prd>
}

export class LinearSnapshotError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'LinearSnapshotError'
    }
}

/**
 * Reads snapshots only from under `root` (the repo's `.claude/worktrees`). A snapshot is
 * deleted once it parses, so a later freshness check can never be satisfied by an old file.
 */
export class LinearSnapshotReader implements LinearClient {
    private readonly root: string
    private readonly bodyMaxBytes: number

    constructor(opts: {root: string; bodyMaxBytes: number}) {
        this.root = resolve(opts.root)
        this.bodyMaxBytes = opts.bodyMaxBytes
    }

    async readPrd(id: string, snapshotPath: string): Promise<Prd> {
        const expected = prdKey(linearRef(id))
        const path = resolve(snapshotPath)
        const rel = relative(this.root, path)
        if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
            throw new LinearSnapshotError(`Linear snapshot must be under ${this.root}, got ${snapshotPath}`)
        }
        let raw: string
        try {
            raw = await readFile(path, 'utf8')
        } catch (error) {
            throw new LinearSnapshotError(
                `cannot read Linear snapshot ${snapshotPath}: ${error instanceof Error ? error.message : String(error)}. ` +
                    `Fetch ${expected} through the Linear MCP and write a fresh snapshot first`
            )
        }
        const parsed = SnapshotSchema.safeParse(parseJson(raw, snapshotPath))
        if (!parsed.success) {
            throw new LinearSnapshotError(`invalid Linear snapshot ${snapshotPath}: ${parsed.error.message}`)
        }
        const snap = parsed.data
        let snapId: string
        try {
            snapId = prdKey(linearRef(snap.id))
        } catch {
            throw new LinearSnapshotError(`Linear snapshot id '${snap.id}' is not a Linear issue id`)
        }
        if (snapId !== expected) {
            throw new LinearSnapshotError(`Linear snapshot is for ${snapId}, expected ${expected}`)
        }
        if (snap.title.trim() === '') {
            throw new LinearSnapshotError(`Linear issue ${expected} has an empty title`)
        }
        const searchable = [snap.description, ...snap.comments.map((c) => c.body)]
        for (const attachment of snap.attachments) {
            if (!searchable.some((text) => text.includes(attachment.ref))) {
                throw new LinearSnapshotError(
                    `attachment ${attachment.ref} is not referenced by the description or a comment of ${expected}`
                )
            }
        }

        const {body, body_truncated} = capBody(snap.description, this.bodyMaxBytes)
        const comments = sortComments(snap.comments)
        await rm(path)
        return {
            linear_id: expected,
            title: snap.title,
            body,
            labels: [...snap.labels].sort(),
            body_truncated,
            ...(body_truncated ? {body_bytes: Buffer.byteLength(snap.description, 'utf8')} : {}),
            ...(comments.length > 0 ? {comments} : {}),
            ...(snap.attachments.length > 0 ? {attachments: snap.attachments} : {}),
        }
    }
}
