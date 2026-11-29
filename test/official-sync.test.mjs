import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { opencodeGoAdapter } from '../lib/opencode-go-adapter.js'
import { runOfficialSyncRound } from '../lib/official-sync.js'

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

function makeFakeSettings(initialProviders = {}, initialDefaultModel = undefined) {
  const state = {
    revision: 1,
    providers: structuredClone(initialProviders),
    defaultModel: initialDefaultModel ? structuredClone(initialDefaultModel) : undefined,
    mutateCalls: 0,
  }
  return {
    state,
    describe() {
      const out = [{ ns: 'llm-pi-ai', revision: state.revision, user: { providers: structuredClone(state.providers) } }]
      if (state.defaultModel !== undefined) {
        out.push({ ns: 'agent-default-model', revision: state.revision, user: structuredClone(state.defaultModel) })
      }
      return out
    },
    async mutate(ns, ops, expectedRevision) {
      if (expectedRevision !== undefined && expectedRevision !== state.revision) {
        throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
      }
      state.mutateCalls += 1
      if (ns === 'llm-pi-ai') {
        for (const op of ops) {
          if (op.path[0] === 'providers' && op.path.length === 2) {
            if (op.op === 'unset') delete state.providers[op.path[1]]
            else state.providers[op.path[1]] = structuredClone(op.value)
          }
        }
      }
      state.revision += 1
    },
  }
}

function makeMemoryStore(initialRecord) {
  let rec = initialRecord ? structuredClone(initialRecord) : undefined
  return {
    async read() { return rec ? structuredClone(rec) : undefined },
    async write(next) { rec = structuredClone(next) },
    async delete() { rec = undefined },
  }
}

function makeCredCtx(map = { OPENCODE_GO_API_KEY: 'sk-valid' }) {
  return {
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            return map[ref] ? { value: map[ref] } : undefined
          },
        }
      }
      if (name === 'launchEnvironment') return { get: () => undefined }
      return undefined
    },
  }
}

const noopLogger = { info() {}, warn() {}, debug() {} }

const baseRecord = {
  version: 2,
  adapterId: 'opencode-go',
  profileKey: 'desktop',
  migratedAt: 1000,
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  builtinProviderId: 'opencode-go',
  managedRoutes: ['opencode-go-chat', 'opencode-go-msg', 'opencode-go-resp', 'opencode-go-google'],
  previousBuiltinSection: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
}

test('unmigrated profile returns not-migrated with zero fetch and zero settings writes', async () => {
  let fetched = 0
  const settings = makeFakeSettings({ 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } })
  const res = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: makeMemoryStore(undefined),
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    fetchImpl: async () => { fetched += 1; return { status: 200, json: async () => fixture } },
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'not-migrated')
  assert.equal(fetched, 0)
  assert.equal(settings.state.mutateCalls, 0)
})

test('source failure or empty payload preserves last-good models with zero writes', async () => {
  const initial = { 'opencode-go-chat': { displayName: 'OpenCode Go (Chat)', api: 'openai-completions', baseURL: 'https://opencode.ai/inference/go/openai/v1', apiKeyEnv: 'OPENCODE_GO_API_KEY', models: [{ id: 'keep-me' }] } }
  const settings = makeFakeSettings(initial)
  const res = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: makeMemoryStore(baseRecord),
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 503, json: async () => ({ message: 'down' }) }),
  })
  assert.equal(res.ok, false)
  assert.equal(res.reason, 'source-failed')
  assert.equal(res.failureKind, 'transport')
  assert.equal(settings.state.mutateCalls, 0)
  assert.deepEqual(settings.state.providers['opencode-go-chat'].models, [{ id: 'keep-me' }])
})

test('sync writes custom providers, skips no-change second round, and unsets empty protocol slot', async () => {
  const settings = makeFakeSettings({})
  const store = makeMemoryStore(baseRecord)

  const round1 = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: store,
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(round1.ok, true)
  assert.equal(round1.changed, true)
  assert.equal(settings.state.mutateCalls, 1)
  assert.ok(settings.state.providers['opencode-go-chat'])
  assert.ok(settings.state.providers['opencode-go-google'])

  // Round 2 with identical payload: zero mutate calls
  const round2 = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: store,
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(round2.ok, true)
  assert.equal(round2.changed, false)
  assert.equal(round2.reason, 'no-change')
  assert.equal(settings.state.mutateCalls, 1)

  // Round 3: google slot drops out of official listing; default model points to it -> unset + warn
  settings.state.defaultModel = { provider: 'opencode-go-google', model: 'gemini-4-argon' }
  const withoutGoogle = { object: 'list', data: fixture.data.slice(0, 3) }
  const round3 = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: store,
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => withoutGoogle }),
  })
  assert.equal(round3.ok, true)
  assert.equal(round3.changed, true)
  assert.equal(settings.state.providers['opencode-go-google'], undefined)
  assert.ok(round3.warnings.some((w) => w.includes('opencode-go-google')))
  assert.deepEqual((await store.read()).managedRoutes, ['opencode-go-chat', 'opencode-go-msg', 'opencode-go-resp'])
})

test('SETTINGS_CONFLICT retries once and succeeds', async () => {
  const settings = makeFakeSettings({})
  let first = true
  const origMutate = settings.mutate.bind(settings)
  settings.mutate = async (ns, ops, rev) => {
    if (first) {
      first = false
      settings.state.revision += 1
      throw Object.assign(new Error('stale'), { code: 'SETTINGS_CONFLICT' })
    }
    return origMutate(ns, ops, rev)
  }

  const res = await runOfficialSyncRound({
    adapter: opencodeGoAdapter,
    config: baseConfig,
    settings,
    migrationStore: makeMemoryStore(baseRecord),
    credentialCtx: makeCredCtx(),
    logger: noopLogger,
    detectHostSessionHeader: () => true,
    loadPiAiCompatHints: () => ({}),
    fetchImpl: async () => ({ status: 200, json: async () => fixture }),
  })
  assert.equal(res.ok, true)
  assert.equal(res.changed, true)
})
