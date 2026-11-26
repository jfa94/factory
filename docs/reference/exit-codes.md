# Exit Codes

The `factory` CLI and the `factory-hook` dispatcher share one small, frozen
exit-code enum (`src/shared/exit-codes.ts`). The thin entry points
(`src/bin/factory.ts`, `src/bin/factory-hook.ts`) are the only places
`process.exitCode` is set. Neither calls `process.exit`: the process exits once
its output has drained, so piped JSON is never cut off.

| Code | Name    | Meaning                                                                                                                         |
| ---- | ------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | `OK`    | Success, including every `next-action` result (execute, wait, park, terminal).                                                  |
| `1`  | `ERROR` | An uncaught error, or a command-specific failure listed below.                                                                  |
| `2`  | `USAGE` | Unknown subcommand, unknown or bad flag, missing required argument, a retired config key passed to `configure --set`, or a run driven from the wrong repository. |

## Command-specific `ERROR` results

| Command                 | Returns `ERROR` when                                                       |
| ----------------------- | -------------------------------------------------------------------------- |
| `factory spec <action>` | The envelope is `unspecifiable` or `spec-defect` (regeneration exhausted). |
| `factory resume`, `factory run cancel` | The repository lock is held by a running check ("run is busy; retry when the current check finishes"); nothing changes. |

## How a subcommand maps to a code

Each subcommand wraps its work: a `UsageError` returns `USAGE`; any other thrown
error propagates and the entry maps it to `ERROR`; a clean run returns `OK`.
A parked or failed run is a normal outcome that the runner reads from the JSON
action; the CLI still exits `OK` for the act of reporting it.

There is no human-escalation exit code. A run that needs a person parks with a
reason and is resumed with `factory resume`.
