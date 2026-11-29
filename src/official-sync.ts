/**
 * Full-ownership Official Sync round engine.
 *
 * Once a profile has migrated a vendor's Builtin Provider into Managed Custom
 * Providers, each sync round:
 *   1. Confirms a profile-scoped OfficialMigrationRecord exists (otherwise no-op).
 *   2. Resolves the API key via the stored `apiKeyEnv` (or adapter fallbacks).
 *   3. Fetches & plans the latest official models via the UpstreamProviderAdapter.
 *   4. On fetch failure or empty result: leaves all settings untouched (last-good).
 *   5. Compares each active Managed Custom Provider structurally against
 *      `llm-pi-ai.user.providers`, writes changed providers, and unsets any
 *      managed Protocol Slot that became empty.
 *
 * @module dsh-model-sync/official-sync
 */

import { diffEntries } from './diff.ts'
import type { SettingsModelProfile } from './translate.ts'
import type { Logger, SettingsDescriptor, SettingsMutationOp, SettingsService } from './writer.ts'
import type { GoFailureKind, GoFetchLike } from './opencode-go-source.ts'
import {
  resolveOfficialAdapter,
  type CompatHintsByProtocol,
  type CustomProviderSpec,
  type OfficialAdapterConfig,
  type UpstreamProviderAdapter,
} from './official-adapter.ts'
import type { ModelHintsByProtocol } from './pi-ai-host.ts'
import type { OfficialMigrationRecord, OfficialMigrationStore } from './official-store.ts'

export interface CredentialsLike {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

export interface LaunchEnvLike {
  get(name: string): { value: string } | undefined
}

export interface OfficialCredentialContext {
  get(name: 'credentials'): CredentialsLike | undefined
  get(name: 'launchEnvironment'): LaunchEnvLike | undefined
  get(name: string): unknown
}

export interface ResolvedCredential {
  ref: string
  value?: string
}

const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Resolve a credential reference value across `ctx.credentials` and
 * `ctx.launchEnvironment` (falling back to `process.env`).
 */
export async function resolveCredentialByRefs(
  ctx: OfficialCredentialContext,
  refs: readonly string[],
): Promise<ResolvedCredential> {
  const uniqueRefs = [...new Set(refs.map((r) => r.trim()).filter((r) => r.length > 0))]
  const credentials = ctx.get('credentials')
  const launchEnv = ctx.get('launchEnvironment')

  for (const ref of uniqueRefs) {
    if (REF_PATTERN.test(ref) && credentials !== undefined) {
      try {
        const resolved = await credentials.resolve(ref)
        if (resolved !== undefined && typeof resolved.value === 'string' && resolved.value.length > 0) {
          return { ref, value: resolved.value }
        }
      } catch {
        // Fall through to launchEnvironment / next ref
      }
    }
    const envEntry = launchEnv !== undefined
      ? launchEnv.get(ref)
      : (process.env[ref] ? { value: process.env[ref]! } : undefined)
    if (envEntry !== undefined && typeof envEntry.value === 'string' && envEntry.value.length > 0) {
      return { ref, value: envEntry.value }
    }
  }

  return { ref: uniqueRefs[0] ?? '' }
}

/** Materialize a CustomProviderSpec into the exact `llm-pi-ai` provider object. */
export function buildCustomProviderValue(spec: CustomProviderSpec): Record<string, unknown> {
  const out: Record<string, unknown> = {
    displayName: spec.displayName,
    api: spec.api,
    baseURL: spec.baseURL,
    apiKeyEnv: spec.apiKeyEnv,
    models: spec.models,
  }
  if (spec.compat !== undefined && Object.keys(spec.compat).length > 0) {
    out.compat = spec.compat
  }
  if (spec.headers !== undefined && Object.keys(spec.headers).length > 0) {
    out.headers = spec.headers
  }
  return out
}

function normalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeJsonValue)
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const child = (value as Record<string, unknown>)[key]
      if (child !== undefined) out[key] = normalizeJsonValue(child)
    }
    return out
  }
  return value
}

export function canonicalDeepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalizeJsonValue(a)) === JSON.stringify(normalizeJsonValue(b))
}

export interface OfficialSyncDeps {
  adapter: UpstreamProviderAdapter
  config: OfficialAdapterConfig
  settings: SettingsService | undefined
  migrationStore: OfficialMigrationStore | undefined
  credentialCtx: OfficialCredentialContext
  logger: Logger
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: GoFetchLike
  detectHostSessionHeader?: () => boolean
  loadPiAiCompatHints?: () => CompatHintsByProtocol
  loadPiAiModelHints?: (dataFiles: readonly string[]) => ModelHintsByProtocol
}

export interface OfficialSyncRoundResult {
  ok: boolean
  changed: boolean
  reason:
    | 'wrote'
    | 'no-change'
    | 'not-migrated'
    | 'no-key'
    | 'source-failed'
    | 'settings-unavailable'
    | 'mutate-rejected'
    | 'conflict-retry-failed'
  text: string
  failureKind?: GoFailureKind
  warnings?: string[]
}

const SETTINGS_CONFLICT = 'SETTINGS_CONFLICT'

function isConflictError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === SETTINGS_CONFLICT
}

function summarizeProviderDiff(
  routeId: string,
  prevSection: Record<string, unknown> | undefined,
  nextModels: SettingsModelProfile[],
  action: 'create' | 'update' | 'remove',
): string {
  if (action === 'remove') return `${routeId}: removed (protocol slot empty)`
  if (action === 'create' || prevSection === undefined || !Array.isArray(prevSection.models)) {
    return `${routeId}: created (${nextModels.length} models)`
  }
  const diff = diffEntries(prevSection.models as SettingsModelProfile[], nextModels)
  const parts: string[] = []
  if (diff.added.length > 0) parts.push(`+${diff.added.join(', +')}`)
  if (diff.removed.length > 0) parts.push(`-${diff.removed.join(', -')}`)
  if (diff.changed.length > 0) parts.push(`~${diff.changed.join(', ~')}`)
  if (parts.length === 0) return `${routeId}: updated provider settings (${nextModels.length} models)`
  return `${routeId}: ${parts.join('; ')} (${nextModels.length} models)`
}

function computeSyncOps(
  llmDesc: SettingsDescriptor,
  defaultModelDesc: SettingsDescriptor | undefined,
  record: OfficialMigrationRecord,
  adapter: UpstreamProviderAdapter,
  config: OfficialAdapterConfig,
  specs: readonly CustomProviderSpec[],
): { ops: SettingsMutationOp[]; lines: string[]; warnings: string[]; nextManagedRoutes: string[] } {
  const currentProviders = (llmDesc.user?.providers as Record<string, unknown> | undefined) ?? {}
  const activeRouteIds = new Set(specs.map((s) => s.routeId))
  const ops: SettingsMutationOp[] = []
  const lines: string[] = []
  const warnings: string[] = []

  for (const spec of specs) {
    const nextObj = buildCustomProviderValue(spec)
    const prevObj = currentProviders[spec.routeId] as Record<string, unknown> | undefined
    if (canonicalDeepEqual(prevObj, nextObj)) {
      lines.push(`${spec.routeId}: up to date (${spec.models.length} models)`)
      continue
    }
    ops.push({ op: 'set', path: ['providers', spec.routeId], value: nextObj })
    lines.push(summarizeProviderDiff(
      spec.routeId,
      prevObj,
      spec.models,
      prevObj === undefined ? 'create' : 'update',
    ))
  }

  const candidateCleanup = new Set<string>([
    ...record.managedRoutes,
    ...Object.values(config.routes),
  ])
  candidateCleanup.delete(adapter.builtinProviderId)

  const defaultProvider = defaultModelDesc?.user?.provider as string | undefined
  for (const routeId of candidateCleanup) {
    if (activeRouteIds.has(routeId)) continue
    if (currentProviders[routeId] === undefined) continue
    ops.push({ op: 'unset', path: ['providers', routeId] })
    lines.push(summarizeProviderDiff(routeId, undefined, [], 'remove'))
    if (defaultProvider === routeId) {
      warnings.push(`warning: agent-default-model points to removed empty slot "${routeId}"; please switch your default model.`)
    }
  }

  const nextManagedRoutes = specs.map((s) => s.routeId)
  return { ops, lines, warnings, nextManagedRoutes }
}

function buildSiblingHint(
  adapter: UpstreamProviderAdapter,
  providers: Record<string, unknown> | undefined,
  action: 'sync' | 'migrate',
): string | undefined {
  if (providers === undefined || adapter.siblingAdapterIds === undefined) return undefined
  for (const siblingId of adapter.siblingAdapterIds) {
    const sibling = resolveOfficialAdapter(siblingId)
    if (sibling === undefined) continue
    const siblingCustomRoutes = Object.values(sibling.defaultSlotRoutes)
    const hasBuiltin = providers[sibling.builtinProviderId] !== undefined
    const hasCustom = siblingCustomRoutes.some((r) => providers[r] !== undefined)
    if (hasBuiltin || hasCustom) {
      const siblingAlias = sibling.aliases[0] ?? sibling.id
      return action === 'sync'
        ? `Hint: found \`${sibling.id}\` in this profile — use \`/model-sync ${siblingAlias}\` or \`/model-sync migrate ${siblingAlias}\`.`
        : `Found existing \`${sibling.id}\` in this profile — did you mean \`/model-sync migrate ${siblingAlias}\`?`
    }
  }
  return undefined
}

export async function runOfficialSyncRound(deps: OfficialSyncDeps): Promise<OfficialSyncRoundResult> {
  const { adapter, config, settings, migrationStore, logger } = deps
  const alias = adapter.aliases[0] ?? adapter.id

  if (migrationStore === undefined) {
    return {
      ok: false,
      changed: false,
      reason: 'not-migrated',
      text: `${adapter.id}: profile identity unavailable — run inside a dsh profile`,
    }
  }

  const record = await migrationStore.read()
  if (record === undefined) {
    const providers = settings?.describe().find((d) => d.ns === 'llm-pi-ai')?.user?.providers as Record<string, unknown> | undefined
    const siblingHint = buildSiblingHint(adapter, providers, 'sync')
    const baseText = `${adapter.id}: not migrated yet — run \`/model-sync migrate ${alias}\` first (zero writes).`
    return {
      ok: false,
      changed: false,
      reason: 'not-migrated',
      text: siblingHint !== undefined ? `${baseText} ${siblingHint}` : baseText,
    }
  }

  const resolvedKey = await resolveCredentialByRefs(
    deps.credentialCtx,
    [record.apiKeyEnv, ...adapter.defaultKeyRefs],
  )
  if (resolvedKey.value === undefined) {
    return {
      ok: false,
      changed: false,
      reason: 'no-key',
      failureKind: 'no-key',
      text: `${adapter.id}: credential ${resolvedKey.ref} not configured — skipped (last-good preserved).`,
    }
  }

  const fetched = await adapter.fetchAndPlan({
    apiKey: resolvedKey.value,
    apiKeyEnv: resolvedKey.ref,
    config,
    timeoutMs: deps.timeoutMs,
    signal: deps.signal,
    fetchImpl: deps.fetchImpl,
    detectHostSessionHeader: deps.detectHostSessionHeader,
    loadPiAiCompatHints: deps.loadPiAiCompatHints,
    loadPiAiModelHints: deps.loadPiAiModelHints,
  })

  if (!fetched.ok || fetched.providers.length === 0) {
    const errMsg = fetched.error?.message ?? 'official listing unavailable or empty'
    return {
      ok: false,
      changed: false,
      reason: 'source-failed',
      failureKind: fetched.failureKind ?? 'transport',
      text: `${adapter.id}: fetch failed (${errMsg}) — kept last-good models.`,
    }
  }

  if (settings === undefined) {
    return {
      ok: false,
      changed: false,
      reason: 'settings-unavailable',
      text: `${adapter.id}: settings service unavailable — skipped.`,
    }
  }

  const applyWithDescriptor = async (): Promise<OfficialSyncRoundResult> => {
    const descs = settings.describe()
    const llmDesc = descs.find((d) => d.ns === 'llm-pi-ai')
    if (llmDesc === undefined) {
      return {
        ok: false,
        changed: false,
        reason: 'settings-unavailable',
        text: `${adapter.id}: llm-pi-ai namespace not registered — skipped.`,
      }
    }
    const defaultModelDesc = descs.find((d) => d.ns === 'agent-default-model')
    const plan = computeSyncOps(llmDesc, defaultModelDesc, record, adapter, config, fetched.providers)
    const allWarnings = [...fetched.warnings, ...plan.warnings]
    const sessionNote = adapter.detectHostSessionHeader !== undefined
      ? (fetched.sessionHeaderApplied ? 'session-header: static fallback' : 'session-header: host-native')
      : undefined
    const noChangeSessionSuffix = sessionNote !== undefined ? `; ${sessionNote}` : ''
    const wroteSessionSuffix = sessionNote !== undefined ? ` (${sessionNote})` : ''

    if (plan.ops.length === 0) {
      if (!canonicalDeepEqual(record.managedRoutes, plan.nextManagedRoutes)) {
        await migrationStore.write({ ...record, managedRoutes: plan.nextManagedRoutes })
      }
      return {
        ok: true,
        changed: false,
        reason: 'no-change',
        warnings: allWarnings,
        text: [
          `${adapter.id}: up to date (${fetched.totalModels} models across ${fetched.providers.length} custom providers${noChangeSessionSuffix})`,
          ...plan.lines,
          ...allWarnings,
        ].join('\n'),
      }
    }

    await settings.mutate('llm-pi-ai', plan.ops, llmDesc.revision)
    if (!canonicalDeepEqual(record.managedRoutes, plan.nextManagedRoutes)) {
      await migrationStore.write({ ...record, managedRoutes: plan.nextManagedRoutes })
    }
    return {
      ok: true,
      changed: true,
      reason: 'wrote',
      warnings: allWarnings,
      text: [
        `${adapter.id}: synced ${fetched.totalModels} models across ${fetched.providers.length} custom providers${wroteSessionSuffix}`,
        ...plan.lines,
        ...allWarnings,
      ].join('\n'),
    }
  }

  try {
    return await applyWithDescriptor()
  } catch (err) {
    if (isConflictError(err)) {
      logger.debug('model-sync: %s settings conflict, retrying once', adapter.id)
      try {
        return await applyWithDescriptor()
      } catch (retryErr) {
        const msg = retryErr instanceof Error ? retryErr.message : String(retryErr)
        return {
          ok: false,
          changed: false,
          reason: isConflictError(retryErr) ? 'conflict-retry-failed' : 'mutate-rejected',
          text: `${adapter.id}: settings write failed after retry (${msg}).`,
        }
      }
    }
    const msg = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      changed: false,
      reason: 'mutate-rejected',
      text: `${adapter.id}: settings validation rejected write (${msg}).`,
    }
  }
}
