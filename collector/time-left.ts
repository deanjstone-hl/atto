// Time left on a charge (atto/34). BYD's realtime read gives the car's own time to full when it
// has one; that is used as it stands. Otherwise the time is worked out from the power, the battery
// capacity and the charge still to add, and the caller labels it as an estimate.

export const CHARGE_TARGET_PCT = 100

export type TimeLeft = { minutes: number; source: 'byd' | 'estimate' }

export type TimeLeftInput = {
  socPct: number
  powerKw: number | null
  bydMinutesToFull: number | null
  batteryKwh: number | null
}

export function timeLeft(input: TimeLeftInput): TimeLeft | null {
  if (input.bydMinutesToFull !== null) {
    return { minutes: Math.max(0, Math.round(input.bydMinutesToFull)), source: 'byd' }
  }
  if (input.powerKw === null || input.powerKw <= 0 || input.batteryKwh === null) return null
  const remainingKwh = (Math.max(0, CHARGE_TARGET_PCT - input.socPct) / 100) * input.batteryKwh
  return { minutes: Math.round((remainingKwh / input.powerKw) * 60), source: 'estimate' }
}
