# Configuration and reference

Technical reference for dsh-model-sync: every config key, environment variable, command, the sync pipeline, overrides, uninstall behavior and development notes. Facts match the remote `main` branch (verified 2026-12-22).

## How to configure

Configure the plugin under the `dsh-model-sync` settings entry — on dsh 0.1.7+ the entry id (the same stable id the bundle patch always mounted) is the settings namespace; edit it in the settings UI or your profile patch. Every key is optional, and every key is a volatile field, so edits apply without restarting the plugin.

Upgrading from a pre-0.1.7 install: a legacy top-level `model-sync:` section in the old `settings.yaml` is imported once into the new entry automatically at the next plugin boot (the audit record lands in `~/.dsh/storages/dsh-model-sync/legacy-import.json`).

## Configuration keys

| Key | Default | Description |
|---|---|---|
| `writeMode` | `'settings'` | Zero-patch pipeline; `'overlay'` is the legacy patched-adapter mode, **deprecated** — dsh 0.2.1 removed the `piAiCatalog` seam outright (pi-ai 1.3.0 ModelsStore rework), so every overlay round degrades to a notice |
| `intervalMinutes` | `240` (4 h) | Auto-refresh interval in minutes; `0` = startup-only |
| `startupDelaySeconds` | `5` | Delay before the first auto refresh, so the llm adapter is ready |
| `refreshTimeoutMs` | `120000` | Abort budget for one refresh round's network request (min `1000`) |
| `managedRoutes` | `[]` | Routes to sync; empty = the default pi.dev routes (`opencode-go`, `zai-coding-cn`, `minimax-cn`, `xiaomi-token-plan-cn`) |
| `catalogBaseUrl` | `https://pi.dev` | pi.dev catalog base URL override for offline/e2e injection. Env override wins over this key: `DSH_CATALOG_BASE_URL`; blank env values are treated as unset |
| `keepBuiltinOnly` | `true` | Keep built-in-only models not present on pi.dev (smooth migration) |
| `dropUnserviceable` | `true` | Drop unserviceable entries; `false` aborts the route instead of writing a partial list |
| `providerNativeFetch` | `true` | Union each mapped provider's first-party `/models` listing into the pi.dev result (additions only) |
| `syncNotify` | `false` | Notify on changes (logger + `/model-sync` report) |
| `forceMaxReasoningEffort` | `false` | Force max reasoning effort on models with a non-empty `thinkingFormat` (ensures `reasoningEfforts` contains `max`, and forces `compat.supportsReasoningEffort = true` on `openai-completions`) |
| `keepDeprecatedBuiltin` | `false` | Opt back into emitting builtin ids the official default model list dropped (dsh 0.1.7 removed `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp`; dsh 0.2.0 removed `omen-alpha` on opencode-go and `glm-4.7` / `glm-5-turbo` / `glm-5.1` / `glm-5.2` / `glm-5.2-highspeed` / `glm-5v-turbo` on zai-coding-cn; the snapshot keeps the data but no longer syncs them by default) |
| `officialSync.opencode-go.intervalMinutes` | `60` | Auto-sync interval in minutes after migration (`0` = manual `/model-sync go` only) |
| `officialSync.opencode-go.modelsUrl` | `https://opencode.ai/inference/go/v1/models` | Official OpenCode Go `/v1/models` endpoint |
| `officialSync.opencode-go.sessionHeader` | `'auto'` | `'auto'` probes the host `pi-ai` build and injects a static `x-opencode-session` header only when native injection is missing (native support was added in pi-ai 1.6.0); `'static'` always injects; `'none'` never |
| `officialSync.opencode-go.routes` | `opencode-go-{chat,msg,resp,google}` | Custom Provider route IDs per Protocol Slot |
| `officialSync.zai-coding-cn.intervalMinutes` | `60` | Auto-sync interval in minutes after migration (`0` = manual `/model-sync zai-cn` only) |
| `officialSync.zai-coding-cn.modelsUrl` | `https://open.bigmodel.cn/api/coding/paas/v4/models` | Official BigModel Coding Plan `/models` endpoint |
| `officialSync.zai-coding-cn.routes.chat` | `zai-coding-cn-chat` | Custom Provider route ID for Z.AI Coding CN |
| `officialSync.zai.intervalMinutes` | `60` | Auto-sync interval in minutes after migration (`0` = manual `/model-sync zai` only) |
| `officialSync.zai.modelsUrl` | `https://api.z.ai/api/coding/paas/v4/models` | Official Z.AI International `/models` endpoint |
| `officialSync.zai.routes.chat` | `zai-chat` | Custom Provider route ID for Z.AI |

Environment overrides: `DSH_CATALOG_BASE_URL` (for `catalogBaseUrl`; env wins over the config value). All other keys have no env fallback.

Example (settings section `dsh-model-sync`):

```yaml
dsh-model-sync:
  writeMode: settings
  intervalMinutes: 30
  managedRoutes:
    - opencode-go
    - zai-coding-cn
```

## Commands

The plugin registers its commands through the shared dsh command registry (`@deepseek-ai/dsh-commands`), so every interactive UI lists them automatically — no UI-side wiring.

| Command | What it does |
| --- | --- |
| `/model-sync` | One `pi.dev` sync round for Builtin Providers (automatically skipping providers migrated to Official Sync). In `settings` mode, if any supported provider is still an unmigrated Builtin Provider and you have not previously declined, it first asks Yes/No: **No** is remembered per profile so future bare runs never ask again; **Yes** opens a multi-select checklist and auto-migrates what you tick |
| `/model-sync <provider>` | Manually sync one Official Sync provider from its vendor models API. Providers: `go` / `opencode-go`, `zai-cn` / `zai-coding-cn`, `zai`. Unsupported providers get an explicit unsupported notice |
| `/model-sync migrate [provider] [--all-profiles] [--confirm]` | Detach a Builtin Provider into per-protocol Managed Custom Providers. Omitting `<provider>` opens an interactive multi-select picker (alias `migrate-go` means `migrate go`). Requires an existing `providers.opencode-go` section in the profile; extracts its `apiKeyEnv`, creates backups, asks one confirmation (non-interactive hosts need `--confirm`), removes the Builtin Provider, rewrites `agent-default-model` when it pointed at the removed id, and arms the hourly auto-sync |
| `/model-sync rollback <provider> [--confirm]` | Backs up, confirms, restores the original Builtin Provider and `agent-default-model`, removes the Managed Custom Providers, and disarms Official Sync |
| `/model-sync status [provider]` | Read-only diagnostic: migration state and a live official listing check (defaults to `opencode-go`) |
| `/opencode-status` | Alias of `/model-sync status go` |

Migration backups: `cordis.patch.yml.bak.<stamp>` and `models-store.json.bak.<stamp>` next to the originals, keeping the 3 newest per category, with byte-restore on a mid-apply failure.

The plugin also exposes a `modelSync` service (`syncNow()`, plus `syncOfficial` / `migrate` / `rollback` / `status`) that a UI can call programmatically.

## How a sync round works

1. **Fetch.** Each managed route's model list is fetched from `<catalogBaseUrl>/api/models/providers/<route>` with ETag/304 revalidation, under a persistent per-provider cache in `~/.dsh/models-store.json`. Transient failures and aborts keep the last-good cache; a 404/501 treats the route as absent for the round (`remote-catalog.ts`).
2. **Union first-party listings** (`providerNativeFetch`, default on): DeepSeek, Moonshot/Kimi (`moonshotai`, `moonshotai-cn`, `kimi-coding`), Zhipu (`zai`, `zai-coding-cn`), and Xiaomi MiMo (`xiaomi`, `xiaomi-token-plan-cn/ams/sgp`, `api-key` header auth). The merge is additions-only — ids pi.dev already carries keep pi.dev's metadata; listing-only ids enter as minimal entries. Unknown capacities are simply not written, so the route's `defaultContextWindow` / `defaultMaxTokens` apply. A failed listing fetch degrades to the pi.dev result and never loses models.
3. **Translate** (`translate.ts`): pi.dev entries become settings-writable model profiles — base-matching vs base-less classification, `reasoningEfforts` derivation, `compat` gating to `openai-completions`, and drop logic for mixed-protocol routes. Capacity values get a sanity gate: a `contextWindow` that is not a positive integer, or a `maxTokens` that is not a positive integer strictly below the context window, is skipped with a degrade warning instead of written.
4. **Write** (`writer.ts`): the writer compares against the raw user segment of the current settings and skips the route entirely when nothing would change. Writes go through the official settings seam into the `llm-pi-ai` namespace (`providers.<route>.models`) — only for the routes the plugin manages — carrying the settings revision and retrying once on `SETTINGS_CONFLICT`.
5. **Report.** Every round reports added/removed model ids (`diffModelIds`) and, in `settings` mode, added/removed/changed entries against the raw settings (`diffEntries`), with reasons for dropped and degraded entries. An auto round produces the same report a manual refresh does.

## Overrides are durable

`modelOverrides` is your own per-model channel (think levels, narrowed context windows). dsh refuses a models list beside non-empty overrides, so the sync folds your fields into the written models, clears the key in the same write, and re-applies the values from its store (`~/.dsh/models-store.json`) on every round — they keep winning over the synced values for as long as the route is managed:

```yaml
providers:
  zai-coding-cn:
    modelOverrides:
      glm-5.3:
        contextWindow: 32768
```

## Capacity values are upper limits, not your runtime settings

Synced `contextWindow` / `maxTokens` describe what the **model** accepts at most, as advertised by the gateway listing — not what your deployment is configured for. dsh resolves the settings-written value over the installed catalog, and a written `maxTokens` becomes the request-level default. Pointing a route at a local or proxied endpoint that serves a smaller context (vLLM / Ollama and friends) while carrying catalog-sized capacities is a known recipe for the "output token limit reached" family of failures. Set a smaller budget via `modelOverrides` (above); stripped values show up in the sync report as `DEGRADED` lines with reasons.

## Official Sync (OpenCode Go, Z.AI)

Once migrated, the Builtin Provider is deleted and replaced by independent per-protocol Managed Custom Providers (`opencode-go-{chat,msg,resp,google}`; `zai-coding-cn-chat`; `zai-chat`), synced from the vendor's official `/models` API every `officialSync.<provider>.intervalMinutes` minutes (`0` = manual only). Official models are never filtered by `pi-ai` or pi.dev: known models receive non-filtering metadata enrichment from host `pi-ai` data files while brand-new official models enter cleanly with route defaults. For OpenCode Go, `sessionHeader: 'auto'` adds a static `x-opencode-session` header only when the running host lacks native injection (pi-ai >= 1.6.0 injects it natively).

Design rationale: [ADR 0002 — Detach official-API providers into per-protocol Managed Custom Providers](https://github.com/fan56/dsh-model-sync/blob/main/docs/adr/0002-detach-to-per-protocol-custom-providers.md).

## Uninstall

```bash
dsh plugin remove @aiwayds/dsh-model-sync
```

The host auto-cleans: the bundles entry is spliced out of the profile and the plugin's patch layer drops with the package, so the sync rounds and the `/model-sync` command simply stop. Three things intentionally stay on disk:

1. **`~/.dsh/models-store.json` — back this file up before purging it.** It holds the catalog cache *plus* your `modelOverrides`: under the store-first invariant the plugin folds overrides into the written models and unsets the settings key, so for a managed route the store can be the **only** copy of your override values. Deleting the file deletes them.
2. **Synced model lists in the settings document.** The plugin wrote them into the host-owned `llm-pi-ai` namespace (`providers.<route>.models`) through the official settings seam. They persist after removal and remain valid host config — dsh consumes them exactly as if you had written them by hand. Remove those entries by hand if you don't want them.
3. **A stale staging file, rarely.** The store's writes go through a temp-file + rename; if a process died mid-write a `~/.dsh/models-store.json.<pid>.tmp` file can remain. It is safe to delete.

## Development

```bash
npm run build   # tsc → lib/
npm run check   # tsc --noEmit typecheck
npm test        # node --test (pretest builds)
npm run smoke   # scripts/smoke-boot.mjs
```

Tests use per-route pi.dev fixtures under `test/fixtures/` and temp directories for the models store — they never touch the real `~/.dsh`.

Utility scripts under `scripts/`:

- `generate-builtin-snapshot.mjs` — regenerate `src/builtin-catalog-snapshot.ts` from the installed `@deepseek-ai/dsh-llm-pi-ai` catalog (`--generate` for dev, `--check` for CI). Hand-maintained `deprecated: true` marks are preserved by id across regenerations.
- `verify-no-patch.mjs` — exits non-zero if any installed `dsh-llm-pi-ai` still carries the overlay patch signatures (`withRemoteCatalog` / `piAiCatalog`).
- `backup/backup-patched.mjs` / `backup/restore-official.mjs` — back up / restore a patched `dsh-llm-pi-ai/lib/index.js` (restore validates against the patch, `--dry-run` supported).

The repo also carries the reference patches that document the legacy overlay behavior: `docs-dsh-llm-pi-ai.patch` and `docs-dsh-llm-pi-ai-compat.patch`.

---

Licensed under the [Apache 2.0-NC License](../LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
