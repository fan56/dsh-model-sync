// 0.12.1 host runtime catalog resolver tests.
// The ONLY correct source of the host's model universe is the host llm
// adapter's in-memory catalog (`llm.discoverModels` with no network and no
// credential). require.resolve('/snapshot')-based approaches are structurally
// wrong here — see the module note in src/opencode-go-host-catalog.ts (they
// resolve a DIFFERENT pi-ai copy than the running host loaded; measured
// 2026-11-29: profile closure 33 ids incl. beam-free vs running app asar
// 29 ids without it).
// All fixtures are in-memory; no network, no settings, no fs.

import assert from 'node:assert/strict'
import {
  HOST_CATALOG_PROVIDER,
  HOST_CATALOG_SETTINGS_NS,
  parseGoHostCatalogModels,
  loadHostGoCatalogIds,
} from '../lib/opencode-go-host-catalog.js'

let failed = 0
let passed = 0
const check = (name, fn) => {
  try {
    fn()
    passed += 1
    console.log(`PASS ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}: ${err.message}`)
  }
}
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

check('constants: provider/settingsNs pin the builtin catalog provider id', () => {
  assert.equal(HOST_CATALOG_PROVIDER, 'opencode-go')
  assert.equal(HOST_CATALOG_SETTINGS_NS, 'llm-pi-ai')
})

check('parseGoHostCatalogModels: extracts bare ids, sorts unique, drops junk', () => {
  const parsed = parseGoHostCatalogModels([
    { id: 'beam-free' },
    { id: 'claude-haiku-5-5' },
    { id: 'beam-free' }, // duplicate across protocol groups
    { id: '' }, // empty
    { id: 42 }, // non-string
    {}, // no id
    null,
    'not-an-object',
  ])
  assert.deepEqual(parsed, ['beam-free', 'claude-haiku-5-5'])
})

check('parseGoHostCatalogModels: empty reply → empty list (caller treats as unknown)', () => {
  assert.deepEqual(parseGoHostCatalogModels([]), [])
})

await checkAsync('loadHostGoCatalogIds: llm service missing → structured fail (never throws)', async () => {
  const result = await loadHostGoCatalogIds(undefined)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'llm-service-unavailable')
})

await checkAsync('loadHostGoCatalogIds: llm without discoverModels → structured fail', async () => {
  const result = await loadHostGoCatalogIds({ listProviders: () => [] })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'llm-service-unavailable')
})

await checkAsync('loadHostGoCatalogIds: discovery failure propagates as discovery-failed with the cause', async () => {
  const result = await loadHostGoCatalogIds({
    discoverModels: async () => { throw new Error('pi-ai ships no catalog for provider "opencode-go"') },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'discovery-failed')
  assert.match(result.message, /pi-ai ships no catalog/)
})

await checkAsync('loadHostGoCatalogIds: empty catalog → empty-catalog (unknown, fail-closed upstream)', async () => {
  const seen = []
  const result = await loadHostGoCatalogIds({
    discoverModels: async (settingsNs, request) => {
      seen.push({ settingsNs, provider: request.provider })
      return []
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'empty-catalog')
  assert.deepEqual(seen, [{ settingsNs: 'llm-pi-ai', provider: 'opencode-go' }],
    'queries the fixed builtin provider through the llm-pi-ai namespace (host in-memory catalog, no network/credential)')
})

await checkAsync('loadHostGoCatalogIds: ok path returns the sorted unique id set', async () => {
  const result = await loadHostGoCatalogIds({
    discoverModels: async () => [
      { id: 'qwen4-max' }, { id: 'beam-free' }, { id: 'grok-4.7' }, { id: 'beam-free' }, { junk: true },
    ],
  })
  assert.deepEqual(result, { ok: true, ids: ['beam-free', 'grok-4.7', 'qwen4-max'] })
})

await checkAsync('loadHostGoCatalogIds: options override provider/settingsNs; signal is forwarded', async () => {
  const calls = []
  const signal = AbortSignal.abort
  const result = await loadHostGoCatalogIds(
    { discoverModels: async (ns, req, sig) => { calls.push({ ns, provider: req.provider, sig }); return [{ id: 'x' }] } },
    { provider: 'other', settingsNs: 'other-ns', signal },
  )
  assert.equal(result.ok, true)
  assert.deepEqual(calls, [{ ns: 'other-ns', provider: 'other', sig: signal }])
})

// ---------------------------------------------------------------------------
// P1-2: never-throw contract hardening
// ---------------------------------------------------------------------------

check('P1-2: parseGoHostCatalogModels non-array reply degrades to [] (never throws)', () => {
  // A buggy host adapter can return anything; the for-of must never TypeError.
  assert.deepEqual(parseGoHostCatalogModels('not-an-array'), [])
  assert.deepEqual(parseGoHostCatalogModels(42), [])
  assert.deepEqual(parseGoHostCatalogModels(null), [])
  assert.deepEqual(parseGoHostCatalogModels(undefined), [])
  assert.deepEqual(parseGoHostCatalogModels({ id: 'x' }), [])
})

await checkAsync('P1-2: loadHostGoCatalogIds(null) takes the structured unavailable path (== null guard)', async () => {
  // An explicitly-injected null must not TypeError on member access.
  const result = await loadHostGoCatalogIds(null)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'llm-service-unavailable')
  // A non-array discovery reply maps to the structured empty-catalog result.
  const weird = await loadHostGoCatalogIds({ discoverModels: async () => ({ not: 'an array' }) })
  assert.equal(weird.ok, false)
  assert.equal(weird.reason, 'empty-catalog')
})

await checkAsync('P1-2: every failure path reports a documented reason (union has no dead members)', async () => {
  const documented = new Set(['llm-service-unavailable', 'discovery-failed', 'empty-catalog'])
  const shapes = [
    await loadHostGoCatalogIds(undefined),
    await loadHostGoCatalogIds(null),
    await loadHostGoCatalogIds({}),
    await loadHostGoCatalogIds({ discoverModels: async () => { throw new Error('boom') } }),
    await loadHostGoCatalogIds({ discoverModels: async () => [] }),
    await loadHostGoCatalogIds({ discoverModels: async () => 'nope' }),
  ]
  for (const result of shapes) {
    assert.equal(result.ok, false)
    assert.ok(documented.has(result.reason), `reason '${result.reason}' must be a documented union member`)
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
