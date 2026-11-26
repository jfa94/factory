/* eslint-disable security/detect-non-literal-fs-filename -- fs on scaffold-derived paths under the target root */
import {existsSync} from 'node:fs'
import {readFile, unlink} from 'node:fs/promises'
import {relative} from 'node:path'
import {atomicWriteFile} from '../../shared/atomic-write.js'
import {exec} from '../../shared/exec.js'

/** Every file write and delete scaffold performs goes through one of these. */
export interface ScaffoldWriter {
    write(path: string, content: string): Promise<void>
    remove(path: string): Promise<void>
}

/** The real writer: atomic writes (parents created), plain unlink. */
export const diskWriter: ScaffoldWriter = {
    write: (path, content) => atomicWriteFile(path, content),
    remove: (path) => unlink(path),
}

/** `--dry-run`: keeps the last planned content per path (`null` = remove) and writes nothing. */
export class RecordingWriter implements ScaffoldWriter {
    readonly planned = new Map<string, string | null>()

    write(path: string, content: string): Promise<void> {
        this.planned.set(path, content)
        return Promise.resolve()
    }

    remove(path: string): Promise<void> {
        this.planned.set(path, null)
        return Promise.resolve()
    }
}

export type PlannedChange = 'create' | 'update' | 'remove' | 'unchanged'

/** One line per planned path, with a unified diff for each update. */
export async function describePlan(targetRoot: string, writer: RecordingWriter): Promise<string> {
    const lines: string[] = []
    for (const [path, content] of [...writer.planned].sort(([a], [b]) => a.localeCompare(b))) {
        const rel = relative(targetRoot, path)
        const change = await classify(path, content)
        lines.push(`${change} ${rel}`)
        if (change === 'update' && content !== null) {
            const diff = await exec('git', ['diff', '--no-index', '--', path, '-'], {input: content, cwd: targetRoot})
            if (diff.code !== 0 && diff.code !== 1) {
                throw new Error(`scaffold --dry-run: git diff failed for ${rel}: ${diff.stderr.trim()}`)
            }
            lines.push(diff.stdout.trimEnd())
        }
    }
    return lines.join('\n')
}

async function classify(path: string, content: string | null): Promise<PlannedChange> {
    if (!existsSync(path)) {
        return content === null ? 'unchanged' : 'create'
    }
    if (content === null) {
        return 'remove'
    }
    return (await readFile(path, 'utf8')) === content ? 'unchanged' : 'update'
}
