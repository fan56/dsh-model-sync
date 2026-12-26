// Plan C (settings-seam): builtin catalog snapshot — single source of truth.

/**
 * Builtin catalog snapshot for base-matching classification and maxTokens
 * stripping (design doc §3.6).
 *
 * This module is the single source of truth for the hardcoded builtin catalog
 * data used by index.ts, translate.test.mjs, and serviceability.test.mjs.
 *
 * To regenerate: run `node scripts/generate-builtin-snapshot.mjs --generate`
 *
 * Entries marked `deprecated: true` are ids the official default model list
 * dropped (dsh 0.1.7-rc.1 removed deepseek-v4-flash /
 * deepseek-v4-flash-vision-exp; DeepSeek renamed deepseek-v4-flash →
 * deepseek-flash on its own listing. dsh 0.2.0-rc.2 removed omen-alpha
 * on opencode-go and six zai-coding-cn ids: glm-4.7, glm-5-turbo,
 * glm-5.1, glm-5.2, glm-5.2-highspeed, glm-5v-turbo. dsh 0.2.1-rc.2
 * (pi-ai 1.3.0) removed six more opencode-go ids: glm-5.1, grok-4.6,
 * kimi-k2.6, minimax-m2.7, qwen3.6-plus, qwen3.7-max. The 2026-10
 * catalog refresh dropped mimo-v2.5/mimo-v2.5-pro on xiaomi-token-plan-cn,
 * replaced the opencode-go free ids cat-jam-free/space-bunny/
 * step-5-preview-free with beam-free/minimax-m3.1-flash-free/step-5-preview,
 * and added MiniMax-M3.1-Flash on minimax-cn). The data is
 * retained for historical user configurations: keepBuiltinOnly emission
 * skips deprecated ids unless keepDeprecatedBuiltin opts back in. Marks
 * and entries survive regeneration — this script re-adds them even when
 * the installed catalog no longer lists the id.
 *
 * @module dsh-model-sync/builtin-catalog-snapshot
 */

import type { BuiltinModelData } from './translate.ts'

/** Per-route builtin catalog snapshot. */
export interface BuiltinCatalogSnapshotMap {
  [route: string]: BuiltinModelData[]
}

/** Builtin catalog data keyed by route id. */
export const BUILTIN_CATALOG_SNAPSHOT: BuiltinCatalogSnapshotMap = {
  'minimax-cn': [
    { id: 'DeepSeek-Flash', api: 'anthropic-messages', maxTokens: 393216 },
    { id: 'MiniMax-M2.7', api: 'anthropic-messages', maxTokens: 131072 },
    { id: 'MiniMax-M2.7-highspeed', api: 'anthropic-messages', maxTokens: 131072 },
    { id: 'MiniMax-M3', api: 'anthropic-messages', maxTokens: 524288 },
    { id: 'MiniMax-M3.1-Flash', api: 'anthropic-messages', maxTokens: 524288 },
    { id: 'MiniMax-M4', api: 'anthropic-messages', maxTokens: 262144 },
    { id: 'MiniMax-M4-Highspeed', api: 'anthropic-messages', maxTokens: 262144 }
  ],
  'opencode-go': [
    { id: 'beam-contributor', api: 'openai-completions', maxTokens: 131072 },
    { id: 'claude-haiku-5-5', api: 'anthropic-messages', maxTokens: 128000 },
    { id: 'deepseek-v4-flash', api: 'openai-completions', maxTokens: 384000, deprecated: true },
    { id: 'deepseek-v4-flash-vision-exp', api: 'openai-completions', maxTokens: 384000, deprecated: true },
    { id: 'deepseek-v4-pro', api: 'openai-completions', maxTokens: 384000 },
    { id: 'deepseek-v4.1-flash', api: 'openai-completions', maxTokens: 384000 },
    { id: 'deepseek-v4.1-flash-fast', api: 'openai-completions', maxTokens: 384000 },
    { id: 'gemini-4-argon', api: 'google-generative-ai', maxTokens: 65536 },
    { id: 'gemini-decision-1', api: 'typesafe-system-one' },
    { id: 'gemini-decision-2', api: 'typesafe-system-one' },
    { id: 'glm-5.1', api: 'openai-completions', maxTokens: 32768, deprecated: true },
    { id: 'glm-5.3', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5.3-fast', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5.3-flash', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5.4', api: 'openai-completions', maxTokens: 131072 },
    { id: 'gpt-5.6-luna', api: 'openai-responses', maxTokens: 128000 },
    { id: 'gpt-6-luna', api: 'openai-responses', maxTokens: 128000 },
    { id: 'gpt-6-luna-decision', api: 'typesafe-system-one' },
    { id: 'grok-4.6', api: 'openai-responses', maxTokens: 500000, deprecated: true },
    { id: 'grok-4.7', api: 'openai-responses', maxTokens: 500000 },
    { id: 'hy4', api: 'openai-completions', maxTokens: 65536 },
    { id: 'hy4-flash', api: 'openai-completions', maxTokens: 65536 },
    { id: 'iceman-contributor-free', api: 'openai-completions', maxTokens: 131072 },
    { id: 'jev-1.14', api: 'typesafe-system-one' },
    { id: 'jev-1.16', api: 'typesafe-system-one' },
    { id: 'kimi-k2.6', api: 'openai-completions', maxTokens: 65536, deprecated: true },
    { id: 'kimi-k3', api: 'openai-completions', maxTokens: 1048576 },
    { id: 'kimi-k3.1-pro', api: 'openai-completions', maxTokens: 1048576 },
    { id: 'kimi-k3.1-pro-fast', api: 'openai-completions', maxTokens: 1048576 },
    { id: 'kimi-k3.2-flash', api: 'openai-completions', maxTokens: 1048576 },
    { id: 'longcat-2.5', api: 'openai-completions', maxTokens: 262144 },
    { id: 'mimo-v2.6-flash', api: 'openai-completions', maxTokens: 131072 },
    { id: 'mimo-v2.6-pro', api: 'openai-completions', maxTokens: 131072 },
    { id: 'minimax-m2.7', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'minimax-m3', api: 'anthropic-messages', maxTokens: 131072 },
    { id: 'minimax-m3.1-flash', api: 'openai-completions', maxTokens: 524288 },
    { id: 'minimax-m4', api: 'anthropic-messages', maxTokens: 262144 },
    { id: 'muse-ember-1.1', api: 'openai-responses', maxTokens: 270000 },
    { id: 'omen-alpha', api: 'openai-completions', maxTokens: 128000, deprecated: true },
    { id: 'qwen3.6-plus', api: 'openai-completions', maxTokens: 65536, deprecated: true },
    { id: 'qwen3.7-max', api: 'openai-completions', maxTokens: 65536, deprecated: true },
    { id: 'qwen3.7-plus', api: 'anthropic-messages', maxTokens: 65536 },
    { id: 'qwen3.8-flash', api: 'anthropic-messages', maxTokens: 131072 },
    { id: 'qwen3.8-max', api: 'anthropic-messages', maxTokens: 131072 },
    { id: 'qwen4-max', api: 'anthropic-messages', maxTokens: 262144 },
    { id: 'step-5', api: 'openai-completions', maxTokens: 65536 },
    { id: 'subq-savant-1.4', api: 'openai-responses', maxTokens: 4194304 },
    { id: 'subq-savant-1.5', api: 'openai-responses', maxTokens: 4194304 }
  ],
  'xiaomi-token-plan-cn': [
    { id: 'mimo-v2.6-flash', api: 'openai-completions', maxTokens: 131072 },
    { id: 'mimo-v2.6-pro', api: 'openai-completions', maxTokens: 131072 },
    { id: 'mimo-v2.6-pro-ultraspeed', api: 'openai-completions', maxTokens: 131072 }
  ],
  'zai-coding-cn': [
    { id: 'glm-4.7', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'glm-5-turbo', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'glm-5.1', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'glm-5.2', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'glm-5.2-highspeed', api: 'openai-completions', maxTokens: 131072, deprecated: true },
    { id: 'glm-5.3', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5.3-flash', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5.4', api: 'openai-completions', maxTokens: 131072 },
    { id: 'glm-5v-turbo', api: 'openai-completions', maxTokens: 131072, deprecated: true }
  ]
}
