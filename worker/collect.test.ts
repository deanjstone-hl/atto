import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest'
import { clearAccessKeyCache } from './access'
import type { D1Statement } from './d1'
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

// The collect-trigger endpoints (atto/6): the phone's service token files a trigger, the
// collector's service token reads what is pending and acknowledges it.

const ownerSubject = 'subject-owner'
const strangerSubject = 'subject-stranger'
const ingestClientId = '0123456789abcdef0123456789abcdef.access'
const phoneClientId = 'phone-token-client.access'

let db: DatabaseSync
let key: SigningKey
let assets: Mock<(request: Request) => Promise<Response>>
let env: Env

const deps = () => ({ fetchKeys: async () => [key.publicJwk], now: () => NOW_SECONDS * 1000 })

const tokenFor = (clientId: string, overrides: Record<string, unknown> = {}) =>
  validClaims({ sub: '', email: undefined, common_name: clientId, type: 'app', ...overrides })

type Who = 'phone' | 'collector' | 'owner' | 'none'
type CallOptions = { as?: Who; claims?: Record<string, unknown>; method?: string; raw?: string; contentType?: string }

async function call(path: string, payload: unknown, options: CallOptions = {}) {
  const who = options.as ?? 'phone'
  const claims =
    options.claims ??
    (who === 'phone'
      ? tokenFor(phoneClientId)
      : who === 'collector'
        ? tokenFor(ingestClientId)
        : validClaims({ sub: ownerSubject }))
  const token = who === 'none' ? null : await signToken(key, claims)
  const method = options.method ?? 'POST'
  const request = requestWith(token, `https://atto1.myargus.cc${path}`, {
    method,
    headers: { 'content-type': options.contentType ?? 'application/json' },
    body: method === 'GET' || method === 'HEAD' ? undefined : (options.raw ?? JSON.stringify(payload)),
  })
  return handle(request, env, deps())
}

const trigger = (payload: unknown, options: CallOptions = {}) => call('/api/collect/trigger', payload, options)
const pending = (options: CallOptions = {}) =>
  call('/api/collect/pending', null, { as: 'collector', method: 'GET', ...options })
const ack = (payload: unknown, options: CallOptions = {}) =>
  call('/api/collect/ack', payload, { as: 'collector', ...options })

type Row = Record<string, unknown>
const rows = (table: string): Row[] => db.prepare(`select * from ${table} order by rowid`).all() as Row[]

const addTrigger = (userId: string, event: string, requestedAt?: string): string => {
  const row =
    requestedAt === undefined
      ? db.prepare('insert into collect_triggers (user_id, event) values (?, ?) returning id').get(userId, event)
      : db
          .prepare('insert into collect_triggers (user_id, event, requested_at) values (?, ?, ?) returning id')
          .get(userId, event, requestedAt)
  return (row as { id: string }).id
}
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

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
    TRIGGER_CLIENT_ID: phoneClientId,
  }
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  vi.spyOn(console, 'error').mockImplementation(() => undefined)
})

afterEach(() => {
  db.close()
  vi.restoreAllMocks()
})

describe('POST /api/collect/trigger', () => {
  it.each(['carplay_connect', 'carplay_disconnect'])('files a %s trigger for the owner and answers 202', async (event) => {
    const response = await trigger({ event })
    expect(response.status).toBe(202)
    const stored = rows('collect_triggers')
    expect(stored).toMatchObject([{ user_id: ownerSubject, event }])
    expect(await response.json()).toEqual({ id: stored[0].id, event })
  })

  it('files each request: two taps are two rows (the collector coalesces them)', async () => {
    await trigger({ event: 'carplay_connect' })
    await trigger({ event: 'carplay_connect' })
    expect(rows('collect_triggers')).toHaveLength(2)
  })

  it.each([
    ['no event', {}],
    ['an unknown event', { event: 'ignition_on' }],
    ['a charge event: the car starts those, the phone never files them (atto/8)', { event: 'charge_start' }],
    ['a charge stop, for the same reason', { event: 'charge_stop' }],
    ['a non-string event', { event: 7 }],
    ['an extra field', { event: 'carplay_connect', requested_at: '2020-01-01T00:00:00Z' }],
    ['a user_id', { event: 'carplay_connect', user_id: 'someone' }],
  ])('answers 422 for %s and files nothing', async (_label, payload) => {
    expect((await trigger(payload)).status).toBe(422)
    expect(rows('collect_triggers')).toEqual([])
  })

  it('answers 415 for a body that is not JSON and 400 for malformed JSON', async () => {
    expect((await trigger(null, { contentType: 'text/plain', raw: 'x' })).status).toBe(415)
    expect((await trigger(null, { raw: '{' })).status).toBe(400)
  })

  it('answers only POST', async () => {
    const response = await trigger(null, { method: 'GET' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })

  it('answers 503 until the migration is applied', async () => {
    env = { ...env, DB: d1Over(new DatabaseSync(':memory:')) }
    expect((await trigger({ event: 'carplay_connect' })).status).toBe(503)
  })
})

// atto/43: the Charge check Shortcut files `manual`, and the answer is the latest reading the
// database holds, so the phone can show it at once. It never carries a position.
describe('a manual charge check (atto/43)', () => {
  const addVehicle = (userId = ownerSubject): string =>
    (db.prepare('insert into vehicles (user_id, nickname) values (?, ?) returning id').get(userId, 'ATTO 1') as { id: string })
      .id
  const addReading = (
    vehicleId: string,
    observedAt: string,
    fields: { soc?: number; range?: number; event?: string; latitude?: number; longitude?: number; userId?: string } = {},
  ) =>
    db
      .prepare(
        `insert into range_observations
           (user_id, vehicle_id, observed_at, soc_pct, displayed_range_km, trigger_event, latitude, longitude)
         values (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        fields.userId ?? ownerSubject,
        vehicleId,
        observedAt,
        fields.soc ?? 60,
        fields.range ?? 250,
        fields.event ?? null,
        fields.latitude ?? null,
        fields.longitude ?? null,
      )
  const addProgress = (vehicleId: string, startedAt: string, observedAt: string, soc: number, kwh: number | null) =>
    db
      .prepare(
        `insert into charge_progress (user_id, vehicle_id, started_at, observed_at, start_soc_pct, soc_pct, energy_kwh)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ownerSubject, vehicleId, startedAt, observedAt, 40, soc, kwh)

  it('is accepted from the phone token and filed like any trigger', async () => {
    const response = await trigger({ event: 'manual' })
    expect(response.status).toBe(202)
    expect(rows('collect_triggers')).toMatchObject([{ user_id: ownerSubject, event: 'manual' }])
  })

  it('answers with the latest reading: charge, range, read time, not charging', async () => {
    const vehicleId = addVehicle()
    addReading(vehicleId, '2026-11-29T05:00:00.000Z', { soc: 80, range: 330 })
    addReading(vehicleId, '2026-11-29T07:00:00.000Z', { soc: 71, range: 301 })
    const response = await trigger({ event: 'manual' })
    const stored = rows('collect_triggers')
    expect(await response.json()).toEqual({
      id: stored[0].id,
      event: 'manual',
      soc_pct: 71,
      range_km: 301,
      read_at: '2026-11-29T07:00:00.000Z',
      charging: false,
      charge_started_at: null,
      charge_energy_kwh: null,
    })
  })

  it('answers with the open charge: that it is charging, since when, and the kWh so far', async () => {
    const vehicleId = addVehicle()
    addReading(vehicleId, '2026-11-29T06:00:00.000Z', { soc: 40, range: 170 })
    addReading(vehicleId, '2026-11-29T07:00:00.000Z', { soc: 55, range: 235 })
    addProgress(vehicleId, '2026-11-29T06:00:00.000Z', '2026-11-29T06:00:00.000Z', 40, 0)
    addProgress(vehicleId, '2026-11-29T06:00:00.000Z', '2026-11-29T07:00:00.000Z', 55, 8.4)
    expect(await (await trigger({ event: 'manual' })).json()).toMatchObject({
      soc_pct: 55,
      range_km: 235,
      read_at: '2026-11-29T07:00:00.000Z',
      charging: true,
      charge_started_at: '2026-11-29T06:00:00.000Z',
      charge_energy_kwh: 8.4,
    })
  })

  it('says not charging once a later reading has ended the charge', async () => {
    const vehicleId = addVehicle()
    addReading(vehicleId, '2026-11-29T07:00:00.000Z', { soc: 55 })
    addProgress(vehicleId, '2026-11-29T06:00:00.000Z', '2026-11-29T07:00:00.000Z', 55, 8.4)
    addReading(vehicleId, '2026-11-29T08:00:00.000Z', { soc: 56 })
    expect(await (await trigger({ event: 'manual' })).json()).toMatchObject({ soc_pct: 56, charging: false, charge_started_at: null })
  })

  it('has nothing to show before the first reading, and still files the trigger', async () => {
    const response = await trigger({ event: 'manual' })
    expect(response.status).toBe(202)
    expect(await response.json()).toMatchObject({
      event: 'manual',
      soc_pct: null,
      range_km: null,
      read_at: null,
      charging: false,
      charge_started_at: null,
      charge_energy_kwh: null,
    })
    expect(rows('collect_triggers')).toHaveLength(1)
  })

  it('never returns a position, even when the latest reading has one', async () => {
    const vehicleId = addVehicle()
    addReading(vehicleId, '2026-11-29T07:00:00.000Z', {
      event: 'carplay_connect',
      latitude: 12.5,
      longitude: -45.25,
    })
    const text = await (await trigger({ event: 'manual' })).text()
    expect(text).not.toMatch(/latitude|longitude|position|12\.5|45\.25/)
  })

  it("never shows another user's reading", async () => {
    const stranger = addVehicle(strangerSubject)
    addReading(stranger, '2026-11-29T07:00:00.000Z', { soc: 99, userId: strangerSubject })
    expect(await (await trigger({ event: 'manual' })).json()).toMatchObject({ soc_pct: null, read_at: null })
  })

  it('leaves a CarPlay trigger answering as before: the id and the event only', async () => {
    const vehicleId = addVehicle()
    addReading(vehicleId, '2026-11-29T07:00:00.000Z')
    const response = await trigger({ event: 'carplay_connect' })
    expect(await response.json()).toEqual({ id: rows('collect_triggers')[0].id, event: 'carplay_connect' })
  })

  it('answers 202 with the id and event if the reading cannot be read', async () => {
    const working = d1Over(db)
    const broken: D1Statement = {
      bind: () => broken,
      all: () => Promise.reject(new Error('boom')),
      first: () => Promise.reject(new Error('boom')),
    }
    env = { ...env, DB: { prepare: (query) => (query.includes('from range_observations') ? broken : working.prepare(query)) } }
    const response = await trigger({ event: 'manual' })
    expect(response.status).toBe(202)
    expect(await response.json()).toEqual({ id: rows('collect_triggers')[0].id, event: 'manual' })
  })

  it('is listed to the collector like any pending trigger', async () => {
    await trigger({ event: 'manual' })
    expect(await (await pending()).json()).toEqual({
      triggers: [{ id: rows('collect_triggers')[0].id, event: 'manual', requested_at: expect.stringMatching(/Z$/) }],
    })
  })

  it('stays inside the phone token: the token reaches only the trigger path', async () => {
    for (const [method, path] of [
      ['GET', '/api/collect/pending'],
      ['POST', '/api/collect/ack'],
      ['GET', '/api/dashboard'],
    ] as const) {
      expect((await call(path, { event: 'manual' }, { as: 'phone', method })).status).toBe(403)
    }
  })

  describe('a read-only peek for the widget (atto/50)', () => {
    const peek = (options: CallOptions = {}) => call('/api/collect/peek', null, { as: 'phone', method: 'GET', ...options })

    it('answers the charge fields from the phone token and files no trigger', async () => {
      const vehicleId = addVehicle()
      addReading(vehicleId, '2026-11-29T07:00:00.000Z', { soc: 71, range: 301 })
      const response = await peek()
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        soc_pct: 71,
        range_km: 301,
        read_at: '2026-11-29T07:00:00.000Z',
        charging: false,
        charge_started_at: null,
        charge_energy_kwh: null,
      })
      expect(rows('collect_triggers')).toEqual([])
    })

    it('answers the open charge while the car is charging', async () => {
      const vehicleId = addVehicle()
      addReading(vehicleId, '2026-11-29T07:00:00.000Z', { soc: 71, range: 301 })
      addProgress(vehicleId, '2026-11-29T06:00:00.000Z', '2026-11-29T07:00:00.000Z', 71, 12.5)
      expect(await (await peek()).json()).toMatchObject({
        charging: true,
        charge_started_at: '2026-11-29T06:00:00.000Z',
        charge_energy_kwh: 12.5,
      })
    })

    it('has nothing to show before the first reading, and still files no trigger', async () => {
      const response = await peek()
      expect(await response.json()).toEqual({
        soc_pct: null,
        range_km: null,
        read_at: null,
        charging: false,
        charge_started_at: null,
        charge_energy_kwh: null,
      })
      expect(rows('collect_triggers')).toEqual([])
    })

    it('never returns a position, even when the latest reading has one', async () => {
      const vehicleId = addVehicle()
      addReading(vehicleId, '2026-11-29T07:00:00.000Z', {
        event: 'carplay_connect',
        latitude: -33.87,
        longitude: 151.21,
      })
      const body = await (await peek()).json()
      expect(JSON.stringify(body)).not.toMatch(/latitude|longitude|-33\.87|151\.21/)
    })

    it("never shows another user's reading", async () => {
      const vehicleId = addVehicle(strangerSubject)
      addReading(vehicleId, '2026-11-29T07:00:00.000Z', { userId: strangerSubject, soc: 12 })
      expect(await (await peek()).json()).toMatchObject({ soc_pct: null, read_at: null })
    })

    it('is accepted only from the phone token', async () => {
      expect((await peek({ as: 'collector' })).status).toBe(403)
      expect((await peek({ as: 'owner' })).status).toBe(403)
      expect((await peek({ as: 'none' })).status).toBe(401)
    })

    it('answers only GET: a POST files nothing and is refused', async () => {
      const wrong = await call('/api/collect/peek', { event: 'manual' }, { as: 'phone', method: 'POST' })
      expect(wrong.status).toBe(405)
      expect(wrong.headers.get('allow')).toBe('GET')
      expect(rows('collect_triggers')).toEqual([])
    })

    it('is not listed to the collector as a pending trigger', async () => {
      await peek()
      expect(await (await pending()).json()).toEqual({ triggers: [] })
    })
  })
})

describe('who may file a trigger', () => {
  it('refuses the collector token: each token reaches its own paths', async () => {
    expect((await trigger({ event: 'carplay_connect' }, { as: 'collector' })).status).toBe(403)
    expect(rows('collect_triggers')).toEqual([])
  })

  it('refuses a signed-in person: the path is for the phone token only', async () => {
    expect((await trigger({ event: 'carplay_connect' }, { as: 'owner' })).status).toBe(403)
    expect(rows('collect_triggers')).toEqual([])
  })

  it('refuses a request with no token', async () => {
    expect((await trigger({ event: 'carplay_connect' }, { as: 'none' })).status).toBe(401)
  })

  it('refuses a service token with another client id', async () => {
    const claims = tokenFor('someone-else.access')
    expect((await trigger({ event: 'carplay_connect' }, { claims })).status).toBe(401)
  })

  it.each([
    ['no phone client id', { TRIGGER_CLIENT_ID: '' }],
    ['no phone client id at all', { TRIGGER_CLIENT_ID: undefined }],
    ['no owner subject', { INGEST_OWNER_SUBJECT: '' }],
  ])('refuses the phone token when the Worker has %s configured', async (_label, settings) => {
    env = { ...env, ...settings }
    expect((await trigger({ event: 'carplay_connect' })).status).toBe(401)
    expect(rows('collect_triggers')).toEqual([])
  })

  it('never lets one token be both: a phone id equal to the collector id stays the collector', async () => {
    env = { ...env, TRIGGER_CLIENT_ID: ingestClientId }
    expect((await trigger({ event: 'carplay_connect' }, { as: 'collector' })).status).toBe(403)
    expect((await pending()).status).toBe(200)
  })

  it('still refuses an expired phone token', async () => {
    const claims = tokenFor(phoneClientId, { exp: NOW_SECONDS - 3600 })
    expect((await trigger({ event: 'carplay_connect' }, { claims })).status).toBe(401)
  })
})

describe('what the phone token may not do', () => {
  it.each([
    ['GET', '/api/me'],
    ['GET', '/api/dashboard'],
    ['GET', '/'],
    ['GET', '/assets/app.js'],
    ['GET', '/api/collect/pending'],
    ['POST', '/api/collect/ack'],
    ['POST', '/api/ingest/byd'],
    ['POST', '/api/vehicles'],
    ['POST', '/api/range-observations'],
    ['GET', '/api/collect/other'],
  ])('refuses %s %s', async (method, path) => {
    const response = await call(path, { event: 'carplay_connect' }, { as: 'phone', method })
    expect(response.status).toBe(403)
    expect(assets).not.toHaveBeenCalled()
    expect(rows('collect_triggers')).toEqual([])
  })

  it('cannot read or add what the collector sends: the collector token is not accepted on /api/ingest/byd as the phone', async () => {
    expect((await call('/api/ingest/byd', {}, { as: 'phone' })).status).toBe(403)
  })
})

describe('what the collector token may not do', () => {
  it.each([
    ['GET', '/api/dashboard'],
    ['POST', '/api/vehicles'],
    ['GET', '/api/collect/other'],
    ['POST', '/api/collect/other'],
  ])('refuses %s %s', async (method, path) => {
    expect((await call(path, {}, { as: 'collector', method })).status).toBe(403)
  })

  it.each([
    ['GET', '/api/collect/pending'],
    ['POST', '/api/collect/ack'],
  ])('refuses a signed-in person on %s %s', async (method, path) => {
    expect((await call(path, { trigger_ids: [] }, { as: 'owner', method })).status).toBe(403)
  })
})

describe('GET /api/collect/pending', () => {
  it('lists the owner\'s unacknowledged triggers, oldest first', async () => {
    const first = addTrigger(ownerSubject, 'carplay_connect', minutesAgo(5))
    const second = addTrigger(ownerSubject, 'carplay_disconnect', minutesAgo(1))
    const response = await pending()
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      triggers: [
        { id: first, event: 'carplay_connect', requested_at: expect.stringMatching(/Z$/) },
        { id: second, event: 'carplay_disconnect', requested_at: expect.stringMatching(/Z$/) },
      ],
    })
  })

  it('leaves out an acknowledged trigger', async () => {
    const done = addTrigger(ownerSubject, 'carplay_connect', minutesAgo(5))
    const open = addTrigger(ownerSubject, 'carplay_disconnect', minutesAgo(1))
    db.prepare('insert into collect_acks (trigger_id, user_id) values (?, ?)').run(done, ownerSubject)
    const body = (await (await pending()).json()) as { triggers: { id: string }[] }
    expect(body.triggers.map((row) => row.id)).toEqual([open])
  })

  it("leaves out another user's trigger", async () => {
    addTrigger(strangerSubject, 'carplay_connect')
    expect(await (await pending()).json()).toEqual({ triggers: [] })
  })

  it('leaves out a trigger older than 30 minutes: a reading taken now says nothing about it', async () => {
    addTrigger(ownerSubject, 'carplay_connect', minutesAgo(31))
    const fresh = addTrigger(ownerSubject, 'carplay_disconnect', minutesAgo(29))
    const body = (await (await pending()).json()) as { triggers: { id: string }[] }
    expect(body.triggers.map((row) => row.id)).toEqual([fresh])
  })

  it('answers only GET and writes nothing', async () => {
    addTrigger(ownerSubject, 'carplay_connect')
    const wrong = await call('/api/collect/pending', {}, { as: 'collector', method: 'POST' })
    expect(wrong.status).toBe(405)
    expect(wrong.headers.get('allow')).toBe('GET')
    await pending()
    expect(rows('collect_acks')).toEqual([])
  })
})

describe('POST /api/collect/ack', () => {
  it('adds an ack row for each trigger and reports how many were new', async () => {
    const one = addTrigger(ownerSubject, 'carplay_connect')
    const two = addTrigger(ownerSubject, 'carplay_disconnect')
    const response = await ack({ trigger_ids: [one, two] })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ acked: 2 })
    expect(rows('collect_acks')).toHaveLength(2)
    expect(await (await pending()).json()).toEqual({ triggers: [] })
  })

  it('is safe to repeat: an acknowledged trigger is not acknowledged twice', async () => {
    const one = addTrigger(ownerSubject, 'carplay_connect')
    await ack({ trigger_ids: [one] })
    const again = await ack({ trigger_ids: [one] })
    expect(await again.json()).toEqual({ acked: 0 })
    expect(rows('collect_acks')).toHaveLength(1)
  })

  it("ignores an unknown id and another user's trigger", async () => {
    const theirs = addTrigger(strangerSubject, 'carplay_connect')
    const response = await ack({ trigger_ids: [theirs, 'no-such-trigger'] })
    expect(await response.json()).toEqual({ acked: 0 })
    expect(rows('collect_acks')).toEqual([])
  })

  it('never updates or deletes a trigger', async () => {
    const one = addTrigger(ownerSubject, 'carplay_connect')
    const before = rows('collect_triggers')
    await ack({ trigger_ids: [one] })
    expect(rows('collect_triggers')).toEqual(before)
  })

  it.each([
    ['no ids', {}],
    ['an empty list', { trigger_ids: [] }],
    ['a non-list', { trigger_ids: 'abc' }],
    ['a non-string id', { trigger_ids: [1] }],
    ['an oversize id', { trigger_ids: ['x'.repeat(65)] }],
    ['more than 50 ids', { trigger_ids: Array.from({ length: 51 }, (_, index) => `id-${index}`) }],
    ['an extra field', { trigger_ids: ['a'], user_id: 'someone' }],
  ])('answers 422 for %s', async (_label, payload) => {
    expect((await ack(payload)).status).toBe(422)
  })

  it('answers only POST', async () => {
    const response = await call('/api/collect/ack', null, { as: 'collector', method: 'GET' })
    expect(response.status).toBe(405)
    expect(response.headers.get('allow')).toBe('POST')
  })
})
