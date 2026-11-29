// P0 read-only diagnostic: compare the official opencode-go model set with
// the current profile's single managed opencode-go route and produce a
// structured report (added / missing / superseded legacy routes).
//
// 0.12.0 single-route shape: the official listing is diffed against ONE
// managed route (the `chat` slot route); the three legacy protocol routes are
// listed separately with a superseded hint (sync unsets them when fully
// plugin-managed). There is no per-protocol grouping anymore — unknown
// protocols can no longer fail anything closed.
//
// Hard boundary: this module only READS a settings descriptor. It never calls
// settings.mutate, never writes credentials, and never touches a profile file.
// Existing sync rounds and /model-sync are untouched by this code.
//
// Design: 07-design.md §6.3 (status), §16 P0, C7, final review §1.7.

import {
  fetchGoOfficialModels,
  type GoFetchLike,
  type GoSourceResult,
  type GoAuthStatus,
  type GoSourceError,
} from './opencode-go-source.ts'
import { GO_SLOT_ROUTES } from './opencode-go-grouping.ts'

/** Minimal settings-descriptor shape the diagnostic reads (no writer import). */
export interface GoSettingsDescriptor {
  user?: Record<string, unknown>
}

/** One route's currently configured model ids, read from the profile. */
export interface GoRouteConfig {
  route: string
  configuredIds: string[]
  /** True for the single managed route (the official listing diffs against it). */
  managed: boolean
}

/** The comparison for one route in the report. */
export interface GoRouteDiff {
  route: string
  /** Ids the official entitled source lists (managed route only; [] for legacy). */
  official: string[]
  /** Ids currently listed under this route in the profile. */
  configured: string[]
  /** Official ids absent from the profile (managed route only). */
  added: string[]
  /** Profile ids absent from the official entitled set (managed route only). */
  missing: string[]
  /**
   * 0.12.1: official ids the HOST runtime catalog does not know (managed route
   * only). These are host-side lag, not a plugin problem — sync never writes
   * them (needs-host-catalog) and they auto-join after a host upgrade.
   */
  hostCatalogLag: string[]
  /** Legacy protocol route superseded by the single managed route. */
  superseded?: boolean
}

/** Structured diagnostic report emitted by P0. */
export interface GoDiagnosticReport {
  source: 'opencode-go-official'
  generatedAt: number
  authStatus: GoAuthStatus
  keyFingerprint: string
  payloadHash?: string
  error?: GoSourceError
  /** True when host runtime catalog ids were supplied (hostCatalogLag is meaningful). */
  hostCatalogAvailable: boolean
  /** First entry = the managed route diff; remaining = legacy routes found. */
  routes: GoRouteDiff[]
}

/** Inputs to buildGoDiagnosticReport — all already-resolved (pure). */
export interface BuildGoDiagnosticInput {
  source: GoSourceResult
  routes: readonly GoRouteConfig[]
  /**
   * Host runtime catalog ids for opencode-go. `undefined`/absent = unknown —
   * no lag comparison is reported (the diagnostic is read-only, so unlike the
   * write paths this degrades instead of failing closed).
   */
  hostCatalogIds?: readonly string[] | null
  generatedAt?: number
}

// ---------------------------------------------------------------------------
// Read-only profile extraction
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toRouteConfig(route: string, managed: boolean, providers: Record<string, unknown>): GoRouteConfig {
  const routeData = providers[route]
  const models = isRecord(routeData) ? routeData.models : undefined
  const configuredIds = Array.isArray(models)
    ? models
        .map((entry) => isRecord(entry) && typeof entry.id === 'string' ? entry.id : undefined)
        .filter((id): id is string => id !== undefined)
    : []
  return { route, configuredIds, managed }
}

/**
 * Read the profile's opencode-go route model ids from a settings descriptor.
 * The single managed route (`chat` slot) is always present (possibly empty);
 * the three legacy slot routes are listed only when they actually exist in
 * the profile. This is a pure read — the descriptor is never modified.
 *
 * M2: `routes` accepts the resolved go.routes config so a custom chat route
 * name is diagnosed correctly; defaults to the standard slot routes.
 */
export function readGoRoutesFromDescriptor(
  desc: GoSettingsDescriptor | undefined,
  routes: Readonly<Record<string, string>> = GO_SLOT_ROUTES as unknown as Record<string, string>,
): GoRouteConfig[] {
  const providers = desc?.user?.providers
  const table = isRecord(providers) ? providers : {}
  const chatRoute = routes.chat ?? GO_SLOT_ROUTES.chat
  const configs: GoRouteConfig[] = [toRouteConfig(chatRoute, true, table)]
  for (const slot of ['msg', 'resp', 'google'] as const) {
    const route = routes[slot]
    if (route === undefined || route === chatRoute) continue
    if (!isRecord(table[route])) continue
    configs.push(toRouteConfig(route, false, table))
  }
  return configs
}

// ---------------------------------------------------------------------------
// Pure diff + report
// ---------------------------------------------------------------------------

function missingFrom(left: readonly string[], right: readonly string[]): string[] {
  const rightSet = new Set(right)
  return left.filter((id) => !rightSet.has(id))
}

/**
 * Build the structured report. When the source read failed (no key, auth,
 * entitlement, transport), the official side is empty and the diff is
 * suppressed — reporting every configured model as "missing" from a failed
 * read would be misleading. The failure is carried in authStatus / error
 * instead.
 */
export function buildGoDiagnosticReport(input: BuildGoDiagnosticInput): GoDiagnosticReport {
  const available = input.source.ok
  const officialIds = available ? input.source.entries.map((entry) => entry.id) : []
  // 0.12.1: official ids the host runtime catalog does not know (read-only
  // comparison; when the catalog is unknown the lag list stays empty and the
  // report says the comparison was skipped).
  const hostCatalogIds = input.hostCatalogIds
  const hostCatalogAvailable = Array.isArray(hostCatalogIds)
  const hostSet = hostCatalogAvailable ? new Set(hostCatalogIds) : undefined
  const hostCatalogLag = available && hostSet !== undefined
    ? officialIds.filter((id) => !hostSet.has(id)).sort((a, b) => a.localeCompare(b))
    : []
  const routes: GoRouteDiff[] = input.routes.map((config) => {
    if (config.managed) {
      const configured = config.configuredIds
      return {
        route: config.route,
        official: [...officialIds],
        configured,
        added: available ? missingFrom(officialIds, configured) : [],
        missing: available ? missingFrom(configured, officialIds) : [],
        hostCatalogLag,
      }
    }
    // Legacy protocol route: no official placement anymore; listed for the
    // superseded hint only.
    return {
      route: config.route,
      official: [],
      configured: config.configuredIds,
      added: [],
      missing: [],
      hostCatalogLag: [],
      superseded: true,
    }
  })

  const report: GoDiagnosticReport = {
    source: 'opencode-go-official',
    generatedAt: input.generatedAt ?? Date.now(),
    authStatus: input.source.authStatus,
    keyFingerprint: input.source.keyFingerprint,
    hostCatalogAvailable,
    routes,
  }
  if (input.source.payloadHash !== undefined) report.payloadHash = input.source.payloadHash
  if (input.source.error !== undefined) report.error = input.source.error
  return report
}

/** Human-readable rendering of the structured report (command output). */
export function formatGoDiagnosticReport(report: GoDiagnosticReport): string {
  const lines: string[] = [
    'opencode-go official /v1/models diagnostic (read-only; no settings written)',
    `  authStatus: ${report.authStatus}`,
    `  keyFingerprint: ${report.keyFingerprint}`,
    `  host catalog: ${report.hostCatalogAvailable ? 'available (lag comparison done)' : 'UNAVAILABLE — 宿主运行时目录未知，未做滞后对比'}`,
  ]
  if (report.payloadHash !== undefined) lines.push(`  payloadHash: ${report.payloadHash}`)
  if (report.error !== undefined) {
    lines.push(`  status: ${report.error.kind}${report.error.status !== undefined ? ` (HTTP ${report.error.status})` : ''}`)
    lines.push(`  reason: ${report.error.message}`)
  }
  for (const route of report.routes) {
    if (route.superseded === true) {
      lines.push(
        `  ${route.route} [legacy/superseded]: configured ${route.configured.length}`
        + ` (${route.configured.join(', ') || 'none'})`
        + ' — superseded by the single managed route; sync unsets it when fully plugin-managed',
      )
      continue
    }
    lines.push(
      `  ${route.route} [managed]: official ${route.official.length}, configured ${route.configured.length}`
      + `; +${route.added.join(', +') || 'none'}`
      + `; -${route.missing.join(', -') || 'none'}`,
    )
    // 0.12.1: official-but-not-in-host-catalog is HOST-SIDE lag, deliberately
    // listed apart from the configured diff — sync keeps these out of the
    // route (needs-host-catalog) and they auto-join after a host upgrade.
    if (route.hostCatalogLag.length > 0) {
      lines.push(
        `    host-catalog lag: ${route.hostCatalogLag.join(', ')}`
        + ' — 官方 listing 有、宿主内置目录没有（宿主侧滞后，非本插件问题）；sync 不会写入，宿主升级后自动纳入',
      )
    }
  }
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// Orchestration (the only async entry; network stays injectable for tests)
// ---------------------------------------------------------------------------

/** Options for one diagnostic run. */
export interface RunGoDiagnosticOptions {
  apiKey?: string
  descriptor?: GoSettingsDescriptor | undefined
  /** M2: resolved go.routes config (custom chat route names diagnose correctly). */
  routes?: Readonly<Record<string, string>>
  url?: string
  timeoutMs?: number
  fetchImpl?: GoFetchLike
  /** Host runtime catalog ids; absent/null = unknown (lag comparison skipped). */
  hostCatalogIds?: readonly string[] | null
  generatedAt?: number
}

/**
 * Run one read-only diagnostic: fetch official models, read the profile's
 * route config, and return the structured report. Pass `fetchImpl` in tests
 * so no network is ever touched.
 */
export async function runGoDiagnostic(options: RunGoDiagnosticOptions = {}): Promise<GoDiagnosticReport> {
  const source = await fetchGoOfficialModels({
    apiKey: options.apiKey,
    url: options.url,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    observedAt: options.generatedAt,
  })
  const routes = readGoRoutesFromDescriptor(options.descriptor, options.routes)
  return buildGoDiagnosticReport({
    source,
    routes,
    hostCatalogIds: options.hostCatalogIds,
    generatedAt: options.generatedAt,
  })
}
