// Route topology constants (0.12.0 single-route catalog-reuse shape).

import assert from 'node:assert/strict'
import {
  GO_ROUTE_SLOTS,
  GO_SLOT_ROUTES,
} from '../lib/opencode-go-grouping.js'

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

check('GO_ROUTE_SLOTS lists the four topology slots', () => {
  assert.deepEqual(GO_ROUTE_SLOTS, ['chat', 'msg', 'resp', 'google'])
})

check('GO_SLOT_ROUTES defaults: chat is the single managed route', () => {
  assert.equal(GO_SLOT_ROUTES.chat, 'opencode-go')
})

check('GO_SLOT_ROUTES defaults: msg/resp/google are the legacy cleanup targets', () => {
  assert.equal(GO_SLOT_ROUTES.msg, 'opencode-go-msg')
  assert.equal(GO_SLOT_ROUTES.resp, 'opencode-go-resp')
  assert.equal(GO_SLOT_ROUTES.google, 'opencode-go-google')
})

check('the grouping module exports no protocol-classification API anymore', () => {
  // The 0.12.0 module is route-topology only: protocol grouping (and its
  // fail-closed unknown-protocol behavior) is gone with the four-route shape.
  assert.equal('groupGoModelsByProtocol' in GO_SLOT_ROUTES, false)
})

if (failed > 0) {
  console.error(`\n${failed} test(s) failed, ${passed} passed`)
  process.exit(1)
}
console.log(`\nAll ${passed} assertions passed.`)
