import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OfficialSyncScheduler } from '../lib/official-scheduler.js'

function makeFakeTimers() {
  let nextId = 1
  const pending = new Map()
  return {
    pending,
    timers: {
      setTimeout(fn, ms) {
        const id = nextId++
        pending.set(id, { fn, ms })
        return id
      },
      clearTimeout(id) {
        pending.delete(id)
      },
    },
    async fireNext() {
      const first = pending.entries().next().value
      assert.ok(first, 'expected a pending timer')
      const [id, entry] = first
      pending.delete(id)
      await entry.fn()
      return entry.ms
    },
  }
}

test('scheduler stays dormant when not migrated or intervalMinutes=0, arms when migrated', async () => {
  const clock = makeFakeTimers()
  let migrated = false
  let interval = 60
  let rounds = 0
  const reports = []

  const scheduler = new OfficialSyncScheduler({
    adapterId: 'opencode-go',
    timers: clock.timers,
    random: { next: () => 0.5 },
    getIntervalMinutes: () => interval,
    getStartupDelaySeconds: () => 5,
    isMigrated: () => migrated,
    runRound: async () => {
      rounds += 1
      return { ok: true, changed: false, reason: 'no-change', text: 'up to date' }
    },
    onReport: (trigger, res) => reports.push({ trigger, res }),
  })

  await scheduler.start()
  assert.equal(clock.pending.size, 0, 'not migrated -> no timer')

  // Simulate migration completing -> rearm arms 60m interval
  migrated = true
  await scheduler.rearm()
  assert.equal(clock.pending.size, 1)
  const delay = [...clock.pending.values()][0].ms
  assert.equal(delay, 60 * 60_000)

  // Fire timer -> no-change auto round is quiet (onReport not called)
  await clock.fireNext()
  assert.equal(rounds, 1)
  assert.equal(reports.length, 0)

  // Interval set to 0 -> rearm cancels timer; manual still runs
  interval = 0
  await scheduler.rearm()
  assert.equal(clock.pending.size, 0)
  const manual = await scheduler.triggerManual()
  assert.equal(manual.ok, true)
  assert.equal(rounds, 2)
  assert.equal(clock.pending.size, 0)
  scheduler.dispose()
})

test('scheduler pauses on auth failure until resetPause or manual trigger, and uses exponential backoff on transport errors', async () => {
  const clock = makeFakeTimers()
  let nextResult = { ok: false, changed: false, reason: 'source-failed', failureKind: 'transport', text: '503' }
  const reports = []

  const scheduler = new OfficialSyncScheduler({
    adapterId: 'opencode-go',
    timers: clock.timers,
    random: { next: () => 0 },
    getIntervalMinutes: () => 60,
    getStartupDelaySeconds: () => 5,
    isMigrated: () => true,
    runRound: async () => nextResult,
    onReport: (trigger, res) => reports.push({ trigger, res }),
  })

  await scheduler.start()
  assert.equal([...clock.pending.values()][0].ms, 5_000)

  // Transport failure 1 -> 1m backoff
  await clock.fireNext()
  assert.equal(scheduler.failureStreak, 1)
  assert.equal(scheduler.isPausedForAuth, false)
  assert.equal([...clock.pending.values()][0].ms, 60_000)

  // Transport failure 2 -> 2m backoff
  await clock.fireNext()
  assert.equal(scheduler.failureStreak, 2)
  assert.equal([...clock.pending.values()][0].ms, 120_000)

  // Auth failure -> pauses auto timer
  nextResult = { ok: false, changed: false, reason: 'source-failed', failureKind: 'auth', text: '401' }
  await clock.fireNext()
  assert.equal(scheduler.isPausedForAuth, true)
  assert.equal(clock.pending.size, 0, 'no auto timer armed while paused for auth')

  // Credential update resets pause and resumes interval
  nextResult = { ok: true, changed: true, reason: 'wrote', text: 'updated' }
  await scheduler.resetPause()
  assert.equal(scheduler.isPausedForAuth, false)
  assert.equal(clock.pending.size, 1)
  assert.equal([...clock.pending.values()][0].ms, 60 * 60_000)
  await clock.fireNext()
  assert.ok(reports.some((r) => r.res.changed === true))
  scheduler.dispose()
})
