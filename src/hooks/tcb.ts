/**
 * WS9 — HARDCODED Trusted Computing Base (TCB) write-deny core (Δ W / §4 / D1).
 *
 * THE LOAD-BEARING KILL of the circular config bypass. The bash
 * `hooks/write-protection.sh` read its denylist from
 * `config.json[safety.writeBlockedPaths]` — an implementer that can edit the
 * config can therefore unprotect any path, including the config itself. This
 * module's denylist is COMPILED FROM LITERALS IN THIS FILE and is NEVER read
 * from `config.json` or the Config seam. There is deliberately no parameter,
 * import, or hook by which config can widen or narrow it.
 *
 * What is protected (the trust boundary the implementer must never cross):
 *   - `.github/workflows/**`        — CI / quality-gate machinery (Δ W). An
 *                                     implementer that edits the gate workflow can
 *                                     make every gate pass.
 *   - `.github/scripts/**`          — CI helper scripts the workflows execute from
 *                                     the PR head (e.g. the mutation shard helper).
 *   - gate/CI config at the repo root — `.stryker.config.json` (mutation),
 *                                     `.dependency-cruiser.cjs` (arch), and the
 *                                     scaffold templates that seed them.
 *   - `hooks/**`                    — the guard hooks themselves (an implementer
 *                                     that edits a hook disables the boundary).
 *   - the OUT-OF-REPO plugin data dir — `runs/**` (run state, holdouts,
 *                                     reviews), `specs/**` (the durable spec
 *                                     store), and `config.json` (the operator
 *                                     config — protecting it closes the vector
 *                                     where an implementer could write a
 *                                     `quality.setupCommand` that runs arbitrary
 *                                     shell code at provision time). The holdout
 *                                     answer-key lives under
 *                                     `runs/<run>/holdouts/**` (Δ Y) and must be
 *                                     neither writable nor (via holdout-guard)
 *                                     readable from an implementer worktree.
 *   - `e2e/**`                      — the committed critical e2e suite (Decision 39).
 *                                     Only the e2e-author agent writes it; an
 *                                     implementer that could edit a committed spec
 *                                     could make its own failing journey pass without
 *                                     fixing the underlying bug.
 *   - `.factory/gates.json`         — the committed gate contract (Decision 46). An
 *                                     implementer that could edit it could contract a
 *                                     gate's command to a no-op and pass every gate.
 *   - `.factory/scaffold.lock`      — the seed pristine-tracking record (Decision 15).
 *                                     An implementer that could forge an entry hashing
 *                                     the repo's CUSTOMIZED gate config would schedule
 *                                     it for silent reversion to the weaker plugin
 *                                     baseline on the operator's next scaffold.
 *
 * Matching defeats evasion: a candidate path is normalized AND, when it exists
 * on disk, realpath-resolved before matching, so `./`, `..`, and symlink
 * escapes all collapse to the same canonical path the rule matches.
 */

import {resolve, sep} from 'node:path'
import {canonicalizePath} from '../shared/index.js'
import {STRYKER_CONFIG_BASENAMES, DEPENDENCY_CRUISER_CONFIG_BASENAMES} from '../shared/gate-config-names.js'
import type {TcbCategory, TcbRule, TcbMatch, TcbContext} from '../types/tcb.js'

// The TCB structural types (TcbCategory, TcbRule, TcbMatch, TcbContext) now live
// in the foundational `src/types/tcb.ts` leaf — imported above and re-exported
// here so the type facade points DOWN (hooks → types) while existing consumers
// (write-protection) still resolve them from `./tcb.js`.
export type {TcbCategory, TcbRule, TcbMatch, TcbContext}

// canonicalizePath moved to src/shared/fs.ts; re-exported so hook-internal
// consumers keep resolving it from './tcb.js'.
export {canonicalizePath}

/** Normalize a path segment test: is `p` equal to `base` or under `base/`? */
function isAtOrUnder(p: string, base: string): boolean {
    if (p === base) {
        return true
    }
    return p.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** Does the absolute path contain the given path component (e.g. ".github")? */
function hasComponent(absPath: string, component: string): boolean {
    return absPath.split(sep).includes(component)
}

/** Does the absolute path contain `parent/child` as adjacent components? */
function hasAdjacentComponents(absPath: string, parent: string, child: string): boolean {
    const parts = absPath.split(sep)
    for (let i = 0; i + 1 < parts.length; i++) {
        if (parts[i] === parent && parts[i + 1] === child) {
            return true
        }
    }
    return false
}

/** Lower-cases on the case-insensitive platforms (darwin, win32); identity elsewhere. */
function foldFor(platform: NodeJS.Platform = process.platform): (p: string) => string {
    return platform === 'darwin' || platform === 'win32' ? (p) => p.toLowerCase() : (p) => p
}

/** The basename of an absolute path (last non-empty component). */
function baseName(absPath: string): string {
    const parts = absPath.split(sep).filter((s) => s.length > 0)
    return parts[parts.length - 1] ?? ''
}

/**
 * Root-level gate/CI config files (matched by basename anywhere in repo root).
 *
 * Both the Stryker AND the dependency-cruiser entries are the tools' FULL
 * discovery sets ({@link STRYKER_CONFIG_BASENAMES},
 * {@link DEPENDENCY_CRUISER_CONFIG_BASENAMES}) — not just the scaffolded
 * `.stryker.config.json` / `.dependency-cruiser.cjs` — so an implementer cannot
 * dodge a gate by creating an UNPROTECTED sibling config the tool would load
 * ahead of it; the `.js`/`.cjs`/`.mjs` variants additionally execute arbitrary
 * JS inside the gate process (jfa94/factory#11, same gap class). The
 * `tcb-stryker-discovery` and `tcb-depcruise-discovery` drift-guard tests pin
 * this set ⊇ each discovery list.
 */
const GATE_CONFIG_BASENAMES = new Set<string>([...STRYKER_CONFIG_BASENAMES, ...DEPENDENCY_CRUISER_CONFIG_BASENAMES])

/**
 * Build the rule set. Pure function of {@link TcbContext} (path resolution only).
 * Exported so the adversarial suite can enumerate the live rule set rather than
 * hardcode a duplicate list — a new category is then covered automatically.
 *
 * NOTE: this takes ONLY a TcbContext (paths), never a Config. That is the Δ W
 * invariant made structural: there is no parameter through which config could
 * influence the denylist.
 */
export function buildTcbRules(ctx: TcbContext = {}): readonly TcbRule[] {
    const raw: TcbRule[] = []
    const f = foldFor(ctx.platform)
    const anchor = (base: string, rel: string): string => f(canonicalizePath(resolve(base, rel)))

    // 1. CI workflows: any `.github/workflows/**` path, anchored to a component so
    //    a benign `my.github/workflows` dir is not protected by accident. We match
    //    on the component pair so it fires for both in-repo and absolute forms.
    raw.push({
        category: 'ci-workflows',
        describe: '.github/workflows/** (CI / quality-gate machinery)',
        test: (p) => hasAdjacentComponents(p, '.github', 'workflows'),
    })

    // 1a. CI helper scripts: `.github/scripts/**`. Workflows run them from the PR head, so
    //     editing one (e.g. the mutation shard helper) changes what CI gates. Anchored like 1.
    raw.push({
        category: 'ci-scripts',
        describe: '.github/scripts/** (CI helper scripts the managed workflows run)',
        test: (p) => hasAdjacentComponents(p, '.github', 'scripts'),
    })

    // 1c. The gate contract (S7, Decision 46): `.factory/gates.json`. The committed
    //     scaffold-time agreement on which gates apply — a producer that could edit
    //     it could waive its own gates (the exact silent-skip the contract kills).
    //     Component-pair anchored like .github/workflows so a benign `my.factory/gates.json`
    //     is not caught and both in-repo and absolute forms fire.
    raw.push({
        category: 'gate-contract',
        describe: '.factory/gates.json (the committed gate contract — Decision 46)',
        test: (p) => hasAdjacentComponents(p, '.factory', 'gates.json'),
    })

    // 1d. The scaffold lock (Decision 15): `.factory/scaffold.lock`. A producer that
    //     could forge an entry hashing the repo's CUSTOMIZED gate config would make
    //     the next operator scaffold "pristine-replace" it with the weaker plugin
    //     baseline — a delayed gate-weakening proxy. Same anchoring as 1c.
    raw.push({
        category: 'scaffold-lock',
        describe: '.factory/scaffold.lock (seed pristine-tracking — Decision 15)',
        test: (p) => hasAdjacentComponents(p, '.factory', 'scaffold.lock'),
    })

    // 1e. The CI mutation exclude list (Decision 75 amendment): paths listed in
    //     `.factory/mutation-exclude.json` leave the PR mutation verdict, so a producer
    //     that could edit it could exempt its own code. Same anchoring as 1c.
    raw.push({
        category: 'mutation-exclude',
        describe: '.factory/mutation-exclude.json (CI mutation exclusions — Decision 75)',
        test: (p) => hasAdjacentComponents(p, '.factory', 'mutation-exclude.json'),
    })

    // 2. Gate/CI config files at the repo root (matched by basename so the rule is
    //    location-tolerant; an implementer cannot dodge it by passing an absolute
    //    path). The scaffold templates that seed these live under templates/.
    raw.push({
        category: 'gate-config',
        describe: 'gate/CI config (.stryker.config.json, .dependency-cruiser.cjs)',
        test: (p) => GATE_CONFIG_BASENAMES.has(baseName(p)),
    })

    // 3. The guard hooks themselves: `hooks/**`. Anchored to the repoRoot when
    //    known (so only THIS repo's hooks dir is protected), else component-based.
    if (ctx.repoRoot != null && ctx.repoRoot.length > 0) {
        const hooksDir = anchor(ctx.repoRoot, 'hooks')
        raw.push({
            category: 'hooks',
            describe: 'hooks/** (the guard hooks — editing one disables the boundary)',
            test: (p) => isAtOrUnder(p, hooksDir),
        })
    } else {
        raw.push({
            category: 'hooks',
            describe: 'hooks/** (the guard hooks — editing one disables the boundary)',
            test: (p) => hasComponent(p, 'hooks'),
        })
    }

    // 3b. The committed critical e2e suite: `e2e/**` (Decision 39). Persistence IS
    //     the criticality signal — an implementer that could edit a committed spec
    //     could make its own feature's failing journey pass without fixing the bug.
    //     Only the e2e-author agent (never the implementer/test-writer) writes here.
    //     Hardcoded to the literal "e2e" component per the Δ W invariant above (no
    //     config parameter). Nothing checks playwright.config.ts testDir at run birth;
    //     a suite outside `e2e/` is simply not covered by this rule. It stays literal:
    //     reading config to widen it would be the circular trust the TCB refuses.
    if (ctx.repoRoot != null && ctx.repoRoot.length > 0) {
        const e2eDir = anchor(ctx.repoRoot, 'e2e')
        raw.push({
            category: 'e2e-suite',
            describe: 'e2e/** (committed critical e2e suite — Decision 39)',
            test: (p) => isAtOrUnder(p, e2eDir),
        })
    } else {
        raw.push({
            category: 'e2e-suite',
            describe: 'e2e/** (committed critical e2e suite — Decision 39)',
            test: (p) => hasComponent(p, 'e2e'),
        })
    }

    // 4. Out-of-repo run store: `<dataDir>/runs/**` (run state, holdouts, reviews).
    //    Holdouts (Δ Y) are the answer key — never writable from an implementer tree.
    if (ctx.dataDir != null && ctx.dataDir.length > 0) {
        const dataDir = ctx.dataDir
        const runDirs = DATA_RUN_DIRS.map((dir) => anchor(dataDir, dir))
        const specDirs = DATA_SPEC_DIRS.map((dir) => anchor(dataDir, dir))
        raw.push({
            category: 'data-runs',
            describe: '<dataDir>/{runs,runs-v2,locks-v2}/** (engine state, results and locks)',
            test: (p) => runDirs.some((dir) => isAtOrUnder(p, dir)),
        })
        raw.push({
            category: 'data-specs',
            describe: '<dataDir>/{specs,v2/specs}/** (durable spec store)',
            test: (p) => specDirs.some((dir) => isAtOrUnder(p, dir)),
        })
        const configFile = anchor(dataDir, DATA_CONFIG_FILE)
        raw.push({
            category: 'data-config',
            describe: '<dataDir>/config.json (operator config — writing it enables arbitrary shell via setupCommand)',
            test: (p) => p === configFile,
        })
    } else {
        // No data dir resolved: still protect by the canonical store component pair
        // so a Bash absolute-path write to a known data dir layout is denied even
        // before the dir is wired into ctx (defense-in-depth).
        raw.push({
            category: 'data-runs',
            describe: '**/runs/{holdouts,reviews,state} (run store, dataDir unresolved)',
            test: (p) => hasComponent(p, 'holdouts') || hasComponent(p, 'reviews'),
        })
    }

    // Rule literals are lower-case, so folding the probe makes every rule case-blind
    // where the disk is; the anchors above are folded the same way.
    return raw.map((rule) => ({...rule, test: (p: string) => rule.test(f(p))}))
}

const DATA_RUN_DIRS = ['runs', 'runs-v2', 'locks-v2']
const DATA_SPEC_DIRS = ['specs', 'v2/specs']
const DATA_CONFIG_FILE = 'config.json'
const REPO_LOCATIONS = [
    '.github/workflows',
    '.github/scripts',
    '.factory/gates.json',
    '.factory/scaffold.lock',
    '.factory/mutation-exclude.json',
    ...GATE_CONFIG_BASENAMES,
    'hooks',
    'e2e',
]

/**
 * The concrete protected paths under each repository root and the data dir. A
 * subtree write (`rm -rf`, `mv`) is protected when one of these lies inside it.
 */
export function protectedLocations(ctx: TcbContext, roots: readonly string[]): string[] {
    const out = roots.filter((r) => r.length > 0).flatMap((root) => REPO_LOCATIONS.map((rel) => resolve(root, rel)))
    const dataDir = ctx.dataDir
    if (dataDir != null && dataDir.length > 0) {
        out.push(...[...DATA_RUN_DIRS, ...DATA_SPEC_DIRS, DATA_CONFIG_FILE].map((rel) => resolve(dataDir, rel)))
    }
    return out
}

/** Every TCB match for a subtree write: the subtree itself, and each protected location inside it. */
export function subtreeTcbMatches(
    subtree: string,
    ctx: TcbContext,
    roots: readonly string[],
    cwd: string = process.cwd()
): TcbMatch[] {
    const f = foldFor(ctx.platform)
    const base = f(canonicalizePath(subtree, cwd))
    const matches: TcbMatch[] = []
    const own = isTcbProtected(subtree, ctx, cwd)
    if (own) {
        matches.push(own)
    }
    for (const location of protectedLocations(ctx, roots)) {
        if (isAtOrUnder(f(canonicalizePath(location)), base)) {
            const match = isTcbProtected(location, ctx, cwd)
            if (match) {
                matches.push(match)
            }
        }
    }
    return matches
}

/**
 * The default (no-context) rule set — for the adversarial suite to enumerate the
 * component-anchored rules even without a wired repo/data dir. Production callers
 * pass a context via {@link isTcbProtected} so the absolute store paths match.
 */
export const TCB_DENY: readonly TcbRule[] = buildTcbRules()

/**
 * Is `candidatePath` a protected TCB path? Returns the matching {@link TcbMatch}
 * or `null`. The denylist is HARDCODED ({@link buildTcbRules}) — `ctx` only
 * resolves WHERE the out-of-repo stores live, never WHETHER a path is protected
 * (Δ W). The path is canonicalized (normalize + realpath) before matching so
 * `..`/`./`/symlink evasions resolve to the same deny as the direct path.
 */
export function isTcbProtected(
    candidatePath: string,
    ctx: TcbContext = {},
    cwd: string = process.cwd()
): TcbMatch | null {
    if (candidatePath.length === 0) {
        return null
    }
    const canonical = canonicalizePath(candidatePath, cwd)
    for (const rule of buildTcbRules(ctx)) {
        if (rule.test(canonical)) {
            return {rule, canonical}
        }
    }
    return null
}
