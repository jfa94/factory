import {readFileSync} from 'node:fs'
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import {isTestPath} from '../verifier/deterministic/scope.js'
import {
    aliasTargets,
    declaredModule,
    failedTestFiles,
    missingDeclaredModules,
    parsePathAliases,
    testEvidence,
    type LoadFailure,
} from './test-evidence.js'
const proc = (stdout: string, code = 0) => ({stdout, stderr: '', code, truncated: false})
// Captured from this repo's Vitest 3.2.6 in /private/tmp/vlf.N7av (decision 2).
const captured = (name: string) => ({
    stdout: readFileSync(new URL(`fixtures/${name}.stdout.txt`, import.meta.url), 'utf8'),
    stderr: readFileSync(new URL(`fixtures/${name}.stderr.txt`, import.meta.url), 'utf8'),
    code: 1,
    truncated: false,
})
const root = '/private/tmp/vlf.N7av'
describe('test execution evidence', () => {
    it('counts actual passed and failed tests, excluding skips', () => {
        expect(testEvidence(proc('Tests 2 passed | 1 skipped (3)')).executed).toBe(2)
        expect(testEvidence(proc('# pass 2\n# fail 1\n# skipped 4\nAssertionError', 1))).toEqual({
            executed: 3,
            assertionFailure: true,
        })
        expect(testEvidence(proc('{"numPassedTests":2,"numFailedTests":0}')).executed).toBe(2)
    })
    it.each(['', 'Everything passed'])('refuses success from an unrecognized reporter: %j', (output) => {
        expect(() => testEvidence(proc(output))).toThrow('executed-test evidence')
    })
    it.each(['Tests 3 skipped (3)', '# pass 0\n# fail 0', '{"numPassedTests":0,"numFailedTests":0}'])(
        'reads a recognized reporter that ran nothing as zero executed: %j',
        (output) => {
            expect(testEvidence(proc(output))).toEqual({executed: 0, assertionFailure: false})
        }
    )
    const file = (name: string, code: number) => ({
        stdout: readFileSync(new URL(`fixtures/${name}.stdout.txt`, import.meta.url), 'utf8'),
        stderr: '',
        code,
        truncated: false,
    })
    it('sums the last Vitest summary of each package in a pnpm -r run', () => {
        // Captured: `pnpm -r test` over two packages, two tests each (pnpm 11, Vitest 3.2.6).
        expect(testEvidence(file('pnpm-r-vitest', 0)).executed).toBe(4)
    })
    it('takes the real summary over a fake one a test printed earlier', () => {
        const output =
            '      Tests  99 passed (99)\n ✓ a.test.ts (1 test)\n Test Files  1 passed (1)\n      Tests  1 passed (1)\n'
        expect(testEvidence(proc(output)).executed).toBe(1)
    })
    it('recognizes deno test summaries', () => {
        // Captured from deno test (Homebrew deno), colored output.
        expect(testEvidence(file('deno-pass', 0))).toEqual({executed: 2, assertionFailure: false})
        expect(testEvidence(file('deno-fail', 1)).executed).toBe(2)
        expect(testEvidence(file('deno-ign', 0))).toEqual({executed: 0, assertionFailure: false})
    })
    it('does not call a compiler or module-loading error a meaningful red assertion', () => {
        expect(testEvidence(proc('# pass 0\n# fail 1\nSyntaxError: unexpected token', 1)).assertionFailure).toBe(false)
    })
    it('reads a failed run that executed no tests as zero evidence, not an unverifiable pass', () => {
        expect(testEvidence(proc('{"numPassedTests":0,"numFailedTests":0,"numFailedTestSuites":1}', 1))).toEqual({
            executed: 0,
            assertionFailure: false,
        })
        expect(
            testEvidence(proc('Test Files 1 failed (1)\nTests no tests\nError: Failed to resolve import', 1))
        ).toEqual({executed: 0, assertionFailure: false})
    })
    it('recognizes colored reporter summaries without counting skipped tests', () => {
        expect(
            testEvidence(proc('\u001b[1m Tests \u001b[32m2 passed\u001b[39m | 3 skipped (5)\u001b[0m')).executed
        ).toBe(2)
        expect(
            testEvidence(proc('\u001b[32mℹ pass 2\u001b[39m\n\u001b[31mℹ fail 1\u001b[39m\nAssertionError', 1))
        ).toEqual({executed: 3, assertionFailure: true})
    })
    it('parses every observed Vitest load failure: static, extensionless, transitive, bare and directory imports', () => {
        expect(testEvidence(captured('vitest-load-failures'))).toEqual({
            executed: 0,
            assertionFailure: false,
            loadFailures: [
                {specifier: './lib/missing.js', importer: `${root}/src/a.test.ts`},
                {specifier: './lib/nothere', importer: `${root}/src/b.test.ts`},
                {specifier: './inner-missing.js', importer: `${root}/src/lib/exists.ts`},
                {specifier: 'not-a-package', importer: `${root}/src/e.test.ts`},
                {specifier: '../src/feature', importer: `${root}/tests/c.test.ts`},
            ],
        })
    })
    it('parses the Vitest 4 form, whose importer is relative to the Vitest root', () => {
        // Captured from asset-generator's Vitest 4.1.10 / Vite 8.1.4 (canary #5).
        expect(testEvidence(captured('vitest4-load-failures'))).toEqual({
            executed: 0,
            assertionFailure: false,
            loadFailures: [
                {specifier: './lib/missing.js', importer: 'src/a.test.ts'},
                {specifier: './lib/nothere', importer: 'src/b.test.ts'},
                {specifier: './inner-missing.js', importer: 'src/lib/exists.ts'},
                {specifier: 'not-a-package', importer: 'src/e.test.ts'},
            ],
        })
    })
    it('reports no load failures when another failed suite is not a recognized load failure', () => {
        expect(testEvidence(captured('vitest-load-and-syntax'))).toEqual({executed: 0, assertionFailure: false})
    })
    it('treats a dynamic import failure inside an executed test as executed, not a load failure', () => {
        expect(testEvidence(captured('vitest-dynamic-import'))).toEqual({executed: 1, assertionFailure: false})
    })
})

describe('declared module resolution (decision 2)', () => {
    const files = ['src/lib/missing.ts', 'src/lib/nothere.tsx', 'src/feature/index.ts', 'src/a.test.ts', './src/c.js']
    const failure = (specifier: string, importer = `${root}/src/a.test.ts`): LoadFailure => ({specifier, importer})
    it.each([
        ['./lib/missing.js', 'src/lib/missing.ts'],
        ['./lib/missing', 'src/lib/missing.ts'],
        ['./lib/nothere', 'src/lib/nothere.tsx'],
        ['./feature', 'src/feature/index.ts'],
        ['./c.js', 'src/c.js'],
    ])('resolves %s to the declared %s', (specifier, path) => {
        expect(declaredModule(failure(specifier), root, files)).toBe(path)
    })
    it('resolves a root-relative importer (Vitest 4) like an absolute one', () => {
        expect(declaredModule(failure('./lib/missing.js', 'src/a.test.ts'), root, files)).toBe('src/lib/missing.ts')
        expect(declaredModule(failure('./x.js', '../outside/a.test.ts'), root, ['../outside/x.js'])).toBeUndefined()
    })
    it('resolves against the importing file, including a parent directory', () => {
        expect(declaredModule(failure('../src/feature', `${root}/tests/c.test.ts`), root, files)).toBe(
            'src/feature/index.ts'
        )
    })
    it.each([
        ['bare package', failure('not-a-package')],
        ['undeclared file', failure('./lib/other.js')],
        ['declared test file', failure('./a.test.ts')],
        ['escapes the root', failure('../../outside.js')],
        ['the root itself', failure('../', `${root}/src/a.test.ts`)],
        ['unlisted extension', failure('./lib/missing.json')],
    ])('refuses a %s', (_name, row) => {
        expect(declaredModule(row, root, files)).toBeUndefined()
    })
    it('qualifies only when every failure is a declared module absent at the task base', async () => {
        const absent = () => Promise.resolve(false)
        expect(await missingDeclaredModules([failure('./lib/missing.js')], root, files, absent)).toBe(true)
        expect(await missingDeclaredModules([], root, files, absent)).toBe(false)
        expect(
            await missingDeclaredModules([failure('./lib/missing.js'), failure('not-a-package')], root, files, absent)
        ).toBe(false)
        expect(
            await missingDeclaredModules([failure('./lib/missing.js')], root, files, () => Promise.resolve(true))
        ).toBe(false)
    })
    describe('through tsconfig paths (decision 24)', () => {
        const aliases = {'@/*': ['src/*'], '@/lib/*': ['src/lib/*', 'shared/*'], '#feature': ['src/feature']}
        it.each([
            ['@/lib/missing.js', 'src/lib/missing.ts'],
            ['@/lib/nothere', 'src/lib/nothere.tsx'],
            ['#feature', 'src/feature/index.ts'],
            ['@/c.js', 'src/c.js'],
        ])('resolves %s to the declared %s', (specifier, path) => {
            expect(declaredModule(failure(specifier), root, files, aliases)).toBe(path)
        })
        it.each([
            ['no alias table', failure('@/lib/missing.js'), undefined],
            ['undeclared file', failure('@/lib/other.js'), aliases],
            ['declared test file', failure('@/a.test.ts'), aliases],
            ['unmatched package', failure('vitest'), aliases],
            ['target escaping the root', failure('@/x.js'), {'@/*': ['../src/*']}],
        ])('refuses a %s', (_name, row, table) => {
            expect(declaredModule(row, root, [...files, 'src/x.js'], table)).toBeUndefined()
        })
        it('is RED only when the aliased declared file is absent at the task base', async () => {
            expect(
                await missingDeclaredModules(
                    [failure('@/lib/missing.js')],
                    root,
                    files,
                    () => Promise.resolve(false),
                    aliases
                )
            ).toBe(true)
            expect(
                await missingDeclaredModules(
                    [failure('@/lib/missing.js')],
                    root,
                    files,
                    () => Promise.resolve(true),
                    aliases
                )
            ).toBe(false)
            expect(
                await missingDeclaredModules([failure('@/lib/missing.js')], root, files, () => Promise.resolve(false))
            ).toBe(false)
        })
        it('prefers an exact pattern, then the longest prefix', () => {
            expect(aliasTargets('@/lib/x', aliases)).toEqual(['src/lib/x', 'shared/x'])
            expect(aliasTargets('@/x', aliases)).toEqual(['src/x'])
            expect(aliasTargets('#feature', {'#feature': ['a'], '#*': ['b/*']})).toEqual(['a'])
            expect(aliasTargets('@/x', {'@/*/*': ['nope/*']})).toEqual([])
        })
        it('an exact pattern matches only itself; a wildcard substitution round-trips', () => {
            const token = fc.stringMatching(/^[a-z@#/~.-]{0,8}$/)
            fc.assert(
                fc.property(token, token, token, token, (prefix, suffix, match, other) => {
                    fc.pre(!`${prefix}${suffix}${match}${other}`.includes('*'))
                    expect(aliasTargets(other, {[prefix]: ['t']})).toEqual(other === prefix ? ['t'] : [])
                    expect(aliasTargets(`${prefix}${match}${suffix}`, {[`${prefix}*${suffix}`]: ['out/*.ts']})).toEqual(
                        [`out/${match}.ts`]
                    )
                })
            )
        })
        it('reads a captured aliased load failure and resolves it (Vitest 3.2.6, /private/tmp/vla.4XiA)', () => {
            const evidence = testEvidence(captured('vitest-alias-missing'))
            expect(evidence.loadFailures).toEqual([
                {specifier: '@/lib/double.js', importer: '/private/tmp/vla.4XiA/src/a.test.ts'},
            ])
            const [row] = evidence.loadFailures ?? []
            expect(row && declaredModule(row, '/private/tmp/vla.4XiA', ['src/lib/double.ts'], aliases)).toBe(
                'src/lib/double.ts'
            )
        })
        it('reads only a successful, non-empty alias table', () => {
            expect(parsePathAliases(proc('{"@/*":["src/*"]}'))).toEqual({'@/*': ['src/*']})
            expect(parsePathAliases(proc('{}'))).toBeUndefined()
            expect(parsePathAliases(proc('{"@/*":["src/*"]}', 1))).toBeUndefined()
            expect(parsePathAliases(proc('not json'))).toBeUndefined()
            expect(parsePathAliases(proc('{"@/*":"src/*"}'))).toBeUndefined()
        })
    })
    it('never qualifies a specifier that does not resolve to a declared, absent, non-test file', async () => {
        const segment = fc.stringMatching(/^[a-z.]{1,6}$/)
        await fc.assert(
            fc.asyncProperty(
                fc.array(segment, {minLength: 1, maxLength: 4}),
                fc.constantFrom('', './', '../', '/'),
                fc.array(fc.array(segment, {minLength: 1, maxLength: 3}), {maxLength: 4}),
                fc.boolean(),
                async (parts, prefix, declared, existsAtBase) => {
                    const row = failure(prefix + parts.join('/'))
                    const list = declared.map((p) => `src/${p.join('/')}`)
                    const path = declaredModule(row, root, list)
                    const red = await missingDeclaredModules([row], root, list, () => Promise.resolve(existsAtBase))
                    if (path === undefined || existsAtBase) {
                        expect(red).toBe(false)
                    } else {
                        expect(red).toBe(true)
                        expect(list).toContain(path)
                        expect(isTestPath(path)).toBe(false)
                        expect(row.specifier).toMatch(/^\.\.?\//)
                    }
                }
            )
        )
    })
})

describe('failed test files', () => {
    it('names each failing file once, from assertion and load failures', () => {
        expect(failedTestFiles(captured('vitest-assertion-failure'))).toEqual(['src/a.test.ts'])
        expect(failedTestFiles(captured('vitest4-load-failures'))).toEqual([
            'src/a.test.ts',
            'src/b.test.ts',
            'src/d.test.ts',
            'src/e.test.ts',
        ])
    })

    it('names nothing for a passing run', () => {
        expect(failedTestFiles(proc(' ✓ src/b.test.ts (1 test) 1ms\n Tests  1 passed (1)\n'))).toEqual([])
    })
})
