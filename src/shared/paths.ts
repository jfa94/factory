/**
 * Path string helpers — pure, no IO.
 *
 * The tilde form keeps the data-dir permission rules `target-settings.ts` writes
 * free of `$HOME`/username and portable across machines.
 */

/**
 * The `~`-shortened form of an absolute path under `$HOME` (else unchanged).
 *
 * Matches on a path-COMPONENT boundary, not a raw string prefix: with `home`
 * `/Users/jo`, `/Users/jo/x` → `~/x` and `/Users/jo` → `~`, but `/Users/job/x`
 * (a sibling that merely shares the string) stays absolute. Empty `home` is a
 * no-op so an unresolved `$HOME` never collapses every path to a bare `~`.
 */
export function tildeShorten(absPath: string, home: string): string {
    if (home.length === 0) {
        return absPath
    }
    if (absPath === home) {
        return '~'
    }
    // Tolerate a trailing slash on `home` (homedir() omits it, but be defensive)
    // so the boundary check is "home + separator", never a bare substring match.
    const base = home.endsWith('/') ? home.slice(0, -1) : home
    if (absPath.startsWith(base + '/')) {
        return '~' + absPath.slice(base.length)
    }
    return absPath
}
