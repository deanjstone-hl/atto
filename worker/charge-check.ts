// What the "Charge check" Shortcut gets back from `POST /api/collect/trigger` with `manual`
// (atto/43): the latest reading the database holds, so the phone can show it at once while the
// collector reads the car. It is a read of the caller's own rows, and it never selects a
// position: latitude and longitude are not in any query here.

import type { ChargeProgress } from '../src/lib/data-model/types'
import type { D1Like } from './d1'
import { OPEN_CHARGE_SQL } from './open-charge'

export type ChargeCheck = {
  soc_pct: number | null
  range_km: number | null
  // When the car took the reading, not when the Worker answered.
  read_at: string | null
  charging: boolean
  charge_started_at: string | null
  // kWh put in so far; null when no battery capacity is configured.
  charge_energy_kwh: number | null
}

const NOTHING_YET: ChargeCheck = {
  soc_pct: null,
  range_km: null,
  read_at: null,
  charging: false,
  charge_started_at: null,
  charge_energy_kwh: null,
}

export async function loadChargeCheck(db: D1Like, userId: string): Promise<ChargeCheck> {
  const latest = await db
    .prepare(
      `select vehicle_id, soc_pct, displayed_range_km, observed_at from range_observations
       where user_id = ?1 order by observed_at desc limit 1`,
    )
    .bind(userId)
    .first<{ vehicle_id: string; soc_pct: number; displayed_range_km: number; observed_at: string }>()
  if (latest === null) return NOTHING_YET

  const progress = await db
    .prepare(OPEN_CHARGE_SQL)
    .bind(userId, latest.vehicle_id)
    .first<ChargeProgress>()

  return {
    soc_pct: latest.soc_pct,
    range_km: latest.displayed_range_km,
    read_at: latest.observed_at,
    charging: progress !== null,
    charge_started_at: progress?.started_at ?? null,
    charge_energy_kwh: progress?.energy_kwh ?? null,
  }
}
