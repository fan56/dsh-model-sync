// Plan C (settings-seam): orchestrator with overlay and settings modes.

/**
 * dsh-model-sync — drive the llm adapter's pi.dev catalog refresh and report
 * what changed.
 *
 * Supports two write modes:
 * - 'settings' (default): self-contained fetch → translate → settings.mutate
 *   pipeline that writes through the host settings service (zero patch
 *   required; settings.yaml up to dsh 0.1.6, the profile patch on 0.1.7+)
 * - 'overlay' (legacy, deprecated): delegates to the patched dsh-llm-pi-ai's
 *   piAiCatalog.refresh() to overlay pi.dev entries in memory. dsh 0.2.1
 *   removed the piAiCatalog seam entirely (the pi-ai 0.87.1 → 1.3.0
 *   ModelsStore rework), so this mode can never refresh there and every
 *   round degrades to a notice; use the settings mode.
 *
 * @module dsh-model-sync
 */

import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'
// Type-only side-effect import: loads dsh-settings' `declare module
// '@deepseek-ai/cordis'` augmentation, which is what puts `ctx.settings` on
// the Context type. There is no runtime import — the host provides the
// settings service; alpha.3 removed the settingsNamespace() helper this file
// used to import.
import type {} from '@deepseek-ai/dsh-settings'
// Type-only side-effect import: loads dsh-credentials' `declare module
// '@deepseek-ai/cordis'` Events augmentation, which types the
// `credentials/reference-updated` listener used for backoff reset. Erased at
// emit — the host provides the service at runtime.
import type {} from '@deepseek-ai/dsh-credentials/types'
// Types only (erased at emit); dsh-commands is an optional peer, so hosts
// without it still load this plugin — see the guarded registration below.
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import { diffModelIds, diffEntries } from './diff.ts'
import {
  fetchRemoteCatalog,
  loadModelsStore,
  type RemoteCatalogEntry,
} from './remote-catalog.ts'
import {
  translateEntries,
  type SettingsModelProfile,
  type TranslateOptions,
  type DropWarning,
  type BuiltinModelData,
} from './translate.ts'
import {
  syncToSettings,
  type SettingsService,
  type SettingsDescriptor,
  type Logger,
} from './writer.ts'
import { BUILTIN_CATALOG_SNAPSHOT } from './builtin-catalog-snapshot.ts'
import { refreshLiveCatalog, getLiveBuiltinCatalogForRoute } from './live-catalog.ts'
import { checkRouteCredential, deriveKeyRef, type RouteCredentialContext } from './route-credential.ts'
import { OPENCODE_GO_MODELS_URL, OPENCODE_GO_DEFAULT_INTERVAL_MINUTES, fetchGoOfficialModels, fetchGoPublicCatalogIds, fingerprintKey, type GoFetchLike, type GoModelRecord } from './opencode-go-source.ts'
import { GO_SLOT_ROUTES, type GoRouteSlot } from './opencode-go-grouping.ts'
import { createModelsStoreOwnershipStore } from './opencode-go-store.ts'
import {
  createModelsStoreJournalStore,
  type GoJournalStore,
} from './opencode-go-journal.ts'
import {
  GO_FETCH_SERVICE,
  GO_OWNERSHIP_STORE_SERVICE,
  GO_OVERRIDE_STORER_SERVICE,
  runGoSyncRound,
  type GoSyncRoundResult,
  type GoSyncRuntimeConfig,
} from './opencode-go-sync.ts'
import type { GoOverrideStorer, GoOwnershipStore } from './opencode-go-writer.ts'
import {
  GO_SCHEDULER_RANDOM_SERVICE,
  GO_SCHEDULER_TIMERS_SERVICE,
  GoScheduler,
  type GoSchedulerConfig,
  type GoSchedulerRandom,
  type GoSchedulerTimers,
} from './opencode-go-scheduler.ts'
import {
  PROVIDER_NATIVE_ENDPOINTS,
  fetchProviderNativeModels,
  mergeProviderNativeEntries,
  resolveRouteCredentialValue,
  type NativeCredentialContext,
} from './provider-native.ts'
import {
  runLegacySettingsImport,
  resolveDshHome,
  type LegacyImportLogger,
  type SettingsUpdateSeam,
} from './legacy-import.ts'
import { runGoDiagnostic, formatGoDiagnosticReport } from './opencode-go-diagnose.ts'
import {
  PROFILE_IDENTITY_REQUIRED_MESSAGE,
  PROFILE_IDENTITY_STATUS_HINT,
  resolveProfileKey,
} from './opencode-go-profile.ts'
import {
  GO_MIGRATION_STORE_SERVICE,
  appliedFingerprintFieldsOf,
  createModelsStoreMigrationStateStore,
  goLedgerManagedIds,
  isGoRoute,
  MIGRATION_GATE_HINT,
  migrationStatusOf,
  readGoProviderSections,
  routeWriter,
  unclaimedRecordState,
  type MigrationRecord,
  type MigrationStatus,
  type MigrationStateStore,
  type UnclaimedMigrationRecord,
} from './opencode-go-migration.ts'
import { goOwnershipKey } from './opencode-go-planner.ts'
import {
  ownWriteRecordUpdate,
} from './opencode-go-migration.ts'
import {
  loadHostGoCatalogIds,
  type HostCatalogLlmSeam,
} from './opencode-go-host-catalog.ts'
import {
  applyMigration,
  buildMigrationPlanFromDeps,
  formatMigrationPlan,
  migrationStatusReport,
  rollbackMigration,
  type MigrateDeps,
  type ReferenceRewrite,
  type RewriteRefMode,
} from './opencode-go-migrate.ts'
import {
  runMigrateGoOneShot,
  parseMigrateGoFlags,
  type AskServiceShape,
  type MigrateGoFlags,
  type OneShotFs,
  type OneShotDeps,
} from './opencode-go-one-shot.ts'
import type { PatchFileIo } from './opencode-go-patch-file.ts'
import { MODELS_STORE_PATH } from './remote-catalog.ts'
import { mkdir, open, readFile, readdir, rename, stat as statFd, unlink, writeFile } from 'node:fs/promises'
import { readFileSync, statSync, writeFileSync } from 'node:fs'

export const name = 'dsh-model-sync'

/** The settings seam this plugin consumes (its own config namespace). */
export const inject = ['settings']

/** P1d-2 seams: injected official entries (plan/apply) and optional reference writer. */
export const GO_MIGRATION_ENTRIES_SERVICE = 'goMigrationEntries'
export const GO_MIGRATION_REF_WRITER_SERVICE = 'goMigrationRefWriter'
/** Public (unauthenticated) official catalog ids for id classification (design §14.2).
 *  `undefined` ⇒ fail-closed `unclassified`. Tests inject an array/function. */
export const GO_MIGRATION_PUBLIC_CATALOG_SERVICE = 'goMigrationPublicCatalog'
/**
 * 0.12.1 seam: host runtime catalog ids for opencode-go (from the host llm
 * adapter's in-memory catalog via `llm.discoverModels`). Tests inject an
 * array, `null` (fail-closed shape) or an async function; production resolves
 * through the llm seam at each call site so a host adapter swap is picked up
 * live.
 */
export const GO_HOST_CATALOG_SERVICE = 'goHostCatalog'
/** Capability flag: when true, `--adopt` is refused and plan mode is adopt-disabled. */
export const GO_MIGRATION_ADOPT_DISABLED_SERVICE = 'goMigrationAdoptDisabled'
/** Optional override for the single-flight check (tests inject an in-flight mutex). */
export const GO_MIGRATION_MUTEX_SERVICE = 'goMigrationMutex'
/** O1/C2 seam: injected write-ahead journal store (tests use a temp-dir store). */
export const GO_JOURNAL_STORE_SERVICE = 'goJournalStore'
/**
 * One-shot migrate-go path overrides (tests point everything at a temp dir;
 * a host may pin non-default locations). Plain `undefined` fields fall back
 * to resolveDshHome() / MODELS_STORE_PATH / `<home>/profiles`.
 */
export const GO_ONESHOT_PATHS_SERVICE = 'goOneShotPaths'
export interface GoOneShotPaths {
  home?: string
  modelsStorePath?: string
  profilesDir?: string
  /** TEST FAULT INJECTION ONLY: see OneShotDeps.faultOwnershipWriteOnKeyPrefix. */
  testOnlyOwnershipWriteFaultPrefix?: string
}

// dsh-settings 0.1.7 rewrote the seam: the runtime register(ns, schema) call
// is gone, and a plugin's settings form is projected from its exported
// `Config` schema — the namespace IS the profile entry id. The bundle patch
// mounts this plugin under the stable id below, so `dsh-model-sync` is the
// namespace the settings UI (and the legacy settings.yaml import) address.
const OWN_ENTRY_ID = 'dsh-model-sync'

/**
 * The plugin's `Config` schema: the settings form the 0.1.7 host projects from
 * the `dsh-model-sync` entry. Every field is user-adjustable and therefore
 * `.volatile()` — volatile fields are the only ones the settings page can edit
 * (and the only ones the legacy settings.yaml import accepts), and they hot-
 * reload without remounting the plugin. Requires schemastery >= 3.18.4 (the
 * version the dsh 0.1.7 wave ships), which provides `.volatile()`.
 */
export const Config = z.object({
  /**
   * Write mode: 'settings' (default, zero-patch settings.mutate pipeline) or
   * 'overlay'. DEPRECATED: 'overlay' delegates to the patched adapter's
   * piAiCatalog.refresh, a seam dsh 0.2.1 removed outright (pi-ai 1.3.0
   * ModelsStore rework) — every overlay round now degrades to a notice.
   * Use the settings mode.
   */
  writeMode: z.union(['settings', 'overlay']).default('settings').volatile(),
  /** Minutes between auto refreshes (default 240 = 4 hours); 0 = startup-only. */
  intervalMinutes: z.number().step(1).min(0).default(240).volatile(),
  /** Delay before the first auto refresh, so the llm adapter is ready. */
  startupDelaySeconds: z.number().step(1).min(0).default(5).volatile(),
  /** Abort budget for one forced refresh's network round. */
  refreshTimeoutMs: z.number().step(1).min(1000).default(120000).volatile(),
  /** Routes to manage (empty = all pi.dev routes). */
  managedRoutes: z.array(z.string()).default([]).volatile(),
  /** Keep builtin-only models not in pi.dev (smooth migration). */
  keepBuiltinOnly: z.boolean().default(true).volatile(),
  /** Drop unserviceable entries (true) or abort the entire route (false). */
  dropUnserviceable: z.boolean().default(true).volatile(),
  /**
   * Union each mapped route's first-party /models listing into the pi.dev
   * result (additions only — see provider-native.ts). Default on: the native
   * listing is the fresher source; pi.dev lags (measured 2026-09-22).
   */
  providerNativeFetch: z.boolean().default(true).volatile(),
  /** Notify on changes (logger + /model-sync report). */
  syncNotify: z.boolean().default(false).volatile(),
  /**
   * Force all models with a non-empty thinkingFormat to have max reasoning
   * effort. Skips S2 gate's SRE check, ensures reasoningEfforts contains
   * max, and forces compat.supportsReasoningEffort=true (S5 gate, openai-
   * completions only). 400 risk is on the user.
   */
  forceMaxReasoningEffort: z.boolean().default(false).volatile(),
  /**
   * keepBuiltinOnly may re-emit builtin ids the official default model list
   * dropped (dsh 0.1.7 removed deepseek-v4-flash / deepseek-v4-flash-vision-
   * exp). Those stay in the snapshot for historical user configurations but
   * are excluded from the synced list unless this flag opts them back in —
   * a re-emitted retired id is a model the 0.1.7 host no longer resolves.
   */
  keepDeprecatedBuiltin: z.boolean().default(false).volatile(),

  /**
   * OpenCode Go / Zen configuration contract (design §6.2.6). Published in one
   * Config schema in P1: read-only subset (go.enabled/ref/modelsUrl/
   * intervalMinutes, zen.enabled/ref/mode/modelsUrl) plus the write-side subset
   * (go.routes/adoptExisting/pinnedModels/confirmRemovals,
   * zen.routes/seedFromBuiltin). Defaults are byte-for-byte the P0 constants —
   * `modelsUrl` and `ref` are imported from the P0 modules so a P0→P1 drift is
   * impossible. Zen stays login-only with no modelsUrl by default (design A5).
   * Nested leaves are `.volatile()` (host settings can edit them); the parent
   * objects are not, because schemastery forbids a volatile field under an
   * enclosing volatile field.
   */
  opencode: z.object({
    go: z.object({
      enabled: z.boolean().default(false).volatile(),
      ref: z.string().default(deriveKeyRef('opencode-go')).volatile(),
      modelsUrl: z.string().default(OPENCODE_GO_MODELS_URL).volatile(),
      intervalMinutes: z.number().step(1).min(15).default(OPENCODE_GO_DEFAULT_INTERVAL_MINUTES).volatile(),
      adoptExisting: z.boolean().default(false).volatile(),
      pinnedModels: z.array(z.string()).default([]).volatile(),
      routes: z.object({
        chat: z.string().default('opencode-go').volatile(),
        msg: z.string().default('opencode-go-msg').volatile(),
        resp: z.string().default('opencode-go-resp').volatile(),
        google: z.string().default('opencode-go-google').volatile(),
      }).default({}),
      confirmRemovals: z.number().step(1).min(2).default(2).volatile(),
    }).default({}),
    zen: z.object({
      enabled: z.boolean().default(true).volatile(),
      ref: z.string().default('OPENCODE_API_KEY').volatile(),
      mode: z.union(['login-only', 'routes']).default('login-only').volatile(),
      /** No proven listing endpoint; without it routes mode is unsupported. */
      modelsUrl: z.string().volatile(),
      seedFromBuiltin: z.boolean().default(false).volatile(),
      routes: z.object({
        chat: z.string().default('opencode-zen').volatile(),
        msg: z.string().default('opencode-zen-msg').volatile(),
        resp: z.string().default('opencode-zen-resp').volatile(),
      }).default({}),
    }).default({}),
  }).default({}),
})

/**
 * A stable configuration reference — the protocol the 0.1.7 host hands the
 * plugin for every volatile `Config` field (cosmokit's `Volatile<T>`, declared
 * locally as a structural type so this module stays dependency-free). `get()`
 * returns the current immutable snapshot; the host swaps the value in place on
 * volatile-only edits, so reading per round is always fresh.
 */
interface VolatileRef<T> {
  get(): T
}

/** Typed view of the resolved `Config` value as delivered to apply(). */
interface ModelSyncConfigValue {
  writeMode: VolatileRef<'settings' | 'overlay'>
  intervalMinutes: VolatileRef<number>
  startupDelaySeconds: VolatileRef<number>
  refreshTimeoutMs: VolatileRef<number>
  managedRoutes: VolatileRef<readonly string[]>
  keepBuiltinOnly: VolatileRef<boolean>
  dropUnserviceable: VolatileRef<boolean>
  syncNotify: VolatileRef<boolean>
  forceMaxReasoningEffort: VolatileRef<boolean>
  providerNativeFetch: VolatileRef<boolean>
  keepDeprecatedBuiltin: VolatileRef<boolean>
  opencode: {
    go: {
      enabled: VolatileRef<boolean>
      ref: VolatileRef<string>
      modelsUrl: VolatileRef<string>
      intervalMinutes: VolatileRef<number>
      adoptExisting: VolatileRef<boolean>
      pinnedModels: VolatileRef<readonly string[]>
      routes: Record<'chat' | 'msg' | 'resp' | 'google', VolatileRef<string>>
      confirmRemovals: VolatileRef<number>
    }
    zen: {
      enabled: VolatileRef<boolean>
      ref: VolatileRef<string>
      mode: VolatileRef<'login-only' | 'routes'>
      modelsUrl: VolatileRef<string | undefined>
      seedFromBuiltin: VolatileRef<boolean>
      routes: Record<'chat' | 'msg' | 'resp', VolatileRef<string>>
    }
  }
}

/** The llm seam as this plugin needs it (overlay mode + 0.12.1 host catalog). */
interface LlmSeam {
  listProviders?(): readonly { id: string }[]
  listModels?(provider: string): Promise<readonly { id: string }[]>
  discoverModels?(
    settingsNs: string,
    request: { provider?: string; baseURL?: string; api?: string; apiKey?: string },
    signal?: AbortSignal,
  ): Promise<readonly { id: string }[]>
}

/** The catalog-refresh seam exposed by the patched dsh-llm-pi-ai adapter. */
interface CatalogSeam {
  refresh?(options: { force?: boolean; signal?: AbortSignal }): Promise<Map<string, unknown>>
}

/** The `modelSync` service surfaced to UIs: run one refresh round and get the report. */
export interface ModelSyncService {
  syncNow(): Promise<string>
  /** P1d-2: host-service mirrors of the migrate commands (design §14.5). */
  migratePlan?(options?: { adopt?: boolean; rewriteRefs?: RewriteRefMode; pruneUserExtra?: boolean }): Promise<string>
  migrateApply?(args: { planHash?: string; confirmCode?: string; ackManaged?: boolean }): Promise<string>
  migrateRollback?(args: { planHash?: string }): Promise<string>
  migrateStatus?(): Promise<string>
}

/**
 * Default routes to manage when managedRoutes is empty.
 *
 * NOTE (intentional deviation from design doc §5.5): the design suggests
 * dynamically enumerating routes from the llm adapter's provider list, but
 * that requires pi.dev to have been fetched first — unavailable during
 * bootstrap. A static list is the pragmatic fallback; update manually when
 * new routes appear on pi.dev.
 */
const DEFAULT_ROUTES = [
  'opencode-go',
  'zai-coding-cn',
  'minimax-cn',
  'xiaomi-token-plan-cn',
]

/** Default route list — exported for tests that need to iterate the same set
 *  the plugin syncs when `managedRoutes` is empty. Not part of the public
 *  runtime surface; subject to change without notice. */
export const DEFAULT_ROUTES_LIST = DEFAULT_ROUTES

// ---------------------------------------------------------------------------
// P1c go config / dependency helpers (design §6.2.6)
// ---------------------------------------------------------------------------

/** Read a volatile Config leaf, tolerating hosts/tests that hand a plain value. */
function readVolatile<T>(slot: unknown, fallback: T): T {
  if (slot === undefined) return fallback
  if (typeof slot === 'object' && slot !== null && typeof (slot as { get?: unknown }).get === 'function') {
    return (slot as { get(): T }).get()
  }
  return slot as T
}

/**
 * Project the go Config subset for one round. Reads the live volatile refs, so
 * a settings edit takes effect on the next round without a remount. The
 * defensive shape also keeps older/partial fake configs (no `opencode` block)
 * on the default zero-behavior path instead of throwing during apply().
 */
function readGoRuntimeConfig(config: ModelSyncConfigValue): { enabled: boolean; value: GoSyncRuntimeConfig } {
  const raw = config as unknown as Record<string, unknown>
  const opencode = raw.opencode as Record<string, unknown> | undefined
  const go = opencode?.go as Record<string, unknown> | undefined
  const rawRoutes = go?.routes as Record<string, unknown> | undefined
  const routes = Object.fromEntries(
    (Object.keys(GO_SLOT_ROUTES) as GoRouteSlot[]).map((slot) => [
      slot,
      readVolatile(rawRoutes?.[slot], GO_SLOT_ROUTES[slot]),
    ]),
  ) as GoSyncRuntimeConfig['routes']
  return {
    enabled: readVolatile(go?.enabled, false),
    value: {
      enabled: readVolatile(go?.enabled, false),
      ref: readVolatile(go?.ref, deriveKeyRef('opencode-go')),
      modelsUrl: readVolatile(go?.modelsUrl, OPENCODE_GO_MODELS_URL),
      routes,
      pinnedModels: readVolatile(go?.pinnedModels, [] as readonly string[]),
      confirmRemovals: readVolatile(go?.confirmRemovals, 2),
      adoptExisting: readVolatile(go?.adoptExisting, false),
    },
  }
}

/**
 * Project the go scheduling subset (design §6.3). `intervalMinutes` is the go
 * field (default 60, floor 15, enforced by the scheduler); the startup delay is
 * the shared top-level field the design names for startup jitter.
 *
 * `enabled` defaults to false — the design §6.2.6 value, unchanged by P1d-1.
 * Migration zero-write is now enforced independently by routeWriter (§14.6 /
 * §14.7) on every write path, so this default is a product choice, not the
 * only protection. All scheduler paths are still gated by this value.
 */
function readGoSchedulerConfig(config: ModelSyncConfigValue): GoSchedulerConfig {
  const raw = config as unknown as Record<string, unknown>
  const opencode = raw.opencode as Record<string, unknown> | undefined
  const go = opencode?.go as Record<string, unknown> | undefined
  return {
    enabled: readVolatile(go?.enabled, false),
    intervalMinutes: readVolatile(go?.intervalMinutes, OPENCODE_GO_DEFAULT_INTERVAL_MINUTES),
    startupDelaySeconds: readVolatile(raw.startupDelaySeconds, 5),
  }
}

// ---------------------------------------------------------------------------
// P1d-1: own-write reentry marker + migration status reads (design §14.7.2)
// ---------------------------------------------------------------------------

/** Revision-stamped marker of the last settings write this plugin performed. */
interface OwnWriteMarker {
  ns: string
  revision: number
  at: number
}

interface OwnWriteTracker {
  /** Called after a successful settings.mutate, with the post-write revision. */
  record(ns: string): void
  /** True when a document-updated event is the echo of our own write. */
  matches(ns: string, eventRevision?: number): boolean
}

/**
 * Revision-keyed (not time-window-keyed) reentry marker. `readRevision` reads
 * the live descriptor after a mutate, so the marker always holds the revision
 * the host stamped on OUR write; a later event for the same ns+revision can
 * only be that write's echo (§14.7.2 items 1/5). `now` is injected so tests
 * never depend on a wall clock.
 */
function createOwnWriteTracker(
  readRevision: (ns: string) => number | undefined,
  now: () => number,
): OwnWriteTracker {
  let last: OwnWriteMarker | undefined
  const tracker: OwnWriteTracker = {
    record(ns) {
      const revision = readRevision(ns)
      if (revision !== undefined) last = { ns, revision, at: now() }
    },
    matches(ns, eventRevision) {
      if (last === undefined || last.ns !== ns) return false
      if (eventRevision !== undefined) return eventRevision === last.revision
      const current = readRevision(ns)
      return current !== undefined && current === last.revision
    },
  }
  return tracker
}

function settingsRevision(settings: SettingsService | undefined, ns: string): number | undefined {
  return settings?.describe().find((desc) => desc.ns === ns)?.revision
}

export async function apply(ctx: Context, config: ModelSyncConfigValue): Promise<void> {
  // On dsh 0.1.7 the resolved Config arrives as apply()'s second argument:
  // every volatile field is a stable reference (see VolatileRef), so the
  // reads below are live views — no scope.get() and no scope.watch() (both
  // removed from dsh-settings; the hot-reload notification moved to the
  // settings/document-updated event, subscribed at the bottom of apply()).

  // P1d-1: one reentry marker shared by every write path. `rawSettings()` is
  // resolved per call so a host that mounts the settings service after this
  // plugin still works; the thin wrapper records the post-mutate revision for
  // the document-updated reentry check (§14.7.2). Every settings-writing path
  // below goes through `settingsForWrite*` — never a bare ctx.get('settings').
  const rawSettings = (): SettingsService | undefined => ctx.get('settings') as SettingsService | undefined
  const ownWrite = createOwnWriteTracker(
    (ns) => settingsRevision(rawSettings(), ns),
    () => Date.now(),
  )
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

  // B1/H9: one stable profile identity per plugin instance, resolved from the
  // host (profileContext / DSH_PROFILE). Both file-backed stores below scope
  // every shared models-store key with it so two profiles cannot share a
  // migration record or ownership ledger entry. When no identity can be
  // resolved there is NO 'default' collapse: every file-backed ledger path
  // fails closed with an actionable error instead of silently sharing a key.
  const profileKey = resolveProfileKey(ctx)
  const requireScopedProfileKey = (): string => {
    if (profileKey === undefined) throw new Error(PROFILE_IDENTITY_REQUIRED_MESSAGE)
    return profileKey
  }
  // The injection seam is an explicit opt-in (tests / hosts that supply their
  // own scoped store); only the file-backed fallback requires host identity.
  const migrationStore = (): MigrationStateStore =>
    (ctx.get(GO_MIGRATION_STORE_SERVICE) as MigrationStateStore | undefined)
      ?? createModelsStoreMigrationStateStore(undefined, requireScopedProfileKey())
  const ownershipStoreForRound = (): GoOwnershipStore =>
    (ctx.get(GO_OWNERSHIP_STORE_SERVICE) as GoOwnershipStore | undefined)
      ?? createModelsStoreOwnershipStore(undefined, requireScopedProfileKey())
  // O1/C2: the journal lives in the same models-store.json. An injected seam
  // wins (tests use a temp-dir accessor); without a resolved profile identity
  // there is NO journal — never fall back to the real default ~/.dsh from a
  // host/test that supplied no identity (the ledger path fails closed too).
  const journalStoreForRound = (): GoJournalStore | undefined =>
    (ctx.get(GO_JOURNAL_STORE_SERVICE) as GoJournalStore | undefined)
      ?? (profileKey === undefined ? undefined : createModelsStoreJournalStore())

  /**
   * Read current migration status from the persisted record + live settings +
   * (when a key fingerprint is available) the live ownership ledger.
   * `strict` rethrows a record read failure so the §14.7.5 second gate can fail
   * closed with `canWrite-unavailable`; the normal path degrades to "no record"
   * (conservative legacy detection) as before.
   */
  const loadMigrationStatus = async (
    opts: { keyFingerprint?: string; strict?: boolean } = {},
  ): Promise<MigrationStatus> => {
    const desc = rawSettings()?.describe().find((d) => d.ns === 'llm-pi-ai')
    // H9 fail-closed: with no resolvable profile identity the file-backed store
    // factory throws. A non-strict READ degrades to "no record" (gate closed,
    // zero writes) so boot-time status refreshes / isApplying cannot produce an
    // unhandled rejection; strict reads (the per-mutate second gate) rethrow.
    // Every WRITE path still fails closed when it builds its file-backed store.
    // N2: remember an identity-refused file-backed store so the (non-strict)
    // status read can surface it instead of looking like a normal legacy state.
    // The check is on the thrown identity error, not on `profileKey === undefined`
    // alone: an injected-store host has a usable ledger even with no host
    // identity and must NOT get a false "identity unavailable" report.
    let identityUnavailable = false
    let store: MigrationStateStore | undefined
    try {
      store = migrationStore()
    } catch (err) {
      if (opts.strict === true) throw err
      if (err instanceof Error && err.message === PROFILE_IDENTITY_REQUIRED_MESSAGE) identityUnavailable = true
    }
    let record: MigrationRecord | undefined
    try {
      // H4: strict status reads (the per-mutate second gate) use readStrict —
      // a store error must reach the caller as a refusal, never as "no record".
      record = opts.strict === true && store !== undefined && store.readStrict !== undefined
        ? await store.readStrict()
        : await store?.read()
    } catch (err) {
      if (opts.strict === true) throw err
      record = undefined // unreadable ⇒ conservative legacy detection
    }
    const goRoutes = Object.values(readGoRuntimeConfig(config).value.routes ?? {})
    let managedIds: Record<string, string[]> | undefined
    const fp = opts.keyFingerprint
    if (fp !== undefined) {
      let ownership: GoOwnershipStore | undefined
      try {
        ownership = ownershipStoreForRound()
      } catch (err) {
        if (opts.strict === true) throw err
        if (err instanceof Error && err.message === PROFILE_IDENTITY_REQUIRED_MESSAGE) identityUnavailable = true
      }
      // Only routes with a REAL ledger entry join the fingerprint set. The old
      // `<route>: []` filler for configured-but-absent routes disagreed with
      // migrate/onOwnWrite and produced a phantom `fingerprint-healed` on the
      // first healthy round after onboarding.
      managedIds = await goLedgerManagedIds(goRoutes, (route) =>
        ownership === undefined
          ? Promise.resolve(undefined)
          : ownership.read(goOwnershipKey(route, fp)))
    }
    const status = migrationStatusOf(desc, record, goRoutes, managedIds)
    // W1/D6: the go report and `migrate status` must agree on the label for a
    // record this profile cannot claim. Use the SAME helper as migrate status;
    // only when our own scoped read() found no record (B1 isolation). This is
    // label-only: both states already keep the gate closed / write authority
    // none / zero writes, and nothing is claimed or deleted.
    if (record === undefined && store?.unclaimedRecords !== undefined) {
      let unclaimed: UnclaimedMigrationRecord[]
      try {
        unclaimed = await store.unclaimedRecords()
      } catch (err) {
        if (opts.strict === true) throw err
        unclaimed = [] // advisory provenance scan never changes the gate
      }
      const recordState = unclaimedRecordState(unclaimed)
      if (recordState !== undefined) status.state = recordState
    }
    // N2: a non-strict refresh that degraded because no identity was available
    // must be VISIBLE — log the actionable error (covers boot / document-updated
    // refresh where there is no report line) and tag the status so sync reports
    // do not show the normal legacy hint. This changes NO write/fail-closed
    // behavior: the gate is already closed and no store/settings write occurs.
    if (identityUnavailable) {
      status.identityUnavailable = true
      ctx.logger.warn('model-sync: non-strict status refresh degraded — %s', PROFILE_IDENTITY_REQUIRED_MESSAGE)
    }
    // §14.7.4 self-heal: identity matches but the stored full fingerprint is
    // stale because the fingerprint persist failed after settings+ledger landed.
    // Rewrite it in the same queue instead of closing the gate forever.
    if (status.fingerprintHealed && typeof store?.write === 'function') {
      try {
        ctx.logger.info('model-sync: fingerprint-healed (identity matched; stale appliedFingerprint)')
        await store.write({
          ...(record ?? {}),
          appliedManagedIds: managedIds ?? record?.appliedManagedIds,
          appliedFingerprint: status.expectedFingerprint,
        })
        status.appliedFingerprint = status.expectedFingerprint
        status.fingerprintHealed = false
      } catch (err) {
        ctx.logger.warn('model-sync: fingerprint-healed write failed: %s', err instanceof Error ? err.message : String(err))
      }
    }
    return status
  }

  // -----------------------------------------------------------------------
  // Overlay mode sync (existing behavior)
  // -----------------------------------------------------------------------
  const syncOverlay = async (
    config: ModelSyncConfigValue,
    llm: LlmSeam,
    force: boolean,
  ): Promise<string> => {
    const catalog = ctx.get('piAiCatalog') as CatalogSeam | undefined
    if (catalog?.refresh === undefined) {
      // Degradation path (never throws): the overlay needs a hand-patched
      // dsh-llm-pi-ai exposing piAiCatalog.refresh(). Since dsh 0.1.2-alpha.3
      // the patch cannot even apply (it shims settingsNamespace and
      // installSettingsSection, both removed from dsh-settings), and dsh
      // 0.2.1 removed the piAiCatalog seam outright (pi-ai 1.3.0 ModelsStore
      // rework) — so every host now lands here unless it runs the settings
      // mode, which is the supported path.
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
      signal: AbortSignal.timeout(config.refreshTimeoutMs.get()),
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

  // -----------------------------------------------------------------------
  // Settings mode sync (Plan C: fetch → translate → write)
  // -----------------------------------------------------------------------
  const syncSettings = async (
    config: ModelSyncConfigValue,
    force: boolean,
  ): Promise<string> => {
    const settings = settingsForWrite()
    const logger = ctx.logger as unknown as Logger
    const store = loadModelsStore()
    const lines: string[] = []

    // Determine routes to sync
    const managedRoutes = config.managedRoutes.get()
    const routes = managedRoutes.length > 0
      ? [...managedRoutes]
      : DEFAULT_ROUTES

    // P1d-1 single writer: while opencode.go.enabled=true the legacy pi.dev
    // path must NEVER write an `opencode-go*` route — not even in `absent` /
    // `applied` state (that belongs to go sync), and especially not when the
    // migration gate is closed. Login-triggered/manual/auto all funnel through
    // this one loop (design §14.7.1, ADR-008).
    const { value: goCfg } = readGoRuntimeConfig(config)
    const goRouteIds = Object.values(goCfg.routes ?? {})
    const piDevAuthority = { caller: 'pi.dev' as const, goEnabled: goCfg.enabled, goRoutes: goRouteIds }
    let piDevMigration: MigrationStatus | undefined

    const gateDesc = settings?.describe().find((d) => d.ns === 'llm-pi-ai')
    const gateCtx = ctx as RouteCredentialContext
    for (const route of routes) {
      // Single-writer gate before ANY fetch/translate/mutate for go routes.
      // A skip always produces a report line (never silent, §14.7.1).
      if (goCfg.enabled && isGoRoute(route, goRouteIds)) {
        piDevMigration ??= await loadMigrationStatus()
        const decision = routeWriter(route, piDevAuthority, piDevMigration)
        if (decision.decision === 'skip') {
          // N2: an identity-refused ledger is NOT a normal legacy state. Surface
          // the actionable identity hint instead of the generic migration hint.
          const hint = piDevMigration.identityUnavailable === true
            ? `; ${PROFILE_IDENTITY_STATUS_HINT}`
            : (piDevMigration.state === 'absent' || piDevMigration.state === 'applied'
              ? ''
              : `; ${MIGRATION_GATE_HINT}`)
          lines.push(`${route}: skipped — ${decision.reason}${hint}`)
          continue
        }
      }

      // Layer 1 follows llm-pi-ai's resolveApiKey: prefer the credentials seam.
      // Layer 2 follows its authContextFrom(ctx).env(): launch environment,
      // or process.env when the service is absent. Both miss → skip fetch,
      // translate and settings.mutate, naming the missing ref in the report.
      // deriveKeyRef replicates the web UI's conventional reference name.
      // Known gap: after credential removal, a same-name shell export allows
      // writes, but requests with the seam present still get MISSING_CREDENTIAL.
      const gate = await checkRouteCredential(gateCtx, gateDesc, route)
      if (!gate.ok) {
        lines.push(`${route}: skipped — credential ${gate.ref} not configured`)
        continue
      }

      // Fetch from pi.dev — pass force to bypass revalidation throttle (I-5)
      const result = await fetchRemoteCatalog(route, config.refreshTimeoutMs.get(), store, { force })

      if (result.error !== undefined && result.entries.length === 0) {
        lines.push(`${route}: fetch failed (${result.error}); keeping last-good`)
        continue
      }

      if (result.entries.length === 0) {
        lines.push(`${route}: no models from pi.dev; skipped`)
        continue
      }

      // Translate
      const translateOpts: TranslateOptions = {
        keepBuiltinOnly: config.keepBuiltinOnly.get(),
        dropUnserviceable: config.dropUnserviceable.get(),
        dropWarnings: [],
        forceMaxReasoningEffort: config.forceMaxReasoningEffort.get(),
      }

      // For builtin catalog snapshot: we use a mock for now since we can't
      // import pi-ai at runtime. The builtin catalog data is needed for
      // base-matching classification. In a real deployment, this would come
      // from the built-in snapshot file.
      const builtinData = getBuiltinCatalogForRoute(route)

      // Provider-native union: fold the route's first-party /models listing
      // (the fresher source — pi.dev lags; measured 2026-09-22) into the
      // pi.dev result. Additions only, capacities only where the listing
      // states them; any failure degrades to the pi.dev list unchanged so a
      // native hiccup can never lose models.
      let entries = result.entries
      if (config.providerNativeFetch.get() && PROVIDER_NATIVE_ENDPOINTS[route] !== undefined) {
        const apiKey = await resolveRouteCredentialValue(
          ctx as unknown as NativeCredentialContext,
          gateDesc,
          route,
        )
        if (apiKey === undefined) {
          lines.push(`${route}: provider-native skipped — credential value unavailable`)
        } else {
          const native = await fetchProviderNativeModels(route, apiKey, config.refreshTimeoutMs.get())
          if (native.ok) {
            // Base-less synthesis needs the route's one addressable api;
            // unknown or mixed-protocol routes skip synthesis wholesale.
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
        ? getBuiltinOnlyEntries(route, entries, builtinData, config.keepDeprecatedBuiltin.get())
        : undefined

      const translated = translateEntries(
        entries,
        builtinIds,
        builtinData,
        route,
        translateOpts,
        builtinOnlyEntries,
      )

      // Report drops and warnings
      if (translated.dropped.length > 0) {
        for (const w of translated.dropped) {
          lines.push(`${route}: DROPPED ${w.id} — ${w.reason}`)
        }
      }
      if (translated.warnings.length > 0) {
        for (const w of translated.warnings) {
          lines.push(`${route}: DEGRADED ${w.id} — ${w.reason}`)
        }
      }

      // B1: abort detected — skip writer, only warn
      if (translated.aborted) {
        lines.push(`${route}: ABORTED — dropUnserviceable=false and ${translated.dropped.length} entries dropped; settings not written`)
        continue
      }

      // I-6: generate added/removed diff report from current raw models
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

      // Write to settings (change-only, with conflict retry); the store
      // carries the modelOverrides replay/persist (mutual-exclusion fix)
      const syncResult = await syncToSettings(
        settings,
        route,
        translated.entries,
        logger,
        // retranslate callback for conflict retry
        async (newRevision: number) => {
          // Re-translate with same data (the remote data hasn't changed;
          // only the settings revision changed)
          void newRevision // revision is used by the caller
          return translated.entries
        },
        store,
      )

      if (syncResult.wrote) {
        // Detail suffix for the override flows; routes without overrides keep
        // the classic "(wrote)" line byte-for-byte.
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
        // The store failed (corrupt/permission on read, or filesystem on
        // write); settings.models was the authoritative source and stays
        // untouched either way — the user's folded values are preserved.
        lines.push(`${route}: skipped (models-store unavailable; settings untouched)`)
      } else {
        lines.push(`${route}: ${syncResult.reason} (${translated.entries.length} models)`)
      }
    }

    return lines.join('\n')
  }

  // -----------------------------------------------------------------------
  // Unified syncNow
  // -----------------------------------------------------------------------
  /** One-shot guard for the overlay-mode deprecation warning. */
  let overlayDeprecationWarned = false
  const syncNow = async (force: boolean): Promise<string> => {
    // Read the live refs up front; the volatile snapshots are fresh per call.
    const writeMode = config.writeMode.get()
    const managedRoutes = config.managedRoutes.get()
    const routes = managedRoutes.length > 0 ? [...managedRoutes] : DEFAULT_ROUTES

    // Prefer the host's live pi-ai catalog for this round; the frozen
    // snapshot is only the no-host fallback. Without this, keepBuiltinOnly
    // re-emits ids the host's catalog has already dropped. Awaiting keeps the
    // `which`/`npm` probes off the host's event loop (they used to block every
    // surface for ~0.2s per round).
    await refreshLiveCatalog(routes)

    if (writeMode === 'settings') {
      return syncSettings(config, force)
    }

    // Overlay mode (legacy). dsh 0.2.1 removed the piAiCatalog seam (pi-ai
    // 1.3.0 ModelsStore rework), so this mode can no longer refresh anywhere;
    // warn once per process and let the round degrade with its notice.
    if (!overlayDeprecationWarned) {
      overlayDeprecationWarned = true
      ctx.logger.warn(
        "model-sync: writeMode 'overlay' is deprecated — dsh 0.2.1 removed the piAiCatalog seam (pi-ai 1.3.0 ModelsStore rework); switch to the default 'settings' mode",
      )
    }
    const llm = ctx.get('llm') as LlmSeam | undefined
    if (llm === undefined || llm.listProviders === undefined || llm.listModels === undefined) {
      return 'llm service is not available yet; try again shortly.'
    }
    return syncOverlay(config, llm, force)
  }

  // -----------------------------------------------------------------------
  // P1c go round: source → planner → writer, all deps from cordis seams.
  // P1c-2 wraps this in the scheduler below; the round itself still owns no
  // timer and no command registration.
  // -----------------------------------------------------------------------
  const runGoRound = async (options: { adopt?: boolean; signal?: AbortSignal } = {}): Promise<GoSyncRoundResult> => {
    const { value } = readGoRuntimeConfig(config)
    const settings = settingsForWrite()
    const desc = settings?.describe().find((d) => d.ns === 'llm-pi-ai')
    const apiKey = await resolveRouteCredentialValue(
      ctx as unknown as NativeCredentialContext,
      desc,
      'opencode-go',
      value.ref,
    )
    // The ledger is keyed by the same credential fingerprint the source uses;
    // deriving it here lets the status read include the live managed-id set.
    const keyFingerprint = fingerprintKey(typeof apiKey === 'string' ? apiKey.trim() : '')
    const migration = await loadMigrationStatus({ keyFingerprint })
    const ownershipStore = ownershipStoreForRound()
    // The existing models-store accessor already satisfies GoOverrideStorer
    // (read(route).overrides + updateOverrides); the service seam lets tests
    // point both stores at a temp dir instead of the real ~/.dsh.
    const overrideStorer = (ctx.get(GO_OVERRIDE_STORER_SERVICE) as GoOverrideStorer | undefined)
      ?? loadModelsStore()
    return runGoSyncRound({
      settings,
      ownershipStore,
      overrideStorer,
      logger: ctx.logger as unknown as Logger,
      // 0.12.1: the host runtime catalog (fail-closed round when null).
      hostCatalogIds: await resolveHostCatalogIds(ctx),
      // The explicit `adopt` command honours the master switch: disabled means
      // zero writes (design §6.2.6). runGoSyncRound checks `enabled` first.
      config: options.adopt === true ? { ...value, adoptExisting: true } : value,
      apiKey,
      fetchImpl: ctx.get(GO_FETCH_SERVICE) as GoFetchLike | undefined,
      signal: options.signal,
      migration,
      // O1/C2: journal + reconciliation use the same profile/fingerprint as the
      // ledger. Reconciliation runs before the gate inside runGoSyncRound.
      journalStore: journalStoreForRound(),
      profileKey,
      keyFingerprint,
      // §14.7.5: the second gate re-reads the persisted record on each mutate
      // (strict: a failed read skips the route with canWrite-unavailable).
      reloadMigration: () => loadMigrationStatus({ keyFingerprint, strict: true }),
      // §14.7.4: settings → ledger → fingerprint, all through the same
      // models-store queue; only successful own writes reach this callback.
      // H4: NO catch here. A strict read failure (or a read-only store) must
      // reach the writer's recordOwnWrite, which reports
      // settings-written-unaccounted and KEEPS the C2 write-ahead journal so
      // the next round's reconciliation re-commits the record — swallowing the
      // error here made recordOwnWrite report success and delete the journal,
      // leaving the gate drifted with no recovery (the old "self-heal" comment
      // was wrong: fingerprintHealed only fires on an identity MATCH, and this
      // write is exactly what changed the identity).
      onOwnWrite: async (route, managedIds, info) => {
        const store = migrationStore()
        if (typeof store.write !== 'function') {
          throw new Error('migration store is read-only; the migration record cannot be persisted')
        }
        const record = typeof store.readStrict === 'function'
          ? await store.readStrict()
          : await store.read()
        const liveDesc = rawSettings()?.describe().find((d) => d.ns === 'llm-pi-ai')
        const next = ownWriteRecordUpdate({
          record,
          source: liveDesc,
          routes: Object.values(value.routes ?? {}),
          route,
          managedIds,
          unset: info?.unset === true,
        })
        await store.write(next)
      },
    })
  }

  // -----------------------------------------------------------------------
  // P1c-2: async timer + scheduling for the go round (design §6.3 / §14.6).
  // One GoScheduler instance serves BOTH the timer and the manual /model-sync
  // go command, so they share the single-flight lock. Clock and jitter inputs
  // are optional cordis services so tests never arm a real timer.
  // -----------------------------------------------------------------------
  const goTimers: GoSchedulerTimers = (ctx.get(GO_SCHEDULER_TIMERS_SERVICE) as GoSchedulerTimers | undefined) ?? {
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  }
  const goRandom: GoSchedulerRandom = (ctx.get(GO_SCHEDULER_RANDOM_SERVICE) as GoSchedulerRandom | undefined)
    ?? { next: () => Math.random() }
  const goScheduler = new GoScheduler({
    config: () => readGoSchedulerConfig(config),
    timers: goTimers,
    random: goRandom,
    runRound: async ({ adopt, signal }) => {
      const round = await runGoRound({ adopt, signal })
      return {
        ok: round.ok,
        reason: round.reason,
        text: round.text,
        failureKind: round.reason === 'source-failed' && round.source?.error !== undefined
          ? round.source.error.kind
          : undefined,
      }
    },
    report: (text) => {
      for (const line of text.split('\n')) ctx.logger.info('model-sync: %s', line)
    },
    // M-5: drop (never queue) any round while a migration apply holds the routes.
    isApplying: async () => (await loadMigrationStatus()).applying,
  })
  ctx.effect(() => () => goScheduler.dispose(), 'dsh-model-sync: go scheduler dispose')
  // A changed credential invalidates any accumulated backoff: a fixed key must
  // retry on the normal schedule instead of waiting out a capped 6h backoff
  // (design §6.3). The effect scopes the listener to this plugin's lifetime —
  // unload removes it together with the scheduler.
  ctx.effect(() => ctx.on('credentials/reference-updated', (ref: unknown) => {
    if (typeof ref !== 'string') return
    const { value } = readGoRuntimeConfig(config)
    if (ref !== value.ref) return
    goScheduler.resetBackoff()
  }), 'dsh-model-sync: credentials/reference-updated → go backoff reset')
  goScheduler.start()

  // -----------------------------------------------------------------------
  // P1d-2: `/model-sync migrate plan|apply|rollback|status` (design §14.5).
  // plan is pure/read-only; apply carries the consent gate and the single-flight
  // mutex against goScheduler. No auto/startup path reaches any of these.
  // -----------------------------------------------------------------------
  type MigrateEntries = readonly GoModelRecord[] | (() => Promise<readonly GoModelRecord[]> | readonly GoModelRecord[])
  type PublicCatalog = readonly string[] | (() => Promise<readonly string[]> | readonly string[])
  type HostCatalogSource = readonly string[] | null | (() => Promise<readonly string[] | null> | readonly string[] | null)

  /**
   * 0.12.1: the host runtime catalog ids for opencode-go, read live from the
   * host llm adapter (`llm.discoverModels('llm-pi-ai', { provider })` — the
   * adapter answers from its in-memory installed catalog with no network and
   * no credential; that catalog is exactly what the host validates route
   * models against). `null` = unknown: every WRITE path fails closed on it,
   * the read-only diagnostic degrades. Test seam: GO_HOST_CATALOG_SERVICE.
   */
  const resolveHostCatalogIds = async (from: Context): Promise<readonly string[] | null> => {
    const injected = from.get(GO_HOST_CATALOG_SERVICE) as HostCatalogSource | undefined
    if (Array.isArray(injected)) return injected
    if (injected === null) return null
    if (typeof injected === 'function') return await injected()
    const llm = from.get('llm') as HostCatalogLlmSeam | undefined
    const result = await loadHostGoCatalogIds(llm)
    if (!result.ok) {
      from.logger.warn('model-sync: host-catalog-unavailable (%s): %s', result.reason, result.message)
      return null
    }
    return result.ids
  }

  /** Resolve the official listing through an injectable seam (tests: a fixture array). */
  const resolveMigrateEntries = async (
    value: GoSyncRuntimeConfig,
    apiKey: string | undefined,
  ): Promise<readonly GoModelRecord[]> => {
    const injected = ctx.get(GO_MIGRATION_ENTRIES_SERVICE) as MigrateEntries | undefined
    if (Array.isArray(injected)) return injected
    if (typeof injected === 'function') return await injected()
    const source = await fetchGoOfficialModels({
      url: value.modelsUrl,
      apiKey,
      fetchImpl: ctx.get(GO_FETCH_SERVICE) as GoFetchLike | undefined,
      timeoutMs: config.refreshTimeoutMs.get(),
    })
    if (!source.ok) {
      throw new Error(`official opencode-go listing unavailable (${source.error?.kind ?? 'unknown'}); no plan generated`)
    }
    return source.entries
  }

  /**
   * Public-catalog producer for id classification (§14.2): ids the current key
   * cannot serve but that are still official are `unknown-retired`, everything
   * else is `user-extra`. When the public list cannot be fetched the result is
   * `undefined`, which makes the plan mark such ids `unclassified` (never
   * deleted) instead of defaulting them to deletable `user-extra`.
   */
  const resolvePublicCatalogIds = async (
    value: GoSyncRuntimeConfig,
    entries: readonly GoModelRecord[],
  ): Promise<readonly string[] | undefined> => {
    const injected = ctx.get(GO_MIGRATION_PUBLIC_CATALOG_SERVICE) as PublicCatalog | undefined
    if (Array.isArray(injected)) return injected
    if (typeof injected === 'function') return await injected()
    // Offline fixture mode: the injected authorized entries are the only catalog
    // available; deriving ids from them keeps `migrate plan` zero-fetch (V16).
    if (ctx.get(GO_MIGRATION_ENTRIES_SERVICE) !== undefined) return entries.map((entry) => entry.id)
    const result = await fetchGoPublicCatalogIds({
      url: value.modelsUrl,
      fetchImpl: ctx.get(GO_FETCH_SERVICE) as GoFetchLike | undefined,
      timeoutMs: config.refreshTimeoutMs.get(),
    })
    return result.ok ? result.ids : undefined
  }

  const migrateDeps = async (
    target: Context,
    opts: { adopt?: boolean; rewriteRefs?: RewriteRefMode; pruneUserExtra?: boolean } = {},
    needsEntries = true,
  ): Promise<MigrateDeps> => {
    const { value } = readGoRuntimeConfig(config)
    const settings = settingsForWriteFrom(target)
    const desc = settings?.describe().find((d) => d.ns === 'llm-pi-ai')
    const apiKey = await resolveRouteCredentialValue(
      target as unknown as NativeCredentialContext,
      desc,
      'opencode-go',
      value.ref,
    )
    const refWriter = target.get(GO_MIGRATION_REF_WRITER_SERVICE) as
      | ((rewrite: ReferenceRewrite) => Promise<void>) | undefined
    // Keep the pre-action-table evaluation order: the file-backed stores fail
    // closed without a profile identity, and must do so BEFORE any source
    // fetch (D4: no identity ⇒ zero outbound requests, zero writes).
    const ownershipStore = (target.get(GO_OWNERSHIP_STORE_SERVICE) as GoOwnershipStore | undefined)
      ?? ownershipStoreForRound()
    const store = migrationStore()
    // status/rollback never need the official listing: no fetch, no extra I/O.
    const entries = needsEntries ? await resolveMigrateEntries(value, apiKey) : []
    const publicCatalogIds = needsEntries ? await resolvePublicCatalogIds(value, entries) : undefined
    // 0.12.1 (P0): plan/apply need the host runtime catalog (fail-closed
    // without it); status/rollback are read/restore-only and never resolve it.
    // `resolveHostCatalogIds` consults the GO_HOST_CATALOG_SERVICE test seam
    // and falls through to the REAL host llm adapter
    // (`llm.discoverModels('llm-pi-ai', { provider: 'opencode-go' })`) when no
    // seam is injected. There is NO fixture fallback onto the official
    // entries: a production ctx has no seam, and deriving the catalog from the
    // listing itself would silently re-open the 0.12.0 fault (writing ids the
    // running host does not know — incident migrate-go 20261129-114103).
    const hostCatalogIds = needsEntries ? await resolveHostCatalogIds(target) : undefined
    if (needsEntries && hostCatalogIds === null) {
      throw new Error('host runtime catalog unavailable (host-catalog-unavailable): 宿主 llm 目录不可读 — 为避免写入宿主不认识的模型 id，已拒绝规划/写入（fail-closed）')
    }
    const adoptDisabled = ctx.get(GO_MIGRATION_ADOPT_DISABLED_SERVICE) === true
      || settings === undefined || typeof settings.mutate !== 'function'
    return {
      settings,
      ownershipStore,
      migrationStore: store,
      logger: target.logger as unknown as Logger,
      entries,
      publicCatalogIds,
      hostCatalogIds,
      routes: value.routes,
      ref: value.ref,
      keyFingerprint: fingerprintKey(typeof apiKey === 'string' ? apiKey.trim() : ''),
      adopt: opts.adopt,
      adoptDisabled,
      rewriteRefs: opts.rewriteRefs,
      // Config path: go.pinnedModels (readGoRuntimeConfig:361) now reaches plan.
      pinnedModels: value.pinnedModels,
      pruneUserExtra: opts.pruneUserExtra,
      now: Date.now(),
      isSyncInFlight: (ctx.get(GO_MIGRATION_MUTEX_SERVICE) as (() => boolean) | undefined)
        ?? (() => goScheduler.isInFlight),
      applyReferenceRewrite: refWriter,
      // O1/C2: apply/rollback clear this profile's journals so a stale slot
      // cannot re-account settings that the migration just rewrote or undid.
      journalStore: journalStoreForRound(),
      profileKey,
    }
  }

  /** Shared by the slash command and the `modelSync` host service (§14.5). */
  const runMigrate = async (
    args: string[],
    target: Context,
  ): Promise<{ kind: 'success' | 'error'; text: string }> => {
    const usage = [
      'usage: /model-sync migrate plan [--adopt] [--prune-user-extra] [--rewrite-refs=default-model|config]',
      '       /model-sync migrate apply --plan <planHash> --confirm <6-digit-code> --ack-managed',
      '       /model-sync migrate rollback --plan <planHash>',
      '       /model-sync migrate status',
    ].join('\n')
    const action = args[0] ?? 'plan'
    const rest = args.slice(1)
    if (!['plan', 'apply', 'rollback', 'status'].includes(action)) {
      return { kind: 'error', text: `migrate: unknown action '${action}'\n${usage}` }
    }
    // Consent has no bypass: these flags are recognised and rejected explicitly.
    if (rest.some((flag) => flag === '--yes' || flag === '--auto' || flag.startsWith('--yes=') || flag.startsWith('--auto='))) {
      return { kind: 'error', text: 'migrate: --yes/--auto are not supported; apply requires --plan <hash> and --confirm <code>' }
    }
    const flagValue = (name: string): string | undefined => {
      const index = rest.indexOf(name)
      if (index >= 0) return rest[index + 1]
      const inline = rest.find((token) => token.startsWith(`${name}=`))
      return inline?.slice(name.length + 1)
    }
    const planHash = flagValue('--plan')
    const confirmCode = flagValue('--confirm')
    const adopt = rest.includes('--adopt')
    const ackManaged = rest.includes('--ack-managed')
    const pruneUserExtra = rest.includes('--prune-user-extra')
    const rewriteRefsRaw = rest.find((token) => token.startsWith('--rewrite-refs='))?.slice('--rewrite-refs='.length)
    const rewriteRefs = rewriteRefsRaw === 'default-model' || rewriteRefsRaw === 'config'
      ? rewriteRefsRaw as RewriteRefMode
      : undefined

    try {
      if (action === 'status') {
        const deps = await migrateDeps(target, {}, false)
        const report = await migrationStatusReport(deps, { caller: 'go', goEnabled: readGoRuntimeConfig(config).value.enabled })
        return { kind: 'success', text: report.text }
      }
      if (action === 'plan') {
        const deps = await migrateDeps(target, { adopt, rewriteRefs, pruneUserExtra })
        const record = await deps.migrationStore.read().catch(() => undefined)
        // Same pure builder apply uses — the printed table IS the consented one.
        // When adopt is disabled the mode is reported as adopt-disabled and the
        // rows stay conservative; no adopt action can be printed as executable.
        const plan = buildMigrationPlanFromDeps(deps, record)
        return { kind: 'success', text: formatMigrationPlan(plan) }
      }
      if (action === 'apply') {
        const deps = await migrateDeps(target, { adopt, rewriteRefs, pruneUserExtra })
        // Fail-closed fallback (§14.2): reject at the command layer before any
        // write when the per-id action table cannot be executed verbatim.
        if (adopt && deps.adoptDisabled === true) {
          return {
            kind: 'error',
            text: 'migrate apply refused (adopt-disabled): --adopt cannot execute the per-id action table verbatim; use conservative mode; zero writes',
          }
        }
        const result = await applyMigration({ planHash, confirmCode, ackManaged }, deps)
        return { kind: result.ok ? 'success' : 'error', text: result.text }
      }
      // rollback
      const deps = await migrateDeps(target, {}, false)
      const result = await rollbackMigration({ planHash }, deps)
      return { kind: result.ok ? 'success' : 'error', text: result.text }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { kind: 'error', text: `migrate ${action} failed: ${message}` }
    }
  }

  // -----------------------------------------------------------------------
  // One-shot migrate-go deps (design: one command = plan + backup + confirm
  // + apply). Assembled from the same seams migrateDeps reads; the fs subset
  // and the clock are the only new external surfaces, both plain adapters
  // over node:fs/promises and Date here so tests inject their own.
  // -----------------------------------------------------------------------
  const oneShotFs: OneShotFs = {
    readFile: (path) => readFile(path, 'utf8'),
    writeFile: (path, data, mode) => (mode === undefined ? writeFile(path, data) : writeFile(path, data, { mode })),
    rename: (from, to) => rename(from, to),
    unlink: async (path) => { await unlink(path) },
    mkdir: async (path, options) => { await mkdir(path, options) },
    stat: async (path) => {
      const info = await statFd(path).catch(() => undefined)
      return info === undefined ? undefined : { mode: info.mode }
    },
    readdir: async (path) => readdir(path),
    // Backup creation: claim the final name exclusively (O_EXCL `wx` — false
    // when taken, so the caller retries the next sequence suffix), stamp the
    // claim with a recognizable placeholder line, then replace the claimed
    // file atomically via tmp + rename. A crash between claim and rename
    // leaves a self-describing placeholder (review M7) instead of a silent
    // 0-byte file that looks like a real backup; the tmp+rename guarantees the
    // backup content itself is never torn. A failure of the tmp write or the
    // rename releases the claim AND removes the tmp residue.
    writeFileExclusive: async (path, data, mode) => {
      let handle
      try {
        handle = await open(path, 'wx', mode)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
        throw err
      }
      try {
        // The file was created with `mode` by open(wx); the placeholder write
        // keeps that mode — no explicit mode needed here.
        await handle.writeFile('dsh-model-sync: backup claim in progress — crash residue, NOT a backup (safe to delete)\n')
      } finally {
        await handle.close().catch(() => {})
      }
      const tmp = `${path}.tmp-${process.pid}-${exclusiveWriteSeq++}`
      try {
        await writeFile(tmp, data, mode === undefined ? undefined : { mode })
        await rename(tmp, path)
        return true
      } catch (err) {
        await unlink(tmp).catch(() => {}) // remove the tmp residue (review M7)
        await unlink(path).catch(() => {}) // release the claim; nothing was replaced
        throw err
      }
    },
  }
  let exclusiveWriteSeq = 0
  /** Sync-read + atomic-write io for one patch file (describe() is sync). */
  const patchIoFor = (path: string): PatchFileIo => {
    let writeSeq = 0
    return {
      readText: () => readFileSync(path, 'utf8'),
      writeAtomic: async (text) => {
        writeSeq += 1
        const tmp = `${path}.tmp-${process.pid}-${writeSeq}`
        const mode = statSync(path).mode
        try {
          writeFileSync(tmp, text, mode !== undefined ? { mode } : undefined)
          await rename(tmp, path)
        } catch (err) {
          await unlink(tmp).catch(() => {}) // no tmp residue on a failed write (review M7)
          throw err
        }
      },
    }
  }
  const buildOneShotDeps = (target: Context): OneShotDeps => {
    const { value } = readGoRuntimeConfig(config)
    const settings = settingsForWriteFrom(target)
    const desc = settings?.describe().find((item) => item.ns === 'llm-pi-ai')
    const ref = value.ref
    const profile = target.get('profileContext') as { name?: string; dir?: string } | undefined
    const launchEnv = target.get('launchEnvironment') as { get(key: string): { value: string } | undefined } | undefined
    const injectedMutex = target.get(GO_MIGRATION_MUTEX_SERVICE) as (() => boolean) | undefined
    const injectedRefWriter = target.get(GO_MIGRATION_REF_WRITER_SERVICE) as
      | ((rewrite: ReferenceRewrite) => Promise<void>) | undefined
    const pathOverrides = target.get(GO_ONESHOT_PATHS_SERVICE) as GoOneShotPaths | undefined
    return {
      home: pathOverrides?.home ?? resolveDshHome(),
      modelsStorePath: pathOverrides?.modelsStorePath ?? MODELS_STORE_PATH,
      profilesDir: pathOverrides?.profilesDir,
      fs: oneShotFs,
      patchIoFor,
      currentProfile: {
        key: resolveProfileKey(target),
        dir: profile?.dir ?? launchEnv?.get('DSH_PROFILE_DIR')?.value,
      },
      currentSettings: settings,
      hostSettings: rawSettings() as (SettingsService & { update?(ns: string, patch: object): Promise<void> }) | undefined,
      goConfig: {
        routes: value.routes,
        ref,
        pinnedModels: value.pinnedModels,
        adoptDisabled: target.get(GO_MIGRATION_ADOPT_DISABLED_SERVICE) === true
          || settings === undefined || typeof settings.mutate !== 'function',
      },
      resolveCredential: async () => ({
        value: await resolveRouteCredentialValue(
          target as unknown as NativeCredentialContext,
          desc,
          'opencode-go',
          ref,
        ),
        ref,
      }),
      resolveEntries: (apiKey) => resolveMigrateEntries(value, apiKey),
      resolvePublicCatalogIds: (_apiKey, entries) => resolvePublicCatalogIds(value, entries),
      // 0.12.1: the one-shot aborts (zero writes) when the host runtime
      // catalog cannot be read — never fail open onto the full listing.
      resolveHostCatalogIds: () => resolveHostCatalogIds(target),
      resolveAsk: () => {
        try {
          return target.get('userQuestions') as AskServiceShape | undefined
        } catch {
          return undefined
        }
      },
      // File-backed stores scoped per profile in the SAME models-store.json
      // the backup step snapshots. The GO_MIGRATION_STORE_SERVICE /
      // GO_OWNERSHIP_STORE_SERVICE seams are deliberately NOT consulted
      // here: the one-shot needs per-profile scoping, which the injected
      // single-store seams cannot express — the path override below is the
      // test seam instead (tests point it at a temp dir).
      storesFor: (profileKey) => ({
        ownership: createModelsStoreOwnershipStore(pathOverrides?.modelsStorePath, profileKey),
        migration: createModelsStoreMigrationStateStore(pathOverrides?.modelsStorePath, profileKey),
      }),
      journalStore: profileKey === undefined ? undefined : createModelsStoreJournalStore(pathOverrides?.modelsStorePath),
      isSyncInFlight: injectedMutex ?? (() => goScheduler.isInFlight),
      applyReferenceRewrite: injectedRefWriter,
      ...(pathOverrides?.testOnlyOwnershipWriteFaultPrefix !== undefined
        ? { faultOwnershipWriteOnKeyPrefix: pathOverrides.testOnlyOwnershipWriteFaultPrefix }
        : {}),
      logger: target.logger as unknown as Logger,
      now: Date.now,
    }
  }

  /** Auto rounds log the same report the /model-sync command shows. */
  const runAuto = (): void => {
    // A rejected round (service lookups mid-dispose, a refused mutate) must
    // settle here: an unhandled rejection from a timer-driven round would
    // terminate the whole host process, and the auto path has no caller to
    // hand the error to.
    void syncNow(false).then(
      (report) => {
        for (const line of report.split('\n')) ctx.logger.info('model-sync: %s', line)
      },
      (error: unknown) => {
        ctx.logger.warn('model-sync: auto refresh failed: %o', error)
      },
    )
  }

  /** (Re)arm the auto-refresh interval; 0 disarms. */
  const armInterval = (minutes: number): void => {
    if (stopInterval !== undefined) clearInterval(stopInterval)
    stopInterval = undefined
    if (minutes > 0) stopInterval = setInterval(runAuto, minutes * 60_000)
  }
  let stopInterval: ReturnType<typeof setInterval> | undefined
  let startupTimer: ReturnType<typeof setTimeout> | undefined
  // One effect releases whatever timers are live at dispose.
  ctx.effect(() => () => {
    if (stopInterval !== undefined) clearInterval(stopInterval)
    if (startupTimer !== undefined) clearTimeout(startupTimer)
  })

  // Volatile fields are stable references, so the initial arms read them once
  // and the interval keeps working; the hot-reload notification arrives as a
  // settings/document-updated event (the 0.1.7 replacement for scope.watch).
  startupTimer = setTimeout(runAuto, Math.max(0, config.startupDelaySeconds.get() ?? 5) * 1000)
  armInterval(config.intervalMinutes.get() ?? 240)
  ctx.effect(() => ctx.on('settings/document-updated', (ns, revision) => {
    // P1d-1 §14.7.2: if this event is the echo of a settings.mutate we just
    // performed, only refresh status — schedule NO round (the V23 race was a
    // go write echo triggering the legacy pi.dev auto round ~1s later).
    if (ownWrite.matches(ns, typeof revision === 'number' ? revision : undefined)) {
      ctx.logger.info('model-sync: reentry-ignored (ns=%s revision=%s); no round scheduled', ns, revision)
      void loadMigrationStatus() // refresh state only; no timer, no runAuto
      return
    }
    // Only this plugin's own config entry (the bundle-patch id) re-arms timers;
    // the handler is idempotent — the refs already carry the new values, so the
    // next round reads them fresh. A foreign ns (including llm-pi-ai writes by
    // other actors) never schedules a round here.
    if (ns !== OWN_ENTRY_ID) return
    armInterval(config.intervalMinutes.get() ?? 0)
    // §14.7.2 item 2: remove the old "immediate +1s runAuto". Config edits now
    // only re-arm the normal interval; an immediate round needs an explicit
    // /model-sync. (P1c-2 go scheduler still re-arms idempotently.)
    goScheduler.rearm()
    void loadMigrationStatus()
  }), 'dsh-model-sync: settings/document-updated')

  // The modelSync service stays exposed for UIs that want direct access. The
  // /model-sync command itself is registered by this plugin (below) through
  // the shared command registry, which interactive UIs discover on their own.
  ctx.provide('modelSync', {
    syncNow: () => syncNow(true),
    migratePlan: (options) => runMigrate(
      ['plan', ...(options?.adopt === true ? ['--adopt'] : []),
        ...(options?.pruneUserExtra === true ? ['--prune-user-extra'] : []),
        ...(options?.rewriteRefs !== undefined ? [`--rewrite-refs=${options.rewriteRefs}`] : [])],
      ctx,
    ).then((result) => result.text),
    migrateApply: (args) => runMigrate(
      ['apply', ...(args.planHash !== undefined ? ['--plan', args.planHash] : []),
        ...(args.confirmCode !== undefined ? ['--confirm', args.confirmCode] : []),
        ...(args.ackManaged === true ? ['--ack-managed'] : [])],
      ctx,
    ).then((result) => result.text),
    migrateRollback: (args) => runMigrate(
      ['rollback', ...(args.planHash !== undefined ? ['--plan', args.planHash] : [])],
      ctx,
    ).then((result) => result.text),
    migrateStatus: () => runMigrate(['status'], ctx).then((result) => result.text),
  } satisfies ModelSyncService)

  // Register the /model-sync slash command from the plugin itself. The
  // registry is @deepseek-ai/dsh-commands' CommandRuntime ("Plugin-owned
  // human-command registry shared by interactive UI adapters") — registration
  // is global, so every interactive UI lists the command without any UI-side
  // wiring. The registry is an optional peer: the `ctx.inject` sub-fiber stays
  // dormant until the host provides the `commands` service, so hosts without
  // the registry keep every other feature working. A bare `ctx.commands` read
  // without a declared inject throws in cordis 4.
  ctx.inject(['commands'], (cmdCtx) => {
    const commands = (cmdCtx as {
      commands?: { register(definition: CommandDefinition): () => void }
    }).commands
    if (commands?.register === undefined) return
    cmdCtx.effect(() => {
      const definition: CommandDefinition = {
        name: 'model-sync',
        description: 'Force one model-list sync round from the pi.dev gateway into settings; go subcommands: go|status (one full opencode-go round), adopt go; migrate plan|apply|rollback|status (explicit consent only); migrate-go (one-shot full migration with file backups + one confirmation)',
        // GUI clients (@deepseek-ai/dsh-client-ui-commands) only claim the
        // text after `/model-sync ` as command arguments when the definition
        // declares `input`; without it matchEnter treats the whole line as a
        // chat message and the `/` menu can only run the bare command. The
        // host's parseCommand already hands the raw tail to the handler below
        // as rawInput, so declaring the hint is all the plugin side needs.
        // Attachments stay refused (no `attachments: true`) — the handler
        // has no attachment semantics.
        input: {
          hint: 'migrate plan|apply|rollback|status · migrate-go · go|status',
        },
        handler: async (invocation) => {
          const args = invocation.rawInput.trim().split(/\s+/).filter((part) => part.length > 0)
          const [sub, scope] = args
          // P1d-2: migration is the ONLY explicit-consent config writer. It is
          // never auto-triggered and never folded into the pi.dev sync path.
          if (sub === 'migrate') {
            return runMigrate(args.slice(1), cmdCtx)
          }
          // One-shot migrate-go: the full plan → backup → confirm → apply
          // pipeline for the current profile (or --all-profiles). Its consent
          // is the interactive confirmation; apply still passes through the
          // unchanged verifyConsent gate with the computed hash/code.
          if (sub === 'migrate-go') {
            const parsed = parseMigrateGoFlags(args.slice(1))
            if (!parsed.ok) {
              return { kind: 'error', text: parsed.error } satisfies CommandResult
            }
            const flags: MigrateGoFlags = parsed.flags
            try {
              return await runMigrateGoOneShot(
                buildOneShotDeps(cmdCtx),
                flags,
                { agent: invocation.agent, signal: invocation.signal },
              )
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `migrate-go failed: ${message}` } satisfies CommandResult
            }
          }
          // B3 (31 R-4): `eject` is retired — `migrate rollback` is the only
          // rollback entry. Reject the old invocation explicitly so it never
          // falls through to a bare sync (which would write to go routes under
          // a command name the user believed was read-only).
          if (sub === 'eject') {
            return { kind: 'error', text: 'model-sync eject go: retired; use /model-sync migrate rollback --plan <hash>' } satisfies CommandResult
          }
          // Design §7.1 keeps bare `/model-sync` (pi.dev settings sync) exactly
          // as it was. The go subcommands are additive: `go`/`status` run one
          // full go round, `adopt go` runs it with adoption. Status stays the
          // read-only `/opencode-status` command — it is never a write trigger.
          if ((sub === 'go' || sub === 'status' || sub === 'adopt')
            && (scope === undefined || scope === 'go')) {
            try {
              // Route manual rounds through the scheduler so they share the
              // single-flight lock with timer-driven rounds. A second trigger
              // while a round is in flight is skipped and reported (design
              // §14.6), never queued. The report text is the round's own text,
              // unchanged, for real rounds.
              const outcome = await goScheduler.triggerManual({ adopt: sub === 'adopt' })
              // N1: a round that threw (e.g. the file-backed ledger refusing to
              // build without a profile identity) is reported as a scheduler
              // error. It is a real failure — the command must return
              // `kind:'error'` so callers that only read `kind` can detect it;
              // the actionable reason is carried in `text`. Skips (disabled,
              // already-in-flight, migration-applying, disposed) stay success,
              // byte-identical to before.
              const failed = outcome.reason === 'source-failed'
                // oldfox #3: a writer exception is a real failure at the
                // command surface, but a distinct reason from source failure.
                || outcome.reason === 'writer-error'
                || outcome.reason === 'scheduler-error'
                // B4: an abandoned round must be visible as a failure at the
                // command surface too (it is not a successful sync). The reason
                // text carries the actionable "settings changed, next round
                // retries" guidance; no backoff is scheduled for it.
                || outcome.reason === 'settings-changed-during-sync'
                // 0.12.1: the host runtime catalog was unreadable — the round
                // failed closed (zero writes) and the user must see why.
                || outcome.reason === 'host-catalog-unavailable'
                // O1-minimal: failedRoutes (e.g. settings written but the ledger
                // failed) are a real failure even if other routes wrote. Callers
                // that only read `kind` must see `error`; the actionable reason
                // and the new report code are carried in `text`.
                || outcome.reason === 'write-failed'
              return {
                kind: failed ? 'error' : 'success',
                text: outcome.text,
              } satisfies CommandResult
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              return { kind: 'error', text: `model-sync ${sub} failed: ${message}` } satisfies CommandResult
            }
          }
          const ignored = invocation.rawInput.trim().length > 0
            ? 'The sync scope is decided by the model-sync managedRoutes config; the argument is ignored.\n'
            : ''
          try {
            const report = await syncNow(true)
            return { kind: 'success', text: `${ignored}${report}` } satisfies CommandResult
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `${ignored}model-sync failed: ${message}` } satisfies CommandResult
          }
        },
      }
      return commands.register(definition)
    }, 'dsh-model-sync: /model-sync')

    // P0 read-only diagnostic. Parallel to /model-sync (whose behavior is
    // unchanged): fetch the official go listing, compare it with the current
    // profile's opencode-go routes, and print a structured report. This path
    // never calls settings.mutate, never writes credentials, and never edits
    // a profile file — it only reads describe()/credentials.resolve().
    cmdCtx.effect(() => {
      const definition: CommandDefinition = {
        name: 'opencode-status',
        description: 'Read-only diagnostic: compare opencode-go official /v1/models with the current profile routes (no writes)',
        handler: async (invocation) => {
          const token = invocation.rawInput.trim()
          const ignored = token !== '' && token !== 'go'
            ? 'opencode-status: P0 diagnoses opencode-go only; the argument is ignored.\n'
            : ''
          try {
            const desc = (cmdCtx.get('settings') as SettingsService | undefined)?.describe()
              .find((d) => d.ns === 'llm-pi-ai')
            const apiKey = await resolveRouteCredentialValue(
              cmdCtx as unknown as NativeCredentialContext,
              desc,
              'opencode-go',
            )
            // 0.12.1: lag comparison uses the live host runtime catalog (null
            // tolerated — the diagnostic is read-only and degrades instead of
            // failing closed) and the RESOLVED go.routes (M2: custom chat
            // route names are diagnosed correctly).
            const { value: statusGoCfg } = readGoRuntimeConfig(config)
            const hostCatalogIds = await resolveHostCatalogIds(cmdCtx)
            const report = await runGoDiagnostic({ apiKey, descriptor: desc, routes: statusGoCfg.routes, hostCatalogIds })
            return { kind: 'success', text: `${ignored}${formatGoDiagnosticReport(report)}` } satisfies CommandResult
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            return { kind: 'error', text: `${ignored}opencode-status failed: ${message}` } satisfies CommandResult
          }
        },
      }
      return commands.register(definition)
    }, 'dsh-model-sync: /opencode-status')
  })

  // One-time legacy settings import (0.1.5 → 0.1.7 upgrade path, see
  // legacy-import.ts): recover the old `model-sync:` section for hosts where
  // the 0.1.7 one-shot settings.yaml import never carried it over. Wired
  // through ctx.inject(['settings'], …) instead of a direct `ctx.settings`
  // read: a real boot can run apply() before the settings service mounts,
  // and the direct read then silently no-settings'd the import away every
  // boot. The inject callback fires the moment the service exists
  // (immediately when it already does — fake-ctx tests stay synchronous),
  // fire-and-forget so activation never waits on it. Fully contained: any
  // failure only warns and leaves the audit marker unwritten, so the next
  // boot retries; activation never depends on this. The volatile refs read
  // fresh, and the update itself fires settings/document-updated for this
  // entry — the timers armed above with the pre-import value re-arm to it
  // without a restart.
  ctx.inject(['settings'], (sctx) => {
    void runLegacySettingsImport({
      home: resolveDshHome(),
      settings: (sctx as unknown as { settings?: SettingsUpdateSeam }).settings,
      logger: (ctx as unknown as { logger?: LegacyImportLogger }).logger,
      // The volatile refs read fresh, and the update itself fires
      // settings/document-updated for this entry — the timers armed above
      // with the pre-import value re-arm to it without a restart.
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
// Builtin catalog helpers (uses shared snapshot)
// ---------------------------------------------------------------------------

/**
 * Get builtin catalog data for a route: the host's live pi-ai catalog when it
 * can be located, the frozen build-time snapshot otherwise. Live-first is the
 * point — the snapshot rots when the host's bundled pi-ai drops models
 * (grok-4.5 was removed in pi-ai 0.84.4), and a stale keepBuiltinOnly entry
 * gets the whole llm-pi-ai namespace rejected by the alpha line's strict
 * registration.
 */
function getBuiltinCatalogForRoute(route: string): BuiltinModelData[] {
  return getLiveBuiltinCatalogForRoute(route) ?? BUILTIN_CATALOG_SNAPSHOT[route] ?? []
}

/**
 * Get entries from builtin catalog that are not in pi.dev (for keepBuiltinOnly).
 * Returns minimal RemoteCatalogEntry-shaped objects — translateEntries only
 * reads entry.id from these, emitting {id} profiles (I-3).
 *
 * Deprecated snapshot entries (the official default model list dropped them —
 * dsh 0.1.7 removed deepseek-v4-flash / deepseek-v4-flash-vision-exp) are
 * excluded unless `includeDeprecated` opts them back in: a re-emitted retired
 * id is a model the 0.1.7 host no longer resolves. The data itself stays in
 * the snapshot for historical user configurations.
 *
 * Exported for the test suite; not part of the public runtime surface.
 */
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
      && (includeDeprecated || b.deprecated !== true)
    )
    .map((b) => ({
      id: b.id,
      name: b.id,
      api: b.api,
      provider: route,
      baseUrl: '',
      reasoning: false,
      input: ['text'] as string[],
    }))
}

/**
 * Extract raw user-segment models for a route from a settings descriptor (I-6).
 */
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
