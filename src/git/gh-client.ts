/**
 * WS3 — typed GhClient over an injectable {@link GhRunner}.
 *
 * Narrow `gh` surface for the branch-protection probe and provisioning (#2 / Δ A).
 * JSON reads FAIL LOUD when `ExecResult.truncated === true` (see {@link parseGhJson})
 * — a clipped `gh --json` payload must NEVER be silently mis-parsed into a wrong
 * control-flow decision.
 */
import {z} from 'zod'
import type {ExecOptions, ExecResult} from '../shared/index.js'
import {createLogger, parseJson} from '../shared/index.js'
import {defaultGhRunner, runOrThrow, type GhRunner} from './exec-tools.js'

const log = createLogger('gh')

/** Branch-protection facts as the probe reads them (raw GET shape, narrowed). */
export interface ProtectionApiResult {
    /** Whether a protection record exists at all (404 → false). */
    enabled: boolean
    /** Required status-check contexts (may be empty). */
    requiredStatusChecks: string[]
    /** `required_status_checks.strict` — branches must be up-to-date before merge. */
    strictUpToDate: boolean
    /** Classic `enforce_admins.enabled`; absent when no classic protection was read. */
    enforceAdmins?: boolean
}

/** Per-call gh options. */
export interface GhOpts {
    cwd?: string
}

/** The typed `gh` surface WS3 depends on. */
export interface GhClient {
    /** GET branch-protection via `gh api` (probe; 404 → not enabled). */
    repoProtection(owner: string, repo: string, branch: string, opts?: GhOpts): Promise<ProtectionApiResult>
    /** PUT branch-protection via `gh api` (--provision ONLY). */
    putProtection(owner: string, repo: string, branch: string, body: ProtectionPutBody, opts?: GhOpts): Promise<void>
    /** Add required checks without replacing review, restriction, admin or deletion policy. */
    strengthenStatusChecks?(
        owner: string,
        repo: string,
        branch: string,
        contexts: readonly string[],
        opts?: GhOpts
    ): Promise<void>
}

/** Body for a branch-protection PUT (the subset WS3 sets). */
export interface ProtectionPutBody {
    requiredStatusChecks: string[]
    strict: boolean
    /**
     * `enforce_admins` — apply the rules to repo admins too. Defaults TRUE (the
     * run/staging profiles). Develop's baseline profile (D74) sets FALSE so
     * admins can push straight to develop between runs.
     */
    enforceAdmins?: boolean
}

// ---------------------------------------------------------------------------
// Zod shapes for the gh JSON payloads (LOUD on a wrong shape).
// ---------------------------------------------------------------------------

/** `gh api …/branches/…/protection` — only the fields the protection read consumes. */
const GhProtectionSchema = z.object({
    required_status_checks: z
        .object({strict: z.boolean().optional(), contexts: z.array(z.string()).optional()})
        .nullish(),
    enforce_admins: z.object({enabled: z.boolean()}).nullish(),
})

/** `gh api …/rules/branches/…` — the rules in force on a branch, from every ruleset. */
const GhBranchRulesSchema = z.array(
    z.object({
        type: z.string(),
        parameters: z
            .object({
                strict_required_status_checks_policy: z.boolean().optional(),
                required_status_checks: z.array(z.object({context: z.string()})).optional(),
            })
            .optional(),
    })
)

/**
 * Parse a `gh --json` payload, FAILING LOUD on truncation. A clipped payload is
 * never parsed: a half-read JSON array would either throw a confusing JSON error
 * or — worse — parse to a wrong-but-valid prefix and drive a bad decision.
 */
export function parseGhJson<T>(result: ExecResult, schema: z.ZodType<T>, where: string): T {
    if (result.truncated) {
        throw new Error(
            `gh: output of '${where}' was TRUNCATED (hit maxBuffer) — refusing to parse a clipped JSON payload`
        )
    }
    const raw = parseJson(result.stdout, where)
    return schema.parse(raw)
}

/** Uniform Error for a non-zero `gh api <path>` exit — shared by the protection reads. */
function ghApiFailure(path: string, r: ExecResult): Error {
    return new Error(`gh api ${path} failed (code=${r.code ?? 'null'}): ${r.stderr.trim()}`)
}

/** Default GhClient over the real (or an injected) gh runner. */
export class DefaultGhClient implements GhClient {
    private readonly runner: GhRunner

    constructor(runner: GhRunner = defaultGhRunner) {
        this.runner = runner
    }

    private execOpts(opts?: GhOpts): ExecOptions {
        const cwd = opts?.cwd
        return cwd != null && cwd.length > 0 ? {cwd} : {}
    }

    /** Classic protection and branch rulesets, unioned: either source can require the checks. */
    async repoProtection(owner: string, repo: string, branch: string, opts?: GhOpts): Promise<ProtectionApiResult> {
        const classic = await this.classicProtection(owner, repo, branch, opts)
        const rules = await this.rulesetChecks(owner, repo, branch, opts)
        if (rules === undefined) {
            return classic
        }
        return {
            ...classic,
            enabled: true,
            requiredStatusChecks: [...new Set([...classic.requiredStatusChecks, ...rules.contexts])],
            strictUpToDate: classic.strictUpToDate || rules.strict,
        }
    }

    /** Required-status-check rules from rulesets; undefined when none apply. */
    private async rulesetChecks(
        owner: string,
        repo: string,
        branch: string,
        opts?: GhOpts
    ): Promise<{contexts: string[]; strict: boolean} | undefined> {
        const path = `repos/${owner}/${repo}/rules/branches/${encodeURIComponent(branch)}`
        const r = await this.runner(['api', path], this.execOpts(opts))
        if (r.code !== 0) {
            if (/404|Not Found/i.test(r.stderr)) {
                return undefined
            }
            throw ghApiFailure(path, r)
        }
        const checks = parseGhJson(r, GhBranchRulesSchema, path).filter(
            (rule) => rule.type === 'required_status_checks'
        )
        if (checks.length === 0) {
            return undefined
        }
        return {
            contexts: checks.flatMap((rule) => (rule.parameters?.required_status_checks ?? []).map((c) => c.context)),
            strict: checks.some((rule) => rule.parameters?.strict_required_status_checks_policy === true),
        }
    }

    private async classicProtection(
        owner: string,
        repo: string,
        branch: string,
        opts?: GhOpts
    ): Promise<ProtectionApiResult> {
        const path = `repos/${owner}/${repo}/branches/${branch}/protection`
        const r = await this.runner(['api', path], this.execOpts(opts))
        // A 404 (no protection) is the ANSWER, not an error: gh exits non-zero. Only
        // a real failure (auth, network) should throw — distinguish by stderr.
        if (r.code !== 0) {
            if (/404|Not Found|Branch not protected/i.test(r.stderr)) {
                return {
                    enabled: false,
                    requiredStatusChecks: [],
                    strictUpToDate: false,
                }
            }
            throw ghApiFailure(path, r)
        }
        if (r.truncated) {
            throw new Error(`gh api ${path}: output truncated — refusing to parse clipped protection JSON`)
        }
        const raw = GhProtectionSchema.parse(parseJson(r.stdout, path))
        const rsc = raw.required_status_checks ?? null
        const enforceAdmins = raw.enforce_admins?.enabled
        return {
            enabled: true,
            requiredStatusChecks: rsc?.contexts ?? [],
            strictUpToDate: rsc?.strict === true,
            ...(enforceAdmins === undefined ? {} : {enforceAdmins}),
        }
    }

    async strengthenStatusChecks(
        owner: string,
        repo: string,
        branch: string,
        contexts: readonly string[],
        opts?: GhOpts
    ): Promise<void> {
        const path = `repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}/protection/required_status_checks`
        const current = await runOrThrow('gh', this.runner, ['api', path], this.execOpts(opts))
        const state = parseGhJson(
            current,
            z.object({checks: z.array(z.object({context: z.string(), app_id: z.number().nullable()}))}),
            'required status checks'
        )
        const checks = [...state.checks]
        for (const context of contexts) {
            if (!checks.some((check) => check.context === context)) {
                checks.push({context, app_id: -1})
            }
        }
        await runOrThrow('gh', this.runner, ['api', '--method', 'PATCH', path, '--input', '-'], {
            ...this.execOpts(opts),
            input: JSON.stringify({strict: true, checks}),
        })
    }

    async putProtection(
        owner: string,
        repo: string,
        branch: string,
        body: ProtectionPutBody,
        opts?: GhOpts
    ): Promise<void> {
        const path = `repos/${owner}/${repo}/branches/${branch}/protection`
        const payload = JSON.stringify({
            required_status_checks: {
                strict: body.strict,
                contexts: body.requiredStatusChecks,
            },
            enforce_admins: body.enforceAdmins ?? true,
            required_pull_request_reviews: null,
            restrictions: null,
            // D55: GitHub defaults allow_deletions to FALSE, which made every leftover
            // per-run staging branch undeletable by hand until its protection rule was
            // torn down via the API. The plugin never relies on deletion-blocking (its
            // own teardown always deletes protection first), so keep leftovers deletable.
            allow_deletions: true,
        })
        log.info(`provisioning branch protection for ${owner}/${repo}@${branch}`)
        await runOrThrow('gh', this.runner, ['api', '--method', 'PUT', path, '--input', '-'], {
            ...this.execOpts(opts),
            input: payload,
        })
    }
}
