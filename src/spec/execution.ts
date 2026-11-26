import type {SpecTask} from './schema.js'

export function safeRepoPath(path: string): boolean {
    return (
        !path.includes(String.fromCharCode(0)) &&
        !/[\\*?[\]{}:]/.test(path) &&
        path.split('/').every((part) => part !== '' && part !== '.' && part !== '..' && part.toLowerCase() !== '.git')
    )
}

/** Every structural defect of a spec, so one revision can fix them all. */
export class SpecViolations extends Error {
    constructor(readonly violations: readonly string[]) {
        super(violations.join('; '))
        this.name = 'SpecViolations'
    }
}

/** The violations an error carries: each entry of a SpecViolations, else its message. */
export function violationsOf(error: unknown): string[] {
    if (error instanceof SpecViolations) {
        return [...error.violations]
    }
    return [error instanceof Error ? error.message : String(error)]
}

function taskViolations(tasks: readonly SpecTask[], ids: Map<string, SpecTask>): string[] {
    const violations: string[] = []
    const spellings = new Map<string, string>()
    for (const task of tasks) {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(task.task_id) || ids.has(task.task_id)) {
            violations.push(`invalid or duplicate task id: ${task.task_id}`)
        } else {
            ids.set(task.task_id, task)
        }
        if (task.files.some((file) => !safeRepoPath(file))) {
            violations.push(`${task.task_id}: files must be exact, safe repository-relative paths`)
        }
        if (new Set(task.files).size !== task.files.length) {
            violations.push(`${task.task_id}: lists the same file more than once`)
        }
        for (const file of task.files) {
            const seen = spellings.get(file.toLowerCase())
            if (seen === undefined) {
                spellings.set(file.toLowerCase(), file)
            } else if (seen !== file) {
                violations.push(`${task.task_id}: ${file} differs only by case from ${seen}`)
            }
        }
    }
    for (const task of tasks) {
        for (const dependency of new Set(task.depends_on)) {
            if (!ids.has(dependency)) {
                violations.push(`${task.task_id}: unknown dependency: ${dependency}`)
            }
        }
        if (new Set(task.depends_on).size !== task.depends_on.length) {
            violations.push(`${task.task_id}: duplicate dependencies`)
        }
    }
    return violations
}

/** Return a stable topological order, or throw SpecViolations listing every defect. */
export function executionOrder(tasks: readonly SpecTask[]): SpecTask[] {
    const ids = new Map<string, SpecTask>()
    const broken = taskViolations(tasks, ids)
    if (broken.length > 0) {
        throw new SpecViolations(broken)
    }
    const ordered: SpecTask[] = []
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (id: string): void => {
        if (visited.has(id)) {
            return
        }
        if (visiting.has(id)) {
            throw new SpecViolations([`dependency cycle at ${id}`])
        }
        const task = ids.get(id)
        if (task === undefined) {
            throw new SpecViolations([`unknown dependency: ${id}`])
        }
        visiting.add(id)
        for (const dependency of task.depends_on) {
            visit(dependency)
        }
        visiting.delete(id)
        visited.add(id)
        ordered.push(task)
    }
    for (const task of tasks) {
        visit(task.task_id)
    }
    const violations: string[] = []
    const ancestors = new Map<string, Set<string>>()
    const owners = new Map<string, string>()
    for (const task of ordered) {
        const before = new Set(task.depends_on)
        for (const id of task.depends_on) {
            for (const ancestor of ancestors.get(id) ?? []) {
                before.add(ancestor)
            }
        }
        for (const file of task.files) {
            const prior = owners.get(file)
            if (prior !== undefined && !before.has(prior)) {
                violations.push(`${task.task_id}: shared file ${file} requires a dependency on ${prior}`)
            }
            owners.set(file, task.task_id)
        }
        ancestors.set(task.task_id, before)
    }
    const closedSlices = new Set<string>()
    let current: string | undefined
    for (const task of ordered) {
        if (task.slice_id !== current) {
            if (current !== undefined) {
                closedSlices.add(current)
            }
            current = task.slice_id
            if (current !== undefined && closedSlices.has(current)) {
                violations.push(`slice ${current} is interleaved; order dependencies within complete slices`)
            }
        }
    }
    if (violations.length > 0) {
        throw new SpecViolations(violations)
    }
    return ordered
}

/** Changed paths that a spec reviewed at an older base cannot ignore: its task files or the gate contract. */
export function driftConflicts(taskFiles: readonly string[], changed: readonly string[]): string[] {
    return changed.filter(
        (path) =>
            path === '.factory/gates.json' || taskFiles.some((file) => path === file || path.startsWith(`${file}/`))
    )
}
