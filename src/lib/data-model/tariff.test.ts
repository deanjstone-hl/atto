import { describe, expect, it } from 'vitest'
import { HOME_TARIFFS, homeTariffAt, type HomeTariff } from './tariff'

describe('homeTariffAt', () => {
  it('has the Origin general usage rate from 16 Nov 2026', () => {
    expect(homeTariffAt('2026-12-01T09:00:00.000Z')).toMatchObject({ centsPerKwh: 27.203, currency: 'AUD' })
  })

  it('starts at midnight Sydney time (13:00 UTC the day before)', () => {
    expect(homeTariffAt('2026-11-15T12:59:59.999Z')).toBeNull()
    expect(homeTariffAt('2026-11-15T13:00:00.000Z')?.centsPerKwh).toBe(27.203)
  })

  it('takes the latest row in force, so a later rate does not reprice earlier charges', () => {
    const later: HomeTariff = { from: '2027-07-01T00:00:00+10:00', centsPerKwh: 30, currency: 'AUD' }
    const tariffs = [later, ...HOME_TARIFFS]
    expect(homeTariffAt('2027-06-30T13:59:59.000Z', tariffs)?.centsPerKwh).toBe(27.203)
    expect(homeTariffAt('2027-06-30T14:00:00.000Z', tariffs)?.centsPerKwh).toBe(30)
  })
})
