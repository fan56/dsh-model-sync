/**
 * dsh-model-sync — keep Builtin Providers synchronized with pi.dev and
 * detach supported Official Sync vendors (OpenCode Go, Z.AI) into
 * per-protocol Managed Custom Providers backed by their official models API.
 *
 * @module dsh-model-sync
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-credentials/types'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import { diffEntries, diffModelIds } from './diff.ts'
import {
  MODELS_STORE_PATH,
  REMOTE_CATALOG_BASE_URL,
  fetchRemoteCatalog,
  loadModelsStore,
  type ModelsStoreAccessor,
  type RemoteCatalogEntry,
} from './remote-catalog.ts'
import {
  translateEntries,
  type BuiltinModelData,
  type SettingsModelProfile,
  type TranslateOptions,
} from './translate.ts'
import {
  syncToSettings,
  type Logger,
  type SettingsDescriptor,
  type SettingsService,
} from './writer.ts'
import { BUILTIN_CATALOG_SNAPSHOT } from './builtin-catalog-snapshot.ts'
import { getLiveBuiltinCatalogForRoute, refreshLiveCatalog } from './live-catalog.ts'
import { checkRouteCredential, type RouteCredentialContext } from './route-credential.ts'
import {
  PROVIDER_NATIVE_ENDPOINTS,
  fetchProviderNativeModels,
  mergeProviderNativeEntries,
  resolveRouteCredentialValue,
  type NativeCredentialContext,
} from './provider-native.ts'
import {
  resolveDshHome,
  runLegacySettingsImport,
  type LegacyImportLogger,
  type SettingsUpdateSeam,
} from './legacy-import.ts'
import { OPENCODE_GO_DEFAULT_INTERVAL_MINUTES, OPENCODE_GO_MODELS_URL, type GoFetchLike } from './opencode-go-source.ts'
import {
  ZAI_CODING_CN_MODELS_URL,
  ZAI_DEFAULT_INTERVAL_MINUTES,
  ZAI_MODELS_URL,
} from './zai-adapter.ts'
import type { ModelHintsByProtocol } from './pi-ai-host.ts'
import { resolveProfileKey } from './opencode-go-profile.ts'
import {
  formatUnsupportedProviderError,
  listOfficialAdapters,
  resolveOfficialAdapter,
  type CompatHintsByProtocol,
  type OfficialAdapterConfig,
  type SessionHeaderMode,
  type UpstreamProviderAdapter,
} from './official-adapter.ts'
import {
  createDefaultOfficialMigratePromptStore,
  createDefaultOfficialMigrationStore,
  createOfficialMigratePromptStore,
  createOfficialMigrationStore,
  type OfficialMigratePromptStore,
  type OfficialMigrationRecord,
  type OfficialMigrationStore,
} from './official-store.ts'
import {
  runOfficialSyncRound,
  type OfficialCredentialContext,
} from './official-sync.ts'
import {
  OfficialSyncScheduler,
  type OfficialSchedulerRandom,
  type OfficialSchedulerTimers,
} from './official-scheduler.ts'
import {
  runInteractiveMigratePicker,
  runInteractiveMigratePrompt,
  runOfficialMigrate,
  runOfficialRollback,
  runOfficialStatus,
  type AskServiceShape,
  type MigrateFs,
  type OfficialMigrateDeps,
} from './official-migrate.ts'
import type { PatchFileIo } from './opencode-go-patch-file.ts'
import {
  formatModelSyncUiFallback,
  mountUiSurface,
  type ModelSyncProviderRow,
  type ModelSyncProviderStatus,
  type ModelSyncRunStatus,
  type ModelSyncUiSnapshot,
} from './ui-surface.ts'

export const name = 'dsh-model-sync'

export const inject = ['settings']

/** Optional test/host service seams for Official Sync. */
export const OFFICIAL_FETCH_SERVICE = 'officialFetch'
export const OFFICIAL_SCHEDULER_TIMERS_SERVICE = 'officialSchedulerTimers'
export const OFFICIAL_SCHEDULER_RANDOM_SERVICE = 'officialSchedulerRandom'
export const OFFICIAL_SESSION_HEADER_DETECT_SERVICE = 'officialSessionHeaderDetect'
export const OFFICIAL_COMPAT_HINTS_SERVICE = 'officialCompatHints'
export const OFFICIAL_MODEL_HINTS_SERVICE = 'officialModelHints'
export const OFFICIAL_MIGRATION_PATHS_SERVICE = 'officialMigrationPaths'

export interface OfficialMigrationPaths {
  home?: string
  modelsStorePath?: string
  profilesDir?: string
  fs?: MigrateFs
  patchIoFor?: (path: string) => PatchFileIo
  storeAccessor?: ModelsStoreAccessor
  now?: () => number
}

const OWN_ENTRY_ID = 'dsh-model-sync'

export const Config = z.object({
  writeMode: z.union(['settings', 'overlay']).default('settings').volatile(),
  intervalMinutes: z.number().step(1).min(0).default(240).volatile(),
  startupDelaySeconds: z.number().step(1).min(0).default(5).volatile(),
  refreshTimeoutMs: z.number().step(1).min(1000).default(120000).volatile(),
  managedRoutes: z.array(z.string()).default([]).volatile(),
  catalogBaseUrl: z.string().default(REMOTE_CATALOG_BASE_URL).volatile(),
  keepBuiltinOnly: z.boolean().default(true).volatile(),
  dropUnserviceable: z.boolean().default(true).volatile(),
  providerNativeFetch: z.boolean().default(true).volatile(),
  syncNotify: z.boolean().default(false).volatile(),
  forceMaxReasoningEffort: z.boolean().default(false).volatile(),
  keepDeprecatedBuiltin: z.boolean().default(false).volatile(),
  officialSync: z.object({
    'opencode-go': z.object({
      intervalMinutes: z.number().step(1).min(0).default(OPENCODE_GO_DEFAULT_INTERVAL_MINUTES).volatile(),
      modelsUrl: z.string().default(OPENCODE_GO_MODELS_URL).volatile(),
      sessionHeader: z.union(['auto', 'static', 'none']).default('auto').volatile(),
      routes: z.object({
        chat: z.string().default('opencode-go-chat').volatile(),
        msg: z.string().default('opencode-go-msg').volatile(),
        resp: z.string().default('opencode-go-resp').volatile(),
        google: z.string().default('opencode-go-google').volatile(),
      }).default({}),
    }).default({}),
    'zai-coding-cn': z.object({
      intervalMinutes: z.number().step(1).min(0).default(ZAI_DEFAULT_INTERVAL_MINUTES).volatile(),
      modelsUrl: z.string().default(ZAI_CODING_CN_MODELS_URL).volatile(),
      routes: z.object({
        chat: z.string().default('zai-coding-cn-chat').volatile(),
      }).default({}),
    }).default({}),
    zai: z.object({
      intervalMinutes: z.number().step(1).min(0).default(ZAI_DEFAULT_INTERVAL_MINUTES).volatile(),
      modelsUrl: z.string().default(ZAI_MODELS_URL).volatile(),
      routes: z.object({
        chat: z.string().default('zai-chat').volatile(),
      }).default({}),
    }).default({}),
  }).default({}),
})

interface VolatileRef<T> {
  get(): T
}

interface ModelSyncConfigValue {
  writeMode: VolatileRef<'settings' | 'overlay'>
  intervalMinutes: VolatileRef<number>
  startupDelaySeconds: VolatileRef<number>
  refreshTimeoutMs: VolatileRef<number>
  managedRoutes: VolatileRef<readonly string[]>
  /** Catalog source base URL (pi.dev track). Optional so hand-rolled config
   *  objects predating the key still typecheck; the read site falls back to
   *  REMOTE_CATALOG_BASE_URL. Env override: DSH_CATALOG_BASE_URL. */
  catalogBaseUrl?: VolatileRef<string>
  keepBuiltinOnly: VolatileRef<boolean>
  dropUnserviceable: VolatileRef<boolean>
  syncNotify: VolatileRef<boolean>
  forceMaxReasoningEffort: VolatileRef<boolean>
  providerNativeFetch: VolatileRef<boolean>
  keepDeprecatedBuiltin: VolatileRef<boolean>
  officialSync?: Record<string, {
    intervalMinutes?: VolatileRef<number>
    modelsUrl?: VolatileRef<string>
    sessionHeader?: VolatileRef<SessionHeaderMode>
    routes?: Record<string, VolatileRef<string>>
  }>
}

interface LlmSeam {
  listProviders?(): readonly { id: string }[]
  listModels?(provider: string): Promise<readonly { id: string }[]>
}

interface CatalogSeam {
  refresh?(options: { force?: boolean; signal?: AbortSignal }): Promise<Map<string, unknown>>
}

export interface ModelSyncService {
  syncNow(): Promise<string>
  syncOfficial?(provider: string): Promise<string>
  migrate?(provider: string, options?: { allProfiles?: boolean; confirm?: boolean }): Promise<string>
  rollback?(provider: string, options?: { confirm?: boolean }): Promise<string>
  status?(provider?: string): Promise<string>
}

const DEFAULT_ROUTES = [
  'opencode-go',
  'zai-coding-cn',
  'minimax-cn',
  'xiaomi-token-plan-cn',
]

export const DEFAULT_ROUTES_LIST = DEFAULT_ROUTES

function readVolatile<T>(slot: unknown, fallback: T): T {
  if (slot === undefined) return fallback
  if (typeof slot === 'object' && slot !== null && typeof (slot as { get?: unknown }).get === 'function') {
    return (slot as { get(): T }).get()
  }
  return slot as T
}

function readOfficialAdapterConfig(
  config: ModelSyncConfigValue,
  adapter: UpstreamProviderAdapter,
): OfficialAdapterConfig {
  const raw = config as unknown as Record<string, unknown>
  const officialRoot = raw.officialSync as Record<string, unknown> | undefined
  const block = officialRoot?.[adapter.id] as Record<string, unknown> | undefined
  const rawRoutes = block?.routes as Record<string, unknown> | undefined
  const routes: Record<string, string> = {}
  for (const slot of adapter.slotOrder) {
    routes[slot] = readVolatile(rawRoutes?.[slot], adapter.defaultSlotRoutes[slot]!)
  }
  return {
    intervalMinutes: readVolatile(block?.intervalMinutes, adapter.defaultIntervalMinutes),
    modelsUrl: readVolatile(block?.modelsUrl, adapter.defaultModelsUrl),
    sessionHeader: readVolatile(block?.sessionHeader, 'auto' as SessionHeaderMode),
    routes,
  }
}

interface OwnWriteMarker {
  ns: string
  revision: number
}

interface OwnWriteTracker {
  record(ns: string): void
  matches(ns: string, eventRevision?: number): boolean
}

function createOwnWriteTracker(readRevision: (ns: string) => number | undefined): OwnWriteTracker {
  let last: OwnWriteMarker | undefined
  return {
    record(ns) {
      const revision = readRevision(ns)
      if (revision !== undefined) last = { ns, revision }
    },
    matches(ns, eventRevision) {
      if (last === undefined || last.ns !== ns) return false
      if (eventRevision !== undefined) return eventRevision === last.revision
      const current = readRevision(ns)
      return current !== undefined && current === last.revision
    },
  }
}

function settingsRevision(settings: SettingsService | undefined, ns: string): number | undefined {
  return settings?.describe().find((desc) => desc.ns === ns)?.revision
}

export async function apply(ctx: Context, config: ModelSyncConfigValue): Promise<void> {
  const rawSettings = (): SettingsService | undefined => ctx.get('settings') as SettingsService | undefined
  const ownWrite = createOwnWriteTracker((ns) => settingsRevision(rawSettings(), ns))
  const settingsForWriteFrom = (context: Context): SettingsService | undefined => {
    const raw = context.get('settings') as SettingsService | undefined
    if (raw === undefined) return undefined
    return {
      describe: () => raw.describe(),
      mutate: async (ns, ops, expectedRevision) => {
        await raw.mutate(ns, ops, expectedRevision)
        ownWrite.record(ns)
      },
    }
  }
  const settingsForWrite = (): SettingsService | undefined => settingsForWriteFrom(ctx)
  const profileKey = resolveProfileKey(ctx)

  const pathOverrides = (): OfficialMigrationPaths | undefined =>
    ctx.get(OFFICIAL_MIGRATION_PATHS_SERVICE) as OfficialMigrationPaths | undefined

  const migrationStoreFor = (adapterId: string, keyOverride?: string): OfficialMigrationStore | undefined => {
    const effectiveKey = keyOverride ?? profileKey
    if (effectiveKey === undefined) return undefined
    const overrides = pathOverrides()
    if (overrides?.storeAccessor !== undefined) {
      return createOfficialMigrationStore(overrides.storeAccessor, effectiveKey, adapterId)
    }
    return createDefaultOfficialMigrationStore(effectiveKey, adapterId, overrides?.modelsStorePath)
  }

  const promptStoreFor = (keyOverride?: string): OfficialMigratePromptStore | undefined => {
    const effectiveKey = keyOverride ?? profileKey
    if (effectiveKey === undefined) return undefined
    const overrides = pathOverrides()
    if (overrides?.storeAccessor !== undefined) {
      return createOfficialMigratePromptStore(overrides.storeAccessor, effectiveKey)
    }
    return createDefaultOfficialMigratePromptStore(effectiveKey, overrides?.modelsStorePath)
  }

  // -----------------------------------------------------------------------
  // Legacy pi.dev sync (Builtin Provider track)
  // -----------------------------------------------------------------------
  const syncOverlay = async (
    cfg: ModelSyncConfigValue,
    llm: LlmSeam,
    force: boolean,
  ): Promise<string> => {
    const catalog = ctx.get('piAiCatalog') as CatalogSeam | undefined
    if (catalog?.refresh === undefined) {
      return 'catalog refresh is unavailable — the dsh-llm-pi-ai remote-catalog patch is not applied (deprecated: dsh 0.2.1 removed the piAiCatalog seam, pi-ai 1.3.0 ModelsStore rework); the model list is the static catalog only. Switch writeMode to the supported settings mode.'
    }
    let providers: readonly { id: string }[]
    try {
      providers = llm.listProviders!()
    } catch {
      return 'llm service is not ready yet; try again shortly.'
    }
    if (providers.length === 0) return 'No providers configured under llm-pi-ai.'

    const list = async (): Promise<Map<string, string[]>> => {
      const out = new Map<string, string[]>()
      await Promise.all(providers.map(async (provider) => {
        try {
          out.set(provider.id, (await llm.listModels!(provider.id)).map((model) => model.id))
        } catch {
          out.set(provider.id, [])
        }
      }))
      return out
    }
    const before = await list()
    const errors = await catalog.refresh({
      force,
      signal: AbortSignal.timeout(cfg.refreshTimeoutMs.get()),
    })
    const after = await list()

    const lines: string[] = []
    for (const provider of providers) {
      const error = errors.get(provider.id)
      if (error !== undefined) {
        lines.push(`${provider.id}: refresh failed (${error instanceof Error ? error.message : String(error)})`)
        continue
      }
      const beforeIds = before.get(provider.id) ?? []
      const afterIds = after.get(provider.id) ?? []
      const { added, removed } = diffModelIds(beforeIds, afterIds)
      if (added.length === 0 && removed.length === 0) {
        lines.push(`${provider.id}: up to date (${afterIds.length} models)`)
        continue
      }
      const parts: string[] = []
      if (added.length > 0) parts.push(`+${added.join(', +')}`)
      if (removed.length > 0) parts.push(`-${removed.join(', -')}`)
      lines.push(`${provider.id}: ${parts.join('; ')} (now ${afterIds.length} models)`)
    }
    return lines.join('\n')
  }

  const loadMigratedSkipMap = async (): Promise<Map<string, UpstreamProviderAdapter>> => {
    const skipped = new Map<string, UpstreamProviderAdapter>()
    for (const adapter of listOfficialAdapters()) {
      const store = migrationStoreFor(adapter.id)
      const record: OfficialMigrationRecord | undefined = await store?.read().catch(() => undefined)
      if (record !== undefined) {
        skipped.set(adapter.builtinProviderId, adapter)
        for (const r of record.managedRoutes) skipped.set(r, adapter)
      }
    }
    return skipped
  }

  const syncSettings = async (
    cfg: ModelSyncConfigValue,
    force: boolean,
  ): Promise<string> => {
    const settings = settingsForWrite()
    const logger = ctx.logger as unknown as Logger
    const store = loadModelsStore(pathOverrides()?.modelsStorePath)
    const lines: string[] = []

    const managedRoutes = cfg.managedRoutes.get()
    const routes = managedRoutes.length > 0 ? [...managedRoutes] : DEFAULT_ROUTES
    const migratedSkip = await loadMigratedSkipMap()

    const gateDesc = settings?.describe().find((d) => d.ns === 'llm-pi-ai')
    const gateCtx = ctx as RouteCredentialContext

    for (const route of routes) {
      const ownerAdapter = migratedSkip.get(route)
      if (ownerAdapter !== undefined) {
        const alias = ownerAdapter.aliases[0] ?? ownerAdapter.id
        lines.push(`${route}: skipped — migrated to official custom providers (use /model-sync ${alias})`)
        continue
      }

      const gate = await checkRouteCredential(gateCtx, gateDesc, route)
      if (!gate.ok) {
        lines.push(`${route}: skipped — credential ${gate.ref} not configured`)
        continue
      }

      const result = await fetchRemoteCatalog(route, cfg.refreshTimeoutMs.get(), store, {
        force,
        baseUrl: readVolatile(cfg.catalogBaseUrl, REMOTE_CATALOG_BASE_URL),
      })

      if (result.error !== undefined && result.entries.length === 0) {
        lines.push(`${route}: fetch failed (${result.error}); keeping last-good`)
        continue
      }

      if (result.entries.length === 0) {
        lines.push(`${route}: no models from pi.dev; skipped`)
        continue
      }

      const translateOpts: TranslateOptions = {
        keepBuiltinOnly: cfg.keepBuiltinOnly.get(),
        dropUnserviceable: cfg.dropUnserviceable.get(),
        dropWarnings: [],
        forceMaxReasoningEffort: cfg.forceMaxReasoningEffort.get(),
      }

      const builtinData = getBuiltinCatalogForRoute(route)

      let entries = result.entries
      if (cfg.providerNativeFetch.get() && PROVIDER_NATIVE_ENDPOINTS[route] !== undefined) {
        const apiKey = await resolveRouteCredentialValue(
          ctx as unknown as NativeCredentialContext,
          gateDesc,
          route,
        )
        if (apiKey === undefined) {
          lines.push(`${route}: provider-native skipped — credential value unavailable`)
        } else {
          const native = await fetchProviderNativeModels(route, apiKey, cfg.refreshTimeoutMs.get())
          if (native.ok) {
            const routeApis = [...new Set(builtinData.map((b) => b.api))]
            const merged = mergeProviderNativeEntries(
              entries,
              native,
              route,
              routeApis.length === 1 ? routeApis[0] : undefined,
            )
            entries = merged.entries
            if (merged.addedIds.length > 0) {
              lines.push(
                `${route}: provider-native added ${merged.addedIds.join(', ')} (${native.ids.length} ids from first-party listing)`,
              )
            }
            if (merged.skippedReason !== undefined) {
              lines.push(`${route}: provider-native ${merged.skippedReason}`)
            }
          } else {
            lines.push(`${route}: provider-native ${native.error} — pi.dev list only`)
          }
        }
      }

      const builtinIds = new Set(builtinData.map((b) => b.id))
      const builtinOnlyEntries = translateOpts.keepBuiltinOnly
        ? getBuiltinOnlyEntries(route, entries, builtinData, cfg.keepDeprecatedBuiltin.get())
        : undefined

      const translated = translateEntries(
        entries,
        builtinIds,
        builtinData,
        route,
        translateOpts,
        builtinOnlyEntries,
      )

      for (const w of translated.dropped) lines.push(`${route}: DROPPED ${w.id} — ${w.reason}`)
      for (const w of translated.warnings) lines.push(`${route}: DEGRADED ${w.id} — ${w.reason}`)

      if (translated.aborted) {
        lines.push(`${route}: ABORTED — dropUnserviceable=false and ${translated.dropped.length} entries dropped; settings not written`)
        continue
      }

      if (settings !== undefined) {
        const descs = settings.describe()
        const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
        const rawModels = getRawUserModelsFromDesc(llmDesc, route)
        if (rawModels !== undefined) {
          const entryDiff = diffEntries(rawModels, translated.entries)
          if (entryDiff.added.length > 0) lines.push(`${route}: added ${entryDiff.added.join(', ')}`)
          if (entryDiff.removed.length > 0) lines.push(`${route}: removed ${entryDiff.removed.join(', ')}`)
        }
      }

      const syncResult = await syncToSettings(
        settings,
        route,
        translated.entries,
        logger,
        async () => translated.entries,
        store,
      )

      if (syncResult.wrote) {
        const reason = syncResult.reason === 'wrote' ? '' : `${syncResult.reason}; `
        let detail: string | undefined
        if (syncResult.overridesSource === 'settings') {
          detail = `${reason}folded user modelOverrides, unset the key`
        } else if (syncResult.overridesSource === 'store') {
          detail = `${reason}applied stored modelOverrides`
        }
        if (detail !== undefined && syncResult.droppedOverrideIds !== undefined && syncResult.droppedOverrideIds.length > 0) {
          detail += `; override ids not in target kept in models-store: ${syncResult.droppedOverrideIds.join(', ')}`
        }
        lines.push(detail !== undefined
          ? `${route}: wrote ${translated.entries.length} models (${detail})`
          : `${route}: wrote ${translated.entries.length} models (${syncResult.reason})`)
      } else if (syncResult.reason === 'no-change') {
        lines.push(`${route}: up to date (${translated.entries.length} models)`)
      } else if (syncResult.reason === 'skipped') {
        lines.push(`${route}: skipped — settings service unavailable or llm-pi-ai namespace not registered`)
      } else if (syncResult.reason === 'mutate-rejected') {
        lines.push(`${route}: rejected by settings validation (see log)`)
      } else if (syncResult.reason === 'store-unavailable') {
        lines.push(`${route}: skipped (models-store unavailable; settings untouched)`)
      } else {
        lines.push(`${route}: ${syncResult.reason} (${translated.entries.length} models)`)
      }
    }

    return lines.join('\n')
  }

  // -----------------------------------------------------------------------
  // Optional Tier-A declarative UI surface state (ADR-0015)
  // -----------------------------------------------------------------------
  const uiProviderState = new Map<string, ModelSyncProviderRow>()
  let uiLastSyncAt: number | undefined
  let uiLastSyncStatus: ModelSyncRunStatus = 'idle'
  let uiLastSyncSummary: string | undefined
  let uiRefreshInFlight = false
  let uiSurfaceRef: { readonly active: boolean; refresh(): void; openPanel(): void; dispose(): void } | undefined

  const nowMs = (): number => pathOverrides()?.now?.() ?? Date.now()

  const refreshUi = (): void => {
    uiSurfaceRef?.refresh()
  }

  const recordRouteReport = (report: string, ts: number): void => {
    for (const rawLine of report.split('\n')) {
      const line = rawLine.trim()
      const sep = line.indexOf(': ')
      if (sep <= 0) continue
      const route = line.slice(0, sep).trim()
      const detail = line.slice(sep + 2).trim()
      if (
        detail.startsWith('DROPPED ')
        || detail.startsWith('DEGRADED ')
        || detail.startsWith('added ')
        || detail.startsWith('removed ')
        || detail.startsWith('provider-native ')
      ) {
        continue
      }
      let status: ModelSyncProviderStatus
      if (detail.startsWith('wrote ')) {
        status = 'updated'
      } else if (detail.startsWith('up to date')) {
        status = 'ok'
      } else if (detail.startsWith('skipped')) {
        status = 'skipped'
      } else if (
        detail.startsWith('fetch failed')
        || detail.startsWith('refresh failed')
        || detail.startsWith('ABORTED')
        || detail.startsWith('rejected')
      ) {
        status = 'error'
      } else {
        continue
      }
      const countMatch = /\b(?:wrote|now|\()\s*(\d+)\s+models\b/i.exec(detail) ?? /(\d+)\s+models\b/i.exec(detail)
      const modelCount = countMatch !== null ? Number(countMatch[1]) : undefined
      uiProviderState.set(`pi.dev:${route}`, {
        id: route,
        track: 'pi.dev',
        status,
        detail,
        modelCount,
        intervalMinutes: readVolatile(config.intervalMinutes, 240),
        lastUpdatedAt: ts,
      })
    }
  }

  const buildUiSnapshot = (): ModelSyncUiSnapshot => {
    const rows: ModelSyncProviderRow[] = []
    for (const adapter of listOfficialAdapters()) {
      const scheduler = schedulers.get(adapter.id)
      const adapterCfg = readOfficialAdapterConfig(config, adapter)
      const existing = uiProviderState.get(`official:${adapter.id}`)
      const pausedForAuth = scheduler?.isPausedForAuth ?? false
      const failureStreak = scheduler?.failureStreak ?? 0
      const status: ModelSyncProviderStatus = pausedForAuth
        ? 'paused'
        : existing?.status ?? 'pending'
      rows.push({
        id: adapter.id,
        track: 'official',
        status,
        detail: existing?.detail ?? (pausedForAuth ? 'paused for auth' : 'awaiting sync'),
        modelCount: existing?.modelCount,
        migrated: existing?.migrated,
        intervalMinutes: adapterCfg.intervalMinutes,
        pausedForAuth,
        failureStreak,
        lastUpdatedAt: existing?.lastUpdatedAt,
      })
    }
    const managedRoutes = readVolatile(config.managedRoutes, [] as readonly string[])
    const configuredRoutes = managedRoutes.length > 0 ? managedRoutes : DEFAULT_ROUTES
    const seenPiDev = new Set<string>()
    for (const route of configuredRoutes) {
      seenPiDev.add(route)
      const existing = uiProviderState.get(`pi.dev:${route}`)
      rows.push(existing ?? {
        id: route,
        track: 'pi.dev',
        status: 'pending',
        detail: 'not synced yet',
        intervalMinutes: readVolatile(config.intervalMinutes, 240),
      })
    }
    for (const [key, row] of uiProviderState.entries()) {
      if (key.startsWith('pi.dev:') && !seenPiDev.has(row.id)) {
        rows.push(row)
      }
    }
    return {
      writeMode: readVolatile(config.writeMode, 'settings'),
      intervalMinutes: readVolatile(config.intervalMinutes, 240),
      profileKey,
      storePath: pathOverrides()?.modelsStorePath ?? MODELS_STORE_PATH,
      lastSyncAt: uiLastSyncAt,
      lastSyncStatus: uiLastSyncStatus,
      lastSyncSummary: uiLastSyncSummary,
      providers: rows,
    }
  }

  let overlayDeprecationWarned = false
  const syncNow = async (force: boolean): Promise<string> => {
    uiLastSyncStatus = 'running'
    refreshUi()
    try {
      const writeMode = config.writeMode.get()
      const managedRoutes = config.managedRoutes.get()
      const routes = managedRoutes.length > 0 ? [...managedRoutes] : DEFAULT_ROUTES
      await refreshLiveCatalog(routes)

      let report: string
      if (writeMode === 'settings') {
        report = await syncSettings(config, force)
      } else {
        if (!overlayDeprecationWarned) {
          overlayDeprecationWarned = true
          ctx.logger.warn(
            "model-sync: writeMode 'overlay' is deprecated — dsh 0.2.1 removed the piAiCatalog seam; switch to 'settings' mode",
          )
        }
        const llm = ctx.get('llm') as LlmSeam | undefined
        if (llm === undefined || llm.listProviders === undefined || llm.listModels === undefined) {
          report = 'llm service is not available yet; try again shortly.'
        } else {
          report = await syncOverlay(config, llm, force)
        }
      }
      const ts = nowMs()
      uiLastSyncAt = ts
      recordRouteReport(report, ts)
      const routeCount = report.split('\n').filter((line) => line.trim().length > 0).length
      const hasErr = report.split('\n').some((line) => /: (fetch failed|refresh failed|ABORTED|rejected)\b/.test(line))
      uiLastSyncStatus = hasErr ? 'error' : 'ok'
      uiLastSyncSummary = routeCount > 0 ? `${routeCount} line(s) reported` : 'no changes'
      refreshUi()
      return report
    } catch (error) {
      uiLastSyncAt = nowMs()
      uiLastSyncStatus = 'error'
      uiLastSyncSummary = error instanceof Error ? error.message : String(error)
      refreshUi()
      throw error
    }
  }

  // -----------------------------------------------------------------------
  // Official Sync Schedulers (one per registered UpstreamProviderAdapter)
  // -----------------------------------------------------------------------
  const schedulers = new Map<string, OfficialSyncScheduler>()
  const timers = ctx.get(OFFICIAL_SCHEDULER_TIMERS_SERVICE) as OfficialSchedulerTimers | undefined
  const random = ctx.get(OFFICIAL_SCHEDULER_RANDOM_SERVICE) as OfficialSchedulerRandom | undefined

  const buildMigrateDeps = (
    targetCtx: Context,
    adapter: UpstreamProviderAdapter,
  ): OfficialMigrateDeps => {
    const overrides = pathOverrides()
    const profileCtx = targetCtx.get('profileContext') as { name?: string; dir?: string } | undefined
    const launchEnv = targetCtx.get('launchEnvironment') as { get(key: string): { value: string } | undefined } | undefined
    return {
      adapter,
      config: readOfficialAdapterConfig(config, adapter),
      home: overrides?.home ?? resolveDshHome(),
      modelsStorePath: overrides?.modelsStorePath ?? MODELS_STORE_PATH,
      profilesDir: overrides?.profilesDir,
      currentProfile: {
        key: resolveProfileKey(targetCtx) ?? profileKey,
        dir: profileCtx?.dir ?? launchEnv?.get('DSH_PROFILE_DIR')?.value,
      },
      currentSettings: settingsForWriteFrom(targetCtx),
      credentialCtx: targetCtx as unknown as OfficialCredentialContext,
      logger: targetCtx.logger as unknown as Logger,
      timeoutMs: readVolatile(config.refreshTimeoutMs, 120000),
      fetchImpl: targetCtx.get(OFFICIAL_FETCH_SERVICE) as GoFetchLike | undefined,
      detectHostSessionHeader: targetCtx.get(OFFICIAL_SESSION_HEADER_DETECT_SERVICE) as (() => boolean) | undefined,
      loadPiAiCompatHints: targetCtx.get(OFFICIAL_COMPAT_HINTS_SERVICE) as (() => CompatHintsByProtocol) | undefined,
      loadPiAiModelHints: targetCtx.get(OFFICIAL_MODEL_HINTS_SERVICE) as ((dataFiles: readonly string[]) => ModelHintsByProtocol) | undefined,
      resolveAsk: () => {
        try {
          return targetCtx.get('userQuestions') as AskServiceShape | undefined
        } catch {
          return undefined
        }
      },
      storeFor: (k) => migrationStoreFor(adapter.id, k)!,
      storeAccessor: overrides?.storeAccessor,
      fs: overrides?.fs,
      patchIoFor: overrides?.patchIoFor,
      now: overrides?.now,
      onCurrentProfileMigrated: async () => {
        await schedulers.get(adapter.id)?.rearm()
        refreshUi()
      },
      onCurrentProfileRolledBack: async () => {
        await schedulers.get(adapter.id)?.rearm()
        refreshUi()
      },
    }
  }

  for (const adapter of listOfficialAdapters()) {
    const scheduler = new OfficialSyncScheduler({
      adapterId: adapter.id,
      timers,
      random,
      getIntervalMinutes: () => readOfficialAdapterConfig(config, adapter).intervalMinutes,
      getStartupDelaySeconds: () => readVolatile(config.startupDelaySeconds, 5),
      isMigrated: async () => (await migrationStoreFor(adapter.id)?.read()) !== undefined,
      runRound: ({ signal }) => runOfficialSyncRound({
        adapter,
        config: readOfficialAdapterConfig(config, adapter),
        settings: settingsForWrite(),
        migrationStore: migrationStoreFor(adapter.id),
        credentialCtx: ctx as unknown as OfficialCredentialContext,
        logger: ctx.logger as unknown as Logger,
        timeoutMs: readVolatile(config.refreshTimeoutMs, 120000),
        signal,
        fetchImpl: ctx.get(OFFICIAL_FETCH_SERVICE) as GoFetchLike | undefined,
        detectHostSessionHeader: ctx.get(OFFICIAL_SESSION_HEADER_DETECT_SERVICE) as (() => boolean) | undefined,
        loadPiAiCompatHints: ctx.get(OFFICIAL_COMPAT_HINTS_SERVICE) as (() => CompatHintsByProtocol) | undefined,
        loadPiAiModelHints: ctx.get(OFFICIAL_MODEL_HINTS_SERVICE) as ((dataFiles: readonly string[]) => ModelHintsByProtocol) | undefined,
      }),
      onReport: (trigger, result) => {
        const firstLine = result.text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? result.reason
        const status: ModelSyncProviderStatus = !result.ok
          ? (result.failureKind === 'auth' ? 'paused' : 'error')
          : (result.changed ? 'updated' : 'ok')
        uiProviderState.set(`official:${adapter.id}`, {
          id: adapter.id,
          track: 'official',
          status,
          detail: firstLine,
          migrated: result.reason !== 'not-migrated',
          intervalMinutes: readOfficialAdapterConfig(config, adapter).intervalMinutes,
          lastUpdatedAt: nowMs(),
        })
        refreshUi()
        if (trigger === 'manual') return
        if (!result.ok) {
          ctx.logger.warn('model-sync: %s (%s) %s', adapter.id, trigger, result.text)
        } else if (result.changed && readVolatile(config.syncNotify, false)) {
          for (const line of result.text.split('\n')) ctx.logger.info('model-sync: %s', line)
        } else if (result.changed) {
          ctx.logger.info('model-sync: %s (%s) updated models', adapter.id, trigger)
        }
      },
    })
    schedulers.set(adapter.id, scheduler)
    ctx.effect(() => () => scheduler.dispose(), `dsh-model-sync: official scheduler dispose (${adapter.id})`)
    void scheduler.start()
  }

  ctx.effect(() => ctx.on('credentials/reference-updated', (ref: unknown) => {
    if (typeof ref !== 'string') return
    for (const adapter of listOfficialAdapters()) {
      const scheduler = schedulers.get(adapter.id)
      if (scheduler === undefined) continue
      void migrationStoreFor(adapter.id)?.read().then((record) => {
        if (adapter.defaultKeyRefs.includes(ref) || record?.apiKeyEnv === ref) {
          void scheduler.resetPause()
        }
      }).catch(() => {})
    }
  }), 'dsh-model-sync: credentials/reference-updated → official pause reset')

  // -----------------------------------------------------------------------
  // Legacy pi.dev auto-refresh timers
  // -----------------------------------------------------------------------
  const runAuto = (): void => {
    void syncNow(false).then(
      (report) => {
        for (const line of report.split('\n')) ctx.logger.info('model-sync: %s', line)
      },
      (error: unknown) => {
        ctx.logger.warn('model-sync: auto refresh failed: %o', error)
      },
    )
  }

  let stopInterval: ReturnType<typeof setInterval> | undefined
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  const armInterval = (minutes: number): void => {
    if (stopInterval !== undefined) clearInterval(stopInterval)
    stopInterval = undefined
    if (minutes > 0) stopInterval = setInterval(runAuto, minutes * 60_000)
  }

  ctx.effect(() => () => {
    if (stopInterval !== undefined) clearInterval(stopInterval)
    if (startupTimer !== undefined) clearTimeout(startupTimer)
  })

  startupTimer = setTimeout(runAuto, Math.max(0, config.startupDelaySeconds.get() ?? 5) * 1000)
  armInterval(config.intervalMinutes.get() ?? 240)

  ctx.effect(() => ctx.on('settings/document-updated', (ns, revision) => {
    if (ownWrite.matches(ns, typeof revision === 'number' ? revision : undefined)) return
    if (ns !== OWN_ENTRY_ID) return
    armInterval(config.intervalMinutes.get() ?? 0)
    for (const scheduler of schedulers.values()) {
      void scheduler.rearm()
    }
    refreshUi()
  }), 'dsh-model-sync: settings/document-updated')

  // Mount optional Tier-A declarative UI surface (no-op when absent).
  const uiSurface = mountUiSurface({
    ctx,
    getSnapshot: buildUiSnapshot,
    onRefresh: async () => {
      if (uiRefreshInFlight) return
      uiRefreshInFlight = true
      try {
        await syncNow(true)
      } finally {
        uiRefreshInFlight = false
      }
    },
  })
  uiSurfaceRef = uiSurface
  ctx.effect(() => () => uiSurface.dispose(), 'dsh-model-sync: ui-surface')

  // -----------------------------------------------------------------------
  // Public service & slash command registration
  // -----------------------------------------------------------------------
  ctx.provide('modelSync', {
    syncNow: () => syncNow(true),
    syncOfficial: async (provider: string) => {
      const adapter = resolveOfficialAdapter(provider)
      if (adapter === undefined) return formatUnsupportedProviderError(provider)
      const scheduler = schedulers.get(adapter.id)!
      const res = await scheduler.triggerManual()
      return res.text
    },
    migrate: async (provider: string, opts?: { allProfiles?: boolean; confirm?: boolean }) => {
      const adapter = resolveOfficialAdapter(provider)
      if (adapter === undefined) return formatUnsupportedProviderError(provider)
      const res = await runOfficialMigrate(buildMigrateDeps(ctx, adapter), opts)
      return res.text
    },
    rollback: async (provider: string, opts?: { confirm?: boolean }) => {
      const adapter = resolveOfficialAdapter(provider)
      if (adapter === undefined) return formatUnsupportedProviderError(provider)
      const res = await runOfficialRollback(buildMigrateDeps(ctx, adapter), opts)
      return res.text
    },
    status: async (provider = 'opencode-go') => {
      const adapter = resolveOfficialAdapter(provider)
      if (adapter === undefined) return formatUnsupportedProviderError(provider)
      const res = await runOfficialStatus(buildMigrateDeps(ctx, adapter))
      return res.text
    },
  } satisfies ModelSyncService)

  ctx.inject(['commands'], (cmdCtx) => {
    const commands = (cmdCtx as {
      commands?: { register(definition: CommandDefinition): () => void }
    }).commands
    if (commands?.register === undefined) return

    cmdCtx.effect(() => {
      const definition: CommandDefinition = {
        name: 'model-sync',
        description: 'Sync pi.dev Builtin Providers (bare), or sync/migrate/rollback/status official custom providers (e.g. /model-sync go, /model-sync migrate zai-cn)',
        input: {
          hint: 'go | zai-cn | zai | migrate [provider] [--all-profiles] [--confirm] | rollback <provider> | status [provider] | ui',
        },
        handler: async (invocation) => {
          const tokens = invocation.rawInput.trim().split(/\s+/).filter((t) => t.length > 0)
          if (tokens.length === 0) {
            try {
              const promptLines: string[] = []
              if (config.writeMode.get() === 'settings') {
                const effectiveKey = resolveProfileKey(cmdCtx) ?? profileKey
                const ask = (() => {
                  try {
                    return cmdCtx.get('userQuestions') as AskServiceShape | undefined
                  } catch {
                    return undefined
                  }
                })()
                const promptResult = await runInteractiveMigratePrompt({
                  profileKey: effectiveKey,
                  settings: settingsForWriteFrom(cmdCtx),
                  ask,
                  adapters: listOfficialAdapters(),
                  configFor: (adapter) => readOfficialAdapterConfig(config, adapter),
                  migrationStoreFor: (adapterId) => migrationStoreFor(adapterId, effectiveKey),
                  promptStore: promptStoreFor(effectiveKey),
                  migrateOne: (adapter) => runOfficialMigrate(buildMigrateDeps(cmdCtx, adapter), {
                    skipConfirm: true,
                    agent: invocation.agent,
                    signal: invocation.signal,
                  }),
                  agent: invocation.agent,
                  signal: invocation.signal,
                  now: pathOverrides()?.now,
                })
                promptLines.push(...promptResult.lines)
              }
              const report = await syncNow(true)
              const combined = [...promptLines, report].filter((line) => line.length > 0).join('\n')
              return { kind: 'success', text: combined } satisfies CommandResult
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `model-sync failed: ${message}` } satisfies CommandResult
            }
          }

          const [sub, ...rest] = tokens
          const lowerSub = sub!.toLowerCase()
          const flags = new Set(rest.filter((t) => t.startsWith('--')))
          const positional = rest.filter((t) => !t.startsWith('--'))

          if (lowerSub === 'migrate-go' || lowerSub === 'migrate') {
            const targetName = lowerSub === 'migrate-go' ? 'opencode-go' : positional[0]
            if (targetName === undefined) {
              const ask = (() => {
                try {
                  return cmdCtx.get('userQuestions') as AskServiceShape | undefined
                } catch {
                  return undefined
                }
              })()
              try {
                return await runInteractiveMigratePicker({
                  adapters: listOfficialAdapters(),
                  depsFor: (adapter) => buildMigrateDeps(cmdCtx, adapter),
                  allProfiles: flags.has('--all-profiles'),
                  ask,
                  agent: invocation.agent,
                  signal: invocation.signal,
                })
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error)
                return { kind: 'error', text: `migrate failed: ${message}` } satisfies CommandResult
              }
            }
            const adapter = resolveOfficialAdapter(targetName)
            if (adapter === undefined) {
              return { kind: 'error', text: formatUnsupportedProviderError(targetName) } satisfies CommandResult
            }
            try {
              return await runOfficialMigrate(buildMigrateDeps(cmdCtx, adapter), {
                allProfiles: flags.has('--all-profiles'),
                confirm: flags.has('--confirm'),
                agent: invocation.agent,
                signal: invocation.signal,
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `migrate ${targetName} failed: ${message}` } satisfies CommandResult
            }
          }

          if (lowerSub === 'rollback') {
            const targetName = positional[0]
            if (targetName === undefined) {
              return {
                kind: 'error',
                text: 'usage: /model-sync rollback <provider> [--confirm] (e.g. /model-sync rollback go)',
              } satisfies CommandResult
            }
            const adapter = resolveOfficialAdapter(targetName)
            if (adapter === undefined) {
              return { kind: 'error', text: formatUnsupportedProviderError(targetName) } satisfies CommandResult
            }
            try {
              return await runOfficialRollback(buildMigrateDeps(cmdCtx, adapter), {
                confirm: flags.has('--confirm'),
                agent: invocation.agent,
                signal: invocation.signal,
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `rollback ${targetName} failed: ${message}` } satisfies CommandResult
            }
          }

          if (lowerSub === 'ui') {
            if (uiSurface.active) {
              uiSurface.openPanel()
              return { kind: 'success', text: 'Opened Model Sync panel.' } satisfies CommandResult
            }
            return { kind: 'success', text: formatModelSyncUiFallback(buildUiSnapshot()) } satisfies CommandResult
          }

          if (lowerSub === 'status') {
            const targetName = positional[0] ?? 'opencode-go'
            const adapter = resolveOfficialAdapter(targetName)
            if (adapter === undefined) {
              return { kind: 'error', text: formatUnsupportedProviderError(targetName) } satisfies CommandResult
            }
            try {
              return await runOfficialStatus(buildMigrateDeps(cmdCtx, adapter))
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `status ${targetName} failed: ${message}` } satisfies CommandResult
            }
          }

          const adapter = resolveOfficialAdapter(sub!)
          if (adapter === undefined) {
            return { kind: 'error', text: formatUnsupportedProviderError(sub!) } satisfies CommandResult
          }
          try {
            const scheduler = schedulers.get(adapter.id)!
            const res = await scheduler.triggerManual()
            return {
              kind: res.ok ? 'success' : 'error',
              text: res.text,
            } satisfies CommandResult
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `model-sync ${sub} failed: ${message}` } satisfies CommandResult
          }
        },
      }
      return commands.register(definition)
    }, 'dsh-model-sync: /model-sync')

    cmdCtx.effect(() => {
      const definition: CommandDefinition = {
        name: 'opencode-status',
        description: 'Read-only diagnostic for OpenCode Go Official Sync status (alias for /model-sync status go)',
        handler: async (invocation) => {
          const token = invocation.rawInput.trim()
          const targetName = token === '' ? 'opencode-go' : token
          const adapter = resolveOfficialAdapter(targetName)
          if (adapter === undefined) {
            return { kind: 'error', text: formatUnsupportedProviderError(targetName) } satisfies CommandResult
          }
          try {
            return await runOfficialStatus(buildMigrateDeps(cmdCtx, adapter))
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `opencode-status failed: ${message}` } satisfies CommandResult
          }
        },
      }
      return commands.register(definition)
    }, 'dsh-model-sync: /opencode-status')
  })

  // One-time legacy settings.yaml import
  ctx.inject(['settings'], (sctx) => {
    void runLegacySettingsImport({
      home: resolveDshHome(),
      settings: (sctx as unknown as { settings?: SettingsUpdateSeam }).settings,
      logger: (ctx as unknown as { logger?: LegacyImportLogger }).logger,
      getCurrent: (key) => {
        const slot = (config as unknown as Record<string, unknown>)[key] as { get?: unknown } | undefined
        return typeof slot?.get === 'function' ? slot.get() : slot
      },
    }).catch((error) => {
      ctx.logger.warn('model-sync: legacy settings import failed (will retry next boot): %o', error)
    })
  })
}

// ---------------------------------------------------------------------------
// Builtin catalog helpers (pi.dev track)
// ---------------------------------------------------------------------------

function getBuiltinCatalogForRoute(route: string): BuiltinModelData[] {
  return getLiveBuiltinCatalogForRoute(route) ?? BUILTIN_CATALOG_SNAPSHOT[route] ?? []
}

export function getBuiltinOnlyEntries(
  route: string,
  piDevEntries: RemoteCatalogEntry[],
  builtinData: BuiltinModelData[],
  includeDeprecated = false,
): RemoteCatalogEntry[] {
  const piDevIds = new Set(piDevEntries.map((e) => e.id))

  return builtinData
    .filter((b) =>
      !piDevIds.has(b.id)
      && (includeDeprecated || b.deprecated !== true),
    )
    .map((b) => ({
      id: b.id,
      name: b.id,
      api: b.api,
      provider: route,
      baseUrl: '',
      reasoning: false,
      input: ['text', 'image'] as string[],
    }))
}

function getRawUserModelsFromDesc(
  desc: SettingsDescriptor | undefined,
  route: string,
): SettingsModelProfile[] | undefined {
  if (desc === undefined) return undefined
  const providers = desc.user?.providers as Record<string, unknown> | undefined
  if (providers === undefined) return undefined
  const routeData = providers[route] as Record<string, unknown> | undefined
  if (routeData === undefined) return undefined
  const models = routeData.models
  if (!Array.isArray(models)) return undefined
  return models as SettingsModelProfile[]
}
