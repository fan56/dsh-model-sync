// 0.12.1 review-convergence tests (H2 / H1+H4).
//
// H2 (oldfox): a REAL 0.11.x shape — four legacy protocol routes in settings
// plus a four-route `appliedIdentityRoutes` record — driven through the REAL
// writeGoPlan round and the REAL post-own-write record update
// (`ownWriteRecordUpdate`, the exact helper index.ts wires as onOwnWrite).
// After the first single-route round the migration gate must read `applied`
// (never `drifted`), the unset legacy routes must be DELETED from
// `appliedManagedIds` (no phantom `[]` entries — M2), and the identity route
// set must have converged to the surviving managed route.
//
// H1+H4: a migration-record read failure inside onOwnWrite reaches the writer
// (recordOwnWrite → false) so the C2 write-ahead journal SURVIVES and the next
// round's reconciliation re-commits ledger + record — the gate reopens. No
// code path may delete the journal when the record did not land.

import assert from 'node:assert/strict'
import {
  GO_SLOT_ROUTES,
} from '../lib/opencode-go-grouping.js'
import {
  goOwnershipKey,
  planGoRoutes,
  planGoRouteFields,
  profileHash,
} from '../lib/opencode-go-planner.js'
import {
  appliedFingerprintOf,
  fingerprintGoIdentity,
  readGoProviderSections,
  migrationStatusOf,
  goLedgerManagedIds,
  ownWriteRecordUpdate,
} from '../lib/opencode-go-migration.js'
import { writeGoPlan } from '../lib/opencode-go-writer.js'
import {
  goJournalKey,
  reconcileJournals,
} from '../lib/opencode-go-journal.js'
import { deriveKeyRef } from '../lib/route-credential.js'

let failed = 0
let passed = 0
const checkAsync = async (name, fn) => {
  try {
    await fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}: ${err.message}`)
  }
}

const KEY = '011x-convergence-key'
const REF = deriveKeyRef('opencode-go')
const PROFILE = 'profile-main'
const ROUTES = Object.values(GO_SLOT_ROUTES)

const chatEntry = (id) => ({
  id, name: id,
  protocols: ['openai-completions'],
  baseUrls: {},
  inputModalities: ['text'],
  provenance: 'go-official',
})
const ENTRIES = [chatEntry('hy4'), chatEntry('qwen4-max')]

/** 0.11.x settings: four protocol routes, each with identity fields + models. */
function zero11xRoutes() {
  const models = {
    [GO_SLOT_ROUTES.chat]: [{ id: 'custom-old', name: 'custom-old', input: ['text'] }],
    [GO_SLOT_ROUTES.msg]: [{ id: 'legacy-msg-model', name: 'legacy-msg-model', input: ['text'] }],
    [GO_SLOT_ROUTES.resp]: [{ id: 'legacy-resp-model', name: 'legacy-resp-model', input: ['text'] }],
    [GO_SLOT_ROUTES.google]: [{ id: 'legacy-google-model', name: 'legacy-google-model', input: ['text'] }],
  }
  const state = new Map()
  for (const route of ROUTES) {
    state.set(route, {
      api: 'openai-completions',
      baseURL: 'https://opencode.ai/inference/go/openai/v1',
      displayName: 'OpenCode Go',
      apiKeyEnv: REF,
      models: structuredClone(models[route]),
    })
  }
  return { state, models }
}

function mockSettings(state) {
  const mutations = []
  let revision = 1
  return {
    mutations,
    state,
    get revision() { return revision },
    describe() {
      const providers = {}
      for (const [route, data] of state) providers[route] = structuredClone(data)
      return [{ ns: 'llm-pi-ai', revision, user: { providers }, schema: {}, value: {}, applies: 'live' }]
    },
    async mutate(ns, ops) {
      assert.equal(ns, 'llm-pi-ai')
      mutations.push({ ops })
      for (const op of ops) {
        if (op.op === 'unset' && op.path.length === 2) state.delete(op.path[1])
        else if (op.op === 'unset') {
          const section = state.get(op.path[1])
          if (section !== undefined) delete section[op.path[2]]
        } else {
          let section = state.get(op.path[1])
          if (section === undefined || typeof section !== 'object') {
            section = {}
            state.set(op.path[1], section)
          }
          section[op.path[2]] = structuredClone(op.value)
        }
      }
      revision += 1
    },
  }
}

function memOwnershipStore(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    async read(key) { return data.get(key) === undefined ? undefined : structuredClone(data.get(key)) },
    async write(key, entry) { data.set(key, structuredClone(entry)) },
    async delete(key) { data.delete(key) },
    get data() { return data },
  }
}

function memJournalStore() {
  const data = new Map()
  return {
    async list(profileKey) { return [...data.keys()].filter((key) => key.startsWith(`${profileKey}#`)) },
    async read(key) { return data.get(key) === undefined ? {} : { journal: structuredClone(data.get(key)) } },
    async write(key, journal) { data.set(key, structuredClone(journal)) },
    async delete(key) { data.delete(key) },
    async clearProfile(profileKey) {
      for (const key of [...data.keys()]) if (key.startsWith(`${profileKey}#`)) data.delete(key)
    },
    get size() { return data.size },
  }
}

function memMigrationStore(record) {
  let stored = record === undefined ? undefined : structuredClone(record)
  return {
    async read() { return stored === undefined ? undefined : structuredClone(stored) },
    async readStrict() { return this.read() },
    async write(next) { stored = structuredClone(next) },
    get record() { return stored === undefined ? undefined : structuredClone(stored) },
  }
}

const silentLogger = { info() {}, warn() {}, debug() {} }

/** The EXACT onOwnWrite index.ts wires (readStrict + ownWriteRecordUpdate, no catch). */
function makeOnOwnWrite({ migrationStore, settings, ownershipStore, keyFingerprint }) {
  return async (route, managedIds, info) => {
    const record = await migrationStore.readStrict()
    const next = ownWriteRecordUpdate({
      record,
      source: settings.describe().find((desc) => desc.ns === 'llm-pi-ai'),
      routes: ROUTES,
      route,
      managedIds,
      unset: info?.unset === true,
    })
    await migrationStore.write(next)
  }
}

await checkAsync('H2: real 0.11.x four-route record + one single-route round → gate converges to applied (never drifted), no [] residue', async () => {
  const { state } = zero11xRoutes()
  const settings = mockSettings(state)
  const sections0 = readGoProviderSections(settings.describe()[0], ROUTES) ?? {}
  const identityRoutes0 = [...ROUTES]
  const ledger0 = {}
  for (const route of ROUTES) ledger0[route] = ['model-placeholder']
  const seededRecord = {
    appliedIdentity: fingerprintGoIdentity(sections0, identityRoutes0),
    appliedIdentityRoutes: identityRoutes0,
    appliedManagedIds: Object.fromEntries(ROUTES.map((route) => [route, ['seeded-id']])),
    appliedFingerprint: appliedFingerprintOf(
      fingerprintGoIdentity(sections0, identityRoutes0),
      Object.fromEntries(ROUTES.map((route) => [route, ['seeded-id']])),
    ),
  }
  const migrationStore = memMigrationStore(seededRecord)
  const ownershipStore = memOwnershipStore()
  const fields = planGoRouteFields(ENTRIES)
  // Seed legacy ledgers so the routes qualify as fully plugin-managed.
  for (const route of [GO_SLOT_ROUTES.msg, GO_SLOT_ROUTES.resp, GO_SLOT_ROUTES.google]) {
    const currentModels = state.get(route).models
    ownershipStore.write(goOwnershipKey(route, 'fp1'), {
      routeFields: fields,
      managed: Object.fromEntries(currentModels.map((model) => [model.id, { hash: profileHash(model) }])),
    })
  }
  const journalStore = memJournalStore()

  // Seed the planner's ownership view with the SAME legacy ledger entries the
  // writer will re-read (fully-managed verdict input).
  const plannerOwnership = {}
  for (const route of [GO_SLOT_ROUTES.msg, GO_SLOT_ROUTES.resp, GO_SLOT_ROUTES.google]) {
    plannerOwnership[goOwnershipKey(route, 'fp1')] = {
      routeFields: fields,
      managed: Object.fromEntries(state.get(route).models.map((model) => [model.id, { hash: profileHash(model) }])),
    }
  }
  const plan = planGoRoutes({
    keyFingerprint: 'fp1',
    entries: ENTRIES,
    currentRoutes: Object.fromEntries([...state].map(([route, data]) => [route, {
      exists: true, models: data.models, api: data.api, baseURL: data.baseURL,
      displayName: data.displayName, apiKeyEnv: data.apiKeyEnv, overrideIds: [],
    }])),
    ownership: plannerOwnership,
    ref: REF,
  })
  const out = await writeGoPlan(plan, {
    settings,
    ownershipStore,
    logger: silentLogger,
    keyFingerprint: 'fp1',
    // Host catalog covers the official entries AND the 0.11.x user-written
    // chat model (unset legacy routes skip the kept-id check wholesale).
    hostCatalogIds: [...ENTRIES.map((entry) => entry.id), 'custom-old'],
    journalStore,
    profileKey: PROFILE,
    onOwnWrite: makeOnOwnWrite({ migrationStore, settings, ownershipStore, keyFingerprint: 'fp1' }),
  })
  assert.deepEqual([...out.writtenRoutes].sort(), [
    GO_SLOT_ROUTES.chat, GO_SLOT_ROUTES.google, GO_SLOT_ROUTES.msg, GO_SLOT_ROUTES.resp,
  ].sort(), `all four routes written/unset: ${JSON.stringify(out.routes)}`)

  // M2: the record has NO phantom [] entries for the unset legacy routes and
  // the identity route set converged to the surviving managed route.
  const record = migrationStore.record
  assert.deepEqual(record.appliedIdentityRoutes, [GO_SLOT_ROUTES.chat],
    `identity routes shrink to the present set, got ${JSON.stringify(record.appliedIdentityRoutes)}`)
  assert.deepEqual(Object.keys(record.appliedManagedIds), [GO_SLOT_ROUTES.chat],
    `appliedManagedIds deletes unset routes instead of leaving [], got ${JSON.stringify(record.appliedManagedIds)}`)

  // The gate reads APPLIED with zero fingerprint-heal noise.
  const goRoutes = ROUTES
  const liveSections = readGoProviderSections(settings.describe()[0], goRoutes) ?? {}
  const managedIds = await goLedgerManagedIds(goRoutes, (route) =>
    ownershipStore.read(goOwnershipKey(route, 'fp1')))
  const status = migrationStatusOf(settings.describe()[0], record, goRoutes, managedIds)
  assert.equal(status.state, 'applied', `gate must converge to applied, got ${status.state}`)
  assert.equal(status.fingerprintHealed, false, 'no phantom heal: the persisted fingerprint must match the status computation')

  // A SECOND round (rebuilt plan from fresh settings) stays applied and writes nothing new.
  const plan2 = planGoRoutes({
    keyFingerprint: 'fp1',
    entries: ENTRIES,
    hostCatalogIds: ENTRIES.map((entry) => entry.id),
    currentRoutes: Object.fromEntries([...state].map(([route, data]) => [route, {
      exists: true, models: data.models ?? [], overrideIds: [],
      ...(typeof data.apiKeyEnv === 'string' ? { apiKeyEnv: data.apiKeyEnv } : {}),
    }])),
    ownership: {}, // writer re-reads
    ref: REF,
  })
  const out2 = await writeGoPlan(plan2, {
    settings, ownershipStore, logger: silentLogger, keyFingerprint: 'fp1',
    journalStore, profileKey: PROFILE,
    onOwnWrite: makeOnOwnWrite({ migrationStore, settings, ownershipStore, keyFingerprint: 'fp1' }),
  })
  for (const row of out2.routes) {
    assert.ok(['no-change', 'skipped'].includes(row.status), `second round is a no-op, got ${JSON.stringify(out2.routes)}`)
  }
})

await checkAsync('H1/H4: record-read failure inside onOwnWrite keeps the C2 journal; reconciliation re-commits and reopens the gate', async () => {
  const { state } = zero11xRoutes()
  const settings = mockSettings(state)
  const migrationStore = memMigrationStore(undefined)
  const ownershipStore = memOwnershipStore()
  const journalStore = memJournalStore()
  let strictReads = 0
  const failingOnOwnWrite = async (route, managedIds, info) => {
    // Simulates a models-store read error: the record write NEVER happens.
    strictReads += 1
    throw new Error('store lock timeout (simulated)')
  }

  const plan = planGoRoutes({
    keyFingerprint: 'fp1',
    entries: ENTRIES,
    currentRoutes: {},
    ownership: {},
    ref: REF,
  })
  const out = await writeGoPlan(plan, {
    settings, ownershipStore, logger: silentLogger, keyFingerprint: 'fp1',
    journalStore, profileKey: PROFILE,
    onOwnWrite: failingOnOwnWrite,
  })
  assert.equal(out.writtenRoutes.length, 1, 'the managed route wrote')
  assert.equal(strictReads, 1, 'onOwnWrite ran exactly once')
  assert.ok(out.report.some((entry) => entry.code === 'settings-written-unaccounted'),
    'the record gap is reported, never silent')
  const jkey = goJournalKey(PROFILE, GO_SLOT_ROUTES.chat, 'fp1')
  const kept = await journalStore.read(jkey)
  assert.ok(kept.journal !== undefined, 'H4: the journal SURVIVES the record failure (no swallow-delete path)')

  // Next round: reconciliation re-commits ledger + record from the journal.
  const result = await reconcileJournals({
    journalStore, ownershipStore, settings,
    profileKey: PROFILE, keyFingerprint: 'fp1', logger: silentLogger,
    onRecord: makeOnOwnWrite({ migrationStore, settings, ownershipStore, keyFingerprint: 'fp1' }),
  })
  assert.deepEqual(result.reconciled, [GO_SLOT_ROUTES.chat])
  assert.equal(journalStore.size, 0, 'the journal closes only after the record re-commit')
  assert.ok(migrationStore.record?.appliedFingerprint !== undefined, 'the record was re-persisted')
})

// ---------------------------------------------------------------------------
// P2-②: an unset that empties the LAST section must not persist the
// degenerate `appliedIdentityRoutes: []` (constant sha256('{}') identity)
// ---------------------------------------------------------------------------

await checkAsync('P2-②: unset on the last present route drops the applied-state fields (never appliedIdentityRoutes: [])', async () => {
  const routes = ['opencode-go']
  const source = {
    ns: 'llm-pi-ai', revision: 1,
    user: { providers: {} }, // the unset already removed the section
  }
  const prior = {
    planHash: 'p1',
    appliedIdentity: fingerprintGoIdentity(
      readGoProviderSections({ ns: 'llm-pi-ai', revision: 1, user: { providers: { 'opencode-go': { apiKeyEnv: 'K' } } } }, routes),
      ['opencode-go'],
    ),
    appliedIdentityRoutes: ['opencode-go'],
    appliedManagedIds: { 'opencode-go': ['hy4'] },
    appliedFingerprint: 'stale-fp',
  }
  const next = ownWriteRecordUpdate({ record: prior, source, routes, route: 'opencode-go', managedIds: [], unset: true })
  assert.equal(next.appliedIdentity, undefined, 'no constant identity persisted')
  assert.equal(next.appliedIdentityRoutes, undefined, 'no empty route set persisted')
  assert.equal(next.appliedFingerprint, undefined, 'no constant-derived fingerprint persisted')
  assert.equal(next.planHash, 'p1', 'unrelated record fields survive')
  assert.deepEqual(next.appliedManagedIds, {}, 'the unset route leaves no managed-id residue')
  // The read side must agree: no record state is derivable from it (gate closed).
  assert.notEqual(migrationStatusOf(source, next, routes).state, 'applied')
})

await checkAsync('P2-②: a normal unset with a surviving section keeps the applied-state fields', async () => {
  const routes = ['opencode-go', 'opencode-go-msg']
  const source = {
    ns: 'llm-pi-ai', revision: 1,
    user: { providers: { 'opencode-go': { apiKeyEnv: 'K', models: [{ id: 'hy4' }] } } },
  }
  const prior = {
    appliedIdentityRoutes: ['opencode-go', 'opencode-go-msg'],
    appliedManagedIds: { 'opencode-go': ['hy4'], 'opencode-go-msg': ['old'] },
  }
  const next = ownWriteRecordUpdate({ record: prior, source, routes, route: 'opencode-go-msg', managedIds: [], unset: true })
  assert.deepEqual(next.appliedIdentityRoutes, ['opencode-go'], 'identity shrinks to the surviving section')
  assert.ok(typeof next.appliedIdentity === 'string' && next.appliedIdentity.length === 64, 'a real identity hash is persisted')
  assert.deepEqual(next.appliedManagedIds, { 'opencode-go': ['hy4'] }, 'the unset route drops its managed ids; the survivor keeps them')
  assert.equal(migrationStatusOf(source, next, routes).state, 'applied', 'the surviving applied state still reads as applied')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
