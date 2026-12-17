/**
 * Zod schemas for the durable on-disk spec artifact: acceptance criteria, files,
 * tests, dependencies and the judged risk tier + rationale. `risk_tier` is context
 * for briefs and spec review; it selects no model, gate or reviewer. Legacy
 * review-depth fields are rejected. Parsing throws on any invalid field.
 */
import {z} from 'zod'

/** Judged difficulty × stakes of a task. */
export const RiskTierEnum = z.enum(['low', 'medium', 'high'])

const IssueNumberSchema = z.number().int().positive()
const LinearIdSchema = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-[1-9]\d{0,8}$/)
const IDENTITY_MESSAGE = 'exactly one of issue_number and linear_id is required'

function hasExactlyOneIdentity(v: {issue_number?: number | undefined; linear_id?: string | undefined}): boolean {
    return (v.issue_number === undefined) !== (v.linear_id === undefined)
}

export const PrdCommentSchema = z.object({author: z.string(), created_at: z.string(), body: z.string()}).strict()

export const PrdAttachmentSchema = z
    .object({ref: z.string().min(1), title: z.string(), content: z.string().optional()})
    .strict()

/**
 * A run-facing pointer into the durable spec store, keyed by (repo, spec-id).
 * `spec_id = "<issue>-<slug>"`; the issue number is the stable lookup key.
 */
export const SpecPointerSchema = z
    .object({
        repo: z.string().min(1),
        spec_id: z.string().min(1),
        issue_number: IssueNumberSchema.optional(),
        linear_id: LinearIdSchema.optional(),
    })
    .refine(hasExactlyOneIdentity, IDENTITY_MESSAGE)
export type SpecPointer = z.infer<typeof SpecPointerSchema>

/**
 * One durable spec task. The `.strict()` shape is load-bearing: it makes a
 * resurrected legacy field (`review_depth`, `review_rounds`, a second classifier)
 * a LOUD parse error rather than a silently-ignored extra key — the deleted
 * second axis can never sneak back in through an unknown property.
 */
export const SpecTaskSchema = z
    .object({
        /** Stable task id within the spec (charset enforced by the consumer). */
        task_id: z.string().min(1),
        /** Short human title. */
        title: z.string().min(1),
        /** What the task delivers. */
        description: z.string().min(1),
        /**
         * Exact repository-relative files touched by a coherent task. There is
         * no arbitrary file cap; execution validation checks paths and dependencies.
         */
        files: z.array(z.string().min(1)).min(1),
        slice_id: z.string().min(1).optional(),
        requirement_ids: z.array(z.string().min(1)).min(1).optional(),
        /** ≥1 acceptance criterion; each must be testable (gate enforces non-vagueness). */
        acceptance_criteria: z.array(z.string().min(1)).min(1),
        /** Concrete test descriptions to write first (TDD). ≥1. */
        tests_to_write: z.array(z.string().min(1)).min(1),
        /** Task ids this task depends on (may be empty for a root task). */
        depends_on: z.array(z.string().min(1)).default([]),
        /** Difficulty × stakes; legacy routine/feature/security values parse-fail. */
        risk_tier: RiskTierEnum,
        /** Why this tier — required so the tier is a judgment, not a coin flip. */
        risk_rationale: z.string().min(1),
        /** Per-task TDD opt-out (read from the spec, never from runtime state). */
        tdd_exempt: z.boolean().optional(),
    })
    .strict()

export type SpecTask = z.infer<typeof SpecTaskSchema>

/** A bare array of durable spec tasks — the canonical `tasks.json` on-disk form. */
export const SpecTasksSchema = z.array(SpecTaskSchema).min(1)

/**
 * The durable spec request. Mirrors the on-disk pairing of `spec.md` (free-form
 * markdown, stored separately) with the structured `tasks.json`. `spec_id =
 * "<issue>-<slug>"` — `issue_number` is the stable rerun lookup key.
 */
export const SpecManifestSchema = z
    .object({
        spec_id: z.string().min(1),
        issue_number: IssueNumberSchema.optional(),
        linear_id: LinearIdSchema.optional(),
        slug: z.string().min(1),
        /** Repo identity, e.g. "owner/name" (sanitized to a path segment by the store). */
        repo: z.string().min(1),
        /** ISO-8601 creation timestamp. */
        generated_at: z.string().min(1),
        tasks: SpecTasksSchema,
    })
    .strict()
    .refine(hasExactlyOneIdentity, IDENTITY_MESSAGE)

export type SpecManifest = z.infer<typeof SpecManifestSchema>

/**
 * Parse a bare `tasks.json` array into validated {@link SpecTask}s. LOUD on a
 * missing field, a bad/legacy risk tier, or any unknown (legacy-axis) property.
 */
export function parseSpecTasks(raw: unknown): SpecTask[] {
    return SpecTasksSchema.parse(raw)
}

/** Parse a {@link SpecManifest}. LOUD on any violation (same discipline). */
export function parseSpecManifest(raw: unknown): SpecManifest {
    return SpecManifestSchema.parse(raw)
}

/**
 * The persisted PRD snapshot (S9). `.strict()` is load-bearing: the only writer
 * (`SpecStore.write`) serializes EXACTLY these five keys, so an
 * extra/typo'd key on disk is a corrupt/hand-edited snapshot, not a valid PRD.
 */
export const PrdSchema = z
    .object({
        issue_number: z.number().optional(),
        linear_id: LinearIdSchema.optional(),
        title: z.string(),
        body: z.string(),
        labels: z.array(z.string()),
        body_truncated: z.boolean(),
        body_bytes: z.number().int().optional(),
        /** Discussion context only: never a source of gated requirements. Omitted when empty. */
        comments: z.array(PrdCommentSchema).min(1).optional(),
        /** Linear only: attachments referenced by the description or a comment. Omitted when empty. */
        attachments: z.array(PrdAttachmentSchema).min(1).optional(),
    })
    .strict()
    .refine(hasExactlyOneIdentity, IDENTITY_MESSAGE)
export type Prd = z.infer<typeof PrdSchema>
