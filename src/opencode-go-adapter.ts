/**
 * OpenCode Go Upstream Provider Adapter.
 *
 * Maps OpenCode Go's official `/v1/models` listing into up to four
 * protocol-specific Managed Custom Providers (`opencode-go-chat`,
 * `opencode-go-msg`, `opencode-go-resp`, `opencode-go-google`).
 *
 * Rules:
 * - Official `/v1/models` is 100% the source of truth — never intersect with
 *   or filter against the host's bundled pi-ai catalog.
 * - Multi-protocol models are assigned to a single Protocol Slot using
 *   `recommended_api` (with deterministic priority fallback) to avoid duplicate
 *   entries across providers.
 * - Optional pi-ai compat hints are strictly filtered by dsh-llm-pi-ai's
 *   offered compat keys per wire protocol (withheld keys are never written).
 * - `sessionHeader: 'auto'` probes the running host's `@earendil-works/pi-ai`
 *   for `getOpenCodeSessionHeaders` and injects a static `x-opencode-session`
 *   header only when the running host lacks native per-session injection.
 *
 * @module dsh-model-sync/opencode-go-adapter
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { SettingsModelProfile } from './translate.ts'
import {
  OPENCODE_GO_DEFAULT_INTERVAL_MINUTES,
  OPENCODE_GO_MODELS_URL,
  fetchGoOfficialModels,
  type GoModelRecord,
} from './opencode-go-source.ts'
import type {
  CompatHintsByProtocol,
  CustomProviderSpec,
  OfficialFetchOptions,
  OfficialFetchResult,
  UpstreamProviderAdapter,
} from './official-adapter.ts'
import {
  filterOfferedCompat,
  loadPiAiModelHints,
  resolveHostPiAiRoots,
} from './pi-ai-host.ts'

export { filterOfferedCompat }

export type OpenCodeGoSlot = 'chat' | 'msg' | 'resp' | 'google'

export const OPENCODE_GO_SLOTS: readonly OpenCodeGoSlot[] = ['chat', 'msg', 'resp', 'google']

export const OPENCODE_GO_SLOT_ROUTES: Readonly<Record<OpenCodeGoSlot, string>> = {
  chat: 'opencode-go-chat',
  msg: 'opencode-go-msg',
  resp: 'opencode-go-resp',
  google: 'opencode-go-google',
}

interface SlotDefinition {
  slot: OpenCodeGoSlot
  displayName: string
  api: string
  defaultBaseUrl: string
  routeCompat?: Record<string, unknown>
}

const SLOT_DEFINITIONS: Readonly<Record<OpenCodeGoSlot, SlotDefinition>> = {
  chat: {
    slot: 'chat',
    displayName: 'OpenCode Go (Chat)',
    api: 'openai-completions',
    defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
    routeCompat: {
      supportsStore: false,
      maxTokensField: 'max_tokens',
    },
  },
  msg: {
    slot: 'msg',
    displayName: 'OpenCode Go (Messages)',
    api: 'anthropic-messages',
    defaultBaseUrl: 'https://opencode.ai/inference/go/anthropic',
  },
  resp: {
    slot: 'resp',
    displayName: 'OpenCode Go (Responses)',
    api: 'openai-responses',
    defaultBaseUrl: 'https://opencode.ai/inference/go/openai/v1',
  },
  google: {
    slot: 'google',
    displayName: 'OpenCode Go (Google)',
    api: 'google-generative-ai',
    defaultBaseUrl: 'https://opencode.ai/inference/go/google/v1beta',
  },
}

const PROTOCOL_TO_SLOT: Readonly<Record<string, OpenCodeGoSlot>> = {
  'chat-completions': 'chat',
  messages: 'msg',
  responses: 'resp',
  'generate-content': 'google',
  interactions: 'google',
}

const PROTOCOL_PRIORITY: readonly string[] = [
  'chat-completions',
  'messages',
  'responses',
  'generate-content',
  'interactions',
]

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export const OPENCODE_STATIC_SESSION_HEADERS: Readonly<Record<string, string>> = {
  'x-opencode-session': 'dsh-opencode-go',
}

export const DEFAULT_GO_FALLBACK_REASONING_EFFORTS: Readonly<Record<string, string | null>> = {
  off: null,
  low: 'low',
  high: 'high',
  max: 'max',
}

/**
 * Normalize an official `base_url` for the target wire protocol.
 * `anthropic-messages` appends `/v1/messages` internally, so a trailing `/v1`
 * from `/v1/models` must be stripped.
 */
export function normalizeSlotBaseUrl(api: string, rawBaseUrl: string | undefined, fallback: string): string {
  const candidate = typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
    ? rawBaseUrl.trim().replace(/\/+$/, '')
    : fallback
  if (api === 'anthropic-messages') {
    return candidate.replace(/\/v1$/, '')
  }
  return candidate
}

/** Choose the single protocol + slot for an official model entry. */
export function pickOfficialProtocol(entry: GoModelRecord): { protocol: string; slot: OpenCodeGoSlot } | undefined {
  if (entry.recommendedProtocol !== undefined && entry.protocols.includes(entry.recommendedProtocol)) {
    const slot = PROTOCOL_TO_SLOT[entry.recommendedProtocol]
    if (slot !== undefined) return { protocol: entry.recommendedProtocol, slot }
  }
  for (const candidate of PROTOCOL_PRIORITY) {
    if (entry.protocols.includes(candidate)) {
      const slot = PROTOCOL_TO_SLOT[candidate]
      if (slot !== undefined) return { protocol: candidate, slot }
    }
  }
  for (const candidate of entry.protocols) {
    const slot = PROTOCOL_TO_SLOT[candidate]
    if (slot !== undefined) return { protocol: candidate, slot }
  }
  return undefined
}

/** Map one normalized official record to a Custom Provider model profile. */
export function mapGoRecordToCustomProfile(
  entry: GoModelRecord,
  api: string,
  compatHint?: Readonly<Record<string, unknown>>,
): SettingsModelProfile {
  const profile: SettingsModelProfile = { id: entry.id }
  if (entry.name.length > 0) profile.name = entry.name
  if (entry.contextWindow !== undefined) profile.contextWindow = entry.contextWindow
  const effectiveContext = entry.contextWindow ?? 1_000_000
  if (entry.maxOutput !== undefined && entry.maxOutput < effectiveContext) {
    profile.maxTokens = entry.maxOutput
  }
  if (entry.inputModalities.length > 0) {
    profile.input = [...entry.inputModalities]
  }
  if (entry.reasoning?.supported === true && entry.reasoning.efforts.length > 0) {
    const efforts: Record<string, string | null> = {}
    let hasNonOffLevel = false
    for (const rawEffort of entry.reasoning.efforts) {
      if (!THINKING_LEVELS.has(rawEffort)) continue
      if (rawEffort === 'off') {
        efforts.off = null
      } else {
        efforts[rawEffort] = rawEffort
        hasNonOffLevel = true
      }
    }
    if (hasNonOffLevel) {
      profile.reasoningEfforts = efforts
    }
  }
  if (profile.reasoningEfforts === undefined) {
    profile.reasoningEfforts = { ...DEFAULT_GO_FALLBACK_REASONING_EFFORTS }
  }
  const compat = filterOfferedCompat(api, compatHint)
  if (compat !== undefined) {
    profile.compat = compat as SettingsModelProfile['compat']
  }
  return profile
}

/**
 * Detect whether the running host's `@earendil-works/pi-ai` exports
 * `getOpenCodeSessionHeaders` (added in pi-ai 1.6.0, which automatically
 * injects `x-opencode-session` for Custom Providers targeting `opencode.ai`).
 * Fail-safe: returns `false` if unsure, so older Desktop builds receive the
 * static header fallback instead of hitting HTTP 400.
 */
export function detectHostOpenCodeSessionSupport(): boolean {
  const roots = resolveHostPiAiRoots()
  const runningRoot = roots[0]
  if (runningRoot === undefined) return false
  const identityPath = join(runningRoot, 'dist', 'utils', 'identity.js')
  if (!existsSync(identityPath)) return false
  try {
    const content = readFileSync(identityPath, 'utf8')
    return content.includes('getOpenCodeSessionHeaders')
  } catch {
    return false
  }
}

/**
 * Load optional per-model compat hints from the host's pi-ai
 * `opencode-go.json` data file (never used to filter models).
 */
export function loadDefaultPiAiCompatHints(): CompatHintsByProtocol {
  const hints = loadPiAiModelHints(['opencode-go.json'])
  const out: Record<string, Record<string, Record<string, unknown>>> = {}
  for (const [api, byId] of Object.entries(hints)) {
    const compatById: Record<string, Record<string, unknown>> = {}
    for (const [id, hint] of Object.entries(byId)) {
      if (hint.compat !== undefined) {
        compatById[id] = hint.compat
      }
    }
    if (Object.keys(compatById).length > 0) {
      out[api] = compatById
    }
  }
  return out
}

export const opencodeGoAdapter: UpstreamProviderAdapter = {
  id: 'opencode-go',
  aliases: ['go', 'opencode-go'],
  builtinProviderId: 'opencode-go',
  displayName: 'OpenCode Go',
  defaultIntervalMinutes: OPENCODE_GO_DEFAULT_INTERVAL_MINUTES,
  defaultModelsUrl: OPENCODE_GO_MODELS_URL,
  defaultKeyRefs: ['OPENCODE_GO_API_KEY', 'OPENCODE_API_KEY'],
  slotOrder: OPENCODE_GO_SLOTS,
  defaultSlotRoutes: OPENCODE_GO_SLOT_ROUTES,
  legacyExtraRoutes: ['opencode-go-msg', 'opencode-go-resp', 'opencode-go-google'],
  detectHostSessionHeader: detectHostOpenCodeSessionSupport,

  async fetchAndPlan(options: OfficialFetchOptions): Promise<OfficialFetchResult> {
    const source = await fetchGoOfficialModels({
      url: options.config.modelsUrl || OPENCODE_GO_MODELS_URL,
      apiKey: options.apiKey,
      timeoutMs: options.timeoutMs,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    })

    const hostNativeSessionHeader = (options.detectHostSessionHeader ?? detectHostOpenCodeSessionSupport)()
    const shouldAddStaticHeader = options.config.sessionHeader === 'static'
      || (options.config.sessionHeader === 'auto' && !hostNativeSessionHeader)

    if (!source.ok) {
      return {
        ok: false,
        providers: [],
        activeSlots: [],
        emptySlots: [...OPENCODE_GO_SLOTS],
        warnings: [],
        authStatus: source.authStatus,
        failureKind: source.error?.kind,
        error: source.error,
        observedAt: source.observedAt,
        totalModels: 0,
        sessionHeaderApplied: shouldAddStaticHeader,
        hostNativeSessionHeader,
      }
    }

    const compatHints = (options.loadPiAiCompatHints ?? loadDefaultPiAiCompatHints)()
    const buckets: Record<OpenCodeGoSlot, { models: SettingsModelProfile[]; baseUrls: string[] }> = {
      chat: { models: [], baseUrls: [] },
      msg: { models: [], baseUrls: [] },
      resp: { models: [], baseUrls: [] },
      google: { models: [], baseUrls: [] },
    }
    const warnings: string[] = []

    for (const entry of source.entries) {
      const picked = pickOfficialProtocol(entry)
      if (picked === undefined) {
        warnings.push(`skipped ${entry.id}: no supported wire protocol in [${entry.protocols.join(', ')}]`)
        continue
      }
      const def = SLOT_DEFINITIONS[picked.slot]
      const hint = compatHints[def.api]?.[entry.id]
      const profile = mapGoRecordToCustomProfile(entry, def.api, hint)
      buckets[picked.slot].models.push(profile)
      const rawUrl = entry.baseUrls[picked.protocol]
      if (typeof rawUrl === 'string' && rawUrl.length > 0) {
        buckets[picked.slot].baseUrls.push(rawUrl)
      }
    }

    const providers: CustomProviderSpec[] = []
    const activeSlots: string[] = []
    const emptySlots: string[] = []

    for (const slot of OPENCODE_GO_SLOTS) {
      const bucket = buckets[slot]
      if (bucket.models.length === 0) {
        emptySlots.push(slot)
        continue
      }
      activeSlots.push(slot)
      const def = SLOT_DEFINITIONS[slot]
      const routeId = options.config.routes[slot]?.trim() || OPENCODE_GO_SLOT_ROUTES[slot]
      const sortedModels = [...bucket.models].sort((a, b) => a.id.localeCompare(b.id))
      const baseURL = normalizeSlotBaseUrl(def.api, bucket.baseUrls[0], def.defaultBaseUrl)
      const spec: CustomProviderSpec = {
        slot,
        routeId,
        displayName: def.displayName,
        api: def.api,
        baseURL,
        apiKeyEnv: options.apiKeyEnv,
        models: sortedModels,
      }
      if (def.routeCompat !== undefined) {
        spec.compat = { ...def.routeCompat }
      }
      if (shouldAddStaticHeader) {
        spec.headers = { ...OPENCODE_STATIC_SESSION_HEADERS }
      }
      providers.push(spec)
    }

    if (providers.length === 0) {
      return {
        ok: false,
        providers: [],
        activeSlots: [],
        emptySlots: [...OPENCODE_GO_SLOTS],
        warnings,
        authStatus: source.authStatus,
        failureKind: 'parse',
        error: {
          kind: 'parse',
          message: 'opencode-go listing contained no models matching supported wire protocols',
        },
        observedAt: source.observedAt,
        totalModels: 0,
        sessionHeaderApplied: shouldAddStaticHeader,
        hostNativeSessionHeader,
      }
    }

    return {
      ok: true,
      providers,
      activeSlots,
      emptySlots,
      warnings,
      authStatus: source.authStatus,
      observedAt: source.observedAt,
      totalModels: providers.reduce((sum, p) => sum + p.models.length, 0),
      sessionHeaderApplied: shouldAddStaticHeader,
      hostNativeSessionHeader,
    }
  },
}
