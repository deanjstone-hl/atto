import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { clearAccessKeyCache } from './access'
import { handle, type Env } from './index'
import {
  AUDIENCE,
  NOW_SECONDS,
  TEAM_DOMAIN,
  createSigningKey,
  requestWith,
  signToken,
  validClaims,
  type SigningKey,
} from './test-support/access-tokens'
import { d1Over, migratedDatabase } from './test-support/sqlite-d1'

const ownerSubject = 'subject-owner'
const ingestClientId = '0123456789abcdef0123456789abcdef.access'
const VIN = 'LC0CE4CB5S0123456'

let db: DatabaseSync
let key: SigningKey
let assets: Mock<(request: Request) => Promise<Response>>
let env: Env

const deps = () => ({ fetchKeys: async () => [key.publicJwk], now: () => NOW_SECONDS * 1000 })

// What Access signs for a service token: no `sub`, the client id in `common_name`.
const serviceClaims = (overrides: Record<string, unknown> = {}) =>
  validClaims({ sub: '', email: undefined, common_name: ingestClientId, type: 'app', ...overrides })

const reading = {
  observed_at: '2026-11-07T01:00:00Z',
  soc_pct: 53,
  displayed_range_km: 164,
  odometer_km: 3447,
}

const session = {
  started_at: '2026-11-07T02:00:00Z',
  ended_at: '2026-11-07T04:00:00Z',
  energy_kwh: 11.4,
  charger_type: 'ac_home',
  start_soc_pct: 20,
  end_soc_pct: 50,
  odometer_km: 3447,
}

const body = (overrides: Record<string, unknown> = {}) => ({
  vehicle: { vin: VIN, nickname: 'ATTO 1' },
  observation: reading,
  ...overrides,
})

// The charge in progress the collector sends beside a reading (atto/19).
const open = {
  started_at: '2026-11-07T00:30:00Z',
  observed_at: '2026-11-07T01:00:00Z',
  start_soc_pct: 40,
  soc_pct: 50,
  energy_kwh: 3,
}

type CallOptions = { claims?: Record<string, unknown>; token?: string | null; method?: string; raw?: string }

async function call(path: string, payload: unknown, options: CallOptions = {}) {
  const token =
    options.token !== undefined ? options.token : await signToken(key, options.claims ?? serviceClaims())
  const method = options.method ?? 'POST'
  const request = requestWith(token, `https://atto1.myargus.cc${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' || method === 'HEAD' ? undefined : (options.raw ?? JSON.stringify(payload)),
  })
  return handle(request, env, deps())
}

const ingest = (payload: unknown, options: CallOptions = {}) => call('/api/ingest/byd', payload, options)

type Row = Record<string, unknown>
const rows = (table: string): Row[] => db.prepare(`select * from ${table} order by created_at`).all() as Row[]

beforeEach(async () => {
  clearAccessKeyCache()
  key ??= await createSigningKey()
  db = migratedDatabase()
  assets = vi.fn<(request: Request) => Promise<Response>>(async () => new Response('<!doctype html>'))
  env = {
    DB: d1Over(db),
    ASSETS: { fetch: assets },
    ACCESS_TEAM_DOMAIN: TEAM_DOMAIN,
    ACCESS_AUD: AUDIENCE,
    INGEST_CLIENT_ID: ingestClientId,
    INGEST_OWNER_SUBJECT: ownerSubject,
  }
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  db.close()
  vi.restoreAllMocks()
})

describe('who may ingest', () => {
  it('lets the named service token write, as the owner', async () => {
    const response = await ingest(body())
    expect(response.status).toBe(201)
    expect(rows('vehicles')).toMatchObject([{ user_id: ownerSubject, vin: VIN, nickname: 'ATTO 1' }])
    expect(rows('range_observations')).toMatchObject([
      { user_id: ownerSubject, soc_pct: 53, displayed_range_km: 164, odometer_km: 3447, observed_at: '2026-11-07T01:00:00.000Z' },
    ])
  })

  it('refuses a service token with another client id', async () => {
    const response = await ingest(body(), { claims: serviceClaims({ common_name: 'someone-else.access' }) })
    expect(response.status).toBe(401)
    expect(rows('vehicles')).toEqual([])
  })

  it('refuses a service token that names no client', async () => {
    const response = await ingest(body(), { claims: serviceClaims({ common_name: undefined }) })
    expect(response.status).toBe(401)
  })

  it.each([
    ['no client id', { INGEST_CLIENT_ID: '' }],
    ['no owner subject', { INGEST_OWNER_SUBJECT: '' }],
    ['neither set', { INGEST_CLIENT_ID: undefined, INGEST_OWNER_SUBJECT: undefined }],
  ])('refuses every service token when ingest has %s configured', async (_label, settings) => {
    env = { ...env, ...settings }
    expect((await ingest(body())).status).toBe(401)
    expect(rows('vehicles')).toEqual([])
  })

  it('treats a token that has a subject as that person, whatever its common_name', async () => {
    const claims = validClaims({ sub: 'subject-stranger', common_name: ingestClientId })
    const response = await ingest(body(), { claims })
    expect(response.status).toBe(403)
    expect(rows('vehicles')).toEqual([])
  })

  it('refuses a signed-in owner on the ingest path: it is for the service token only', async () => {
    const response = await ingest(body(), { claims: validClaims({ sub: ownerSubject }) })
    expect(response.status).toBe(403)
    expect(rows('vehicles')).toEqual([])
  })

  it('refuses a request with no token', async () => {
    expect((await ingest(body(), { token: null })).status).toBe(401)
  })

  it('still refuses an expired service token', async () => {
    const response = await ingest(body(), { claims: serviceClaims({ exp: NOW_SECONDS - 3600 }) })
    expect(response.status).toBe(401)
  })
})

describe('what the service token may not do', () => {
  it.each([
    ['GET', '/api/me'],
    ['GET', '/api/dashboard'],
    ['GET', '/'],
    ['GET', '/assets/app.js'],
    ['GET', '/api/ingest/other'],
    ['POST', '/api/vehicles'],
    ['POST', '/api/charging-sessions'],
    ['POST', '/api/range-observations'],
    ['POST', '/api/vehicle-features'],
  ])('refuses %s %s', async (method, path) => {
    const response = await call(path, { nickname: 'x' }, { method })
    expect(response.status).toBe(403)
    expect(assets).not.toHaveBeenCalled()
    expect(rows('vehicles')).toEqual([])
  })

  it('answers only POST on the ingest path', async () => {
    const response = await ingest(null, { method: 'GET' })
    expect(response.status).toBe(405)
  })
})

describe('what ingest writes', () => {
  it('reuses the vehicle for the same VIN and adds a row per reading', async () => {
    await ingest(body())
    await ingest(body({ observation: { ...reading, observed_at: '2026-11-07T01:30:00Z', soc_pct: 52 } }))
    expect(rows('vehicles')).toHaveLength(1)
    expect(rows('range_observations').map((row) => row.soc_pct)).toEqual([53, 52])
  })

  it('reports the vehicle id and what it did with each part', async () => {
    const response = await ingest(body({ charging_session: session }))
    const result = (await response.json()) as Record<string, unknown>
    expect(result).toEqual({
      vehicle_id: rows('vehicles')[0].id,
      observation: 'created',
      charging_session: 'created',
      open_charging_session: 'none',
    })
  })

  it('does not add the same observation twice (a retry after a lost response)', async () => {
    await ingest(body())
    const response = await ingest(body())
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ observation: 'duplicate' })
    expect(rows('range_observations')).toHaveLength(1)
  })

  it('adds a charging session, once', async () => {
    await ingest({ vehicle: { vin: VIN, nickname: 'ATTO 1' }, charging_session: session })
    const again = await ingest({ vehicle: { vin: VIN, nickname: 'ATTO 1' }, charging_session: session })
    expect(await again.json()).toMatchObject({ charging_session: 'duplicate', observation: 'none' })
    expect(rows('charging_sessions')).toMatchObject([
      { user_id: ownerSubject, energy_kwh: 11.4, charger_type: 'ac_home', start_soc_pct: 20, end_soc_pct: 50 },
    ])
  })

  it('takes the battery capacity from the vehicle on first sight only', async () => {
    await ingest({ vehicle: { vin: VIN, nickname: 'ATTO 1', battery_capacity_kwh: 30 }, observation: reading })
    await ingest({
      vehicle: { vin: VIN, nickname: 'Renamed', battery_capacity_kwh: 99 },
      observation: { ...reading, observed_at: '2026-11-07T02:00:00Z' },
    })
    expect(rows('vehicles')).toMatchObject([{ nickname: 'ATTO 1', battery_capacity_kwh: 30 }])
  })

  it("never reuses another user's vehicle with the same VIN", async () => {
    db.prepare('insert into vehicles (user_id, nickname, vin) values (?, ?, ?)').run('subject-stranger', 'Theirs', VIN)
    await ingest(body())
    const owned = db.prepare('select user_id from vehicles where vin = ? order by created_at').all(VIN)
    expect(owned).toEqual([{ user_id: 'subject-stranger' }, { user_id: ownerSubject }])
    expect(rows('range_observations')).toMatchObject([{ user_id: ownerSubject }])
  })

  it('never updates or deletes: an existing row is left as it was', async () => {
    await ingest(body())
    const before = rows('vehicles')
    await ingest(body({ vehicle: { vin: VIN, nickname: 'Changed' } }))
    expect(rows('vehicles')).toEqual(before)
  })
})

describe('which vehicle a reading lands on (atto/5)', () => {
  const addVehicle = (userId: string, nickname: string, vin: string | null) =>
    (db.prepare('insert into vehicles (user_id, nickname, vin) values (?, ?, ?) returning id').get(userId, nickname, vin) as {
      id: string
    }).id

  it("attaches to the owner's only vehicle when it has no VIN and fills the VIN in, instead of making a second one", async () => {
    const handMade = addVehicle(ownerSubject, 'Toothless', null)
    const response = await ingest(body())
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ vehicle_id: handMade, observation: 'created' })
    expect(rows('vehicles')).toMatchObject([{ id: handMade, nickname: 'Toothless', vin: VIN }])
    expect(rows('range_observations')).toMatchObject([{ vehicle_id: handMade, soc_pct: 53 }])
  })

  it('never sets or overwrites the nickname of the vehicle it attaches to', async () => {
    addVehicle(ownerSubject, 'Toothless', null)
    await ingest(body({ vehicle: { vin: VIN, nickname: 'ATTO 1', battery_capacity_kwh: 30 } }))
    expect(rows('vehicles')).toMatchObject([{ nickname: 'Toothless', battery_capacity_kwh: null }])
  })

  it('keeps landing later readings on that vehicle through the VIN it now carries', async () => {
    const handMade = addVehicle(ownerSubject, 'Toothless', null)
    await ingest(body())
    await ingest(body({ observation: { ...reading, observed_at: '2026-11-07T01:30:00Z', soc_pct: 52 } }))
    expect(rows('vehicles')).toHaveLength(1)
    expect(rows('range_observations').map((row) => [row.vehicle_id, row.soc_pct])).toEqual([
      [handMade, 53],
      [handMade, 52],
    ])
  })

  it('attaches a charging session to it too', async () => {
    const handMade = addVehicle(ownerSubject, 'Toothless', null)
    await ingest(body({ charging_session: session }))
    expect(rows('charging_sessions')).toMatchObject([{ vehicle_id: handMade }])
  })

  it('prefers the vehicle that already carries the VIN over a vehicle without one', async () => {
    addVehicle(ownerSubject, 'Toothless', null)
    const withVin = addVehicle(ownerSubject, 'ATTO 1', VIN)
    await ingest(body())
    expect(rows('range_observations')).toMatchObject([{ vehicle_id: withVin }])
    expect(rows('vehicles')).toHaveLength(2)
  })

  it('makes a vehicle when the only one has a different VIN', async () => {
    addVehicle(ownerSubject, 'Other car', 'LC0CE4CB5S0654321')
    await ingest(body())
    expect(rows('vehicles')).toHaveLength(2)
    expect(rows('vehicles')[1]).toMatchObject({ vin: VIN })
  })

  it('makes a vehicle when more than one has no VIN, because it cannot tell which is the car', async () => {
    addVehicle(ownerSubject, 'One', null)
    addVehicle(ownerSubject, 'Two', null)
    await ingest(body())
    expect(rows('vehicles')).toHaveLength(3)
    expect(rows('vehicles')[2]).toMatchObject({ vin: VIN })
  })

  it("never attaches to another user's vehicle without a VIN", async () => {
    addVehicle('subject-stranger', 'Theirs', null)
    await ingest(body())
    expect(rows('range_observations')).toMatchObject([{ user_id: ownerSubject }])
    expect(rows('vehicles')).toHaveLength(2)
  })
})

describe('the tag and the position a triggered reading carries (atto/6)', () => {
  // 0.5, -0.5 is an obvious fake; a real position never appears in this repository.
  const triggered = { ...reading, trigger_event: 'carplay_connect', latitude: 0.5, longitude: -0.5 }

  it('stores the event and the position, owned by the owner', async () => {
    expect((await ingest(body({ observation: triggered }))).status).toBe(201)
    expect(rows('range_observations')).toMatchObject([
      { user_id: ownerSubject, trigger_event: 'carplay_connect', latitude: 0.5, longitude: -0.5 },
    ])
  })

  // atto/21: 0, 0 is BYD's no-fix placeholder. The Worker keeps the reading and the tag and
  // stores no position, so an older collector cannot put it back.
  it('stores a connect reading that arrives with 0, 0 as no position', async () => {
    const response = await ingest(body({ observation: { ...triggered, latitude: 0, longitude: 0 } }))
    expect(response.status).toBe(201)
    expect(rows('range_observations')).toMatchObject([
      { user_id: ownerSubject, trigger_event: 'carplay_connect', latitude: null, longitude: null },
    ])
  })

  it('stores a tagged reading with no position (the GPS read failed)', async () => {
    await ingest(body({ observation: { ...reading, trigger_event: 'carplay_disconnect' } }))
    expect(rows('range_observations')).toMatchObject([{ trigger_event: 'carplay_disconnect', latitude: null, longitude: null }])
  })

  // atto/8: a charge run tags its reading and never carries a position.
  it.each(['charge_start', 'charge_stop'])('stores a reading tagged %s, with no position', async (event) => {
    expect((await ingest(body({ observation: { ...reading, trigger_event: event } }))).status).toBe(201)
    expect(rows('range_observations')).toMatchObject([
      { user_id: ownerSubject, trigger_event: event, latitude: null, longitude: null },
    ])
  })

  // atto/43: a manual charge check tags its reading and never carries a position.
  it('stores a reading tagged manual, with no position', async () => {
    expect((await ingest(body({ observation: { ...reading, trigger_event: 'manual' } }))).status).toBe(201)
    expect(rows('range_observations')).toMatchObject([
      { user_id: ownerSubject, trigger_event: 'manual', latitude: null, longitude: null },
    ])
  })

  it('leaves a timer reading untagged and without a position', async () => {
    await ingest(body())
    expect(rows('range_observations')).toMatchObject([{ trigger_event: null, latitude: null, longitude: null }])
  })

  it.each([
    ['an unknown event', { ...triggered, trigger_event: 'ignition_on' }],
    ['a charge event with a position (a charge run never reads one)', { ...triggered, trigger_event: 'charge_start' }],
    ['a manual reading with a position (a charge check never reads one)', { ...triggered, trigger_event: 'manual' }],
    ['a position with no event', { ...reading, latitude: 0.5, longitude: -0.5 }],
    ['a latitude with no longitude', { ...reading, trigger_event: 'carplay_connect', latitude: 0.5 }],
    ['a latitude above 90', { ...triggered, latitude: 91 }],
    ['a longitude that is text', { ...triggered, longitude: '0' }],
  ])('answers 422 for %s and writes nothing', async (_label, observation) => {
    expect((await ingest(body({ observation }))).status).toBe(422)
    expect(rows('vehicles')).toEqual([])
    expect(rows('range_observations')).toEqual([])
  })
})

// atto/20: a placeholder reading (0% / 0 km / odometer 0) was accepted and closed the open session
// at 0%. The Worker refuses it whoever sends it, so no client mistake can store one.
describe('an empty or backwards reading (atto/20)', () => {
  const empty = { observed_at: '2026-11-07T03:00:00Z', soc_pct: 0, displayed_range_km: 0, odometer_km: 0 }

  it('answers 422 for a reading whose charge, range and odometer are all 0, and writes nothing', async () => {
    const response = await ingest(body({ observation: empty }))
    expect(response.status).toBe(422)
    expect(rows('vehicles')).toEqual([])
    expect(rows('range_observations')).toEqual([])
  })

  it('also refuses 0% and 0 km with no odometer at all', async () => {
    const { odometer_km: _odometer, ...noOdometer } = empty
    expect((await ingest(body({ observation: noOdometer }))).status).toBe(422)
    expect(rows('range_observations')).toEqual([])
  })

  it('still stores a flat battery that has a range or an odometer', async () => {
    const response = await ingest(body({ observation: { ...empty, odometer_km: 3447 } }))
    expect(response.status).toBe(201)
    expect(rows('range_observations')).toHaveLength(1)
  })

  it('answers 422 with the reason when the odometer is lower than the vehicle highest stored one', async () => {
    expect((await ingest(body())).status).toBe(201)
    const response = await ingest(
      body({ observation: { ...reading, observed_at: '2026-11-07T03:00:00Z', odometer_km: 3000 } }),
    )
    expect(response.status).toBe(422)
    expect(await response.json()).toMatchObject({ fields: { 'observation.odometer_km': expect.stringMatching(/lower/i) } })
    expect(rows('range_observations')).toHaveLength(1)
  })

  it('accepts an odometer equal to or higher than the stored one, and one with no odometer', async () => {
    await ingest(body())
    const same = await ingest(body({ observation: { ...reading, observed_at: '2026-11-07T03:00:00Z' } }))
    const higher = await ingest(
      body({ observation: { ...reading, observed_at: '2026-11-07T04:00:00Z', odometer_km: 3500 } }),
    )
    const { odometer_km: _odometer, ...none } = reading
    const absent = await ingest(body({ observation: { ...none, observed_at: '2026-11-07T05:00:00Z' } }))
    expect([same.status, higher.status, absent.status]).toEqual([201, 201, 201])
  })
})

describe('the charge in progress (atto/19)', () => {
  it('stores each poll of the open charge, owned by the owner and tied to the vehicle', async () => {
    const response = await ingest(body({ open_charging_session: open }))
    expect(response.status).toBe(201)
    expect(await response.json()).toMatchObject({ observation: 'created', open_charging_session: 'created' })
    expect(rows('charge_progress')).toMatchObject([
      {
        user_id: ownerSubject,
        vehicle_id: rows('vehicles')[0].id,
        started_at: '2026-11-07T00:30:00.000Z',
        observed_at: '2026-11-07T01:00:00.000Z',
        start_soc_pct: 40,
        soc_pct: 50,
        energy_kwh: 3,
      },
    ])
    expect(rows('charging_sessions')).toEqual([])
  })

  it('stores the power, the minutes left and their source with the poll (atto/34)', async () => {
    await ingest(
      body({
        open_charging_session: { ...open, power_kw: 1.6, time_left_minutes: 810, time_left_source: 'estimate' },
      }),
    )
    expect(rows('charge_progress')).toMatchObject([
      { power_kw: 1.6, time_left_minutes: 810, time_left_source: 'estimate' },
    ])
  })

  it('refuses a poll whose time-left source is not one the collector sends', async () => {
    const response = await ingest(
      body({ open_charging_session: { ...open, time_left_minutes: 5, time_left_source: 'guess' } }),
    )
    expect(response.status).toBe(422)
    expect(rows('charge_progress')).toEqual([])
  })

  it('adds a row for the next poll of the same charge', async () => {
    await ingest(body({ open_charging_session: open }))
    await ingest(
      body({
        observation: { ...reading, observed_at: '2026-11-07T01:30:00Z', soc_pct: 55 },
        open_charging_session: { ...open, observed_at: '2026-11-07T01:30:00Z', soc_pct: 55, energy_kwh: 4.5 },
      }),
    )
    expect(rows('charge_progress')).toMatchObject([{ soc_pct: 50 }, { soc_pct: 55, energy_kwh: 4.5 }])
  })

  it('does not add the same poll twice (a retry after a lost response)', async () => {
    await ingest(body({ open_charging_session: open }))
    const again = await ingest(body({ open_charging_session: open }))
    expect(await again.json()).toMatchObject({ observation: 'duplicate', open_charging_session: 'duplicate' })
    expect(rows('charge_progress')).toHaveLength(1)
  })

  it('stores a poll with no energy figure', async () => {
    await ingest(body({ open_charging_session: { ...open, energy_kwh: undefined } }))
    expect(rows('charge_progress')).toMatchObject([{ energy_kwh: null }])
  })

  it('stores the finished session once, still, and no progress row on the poll that ends the charge', async () => {
    await ingest(body({ open_charging_session: open }))
    const finishing = body({
      observation: { ...reading, observed_at: '2026-11-07T04:00:00Z', soc_pct: 80 },
      charging_session: { ...session, started_at: '2026-11-07T00:30:00Z', ended_at: '2026-11-07T04:00:00Z' },
    })
    expect(await (await ingest(finishing)).json()).toMatchObject({ charging_session: 'created', open_charging_session: 'none' })
    expect(await (await ingest(finishing)).json()).toMatchObject({ charging_session: 'duplicate' })
    expect(rows('charging_sessions')).toHaveLength(1)
    expect(rows('charge_progress')).toHaveLength(1)
  })

  it('is refused on its own, with no observation or session, and is not a route a signed-in person can post to', async () => {
    const alone = await ingest({ vehicle: { vin: VIN, nickname: 'ATTO 1' }, open_charging_session: open })
    expect(alone.status).toBe(422)
    const direct = await call('/api/charge-progress', open, { claims: validClaims({ sub: ownerSubject }) })
    expect(direct.status).toBe(405)
    expect(rows('charge_progress')).toEqual([])
  })
})

describe('what ingest refuses', () => {
  it.each([
    ['a vehicle with no VIN', { vehicle: { nickname: 'ATTO 1' }, observation: reading }],
    ['a malformed VIN', { vehicle: { vin: 'not-a-vin', nickname: 'ATTO 1' }, observation: reading }],
    ['a charge above 100', body({ observation: { ...reading, soc_pct: 101 } })],
    ['a negative range', body({ observation: { ...reading, displayed_range_km: -1 } })],
    ['an observation time with no zone', body({ observation: { ...reading, observed_at: '2026-11-07T01:00:00' } })],
    ['a session with an unknown charger', body({ charging_session: { ...session, charger_type: 'rocket' } })],
    ['a session with no energy', body({ charging_session: { ...session, energy_kwh: undefined } })],
    ['a vehicle_id in the observation', body({ observation: { ...reading, vehicle_id: 'x' } })],
    ['a user_id in the vehicle', body({ vehicle: { vin: VIN, nickname: 'ATTO 1', user_id: 'someone' } })],
    ['an unknown top-level field', body({ extra: 1 })],
    ['neither an observation nor a session', { vehicle: { vin: VIN, nickname: 'ATTO 1' } }],
    ['an open session with no start', body({ open_charging_session: { ...open, started_at: undefined } })],
    ['an open session below its start charge', body({ open_charging_session: { ...open, start_soc_pct: 60, soc_pct: 50 } })],
    ['an open session over 100%', body({ open_charging_session: { ...open, soc_pct: 101 } })],
    ['an open session with a negative energy', body({ open_charging_session: { ...open, energy_kwh: -1 } })],
    ['an open session polled before it started', body({ open_charging_session: { ...open, observed_at: '2026-11-07T00:00:00Z' } })],
    ['an open session with a time that has no zone', body({ open_charging_session: { ...open, started_at: '2026-11-07T01:00:00' } })],
    ['a vehicle_id in the open session', body({ open_charging_session: { ...open, vehicle_id: 'x' } })],
    ['a user_id in the open session', body({ open_charging_session: { ...open, user_id: 'someone' } })],
    ['an open session that is not an object', body({ open_charging_session: 'yes' })],
  ])('answers 422 for %s and writes nothing, not even the vehicle', async (_label, payload) => {
    const response = await ingest(payload)
    expect(response.status).toBe(422)
    expect(rows('vehicles')).toEqual([])
    expect(rows('range_observations')).toEqual([])
    expect(rows('charging_sessions')).toEqual([])
    expect(rows('charge_progress')).toEqual([])
  })

  it('answers 415 for a body that is not JSON', async () => {
    const request = requestWith(await signToken(key, serviceClaims()), 'https://atto1.myargus.cc/api/ingest/byd', {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'x',
    })
    expect((await handle(request, env, deps())).status).toBe(415)
  })

  it('answers 400 for malformed JSON', async () => {
    expect((await ingest(null, { raw: '{' })).status).toBe(400)
  })
})
