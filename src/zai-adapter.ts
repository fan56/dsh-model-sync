/**
 * Z.AI Upstream Provider Adapters (`zai-coding-cn` and `zai`).
 *
 * Fetches each Z.AI variant's authoritative OpenAI-shaped `/models` endpoint
 * and maps it 1:1 into a single-protocol Managed Custom Provider
 * (`zai-coding-cn-chat` or `zai-chat`) speaking `openai-completions`.
 *
 * Rules:
 * - Official `/models` is 100% the source of truth — never filter or
 *   intersect against `pi-ai` or `pi.dev`.
 * - Known models are enriched non-destructively from host `pi-ai` data files
 *   (`[ownFile, siblingFile]`) for `name`, `contextWindow`, `maxTokens`, `input`,
 *   `reasoningEfforts`, and whitelisted `compat` overrides.
 * - Unknown / brand-new models emit minimal entries (`{ id }` + optional
 *   listing-stated `contextWindow`), inheriting route-level `compat` and
 *   host defaults (`1M` / `128k` / `['text', 'image']`).
 * - Withheld compat fields (especially `zaiToolStream`) are never written.
 *
 * @module dsh-model-sync/zai-adapter
 */

import type { SettingsModelProfile } from './translate.ts'
import type { GoAuthStatus, GoFailureKind, GoFetchLike, GoFetchResponse, GoSourceError } from './opencode-go-source.ts'
import type {
  CustomProviderSpec,
  OfficialFetchOptions,
  OfficialFetchResult,
  UpstreamProviderAdapter,
} from './official-adapter.ts'
import {
  filterOfferedCompat,
  loadPiAiModelHints,
  type ModelHintsByProtocol,
  type PiAiModelHint,
} from './pi-ai-host.ts'

export const ZAI_DEFAULT_INTERVAL_MINUTES = 60
export const ZAI_CODING_CN_MODELS_URL = 'https://open.bigmodel.cn/api/coding/paas/v4/models'
export const ZAI_CODING_CN_DEFAULT_BASE_URL = 'https://open.bigmodel.cn/api/coding/paas/v4'
export const ZAI_MODELS_URL = 'https://api.z.ai/api/coding/paas/v4/models'
export const ZAI_DEFAULT_BASE_URL = 'https://api.z.ai/api/coding/paas/v4'
export const ZAI_USER_AGENT = 'dsh-model-sync/0.16.1'

export const DEFAULT_ZAI_FALLBACK_REASONING_EFFORTS: Readonly<Record<string, string | null>> = {
  off: null,
  low: 'low',
  high: 'high',
  max: 'max',
}

const GLM_EXTENDED_REASONING_RE = /^glm-(?:[6-9]|\d{2,}|5\.(?:[2-9]|\d{2,}))/i

export const ZAI_ROUTE_COMPAT: Readonly<Record<string, unknown>> = {
  supportsStore: false,
  maxTokensField: 'max_tokens',
  thinkingFormat: 'zai',
  supportsStrictMode: true,
}

const VALID_THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export interface ZaiModelRecord {
  id: string
  name?: string
  contextWindow?: number
}

export interface ZaiFetchResult {
  ok: boolean
  entries: ZaiModelRecord[]
  authStatus: GoAuthStatus
  observedAt: number
  error?: GoSourceError
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/**
 * Parse an OpenAI-shaped `/models` JSON payload (`{ object: 'list', data: [...] }`).
 * Deduplicates by `id` while preserving first occurrence. Throws if unusable.
 */
export function parseZaiModelsPayload(value: unknown): ZaiModelRecord[] {
  if (!isRecord(value) || !Array.isArray(value.data)) {
    throw new Error('zai models payload is not a model list')
  }
  const seen = new Set<string>()
  const entries: ZaiModelRecord[] = []
  for (const item of value.data) {
    if (!isRecord(item)) continue
    const rawId = item.id
    if (typeof rawId !== 'string') continue
    const id = rawId.trim()
    if (id.length === 0 || seen.has(id)) continue
    seen.add(id)

    const entry: ZaiModelRecord = { id }
    if (typeof item.name === 'string' && item.name.trim().length > 0) {
      entry.name = item.name.trim()
    }
    const ctxLen = positiveInt(item.context_length) ?? positiveInt(item.context_window)
    if (ctxLen !== undefined) {
      entry.contextWindow = ctxLen
    }
    entries.push(entry)
  }
  if (entries.length === 0) {
    throw new Error('zai models payload lists no usable model ids')
  }
  return entries
}

function readHttpErrorMessage(body: unknown): string {
  if (!isRecord(body)) return ''
  if (isRecord(body.error) && typeof body.error.message === 'string') return body.error.message
  if (typeof body.message === 'string') return body.message
  if (typeof body.msg === 'string') return body.msg
  if (typeof body.detail === 'string') return body.detail
  return ''
}

function classifyZaiHttpStatus(
  status: number,
  body: unknown,
  adapterId: string,
): { authStatus: GoAuthStatus; failureKind: GoFailureKind; message: string } {
  const detail = readHttpErrorMessage(body)
  if (status === 401) {
    return {
      authStatus: 'invalid',
      failureKind: 'auth',
      message: detail || `HTTP 401 from ${adapterId} models endpoint`,
    }
  }
  if (status === 403) {
    return {
      authStatus: 'not-entitled',
      failureKind: 'entitlement',
      message: detail || `HTTP 403 from ${adapterId} models endpoint`,
    }
  }
  return {
    authStatus: 'unreachable',
    failureKind: 'transport',
    message: detail || `HTTP ${status} from ${adapterId} models endpoint`,
  }
}

export async function fetchZaiOfficialModels(options: {
  adapterId: string
  url: string
  apiKey: string
  timeoutMs?: number
  observedAt?: number
  fetchImpl?: GoFetchLike
  signal?: AbortSignal
}): Promise<ZaiFetchResult> {
  const observedAt = options.observedAt ?? Date.now()
  const apiKey = options.apiKey.trim()
  if (apiKey.length === 0) {
    return {
      ok: false,
      entries: [],
      authStatus: 'unknown',
      observedAt,
      error: {
        kind: 'no-key',
        message: `No ${options.adapterId} API key configured — no /models request sent`,
      },
    }
  }

  const fetchImpl = options.fetchImpl ?? (fetch as unknown as GoFetchLike)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000)
  const relayAbort = (): void => controller.abort()
  if (options.signal !== undefined) {
    if (options.signal.aborted) controller.abort()
    else options.signal.addEventListener('abort', relayAbort, { once: true })
  }

  try {
    let response: GoFetchResponse
    try {
      response = await fetchImpl(options.url, {
        headers: {
          accept: 'application/json',
          'user-agent': ZAI_USER_AGENT,
          authorization: `Bearer ${apiKey}`,
        },
        signal: controller.signal,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entries: [],
        authStatus: 'unreachable',
        observedAt,
        error: {
          kind: 'transport',
          message: `${options.adapterId} models request failed: ${msg}`,
        },
      }
    }

    if (response.status < 200 || response.status >= 300) {
      let body: unknown
      try {
        body = await response.json()
      } catch {
        body = undefined
      }
      const classified = classifyZaiHttpStatus(response.status, body, options.adapterId)
      return {
        ok: false,
        entries: [],
        authStatus: classified.authStatus,
        observedAt,
        error: {
          kind: classified.failureKind,
          status: response.status,
          message: classified.message,
        },
      }
    }

    let body: unknown
    try {
      body = await response.json()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entries: [],
        authStatus: 'unknown',
        observedAt,
        error: {
          kind: 'parse',
          message: `${options.adapterId} models body is not JSON: ${msg}`,
        },
      }
    }

    let entries: ZaiModelRecord[]
    try {
      entries = parseZaiModelsPayload(body)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        entries: [],
        authStatus: 'unknown',
        observedAt,
        error: { kind: 'parse', message: msg },
      }
    }

    return {
      ok: true,
      entries,
      authStatus: 'ok',
      observedAt,
    }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', relayAbort)
  }
}

/**
 * Derive chat API `baseURL` from configured `modelsUrl` when it cleanly ends
 * with `/models` (e.g. `.../paas/v4/models` -> `.../paas/v4`), otherwise return
 * the variant's default `baseURL`.
 */
export function deriveZaiBaseUrl(modelsUrl: string | undefined, fallback: string): string {
  if (typeof modelsUrl !== 'string') return fallback
  const trimmed = modelsUrl.trim().replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(trimmed)) return fallback
  if (trimmed.endsWith('/models')) {
    const stripped = trimmed.slice(0, -'/models'.length).replace(/\/+$/, '')
    return stripped.length > 0 && /^https?:\/\/[^/]+/i.test(stripped) ? stripped : fallback
  }
  return fallback
}

/**
 * Build `dsh-llm-pi-ai`-valid `reasoningEfforts` from a host `pi-ai` hint,
 * falling back to `{ off: null, low: 'low', high: 'high', max: 'max' }` when
 * no explicit non-off levels exist so every model exposes a think-level toggle.
 * Non-`off` levels NEVER emit `null` (`dsh-llm-pi-ai` strict schema rejects
 * null wire values for any level except `off`).
 */
export function buildZaiReasoningEfforts(hint?: PiAiModelHint): Record<string, string | null> {
  if (hint?.thinkingLevelMap !== undefined) {
    const efforts: Record<string, string | null> = {}
    let hasNonOff = false
    for (const [level, wire] of Object.entries(hint.thinkingLevelMap)) {
      if (!VALID_THINKING_LEVELS.has(level)) continue
      if (level === 'off') {
        if (wire === null) efforts.off = null
        else if (typeof wire === 'string' && wire.length > 0) efforts.off = wire
        continue
      }
      if (typeof wire === 'string' && wire.length > 0) {
        efforts[level] = wire
        hasNonOff = true
      }
    }
    if (hasNonOff) return efforts
  }
  return { ...DEFAULT_ZAI_FALLBACK_REASONING_EFFORTS }
}

/** Map one official Z.AI model record + optional host pi-ai hint to a profile. */
export function mapZaiRecordToCustomProfile(
  record: ZaiModelRecord,
  hint?: PiAiModelHint,
): SettingsModelProfile {
  const profile: SettingsModelProfile = { id: record.id }

  const resolvedName = hint?.name && hint.name.length > 0 ? hint.name : record.name
  if (resolvedName !== undefined && resolvedName.length > 0) {
    profile.name = resolvedName
  }

  const contextWindow = hint?.contextWindow ?? record.contextWindow
  if (contextWindow !== undefined && Number.isInteger(contextWindow) && contextWindow > 0) {
    profile.contextWindow = contextWindow
  }

  const effectiveContext = contextWindow ?? 1_000_000
  if (hint?.maxTokens !== undefined && hint.maxTokens < effectiveContext) {
    profile.maxTokens = hint.maxTokens
  }

  // Unknown models (no hint or hint without input) fall back to multimodal,
  // matching the agreed defaults (1M / 128k / low|high|max / text+image).
  if (hint?.input !== undefined && hint.input.length > 0) {
    profile.input = [...hint.input]
  } else {
    profile.input = ['text', 'image']
  }

  profile.reasoningEfforts = buildZaiReasoningEfforts(hint)

  if (hint?.compat !== undefined) {
    const filtered = filterOfferedCompat('openai-completions', hint.compat)
    if (filtered !== undefined) {
      const overrides: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(filtered)) {
        if (ZAI_ROUTE_COMPAT[key] !== value) {
          overrides[key] = value
        }
      }
      if (Object.keys(overrides).length > 0) {
        profile.compat = overrides as SettingsModelProfile['compat']
      }
    }
  } else if (hint === undefined && GLM_EXTENDED_REASONING_RE.test(record.id)) {
    profile.compat = { supportsReasoningEffort: true }
  }

  return profile
}

interface ZaiVariantSpec {
  id: string
  aliases: readonly string[]
  siblingAdapterIds: readonly string[]
  displayName: string
  defaultModelsUrl: string
  defaultBaseUrl: string
  defaultKeyRefs: readonly string[]
  defaultRouteId: string
  slotDisplayName: string
  dataFiles: readonly string[]
}

function createZaiAdapter(variant: ZaiVariantSpec): UpstreamProviderAdapter {
  return {
    id: variant.id,
    aliases: variant.aliases,
    builtinProviderId: variant.id,
    siblingAdapterIds: variant.siblingAdapterIds,
    displayName: variant.displayName,
    defaultIntervalMinutes: ZAI_DEFAULT_INTERVAL_MINUTES,
    defaultModelsUrl: variant.defaultModelsUrl,
    defaultKeyRefs: variant.defaultKeyRefs,
    slotOrder: ['chat'],
    defaultSlotRoutes: { chat: variant.defaultRouteId },
    legacyExtraRoutes: [],

    async fetchAndPlan(options: OfficialFetchOptions): Promise<OfficialFetchResult> {
      const modelsUrl = options.config.modelsUrl || variant.defaultModelsUrl
      const source = await fetchZaiOfficialModels({
        adapterId: variant.id,
        url: modelsUrl,
        apiKey: options.apiKey,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        signal: options.signal,
      })

      if (!source.ok) {
        return {
          ok: false,
          providers: [],
          activeSlots: [],
          emptySlots: ['chat'],
          warnings: [],
          authStatus: source.authStatus,
          failureKind: source.error?.kind,
          error: source.error,
          observedAt: source.observedAt,
          totalModels: 0,
          sessionHeaderApplied: false,
          hostNativeSessionHeader: false,
        }
      }

      const hintsByProtocol: ModelHintsByProtocol = options.loadPiAiModelHints !== undefined
        ? options.loadPiAiModelHints(variant.dataFiles)
        : loadPiAiModelHints(variant.dataFiles)
      const chatHints = hintsByProtocol['openai-completions'] ?? {}

      const models = source.entries
        .map((entry) => mapZaiRecordToCustomProfile(entry, chatHints[entry.id]))
        .sort((a, b) => a.id.localeCompare(b.id))

      const routeId = options.config.routes.chat?.trim() || variant.defaultRouteId
      const baseURL = deriveZaiBaseUrl(modelsUrl, variant.defaultBaseUrl)

      const spec: CustomProviderSpec = {
        slot: 'chat',
        routeId,
        displayName: variant.slotDisplayName,
        api: 'openai-completions',
        baseURL,
        apiKeyEnv: options.apiKeyEnv,
        compat: { ...ZAI_ROUTE_COMPAT },
        models,
      }

      return {
        ok: true,
        providers: [spec],
        activeSlots: ['chat'],
        emptySlots: [],
        warnings: [],
        authStatus: source.authStatus,
        observedAt: source.observedAt,
        totalModels: models.length,
        sessionHeaderApplied: false,
        hostNativeSessionHeader: false,
      }
    },
  }
}

export const zaiCodingCnAdapter: UpstreamProviderAdapter = createZaiAdapter({
  id: 'zai-coding-cn',
  aliases: ['zai-cn', 'zai-coding-cn'],
  siblingAdapterIds: ['zai'],
  displayName: 'Z.AI Coding CN',
  defaultModelsUrl: ZAI_CODING_CN_MODELS_URL,
  defaultBaseUrl: ZAI_CODING_CN_DEFAULT_BASE_URL,
  defaultKeyRefs: ['ZAI_CODING_CN_API_KEY'],
  defaultRouteId: 'zai-coding-cn-chat',
  slotDisplayName: 'Z.AI Coding CN (Chat)',
  dataFiles: ['zai-coding-cn.json', 'zai.json'],
})

export const zaiAdapter: UpstreamProviderAdapter = createZaiAdapter({
  id: 'zai',
  aliases: ['zai'],
  siblingAdapterIds: ['zai-coding-cn'],
  displayName: 'Z.AI',
  defaultModelsUrl: ZAI_MODELS_URL,
  defaultBaseUrl: ZAI_DEFAULT_BASE_URL,
  defaultKeyRefs: ['ZAI_API_KEY'],
  defaultRouteId: 'zai-chat',
  slotDisplayName: 'Z.AI (Chat)',
  dataFiles: ['zai.json', 'zai-coding-cn.json'],
})
