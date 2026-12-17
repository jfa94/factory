/**
 * `factory spec <resolve|gate|store>` — the CLI wrapper over the deterministic
 * spec-build seam. The testable cores (`resolveSpec`/`gateSpec`/`storeSpec` +
 * the `SpecBuildEnvelope`/`SpecBuildDeps` runner contract) live in
 * `src/spec/build.ts` — see its header for the full runner-owned loop; this
 * file owns only flag parsing, production dep wiring, and envelope emission.
 * The moved names are re-exported below for existing importers.
 */
import {EXIT, type ExitCode} from '../../shared/exit-codes.js'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {repositorySnapshot} from '../../spec/snapshot.js'
import {resolveBaseBranch} from '../../git/base-branch.js'
import {parseArgs, UsageError, optionalString} from '../args.js'
import {parsePrdRefArgs, PRD_REF_FLAGS} from '../prd-ref-args.js'
import {prdLabel, type PrdRef} from '../../spec/prd-ref.js'
import {LinearSnapshotReader} from '../../spec/linear.js'
import {emitJson, emitLine, emitError, emitHelp} from '../io.js'
import {loadConfig, resolveDataDir} from '../../config/index.js'
import {defaultSpecBuildRoot} from '../../spec/paths.js'
import {StatuslineUsageSignal} from '../../quota/index.js'
import {nowEpoch} from '../../shared/time.js'
import {SpecStore} from '../../spec/store.js'
import {RealGhClient} from '../../spec/gh.js'
import {resolveSpec, gateSpec, storeSpec, type SpecBuildDeps, type SpecBuildEnvelope} from '../../spec/build.js'
import {DefaultGitClient, resolveRepo, type GitClient} from '../../git/index.js'
import {withUsageGuard, type Subcommand} from '../registry-types.js'

export {resolveSpec, gateSpec, storeSpec}
export type {SpecBuildDeps, SpecBuildEnvelope}

const SPEC_HELP = `factory spec — deterministic spec-build seam (resolve → gate → store)

Usage:
  factory spec resolve [--repo <owner/name>] (--gh <n> | --linear <ID> --snapshot <path>) [--ignore-quota]
  factory spec gate    [--repo <owner/name>] (--gh <n> | --linear <ID>)
  factory spec store   [--repo <owner/name>] (--gh <n> | --linear <ID>)

--repo is OPTIONAL: auto-derived from the 'origin' remote when omitted; an explicit
value that disagrees with the remote fails loud.

The in-session runner drives the agent spawns; the ENGINE bounds the regen loop
(scratch attempts.json; over spec.maxRegenIterations → terminal spec-defect, exit 1)
and quota-gates resolve (pause envelope; --ignore-quota overrides). Each action emits
ONE JSON envelope naming the next step. Scratch JSON is threaded through
<repo>/.claude/worktrees/spec-build/<repo-key>/<prd-key>/{prd,generated,verdict,attempts}.json
(transient pre-validation agent output, never the plugin data dir).

Actions:
  resolve  Fetch the PRD (a Linear PRD from the --snapshot the runner wrote) + emit the generate spawn.
  gate     Run the deterministic spec gates; emit revise (blockers) or the review spawn.
  store    Adjudicate the review (56/60 + floor); emit revise or persist + emit the pointer.`

function gitToplevel(cwd: string): string {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {cwd, encoding: 'utf8'}).trim()
}

/** Wire production deps once (own wiring — no run exists at spec time, so NOT loadCliDeps). */
function wireDeps(): SpecBuildDeps {
    const dataDir = resolveDataDir({})
    const config = loadConfig({dataDir})
    const featureDataDir = join(dataDir, 'v2')
    const scratchRoot = defaultSpecBuildRoot(gitToplevel(process.cwd()))
    return {
        store: new SpecStore({dataDir: featureDataDir}),
        featureDataDir,
        snapshot: async () =>
            repositorySnapshot(process.cwd(), await resolveBaseBranch(process.cwd(), config.git.baseBranch)),
        gh: new RealGhClient({bodyMaxBytes: config.spec.prdBodyMaxBytes}),
        linear: new LinearSnapshotReader({
            root: scratchRoot,
            bodyMaxBytes: config.spec.prdBodyMaxBytes,
        }),
        config,
        usage: new StatuslineUsageSignal({dataDir}),
        now: nowEpoch,
        scratchRoot,
    }
}

type Action = (deps: SpecBuildDeps, repo: string, ref: PrdRef) => Promise<SpecBuildEnvelope>

const ACTIONS: Record<string, Action> = {
    resolve: resolveSpec,
    gate: gateSpec,
    store: storeSpec,
}

/**
 * Test seam for {@link run}'s repo resolution: inject the git seam + cwd so the
 * `--repo` auto-derive path (Prompt G) is exercised with a fake remote.
 */
export interface SpecRepoOverrides {
    readonly gitClient?: GitClient
    readonly cwd?: string
}

/**
 * Resolve the spec target's `owner/name` — `--repo` is OPTIONAL (Prompt G),
 * auto-derived from the origin remote when omitted; an explicit value that
 * disagrees with the remote fails loud.
 */
export async function resolveSpecRepo(
    args: ReturnType<typeof parseArgs>,
    overrides: SpecRepoOverrides = {}
): Promise<string> {
    return resolveRepo({
        explicit: optionalString(args.flag('repo')),
        cwd: overrides.cwd ?? process.cwd(),
        gitClient: overrides.gitClient ?? new DefaultGitClient(),
    })
}

async function run(argv: string[]): Promise<ExitCode> {
    const action = argv[0]
    if (action === undefined || action === '--help' || action === '-h') {
        emitLine(SPEC_HELP)
        return EXIT.OK
    }

    const handler = ACTIONS[action]
    if (handler === undefined) {
        throw new UsageError(`unknown spec action '${action}' (expected resolve | gate | store)`)
    }

    const args = parseArgs(argv.slice(1), {
        booleans: ['ignore-quota'],
        allowed: [...PRD_REF_FLAGS, 'repo', 'ignore-quota'],
    })
    if (args.flag('help') === true) {
        return emitHelp(SPEC_HELP)
    }

    // Validate the PRD reference FIRST (synchronous usage edge), then resolve the
    // optional --repo (may probe git) — so a missing/invalid reference stays a fast USAGE.
    const {ref, snapshot} = parsePrdRefArgs(args, {snapshot: action === 'resolve' ? 'required' : 'forbidden'})
    const repo = await resolveSpecRepo(args)
    const ignoreQuota = args.flag('ignore-quota') === true

    const deps = wireDeps()
    const envelope =
        action === 'resolve'
            ? await resolveSpec(deps, repo, ref, {ignoreQuota, ...(snapshot !== undefined ? {snapshot} : {})})
            : await handler(deps, repo, ref)
    emitJson(envelope)
    if (envelope.kind === 'unspecifiable') {
        emitError(
            `PRD ${prdLabel(ref)} is not specifiable — fix the PRD and re-run:\n` +
                envelope.blockers.map((b) => `  - ${b}`).join('\n')
        )
    }
    if (envelope.kind === 'spec-defect') {
        emitError(
            `spec regeneration bound exhausted for ${prdLabel(ref)} ` +
                `(${envelope.iterations}/${envelope.max_iterations}) — rework the PRD (or raise ` +
                `spec.maxRegenIterations) and re-run; latest blockers:\n` +
                envelope.blockers.map((b) => `  - ${b}`).join('\n')
        )
    }
    return specExitCode(envelope)
}

/**
 * Envelope → exit code (S9): the two terminal refusals — `unspecifiable`
 * (pre-generation) and `spec-defect` (regen bound exhausted) — are the only
 * non-zero spec outcomes; everything else is a loop step. The frozen exit enum
 * has no "needs-human" code (see src/shared/exit-codes.ts); ERROR is correct —
 * the envelope `kind` on stdout is the machine discriminator.
 */
export function specExitCode(envelope: SpecBuildEnvelope): ExitCode {
    return envelope.kind === 'unspecifiable' || envelope.kind === 'spec-defect' ? EXIT.ERROR : EXIT.OK
}

export const specCommand: Subcommand = {
    describe: 'Build a durable spec (resolve → gate → store; runner drives the agent spawns)',
    run: withUsageGuard('spec', run),
}
