/* eslint-disable security/detect-non-literal-fs-filename -- validated spec/run storage paths */
import {readFile, realpath} from 'node:fs/promises'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {parseArgs, optionalString, UsageError, type ParsedArgs} from '../cli/args.js'
import {withUsageGuard, type Subcommand} from '../cli/registry-types.js'
import {emitJson, emitHelp} from '../cli/io.js'
import {EXIT} from '../shared/exit-codes.js'
import {LockBusyError} from '../shared/file-lock.js'
import {loadConfig, resolveDataDir} from '../config/index.js'
import {StatuslineUsageSignal} from '../quota/index.js'
import {DefaultGitClient, resolveRepo} from '../git/index.js'
import {resolveBaseBranch} from '../git/base-branch.js'
import {SpecStore} from '../spec/store.js'
import {RealGhClient} from '../spec/gh.js'
import {LinearSnapshotReader} from '../spec/linear.js'
import {fetchPrd} from '../spec/prd-source.js'
import {parsePrdRefArgs, PRD_REF_FLAGS} from '../cli/prd-ref-args.js'
import {defaultSpecBuildRoot, specDir} from '../spec/paths.js'
import {repositorySnapshot} from '../spec/snapshot.js'
import {driftConflicts} from '../spec/execution.js'
import {FeatureEngine} from './engine.js'
import {FeatureStore, renderLedger} from './store.js'
import {LocalFeatureRuntime} from './runtime.js'
import {digest, terminal, validateFeatureSpec} from './schema.js'
import {assertFeatureEnvironment} from './preflight.js'

const HELP = `Factory v2 — sequential feature delivery

factory spec resolve|gate|store (--gh <n> | --linear <ID>)   # resolve with --linear also needs --snapshot <path>
factory run create (--gh <n> | --linear <ID> --snapshot <path>) [--no-ship | --local] [--e2e] [--ignore-quota]
factory next-action --run <id>
factory run stop --run <id>
factory resume --run <id> [--answer <text> [--accept]] [--recover] [--ship live|no-ship] [--ignore-quota]
factory run cancel --run <id>
factory state --run <id> [--ledger]
factory state --list
factory debug create --base <ref> [--ignore-quota]

Each execute envelope carries "prompts" (one two-line prompt per role, naming the role's
brief) and "staged" (per-role result paths); write each agent's reply verbatim to its
staged path and next-action consumes them. --recover, after the previous agent has stopped,
consumes a complete staged result, redispatches missing roles, or retires the attempt.
At exhausted repair passes, resume --answer grants one more pass; at a review, adding
--accept accepts the remaining confirmed claims instead.
Submitting the feature acceptance result pushes and opens the PR in the same call;
--local parks the verified feature before any remote write until resume --ship.
Legacy runs are preserved but cannot execute. One active feature run per repository.
`

function shipMode(args: ParsedArgs): 'live' | 'no-ship' | 'local' {
    if (args.has('no-ship') && args.has('local')) {
        throw new UsageError('--no-ship and --local are mutually exclusive')
    }
    return args.has('local') ? 'local' : args.has('no-ship') ? 'no-ship' : 'live'
}

function shipAuthorization(value: string): 'live' | 'no-ship' {
    if (value !== 'live' && value !== 'no-ship') {
        throw new UsageError('--ship must be live or no-ship')
    }
    return value
}

export function featureCommand(name: string): Subcommand {
    return {
        describe: `Feature ${name} (v2)`,
        run: withUsageGuard(`factory ${name}`, async (argv) => {
            const allowed =
                name === 'run' && argv[0] === 'create'
                    ? [...PRD_REF_FLAGS, 'repo', 'run-id', 'no-ship', 'local', 'e2e', 'ignore-quota']
                    : name === 'debug'
                      ? ['base', 'repo', 'run-id', 'ignore-quota']
                      : name === 'resume'
                        ? ['run', 'answer', 'accept', 'recover', 'ship', 'ignore-quota']
                        : name === 'next-action'
                          ? ['run', 'driver'] // --driver is accepted and ignored: older runner sessions pass it
                          : name === 'state'
                            ? ['run', 'list', 'ledger']
                            : ['run']
            const args = parseArgs(argv, {
                booleans: ['no-ship', 'local', 'e2e', 'ignore-quota', 'recover', 'accept', 'list', 'ledger'],
                allowed,
            })
            if (
                name === 'run' &&
                !['create', 'stop', 'cancel'].includes(args.positionals[0] ?? '') &&
                args.positionals.length > 0
            ) {
                throw new UsageError('run supports create, stop and cancel; resume is a top-level command')
            }
            if (args.has('help') || args.has('h')) {
                emitHelp(HELP)
                return EXIT.OK
            }
            const dataDir = resolveDataDir()
            const config = loadConfig({dataDir})
            const store = new FeatureStore(dataDir)
            const runtime = new LocalFeatureRuntime(config, new StatuslineUsageSignal({dataDir}))
            const engine = new FeatureEngine(store, runtime)
            const operation = args.positionals[0]
            const ownerSession = process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID
            if (name === 'state' && args.has('list')) {
                emitJson(await store.list())
                return EXIT.OK
            }
            if ((name === 'run' || name === 'debug') && operation === 'create') {
                const root = await runtime.checked('git', ['rev-parse', '--show-toplevel'], process.cwd())
                const repo = await resolveRepo({
                    gitClient: new DefaultGitClient(),
                    cwd: root,
                    explicit: optionalString(args.flag('repo')),
                })
                const runId = optionalString(args.flag('run-id')) ?? randomUUID()
                const baseBranch = await resolveBaseBranch(root, config.git.baseBranch)
                if (name === 'debug') {
                    const base = await runtime.checked('git', ['rev-parse', args.requireFlag('base')], root)
                    const head = await runtime.head(root)
                    if (!(await runtime.clean(root))) {
                        throw new Error('commit or stash working changes before creating a debug checkpoint')
                    }
                    const files = (await runtime.checked('git', ['diff', '--name-only', `${base}...${head}`], root))
                        .split('\n')
                        .filter(Boolean)
                    if (!files.length) {
                        throw new Error('debug requires a nonempty committed diff')
                    }
                    const spec = validateFeatureSpec({
                        version: 2,
                        revision: 1,
                        base_sha: base,
                        contracts: {},
                        prd: {
                            issue_number: 1,
                            title: 'Focused debug review',
                            body: '- Resolve independently verified defects while preserving intended behavior.',
                            labels: [],
                            body_truncated: false,
                        },
                        spec_md: `Review ${base}...${head}; repair only independently confirmed defects.`,
                        tasks: [
                            {
                                task_id: 'debug',
                                slice_id: 'debug',
                                requirement_ids: ['R1'],
                                title: 'Repair verified defects',
                                description: 'Preserve documented behavior and repair confirmed defects.',
                                files,
                                acceptance_criteria: ['Confirmed defects are fixed and regression tests pass.'],
                                tests_to_write: ['Regression tests for confirmed defects'],
                                depends_on: [],
                                risk_tier: 'high',
                                risk_rationale: 'Existing implementation review',
                                tdd_exempt: true,
                            },
                        ],
                    })
                    const run = await engine.create({
                        runId,
                        repo,
                        root,
                        spec,
                        baseBranch,
                        remote: 'origin',
                        shipMode: 'no-ship',
                        debug: true,
                        ignoreQuota: args.has('ignore-quota'),
                        startSha: head,
                    })
                    emitJson(run)
                    return EXIT.OK
                }
                const {ref, snapshot: prdSnapshot} = parsePrdRefArgs(args, {snapshot: 'required'})
                const specData = join(dataDir, 'v2')
                const manifest = await new SpecStore({dataDir: specData}).resolveByRef(repo, ref)
                if (!manifest) {
                    throw new Error('generate and review a fresh v2 spec first')
                }
                let spec = validateFeatureSpec(
                    JSON.parse(await readFile(join(specDir(specData, repo, manifest.spec_id), 'feature.json'), 'utf8'))
                )
                const currentPrd = await fetchPrd(
                    ref,
                    {
                        gh: new RealGhClient({bodyMaxBytes: config.spec.prdBodyMaxBytes}),
                        linear: new LinearSnapshotReader({
                            root: defaultSpecBuildRoot(root),
                            bodyMaxBytes: config.spec.prdBodyMaxBytes,
                        }),
                    },
                    {repo, snapshot: prdSnapshot}
                )
                const snapshot = await repositorySnapshot(root, baseBranch)
                if (digest(currentPrd) !== digest(spec.prd)) {
                    throw new Error('PRD changed after spec review; regenerate against the current repository')
                }
                if (snapshot.base_sha !== spec.base_sha) {
                    // The stored spec stays the reviewed artifact; the run gets a copy at the current base.
                    if (!(await runtime.ancestor(root, spec.base_sha, snapshot.base_sha))) {
                        throw new Error('base changed after spec review; regenerate against the current repository')
                    }
                    const changed = await runtime.checked(
                        'git',
                        ['diff', '--name-only', '--no-renames', spec.base_sha, snapshot.base_sha],
                        root
                    )
                    const conflicts = driftConflicts(
                        spec.tasks.flatMap((task) => task.files),
                        changed.split('\n').filter((path) => path !== '')
                    )
                    if (conflicts.length > 0) {
                        throw new Error(
                            `base moved after spec review and changed ${conflicts.join(', ')}; regenerate against the current repository`
                        )
                    }
                    spec = validateFeatureSpec({...spec, base_sha: snapshot.base_sha, contracts: snapshot.contracts})
                }
                await assertFeatureEnvironment(spec, repo, config, baseBranch)
                emitJson(
                    await engine.create({
                        runId,
                        repo,
                        root,
                        spec,
                        baseBranch,
                        remote: 'origin',
                        shipMode: shipMode(args),
                        e2e: args.has('e2e'),
                        ignoreQuota: args.has('ignore-quota'),
                        ...(ownerSession !== undefined && ownerSession !== '' ? {ownerSession} : {}),
                    })
                )
                return EXIT.OK
            }
            const id = args.requireFlag('run')
            if (name === 'next-action' || name === 'resume') {
                // Dispatched agents inherit the session cwd, so the driver must sit in the
                // repository the run was created from.
                const root = await runtime.checked('git', ['rev-parse', '--show-toplevel'], process.cwd())
                const run = await store.read(id)
                if ((await realpath(root)) !== (await realpath(run.root))) {
                    throw new UsageError(
                        `run ${id} belongs to ${run.root}; run ${name} from that repository (cwd is ${root})`
                    )
                }
            }
            if (name === 'next-action') {
                try {
                    if (ownerSession !== undefined && ownerSession !== '') {
                        await engine.own(id, ownerSession)
                    }
                    emitJson(await engine.advance(id))
                } catch (error) {
                    if (!(error instanceof LockBusyError)) {
                        throw error
                    }
                    emitJson({
                        kind: 'wait',
                        run_id: id,
                        reason: 'the repository lock is held by a running check',
                        retry_after_seconds: 30,
                    })
                }
                return EXIT.OK
            }
            if (name === 'resume') {
                emitJson(
                    await busy(async () => {
                        if (ownerSession !== undefined && ownerSession !== '') {
                            await engine.own(id, ownerSession)
                        }
                        return engine.resume(id, {
                            ...(args.has('answer') ? {answer: args.requireFlag('answer')} : {}),
                            ...(args.has('ship') ? {ship: shipAuthorization(args.requireFlag('ship'))} : {}),
                            recover: args.has('recover'),
                            accept: args.has('accept'),
                            ignoreQuota: args.has('ignore-quota'),
                        })
                    })
                )
                return EXIT.OK
            }
            if (name === 'run' && operation === 'stop') {
                try {
                    emitJson(await engine.stop(id))
                } catch (error) {
                    if (!(error instanceof LockBusyError)) {
                        throw error
                    }
                    if (terminal(await store.read(id))) {
                        throw new Error('terminal run cannot be stopped')
                    }
                    await store.requestStop(id)
                    process.stdout.write('stop requested; the run parks when the current check finishes\n')
                }
                return EXIT.OK
            }
            if (name === 'run' && operation === 'cancel') {
                emitJson(await busy(() => engine.resume(id, {cancel: true})))
                return EXIT.OK
            }
            if (name === 'state') {
                const run = await store.read(id)
                if (args.has('ledger')) {
                    const staged = run.in_flight ? await store.stagedPresent(id, run.in_flight) : undefined
                    process.stdout.write(renderLedger(run, {now: runtime.now(), ...(staged ? {staged} : {})}))
                } else {
                    emitJson(run)
                }
                return EXIT.OK
            }
            throw new UsageError(`unsupported ${name} operation; see --help`)
        }),
    }
}

async function busy<T>(fn: () => Promise<T>): Promise<T> {
    try {
        return await fn()
    } catch (error) {
        if (error instanceof LockBusyError) {
            throw new Error('run is busy; retry when the current check finishes')
        }
        throw error
    }
}
