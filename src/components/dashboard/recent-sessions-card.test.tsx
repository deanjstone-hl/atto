// @vitest-environment happy-dom

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fixtureSessions } from '@/lib/dashboard/fixtures'
import { summariseSessions } from '@/lib/dashboard/shape'
import { RecentSessionsCard } from './recent-sessions-card'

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

async function render(overrides: Partial<(typeof fixtureSessions)[number]>) {
  const session = {
    ...fixtureSessions[0],
    started_at: '2026-12-01T09:00:00.000Z',
    ended_at: '2026-12-01T12:00:00.000Z',
    energy_kwh: 21.6,
    cost_cents: null,
    ...overrides,
  }
  await act(async () => root.render(<RecentSessionsCard sessions={summariseSessions([session])} />))
}

describe('RecentSessionsCard cost', () => {
  it('marks a tariff cost as estimated', async () => {
    await render({})
    expect(container.textContent).toContain('$5.88 · 27.2¢/kWh')
    expect(container.textContent).toContain('Estimated from tariff')
  })

  it('does not mark an entered cost', async () => {
    await render({ cost_cents: 432 })
    expect(container.textContent).toContain('$4.32 · 20.0¢/kWh')
    expect(container.textContent).not.toContain('Estimated')
  })

  it('does not call an estimate that rounds to nothing free', async () => {
    await render({ energy_kwh: 0.01 })
    expect(container.textContent).toContain('$0.00')
    expect(container.textContent).not.toContain('Free')
  })
})
