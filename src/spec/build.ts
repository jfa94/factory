/**
 * The DETERMINISTIC spec-build seam (Model A): resolve → gate → store.
 *
 * The spec pipeline needs two live agent spawns (spec-generator + spec-reviewer),
 * which a `factory` subprocess cannot do (no Agent tool). So the in-process
 * {@link import("./pipeline.js").runSpecPipeline} is split into three
 * runner-sequenced reporter actions; the in-session runner owns the
 * agent spawns AND the bounded regeneration loop, this module owns the
 * deterministic glue (resolveByRef / PRD fetch / spec gates / review
 * adjudication / store.write). The `factory spec` subcommand
 * (`src/cli/subcommands/spec.ts`) is a thin CLI wrapper; `/factory:debug`
 * (`src/debug/spec-source.ts`) reuses these UNCHANGED with a synthetic-PRD
 * `SpecBuildDeps` — living here (not in the CLI) keeps that reuse from
 * creating a cli↔debug package cycle.
 *
 * State is threaded through a TRANSIENT scratch dir, `specBuildDir(scratchRoot,repo,ref)`,
 * rooted at `<repo>/.claude/worktrees` (`defaultSpecBuildRoot()`) — NOT the plugin dataDir the
 * durable stores use, since this holds only pre-validation agent output, never
 * durable state. It holds four files: `prd.json` (written by `resolve`),
 * `generated.json` (written by the runner after spawning the generator),
 * `verdict.json` (written by the runner after spawning the reviewer), and
 * `attempts.json` (the ENGINE-owned regen counter — reset by `resolve`,
 * consumed at both revise sites). Every action takes a (repo, ref) pair and
 * recomputes the scratch dir, so the runner never threads paths by hand — each
 * envelope also echoes the concrete paths.
 *
 * Loop (runner-sequenced, ENGINE-bounded):
 *   resolve → generate(spawn) → [spawn generator → write generated.json] → gate
 *   gate    → revise(blockers)→ [re-spawn generator with blockers] → gate
 *           → review(spawn)   → [spawn reviewer → write verdict.json] → store
 *   store   → revise(reason)  → [re-spawn generator] → gate
 *           → stored(pointer) → DONE (go to `run create`)
 *   Either revise site past config.spec.maxRegenIterations → spec-defect (TERMINAL).
 *
 * Mirrors {@link import("./pipeline.js").runSpecPipeline} exactly (same
 * gates, same 56/60+floor adjudication, same request construction) — the only
 * difference is WHO drives the agent spawns and the loop.
 */
import {dirname, join} from 'node:path'
import {readFile, rm} from 'node:fs/promises'
import {z} from 'zod'
import {atomicWriteFile} from '../shared/atomic-write.js'
import {stringifyJson, readJsonFile, readAgentJsonFile, unwrapJson, parseJson, JsonParseError} from '../shared/json.js'
import {specBuildDir, specDir} from './paths.js'
import {makeSpecId, type SpecStore} from './store.js'
import type {GhClient} from './gh.js'
import type {LinearClient} from './linear.js'
import {discussionSize, fetchPrd} from './prd-source.js'
import {identityOf, prdLabel, type PrdRef} from './prd-ref.js'
import type {Prd} from './schema.js'
import {runSpecGates, specifiabilityGate, extractPrdRequirements} from './gates.js'
import {decideSpecReview, parseReviewVerdict, type ReviewVerdict} from './review.js'
import {
    parseGenerateResult,
    buildGenerateSpawn,
    buildReviewSpawn,
    buildReviseSpawn,
    type SpecSpawnSpec,
    type GenerateResult,
} from './agents.js'
import type {Config} from '../config/schema.js'
import {evaluate as evaluateQuota, type UsageSignal} from '../quota/index.js'
import {parseSpecManifest, type SpecManifest, type SpecPointer} from './schema.js'
import {violationsOf} from './execution.js'
import {nowIso} from '../shared/time.js'
import {digest, validateFeatureSpec} from '../feature/schema.js'
import type {RepositorySnapshot} from './snapshot.js'

/** Scratch file names threaded between the three actions. */
const PRD_FILE = 'prd.json'
const GENERATED_FILE = 'generated.json'
const VERDICT_FILE = 'verdict.json'
/** Engine-owned regen counter (`{"iterations": n}`) — see {@link consumeRegenOrDefect}. */
const ATTEMPTS_FILE = 'attempts.json'

async function withRepositoryContext<C>(
    spawn: SpecSpawnSpec<C>,
    deps: SpecBuildDeps,
    repo: string,
    ref: PrdRef,
    prd: Prd
): Promise<SpecSpawnSpec<C>> {
    if (!deps.snapshot) {
        return spawn
    }
    const snapshot = await readJsonFile<RepositorySnapshot>(
        join(specBuildDir(deps.scratchRoot, repo, ref), 'context.json')
    )
    return {
        ...spawn,
        context: {
            ...spawn.context,
            repository_snapshot: snapshot,
            requirements: extractPrdRequirements(prd.body).map((text, index) => ({id: `R${index + 1}`, text})),
        },
    }
}

/** The runner-facing spawn: the apex pin plus a brief file holding the context, named by a two-line prompt. */
export type SpecDispatch = Omit<SpecSpawnSpec, 'context'> & {readonly brief_path: string; readonly prompt: string}

const BRIEF_TASK = {
    generate: 'Generate the spec for this PRD.',
    revise: 'Revise the prior spec (`prior_spec_md`, `prior_tasks`) so it clears every `review_feedback` item. Patch it; do not re-author it.',
    review: 'Review the generated spec against the PRD (generation review).',
} as const

/**
 * Write the agent's brief and clear its result file, so a missing write never re-reads a stale result.
 * The agent writes its own result: a runner copying a large reply was the canary #5/#6 stall.
 */
async function dispatch<C>(
    spawn: SpecSpawnSpec<C>,
    repo: string,
    task: keyof typeof BRIEF_TASK,
    resultPath: string
): Promise<SpecDispatch> {
    const {context, ...pin} = spawn
    const briefPath = join(dirname(resultPath), `${spawn.role}.brief.md`)
    const shape = spawn.role === 'spec-reviewer' ? 'ReviewVerdict' : 'GenerateResult'
    await rm(resultPath, {force: true})
    await atomicWriteFile(
        briefPath,
        [
            `# Factory spec brief: ${spawn.role}`,
            '',
            `Repository \`${repo}\`. ${BRIEF_TASK[task]}`,
            '',
            '## Context',
            '',
            '```json',
            stringifyJson(context).trimEnd(),
            '```',
            '',
            '## Result',
            '',
            `Use the Write tool to write your ${shape} JSON object, and nothing else, to \`${resultPath}\`,`,
            `replacing any file there. Then reply with only \`wrote ${resultPath}\`.`,
            '',
        ].join('\n')
    )
    return {
        ...pin,
        brief_path: briefPath,
        prompt: [
            `Factory pipeline-runner dispatch for ${repo}, as role ${spawn.role}.`,
            `Read your brief at ${briefPath} and follow it; it names the file your JSON result goes to.`,
        ].join('\n'),
    }
}

/** The single JSON document each `factory spec` action emits — the runner's contract. */
export type SpecBuildEnvelope =
    | {
          /**
           * Quota stop BEFORE any apex spend (shape-aligned with the next-action pause,
           * src/orchestrator/quota-gate.ts quotaStopFields). TERMINAL for Phase 1: the
           * runner spawns NOTHING and stops loud. No run exists yet, so nothing is
           * parked and no state is written; a re-run after the window resets (or with
           * `--ignore-quota`) starts the loop cleanly. Emitted when the pacer says
           * the 5h/7d window is breached (or the usage signal is unavailable —
           * fail-closed) before the generate spawn.
           */
          readonly kind: 'pause'
          readonly repo: string
          readonly prd: string
          readonly scope: '5h' | '7d' | 'unavailable'
          readonly reason: string
          readonly resets_at_epoch?: number
      }
    | {
          /**
           * Deterministic pre-generation refusal (S9, Decision 47) — the PRD cannot
           * support spec generation. TERMINAL: the runner spawns NOTHING and stops
           * loud; `blockers` tells the PRD author exactly what to add. Zero agent cost.
           */
          readonly kind: 'unspecifiable'
          readonly repo: string
          readonly prd: string
          /** Scratch prd.json — already written, kept as an inspection aid. */
          readonly prd_path: string
          readonly blockers: readonly string[]
      }
    | {
          /** No spec yet — spawn the generator, then write `generated_path` and call `gate`. */
          readonly kind: 'generate'
          readonly repo: string
          readonly prd: string
          readonly spawn: SpecDispatch
          readonly prd_path: string
          readonly generated_path: string
          /** The runner's bound on the generate/review loop (config.spec.maxRegenIterations). */
          readonly max_iterations: number
      }
    | {
          /** Gates passed — spawn the reviewer, then write `verdict_path` and call `store`. */
          readonly kind: 'review'
          readonly repo: string
          readonly prd: string
          readonly spawn: SpecDispatch
          readonly generated_path: string
          readonly verdict_path: string
      }
    | {
          /** The spec needs revision (gate blockers OR a sub-threshold review) — patch + re-gate. */
          readonly kind: 'revise'
          readonly repo: string
          readonly prd: string
          readonly source: 'gate' | 'review'
          readonly reason: string
          readonly blockers: readonly string[]
          /**
           * The generator re-spawn, carrying the PRIOR spec + blockers so the agent patches
           * it rather than re-authoring from the PRD (symmetric with `generate`/`review`).
           * Invariant: `spawn.context.review_feedback` is built from `blockers` at the single
           * construction site below — the two never diverge.
           */
          readonly spawn: SpecDispatch
          readonly generated_path: string
      }
    | {
          /**
           * The regen loop exhausted `config.spec.maxRegenIterations` without a spec
           * that passes gate + review — TERMINAL, ENGINE-enforced (Model A: the runner
           * counts nothing). The runner spawns NOTHING and stops loud; `blockers` is
           * the latest round's feedback — the PRD (or the spec dial) needs human rework.
           */
          readonly kind: 'spec-defect'
          readonly repo: string
          readonly prd: string
          readonly source: 'gate' | 'review'
          readonly iterations: number
          readonly max_iterations: number
          readonly reason: string
          readonly blockers: readonly string[]
      }
    | {
          /** PASS — the spec is durably stored; the runner proceeds to `run create`. */
          readonly kind: 'stored'
          readonly repo: string
          readonly prd: string
          readonly pointer: SpecPointer
      }

/** The deps the testable cores need (injected in tests; production-wired by the CLI). */
export interface SpecBuildDeps {
    readonly snapshot?: () => Promise<RepositorySnapshot>
    readonly featureDataDir?: string
    readonly store: SpecStore
    readonly gh: GhClient
    /** Validates the runner-written Linear snapshot; required only for `--linear` PRDs. */
    readonly linear?: LinearClient
    readonly config: Config
    /** Usage signal for the ENTRY quota gate — read by `resolveSpec` only. */
    readonly usage: UsageSignal
    /** Epoch-SECONDS clock for the pacer (injected for testability). */
    readonly now: () => number
    /**
     * Root for the transient generate/review scratch files (NOT the plugin dataDir —
     * `store`/`config` already carry their own dataDir closure independently).
     * Production wiring points this at {@link defaultSpecBuildRoot} (the repo's
     * `.claude/worktrees`); tests pass their own isolated tmp root for cleanup/collision safety.
     */
    readonly scratchRoot: string
}

/** Resolve the scratch paths for a (repo, ref) build. */
function scratchPaths(
    scratchRoot: string,
    repo: string,
    ref: PrdRef
): {
    prdPath: string
    generatedPath: string
    verdictPath: string
    attemptsPath: string
} {
    const dir = specBuildDir(scratchRoot, repo, ref)
    return {
        prdPath: join(dir, PRD_FILE),
        generatedPath: join(dir, GENERATED_FILE),
        verdictPath: join(dir, VERDICT_FILE),
        attemptsPath: join(dir, ATTEMPTS_FILE),
    }
}

/**
 * Read the regen counter; a missing/unreadable/garbage file reads as 0. This
 * cannot extend a LIVE loop (a scratch wipe already breaks it via
 * generated.json) — it only restarts the budget together with the files.
 */
async function readAttempts(attemptsPath: string): Promise<number> {
    try {
        const raw = await readJsonFile<{iterations?: unknown}>(attemptsPath)
        const n = raw.iterations
        return typeof n === 'number' && Number.isInteger(n) && n >= 0 ? n : 0
    } catch {
        return 0
    }
}

/**
 * Engine-owned regen bound (Model A — the runner counts nothing): consume ONE
 * regeneration from the shared attempts counter, or cut the loop. Gate and
 * review revises draw from the SAME counter, so `config.spec.maxRegenIterations`
 * bounds TOTAL regenerations per build. Returns null when the revise may
 * proceed (counter bumped), else the terminal `spec-defect` envelope.
 */
async function consumeRegenOrDefect(
    deps: SpecBuildDeps,
    repo: string,
    ref: PrdRef,
    {source, blockers}: {source: 'gate' | 'review'; blockers: readonly string[]}
): Promise<SpecBuildEnvelope | null> {
    const {attemptsPath} = scratchPaths(deps.scratchRoot, repo, ref)
    const max = deps.config.spec.maxRegenIterations
    const prior = await readAttempts(attemptsPath)
    if (prior >= max) {
        const stage = source === 'gate' ? 'the deterministic gates' : 'review'
        return {
            kind: 'spec-defect',
            repo,
            prd: prdLabel(ref),
            source,
            iterations: prior,
            max_iterations: max,
            reason: `spec regeneration bound exhausted (${prior}/${max}) — the spec never passed ${stage}; the PRD likely needs rework`,
            blockers,
        }
    }
    await atomicWriteFile(attemptsPath, stringifyJson({iterations: prior + 1}))
    return null
}

/**
 * The entry quota check: same reading→decision mapping as the run-level
 * `applyQuotaGate` (src/orchestrator/quota-gate.ts) but with NO state write —
 * Phase 1 has no run to park. Returns null on proceed (or ignoreQuota), else
 * the terminal `pause` envelope.
 */
async function quotaPause(
    deps: SpecBuildDeps,
    repo: string,
    ref: PrdRef,
    ignoreQuota: boolean
): Promise<SpecBuildEnvelope | null> {
    if (ignoreQuota) {
        return null
    }
    const decision = evaluateQuota(await deps.usage.read(), deps.config, deps.now())
    if (decision.kind === 'proceed') {
        return null
    }
    return {
        kind: 'pause',
        repo,
        prd: prdLabel(ref),
        scope: decision.kind === 'pause-5h' ? '5h' : decision.kind === 'suspend-7d' ? '7d' : 'unavailable',
        reason: decision.reason,
        ...(decision.kind === 'unavailable-halt' ? {} : {resets_at_epoch: decision.resetsAtEpoch}),
    }
}

// ---------------------------------------------------------------------------
// resolve
// ---------------------------------------------------------------------------

/**
 * Begin generation: fetch the PRD, persist it to the scratch dir, and emit the
 * apex-pinned generate spawn. An existing spec for the PRD is NOT deleted here —
 * `storeSpec` replaces it only after the new spec passes gate + review, so a
 * mid-loop failure (or quota pause) leaves it intact.
 */
export async function resolveSpec(
    deps: SpecBuildDeps,
    repo: string,
    ref: PrdRef,
    {ignoreQuota = false, snapshot}: {ignoreQuota?: boolean; snapshot?: string} = {}
): Promise<SpecBuildEnvelope> {
    const prd = await fetchPrd(ref, deps, {repo, snapshot})
    const {prdPath, generatedPath, attemptsPath} = scratchPaths(deps.scratchRoot, repo, ref)
    await atomicWriteFile(prdPath, stringifyJson(prd))
    if (deps.snapshot) {
        await atomicWriteFile(
            join(specBuildDir(deps.scratchRoot, repo, ref), 'context.json'),
            stringifyJson(await deps.snapshot())
        )
    }

    if (prd.body_truncated) {
        return {
            kind: 'unspecifiable',
            repo,
            prd: prdLabel(ref),
            prd_path: prdPath,
            blockers: [
                `PRD body is ${String(prd.body_bytes ?? 'more than')} bytes, over spec.prdBodyMaxBytes ` +
                    `(${String(deps.config.spec.prdBodyMaxBytes)}); shorten the PRD or raise the setting`,
            ],
        }
    }

    // Comments and attachments are context, never silently clipped: over the cap is a PRD defect.
    const discussionBytes = discussionSize(prd)
    if (discussionBytes > deps.config.spec.prdBodyMaxBytes) {
        return {
            kind: 'unspecifiable',
            repo,
            prd: prdLabel(ref),
            prd_path: prdPath,
            blockers: [
                `PRD comments and attachments are ${discussionBytes} bytes, over spec.prdBodyMaxBytes ` +
                    `(${String(deps.config.spec.prdBodyMaxBytes)}); trim the discussion or raise the setting`,
            ],
        }
    }

    // S9 (Decision 47): deterministic specifiability refusal BEFORE any agent
    // spawn — an unspecifiable PRD never costs an apex generator turn.
    const specifiability = specifiabilityGate(prd.body)
    if (!specifiability.passed) {
        return {
            kind: 'unspecifiable',
            repo,
            prd: prdLabel(ref),
            prd_path: prdPath,
            blockers: specifiability.blockers,
        }
    }

    // ENTRY quota gate (Decision 24 curve, same mapping as applyQuotaGate but with
    // no state write — no run exists yet). Deliberately the ONLY quota check in
    // the seam: `unspecifiable` beats pause (the author learns the
    // PRD is broken even over quota), and a mid-loop gate at gate/store would
    // discard the already-paid generator spawn — continuation is bounded by the
    // attempts counter instead. Fail-closed: an unobservable reading pauses.
    const pause = await quotaPause(deps, repo, ref, ignoreQuota)
    if (pause) {
        return pause
    }

    // A generate spawn starts a FRESH build loop — reset the regen budget.
    await atomicWriteFile(attemptsPath, stringifyJson({iterations: 0}))

    return {
        kind: 'generate',
        repo,
        prd: prdLabel(ref),
        spawn: await dispatch(
            await withRepositoryContext(buildGenerateSpawn(prd), deps, repo, ref, prd),
            repo,
            'generate',
            generatedPath
        ),
        prd_path: prdPath,
        generated_path: generatedPath,
        max_iterations: deps.config.spec.maxRegenIterations,
    }
}

// ---------------------------------------------------------------------------
// gate
// ---------------------------------------------------------------------------

class MissingOutputError extends Error {}

/** An agent's result file, or undefined when it wrote none. */
async function readResult(path: string): Promise<string | undefined> {
    try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- engine-derived scratch path
        return await readFile(path, 'utf8')
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return undefined
        }
        throw error
    }
}

/**
 * Run the deterministic spec gates against the generator's output. On a block, emit
 * `revise` (the runner re-spawns the generator with the blockers). On a pass,
 * emit the apex-pinned review spawn. `generated.json` is UNTRUSTED agent output, so
 * it is parsed loudly via {@link parseGenerateResult}.
 */
export async function gateSpec(deps: SpecBuildDeps, repo: string, ref: PrdRef): Promise<SpecBuildEnvelope> {
    const {prdPath, generatedPath, verdictPath} = scratchPaths(deps.scratchRoot, repo, ref)
    const prd = await readJsonFile<Prd>(prdPath)
    const raw = await readResult(generatedPath)
    let generated: GenerateResult
    try {
        if (raw === undefined) {
            throw new MissingOutputError(`No generated output was written to ${generatedPath}`)
        }
        generated = parseGenerateResult(JSON.parse(unwrapJson(raw)))
    } catch (error) {
        if (!(error instanceof z.ZodError || error instanceof SyntaxError || error instanceof MissingOutputError)) {
            throw error
        }
        const reason =
            error instanceof MissingOutputError ? error.message : `Invalid generated output: ${error.message}`
        const blockers = [reason]
        const defect = await consumeRegenOrDefect(deps, repo, ref, {source: 'gate', blockers})
        if (defect) {
            return defect
        }
        return {
            kind: 'revise',
            repo,
            prd: prdLabel(ref),
            source: 'gate',
            reason,
            blockers,
            spawn: await dispatch(
                await withRepositoryContext(
                    buildReviseSpawn(
                        prd,
                        {
                            specMd:
                                raw === undefined
                                    ? 'No prior output was written; generate the spec from the PRD.'
                                    : `Invalid prior JSON (repair its structure):\n${raw}`,
                            slug: 'repair',
                            tasks: [],
                        },
                        blockers
                    ),
                    deps,
                    repo,
                    ref,
                    prd
                ),
                repo,
                'revise',
                generatedPath
            ),
            generated_path: generatedPath,
        }
    }

    const gates = runSpecGates(prd, generated.tasks)
    if (deps.snapshot) {
        try {
            const snapshot = await readJsonFile<RepositorySnapshot>(
                join(specBuildDir(deps.scratchRoot, repo, ref), 'context.json')
            )
            validateFeatureSpec({
                version: 2,
                revision: 1,
                ...snapshot,
                prd,
                spec_md: generated.specMd,
                tasks: generated.tasks,
            })
        } catch (error) {
            gates.passed = false
            gates.blockers.push(...violationsOf(error))
        }
    }
    gates.blockers = [...new Set(gates.blockers)]
    if (!gates.passed) {
        const defect = await consumeRegenOrDefect(deps, repo, ref, {source: 'gate', blockers: gates.blockers})
        if (defect) {
            return defect
        }
        return {
            kind: 'revise',
            repo,
            prd: prdLabel(ref),
            source: 'gate',
            reason: 'deterministic spec gates blocked the spec',
            blockers: gates.blockers,
            // review_feedback derives from these same blockers — single source, no divergence.
            spawn: await dispatch(
                await withRepositoryContext(buildReviseSpawn(prd, generated, gates.blockers), deps, repo, ref, prd),
                repo,
                'revise',
                generatedPath
            ),
            generated_path: generatedPath,
        }
    }

    await atomicWriteFile(
        join(specBuildDir(deps.scratchRoot, repo, ref), 'review-input-digest.json'),
        stringifyJson(digest(generated))
    )
    return {
        kind: 'review',
        repo,
        prd: prdLabel(ref),
        spawn: await dispatch(
            await withRepositoryContext(buildReviewSpawn(prd, generated), deps, repo, ref, prd),
            repo,
            'review',
            verdictPath
        ),
        generated_path: generatedPath,
        verdict_path: verdictPath,
    }
}

// ---------------------------------------------------------------------------
// store
// ---------------------------------------------------------------------------

/**
 * Adjudicate the reviewer verdict (single 56/60 threshold + any-dimension floor)
 * against the generator output. On NEEDS_REVISION emit `revise`; on PASS build
 * the durable request and persist it, returning the run-facing pointer. Both
 * `generated.json` and `verdict.json` are UNTRUSTED agent output → parsed loudly.
 */
export async function storeSpec(deps: SpecBuildDeps, repo: string, ref: PrdRef): Promise<SpecBuildEnvelope> {
    const {prdPath, generatedPath, verdictPath} = scratchPaths(deps.scratchRoot, repo, ref)
    const generated = parseGenerateResult(await readAgentJsonFile(generatedPath))
    const raw = await readResult(verdictPath)
    let verdict: ReviewVerdict | undefined
    let problem = `No review verdict was written to ${verdictPath}`
    if (raw !== undefined) {
        try {
            verdict = parseReviewVerdict(parseJson(unwrapJson(raw), verdictPath))
        } catch (error) {
            if (!(error instanceof JsonParseError || error instanceof z.ZodError)) {
                throw error
            }
            problem = `The review verdict at ${verdictPath} is invalid: ${error.message}`
        }
    }
    if (verdict === undefined) {
        const blockers = [problem]
        const defect = await consumeRegenOrDefect(deps, repo, ref, {source: 'review', blockers})
        if (defect) {
            return defect
        }
        const prd = await readJsonFile<Prd>(prdPath)
        return {
            kind: 'review',
            repo,
            prd: prdLabel(ref),
            spawn: await dispatch(
                await withRepositoryContext(buildReviewSpawn(prd, generated), deps, repo, ref, prd),
                repo,
                'review',
                verdictPath
            ),
            generated_path: generatedPath,
            verdict_path: verdictPath,
        }
    }
    if (deps.snapshot) {
        const expected = await readJsonFile<string>(
            join(specBuildDir(deps.scratchRoot, repo, ref), 'review-input-digest.json')
        )
        if (expected !== digest(generated)) {
            throw new Error('spec changed after review was requested; gate and review again')
        }
    }

    const decision = decideSpecReview(verdict, {
        passReviewThreshold: deps.config.spec.passReviewThreshold,
        dimensionFloor: deps.config.spec.dimensionFloor,
    })
    if (decision.decision === 'NEEDS_REVISION') {
        const stated = verdict.blockers.filter((blocker) => blocker.trim() !== '')
        const blockers = stated.length > 0 ? stated : [decision.reason]
        const defect = await consumeRegenOrDefect(deps, repo, ref, {source: 'review', blockers})
        if (defect) {
            return defect
        }
        // The revise spawn embeds the PRD (written by `resolve`, durable for the loop) so the
        // generator patches the prior spec against the reviewer's blockers, not re-derives it.
        const prd = await readJsonFile<Prd>(prdPath)
        return {
            kind: 'revise',
            repo,
            prd: prdLabel(ref),
            source: 'review',
            reason: decision.reason,
            blockers,
            spawn: await dispatch(
                await withRepositoryContext(buildReviseSpawn(prd, generated, blockers), deps, repo, ref, prd),
                repo,
                'revise',
                generatedPath
            ),
            generated_path: generatedPath,
        }
    }

    const request = buildManifest(repo, ref, generated)
    // S9: snapshot the PRD durably beside the spec — the traceability stage reads
    // it at finalize time (no gh re-fetch; scratch prd.json is transient).
    const prd = await readJsonFile<Prd>(prdPath)
    // Replace any prior spec for this PRD ONLY now that the replacement passed
    // gate + review (a regen's old spec survives the whole loop — see resolveSpec).
    // Delete-then-write, not write-then-delete: deleteByRef matches by PRD key
    // prefix and would remove the just-written dir; and a crash between the two
    // degrades to "no spec" (self-healing — the next resolve regenerates), never
    // to two dirs, which resolveByIssue treats as a store-integrity error.
    // Idempotent no-op on the fresh path (nothing matches).
    await deps.store.deleteByRef(repo, ref)
    // feature.json first: the store's own files, written last, are what makes the spec resolvable.
    if (deps.snapshot && deps.featureDataDir !== undefined) {
        const snapshot = await readJsonFile<RepositorySnapshot>(
            join(specBuildDir(deps.scratchRoot, repo, ref), 'context.json')
        )
        const feature = validateFeatureSpec({
            version: 2,
            revision: 1,
            ...snapshot,
            prd,
            spec_md: generated.specMd,
            tasks: generated.tasks,
        })
        await atomicWriteFile(
            join(specDir(deps.featureDataDir, repo, request.spec_id), 'feature.json'),
            stringifyJson(feature)
        )
    }
    const pointer = await deps.store.write(request, generated.specMd, prd)
    return {kind: 'stored', repo, prd: prdLabel(ref), pointer}
}

/**
 * Build the durable request from a passing generate result. Exported so the
 * `factory spec store` CLI seam produces a request IDENTICALLY to any in-process
 * caller (one source of truth for slug re-derivation + spec-id construction).
 */
export function buildManifest(repo: string, ref: PrdRef, generated: GenerateResult): SpecManifest {
    const specId = makeSpecId(ref, generated.slug)
    // Re-derive the canonical slug from the spec_id so the request slug always
    // matches the path segment (the generator's raw slug is sanitized by makeSpecId).
    const slug = specId.replace(/^\d+-/, '')
    return parseSpecManifest({
        spec_id: specId,
        ...identityOf(ref),
        slug,
        repo,
        generated_at: nowIso(),
        tasks: generated.tasks,
    })
}
