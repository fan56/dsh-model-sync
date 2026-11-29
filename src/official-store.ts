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
