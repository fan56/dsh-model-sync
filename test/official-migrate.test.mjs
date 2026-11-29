import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadModelsStore, resetModelsStoreCache } from '../lib/remote-catalog.js'
import { opencodeGoAdapter } from '../lib/opencode-go-adapter.js'
import { zaiCodingCnAdapter, ZAI_CODING_CN_MODELS_URL } from '../lib/zai-adapter.js'
import {
  createOfficialMigratePromptStore,
  createOfficialMigrationStore,
} from '../lib/official-store.js'
import {
  createDefaultPatchIo,
  runInteractiveMigratePicker,
  runInteractiveMigratePrompt,
  runOfficialMigrate,
  runOfficialRollback,
  runOfficialStatus,
} from '../lib/official-migrate.js'
import { createFilePatchSettingsService } from '../lib/opencode-go-patch-file.js'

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

const noopLogger = { info() {}, warn() {}, debug() {} }

function makeCredCtx(map = { OPENCODE_GO_API_KEY: 'sk-go-test' }) {
  return {
    get(name) {
      if (name === 'credentials') {
        return { async resolve(ref) { return map[ref] ? { value: map[ref] } : undefined } }
      }
      if (name === 'launchEnvironment') return { get: () => undefined }
      return undefined
    },
  }
}

function setupScratchWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'official-migrate-test-'))
  const home = join(root, 'dsh-home')
  const profilesDir = join(home, 'profiles')
  const desktopDir = join(profilesDir, 'desktop')
  const tuiDir = join(profilesDir, 'tui')
  const blankDir = join(profilesDir, 'blank')
  mkdirSync(desktopDir, { recursive: true })
  mkdirSync(tuiDir, { recursive: true })
  mkdirSync(blankDir, { recursive: true })

  const desktopPatch = [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
    '      opencode-go:',
    '        displayName: OpenCode Go',
    '        apiKeyEnv: OPENCODE_GO_API_KEY',
    '        models:',
    '          - id: deepseek-v4.1-flash',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: opencode-go',
    '    model: deepseek-v4.1-flash',
    '    reasoningEffort: high',
    '- id: dsh-subagent-registry',
    '  config:',
    '    agentSwitches:',
    '      oldfox:',
    '        model: opencode-go/deepseek-v4.1-flash',
    '',
  ].join('\n')

  const tuiPatch = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      opencode-go:',
    '        apiKeyEnv: OPENCODE_GO_API_KEY',
    '- id: agent-default-model',
    '  config:',
    '    provider: opencode-go',
    '    model: hy4-flash-free',
    '',
  ].join('\n')

  const blankPatch = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      zai-coding-cn:',
    '        apiKeyEnv: ZAI_CODING_CN_API_KEY',
    '',
  ].join('\n')

  writeFileSync(join(desktopDir, 'cordis.patch.yml'), desktopPatch)
  writeFileSync(join(tuiDir, 'cordis.patch.yml'), tuiPatch)
  writeFileSync(join(blankDir, 'cordis.patch.yml'), blankPatch)

  const storePath = join(home, 'models-store.json')
  writeFileSync(storePath, JSON.stringify({
    'desktop#migration:opencode-go': { appliedFingerprint: 'old' },
    'desktop#opencode-go#abc': { managed: {} },
  }))

  return { root, home, profilesDir, desktopDir, tuiDir, blankDir, storePath }
}

test('strict precondition rejects blank profile without existing Builtin Provider', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.blankDir, 'cordis.patch.yml')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const res = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'blank', dir: ws.blankDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => true,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
    }, { confirm: true })
    assert.equal(res.kind, 'error')
    assert.match(res.text, /No existing Builtin Provider/)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('userQuestions cancel performs zero config writes while preserving backup safety', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const beforePatch = readFileSync(patchPath, 'utf8')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    let asked = ''
    const res = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => false,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
      resolveAsk: () => ({
        async ask(req) {
          assert.equal(typeof req.questions[0].id, 'string')
          assert.ok(req.questions[0].id.length > 0)
          assert.equal('agent' in req, false, 'omits undefined agent key')
          assert.equal('signal' in req, false, 'omits undefined signal key')
          asked = req.questions[0].question
          return { answers: [{ id: req.questions[0].id, selected: ['取消'] }] }
        },
      }),
    })
    assert.equal(res.kind, 'error')
    assert.match(res.text, /Cancelled/)
    assert.match(asked, /dsh-subagent-registry:opencode-go\/deepseek-v4\.1-flash/)
    assert.equal(readFileSync(patchPath, 'utf8'), beforePatch)
    const backups = readdirSync(ws.desktopDir).filter((f) => f.startsWith('cordis.patch.yml.bak.'))
    assert.equal(backups.length, 1)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('migrate deletes builtin opencode-go, creates custom providers, rewrites default model, cleans legacy store keys, and rollback reverts cleanly', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    let migratedCallback = 0
    let rolledBackCallback = 0

    const res = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => false,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
      resolveAsk: () => ({
        async ask(req) {
          assert.equal(typeof req.questions[0].id, 'string')
          assert.ok(req.questions[0].id.length > 0)
          return { answers: [{ id: req.questions[0].id, selected: ['执行迁移'] }] }
        },
      }),
      onCurrentProfileMigrated: () => { migratedCallback += 1 },
      onCurrentProfileRolledBack: () => { rolledBackCallback += 1 },
    })

    assert.equal(res.kind, 'success', res.text)
    assert.equal(migratedCallback, 1)
    assert.match(res.text, /deleted opencode-go/)
    assert.match(res.text, /default-model -> opencode-go-chat\/deepseek-v4\.1-flash/)
    assert.match(res.text, /dsh-subagent-registry:opencode-go\/deepseek-v4\.1-flash/)

    const descs = settings.describe()
    const llm = descs.find((d) => d.ns === 'llm-pi-ai').user.providers
    assert.equal(llm['opencode-go'], undefined, 'old builtin opencode-go deleted')
    assert.ok(llm['opencode-go-chat'])
    assert.ok(llm['opencode-go-msg'])
    assert.ok(llm['opencode-go-resp'])
    assert.ok(llm['opencode-go-google'])
    assert.deepEqual(llm['opencode-go-chat'].headers, { 'x-opencode-session': 'dsh-opencode-go' })
    assert.ok(llm['zai-coding-cn'], 'unrelated provider preserved')

    const dm = descs.find((d) => d.ns === 'agent-default-model').user
    assert.equal(dm.provider, 'opencode-go-chat')
    assert.equal(dm.model, 'deepseek-v4.1-flash')

    // Legacy v0.11/v0.12 store keys cleaned up
    const rawStore = JSON.parse(readFileSync(ws.storePath, 'utf8'))
    assert.equal(rawStore['desktop#migration:opencode-go'], undefined)
    assert.equal(rawStore['desktop#opencode-go#abc'], undefined)
    assert.ok(rawStore['desktop#official-migration:opencode-go'])

    // Repeat migrate is refused
    const repeat = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
    }, { confirm: true })
    assert.equal(repeat.kind, 'error')
    assert.match(repeat.text, /already migrated/)

    // Rollback restores original builtin opencode-go and agent-default-model
    const rb = await runOfficialRollback({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      onCurrentProfileRolledBack: () => { rolledBackCallback += 1 },
    }, { confirm: true })
    assert.equal(rb.kind, 'success', rb.text)
    assert.equal(rolledBackCallback, 1)

    const afterRb = settings.describe()
    const llmAfter = afterRb.find((d) => d.ns === 'llm-pi-ai').user.providers
    assert.ok(llmAfter['opencode-go'])
    assert.equal(llmAfter['opencode-go'].displayName, 'OpenCode Go')
    assert.equal(llmAfter['opencode-go-chat'], undefined)
    assert.equal(llmAfter['opencode-go-msg'], undefined)
    assert.equal(afterRb.find((d) => d.ns === 'agent-default-model').user.provider, 'opencode-go')
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('--all-profiles migrates desktop and tui while skipping blank profile', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const desktopSettings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const res = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: desktopSettings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => true,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
    }, { allProfiles: true, confirm: true })

    assert.equal(res.kind, 'success', res.text)
    assert.match(res.text, /2 profile\(s\)/)

    const tuiSettings = createFilePatchSettingsService(createDefaultPatchIo(join(ws.tuiDir, 'cordis.patch.yml')))
    const tuiLlm = tuiSettings.describe().find((d) => d.ns === 'llm-pi-ai').user.providers
    assert.equal(tuiLlm['opencode-go'], undefined)
    assert.ok(tuiLlm['opencode-go-chat'])
    const tuiDm = tuiSettings.describe().find((d) => d.ns === 'agent-default-model').user
    assert.equal(tuiDm.provider, 'opencode-go-chat')
    assert.equal(tuiDm.model, 'deepseek-v4.1-flash', 'retired default model falls back to first available model')

    const accessor = loadModelsStore(ws.storePath)
    assert.ok(await createOfficialMigrationStore(accessor, 'desktop', 'opencode-go').read())
    assert.ok(await createOfficialMigrationStore(accessor, 'tui', 'opencode-go').read())
    assert.equal(await createOfficialMigrationStore(accessor, 'blank', 'opencode-go').read(), undefined)

    // Status read-only check on tui
    const status = await runOfficialStatus({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'tui', dir: ws.tuiDir },
      currentSettings: tuiSettings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => true,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
    })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /migration: migrated/)
    assert.match(status.text, /custom opencode-go-chat: active/)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('ambiguous userQuestions answer (both labels selected) cancels with zero writes', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const beforePatch = readFileSync(patchPath, 'utf8')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const res = await runOfficialMigrate({
      adapter: opencodeGoAdapter,
      config: baseConfig,
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx(),
      logger: noopLogger,
      detectHostSessionHeader: () => true,
      loadPiAiCompatHints: () => ({}),
      fetchImpl: async () => ({ status: 200, json: async () => fixture }),
      resolveAsk: () => ({
        async ask(req) {
          return { answers: [{ id: req.questions[0].id, selected: ['执行迁移', '取消'] }] }
        },
      }),
    })
    assert.equal(res.kind, 'error')
    assert.match(res.text, /ambiguous/i)
    assert.equal(readFileSync(patchPath, 'utf8'), beforePatch)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('runInteractiveMigratePrompt persists No decision and never asks again on subsequent /model-sync', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const beforePatch = readFileSync(patchPath, 'utf8')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const storeAccessor = loadModelsStore(ws.storePath)
    const promptStore = createOfficialMigratePromptStore(storeAccessor, 'desktop')
    const askRequests = []

    const ask = {
      async ask(req) {
        askRequests.push(req)
        assert.equal('agent' in req, false, 'must not pass undefined agent key')
        assert.equal('signal' in req, false, 'must not pass undefined signal key')
        assert.equal(typeof req.questions[0].id, 'string')
        assert.ok(req.questions[0].id.length > 0)
        const noLabel = req.questions[0].options[1].label
        return { answers: [{ id: req.questions[0].id, selected: [noLabel] }] }
      },
    }

    const opts = {
      profileKey: 'desktop',
      settings,
      ask,
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      configFor: (a) => a.id === 'opencode-go'
        ? baseConfig
        : { intervalMinutes: 60, modelsUrl: ZAI_CODING_CN_MODELS_URL, sessionHeader: 'auto', routes: { chat: 'zai-coding-cn-chat' } },
      migrationStoreFor: (id) => createOfficialMigrationStore(storeAccessor, 'desktop', id),
      promptStore,
      migrateOne: async () => { throw new Error('must not migrate when user answered No') },
      now: () => 1_700_000_000_123,
    }

    const first = await runInteractiveMigratePrompt(opts)
    assert.equal(first.prompted, true)
    assert.deepEqual(first.migratedAdapterIds, [])
    assert.deepEqual(first.declinedAdapterIds.sort(), ['opencode-go', 'zai-coding-cn'])
    assert.equal(askRequests.length, 1)
    assert.equal(readFileSync(patchPath, 'utf8'), beforePatch)

    const saved = await promptStore.read()
    assert.equal(saved.declinedAdapters['opencode-go'].reason, 'user-declined')
    assert.equal(saved.declinedAdapters['zai-coding-cn'].reason, 'user-declined')

    // Second invocation must NOT ask again
    const second = await runInteractiveMigratePrompt(opts)
    assert.equal(second.prompted, false)
    assert.equal(askRequests.length, 1)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('runInteractiveMigratePrompt Yes -> multiSelect migrates checked providers without double confirm and marks unchecked declined', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const storeAccessor = loadModelsStore(ws.storePath)
    const promptStore = createOfficialMigratePromptStore(storeAccessor, 'desktop')
    const askRequests = []

    const ask = {
      async ask(req) {
        askRequests.push(req)
        const q = req.questions[0]
        if (q.id === 'official-migrate-prompt-consent') {
          assert.equal(q.multiSelect, false)
          return { answers: [{ id: q.id, selected: [q.options[0].label] }] }
        }
        assert.equal(q.id, 'official-migrate-prompt-select')
        assert.equal(q.multiSelect, true)
        return { answers: [{ id: q.id, selected: ['zai-coding-cn'] }] }
      },
    }

    const res = await runInteractiveMigratePrompt({
      profileKey: 'desktop',
      settings,
      ask,
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      configFor: (a) => a.id === 'opencode-go'
        ? baseConfig
        : { intervalMinutes: 60, modelsUrl: ZAI_CODING_CN_MODELS_URL, sessionHeader: 'auto', routes: { chat: 'zai-coding-cn-chat' } },
      migrationStoreFor: (id) => createOfficialMigrationStore(storeAccessor, 'desktop', id),
      promptStore,
      migrateOne: (adapter) => runOfficialMigrate({
        adapter,
        config: { intervalMinutes: 60, modelsUrl: ZAI_CODING_CN_MODELS_URL, sessionHeader: 'auto', routes: { chat: 'zai-coding-cn-chat' } },
        home: ws.home,
        modelsStorePath: ws.storePath,
        profilesDir: ws.profilesDir,
        currentProfile: { key: 'desktop', dir: ws.desktopDir },
        currentSettings: settings,
        credentialCtx: makeCredCtx({ ZAI_CODING_CN_API_KEY: 'sk-zai-test' }),
        logger: noopLogger,
        loadPiAiModelHints: () => ({}),
        fetchImpl: async () => ({
          status: 200,
          json: async () => ({ object: 'list', data: [{ id: 'glm-5.4' }] }),
        }),
        resolveAsk: () => { throw new Error('must not ask confirmation a third time') },
        storeAccessor,
      }, { skipConfirm: true }),
      now: () => 1_700_000_000_456,
    })

    assert.equal(res.prompted, true)
    assert.deepEqual(res.migratedAdapterIds, ['zai-coding-cn'])
    assert.deepEqual(res.declinedAdapterIds, ['opencode-go'])
    assert.equal(askRequests.length, 2, 'consent + checklist only, no third confirmation')

    const llm = settings.describe().find((d) => d.ns === 'llm-pi-ai').user.providers
    assert.equal(llm['zai-coding-cn'], undefined, 'zai-coding-cn deleted')
    assert.ok(llm['zai-coding-cn-chat'], 'zai-coding-cn-chat created')
    assert.ok(llm['opencode-go'], 'unchecked opencode-go left intact')

    // Subsequent prompt asks nothing because zai-coding-cn is migrated and opencode-go was unchecked
    const second = await runInteractiveMigratePrompt({
      profileKey: 'desktop',
      settings,
      ask,
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      configFor: () => baseConfig,
      migrationStoreFor: (id) => createOfficialMigrationStore(storeAccessor, 'desktop', id),
      promptStore,
      migrateOne: async () => { throw new Error('unreachable') },
    })
    assert.equal(second.prompted, false)
    assert.equal(askRequests.length, 2)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('runInteractiveMigratePrompt does not record decline when ask throws or userQuestions absent', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const storeAccessor = loadModelsStore(ws.storePath)
    const promptStore = createOfficialMigratePromptStore(storeAccessor, 'desktop')

    const noChannel = await runInteractiveMigratePrompt({
      profileKey: 'desktop',
      settings,
      ask: undefined,
      adapters: [opencodeGoAdapter],
      configFor: () => baseConfig,
      migrationStoreFor: (id) => createOfficialMigrationStore(storeAccessor, 'desktop', id),
      promptStore,
      migrateOne: async () => { throw new Error('unreachable') },
    })
    assert.equal(noChannel.prompted, false)

    const dismissed = await runInteractiveMigratePrompt({
      profileKey: 'desktop',
      settings,
      ask: { async ask() { throw new Error('ASK_CANCELLED') } },
      adapters: [opencodeGoAdapter],
      configFor: () => baseConfig,
      migrationStoreFor: (id) => createOfficialMigrationStore(storeAccessor, 'desktop', id),
      promptStore,
      migrateOne: async () => { throw new Error('unreachable') },
    })
    assert.equal(dismissed.prompted, true)
    assert.deepEqual(dismissed.declinedAdapterIds, [])
    assert.deepEqual((await promptStore.read()).declinedAdapters, {})
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})

test('runInteractiveMigratePicker ignores prior decline, migrates selected providers cleanly, and falls back when non-interactive', async () => {
  const ws = setupScratchWorkspace()
  try {
    const patchPath = join(ws.desktopDir, 'cordis.patch.yml')
    const settings = createFilePatchSettingsService(createDefaultPatchIo(patchPath))
    const storeAccessor = loadModelsStore(ws.storePath)
    // Simulate a prior decline on bare /model-sync — explicit `/model-sync migrate` must ignore it
    const promptStore = createOfficialMigratePromptStore(storeAccessor, 'desktop')
    await promptStore.markDeclined(['opencode-go', 'zai-coding-cn'], 'user-declined', 1_700_000_000_000)

    const depsFor = (adapter) => ({
      adapter,
      config: adapter.id === 'opencode-go'
        ? baseConfig
        : { intervalMinutes: 60, modelsUrl: ZAI_CODING_CN_MODELS_URL, sessionHeader: 'auto', routes: { chat: 'zai-coding-cn-chat' } },
      home: ws.home,
      modelsStorePath: ws.storePath,
      profilesDir: ws.profilesDir,
      currentProfile: { key: 'desktop', dir: ws.desktopDir },
      currentSettings: settings,
      credentialCtx: makeCredCtx({ OPENCODE_GO_API_KEY: 'sk-go', ZAI_CODING_CN_API_KEY: 'sk-zai' }),
      logger: noopLogger,
      detectHostSessionHeader: () => true,
      loadPiAiCompatHints: () => ({}),
      loadPiAiModelHints: () => ({}),
      fetchImpl: async () => ({
        status: 200,
        json: async () => adapter.id === 'opencode-go'
          ? fixture
          : { object: 'list', data: [{ id: 'glm-5.4' }] },
      }),
      resolveAsk: () => { throw new Error('must not ask confirmation a second time') },
      storeAccessor,
    })

    // Non-interactive fallback -> usage error
    const noChannel = await runInteractiveMigratePicker({
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      depsFor,
      ask: undefined,
    })
    assert.equal(noChannel.kind, 'error')
    assert.match(noChannel.text, /usage: \/model-sync migrate <provider>/)

    // Interactive picker presents BOTH previously-declined providers and migrates checked zai-coding-cn
    const pickerRequests = []
    const res = await runInteractiveMigratePicker({
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      depsFor,
      ask: {
        async ask(req) {
          pickerRequests.push(req)
          const q = req.questions[0]
          assert.equal(q.id, 'official-migrate-picker')
          assert.equal(q.multiSelect, true)
          assert.deepEqual(q.options.map((o) => o.label), ['opencode-go', 'zai-coding-cn'])
          return { answers: [{ id: q.id, selected: ['zai-coding-cn'] }] }
        },
      },
    })
    assert.equal(res.kind, 'success', res.text)
    assert.equal(pickerRequests.length, 1)
    assert.match(res.text, /zai-coding-cn-chat/)

    const llm = settings.describe().find((d) => d.ns === 'llm-pi-ai').user.providers
    assert.equal(llm['zai-coding-cn'], undefined)
    assert.ok(llm['zai-coding-cn-chat'])
    assert.ok(llm['opencode-go'], 'unselected opencode-go untouched')

    // User cancels / selects empty -> zero writes
    const cancelled = await runInteractiveMigratePicker({
      adapters: [opencodeGoAdapter, zaiCodingCnAdapter],
      depsFor,
      ask: {
        async ask(req) {
          return { answers: [{ id: req.questions[0].id, selected: [] }] }
        },
      },
    })
    assert.equal(cancelled.kind, 'error')
    assert.match(cancelled.text, /Cancelled/)
  } finally {
    resetModelsStoreCache()
    rmSync(ws.root, { recursive: true, force: true })
  }
})
