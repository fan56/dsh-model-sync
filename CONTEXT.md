# dsh-model-sync

Synchronizes provider model catalogs in DeepSeek Harness (`dsh`) through the official settings seam, maintaining both built-in `pi.dev` catalogs and independent vendor-backed custom providers.

## Language

**Builtin Provider**:
A provider registered under a host `pi-ai` built-in catalog identifier, kept synchronized through the legacy `pi.dev` track.
_Avoid_: legacy provider, pi.ai 路由

**Managed Custom Provider**:
An independent provider declared outside the host `pi-ai` built-in catalog with an explicit wire protocol, endpoint, and model list, created and fully maintained by this plugin from a vendor's official model listing.
_Avoid_: customer provider, slot, 托管路由

**Upstream Provider Adapter**:
A provider-specific integration that fetches a vendor's official model-listing API and maps it into one or more Managed Custom Providers (supporting OpenCode Go and Z.AI `zai-coding-cn` / `zai`).
_Avoid_: native fetcher, sync source

**Protocol Slot**:
A single wire-protocol partition of a vendor's official model listing (such as `chat`, `msg`, `resp`, or `google`), mapped one-to-one to a Managed Custom Provider when non-empty.
_Avoid_: route, sub-provider

**Migration**:
A one-time user-confirmed transition that extracts credentials from an existing Builtin Provider, creates its Managed Custom Providers populated with the latest official models, removes the Builtin Provider, and records a rollback snapshot.
_Avoid_: adopt, cutover

**Catalog Lag**:
The gap when a vendor's official model listing contains models not yet present in the host's bundled `pi-ai` catalog.

**Reference Rewrite**:
Updating host configuration references (such as the default model) from a removed Builtin Provider to the corresponding Managed Custom Provider during Migration, and restoring them on rollback.
