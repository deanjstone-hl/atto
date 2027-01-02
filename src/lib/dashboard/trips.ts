// Trips, worked out from the readings a CarPlay connect or disconnect triggered (atto/6).
// The collector tags such a reading with its event; a trip is a connect reading paired with
// the next disconnect reading. Pure: no I/O and no formatting.

import { isNoFix } from '../data-model/position'
import type { RangeObservation } from '../data-model/types'

export type Position = { latitude: number; longitude: number }

export type Trip = {
  // The connect reading's id.
  id: string
  startedAt: string
  // Null while the trip is in progress: a connect with no disconnect after it.
  endedAt: string | null
  inProgress: boolean
  durationMinutes: number | null
  distanceKm: number | null
  socUsedPct: number | null
  // State of charge used times the battery capacity; null without a capacity.
  energyKwh: number | null
  // Derived, not BYD's figure: energyKwh over distanceKm. Null under MIN_CONSUMPTION_DISTANCE_KM.
  consumptionKwhPer100Km: number | null
  rangeUsedKm: number | null
  start: Position | null
  end: Position | null
}

const CONNECT = 'carplay_connect'
const DISCONNECT = 'carplay_disconnect'

// State of charge is a whole percent, so on a short drive one step moves the figure by
// tens of kWh/100 km. A trip shorter than this gets no per-trip figure.
export const MIN_CONSUMPTION_DISTANCE_KM = 5

export type Consumption = {
  kwhPer100Km: number
  tripCount: number
  distanceKm: number
  energyKwh: number
}

function roundToTenth(value: number): number {
  return Math.round(value * 10) / 10
}

function consumptionOf(energyKwh: number | null, distanceKm: number | null): number | null {
  if (energyKwh === null || distanceKm === null || distanceKm < MIN_CONSUMPTION_DISTANCE_KM) return null
  return roundToTenth((energyKwh / distanceKm) * 100)
}

// Rows stored before the collector dropped BYD's no-fix 0, 0 (atto/21) still hold it: unknown.
function position(row: RangeObservation): Position | null {
  if (row.latitude === null || row.longitude === null || isNoFix(row.latitude, row.longitude)) return null
  return { latitude: row.latitude, longitude: row.longitude }
}

// What a drive used is a fall in the car's own numbers. A rise (it was charged, or the
// range estimate moved) says nothing about use, so it is left out rather than shown negative.
function fall(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null
  const difference = from - to
  return difference >= 0 ? difference : null
}

function rise(from: number | null, to: number | null): number | null {
  return from === null || to === null ? null : fall(to, from)
}

function started(open: RangeObservation): Trip {
  return {
    id: open.id,
    startedAt: open.observed_at,
    endedAt: null,
    inProgress: true,
    durationMinutes: null,
    distanceKm: null,
    socUsedPct: null,
    energyKwh: null,
    consumptionKwhPer100Km: null,
    rangeUsedKm: null,
    start: position(open),
    end: null,
  }
}

function finished(open: RangeObservation, close: RangeObservation, batteryKwh: number | null): Trip {
  const socUsedPct = fall(open.soc_pct, close.soc_pct)
  const minutes = (Date.parse(close.observed_at) - Date.parse(open.observed_at)) / 60_000
  const distanceKm = rise(open.odometer_km, close.odometer_km)
  const energyKwh =
    socUsedPct === null || batteryKwh === null ? null : Math.round((socUsedPct / 100) * batteryKwh * 100) / 100
  return {
    ...started(open),
    endedAt: close.observed_at,
    inProgress: false,
    durationMinutes: Number.isFinite(minutes) && minutes >= 0 ? Math.round(minutes) : null,
    distanceKm,
    socUsedPct,
    energyKwh,
    consumptionKwhPer100Km: consumptionOf(energyKwh, distanceKm),
    rangeUsedKm: fall(open.displayed_range_km, close.displayed_range_km),
    end: position(close),
  }
}

export function buildTrips(readings: RangeObservation[], batteryKwh: number | null): Trip[] {
  const ordered = readings
    .filter((row) => row.trigger_event === CONNECT || row.trigger_event === DISCONNECT)
    .sort((a, b) => Date.parse(a.observed_at) - Date.parse(b.observed_at))

  const trips: Trip[] = []
  let open: RangeObservation | null = null
  for (const row of ordered) {
    if (row.trigger_event === CONNECT) {
      // A connect while one is open means the earlier drive never saw its disconnect
      // (the phone was out of signal, or the shortcut did not run): it is dropped, and
      // this one starts the next trip.
      open = row
    } else if (open !== null) {
      trips.push(finished(open, row, batteryKwh))
      open = null
    }
  }
  if (open !== null) trips.push(started(open))
  return trips.reverse()
}

// Pooled over the trips that have a figure: total energy over total distance, so a long
// drive weighs more than a short one. Null when no trip has a figure.
export function buildConsumption(trips: Trip[]): Consumption | null {
  const measured = trips.filter(
    (trip) => trip.consumptionKwhPer100Km !== null && trip.energyKwh !== null && trip.distanceKm !== null,
  )
  if (measured.length === 0) return null
  const distanceKm = measured.reduce((sum, trip) => sum + (trip.distanceKm ?? 0), 0)
  const energyKwh = measured.reduce((sum, trip) => sum + (trip.energyKwh ?? 0), 0)
  return {
    kwhPer100Km: roundToTenth((energyKwh / distanceKm) * 100),
    tripCount: measured.length,
    distanceKm,
    energyKwh: Math.round(energyKwh * 100) / 100,
  }
}

export type BydConsumption = {
  kwhPer100Km: number
  observedAt: string
}

// Newest observation with BYD's own recent energy consumption figure (atto/35), or null.
export function latestBydConsumption(observations: RangeObservation[]): BydConsumption | null {
  for (const row of observations) {
    if (row.byd_consumption_kwh_per_100km !== null) {
      return { kwhPer100Km: row.byd_consumption_kwh_per_100km, observedAt: row.observed_at }
    }
  }
  return null
}
