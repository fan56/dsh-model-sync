[简体中文](./README.zh-CN.md) | English

# dsh-model-sync

[![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-model-sync)](https://www.npmjs.com/package/@aiwayds/dsh-model-sync) · [GitHub](https://github.com/fan56/dsh-model-sync)

A dsh (DeepSeek Harness) Cordis plugin that keeps the model catalog of your `llm-pi-ai` provider routes in step with the pi.dev gateway's model listing — written through the official settings seam (`settings.mutate`), with zero patches to dsh internals.

**Requires dsh >= 0.2.0-rc.2** — this plugin targets the dsh RC/stable line only (CI and releases resolve the newest of the `latest`/`next` dist-tags at runtime). **The alpha line is no longer supported.** On dsh 0.1.7+ the settings document is the profile patch (settings.yaml is imported once and renamed); the plugin only ever writes through the official API, so it works unchanged on either shape.

https://github.com/user-attachments/assets/c3f9c8b1-ea5e-470c-b8a8-60a81fc5c20a

*A live recording of a dsh session running `/model-sync` (MP4, 1.5× speed) — drop reasons, per-route sync statuses and the change report in action. More demos in the [Demos issue](https://github.com/fan56/dsh-model-sync/issues/1).*

## Why

Model lists drift: providers ship new models, retire old ones, and adjust capabilities (`contextWindow`, `input` modalities, `thinkingFormat`, reasoning efforts). Keeping them in sync by hand is error-prone busywork. dsh-model-sync does it for you:

- **Add-only, change-only writes.** New models from pi.dev are merged in, existing ones updated, and unchanged routes are left completely untouched — the writer compares against the raw user segment and skips a route when nothing changed (`writer.ts`, `profilesEqual`, `reason: 'no-change'`).
- **No hand-maintained model lists.** The pi.dev remote catalog is the source of truth for the managed routes; your settings (the `llm-pi-ai` provider profile) simply reflect it.
- **Scheduled refresh.** An auto round runs shortly after startup and then on a configurable interval, so the catalog stays current without any interaction.

## Features

- **pi.dev gateway sync.** Fetches each managed route's model list from `https://pi.dev/api/models/providers/<route>` with ETag/304 revalidation and a persistent per-provider cache under `~/.dsh/models-store.json` (`remote-catalog.ts`). Transient failures and aborts keep the last-good cache; a 404/501 treats the route as absent for the round.
- **Default routes.** When `managedRoutes` is empty, these pi.dev routes are synced: `opencode-go`, `zai-coding-cn`, `minimax-cn`, `xiaomi-token-plan-cn` (`DEFAULT_ROUTES` in `src/index.ts`).
- **Two write modes** (`writeMode`):
  - `settings` (default) — the zero-patch pipeline: fetch → translate → `settings.mutate`. Self-contained; never touches the settings document directly, only via the official settings API.
  - `overlay` (legacy, **deprecated**) — delegates to the patched `dsh-llm-pi-ai` adapter's `piAiCatalog.refresh()` and merges pi.dev entries in memory (requires the optional patch). dsh 0.2.1 removed the `piAiCatalog` seam outright (pi-ai 1.3.0 ModelsStore rework), so every overlay round now degrades to a notice — use the `settings` mode.
- **Scheduled refresh.** `intervalMinutes` auto rounds (default 240 / 4h) plus a `startupDelaySeconds` initial delay (default 5); each round logs the same report a manual refresh produces. `0` disarms the interval (startup-only). The interval re-arms live when the config changes (`src/index.ts`).
- **Change reporting / diff.** Every round reports added/removed model ids (`diffModelIds`), and in `settings` mode added/removed/changed entries against the current raw settings (`diffEntries`, `diff.ts`). Dropped and degraded entries are reported with their reasons.
- **`modelSync` service.** Exposes a `modelSync` service (`syncNow()`) that a UI can call to force one refresh round and read the report.
- **`/model-sync` command.** The plugin registers a `/model-sync` slash command itself through the shared dsh command registry (`@deepseek-ai/dsh-commands`), so every interactive UI lists it automatically — no UI-side wiring. Running it forces one sync round on the spot and prints the same report the scheduled rounds log; the sync scope is decided by `managedRoutes` (arguments are ignored). The registry is an optional peer: hosts without a command registry still get the scheduled rounds and the `modelSync` service. Its subcommands are `go`/`status` (one full opencode-go round), `adopt go` (the same round with adoption), `migrate plan|apply|rollback|status` (the only writer gated by the explicit token triple; `plan` is read-only, `apply` requires a plan hash, a 6-digit confirm code and `--ack-managed`), and `migrate-go` (one-shot full migration: plan + file backups + one in-command confirmation + apply, per profile — see below). `eject` is retired — `migrate rollback` is the only rollback entry.
- **opencode-go sync (opt-in).** With `opencode.go.enabled: true`, three routes — `opencode-go` (chat-completions), `opencode-go-msg` (messages), `opencode-go-resp` (responses) — sync from the official public `/v1/models` listing instead of pi.dev. It is off by default, so existing handwritten opencode-go lists are frozen until you opt in. These go routes are separate from the default pi.dev `managedRoutes` above.
- **`/opencode-status` read-only diagnostic.** Compares the official opencode-go `/v1/models` listing with the current profile's routes (no writes, no settings mutation).
- **Translation rules.** pi.dev entries are translated into settings-writable model profiles (`translate.ts`): base-matching vs base-less classification, `reasoningEfforts` derivation (S2 gate), `compat` gating to `openai-completions` (S5 gate), `maxTokens` handling, and drop logic for mixed-protocol routes. Capacity values get a sanity gate: a `contextWindow` that is not a positive integer, or a `maxTokens` that is not a positive integer strictly below the context window (listings sometimes echo the context window into `maxTokens`), is skipped with a degrade warning instead of written.
- **Your overrides are durable.** `modelOverrides` is your own per-model channel (think levels, narrowed context windows). dsh refuses a models list beside non-empty overrides, so the sync folds your fields into the written models, clears the key in the same write, and re-applies the values from its store (`~/.dsh/models-store.json`) on every round — they keep winning over the synced values for as long as the route is managed.
- **Safe-by-default options:**
  - `keepBuiltinOnly: true` — keep built-in catalog models that are not (yet) on pi.dev, so adopting the sync doesn't delete models you already use.
  - `dropUnserviceable: true` — drop unserviceable entries and continue; set to `false` to abort the whole route instead of writing a partial list.
  - `forceMaxReasoningEffort` — force models with a non-empty `thinkingFormat` to max reasoning effort (ensures `reasoningEfforts` contains `max` and forces `compat.supportsReasoningEffort = true` on `openai-completions`).
- **First-party listings, unioned in (`providerNativeFetch`, default on).** pi.dev lags the providers, so every mapped route also fetches the provider's own OpenAI-shaped `GET /models` listing and unions it in: DeepSeek, Moonshot/Kimi (`moonshotai`, `moonshotai-cn`, `kimi-coding`), Zhipu (`zai`, `zai-coding-cn`), and Xiaomi MiMo (`xiaomi`, `xiaomi-token-plan-cn/ams/sgp`; `api-key` header auth). The merge is additions-only — ids pi.dev already carries keep pi.dev's metadata, listing-only ids enter as minimal entries. Unknown capacities are simply not written (`contextWindow` only when the listing states one, e.g. Moonshot's `context_length`; `maxTokens` never), so the route's `defaultContextWindow` / `defaultMaxTokens` apply. A failed listing fetch degrades to the pi.dev result and never loses models; `providerNativeFetch: false` restores the pi.dev-only behavior.
- **Conflict-safe writes.** Writes carry the settings revision and retry once on `SETTINGS_CONFLICT` (`writer.ts`).

## Install

Requires Node ≥ 22.19 and a dsh profile. Install as a dsh plugin:

```bash
npm i @aiwayds/dsh-model-sync
dsh plugin add @aiwayds/dsh-model-sync
```

The package ships `cordis.patch.yml` (wired as `dsh.bundle.patch`), which mounts the plugin into the profile's assembly tree under the stable plugin id `dsh-model-sync` — on dsh 0.1.7+ that entry id doubles as the settings namespace for the plugin's `Config` schema.

This plugin ships standalone — install it explicitly with `dsh plugin add @aiwayds/dsh-model-sync` when you want it.

## Uninstall

```bash
dsh plugin remove @aiwayds/dsh-model-sync
```

The host auto-cleans: the bundles entry is spliced out of the profile and the plugin's patch layer drops with the package, so the sync rounds and the `/model-sync` command simply stop. Three things intentionally stay on disk:

1. **`~/.dsh/models-store.json` — back this file up before purging it.** It holds the catalog cache *plus* your `modelOverrides`: under the store-first invariant the plugin folds overrides into the written models and unsets the settings key, so for a managed route the store can be the **only** copy of your override values. Deleting the file deletes them.
2. **Synced model lists in the settings document.** The plugin wrote them into the host-owned `llm-pi-ai` namespace (`providers.<route>.models`) through the official settings seam (`~/.dsh/settings.yaml` up to dsh 0.1.6, the profile patch on 0.1.7+). They persist after removal and remain valid host config — dsh consumes them exactly as if you had written them by hand. Remove those entries by hand if you don't want them.
3. **A stale staging file, rarely.** The store's writes go through a temp-file + rename; if a process died mid-write a `~/.dsh/models-store.json.<pid>.tmp` file can remain. It is safe to delete.

## Usage

Configure the plugin under the `dsh-model-sync` settings entry — on dsh 0.1.7+ the entry id (the same stable id the bundle patch always mounted) is the settings namespace; edit it in the settings UI or your profile patch. Every key is optional, and every key is a volatile field, so edits apply without restarting the plugin. Upgrading from a pre-0.1.7 install: a legacy top-level `model-sync:` section in the old `settings.yaml` is imported once into the new entry automatically at the next plugin boot (the audit record lands in `~/.dsh/storages/dsh-model-sync/legacy-import.json`):

| Key | Default | Description |
|---|---|---|
| `writeMode` | `'settings'` | Zero-patch pipeline; `'overlay'` (deprecated since dsh 0.2.1) for the legacy patched-adapter mode |
| `intervalMinutes` | `240 (4h)` | Auto-refresh interval in minutes; `0` = startup-only |
| `startupDelaySeconds` | `5` | Delay before the first auto refresh, so the llm adapter is ready |
| `refreshTimeoutMs` | `120000` | Abort budget for one refresh round's network request (min `1000`) |
| `managedRoutes` | `[]` | Routes to sync; empty = the default pi.dev routes |
| `keepBuiltinOnly` | `true` | Keep built-in-only models not present on pi.dev (smooth migration) |
| `dropUnserviceable` | `true` | Drop unserviceable entries; `false` aborts the route instead |
| `syncNotify` | `false` | Notify on changes (logger + `/model-sync` report) |
| `forceMaxReasoningEffort` | `false` | Force max reasoning effort on models with a non-empty `thinkingFormat` |
| `providerNativeFetch` | `true` | Union each mapped provider's first-party `/models` listing into the pi.dev result (additions only) |
| `keepDeprecatedBuiltin` | `false` | Opt back into emitting builtin ids the official default model list dropped (dsh 0.1.7 removed `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp`; dsh 0.2.0 removed `omen-alpha` on opencode-go and `glm-4.7` / `glm-5-turbo` / `glm-5.1` / `glm-5.2` / `glm-5.2-highspeed` / `glm-5v-turbo` on zai-coding-cn; the snapshot keeps the data but no longer syncs them by default) |
| `opencode.go.enabled` | `false` | Opt in to official-listing sync for the three `opencode-go*` routes; default off keeps existing handwritten opencode-go lists frozen (need sync → set `true` explicitly) |

Example (settings section `dsh-model-sync`; a legacy `settings.yaml` `model-sync:` section is not auto-imported by the dsh 0.1.7 host itself — the plugin recovers it once at boot, see above):

```yaml
dsh-model-sync:
  writeMode: settings
  intervalMinutes: 30
  managedRoutes:
    - opencode-go
    - zai-coding-cn
```

The plugin writes to the `llm-pi-ai` namespace (`providers.<route>.models`) — the same document the adapter consumes — and only for the routes it manages. During migration, `keepBuiltinOnly` preserves models that exist in your installed built-in catalog but aren't on pi.dev yet.

### Capacity values are upper limits, not your runtime settings

Synced `contextWindow` / `maxTokens` describe what the **model** accepts at most, as advertised by the gateway listing — not what your deployment is configured for. dsh resolves the settings-written value over the installed catalog, and a written `maxTokens` becomes the request-level default. Pointing a route at a local or proxied endpoint that serves a smaller context (vLLM / Ollama and friends) while carrying catalog-sized capacities is a known recipe for the "output token limit reached" family of failures.

If you need a model to run under a smaller budget, set it in `modelOverrides` under the same route — the sync folds the fields into the synced list and re-applies them from its store every round:

```yaml
providers:
  zai-coding-cn:
    modelOverrides:
      glm-5.3:
        contextWindow: 32768
```

Note that listing data itself can be noisy: values are sanity-gated (positive integers; `maxTokens` strictly below `contextWindow`), and stripped values show up in the sync report as `DEGRADED` lines with reasons.

### Manual refresh: `/model-sync` and `/opencode-status`

Type `/model-sync` in any interactive UI to force one sync round on the spot. The plugin registers the command in the shared command registry (`@deepseek-ai/dsh-commands`), and UIs discover it automatically. It returns the same report the scheduled rounds log. The sync scope is decided by `managedRoutes`; extra arguments to a bare `/model-sync` are ignored. Hosts without a command registry degrade gracefully — the scheduled rounds and the `modelSync` service keep working.

opencode-go adds subcommands: `/model-sync go` (or `status`) runs one full go round, `/model-sync adopt go` runs it with adoption, and `/model-sync migrate plan|apply|rollback|status` is the only writer gated by the explicit token triple — `plan` is read-only and `apply` requires a plan hash, a 6-digit confirm code and `--ack-managed`. `eject` is retired; use `migrate rollback` to revert. `/opencode-status` is a separate read-only diagnostic that compares the official listing with the current profile's routes; it never writes settings or credentials. Desktop/web GUI clients forward free-form arguments only to a command that declares an `input` descriptor — `/model-sync` declares one in this version, so the subcommands above work there too (the hint is discoverability only; parsing stays in the handler).

### One-shot migration: `/model-sync migrate-go`

`/model-sync migrate-go` runs the full migration pipeline in one command, for the current profile by default or `--all-profiles` (every profile whose patch still carries a legacy opencode-go stub — a models-only section without `api`/`baseURL`):

```bash
/model-sync migrate-go [--all-profiles] [--adopt] [--prune-user-extra] [--rewrite-refs=default-model|config]
```

Fixed pipeline: plan (the same read-only builder `migrate plan` prints) → file backups BEFORE any write (`cordis.patch.yml.bak.<YYYYMMDD-HHMMSS>` per target profile plus one `models-store.json.bak.<same-stamp>`; 3 newest kept per category; created under an exclusive O_EXCL claim with an atomic tmp+rename write) → ONE interactive confirmation (via the host ask-user channel; its question names the legacy stubs, the per-id add/move/delete rows — every id deleted via `--adopt`/`--prune-user-extra` listed individually — the per-profile summary, the plan's managed-after notice quoted verbatim, the slots being created and the backup paths) → apply through the unchanged `migrate apply` consent gate (the hash/code are derived caller-side; there is no `--yes`/`--auto`). Right before apply every file is re-hashed and a file changed since its backup aborts that target (or the run for the shared store) with zero writes — rerun the command. Missing credential → fail-closed before any fetch, write, or backup. A missing or unanswered confirmation channel → fail-closed with the manual `migrate plan`/`apply` path and the computed hashes (config untouched; the already-created backups stay); an aborted invocation or an ambiguous answer (both labels selected) after the ask is treated as cancel — zero writes. Any apply failure stops the batch and restores every file the run changed — but only while its content still matches what this run last wrote there: a file a concurrent process touched is reported as `concurrent modification detected, not restored` with the backup path for manual handling instead of being overwritten (patch restores go through the atomic io the apply used; the models-store restore goes through the same cross-process lock accessor as every other store writer). On success `opencode.go.enabled` flips to `true` in the current profile and the detail log lands at `~/.dsh/storages/dsh-model-sync/migrate-go-<stamp>.log`. Rollback per profile: `/model-sync migrate rollback --plan <planHash>`.

Slots come from the resolved top-level `opencode.go.routes` config — no google slot is created unless the configuration (or an existing section) calls for one, and no other provider is ever touched. Design rationale, alternatives, and revocation path: [ADR 0001 — in-command single confirmation for migrate-go](docs/adr/0001-in-command-single-confirmation-for-migrate-go.md).

## Development

```bash
npm run build   # tsc → lib/
npm run check   # tsc --noEmit typecheck
npm test        # node --test (pretest builds): diff / translate / writer / remote-catalog / serviceability / command
```

Tests use per-route pi.dev fixtures under `test/fixtures/` and temp directories for the models store — they never touch the real `~/.dsh`.

Utility scripts under `scripts/`:

- `generate-builtin-snapshot.mjs` — regenerate `src/builtin-catalog-snapshot.ts` from the installed `@deepseek-ai/dsh-llm-pi-ai` catalog (`--generate` for dev, `--check` for CI). Hand-maintained `deprecated: true` marks (ids the official default model list dropped) are preserved by id across regenerations.
- `verify-no-patch.mjs` — exits non-zero if any installed `dsh-llm-pi-ai` still carries the overlay patch signatures (`withRemoteCatalog` / `piAiCatalog`).
- `backup/backup-patched.mjs` — back up a patched `dsh-llm-pi-ai/lib/index.js` to `backups/`.
- `backup/restore-official.mjs` — restore the official unpatched `dsh-llm-pi-ai/lib/index.js` from npm, validated against the patch (`--dry-run` supported).

The repo also carries the reference patches that document the legacy overlay behavior: `docs-dsh-llm-pi-ai.patch` (pi.dev remote-catalog overlay for `dsh-llm-pi-ai`) and `docs-dsh-llm-pi-ai-compat.patch` (`supportsDeveloperRole` compat passthrough).

## License

Apache-2.0.
