# The Plugin Data Dir and the Foreign `CLAUDE_PLUGIN_DATA` Leak

All run/spec state lives OUTSIDE the target repo, under factory's canonical
plugin data dir (`~/.claude/plugins/data/factory-<marketplace-id>`); the
[configuration reference](../reference/configuration.md#data-dir-claude_plugin_data) documents the
resolution rules and the redirect notice. This page explains **why** the redirect
exists and why the notice is benign.

A **successful** redirect logs at **DEBUG** (Fix 8) — it is self-correcting, so it
stays out of normal output; only a real fault inside the expected data dir (an
unparseable `marketplace.json`) still logs at WARN.

## Root cause (why it happens, why it's benign)

The leak is external to factory: Claude Code does not scope
`CLAUDE_PLUGIN_DATA` per-plugin in the **shared process env**, so a sibling
plugin that exports it (e.g. `codex`) leaves its value visible to every
`factory` subprocess. Factory's defense is two-layer and complete on its own
side:

1. **Primary pin — `FACTORY_DATA_DIR`.** When set, it wins over
   `CLAUDE_PLUGIN_DATA`, so the dir is correct from process start and no
   redirect fires. Engine envelopes still carry literal paths rather than
   relying on either variable.

    `FACTORY_DATA_DIR` exists because `CLAUDE_PLUGIN_DATA` is not the same in
    every process of one session, and the statusline is not a plugin process at
    all. `factory scaffold` writes `FACTORY_DATA_DIR` into the repository's
    gitignored `.claude/settings.local.json` `env`, next to the statusline it
    wires. It is a factory-only name that nothing else rewrites, and
    `resolveDataDir()` checks it before `CLAUDE_PLUGIN_DATA`, so the statusline
    writes the usage cache where quota pacing reads it.

    Under `--plugin-dir`, Claude Code names the plugin's data directory
    `factory-inline`. Factory treats that id like any foreign one and
    canonicalizes it to `factory-<marketplace-id>`, so a `--plugin-dir` session
    and an installed plugin share one data directory. Data already written under
    an old `factory-inline` directory is not moved.

2. **Backstop — the `CLAUDE_PLUGIN_ROOT` self-correct.** When a session was
   has no `FACTORY_DATA_DIR` pin (a foreign value leaked in),
   `resolveDataDir()` re-derives the canonical dir from `CLAUDE_PLUGIN_ROOT`
   (the per-plugin anchor Claude Code injects reliably) and the DEBUG notice is
   simply **evidence the backstop fired** — not a factory misconfiguration.

## Why the notice repeats across commands

The once-per-process dedup cannot span processes, and every `factory` CLI call
is a fresh process, so each command re-derives and re-notifies once (at DEBUG). It
is cosmetic; correctness (state always under factory's own dir) is already
guaranteed by the two layers above. The only way to silence it permanently is
to stop the foreign export — i.e. set `CLAUDE_PLUGIN_DATA` to factory's
canonical dir in your shell profile, or set `FACTORY_DATA_DIR`.
