/**
 * Per-adapter timer & single-flight scheduler for Official Sync.
 *
 * Behavior:
 * - Arms automatically once a profile has migrated (`isMigrated() === true`)
 *   and `intervalMinutes > 0` (default 60; 0 = manual-only).
 * - Shares a single-flight lock between timer rounds and manual triggers.
 * - Pauses automatic retries on `auth` / `entitlement` errors until
 *   credentials update or the user runs a manual sync.
 * - Uses capped exponential backoff (1m → 30m) on transient transport/parse
 *   errors.
 *
 * @module dsh-model-sync/official-scheduler
 */

import type { OfficialSyncRoundResult } from './official-sync.ts'

export type OfficialTrigger = 'startup' | 'interval' | 'backoff' | 'manual'

export type OfficialTimerHandle = unknown

export interface OfficialSchedulerTimers {
  setTimeout(fn: () => void, ms: number): OfficialTimerHandle
  clearTimeout(handle: OfficialTimerHandle): void
}

export interface OfficialSchedulerRandom {
  next(): number
}

export interface OfficialSchedulerDeps {
  adapterId: string
  timers?: OfficialSchedulerTimers
  random?: OfficialSchedulerRandom
  getIntervalMinutes: () => number
  getStartupDelaySeconds: () => number
  isMigrated: () => Promise<boolean> | boolean
  runRound: (request: { trigger: OfficialTrigger; signal: AbortSignal }) => Promise<OfficialSyncRoundResult>
  onReport: (trigger: OfficialTrigger, result: OfficialSyncRoundResult) => void
}

export interface OfficialScheduledResult extends OfficialSyncRoundResult {
  skipped: boolean
}

export const OFFICIAL_STARTUP_JITTER_MAX_MS = 5_000
export const OFFICIAL_TRANSIENT_BACKOFF_BASE_MS = 60_000
export const OFFICIAL_TRANSIENT_BACKOFF_CAP_MS = 30 * 60_000

const DEFAULT_TIMERS: OfficialSchedulerTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export function computeTransientBackoffMs(streak: number): number {
  const n = Math.max(1, Math.floor(streak))
  return Math.min(OFFICIAL_TRANSIENT_BACKOFF_CAP_MS, OFFICIAL_TRANSIENT_BACKOFF_BASE_MS * 2 ** (n - 1))
}

export function computeStartupDelayMs(delaySeconds: number, rand: number): number {
  const base = Number.isFinite(delaySeconds) && delaySeconds > 0 ? delaySeconds * 1000 : 0
  const r = Math.min(1, Math.max(0, Number.isFinite(rand) ? rand : 0))
  return base + Math.floor(r * OFFICIAL_STARTUP_JITTER_MAX_MS)
}

export class OfficialSyncScheduler {
  private readonly deps: OfficialSchedulerDeps
  private readonly timers: OfficialSchedulerTimers
  private readonly random: OfficialSchedulerRandom
  private readonly abort = new AbortController()

  private handle: OfficialTimerHandle | undefined
  private started = false
  private disposed = false
  private inFlight = false
  private pausedForAuth = false
  private transientStreak = 0

  constructor(deps: OfficialSchedulerDeps) {
    this.deps = deps
    this.timers = deps.timers ?? DEFAULT_TIMERS
    this.random = deps.random ?? { next: () => Math.random() }
  }

  get isInFlight(): boolean {
    return this.inFlight
  }

  get isPausedForAuth(): boolean {
    return this.pausedForAuth
  }

  get failureStreak(): number {
    return this.transientStreak
  }

  async start(): Promise<void> {
    if (this.started || this.disposed) return
    this.started = true
    const migrated = await this.safeIsMigrated()
    const interval = this.normalizedIntervalMinutes()
    if (!migrated || interval <= 0) return
    const delay = computeStartupDelayMs(this.deps.getStartupDelaySeconds(), this.random.next())
    this.arm(delay, 'startup')
  }

  async rearm(): Promise<void> {
    if (this.disposed) return
    this.started = true
    this.cancel()
    if (this.inFlight) return
    await this.scheduleNext()
  }

  async resetPause(): Promise<void> {
    this.pausedForAuth = false
    this.transientStreak = 0
    if (this.disposed || !this.started || this.inFlight) return
    await this.scheduleNext()
  }

  triggerManual(): Promise<OfficialScheduledResult> {
    return this.fire('manual')
  }

  dispose(): void {
    this.disposed = true
    this.abort.abort()
    this.cancel()
  }

  private async safeIsMigrated(): Promise<boolean> {
    try {
      return await this.deps.isMigrated()
    } catch {
      return false
    }
  }

  private normalizedIntervalMinutes(): number {
    const raw = this.deps.getIntervalMinutes()
    if (!Number.isFinite(raw)) return 60
    return Math.max(0, Math.floor(raw))
  }

  private arm(delayMs: number, trigger: OfficialTrigger): void {
    this.cancel()
    this.handle = this.timers.setTimeout(() => this.fire(trigger), Math.max(0, delayMs))
  }

  private cancel(): void {
    if (this.handle !== undefined) {
      this.timers.clearTimeout(this.handle)
      this.handle = undefined
    }
  }

  private async scheduleNext(): Promise<void> {
    if (this.disposed || this.pausedForAuth) return
    const migrated = await this.safeIsMigrated()
    if (!migrated || this.disposed) return
    const intervalMinutes = this.normalizedIntervalMinutes()
    if (intervalMinutes <= 0) return
    if (this.transientStreak > 0) {
      this.arm(computeTransientBackoffMs(this.transientStreak), 'backoff')
    } else {
      this.arm(intervalMinutes * 60_000, 'interval')
    }
  }

  private async fire(trigger: OfficialTrigger): Promise<OfficialScheduledResult> {
    if (this.disposed) {
      return {
        ok: false,
        changed: false,
        skipped: true,
        reason: 'settings-unavailable',
        text: `${this.deps.adapterId}: scheduler disposed.`,
      }
    }
    if (this.inFlight) {
      return {
        ok: false,
        changed: false,
        skipped: true,
        reason: 'no-change',
        text: `${this.deps.adapterId}: sync already in flight; skipped duplicate ${trigger} trigger.`,
      }
    }

    this.cancel()
    this.inFlight = true
    if (trigger === 'manual') {
      this.pausedForAuth = false
      this.transientStreak = 0
    }

    let result: OfficialSyncRoundResult
    try {
      result = await this.deps.runRound({ trigger, signal: this.abort.signal })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      result = {
        ok: false,
        changed: false,
        reason: 'source-failed',
        failureKind: 'transport',
        text: `${this.deps.adapterId}: round error — ${msg}`,
      }
    } finally {
      this.inFlight = false
    }

    if (result.reason === 'not-migrated') {
      this.cancel()
    } else if (result.ok) {
      this.transientStreak = 0
      this.pausedForAuth = false
    } else if (result.failureKind === 'auth' || result.failureKind === 'entitlement') {
      this.pausedForAuth = true
    } else {
      this.transientStreak += 1
    }

    if (trigger === 'manual' || result.changed || !result.ok) {
      this.deps.onReport(trigger, result)
    }

    if (!this.disposed && result.reason !== 'not-migrated') {
      await this.scheduleNext()
    }

    return { ...result, skipped: false }
  }
}
