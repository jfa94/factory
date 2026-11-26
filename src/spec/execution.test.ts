import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import {driftConflicts, executionOrder, safeRepoPath, SpecViolations} from './execution.js'
import type {SpecTask} from './schema.js'

const task = (task_id: string, depends_on: string[] = [], slice_id = task_id): SpecTask => ({
    task_id,
    depends_on,
    slice_id,
    title: task_id,
    description: 'Deliver tested behavior',
    files: ['src/shared.ts'],
    acceptance_criteria: ['Returns the requested value'],
    tests_to_write: ['Assert returned value'],
    risk_tier: 'low',
    risk_rationale: 'Local behavior',
})

describe('executable spec ordering', () => {
    it('orders shared-file work by transitive dependencies', () => {
        expect(executionOrder([task('c', ['b']), task('a'), task('b', ['a'])]).map((t) => t.task_id)).toEqual([
            'a',
            'b',
            'c',
        ])
    })
    it.each([
        [[task('a'), task('a')], 'duplicate task id'],
        [[task('a', ['missing'])], 'unknown dependency'],
        [[task('a', ['b']), task('b', ['a'])], 'dependency cycle'],
        [[task('a'), task('b')], 'requires a dependency'],
        [[task('a'), task('b', ['a', 'a'])], 'duplicate dependencies'],
        [[task('a', [], 'first'), task('b', ['a'], 'second'), task('c', ['b'], 'first')], 'interleaved'],
    ] as const)('rejects invalid execution graphs %#', (tasks, message) => {
        expect(() => executionOrder(tasks)).toThrow(message)
    })
    it.each([
        '../outside.ts',
        '.git/config',
        'src/.GIT/hooks/pre-commit',
        '/absolute.ts',
        'src/*.ts',
        'src/../a.ts',
        'src\\a.ts',
        'src/a\u0000.ts',
    ])('rejects unsafe path %s', (path) => {
        expect(safeRepoPath(path)).toBe(false)
        expect(() => executionOrder([{...task('a'), files: [path]}])).toThrow('safe repository-relative')
    })
    it('accepts .github and other names that only start with .git', () => {
        expect(safeRepoPath('.github/workflows/ci.yml')).toBe(true)
        expect(safeRepoPath('src/.gitkeep')).toBe(true)
    })
    it('reports every per-task violation at once', () => {
        const violations = (): readonly string[] => {
            try {
                executionOrder([
                    {...task('a', ['missing']), files: ['src/a.ts', 'src/a.ts']},
                    {...task('b', ['a', 'a']), files: ['src/A.ts']},
                    {...task('c'), files: ['.git/config']},
                ])
            } catch (error) {
                if (error instanceof SpecViolations) {
                    return error.violations
                }
                throw error
            }
            throw new Error('expected violations')
        }
        expect(violations()).toEqual([
            'a: lists the same file more than once',
            'b: src/A.ts differs only by case from src/a.ts',
            'c: files must be exact, safe repository-relative paths',
            'a: unknown dependency: missing',
            'b: duplicate dependencies',
        ])
    })
    it('reports every shared-file and slice violation of a sorted graph at once', () => {
        const tasks = [
            {...task('a', [], 'first'), files: ['x.ts']},
            {...task('b', ['a'], 'second'), files: ['y.ts']},
            {...task('c', ['b'], 'first'), files: ['z.ts']},
            {...task('d', [], 'd'), files: ['y.ts']},
        ]
        expect(() => executionOrder(tasks)).toThrow(
            'd: shared file y.ts requires a dependency on b; slice first is interleaved'
        )
    })
    it('orders any valid graph with every task once and dependencies first', () => {
        const graph = fc.array(fc.array(fc.nat(), {maxLength: 4}), {minLength: 1, maxLength: 12}).map((rows) =>
            rows.map((deps, index) => ({
                ...task(`t${index}`),
                files: [`src/t${index}.ts`],
                depends_on: [...new Set(deps.filter((d) => d < index).map((d) => `t${d}`))],
            }))
        )
        fc.assert(
            fc.property(graph, (tasks) => {
                const order = executionOrder([...tasks].reverse()).map((t) => t.task_id)
                expect([...order].sort()).toEqual(tasks.map((t) => t.task_id).sort())
                for (const t of tasks) {
                    for (const d of t.depends_on) {
                        expect(order.indexOf(d)).toBeLessThan(order.indexOf(t.task_id))
                    }
                }
            })
        )
    })
})

describe('driftConflicts', () => {
    it('is exactly the changed paths equal to, or under, a task file, plus the gate contract', () => {
        const segment = fc.constantFrom('src', 'a', 'b.ts', 'lib', '.factory', 'gates.json', 'x')
        const path = fc.array(segment, {minLength: 1, maxLength: 3}).map((parts) => parts.join('/'))
        fc.assert(
            fc.property(fc.array(path, {maxLength: 4}), fc.array(path, {maxLength: 6}), (files, changed) => {
                const expected = changed.filter(
                    (c) =>
                        c === '.factory/gates.json' ||
                        files.some((f) => c.split('/').slice(0, f.split('/').length).join('/') === f)
                )
                expect(driftConflicts(files, changed)).toEqual(expected)
            })
        )
    })
})
