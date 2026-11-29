/**
 * Shared host `@earendil-works/pi-ai` package discovery, offered compat
 * whitelist filtering, and non-filtering metadata hints lookup.
 *
 * Host `pi-ai` data files (`dist/providers/data/<provider>.json`) key model
 * entries by `<type>:<id>` (e.g. `chat:deepseek-v4.1-flash`, `chat:glm-5.3`).
 * We normalize keys by preferring explicit `model.id` and stripping any
 * `<prefix>:` prefix so hints match official model IDs reliably.
 *
 * @module dsh-model-sync/pi-ai-host
 */

import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PiAiModelHint {
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: string[]
  reasoning?: boolean
  thinkingLevelMap?: Record<string, string | null>
  compat?: Record<string, unknown>
}

export type ModelHintsByProtocol = Readonly<Record<string, Readonly<Record<string, PiAiModelHint>>>>

/**
 * Exact set of compat fields offered by `dsh-llm-pi-ai` per protocol.
 * Withheld pi-ai fields (e.g. `supportsMidConvoSystemMessages`,
 * `sessionAffinityFormat`, `supportsAdditionalTools`, `zaiToolStream`)
 * MUST NOT be written to Custom Providers or `dsh-llm-pi-ai` strict
 * validation rejects the write.
 */
export const OFFERED_COMPAT_KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  'openai-completions': new Set([
    'supportsStore',
    'supportsDeveloperRole',
    'supportsReasoningEffort',
    'supportsUsageInStreaming',
    'supportsFinishReason',
    'maxTokensField',
    'requiresToolResultName',
    'requiresAssistantAfterToolResult',
    'requiresThinkingAsText',
    'requiresReasoningContentOnAssistantMessages',
    'thinkingFormat',
    'chatTemplateKwargs',
    'chatTemplateArgs',
    'supportsThinkingTokenBudget',
    'thinkingTokenBudgetField',
    'vllmPriority',
    'supportsStrictMode',
    'cacheControlFormat',
    'supportsLongCacheRetention',
  ]),
  'openai-responses': new Set([
    'supportsDeveloperRole',
    'supportsMaxOutputTokens',
    'supportsStrictMode',
    'supportsLongCacheRetention',
  ]),
  'anthropic-messages': new Set([
    'supportsEagerToolInputStreaming',
    'supportsLongCacheRetention',
    'supportsCacheControlOnTools',
    'supportsTemperature',
    'forceAdaptiveThinking',
    'allowEmptySignature',
    'supportsStrictTools',
  ]),
  'google-generative-ai': new Set(),
}

const ALLOWED_INPUT_MODALITIES = new Set(['text', 'image'])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

export function filterOfferedCompat(
  api: string,
  rawCompat: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> | undefined {
  if (rawCompat === undefined) return undefined
  const allowed = OFFERED_COMPAT_KEYS[api]
  if (allowed === undefined || allowed.size === 0) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(rawCompat)) {
    if (allowed.has(key) && value !== undefined) {
      out[key] = value
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function collectPiAiFromAncestors(startDir: string, out: string[]): void {
  let dir = startDir
  for (let depth = 0; depth < 20; depth++) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-ai')
    if (existsSync(join(candidate, 'package.json'))) {
      out.push(candidate)
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
}

function tryResolveDshLlmPiAiDir(baseFile: string): string | undefined {
  try {
    const req = createRequire(baseFile)
    return dirname(req.resolve('@deepseek-ai/dsh-llm-pi-ai/package.json'))
  } catch {
    return undefined
  }
}

function resolveFromBasePath(basePath: string, candidates: string[]): void {
  const real = (() => {
    try {
      return realpathSync(basePath)
    } catch {
      return basePath
    }
  })()
  const baseDir = real.endsWith('.json') || real.endsWith('.js') || real.endsWith('.mjs') || real.endsWith('.cjs')
    ? dirname(real)
    : real
  collectPiAiFromAncestors(baseDir, candidates)
  const dshLlmDir = tryResolveDshLlmPiAiDir(real)
  if (dshLlmDir !== undefined) {
    collectPiAiFromAncestors(dshLlmDir, candidates)
  }
}

export interface HostPiAiProbeOverrides {
  resourcesPath?: string
  argv1?: string
  closureDir?: string
}

/**
 * Locate the running host's `@earendil-works/pi-ai` package root.
 * Checks the running process (Electron `app.asar/dsh` / `app.asar` /
 * `process.argv[1]` / module resolution) BEFORE `DSH_CLOSURE_DIR`, walking
 * `node_modules/@earendil-works/pi-ai` directly so `@earendil-works/pi-ai`'s
 * restricted `exports` map (`ERR_PACKAGE_PATH_NOT_EXPORTED` on `./package.json`)
 * never blocks discovery.
 */
export function resolveHostPiAiRoots(overrides?: HostPiAiProbeOverrides): string[] {
  const candidates: string[] = []

  const resPath = overrides?.resourcesPath !== undefined
    ? overrides.resourcesPath
    : (process as { resourcesPath?: string }).resourcesPath
  if (typeof resPath === 'string' && resPath.length > 0) {
    for (const subDir of [join(resPath, 'app.asar', 'dsh'), join(resPath, 'app.asar')]) {
      collectPiAiFromAncestors(subDir, candidates)
      const dshLlmDir = tryResolveDshLlmPiAiDir(join(subDir, 'package.json'))
      if (dshLlmDir !== undefined) {
        collectPiAiFromAncestors(dshLlmDir, candidates)
      }
    }
  }

  const argv1 = overrides?.argv1 !== undefined ? overrides.argv1 : process.argv[1]
  if (typeof argv1 === 'string' && argv1.length > 0) {
    resolveFromBasePath(argv1, candidates)
  }

  resolveFromBasePath(fileURLToPath(import.meta.url), candidates)

  const closureDir = overrides?.closureDir !== undefined ? overrides.closureDir : process.env.DSH_CLOSURE_DIR
  if (typeof closureDir === 'string' && closureDir.length > 0) {
    try {
      const realClosure = realpathSync(closureDir)
      const direct = join(dirname(realClosure), '@earendil-works', 'pi-ai')
      if (existsSync(join(direct, 'package.json'))) candidates.push(direct)
      collectPiAiFromAncestors(realClosure, candidates)
    } catch {
      const direct = join(dirname(closureDir), '@earendil-works', 'pi-ai')
      if (existsSync(join(direct, 'package.json'))) candidates.push(direct)
    }
  }

  return [...new Set(candidates)]
}

/**
 * Parse a `pi-ai` `dist/providers/data/<provider>.json` document into
 * canonical-ID-indexed hints grouped by wire protocol.
 */
export function parsePiAiProviderDataJson(raw: unknown): ModelHintsByProtocol {
  if (!isPlainObject(raw)) return {}
  const out: Record<string, Record<string, PiAiModelHint>> = {}

  for (const [api, models] of Object.entries(raw)) {
    if (!isPlainObject(models)) continue
    const byId: Record<string, PiAiModelHint> = {}

    for (const [rawKey, rawModel] of Object.entries(models)) {
      if (!isPlainObject(rawModel)) continue
      const id = typeof rawModel.id === 'string' && rawModel.id.length > 0
        ? rawModel.id
        : rawKey.replace(/^[^:]+:/, '')
      if (id.length === 0) continue

      const hint: PiAiModelHint = { id }
      if (typeof rawModel.name === 'string' && rawModel.name.length > 0) {
        hint.name = rawModel.name
      }
      if (isPositiveInt(rawModel.contextWindow)) {
        hint.contextWindow = rawModel.contextWindow
      }
      if (isPositiveInt(rawModel.maxTokens)) {
        hint.maxTokens = rawModel.maxTokens
      }
      if (Array.isArray(rawModel.input)) {
        const input = [...new Set(rawModel.input.filter(
          (item): item is string => typeof item === 'string' && ALLOWED_INPUT_MODALITIES.has(item),
        ))]
        if (input.length > 0) hint.input = input
      }
      if (typeof rawModel.reasoning === 'boolean') {
        hint.reasoning = rawModel.reasoning
      }
      if (isPlainObject(rawModel.thinkingLevelMap)) {
        const tlm: Record<string, string | null> = {}
        for (const [k, v] of Object.entries(rawModel.thinkingLevelMap)) {
          if (v === null || typeof v === 'string') {
            tlm[k] = v
          }
        }
        if (Object.keys(tlm).length > 0) {
          hint.thinkingLevelMap = tlm
        }
      }
      if (isPlainObject(rawModel.compat)) {
        const filtered = filterOfferedCompat(api, rawModel.compat)
        if (filtered !== undefined) {
          hint.compat = filtered
        }
      }

      byId[id] = hint
    }

    if (Object.keys(byId).length > 0) {
      out[api] = byId
    }
  }

  return out
}

/**
 * Load non-filtering metadata hints across one or more host `pi-ai` provider
 * data files (e.g. `['zai-coding-cn.json', 'zai.json']`). Earlier files take
 * precedence per `(api, modelId)`.
 */
export function loadPiAiModelHints(dataFiles: readonly string[]): ModelHintsByProtocol {
  const merged: Record<string, Record<string, PiAiModelHint>> = {}

  for (const root of resolveHostPiAiRoots()) {
    let loadedAnyFromRoot = false
    for (const fileName of dataFiles) {
      const dataPath = join(root, 'dist', 'providers', 'data', fileName)
      if (!existsSync(dataPath)) continue
      try {
        const raw = JSON.parse(readFileSync(dataPath, 'utf8')) as unknown
        const parsed = parsePiAiProviderDataJson(raw)
        for (const [api, byId] of Object.entries(parsed)) {
          const target = merged[api] ?? (merged[api] = {})
          for (const [id, hint] of Object.entries(byId)) {
            if (target[id] === undefined) {
              target[id] = hint
            }
          }
        }
        loadedAnyFromRoot = true
      } catch {
        // Ignore malformed fallback file and continue checking
      }
    }
    if (loadedAnyFromRoot) return merged
  }

  return merged
}
