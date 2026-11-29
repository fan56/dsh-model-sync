// P1a pure planner: official opencode-go records + current route state +
// ownership ledger → a settings-independent write plan.
//
// Hard boundary (design 07 §6.2.1): this module does no I/O, never calls
// settings.mutate, never touches credentials, and never schedules timers. The
// caller in P1b turns the returned plan into settings operations. Everything
// here is a pure function of its inputs so it can be exercised with offline
// fixtures only.
//
// 0.12.0 single-route (catalog-reuse) shape: the host only reuses pi-ai's
// builtin catalog provider when a route carries no `api` field, and pi-ai
// 1.6.0's opencode-go catalog gives every model its own per-protocol baseUrl —
// so a managed route must never carry `api`/`baseURL`. The plan therefore
// writes ONE route (the `chat` slot route) holding ALL official entries, and
// plans cleanup for the three legacy protocol routes: unset when fully
// plugin-managed, keep+warn when they hold user content. Report 19's per-slot
// api/baseURL tables are gone with the topology they described.

import { createHash } from 'node:crypto'
import type { SettingsModelProfile } from './translate.ts'
import type { GoModelRecord } from './opencode-go-source.ts'
import { deriveKeyRef } from './route-credential.ts'
import { HOST_CATALOG_PROVIDER } from './opencode-go-host-catalog.ts'
import {
  GO_SLOT_ROUTES,
  type GoRouteSlot,
} from './opencode-go-grouping.ts'

// ---------------------------------------------------------------------------
// Static route-field plan (0.12.0 catalog-reuse shape)
// ---------------------------------------------------------------------------

/**
 * Route fields a managed route must carry. `api`/`baseURL` are deliberately
 * ABSENT: writing them makes the host build the provider from the bare
 * PROTOCOLS implementation (missing `x-opencode-session` header → HTTP 400)
 * instead of the pi-ai builtin catalog provider.
 */
export interface GoPlannedRouteFields {
  displayName: string
  apiKeyEnv: string
}

/** The display name planned for the single managed route (F22/13). */
export const GO_DISPLAY_NAME = 'OpenCode Go'

/**
 * Legacy route fields the writer must strip from the managed route (and that
 * old 0.11.x routes carry). They are never part of a written plan.
 */
export const GO_LEGACY_ROUTE_FIELDS = ['api', 'baseURL'] as const

/**
 * Build the planned route fields for the single managed route. `entries` is
 * kept in the signature for symmetry with the migration caller (and future
 * payload-driven fields); with the catalog-reuse shape the fields no longer
 * depend on the payload — the endpoint lives in pi-ai's builtin catalog.
 * `ref` defaults to the P0-derived `OPENCODE_GO_API_KEY`.
 */
export function planGoRouteFields(
  entries: readonly GoModelRecord[],
  ref: string = deriveKeyRef('opencode-go'),
): GoPlannedRouteFields {
  void entries
  return {
    displayName: GO_DISPLAY_NAME,
    apiKeyEnv: ref,
  }
}

// ---------------------------------------------------------------------------
// Model mapping (design §6.1 field mapping)
// ---------------------------------------------------------------------------

/** Effort keys the host schema accepts (mirrors translate.ts THINKING_LEVELS). */
const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

/** Official GoModelRecord → host SettingsModelProfile. `created` never enters. */
export function mapGoModelToProfile(entry: GoModelRecord): SettingsModelProfile {
  const profile: SettingsModelProfile = { id: entry.id }
  if (entry.name.length > 0) profile.name = entry.name
  if (entry.contextWindow !== undefined) profile.contextWindow = entry.contextWindow
  if (entry.maxOutput !== undefined) profile.maxTokens = entry.maxOutput
  if (entry.inputModalities.length > 0) profile.input = [...entry.inputModalities]
  if (entry.reasoning !== undefined && entry.reasoning.efforts.length > 0) {
    const efforts: Record<string, string | null> = {}
    for (const effort of entry.reasoning.efforts) {
      if (THINKING_LEVELS.has(effort)) efforts[effort] = effort
    }
    if (Object.keys(efforts).length > 0) profile.reasoningEfforts = efforts
  }
  return profile
}

// ---------------------------------------------------------------------------
// Ownership ledger (ADR-004: keyed by <route>#<keyFingerprint>)
// ---------------------------------------------------------------------------

export interface GoManagedModel {
  /** Hash of the profile the plugin last wrote for this id. */
  hash: string
}

export interface GoOwnershipEntry {
  /** Route fields the plugin last wrote (used to recognize a fully-owned route). */
  routeFields?: Partial<GoPlannedRouteFields>
  /** Plugin-managed model ids and the hash of their last written profile. */
  managed: Record<string, GoManagedModel>
  /**
   * Raw models present in the route before the plugin first claimed it (design
   * §6.1 / ADR-004). Audit-only: never used as a whole-route write-back.
   * Rollback restores from `preManagedSection` (§14.3), not from this field.
   */
  preManagedSnapshot?: SettingsModelProfile[]
  /**
   * P1d-2: the COMPLETE raw provider section captured before `migrate apply`
   * (all fields — api/baseURL/displayName/apiKeyEnv/models — exactly as found).
   * `null` means the route did not exist before the migration. This is the
   * authoritative rollback target (design §14.3 whole-section snapshot) and is
   * persisted on the same models-store queue as the rest of the ledger entry;
   * unlike the in-progress backup it is NOT released when apply succeeds.
   */
  preManagedSection?: Record<string, unknown> | null
  /**
   * P1d-2: ids `migrate apply` newly introduced on this route (merged desired
   * ids absent from the pre-apply section). Rollback removes these, while ids
   * the user adds after apply are left untouched.
   */
  appliedAddedIds?: string[]
  /**
   * Consecutive successful rounds an id has been absent from the desired set.
   * The planner only flags a deletion-candidate; the writer owns this counter
   * and deletes only once it reaches `confirmRemovals` (design §6.2.4 / V5).
   */
  missing?: Record<string, number>
}

export type GoOwnershipLedger = Readonly<Record<string, GoOwnershipEntry>>

/** Ledger key: one route's ownership is invisible under a different key. */
export function goOwnershipKey(route: string, keyFingerprint: string): string {
  return `${route}#${keyFingerprint}`
}

/** The raw current state of one provider route in settings. */
export interface GoRouteState {
  exists: boolean
  api?: string
  baseURL?: string
  displayName?: string
  apiKeyEnv?: string
  /** Raw models array (no schema defaults applied). */
  models: readonly SettingsModelProfile[]
  /** Ids covered by a non-empty modelOverrides key on this route. */
  overrideIds?: readonly string[]
  /**
   * M1: section keys outside the plugin's known field set (headers, custom
   * user fields, …). A legacy route carrying any of these holds user content
   * the whole-route unset would destroy, so it is never "fully managed".
   */
  unknownKeys?: readonly string[]
}

// ---------------------------------------------------------------------------
// Plan output
// ---------------------------------------------------------------------------

export interface GoRouteConflict {
  slot: GoRouteSlot
  route: string
  field: 'apiKeyEnv'
  expected: string
  actual: string
  reason: string
}

export type GoPlanReportLevel = 'info' | 'warn' | 'error'

export interface GoPlanReportEntry {
  level: GoPlanReportLevel
  /** Stable machine code (e.g. route-conflict, kept-user-owned, legacy-fields-strip). */
  code: string
  route?: string
  slot?: GoRouteSlot
  id?: string
  message: string
}

export interface GoPlannedRoute {
  slot: GoRouteSlot
  route: string
  fields: GoPlannedRouteFields
  /** Complete merged models array, sorted by id (never an empty write — see unset/skip). */
  models: SettingsModelProfile[]
  /** Empty and fully plugin-managed (or superseded legacy): caller should unset providers.<route>. */
  unset: boolean
  /** Conflict, empty main route, or legacy route with user content: write nothing. */
  skip: boolean
}

export interface GoPlanResult {
  routes: GoPlannedRoute[]
  /** Routes the caller should unset (never paired with `models: []`). */
  unsetRoutes: string[]
  conflicts: GoRouteConflict[]
  report: GoPlanReportEntry[]
  /** Shallow copy of the ledger updated only for this key's routes. */
  nextOwnership: Record<string, GoOwnershipEntry>
  /**
   * The mapped desired profiles per route BEFORE the merge with current
   * settings. The writer needs this to do a first-round conservative claim
   * (official desired ∩ current, never ids outside the desired set) — the
   * merged `routes[].models` already contains kept user entries and cannot be
   * used for that distinction.
   */
  desiredByRoute: Record<string, SettingsModelProfile[]>
}

export interface GoPlannerOptions {
  /** sha256(key) first 16 hex from the source result; '-' when no key. */
  keyFingerprint: string
  entries: readonly GoModelRecord[]
  /**
   * Host runtime catalog ids for opencode-go (0.12.1). `undefined` keeps the
   * 0.12.0 behavior (every official entry is desired); an array intersects the
   * desired set with it — ids the host catalog does not know are NOT written
   * (they would make the host reject the whole mutate, fail-closed) and are
   * reported as a single `needs-host-catalog` info line instead.
   */
  hostCatalogIds?: readonly string[]
  /** Current state of the go routes, keyed by route id. */
  currentRoutes: Readonly<Record<string, GoRouteState>>
  ownership: GoOwnershipLedger
  /** go.ref; defaults to P0's deriveKeyRef('opencode-go'). */
  ref?: string
  /** go.routes overrides (default GO_SLOT_ROUTES). */
  routes?: Partial<Record<GoRouteSlot, string>>
  /** go.pinnedModels — protected from deletion (design A4). */
  pinnedModels?: readonly string[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (typeof value !== 'object' || value === null) return value
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    out[key] = canonicalize((value as Record<string, unknown>)[key])
  }
  return out
}

/** Stable hash of a settings profile — the "现值哈希" of the deletion gates. */
export function profileHash(profile: SettingsModelProfile): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(profile))).digest('hex')
}

const OWNERSHIP_FIELDS = ['apiKeyEnv'] as const

/** A current route conflicts only when a field is explicitly set to a different value. */
function detectConflict(
  slot: GoRouteSlot,
  route: string,
  fields: GoPlannedRouteFields,
  current: GoRouteState | undefined,
): GoRouteConflict | undefined {
  if (current === undefined || !current.exists) return undefined
  for (const field of OWNERSHIP_FIELDS) {
    const actual = current[field]
    if (actual !== undefined && actual !== '' && actual !== fields[field]) {
      return {
        slot,
        route,
        field,
        expected: fields[field],
        actual,
        reason: 'existing route field differs from plan; keep name, skip write (design §9.3)',
      }
    }
  }
  return undefined
}

function ownedFieldsMatch(
  owned: GoOwnershipEntry | undefined,
  fields: GoPlannedRouteFields,
): boolean {
  if (owned === undefined || owned.routeFields === undefined) return false
  return OWNERSHIP_FIELDS.every((field) => owned.routeFields![field] === fields[field])
}

// ---------------------------------------------------------------------------
// Planner
// ---------------------------------------------------------------------------

/**
 * Build the write plan. Pure: identical inputs always produce an identical
 * plan (report/order included). No mutation of `options` or its nested values.
 *
 * Topology (0.12.0): ONE managed route (the `chat` slot route) receives ALL
 * official entries; the three legacy protocol routes (msg/resp/google) are
 * cleanup targets — unset when fully plugin-managed, kept with a warn when
 * they hold user content.
 */
export function planGoRoutes(options: GoPlannerOptions): GoPlanResult {
  const ref = options.ref ?? deriveKeyRef('opencode-go')
  const routes: Record<GoRouteSlot, string> = { ...GO_SLOT_ROUTES, ...(options.routes ?? {}) }
  const pinned = new Set(options.pinnedModels ?? [])
  const report: GoPlanReportEntry[] = []
  const conflicts: GoRouteConflict[] = []
  const plannedRoutes: GoPlannedRoute[] = []
  const unsetRoutes: string[] = []
  const nextOwnership: Record<string, GoOwnershipEntry> = { ...options.ownership }
  const desiredByRoute: Record<string, SettingsModelProfile[]> = {}

  const entryById = new Map(options.entries.map((entry) => [entry.id, entry]))
  // 0.12.1 catalog-intersection: ids the host runtime catalog does not know
  // are NEVER desired — the host validates every route model id against its
  // in-memory pi-ai catalog and rejects the whole mutate on one unknown id
  // (fail-closed; incident migrate-go 20261129-114103: beam-free). The full
  // official entry set stays in `entryById` for mapping/reports; the filtered
  // ids are surfaced as one `needs-host-catalog` info line.
  //
  // P1-1 scope: that validation exists ONLY for the route that reuses the
  // builtin catalog — the one NAMED after the catalog provider id
  // (`go.routes.chat === 'opencode-go'`, the default). A custom go.routes.chat
  // name keeps its own api/baseURL (it does not reuse any catalog), so the
  // host never validates its ids against the runtime catalog: the whole
  // restriction (filter, lag report, kept-host-unknown warnings) is off for it.
  const hostSet = options.hostCatalogIds === undefined || routes.chat !== HOST_CATALOG_PROVIDER
    ? undefined
    : new Set(options.hostCatalogIds)
  const lagIds = hostSet === undefined
    ? []
    : options.entries.map((entry) => entry.id).filter((id) => !hostSet.has(id)).sort((a, b) => a.localeCompare(b))
  if (lagIds.length > 0) {
    report.push({
      level: 'info',
      code: 'needs-host-catalog',
      route: routes.chat,
      slot: 'chat',
      message: `host catalog lag: ${lagIds.join(', ')} not written — 官方 listing 有、宿主内置目录没有（宿主侧滞后，非本插件问题）；宿主升级后 sync 自动纳入`,
    })
  }
  // Single-route desired set: every official entry the host catalog knows, in
  // stable id order (0.12.0 behavior when no host catalog was supplied).
  const desiredIds = [...entryById.keys()]
    .filter((id) => hostSet === undefined || hostSet.has(id))
    .sort((a, b) => a.localeCompare(b))

  // --- The single managed route (chat slot) --------------------------------
  const managedSlot: GoRouteSlot = 'chat'
  const managedRoute = routes[managedSlot]
  const current = options.currentRoutes[managedRoute]
  const ledgerKey = goOwnershipKey(managedRoute, options.keyFingerprint)
  const owned = options.ownership[ledgerKey]
  const fields = planGoRouteFields(options.entries, ref)
  desiredByRoute[managedRoute] = []
  // H2: the main route's field conflict, hoisted so the legacy cleanup below
  // can defer while the managed route is not writable.
  let conflictOnMainRoute: GoRouteConflict | undefined

  if (desiredIds.length === 0) {
    const currentModels = current?.models ?? []
    if (current !== undefined && current.exists) {
      // §9.4: an empty main route after a 200 is an upstream anomaly — keep
      // last-good, write nothing.
      plannedRoutes.push({ slot: managedSlot, route: managedRoute, fields, models: [...currentModels], unset: false, skip: true })
      report.push({ level: 'warn', code: 'upstream-empty', route: managedRoute, slot: managedSlot, message: 'main route has no members; kept last-good, no write' })
    }
  } else {
    const conflict = detectConflict(managedSlot, managedRoute, fields, current)
    if (conflict !== undefined) {
      conflicts.push(conflict)
      conflictOnMainRoute = conflict
      report.push({
        level: 'error',
        code: 'route-conflict',
        route: managedRoute,
        slot: managedSlot,
        message: `${managedRoute}.${conflict.field} is ${conflict.actual}, expected ${conflict.expected}`,
      })
    } else {
      const desiredById = new Map<string, SettingsModelProfile>()
      for (const id of desiredIds) {
        const entry = entryById.get(id)
        if (entry !== undefined) desiredById.set(id, mapGoModelToProfile(entry))
      }
      desiredByRoute[managedRoute] = [...desiredById.values()]

      // Catalog-reuse strip notice: a route still carrying the old 0.11.x
      // `api`/`baseURL` fields gets them unset this round (the writer emits
      // the ops; this line explains why in the report). H3 scope: only the
      // builtin catalog provider route may lose api/baseURL — catalog-reuse
      // only exists for it. A custom go.routes.chat name (or a kept legacy
      // custom route) NEEDS api/baseURL to be servable, so it is never
      // stripped (empty-string fields are still garbage the host rejects and
      // are stripped unconditionally by the writer).
      if (managedRoute === HOST_CATALOG_PROVIDER && current !== undefined && current.exists
        && GO_LEGACY_ROUTE_FIELDS.some((field) => current[field] !== undefined)) {
        report.push({
          level: 'info',
          code: 'legacy-fields-strip',
          route: managedRoute,
          slot: managedSlot,
          message: `route ${managedRoute} carries legacy api/baseURL fields; unsetting them so the host reuses the pi-ai builtin catalog provider (catalog-reuse fix)`,
        })
      }

      const currentModels = current?.models ?? []
      const managed = owned?.managed ?? {}
      const nextManaged: Record<string, GoManagedModel> = {}
      const kept: SettingsModelProfile[] = []
      // H5: a KEPT id the host catalog does not know poisons every future
      // mutate of this route (the host rejects the whole models array). The
      // plan never removes user content on its own, so it warns instead — the
      // actionable exits are a custom route (with api/baseURL) or the host
      // upgrade.
      const warnKeptHostUnknown = (id: string): void => {
        if (hostSet === undefined || hostSet.has(id)) return
        report.push({
          level: 'warn',
          code: 'kept-host-unknown',
          route: managedRoute,
          slot: managedSlot,
          id,
          message: `model ${id} kept but not in the host runtime catalog — 宿主可能拒绝本路由的全部写入；请迁移到带 api/baseURL 的自定义路由或等待宿主升级`,
        })
      }

      for (const model of currentModels) {
        const id = model.id
        const desired = desiredById.get(id)
        const record = managed[id]
        const hashMatches = record !== undefined && record.hash === profileHash(model)
        const hasOverride = (current?.overrideIds ?? []).includes(id)
        const isPinned = pinned.has(id)

        if (desired !== undefined) {
          if (record !== undefined && hashMatches) {
            // Plugin-owned and untouched: overwrite with the freshly mapped value.
            const next = desired
            nextManaged[id] = { hash: profileHash(next) }
            kept.push(next)
            report.push({ level: 'info', code: 'overwrote-managed', route: managedRoute, slot: managedSlot, id, message: `refreshed plugin-managed model ${id}` })
          } else {
            // Not in ledger, or hash differs (user edited): keep as-is, never claim.
            kept.push(model)
            if (record !== undefined) nextManaged[id] = record
            report.push({
              level: 'info',
              code: 'kept-user-owned',
              route: managedRoute,
              slot: managedSlot,
              id,
              message: record !== undefined ? `model ${id} was modified; kept user value` : `model ${id} is user-owned; kept`,
            })
            warnKeptHostUnknown(id)
          }
          continue
        }

        // Not desired: the three deletion gates (ADR-005 / §6.2.4).
        if (record !== undefined && hashMatches && !hasOverride && !isPinned) {
          report.push({ level: 'info', code: 'deletion-candidate', route: managedRoute, slot: managedSlot, id, message: `model ${id} passed all three deletion gates` })
          continue
        }
        kept.push(model)
        if (record !== undefined) nextManaged[id] = record
        const code = record === undefined
          ? 'kept-user-owned'
          : !hashMatches
            ? 'kept-modified'
            : hasOverride
              ? 'kept-override'
              : 'kept-pinned'
        report.push({ level: 'info', code, route: managedRoute, slot: managedSlot, id, message: `model ${id} kept (${code}); not removed` })
        warnKeptHostUnknown(id)
      }

      // New desired ids (absent from settings) are added and claimed.
      const currentIds = new Set(currentModels.map((model) => model.id))
      for (const id of desiredIds) {
        if (currentIds.has(id)) continue
        const profile = desiredById.get(id)
        if (profile === undefined) continue
        nextManaged[id] = { hash: profileHash(profile) }
        kept.push(profile)
        report.push({ level: 'info', code: 'added', route: managedRoute, slot: managedSlot, id, message: `added model ${id}` })
      }

      // `desiredIds` is non-empty here, so the merged array is never empty.
      const merged = [...kept].sort((a, b) => a.id.localeCompare(b.id))
      plannedRoutes.push({ slot: managedSlot, route: managedRoute, fields, models: merged, unset: false, skip: false })
      // P1d-2 ownership: inherit the prior entry so migration-period fields
      // (`preManagedSection` / `appliedAddedIds` and any future ones) survive the
      // plan round-trip untouched. The planner never writes or clears these — it
      // only refreshes the fields it owns (routeFields / managed). The go writer
      // applies the same merge when it persists the ledger entry.
      nextOwnership[ledgerKey] = { ...owned, routeFields: fields, managed: nextManaged }
    }
  }

  // --- Legacy protocol routes: cleanup plan ---------------------------------
  // Only on a healthy payload: an anomalous empty listing must not trigger
  // route teardown on top of the upstream anomaly.
  // H2: also NOT while the main route has a field conflict — the writer
  // executes routes independently, and a failed/skipped main-route write must
  // never be followed by legacy unsets (the host validates route REMOVAL
  // against no catalog, so the unsets would succeed and the user's
  // non-chat-protocol models would be gone with the main route unwritten).
  const conflictDeferred = conflictOnMainRoute !== undefined && desiredIds.length > 0
  if (conflictDeferred) {
    report.push({
      level: 'warn',
      code: 'legacy-cleanup-deferred',
      route: managedRoute,
      slot: managedSlot,
      message: `main route ${managedRoute} has a field conflict; legacy route cleanup is deferred to the round that fixes it (H2: never unset legacy routes while the managed route write is not healthy)`,
    })
  }
  if (desiredIds.length > 0 && conflictOnMainRoute === undefined) {
    for (const slot of ['msg', 'resp', 'google'] as const) {
      const route = routes[slot]
      const routeCurrent = options.currentRoutes[route]
      const legacyLedgerKey = goOwnershipKey(route, options.keyFingerprint)
      const legacyOwned = options.ownership[legacyLedgerKey]
      if ((routeCurrent === undefined || !routeCurrent.exists) && legacyOwned === undefined) continue

      const legacyFields = planGoRouteFields(options.entries, ref)
      const currentModels = routeCurrent?.models ?? []
      const managed = legacyOwned?.managed ?? {}
      // Fully managed = the plugin owns every model present (an empty route
      // with a ledger entry counts: it was emptied by a previous round), the
      // recorded ownership fields match this plan, AND the section carries no
      // user content the whole-route unset would destroy (M1): no
      // modelOverrides, no pinned ids, no renamed-away apiKeyEnv, no unknown
      // fields (headers, custom keys).
      const overrideIds = routeCurrent?.overrideIds ?? []
      const unknownKeys = routeCurrent?.unknownKeys ?? []
      const liveApiKeyEnv = routeCurrent?.apiKeyEnv
      const apiKeyEnvUserTouched = liveApiKeyEnv !== undefined
        && liveApiKeyEnv !== '' && liveApiKeyEnv !== legacyFields.apiKeyEnv
      const fullyManaged = legacyOwned !== undefined
        && currentModels.every((model) => {
          const record = managed[model.id]
          return record !== undefined && record.hash === profileHash(model)
        })
        && currentModels.every((model) => !pinned.has(model.id))
        && overrideIds.length === 0
        && unknownKeys.length === 0
        && !apiKeyEnvUserTouched
        && ownedFieldsMatch(legacyOwned, legacyFields)
      if (fullyManaged) {
        plannedRoutes.push({ slot, route, fields: legacyFields, models: [], unset: true, skip: false })
        unsetRoutes.push(route)
        report.push({ level: 'info', code: 'unset-legacy-route', route, slot, message: `legacy route ${route} is superseded by the single managed route and fully plugin-managed; unset` })
        delete nextOwnership[legacyLedgerKey]
      } else {
        plannedRoutes.push({ slot, route, fields: legacyFields, models: [...currentModels], unset: false, skip: true })
        const userContent: string[] = []
        if (currentModels.length > 0) userContent.push(`${currentModels.length} model(s)`)
        if (overrideIds.length > 0) userContent.push(`modelOverrides: ${overrideIds.join(', ')}`)
        if (unknownKeys.length > 0) userContent.push(`custom fields: ${unknownKeys.join(', ')}`)
        if (apiKeyEnvUserTouched) userContent.push(`apiKeyEnv: ${liveApiKeyEnv}`)
        // P3: when pinned ids are the ONLY reason the route stays, say so —
        // otherwise the keep looks unexplained (the fully-managed unset gates
        // would have passed without them).
        const pinnedKept = currentModels.filter((model) => pinned.has(model.id)).map((model) => model.id)
        if (pinnedKept.length > 0) userContent.push(`pinned: ${pinnedKept.join(', ')}`)
        if (userContent.length > 0) {
          report.push({ level: 'warn', code: 'legacy-route-kept', route, slot, message: `legacy route ${route} holds user content (${userContent.join('; ')}); kept as-is (superseded by the single managed route)` })
        }
      }
    }
  }

  return { routes: plannedRoutes, unsetRoutes, conflicts, report, nextOwnership, desiredByRoute }
}
