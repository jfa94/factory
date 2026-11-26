import {join, relative, resolve, sep} from 'node:path'
import {FeatureStore} from '../feature/store.js'
import {terminal, type FeatureRun} from '../feature/schema.js'
import {resolveDataDir, resolvePluginRoot} from '../config/load.js'
import {isTestPath} from '../verifier/deterministic/scope.js'
import {isNestedShellOrHookBypass} from './shell-bypass.js'
import {bashWrites, binaryIndex} from './bash-write-targets.js'
import {canonicalizePath, isTcbProtected, subtreeTcbMatches} from './tcb.js'
import {parseGitInvocation} from './git-args.js'
import {SEGMENT_SPLIT_RE, basenameOf, unquote} from './token-helpers.js'
import {
    allow,
    deny,
    commandOf,
    filePathsOf,
    toolNameOf,
    readHookInput,
    sessionIdOf,
    emitPermissionDecision,
    emitBlockDecision,
    decisionToExitCode,
    type HookInput,
    type HookDecision,
} from './hook-io.js'
import {EXIT, type ExitCode} from '../shared/exit-codes.js'
import {exec} from '../shared/exec.js'
import {GATE_CONTRACT_REL, parseGateContract} from '../verifier/deterministic/gate-contract.js'

export function inside(root: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
    const fold = platform === 'darwin' || platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p
    const rel = relative(fold(canonicalizePath(root)), fold(canonicalizePath(path)))
    return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))
}

const GH_API_BODY_FLAG_RE = /^(-[fF]|--field|--raw-field|--input)(=|$)|^-[fF]./
const PUBLISH_SUBCOMMAND = ['pu', 'sh'].join('')

/** A `gh api` call that is not a plain GET (method flag other than GET, or a body). */
function ghApiWrites(args: readonly string[]): boolean {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i] ?? ''
        if (GH_API_BODY_FLAG_RE.test(arg)) {
            return true
        }
        const flag = ['--method=', '--method', '-X'].find((f) => arg.startsWith(f))
        if (flag !== undefined) {
            const attached = arg.slice(flag.length).replace(/^=/, '')
            const value = attached.length > 0 ? attached : (args[++i] ?? '')
            if (value.toUpperCase() !== 'GET') {
                return true
            }
        }
    }
    return false
}

/**
 * Publication judged per segment by command word. The splitter is not quote-aware,
 * so a quoted `; git push` inside a string is still denied (fail-safe direction).
 */
function publishes(command: string): boolean {
    return command.split(SEGMENT_SPLIT_RE).some((segment) => {
        if (parseGitInvocation(segment).subcommand === PUBLISH_SUBCOMMAND) {
            return true
        }
        const tokens = segment.trim().split(/\s+/).filter(Boolean).map(unquote)
        const i = binaryIndex(tokens)
        if (basenameOf(tokens[i] ?? '') !== 'gh') {
            return false
        }
        const [group, action] = [tokens[i + 1], tokens[i + 2]]
        if (group === 'pr') {
            return action === 'create' || action === 'merge' || action === 'close'
        }
        return group === 'api' && ghApiWrites(tokens.slice(i + 2))
    })
}

/** True when `path` lies in run `id`'s feature worktree or one of its review snapshots. */
function inRunWorktree(id: string, path: string): boolean {
    const segments = canonicalizePath(path).split(sep)
    return segments.some(
        (name, index) =>
            segments[index - 2] === '.claude' &&
            segments[index - 1] === 'worktrees' &&
            (name === `feature-${id}` || name.startsWith(`review-${id}-`))
    )
}

/**
 * V2 ownership is anchored to the feature/snapshot path or exact session ID. A run whose
 * state is unreadable (`skipped`) fails closed only inside its own worktrees.
 */
export function decideFeatureGuard(
    input: HookInput | null,
    runs: readonly FeatureRun[],
    dataDir?: string,
    skipped: readonly string[] = [],
    pluginRoot?: string,
    e2eDirs: ReadonlyMap<string, string> = new Map()
): HookDecision {
    if (input === null) {
        return allow()
    }
    const cwd = input.cwd ?? process.cwd()
    const writer = ['Edit', 'Write', 'MultiEdit'].includes(toolNameOf(input))
    const paths = writer ? filePathsOf(input).map((path) => resolve(cwd, path)) : []
    const session = sessionIdOf(input)
    const corrupt = skipped.find((id) => [cwd, ...paths].some((path) => inRunWorktree(id, path)))
    if (corrupt !== undefined) {
        return deny(`Factory: run ${corrupt} has unreadable state; its worktrees are locked until it is repaired`)
    }
    for (const run of runs) {
        if (terminal(run)) {
            continue
        }
        const attempt = run.in_flight
        const roots = [run.worktree, ...(attempt ? [attempt.worktree] : [])]
        const ownsPath = roots.some((root) => inside(root, cwd) || paths.some((path) => inside(root, path)))
        if (!ownsPath && !(session !== undefined && session === run.owner_session)) {
            continue
        }
        const command = commandOf(input)
        const writes = bashWrites(command, cwd)
        const ctx = {dataDir, pluginRoot}
        const trees = [run.root, run.worktree, ...(attempt ? [attempt.worktree] : [])]
        const targets = [...paths, ...writes.targets.map((t) => resolve(cwd, t))]
        const subtrees = new Set(writes.subtrees.map((t) => resolve(cwd, t)))
        const isTree = (t: string): boolean => subtrees.has(t)
        for (const target of targets) {
            const match = isTree(target)
                ? subtreeTcbMatches(target, ctx, trees, cwd)[0]
                : isTcbProtected(target, ctx, cwd)
            if (match?.rule.category.startsWith('data-') === true) {
                return deny('Factory: engine state, results, locks and durable specs are read-only to agents')
            }
            if (match) {
                return deny(`Factory: ${match.rule.describe} is protected while a run is active`)
            }
            const e2eWriter = attempt?.stage === 'e2e-author' && inside(run.worktree, target)
            const e2eHit = [run.root, run.worktree].some((root) => {
                const suite = resolve(root, e2eDirs.get(run.run_id) ?? 'e2e')
                return inside(suite, target) || (isTree(target) && inside(target, suite))
            })
            if (e2eHit && !e2eWriter) {
                return deny(
                    'Factory: the committed e2e suite is written only by the e2e-author in the feature worktree'
                )
            }
        }
        if (isNestedShellOrHookBypass(command)) {
            return deny('Factory: nested shell or hook bypass is forbidden')
        }
        if (publishes(command)) {
            return deny('Factory: only the delivery engine may publish the feature')
        }
        if (attempt) {
            const producer = ['tests', 'implement', 'docs', 'e2e-author', 'spec-repair'].includes(attempt.stage)
            const certain = writes.targets.filter((t) => !writes.uncertain.includes(t)).map((t) => resolve(cwd, t))
            for (const path of [...paths, ...certain]) {
                if (!roots.some((root) => inside(root, path))) {
                    continue
                }
                if (!producer) {
                    return deny('Factory: independent review snapshots are read-only')
                }
                if (attempt.stage === 'tests' && !isTestPath(relative(run.worktree, path))) {
                    return deny('Factory: test-writer may edit only test paths')
                }
                if (attempt.stage === 'docs' && !docsPath(run.worktree, path)) {
                    return deny('Factory: the docs stage may edit only docs/, never docs/design/')
                }
            }
        }
    }
    return allow()
}

function docsPath(worktree: string, path: string): boolean {
    return inside(join(worktree, 'docs'), path) && !inside(join(worktree, 'docs', 'design'), path)
}

/** The e2e directory the run's base contract names; any failure reading it means `e2e`. */
async function e2eDirOf(run: FeatureRun): Promise<string> {
    try {
        const shown = await exec('git', ['show', `${run.spec.base_sha}:${GATE_CONTRACT_REL}`], {
            cwd: run.root,
            timeoutMs: 5_000,
        })
        const load = shown.code === 0 ? parseGateContract(shown.stdout) : undefined
        return load?.state === 'ok' ? (load.contract.e2e?.dir ?? 'e2e') : 'e2e'
    } catch {
        return 'e2e'
    }
}

export async function runFeatureGuard(_argv: string[] = []): Promise<ExitCode> {
    let decision: HookDecision
    try {
        const input = await readHookInput()
        const dataDir = resolveDataDir()
        const {runs, skipped} = await new FeatureStore(dataDir).listWithSkipped()
        const live = runs.filter((run) => !terminal(run))
        const e2eDirs = new Map(await Promise.all(live.map(async (run) => [run.run_id, await e2eDirOf(run)] as const)))
        decision = decideFeatureGuard(input, runs, dataDir, skipped, resolvePluginRoot(), e2eDirs)
    } catch (error) {
        decision = deny(
            `Factory feature state cannot be checked: ${error instanceof Error ? error.message : String(error)}`
        )
    }
    emitPermissionDecision(decision)
    return decisionToExitCode(decision)
}

/**
 * Stop reports persisted state. Its one block is one-shot and filesystem-only: an owned
 * run whose in-flight attempt has every role's staged result present is a finished
 * attempt the session never handed to the engine. Never clear a park, complete
 * delivery, or launch work; a `stop_hook_active` re-entry always allows.
 */
export async function decideFeatureStop(
    input: HookInput | null,
    runs: readonly FeatureRun[],
    store: FeatureStore
): Promise<HookDecision> {
    const session = sessionIdOf(input)
    if (session === undefined) {
        return allow()
    }
    for (const run of runs) {
        if (terminal(run) || run.owner_session !== session) {
            continue
        }
        const attempt = run.in_flight
        if (
            attempt &&
            run.status !== 'parked' &&
            input?.stop_hook_active !== true &&
            (await store.stagedPresent(run.run_id, attempt)).length === attempt.roles.length
        ) {
            return deny(
                `Factory ${run.run_id}: attempt ${attempt.id} has a complete staged result the engine has not consumed. Run factory next-action --run ${run.run_id} and continue driving before stopping.`
            )
        }
        process.stderr.write(
            `Factory ${run.run_id}: ${run.status}; inspect factory state --run ${run.run_id} --ledger before resuming.\n`
        )
    }
    return allow()
}

export async function runFeatureStop(_argv: string[] = []): Promise<ExitCode> {
    try {
        const input = await readHookInput()
        if (sessionIdOf(input) === undefined) {
            return EXIT.OK
        }
        const store = new FeatureStore(resolveDataDir())
        const decision = await decideFeatureStop(input, await store.list(), store)
        emitBlockDecision(decision, (text) => process.stdout.write(text))
        return EXIT.OK
    } catch (error) {
        process.stderr.write(`Factory stop state error: ${error instanceof Error ? error.message : String(error)}\n`)
        return EXIT.ERROR
    }
}
