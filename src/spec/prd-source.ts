import type {GhClient} from './gh.js'
import type {LinearClient} from './linear.js'
import {prdLabel, type PrdRef} from './prd-ref.js'
import type {Prd} from './schema.js'

export interface PrdSources {
    readonly gh: GhClient
    readonly linear?: LinearClient | undefined
}

/**
 * Fetch the current PRD for `ref`. GitHub goes through `gh`; Linear validates the
 * snapshot the runner wrote from the Linear MCP, so `snapshot` is required for Linear
 * and meaningless for GitHub.
 */
export async function fetchPrd(
    ref: PrdRef,
    sources: PrdSources,
    opts: {repo?: string; snapshot?: string | undefined}
): Promise<Prd> {
    if (ref.source === 'github') {
        if (opts.snapshot !== undefined) {
            throw new Error(`--snapshot applies only to a Linear PRD, not ${prdLabel(ref)}`)
        }
        return sources.gh.fetchPrd(ref.number, opts.repo === undefined ? {} : {repo: opts.repo})
    }
    if (opts.snapshot === undefined) {
        throw new Error(`${prdLabel(ref)} is a Linear PRD: fetch it through the Linear MCP and pass --snapshot <path>`)
    }
    if (sources.linear === undefined) {
        throw new Error('no Linear snapshot reader is wired')
    }
    return sources.linear.readPrd(ref.id, opts.snapshot)
}

/** UTF-8 bytes of the discussion (comments plus attachment text), which `body` caps do not cover. */
export function discussionSize(prd: Prd): number {
    const bytes = (text: string): number => Buffer.byteLength(text, 'utf8')
    return (
        (prd.comments ?? []).reduce((sum, c) => sum + bytes(c.body), 0) +
        (prd.attachments ?? []).reduce((sum, a) => sum + bytes(a.content ?? ''), 0)
    )
}
