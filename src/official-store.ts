/**
 * Per-profile persistence for Official Sync migration state in
 * `~/.dsh/models-store.json`.
 *
 * Keys are strictly scoped by `<profileKey>#official-migration:<adapterId>` so
 * multiple dsh profiles sharing the same `models-store.json` never collide or
 * claim another profile's migration state.
 *
 * @module dsh-model-sync/official-store
 */

import { scopedStoreKey } from './opencode-go-profile.ts'
import { loadModelsStore, type ModelsStoreAccessor } from './remote-catalog.ts'

export interface OfficialMigrationRecord {
  version: 2
  adapterId: string
  profileKey: string
  migratedAt: number
  apiKeyEnv: string
  builtinProviderId: string
  managedRoutes: string[]
  /** Complete pre-migration `providers.<builtinProviderId>` section for rollback. */
  previousBuiltinSection: Record<string, unknown>
  /** Pre-existing sections on target custom provider routes before migration (`null` = absent). */
  previousManagedSections?: Record<string, Record<string, unknown> | null>
  /** Pre-migration `agent-default-model` config when migration rewrote it. */
  previousDefaultModel?: Record<string, unknown>
  rewroteDefaultModel?: boolean
}

export interface OfficialMigrationStore {
  read(): Promise<OfficialMigrationRecord | undefined>
  write(record: OfficialMigrationRecord): Promise<void>
  delete(): Promise<void>
}

export function officialMigrationStoreKeyBase(adapterId: string): string {
  return `official-migration:${adapterId}`
}

export function officialMigrationStoreKey(profileKey: string, adapterId: string): string {
  return scopedStoreKey(profileKey, officialMigrationStoreKeyBase(adapterId))
}

function isOfficialMigrationRecord(raw: unknown): raw is OfficialMigrationRecord {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return rec.version === 2
    && typeof rec.adapterId === 'string'
    && typeof rec.profileKey === 'string'
    && typeof rec.apiKeyEnv === 'string'
    && typeof rec.builtinProviderId === 'string'
    && Array.isArray(rec.managedRoutes)
    && rec.previousBuiltinSection !== null
    && typeof rec.previousBuiltinSection === 'object'
    && !Array.isArray(rec.previousBuiltinSection)
}

export function createOfficialMigrationStore(
  accessor: ModelsStoreAccessor,
  profileKey: string,
  adapterId: string,
): OfficialMigrationStore {
  const key = officialMigrationStoreKey(profileKey, adapterId)
  return {
    async read(): Promise<OfficialMigrationRecord | undefined> {
      try {
        const raw = await accessor.readRaw(key)
        return isOfficialMigrationRecord(raw) ? raw : undefined
      } catch {
        return undefined
      }
    },
    async write(record: OfficialMigrationRecord): Promise<void> {
      await accessor.writeRaw(key, record as unknown as Record<string, unknown>)
    },
    async delete(): Promise<void> {
      await accessor.deleteRaw(key)
    },
  }
}

export function createDefaultOfficialMigrationStore(
  profileKey: string,
  adapterId: string,
  storePath?: string,
): OfficialMigrationStore {
  return createOfficialMigrationStore(loadModelsStore(storePath), profileKey, adapterId)
}

export type OfficialMigrateDeclineReason = 'user-declined' | 'unchecked'

export interface OfficialMigratePromptPreference {
  version: 1
  declinedAdapters: Record<string, {
    declinedAt: number
    reason: OfficialMigrateDeclineReason
  }>
}

export interface OfficialMigratePromptStore {
  read(): Promise<OfficialMigratePromptPreference>
  markDeclined(adapterIds: readonly string[], reason: OfficialMigrateDeclineReason, now?: number): Promise<void>
  clearDeclined(adapterId: string): Promise<void>
}

export function officialMigratePromptStoreKey(profileKey: string): string {
  return scopedStoreKey(profileKey, 'official-migrate-prompt')
}

function emptyPromptPreference(): OfficialMigratePromptPreference {
  return { version: 1, declinedAdapters: {} }
}

function normalizePromptPreference(raw: unknown): OfficialMigratePromptPreference {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return emptyPromptPreference()
  }
  const rec = raw as Record<string, unknown>
  if (rec.version !== 1 || rec.declinedAdapters === null || typeof rec.declinedAdapters !== 'object' || Array.isArray(rec.declinedAdapters)) {
    return emptyPromptPreference()
  }
  const declinedAdapters: OfficialMigratePromptPreference['declinedAdapters'] = {}
  for (const [id, entry] of Object.entries(rec.declinedAdapters as Record<string, unknown>)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const e = entry as Record<string, unknown>
    if (
      typeof e.declinedAt === 'number'
      && Number.isFinite(e.declinedAt)
      && (e.reason === 'user-declined' || e.reason === 'unchecked')
    ) {
      declinedAdapters[id] = { declinedAt: e.declinedAt, reason: e.reason }
    }
  }
  return { version: 1, declinedAdapters }
}

export function createOfficialMigratePromptStore(
  accessor: ModelsStoreAccessor,
  profileKey: string,
): OfficialMigratePromptStore {
  const key = officialMigratePromptStoreKey(profileKey)
  return {
    async read(): Promise<OfficialMigratePromptPreference> {
      try {
        const raw = await accessor.readRaw(key)
        return normalizePromptPreference(raw)
      } catch {
        return emptyPromptPreference()
      }
    },
    async markDeclined(
      adapterIds: readonly string[],
      reason: OfficialMigrateDeclineReason,
      now = Date.now(),
    ): Promise<void> {
      const uniqueIds = [...new Set(adapterIds.map((id) => id.trim()).filter((id) => id.length > 0))]
      if (uniqueIds.length === 0) return
      const current = await this.read()
      const next: OfficialMigratePromptPreference = {
        version: 1,
        declinedAdapters: { ...current.declinedAdapters },
      }
      for (const adapterId of uniqueIds) {
        next.declinedAdapters[adapterId] = { declinedAt: now, reason }
      }
      await accessor.writeRaw(key, next as unknown as Record<string, unknown>)
    },
    async clearDeclined(adapterId: string): Promise<void> {
      const current = await this.read()
      if (current.declinedAdapters[adapterId] === undefined) return
      const remaining = { ...current.declinedAdapters }
      delete remaining[adapterId]
      if (Object.keys(remaining).length === 0) {
        await accessor.deleteRaw(key).catch(() => {})
        return
      }
      await accessor.writeRaw(key, {
        version: 1,
        declinedAdapters: remaining,
      } as unknown as Record<string, unknown>)
    },
  }
}

export function createDefaultOfficialMigratePromptStore(
  profileKey: string,
  storePath?: string,
): OfficialMigratePromptStore {
  return createOfficialMigratePromptStore(loadModelsStore(storePath), profileKey)
}

/**
 * Remove legacy v0.11/v0.12 opencode-go migration & ownership ledger keys for
 * `profileKey` after a v0.13 migration succeeds.
 */
export async function cleanupLegacyGoStoreKeys(
  accessor: ModelsStoreAccessor,
  profileKey: string,
  extraRoutes: readonly string[] = [],
): Promise<void> {
  const keys = await accessor.listRawKeys().catch(() => [] as string[])
  const routePrefixes = new Set([
    'opencode-go',
    'opencode-go-msg',
    'opencode-go-resp',
    'opencode-go-google',
    ...extraRoutes,
  ])
  const legacyMigrationKey = `${profileKey}#migration:opencode-go`
  for (const key of keys) {
    if (key === legacyMigrationKey) {
      await accessor.deleteRaw(key).catch(() => {})
      continue
    }
    if (!key.startsWith(`${profileKey}#`)) continue
    const rest = key.slice(profileKey.length + 1)
    const hashIdx = rest.indexOf('#')
    if (hashIdx > 0 && routePrefixes.has(rest.slice(0, hashIdx))) {
      await accessor.deleteRaw(key).catch(() => {})
    }
  }
}
