/**
 * WS9 — PreToolUse Edit|Write|MultiEdit|Bash guard: the primary "implementer
 * cannot modify any TCB path" enforcer (Δ B/W/Y).
 *
 * Edit/Write/MultiEdit: extracts every target file_path from the tool input
 * (Edit/Write `.file_path` plus MultiEdit `.edits[].file_path`), canonicalizes
 * each, and DENIES if ANY is a TCB-protected path ({@link isTcbProtected}).
 *
 * Bash: extracts every WRITE TARGET from the command text — output-redirection
 * RHS (`>`, `>>`, `>|`, `2>`, `&>`), and the destination args of the writing
 * binaries (tee, cp, mv, install, dd of=, sed -i / perl -i, truncate, rm,
 * unlink) — and denies on the same TCB match. A plain top-level redirect is NOT
 * a nested shell, so shell-bypass never sees it; this arm closes that hole.
 *
 * The denylist is HARDCODED in tcb.ts and is NEVER consulted from config — the
 * load-bearing kill of the circular config bypass (Δ W). It does not depend on
 * config state; an implementer must never write a TCB path.
 *
 * Scoped to autonomous mode (mirrors branch-protection.ts's nested-shell gate):
 * the threat this guard defends against — an agent writing a TCB path — only
 * exists during a pipeline run, and pipeline sessions (+ their subagents)
 * always carry FACTORY_AUTONOMOUS_MODE=1. Firing unconditionally would also
 * block a HUMAN doing sanctioned maintenance on a project-owned TCB-adjacent
 * file (e.g. e2e/example.spec.ts, hooks/**) in an ordinary interactive
 * session — a constant false positive with no attacker on the other end.
 *
 * The data dir (so the out-of-repo `runs/**`/`specs/**` stores match at their
 * absolute paths) is resolved best-effort via the Config seam — PATH RESOLUTION
 * only, never policy (see tcb.ts header). If the data dir cannot be resolved the
 * component-anchored TCB rules still fire.
 */
import {EXIT, type ExitCode} from '../shared/exit-codes.js'
import {createLogger, nonNull} from '../shared/index.js'

const log = createLogger('write-protection')
import {isAutonomous} from '../autonomy/mode.js'
import {resolveDataDir, resolvePluginRoot, type DataDirOptions} from '../config/load.js'
import {isTcbProtected, subtreeTcbMatches, type TcbContext} from './tcb.js'
import {
    allow,
    commandOf,
    deny,
    decisionToExitCode,
    emitPermissionDecision,
    filePathsOf,
    parseHookInput,
    toolNameOf,
    type HookDecision,
    type HookInput,
    readStdin,
} from './hook-io.js'
import {SEGMENT_SPLIT_RE, basenameOf, unquote} from './token-helpers.js'
import {parseGitInvocation} from './git-args.js'
import {homedir} from 'node:os'
import {isAbsolute, join} from 'node:path'

/** Tools that perform a write and are therefore subject to TCB write-deny. */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit'])

/**
 * RHS of every output redirection: `> f`, `>> f`, `>| f`, `2> f`, `&> f`,
 * quoted or bare. fd-dups (`>&1`) and process substitution (`>(cmd)`) do not
 * match because `&`/`(` are excluded from the target classes.
 */
// eslint-disable-next-line security/detect-unsafe-regex -- safe-regex false positive: no nested unbounded quantifier, alternation branches disjoint by first char; ReDoS-audited linear (<1ms on 50k-char pathological input)
const REDIRECT_TARGET_RE = /(?:\d+|&)?>{1,2}\|?\s*("[^"]+"|'[^']+'|[^\s;|&<>()`]+)/g

/** Input redirections (`< f`, heredoc markers) — stripped before arg analysis. */
const INPUT_REDIRECT_RE = /<+\s*[^\s;|&<>()`]*/g

/** `VAR=value` env-prefix token. */
const ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*=/

/** Pass-through wrappers skipped when locating the segment's binary. */
const WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time', 'nice', 'stdbuf', 'xargs'])

/** All non-flag args (the tee/rm/truncate rule). */
function nonFlagArgs(args: string[]): string[] {
    return args.filter((a) => !a.startsWith('-'))
}

/** cp/mv/install/ln destination: the LAST positional arg + any -t/--target-directory value. */
function destArgs(args: string[]): {dests: string[]; sources: string[]} {
    const dests: string[] = []
    const positional: string[] = []
    let explicit = false
    for (let i = 0; i < args.length; i++) {
        const a = nonNull(args[i])
        if (a === '-t' || a === '--target-directory') {
            const v = args[i + 1]
            if (v !== undefined) {
                dests.push(v)
            }
            explicit = true
            i++
        } else if (a.startsWith('--target-directory=')) {
            dests.push(a.slice('--target-directory='.length))
            explicit = true
        } else if (!a.startsWith('-')) {
            positional.push(a)
        }
    }
    const last = explicit ? undefined : positional.pop()
    if (last !== undefined) {
        dests.push(last)
    }
    return {dests, sources: positional}
}

/** The destinations plus `dest/<source name>`, the file written when the destination is a directory. */
function copyTargets(args: string[]): string[] {
    const {dests, sources} = destArgs(args)
    return [...dests, ...dests.flatMap((d) => sources.map((s) => join(d, basenameOf(s.replace(/\/+$/, '')))))]
}

const RECURSIVE_RE = /^(-[A-Za-z]*[rR][A-Za-z]*|--recursive)$/

/** sed/perl: every positional arg IF an in-place flag (-i, -pi, -i.bak, --in-place) is present. */
function inPlaceArgs(args: string[]): string[] {
    const inPlace = args.some((a) => a.startsWith('--in-place') || /^-[A-Za-z0-9.]*i/.test(a))
    return inPlace ? nonFlagArgs(args) : []
}

interface Writes {
    files: string[]
    trees: string[]
}

/** git subcommands that write work-tree paths: checkout/restore (files), rm and mv (subtrees). */
function gitWrites(args: readonly string[], sub: string): Writes {
    const paths = args.filter((a) => !a.startsWith('-'))
    switch (sub) {
        case 'checkout': {
            const dash = args.indexOf('--')
            return {files: dash < 0 ? [] : args.slice(dash + 1), trees: []}
        }
        case 'restore':
            return {files: paths, trees: []}
        case 'rm':
            return args.some((a) => RECURSIVE_RE.test(a)) ? {files: [], trees: paths} : {files: paths, trees: []}
        case 'mv':
            return {files: [], trees: [...paths, ...copyTargets([...args]).slice(1)]}
        default:
            return {files: [], trees: []}
    }
}

/**
 * Binary → which of its args are write targets. Deliberately small: the goal is
 * the common file-writing coreutils, not a full shell semantics model — nested
 * shells / eval / heredoc-into-sh are already denied by shell-bypass, and the
 * deny only ever fires when an extracted target canonicalizes to a TCB path.
 */
const WRITE_BINARIES: Record<string, (args: string[]) => Writes> = {
    tee: (a) => ({files: nonFlagArgs(a), trees: []}),
    rm: (a) =>
        a.some((x) => RECURSIVE_RE.test(x)) ? {files: [], trees: nonFlagArgs(a)} : {files: nonFlagArgs(a), trees: []},
    unlink: (a) => ({files: nonFlagArgs(a), trees: []}),
    truncate: (a) => ({files: nonFlagArgs(a), trees: []}),
    cp: (a) =>
        a.some((x) => RECURSIVE_RE.test(x)) ? {files: [], trees: copyTargets(a)} : {files: copyTargets(a), trees: []},
    mv: (a) => ({files: [], trees: [...nonFlagArgs(a), ...copyTargets(a).slice(destArgs(a).dests.length)]}),
    install: (a) => ({files: copyTargets(a), trees: []}),
    ln: (a) => ({files: destArgs(a).dests, trees: []}),
    dd: (a) => ({files: a.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)), trees: []}),
    sed: (a) => ({files: inPlaceArgs(a), trees: []}),
    perl: (a) => ({files: inPlaceArgs(a), trees: []}),
}

/** Write targets of a Bash command; `subtrees` and `uncertain` are subsets of `targets`. */
export interface BashWrites {
    targets: string[]
    /** Targets that may be directories whose whole contents are replaced or removed. */
    subtrees: string[]
    /** Targets built from `$`/backticks, or reached after a `cd` whose directory is unknown. */
    uncertain: string[]
}

interface DirState {
    dir: string | undefined
    unknown: boolean
}

const SEGMENT_SPLIT_G = new RegExp(SEGMENT_SPLIT_RE.source, 'g')

/** Leading tokens skipped to find a segment's binary: env prefixes, wrappers, flags, `{`. */
export function binaryIndex(tokens: readonly string[]): number {
    let i = 0
    while (i < tokens.length) {
        const tok = nonNull(tokens[i])
        if (!ENV_PREFIX_RE.test(tok) && !WRAPPERS.has(basenameOf(tok)) && !tok.startsWith('-') && tok !== '{') {
            break
        }
        i++
    }
    return i
}

/**
 * Extract every candidate WRITE target from a Bash command, following literal
 * `cd`/`pushd` (a `(…)`, `$(…)` or backtick scope restores the directory) and
 * joining relative targets onto `cwd` when given. Redirections are scanned over
 * the whole command, so they survive inside `$( … )` and the segment split.
 *
 * Best-effort denylist, not a shell parser. It does not see targets in globs,
 * interpreter one-liners, `find -delete`, `xargs` arguments, `git apply`,
 * `patch`, `rsync` or `tar`; `$`/backtick targets are kept but marked uncertain.
 */
export function bashWrites(command: string, cwd?: string): BashWrites {
    const targets = new Set<string>()
    const subtrees = new Set<string>()
    const uncertain = new Set<string>()
    const add = (raw: string, state: DirState, tree: boolean): void => {
        const path = state.dir === undefined || isAbsolute(raw) ? raw : join(state.dir, raw)
        targets.add(path)
        if (tree) {
            subtrees.add(path)
        }
        if (state.unknown || /[$`]/.test(raw)) {
            uncertain.add(path)
        }
    }

    let state: DirState = {dir: cwd, unknown: false}
    const stack: DirState[] = []
    let inBacktick = false
    const spans: {end: number; state: DirState}[] = []
    let pos = 0
    const separators = [...command.matchAll(SEGMENT_SPLIT_G)]
    for (let k = 0; k <= separators.length; k++) {
        const sep = separators[k]
        const end = sep === undefined ? command.length : sep.index
        let seg = command.slice(pos, end)
        const open = /^\s*(\(+)/.exec(seg)
        if (open) {
            for (const _ of nonNull(open[1])) {
                stack.push(state)
            }
            seg = seg.slice(open[0].length)
        }
        spans.push({end, state})
        state = segmentWrites(seg, state, sep?.[0], add)
        if (sep !== undefined) {
            const s = sep[0]
            if (s === '$(' || (s === '`' && !inBacktick)) {
                stack.push(state)
            } else if (s === ')' || s === '`') {
                state = stack.pop() ?? state
            }
            if (s === '`') {
                inBacktick = !inBacktick
            }
            pos = sep.index + s.length
        }
    }

    for (const m of command.matchAll(REDIRECT_TARGET_RE)) {
        const at = spans.find((span) => m.index < span.end) ?? spans[spans.length - 1]
        add(unquote(nonNull(m[1])), at?.state ?? {dir: cwd, unknown: false}, false)
    }
    return {targets: [...targets], subtrees: [...subtrees], uncertain: [...uncertain]}
}

/** Add one segment's binary write targets and return the directory state after it. */
function segmentWrites(
    seg: string,
    state: DirState,
    nextSep: string | undefined,
    add: (raw: string, state: DirState, tree: boolean) => void
): DirState {
    const cleaned = seg.replace(REDIRECT_TARGET_RE, ' ').replace(INPUT_REDIRECT_RE, ' ')
    const tokens = cleaned
        .split(/\s+/)
        .filter((t) => t.length > 0)
        .map(unquote)
    const i = binaryIndex(tokens)
    const bin = i < tokens.length ? basenameOf(nonNull(tokens[i])) : undefined
    const args = tokens.slice(i + 1)
    if (bin === 'cd' || bin === 'pushd') {
        const rest = args.filter((a) => !a.startsWith('-') || a === '-')
        const target = rest[0]
        if (target === undefined && (nextSep === '$(' || nextSep === '`')) {
            return {...state, unknown: true}
        }
        if (target === undefined || target === '~') {
            return {dir: homedir(), unknown: state.unknown}
        }
        if (target === '-' || /[$`]/.test(target)) {
            return {...state, unknown: true}
        }
        const expanded = target.startsWith('~/') ? join(homedir(), target.slice(2)) : target
        const dir = isAbsolute(expanded) || state.dir === undefined ? expanded : join(state.dir, expanded)
        return {dir, unknown: state.unknown}
    }
    if (bin === 'popd') {
        return {...state, unknown: true}
    }
    if (bin === 'git') {
        const inv = parseGitInvocation(tokens.slice(i).join(' '))
        if (inv.subcommand !== null) {
            const gitState =
                inv.workDir.length > 0
                    ? {
                          ...state,
                          dir:
                              isAbsolute(inv.workDir) || state.dir === undefined
                                  ? inv.workDir
                                  : join(state.dir, inv.workDir),
                      }
                    : state
            const w = gitWrites(inv.args, inv.subcommand)
            for (const f of w.files) {
                add(f, gitState, false)
            }
            for (const t of w.trees) {
                add(t, gitState, true)
            }
        }
        return state
    }
    const rule = bin === undefined ? undefined : WRITE_BINARIES[bin]
    if (rule) {
        const w = rule(args)
        for (const f of w.files) {
            add(f, state, false)
        }
        for (const t of w.trees) {
            add(t, state, true)
        }
    }
    return state
}

/** The write targets of a Bash command (see {@link bashWrites}). */
export function bashWriteTargets(command: string, cwd?: string): string[] {
    return bashWrites(command, cwd).targets
}

/** Options for {@link decideWriteProtection} (all injectable). */
export interface WriteProtectionDeps extends DataDirOptions {
    /** cwd for path canonicalization (defaults to the payload cwd, then process.cwd()). */
    cwd?: string
    /** Repo root for subtree matching (defaults to cwd). */
    repoRoot?: string
    /** Plugin root for the `hooks/**` rule (defaults to {@link resolvePluginRoot}). */
    pluginRoot?: string
    /** Override the autonomous-mode signal (defaults to {@link isAutonomous}). */
    autonomousMode?: boolean
}

/** Resolve the TCB context (data dir + repo root) for a check, best-effort. */
function resolveTcbContext(deps: WriteProtectionDeps): TcbContext {
    let dataDir: string | undefined
    try {
        dataDir = resolveDataDir(deps)
    } catch (err) {
        // resolveDataDir throws ONLY when CLAUDE_PLUGIN_DATA is unset — the data-dir TCB
        // rules (runs/**, specs/**) then can't apply, but the repo-relative rules (hooks/**,
        // dist/**) still do. Surface it rather than swallow: an UNEXPECTED resolver failure
        // must be detectable, mirroring holdout-guard's identical best-effort resolve.
        dataDir = undefined
        log.warn(
            `TCB data dir unresolved (${(err as Error).message}); ` +
                `data-dir write-protection rules are inert — repo-relative rules still apply`
        )
    }
    return {pluginRoot: deps.pluginRoot ?? resolvePluginRoot(), dataDir}
}

/**
 * Decide whether a write tool invocation must be blocked for touching a TCB path.
 * Pure-ish (only reads the data dir via the Config seam for path resolution).
 * A MultiEdit is blocked if ANY of its targets is TCB-protected.
 */
export function decideWriteProtection(input: HookInput | null, deps: WriteProtectionDeps = {}): HookDecision {
    const autonomousMode = deps.autonomousMode ?? isAutonomous()
    if (!autonomousMode) {
        return allow()
    }

    const tool = toolNameOf(input)
    const isBash = tool === 'Bash'
    if (!isBash && !WRITE_TOOLS.has(tool)) {
        return allow()
    }

    const cwd = deps.cwd ?? input?.cwd ?? process.cwd()
    const writes = isBash ? bashWrites(commandOf(input), cwd) : {targets: filePathsOf(input), subtrees: [] as string[]}
    if (writes.targets.length === 0) {
        return allow()
    }

    const ctx = resolveTcbContext(deps)
    const roots = [deps.repoRoot ?? cwd]

    for (const target of writes.targets) {
        const match = writes.subtrees.includes(target)
            ? subtreeTcbMatches(target, ctx, roots, cwd)[0]
            : isTcbProtected(target, ctx, cwd)
        if (match) {
            return deny(
                'tcb_write_denied',
                `${isBash ? 'Bash write' : tool} to TCB-protected path '${match.canonical}' is forbidden ` +
                    `(category=${match.rule.category}: ${match.rule.describe})`
            )
        }
    }
    return allow()
}

/**
 * Run the write-protection guard end-to-end: read+parse stdin, decide, emit the
 * permission-decision JSON on a deny, return the exit code. Malformed stdin fails
 * closed (deny). Injectable `readRaw` for tests.
 */
export async function runWriteProtection(
    _argv: string[] = [],
    deps: WriteProtectionDeps & {readRaw?: () => Promise<string>} = {}
): Promise<ExitCode> {
    let input: HookInput | null
    try {
        const raw = deps.readRaw ? await deps.readRaw() : await readStdin()
        input = parseHookInput(raw)
    } catch {
        const decision = deny('malformed_hook_input', 'write-protection: unparseable hook input')
        emitPermissionDecision(decision)
        return EXIT.ERROR
    }
    const decision = decideWriteProtection(input, deps)
    emitPermissionDecision(decision)
    return decisionToExitCode(decision)
}
