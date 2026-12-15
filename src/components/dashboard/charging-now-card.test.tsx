// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fixtureChargeInProgress } from '@/lib/dashboard/fixtures'
import { buildChargingNow } from '@/lib/dashboard/shape'
import { ChargingNowCard } from './charging-now-card'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
})

async function render(charge: Parameters<typeof buildChargingNow>[0]) {
  await act(async () => root.render(<ChargingNowCard charge={buildChargingNow(charge)} />))
}

describe('ChargingNowCard', () => {
  it('renders nothing when no charge is in progress', async () => {
    await render(null)
    expect(container.innerHTML).toBe('')
  })

  it('shows the start, both charge levels, energy so far and elapsed time', async () => {
    await render(fixtureChargeInProgress)
    const text = container.textContent ?? ''
    expect(text).toContain('Charging now')
    expect(text).toContain('40%')
    expect(text).toContain('64%')
    expect(text).toContain('9.3 kWh')
    expect(text).toContain('1h 30m')
  })

  it('shows the charge power and the time left, and says when that time is an estimate (atto/34)', async () => {
    await render({ ...fixtureChargeInProgress, power_kw: 1.6, time_left_minutes: 810, time_left_source: 'estimate' })
    const text = container.textContent ?? ''
    expect(text).toContain('1.6 kW')
    expect(text).toContain('Time left')
    expect(text).toContain('13h 30m')
    expect(text).toContain('estimate')
  })

  it('does not call BYD\'s own time to full an estimate', async () => {
    await render({ ...fixtureChargeInProgress, power_kw: 1.6, time_left_minutes: 427, time_left_source: 'byd' })
    const text = container.textContent ?? ''
    expect(text).toContain('7h 7m')
    expect(text).not.toContain('estimate')
  })

  it('shows a dash for the power and time left when the poll had neither', async () => {
    await render({ ...fixtureChargeInProgress, power_kw: null, time_left_minutes: null, time_left_source: null })
    const text = container.textContent ?? ''
    expect(text).toContain('Time left')
    expect(text).toContain('—')
  })

  it('shows a dash for energy when the collector has no battery capacity', async () => {
    await render({ ...fixtureChargeInProgress, energy_kwh: null })
    expect(container.textContent).toContain('Energy so far')
    expect(container.textContent).toContain('—')
  })

  it('says the figures are as of the last poll, not the time of rendering', async () => {
    await render(fixtureChargeInProgress)
    expect(container.textContent).toContain('As of')
  })
})
