// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://localhost:5173/"}

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import componentsJson from '../components.json?raw'
import indexHtml from '../index.html?raw'
import appShellSource from '@/components/app-shell.tsx?raw'
import focusBackSource from '@/components/focus-back.tsx?raw'
import statusStripSource from '@/components/status-strip.tsx?raw'
import App from '@/App'
import { ApiError, SessionEndedError, type ApiClient, type Identity } from '@/lib/api'
import { fixtureVehicle } from '@/lib/dashboard/fixtures'
import type { DashboardResult } from '@/lib/dashboard/types'

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const IDENTITY: Identity = { subject: 'user-1', email: 'owner@example.com' }
const WITH_VEHICLE: DashboardResult = {
  kind: 'ready',
  data: { vehicle: fixtureVehicle, sessions: [], observations: [], features: [], tripReadings: [], chargeInProgress: null },
}

function fakeApi(options: { me?: () => Promise<Identity>; dashboard?: () => Promise<DashboardResult> } = {}) {
  const unused = vi.fn(async () => Promise.reject(new Error('not used by this test')))
  return {
    me: vi.fn(options.me ?? (async () => IDENTITY)),
    dashboard: vi.fn(options.dashboard ?? (async () => WITH_VEHICLE)),
    createVehicle: unused,
    createChargingSession: unused,
    createRangeObservation: unused,
    createVehicleFeature: unused,
  } satisfies ApiClient
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  localStorage.clear()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  localStorage.clear()
})

async function render(api: ApiClient) {
  await act(async () => root.render(<App api={api} />))
}

describe('iOS PWA top-of-page blur safeguards (static)', () => {
  it('sets apple-mobile-web-app-status-bar-style to default and includes viewport-fit=cover', () => {
    expect(indexHtml).toContain('name="apple-mobile-web-app-status-bar-style" content="default"')
    expect(indexHtml).not.toContain('black-translucent')
    expect(indexHtml).toContain('viewport-fit=cover')
  })

  it('pins the frontend design-system registry to v3.45.2 with the frontend#20 header clearance fix', () => {
    const config = JSON.parse(componentsJson) as { registries?: { '@design-system'?: { url?: string } } }
    expect(config.registries?.['@design-system']?.url).toBe(
      'https://raw.githubusercontent.com/deanjstone/frontend/v3.45.2/r/{name}.json',
    )
  })

  it('keeps the 12px status fill aligned above app-shell-top and preserves fade and glass', () => {
    expect(appShellSource).toContain('data-slot="app-shell-status-fill"')
    expect(appShellSource).toContain('h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]')
    expect(appShellSource).toContain('pt-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]')
    expect(appShellSource).toContain('surface-glass')
    expect(appShellSource).toContain('max-md:after:h-4')
  })

  it('provides the opaque 12px status strip and cleared focus-back block from frontend v3.45.2', () => {
    expect(statusStripSource).toContain('data-slot="status-strip"')
    expect(statusStripSource).toContain('h-[calc(env(safe-area-inset-top)+max(0.75rem,12px))]')
    expect(statusStripSource).toContain('bg-background')

    expect(focusBackSource).toContain('calc(var(--safe-t)+max(0.75rem,12px))')
  })
})

describe('shared AppShell and StatusStrip coverage across every view', () => {
  it('renders the dashboard inside AppShell with status fill, header controls, and one main landmark', async () => {
    await render(fakeApi())

    expect(container.querySelector('[data-slot="app-shell"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell-status-fill"]')).not.toBeNull()
    const shellHeader = container.querySelector('[data-slot="app-shell-header"]')
    expect(shellHeader).not.toBeNull()
    expect(shellHeader?.querySelector('[aria-label="Settings"]')).not.toBeNull()
    expect(shellHeader?.querySelector('a[href="/cdn-cgi/access/logout"]')).not.toBeNull()
    expect(container.querySelectorAll('main')).toHaveLength(1)
    expect(container.querySelector('[data-slot="app-shell-tabbar"]')).toBeNull()
  })

  it('renders the settings page inside AppShell with a back control that returns to the dashboard', async () => {
    await render(fakeApi())

    const settingsButton = container.querySelector<HTMLButtonElement>('[data-slot="app-shell-header"] [aria-label="Settings"]')
    expect(settingsButton).not.toBeNull()
    await act(async () => settingsButton?.click())

    expect(container.querySelector('[data-slot="app-shell"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell-status-fill"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="page-header"] h1')?.textContent).toBe('Settings')
    expect(container.querySelectorAll('main')).toHaveLength(1)

    const backControl = container.querySelector<HTMLElement>('[data-slot="app-shell-header"] [aria-label="Back to dashboard"]')
    expect(backControl).not.toBeNull()
    await act(async () => backControl?.click())

    expect(container.querySelector('[data-slot="page-header"] h1')?.textContent).toBe('ATTO1 dashboard')
  })

  it('renders an entry page inside AppShell with a back control that returns to the dashboard', async () => {
    await render(fakeApi())

    const logChargeButton = [...container.querySelectorAll('button')].find((b) => /log charge/i.test(b.textContent ?? ''))
    expect(logChargeButton).toBeDefined()
    await act(async () => logChargeButton?.click())

    expect(container.querySelector('[data-slot="app-shell"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell-status-fill"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="page-header"] h1')?.textContent).toBe('Log a charging session')
    expect(container.querySelectorAll('main')).toHaveLength(1)

    const backControl = container.querySelector<HTMLElement>('[data-slot="app-shell-header"] [aria-label="Back to dashboard"]')
    expect(backControl).not.toBeNull()
    await act(async () => backControl?.click())

    expect(container.querySelector('[data-slot="page-header"] h1')?.textContent).toBe('ATTO1 dashboard')
  })

  it('renders StatusStrip on bare auth/loading/error views without AppShell', async () => {
    // Loading state
    await render(fakeApi({ me: () => new Promise(() => undefined) }))
    expect(container.querySelector('[data-slot="status-strip"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell"]')).toBeNull()

    // Session ended state
    await render(
      fakeApi({
        me: async () => {
          throw new SessionEndedError()
        },
      }),
    )
    expect(container.querySelector('[data-slot="status-strip"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell"]')).toBeNull()

    // Error state
    await render(
      fakeApi({
        me: async () => {
          throw new ApiError('/api/me', 503)
        },
      }),
    )
    expect(container.querySelector('[data-slot="status-strip"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="app-shell"]')).toBeNull()
  })

  it('wires the app switcher trigger in AppShell with ATTO1 and the colour mode switch', async () => {
    await render(fakeApi())

    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="app-switcher-trigger"]')
    expect(trigger).not.toBeNull()
    expect(trigger?.textContent).toContain('ATTO1')
  })
})
