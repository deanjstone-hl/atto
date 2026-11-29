import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { COALESCE_MS, MAX_ATTEMPTS } from './trigger.ts'
import {
  createPushQueue,
  createReloginWatcher,
  describeStatus,
  lockPath,
  nextCharge,
  parseSignal,
  parseStatus,
  seedFromState,
  superviseListener,
  type PushDeps,
  type ListenerStatus,
} from './push.ts'

// The push listener's supervisor (atto/8): turns the listener's "charging" lines into
// charge_start and charge_stop, and runs the collector once for each, no sooner than two
// minutes after the last run (the same coalescing as the CarPlay pick-up).

const NOW = new Date('2026-11-24T10:00:00.000Z')
const minutesBefore = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)

describe('nextCharge', () => {
  it('takes the first state it sees as the baseline, not as an event', () => {
    expect(nextCharge(null, true)).toEqual({ charging: true, event: null })
    expect(nextCharge(null, false)).toEqual({ charging: false, event: null })
  })

  it('is charge_start when charging begins and charge_stop when it ends', () => {
    expect(nextCharge(false, true)).toEqual({ charging: true, event: 'charge_start' })
    expect(nextCharge(true, false)).toEqual({ charging: false, event: 'charge_stop' })
  })

  it('is no event while the state is unchanged', () => {
    expect(nextCharge(true, true).event).toBeNull()
    expect(nextCharge(false, false).event).toBeNull()
  })
})

describe('parseSignal', () => {
  it.each([
    ['{"charging": true}', true],
    ['{"charging": false}', false],
  ])('reads %s', (line, expected) => {
    expect(parseSignal(line)).toBe(expected)
  })

  it.each(['', 'listening', '{"charging": "yes"}', '{"soc": 50}', '[true]', '{'])('ignores %j', (line) => {
    expect(parseSignal(line)).toBeNull()
  })
})

function setup(lastRun: Date | null = null, overrides: Partial<PushDeps> = {}) {
  const calls: string[] = []
  const deps: PushDeps = {
    run: async (event) => {
      calls.push(`run ${event}`)
    },
    loadLastRun: async () => lastRun,
    now: () => NOW,
    log: (message) => calls.push(`log ${message}`),
    ...overrides,
  }
  return { queue: createPushQueue(deps), calls }
}

const runs = (calls: string[]) => calls.filter((call) => call.startsWith('run '))

describe('the push queue', () => {
  // atto/20: the listener started at 08:03, mid-charge. The first push it heard was the charge
  // stop, which only set the baseline, so no charge_stop fired. The baseline now comes from the
  // collector's state (an open session means charging), not from the first push.
  it('fires charge_stop for a first push of "not charging" when it was seeded as charging', async () => {
    const { queue, calls } = setup()
    queue.seed(true)
    expect(queue.signal(false)).toBe('charge_stop')
    await queue.drain()
    expect(runs(calls)).toEqual(['run charge_stop'])
    expect(calls).toContain('log baseline charging=true')
  })

  it('fires charge_start for a first push of "charging" when it was seeded as not charging', () => {
    const { queue } = setup()
    queue.seed(false)
    expect(queue.signal(true)).toBe('charge_start')
  })

  it('lets the first push set the baseline when it was never seeded', () => {
    const { queue } = setup()
    expect(queue.signal(false)).toBeNull()
  })

  it('does not let a seed replace a state a push already set', () => {
    const { queue } = setup()
    queue.signal(false)
    queue.seed(true)
    expect(queue.signal(true)).toBe('charge_start')
  })

  it('logs a heartbeat with the age of the last push, and says when none has come', () => {
    let now = NOW
    const { queue, calls } = setup(null, { now: () => now })
    queue.heartbeat()
    expect(calls).toContain('log listening, no push yet; no status from the listener yet')
    queue.signal(false)
    now = new Date(NOW.getTime() + 12 * 60_000)
    queue.heartbeat()
    expect(calls).toContain('log listening, last push 12 min ago; no status from the listener yet')
  })

  // atto/40: "no push yet" could not tell a live subscription from a dead one. The listener
  // reports its connection, and the heartbeat says so.
  it('adds the listener\'s subscription status to the heartbeat, and how old that report is', () => {
    let now = NOW
    const { queue, calls } = setup(null, { now: () => now })
    queue.status({ connected: true, connects: 2, events: 7, ours: 3, login_age_s: 240 })
    now = new Date(NOW.getTime() + 5 * 60_000)
    queue.heartbeat()
    expect(calls).toContain(
      'log listening, no push yet; subscription connected, 2 connects, 7 pushes seen (3 for the car), signed in 4 min ago (report 5 min old)',
    )
  })

  it('warns in the heartbeat when the listener has not reported for over fifteen minutes', () => {
    let now = NOW
    const { queue, calls } = setup(null, { now: () => now })
    queue.status({ connected: true, connects: 1, events: 0, ours: 0, login_age_s: 60 })
    now = new Date(NOW.getTime() + 20 * 60_000)
    queue.heartbeat()
    expect(calls.find((call) => call.includes('report 20 min old'))).toContain('STALE')
  })

  it('runs nothing for the baseline and nothing while the state holds', async () => {
    const { queue, calls } = setup()
    queue.signal(false)
    queue.signal(false)
    expect(await queue.drain()).toBeNull()
    expect(runs(calls)).toEqual([])
  })

  it('runs the collector once for a charge start', async () => {
    const { queue, calls } = setup()
    queue.signal(false)
    queue.signal(true)
    queue.signal(true)
    expect(await queue.drain()).toBeNull()
    expect(runs(calls)).toEqual(['run charge_start'])
    expect(queue.pending()).toEqual([])
  })

  it('runs when the last run ended exactly two minutes ago, not a second sooner', async () => {
    const early = setup(new Date(NOW.getTime() - COALESCE_MS + 1_000))
    early.queue.signal(false)
    early.queue.signal(true)
    expect(await early.queue.drain()).toBe(1_000)
    expect(runs(early.calls)).toEqual([])
    expect(early.queue.pending()).toEqual(['charge_start'])

    const due = setup(new Date(NOW.getTime() - COALESCE_MS))
    due.queue.signal(false)
    due.queue.signal(true)
    await due.queue.drain()
    expect(runs(due.calls)).toEqual(['run charge_start'])
  })

  it('runs a start and a stop that arrive together as two runs, oldest first, one per drain', async () => {
    const { queue, calls } = setup(minutesBefore(10))
    queue.signal(false)
    queue.signal(true)
    queue.signal(false)
    expect(await queue.drain()).toBe(COALESCE_MS)
    expect(runs(calls)).toEqual(['run charge_start'])
    expect(await queue.drain()).toBeNull()
    expect(runs(calls)).toEqual(['run charge_start', 'run charge_stop'])
  })

  it('keeps the event and retries after two minutes when a run fails', async () => {
    let fail = true
    const { queue, calls } = setup(null, {
      run: async (event) => {
        calls.push(`run ${event}`)
        if (fail) throw new Error('the reader timed out')
      },
    })
    queue.signal(false)
    queue.signal(true)
    expect(await queue.drain()).toBe(COALESCE_MS)
    expect(queue.pending()).toEqual(['charge_start'])
    expect(calls.join('\n')).toContain('the reader timed out')
    fail = false
    expect(await queue.drain()).toBeNull()
    expect(queue.pending()).toEqual([])
  })

  it(`gives up on an event after ${MAX_ATTEMPTS} failed runs and goes on to the next`, async () => {
    const { queue, calls } = setup(null, {
      run: async (event) => {
        calls.push(`run ${event}`)
        if (event === 'charge_start') throw new Error('broken login')
      },
    })
    queue.signal(false)
    queue.signal(true)
    queue.signal(false)
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) await queue.drain()
    expect(runs(calls)).toEqual(Array(MAX_ATTEMPTS).fill('run charge_start'))
    expect(queue.pending()).toEqual(['charge_stop'])
    expect(calls.join('\n')).toContain(`giving up on charge_start after ${MAX_ATTEMPTS} failed runs`)
    await queue.drain()
    expect(runs(calls).at(-1)).toBe('run charge_stop')
  })
})

describe('seedFromState', () => {
  it('is charging when the collector has a session open, and not when it has none', () => {
    expect(seedFromState({ lastAt: null, open: null })).toBe(false)
    expect(
      seedFromState({
        lastAt: '2026-11-24T09:00:00.000Z',
        open: { startedAt: '2026-11-24T07:00:00.000Z', startSoc: 40, lastAt: '2026-11-24T09:00:00.000Z', lastSoc: 60, odometerKm: 1 },
      }),
    ).toBe(true)
  })
})

// A requested stop (systemctl stop, a restart, the unit's RuntimeMaxSec) sends SIGTERM and is not a
// failure: exiting 1 left the unit `failed`, which nothing restarts. A listener that ends by itself
// still exits 1 so Restart=always brings it back (atto/26).
describe('superviseListener', () => {
  const setup = () => {
    const listener = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) })
    const signals = new EventEmitter()
    const exit = vi.fn()
    const errors: string[] = []
    superviseListener({ listener, signals, exit, logError: (message) => errors.push(message) })
    return { listener, signals, exit, errors }
  }

  it.each(['SIGTERM', 'SIGINT'])('forwards %s to the listener and exits 0 when it then closes', (name) => {
    const { listener, signals, exit, errors } = setup()
    signals.emit(name)
    expect(listener.kill).toHaveBeenCalledOnce()
    listener.emit('close', null, 'SIGTERM')
    expect(exit).toHaveBeenCalledExactlyOnceWith(0)
    expect(errors.join('\n')).toMatch(/stop was requested/)
  })

  it('exits 1 when the listener ends by itself, so the supervisor restarts the unit', () => {
    const { listener, exit, errors } = setup()
    listener.emit('close', 1, null)
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
    expect(errors.join('\n')).toMatch(/exit code 1/)
  })

  it('exits 1 when the listener is killed by a signal this process never received', () => {
    const { listener, exit } = setup()
    listener.emit('close', null, 'SIGKILL')
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  })

  it('a stop request that arrives after the listener already ended does not change the exit code', () => {
    const { listener, signals, exit } = setup()
    listener.emit('close', 0, null)
    signals.emit('SIGTERM')
    expect(exit).toHaveBeenCalledExactlyOnceWith(1)
  })
})

describe('parseStatus (atto/40)', () => {
  it('reads the listener\'s mqtt status line', () => {
    const line = '{"mqtt": {"connected": true, "connects": 1, "events": 4, "ours": 2, "login_age_s": 30}}'
    expect(parseStatus(line)).toEqual({ connected: true, connects: 1, events: 4, ours: 2, login_age_s: 30 })
  })

  it('accepts an unknown connection state (null)', () => {
    expect(parseStatus('{"mqtt": {"connected": null, "connects": 0, "events": 0, "ours": 0, "login_age_s": 0}}')?.connected).toBeNull()
  })

  it.each(['', '{"charging": true}', '{"mqtt": 3}', '{"mqtt": {"connected": "yes"}}', '{'])('ignores %j', (line) => {
    expect(parseStatus(line)).toBeNull()
  })

  it('does not take a status line for a charge signal', () => {
    expect(parseSignal('{"mqtt": {"connected": true, "connects": 1, "events": 0, "ours": 0, "login_age_s": 1}}')).toBeNull()
  })
})

describe('describeStatus', () => {
  it('says a dropped connection plainly', () => {
    const status: ListenerStatus = { connected: false, connects: 3, events: 0, ours: 0, login_age_s: 7200 }
    expect(describeStatus(status)).toBe('subscription NOT connected, 3 connects, 0 pushes seen (0 for the car), signed in 120 min ago')
  })

  it('says when the connection state cannot be read', () => {
    const status: ListenerStatus = { connected: null, connects: 1, events: 1, ours: 1, login_age_s: 59 }
    expect(describeStatus(status)).toMatch(/^subscription connection unknown, 1 connects/)
  })
})

// atto/40: BYD allows one session per account, so each reader login (the 30-minute timer, a CarPlay
// pick-up, a charge run) ends the listener's session; both 29 Nov pushes came within two minutes of
// a reader login and neither was heard. The listener signs in again after every run.
describe('the relogin watcher', () => {
  const at = (minute: number) => new Date(NOW.getTime() + minute * 60_000)

  function watcher(initial: Date | null) {
    let lastRun = initial
    const relogins: number[] = []
    const w = createReloginWatcher({ loadLastRun: async () => lastRun, relogin: () => relogins.push(relogins.length) })
    return { tick: () => w.tick(), setLastRun: (value: Date | null) => (lastRun = value), relogins }
  }

  it('takes the first time it sees as the baseline and does not sign in again for it', async () => {
    const { tick, relogins } = watcher(at(0))
    await tick()
    expect(relogins).toHaveLength(0)
  })

  it('signs in again once when a run ends, and not again while nothing new has run', async () => {
    const { tick, setLastRun, relogins } = watcher(at(0))
    await tick()
    setLastRun(at(30))
    await tick()
    await tick()
    expect(relogins).toHaveLength(1)
  })

  it('signs in again for each run, whichever trigger started it', async () => {
    const { tick, setLastRun, relogins } = watcher(at(0))
    await tick()
    for (const minute of [30, 34, 37, 44]) {
      setLastRun(at(minute))
      await tick()
    }
    expect(relogins).toHaveLength(4)
  })

  it('treats a first run after none as a run', async () => {
    const { tick, setLastRun, relogins } = watcher(null)
    await tick()
    setLastRun(at(1))
    await tick()
    expect(relogins).toHaveLength(1)
  })

  it('survives a failed read of the last-run file and tries again next tick', async () => {
    let fail = true
    const relogins: number[] = []
    const w = createReloginWatcher({
      loadLastRun: async () => {
        if (fail) throw new Error('disk')
        return at(5)
      },
      relogin: () => relogins.push(1),
    })
    await expect(w.tick()).resolves.toBeUndefined()
    fail = false
    await w.tick()
    expect(relogins).toHaveLength(0)
  })
})

describe('lockPath', () => {
  it('is the lock both timers and the collector run hold', () => {
    expect(lockPath({ XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/atto1-collector.lock')
  })
})
