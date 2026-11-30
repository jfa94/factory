# Quota Pacing

An unattended run lasts hours. Left unchecked, it would spend a whole usage budget
early and leave nothing for the rest of the window. The factory throttles itself
with a **two-window pacer** (`src/quota/pacer.ts`). When the pacer says stop, the
engine waits; it never fails a run for quota, and parks one only when usage cannot
be read at all.

## Two windows, two curves

Claude usage is metered over a rolling 5-hour window and a rolling 7-day window.
The pacer compares each against a _rising curve_, so utilization may climb as the
window ages: early budget is spent cautiously and late budget freely.

- **5h curve** (`quota.hourlyThresholds`, default `[20, 40, 60, 80, 90]`): the cap
  (%) for each window-hour.
- **7d curve** (`quota.dailyThresholds`, default `[20, 40, 60, 80, 95, 95, 95]`):
  the cap for each window-day. It ramps to 95% by day 5, then plateaus, leaving a
  5% end-of-window reserve.

The window position comes from each window's reset time, not the wall clock. A
reading is over curve when utilization is strictly greater than the cap for the
current position.

The pacer returns `proceed`, `pause-5h`, `suspend-7d` (the 7-day window dominates
when both are over) or `unavailable-halt`.

## Waiting until the curve can change

A cap only changes when the window crosses into its next hour (5h) or day (7d).
Polling sooner cannot produce a different answer, so the engine
(`LocalFeatureRuntime.quota`, `src/feature/runtime.ts`) waits until that boundary:

| Decision           | Wait                                                      |
| ------------------ | --------------------------------------------------------- |
| `pause-5h`         | Seconds to the next window-hour, clamped to 60–3600.      |
| `suspend-7d`       | Seconds to the next window-day, clamped to 60–3600.       |
| `unavailable-halt` | Transient back-off: 60, 120, 240, 480 seconds, then park. |

For a pause or suspension the run is persisted as `waiting` with stop reason
`quota`, and `next-action` returns `wait` with that delay. The runner calls again when it expires. The 3600
second ceiling means a long 7-day wait is re-evaluated at least hourly, so a usage
change (for example a manual reset) is noticed without operator action.

## Delivery is not quota-gated

The quota check runs lazily inside `advance()` (`src/feature/engine.ts`): at most
once per call, and only when the run's stage is not `deliver`. Delivery pushes,
opens the PR and observes CI and the merge, but dispatches no agent and spends no
tokens, so it continues under quota pressure. Once delivery routes work back out
of `deliver` (for example a CI-failure repair), the next step checks quota before
any agent is dispatched. Before this, a run that had already passed final
acceptance could sit waiting on quota with nothing left that needed it.

An earlier design suspended a run on a 7-day breach and required a human
relaunch. Waiting in place removes that stall: the run continues on its own once
the curve allows it, and an explicit stop remains the only way to park a run
without a failure.

## Quota never produces a quality outcome

The decision type can describe proceeding, waiting or halting, but has no way to
express a failed task. Quality outcomes belong to the gates and review. Quota
waits spend no repair pass.

## Fail closed: absence is never permission

Usage is read from the statusline cache (`<dataDir>/usage-cache.json`, written by
`factory statusline`; `src/quota/usage-source.ts`). Each window in the cache
carries its own `captured_at`; a statusline tick that reports only one window
updates that window and keeps the other as last seen. A cache written before
per-window times uses its top-level `captured_at` for both.

The 7-day window is required. A missing file, malformed JSON, a missing or
malformed 7-day window, a 7-day reading older than 3600 seconds, or a 7-day window
that already reset is an `unavailable` reading.

The 5-hour window is optional: Claude Code omits it when the window is idle. An
absent, stale (older than 3600 seconds) or already-reset 5-hour window reads as a
fresh one, 0% used. A 5-hour window that is present and fresh but malformed is
still `unavailable`.

The pacer turns an `unavailable` reading into `unavailable-halt`. The runtime
raises it as a transient failure whose message names the remedy, so the engine
backs off 60, 120, 240 and 480 seconds and parks the run as `environment` on the
fifth consecutive unavailable reading (about 15 minutes). An observability gap is
never read as "under curve".

The cache is only written while a statusline is running. `factory scaffold`
wires `factory statusline` into the repository's gitignored
`.claude/settings.local.json` (chaining any statusline you already had) and pins
`FACTORY_DATA_DIR` there, so the cache lands in the data directory the engine
reads. The command uses the plugin's absolute path, which a plugin update moves.
Every `/factory:run` runs `factory scaffold` first, which rewrites the path. A run
resumed after a plugin update still points at the old path, so readings go
unavailable; run `factory scaffold` by hand, as the unavailable-quota park says.

## `--ignore-quota`

`run create --ignore-quota` and `debug create --ignore-quota` persist
`ignore_quota: true`; the engine then skips the pacer for that run. `resume
--ignore-quota` turns it on for an existing run, with an audit row; it is how a run
parked on unavailable readings continues without a statusline. `spec resolve
--ignore-quota` does the same for spec generation. It trades runaway protection
for forward progress, so use it deliberately.

## See also

- [Configuration](../reference/configuration.md#quota): the curves.
- [State model](../reference/state-model.md#statuses-and-stop-reasons): `waiting`,
  the `quota` stop reason and `environment` parks.
