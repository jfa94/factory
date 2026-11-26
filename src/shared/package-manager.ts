import {existsSync} from 'node:fs'
import {join} from 'node:path'

/** Lockfile-detect the package manager: a `pnpm-lock.yaml` means pnpm, anything else npm. */
export function detectPackageManager(root: string): 'pnpm' | 'npm' {
    // The root is a repository checkout the caller already trusts.
    // eslint-disable-next-line security/detect-non-literal-fs-filename
    return existsSync(join(root, 'pnpm-lock.yaml')) ? 'pnpm' : 'npm'
}
