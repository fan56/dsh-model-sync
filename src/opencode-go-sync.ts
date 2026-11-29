// P1c orchestration: one opencode-go sync round = source → planner → writer.
//
// The three layers stay separate (design §6.2.1): the source owns the network
// read, the planner is pure, the writer owns the only settings write path.
// This module adds only glue + report formatting. Every I/O dependency
// (settings, ledger store, override store, fetch, logger) is injected, so the
// whole round can be exercised offline with mocks and a temp-dir store.
//
// No timer lives here (P1c-2 owns scheduling). No command registration lives
// here either (index.ts owns the cordis/command surface). No credentials are
// read here — the caller resolves the key value through the existing cordis
// credential seam and passes it in.

import { GO_SLOT_ROUTES, type GoRouteSlot } from './opencode-go-grouping.ts'
import { goOwnershipKey, planGoRoutes, type GoOwnershipEntry, type GoOwnershipLedger, type GoRouteState } from './opencode-go-planner.ts'
import { fetchGoOfficialModels, type GoFetchLike, type GoSourceResult } from './opencode-go-source.ts'
import {
  writeGoPlan,
  type GoCanWriteDecision,
  type GoOverrideStorer,
  type GoOwnershipStore,
  type GoWriteResult,
} from './opencode-go-writer.ts'
import type { SettingsModelProfile } from './translate.ts'
import type { Logger, SettingsDescriptor, SettingsService } from './writer.ts'
import { routeWriter, type MigrationStatus } from './opencode-go-migration.ts'
import {
  formatReconcileSummary,
  reconcileJournals,
  type GoJournalStore,
  type ReconcileResult,
} from './opencode-go-journal.ts'

/**
 * Cordis service names used only as injection seams. Both are optional:
 * production falls back to the real file store and the global fetch; tests
 * register a temp-dir store / stub fetch under these names to run a full round
 * with zero filesystem writes outside a temp dir and zero network.
 */
export const GO_OWNERSHIP_STORE_SERVICE = 'goOwnershipStore'
export const GO_OVERRIDE_STORER_SERVICE = 'goOverrideStorer'
export const GO_FETCH_SERVICE = 'goFetchImpl'

/** The go subset of the published Config contract (design §6.2.6). */
export interface GoSyncRuntimeConfig {
  /** Master switch (design §6.2.6: false = zero behavior change). */
  enabled: boolean
  ref: string
  modelsUrl: string
  routes: Partial<Record<GoRouteSlot, string>>
  pinnedModels: readonly string[]
  confirmRemovals: number
  adoptExisting: boolean
}

export interface GoRoundDeps {
  settings: SettingsService | undefined
  ownershipStore: GoOwnershipStore
  overrideStorer?: GoOverrideStorer
  logger: Logger
  config: GoSyncRuntimeConfig
  /**
   * Host runtime catalog ids for opencode-go (0.12.1). An ARRAY intersects the
   * desired set with it (ids the host catalog does not know are reported as
   * `needs-host-catalog`, never written). `null` FAILS THE ROUND CLOSED —
   * zero writes — because writing the unverified full listing is exactly how
   * 0.12.0 got the whole mutate rejected by the host. `undefined` (pure unit
   * callers only; production always supplies one of the two) keeps the 0.12.0
   * behavior.
   */
  hostCatalogIds?: readonly string[] | null
  /** Resolved credential VALUE; undefined/empty means no request and no write (V4). */
  apiKey?: string
  /** Injectable network; production falls back to the global fetch in the source. */
  fetchImpl?: GoFetchLike
  /** Deterministic clock for tests. */
  observedAt?: number
  /** Plugin-lifetime signal; aborted mid-round stops the fetch and blocks the writer. */
  signal?: AbortSignal
  /**
   * Current migration status (§14.1). Defaults to `absent` for direct unit
   * callers that only exercise writer mechanics; the production wiring in
   * index.ts always passes the real status read from the settings + record.
   */
  migration?: MigrationStatus
  /**
   * §14.7.5: re-read the PERSISTED migration status for the second gate, called
   * before every mutate. Production passes `loadMigrationStatus`; without it
   * there is NO second gate (pure writer-mechanics callers) — the round-level
   * snapshot is never reused. A failed re-read is reported as
   * `canWrite-unavailable` and skips the route (fail closed).
   */
  reloadMigration?: () => Promise<MigrationStatus>
  /** §14.7.4: forward the post-own-write managed ids to the record persister.
   *  The third argument marks a whole-section unset (ledger key deleted). */
  onOwnWrite?: (route: string, managedIds: string[], info?: { unset: boolean }) => Promise<void>
  /**
   * O1/C2: file-backed write-ahead journal store. With `profileKey` and
   * `keyFingerprint`, the round reconciles surviving journals BEFORE the
   * migration gate (a closed gate must still self-heal). Omitted by pure unit
   * callers — no journal, no reconciliation, pre-C2 behavior.
   */
  journalStore?: GoJournalStore
  /** O1/C2: stable profile key used to scope reconciliation. */
  profileKey?: string
  /** O1/C2: current credential fingerprint; journals stamped with another key
   * are orphans and are discarded, never replayed. */
  keyFingerprint?: string
}

export type GoRoundReason =
  | 'disabled'
  | 'settings-unavailable'
  | 'no-key'
  | 'source-failed'
  // oldfox #3: an unexpected exception inside writeGoPlan is a writer error,
  // not a source failure. Distinct machine-readable reason matching the
  // "writer error" text; the scheduler only backs off on source-failed, so a
  // writer exception keeps normal-interval retry semantics.
  | 'writer-error'
  | 'aborted'
  | 'migration-gate'
  | 'settings-changed-during-sync'
  // 0.12.1: the host runtime catalog could not be read — fail closed, zero
  // writes (never write an unverified listing the host may reject wholesale).
  | 'host-catalog-unavailable'
  // O1-minimal: one or more routes had failedRoutes (including the truthful
  // "settings written but not recorded" case). The command surface reports
  // kind:'error' for it, not a clean success.
  | 'write-failed'
  | 'completed'

export interface GoSyncRoundResult {
  ok: boolean
  reason: GoRoundReason
  source?: GoSourceResult
  write?: GoWriteResult
  /**
   * B4 (31, design §14.7.5): set only when the host settings document revision
   * moved while the official catalog request was in flight, i.e. the round was
   * abandoned before building a plan/writing anything. Machine-readable
   * companion to the user-visible `text` (no write, no ledger/fingerprint).
   */
  settingsChanged?: { beforeRevision: number; afterRevision: number }
  /** O1/C2: outcome of the pre-gate journal reconciliation (when wired). */
  journal?: ReconcileResult
  /** Human-readable lines for `/model-sync` and the auto-round logger. */
  text: string
}

function llmDescriptor(settings: SettingsService | undefined): SettingsDescriptor | undefined {
  return settings?.describe().find((desc) => desc.ns === 'llm-pi-ai')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Raw current state of one route (no schema defaults — hashes must match the writer's). */
function readRouteState(desc: SettingsDescriptor | undefined, route: string): GoRouteState {
  const providers = desc?.user?.providers
  const data = isRecord(providers) ? providers[route] : undefined
  if (!isRecord(data)) return { exists: false, models: [] }
  const models = Array.isArray(data.models) ? data.models as SettingsModelProfile[] : []
  const overrideIds = isRecord(data.modelOverrides) ? Object.keys(data.modelOverrides) : []
  const state: GoRouteState = { exists: true, models, overrideIds }
  for (const field of ['api', 'baseURL', 'displayName', 'apiKeyEnv'] as const) {
    const value = data[field]
    if (typeof value === 'string') state[field] = value
  }
  // M1: keys outside the plugin's known field set are user content (headers,
  // custom config) — a whole-route unset would destroy them, so the planner's
  // fully-managed verdict never fires while any exist.
  const knownFields = new Set(['api', 'baseURL', 'displayName', 'apiKeyEnv', 'models', 'modelOverrides'])
  const unknownKeys = Object.keys(data).filter((key) => !knownFields.has(key))
  if (unknownKeys.length > 0) state.unknownKeys = unknownKeys
  return state
}

/** Round stopped by a plugin-unload abort: last-good settings are untouched. */
function abortedResult(source: GoSourceResult): GoSyncRoundResult {
  return {
    ok: false,
    reason: 'aborted',
    source,
    text: 'opencode-go: round aborted (plugin unload); kept last-good, no settings write',
  }
}

/**
 * B4: the user edited settings while the /v1/models request was in flight.
 * The pre-fetch descriptor is stale, so the round is discarded in full — no
 * settings mutate, no ledger commit, no fingerprint update — and a later round
 * re-reads current settings and retries. Never reuse the stale plan here.
 */
function settingsChangedResult(source: GoSourceResult, beforeRevision: number, afterRevision: number): GoSyncRoundResult {
  return {
    ok: false,
    reason: 'settings-changed-during-sync',
    source,
    settingsChanged: { beforeRevision, afterRevision },
    text: [
      `opencode-go: settings changed during the /v1/models fetch (llm-pi-ai revision ${beforeRevision} -> ${afterRevision}); discarding this round`,
      '  user edits were kept as-is: no settings write, no ownership ledger change, no fingerprint update',
      '  the next round re-reads the current settings and retries normally',
    ].join('\n'),
  }
}

/**
 * B4/N1: the writer detected a settings revision change after the round was
 * validated — the plan went stale. Usually no mutate landed, but a mid-loop
 * race can leave earlier routes already written (S7); in that case report the
 * written and discarded routes explicitly instead of claiming "no settings
 * write". The zero-write wording is kept byte-identical when nothing landed.
 */
function writerSettingsChangedResult(
  source: GoSourceResult,
  beforeRevision: number | undefined,
  afterRevision: number,
  write: GoWriteResult,
): GoSyncRoundResult {
  const landed = write.settingsLandedRoutes
  const discarded = write.routes
    .filter((r) => r.status === 'skipped' && r.reason === 'settings-changed-during-sync')
    .map((r) => r.route)
  const honesty = landed.length === 0
    ? '  user edits were kept as-is: no settings write, no ownership ledger change, no fingerprint update'
    : `  already written this round: [${landed.join(', ')}]; discarded with no settings write: [${discarded.length === 0 ? 'none' : discarded.join(', ')}]; no ownership ledger/fingerprint update for the discarded routes`
  return {
    ok: false,
    reason: 'settings-changed-during-sync',
    source,
    settingsChanged: { beforeRevision: beforeRevision ?? -1, afterRevision },
    text: [
      `opencode-go: settings changed during this sync round (llm-pi-ai revision ${String(beforeRevision)} -> ${afterRevision}); discarding the stale plan`,
      honesty,
      '  the next round re-reads the current settings and retries normally',
    ].join('\n'),
  }
}

/**
 * Read only this key's ledger slots. A slot that cannot be read is treated as
 * absent — the writer then refuses to delete (no hash), the safe direction.
 */
async function readOwnership(
  store: GoOwnershipStore,
  fingerprint: string,
  routes: readonly string[],
): Promise<GoOwnershipLedger> {
  const ledger: Record<string, GoOwnershipEntry> = {}
  for (const route of new Set(routes)) {
    const key = goOwnershipKey(route, fingerprint)
    try {
      const entry = await store.read(key)
      if (entry !== undefined) ledger[key] = entry
    } catch {
      // No ledger for this route this round → never delete.
    }
  }
  return ledger
}

/** One complete go round. Never throws for expected source/store failures. */
export async function runGoSyncRound(deps: GoRoundDeps): Promise<GoSyncRoundResult> {
  const { settings, ownershipStore, logger, config } = deps
  const routes = { ...GO_SLOT_ROUTES, ...(config.routes ?? {}) }
  const desc = llmDescriptor(settings)

  if (!config.enabled) {
    return {
      ok: false,
      reason: 'disabled',
      text: 'opencode-go sync is disabled — set opencode.go.enabled=true to write its routes (design §6.2.6: zero behavior change by default)',
    }
  }

  if (settings === undefined || desc === undefined) {
    return {
      ok: false,
      reason: 'settings-unavailable',
      text: 'opencode-go: skipped — settings service / llm-pi-ai namespace unavailable; no request, no write',
    }
  }

  const apiKey = typeof deps.apiKey === 'string' ? deps.apiKey.trim() : ''
  if (apiKey === '') {
    return {
      ok: false,
      reason: 'no-key',
      text: `opencode-go: skipped — no credential value for ${config.ref}; no /v1/models request sent, no settings write (design V4)`,
    }
  }

  // O1/C2: reconcile BEFORE the migration gate. A crashed first write leaves
  // sections present but no migration record → `legacy-inline` closes the gate
  // forever; reconciliation runs even on that closed-gate round so the record
  // can be re-committed and the gate reopened. It writes only the store/record
  // (never settings) and validates profile scope + key fingerprint per slot.
  let journalResult: ReconcileResult | undefined
  let journalPrefix = ''
  if (deps.journalStore !== undefined && deps.profileKey !== undefined && deps.keyFingerprint !== undefined) {
    journalResult = await reconcileJournals({
      journalStore: deps.journalStore,
      ownershipStore,
      settings,
      profileKey: deps.profileKey,
      keyFingerprint: deps.keyFingerprint,
      logger,
      onRecord: deps.onOwnWrite,
    })
    const summary = formatReconcileSummary(journalResult)
    journalPrefix = [summary, ...journalResult.lines].filter((line) => line.length > 0).join('\n') + '\n'
  }
  const withJournal = (round: GoSyncRoundResult): GoSyncRoundResult =>
    journalPrefix === '' ? round : { ...round, journal: journalResult, text: journalPrefix + round.text }

  // M-4 migration gate + single writer (§14.6 / §14.7, ADR-008). All go routes
  // share one authority decision; when none of them may be written the round
  // short-circuits BEFORE the source fetch (zero side effects, explicit report).
  let migration: MigrationStatus = deps.migration ?? {
    state: 'absent', fingerprint: '', identity: '', applying: false,
    fingerprintHealed: false, expectedFingerprint: '',
  }
  // Reconciliation may have just re-persisted the migration record that was
  // missing when this round's snapshot was taken. Re-read it so a reconciled
  // S1 can reopen the gate in THIS round instead of waiting for another one.
  if ((journalResult?.reconciled.length ?? 0) > 0 && deps.reloadMigration !== undefined) {
    try {
      migration = await deps.reloadMigration()
    } catch {
      // Keep the original snapshot; the next round re-reads it anyway.
    }
  }
  const authority = { caller: 'go' as const, goEnabled: config.enabled, goRoutes: Object.values(routes) }
  const decisions = Object.values(routes).map((route) => ({ route, decision: routeWriter(route, authority, migration) }))
  const blocked = decisions.filter((entry) => entry.decision.decision === 'skip')
  if (blocked.length === decisions.length) {
    return withJournal({
      ok: false,
      reason: 'migration-gate',
      text: [
        'opencode-go: migration gate — zero settings writes, no /v1/models request',
        ...blocked.map(({ route, decision }) => `  [info] ${decision.reason}; route=${route}`),
      ].join('\n'),
    })
  }

  // 0.12.1: fail-closed BEFORE the source fetch (zero side effects, same spirit
  // as the migration gate short-circuit above). Without the host runtime
  // catalog there is no servable write: the 0.12.0 full-listing write is what
  // got rejected by the host in the first place.
  if (deps.hostCatalogIds === null) {
    return withJournal({
      ok: false,
      reason: 'host-catalog-unavailable',
      text: [
        'opencode-go: host runtime catalog unavailable — 本轮 fail-closed 中止，零写入、零请求。',
        '  宿主 llm 服务的 discoverModels 未返回目录（服务缺失/未注册/无 opencode-go catalog）。',
        '  为避免再次写入宿主不认识的模型 id（宿主对整条 mutate fail-closed 拒绝），未做任何写入；目录可用后自动恢复。',
      ].join('\n'),
    })
  }

  // B4 (31, design §14.7.5): snapshot the host settings document revision
  // BEFORE the network wait. This is only a baseline for the post-fetch
  // freshness check below — never a source for the write plan itself.
  const preFetchRevision = desc.revision

  let source: GoSourceResult
  try {
    source = await fetchGoOfficialModels({
      url: config.modelsUrl,
      apiKey,
      fetchImpl: deps.fetchImpl,
      observedAt: deps.observedAt,
      signal: deps.signal,
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return withJournal({ ok: false, reason: 'source-failed', text: `opencode-go: source error — ${message}; no settings write` })
  }

  if (!source.ok) {
    const error = source.error
    return withJournal({
      ok: false,
      reason: 'source-failed',
      source,
      text: `opencode-go: source failed (${error?.kind ?? 'unknown'}${error?.status !== undefined ? ` HTTP ${error.status}` : ''}) — ${error?.message ?? 'unknown error'}; kept last-good, no settings write`,
    })
  }

  // The plugin may be disposed while the source request (or the ownership
  // reads below) is in flight. Never reach the writer after unload (§6.3 卸载).
  if (deps.signal?.aborted) return withJournal(abortedResult(source))

  // B4: re-read the descriptor AFTER the fetch. The plan must describe the
  // settings we are about to write, not the snapshot used to build the
  // request. If the host revision moved during the request window a user edit
  // landed here; writing the pre-fetch plan would silently drop it (no even
  // SETTINGS_CONFLICT, because the writer's own re-read only sees the new
  // revision, not the stale merged models). Discard the whole round instead.
  const freshDesc = llmDescriptor(settings)
  if (freshDesc === undefined) {
    return withJournal({
      ok: false,
      reason: 'settings-unavailable',
      source,
      text: 'opencode-go: llm-pi-ai descriptor disappeared during the fetch; no settings write',
    })
  }
  if (freshDesc.revision !== preFetchRevision) {
    return withJournal(settingsChangedResult(source, preFetchRevision, freshDesc.revision))
  }

  // Plan from the post-fetch descriptor so the write target and the plan are
  // the same object (design §14.7.5). No revision bump → no user edit in the
  // window → the freshly read state is the correct planning input.
  const currentRoutes = Object.fromEntries(
    Object.values(routes).map((route) => [route, readRouteState(freshDesc, route)]),
  )
  const ownership = await readOwnership(ownershipStore, source.keyFingerprint, Object.values(routes))
  const plan = planGoRoutes({
    keyFingerprint: source.keyFingerprint,
    entries: source.entries,
    hostCatalogIds: deps.hostCatalogIds,
    currentRoutes,
    ownership,
    ref: config.ref,
    routes: config.routes,
    pinnedModels: config.pinnedModels,
  })

  // Re-check immediately before the only settings mutation: a dispose that
  // lands during readOwnership/planning must still produce a zero-write round.
  if (deps.signal?.aborted) return withJournal(abortedResult(source))

  // §14.7.5: the second gate ALWAYS re-reads the persisted status on every
  // call — the round-level `migration` snapshot is never reused here. Without
  // a live reader there is no second gate (pure writer-mechanics callers); a
  // failed re-read is fail-closed with a `canWrite-unavailable` report line.
  const reloadMigration = deps.reloadMigration
  const canWrite = reloadMigration === undefined
    ? undefined
    : async (route: string): Promise<GoCanWriteDecision> => {
      try {
        const current = await reloadMigration()
        const decision = routeWriter(route, authority, current)
        // O1-minimal: pass the routeWriter reason through to the writer's skip
        // record/report. Previously every skip collapsed to `route-authority`,
        // hiding the real gate/applying/owner decision that revoked authority.
        return {
          allow: decision.decision === 'write',
          reason: decision.decision === 'skip' ? decision.reason : undefined,
        }
      } catch {
        return { allow: false, reason: 'canWrite-unavailable' }
      }
    }

  let write: GoWriteResult
  try {
    write = await writeGoPlan(plan, {
      settings,
      ownershipStore,
      overrideStorer: deps.overrideStorer,
      logger,
      keyFingerprint: source.keyFingerprint,
      hostCatalogIds: deps.hostCatalogIds,
      confirmRemovals: config.confirmRemovals,
      adoptExisting: config.adoptExisting,
      // B4/N1: the revision this round validated (post-fetch == pre-fetch).
      // The writer re-checks it before every mutate and abandons the whole
      // round if a user edit landed in the gap between here and the write.
      expectedRevision: preFetchRevision,
      canWrite,
      onOwnWrite: deps.onOwnWrite,
      // O1/C2: same journal store + profile scope used by the pre-gate
      // reconciliation, so a surviving slot is written under the key the next
      // round will look for.
      journalStore: deps.journalStore,
      profileKey: deps.profileKey,
    })
  } catch (err) {
    // The source already succeeded above; this is an unexpected writer throw.
    // Keep the truthful text and give it a matching reason instead of lying
    // with `source-failed` (oldfox #3). No failureKind is attached by the
    // scheduler adapter (it is source-only), so no transport/auth backoff is
    // scheduled for a writer exception — the normal interval still retries.
    const message = err instanceof Error ? err.message : String(err)
    return withJournal({
      ok: false,
      reason: 'writer-error',
      source,
      text: `opencode-go: writer error — ${message}; settings state is whatever landed before the error`,
    })
  }

  // B4/N1: the writer abandoned the round because settings changed after
  // validation. Do NOT expose a `completed` write or a half-plan here — report
  // the same zero-write reason as the fetch-window guard.
  if (write.settingsChanged !== undefined) {
    return withJournal(writerSettingsChangedResult(
      source,
      write.settingsChanged.expectedRevision,
      write.settingsChanged.actualRevision,
      write,
    ))
  }

  // O1-minimal: a round with failedRoutes is never a clean `completed` success,
  // even though some routes may have written settings. The command surface maps
  // this reason to kind:'error'. (Only source failures back off — see scheduler.)
  const hasFailedRoutes = write.failedRoutes.length > 0
  return withJournal({
    ok: !hasFailedRoutes,
    reason: hasFailedRoutes ? 'write-failed' : 'completed',
    source,
    write,
    text: formatGoRoundReport(source, write),
  })
}

/** Stable, testable report text: source summary, per-route outcome, plan notes. */
export function formatGoRoundReport(source: GoSourceResult, write: GoWriteResult): string {
  const lines: string[] = [
    `opencode-go: source ok (${source.entries.length} models, key=${source.keyFingerprint}, hash=${(source.payloadHash ?? '').slice(0, 12)})`,
  ]
  for (const status of write.routes) {
    lines.push(`  ${status.route}: ${status.status}${status.reason !== undefined ? ` (${status.reason})` : ''}`)
  }
  for (const entry of write.report) {
    lines.push(`  [${entry.level}] ${entry.code}${entry.route !== undefined ? ` ${entry.route}` : ''}${entry.id !== undefined ? `/${entry.id}` : ''}: ${entry.message}`)
  }
  if (write.writtenRoutes.length === 0 && write.failedRoutes.length === 0) {
    lines.push('  no settings changes')
  }
  return lines.join('\n')
}
