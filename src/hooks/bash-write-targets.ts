/**
 * Write targets of a `Bash` command, for the TCB and stage rules in feature-guards.
 *
 * A token-level, best-effort denylist, not a shell parser. It sees output redirects
 * and the destinations of the common writing binaries and git path writes, and
 * follows literal `cd`/`pushd`. It does not see targets built from `$` or backticks,
 * globs, interpreter one-liners, `find -delete`, `xargs`, `git apply`, `patch`,
 * `rsync` or `tar`; the engine's own checks are the floor.
 */
import {nonNull} from '../shared/index.js'
import {SEGMENT_SPLIT_RE, basenameOf, unquote} from './token-helpers.js'
import {parseGitInvocation} from './git-args.js'
import {homedir} from 'node:os'
import {isAbsolute, join} from 'node:path'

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
