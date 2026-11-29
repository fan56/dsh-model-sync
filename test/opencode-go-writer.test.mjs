// P1b offline tests: the layer that actually writes opencode-go routes into
// settings. All seams are in-memory mocks — no real ~/.dsh, no network, no
// timers. Every settings/store write path in opencode-go-writer.ts is covered.

import assert from 'node:assert/strict'
import {
  goOwnershipKey,
  mapGoModelToProfile,
  planGoRouteFields,
  planGoRoutes,
  profileHash,
} from '../lib/opencode-go-planner.js'
import {
  associateGoMoves,
  writeGoPlan,
} from '../lib/opencode-go-writer.js'
import { formatGoRoundReport } from '../lib/opencode-go-sync.js'

// B3: module-surface retirement is checked by name (not by importing a
// now-missing symbol), so a partial removal fails the test instead of the build.
const writerModule = await import('../lib/opencode-go-writer.js')
const syncModule = await import('../lib/opencode-go-sync.js')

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
const checkAsync = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.message}`)
  }
}

// ---------------------------------------------------------------------------
// Fixtures + mocks
// ---------------------------------------------------------------------------

const CHAT_BASE = 'https://opencode.ai/inference/go/openai/v1'
const MSG_BASE_OFFICIAL = 'https://opencode.ai/inference/go/anthropic/v1'
const RESP_BASE = 'https://opencode.ai/inference/go/openai/v1'

const record = (id, protocols, options = {}) => ({
  id,
  name: options.name ?? id,
  protocols,
  baseUrls: options.baseUrls ?? {},
  inputModalities: ['text'],
  provenance: 'go-official',
  ...(options.reasoning !== undefined ? { reasoning: options.reasoning } : {}),
})
const chatEntry = (id) => record(id, ['chat-completions'], { baseUrls: { 'chat-completions': CHAT_BASE } })
const msgEntry = (id) => record(id, ['messages'], { baseUrls: { messages: MSG_BASE_OFFICIAL } })
const respEntry = (id) => record(id, ['responses'], { baseUrls: { responses: RESP_BASE } })
const profile = (id, extra = {}) => ({ id, name: id, ...extra })
const routeState = (models, extra = {}) => ({ exists: true, models, ...extra })

const silentLogger = { info() {}, warn() {}, debug() {} }
const KEY = 'keyfp'
const key = (route, fingerprint = KEY) => goOwnershipKey(route, fingerprint)

function applyOp(state, op) {
  const [section, route, ...rest] = op.path
  assert.equal(section, 'providers', 'writer must only touch providers.*')
  if (op.op === 'unset') {
    if (rest.length === 0) {
      state.delete(route)
      return
    }
    const data = state.get(route)
    if (data !== undefined) delete data[rest[0]]
    return
  }
  assert.equal(op.op, 'set')
  let data = state.get(route)
  if (data === undefined) {
    data = {}
    state.set(route, data)
  }
  assert.equal(rest.length, 1)
  data[rest[0]] = structuredClone(op.value)
}

/**
 * Mock settings service. Applies ops to an in-memory providers map so a second
 * writer round sees the previous round's result. Can inject a hard rejection
 * (per route) or a single SETTINGS_CONFLICT (per route); a conflict bumps the
 * revision, like another writer committing between our two attempts.
 */
function createMockSettings({
  routes = {},
  revision = 1,
  throwFor = {},
  conflictOnce = [],
  afterMutate,
} = {}) {
  const state = new Map(Object.entries(routes).map(([route, data]) => [route, structuredClone(data)]))
  const mutations = []
  const pendingConflicts = new Set(conflictOnce)
  let currentRevision = revision
  return {
    mutations,
    state,
    get revision() { return currentRevision },
    /** Test seam: simulate an external settings edit landing mid-round. */
    bumpRevision() { currentRevision += 1 },
    describe() {
      const providers = {}
      for (const [route, data] of state) providers[route] = structuredClone(data)
      return [{
        ns: 'llm-pi-ai',
        schema: {},
        value: {},
        revision: currentRevision,
        user: { providers },
        applies: 'live',
      }]
    },
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'llm-pi-ai')
      mutations.push({ ns, ops, expectedRevision })
      const touched = new Set(ops.map((op) => op.path[1]))
      for (const route of touched) {
        if (throwFor[route] !== undefined) throw throwFor[route]
        if (pendingConflicts.has(route)) {
          pendingConflicts.delete(route)
          currentRevision += 1
          throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
        }
      }
      for (const op of ops) applyOp(state, op)
      currentRevision += 1
      // Test seam: an external edit that lands AFTER our ops are committed but
      // BEFORE mutate() returns — i.e. before the writer's post-mutate re-read.
      if (afterMutate !== undefined) await afterMutate({ state, bumpRevision: () => { currentRevision += 1 } })
    },
  }
}

function createMockStore(initial = {}) {
  const data = new Map(Object.entries(initial).map(([k, v]) => [k, structuredClone(v)]))
  const writes = []
  return {
    data,
    writes,
    async read(k) {
      const value = data.get(k)
      return value === undefined ? undefined : structuredClone(value)
    },
    async write(k, entry) {
      writes.push({ key: k, entry: structuredClone(entry) })
      data.set(k, structuredClone(entry))
    },
    async delete(k) {
      writes.push({ key: k, deleted: true })
      data.delete(k)
    },
  }
}

function createMockOverrideStorer(initial) {
  let overrides = initial === undefined ? undefined : structuredClone(initial)
  const stages = []
  return {
    stages,
    async read() {
      return overrides === undefined ? undefined : { overrides: structuredClone(overrides) }
    },
    async updateOverrides(route, value) {
      stages.push({ route, value: structuredClone(value) })
      overrides = structuredClone(value)
    },
  }
}

const deps = (settings, ownershipStore, extra = {}) => ({
  settings,
  ownershipStore,
  logger: silentLogger,
  keyFingerprint: KEY,
  ...extra,
})

const findSetModels = (mutation, route) => mutation.ops.find((op) =>
  op.op === 'set' && op.path[1] === route && op.path[2] === 'models')?.value

const currentRoutesFrom = (settings, routes) => Object.fromEntries(routes.map((route) => {
  const data = settings.state.get(route)
  if (data === undefined) return [route, { exists: false, models: [] }]
  return [route, {
    exists: true,
    models: data.models ?? [],
    api: data.api,
    baseURL: data.baseURL,
    displayName: data.displayName,
    apiKeyEnv: data.apiKeyEnv,
    overrideIds: data.modelOverrides === undefined ? [] : Object.keys(data.modelOverrides),
  }]
}))

// ---------------------------------------------------------------------------
// 1. Single-route settings write (0.12.0 catalog-reuse)
// ---------------------------------------------------------------------------

// Catalog-reuse: the writer owns ONLY `apiKeyEnv` + `models`. It must never
// write `api`/`baseURL` (they switch the host from pi-ai's builtin catalog
// provider — with its x-opencode-session wrapping — to the bare PROTOCOLS
// implementation, causing HTTP 400) nor `displayName` (display-only).
await checkAsync('write: one route sets apiKeyEnv + models; api/baseURL/displayName are never written', async () => {
  const entries = [chatEntry('hy4'), msgEntry('qwen4-max'), respEntry('grok-4.7')]
  const plan = planGoRoutes({ keyFingerprint: KEY, entries, currentRoutes: {}, ownership: {} })
  const settings = createMockSettings()
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store))

  assert.deepEqual(out.writtenRoutes, ['opencode-go'])
  assert.equal(settings.mutations.length, 1)
  const mutation = settings.mutations[0]
  const paths = mutation.ops.map((op) => op.path.join('.'))
  for (const field of ['apiKeyEnv', 'models']) {
    assert.ok(paths.includes(`providers.opencode-go.${field}`), `opencode-go.${field} missing`)
  }
  for (const field of ['api', 'baseURL', 'displayName']) {
    assert.ok(!paths.includes(`providers.opencode-go.${field}`), `${field} must never be written`)
  }
  const models = mutation.ops.find((op) => op.path[2] === 'models').value
  assert.deepEqual(models.map((m) => m.id), ['grok-4.7', 'hy4', 'qwen4-max'])
})

await checkAsync('write: legacy api/baseURL on the target route are unset in the same mutate (catalog-reuse strip)', async () => {
  const entry = chatEntry('hy4')
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [entry],
    currentRoutes: {
      'opencode-go': routeState([profile('old')], { api: 'openai-completions', baseURL: CHAT_BASE }),
    },
    ownership: {},
  })
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        api: 'openai-completions', baseURL: CHAT_BASE, displayName: 'OpenCode Go',
        apiKeyEnv: 'OPENCODE_GO_API_KEY', models: [profile('old')],
      },
    },
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.deepEqual(out.writtenRoutes, ['opencode-go'])
  const mutation = settings.mutations[0]
  const unsetFields = mutation.ops.filter((op) => op.op === 'unset').map((op) => op.path[2])
  assert.deepEqual(unsetFields.sort(), ['api', 'baseURL'])
  // displayName survives the strip untouched.
  assert.equal(mutation.ops.some((op) => op.path[2] === 'displayName'), false)
  assert.equal(settings.state.get('opencode-go').displayName, 'OpenCode Go')
  assert.equal(settings.state.get('opencode-go').api, undefined)
  assert.equal(settings.state.get('opencode-go').baseURL, undefined)
  assert.equal(out.report.some((e) => e.code === 'legacy-fields-strip'), true)
})

await checkAsync('write: change-only when fields and profiles already match (profilesEqual gate)', async () => {
  const entry = chatEntry('hy4')
  const mapped = mapGoModelToProfile(entry)
  const fields = planGoRouteFields([entry])
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        displayName: fields.displayName,
        apiKeyEnv: fields.apiKeyEnv, models: [structuredClone(mapped)],
      },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [entry],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)]) },
    ownership: {},
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.equal(settings.mutations.length, 0)
  assert.deepEqual(out.routes.map((r) => r.status), ['no-change'])
})

// ---------------------------------------------------------------------------
// 2. route-conflict → skip, no rename (§9.3 / V8); only apiKeyEnv conflicts
// ---------------------------------------------------------------------------

await checkAsync('conflict: planner-conflicted route is skipped without any mutate', async () => {
  const entries = [chatEntry('hy4')]
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries,
    currentRoutes: {
      'opencode-go': routeState([profile('old')], { apiKeyEnv: 'USER_KEY' }),
    },
    ownership: {},
  })
  const settings = createMockSettings({ routes: { 'opencode-go': { apiKeyEnv: 'USER_KEY', models: [profile('old')] } } })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.equal(out.routes.some((r) => r.route === 'opencode-go' && r.status === 'conflict'), true)
  assert.equal(out.writtenRoutes.includes('opencode-go'), false)
  for (const mutation of settings.mutations) {
    assert.equal(mutation.ops.some((op) => op.path[1] === 'opencode-go'), false)
  }
  const conflictReport = out.report.find((e) => e.code === 'route-conflict')
  assert.ok(conflictReport !== undefined)
})

await checkAsync('conflict: legacy api/baseURL values alone never conflict; they are stripped instead', async () => {
  const entries = [chatEntry('hy4')]
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries,
    currentRoutes: {
      'opencode-go': routeState([profile('old')], { api: 'anthropic-messages', baseURL: MSG_BASE_OFFICIAL }),
    },
    ownership: {},
  })
  const settings = createMockSettings({
    routes: { 'opencode-go': { api: 'anthropic-messages', baseURL: MSG_BASE_OFFICIAL, models: [profile('old')] } },
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.equal(out.routes.some((r) => r.status === 'conflict'), false)
  assert.deepEqual(out.writtenRoutes, ['opencode-go'])
  const mutation = settings.mutations[0]
  assert.deepEqual(mutation.ops.filter((op) => op.op === 'unset').map((op) => op.path[2]).sort(), ['api', 'baseURL'])
})

// ---------------------------------------------------------------------------
// 3. Empty route → whole-route unset, never `models: []` (§9.4 / V9)
// ---------------------------------------------------------------------------

await checkAsync('empty route: fully managed legacy route → unset providers.<route>, delete ledger, no models:[]', async () => {
  const current = [profile('qwen4-max')]
  const fields = planGoRouteFields([])
  const ledgerKey = key('opencode-go-msg')
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: {
      'opencode-go': routeState([mapGoModelToProfile(chatEntry('hy4'))]),
      'opencode-go-msg': routeState(current),
    },
    ownership: {
      [ledgerKey]: {
        routeFields: fields,
        managed: { 'qwen4-max': { hash: profileHash(current[0]) } },
      },
    },
  })
  const settings = createMockSettings({
    routes: {
      'opencode-go-msg': {
        api: 'anthropic-messages', baseURL: MSG_BASE_OFFICIAL, apiKeyEnv: fields.apiKeyEnv, models: structuredClone(current),
      },
    },
  })
  const store = createMockStore({ [ledgerKey]: { routeFields: fields, managed: { 'qwen4-max': { hash: profileHash(current[0]) } } } })
  const out = await writeGoPlan(plan, deps(settings, store))
  const msgMutation = settings.mutations.find((m) => m.ops.some((op) => op.path[1] === 'opencode-go-msg'))
  assert.deepEqual(msgMutation.ops, [{ op: 'unset', path: ['providers', 'opencode-go-msg'] }])
  assert.deepEqual(out.writtenRoutes, ['opencode-go', 'opencode-go-msg'].slice().sort())
  assert.equal(store.data.has(ledgerKey), false)
  for (const mutation of settings.mutations) {
    for (const op of mutation.ops) {
      if (op.op === 'set' && op.path[2] === 'models') assert.ok(op.value.length > 0)
    }
  }
})

// ---------------------------------------------------------------------------
// 4. First round: conservative claim, never delete (§6.2.4 / A3 / V5)
// ---------------------------------------------------------------------------

await checkAsync('first round: no deletion; only desired∩current claimed; preManagedSnapshot stored', async () => {
  const old = profile('old-extra')
  const settings = createMockSettings({ routes: { 'opencode-go': { models: [structuredClone(old)] } } })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(old)]) },
    ownership: {},
  })
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.deepEqual(findSetModels(settings.mutations[0], 'opencode-go').map((m) => m.id), ['hy4', 'old-extra'])
  assert.equal(out.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
  const entry = store.data.get(key('opencode-go'))
  assert.ok(entry.managed.hy4 !== undefined, 'official desired id claimed')
  assert.equal(entry.managed['old-extra'], undefined, 'user-owned id not claimed')
  assert.deepEqual(entry.preManagedSnapshot, [old])
  assert.equal(entry.missing, undefined)
})

// ---------------------------------------------------------------------------
// 5. Double-round deletion confirmation (V5 / ADR-004)
// ---------------------------------------------------------------------------

await checkAsync('deletion: round 1 keeps with missing=1, round 2 deletes (confirmRemovals=2)', async () => {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = { 'keep-a': { hash: profileHash(keep) }, 'drop-b': { hash: profileHash(drop) } }
  const ledgerKey = key('opencode-go')
  const settings = createMockSettings({ routes: { 'opencode-go': { models: structuredClone(current) } } })
  const store = createMockStore({ [ledgerKey]: { managed: structuredClone(managed), preManagedSnapshot: structuredClone(current) } })

  const first = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a')],
    currentRoutes: { 'opencode-go': routeState(structuredClone(current)) },
    ownership: { [ledgerKey]: { managed } },
  })
  const out1 = await writeGoPlan(first, deps(settings, store))
  assert.deepEqual(findSetModels(settings.mutations.at(-1), 'opencode-go').map((m) => m.id), ['drop-b', 'keep-a'])
  assert.equal(out1.report.some((e) => e.code === 'deletion-pending'), true)
  assert.equal(store.data.get(ledgerKey).missing['drop-b'], 1)

  const second = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a')],
    currentRoutes: currentRoutesFrom(settings, ['opencode-go']),
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const out2 = await writeGoPlan(second, deps(settings, store))
  assert.deepEqual(findSetModels(settings.mutations.at(-1), 'opencode-go').map((m) => m.id), ['keep-a'])
  assert.equal(out2.report.some((e) => e.code === 'deleted'), true)
  const ledgerAfter = store.data.get(ledgerKey)
  assert.equal(ledgerAfter.missing?.['drop-b'], undefined)
  assert.equal(ledgerAfter.managed['drop-b'], undefined)
})

await checkAsync('deletion: confirmRemovals=3 waits three consecutive absent rounds', async () => {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = { 'keep-a': { hash: profileHash(keep) }, 'drop-b': { hash: profileHash(drop) } }
  const ledgerKey = key('opencode-go')
  const settings = createMockSettings({ routes: { 'opencode-go': { models: structuredClone(current) } } })
  const store = createMockStore({ [ledgerKey]: { managed: structuredClone(managed), preManagedSnapshot: structuredClone(current) } })
  const planForRound = () => planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a')],
    currentRoutes: currentRoutesFrom(settings, ['opencode-go']),
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const writerDeps = deps(settings, store, { confirmRemovals: 3 })
  await writeGoPlan(planForRound(), writerDeps)
  assert.equal(store.data.get(ledgerKey).missing['drop-b'], 1)
  await writeGoPlan(planForRound(), writerDeps)
  assert.equal(store.data.get(ledgerKey).missing['drop-b'], 2)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'drop-b'), true)
  const out3 = await writeGoPlan(planForRound(), writerDeps)
  assert.equal(out3.report.some((e) => e.code === 'deleted'), true)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'drop-b'), false)
})

// C1 (verification 21 §3.2c): an upstream regression must reset the absence
// counter. Mutation M-C (deleting the reset loop) passed all 26 P1b tests, so
// this scenario is pinned permanently: absent → regression → absent again must
// still need TWO rounds, i.e. the second absence is count 1, never a delete.
await checkAsync('deletion: model regression clears missing counter and never deletes', async () => {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = { 'keep-a': { hash: profileHash(keep) }, 'drop-b': { hash: profileHash(drop) } }
  const ledgerKey = key('opencode-go')
  const settings = createMockSettings({ routes: { 'opencode-go': { models: structuredClone(current) } } })
  const store = createMockStore({
    [ledgerKey]: { managed: structuredClone(managed), preManagedSnapshot: structuredClone(current) },
  })
  const round = (entries) => {
    const plan = planGoRoutes({
      keyFingerprint: KEY,
      entries,
      currentRoutes: currentRoutesFrom(settings, ['opencode-go']),
      ownership: structuredClone(Object.fromEntries(store.data)),
    })
    return writeGoPlan(plan, deps(settings, store))
  }

  // R1: drop-b absent → counted once, still written.
  const out1 = await round([chatEntry('keep-a')])
  assert.equal(store.data.get(ledgerKey).missing?.['drop-b'], 1)
  assert.equal(out1.report.some((e) => e.code === 'deleted'), false)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'drop-b'), true)

  // R2: upstream regression — drop-b is desired again → counter cleared, no delete.
  const out2 = await round([chatEntry('keep-a'), chatEntry('drop-b')])
  assert.equal(store.data.get(ledgerKey).missing?.['drop-b'], undefined, 'regression must clear the counter')
  assert.equal(out2.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'drop-b'), true)

  // R3: absent again → starts over at 1, still kept (confirmRemovals=2).
  const out3 = await round([chatEntry('keep-a')])
  assert.equal(store.data.get(ledgerKey).missing?.['drop-b'], 1, 'counter restarts at 1 after regression')
  assert.equal(out3.report.some((e) => e.code === 'deleted'), false)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'drop-b'), true)
})

// C3 (design §14.1 / verification 21 §9): adoptExisting is a real writer input.
// It claims the route's pre-existing ids into the ledger (no immediate delete);
// a later round can then remove them through the normal double confirmation.
await checkAsync('adoptExisting claims pre-existing ids; removal waits for a later confirmed round', async () => {
  const legacy = profile('qwen4-max')
  const official = chatEntry('hy4')
  const settings = createMockSettings({ routes: { 'opencode-go': { models: [structuredClone(legacy)] } } })
  const store = createMockStore()
  const ledgerKey = key('opencode-go')

  const adoptPlan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [official],
    currentRoutes: { 'opencode-go': routeState([structuredClone(legacy)]) },
    ownership: {},
  })
  const adoptOut = await writeGoPlan(adoptPlan, deps(settings, store, { adoptExisting: true }))
  const adopted = store.data.get(ledgerKey)
  assert.ok(adopted.managed['qwen4-max'] !== undefined, 'adopt claims the pre-existing id')
  assert.ok(adopted.managed.hy4 !== undefined, 'official desired id is claimed too')
  assert.equal(adoptOut.report.some((e) => e.code === 'deleted'), false, 'adopt never deletes in its own round')
  assert.deepEqual(findSetModels(settings.mutations[0], 'opencode-go').map((m) => m.id), ['hy4', 'qwen4-max'])

  const nextPlan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [official],
    currentRoutes: currentRoutesFrom(settings, ['opencode-go']),
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const nextOut = await writeGoPlan(nextPlan, deps(settings, store))
  assert.equal(nextOut.report.some((e) => e.code === 'deletion-pending'), true, 'claimed id is now a deletion candidate')
  assert.equal(store.data.get(ledgerKey).missing?.['qwen4-max'], 1)
  assert.equal(findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'qwen4-max'), true)
})

// ---------------------------------------------------------------------------
// 6. Three deletion gates, one at a time (§6.2.4 / V6)
// ---------------------------------------------------------------------------

async function gateScenario(extra = {}) {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = { 'keep-a': { hash: profileHash(keep) }, 'drop-b': { hash: profileHash(drop) } }
  if (extra.dropManaged === false) delete managed['drop-b']
  if (extra.dropHash !== undefined) managed['drop-b'] = { hash: extra.dropHash }
  const ledgerKey = key('opencode-go')
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        models: structuredClone(current),
        ...(extra.overrideIds !== undefined
          ? { modelOverrides: Object.fromEntries(extra.overrideIds.map((id) => [id, { maxTokens: 7 }])) }
          : {}),
      },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a')],
    currentRoutes: { 'opencode-go': routeState(structuredClone(current), { overrideIds: extra.overrideIds ?? [] }) },
    ownership: { [ledgerKey]: { managed } },
    pinnedModels: extra.pinnedModels,
  })
  const store = createMockStore({ [ledgerKey]: { managed: structuredClone(managed), preManagedSnapshot: structuredClone(current) } })
  const out = await writeGoPlan(plan, deps(settings, store, { overrideStorer: createMockOverrideStorer() }))
  return { out, models: findSetModels(settings.mutations.at(-1), 'opencode-go').map((m) => m.id) }
}

await checkAsync('gate 1/3: not in ledger → kept and reported as user-owned', async () => {
  const { out, models } = await gateScenario({ dropManaged: false })
  assert.deepEqual(models, ['drop-b', 'keep-a'])
  assert.equal(out.report.some((e) => e.code === 'kept-user-owned' && e.id === 'drop-b'), true)
  assert.equal(out.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
})

await checkAsync('gate 2/3: hash mismatch → kept and reported as modified', async () => {
  const { out, models } = await gateScenario({ dropHash: 'deadbeef' })
  assert.deepEqual(models, ['drop-b', 'keep-a'])
  assert.equal(out.report.some((e) => e.code === 'kept-modified' && e.id === 'drop-b'), true)
  assert.equal(out.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
})

await checkAsync('gate 3/3a: modelOverride → kept and reported, override folded + staged', async () => {
  const { out, models } = await gateScenario({ overrideIds: ['drop-b'] })
  assert.deepEqual(models, ['drop-b', 'keep-a'])
  assert.equal(out.report.some((e) => e.code === 'kept-override' && e.id === 'drop-b'), true)
  assert.equal(out.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
})

await checkAsync('gate 3/3b: pinned model → kept and reported', async () => {
  const { out, models } = await gateScenario({ pinnedModels: ['drop-b'] })
  assert.deepEqual(models, ['drop-b', 'keep-a'])
  assert.equal(out.report.some((e) => e.code === 'kept-pinned' && e.id === 'drop-b'), true)
  assert.equal(out.report.some((e) => e.code === 'deleted' || e.code === 'deletion-pending'), false)
})

// ---------------------------------------------------------------------------
// 7. modelOverrides store-first staging (§6.2.4)
// ---------------------------------------------------------------------------

await checkAsync('overrides: folded into models, staged to store, key unset in same mutate', async () => {
  const mapped = mapGoModelToProfile(chatEntry('hy4'))
  const settings = createMockSettings({
    routes: { 'opencode-go': { models: [structuredClone(mapped)], modelOverrides: { hy4: { maxTokens: 123 } } } },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)], { overrideIds: ['hy4'] }) },
    ownership: {},
  })
  const storer = createMockOverrideStorer()
  await writeGoPlan(plan, deps(settings, createMockStore(), { overrideStorer: storer }))
  assert.equal(storer.stages.length, 1)
  assert.equal(storer.stages[0].value.hy4.maxTokens, 123)
  const mutation = settings.mutations[0]
  assert.equal(mutation.ops.some((op) => op.op === 'unset' && op.path[2] === 'modelOverrides'), true)
  assert.equal(findSetModels(mutation, 'opencode-go')[0].maxTokens, 123)
})

await checkAsync('overrides: no store seam → route skipped, settings key left intact', async () => {
  const mapped = mapGoModelToProfile(chatEntry('hy4'))
  const settings = createMockSettings({
    routes: { 'opencode-go': { models: [structuredClone(mapped)], modelOverrides: { hy4: { maxTokens: 123 } } } },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)], { overrideIds: ['hy4'] }) },
    ownership: {},
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['store-unavailable'])
  assert.equal(settings.mutations.length, 0)
  assert.ok(settings.state.get('opencode-go').modelOverrides !== undefined)
})

// ---------------------------------------------------------------------------
// 8. Partial failure + revision conflict retry (§6.2.4 / §19)
// ---------------------------------------------------------------------------

/**
 * A fully plugin-owned legacy route (0.11.x wrote it, every model's hash
 * matches the ledger): the planner plans its whole-section unset.
 */
function ownedLegacyRouteFixture(entryId = 'qwen4-max') {
  const current = [profile(entryId)]
  const fields = planGoRouteFields([])
  const ledgerKey = key('opencode-go-msg')
  const planOwned = (extraCurrentRoutes = {}, extraOwnership = {}) => planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: {
      'opencode-go-msg': routeState(structuredClone(current)),
      ...extraCurrentRoutes,
    },
    ownership: {
      [ledgerKey]: {
        routeFields: fields,
        managed: { [entryId]: { hash: profileHash(current[0]) } },
      },
      ...extraOwnership,
    },
  })
  return { current, fields, ledgerKey, planOwned }
}

await checkAsync('partial failure: one route rejected, the other written, ledger not advanced on failure', async () => {
  const legacy = ownedLegacyRouteFixture()
  const plan = legacy.planOwned()
  // M3: an unset needs a LIVE section — the mock must hold the legacy route
  // (the old code sent a pointless unset mutate for an absent section, which
  // is exactly the behavior the M3 fix removed).
  const settings = createMockSettings({
    routes: { 'opencode-go-msg': { models: [{ id: 'qwen4-max' }] } },
    throwFor: { 'opencode-go-msg': new Error('validation refused') },
  })
  const store = createMockStore({
    [legacy.ledgerKey]: { routeFields: legacy.fields, managed: { 'qwen4-max': { hash: profileHash(legacy.current[0]) } } },
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.equal(settings.mutations.length, 2, 'one isolated mutate per route')
  assert.equal(out.writtenRoutes.length, 1)
  assert.deepEqual(out.failedRoutes.map((f) => f.route), ['opencode-go-msg'])
  assert.equal(store.data.has(key('opencode-go')), true)
  assert.equal(store.data.has(legacy.ledgerKey), true, 'failed route keeps its ledger (unset never ran)')
})

await checkAsync('conflict: SETTINGS_CONFLICT re-reads revision and retries exactly once', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const settings = createMockSettings({ conflictOnce: ['opencode-go'] })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.deepEqual(out.writtenRoutes, ['opencode-go'])
  const attempts = settings.mutations.filter((m) => m.ops.some((op) => op.path[1] === 'opencode-go'))
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts.map((m) => m.expectedRevision), [1, 2])
})

await checkAsync('conflict: a second conflict is reported as failed, not retried again', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const settings = createMockSettings({ throwFor: { 'opencode-go': Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' }) } })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['conflict-retry-failed'])
  assert.equal(settings.mutations.length, 2)
})

// ---------------------------------------------------------------------------
// 8a. B4/N1 fail-closed guard (guarded callers only; production always guarded)
// ---------------------------------------------------------------------------

await checkAsync('guard (N1): stale expectedRevision at writer entry → abandon whole round, zero writes', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: {},
    ownership: {},
  })
  const settings = createMockSettings({ revision: 2 })
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store, { expectedRevision: 1 }))
  assert.deepEqual(out.settingsChanged, { expectedRevision: 1, actualRevision: 2 })
  assert.deepEqual(out.writtenRoutes, [])
  assert.deepEqual(out.failedRoutes, [])
  assert.equal(settings.mutations.length, 0, 'no settings mutate at all')
  assert.equal(store.writes.length, 0, 'no ledger write')
  assert.equal(out.routes.length, 1)
  assert.ok(out.routes.every((r) => r.reason === 'settings-changed-during-sync'))
  assert.ok(out.report.some((e) => e.code === 'settings-changed-during-sync'))
})

await checkAsync('guard (N1): SETTINGS_CONFLICT after the freshness check → abandon, never reapply the stale plan', async () => {
  const userModel = { id: 'user-saved-model', name: 'user' }
  const state = new Map([['opencode-go', { models: [] }]])
  let revision = 1
  const mutations = []
  const settings = {
    mutations,
    state,
    describe() {
      return [{
        ns: 'llm-pi-ai',
        revision,
        user: { providers: Object.fromEntries([...state].map(([r, d]) => [r, structuredClone(d)])) },
      }]
    },
    async mutate(ns, ops, expectedRevision) {
      assert.equal(ns, 'llm-pi-ai')
      mutations.push({ ops, expectedRevision })
      // Another writer lands a user edit in the narrow gap between our
      // pre-mutate descriptor read and this mutate.
      state.set('opencode-go', { models: structuredClone([userModel]) })
      revision += 1
      throw Object.assign(new Error('settings conflict'), { code: 'SETTINGS_CONFLICT' })
    },
  }
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store, { expectedRevision: 1 }))
  assert.deepEqual(out.settingsChanged, { expectedRevision: 1, actualRevision: 2 })
  assert.deepEqual(out.writtenRoutes, [])
  assert.equal(mutations.length, 1, 'exactly one rejected attempt — no retry reusing the stale plan')
  assert.deepEqual(state.get('opencode-go').models, [userModel], 'the just-saved model survived')
  assert.equal(store.writes.length, 0, 'no ledger write on abandon')
  assert.equal(out.routes[0].reason, 'settings-changed-during-sync')
})

await checkAsync('guard (N1 residual): user edit between mutate() and the post-mutate re-read abandons the round, keeps the edit and writes nothing more', async () => {
  const userModel = { id: 'user-saved-after-write', name: 'user' }
  const legacy = ownedLegacyRouteFixture()
  let edits = 0
  const settings = createMockSettings({
    revision: 1,
    afterMutate: async ({ state, bumpRevision }) => {
      // Our managed-route ops are already committed and the revision advanced,
      // but mutate() has not returned yet: the exact residual window under test.
      edits += 1
      state.set('opencode-go-msg', {
        apiKeyEnv: 'OPENCODE_GO_API_KEY',
        api: 'anthropic-messages',
        baseURL: MSG_BASE_OFFICIAL,
        models: [structuredClone(userModel)],
      })
      bumpRevision() // the user's edit bumps revision again
    },
  })
  const plan = legacy.planOwned()
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store, { expectedRevision: 1 }))

  assert.equal(edits, 1, 'the mid-window edit seam fired exactly once')
  assert.ok(out.settingsChanged, 'round abandoned with settingsChanged')
  assert.deepEqual(out.settingsLandedRoutes, ['opencode-go'], 'only the first mutate landed')
  assert.equal(settings.mutations.length, 1, 'zero additional settings writes')
  assert.equal(store.writes.length, 0, 'no ledger write after the abandoned mutate')
  assert.deepEqual(settings.state.get('opencode-go-msg').models, [userModel], 'user edit preserved byte-for-byte')
  assert.equal(out.routes.find((r) => r.route === 'opencode-go-msg').reason, 'settings-changed-during-sync')
  const report = out.report.find((e) => e.code === 'settings-changed-during-sync')
  assert.ok(report)
  assert.match(report.message, /already written: \[opencode-go\]/, 'landed route reported honestly')
  assert.match(report.message, /discarded \(no settings write\): \[opencode-go-msg\]/)
})

await checkAsync('guard (N1 residual): no mid-window edit lets both routes write; the next round is idempotent', async () => {
  const legacy = ownedLegacyRouteFixture()
  // M3: seed the live legacy section so the unset is a real mutate (an absent
  // section is ledger-only cleanup since the M3 fix).
  const settings = createMockSettings({ revision: 1, routes: { 'opencode-go-msg': { models: [{ id: 'qwen4-max' }] } } })
  const store = createMockStore()
  const plan = legacy.planOwned()
  const first = await writeGoPlan(plan, deps(settings, store, { expectedRevision: 1 }))
  assert.equal(first.settingsChanged, undefined, 'clean round is not abandoned')
  assert.deepEqual([...first.writtenRoutes].sort(), ['opencode-go', 'opencode-go-msg'])
  assert.equal(settings.mutations.length, 2, 'one mutate per route')
  assert.equal(store.writes.length, 2, 'managed route commits a ledger entry; the unset legacy route deletes its key')

  // Round 2 mirrors production: the plan is REBUILT from fresh currentRoutes,
  // so the already-unset legacy route is no longer planned at all.
  const secondPlan = legacy.planOwned({}, {})
  const fresh = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: currentRoutesFrom(settings, ['opencode-go', 'opencode-go-msg']),
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  void secondPlan
  const second = await writeGoPlan(fresh, deps(settings, store, { expectedRevision: settings.revision }))
  assert.equal(second.settingsChanged, undefined)
  assert.ok(second.routes.every((r) => r.status === 'no-change'))
  assert.equal(settings.mutations.length, 2, 'idempotent: no new settings mutate')
})

// ---------------------------------------------------------------------------
// 8b. §14.7.5 second gate + §14.7.4 fingerprint persistence
// ---------------------------------------------------------------------------

await checkAsync('second gate: canWrite=false before the only mutate → zero write, skip report, no ledger', async () => {
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const settings = createMockSettings()
  const store = createMockStore()
  let calls = 0
  const out = await writeGoPlan(plan, deps(settings, store, {
    canWrite: async () => { calls += 1; return false },
  }))
  assert.equal(calls, 1, 'gate was actually consulted')
  assert.equal(settings.mutations.length, 0, 'zero settings mutate')
  assert.deepEqual(out.writtenRoutes, [])
  assert.equal(store.writes.length, 0, 'ledger untouched')
  assert.equal(out.routes[0].status, 'skipped')
  assert.equal(out.routes[0].reason, 'route-authority')
  assert.ok(out.report.some((e) => e.code === 'skipped-route-owner'), 'skip is reported, never silent')
})

await checkAsync('second gate: state flips mid-round → only the first route writes, rest skipped', async () => {
  const legacy = ownedLegacyRouteFixture()
  const plan = legacy.planOwned()
  const settings = createMockSettings()
  const store = createMockStore()
  let calls = 0
  const out = await writeGoPlan(plan, deps(settings, store, {
    canWrite: () => { calls += 1; return calls === 1 }, // live status flips to drifted
  }))
  assert.equal(calls, 2, 'one gate check per route')
  assert.deepEqual(out.writtenRoutes, ['opencode-go'], 'only the route checked before the flip wrote')
  assert.equal(out.routes.filter((r) => r.reason === 'route-authority').length, 1)
})

await checkAsync('second gate: canWrite-unavailable is fail-closed and reported distinctly', async () => {
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const out = await writeGoPlan(plan, deps(createMockSettings(), createMockStore(), {
    canWrite: () => ({ allow: false, reason: 'canWrite-unavailable' }),
  }))
  assert.equal(out.routes[0].reason, 'canWrite-unavailable')
  assert.ok(out.report.some((e) => e.code === 'canWrite-unavailable'))
})

await checkAsync('second gate: SETTINGS_CONFLICT retry re-runs canWrite before the retry mutate', async () => {
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const settings = createMockSettings({ conflictOnce: ['opencode-go'] })
  const store = createMockStore()
  let calls = 0
  const out = await writeGoPlan(plan, deps(settings, store, {
    canWrite: () => { calls += 1; return calls === 1 }, // flip after the first attempt
  }))
  assert.equal(calls, 2, 'gate re-run on the retry path')
  assert.equal(settings.mutations.length, 1, 'the retry mutate never happened')
  assert.deepEqual(out.writtenRoutes, [])
  assert.equal(out.routes[0].reason, 'route-authority')
  assert.ok(out.report.some((e) => e.code === 'skipped-route-owner'))
})

await checkAsync('fingerprint: onOwnWrite only after settings+ledger success, per-route on partial failure', async () => {
  const legacy = ownedLegacyRouteFixture()
  const plan = legacy.planOwned()
  const settings = createMockSettings({ throwFor: { 'opencode-go-msg': new Error('validation refused') } })
  const store = createMockStore({
    [legacy.ledgerKey]: { routeFields: legacy.fields, managed: { 'qwen4-max': { hash: profileHash(legacy.current[0]) } } },
  })
  const owned = []
  const out = await writeGoPlan(plan, deps(settings, store, {
    onOwnWrite: (route, ids) => { owned.push({ route, ids }) },
  }))
  assert.equal(out.writtenRoutes.length, 1)
  assert.deepEqual(owned.map((e) => e.route).sort(), ['opencode-go'])
  assert.ok(owned[0].ids.length >= 1, 'managed ids recorded from the committed ledger')
  assert.ok(!owned.some((e) => e.route === 'opencode-go-msg'), 'failed route never updates the fingerprint')
})

await checkAsync('fingerprint: no-change round and failed ledger commit do not call onOwnWrite', async () => {
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const settings = createMockSettings()
  const store = createMockStore()
  let owned = 0
  const writer = () => deps(settings, store, { onOwnWrite: () => { owned += 1 } })
  const first = await writeGoPlan(plan, writer())
  assert.equal(first.writtenRoutes.length, 1)
  assert.equal(owned, 1, 'successful own write updated once')
  const second = await writeGoPlan(plan, writer())
  assert.equal(second.routes[0].status, 'no-change')
  assert.equal(owned, 1, 'no-change round does not update the fingerprint')

  const failingLedger = { ...createMockStore(), async write() { throw new Error('ledger full') } }
  owned = 0
  const out = await writeGoPlan(plan, deps(createMockSettings(), failingLedger, { onOwnWrite: () => { owned += 1 } }))
  assert.equal(out.writtenRoutes.length, 1, 'settings still landed')
  assert.equal(owned, 0, 'ledger commit failed → fingerprint not updated')
})

// ---------------------------------------------------------------------------
// 9. Ledger keyed by <route>#<keyFingerprint> (§6.1 / ADR-004)
// ---------------------------------------------------------------------------

await checkAsync('ledger: the same route under two keys is stored in two separate entries', async () => {
  const store = createMockStore()
  for (const fingerprint of ['A', 'B']) {
    const plan = planGoRoutes({
      keyFingerprint: fingerprint,
      entries: [chatEntry('hy4')],
      currentRoutes: {},
      ownership: {},
    })
    await writeGoPlan(plan, deps(createMockSettings(), store, { keyFingerprint: fingerprint }))
  }
  assert.deepEqual([...store.data.keys()].sort(), ['opencode-go#A', 'opencode-go#B'])
})

// ---------------------------------------------------------------------------
// 9b. Migration-owned ledger fields are inherited, never overwritten (§14.3).
// P1d-2 regression: the go writer rebuilds the ledger entry every round — even
// no-change — and used to drop `preManagedSection` / `appliedAddedIds`, so a
// later migrate rollback reported `snapshot-missing`. The writer must inherit
// every field it does not own from the prior entry byte-for-byte. These tests
// go RED the moment the writer recreates the entry from scratch again.
// ---------------------------------------------------------------------------

const MIGRATION_FIELDS = () => ({
  preManagedSection: {
    apiKeyEnv: 'OPENCODE_GO_API_KEY',
    api: 'openai-completions',
    models: [{ id: 'legacy-id', name: 'legacy-id' }],
  },
  appliedAddedIds: ['legacy-id', 'hy4'],
  // A future migration-period field must ride along too: the writer inherits
  // everything it does not own, not just today's two known fields.
  someFutureMigrationField: { capturedAt: 42, nested: ['a', 'b'] },
})

const assertMigrationFields = (entry, expected, label) => {
  assert.ok(entry !== undefined, `${label}: ledger entry still exists`)
  for (const field of Object.keys(expected)) {
    assert.equal(
      JSON.stringify(entry[field]),
      JSON.stringify(expected[field]),
      `${label}: ${field} is byte-identical`,
    )
  }
}

await checkAsync('ledger: no-change round inherits migration-owned fields byte-for-byte', async () => {
  const mapped = mapGoModelToProfile(chatEntry('hy4'))
  const fields = planGoRouteFields([chatEntry('hy4')])
  const ledgerKey = key('opencode-go')
  const migration = MIGRATION_FIELDS()
  const store = createMockStore({
    [ledgerKey]: {
      routeFields: fields,
      managed: { hy4: { hash: profileHash(mapped) } },
      preManagedSnapshot: [structuredClone(mapped)],
      ...migration,
    },
  })
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        api: fields.api, baseURL: fields.baseURL, displayName: fields.displayName,
        apiKeyEnv: fields.apiKeyEnv, models: [structuredClone(mapped)],
      },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)]) },
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.deepEqual(out.routes.map((r) => r.status), ['no-change'])
  assert.equal(settings.mutations.length, 0, 'no settings write')
  assertMigrationFields(store.data.get(ledgerKey), migration, 'no-change')
})

await checkAsync('ledger: model-write round (upstream add) inherits migration-owned fields byte-for-byte', async () => {
  const legacy = profile('legacy-extra')
  const fields = planGoRouteFields([chatEntry('hy4')])
  const ledgerKey = key('opencode-go')
  const migration = MIGRATION_FIELDS()
  const store = createMockStore({ [ledgerKey]: { routeFields: fields, managed: {}, ...migration } })
  const settings = createMockSettings({
    routes: { 'opencode-go': { models: [structuredClone(legacy)] } },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(legacy)]) },
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.deepEqual(out.routes.map((r) => r.status), ['wrote'])
  assert.ok(
    findSetModels(settings.mutations.at(-1), 'opencode-go').some((m) => m.id === 'hy4'),
    'upstream-added model was written',
  )
  assertMigrationFields(store.data.get(ledgerKey), migration, 'model-write')
})

await checkAsync('ledger: deletion-candidate round inherits migration-owned fields byte-for-byte', async () => {
  const keep = profile('keep-a')
  const drop = profile('drop-b')
  const current = [keep, drop]
  const managed = { 'keep-a': { hash: profileHash(keep) }, 'drop-b': { hash: profileHash(drop) } }
  const ledgerKey = key('opencode-go')
  const migration = MIGRATION_FIELDS()
  const settings = createMockSettings({ routes: { 'opencode-go': { models: structuredClone(current) } } })
  const store = createMockStore({ [ledgerKey]: { managed: structuredClone(managed), ...migration } })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a')],
    currentRoutes: currentRoutesFrom(settings, ['opencode-go']),
    ownership: structuredClone(Object.fromEntries(store.data)),
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.equal(out.report.some((e) => e.code === 'deletion-pending'), true)
  assert.equal(store.data.get(ledgerKey).missing['drop-b'], 1, 'deletion counter advanced (writer-owned field changed)')
  assertMigrationFields(store.data.get(ledgerKey), migration, 'deletion-candidate')
})

// ---------------------------------------------------------------------------
// 10. moved association (P1a verification concern ③)
// ---------------------------------------------------------------------------

check('moved: a removal on A plus an add of the same id on B reads as one moved line', () => {
  const report = [
    { level: 'info', code: 'deletion-candidate', route: 'opencode-go', slot: 'chat', id: 'qwen4-max', message: 'passes gates' },
    { level: 'info', code: 'added', route: 'opencode-go-msg', slot: 'msg', id: 'qwen4-max', message: 'added' },
    { level: 'info', code: 'overwrote-managed', route: 'opencode-go', slot: 'chat', id: 'hy4', message: 'refreshed' },
  ]
  const out = associateGoMoves(report)
  assert.equal(out.filter((e) => e.code === 'moved').length, 1)
  const moved = out.find((e) => e.code === 'moved')
  assert.equal(moved.message, 'model qwen4-max moved from opencode-go to opencode-go-msg (source removal pending confirmation)')
  assert.equal(out.some((e) => e.code === 'deletion-candidate' || e.code === 'added'), false)
  assert.equal(out.some((e) => e.code === 'overwrote-managed'), true, 'unrelated entries survive')
})

check('moved: a confirmed deletion plus add reports a plain move (no pending label)', () => {
  const out = associateGoMoves([
    { level: 'info', code: 'deleted', route: 'opencode-go', slot: 'chat', id: 'qwen4-max', message: 'gone' },
    { level: 'info', code: 'added', route: 'opencode-go-msg', slot: 'msg', id: 'qwen4-max', message: 'added' },
  ])
  assert.equal(out[0].code, 'moved')
  assert.equal(out[0].message.includes('pending'), false)
})

await checkAsync('moved: single-route plan adds the id to the managed route and unsets the superseded legacy route (no cross-route move rows)', async () => {
  const keep = profile('keep-a')
  const moved = profile('qwen4-max')
  const currentChat = [keep, moved]
  const ledgerKey = key('opencode-go')
  const msgLedgerKey = key('opencode-go-msg')
  const settings = createMockSettings({
    routes: {
      'opencode-go': { models: structuredClone(currentChat) },
      'opencode-go-msg': { models: [structuredClone(moved)] },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('keep-a'), msgEntry('qwen4-max')],
    currentRoutes: {
      'opencode-go': routeState(structuredClone(currentChat)),
      'opencode-go-msg': routeState([structuredClone(moved)]),
    },
    ownership: {
      [ledgerKey]: {
        managed: {
          'keep-a': { hash: profileHash(keep) },
          'qwen4-max': { hash: profileHash(moved) },
        },
      },
      [msgLedgerKey]: {
        routeFields: planGoRouteFields([]),
        managed: { 'qwen4-max': { hash: profileHash(moved) } },
      },
    },
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.equal(out.report.some((e) => e.code === 'moved'), false, 'single-route topology has no cross-route moves')
  assert.equal(out.report.some((e) => e.code === 'unset-legacy-route'), true)
  assert.ok(out.report.some((e) => e.code === 'overwrote-managed' && e.id === 'qwen4-max'), 'the id refreshes on the managed route')
})

// ---------------------------------------------------------------------------
// 11. B3: eject is retired (migrate rollback is the only rollback entry)
// ---------------------------------------------------------------------------

check('eject writer + report exports are gone (no half-dead code)', () => {
  assert.equal(writerModule.ejectGoRoutes, undefined, 'writer eject implementation removed')
  assert.equal(syncModule.runGoEject, undefined, 'sync eject entry point removed')
  assert.equal(syncModule.formatGoEjectReport, undefined, 'eject report formatter removed')
  assert.equal(typeof writerModule.writeGoPlan, 'function', 'normal write path still exported')
})

await checkAsync('rollback path still restores via writeGoPlan (no eject dependency)', async () => {
  // The rollback entry lives in opencode-go-migrate.ts and never called the
  // eject writer; assert that its module surface is independent of eject.
  const migrateModule = await import('../lib/opencode-go-migrate.js')
  assert.equal(typeof migrateModule.rollbackMigration, 'function')
  assert.equal(migrateModule.ejectGoRoutes, undefined)
})

// ---------------------------------------------------------------------------
// 12. Defensive paths
// ---------------------------------------------------------------------------

await checkAsync('no settings service → all planned routes skipped, no crash', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const out = await writeGoPlan(plan, deps(undefined, createMockStore()))
  assert.equal(out.routes.every((r) => r.status === 'skipped'), true)
  assert.equal(out.writtenRoutes.length, 0)
})

check('writer does not mutate the planner result it is given', () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const before = JSON.stringify(plan)
  // associateGoMoves is pure on its input; writeGoPlan is async but the plan is
  // never written to, so the snapshot must remain byte-identical.
  const afterMoves = associateGoMoves(plan.report)
  assert.ok(afterMoves !== plan.report)
  assert.equal(JSON.stringify(plan), before)
})

// ---------------------------------------------------------------------------
// N2 — store lock timeouts stay actionable and never count as a successful route
// ---------------------------------------------------------------------------

const LOCK_PATH = '/tmp/hash.dsh-store.lock'
const lockTimeoutError = () => {
  const err = new Error(
    `Timed out after 2000ms waiting for the models-store lock (${LOCK_PATH}). ` +
    'The store was NOT modified. Retry the operation; if it keeps failing, check other running dsh processes.',
  )
  err.name = 'StoreLockTimeoutError'
  err.code = 'DSH_STORE_LOCK_TIMEOUT'
  err.lockPath = LOCK_PATH
  return err
}
const asSource = () => ({ entries: [], keyFingerprint: KEY, payloadHash: 'abc' })

// O1-minimal: the lock timeout on the ledger commit happens AFTER settings
// landed. The old `store-lock-timeout` code + "The store was NOT modified.
// Retry the operation" text were misleading (retry cannot re-claim the route).
// Keep the lock diagnostics (path/wait), but strip those two false sentences
// and report the truthful new code + reconciliation/claim advice.
await checkAsync('N2/O1: lock timeout on ledger commit is truthful (settings landed, unaccounted) and still actionable', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const store = { ...createMockStore(), async write() { throw lockTimeoutError() } }
  const out = await writeGoPlan(plan, deps(createMockSettings(), store))

  assert.equal(out.writtenRoutes.length, 0, 'a lock-timeout route must not be counted as written')
  assert.deepEqual(out.routes.map((r) => r.status), ['failed'])
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['settings-written-unaccounted'])
  const entry = out.report.find((e) => e.code === 'settings-written-unaccounted')
  assert.ok(entry, 'an actionable, truthful report entry must be present')
  assert.ok(entry.message.includes(LOCK_PATH), 'report must carry the lock path')
  const text = formatGoRoundReport(asSource(), out)
  assert.ok(text.includes(LOCK_PATH), 'user-visible text must name the lock path')
  assert.doesNotMatch(text, /The store was NOT modified/i, 'no false "store not modified" claim after settings landed')
  assert.doesNotMatch(text, /Retry the operation/i, 'no misleading retry advice after settings landed')
  assert.match(text, /settings were written but the ownership ledger was not updated/, 'truthful unaccounted state is stated')
  assert.match(text, /reconciles the write-ahead journal/, 'next-round reconciliation is stated')
  assert.match(text, /user-owned/, 'next-round user-owned consequence is stated')
  assert.match(text, /\/model-sync adopt go/, 'recovery command is stated')
})

await checkAsync('N2: lock timeout on override stage is actionable and does not mutate settings', async () => {
  const mapped = mapGoModelToProfile(chatEntry('hy4'))
  const settings = createMockSettings({
    routes: { 'opencode-go': { models: [structuredClone(mapped)], modelOverrides: { hy4: { maxTokens: 123 } } } },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)], { overrideIds: ['hy4'] }) },
    ownership: {},
  })
  const overrideStorer = { async updateOverrides() { throw lockTimeoutError() } }
  const out = await writeGoPlan(plan, deps(settings, createMockStore(), { overrideStorer }))

  assert.equal(out.writtenRoutes.length, 0, 'a lock-timeout route must not be counted as written')
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['store-lock-timeout'])
  assert.equal(settings.mutations.length, 0, 'no settings mutate may land after a store lock timeout')
  const text = formatGoRoundReport(asSource(), out)
  assert.ok(text.includes(LOCK_PATH), 'user-visible text must name the lock path')
  assert.ok(text.includes('Retry the operation'), 'user-visible text must carry the retry advice')
})

// O1-minimal: a non-lock ledger failure after a landed write is the exact
// "settings written but not recorded" shape. The old generic warning did not
// surface it in failedRoutes; now it is a truthful failure with the new code.
// The distinction from a lock failure (no false store-lock-timeout) is kept.
await checkAsync('N2/O1: non-lock ledger error after a landed write is truthful, not a false lock timeout', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  const store = { ...createMockStore(), async write() { throw new Error('ledger full') } }
  const out = await writeGoPlan(plan, deps(createMockSettings(), store))

  assert.equal(out.writtenRoutes.length, 1, 'a non-lock ledger failure still counts settings as landed')
  assert.equal(out.report.some((e) => e.code === 'settings-written-unaccounted'), true, 'truthful unaccounted-write report')
  assert.equal(out.report.some((e) => e.code === 'store-lock-timeout'), false, 'no false lock-timeout')
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['settings-written-unaccounted'], 'visible as a real failure (command kind=error)')
  assert.ok(out.report.find((e) => e.code === 'settings-written-unaccounted').message.includes('ledger full'), 'underlying error preserved')
})

// ---------------------------------------------------------------------------
// N4 — plain-object lock errors keep actionable text in the visible report
// ---------------------------------------------------------------------------

await checkAsync('N4: plain-object lock error is readable (no [object Object]) and stays fail-closed', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {},
  })
  // A non-Error plain object is still recognized structurally by isStoreLockTimeout;
  // its `message` must be lifted into the report instead of degrading to String(err).
  const plainLockError = {
    name: 'StoreLockTimeoutError',
    code: 'DSH_STORE_LOCK_TIMEOUT',
    message: `Timed out after 2000ms waiting for the models-store lock (${LOCK_PATH}). ` +
      'Retry the operation; if it keeps failing, check other running dsh processes.',
  }
  const store = { ...createMockStore(), async write() { throw plainLockError } }
  const out = await writeGoPlan(plan, deps(createMockSettings(), store))

  assert.equal(out.writtenRoutes.length, 0, 'plain-object lock error must still be fail-closed')
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['settings-written-unaccounted'])
  const entry = out.report.find((e) => e.code === 'settings-written-unaccounted')
  assert.ok(entry, 'an actionable, truthful report entry must be present')
  assert.equal(entry.message.includes('[object Object]'), false, 'report message must not degrade to [object Object]')

  const text = formatGoRoundReport(asSource(), out)
  assert.equal(text.includes('[object Object]'), false, 'user-visible text must not degrade to [object Object]')
  assert.ok(text.includes(LOCK_PATH), 'user-visible text must carry the lock path')
  assert.doesNotMatch(text, /The store was NOT modified/i, 'plain-object lock detail must not claim the store was untouched')
  assert.doesNotMatch(text, /Retry the operation/i, 'plain-object lock detail must not advise a futile retry')
  assert.match(text, /settings were written but the ownership ledger was not updated/, 'truthful state is still stated')
})

// ---------------------------------------------------------------------------
// O1-minimal (P2): truthful reporting + reason pass-through + identity field
// ownership. These pin the new behaviour after the minimal fix.
// ---------------------------------------------------------------------------

await checkAsync('O1 #9: a displayName-only drift is a no-change; identity fields are never rewritten', async () => {
  const entry = chatEntry('hy4')
  const mapped = mapGoModelToProfile(entry)
  const fields = planGoRouteFields([entry])
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        api: fields.api,
        baseURL: fields.baseURL,
        apiKeyEnv: fields.apiKeyEnv,
        displayName: 'user-renamed-display',
        models: [structuredClone(mapped)],
      },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [entry],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)]) },
    ownership: {},
  })
  const out = await writeGoPlan(plan, deps(settings, createMockStore()))
  assert.equal(settings.mutations.length, 0, 'display-name drift must not trigger a settings mutate')
  assert.deepEqual(out.routes.map((r) => r.status), ['no-change'])
  assert.equal(settings.state.get('opencode-go').displayName, 'user-renamed-display', 'display name is left untouched')
})

await checkAsync('O1 #5: a written-but-unaccounted route does not advertise an added model', async () => {
  const entry = chatEntry('hy4')
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [entry], currentRoutes: {}, ownership: {} })
  assert.equal(plan.report.some((e) => e.code === 'added'), true, 'the planner did flag a new model')
  const settings = createMockSettings()
  const store = { ...createMockStore(), async write() { throw new Error('ledger full') } }
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.equal(settings.mutations.length, 1, 'settings were written')
  assert.equal(out.report.some((e) => e.code === 'added'), false, 'no misleading added line for an unclaimed model')
  assert.equal(out.report.some((e) => e.code === 'settings-written-unaccounted'), true, 'truthful code replaces it')
})

await checkAsync('O1 #3: second-gate skip carries the real routeWriter reason (not generic route-authority)', async () => {
  const realReason = 'skipped-route-owner: none (migration gate: legacy-inline; run migrate plan/apply)'
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const out = await writeGoPlan(plan, deps(createMockSettings(), createMockStore(), {
    canWrite: () => ({ allow: false, reason: realReason }),
  }))
  assert.equal(out.routes[0].status, 'skipped')
  assert.equal(out.routes[0].reason, realReason)
  const entry = out.report.find((e) => e.route === 'opencode-go' && e.code === 'skipped-route-owner')
  assert.ok(entry, 'skip is still reported, not silent')
  assert.ok(entry.message.includes(realReason), 'skip message carries the real gate reason')
})

await checkAsync('O1 #6 (S7): abandon after an earlier landed route lists written vs discarded, not "zero writes"', async () => {
  const legacy = ownedLegacyRouteFixture()
  const plan = legacy.planOwned()
  const settings = createMockSettings()
  const store = createMockStore()
  let bumped = false
  const wrappedStore = {
    ...store,
    async read(key) {
      // After route 1 committed its ledger, bump the revision before route 2's
      // pre-mutate descriptor re-read (reproduction path A from review 51 §5).
      if (!bumped && store.writes.length > 0) {
        bumped = true
        settings.bumpRevision()
      }
      return store.read(key)
    },
  }
  const out = await writeGoPlan(plan, deps(settings, wrappedStore, { expectedRevision: 1 }))
  assert.equal(bumped, true, 'the mid-round edit seam fired')
  assert.ok(out.settingsChanged, 'the round was abandoned')
  assert.deepEqual(out.settingsLandedRoutes, ['opencode-go'], 'route 1 actually wrote settings')
  const report = out.report.find((e) => e.code === 'settings-changed-during-sync')
  assert.ok(report)
  assert.match(report.message, /already written: \[opencode-go\]/, 'written route is named')
  assert.match(report.message, /discarded \(no settings write\): \[opencode-go-msg\]/, 'discarded route is named')
  assert.doesNotMatch(report.message, /zero settings writes/, 'no false zero-write claim')
})

await checkAsync('O1 #1: a migration record persist failure is visible (record gap is not silent)', async () => {
  const plan = planGoRoutes({ keyFingerprint: KEY, entries: [chatEntry('hy4')], currentRoutes: {}, ownership: {} })
  const settings = createMockSettings()
  const out = await writeGoPlan(plan, deps(settings, createMockStore(), {
    onOwnWrite: () => { throw new Error('record store full') },
  }))
  assert.equal(settings.mutations.length, 1, 'settings landed')
  assert.equal(out.failedRoutes.length, 0, 'fingerprint-healed next round — never a failed route')
  const entry = out.report.find((e) => e.code === 'settings-written-unaccounted')
  assert.ok(entry, 'the record gap is reported, not silent')
  assert.match(entry.message, /migration record could not be persisted/)
  assert.match(entry.message, /\/model-sync adopt go/)
})

// ---------------------------------------------------------------------------
// oldfox #1 — no-change path ledger failures are honest failures
// ---------------------------------------------------------------------------

/** A plan+settings whose desired state already matches settings (no settings mutate). */
function noChangeFixture() {
  const entry = chatEntry('hy4')
  const mapped = mapGoModelToProfile(entry)
  const fields = planGoRouteFields([entry])
  const settings = createMockSettings({
    routes: {
      'opencode-go': {
        api: fields.api, baseURL: fields.baseURL, displayName: fields.displayName,
        apiKeyEnv: fields.apiKeyEnv, models: [structuredClone(mapped)],
      },
    },
  })
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [entry],
    currentRoutes: { 'opencode-go': routeState([structuredClone(mapped)]) },
    ownership: {},
  })
  return { settings, plan }
}

await checkAsync('oldfox #1: no-change ledger non-lock failure enters failedRoutes with truthful text', async () => {
  const { settings, plan } = noChangeFixture()
  const store = { ...createMockStore(), async write() { throw new Error('ledger full (seam)') } }
  const out = await writeGoPlan(plan, deps(settings, store))

  assert.equal(settings.mutations.length, 0, 'no settings write on a no-change path')
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['ledger-write-failed'], 'counted as a real failure')
  assert.equal(out.routes[0].status, 'no-change', 'settings really were unchanged')
  assert.equal(out.routes[0].reason, 'ledger-write-failed', 'machine-readable route reason')
  const report = out.report.find((e) => e.code === 'ledger-write-failed')
  assert.ok(report, 'failure is visible in the report')
  assert.equal(report.level, 'error')
  assert.doesNotMatch(report.message, /written but/, 'no false claim that settings were written')
  assert.match(report.message, /no settings writes were made/, 'states the real outcome')
  const text = formatGoRoundReport(asSource(), out)
  assert.match(text, /opencode-go: no-change \(ledger-write-failed\)/, 'round text shows the failure')
})

await checkAsync('oldfox #1: no-change ledger lock timeout keeps store-lock-timeout semantics unchanged', async () => {
  const { settings, plan } = noChangeFixture()
  const store = { ...createMockStore(), async write() { throw lockTimeoutError() } }
  const out = await writeGoPlan(plan, deps(settings, store))

  assert.equal(settings.mutations.length, 0, 'zero settings writes')
  assert.deepEqual(out.failedRoutes.map((f) => f.reason), ['store-lock-timeout'], 'lock reason unchanged')
  assert.equal(out.report.some((e) => e.code === 'ledger-write-failed'), false, 'not mislabelled as a non-lock failure')
  const text = formatGoRoundReport(asSource(), out)
  assert.ok(text.includes(LOCK_PATH), 'lock diagnostics preserved')
  assert.match(text, /Retry the operation/, 'zero-write lock advice stays truthful on a no-change path')
})

// ---------------------------------------------------------------------------
// 0.12.1 host-catalog intersection (H5a immediate removal / H5b fail-closed
// kept refusal / H2 writer-side legacy gate / M3 no-mutate cleanup / H3 strip)
// ---------------------------------------------------------------------------

await checkAsync('H5a: a deletion-candidate the host catalog does not know is removed immediately (no double-round wait)', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([{ id: 'beam-free', name: 'beam-free' }]) },
    ownership: { [key('opencode-go')]: { routeFields: planGoRouteFields([]), managed: { 'beam-free': { hash: profileHash(profile('beam-free')) } } } },
  })
  const settings = createMockSettings({ routes: { 'opencode-go': { models: [{ id: 'beam-free' }, { id: 'hy4' }] } } })
  const store = createMockStore({ [key('opencode-go')]: { routeFields: planGoRouteFields([]), managed: { 'beam-free': { hash: profileHash(profile('beam-free')) } } } })
  const out = await writeGoPlan(plan, deps(settings, store, { hostCatalogIds: ['hy4'] }))
  assert.equal(out.writtenRoutes.length, 1, 'the route wrote despite the pending removal')
  const models = findSetModels(settings.mutations[0], 'opencode-go')
  assert.deepEqual(models.map((m) => m.id), ['hy4'], 'beam-free removed in round 1 — the double-round counter can never persist when the host rejects the write')
  assert.ok(out.report.some((e) => e.code === 'deleted' && e.id === 'beam-free'))
  const ledger = store.data.get(key('opencode-go'))
  assert.equal(ledger.managed['beam-free'], undefined, 'ledger drops the removed id')
})

await checkAsync('H5b: kept host-unknown ids fail the route closed (zero writes, actionable error)', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([{ id: 'user-lag', name: 'user-lag' }]) },
    ownership: {},
  })
  const settings = createMockSettings({ routes: { 'opencode-go': { models: [{ id: 'user-lag' }] } } })
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store, { hostCatalogIds: ['hy4'] }))
  assert.deepEqual(out.failedRoutes.map((f) => ({ route: f.route, reason: f.reason })),
    [{ route: 'opencode-go', reason: 'host-catalog-unknown-models' }])
  assert.equal(settings.mutations.length, 0, 'zero settings writes — the host would reject the whole mutate')
  assert.ok(out.report.some((e) => e.code === 'host-catalog-unknown-models' && e.message.includes('user-lag')))
  assert.equal(out.report.some((e) => e.code === 'added'), false, 'no added line is advertised for an unwritten route')
})

await checkAsync('H5b: host-known ids keep writing normally (no false refusal)', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4'), chatEntry('qwen4-max')],
    currentRoutes: { 'opencode-go': routeState([{ id: 'custom-ok', name: 'custom-ok' }]) },
    ownership: {},
  })
  const settings = createMockSettings({ routes: { 'opencode-go': { models: [{ id: 'custom-ok' }] } } })
  const out = await writeGoPlan(plan, deps(settings, createMockStore(), { hostCatalogIds: ['hy4', 'qwen4-max', 'custom-ok'] }))
  assert.deepEqual(out.failedRoutes, [])
  assert.equal(out.writtenRoutes.length, 1)
})

// P1-1: host-catalog enforcement is scoped to the CATALOG-REUSE route (the
// builtin provider id). A custom go.routes.chat name keeps its own
// api/baseURL and is never validated against the runtime catalog.
await checkAsync('P1-1: a custom chat route writes host-unknown ids normally (no immediate delete, no refusal)', async () => {
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'my-go-route': routeState([{ id: 'user-lag', name: 'user-lag' }]) },
    routes: { chat: 'my-go-route' },
    ownership: {},
  })
  const settings = createMockSettings({ routes: { 'my-go-route': { models: [{ id: 'user-lag' }] } } })
  const store = createMockStore()
  const out = await writeGoPlan(plan, deps(settings, store, { hostCatalogIds: ['hy4'] }))
  assert.deepEqual(out.failedRoutes, [], 'no host-catalog-unknown-models refusal for a non-catalog route')
  assert.deepEqual(out.writtenRoutes, ['my-go-route'])
  const models = findSetModels(settings.mutations[0], 'my-go-route')
  assert.deepEqual(models.map((m) => m.id).sort(), ['hy4', 'user-lag'], 'desired + kept user id both written')
  assert.equal(out.report.some((e) => e.code === 'deleted'), false, 'no immediate delete on a non-catalog route')
})

await checkAsync('P1-1: a custom chat route deletion-candidate follows the normal two-round path', async () => {
  const fields = planGoRouteFields([])
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4')],
    currentRoutes: { 'my-go-route': routeState([{ id: 'stale-managed', name: 'stale-managed' }]) },
    routes: { chat: 'my-go-route' },
    ownership: { [goOwnershipKey('my-go-route', KEY)]: { routeFields: fields, managed: { 'stale-managed': { hash: profileHash(profile('stale-managed')) } } } },
  })
  const settings = createMockSettings({ routes: { 'my-go-route': { models: [{ id: 'stale-managed' }] } } })
  const store = createMockStore({ [goOwnershipKey('my-go-route', KEY)]: { routeFields: fields, managed: { 'stale-managed': { hash: profileHash(profile('stale-managed')) } } } })
  const out = await writeGoPlan(plan, deps(settings, store, { hostCatalogIds: ['hy4'] }))
  assert.deepEqual(out.writtenRoutes, ['my-go-route'])
  // Round 1 of 2: the candidate is kept (host-unknown immediate removal must
  // NOT fire on a route that does not reuse the builtin catalog).
  const models = findSetModels(settings.mutations[0], 'my-go-route')
  assert.deepEqual(models.map((m) => m.id).sort(), ['hy4', 'stale-managed'], 'candidate kept pending the normal confirmation')
  assert.ok(out.report.some((e) => e.code === 'deletion-pending' && e.id === 'stale-managed'))
})

await checkAsync('H2: a failed main-route write defers legacy unsets (skipped main-route-not-ready)', async () => {
  const fields = planGoRouteFields([])
  const legacyModel = profile('legacy-msg')
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4'), msgEntry('legacy-msg')],
    currentRoutes: {
      'opencode-go': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]),
      'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]),
    },
    ownership: {
      [key('opencode-go-msg')]: { routeFields: fields, managed: { 'legacy-msg': { hash: profileHash(legacyModel) } } },
    },
  })
  const settings = createMockSettings({
    routes: {
      'opencode-go': { models: [{ id: 'legacy-msg' }] },
      'opencode-go-msg': { models: [{ id: 'legacy-msg' }] },
    },
    throwFor: { 'opencode-go': new Error('validation refused') },
  })
  const store = createMockStore({
    [key('opencode-go-msg')]: { routeFields: fields, managed: { 'legacy-msg': { hash: profileHash(legacyModel) } } },
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  assert.deepEqual(out.failedRoutes.map((f) => f.route), ['opencode-go'])
  const msg = out.routes.find((r) => r.route === 'opencode-go-msg')
  assert.equal(msg.status, 'skipped')
  assert.equal(msg.reason, 'main-route-not-ready')
  assert.equal(settings.mutations.length, 1, 'only the failed main-route mutate ran; the legacy route was NOT torn down')
  assert.equal(store.data.has(key('opencode-go-msg')), true, 'legacy ledger kept (no teardown while the main route is not healthy)')
})

await checkAsync('M3: an absent section with a leftover ledger key cleans the LEDGER without any unset mutate', async () => {
  const fields = planGoRouteFields([])
  const legacyModel = profile('legacy-msg')
  const plan = planGoRoutes({
    keyFingerprint: KEY,
    entries: [chatEntry('hy4'), msgEntry('legacy-msg')],
    currentRoutes: { 'opencode-go-msg': routeState([{ id: 'legacy-msg', name: 'legacy-msg' }]) },
    ownership: {
      [key('opencode-go-msg')]: { routeFields: fields, managed: { 'legacy-msg': { hash: profileHash(legacyModel) } } },
    },
  })
  // The live descriptor has NO opencode-go-msg section (already removed).
  const settings = createMockSettings({ routes: {} })
  const store = createMockStore({
    [key('opencode-go-msg')]: { routeFields: fields, managed: { 'legacy-msg': { hash: profileHash(legacyModel) } } },
  })
  const out = await writeGoPlan(plan, deps(settings, store))
  const msg = out.routes.find((r) => r.route === 'opencode-go-msg')
  assert.equal(msg.status, 'no-change', 'no-change: the section is absent, no unset mutate exists')
  assert.equal(settings.mutations.length, 1, 'only the managed-route mutate ran (M3: no pointless unset)')
  assert.equal(store.data.has(key('opencode-go-msg')), false, 'the leftover ledger key is still deleted')
})

await checkAsync('H3: empty-string api/baseURL are stripped on any route; non-empty only on the builtin route', async () => {
  // builtin route: non-empty + empty both stripped
  const builtinPlan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')],
    currentRoutes: { 'opencode-go': routeState([], { api: 'openai-completions', baseURL: '' }) },
    ownership: {},
  })
  const builtinSettings = createMockSettings({ routes: { 'opencode-go': { models: [], api: 'openai-completions', baseURL: '' } } })
  await writeGoPlan(builtinPlan, deps(builtinSettings, createMockStore()))
  const section = builtinSettings.state.get('opencode-go')
  assert.equal(section.api, undefined, 'builtin: non-empty api stripped (catalog-reuse)')
  assert.equal(section.baseURL, undefined, 'builtin: EMPTY-string baseURL also stripped (the host rejects api:"")')

  // custom chat route name: non-empty preserved, empty stripped
  const customPlan = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')],
    routes: { chat: 'my-go-route' },
    currentRoutes: { 'my-go-route': routeState([], { api: 'openai-completions', baseURL: 'https://example.invalid' }) },
    ownership: {},
  })
  const customSettings = createMockSettings({ routes: { 'my-go-route': { models: [], api: 'openai-completions', baseURL: 'https://example.invalid' } } })
  await writeGoPlan(customPlan, deps(customSettings, createMockStore()))
  const custom = customSettings.state.get('my-go-route')
  assert.equal(custom.api, 'openai-completions', 'custom route: non-empty api PRESERVED (it needs api/baseURL to serve)')
  assert.equal(custom.baseURL, 'https://example.invalid', 'custom route: non-empty baseURL PRESERVED')

  const customEmpty = planGoRoutes({
    keyFingerprint: KEY, entries: [chatEntry('hy4')],
    routes: { chat: 'my-go-route' },
    currentRoutes: { 'my-go-route': routeState([], { api: '' }) },
    ownership: {},
  })
  const customEmptySettings = createMockSettings({ routes: { 'my-go-route': { models: [], api: '' } } })
  await writeGoPlan(customEmpty, deps(customEmptySettings, createMockStore()))
  assert.equal(customEmptySettings.state.get('my-go-route').api, undefined, 'custom route: empty-string api is garbage the host rejects — stripped everywhere')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
