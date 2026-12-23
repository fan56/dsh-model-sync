import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildModelSyncPanelBlocks,
  buildModelSyncStatusSpec,
  formatModelSyncUiFallback,
  mountUiSurface,
  resolveUiSurface,
} from '../lib/ui-surface.js'
import { apply } from '../lib/index.js'

function createFakeUiSurfaceHost({ scoped = true } = {}) {
  const events = {
    scopedPluginIds: [],
    statuses: [],
    panels: [],
    panelUpdates: [],
    openedPanels: [],
    toasts: [],
    statusDisposes: 0,
    panelDisposes: 0,
  }

  const surface = {
    registerStatus(def) {
      events.statuses.push(def)
      return {
        dispose() {
          events.statusDisposes += 1
        },
      }
    },
    registerPanel(def) {
      events.panels.push(def)
      return {
        dispose() {
          events.panelDisposes += 1
        },
      }
    },
    updatePanel(panelId, patch) {
      events.panelUpdates.push({ panelId, patch })
    },
    openPanel(panelId, params) {
      events.openedPanels.push({ panelId, params })
    },
    toast(message, tone) {
      events.toasts.push({ message, tone })
    },
  }

  const rootSurface = scoped
    ? {
        ...surface,
        forPlugin(pluginId) {
          events.scopedPluginIds.push(pluginId)
          return surface
        },
      }
    : surface

  return { events, rootSurface }
}

function makeSnapshot(overrides = {}) {
  return {
    writeMode: 'settings',
    intervalMinutes: 240,
    profileKey: 'default',
    storePath: '/tmp/models-store.json',
    lastSyncAt: Date.UTC(2026, 11, 23, 5, 0, 0),
    lastSyncStatus: 'ok',
    lastSyncSummary: '4 route(s) checked',
    providers: [
      {
        id: 'opencode-go',
        track: 'official',
        status: 'ok',
        detail: 'up to date',
        modelCount: 12,
        migrated: true,
        intervalMinutes: 60,
      },
      {
        id: 'zai-coding-cn',
        track: 'official',
        status: 'updated',
        detail: 'wrote 8 models',
        modelCount: 8,
        migrated: true,
        intervalMinutes: 60,
      },
      {
        id: 'minimax-cn',
        track: 'pi.dev',
        status: 'skipped',
        detail: 'credential not configured',
      },
    ],
    ...overrides,
  }
}

test('resolveUiSurface returns undefined when absent or throwing, and scopes via forPlugin', () => {
  assert.equal(resolveUiSurface(null), undefined)
  assert.equal(resolveUiSurface({}), undefined)
  assert.equal(
    resolveUiSurface({
      get() {
        throw new Error('service not injected')
      },
    }),
    undefined,
  )

  const { events, rootSurface } = createFakeUiSurfaceHost({ scoped: true })
  const viaGet = resolveUiSurface({ get: (name) => (name === 'uiSurface' ? rootSurface : undefined) })
  assert.ok(viaGet)
  assert.deepEqual(events.scopedPluginIds, ['@aiwayds/dsh-model-sync'])

  const viaProp = resolveUiSurface({ uiSurface: rootSurface })
  assert.ok(viaProp)
  assert.equal(events.scopedPluginIds.length, 2)
})

test('mountUiSurface returns safe no-op handle when ctx.uiSurface is absent', () => {
  const mounted = mountUiSurface({
    ctx: { get: () => undefined },
    getSnapshot: () => makeSnapshot(),
  })
  assert.equal(mounted.active, false)
  assert.doesNotThrow(() => mounted.refresh())
  assert.doesNotThrow(() => mounted.openPanel())
  assert.doesNotThrow(() => mounted.dispose())
})

test('buildModelSyncStatusSpec and buildModelSyncPanelBlocks render expected declarative specs', () => {
  const okSnap = makeSnapshot()
  const status = buildModelSyncStatusSpec(okSnap)
  assert.equal(status.id, 'sync')
  assert.equal(status.text, 'sync 2/3 ok')
  assert.equal(status.tone, 'success')
  assert.equal(status.align, 'right')

  const errStatus = buildModelSyncStatusSpec(makeSnapshot({ lastSyncStatus: 'error' }))
  assert.equal(errStatus.tone, 'danger')
  assert.match(errStatus.text, /err/)

  const pausedStatus = buildModelSyncStatusSpec(
    makeSnapshot({
      providers: [
        {
          id: 'opencode-go',
          track: 'official',
          status: 'paused',
          detail: '401 Unauthorized',
          pausedForAuth: true,
        },
      ],
    }),
  )
  assert.equal(pausedStatus.tone, 'warning')
  assert.match(pausedStatus.text, /paused/)

  const blocks = buildModelSyncPanelBlocks(okSnap)
  assert.equal(blocks[0].type, 'badges')
  assert.equal(blocks[1].type, 'kv')
  assert.ok(blocks[1].rows.some((r) => r.key === 'Store' && r.value === '/tmp/models-store.json'))
  assert.ok(blocks[1].rows.some((r) => r.key === 'Auto Interval' && r.value === '240m'))
  assert.equal(blocks[2].type, 'table')
  assert.deepEqual(blocks[2].columns, ['Provider', 'Track', 'Status', 'Models', 'Schedule', 'Detail'])
  assert.equal(blocks[2].rows.length, 3)
  assert.equal(blocks[2].rows[0][0], 'opencode-go')
  assert.equal(blocks[2].rows[0][3], '12')
})

test('mountUiSurface registers status + panel, dispatches refresh action, opens panel, and disposes cleanly', async () => {
  const { events, rootSurface } = createFakeUiSurfaceHost({ scoped: true })
  let refreshCalls = 0
  let snapshot = makeSnapshot({ lastSyncStatus: 'idle', lastSyncAt: undefined })

  const mounted = mountUiSurface({
    ctx: { get: (name) => (name === 'uiSurface' ? rootSurface : undefined) },
    getSnapshot: () => snapshot,
    onRefresh: async () => {
      refreshCalls += 1
      snapshot = makeSnapshot({ lastSyncStatus: 'ok' })
    },
  })

  assert.equal(mounted.active, true)
  assert.equal(events.statuses.length, 1)
  assert.equal(events.statuses[0].id, 'sync')
  assert.equal(events.panels.length, 1)
  assert.equal(events.panels[0].id, 'overview')
  assert.equal(events.panels[0].title, 'Model Sync')
  assert.deepEqual(events.panels[0].actions, [{ id: 'refresh', label: 'Refresh', tone: 'primary' }])

  const ignored = await events.panels[0].onAction('unknown')
  assert.deepEqual(ignored, { ignored: 'unknown' })

  const res = await events.panels[0].onAction('refresh')
  assert.deepEqual(res, { refreshed: true })
  assert.equal(refreshCalls, 1)
  assert.equal(events.statuses.at(-1).text, 'sync 2/3 ok')
  assert.ok(events.panelUpdates.length >= 2)

  mounted.openPanel()
  assert.equal(events.openedPanels.length, 1)
  assert.equal(events.openedPanels[0].panelId, 'overview')

  mounted.dispose()
  mounted.dispose()
  const statusDisposesAfter = events.statusDisposes
  const panelDisposesAfter = events.panelDisposes
  assert.equal(panelDisposesAfter, 1)
  assert.ok(statusDisposesAfter >= 1)

  mounted.refresh()
  mounted.openPanel()
  assert.equal(events.openedPanels.length, 1, 'no-op after dispose')
})

test('mountUiSurface fails open if host register throws', () => {
  const broken = {
    registerStatus() {
      throw new Error('boom')
    },
    registerPanel() {
      return { dispose() {} }
    },
    updatePanel() {},
    openPanel() {},
    toast() {},
  }
  const mounted = mountUiSurface({
    ctx: { uiSurface: broken },
    getSnapshot: () => makeSnapshot(),
  })
  assert.equal(mounted.active, false)
})

test('formatModelSyncUiFallback produces readable summary when uiSurface is absent', () => {
  const text = formatModelSyncUiFallback(makeSnapshot())
  assert.match(text, /Model Sync \(settings, 2\/3 synced, status: ok\)/)
  assert.match(text, /opencode-go \[official\] ok \(12 models\)/)
  assert.match(text, /minimax-cn \[pi\.dev\] skipped/)
})

test('apply() mounts uiSurface, handles /model-sync ui open & fallback, and disposes on unload', async () => {
  const makeCtx = (extraServices = {}) => {
    const definitions = []
    const disposers = []
    const services = {
      settings: { describe: () => [], mutate: async () => {} },
      llm: { listProviders: () => [], listModels: async () => [] },
      piAiCatalog: { refresh: async () => new Map() },
      ...extraServices,
    }
    const ctx = {
      settings: services.settings,
      get: (name) => services[name],
      logger: { info() {}, warn() {}, debug() {} },
      on: () => () => {},
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
        return d
      },
      provide() {},
      inject(names, cb) {
        for (const n of names) if (services[n] === undefined && ctx[n] === undefined) return
        cb(Object.create(ctx))
      },
      commands: {
        register(def) {
          definitions.push(def)
          return () => {}
        },
      },
    }
    return { ctx, definitions, disposers }
  }

  const config = Object.fromEntries(
    Object.entries({
      writeMode: 'overlay',
      intervalMinutes: 0,
      startupDelaySeconds: 0,
      refreshTimeoutMs: 120000,
      managedRoutes: [],
      keepBuiltinOnly: true,
      dropUnserviceable: true,
      syncNotify: false,
      forceMaxReasoningEffort: false,
      providerNativeFetch: true,
      keepDeprecatedBuiltin: false,
    }).map(([k, v]) => [k, { get: () => v }]),
  )

  // Case 1: uiSurface present -> /model-sync ui opens panel
  const host = createFakeUiSurfaceHost({ scoped: true })
  const withUi = makeCtx({ uiSurface: host.rootSurface })
  await apply(withUi.ctx, config)
  const cmdWithUi = withUi.definitions.find((d) => d.name === 'model-sync')
  assert.ok(cmdWithUi)
  assert.ok(cmdWithUi.input.hint.includes('ui'))
  const openRes = await cmdWithUi.handler({
    commandId: 'c1',
    agent: { id: 'a1' },
    rawInput: 'ui',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(openRes.kind, 'success')
  assert.match(openRes.text, /Opened Model Sync panel/i)
  assert.equal(host.events.openedPanels.length, 1)
  assert.equal(host.events.openedPanels[0].panelId, 'overview')
  for (const d of withUi.disposers) d()
  assert.equal(host.events.panelDisposes, 1)

  // Case 2: uiSurface absent -> /model-sync ui returns text fallback
  const headless = makeCtx()
  await apply(headless.ctx, config)
  const cmdHeadless = headless.definitions.find((d) => d.name === 'model-sync')
  const fallbackRes = await cmdHeadless.handler({
    commandId: 'c2',
    agent: { id: 'a1' },
    rawInput: 'ui',
    attachments: [],
    signal: new AbortController().signal,
  })
  assert.equal(fallbackRes.kind, 'success')
  assert.match(fallbackRes.text, /Model Sync \(overlay,/)
  for (const d of headless.disposers) d()
})
