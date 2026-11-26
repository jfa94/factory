/**
 * PreToolUse Bash guard: block destructive git ops on protected branches.
 *
 * Ports
 * `hooks/branch-protection.sh` onto the typed seam: the git-invocation parser
 * lives in {@link parseGitInvocation} (git-args.ts), current-branch resolution
 * goes through the INJECTABLE exec seam (`git symbolic-ref`), and the
 * nested-shell/hook-bypass denial is the shared {@link isNestedShellOrHookBypass}.
 *
 * Blocks, per segment and per refspec (plus any alias/include/config-env
 * override, which hides the real subcommand):
 *   1. implicit push while standing on a protected branch
 *   2. force-push (--force/-f/--force-with-lease/--force-if-includes) to protected
 *   3. +refspec force-push to protected
 *   4. plain `git push <remote> <protected>` (or HEAD:<protected>)
 *   5. `git push <remote> --delete <protected>`
 *   6. `git reset --hard` while ON a protected branch
 *   7. `git branch -D/-d/--delete <protected>`
 */
import {EXIT, type ExitCode} from '../shared/exit-codes.js'
import {exec as defaultExec, type ExecResult} from '../shared/exec.js'
import {createLogger} from '../shared/index.js'
import {parseGitInvocation, type GitInvocation} from './git-args.js'
import {isNestedShellOrHookBypass} from './shell-bypass.js'
import {isAutonomous} from '../autonomy/mode.js'
import {SEGMENT_SPLIT_RE} from './token-helpers.js'
import {
    allow,
    commandOf,
    deny,
    decisionToExitCode,
    isDeny,
    emitPermissionDecision,
    parseHookInput,
    type HookDecision,
    type HookInput,
    readStdin,
} from './hook-io.js'

/** The protected-branch set (hardcoded — a destructive op on any is denied). */
export const PROTECTED_BRANCHES: readonly string[] = ['main', 'master', 'develop', 'production', 'release', 'prod']

const log = createLogger('branch-protection')

/** A function that resolves the current branch for a repo (injectable). */
export type CurrentBranchResolver = (inv: GitInvocation) => Promise<string>

/** Options for {@link runBranchProtectionDecision} (everything injectable). */
export interface BranchProtectionDeps {
    /** The shell exec seam (defaults to the real one). */
    exec?: ((command: string, args?: readonly string[], opts?: {cwd?: string}) => Promise<ExecResult>) | undefined
    /** Override current-branch resolution entirely (tests). */
    resolveCurrentBranch?: CurrentBranchResolver
    /** Whether autonomous mode is active (defaults to FACTORY_AUTONOMOUS_MODE === "1"). */
    autonomousMode?: boolean
}

/** Is `name` a protected branch? */
export function isProtectedBranch(name: string): boolean {
    return PROTECTED_BRANCHES.includes(name)
}

/** Default current-branch resolver: `git [-C dir] [--git-dir d] symbolic-ref --short HEAD` in `cwd`. */
function makeDefaultResolver(
    execFn: NonNullable<BranchProtectionDeps['exec']>,
    cwd: string | undefined
): CurrentBranchResolver {
    return async (inv: GitInvocation): Promise<string> => {
        const args: string[] = []
        if (inv.workDir) {
            args.push('-C', inv.workDir)
        }
        if (inv.gitDir) {
            args.push('--git-dir', inv.gitDir)
        }
        args.push('symbolic-ref', '--short', 'HEAD')
        try {
            const r = await execFn('git', args, cwd === undefined ? {} : {cwd})
            if (r.code === 0) {
                return r.stdout.trim()
            }
            // Non-zero exit (notably 128 on a detached HEAD): no symbolic current
            // branch, so nothing to protect. Silent: a warning would be noise.
            return ''
        } catch (err) {
            // The resolver itself could not run (ENOENT, EACCES, spawn failure). Fail
            // open (an unresolvable branch cannot be proven protected), but loudly.
            log.warn(
                `current-branch resolution failed (${(err as Error).message}); ` +
                    `treating as unprotected — a protected-branch guard may not apply`
            )
            return ''
        }
    }
}

/**
 * Compute the branch-protection decision for a parsed hook input. Every segment
 * of a compound command is judged on its own; any deny wins. The only side
 * effect is the injected current-branch resolver, run in the payload's `cwd`.
 */
export async function decideBranchProtection(
    input: HookInput | null,
    deps: BranchProtectionDeps = {}
): Promise<HookDecision> {
    const command = commandOf(input)
    if (command.length === 0) {
        return allow()
    }

    const autonomousMode = deps.autonomousMode ?? isAutonomous()

    // Nested-shell / hook-bypass denial is autonomous-only by design: a nested shell
    // is everyday in a human session but the canonical way to smuggle a git write
    // past the parsed-command checks in an unattended run (Decision 12).
    if (autonomousMode && isNestedShellOrHookBypass(command)) {
        return deny('nested_shell_denied', `nested-shell or hook-bypass not allowed in autonomous mode: ${command}`)
    }

    const resolveCurrent = deps.resolveCurrentBranch ?? makeDefaultResolver(deps.exec ?? defaultExec, input?.cwd)
    for (const segment of command.split(SEGMENT_SPLIT_RE)) {
        const inv = parseGitInvocation(segment)
        if (inv.subcommand === null) {
            continue
        }
        const decision = await decideInvocation(inv, resolveCurrent)
        if (isDeny(decision)) {
            return decision
        }
    }
    return allow()
}

async function decideInvocation(inv: GitInvocation, resolveCurrent: CurrentBranchResolver): Promise<HookDecision> {
    if (inv.flagged) {
        return deny('git_alias_denied', 'git alias, include or config-env override hides the real subcommand')
    }
    if (inv.subcommand === 'push') {
        // Check 1: implicit (or HEAD) push while on a protected branch.
        const current = await resolveCurrent(inv)
        if (current.length > 0 && isProtectedBranch(current)) {
            if (inv.destBranches.length === 0 || inv.destBranches.some((d) => d === current || d === 'HEAD')) {
                return deny('on_protected_branch', `currently on '${current}' — push will publish to protected`)
            }
        }
        const target = inv.destBranches.find(isProtectedBranch)
        if (target !== undefined) {
            // Checks 2-4: force, +refspec, or plain push to a protected branch.
            if (inv.isForce) {
                return deny('force_push_protected', `force-push targets protected branch '${target}'`)
            }
            if (inv.isPlusRef) {
                return deny('force_push_refspec_protected', `+refspec force-push targets protected branch '${target}'`)
            }
            return deny('push_to_protected', `push targets protected branch '${target}'`)
        }
        // Check 5: remote delete of a protected branch.
        const deleted = inv.deleteNames.find(isProtectedBranch)
        if (deleted !== undefined) {
            return deny('remote_delete_protected', `remote deletion of protected branch '${deleted}'`)
        }
    }

    // Check 6: hard reset while ON a protected branch.
    if (inv.subcommand === 'reset' && inv.isHardReset) {
        const current = await resolveCurrent(inv)
        if (current.length > 0 && isProtectedBranch(current)) {
            return deny('hard_reset_on_protected', `hard reset while on protected branch '${current}'`)
        }
    }

    // Check 7: local delete of a protected branch.
    if (inv.subcommand === 'branch') {
        const deleted = inv.deleteNames.find(isProtectedBranch)
        if (deleted !== undefined) {
            return deny('delete_protected_branch', `deletion of protected branch '${deleted}'`)
        }
    }
    return allow()
}

/**
 * Run the branch-protection guard end-to-end: read+parse stdin, decide, emit the
 * permission-decision JSON on a deny, return the exit code. Malformed stdin fails
 * closed (deny). `_argv` is the dispatcher's remaining args (unused).
 *
 * Injectable `readRaw` (stdin reader) for tests.
 */
export async function runBranchProtection(
    _argv: string[] = [],
    deps: BranchProtectionDeps & {readRaw?: () => Promise<string>} = {}
): Promise<ExitCode> {
    let input: HookInput | null
    try {
        const raw = deps.readRaw ? await deps.readRaw() : await readStdin()
        input = parseHookInput(raw)
    } catch {
        // Malformed input → fail closed (deny).
        const decision = deny('malformed_hook_input', 'branch-protection: unparseable hook input')
        emitPermissionDecision(decision)
        return EXIT.ERROR
    }
    const decision = await decideBranchProtection(input, deps)
    emitPermissionDecision(decision)
    return decisionToExitCode(decision)
}
