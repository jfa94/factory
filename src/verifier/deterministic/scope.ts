/**
 * WS6 — testing-scope matrix path classification (Δ O).
 *
 * THE single source of truth for "is this a test path?" and "is this a mutable
 * source file?", shared by the tdd, mutation, and test strategies. Ported VERBATIM
 * from the bash gate-math oracle so the classification is byte-for-byte the same:
 *   - {@link isTestPath}: a test suffix ({@link hasTestSuffix}) or a test-owned location.
 *   - {@link isMutableSrc}: `<root>/**\/*.ts` MINUS `\.(test|spec|d)\.ts$`, `/types/`,
 *     `/data/`, `/index\.ts$` (scaffold's "has mutable source" probe).
 *
 * Pure string functions — no I/O, deterministic. The mutation gate's scope is CI's own
 * (`mutation-scope.ts`).
 */

/**
 * Does the file name carry a test suffix? `.test.`/`.spec.` across the JS family, py, rb,
 * go, rs and sql (pgTAP), `.test-d.ts`, Go/Python/Ruby/Elixir `_test.`, Java/Kotlin/PHP
 * `*Test.`, Swift/C# `*Tests.` and RSpec `*_spec.rb`.
 */
export function hasTestSuffix(file: string): boolean {
    return (
        /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs|mts|cts|py|rb|go|rs|sql)$/.test(file) ||
        file.endsWith('.test-d.ts') ||
        /_test\.(go|py|rb|exs)$/.test(file) ||
        /Test\.(java|kt|php)$/.test(file) ||
        /Tests\.(swift|cs)$/.test(file) ||
        file.endsWith('_spec.rb')
    )
}

/**
 * Classify a path as a test file: a test suffix, or a test-owned location — a root `spec/`,
 * a `tests/`, `test/`, `__tests__/` or `__mocks__/` directory at any depth, or a
 * `test-utils.*`, `vitest.setup.*` or `jest.setup.*` helper. A nested `spec/` (`src/spec/`)
 * is ordinary source; its files need a test suffix.
 */
export function isTestPath(file: string): boolean {
    if (hasTestSuffix(file) || file.startsWith('spec/')) {
        return true
    }
    if (/(^|\/)(tests|test|__tests__|__mocks__)\//.test(file)) {
        return true
    }
    return /(^|\/)(test-utils|vitest\.setup|jest\.setup)\.[^/]+$/.test(file)
}

/**
 * Classify a path as a documentation file. Ported from `_is_docs_path`
 * (bin/pipeline-tdd-gate:39): `docs/*` or any `*.md`. Used by the TDD gate so a
 * docs-only commit is NOT classified as impl.
 */
export function isDocsPath(file: string): boolean {
    if (file.startsWith('docs/')) {
        return true
    }
    if (file.endsWith('.md')) {
        return true
    }
    return false
}

/**
 * Is `file` a MUTABLE source file for the mutation gate? Ported from the
 * mutation-gate scope filter (bin/pipeline-mutation-gate:91-92): it must match
 * `src/**\/*.ts` AND NOT match the exclusions `\.(test|spec|d)\.ts$`, `/types/`,
 * `/data/`, `/index\.ts$`.
 *
 * Note this is INDEPENDENT of {@link isTestPath} — the mutation gate uses its own
 * narrower exclusion regex (it also drops `*.d.ts`, `types/`, `data/`, and any
 * `index.ts`, which the TDD test-path matrix does not).
 */
export function isMutableSrc(file: string, roots: readonly string[] = ['src']): boolean {
    // Must be under a mutable-source root and a .ts file (the `<root>/**/*.ts` pathspecs).
    if (!file.endsWith('.ts') || !roots.some((r) => file.startsWith(r + '/'))) {
        return false
    }
    // Exclusions: .test.ts / .spec.ts / .d.ts, /types/, /data/, index.ts (any dir).
    if (/\.(test|spec|d)\.ts$/.test(file)) {
        return false
    }
    if (file.includes('/types/')) {
        return false
    }
    if (file.includes('/data/')) {
        return false
    }
    if (/(^|\/)index\.ts$/.test(file)) {
        return false
    }
    return true
}

/**
 * Diff-scoped unit-test file set (Δ O): the changed files that ARE test files.
 * Order-preserving + de-duplicated. The test strategy uses this to scope the unit
 * run to the changed tests.
 */
export function diffScopedTestFiles(changedFiles: readonly string[]): string[] {
    return filterDedup(changedFiles, isTestPath)
}

/**
 * Escape glob metacharacters in a literal file path so Stryker's `--mutate`
 * matcher treats it as a literal, not a glob. git-diff paths are always literal;
 * Next.js dynamic-route segments (`[token]`, `[...slug]`), route groups (`(...)`),
 * and parallel routes (`@`) would otherwise glob-expand to zero files →
 * "No tests were executed" → exit 1. Char-class wrapping (`[` → `[[]`, `]` → `[]]`,
 * …) is the portable glob-literal idiom Stryker's matcher honors; backslash-escaping
 * does NOT work (tested — still zero files).
 */
export function escapeStrykerGlob(p: string): string {
    return p.replace(/[[\]{}()*?!+@|]/g, (c) => `[${c}]`)
}

/** Keep the files matching `keep`, de-duplicated and order-preserving. */
function filterDedup(files: readonly string[], keep: (file: string) => boolean): string[] {
    const seen = new Set<string>()
    const out: string[] = []
    for (const f of files) {
        if (!keep(f)) {
            continue
        }
        if (seen.has(f)) {
            continue
        }
        seen.add(f)
        out.push(f)
    }
    return out
}
