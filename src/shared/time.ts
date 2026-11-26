/**
 * ISO-8601 time helpers — frozen seam (WS4's quota windows consume these).
 *
 * Ports the portable parse from `bin/pipeline-lib.sh:parse_iso8601_to_epoch`,
 * but in JS we have a real Date parser so we don't need the gdate/date -j shell
 * fallbacks — `Date.parse` handles ISO-8601 across platforms uniformly.
 *
 * Convention: epoch values are SECONDS (matching the bash code and the quota
 * window math), not milliseconds. `nowIso()` emits a `Z`-suffixed UTC string.
 */

/** Current time as an ISO-8601 UTC string, e.g. `2026-06-04T12:34:56.789Z`. */
export function nowIso(): string {
    return new Date().toISOString()
}

/** Current time as epoch SECONDS (integer). */
export function nowEpoch(): number {
    return Math.floor(Date.now() / 1000)
}
