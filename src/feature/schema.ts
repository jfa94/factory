import {createHash} from 'node:crypto'
import {z} from 'zod'
import {PrdSchema, SpecTaskSchema} from '../spec/schema.js'
import {executionOrder, SpecViolations, violationsOf} from '../spec/execution.js'
import {extractPrdRequirements} from '../spec/gates.js'
import {GenerateResultSchema} from '../spec/agents.js'

export const VERSION = 2
export const REPAIR_PASSES = 3
/** Claims handed to one finding-verifier attempt; the rest wait for the next attempt. */
export const CONFIRM_BATCH = 2
export const IdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
export const ShaSchema = z.string().regex(/^[a-f0-9]{40,64}$/)
export const FeatureTaskSchema = SpecTaskSchema.extend({
    slice_id: IdSchema,
    requirement_ids: z.array(IdSchema).min(1),
})
export const FeatureSpecSchema = z
    .object({
        version: z.literal(VERSION),
        revision: z.number().int().positive(),
        base_sha: ShaSchema,
        prd: PrdSchema,
        spec_md: z.string().min(1),
        contracts: z.record(z.string()),
        tasks: z.array(FeatureTaskSchema).min(1),
    })
    .strict()
export type FeatureSpec = z.infer<typeof FeatureSpecSchema>
export type FeatureTask = z.infer<typeof FeatureTaskSchema>

export function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function validateFeatureSpec(raw: unknown): FeatureSpec {
    const spec = FeatureSpecSchema.parse(raw)
    const violations: string[] = []
    try {
        spec.tasks = executionOrder(spec.tasks) as FeatureTask[]
    } catch (error) {
        violations.push(...violationsOf(error))
    }
    const requirements = extractPrdRequirements(spec.prd.body).map((text, index) => ({id: `R${index + 1}`, text}))
    if (requirements.length === 0) {
        violations.push('PRD has no requirements')
    }
    const ids = new Set(requirements.map((row) => row.id))
    const covered = new Set<string>()
    for (const task of spec.tasks) {
        for (const id of task.requirement_ids) {
            if (ids.has(id)) {
                covered.add(id)
            } else {
                violations.push(`${task.task_id}: unknown requirement ${id}`)
            }
        }
    }
    for (const id of ids) {
        if (!covered.has(id)) {
            violations.push(`uncovered requirement ${id}`)
        }
    }
    if (violations.length > 0) {
        throw new SpecViolations(violations)
    }
    return spec
}

export const StageSchema = z.enum([
    'prepare',
    'tests',
    'implement',
    'task-check',
    'task-review',
    'slice-check',
    'slice-review',
    'docs',
    'e2e-author',
    'feature-check',
    'feature-review',
    'acceptance',
    'confirm',
    'spec-repair',
    'spec-review',
    'deliver',
])
export type Stage = z.infer<typeof StageSchema>
const ClaimSchema = z.object({
    id: IdSchema,
    reviewer: z.string().min(1),
    severity: z.enum(['important', 'critical']),
    file: z.string().min(1),
    line: z.number().int().positive(),
    quote: z.string().min(10),
    claim: z.string().min(1).max(300),
})
export type Claim = z.infer<typeof ClaimSchema>
export const AttemptSchema = z.object({
    id: IdSchema,
    stage: StageSchema,
    base_sha: ShaSchema,
    head_sha: ShaSchema,
    spec_digest: z.string(),
    worktree: z.string(),
    roles: z.array(z.string()),
    issued_at: z.string(),
    /** Roles whose staged result was missing at explicit recovery; the next execute re-issues only these. */
    redispatch: z.array(z.string()).optional(),
    /** Per-role model override; set on a final repair pass and kept across re-issue and redispatch. */
    models: z.record(z.literal('opus')).optional(),
})
export type Attempt = z.infer<typeof AttemptSchema>
export const FeatureRunSchema = z
    .object({
        version: z.literal(VERSION),
        run_id: IdSchema,
        repo: z.string().min(1),
        root: z.string(),
        branch: z.string(),
        worktree: z.string(),
        base_branch: z.string(),
        remote: z.string(),
        // local: verify fully, then park before any remote write until resume --ship authorizes delivery.
        ship_mode: z.enum(['live', 'no-ship', 'local']),
        debug: z.boolean(),
        e2e: z.boolean(),
        ignore_quota: z.boolean(),
        owner_session: z.string().optional(),
        spec: FeatureSpecSchema,
        spec_digest: z.string(),
        status: z.enum([
            'running',
            'parked',
            'waiting',
            'awaiting-merge',
            'ready-for-review',
            'completed',
            'cancelled',
        ]),
        wait_since: z.string().optional(),
        /** HEAD of the last flaky check; a second flake there is a failure. */
        flaky_head: ShaSchema.optional(),
        stop_reason: z
            .object({
                kind: z.enum([
                    'operator',
                    'quota',
                    'ci',
                    'environment',
                    'producer',
                    'spec',
                    'context',
                    'authorization',
                ]),
                message: z.string(),
            })
            .optional(),
        stage: StageSchema,
        task_index: z.number().int().min(0),
        accepted_sha: ShaSchema,
        verified_feature: z.object({head_sha: ShaSchema, spec_digest: z.string()}).optional(),
        task_base_sha: ShaSchema,
        slice_base_sha: ShaSchema,
        attempts: z.record(z.number().int().min(0)),
        in_flight: AttemptSchema.optional(),
        checkpoints: z.array(z.object({task_id: IdSchema, head_sha: ShaSchema, spec_digest: z.string()})),
        answers: z.array(z.object({task_id: IdSchema, question: z.string(), answer: z.string(), at: z.string()})),
        question: z.string().optional(),
        feedback: z.array(z.string()),
        /** Per-role reasons for rejected results since the last accepted one; never spends repair passes. */
        rejections: z.record(z.array(z.string())).optional(),
        /** The scheduled repair is the scope's final pass; its producer dispatch escalates to Opus. */
        final_pass: z.literal(true).optional(),
        /** Consecutive transient infrastructure failures. */
        transient_failures: z.number().int().positive().optional(),
        /** A repair's re-review: `boundary` reviews only base..HEAD plus whether these prior claims are resolved. */
        rereview: z
            .object({
                boundary: z.enum(['task-review', 'slice-review', 'feature-review']),
                base: ShaSchema,
                claims: z.array(
                    z.object({
                        file: z.string().optional(),
                        line: z.number().int().positive().optional(),
                        claim: z.string(),
                    })
                ),
            })
            .optional(),
        claims: z.array(ClaimSchema),
        confirmed_claims: z.array(ClaimSchema).default([]),
        /**
         * Review boundary while its claims are confirmed (stage `confirm`), and the boundary a
         * scheduled repair returns to once its producer finishes.
         */
        after_confirm: StageSchema.optional(),
        /** The boundary whose repair passes ran out; `resume --answer` grants or accepts from it. */
        exhausted: z.object({scope: z.string(), boundary: StageSchema, feedback: z.array(z.string())}).optional(),
        candidate_satisfied: z.boolean(),
        repaired_spec: FeatureSpecSchema.optional(),
        delivery: z.object({
            pr_number: z.number().int().positive().optional(),
            head_sha: ShaSchema.optional(),
            url: z.string().optional(),
            outcome: z.enum(['merged', 'no-change', 'review']).optional(),
        }),
        audit: z.array(
            z.object({at: z.string(), event: z.string(), stage: StageSchema, head_sha: ShaSchema, details: z.unknown()})
        ),
    })
    .strict()
export type FeatureRun = z.infer<typeof FeatureRunSchema>
export function terminal(run: FeatureRun): boolean {
    return ['completed', 'ready-for-review', 'cancelled'].includes(run.status)
}

const ResultFields = {
    status: z.enum(['done', 'already-satisfied', 'needs-context', 'spec-defect', 'blocked']),
    message: z.string().optional(),
    confirmations: z.array(z.object({id: IdSchema, confirmed: z.boolean(), evidence: z.string().min(10)})).optional(),
    acceptance: z.array(z.object({id: z.string(), met: z.boolean(), evidence: z.string().min(10)})).optional(),
    repaired_spec: GenerateResultSchema.optional(),
}
/** What one agent writes. Identity comes from the staged path; unknown keys are stripped. */
export const AgentResultSchema = z.object({
    ...ResultFields,
    claims: z.array(ClaimSchema.omit({id: true, reviewer: true})).optional(),
})
export type AgentResult = z.infer<typeof AgentResultSchema>
/** The merged attempt result with engine-bound reviewer identity. */
export const ResultSchema = z.object({
    ...ResultFields,
    reviews: z.array(z.object({reviewer: z.string(), claims: z.array(ClaimSchema)})).optional(),
    /** The role whose non-done status won the merge; bound from its staged path. */
    halted_role: z.string().optional(),
})
export type FeatureResult = z.infer<typeof ResultSchema>

/** What the runner posts to Linear once the feature is merged. */
export interface PrdWriteback {
    linear_id: string
    comment: string
}

export type FeatureAction =
    | {
          kind: 'execute'
          run_id: string
          attempt: Attempt
          staged: Record<string, string>
          prompts: Record<string, string>
          /** Agent tool `model` per role, when the engine escalates one. */
          models?: Record<string, 'opus'>
      }
    | {kind: 'wait'; run_id: string; reason: string; retry_after_seconds: number}
    | {kind: 'park'; run_id: string; reason: string}
    | {
          kind: 'terminal'
          run_id: string
          status: FeatureRun['status']
          delivery: FeatureRun['delivery']
          /** Linear PRDs only, set on the merge transition: the runner posts the comment and moves the issue to Done. */
          prd_writeback?: PrdWriteback
      }
