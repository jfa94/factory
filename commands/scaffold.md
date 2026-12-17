---
description: 'Prepare a repo for the factory pipeline (run once per project)'
argument-hint: '[--repo <owner/name>] [--provision] [--dry-run]'
arguments:
    - name: '--repo'
      description: "Target GitHub repo as <owner>/<name> (defaults to the current repo's origin)"
      required: false
    - name: '--provision'
      description: 'Provision stable strict checks while preserving existing protection policy'
      required: false
    - name: '--dry-run'
      description: 'Print the files scaffold would create, update or remove (with diffs) and the protection result; write nothing'
      required: false
---

# /factory:scaffold

Prepare a project to be run by the factory pipeline. The pipeline **refuses to start**
against an unscaffolded or unprotected repo, so run this before any `/factory:run` in a new
repo. All the work is done by one deterministic CLI call — `factory scaffold` — which copies
the committed CI + gate-config templates, and probes branch protection on the base branch (the
integration base: `git.baseBranch`, else `develop` when origin has it, else origin's
default branch).

## Step 1 — Confirm the checkout

Confirm you are inside a git checkout:

```bash
git rev-parse --show-toplevel        # must succeed; else tell the user to run from a checkout and stop
```

`--repo` is **optional**: `factory scaffold` auto-derives `<owner>/<name>` from the `origin`
remote of the current checkout. Pass `--repo <owner/name>` only to override (an explicit value
that disagrees with the origin remote fails loud). If there is no `origin` remote and the user did
not pass `--repo`, the CLI fails loud telling them to pass it.

`gh` is a **hard dependency** — the CLI shells out to it for the protection probe and (with
`--provision`) the protection write. If `gh` is missing, stop with the install hint
(`brew install gh` / your platform's package) and do not proceed.

## Step 2 — Scaffold

```bash
factory scaffold        # --repo is auto-derived from origin; pass --repo <owner/name> to override
```

This is idempotent. It:

- **renders the contract's `env`** (`.factory/gates.json`) **into the managed
  `quality-gate.yml`** as a job-level `env:` block on the Quality and mutation jobs (and the
  nightly's mutation job), so the committed CI and the factory's local merge gate see
  identical env, install included. Placeholders only, never secrets. An empty `env` renders
  no block;
- **seeds the contract once from retired config**: when the install-wide `quality.gateEnv`,
  `quality.setupCommand`, `quality.securityCommand`, `quality.mutationScoreTarget` or
  `git.qualityGateExtraBranches` is still set and the contract lacks the matching key, the
  value is copied in and reported (commit the contract, then `factory configure --unset` the key);
- copies `.github/workflows/quality-gate.yml` (the CI net), and — when the target is a Node
  package — `.stryker.config.json` + `.dependency-cruiser.cjs` (gate configs), and a
  TypeScript-aware `eslint.config.mjs` only when `typescript-eslint` is declared (otherwise
  lint stays uncontracted with a reason naming `eslint` and `typescript-eslint`);
- **refreshes outdated managed files**: managed CI-net files are overwritten on drift from the
  shipped template while their bytes match the hash in `.factory/scaffold.lock`. Seed gate
  configs are **write-once**: written when absent, never touched afterwards (delete one and
  re-scaffold to adopt the latest baseline). Refreshes land in `files_updated`;
- **refuses unsupported package managers** before writing: a root `yarn.lock`, `bun.lockb` or
  `bun.lock` without a pnpm or npm lockfile, and a `pnpm-lock.yaml` whose `package.json` has no
  `packageManager: "pnpm@…"` field (`corepack use pnpm@<version>` adds it);
- guarantees the `.gitignore` entries that keep factory state un-committed;
- emits (or non-destructively MERGES into) the target repo's gitignored `.claude/settings.local.json` (the factory
  permission allow-list: the `factory` CLI, git/gh, the repo's package manager, the agent tools,
  the data dir) so an interactive `/factory:run` in this repo runs without a permission prompt
  per call. Factory allow rules an older scaffold put in the committed file are left alone; you
  can delete them by hand, scaffold no longer re-adds them. The local file also gets the Factory
  `statusLine` (this plugin's `bin/factory statusline` by absolute path, which feeds quota pacing),
  `env.FACTORY_DATA_DIR`, and `env.FACTORY_ORIGINAL_STATUSLINE` when you have a statusline of your
  own (local file first, then the committed file, then `~/.claude/settings.json`), so yours keeps
  showing. Re-run scaffold after a plugin update: the absolute path changes. Re-running is safe:
  other keys are preserved and entries are never duplicated;
- probes branch protection on the base branch **before writing anything** and **refuses
  loudly if it is insufficient** (without `--provision`, a refusal leaves the tree untouched).
  Classic protection and branch rulesets both count; their required checks are combined. When
  administrators can bypass the required checks, scaffold (and every run start) warns.
  (The base branch is a precondition — scaffold does not create it. The feature branch
  is created when the new run first advances.)

`factory scaffold --dry-run` prints `create`, `update`, `remove` or `unchanged` for each file a
real run would touch, a diff for each update, and whether protection is sufficient, would be
provisioned, or would refuse. It writes nothing and never provisions.

Protection is stable and strict in v2: all `git.developRequiredStatusChecks` and
repository-required extras remain required throughout the run lifecycle. Existing
sufficient policy is untouched. Provisioning strengthens only status checks on an
already-protected branch, retaining check app bindings and unrelated policy.

Print the emitted `ScaffoldReport` JSON: `files_created`, `files_present`, `files_updated`,
`files_removed`, and `protection`. `files_removed` lists managed files scaffold deleted this
run: a stale `.github/workflows/mutation-nightly.yml` (mutation uncontracted in the gate
contract) is removed only while its bytes provably match the scaffold lock's recorded hash —
a customized/unknown stale nightly is a `files_conflict` refusal that `--force-managed` does
NOT override (force overwrites toward the template; it never authorizes deleting unproven
content). A retired `.github/scripts/shard-mutation-scope.node-test.mjs` is removed the same
way while pristine; an edited copy is left in place, untracked, with a warning.

## Step 3 — Handle a protection refusal

If scaffold refuses because the base branch is unprotected, the run cannot start safely
(the feature PR must not merge red, Δ A/L). Offer the user
two options:

- **Provision it** (enables strict protection on the base branch): re-run with `--provision`.

    ```bash
    factory scaffold --provision        # --repo auto-derived from origin
    ```

- **Protect it manually** in the repo settings (all required status
  checks and strict "require branches to be up to date"), then
  re-run `factory scaffold`.

Do not proceed against an unprotected repo.

The retired `developProtection` setting is ignored and selects no relaxed profile. No scaffold or run transition downgrades existing protection.

## Step 4 — Summary

Report:

- Files created by scaffold vs. already present, plus any outdated files auto-refreshed
  (`files_updated`) and any stale managed files removed (`files_removed`). Remind the user
  to COMMIT `.factory/scaffold.lock` alongside the managed files.
- Protection on the base branch: enabled / strict-up-to-date / required checks / whether just
  provisioned. The healthy at-rest shape remains strict with all required checks.

Then remind the user:

- Run `/factory:configure` to inspect or change any setting.
- Run `/factory:run --gh <N>` (or `--linear <ID>`) to kick off a pipeline (`--repo` auto-derived from origin).

> The bash-era extras (progress files, `init.sh`, TruffleHog prompt, the `safety.*`
> write-blocklist) are gone: run/spec state lives outside the repo under the data dir, and
> the trusted-compute-base write-deny is now **hardcoded** in the hooks (not config-sourced).
