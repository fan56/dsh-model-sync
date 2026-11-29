# ADR 0002: Detach official-API providers into per-protocol Managed Custom Providers

- **Status:** Accepted (supersedes ADR-0001)
- **Date:** 2026-11-29

## Context

In `v0.12.0` and `v0.12.1`, OpenCode Go synchronization reused the host `pi-ai` Builtin Provider (`opencode-go` without `api`/`baseURL`) and intersected the official `/v1/models` listing against the host's bundled `pi-ai` runtime catalog. That failed the core goal of model sync: newly launched models on OpenCode Go were dropped due to host Catalog Lag, and users still could not access official models immediately.

## Decision

Detach supported official-API providers (starting with OpenCode Go) into per-protocol Managed Custom Providers:

1. **Delete Builtin Provider, create per-protocol Custom Providers.** Migration extracts `apiKeyEnv` from the existing `providers.opencode-go`, deletes `providers.opencode-go`, and creates independent Custom Providers (`opencode-go-chat`, `opencode-go-msg`, `opencode-go-resp`, `opencode-go-google`) with explicit `api` and `baseURL` (non-empty slots only; multi-protocol models deduplicated via `recommended_api`).
2. **Official listing as sole source of truth.** Never filter against the host `pi-ai` catalog. Protocol-level `compat` defaults and whitelisted per-model `compat` hints fill wire compatibility without excluding any official model.
3. **Adaptive `x-opencode-session` header compatibility.** `sessionHeader` defaults to `'auto'`: detect whether the running host process's `@earendil-works/pi-ai` exports `getOpenCodeSessionHeaders`. Newer hosts (`pi-ai >= 1.6.0`) omit static headers and use native per-session routing; older hosts (such as Desktop `0.2.2-rc.5`) receive a static `x-opencode-session` header to avoid HTTP 400.
4. **Simplified full-projection ownership.** Retire the triple-token consent gate (`planHash`/`confirmCode`/`--ack-managed`), per-model ownership ledger, 2-round deletion delay, drift gate, write-ahead journal, and `adopt go`. Migration and rollback use a single confirmation plus file backups (`cordis.patch.yml` and `models-store.json`), rewrite `agent-default-model` when needed, and enable 60-minute auto-sync (configurable; `0` = manual only).

## Consequences

- Newly released official models appear immediately on sync regardless of host `pi-ai` catalog age.
- Unsupported providers report an explicit unsupported message for official sync/migration while remaining on the `pi.dev` Builtin Provider track.
- Profiles with a pre-existing `opencode-go` Builtin Provider migrate cleanly in one step and can roll back cleanly; blank profiles without `opencode-go` cannot initialize via `migrate`.
