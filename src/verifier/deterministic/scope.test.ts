/**
 * WS6 — scope/path-matrix vectors. Ports the is_test_path matrix
 * (bin/tests/tdd-gate.sh case_is_test_path_unit + language cases) and the
 * mutation-scope filter (mutation-gate.sh T3a/T3b/T3c) as a HARD parity target.
 */
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import {diffScopedTestFiles, escapeStrykerGlob, hasTestSuffix, isDocsPath, isMutableSrc, isTestPath} from './scope.js'

describe('isTestPath matrix (Δ N/O — ports is_test_path)', () => {
    it('classifies suffix patterns across languages as TEST', () => {
        const tests = [
            'foo.test.ts',
            'foo.test.tsx',
            'foo.test.js',
            'x.spec.ts',
            'pkg/foo_test.go',
            'tests/foo_test.py',
            'spec/foo_spec.rb',
            'src/FooTest.java',
            'src/FooTest.kt',
            'test/FooTests.cs',
            'Tests/FooTests.swift',
        ]
        for (const p of tests) {
            expect(isTestPath(p), p).toBe(true)
        }
    })

    it('classifies root + per-package test dirs as TEST', () => {
        const tests = [
            'tests/x.ts',
            'test/x.ts',
            'spec/x.rb',
            '__tests__/x.ts',
            'a/b/c/tests/d.ts',
            'packages/foo/tests/bar.ts',
            'packages/foo/test/bar.ts',
            'apps/bar/__tests__/x.ts',
            'src/__mocks__/fs.ts',
            'src/test-utils.ts',
            'vitest.setup.ts',
            'packages/foo/jest.setup.js',
        ]
        for (const p of tests) {
            expect(isTestPath(p), p).toBe(true)
        }
    })

    it('classifies plain source as NOT-test (negative vectors)', () => {
        const notTests = [
            'src/foo.ts',
            'packages/foo/src/bar.ts',
            'apps/bar/lib/x.rb',
            'pkg/foo.go',
            'src/spec/gates.ts',
            'packages/foo/spec/x.rb',
            'src/testing.ts',
        ]
        for (const p of notTests) {
            expect(isTestPath(p), p).toBe(false)
        }
    })

    it('needs a test suffix inside a nested spec/ directory', () => {
        expect(isTestPath('src/spec/gates.test.ts')).toBe(true)
        expect(isTestPath('packages/foo/spec/x_spec.rb')).toBe(true)
    })

    it('recognises mts, cts, type tests and pgTAP suffixes', () => {
        for (const p of ['a.test.mts', 'a.spec.cts', 'a.test-d.ts', 'supabase/db/a.test.sql', 'db/a.spec.sql']) {
            expect(hasTestSuffix(p), p).toBe(true)
            expect(isTestPath(p), p).toBe(true)
        }
        expect(hasTestSuffix('tests/fixtures/user.json')).toBe(false)
    })

    const segment = fc.stringMatching(/^[a-z][a-z0-9-]{0,7}$/)
    const OWNED = new Set(['tests', 'test', '__tests__', '__mocks__', 'spec'])

    it('property: a test suffix makes a test path wherever it sits', () => {
        fc.assert(
            fc.property(
                fc.array(segment, {maxLength: 4}),
                segment,
                fc.constantFrom('.test.ts', '.spec.js', '_test.go', '.test.sql'),
                (dirs, base, suffix) => {
                    expect(isTestPath([...dirs, base + suffix].join('/'))).toBe(true)
                }
            )
        )
    })

    it('property: a non-test directory prefix never turns a non-test into a test', () => {
        fc.assert(
            fc.property(
                fc.array(segment, {minLength: 1, maxLength: 3}),
                fc.array(segment, {maxLength: 3}),
                segment,
                (prefix, dirs, base) => {
                    fc.pre(!prefix.some((d) => OWNED.has(d)))
                    const rel = [...dirs, `${base}.ts`].join('/')
                    fc.pre(!isTestPath(rel))
                    expect(isTestPath([...prefix, rel].join('/'))).toBe(false)
                }
            )
        )
    })
})

describe('isDocsPath (ports _is_docs_path)', () => {
    it('treats docs/* and *.md as docs', () => {
        expect(isDocsPath('docs/foo.md')).toBe(true)
        expect(isDocsPath('README.md')).toBe(true)
        expect(isDocsPath('docs/nested/guide.txt')).toBe(true)
        expect(isDocsPath('src/foo.ts')).toBe(false)
    })
})

describe('isMutableSrc', () => {
    it('keeps mutable src, drops test/types/data/index', () => {
        const changed = [
            'src/foo.ts',
            'src/foo.test.ts',
            'src/bar.ts',
            'src/types/y.d.ts',
            'src/types/z.ts',
            'src/data/seed.ts',
            'src/index.ts',
            'src/feature/index.ts',
        ]
        const scope = changed.filter((f) => isMutableSrc(f))
        expect(scope).toContain('src/foo.ts')
        expect(scope).toContain('src/bar.ts')
        expect(scope).not.toContain('src/foo.test.ts')
        expect(scope).not.toContain('src/types/y.d.ts')
        expect(scope).not.toContain('src/types/z.ts')
        expect(scope).not.toContain('src/data/seed.ts')
        expect(scope).not.toContain('src/index.ts')
        expect(scope).not.toContain('src/feature/index.ts')
    })

    it('excludes files outside src/ and non-.ts files', () => {
        expect(isMutableSrc('lib/foo.ts')).toBe(false)
        expect(isMutableSrc('src/foo.js')).toBe(false)
        expect(isMutableSrc('src/foo.ts')).toBe(true)
    })
})

describe('escapeStrykerGlob (glob-literal escaping for --mutate CSV)', () => {
    it('escapes [ and ] (Next.js dynamic-route segments)', () => {
        // The externally-verified triggering case: src/app/feedback/[token]/actions.ts
        expect(escapeStrykerGlob('src/app/feedback/[token]/actions.ts')).toBe('src/app/feedback/[[]token[]]/actions.ts')
    })

    it('escapes spread params ([...slug])', () => {
        expect(escapeStrykerGlob('src/app/[...slug]/page.ts')).toBe('src/app/[[]...slug[]]/page.ts')
    })

    it('escapes route groups ((...))', () => {
        expect(escapeStrykerGlob('src/app/(marketing)/page.ts')).toBe('src/app/[(]marketing[)]/page.ts')
    })

    it('escapes parallel routes (@)', () => {
        expect(escapeStrykerGlob('src/app/@modal/default.ts')).toBe('src/app/[@]modal/default.ts')
    })

    it('leaves plain paths unchanged', () => {
        expect(escapeStrykerGlob('src/app/page.ts')).toBe('src/app/page.ts')
        expect(escapeStrykerGlob('src/lib/utils.ts')).toBe('src/lib/utils.ts')
    })
})

describe('diffScopedTestFiles (Δ O diff-scoped unit)', () => {
    it('keeps only changed test files, de-duplicated', () => {
        const changed = ['src/foo.ts', 'src/foo.test.ts', 'src/foo.test.ts', 'tests/x.ts']
        expect(diffScopedTestFiles(changed)).toEqual(['src/foo.test.ts', 'tests/x.ts'])
    })
})

describe('mutation roots (A4)', () => {
    it('isMutableSrc honors explicit roots', () => {
        expect(isMutableSrc('app/page.ts', ['app', 'utils'])).toBe(true)
        expect(isMutableSrc('utils/format.ts', ['app', 'utils'])).toBe(true)
        expect(isMutableSrc('src/foo.ts', ['app', 'utils'])).toBe(false)
        expect(isMutableSrc('app/page.test.ts', ['app'])).toBe(false)
        expect(isMutableSrc('app/types/api.ts', ['app'])).toBe(false)
        expect(isMutableSrc('appendix/x.ts', ['app'])).toBe(false) // prefix, not dir
    })
})
