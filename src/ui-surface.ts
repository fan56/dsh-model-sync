/**
 * Optional Tier-A declarative UI integration for `ctx.uiSurface` (ADR-0015).
 *
 * Zero runtime dependencies: uses structural typing only so headless, web,
 * Feishu, and `dsh-tui-pi` hosts remain completely unaffected. When
 * `ctx.uiSurface` is absent, `mountUiSurface()` returns a safe no-op handle.
 *
 * @module @aiwayds/dsh-model-sync/ui-surface
 */

export type UiTone = 'base' | 'muted' | 'accent' | 'success' | 'warning' | 'danger' | 'code'

export interface UiDisposable {
  dispose(): void
}

export interface UiActionSpec {
  readonly id: string
  readonly label: string
  readonly tone?: 'primary' | 'ghost' | 'danger'
}

export interface UiStatusSpec {
  readonly id: string
  readonly text: string
  readonly tone?: UiTone
  readonly priority?: number
  readonly align?: 'left' | 'right'
}

export type UiBlockSpec =
  | { readonly type: 'text'; readonly text: string; readonly tone?: UiTone; readonly bold?: boolean }
  | { readonly type: 'badges'; readonly items: readonly { readonly label: string; readonly tone?: UiTone }[] }
  | { readonly type: 'kv'; readonly rows: readonly { readonly key: string; readonly value: string; readonly tone?: UiTone }[] }
  | { readonly type: 'progress'; readonly label?: string; readonly done: number; readonly total: number; readonly detail?: string }
  | { readonly type: 'table'; readonly columns: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly type: 'tabs'; readonly activeId?: string; readonly tabs: readonly { readonly id: string; readonly title: string; readonly body: readonly UiBlockSpec[] }[] }

export interface UiPanelRegistration {
  readonly id: string
  readonly title: string
  readonly size?: 'medium' | 'large' | 'xlarge' | 'full'
  readonly blocks?: readonly UiBlockSpec[]
  readonly actions?: readonly UiActionSpec[]
  onAction?(actionId: string, payload?: unknown, sessionId?: string): unknown | Promise<unknown>
}

export interface UiSurfaceLike {
  forPlugin?(pluginId: string): UiSurfaceLike
  registerStatus(def: UiStatusSpec): UiDisposable
  registerPanel(def: UiPanelRegistration): UiDisposable
  openPanel(panelId: string, params?: Record<string, unknown>): void
  updatePanel(panelId: string, patch: { title?: string; blocks?: readonly UiBlockSpec[]; actions?: readonly UiActionSpec[] }): void
  toast(message: string, tone?: UiTone): void
}

export type ModelSyncProviderTrack = 'official' | 'pi.dev'
export type ModelSyncProviderStatus = 'ok' | 'updated' | 'skipped' | 'paused' | 'error' | 'pending'
export type ModelSyncRunStatus = 'idle' | 'running' | 'ok' | 'error'

export interface ModelSyncProviderRow {
  readonly id: string
  readonly track: ModelSyncProviderTrack
  readonly status: ModelSyncProviderStatus
  readonly detail: string
  readonly modelCount?: number
  readonly migrated?: boolean
  readonly intervalMinutes?: number
  readonly pausedForAuth?: boolean
  readonly failureStreak?: number
  readonly lastUpdatedAt?: number
}

export interface ModelSyncUiSnapshot {
  readonly writeMode: 'settings' | 'overlay'
  readonly intervalMinutes: number
  readonly profileKey?: string
  readonly storePath: string
  readonly lastSyncAt?: number
  readonly lastSyncStatus: ModelSyncRunStatus
  readonly lastSyncSummary?: string
  readonly providers: readonly ModelSyncProviderRow[]
}

export interface MountedUiSurface {
  readonly active: boolean
  refresh(): void
  openPanel(): void
  dispose(): void
}

const PLUGIN_ID = '@aiwayds/dsh-model-sync'
const PANEL_ID = 'overview'
const PANEL_TITLE = 'Model Sync'
const STATUS_ID = 'sync'

function countSynced(providers: readonly ModelSyncProviderRow[]): number {
  return providers.filter((row) => row.status === 'ok' || row.status === 'updated').length
}

function runStatusTone(status: ModelSyncRunStatus): UiTone {
  if (status === 'ok') return 'success'
  if (status === 'running') return 'accent'
  if (status === 'error') return 'danger'
  return 'muted'
}

function formatTimestamp(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return 'never'
  try {
    return new Date(ms).toISOString().replace('T', ' ').slice(0, 19) + 'Z'
  } catch {
    return 'unknown'
  }
}

function formatSchedule(row: ModelSyncProviderRow): string {
  if (row.pausedForAuth) return 'paused (auth)'
  if (row.failureStreak !== undefined && row.failureStreak > 0) return `backoff (${row.failureStreak})`
  if (row.intervalMinutes === undefined) return '—'
  if (row.intervalMinutes <= 0) return 'manual'
  return `${row.intervalMinutes}m`
}

function formatProviderStatus(row: ModelSyncProviderRow): string {
  if (row.track === 'official' && row.migrated === false && row.status === 'pending') {
    return 'not migrated'
  }
  return row.status
}

/** Probe for an optional `ctx.uiSurface` service without declaring a hard inject. */
export function resolveUiSurface(ctx: unknown): UiSurfaceLike | undefined {
  if (ctx === null || typeof ctx !== 'object') return undefined
  const host = ctx as { get?(name: string): unknown; uiSurface?: unknown }
  let candidate: unknown
  try {
    candidate = host.get?.('uiSurface')
  } catch {
    candidate = undefined
  }
  if (candidate === undefined) {
    try {
      candidate = host.uiSurface
    } catch {
      candidate = undefined
    }
  }
  if (candidate === null || typeof candidate !== 'object') return undefined
  const svc = candidate as Partial<UiSurfaceLike>
  if (
    typeof svc.registerStatus !== 'function' ||
    typeof svc.registerPanel !== 'function' ||
    typeof svc.openPanel !== 'function' ||
    typeof svc.updatePanel !== 'function'
  ) {
    return undefined
  }
  if (typeof svc.forPlugin === 'function') {
    try {
      const scoped = svc.forPlugin(PLUGIN_ID)
      if (scoped && typeof scoped === 'object') return scoped
    } catch {
      // Fall back to the unscoped handle if plugin scoping fails.
    }
  }
  return svc as UiSurfaceLike
}

/** Build the compact right-aligned status pill for model sync state. */
export function buildModelSyncStatusSpec(snapshot: ModelSyncUiSnapshot): UiStatusSpec {
  const total = snapshot.providers.length
  const synced = countSynced(snapshot.providers)
  const hasError = snapshot.lastSyncStatus === 'error' || snapshot.providers.some((row) => row.status === 'error')
  const hasPaused = snapshot.providers.some((row) => row.status === 'paused' || row.pausedForAuth)

  let text: string
  let tone: UiTone

  if (snapshot.lastSyncStatus === 'running') {
    text = total > 0 ? `sync ${synced}/${total} …` : 'sync …'
    tone = 'accent'
  } else if (hasError) {
    text = total > 0 ? `sync ${synced}/${total} err` : 'sync err'
    tone = 'danger'
  } else if (hasPaused) {
    text = `sync ${synced}/${total} paused`
    tone = 'warning'
  } else if (total === 0) {
    text = 'sync idle'
    tone = 'muted'
  } else if (snapshot.lastSyncAt !== undefined) {
    text = `sync ${synced}/${total} ok`
    tone = synced > 0 ? 'success' : 'muted'
  } else {
    text = `sync ${synced}/${total}`
    tone = 'muted'
  }

  return {
    id: STATUS_ID,
    text,
    tone,
    priority: 4,
    align: 'right',
  }
}

/** Build declarative `UiBlock` content for the Model Sync overview panel. */
export function buildModelSyncPanelBlocks(snapshot: ModelSyncUiSnapshot): UiBlockSpec[] {
  const total = snapshot.providers.length
  const synced = countSynced(snapshot.providers)

  const blocks: UiBlockSpec[] = [
    {
      type: 'badges',
      items: [
        { label: `mode: ${snapshot.writeMode}`, tone: 'accent' },
        { label: `status: ${snapshot.lastSyncStatus}`, tone: runStatusTone(snapshot.lastSyncStatus) },
        { label: `${synced}/${total} synced`, tone: synced > 0 ? 'success' : 'muted' },
      ],
    },
    {
      type: 'kv',
      rows: [
        { key: 'Write Mode', value: snapshot.writeMode },
        { key: 'Auto Interval', value: snapshot.intervalMinutes > 0 ? `${snapshot.intervalMinutes}m` : 'manual' },
        { key: 'Profile', value: snapshot.profileKey ?? '(default)' },
        { key: 'Store', value: snapshot.storePath, tone: 'code' },
        { key: 'Last Sync', value: formatTimestamp(snapshot.lastSyncAt) },
        { key: 'Last Result', value: snapshot.lastSyncSummary ?? '—' },
      ],
    },
  ]

  if (snapshot.providers.length > 0) {
    blocks.push({
      type: 'table',
      columns: ['Provider', 'Track', 'Status', 'Models', 'Schedule', 'Detail'],
      rows: snapshot.providers.map((row) => [
        row.id,
        row.track,
        formatProviderStatus(row),
        row.modelCount !== undefined ? String(row.modelCount) : '—',
        formatSchedule(row),
        row.detail,
      ]),
    })
  } else {
    blocks.push({
      type: 'text',
      text: 'No providers synced yet. Run /model-sync or click Refresh.',
      tone: 'muted',
    })
  }

  return blocks
}

/** Plain-text fallback for `/model-sync ui` when `ctx.uiSurface` is unavailable. */
export function formatModelSyncUiFallback(snapshot: ModelSyncUiSnapshot): string {
  const total = snapshot.providers.length
  const synced = countSynced(snapshot.providers)
  const lines = [
    `Model Sync (${snapshot.writeMode}, ${synced}/${total} synced, status: ${snapshot.lastSyncStatus})`,
    `Schedule: ${snapshot.intervalMinutes > 0 ? `${snapshot.intervalMinutes}m` : 'manual'} · Profile: ${snapshot.profileKey ?? '(default)'}`,
    `Store: ${snapshot.storePath}`,
    `Last sync: ${formatTimestamp(snapshot.lastSyncAt)}${snapshot.lastSyncSummary ? ` — ${snapshot.lastSyncSummary}` : ''}`,
  ]
  if (snapshot.providers.length > 0) {
    lines.push('')
    for (const row of snapshot.providers) {
      const models = row.modelCount !== undefined ? ` (${row.modelCount} models)` : ''
      const sched = formatSchedule(row)
      lines.push(`- ${row.id} [${row.track}] ${formatProviderStatus(row)}${models} · ${sched} · ${row.detail}`)
    }
  }
  return lines.join('\n')
}

const NOOP_SURFACE: MountedUiSurface = Object.freeze({
  active: false,
  refresh() {},
  openPanel() {},
  dispose() {},
})

/**
 * Mount the status pill and overview panel when `ctx.uiSurface` exists.
 * Always fails open: any host UI error is swallowed so model sync never breaks.
 */
export function mountUiSurface(options: {
  ctx: unknown
  getSnapshot: () => ModelSyncUiSnapshot
  onRefresh?: () => unknown | Promise<unknown>
}): MountedUiSurface {
  const surface = resolveUiSurface(options.ctx)
  if (!surface) return NOOP_SURFACE

  let statusHandle: UiDisposable | undefined
  let panelHandle: UiDisposable | undefined
  let disposed = false

  const safeSnapshot = (): ModelSyncUiSnapshot => {
    try {
      return options.getSnapshot()
    } catch {
      return {
        writeMode: 'settings',
        intervalMinutes: 0,
        storePath: 'unavailable',
        lastSyncStatus: 'error',
        lastSyncSummary: 'failed to read sync state',
        providers: [],
      }
    }
  }

  const refresh = (): void => {
    if (disposed) return
    try {
      const snapshot = safeSnapshot()
      statusHandle?.dispose()
      statusHandle = surface.registerStatus(buildModelSyncStatusSpec(snapshot))
      surface.updatePanel(PANEL_ID, {
        blocks: buildModelSyncPanelBlocks(snapshot),
      })
    } catch {
      // UI refresh must never interfere with model syncing.
    }
  }

  try {
    const initial = safeSnapshot()
    statusHandle = surface.registerStatus(buildModelSyncStatusSpec(initial))
    panelHandle = surface.registerPanel({
      id: PANEL_ID,
      title: PANEL_TITLE,
      size: 'large',
      blocks: buildModelSyncPanelBlocks(initial),
      actions: [{ id: 'refresh', label: 'Refresh', tone: 'primary' }],
      onAction(actionId) {
        if (actionId === 'refresh') {
          refresh()
          if (typeof options.onRefresh === 'function') {
            try {
              const maybePromise = options.onRefresh()
              if (maybePromise && typeof (maybePromise as Promise<unknown>).then === 'function') {
                return (maybePromise as Promise<unknown>)
                  .catch(() => undefined)
                  .then(() => {
                    refresh()
                    return { refreshed: true }
                  })
              }
              refresh()
            } catch {
              refresh()
            }
          }
          return { refreshed: true }
        }
        return { ignored: actionId }
      },
    })
  } catch {
    statusHandle?.dispose()
    panelHandle?.dispose()
    return NOOP_SURFACE
  }

  return {
    active: true,
    refresh,
    openPanel() {
      if (disposed) return
      refresh()
      try {
        surface.openPanel(PANEL_ID)
      } catch {
        // Ignore host open errors.
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      statusHandle?.dispose()
      panelHandle?.dispose()
    },
  }
}
