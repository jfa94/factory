import {access, realpath} from 'node:fs/promises'
import {at} from '../shared/assert.js'
import {deriveAllGatesVerdict} from '../verifier/deterministic/verdict.js'
import {join} from 'node:path'
import {z} from 'zod'
import {exec, type ExecResult} from '../shared/exec.js'
import {isEnoent} from '../shared/fs-errors.js'
import type {Config} from '../config/schema.js'
import {GateRunner} from '../verifier/deterministic/gate-runner.js'
import {
    e2eSuite,
    GATE_CONTRACT_REL,
    parseGateContract,
    prTitle,
    type GateContract,
    type GateContractLoad,
} from '../verifier/deterministic/gate-contract.js'
import {
    defaultGateTools,
    GATE_TIMEOUT_MS,
    timeoutNote,
    type CommitInfo,
    type ProcResult,
} from '../verifier/deterministic/tools.js'
import {
    failedTestFiles,
    missingDeclaredModules,
    parsePathAliases,
    testEvidence,
    type TestEvidence,
} from './test-evidence.js'
import {diffScopedTestFiles} from '../verifier/deterministic/scope.js'
import {isDelegableTest} from '../verifier/deterministic/strategies/test.js'
import {deriveTddVerdict, classifyCommit} from '../verifier/deterministic/tdd-classify.js'
import type {GateId} from '../verifier/deterministic/gate-id.js'
import {isTddExempt} from '../verifier/deterministic/tdd-exempt.js'
import {isDbPath} from '../verifier/deterministic/db-detect.js'
import {evaluate, secondsToNextWindowDay, secondsToNextWindowHour, type UsageSignal} from '../quota/index.js'
import {safeRepoPath} from '../spec/execution.js'
import {runSpecGates} from '../spec/gates.js'
import {prdLabel, prdRefOf} from '../spec/prd-ref.js'
import {provisionWorktree} from '../git/provision.js'
import {TransientFailure, type FeatureRuntime, type CheckResult, type DeliveryResult, type QuotaWait} from './ports.js'
import type {FeatureRun, Stage, Claim, FeatureSpec} from './schema.js'

const taggedTestsOnly = (commit: CommitInfo): boolean => commit.tagged && classifyCommit(commit.files) === 'test-only'
export type Command = (command: string, args: readonly string[], cwd: string, timeoutMs?: number) => Promise<ExecResult>
const PrSchema = z.object({
    number: z.number().int().positive(),
    url: z.string(),
    state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
    headRefOid: z.string(),
    baseRefName: z.string(),
})
const CheckSchema = z.object({
    bucket: z.string(),
    name: z.string(),
    state: z.string(),
    link: z.string(),
    workflow: z.string(),
})
export type RequiredCheck = z.infer<typeof CheckSchema>
const NO_CHECKS = /^no (required )?checks reported on the '.*' branch/
const POLICY_REFUSAL = 'base branch policy prohibits the merge'
const PR_FIELDS = 'number,url,state,headRefOid,baseRefName'
const LOCKFILE_ERROR =
    /ERR_PNPM_[A-Z_]*LOCKFILE|can only install packages when your package\.json and package-lock\.json/
// HTTP 403 stays transient: GitHub uses it for rate limits.
const AUTH_ERROR =
    /Authentication failed|Permission denied \(publickey\)|could not read Username|HTTP 401|gh auth login|Repository not found/

/** Waiting cannot fix a bad credential or a stale lockfile, so those park at once with the remedy. */
function infrastructureFailure(message: string): Error {
    if (AUTH_ERROR.test(message)) {
        return new Error(
            `${message}\nAuthenticate git and gh for this repository (\`gh auth status\`), then resume the run.`
        )
    }
    if (LOCKFILE_ERROR.test(message)) {
        return new Error(
            `${message}\nThe lockfile does not match package.json: update and commit it, then resume the run.`
        )
    }
    return new TransientFailure(message)
}

export type CheckVerdict =
    | {kind: 'failed'; reason: string}
    | {kind: 'pending'; reason: string; running: boolean}
    | {kind: 'pass'; skipped: string[]}

/** Classify required checks: any failure, then anything unfinished or unreported, else merge. Skipped passes. */
export function classifyChecks(checks: readonly RequiredCheck[], absent: readonly string[]): CheckVerdict {
    const failed = checks.filter((check) => check.bucket === 'fail')
    if (failed.length > 0) {
        const listed = failed.map((check) => `${check.name} (${check.workflow || 'status'}) ${check.link}`)
        return {
            kind: 'failed',
            reason:
                `required checks failed: ${listed.join('; ')}. ` +
                'For a GitHub Actions link, read the log with `gh run view <id> --log-failed`, ' +
                'where <id> is the number after /runs/ in the link.',
        }
    }
    const unfinished = checks.filter((check) => check.bucket !== 'pass' && check.bucket !== 'skipping')
    if (checks.length === 0 || unfinished.length > 0 || absent.length > 0) {
        const names = (pick: (check: RequiredCheck) => boolean) => unfinished.filter(pick).map((check) => check.name)
        const groups: [string, string[]][] = [
            ['running', names((check) => check.state === 'IN_PROGRESS')],
            ['queued', names((check) => check.bucket !== 'cancel' && check.state !== 'IN_PROGRESS')],
            ['cancelled (needs a re-run)', names((check) => check.bucket === 'cancel')],
            ['not reported', [...absent]],
        ]
        const parts = groups
            .filter(([, list]) => list.length > 0)
            .map(([label, list]) => `${label}: ${list.join(', ')}`)
        return {
            kind: 'pending',
            reason:
                parts.length > 0 ? `required checks pending; ${parts.join('; ')}` : 'no required checks reported yet',
            running: unfinished.some((check) => check.state === 'IN_PROGRESS'),
        }
    }
    return {kind: 'pass', skipped: checks.filter((check) => check.bucket === 'skipping').map((check) => check.name)}
}

export class LocalFeatureRuntime implements FeatureRuntime {
    constructor(
        readonly config: Config,
        readonly usage: UsageSignal,
        readonly command: Command = (name, args, cwd, timeoutMs = 600_000) => exec(name, args, {cwd, timeoutMs})
    ) {}

    now(): string {
        return new Date().toISOString()
    }

    get ciWaitMinutes(): number {
        return this.config.git.rollupCiWaitMinutes
    }

    get attemptTimeoutMinutes(): number {
        return this.config.run.attemptTimeoutMinutes
    }

    /** A gh read whose JSON fails to parse or validate is an infrastructure blip, not a delivery verdict. */
    private async ghJson<T>(args: readonly string[], cwd: string, schema: z.ZodType<T>): Promise<T> {
        const stdout = await this.checked('gh', args, cwd, true)
        try {
            return schema.parse(JSON.parse(stdout))
        } catch (error) {
            throw new TransientFailure(`gh ${args.slice(0, 2).join(' ')} returned unreadable JSON: ${String(error)}`)
        }
    }

    private async requiredChecks(run: FeatureRun, pr: number): Promise<RequiredCheck[]> {
        const result = await this.command(
            'gh',
            ['pr', 'checks', String(pr), '--repo', run.repo, '--required', '--json', 'bucket,name,state,link,workflow'],
            run.worktree
        )
        if (result.truncated) {
            throw new TransientFailure('gh pr checks output was truncated')
        }
        if (result.stdout.trim() === '') {
            if (NO_CHECKS.test(result.stderr.trim())) {
                return []
            }
            throw infrastructureFailure(`cannot read required checks: ${result.stderr || `exit ${result.code}`}`)
        }
        try {
            return z.array(CheckSchema).parse(JSON.parse(result.stdout))
        } catch (error) {
            throw new TransientFailure(`gh pr checks returned unreadable JSON: ${String(error)}`)
        }
    }

    private async mergeMethod(run: FeatureRun): Promise<string> {
        const allowed = await this.ghJson(
            ['repo', 'view', run.repo, '--json', 'squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed'],
            run.worktree,
            z.object({
                squashMergeAllowed: z.boolean(),
                mergeCommitAllowed: z.boolean(),
                rebaseMergeAllowed: z.boolean(),
            })
        )
        return mergeFlag(allowed)
    }

    async checked(name: string, args: readonly string[], cwd: string, transient = false): Promise<string> {
        const result = await this.command(name, args, cwd)
        if (result.code !== 0 || result.truncated) {
            const sub = args.slice(0, name === 'gh' ? 2 : 1).join(' ')
            const message = `${name} ${sub} failed: ${result.stderr || result.stdout}`
            throw transient ? infrastructureFailure(message) : new Error(message)
        }
        return result.stdout.trim()
    }

    async prepare(run: FeatureRun): Promise<void> {
        const {root, worktree, branch, accepted_sha: base} = run
        try {
            await access(join(worktree, '.git'))
        } catch (error) {
            if (!isEnoent(error)) {
                throw error
            }
            const exists = await this.command('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], root)
            if (exists.code !== 0 && exists.code !== 1) {
                throw new Error('cannot inspect feature branch')
            }
            await this.checked(
                'git',
                exists.code === 0
                    ? ['worktree', 'add', worktree, branch]
                    : ['worktree', 'add', '-b', branch, worktree, base],
                root
            )
        }
        const actual = await this.checked('git', ['symbolic-ref', '--short', 'HEAD'], worktree)
        if (actual !== branch || !(await this.ancestor(worktree, base, await this.head(worktree)))) {
            throw new Error('existing feature worktree has a different branch/base; preserved for inspection')
        }
        await this.provision(worktree, run)
    }

    private async provision(path: string, run: FeatureRun): Promise<void> {
        try {
            await provisionWorktree({path, setupCommand: (await this.contract(run))?.setupCommand})
        } catch (error) {
            throw infrastructureFailure(
                `worktree setup failed: ${error instanceof Error ? error.message : String(error)}`
            )
        }
    }

    head(worktree: string): Promise<string> {
        return this.checked('git', ['rev-parse', 'HEAD'], worktree)
    }
    async clean(worktree: string): Promise<boolean> {
        return (await this.checked('git', ['status', '--porcelain'], worktree)) === ''
    }
    async ancestor(worktree: string, ancestor: string, head: string): Promise<boolean> {
        const result = await this.command('git', ['merge-base', '--is-ancestor', ancestor, head], worktree)
        if (result.code !== 0 && result.code !== 1) {
            throw new Error(`cannot check Git ancestry: ${result.stderr}`)
        }
        return result.code === 0
    }

    async exempt(run: FeatureRun): Promise<boolean> {
        let pkg: unknown = null
        const tracked = await this.checked(
            'git',
            ['ls-tree', '--name-only', run.spec.base_sha, '--', 'package.json'],
            run.worktree
        )
        if (tracked) {
            pkg = JSON.parse(await this.checked('git', ['show', `${run.spec.base_sha}:package.json`], run.worktree))
        }
        const task = at(run.spec.tasks, Math.min(run.task_index, run.spec.tasks.length - 1))
        return isTddExempt(task.task_id, run.spec.tasks, pkg)
    }

    /** The gate contract as committed at the spec base; the worktree copy is producer-editable. */
    private async baseContract(run: FeatureRun): Promise<GateContractLoad> {
        const sha = run.spec.base_sha
        const tracked = await this.checked('git', ['ls-tree', '--name-only', sha, '--', GATE_CONTRACT_REL], run.root)
        if (!tracked) {
            return {state: 'absent'}
        }
        return parseGateContract(await this.checked('git', ['show', `${sha}:${GATE_CONTRACT_REL}`], run.root))
    }

    /** The base contract when valid; an absent or invalid one fails loud in the gate runner instead. */
    private async contract(run: FeatureRun): Promise<GateContract | undefined> {
        const load = await this.baseContract(run)
        return load.state === 'ok' ? load.contract : undefined
    }

    async testsOnly(run: FeatureRun): Promise<boolean> {
        const task = at(run.spec.tasks, Math.min(run.task_index, run.spec.tasks.length - 1))
        const commits = await defaultGateTools().git.commits(run.task_base_sha, task.task_id, {cwd: run.worktree})
        return commits.every(taggedTestsOnly)
    }

    async checks(run: FeatureRun, stage: Stage): Promise<CheckResult> {
        const task = at(run.spec.tasks, Math.min(run.task_index, run.spec.tasks.length - 1))
        const full = stage === 'slice-check' || stage === 'feature-check'
        const gates: GateId[] =
            stage === 'tests'
                ? ['test']
                : full
                  ? ['test', 'type', 'lint', 'build', 'coverage', 'mutation', 'sast']
                  : ['test', 'type', 'lint']
        const load = await this.baseContract(run)
        const contract = load.state === 'ok' ? load.contract : undefined
        const tools = defaultGateTools(contract?.env)
        const baseRef =
            stage === 'slice-check'
                ? run.slice_base_sha
                : stage === 'feature-check'
                  ? await this.featureBase(run)
                  : run.task_base_sha
        const context = {
            runId: run.run_id,
            taskId: task.task_id,
            worktree: run.worktree,
            baseRef,
            config: this.config,
            full,
            loadContract: () => Promise.resolve(load),
        }
        const outputs: ProcResult[] = []
        const vitestRuns: ProcResult[] = []
        const testResult = await new GateRunner().run({
            ...context,
            // task-check runs the whole suite so an unrelated regression is repaired here, not parked later.
            full: full || stage === 'task-check',
            gates: ['test'],
            tools: {
                ...tools,
                vitest: {
                    run: async (files, options) => {
                        const output = await tools.vitest.run(files, options)
                        vitestRuns.push(output)
                        outputs.push(output)
                        return output
                    },
                },
                command: {
                    run: async (command, options) => {
                        const output = await tools.command.run(command, options)
                        outputs.push(output)
                        return output
                    },
                },
            },
        })
        // Only the tests stage may delegate: tests vitest cannot run (pgTAP, Go) are left to the PR's CI.
        const delegated =
            stage === 'tests' &&
            outputs.length === 0 &&
            testResult.skipped.some((row) => row.reason === 'no-vitest-runnable-tests-in-scope')
        if (!delegated && outputs.length !== 1) {
            throw new Error('test gate did not execute exactly one test command')
        }
        const tests: TestEvidence = delegated ? {executed: 0, assertionFailure: false} : testEvidence(at(outputs, 0))
        // A failure on an expected-green tree that passes when only its failing files rerun is load or
        // ordering noise: retry the whole check later rather than spend a repair pass or park.
        const expectGreen = stage !== 'tests' || (await this.head(run.worktree)) === run.task_base_sha
        if (
            vitestRuns.length === 1 &&
            expectGreen &&
            tests.executed > 0 &&
            !deriveAllGatesVerdict(testResult.evidence).passed
        ) {
            const files = failedTestFiles(at(outputs, 0))
            const rerun = files.length > 0 ? await tools.vitest.run(files, {cwd: run.worktree}) : undefined
            if (rerun?.code === 0 && testEvidence(rerun).executed > 0) {
                return {
                    passed: false,
                    observed: tests.executed,
                    details: [...testResult.report.map((item) => JSON.stringify(item))],
                    flaky: files,
                }
            }
        }
        const result = await new GateRunner().run({
            ...context,
            tools,
            gates: gates.filter((gate) => gate !== 'test'),
        })
        const report: CheckResult = {
            passed: deriveAllGatesVerdict([...testResult.evidence, ...result.evidence]).passed,
            observed: tests.executed + result.evidence.length,
            details: [...testResult.report, ...result.report, {executed_tests: tests.executed}].map((item) =>
                JSON.stringify(item)
            ),
        }
        if (!delegated && tests.executed === 0) {
            report.passed = false
            report.details.push('No test executed: the test command ran zero tests.')
        }
        if (stage === 'tests') {
            if (delegated) {
                const files = diffScopedTestFiles(await tools.git.changedFiles(run.task_base_sha, {cwd: run.worktree}))
                report.red = 'delegated-to-ci'
                report.details.push(`Delegated to CI: ${files.filter(isDelegableTest).join(', ')}`)
            } else if (!report.passed && tests.executed > 0 && tests.assertionFailure) {
                report.red = 'assertion'
            } else if (
                tests.loadFailures !== undefined &&
                (await missingDeclaredModules(
                    tests.loadFailures,
                    // Vitest prints realpaths (macOS /private/tmp); the worktree is engine-derived.
                    // eslint-disable-next-line security/detect-non-literal-fs-filename
                    await realpath(run.worktree),
                    task.files,
                    async (path) =>
                        (await this.checked(
                            'git',
                            ['ls-tree', '--name-only', run.task_base_sha, '--', path],
                            run.worktree
                        )) !== '',
                    tests.loadFailures.some((failure) => !/^\.\.?\//.test(failure.specifier))
                        ? parsePathAliases(await tools.tsc.pathAliases({cwd: run.worktree}))
                        : undefined
                ))
            ) {
                report.red = 'missing-declared-module'
            }
        }
        if ((stage === 'tests' || stage === 'task-check') && !run.candidate_satisfied && !(await this.exempt(run))) {
            const commits = await tools.git.commits(run.task_base_sha, task.task_id, {cwd: run.worktree})
            if (stage === 'tests') {
                if (!(commits.length > 0 && commits.every(taggedTestsOnly))) {
                    delete report.red
                }
            } else {
                const verdict = deriveTddVerdict(commits, false)
                report.passed &&= verdict.ok
                report.details.push(`Unsquashed task TDD: ${JSON.stringify(verdict)}`)
            }
        }
        if (stage === 'feature-check' && run.e2e) {
            const [name = '', ...args] = e2eSuite(contract).argv
            const output = await this.command(name, args, run.worktree, GATE_TIMEOUT_MS)
            if (output.timedOut === true) {
                report.observed++
                report.passed = false
                report.details.push(`E2E: ${timeoutNote(GATE_TIMEOUT_MS)}`)
                return report
            }
            if (output.truncated) {
                throw new Error('E2E evidence was truncated')
            }
            const parsed = z
                .object({
                    stats: z.object({
                        expected: z.number(),
                        unexpected: z.number(),
                        skipped: z.number(),
                        flaky: z.number(),
                    }),
                })
                .parse(JSON.parse(output.stdout))
            report.observed++
            report.passed &&=
                output.code === 0 &&
                parsed.stats.expected > 0 &&
                parsed.stats.unexpected === 0 &&
                parsed.stats.skipped === 0
            report.details.push(`E2E: ${JSON.stringify(parsed.stats)}`)
        }
        return report
    }

    async snapshot(run: FeatureRun, id: string, head: string): Promise<string> {
        const target = join(run.root, '.claude', 'worktrees', `review-${run.run_id}-${id}`)
        await this.checked('git', ['worktree', 'add', '--detach', target, head], run.root)
        try {
            await this.provision(target, run)
        } catch (error) {
            // The snapshot was never handed out; removing it keeps retries from leaving orphans.
            await this.checked('git', ['worktree', 'remove', '--force', target], run.root)
            throw error
        }
        return target
    }
    async removeSnapshot(run: FeatureRun, path: string): Promise<void> {
        await this.checked('git', ['worktree', 'remove', '--force', path], run.root)
    }
    featureBase(run: FeatureRun): Promise<string> {
        return this.checked('git', ['merge-base', 'HEAD', `${run.remote}/${run.base_branch}`], run.worktree)
    }

    async citation(worktree: string, claim: Claim): Promise<boolean> {
        if (
            !safeRepoPath(claim.file) ||
            !(await this.checked('git', ['ls-tree', '--name-only', 'HEAD', '--', claim.file], worktree))
        ) {
            return false
        }
        // Whitespace runs compare as one space, so a re-indented quote still matches.
        const squash = (text: string): string => text.replace(/\s+/g, ' ').trim()
        const quote = squash(claim.quote)
        if (quote === '') {
            return false
        }
        const source = await this.checked('git', ['show', `HEAD:${claim.file}`], worktree)
        return squash(
            source
                .split('\n')
                .slice(Math.max(0, claim.line - 3), claim.line + 2)
                .join('\n')
        ).includes(quote)
    }
    async databaseChanged(run: FeatureRun, base: string): Promise<boolean> {
        return (await this.checked('git', ['diff', '--name-only', `${base}...HEAD`], run.worktree))
            .split('\n')
            .some(isDbPath)
    }
    async quota(run: FeatureRun, nowEpoch = Date.now() / 1000): Promise<QuotaWait | undefined> {
        if (run.ignore_quota) {
            return undefined
        }
        const decision = evaluate(await this.usage.read(), this.config, nowEpoch)
        if (decision.kind === 'proceed') {
            return undefined
        }
        if (decision.kind === 'unavailable-halt') {
            // Transient: backs off and parks `environment` after five readings.
            throw new TransientFailure(
                `${decision.reason}; the statusline is not reporting: run \`factory scaffold\` in this repository and keep a Claude Code session open, or \`factory resume --run ${run.run_id} --ignore-quota\``
            )
        }
        // Thresholds only change at the next window step, so polling sooner is wasted.
        const boundary =
            decision.kind === 'pause-5h'
                ? secondsToNextWindowHour(decision.resetsAtEpoch, nowEpoch)
                : secondsToNextWindowDay(decision.resetsAtEpoch, nowEpoch)
        return {reason: decision.reason, seconds: Math.min(3600, Math.max(60, Math.ceil(boundary)))}
    }

    async reconcileBase(run: FeatureRun): Promise<'unchanged' | 'merged' | 'conflict'> {
        await this.checked('git', ['fetch', run.remote, run.base_branch], run.worktree, true)
        const base = await this.checked('git', ['rev-parse', `${run.remote}/${run.base_branch}`], run.worktree)
        if (await this.ancestor(run.worktree, base, await this.head(run.worktree))) {
            return 'unchanged'
        }
        const result = await this.command('git', ['merge', '--no-edit', base], run.worktree)
        if (result.code === 0) {
            return 'merged'
        }
        const conflicts = await this.checked('git', ['diff', '--name-only', '--diff-filter=U'], run.worktree)
        if (conflicts) {
            return 'conflict'
        }
        throw new Error(`base integration failed: ${result.stderr || result.stdout}`)
    }
    async noChanges(run: FeatureRun): Promise<boolean> {
        const result = await this.command(
            'git',
            ['diff', '--quiet', `${run.remote}/${run.base_branch}`, 'HEAD'],
            run.worktree
        )
        if (result.code !== 0 && result.code !== 1) {
            throw new Error('cannot compare feature tree with base')
        }
        return result.code === 0
    }

    async deliver(run: FeatureRun): Promise<DeliveryResult> {
        const head = await this.head(run.worktree)
        const list = () =>
            this.ghJson(
                [
                    'pr',
                    'list',
                    '--repo',
                    run.repo,
                    '--head',
                    run.branch,
                    '--base',
                    run.base_branch,
                    '--state',
                    'all',
                    '--json',
                    PR_FIELDS,
                ],
                run.worktree,
                z.array(PrSchema)
            )
        let prs = await list()
        if (prs.length > 1) {
            throw new Error('multiple feature PRs exist; refusing ambiguous delivery')
        }
        let pr = prs[0]
        if (pr?.state === 'MERGED') {
            if (pr.headRefOid !== head) {
                throw new Error('merged PR did not contain the reviewed HEAD')
            }
            return {kind: 'merged', number: pr.number, url: pr.url, head}
        }
        if (pr?.state === 'CLOSED') {
            throw new Error('feature PR was closed without merge; work preserved')
        }
        await this.checked('git', ['push', '-u', run.remote, `HEAD:refs/heads/${run.branch}`], run.worktree, true)
        if (!pr) {
            await this.checked(
                'gh',
                [
                    'pr',
                    'create',
                    '--repo',
                    run.repo,
                    '--head',
                    run.branch,
                    '--base',
                    run.base_branch,
                    '--title',
                    prTitle(await this.contract(run), run.spec.prd.title, prdRefOf(run.spec.prd)),
                    '--body',
                    `Implements ${prdLabel(prdRefOf(run.spec.prd))}.\n\nFactory run ${run.run_id}; reviewed HEAD ${head}.\nSpec ${run.spec_digest}.`,
                ],
                run.worktree,
                true
            )
        }
        prs = await list()
        pr = prs[0]
        if (!pr) {
            throw new TransientFailure('feature PR identity is missing after push')
        }
        if (prs.length !== 1) {
            throw new Error('feature PR identity is ambiguous after push')
        }
        if (pr.headRefOid !== head) {
            return {
                kind: 'pending',
                number: pr.number,
                url: pr.url,
                head,
                reason: 'waiting for GitHub to observe the reviewed HEAD',
            }
        }
        if (pr.state === 'CLOSED') {
            throw new Error('feature PR was closed without merge; work preserved')
        }
        if (pr.state === 'MERGED') {
            return {kind: 'merged', number: pr.number, url: pr.url, head}
        }
        // Operator policy: Factory never merges into main; a live run there ends ready for review.
        if (run.ship_mode === 'no-ship' || run.debug || run.base_branch === 'main') {
            return {kind: 'review', number: pr.number, url: pr.url, head}
        }
        const checks = await this.requiredChecks(run, pr.number)
        // `checks --required` omits required checks that have not reported yet (e.g. an aggregator job),
        // so compare against the base branch's classic required checks before merging.
        const allReported = checks.length > 0 && checks.every((check) => ['pass', 'skipping'].includes(check.bucket))
        const absent = allReported ? await this.unreportedChecks(run, checks) : []
        const verdict = classifyChecks(checks, absent)
        const identity = {number: pr.number, url: pr.url, head}
        if (verdict.kind !== 'pass') {
            return verdict.kind === 'failed'
                ? {kind: 'failed', ...identity, reason: verdict.reason}
                : {kind: 'pending', ...identity, reason: verdict.reason, running: verdict.running}
        }
        const skipped = verdict.skipped.length > 0 ? {skipped: verdict.skipped} : {}
        // Merge directly: `--auto` fails where a repo disables auto-merge.
        const merge = await this.command(
            'gh',
            [
                'pr',
                'merge',
                String(pr.number),
                '--repo',
                run.repo,
                await this.mergeMethod(run),
                '--match-head-commit',
                head,
            ],
            run.worktree
        )
        if (merge.code !== 0 && merge.stderr.includes(POLICY_REFUSAL)) {
            // Reviews and rulesets the protection read cannot see refuse the merge; waiting cannot change that.
            const view = await this.ghJson(
                ['pr', 'view', String(pr.number), '--repo', run.repo, '--json', 'reviewDecision,mergeStateStatus,url'],
                run.worktree,
                z.object({reviewDecision: z.string(), mergeStateStatus: z.string(), url: z.string()})
            )
            return {
                kind: 'refused',
                ...identity,
                ...skipped,
                reason:
                    `required checks passed, but the base branch policy refuses the merge ` +
                    `(reviewDecision ${view.reviewDecision || 'none'}, mergeStateStatus ${view.mergeStateStatus}): ${view.url}`,
            }
        }
        if (merge.code !== 0 || merge.truncated) {
            throw infrastructureFailure(`gh pr merge failed: ${merge.stderr || merge.stdout}`)
        }
        const updated = (await list())[0]
        if (updated?.headRefOid !== head) {
            throw new Error('PR changed during merge request')
        }
        return {
            kind: updated.state === 'MERGED' ? 'merged' : 'pending',
            number: updated.number,
            url: updated.url,
            head,
            ...skipped,
        }
    }

    private async unreportedChecks(run: FeatureRun, checks: readonly RequiredCheck[]): Promise<string[]> {
        const protection = await this.ghJson(
            [
                'api',
                `repos/${run.repo}/branches/${encodeURIComponent(run.base_branch)}/protection/required_status_checks`,
            ],
            run.worktree,
            z.object({checks: z.array(z.object({context: z.string()}))})
        )
        const reported = new Set(checks.map((check) => check.name))
        return protection.checks.map((check) => check.context).filter((name) => !reported.has(name))
    }

    async closeIssue(run: FeatureRun, pr: number): Promise<void> {
        const issueNumber = run.spec.prd.issue_number
        if (issueNumber === undefined) {
            throw new Error('closeIssue is for GitHub PRDs; a Linear PRD is written back by the runner')
        }
        await this.checked(
            'gh',
            [
                'issue',
                'close',
                String(issueNumber),
                '--repo',
                run.repo,
                '--comment',
                `Delivered by #${pr}, merged into ${run.base_branch}.`,
            ],
            run.worktree
        )
    }

    async mergedDelivery(run: FeatureRun): Promise<DeliveryResult | undefined> {
        const prs = await this.ghJson(
            [
                'pr',
                'list',
                '--repo',
                run.repo,
                '--head',
                run.branch,
                '--base',
                run.base_branch,
                '--state',
                'merged',
                '--json',
                PR_FIELDS,
            ],
            run.worktree,
            z.array(PrSchema)
        )
        if (prs.length === 0) {
            return undefined
        }
        if (prs.length !== 1 || at(prs, 0).headRefOid !== (await this.head(run.worktree))) {
            throw new Error('merged PR differs from the reviewed feature HEAD')
        }
        const pr = at(prs, 0)
        return {kind: 'merged', number: pr.number, url: pr.url, head: pr.headRefOid}
    }

    validateRepair(run: FeatureRun, spec: FeatureSpec): Promise<void> {
        const gates = runSpecGates(run.spec.prd, spec.tasks)
        if (!gates.passed) {
            return Promise.reject(new Error(gates.blockers.join('; ')))
        }
        return Promise.resolve()
    }
}

/** The only enabled method, else the first of squash, merge commit, rebase; none reported falls back to squash. */
export function mergeFlag(allowed: {
    squashMergeAllowed: boolean
    mergeCommitAllowed: boolean
    rebaseMergeAllowed: boolean
}): string {
    if (allowed.squashMergeAllowed) {
        return '--squash'
    }
    if (allowed.mergeCommitAllowed) {
        return '--merge'
    }
    return allowed.rebaseMergeAllowed ? '--rebase' : '--squash'
}
