// P0 diagnostic: read-only profile extraction, structured single-route diff
// report and end-to-end orchestration with an injected fetch (no network, no
// writes). 0.12.0: one managed route diff + superseded legacy route listing.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  readGoRoutesFromDescriptor,
  buildGoDiagnosticReport,
  formatGoDiagnosticReport,
  runGoDiagnostic,
} from '../lib/opencode-go-diagnose.js'
import { parseGoModelsPayload, computeGoPayloadHash } from '../lib/opencode-go-source.js'

const fixture = JSON.parse(readFileSync(new URL('./fixtures/opencode-go-models.json', import.meta.url), 'utf8'))
const entries = parseGoModelsPayload(fixture)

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

const descriptor = (providers) => ({ user: { providers } })
const okSource = { ok: true, entries, authStatus: 'ok', keyFingerprint: 'abc123', payloadHash: computeGoPayloadHash(entries), observedAt: 1 }

// ---------------------------------------------------------------------------
// Read-only profile extraction
// ---------------------------------------------------------------------------
check('readGoRoutesFromDescriptor: managed route always present; legacy routes only when they exist', () => {
  const routes = readGoRoutesFromDescriptor(undefined)
  assert.deepEqual(routes.map((r) => r.route), ['opencode-go'])
  assert.equal(routes[0].managed, true)
  assert.deepEqual(routes[0].configuredIds, [])

  const routes2 = readGoRoutesFromDescriptor(descriptor({
    'opencode-go': { models: [{ id: 'keep' }, { name: 'no id' }, 42] },
    'opencode-go-msg': { models: [{ id: 'qwen4-max' }] },
    'opencode-go-google': { models: [{ id: 'gemini-4-argon' }] },
  }))
  assert.deepEqual(routes2.map((r) => r.route), ['opencode-go', 'opencode-go-msg', 'opencode-go-google'])
  assert.deepEqual(routes2.map((r) => r.managed), [true, false, false])
  assert.deepEqual(routes2[0].configuredIds, ['keep'])
  assert.deepEqual(routes2[1].configuredIds, ['qwen4-max'])
  assert.deepEqual(routes2[2].configuredIds, ['gemini-4-argon'])
})

check('readGoRoutesFromDescriptor: ignores non-topology opencode-go* routes', () => {
  const routes = readGoRoutesFromDescriptor(descriptor({
    'opencode-go-experimental': { models: [{ id: 'x' }] },
    'opencode-go-resp': { models: [] },
    unrelated: { models: [{ id: 'y' }] },
  }))
  assert.deepEqual(routes.map((r) => r.route), ['opencode-go', 'opencode-go-resp'])
  assert.equal(routes.some((r) => r.route === 'opencode-go-experimental'), false)
  assert.equal(routes.some((r) => r.route === 'unrelated'), false)
})

// ---------------------------------------------------------------------------
// Structured diff report
// ---------------------------------------------------------------------------
check('report: single managed-route diff; legacy routes listed as superseded', () => {
  const report = buildGoDiagnosticReport({
    source: okSource,
    routes: readGoRoutesFromDescriptor(descriptor({
      'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }, { id: 'retired-id' }] },
      'opencode-go-msg': { models: [{ id: 'qwen4-max' }] },
    })),
    generatedAt: 42,
  })
  assert.equal(report.source, 'opencode-go-official')
  assert.equal(report.generatedAt, 42)
  assert.equal(report.authStatus, 'ok')
  assert.equal(report.keyFingerprint, 'abc123')
  assert.equal(report.payloadHash, okSource.payloadHash)

  const managed = report.routes[0]
  assert.equal(managed.route, 'opencode-go')
  assert.equal(managed.superseded, undefined)
  // Official = the FULL listing now (every entry lives on the managed route).
  assert.deepEqual(managed.official, entries.map((entry) => entry.id))
  assert.ok(managed.official.includes('deepseek-v4.1-flash'))
  assert.ok(managed.official.includes('qwen4-max'))
  assert.deepEqual(managed.configured, ['deepseek-v4.1-flash', 'retired-id'])
  assert.deepEqual(managed.added, ['qwen4-max', 'grok-4.7', 'gemini-4-argon'])
  assert.ok(managed.missing.includes('retired-id'))

  const legacy = report.routes.find((r) => r.route === 'opencode-go-msg')
  assert.equal(legacy.superseded, true)
  assert.deepEqual(legacy.official, [], 'legacy routes have no official placement anymore')
  assert.deepEqual(legacy.configured, ['qwen4-max'])
  assert.deepEqual(legacy.added, [])
  assert.deepEqual(legacy.missing, [])
  assert.equal('slot' in managed, false)
})

check('report: failed source suppresses the misleading missing list', () => {
  const failedSource = {
    ok: false, entries: [], authStatus: 'invalid', keyFingerprint: 'fingerprint',
    observedAt: 5, error: { kind: 'auth', status: 401, message: 'expired' },
  }
  const report = buildGoDiagnosticReport({
    source: failedSource,
    routes: readGoRoutesFromDescriptor(descriptor({
      'opencode-go': { models: [{ id: 'old-1' }, { id: 'old-2' }] },
    })),
  })
  assert.equal(report.authStatus, 'invalid')
  assert.deepEqual(report.error, failedSource.error)
  const managed = report.routes[0]
  assert.deepEqual(managed.configured, ['old-1', 'old-2'])
  assert.deepEqual(managed.official, [])
  assert.deepEqual(managed.added, [])
  assert.deepEqual(managed.missing, [], 'do not call configured models "missing" after a failed read')
})

check('format: readable lines carry status, the managed diff and the superseded hint', () => {
  const report = buildGoDiagnosticReport({
    source: okSource,
    routes: readGoRoutesFromDescriptor(descriptor({
      'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }, { id: 'b' }] },
      'opencode-go-resp': { models: [{ id: 'grok-4.7' }] },
    })),
  })
  const text = formatGoDiagnosticReport(report)
  assert.match(text, /read-only; no settings written/)
  assert.match(text, /authStatus: ok/)
  assert.match(text, /keyFingerprint: abc123/)
  assert.match(text, /opencode-go \[managed\]/)
  assert.match(text, /-b/)
  assert.match(text, /opencode-go-resp \[legacy\/superseded\]/)
  assert.match(text, /superseded by the single managed route/)
  assert.equal(text.includes('unassigned:'), false)
})

// ---------------------------------------------------------------------------
// Orchestration (injected fetch, zero writes)
// ---------------------------------------------------------------------------
await checkAsync('runGoDiagnostic: fixtures in, structured report out, no settings object given', async () => {
  let calls = 0
  const report = await runGoDiagnostic({
    apiKey: 'sk-fixture',
    descriptor: descriptor({
      'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }, { id: 'legacy-only' }] },
      'opencode-go-resp': { models: [{ id: 'grok-4.7' }] },
    }),
    generatedAt: 99,
    fetchImpl: async () => { calls += 1; return { status: 200, json: async () => fixture } },
  })
  assert.equal(calls, 1)
  assert.equal(report.authStatus, 'ok')
  assert.equal(report.generatedAt, 99)
  const managed = report.routes[0]
  assert.ok(managed.managed !== undefined || managed.route === 'opencode-go')
  assert.ok(managed.missing.includes('legacy-only'))
  const resp = report.routes.find((r) => r.route === 'opencode-go-resp')
  assert.equal(resp.superseded, true)
  assert.deepEqual(resp.configured, ['grok-4.7'])
})

await checkAsync('runGoDiagnostic with no key: no fetch, no-key status in report', async () => {
  let calls = 0
  const report = await runGoDiagnostic({
    descriptor: descriptor({ 'opencode-go': { models: [{ id: 'old' }] } }),
    fetchImpl: async () => { calls += 1; throw new Error('unexpected') },
  })
  assert.equal(calls, 0)
  assert.equal(report.authStatus, 'unknown')
  assert.equal(report.error.kind, 'no-key')
  assert.deepEqual(report.routes[0].missing, [])
})


// ---------------------------------------------------------------------------
// 0.12.1 host-catalog lag comparison + custom route names (M2)
// ---------------------------------------------------------------------------

check('host-catalog: official-but-not-in-host-catalog ids are listed apart from the configured diff', () => {
  const report = buildGoDiagnosticReport({
    source: okSource,
    routes: readGoRoutesFromDescriptor(descriptor({
      'opencode-go': { models: [{ id: 'deepseek-v4.1-flash' }] },
    })),
    // Host catalog covers every fixture id except beam-free — beam-free is
    // not even in the fixture, so add it to the OFFICIAL side via a synthetic
    // lag entry instead: the lag list = official ids the catalog lacks.
    hostCatalogIds: ['deepseek-v4.1-flash', 'qwen4-max', 'grok-4.7', 'gemini-4-argon', 'beam-free'],
    generatedAt: 42,
  })
  assert.equal(report.hostCatalogAvailable, true)
  const managed = report.routes[0]
  assert.deepEqual(managed.hostCatalogLag, [],
    'fixture ids all covered; the dedicated lag check below injects a lag id via the source')
  const text = formatGoDiagnosticReport(report)
  assert.match(text, /host catalog: available/)
  assert.ok(!text.includes('host-catalog lag:'), 'no lag line when the catalog covers everything')
})

check('host-catalog: an official id missing from the catalog lands in the lag list', () => {
  const withLag = { ...okSource, entries: [...okSource.entries, { ...okSource.entries[0], id: 'beam-free' }] }
  const report = buildGoDiagnosticReport({
    source: withLag,
    routes: readGoRoutesFromDescriptor(descriptor({ 'opencode-go': { models: [] } })),
    hostCatalogIds: ['deepseek-v4.1-flash', 'qwen4-max', 'grok-4.7', 'gemini-4-argon'],
  })
  assert.deepEqual(report.routes[0].hostCatalogLag, ['beam-free'],
    'beam-free is official but the host catalog does not know it (the asar-29 incident shape)')
  const text = formatGoDiagnosticReport(report)
  assert.match(text, /host-catalog lag: beam-free/)
  assert.match(text, /宿主侧滞后，非本插件问题/)
})

check('host-catalog: unknown catalog degrades to an explicit UNAVAILABLE line (read-only, no fail-closed)', () => {
  const report = buildGoDiagnosticReport({
    source: okSource,
    routes: readGoRoutesFromDescriptor(descriptor({ 'opencode-go': { models: [] } })),
    hostCatalogIds: null,
  })
  assert.equal(report.hostCatalogAvailable, false)
  assert.deepEqual(report.routes[0].hostCatalogLag, [])
  assert.match(formatGoDiagnosticReport(report), /host catalog: UNAVAILABLE/)
})

check('M2: custom go.routes.chat name is diagnosed as the managed route', () => {
  const report = buildGoDiagnosticReport({
    source: okSource,
    routes: readGoRoutesFromDescriptor(descriptor({
      'my-go-route': { models: [{ id: 'deepseek-v4.1-flash' }] },
      'opencode-go': { models: [{ id: 'legacy-handwritten' }] },
    }), { chat: 'my-go-route', msg: 'opencode-go-msg', resp: 'opencode-go-resp', google: 'opencode-go-google' }),
  })
  assert.equal(report.routes[0].route, 'my-go-route', 'the custom chat route is the managed diff target')
  assert.ok(report.routes[0].configured.includes('deepseek-v4.1-flash'))
  // The standard-name section is NOT misreported as a legacy slot route here
  // (it is simply not part of the configured go routes).
  assert.equal(report.routes.some((r) => r.route === 'opencode-go'), false)
})

if (failed > 0) {
  console.error(`\n${failed} test(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\nAll ${passed} assertions passed.`)
