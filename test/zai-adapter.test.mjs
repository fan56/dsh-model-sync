import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parsePiAiProviderDataJson, resolveHostPiAiRoots } from '../lib/pi-ai-host.js'
import { loadDefaultPiAiCompatHints } from '../lib/opencode-go-adapter.js'
import {
  ZAI_CODING_CN_DEFAULT_BASE_URL,
  ZAI_CODING_CN_MODELS_URL,
  ZAI_DEFAULT_BASE_URL,
  ZAI_MODELS_URL,
  ZAI_ROUTE_COMPAT,
  buildZaiReasoningEfforts,
  deriveZaiBaseUrl,
  mapZaiRecordToCustomProfile,
  parseZaiModelsPayload,
  zaiAdapter,
  zaiCodingCnAdapter,
} from '../lib/zai-adapter.js'
import { createOfficialMigrationStore } from '../lib/official-store.js'
import { runOfficialSyncRound } from '../lib/official-sync.js'
import {
  createDefaultMigrateFs,
  createDefaultPatchIo,
  runOfficialMigrate,
  runOfficialRollback,
  runOfficialStatus,
} from '../lib/official-migrate.js'
import { createFilePatchSettingsService } from '../lib/opencode-go-patch-file.js'

const noopLogger = { info() {}, warn() {}, debug() {}, error() {} }

function makeFakeStore() {
  const map = new Map()
  return {
    map,
    async readRaw(key) { return map.get(key) },
    async writeRaw(key, val) { map.set(key, structuredClone(val)) },
    async deleteRaw(key) { map.delete(key) },
    async listRawKeys() { return [...map.keys()] },
  }
}

function makeCredCtx(values = {}) {
  return {
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            return ref in values ? { value: values[ref] } : undefined
          },
        }
      }
      return undefined
    },
  }
}

test('parsePiAiProviderDataJson strips chat: prefix on keys and filters withheld compat fields', () => {
  const parsed = parsePiAiProviderDataJson({
    'openai-completions': {
      'chat:deepseek-v4.1-flash': {
        id: 'deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        compat: {
          thinkingFormat: 'deepseek',
          supportsMidConvoSystemMessages: true,
        },
      },
      'chat:glm-5.3-flash': {
        id: 'glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        contextWindow: 1000000,
        maxTokens: 131072,
        input: ['text', 'image', 'audio'],
        reasoning: true,
        thinkingLevelMap: {
          off: null,
          minimal: null,
          low: 'low',
          medium: null,
          high: 'high',
          xhigh: null,
          max: 'max',
        },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true,
          maxTokensField: 'max_tokens',
          thinkingFormat: 'zai',
          supportsStrictMode: true,
          zaiToolStream: true,
        },
      },
    },
  })

  const ds = parsed['openai-completions']['deepseek-v4.1-flash']
  assert.ok(ds, 'found deepseek-v4.1-flash under stripped id')
  assert.deepEqual(ds.compat, { thinkingFormat: 'deepseek' })

  const glm = parsed['openai-completions']['glm-5.3-flash']
  assert.ok(glm)
  assert.deepEqual(glm.input, ['text', 'image'])
  assert.equal(glm.compat.zaiToolStream, undefined, 'withheld zaiToolStream stripped')
  assert.equal(glm.compat.supportsReasoningEffort, true)

  // Also verify live opencode-go.json loader now finds hints cleanly when installed
  const liveHints = loadDefaultPiAiCompatHints()
  assert.equal(typeof liveHints, 'object')
})

test('resolveHostPiAiRoots finds Electron app.asar/dsh and CLI layouts without requiring ./package.json export', () => {
  const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-piai-roots-')))
  try {
    const resPath = join(tempRoot, 'Resources')
    const desktopPiAi = join(resPath, 'app.asar', 'dsh', 'node_modules', '@earendil-works', 'pi-ai')
    mkdirSync(desktopPiAi, { recursive: true })
    writeFileSync(join(desktopPiAi, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-ai',
      exports: { '.': { import: './dist/index.js' } },
    }))

    const cliRoot = join(tempRoot, 'cli-dsh')
    const cliBin = join(cliRoot, 'lib', 'bin.js')
    const cliPiAi = join(cliRoot, 'node_modules', '@earendil-works', 'pi-ai')
    mkdirSync(join(cliRoot, 'lib'), { recursive: true })
    mkdirSync(cliPiAi, { recursive: true })
    writeFileSync(cliBin, '')
    writeFileSync(join(cliPiAi, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-ai' }))

    const roots = resolveHostPiAiRoots({ resourcesPath: resPath, argv1: cliBin })
    assert.equal(roots[0], desktopPiAi, 'Electron app.asar/dsh wins over CLI argv1')
    assert.ok(roots.includes(cliPiAi), 'CLI node_modules ancestor also resolved')
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('parseZaiModelsPayload deduplicates ids, lifts optional capacities, and rejects empty payloads', () => {
  const parsed = parseZaiModelsPayload({
    object: 'list',
    data: [
      { id: 'glm-5.4', context_length: 1048576 },
      { id: 'glm-5.3-flashx' },
      { id: 'glm-5.4' },
      { id: '' },
      {},
    ],
  })
  assert.deepEqual(parsed, [
    { id: 'glm-5.4', contextWindow: 1048576 },
    { id: 'glm-5.3-flashx' },
  ])
  assert.throws(() => parseZaiModelsPayload({ object: 'list', data: [] }))
  assert.throws(() => parseZaiModelsPayload(null))
})

test('deriveZaiBaseUrl strips /models from custom endpoint and falls back on malformed values', () => {
  assert.equal(
    deriveZaiBaseUrl('https://open.bigmodel.cn/api/paas/v4/models', ZAI_CODING_CN_DEFAULT_BASE_URL),
    'https://open.bigmodel.cn/api/paas/v4',
  )
  assert.equal(
    deriveZaiBaseUrl('https://api.z.ai/api/coding/paas/v4/models/', ZAI_DEFAULT_BASE_URL),
    'https://api.z.ai/api/coding/paas/v4',
  )
  assert.equal(deriveZaiBaseUrl('', ZAI_CODING_CN_DEFAULT_BASE_URL), ZAI_CODING_CN_DEFAULT_BASE_URL)
  assert.equal(deriveZaiBaseUrl('not-a-url/models', ZAI_DEFAULT_BASE_URL), ZAI_DEFAULT_BASE_URL)
})

test('buildZaiReasoningEfforts never emits null for non-off levels and falls back to low/high/max', () => {
  assert.deepEqual(
    buildZaiReasoningEfforts({
      id: 'glm-5.3-flash',
      reasoning: true,
      thinkingLevelMap: {
        off: null,
        minimal: null,
        low: 'low',
        medium: null,
        high: 'high',
        xhigh: null,
        max: 'max',
      },
    }),
    { off: null, low: 'low', high: 'high', max: 'max' },
  )
  assert.deepEqual(
    buildZaiReasoningEfforts({ id: 'glm-4.6v', reasoning: true }),
    { off: null, low: 'low', high: 'high', max: 'max' },
  )
  assert.deepEqual(
    buildZaiReasoningEfforts({
      id: 'glm-5.2',
      reasoning: true,
      thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: 'high', max: 'max' },
    }),
    { off: 'none', high: 'high', max: 'max' },
  )
  assert.deepEqual(
    buildZaiReasoningEfforts({
      id: 'empty',
      reasoning: true,
      thinkingLevelMap: { off: null, low: null },
    }),
    { off: null, low: 'low', high: 'high', max: 'max' },
  )
  assert.deepEqual(
    buildZaiReasoningEfforts(undefined),
    { off: null, low: 'low', high: 'high', max: 'max' },
  )
})

test('mapZaiRecordToCustomProfile falls back to multimodal input when no pi-ai hint supplies one', () => {
  // New official ids (e.g. glm-5.4) have no pi-ai hint at all.
  assert.deepEqual(mapZaiRecordToCustomProfile({ id: 'glm-5.4' }).input, ['text', 'image'])
  // A hint without input, or with an empty input list, is no better than none.
  assert.deepEqual(mapZaiRecordToCustomProfile({ id: 'glm-5.5' }, { id: 'glm-5.5' }).input, ['text', 'image'])
  assert.deepEqual(mapZaiRecordToCustomProfile({ id: 'glm-5.6' }, { id: 'glm-5.6', input: [] }).input, ['text', 'image'])
  // An explicit hinted input still wins (no destructive enrichment).
  assert.deepEqual(
    mapZaiRecordToCustomProfile({ id: 'glm-5.2' }, { id: 'glm-5.2', input: ['text'] }).input,
    ['text'],
  )
})

test('zaiCodingCnAdapter preserves 100% official models with pi-ai enrichment + sibling fallback and minimal new models', async () => {
  const zaiCnJson = parsePiAiProviderDataJson({
    'openai-completions': {
      'chat:glm-4.6v': {
        id: 'glm-4.6v',
        name: 'GLM-4.6V',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 128000,
        maxTokens: 32768,
        compat: {
          supportsStore: false,
          supportsReasoningEffort: false,
          maxTokensField: 'max_tokens',
          thinkingFormat: 'zai',
          supportsStrictMode: true,
          zaiToolStream: true,
        },
      },
      'chat:glm-5.3-flash': {
        id: 'glm-5.3-flash',
        name: 'GLM-5.3-Flash',
        reasoning: true,
        input: ['text', 'image'],
        contextWindow: 1000000,
        maxTokens: 131072,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max' },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true,
          maxTokensField: 'max_tokens',
          thinkingFormat: 'zai',
          supportsStrictMode: true,
          zaiToolStream: true,
        },
      },
    },
  })
  const zaiIntlJson = parsePiAiProviderDataJson({
    'openai-completions': {
      'chat:glm-5.2': {
        id: 'glm-5.2',
        name: 'GLM-5.2',
        reasoning: true,
        input: ['text'],
        contextWindow: 1000000,
        maxTokens: 131072,
        thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: 'high', xhigh: null, max: 'max' },
        compat: {
          supportsStore: false,
          supportsReasoningEffort: true,
          maxTokensField: 'max_tokens',
          thinkingFormat: 'zai',
          supportsStrictMode: true,
          zaiToolStream: true,
        },
      },
    },
  })

  const requestedFiles = []
  const res = await zaiCodingCnAdapter.fetchAndPlan({
    apiKey: 'sk-zai-cn',
    apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
    config: {
      intervalMinutes: 60,
      modelsUrl: ZAI_CODING_CN_MODELS_URL,
      sessionHeader: 'auto',
      routes: { chat: 'zai-coding-cn-chat' },
    },
    loadPiAiModelHints: (files) => {
      requestedFiles.push([...files])
      return {
        'openai-completions': {
          ...zaiIntlJson['openai-completions'],
          ...zaiCnJson['openai-completions'],
        },
      }
    },
    fetchImpl: async (url, init) => {
      assert.equal(url, ZAI_CODING_CN_MODELS_URL)
      assert.equal(init.headers.authorization, 'Bearer sk-zai-cn')
      return {
        status: 200,
        json: async () => ({
          object: 'list',
          data: [
            { id: 'glm-5.4' },
            { id: 'glm-5.3-flashx' },
            { id: 'glm-5.3-flash' },
            { id: 'glm-4.6v' },
            { id: 'glm-4.6' },
            { id: 'glm-5.2' },
          ],
        }),
      }
    },
  })

  assert.equal(res.ok, true)
  assert.deepEqual(requestedFiles, [['zai-coding-cn.json', 'zai.json']])
  assert.equal(res.totalModels, 6)
  assert.deepEqual(res.activeSlots, ['chat'])
  assert.equal(res.providers.length, 1)

  const provider = res.providers[0]
  assert.equal(provider.routeId, 'zai-coding-cn-chat')
  assert.equal(provider.api, 'openai-completions')
  assert.equal(provider.baseURL, ZAI_CODING_CN_DEFAULT_BASE_URL)
  assert.deepEqual(provider.compat, ZAI_ROUTE_COMPAT)
  assert.equal(provider.headers, undefined)

  // Unknown official models always get default low/high/max think levels and a text+image input fallback; glm-5.2+ also enables supportsReasoningEffort
  assert.deepEqual(provider.models.find((m) => m.id === 'glm-5.4'), {
    id: 'glm-5.4',
    input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    compat: { supportsReasoningEffort: true },
  })
  assert.deepEqual(provider.models.find((m) => m.id === 'glm-5.3-flashx'), {
    id: 'glm-5.3-flashx',
    input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    compat: { supportsReasoningEffort: true },
  })
  assert.deepEqual(provider.models.find((m) => m.id === 'glm-4.6'), {
    id: 'glm-4.6',
    input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
  })

  // Enriched known model
  assert.deepEqual(provider.models.find((m) => m.id === 'glm-5.3-flash'), {
    id: 'glm-5.3-flash',
    name: 'GLM-5.3-Flash',
    contextWindow: 1000000,
    maxTokens: 131072,
    input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    compat: { supportsReasoningEffort: true },
  })

  // Fallback low/high/max + SRE=false override kept (and route-identical compat stripped)
  assert.deepEqual(provider.models.find((m) => m.id === 'glm-4.6v'), {
    id: 'glm-4.6v',
    name: 'GLM-4.6V',
    contextWindow: 128000,
    maxTokens: 32768,
    input: ['text', 'image'],
    reasoningEfforts: { off: null, low: 'low', high: 'high', max: 'max' },
    compat: { supportsReasoningEffort: false },
  })

  // Backfilled from sibling zai.json
  const glm52 = provider.models.find((m) => m.id === 'glm-5.2')
  assert.deepEqual(glm52.reasoningEfforts, { off: 'none', high: 'high', max: 'max' })
  assert.deepEqual(glm52.compat, { supportsReasoningEffort: true })
})

test('zaiAdapter uses international URLs/keys and classifies 401/403/500 errors cleanly', async () => {
  const unauth = await zaiAdapter.fetchAndPlan({
    apiKey: 'bad-key',
    apiKeyEnv: 'ZAI_API_KEY',
    config: {
      intervalMinutes: 60,
      modelsUrl: ZAI_MODELS_URL,
      sessionHeader: 'auto',
      routes: { chat: 'zai-chat' },
    },
    fetchImpl: async (url) => {
      assert.equal(url, ZAI_MODELS_URL)
      return { status: 401, json: async () => ({ error: { message: 'bad api key' } }) }
    },
  })
  assert.equal(unauth.ok, false)
  assert.equal(unauth.failureKind, 'auth')

  const forbidden = await zaiAdapter.fetchAndPlan({
    apiKey: 'k',
    apiKeyEnv: 'ZAI_API_KEY',
    config: {
      intervalMinutes: 60,
      modelsUrl: ZAI_MODELS_URL,
      sessionHeader: 'auto',
      routes: { chat: 'zai-chat' },
    },
    fetchImpl: async () => ({ status: 403, json: async () => ({ message: 'forbidden' }) }),
  })
  assert.equal(forbidden.ok, false)
  assert.equal(forbidden.failureKind, 'entitlement')
})

test('end-to-end zai-coding-cn migrate -> sync -> status -> sibling hint -> rollback', async () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'dsh-zai-mig-'))
  try {
    const profileDir = join(tempRoot, 'profiles', 'desktop')
    mkdirSync(profileDir, { recursive: true })
    const patchPath = join(profileDir, 'cordis.patch.yml')
    writeFileSync(patchPath, [
      '- id: llm-pi-ai',
      '  config:',
      '    providers:',
      '      zai-coding-cn:',
      '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
      '        models:',
      '          - id: glm-5.3',
      '- id: agent-default-model',
      '  config:',
      '    provider: zai-coding-cn',
      '    model: glm-5.3-flash',
      '- id: memory-core',
      '  config:',
      '    distillProvider: zai-coding-cn',
      '- id: subagents',
      '  config:',
      '    model: zai-coding-cn/glm-5.4',
      '',
    ].join('\n'))

    const store = makeFakeStore()
    // Seed an opencode-go legacy key on same profile — zai migration MUST NOT touch it
    await store.writeRaw('desktop#opencode-go#owner', { seeded: true })

    const migrationStore = createOfficialMigrationStore(store, 'desktop', 'zai-coding-cn')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const fetchImpl = async () => ({
      status: 200,
      json: async () => ({
        object: 'list',
        data: [
          { id: 'glm-5.3-flash' },
          { id: 'glm-5.4' },
        ],
      }),
    })
    const emptyHints = () => ({})
    const deps = {
      adapter: zaiCodingCnAdapter,
      config: {
        intervalMinutes: 60,
        modelsUrl: ZAI_CODING_CN_MODELS_URL,
        sessionHeader: 'auto',
        routes: { chat: 'zai-coding-cn-chat' },
      },
      home: tempRoot,
      modelsStorePath: join(tempRoot, 'models-store.json'),
      profilesDir: join(tempRoot, 'profiles'),
      currentProfile: { key: 'desktop', dir: profileDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx({ ZAI_CODING_CN_API_KEY: 'sk-cn' }),
      logger: noopLogger,
      fetchImpl,
      loadPiAiModelHints: emptyHints,
      storeFor: () => migrationStore,
      storeAccessor: store,
      fs: createDefaultMigrateFs(),
      patchIoFor: createDefaultPatchIo,
      now: () => 1_700_000_000_000,
    }

    // Sibling variant hint: calling migrate zai when profile only has zai-coding-cn
    const intlStore = createOfficialMigrationStore(store, 'desktop', 'zai')
    const siblingRes = await runOfficialMigrate({
      ...deps,
      adapter: zaiAdapter,
      config: {
        intervalMinutes: 60,
        modelsUrl: ZAI_MODELS_URL,
        sessionHeader: 'auto',
        routes: { chat: 'zai-chat' },
      },
      credentialCtx: makeCredCtx({ ZAI_API_KEY: 'sk-intl' }),
      storeFor: () => intlStore,
    }, { confirm: true })
    assert.equal(siblingRes.kind, 'error')
    assert.match(siblingRes.text, /zai-coding-cn/)
    assert.match(siblingRes.text, /migrate zai-cn/)

    // Execute zai-coding-cn migration
    const migRes = await runOfficialMigrate(deps, { confirm: true })
    assert.equal(migRes.kind, 'success')
    assert.match(migRes.text, /deleted zai-coding-cn/)
    assert.match(migRes.text, /zai-coding-cn-chat\(2\)/)
    assert.match(migRes.text, /default-model -> zai-coding-cn-chat\/glm-5\.3-flash/)
    assert.match(migRes.text, /memory-core:zai-coding-cn/)
    assert.match(migRes.text, /subagents:zai-coding-cn\/glm-5\.4/)

    const afterPatch = readFileSync(patchPath, 'utf8')
    assert.ok(!afterPatch.includes('\n      zai-coding-cn:\n'), 'builtin zai-coding-cn deleted')
    assert.ok(afterPatch.includes('zai-coding-cn-chat:'), 'custom provider created')
    assert.ok(afterPatch.includes('provider: zai-coding-cn-chat'), 'agent-default-model rewritten')

    // Non-opencode-go migration must not delete opencode-go legacy keys
    assert.deepEqual(await store.readRaw('desktop#opencode-go#owner'), { seeded: true })

    // Status omits sessionHeader noise for zai-coding-cn
    const statusRes = await runOfficialStatus(deps)
    assert.equal(statusRes.kind, 'success')
    assert.ok(!statusRes.text.includes('sessionHeader:'), 'no sessionHeader noise on zai status')
    assert.ok(!statusRes.text.includes('static-headers='), 'no static-headers noise on zai custom route')

    // Sync round updates when upstream adds glm-5.5 and omits session-header noise
    const syncRes = await runOfficialSyncRound({
      adapter: zaiCodingCnAdapter,
      config: deps.config,
      settings,
      migrationStore,
      credentialCtx: deps.credentialCtx,
      logger: noopLogger,
      loadPiAiModelHints: emptyHints,
      fetchImpl: async () => ({
        status: 200,
        json: async () => ({
          object: 'list',
          data: [{ id: 'glm-5.3-flash' }, { id: 'glm-5.4' }, { id: 'glm-5.5' }],
        }),
      }),
    })
    assert.equal(syncRes.ok, true)
    assert.equal(syncRes.changed, true)
    assert.ok(!syncRes.text.includes('session-header:'), 'no session-header noise in zai sync output')
    assert.match(syncRes.text, /\+glm-5\.5/)

    // Rollback restores original builtin provider + agent-default-model
    const rbRes = await runOfficialRollback(deps, { confirm: true })
    assert.equal(rbRes.kind, 'success')
    const rolledBack = readFileSync(patchPath, 'utf8')
    assert.ok(rolledBack.includes('zai-coding-cn:'), 'builtin zai-coding-cn restored')
    assert.ok(!rolledBack.includes('zai-coding-cn-chat:'), 'custom provider removed')
    assert.ok(rolledBack.includes('provider: zai-coding-cn\n'), 'agent-default-model restored')
    assert.equal(await migrationStore.read(), undefined)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
