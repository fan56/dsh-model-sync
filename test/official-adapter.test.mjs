import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  formatUnsupportedProviderError,
  listOfficialAdapters,
  resolveOfficialAdapter,
} from '../lib/official-adapter.js'
import {
  filterOfferedCompat,
  normalizeSlotBaseUrl,
  opencodeGoAdapter,
} from '../lib/opencode-go-adapter.js'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/opencode-go-models.json', import.meta.url), 'utf8'))

const baseConfig = {
  intervalMinutes: 60,
  modelsUrl: 'https://opencode.ai/inference/go/v1/models',
  sessionHeader: 'auto',
  routes: {
    chat: 'opencode-go-chat',
    msg: 'opencode-go-msg',
    resp: 'opencode-go-resp',
    google: 'opencode-go-google',
  },
}

test('adapter registry resolves opencode-go and zai variants and formats explicit unsupported error', () => {
  assert.equal(listOfficialAdapters().length, 3)
  assert.equal(resolveOfficialAdapter('go')?.id, 'opencode-go')
  assert.equal(resolveOfficialAdapter('  OpenCode-Go ')?.id, 'opencode-go')
  assert.equal(resolveOfficialAdapter('zai-cn')?.id, 'zai-coding-cn')
  assert.equal(resolveOfficialAdapter('zai-coding-cn')?.id, 'zai-coding-cn')
  assert.equal(resolveOfficialAdapter('zai')?.id, 'zai')
  assert.equal(resolveOfficialAdapter('minimax-cn'), undefined)
  const msg = formatUnsupportedProviderError('minimax-cn')
  assert.match(msg, /minimax-cn/)
  assert.match(msg, /not supported/i)
  assert.match(msg, /opencode-go/)
  assert.match(msg, /zai-coding-cn/)
})

test('normalizeSlotBaseUrl strips trailing /v1 for anthropic-messages only', () => {
  assert.equal(
    normalizeSlotBaseUrl('anthropic-messages', 'https://opencode.ai/inference/go/anthropic/v1', 'fallback'),
    'https://opencode.ai/inference/go/anthropic',
  )
  assert.equal(
    normalizeSlotBaseUrl('anthropic-messages', 'https://opencode.ai/inference/go/anthropic/', 'fallback'),
    'https://opencode.ai/inference/go/anthropic',
  )
  assert.equal(
    normalizeSlotBaseUrl('openai-completions', 'https://opencode.ai/inference/go/openai/v1', 'fallback'),
    'https://opencode.ai/inference/go/openai/v1',
  )
})

test('filterOfferedCompat strips withheld pi-ai fields while preserving offered ones', () => {
  const filtered = filterOfferedCompat('openai-completions', {
    supportsStore: false,
    thinkingFormat: 'deepseek',
    supportsMidConvoSystemMessages: true,
    sessionAffinityFormat: 'openai-nosession',
  })
  assert.deepEqual(filtered, { supportsStore: false, thinkingFormat: 'deepseek' })
  assert.equal(filterOfferedCompat('google-generative-ai', { supportsStore: false }), undefined)
})

test('opencodeGoAdapter splits official models into per-protocol Custom Providers with zero catalog lag filtering', async () => {
  const extended = structuredClone(fixture)
  extended.data.push({
    id: 'brand-new-zero-lag-model',
    name: 'Brand New Zero Lag',
    modalities: { input: ['text'], output: ['text'] },
    capabilities: { reasoning: { supported: true, effort: ['none', 'low', 'high'] } },
    limit: { context: 128000, output: 16384 },
    api: {
      'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' },
      responses: { base_url: 'https://opencode.ai/inference/go/openai/v1' },
    },
    recommended_api: 'responses',
  })
  // Model with reasoning.supported=true but only 'none' effort must fall back to default low/high/max levels
  extended.data.push({
    id: 'off-only-reasoning-model',
    name: 'Off Only',
    modalities: { input: ['text'], output: ['text'] },
    capabilities: { reasoning: { supported: true, effort: ['none'] } },
    limit: { context: 64000, output: 8192 },
    api: {
      'chat-completions': { base_url: 'https://opencode.ai/inference/go/openai/v1' },
    },
  })

  const res = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'sk-go-test',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: baseConfig,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({
      'openai-completions': {
        'deepseek-v4.1-flash': {
          thinkingFormat: 'deepseek',
          supportsMidConvoSystemMessages: true, // withheld: must be filtered
        },
      },
    }),
    fetchImpl: async () => ({ status: 200, json: async () => extended }),
  })

  assert.equal(res.ok, true)
  assert.equal(res.totalModels, 6)
  assert.deepEqual(res.activeSlots, ['chat', 'msg', 'resp', 'google'])
  assert.deepEqual(res.emptySlots, [])
  assert.equal(res.sessionHeaderApplied, false)
  assert.equal(res.hostNativeSessionHeader, true)

  const chat = res.providers.find((p) => p.slot === 'chat')
  assert.equal(chat.routeId, 'opencode-go-chat')
  assert.equal(chat.api, 'openai-completions')
  assert.equal(chat.baseURL, 'https://opencode.ai/inference/go/openai/v1')
  assert.deepEqual(chat.compat, { supportsStore: false, maxTokensField: 'max_tokens' })
  assert.equal(chat.headers, undefined)
  const ds = chat.models.find((m) => m.id === 'deepseek-v4.1-flash')
  assert.deepEqual(ds.compat, { thinkingFormat: 'deepseek' })
  const offOnly = chat.models.find((m) => m.id === 'off-only-reasoning-model')
  assert.deepEqual(offOnly.reasoningEfforts, { off: null, low: 'low', high: 'high', max: 'max' })
  for (const spec of res.providers) {
    for (const model of spec.models) {
      assert.ok(model.reasoningEfforts, `${spec.routeId}/${model.id} has reasoningEfforts`)
    }
  }

  const msg = res.providers.find((p) => p.slot === 'msg')
  assert.equal(msg.api, 'anthropic-messages')
  assert.equal(msg.baseURL, 'https://opencode.ai/inference/go/anthropic')

  // Multi-protocol model placed ONLY in recommended_api ('responses' -> resp)
  const resp = res.providers.find((p) => p.slot === 'resp')
  const zeroLag = resp.models.find((m) => m.id === 'brand-new-zero-lag-model')
  assert.ok(zeroLag, 'brand-new model included without pi-ai catalog filtering')
  assert.deepEqual(zeroLag.reasoningEfforts, { off: null, low: 'low', high: 'high' })
  assert.equal(chat.models.some((m) => m.id === 'brand-new-zero-lag-model'), false, 'deduplicated by recommended_api')
})

test('sessionHeader auto injects static header when host lacks native support and skips when none', async () => {
  const autoOldHost = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'k',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: { ...baseConfig, sessionHeader: 'auto' },
    detectHostSessionHeader: () => false,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(autoOldHost.sessionHeaderApplied, true)
  assert.deepEqual(autoOldHost.providers[0].headers, { 'x-opencode-session': 'dsh-opencode-go' })

  const forcedNone = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'k',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: { ...baseConfig, sessionHeader: 'none' },
    detectHostSessionHeader: () => false,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(forcedNone.sessionHeaderApplied, false)
  assert.equal(forcedNone.providers[0].headers, undefined)

  const forcedStatic = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'k',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: { ...baseConfig, sessionHeader: 'static' },
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(forcedStatic.sessionHeaderApplied, true)
  assert.deepEqual(forcedStatic.providers[0].headers, { 'x-opencode-session': 'dsh-opencode-go' })
})

test('only non-empty protocol slots are returned and auth failures classify cleanly', async () => {
  const chatOnly = {
    object: 'list',
    data: [fixture.data[0]],
  }
  const partial = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'k',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: baseConfig,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => chatOnly }),
  })
  assert.deepEqual(partial.activeSlots, ['chat'])
  assert.deepEqual(partial.emptySlots, ['msg', 'resp', 'google'])

  const unauth = await opencodeGoAdapter.fetchAndPlan({
    apiKey: 'bad',
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    config: baseConfig,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 401, json: async () => ({ error: { message: 'invalid' } }) }),
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.failureKind, 'auth')
})
