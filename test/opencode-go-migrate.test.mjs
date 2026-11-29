// P1d-2: `/model-sync migrate plan|apply|rollback|status` — all offline.
//
// Every I/O dependency is injected: in-memory settings/migration store/ledger,
// a fixture official listing, injected timers, no real ~/.dsh, no network.
// Acceptance: V16 (plan read-only), V17 (consent gate), V19 (apply writes),
// V20 (rollback), V22 (single-flight), plus the two mutation-killers:
//   - removing the consent check turns the wrong-hash/no-flag tests red;
//   - removing the mutex turns the in-flight-apply test red.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { apply } from '../lib/index.js'
import {
  confirmCodeOf,
  hashCanonical,
  verifyConsent,
  buildMigrationPlan,
  applyMigration,
} from '../lib/opencode-go-migrate.js'
import { parseGoModelsPayload } from '../lib/opencode-go-source.js'
import {
  GO_MIGRATION_STORE_SERVICE,
} from '../lib/opencode-go-migration.js'
import {
  GO_FETCH_SERVICE,
  GO_OWNERSHIP_STORE_SERVICE,
  GO_OVERRIDE_STORER_SERVICE,
} from '../lib/opencode-go-sync.js'
import {
  GO_HOST_CATALOG_SERVICE,
  GO_MIGRATION_ENTRIES_SERVICE,
  GO_MIGRATION_REF_WRITER_SERVICE,
  GO_MIGRATION_MUTEX_SERVICE,
} from '../lib/index.js'
import {
  GO_SCHEDULER_RANDOM_SERVICE,
  GO_SCHEDULER_TIMERS_SERVICE,
} from '../lib/opencode-go-scheduler.js'

let failed = 0
let passed = 0
const checkAsync = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}: ${error.stack ?? error.message}`)
  }
}

const KEY = 'test-go-key'
const FIXTURE = JSON.parse(readFileSync(new URL('./fixtures/opencode-go-models.json', import.meta.url), 'utf8'))
// Three-route topology (chat/msg/resp): the google slot is conditional and off.
const OFFICIAL = parseGoModelsPayload(FIXTURE).filter((entry) => entry.id !== 'gemini-4-argon')

function mockSettings(initialRoutes = {}) {
  const state = new Map(Object.entries(initialRoutes).map(([r, d]) => [r, structuredClone(d)]))
  const mutations = []
  let revision = 1
  return {
    state,
    mutations,
    get revision() { return revision },
    describe() {
      return [
        { ns: 'llm-pi-ai', revision, user: { providers: Object.fromEntries([...state].map(([r, d]) => [r, structuredClone(d)])) } },
        { ns: 'dsh-model-sync', revision: 1, user: {} },
      ]
    },
    async mutate(ns, ops, expectedRevision) {
      if (ns !== 'llm-pi-ai') throw new Error('unexpected namespace')
      if (expectedRevision !== revision) throw Object.assign(new Error('conflict'), { code: 'SETTINGS_CONFLICT' })
      mutations.push(structuredClone(ops))
      for (const op of ops) {
        const route = op.path[1]
        if (op.op === 'unset' && op.path.length === 2) { state.delete(route); continue }
        let data = state.get(route)
        if (data === undefined) { data = {}; state.set(route, data) }
        if (op.op === 'unset') delete data[op.path[2]]
        else data[op.path[2]] = structuredClone(op.value)
      }
      revision += 1
    },
  }
}

function makeConfig(overrides = {}) {
  const base = {
    writeMode: 'settings',
    intervalMinutes: 0,
    startupDelaySeconds: 0,
    refreshTimeoutMs: 120000,
    managedRoutes: ['opencode-go'],
    keepBuiltinOnly: false,
    dropUnserviceable: true,
    syncNotify: false,
    forceMaxReasoningEffort: false,
    providerNativeFetch: false,
    keepDeprecatedBuiltin: false,
  }
  const config = Object.fromEntries(Object.entries({ ...base, ...overrides }).map(([k, v]) => [k, { get: () => v }]))
  config.opencode = {
    go: {
      enabled: true,
      ref: 'OPENCODE_GO_API_KEY',
      modelsUrl: 'https://opencode.ai/inference/go/v1/models',
      pinnedModels: [],
      confirmRemovals: 2,
      adoptExisting: false,
      routes: { chat: 'opencode-go', msg: 'opencode-go-msg', resp: 'opencode-go-resp', google: 'opencode-go-google' },
      ...(overrides.go ?? {}),
    },
  }
  return config
}

const LEGACY_CHAT = {
  apiKeyEnv: 'OPENCODE_GO_API_KEY',
  api: 'openai-completions',
  baseURL: 'https://opencode.ai/inference/go/openai/v1',
  displayName: 'OpenCode Go',
  models: [{ id: 'custom-test-model', name: 'custom-test-model', input: ['text'] }],
}

/**
 * Offline harness. `fetchGate` optionally controls the go-round fetch (for the
 * in-flight mutex test); migrate plan/apply use the injected entries array, so
 * they never touch the fetch seam.
 */
function createHarness({
  initialRoutes = {},
  initialRecord,
  entries = OFFICIAL,
  roundEntries = OFFICIAL,
  fetchGate,
  rewriteLog,
  mutex,
  configOverrides = {},
  /** 0.12.1: explicit host catalog override (default = fixture ∪ configured ids). */
  hostCatalogIds,
  /**
   * P0: resolve the host catalog through the REAL llm.discoverModels path by
   * REMOVING the GO_HOST_CATALOG_SERVICE seam. 'ok' = a working fake adapter;
   * 'empty' = an adapter answering an empty catalog; 'throwing' = a failing
   * adapter; 'absent' = no llm service at all. The catalog used by 'ok' is
   * `hostCatalogIds` when given, else the same default union as the seam.
   */
  hostCatalogViaLlm,
} = {}) {
  const settings = mockSettings(initialRoutes)
  const logs = []
  const fetchCalls = []
  const listeners = []
  const timers = []
  const state = { definitions: [], disposers: [], provided: {} }
  const counters = { migrationWrites: 0, ledgerWrites: 0, rewrites: 0 }

  let storedRecord = initialRecord === undefined ? undefined : structuredClone(initialRecord)
  const migrationStore = {
    async read() { return storedRecord === undefined ? undefined : structuredClone(storedRecord) },
    async write(next) { counters.migrationWrites += 1; storedRecord = structuredClone(next) },
    get record() { return storedRecord === undefined ? undefined : structuredClone(storedRecord) },
    set record(value) { storedRecord = value === undefined ? undefined : structuredClone(value) },
  }
  const ledgerData = new Map()
  const ownership = {
    async read(key) { const value = ledgerData.get(key); return value === undefined ? undefined : structuredClone(value) },
    async write(key, entry) { counters.ledgerWrites += 1; ledgerData.set(key, structuredClone(entry)) },
    async delete(key) { ledgerData.delete(key) },
    get data() { return ledgerData },
  }
  const fetchImpl = async (url) => {
    fetchCalls.push(url)
    if (fetchGate !== undefined) await fetchGate(fetchCalls.length)
    return { status: 200, json: async () => structuredClone({ object: 'list', data: roundEntries.map((entry) => ({
      id: entry.id, name: entry.name,
      api: Object.fromEntries(entry.protocols.map((p) => [p, { base_url: entry.baseUrls[p] }])),
      inputModalities: entry.inputModalities,
    })) }) }
  }
  const services = {
    settings,
    [GO_MIGRATION_STORE_SERVICE]: migrationStore,
    [GO_OWNERSHIP_STORE_SERVICE]: ownership,
    [GO_OVERRIDE_STORER_SERVICE]: { async read() { return undefined }, async updateOverrides() {} },
    [GO_FETCH_SERVICE]: fetchImpl,
    [GO_MIGRATION_ENTRIES_SERVICE]: entries,
    // 0.12.1: the fake host runtime catalog = the official fixture ∪ the ids
    // already configured in settings (user-written fixtures like
    // custom-test-model live on catalog-knowing hosts in these tests). Lag
    // shapes override this seam explicitly.
    [GO_HOST_CATALOG_SERVICE]: hostCatalogIds !== undefined ? hostCatalogIds : [
      ...new Set([
        ...entries.map((entry) => entry.id),
        ...roundEntries.map((entry) => entry.id),
        ...Object.values(initialRoutes).flatMap((section) =>
          section !== null && typeof section === 'object' && Array.isArray(section.models)
            ? section.models.map((model) => model?.id).filter((id) => typeof id === 'string')
            : []),
      ]),
    ].sort((a, b) => a.localeCompare(b)),
    [GO_SCHEDULER_TIMERS_SERVICE]: {
      setTimeout(fn, ms) { const handle = { fn, ms }; timers.push(handle); return handle },
      clearTimeout(handle) { const i = timers.indexOf(handle); if (i >= 0) timers.splice(i, 1) },
    },
    [GO_SCHEDULER_RANDOM_SERVICE]: { next: () => 0 },
    credentials: {
      describe: async () => ({ configured: true }),
      resolve: async () => ({ value: KEY }),
      set: async () => {},
      unset: async () => {},
    },
    launchEnvironment: { get: () => undefined },
  }
  if (rewriteLog !== undefined) {
    services[GO_MIGRATION_REF_WRITER_SERVICE] = async (rewrite) => {
      counters.rewrites += 1
      rewriteLog.push(rewrite)
    }
  }
  if (mutex !== undefined) services[GO_MIGRATION_MUTEX_SERVICE] = mutex
  const llmDiscoveryCalls = []
  if (hostCatalogViaLlm !== undefined) {
    delete services[GO_HOST_CATALOG_SERVICE]
    const viaLlmCatalog = hostCatalogIds !== undefined ? hostCatalogIds : [
      ...new Set([
        ...entries.map((entry) => entry.id),
        ...roundEntries.map((entry) => entry.id),
        ...Object.values(initialRoutes).flatMap((section) =>
          section !== null && typeof section === 'object' && Array.isArray(section.models)
            ? section.models.map((model) => model?.id).filter((id) => typeof id === 'string')
            : []),
      ]),
    ].sort((a, b) => a.localeCompare(b))
    if (hostCatalogViaLlm === 'ok') {
      services.llm = {
        discoverModels: async (settingsNs, request) => {
          llmDiscoveryCalls.push({ settingsNs, provider: request?.provider })
          return viaLlmCatalog.map((id) => ({ id }))
        },
      }
    } else if (hostCatalogViaLlm === 'empty') {
      services.llm = { discoverModels: async () => [] }
    } else if (hostCatalogViaLlm === 'throwing') {
      services.llm = { discoverModels: async () => { throw new Error('discovery backend exploded (seam)') } }
    } // 'absent': no llm service at all
  }

  const ctx = {
    settings,
    get: (name) => services[name],
    logger: {
      info(...args) { logs.push(args.map(String).join(' ')) },
      warn(...args) { logs.push(args.map(String).join(' ')) },
      debug() {},
    },
    on(event, listener) { listeners.push({ event, listener }); return () => {} },
    effect(fn) { const d = fn(); if (typeof d === 'function') state.disposers.push(d); return d },
    provide(name, service) { state.provided[name] = service },
    inject(names, callback) { callback(Object.create(ctx)) },
    commands: { register(definition) { state.definitions.push(definition); return () => {} } },
  }
  apply(ctx, makeConfig(configOverrides))
  const invoke = (text) => {
    const command = state.definitions.find((d) => d.name === 'model-sync')
    return command.handler({ rawInput: text })
  }
  return {
    settings, logs, fetchCalls, timers, state, invoke, services,
    migrationStore, ownership, counters, rewriteLog, llmDiscoveryCalls,
    dispose: () => { for (const d of state.disposers) d() },
  }
}

const idsOf = (settings, route) => settings.state.get(route)?.models?.map((m) => m.id) ?? []
const parsePlan = (text) => ({
  planHash: /planHash: ([0-9a-f]{64})/.exec(text)?.[1],
  confirmCode: /confirmCode: (\d{6})/.exec(text)?.[1],
})

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

await checkAsync('planHash is canonical + changes with the plan; confirmCode is 6 digits', async () => {
  const desc = { ns: 'llm-pi-ai', revision: 1, user: { providers: { 'opencode-go': LEGACY_CHAT } } }
  const input = { descriptor: desc, entries: OFFICIAL, routes: {}, ref: 'OPENCODE_GO_API_KEY', keyFingerprint: 'fp', now: 1 }
  const a = buildMigrationPlan(input)
  const b = buildMigrationPlan(input)
  assert.equal(a.planHash, b.planHash, 'identical inputs → identical hash')
  assert.equal(a.confirmCode, confirmCodeOf(a.planHash))
  assert.match(a.confirmCode, /^\d{6}$/)
  assert.equal(hashCanonical({ b: 1, a: 2 }), hashCanonical({ a: 2, b: 1 }))

  const changed = buildMigrationPlan({ ...input, adopt: true })
  assert.notEqual(changed.planHash, a.planHash, 'adopt changes the plan hash')
  const changedEntries = buildMigrationPlan({ ...input, entries: OFFICIAL.slice(0, 2) })
  assert.notEqual(changedEntries.planHash, a.planHash, 'desired model list changes the plan hash')
  assert.equal(buildMigrationPlan({ ...input, now: 999 }).planHash, a.planHash, 'timestamps never affect the hash')
})

await checkAsync('verifyConsent: missing / wrong hash / wrong code never pass', async () => {
  const plan = { planHash: 'a'.repeat(64), confirmCode: '123456' }
  assert.deepEqual(verifyConsent(plan, undefined, undefined), { ok: false, reason: 'consent-required' })
  assert.deepEqual(verifyConsent(plan, 'b'.repeat(64), '123456', true), { ok: false, reason: 'plan-hash-mismatch' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, '000000', true), { ok: false, reason: 'confirm-code-mismatch' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode, true), { ok: true })
})

// B6: --ack-managed is a mandatory third consent token (tri-state).
await checkAsync('B6 ack tri-state: absent / non-true → ack-required; true → ok', async () => {
  const plan = { planHash: 'a'.repeat(64), confirmCode: '123456' }
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode), { ok: false, reason: 'ack-required' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode, undefined), { ok: false, reason: 'ack-required' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode, false), { ok: false, reason: 'ack-required' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode, 'true'), { ok: false, reason: 'ack-required' })
  assert.deepEqual(verifyConsent(plan, plan.planHash, plan.confirmCode, true), { ok: true })
})

// ---------------------------------------------------------------------------
// V16: plan is strictly read-only, zero external calls
// ---------------------------------------------------------------------------

await checkAsync('V16: migrate plan writes nothing (settings/store/ledger) and makes zero outbound calls', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const result = await h.invoke('migrate plan')
  assert.equal(result.kind, 'success', result.text)
  const { planHash, confirmCode } = parsePlan(result.text)
  assert.match(planHash ?? '', /^[0-9a-f]{64}$/)
  assert.match(confirmCode ?? '', /^\d{6}$/)
  assert.match(result.text, /legacy-inline/)
  assert.match(result.text, /custom-test-model/)
  assert.match(result.text, /three-gate|gates:/)
  assert.deepEqual(h.settings.mutations, [], 'zero settings mutations')
  assert.equal(h.counters.migrationWrites, 0, 'zero migration-store writes')
  assert.equal(h.counters.ledgerWrites, 0, 'zero ledger writes')
  assert.deepEqual(h.fetchCalls, [], 'zero outbound fetch calls')
  h.dispose()
})

// ---------------------------------------------------------------------------
// V17: consent gate (also the mutation-killer for "remove the confirmation check")
// ---------------------------------------------------------------------------

await checkAsync('V17 MUTATION-KILLER: wrong planHash → refused, zero writes', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const result = await h.invoke(`migrate apply --plan ${'0'.repeat(64)} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /plan-hash-mismatch/)
  assert.deepEqual(h.settings.mutations, [])
  assert.equal(h.counters.migrationWrites, 0)
  assert.equal(h.counters.ledgerWrites, 0)
  h.dispose()
})

await checkAsync('V17 MUTATION-KILLER: wrong confirm code → refused, zero writes', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const wrong = plan.confirmCode === '000000' ? '111111' : '000000'
  const result = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${wrong} --ack-managed`)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /confirm-code-mismatch/)
  assert.deepEqual(h.settings.mutations, [])
  assert.equal(h.counters.migrationWrites, 0)
  assert.equal(h.counters.ledgerWrites, 0)
  h.dispose()
})

await checkAsync('V17 MUTATION-KILLER: apply with no consent flags (or --yes/--auto) never executes', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  for (const text of [
    'migrate apply',
    'migrate apply --plan ' + parsePlan((await h.invoke('migrate plan')).text).planHash,
    'migrate apply --yes',
    'migrate apply --auto',
  ]) {
    const result = await h.invoke(text)
    assert.equal(result.kind, 'error', text)
    assert.match(result.text, /consent-required|--yes\/--auto/)
    assert.deepEqual(h.settings.mutations, [], `${text}: zero settings writes`)
  }
  assert.equal(h.counters.migrationWrites, 0, 'zero migration-store writes')
  assert.equal(h.counters.ledgerWrites, 0, 'zero ledger writes')
  h.dispose()
})

await checkAsync('V17: apply refuses when the plan has drifted (settings changed after plan)', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  // External edit after the plan → the rebuilt planHash no longer matches.
  h.settings.state.get('opencode-go').models.push({ id: 'user-added', name: 'user-added' })
  const result = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /plan-hash-mismatch/)
  assert.deepEqual(h.settings.mutations, [])
  h.dispose()
})

// ---------------------------------------------------------------------------
// V19: apply writes the managed route (+ strip), ledger + fingerprint, then go sync is writable
// ---------------------------------------------------------------------------

await checkAsync('V19: apply writes the single managed route + ledger + fingerprint; next go round may write', async () => {
  const withNew = [...OFFICIAL, {
    ...OFFICIAL[0],
    id: 'brand-new',
    name: 'brand-new',
  }]
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT }, roundEntries: withNew })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.match(applied.text, /fingerprint persisted/)
  assert.ok(h.settings.mutations.length >= 1, 'settings written')

  // 0.12.0: every official entry lands on opencode-go; the legacy `api`
  // field of the pre-migration stub is stripped (catalog-reuse).
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['custom-test-model', 'deepseek-v4.1-flash', 'grok-4.7', 'qwen4-max'].sort())
  assert.equal(h.settings.state.get('opencode-go').api, undefined, 'legacy api field stripped by apply')
  assert.equal(h.settings.state.get('opencode-go').baseURL, undefined, 'legacy baseURL field stripped by apply')
  assert.equal(h.settings.state.get('opencode-go').apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.equal(h.settings.state.has('opencode-go-msg'), false)
  assert.equal(h.settings.state.has('opencode-go-resp'), false)

  const record = h.migrationStore.record
  assert.match(record.appliedFingerprint, /^[0-9a-f]{64}$/)
  assert.equal(record.planHash, plan.planHash)
  assert.equal(record.applying, false)
  assert.ok(h.ownership.data.size >= 1, 'ledger entry persisted')

  // Apply released the gate: a go round now writes without a migration skip.
  const mutationsBefore = h.settings.mutations.length
  const go = await h.invoke('go')
  assert.ok(!go.text.includes('migration gate'), go.text)
  assert.ok(h.settings.mutations.length > mutationsBefore, 'go round wrote after apply')
  assert.ok(idsOf(h.settings, 'opencode-go').includes('brand-new'), 'upstream addition written — go write authority granted')
  h.dispose()
})

// ---------------------------------------------------------------------------
// V22: single-flight mutex — apply rejects while a go round holds the lock
// ---------------------------------------------------------------------------

await checkAsync('V22 MUTATION-KILLER: apply rejected while a go round is in flight, zero writes', async () => {
  // The mutex seam is injected as "held" — exactly the state goScheduler's
  // `inFlight` flag reports while a round owns the routes. Removing the mutex
  // check from applyMigration makes this test fail (settings would be written).
  const h = createHarness({
    initialRoutes: { 'opencode-go': LEGACY_CHAT },
    mutex: () => true,
  })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const mutationsBefore = h.settings.mutations.length
  const result = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(result.kind, 'error', result.text)
  assert.match(result.text, /sync-in-flight|retry/)
  assert.equal(h.settings.mutations.length, mutationsBefore, 'apply made zero settings writes')
  assert.equal(h.counters.migrationWrites, 0, 'apply made zero migration-store writes')
  assert.equal(h.counters.ledgerWrites, 0, 'apply made zero ledger writes')
  h.dispose()
})

await checkAsync('V22: while applying, the go scheduler drops its round (M-5)', async () => {
  const h = createHarness({
    initialRoutes: { 'opencode-go': LEGACY_CHAT },
    initialRecord: { applying: true },
  })
  const result = await h.invoke('go')
  assert.match(result.text, /apply in progress|applying|migration-applying/, result.text)
  assert.deepEqual(h.settings.mutations, [])
  assert.deepEqual(h.fetchCalls, [])
  h.dispose()
})

// ---------------------------------------------------------------------------
// V20: rollback restores the pre-apply snapshot and re-locks; refusal is zero-write
// ---------------------------------------------------------------------------

// B2/R-11: a user-written id is `user-extra` and is NEVER removed by bare
// `--adopt` — only `--prune-user-extra` may delete a plan-listed user-extra id.
await checkAsync('V20: adopt + prune-user-extra deletes a plan-listed user-extra id; rollback restores it', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan --adopt --prune-user-extra')).text)
  const applied = await h.invoke(`migrate apply --adopt --prune-user-extra --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['deepseek-v4.1-flash', 'grok-4.7', 'qwen4-max'], 'the plan-listed user-extra id was removed')

  // Refusal paths first: all zero writes.
  const before = h.settings.mutations.length
  assert.equal((await h.invoke('migrate rollback')).kind, 'error', 'no --plan refused')
  assert.equal((await h.invoke('migrate rollback --plan ' + 'f'.repeat(64))).kind, 'error', 'wrong hash refused')
  assert.equal(h.settings.mutations.length, before, 'refused rollbacks made zero settings writes')

  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  assert.match(rolled.text, /re-locked/)
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['custom-test-model'], 'pre-apply id restored')
  assert.equal(h.migrationStore.record.appliedFingerprint, undefined, 'fingerprint cleared')
  assert.equal(h.ownership.data.size, 0, 'ledger cleared')

  // State fell back to legacy → go sync gate is closed again.
  const go = await h.invoke('go')
  assert.match(go.text, /migration gate/, go.text)
  assert.deepEqual(h.fetchCalls, [], 'zero fetch after rollback')
  h.dispose()
})

await checkAsync('V20: rollback refuses when the full preManagedSection snapshot is missing (zero writes)', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
  await h.invoke(`migrate apply --adopt --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  // Corrupt the authoritative whole-section snapshot on purpose.
  const key = [...h.ownership.data.keys()][0]
  const entry = structuredClone(h.ownership.data.get(key))
  delete entry.preManagedSection
  h.ownership.data.set(key, entry)
  const before = h.settings.mutations.length
  const result = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /snapshot-missing/)
  assert.equal(h.settings.mutations.length, before, 'zero settings writes')
  h.dispose()
})

await checkAsync('V20: rollback refuses on a post-apply managed-hash edit (zero writes)', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
  await h.invoke(`migrate apply --adopt --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  h.settings.state.get('opencode-go').models.find((m) => m.id === 'deepseek-v4.1-flash').name = 'user-edited'
  const before = h.settings.mutations.length
  const result = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(result.kind, 'error')
  assert.match(result.text, /hash-mismatch/)
  assert.equal(h.settings.mutations.length, before, 'zero settings writes')
  h.dispose()
})

// ---------------------------------------------------------------------------
// status + reference rewrites (report-only by default)
// ---------------------------------------------------------------------------

await checkAsync('status: reports per-route state and write authority', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const legacy = await h.invoke('migrate status')
  assert.equal(legacy.kind, 'success')
  assert.match(legacy.text, /state=legacy-inline/)
  assert.match(legacy.text, /owner=none/)
  assert.deepEqual(h.settings.mutations, [])
  h.dispose()

  const h2 = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h2.invoke('migrate plan')).text)
  await h2.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  const applied = await h2.invoke('migrate status')
  assert.match(applied.text, /state=applied/)
  assert.match(applied.text, /owner=go/)
  h2.dispose()
})

// agy final P2-② regression: a DEGENERATE historical record (the pre-M2 shape
// 0.11.x could persist) carries the constant `sha256('{}')` identity with an
// EMPTY appliedIdentityRoutes. The old local mirror in migrate.ts read it as
// `applied`: `migrate status` claimed writeAuthority=go over an UNMIGRATED
// legacy config and apply refused with nothing-to-apply — the user could not
// migrate their way out. The shared guarded `migrationStateOf` must judge it
// legacy-inline (fall-through), and apply must actually migrate.
await checkAsync('P2-② (agy final): degenerate record (empty appliedIdentityRoutes) reads legacy-inline — apply migrates instead of nothing-to-apply', async () => {
  const { fingerprintGoIdentity } = await import('../lib/opencode-go-migration.js')
  const degenerate = { appliedIdentity: fingerprintGoIdentity(undefined, []), appliedIdentityRoutes: [] }
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT }, initialRecord: degenerate })

  const status = await h.invoke('migrate status')
  assert.equal(status.kind, 'success')
  assert.match(status.text, /state=legacy-inline/, 'degenerate record must NOT read as applied')
  assert.ok(!status.text.includes('state=applied'), status.text)
  assert.deepEqual(h.settings.mutations, [], 'status writes nothing')

  const planText = (await h.invoke('migrate plan')).text
  assert.ok(!planText.includes('— applied'), `plan state must not be applied:\n${planText.split('\n')[0]}`)
  const plan = parsePlan(planText)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.ok(!applied.text.includes('nothing-to-apply'), 'apply must migrate, not refuse')

  // The repaired record carries a NON-empty identity route set (never the
  // degenerate constant again), and the legacy route is actually migrated.
  const record = h.migrationStore.record
  assert.ok(Array.isArray(record.appliedIdentityRoutes) && record.appliedIdentityRoutes.length > 0,
    'post-apply record has a real identity route set')
  assert.notEqual(record.appliedIdentity, fingerprintGoIdentity(undefined, []), 'identity is not the degenerate constant')
  assert.equal(h.settings.state.get('opencode-go').api, undefined, 'legacy api stripped — migration really ran')
  assert.ok(h.settings.mutations.length >= 1, 'settings written')
  h.dispose()
})

await checkAsync('references: session storage is report-only; opt-in rewrite touches only verified keys', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT }, rewriteLog: [] })
  const planText = (await h.invoke('migrate plan --rewrite-refs=config')).text
  assert.match(planText, /report-only.*session|session\/conversation/i, 'session reference reported')
  assert.match(planText, /NEVER rewritten/)

  const { applyMigration } = await import('../lib/opencode-go-migrate.js')
  const references = [
    { surface: 'agent-default-model', location: 'patch.yml', before: 'old', after: 'new', verified: true, rewritable: true, reportOnly: false },
    { surface: 'session', location: 'session.v4.jsonl.zstd', before: 'old', after: 'new', verified: false, rewritable: false, reportOnly: true },
  ]
  const deps = {
    settings: h.settings,
    ownershipStore: h.ownership,
    migrationStore: h.migrationStore,
    logger: { info() {}, warn() {}, debug() {} },
    entries: OFFICIAL,
    routes: {},
    ref: 'OPENCODE_GO_API_KEY',
    keyFingerprint: 'fp',
    rewriteRefs: 'config',
    references,
    now: 1,
    applyReferenceRewrite: async (rewrite) => h.services[GO_MIGRATION_REF_WRITER_SERVICE](rewrite),
  }
  const plan = buildMigrationPlan({
    descriptor: h.settings.describe().find((d) => d.ns === 'llm-pi-ai'),
    entries: OFFICIAL,
    routes: {},
    ref: 'OPENCODE_GO_API_KEY',
    keyFingerprint: 'fp',
    rewriteRefs: 'config',
    references,
    now: 1,
  })
  const result = await applyMigration({ planHash: plan.planHash, confirmCode: plan.confirmCode, ackManaged: true }, deps)
  assert.equal(result.ok, true, result.text)
  assert.equal(h.rewriteLog.length, 1, 'only the verified config key was rewritten')
  assert.equal(h.rewriteLog[0].surface, 'agent-default-model')
  h.dispose()
})

await checkAsync('V20: rollback from the pre-apply backup works when apply crashed before ledger/fingerprint', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
  // Crash window: applying flag + captured backup, no ledger, no fingerprint;
  // settings already carry the first half of the adopt write.
  h.migrationStore.record = {
    applying: true,
    planHash: plan.planHash,
    backup: {
      planHash: plan.planHash,
      capturedAt: 1,
      routes: { 'opencode-go': { section: structuredClone(LEGACY_CHAT) } },
    },
  }
  h.settings.state.get('opencode-go').models = [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017', input: ['text'] }]
  const result = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(result.kind, 'success', result.text)
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['custom-test-model'])
  assert.equal(h.migrationStore.record.applying, false)
  h.dispose()
})

// ---------------------------------------------------------------------------
// P2 (P1d-2 verification 6a/6b): byte-exact whole-section rollback. These turn
// red both when the snapshot stores only models and when rollback leaves
// migration-introduced ids behind.
// ---------------------------------------------------------------------------

const chatLedger = (h) => h.ownership.data.get([...h.ownership.data.keys()].find((k) => k.startsWith('opencode-go#')))

await checkAsync('P2-1: default apply→rollback restores the exact pre-apply section (all fields + order)', async () => {
  const before = structuredClone(LEGACY_CHAT)
  const expected = JSON.stringify(before)
  const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(before) } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.ok(idsOf(h.settings, 'opencode-go').includes('deepseek-v4.1-flash'), 'apply added a desired id')

  // The whole section (not just models) is persisted on the ledger queue, and
  // the captured backup is retained on the applied record.
  const entry = chatLedger(h)
  assert.ok(entry, 'chat ledger entry written')
  assert.equal(entry.preManagedSection.apiKeyEnv, 'OPENCODE_GO_API_KEY', 'route fields in snapshot')
  assert.equal(entry.preManagedSection.api, 'openai-completions')
  assert.equal(entry.preManagedSection.baseURL, before.baseURL)
  assert.equal(entry.preManagedSection.displayName, 'OpenCode Go')
  assert.deepEqual(entry.appliedAddedIds, ['deepseek-v4.1-flash', 'grok-4.7', 'qwen4-max'], 'single-route desired adds every absent official id')
  assert.equal(entry.preManagedSection.models.length, 1)
  assert.ok(h.migrationStore.record.backup?.routes['opencode-go']?.section, 'backup retained after success')

  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  assert.equal(JSON.stringify(h.settings.state.get('opencode-go')), expected, 'byte-identical section after rollback')
  assert.equal(idsOf(h.settings, 'opencode-go').includes('deepseek-v4.1-flash'), false, 'apply-added id removed')
  assert.equal(h.settings.state.has('opencode-go-msg'), false, 'plugin-created route removed')
  assert.equal(h.settings.state.has('opencode-go-resp'), false, 'plugin-created route removed')
  h.dispose()
})

await checkAsync('P2-2: adopt apply→rollback restores the exact pre-apply section (all fields + order)', async () => {
  const before = structuredClone(LEGACY_CHAT)
  const expected = JSON.stringify(before)
  const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(before) } })
  const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
  const applied = await h.invoke(`migrate apply --adopt --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  assert.equal(JSON.stringify(h.settings.state.get('opencode-go')), expected, 'byte-identical section after adopt rollback')
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['custom-test-model'], 'adopt-added id removed, legacy id restored')
  h.dispose()
})

await checkAsync('P2-3: rollback removes apply-added ids but keeps ids the user added after apply', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(LEGACY_CHAT) } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  h.settings.state.get('opencode-go').models.push({ id: 'my-new-note', name: 'my-new-note' })
  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  const ids = idsOf(h.settings, 'opencode-go')
  assert.ok(ids.includes('custom-test-model'), 'pre-existing id restored')
  assert.ok(!ids.includes('deepseek-v4.1-flash'), 'migration-added id gone')
  assert.ok(ids.includes('my-new-note'), 'post-apply user id preserved')
  h.dispose()
})

await checkAsync('P2-4: crash-window rollback restores exact section incl. fields that never existed', async () => {
  const original = { apiKeyEnv: 'OPENCODE_GO_API_KEY' }
  const expected = JSON.stringify(original)
  const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(original) } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  h.migrationStore.record = {
    applying: true,
    planHash: plan.planHash,
    backup: { planHash: plan.planHash, capturedAt: 1, routes: { 'opencode-go': { section: structuredClone(original) } } },
  }
  // Half-finished apply: a field + a model the crash introduced.
  h.settings.state.get('opencode-go').api = 'openai-completions'
  h.settings.state.get('opencode-go').models = [{ id: 'deepseek-v4.1-flash', name: 'x' }]
  const result = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(result.kind, 'success', result.text)
  assert.equal(JSON.stringify(h.settings.state.get('opencode-go')), expected, 'exact original section; missing fields stay missing')
  assert.equal(h.migrationStore.record.applying, false)
  h.dispose()
})

// ---------------------------------------------------------------------------
// P2-5 (third rollback gap): go rounds after apply must not erase the migration
// snapshot / applied-added-id fields, or rollback reports `snapshot-missing`.
// This is the apply → 3 go rounds → rollback path found broken on the real host.
// ---------------------------------------------------------------------------

await checkAsync('P2-5: apply → 3 go rounds (no-change + upstream change + revert) → byte-exact rollback; migration fields never change', async () => {
  const before = structuredClone(LEGACY_CHAT)
  const expected = JSON.stringify(before)
  // `roundEntries` is read by the injected fetch on every go round, so mutating
  // this array in place simulates an upstream catalog change between rounds.
  const roundEntries = [...OFFICIAL]
  const h = createHarness({
    initialRoutes: { 'opencode-go': structuredClone(before) },
    roundEntries,
  })
  const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
  const applied = await h.invoke(`migrate apply --adopt --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)

  const keys = [...h.ownership.data.keys()].sort()
  assert.equal(keys.length, 1, 'only the managed route carries a ledger entry (0.12.0 single route)')
  // Snapshot of ONLY the migration-owned fields across the entry.
  const snapshotOf = () => Object.fromEntries(keys.map((k) => {
    const e = h.ownership.data.get(k)
    return [k, JSON.stringify({
      preManagedSection: e.preManagedSection,
      appliedAddedIds: e.appliedAddedIds,
    })]
  }))
  for (const k of keys) {
    const e = h.ownership.data.get(k)
    assert.ok(e.preManagedSection !== undefined, `${k}: preManagedSection present right after apply`)
    assert.ok(Array.isArray(e.appliedAddedIds), `${k}: appliedAddedIds present right after apply`)
  }
  const baseline = snapshotOf()

  const chatKey = keys.find((k) => k.startsWith('opencode-go#'))
  const chatManagedIds = Object.keys(h.ownership.data.get(chatKey).managed)
  assert.ok(chatManagedIds.length > 0, 'adopt populated the chat managed set')
  const changedId = chatManagedIds[0]
  const changedEntry = roundEntries.find((e) => e.id === changedId)
  assert.ok(changedEntry !== undefined, 'changed id is in the upstream catalog')
  const originalName = changedEntry.name

  // Round 1: no-change — same catalog apply just converged to.
  const r1 = await h.invoke('go')
  assert.match(r1.text, /source ok/i, r1.text)
  assert.deepEqual(snapshotOf(), baseline, 'round 1 (no-change): migration fields byte-identical')

  // Round 2: upstream metadata change on a managed model → a real settings
  // write + ledger refresh. Writer-owned fields change; migration fields must
  // stay byte-identical.
  changedEntry.name = `${originalName} (upstream v2)`
  const r2 = await h.invoke('go')
  assert.match(r2.text, /source ok/i, r2.text)
  assert.equal(
    h.settings.state.get('opencode-go').models.find((m) => m.id === changedId)?.name,
    changedEntry.name,
    'round 2 wrote the upstream change',
  )
  assert.deepEqual(snapshotOf(), baseline, 'round 2 (upstream change): migration fields byte-identical')

  // Round 3: upstream reverts the metadata → another real write, fields still
  // byte-identical.
  changedEntry.name = originalName
  const r3 = await h.invoke('go')
  assert.match(r3.text, /source ok/i, r3.text)
  assert.equal(
    h.settings.state.get('opencode-go').models.find((m) => m.id === changedId)?.name,
    originalName,
    'round 3 wrote the reverted value',
  )
  assert.deepEqual(snapshotOf(), baseline, 'round 3 (revert): migration fields byte-identical')

  // Rollback must now find the authoritative snapshot and restore byte-exactly.
  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  assert.equal(JSON.stringify(h.settings.state.get('opencode-go')), expected, 'byte-identical section after 3 go rounds')
  assert.equal(h.ownership.data.size, 0, 'ledger cleared by rollback')
  h.dispose()
})

// ---------------------------------------------------------------------------
// N4-b — plain-object lock error on the B2 apply/ledger path keeps actionable
// text in the user-visible output (same口径 as the writer-side N4 fix).
// ---------------------------------------------------------------------------

await checkAsync('N4-b: plain-object DSH_STORE_LOCK_TIMEOUT on ledger write is readable (no [object Object]) and never counts as success', async () => {
  const LOCK_PATH = '/tmp/hash.dsh-store.lock'
  const advice = 'The store was NOT modified. Retry the operation; if it keeps failing, check other running dsh processes.'
  // A non-Error plain object thrown from the ownership store's write(): the
  // migrate path must lift its structured `message` instead of degrading to
  // String(err) === "[object Object]"; classification / fail-closed unchanged.
  const plainLockError = {
    name: 'StoreLockTimeoutError',
    code: 'DSH_STORE_LOCK_TIMEOUT',
    lockPath: LOCK_PATH,
    message: `Timed out after 2000ms waiting for the models-store lock (${LOCK_PATH}). ${advice}`,
  }
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const originalWrite = h.ownership.write
  h.ownership.write = async () => { throw plainLockError }

  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const result = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)

  // Not counted as success: refused, no fingerprint, no ledger entry committed.
  assert.equal(result.kind, 'error', result.text)
  assert.match(result.text, /migrate apply refused \(write-failed\)/, 'apply is reported as a failure, not a success')
  assert.equal(h.migrationStore.record?.appliedFingerprint, undefined, 'no appliedFingerprint on failure')
  assert.equal(h.migrationStore.record?.applying, false, 'applying flag cleared after failure')
  assert.equal(h.ownership.data.size, 0, 'no ledger entry committed')

  // Readable user-visible text: structured message lifted, actionable fields kept.
  assert.equal(result.text.includes('[object Object]'), false, 'user-visible text must not degrade to [object Object]')
  assert.ok(result.text.includes(LOCK_PATH), 'user-visible text must carry the lock path')
  assert.ok(result.text.includes('Retry the operation'), 'user-visible text must carry the retry advice')
  assert.ok(result.text.includes('check other running dsh processes'), 'user-visible text must carry the process advice')

  h.ownership.write = originalWrite
  h.dispose()
})

// ---------------------------------------------------------------------------
// O1-minimal (P2) — S3 (refresh + ledger failure → rollback hash-mismatch),
// S8a (apply failure after writes → truthful "writes reverted" text), and
// S8c (stuck `applying` is recoverable). All offline; no real ~/.dsh.
// ---------------------------------------------------------------------------

await checkAsync('O1 #4 (S3): refresh + ledger failure → rollback refused hash-mismatch; healthy control rolls back', async () => {
  const makeRound = (breakLedger) => {
    const roundEntries = [...OFFICIAL.map((e) => ({ ...e }))]
    const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(LEGACY_CHAT) }, roundEntries })
    return { h, roundEntries }
  }
  const runRefresh = async (h, roundEntries, breakLedger) => {
    const plan = parsePlan((await h.invoke('migrate plan --adopt')).text)
    const applied = await h.invoke(`migrate apply --adopt --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
    assert.equal(applied.kind, 'success', applied.text)
    const chatKey = [...h.ownership.data.keys()].find((k) => k.startsWith('opencode-go#'))
    const changedId = Object.keys(h.ownership.data.get(chatKey).managed)[0]
    const changedEntry = roundEntries.find((e) => e.id === changedId)
    changedEntry.name = `${changedEntry.name} (upstream v2)`
    if (breakLedger) {
      const originalWrite = h.ownership.write
      h.ownership.write = async () => { throw new Error('ledger full') }
      const round = await h.invoke('go')
      h.ownership.write = originalWrite
      return { plan, round, changedId, changedEntry }
    }
    const round = await h.invoke('go')
    return { plan, round, changedId, changedEntry }
  }

  // Broken ledger: settings carry the refreshed value, ledger hash stays old.
  const bad = makeRound(true)
  const broken = await runRefresh(bad.h, bad.roundEntries, true)
  assert.equal(broken.round.kind, 'error', broken.round.text)
  assert.match(broken.round.text, /settings-written-unaccounted/)
  assert.equal(
    bad.h.settings.state.get('opencode-go').models.find((m) => m.id === broken.changedId)?.name,
    broken.changedEntry.name,
    'the refreshed metadata did land in settings',
  )
  const refused = await bad.h.invoke(`migrate rollback --plan ${broken.plan.planHash}`)
  assert.equal(refused.kind, 'error', refused.text)
  assert.match(refused.text, /hash-mismatch/, 'rollback refuses a stale managed hash')

  // Healthy control: same refresh with a working ledger, rollback succeeds.
  const good = makeRound(false)
  const healthy = await runRefresh(good.h, good.roundEntries, false)
  assert.equal(healthy.round.kind, 'success', healthy.round.text)
  const ok = await good.h.invoke(`migrate rollback --plan ${healthy.plan.planHash}`)
  assert.equal(ok.kind, 'success', ok.text)
  bad.h.dispose()
  good.h.dispose()
})

await checkAsync('O1 #7 (S8a): apply failure after writes restores exact bytes and reports the rollback truthfully', async () => {
  const before = structuredClone(LEGACY_CHAT)
  const expected = JSON.stringify(before)
  const h = createHarness({ initialRoutes: { 'opencode-go': structuredClone(before) } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  // Fail at step 4 (after settings + ledger landed), so writes did happen.
  const originalWrite = h.migrationStore.write
  h.migrationStore.write = async (record) => {
    if (record.appliedFingerprint !== undefined) throw new Error('record persist failed')
    return originalWrite(record)
  }
  const result = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(result.kind, 'error', result.text)
  assert.match(result.text, /settings writes were rolled back/, 'truthful: writes happened then were reverted')
  assert.doesNotMatch(result.text, /; zero writes/, 'no false zero-write claim')
  assert.equal(JSON.stringify(h.settings.state.get('opencode-go')), expected, 'byte-identical section restored')
  assert.equal(h.migrationStore.record?.applying, false, 'applying flag cleared')
  assert.equal(h.ownership.data.size, 0, 'ledger entries dropped by the restore')
  h.migrationStore.write = originalWrite
  h.dispose()
})

await checkAsync('O1 #7 (S8c): a stuck applying flag still lets a later rollback recover', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  // Crash window: applying flag + captured backup, no settings/ledger change.
  h.migrationStore.record = {
    applying: true,
    planHash: plan.planHash,
    backup: {
      planHash: plan.planHash,
      capturedAt: 1,
      routes: { 'opencode-go': { section: structuredClone(LEGACY_CHAT) } },
    },
  }
  const during = await h.invoke('go')
  assert.match(during.text, /applying|skipped/i, 'go round drops while applying')
  assert.equal(h.settings.mutations.length, 0, 'no settings write while applying')
  const rolled = await h.invoke(`migrate rollback --plan ${plan.planHash}`)
  assert.equal(rolled.kind, 'success', rolled.text)
  assert.equal(h.migrationStore.record.applying, false, 'applying flag cleared by recovery')
  h.dispose()
})

// ---------------------------------------------------------------------------
// 0.12.1 host-catalog intersection (incident migrate-go 20261129-114103)
// ---------------------------------------------------------------------------
// P3: the block below was appended AFTER the original "All N assertions
// passed." summary, printing the tally twice (and early). The file-end
// summary is now the only one.

const LAG_ENTRY = { id: 'beam-free', name: 'beam-free', protocols: ['chat-completions'], baseUrls: {}, inputModalities: ['text'] }

await checkAsync('host-catalog: plan filters lag ids (needs-host-catalog line) and apply stays writable', async () => {
  const h = createHarness({
    initialRoutes: { 'opencode-go': LEGACY_CHAT },
    entries: [...OFFICIAL, LAG_ENTRY],
    // Host catalog: the fixture minus beam-free (the asar-29 shape).
    hostCatalogIds: OFFICIAL.map((entry) => entry.id).concat(['custom-test-model']),
  })
  const planned = await h.invoke('migrate plan')
  assert.equal(planned.kind, 'success', planned.text)
  const text = planned.text
  assert.match(text, /host catalog: 官方有、宿主内置目录没有（未写入，宿主升级后自动纳入）: beam-free/)
  const plan = parsePlan(text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.equal(idsOf(h.settings, 'opencode-go').includes('beam-free'), false, 'lag id never written')
  assert.ok(idsOf(h.settings, 'opencode-go').includes('grok-4.7'), 'host-known desired ids written')
  h.dispose()
})

await checkAsync('host-catalog: a plugin-written lag leftover is DELETE-planned so the route stays writable', async () => {
  // Host downgrade shape: the route already carries beam-free, written when the
  // host still knew it; the host catalog has since lost it. The migration
  // record marks beam-free as plugin-written (appliedManagedIds) — that is
  // what turns the leftover into a delete row.
  const h = createHarness({
    initialRoutes: { 'opencode-go': { ...structuredClone(LEGACY_CHAT), models: [{ id: 'beam-free', name: 'beam-free', input: ['text'] }] } },
    entries: [...OFFICIAL, LAG_ENTRY],
    hostCatalogIds: OFFICIAL.map((entry) => entry.id),
    initialRecord: { appliedManagedIds: { 'opencode-go': ['beam-free'] } },
  })
  const planned = await h.invoke('migrate plan')
  assert.equal(planned.kind, 'success', planned.text)
  const text = planned.text
  assert.match(text, /host-catalog-lag/)
  const plan = parsePlan(text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.equal(idsOf(h.settings, 'opencode-go').includes('beam-free'), false,
    'plugin-written leftover removed — every future mutate would otherwise be rejected')
  h.dispose()
})

await checkAsync('host-catalog: a user-owned lag leftover is kept and apply refuses closed (zero writes)', async () => {
  const h = createHarness({
    initialRoutes: { 'opencode-go': { ...structuredClone(LEGACY_CHAT), models: [{ id: 'beam-free', name: 'beam-free', input: ['text'] }] } },
    entries: [...OFFICIAL, LAG_ENTRY],
    hostCatalogIds: OFFICIAL.map((entry) => entry.id),
    // No migration record → beam-free is user-owned (not plugin-written) → keep.
    // Hmm: LEGACY_CHAT marks the section as pre-migration stub; the id stays user-owned.
  })
  const planned = await h.invoke('migrate plan')
  assert.equal(planned.kind, 'success', planned.text)
  const plan = parsePlan(planned.text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'error', applied.text)
  assert.match(applied.text, /host-catalog-unknown-models/)
  assert.match(applied.text, /beam-free/)
  assert.deepEqual(idsOf(h.settings, 'opencode-go'), ['beam-free'], 'zero writes; the user id is kept verbatim')
  h.dispose()
})

await checkAsync('host-catalog: hostCatalogIds=null fails plan+apply CLOSED before anything happens', async () => {
  const h = createHarness({
    initialRoutes: { 'opencode-go': LEGACY_CHAT },
    hostCatalogIds: null,
  })
  const planned = await h.invoke('migrate plan')
  assert.equal(planned.kind, 'error')
  assert.match(planned.text, /host-catalog-unavailable/)
  const applied = await h.invoke('migrate apply')
  assert.equal(applied.kind, 'error')
  assert.match(applied.text, /host-catalog-unavailable/)
  assert.equal(h.settings.mutations.length, 0, 'zero writes without the host runtime catalog')
  h.dispose()
})

await checkAsync('H3: a KEPT legacy custom route preserves api/baseURL/displayName and only its models move', async () => {
  // A user-content legacy route (custom-test-model) survives the migration; its
  // handwritten api/baseURL must stay byte-identical (H3: stripping them would
  // break a custom route that NEEDS them to serve).
  const h = createHarness({
    initialRoutes: {
      'opencode-go': LEGACY_CHAT,
      'opencode-go-msg': {
        api: 'openai-completions',
        baseURL: 'https://custom.example.invalid/v1',
        displayName: 'My Own Go Route',
        apiKeyEnv: 'MY_OWN_KEY',
        models: [{ id: 'custom-test-model', name: 'custom-test-model', input: ['text'] }],
      },
    },
  })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  const kept = h.settings.state.get('opencode-go-msg')
  assert.ok(kept !== undefined, 'user-content legacy route kept')
  assert.equal(kept.api, 'openai-completions', 'H3: api preserved')
  assert.equal(kept.baseURL, 'https://custom.example.invalid/v1', 'H3: baseURL preserved')
  assert.equal(kept.displayName, 'My Own Go Route', 'H3: displayName preserved')
  assert.equal(kept.apiKeyEnv, 'MY_OWN_KEY', 'H3: apiKeyEnv preserved')
  assert.deepEqual(idsOf(h.settings, 'opencode-go-msg'), ['custom-test-model'], 'kept route untouched models')
  h.dispose()
})

await checkAsync('H3: the builtin chat route still strips legacy api/baseURL through apply', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  const section = h.settings.state.get('opencode-go')
  assert.equal(section.api, undefined, 'builtin route api stripped (catalog-reuse)')
  assert.equal(section.baseURL, undefined, 'builtin route baseURL stripped')
  h.dispose()
})

// ---------------------------------------------------------------------------
// agy re-review convergence: P0 (production path), P1-1 (scope), P2-① (strip)
// ---------------------------------------------------------------------------

await checkAsync('P0: migrate plan/apply drive the REAL llm.discoverModels path (no GO_HOST_CATALOG_SERVICE seam)', async () => {
  // The escape hatch that let 0.12.0's fault back in: with no seam injected,
  // migrateDeps used to fall back to the official listing itself as the
  // catalog, bypassing the intersection AND the fail-closed refusal entirely.
  // Production has no seam — this test pins the real resolution path.
  const h = createHarness({
    initialRoutes: { 'opencode-go': LEGACY_CHAT },
    entries: [...OFFICIAL, LAG_ENTRY],
    // Host catalog via llm: the fixture minus beam-free (the asar-29 shape).
    hostCatalogViaLlm: 'ok',
    hostCatalogIds: OFFICIAL.map((entry) => entry.id).concat(['custom-test-model']),
  })
  const planned = await h.invoke('migrate plan')
  assert.equal(planned.kind, 'success', planned.text)
  assert.match(planned.text, /beam-free/, 'lag id surfaced in the plan (not silently allowed)')
  assert.match(planned.text, /host catalog: 官方有、宿主内置目录没有（未写入，宿主升级后自动纳入）: beam-free/)
  assert.deepEqual(h.llmDiscoveryCalls, [{ settingsNs: 'llm-pi-ai', provider: 'opencode-go' }],
    'the catalog came from the llm adapter seam, not from the entries fallback')
  const plan = parsePlan(planned.text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.equal(idsOf(h.settings, 'opencode-go').includes('beam-free'), false, 'lag id never written through the real path')
  assert.ok(idsOf(h.settings, 'opencode-go').includes('grok-4.7'), 'host-known desired ids written')
  h.dispose()
})

await checkAsync('P0: unavailable/empty llm discovery fails migrate plan+apply CLOSED (no listing fallback)', async () => {
  for (const shape of ['throwing', 'empty', 'absent']) {
    const h = createHarness({
      initialRoutes: { 'opencode-go': LEGACY_CHAT },
      hostCatalogViaLlm: shape,
    })
    const planned = await h.invoke('migrate plan')
    assert.equal(planned.kind, 'error', `${shape}: plan must refuse`)
    assert.match(planned.text, /host-catalog-unavailable/, `${shape}: plan refusal names the reason`)
    const applied = await h.invoke('migrate apply')
    assert.equal(applied.kind, 'error', `${shape}: apply must refuse`)
    assert.match(applied.text, /host-catalog-unavailable/, `${shape}: apply refusal names the reason`)
    assert.equal(h.settings.mutations.length, 0, `${shape}: zero writes`)
    h.dispose()
  }
})

await checkAsync('P1-1: a kept legacy CUSTOM route with host-unknown ids no longer blocks apply', async () => {
  // The over-reach: apply used to refuse the WHOLE migration because the
  // preserved route carries an id the builtin catalog does not know — while
  // the refusal text told the user to move ids to a custom route (which the
  // route already IS). A preserved route has its own api/baseURL; the host
  // never validates its ids against the runtime catalog.
  const h = createHarness({
    initialRoutes: {
      'opencode-go': LEGACY_CHAT,
      'opencode-go-msg': {
        api: 'openai-completions',
        baseURL: 'https://custom.example.invalid/v1',
        displayName: 'My Own Go Route',
        apiKeyEnv: 'MY_OWN_KEY',
        models: [{ id: 'custom-unknown', name: 'custom-unknown', input: ['text'] }],
      },
    },
    // Catalog knows the fixture + the chat-route user id, NOT custom-unknown.
    hostCatalogIds: OFFICIAL.map((entry) => entry.id).concat(['custom-test-model']),
  })
  const planText = (await h.invoke('migrate plan')).text
  const plan = parsePlan(planText)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', `apply must pass with a host-unknown id on a PRESERVED custom route: ${applied.text}`)
  const kept = h.settings.state.get('opencode-go-msg')
  assert.equal(kept.api, 'openai-completions', 'custom route fields preserved')
  assert.deepEqual(idsOf(h.settings, 'opencode-go-msg'), ['custom-unknown'], 'the host-unknown id stays (user content)')
  assert.ok(idsOf(h.settings, 'opencode-go').includes('grok-4.7'), 'the managed route still wrote')
  h.dispose()
})

await checkAsync('P1-1: a plugin-written lag leftover on a PRESERVED legacy route is kept (no delete row, apply passes)', async () => {
  const h = createHarness({
    initialRoutes: {
      'opencode-go': LEGACY_CHAT,
      'opencode-go-msg': {
        api: 'openai-completions',
        baseURL: 'https://custom.example.invalid/v1',
        displayName: 'My Own Go Route',
        apiKeyEnv: 'MY_OWN_KEY',
        models: [{ id: 'beam-free', name: 'beam-free', input: ['text'] }],
      },
    },
    entries: [...OFFICIAL, LAG_ENTRY],
    // Catalog knows the fixture ids + the chat route's user id, NOT beam-free.
    hostCatalogIds: OFFICIAL.map((entry) => entry.id).concat(['custom-test-model']),
    initialRecord: { appliedManagedIds: { 'opencode-go-msg': ['beam-free'] } },
  })
  const planText = (await h.invoke('migrate plan')).text
  assert.match(planText, /does not reuse the builtin catalog/, 'the keep reason explains the P1-1 scope')
  const plan = parsePlan(planText)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  assert.deepEqual(idsOf(h.settings, 'opencode-go-msg'), ['beam-free'],
    'lag id KEPT on the preserved custom route (the host does not validate it there)')
  h.dispose()
})

await checkAsync('P2-①: a kept legacy route with api:"" gets the empty string stripped, its real baseURL preserved', async () => {
  const h = createHarness({
    initialRoutes: {
      'opencode-go': LEGACY_CHAT,
      'opencode-go-msg': {
        api: '',
        baseURL: 'https://custom.example.invalid/v1',
        displayName: 'Broken Api Route',
        apiKeyEnv: 'MY_OWN_KEY',
        models: [{ id: 'custom-test-model', name: 'custom-test-model', input: ['text'] }],
      },
    },
  })
  const plan = parsePlan((await h.invoke('migrate plan')).text)
  const applied = await h.invoke(`migrate apply --plan ${plan.planHash} --confirm ${plan.confirmCode} --ack-managed`)
  assert.equal(applied.kind, 'success', applied.text)
  const kept = h.settings.state.get('opencode-go-msg')
  assert.equal(kept.api, undefined, 'empty-string api is garbage the host rejects — stripped in preserve mode too')
  assert.equal(kept.baseURL, 'https://custom.example.invalid/v1', 'the real baseURL is untouched')
  h.dispose()
})

await checkAsync('P2-③: applyMigration refuses write-failed when the strict record read throws (no "no record" pretence)', async () => {
  const h = createHarness({ initialRoutes: { 'opencode-go': LEGACY_CHAT } })
  const result = await applyMigration(
    { planHash: 'whatever', confirmCode: '000000', ackManaged: true },
    {
      settings: h.settings,
      ownershipStore: h.ownership,
      migrationStore: {
        readStrict: async () => { throw new Error('models-store.json unreadable (seam)') },
        async write() { throw new Error('must not be reached') },
      },
      logger: { info() {}, warn() {}, debug() {} },
      entries: OFFICIAL, routes: {}, ref: 'OPENCODE_GO_API_KEY', keyFingerprint: 'fp', now: 1,
      journalStore: undefined, profileKey: undefined,
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'write-failed')
  assert.match(result.text, /migration record unreadable \(strict\)/)
  assert.equal(h.settings.mutations.length, 0, 'zero writes — the apply refused before any consent work')
  h.dispose()
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
