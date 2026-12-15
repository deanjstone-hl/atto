import { describe, expect, it } from 'vitest'
import { timeLeft } from './time-left.ts'

const base = { socPct: 50, powerKw: 1.6, bydMinutesToFull: null, batteryKwh: 43.2 }

describe('timeLeft', () => {
  it('uses the time to full that BYD sent, as BYD', () => {
    expect(timeLeft({ ...base, bydMinutesToFull: 427 })).toEqual({ minutes: 427, source: 'byd' })
  })

  it('never reports less than zero from BYD', () => {
    expect(timeLeft({ ...base, bydMinutesToFull: -3 })).toEqual({ minutes: 0, source: 'byd' })
  })

  it('estimates from the charge still to add, the power and the battery when BYD sent no time', () => {
    // 50% of 43.2 kWh is 21.6 kWh; at 1.6 kW that is 13.5 h, which is 810 minutes.
    expect(timeLeft(base)).toEqual({ minutes: 810, source: 'estimate' })
  })

  it('is zero once the charge is at 100%', () => {
    expect(timeLeft({ ...base, socPct: 100 })).toEqual({ minutes: 0, source: 'estimate' })
  })

  it('gives no figure when there is no power to divide by', () => {
    expect(timeLeft({ ...base, powerKw: null })).toBeNull()
    expect(timeLeft({ ...base, powerKw: 0 })).toBeNull()
  })

  it('gives no estimate without the battery capacity', () => {
    expect(timeLeft({ ...base, batteryKwh: null })).toBeNull()
  })
})
