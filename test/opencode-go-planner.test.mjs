// P1a offline tests: config schema defaults + pure route planner.
// 0.12.0 single-route (catalog-reuse) shape: one managed route receives ALL
// official entries; legacy protocol routes are cleanup targets.
// All fixtures are in-memory; no network, settings, credentials or timers.

import assert from 'node:assert/strict'
import { Config } from '../lib/index.js'
import {
  OPENCODE_GO_MODELS_URL,
  OPENCODE_GO_DEFAULT_INTERVAL_MINUTES,
  computeGoPayloadHash,
  parseGoModelsPayload,
} from '../lib/opencode-go-source.js'
import { deriveKeyRef } from '../lib/route-credential.js'
import {
  GO_LEGACY_ROUTE_FIELDS,
  GO_DISPLAY_NAME,
  goOwnershipKey,
  planGoRouteFields,
  planGoRoutes,
  profileHash,
} from '../lib/opencode-go-planner.js'

let failed = 0
let passed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CHAT_BASE = 'https://opencode.ai/inference/go/openai/v1'
const MSG_BASE_OFFICIAL = 'https://opencode.ai/inference/go/anthropic/v1'
const GOOGLE_BASE = 'https://opencode.ai/inference/go/google/v1beta'

const record = (id, protocols, options = {}) => ({
  id,
  name: options.name ?? id,
  protocols,
  baseUrls: options.baseUrls ?? {},
  inputModalities: options.inputModalities ?? ['text'],
  provenance: 'go-official',
  ...(options.recommendedProtocol !== undefined ? { recommendedProtocol: options.recommendedProtocol } : {}),
  ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
})

const chatEntry = (id) => record(id, ['chat-completions'], { baseUrls: { 'chat-completions': CHAT_BASE } })
const msgEntry = (id) => record(id, ['messages'], { baseUrls: { messages: MSG_BASE_OFFICIAL } })
const respEntry = (id) => record(id, ['responses'], { baseUrls: { responses: CHAT_BASE } })
const googleEntry = (id) => record(id, ['interactions'], { baseUrls: { interactions: GOOGLE_BASE } })

const profile = (id) => ({ id, name: id })
const routeState = (models = [], extra = {}) => ({ exists: true, models, ...extra })
const plan = (entries, overrides = {}) => planGoRoutes({
  keyFingerprint: 'keyfp',
  entries,
  currentRoutes: {},
  ownership: {},
  ...overrides,
})
const codes = (result) => result.report.map((entry) => entry.code)

// ---------------------------------------------------------------------------
// Config schema (design §6.2.6, P0 constants)
// ---------------------------------------------------------------------------

check('schema: go defaults are byte-for-byte the P0 constants', () => {
  const config = Config({})
  assert.equal(config.opencode.go.enabled.get(), false)
  assert.equal(config.opencode.go.ref.get(), deriveKeyRef('opencode-go'))
  assert.equal(config.opencode.go.ref.get(), 'OPENCODE_GO_API_KEY')
  assert.equal(config.opencode.go.modelsUrl.get(), OPENCODE_GO_MODELS_URL)
  assert.equal(config.opencode.go.modelsUrl.get(), 'https://opencode.ai/inference/go/v1/models')
  assert.equal(config.opencode.go.intervalMinutes.get(), 60)
  assert.equal(config.opencode.go.intervalMinutes.get(), OPENCODE_GO_DEFAULT_INTERVAL_MINUTES)
})

check('schema: go write-side defaults and route ids', () => {
  const config = Config({})
  assert.equal(config.opencode.go.adoptExisting.get(), false)
  assert.deepEqual(config.opencode.go.pinnedModels.get(), [])
  assert.equal(config.opencode.go.routes.chat.get(), 'opencode-go')
  assert.equal(config.opencode.go.routes.msg.get(), 'opencode-go-msg')
  assert.equal(config.opencode.go.routes.resp.get(), 'opencode-go-resp')
  assert.equal(config.opencode.go.routes.google.get(), 'opencode-go-google')
  assert.equal(config.opencode.go.confirmRemovals.get(), 2)
  assert.equal('compatEnrichment' in config.opencode.go, false)
})

check('schema: zen defaults to login-only with no modelsUrl', () => {
  const config = Config({})
  assert.equal(config.opencode.zen.enabled.get(), true)
  assert.equal(config.opencode.zen.ref.get(), 'OPENCODE_API_KEY')
  assert.equal(config.opencode.zen.mode.get(), 'login-only')
  assert.equal(config.opencode.zen.modelsUrl.get(), undefined)
  assert.equal(config.opencode.zen.seedFromBuiltin.get(), false)
  assert.equal(config.opencode.zen.routes.chat.get(), 'opencode-zen')
  assert.equal(config.opencode.zen.routes.msg.get(), 'opencode-zen-msg')
  assert.equal(config.opencode.zen.routes.resp.get(), 'opencode-zen-resp')
})

check('schema: user overrides win, unspecified leaves keep defaults', () => {
  const config = Config({ opencode: { go: { enabled: true, ref: 'CUSTOM_GO_KEY' } } })
  assert.equal(config.opencode.go.enabled.get(), true)
  assert.equal(config.opencode.go.ref.get(), 'CUSTOM_GO_KEY')
  assert.equal(config.opencode.go.modelsUrl.get(), OPENCODE_GO_MODELS_URL)
})

// ---------------------------------------------------------------------------
// Single-route topology (0.12.0 catalog-reuse)
// ---------------------------------------------------------------------------

check('single route: every official entry lands on the chat route, sorted by id', () => {
  const result = plan([chatEntry('zeta'), msgEntry('alpha'), respEntry('mid'), googleEntry('beta')])
  const managed = result.routes.filter((route) => route.slot === 'chat')
  assert.equal(managed.length, 1)
  assert.equal(managed[0].route, 'opencode-go')
  assert.deepEqual(managed[0].models.map((model) => model.id), ['alpha', 'beta', 'mid', 'zeta'])
  assert.equal(managed[0].skip, false)
  assert.equal(managed[0].unset, false)
})

check('single route: protocol mix no longer splits into per-protocol routes', () => {
  const result = plan([msgEntry('qwen4-max'), respEntry('grok-4.7'), googleEntry('gemini-x')])
  assert.deepEqual(result.routes.filter((route) => route.slot !== 'chat').map((route) => route.route), [])
  assert.deepEqual(result.routes[0].models.map((model) => model.id), ['gemini-x', 'grok-4.7', 'qwen4-max'])
})

check('single route: unknown protocol no longer fails closed — the model is written', () => {
  const result = plan([chatEntry('hy4'), record('mystery', ['telepathy'])])
  assert.equal(result.routes[0].models.some((model) => model.id === 'mystery'), true)
  assert.equal(codes(result).includes('unknown-protocol'), false)
  assert.equal(codes(result).includes('unsupported-protocol'), false)
})

check('route fields: only displayName + apiKeyEnv, never api/baseURL', () => {
  const fields = planGoRouteFields([chatEntry('hy4')])
  assert.deepEqual(Object.keys(fields).sort(), ['apiKeyEnv', 'displayName'])
  assert.equal(fields.displayName, GO_DISPLAY_NAME)
  assert.equal(fields.displayName, 'OpenCode Go')
  assert.equal(fields.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.equal('api' in fields, false)
  assert.equal('baseURL' in fields, false)
})

check('route fields: configured ref overrides apiKeyEnv', () => {
  const fields = planGoRouteFields([chatEntry('hy4')], 'CUSTOM_GO_KEY')
  assert.equal(fields.apiKeyEnv, 'CUSTOM_GO_KEY')
})

check('GO_LEGACY_ROUTE_FIELDS names the fields the writer must strip', () => {
  assert.deepEqual([...GO_LEGACY_ROUTE_FIELDS], ['api', 'baseURL'])
})

// ---------------------------------------------------------------------------
// Legacy-fields strip on the managed route
// ---------------------------------------------------------------------------

check('legacy-fields-strip: managed route carrying 0.11.x api/baseURL gets an info line', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: {
      'opencode-go': routeState([profile('hy4')], { api: 'openai-completions', baseURL: CHAT_BASE }),
    },
  })
  assert.equal(codes(result).includes('legacy-fields-strip'), true)
  const entry = result.report.find((item) => item.code === 'legacy-fields-strip')
  assert.equal(entry.route, 'opencode-go')
  assert.equal(entry.level, 'info')
  assert.equal(result.conflicts.length, 0)
  assert.equal(result.routes[0].skip, false)
})

check('legacy api/baseURL on the managed route is NOT a conflict (only apiKeyEnv is)', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: {
      'opencode-go': routeState([profile('hy4')], { api: 'anthropic-messages', baseURL: MSG_BASE_OFFICIAL }),
    },
  })
  assert.equal(result.conflicts.length, 0)
  assert.equal(result.routes[0].route, 'opencode-go')
})

check('conflict: a different apiKeyEnv on the managed route is skipped, not overwritten', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: {
      'opencode-go': routeState([profile('old')], { apiKeyEnv: 'USER_KEY' }),
    },
  })
  assert.equal(result.conflicts.length, 1)
  assert.deepEqual(
    [result.conflicts[0].route, result.conflicts[0].field, result.conflicts[0].actual, result.conflicts[0].expected],
    ['opencode-go', 'apiKeyEnv', 'USER_KEY', 'OPENCODE_GO_API_KEY'],
  )
  assert.equal(result.routes.some((route) => route.route === 'opencode-go'), false)
  assert.equal(codes(result).includes('route-conflict'), true)
})

check('conflict: a route that only lacks fields is compatible (no conflict)', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: { 'opencode-go': routeState([profile('old')], { exists: true }) },
  })
  assert.equal(result.conflicts.length, 0)
  assert.equal(result.routes[0].route, 'opencode-go')
})

check('keep-the-name: the managed route id comes from the chat slot config', () => {
  const result = plan([chatEntry('hy4')], { routes: { chat: 'my-go-route' } })
  assert.equal(result.routes[0].route, 'my-go-route')
})

// ---------------------------------------------------------------------------
// Legacy route cleanup (msg/resp/google = superseded targets)
// ---------------------------------------------------------------------------

check('legacy cleanup: fully plugin-managed legacy route → unset + ledger key dropped', () => {
  const current = [profile('qwen4-max')]
  const result = plan([chatEntry('hy4')], {
    currentRoutes: {
      'opencode-go-msg': routeState(current),
    },
    ownership: {
      [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
        routeFields: { displayName: 'OpenCode Go · msg', apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        managed: { 'qwen4-max': { hash: profileHash(current[0]) } },
      },
    },
  })
  const msg = result.routes.find((route) => route.slot === 'msg')
  assert.equal(msg.unset, true)
  assert.equal(msg.skip, false)
  assert.deepEqual(result.unsetRoutes, ['opencode-go-msg'])
  assert.equal(codes(result).includes('unset-legacy-route'), true)
  assert.equal(goOwnershipKey('opencode-go-msg', 'keyfp') in result.nextOwnership, false)
  assert.equal(result.routes.every((route) => !(route.skip === false && !route.unset && route.models.length === 0)), true)
})

check('legacy cleanup: a legacy route emptied earlier but still ledger-owned → unset', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: {
      'opencode-go-resp': routeState([]),
    },
    ownership: {
      [goOwnershipKey('opencode-go-resp', 'keyfp')]: {
        routeFields: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        managed: {},
      },
    },
  })
  const resp = result.routes.find((route) => route.slot === 'resp')
  assert.equal(resp.unset, true)
  assert.deepEqual(result.unsetRoutes, ['opencode-go-resp'])
})

check('legacy cleanup: user content → keep as-is + warn, no write', () => {
  const result = plan([chatEntry('hy4')], {
    currentRoutes: { 'opencode-go-msg': routeState([profile('user-model')]) },
  })
  const msg = result.routes.find((route) => route.slot === 'msg')
  assert.equal(msg.unset, false)
  assert.equal(msg.skip, true)
  assert.deepEqual(msg.models, [profile('user-model')])
  assert.equal(codes(result).includes('legacy-route-kept'), true)
  assert.equal(result.unsetRoutes.includes('opencode-go-msg'), false)
})

check('legacy cleanup: partially managed (user-edited hash) → kept, not unset', () => {
  const current = [profile('qwen4-max')]
  const result = plan([chatEntry('hy4')], {
    currentRoutes: { 'opencode-go-msg': routeState(current) },
    ownership: {
      [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
        routeFields: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        managed: { 'qwen4-max': { hash: 'stale-hash' } },
      },
    },
  })
  const msg = result.routes.find((route) => route.slot === 'msg')
  assert.equal(msg.unset, false)
  assert.equal(msg.skip, true)
  assert.equal(codes(result).includes('legacy-route-kept'), true)
})

check('legacy cleanup: never-created legacy routes are not planned at all', () => {
  const result = plan([chatEntry('hy4')])
  assert.equal(result.routes.some((route) => route.slot === 'msg' || route.slot === 'resp' || route.slot === 'google'), false)
  const withMsg = plan([chatEntry('hy4')], { currentRoutes: { 'opencode-go-google': routeState([]) } })
  const google = withMsg.routes.find((route) => route.slot === 'google')
  assert.equal(google.slot, 'google')
  assert.equal(google.skip, true)
  assert.equal(google.unset, false)
})

check('legacy cleanup: skipped entirely on an anomalous empty payload', () => {
  const result = plan([], {
    currentRoutes: { 'opencode-go': routeState([profile('keep')]), 'opencode-go-msg': routeState([profile('qwen4-max')]) },
    ownership: {
      [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
        routeFields: { apiKeyEnv: 'OPENCODE_GO_API_KEY' },
        managed: {},
      },
    },
  })
  assert.equal(result.routes.length, 1)
  assert.equal(result.routes[0].slot, 'chat')
  assert.equal(result.routes[0].skip, true)
  assert.equal(codes(result).length, 1)
  assert.equal(codes(result)[0], 'upstream-empty')
  assert.equal(result.unsetRoutes.length, 0)
})

check('empty route: empty main route after 200 keeps last-good', () => {
  const result = plan([], {
    currentRoutes: { 'opencode-go': routeState([profile('deepseek-v4.1-flash'), profile('hy4')]) },
  })
  assert.equal(result.routes[0].skip, true)
  assert.equal(result.routes[0].unset, false)
  assert.equal(codes(result).includes('upstream-empty'), true)
})

// ---------------------------------------------------------------------------
// Deletion gates (three gates, tested one at a time)
// ---------------------------------------------------------------------------

const deletionScenario = (extra = {}) => {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = {
    'keep-a': { hash: profileHash(keep) },
    'drop-b': { hash: profileHash(drop) },
  }
  if (extra.dropManaged === false) delete managed['drop-b']
  if (extra.dropHash !== undefined) managed['drop-b'] = { hash: extra.dropHash }
  const result = plan([chatEntry('keep-a')], {
    currentRoutes: {
      'opencode-go': routeState(current, {
        ...(extra.overrideIds !== undefined ? { overrideIds: extra.overrideIds } : {}),
      }),
    },
    ownership: { [goOwnershipKey('opencode-go', 'keyfp')]: { managed } },
    ...(extra.pinnedModels !== undefined ? { pinnedModels: extra.pinnedModels } : {}),
  })
  return { result, ids: result.routes[0].models.map((model) => model.id) }
}

check('deletion gate 1/3: not in ledger → kept and reported', () => {
  const { result, ids } = deletionScenario({ dropManaged: false })
  assert.deepEqual(ids, ['drop-b', 'keep-a'])
  assert.equal(codes(result).includes('kept-user-owned'), true)
  assert.equal(codes(result).includes('deletion-candidate'), false)
})

check('deletion gate 2/3: hash mismatch → kept and reported', () => {
  const { result, ids } = deletionScenario({ dropHash: 'deadbeef' })
  assert.deepEqual(ids, ['drop-b', 'keep-a'])
  assert.equal(codes(result).includes('kept-modified'), true)
})

check('deletion gate 3/3a: model override → kept and reported', () => {
  const { result, ids } = deletionScenario({ overrideIds: ['drop-b'] })
  assert.deepEqual(ids, ['drop-b', 'keep-a'])
  assert.equal(codes(result).includes('kept-override'), true)
})

check('deletion gate 3/3b: pinned model → kept and reported', () => {
  const { result, ids } = deletionScenario({ pinnedModels: ['drop-b'] })
  assert.deepEqual(ids, ['drop-b', 'keep-a'])
  assert.equal(codes(result).includes('kept-pinned'), true)
})

check('deletion gates all pass → removed from merged array and ledger', () => {
  const { result, ids } = deletionScenario()
  assert.deepEqual(ids, ['keep-a'])
  assert.equal(codes(result).includes('deletion-candidate'), true)
  const next = result.nextOwnership[goOwnershipKey('opencode-go', 'keyfp')]
  assert.deepEqual(Object.keys(next.managed), ['keep-a'])
})

check('owned routeFields refresh carries the new field shape', () => {
  const { result } = deletionScenario()
  const next = result.nextOwnership[goOwnershipKey('opencode-go', 'keyfp')]
  assert.deepEqual(Object.keys(next.routeFields ?? {}).sort(), ['apiKeyEnv', 'displayName'])
})

// ---------------------------------------------------------------------------
// Ledger keyed by keyFingerprint
// ---------------------------------------------------------------------------

check('ledger: route managed under key A is invisible under key B', () => {
  const drop = profile('drop-b')
  const owned = { managed: { 'drop-b': { hash: profileHash(drop) } } }
  const base = {
    entries: [chatEntry('keep-a')],
    currentRoutes: { 'opencode-go': routeState([profile('keep-a'), drop]) },
  }
  const underA = planGoRoutes({ ...base, keyFingerprint: 'A', ownership: { [goOwnershipKey('opencode-go', 'A')]: owned } })
  const underB = planGoRoutes({ ...base, keyFingerprint: 'B', ownership: { [goOwnershipKey('opencode-go', 'A')]: owned } })
  assert.deepEqual(underA.routes[0].models.map((model) => model.id), ['keep-a'])
  assert.deepEqual(underB.routes[0].models.map((model) => model.id), ['drop-b', 'keep-a'])
})

// ---------------------------------------------------------------------------
// Payload hash excludes created (P0 helper reused)
// ---------------------------------------------------------------------------

check('payloadHash: created does not affect the hash', () => {
  const payload = (created) => ({
    object: 'list',
    data: [{
      id: 'hy4',
      name: 'HY4',
      created,
      api: { 'chat-completions': { base_url: CHAT_BASE } },
      limit: { context: 1000, output: 100 },
      modalities: { input: ['text'] },
      capabilities: {},
    }],
  })
  const first = parseGoModelsPayload(payload(1000))
  const second = parseGoModelsPayload(payload(9999))
  assert.equal('created' in first[0], false)
  assert.equal(computeGoPayloadHash(first), computeGoPayloadHash(second))
})

check('planner: inputs are never mutated', () => {
  const entries = [chatEntry('hy4'), msgEntry('qwen4-max')]
  const currentRoutes = { 'opencode-go': routeState([profile('old')], { api: undefined }) }
  const ownership = {}
  const before = JSON.stringify({ entries, currentRoutes, ownership })
  planGoRoutes({ keyFingerprint: 'keyfp', entries, currentRoutes, ownership })
  assert.equal(JSON.stringify({ entries, currentRoutes, ownership }), before)
})

// ---------------------------------------------------------------------------
// 0.12.1 host-catalog intersection (incident migrate-go 20261129-114103)
// ---------------------------------------------------------------------------

check('hostCatalogIds: official ids the host catalog lacks are filtered out of the desired write', () => {
  const entries = [chatEntry('hy4'), chatEntry('beam-free')]
  const result = plan(entries, { hostCatalogIds: ['hy4'] })
  const chat = result.routes.find((r) => r.slot === 'chat')
  assert.deepEqual(chat.models.map((m) => m.id), ['hy4'], 'beam-free is never written')
  assert.ok(!result.desiredByRoute['opencode-go'].some((m) => m.id === 'beam-free'))
  const info = result.report.find((e) => e.code === 'needs-host-catalog')
  assert.ok(info !== undefined, 'needs-host-catalog info emitted')
  assert.match(info.message, /beam-free/)
  assert.match(info.message, /宿主内置目录|宿主升级/)
})

check('hostCatalogIds: absent option keeps the 0.12.0 full-listing behavior', () => {
  const entries = [chatEntry('hy4'), chatEntry('beam-free')]
  const result = plan(entries)
  const chat = result.routes.find((r) => r.slot === 'chat')
  assert.deepEqual(chat.models.map((m) => m.id).sort(), ['beam-free', 'hy4'])
  assert.equal(codes(result).includes('needs-host-catalog'), false)
})

check('hostCatalogIds: kept user-owned host-unknown id warns kept-host-unknown', () => {
  const entries = [chatEntry('hy4')]
  const currentRoutes = { 'opencode-go': routeState([{ id: 'user-lag', name: 'user-lag' }]) }
  const result = plan(entries, { hostCatalogIds: ['hy4'], currentRoutes })
  assert.ok(codes(result).includes('kept-user-owned'))
  const warn = result.report.find((e) => e.code === 'kept-host-unknown')
  assert.ok(warn !== undefined, 'kept-host-unknown warn emitted')
  assert.equal(warn.id, 'user-lag')
  assert.equal(warn.level, 'warn')
})

check('H2: main-route conflict defers legacy cleanup (no unset planned)', () => {
  const entries = [chatEntry('hy4'), msgEntry('legacy-msg')]
  const fields = planGoRouteFields(entries)
  const currentRoutes = {
    'opencode-go': routeState([], { apiKeyEnv: 'USER_CHANGED_KEY' }),
    'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]),
  }
  const ownership = {
    [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
      routeFields: fields,
      managed: { 'legacy-msg': { hash: profileHash({ id: 'legacy-msg', name: 'legacy-msg' }) } },
    },
  }
  const result = plan(entries, { currentRoutes, ownership })
  assert.equal(result.conflicts.length, 1, 'main route conflict detected')
  assert.equal(result.routes.some((r) => r.slot === 'msg' && r.unset), false,
    'legacy route is NOT planned for unset while the main route conflicts')
  const deferred = result.report.find((e) => e.code === 'legacy-cleanup-deferred')
  assert.ok(deferred !== undefined, 'legacy-cleanup-deferred warn emitted')
})

check('M1: legacy route with modelOverrides is kept with user content (never unset)', () => {
  const entries = [chatEntry('hy4'), msgEntry('legacy-msg')]
  const fields = planGoRouteFields(entries)
  const currentRoutes = {
    'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }], { overrideIds: ['legacy-msg'] }),
  }
  const ownership = {
    [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
      routeFields: fields,
      managed: { 'legacy-msg': { hash: profileHash({ id: 'legacy-msg', name: 'legacy-msg' }) } },
    },
  }
  const result = plan(entries, { currentRoutes, ownership })
  const msg = result.routes.find((r) => r.slot === 'msg')
  assert.equal(msg.unset, false, 'overrides block fully-managed unset (M1)')
  const warn = result.report.find((e) => e.code === 'legacy-route-kept')
  assert.ok(warn !== undefined)
  assert.match(warn.message, /modelOverrides/)
})

check('M1: legacy route with pinned id, renamed apiKeyEnv, or custom fields is kept', () => {
  const entries = [chatEntry('hy4'), msgEntry('legacy-msg')]
  const fields = planGoRouteFields(entries)
  const managedEntry = { routeFields: fields, managed: { 'legacy-msg': { hash: profileHash({ id: 'legacy-msg', name: 'legacy-msg' }) } } }
  const shapes = [
    { pinnedModels: ['legacy-msg'] },
    { currentExtra: { apiKeyEnv: 'USER_RENAMED_KEY' } },
    // unknownKeys is what sync's readRouteState derives for custom section
    // fields (headers etc.) — the planner consumes the derived list.
    { currentExtra: { headers: { 'x-custom': '1' }, unknownKeys: ['headers'] } },
  ]
  for (const shape of shapes) {
    const currentRoutes = {
      'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }], shape.currentExtra ?? {}),
    }
    const result = plan(entries, {
      currentRoutes,
      ownership: { [goOwnershipKey('opencode-go-msg', 'keyfp')]: structuredClone(managedEntry) },
      pinnedModels: shape.pinnedModels ?? [],
    })
    const msg = result.routes.find((r) => r.slot === 'msg')
    assert.equal(msg.unset, false, `shape ${JSON.stringify(Object.keys(shape))}: user content blocks unset`)
    assert.ok(result.report.some((e) => e.code === 'legacy-route-kept'), `shape ${JSON.stringify(Object.keys(shape))}: kept warn emitted`)
  }
})

check('M1: a clean fully-managed legacy route still unsets (regression guard)', () => {
  const entries = [chatEntry('hy4'), msgEntry('legacy-msg')]
  const fields = planGoRouteFields(entries)
  const currentRoutes = {
    'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]),
  }
  const result = plan(entries, {
    currentRoutes,
    ownership: {
      [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
        routeFields: fields,
        managed: { 'legacy-msg': { hash: profileHash({ id: 'legacy-msg', name: 'legacy-msg' }) } },
      },
    },
  })
  const msg = result.routes.find((r) => r.slot === 'msg')
  assert.equal(msg.unset, true, 'clean route still unsets')
  assert.equal(codes(result).includes('legacy-route-kept'), false)
})

check('P3: a legacy route kept ONLY because of pinned ids names them in the kept warn', () => {
  // Without the pinned entry the route would be fully-managed and unset; the
  // keep must explain that pinned ids are the reason it survived.
  const entries = [chatEntry('hy4'), msgEntry('legacy-msg')]
  const fields = planGoRouteFields(entries)
  const currentRoutes = {
    'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]),
  }
  const result = plan(entries, {
    currentRoutes,
    pinnedModels: ['legacy-msg'],
    ownership: {
      [goOwnershipKey('opencode-go-msg', 'keyfp')]: {
        routeFields: fields,
        managed: { 'legacy-msg': { hash: profileHash({ id: 'legacy-msg', name: 'legacy-msg' }) } },
      },
    },
  })
  const msg = result.routes.find((r) => r.slot === 'msg')
  assert.equal(msg.unset, false, 'pinned ids block the unset')
  const warn = result.report.find((e) => e.code === 'legacy-route-kept')
  assert.ok(warn !== undefined, 'kept warn emitted')
  assert.match(warn.message, /pinned: legacy-msg/, 'the warn names the pinned ids as the keep reason')
})

check('H3: legacy-fields-strip notice only fires for the builtin catalog provider route', () => {
  const entries = [chatEntry('hy4')]
  const currentRoutes = { 'opencode-go': routeState([], { api: 'openai-completions' }) }
  const builtin = plan(entries, { currentRoutes })
  assert.ok(codes(builtin).includes('legacy-fields-strip'), 'builtin route gets the strip notice')
  const custom = plan(entries, { currentRoutes: { 'my-go-route': routeState([], { api: 'openai-completions' }) }, routes: { chat: 'my-go-route' } })
  assert.equal(codes(custom).includes('legacy-fields-strip'), false, 'custom chat route name keeps its api field (it needs it to serve)')
})

check('P1-1: a custom go.routes.chat name is never restricted by the host catalog', () => {
  // A custom chat route keeps its own api/baseURL and does not reuse the
  // builtin catalog — the host never validates its ids against the runtime
  // catalog, so no filter, no lag report, no kept-host-unknown warning.
  const entries = [chatEntry('hy4'), chatEntry('beam-free')]
  const result = plan(entries, {
    hostCatalogIds: ['hy4'],
    currentRoutes: { 'my-go-route': routeState([{ id: 'user-lag', name: 'user-lag' }]) },
    routes: { chat: 'my-go-route' },
  })
  const chat = result.routes.find((r) => r.slot === 'chat')
  assert.deepEqual(chat.models.map((m) => m.id).sort(), ['beam-free', 'hy4', 'user-lag'],
    'all official entries desired + user id kept — nothing filtered')
  assert.equal(codes(result).includes('needs-host-catalog'), false, 'no lag report for a non-catalog route')
  assert.equal(codes(result).includes('kept-host-unknown'), false, 'no host-unknown warning for a non-catalog route')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1