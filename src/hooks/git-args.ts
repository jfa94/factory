/**
 * Token-aware git-invocation parser (ported from
 * `hooks/branch-protection.sh::_parse_git_invocation`).
 *
 * A pure tokenizer/parser: split a shell command into whitespace tokens, strip
 * env-var prefixes (`VAR=value`), find the `git` binary by basename (so
 * `/usr/bin/git`, `./git`, `git` all match), consume every value-taking global
 * option (from `git help git`), then parse the subcommand args. No binary is
 * invoked here.
 */
import {at, nonNull} from '../shared/assert.js'
import {basenameOf, unquote} from './token-helpers.js'

/** Parsed result of a single git invocation (or `subcommand:null` if no git). */
export interface GitInvocation {
    /** The git subcommand (push|reset|branch|…) or null if no `git` token found. */
    subcommand: string | null
    /** `-C <dir>` working-dir override (empty if absent). */
    workDir: string
    /** `--git-dir[=]<path>` override (empty if absent). */
    gitDir: string
    /** Every push refspec destination, `refs/heads/` stripped (empty → implicit current). */
    destBranches: readonly string[]
    /** Every branch named by push --delete / branch -D/-d/--delete. */
    deleteNames: readonly string[]
    /** True if --force / -f / --force-with-lease[=…] / --force-if-includes[=…]. */
    isForce: boolean
    /** True if a `+<refspec>` force-push token was seen. */
    isPlusRef: boolean
    /** True if `reset --hard` was seen. */
    isHardReset: boolean
    /**
     * True when the real subcommand cannot be known or can be redefined: a `-c`
     * alias/include key, any `--config-env`, a `GIT_CONFIG*` env prefix (except
     * NOSYSTEM), or a `git config` write of an `alias.` key.
     */
    flagged: boolean
    /** The unquoted tokens after the subcommand. */
    args: readonly string[]
    /**
     * Names of every `VAR=` env-prefix token stripped from the command, in order
     * (e.g. `["GIT_INDEX_FILE", "FOO"]`). The tokenizer records names and judges
     * none — a consumer decides which matter (secret-guard denies the git
     * index/repo-redirection family). Empty when no env prefixes were present.
     */
    envNames: readonly string[]
}

/** Global options whose value may be the following token (`git help git`). */
const VALUE_GLOBALS = new Set([
    '-C',
    '-c',
    '--git-dir',
    '--work-tree',
    '--namespace',
    '--super-prefix',
    '--config-env',
    '--attr-source',
    '--exec-path',
    '--list-cmds',
])

const PUSH_VALUE_FLAGS = new Set(['-o', '--push-option', '--receive-pack', '--exec'])
const CONFIG_READ_FLAGS = new Set(['--get', '--get-all', '--get-regexp', '--get-urlmatch', '-l', '--list'])
const REDEFINING_KEY_RE = /^(alias|include|includeif)\./i
const ENV_PREFIX_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/

/**
 * Parse one shell command segment into a {@link GitInvocation}. Handles
 * `git push origin main`, `git -C <dir> …`, `git --git-dir=<d>/.git …`,
 * `/usr/bin/git …`, `GIT_DIR=… git …`, quoted refs, `HEAD~0:refs/heads/main`,
 * `develop:main`, `+HEAD:main`, `push --delete`, `branch -D`, `reset --hard`.
 * Callers split compound commands into segments first.
 *
 * Returns `subcommand:null` when no `git` token is present.
 */
export function parseGitInvocation(command: string): GitInvocation {
    const tokens: string[] = []
    const envNames: string[] = []
    for (const tok of command.split(/\s+/)) {
        if (tok.length === 0) {
            continue
        }
        const m = ENV_PREFIX_RE.exec(tok)
        if (m) {
            envNames.push(nonNull(m[1]))
            continue
        }
        tokens.push(tok)
    }

    const destBranches: string[] = []
    const deleteNames: string[] = []
    const args: string[] = []
    const result: GitInvocation = {
        subcommand: null,
        workDir: '',
        gitDir: '',
        destBranches,
        deleteNames,
        isForce: false,
        isPlusRef: false,
        isHardReset: false,
        flagged: envNames.some((name) => name.startsWith('GIT_CONFIG') && name !== 'GIT_CONFIG_NOSYSTEM'),
        args,
        envNames,
    }

    const n = tokens.length
    let i = 0
    while (i < n && basenameOf(at(tokens, i)) !== 'git') {
        i++
    }
    if (i === n) {
        return result
    }
    i++

    // Globals: `--opt=value`, `--opt value`, or a boolean `-*` flag.
    while (i < n) {
        const tok = at(tokens, i)
        if (!tok.startsWith('-')) {
            result.subcommand = tok
            i++
            break
        }
        const eq = tok.indexOf('=')
        const name = tok.startsWith('--') && eq > 0 ? tok.slice(0, eq) : tok
        if (!VALUE_GLOBALS.has(name)) {
            i++
            continue
        }
        let value: string
        if (name !== tok) {
            value = tok.slice(eq + 1)
            i++
        } else {
            value = i + 1 < n ? unquote(at(tokens, i + 1)) : ''
            i += 2
        }
        if (name === '-C') {
            result.workDir = value
        } else if (name === '--git-dir') {
            result.gitDir = value
        } else if (name === '--config-env' || (name === '-c' && REDEFINING_KEY_RE.test(value))) {
            result.flagged = true
        }
    }
    if (result.subcommand === null) {
        return result
    }

    for (; i < n; i++) {
        args.push(unquote(at(tokens, i)))
    }

    switch (result.subcommand) {
        case 'push':
            parsePush(args, result, destBranches, deleteNames)
            break
        case 'reset':
            result.isHardReset = args.includes('--hard')
            break
        case 'branch':
            if (args.some((a) => a === '-D' || a === '-d' || a === '--delete')) {
                deleteNames.push(...args.filter((a) => !a.startsWith('-')))
            }
            break
        case 'config':
            if (!args.some((a) => CONFIG_READ_FLAGS.has(a)) && args.some((a) => /^alias\./i.test(a))) {
                result.flagged = true
            }
            break
        default:
            break
    }
    return result
}

function parsePush(args: readonly string[], result: GitInvocation, dest: string[], deletes: string[]): void {
    let sawRemote = false
    let isDelete = false
    const positional: string[] = []
    for (let j = 0; j < args.length; j++) {
        const tok = at(args, j)
        if (
            tok === '--force' ||
            tok === '-f' ||
            tok === '--force-with-lease' ||
            tok.startsWith('--force-with-lease=') ||
            tok === '--force-if-includes' ||
            tok.startsWith('--force-if-includes=')
        ) {
            result.isForce = true
        } else if (tok === '--delete' || tok === '-d') {
            isDelete = true
        } else if (PUSH_VALUE_FLAGS.has(tok)) {
            j++
        } else if (!tok.startsWith('-')) {
            if (sawRemote) {
                positional.push(tok)
            }
            sawRemote = true
        }
    }
    if (isDelete) {
        deletes.push(...positional)
        return
    }
    for (const ref of positional) {
        let stripped = ref
        if (stripped.startsWith('+')) {
            result.isPlusRef = true
            stripped = stripped.slice(1)
        }
        if (stripped.includes(':')) {
            stripped = stripped.slice(stripped.lastIndexOf(':') + 1)
        }
        if (stripped.startsWith('refs/heads/')) {
            stripped = stripped.slice('refs/heads/'.length)
        }
        dest.push(stripped)
    }
}
