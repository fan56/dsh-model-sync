// Host runtime catalog reader (0.12.1 catalog-intersection fix).
//
// 0.12.0 wrote the FULL official listing into the single managed route. The
// host validates every route model id against the pi-ai catalog snapshot its
// OWN process loaded (fail-closed: one unknown id rejects the whole mutate —
// incident migrate-go 20261129-114103: `beam-free` written from the official
// listing, rejected because the app's bundled pi-ai only knows 29 ids while
// the official listing carries it). The planner therefore needs the HOST's
// id universe, not a build-time snapshot and not a filesystem probe:
//
//   - require.resolve('@earendil-works/pi-ai') is unusable here: this package
//     is ESM (no bare require), pi-ai's exports map has no require condition
//     (ERR_PACKAGE_PATH_NOT_EXPORTED), and even a resolvable path would walk
//     up from the PROFILE node_modules to a DIFFERENT pi-ai copy than the one
//     the running host loaded (measured 2026-11-29: profile closure pi-ai has
//     33 ids incl. beam-free, the running app asar has 29 without it — a
//     false-positive intersection reintroduces the fault).
//   - The correct source is the host llm adapter itself:
//     `llm.discoverModels('llm-pi-ai', { provider })` answers from the
//     adapter's in-memory installed catalog with no network, no apiKey and no
//     baseURL (dsh-llm-pi-ai src/discovery.ts checks `catalogModels(provider)`
//     first) — the exact whitelist the host's serviceability validation uses.
//
// Callers that WRITE treat `null` as fail-closed (abort, never write an
// unverified list); read-only callers (diagnose) may degrade to "catalog
// unknown". This module only resolves and normalizes ids — no settings write,
// no fetch of its own.
//
// @module dsh-model-sync/opencode-go-host-catalog

/** The pi-ai builtin catalog provider id backing the opencode-go route. */
export const HOST_CATALOG_PROVIDER = 'opencode-go'

/** The settings namespace whose registered discovery serves the request. */
export const HOST_CATALOG_SETTINGS_NS = 'llm-pi-ai'

/** One entry of the host llm adapter's discovery reply (structural subset). */
export interface HostDiscoveredModel {
  id?: unknown
}

/** The `llm` service subset this module consumes (see dsh-llm types). */
export interface HostCatalogLlmSeam {
  discoverModels?(
    settingsNs: string,
    request: { provider?: string; baseURL?: string; api?: string; apiKey?: string },
    signal?: AbortSignal,
  ): Promise<readonly HostDiscoveredModel[]>
}

/** Why the host catalog could not be read (carried verbatim in reports). */
export type HostCatalogUnavailable =
  | 'llm-service-unavailable'
  | 'discovery-failed'
  | 'empty-catalog'

export type GoHostCatalogResult =
  | { ok: true; ids: string[] }
  | { ok: false; reason: HostCatalogUnavailable; message: string }

/**
 * Normalize a discovery reply into a sorted unique id list. Non-string/empty
 * ids are dropped; the result is deterministic for report/plan hashing.
 */
export function parseGoHostCatalogModels(models: readonly HostDiscoveredModel[]): string[] {
  // P1-2: the reply comes from a host seam whose shape we do not control — a
  // non-array reply (a buggy adapter) must degrade to "no ids" here, never
  // throw a TypeError out of the for-of. The caller maps [] to the structured
  // `empty-catalog` result, keeping the never-throw contract.
  if (!Array.isArray(models)) return []
  const ids = new Set<string>()
  for (const model of models) {
    if (model === null || typeof model !== 'object') continue
    const id = model.id
    if (typeof id !== 'string' || id.length === 0) continue
    ids.add(id)
  }
  return [...ids].sort((a, b) => a.localeCompare(b))
}

function errorText(err: unknown): string {
  const message = (err as { message?: unknown } | null | undefined)?.message
  return typeof message === 'string' ? message : String(err)
}

/**
 * Read the host runtime catalog for opencode-go through the llm discovery
 * seam. Never throws: every failure is a structured `{ ok: false }` result so
 * callers decide between fail-closed (writes) and degrade (diagnostics).
 */
export async function loadHostGoCatalogIds(
  llm: HostCatalogLlmSeam | undefined,
  options: { provider?: string; settingsNs?: string; signal?: AbortSignal } = {},
): Promise<GoHostCatalogResult> {
  const provider = options.provider ?? HOST_CATALOG_PROVIDER
  const settingsNs = options.settingsNs ?? HOST_CATALOG_SETTINGS_NS
  // P1-2: `== null` — an explicitly-injected null must take the structured
  // unavailable path, not TypeError on member access.
  if (llm == null || typeof llm.discoverModels !== 'function') {
    return {
      ok: false,
      reason: 'llm-service-unavailable',
      message: 'llm service has no discoverModels seam (host adapter missing or too old)',
    }
  }
  let models: readonly HostDiscoveredModel[]
  try {
    models = await llm.discoverModels(settingsNs, { provider }, options.signal)
  } catch (err) {
    return {
      ok: false,
      reason: 'discovery-failed',
      message: `discoverModels(${settingsNs}, { provider: ${provider} }) failed: ${errorText(err)}`,
    }
  }
  const ids = parseGoHostCatalogModels(models)
  if (ids.length === 0) {
    return {
      ok: false,
      reason: 'empty-catalog',
      message: `host runtime catalog lists no model ids for provider ${provider}`,
    }
  }
  return { ok: true, ids }
}
