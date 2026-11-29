/**
 * Generic Upstream Provider Adapter contract and registry for Official Sync.
 *
 * Supported vendors expose an authoritative models API that is mapped into
 * per-protocol Managed Custom Providers, detached from pi-ai's built-in
 * catalog. Providers without an adapter explicitly report unsupported on
 * official sync or migration commands while continuing to use pi.dev on bare
 * `/model-sync`.
 *
 * @module dsh-model-sync/official-adapter
 */

import type { SettingsModelProfile } from './translate.ts'
import type { GoAuthStatus, GoFailureKind, GoFetchLike } from './opencode-go-source.ts'
import type { ModelHintsByProtocol } from './pi-ai-host.ts'
import { opencodeGoAdapter } from './opencode-go-adapter.ts'
import { zaiAdapter, zaiCodingCnAdapter } from './zai-adapter.ts'

export type SessionHeaderMode = 'auto' | 'static' | 'none'

export interface OfficialAdapterConfig {
  intervalMinutes: number
  modelsUrl: string
  sessionHeader: SessionHeaderMode
  routes: Record<string, string>
}

export interface CustomProviderSpec {
  slot: string
  routeId: string
  displayName: string
  api: string
  baseURL: string
  apiKeyEnv: string
  models: SettingsModelProfile[]
  compat?: Record<string, unknown>
  headers?: Record<string, string>
}

export interface OfficialFetchResult {
  ok: boolean
  providers: CustomProviderSpec[]
  activeSlots: string[]
  emptySlots: string[]
  warnings: string[]
  authStatus: GoAuthStatus
  failureKind?: GoFailureKind
  error?: {
    kind: GoFailureKind
    status?: number
    message: string
  }
  observedAt: number
  totalModels: number
  sessionHeaderApplied: boolean
  hostNativeSessionHeader: boolean
}

export type CompatHintsByProtocol = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>>

export interface OfficialFetchOptions {
  apiKey: string
  apiKeyEnv: string
  config: OfficialAdapterConfig
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: GoFetchLike
  /** Test seam: override host native `x-opencode-session` detection. */
  detectHostSessionHeader?: () => boolean
  /** Test seam: override pi-ai compat hints lookup. */
  loadPiAiCompatHints?: () => CompatHintsByProtocol
  /** Test seam: override pi-ai model hints lookup (metadata + compat). */
  loadPiAiModelHints?: (dataFiles: readonly string[]) => ModelHintsByProtocol
}

export interface UpstreamProviderAdapter {
  readonly id: string
  readonly aliases: readonly string[]
  readonly builtinProviderId: string
  readonly siblingAdapterIds?: readonly string[]
  readonly displayName: string
  readonly defaultIntervalMinutes: number
  readonly defaultModelsUrl: string
  readonly defaultKeyRefs: readonly string[]
  readonly slotOrder: readonly string[]
  readonly defaultSlotRoutes: Readonly<Record<string, string>>
  readonly legacyExtraRoutes: readonly string[]
  detectHostSessionHeader?(): boolean
  fetchAndPlan(options: OfficialFetchOptions): Promise<OfficialFetchResult>
}

export const OFFICIAL_ADAPTERS: readonly UpstreamProviderAdapter[] = [
  opencodeGoAdapter,
  zaiCodingCnAdapter,
  zaiAdapter,
]

export function listOfficialAdapters(): readonly UpstreamProviderAdapter[] {
  return OFFICIAL_ADAPTERS
}

export function resolveOfficialAdapter(input: string): UpstreamProviderAdapter | undefined {
  const normalized = input.trim().toLowerCase()
  if (normalized === '') return undefined
  return OFFICIAL_ADAPTERS.find((adapter) =>
    adapter.id.toLowerCase() === normalized
    || adapter.aliases.some((alias) => alias.toLowerCase() === normalized),
  )
}

export function formatUnsupportedProviderError(providerName: string): string {
  const supported = OFFICIAL_ADAPTERS.map((a) => `${a.id} (${a.aliases.join(' / ')})`).join(', ')
  return [
    `Provider "${providerName}" is not supported for official models API sync or migration yet.`,
    `Currently supported: ${supported}.`,
    'Other providers continue to sync from pi.dev via bare `/model-sync`.',
  ].join(' ')
}
