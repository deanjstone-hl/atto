// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest'

import { clearDashboardCache, formatCacheAge, readDashboardCache, saveDashboardCache } from './dashboard-cache'
import type { DashboardResult } from './dashboard/types'

const result: DashboardResult = {
  kind: 'ready',
  data: {
    vehicle: null,
    sessions: [],
    observations: [],
    features: [],
    tripReadings: [],
    chargeInProgress: null,
  },
}

afterEach(() => {
  localStorage.clear()
})

describe('dashboard cache', () => {
  it('saves and reads the last dashboard result', () => {
    saveDashboardCache(result, new Date('2026-12-15T00:00:00.000Z'))

    expect(readDashboardCache()).toEqual({
      savedAt: '2026-12-15T00:00:00.000Z',
      result,
    })
  })

  it('returns null when nothing is cached', () => {
    expect(readDashboardCache()).toBeNull()
  })

  it('returns null for invalid cached data', () => {
    localStorage.setItem('atto1.dashboard.v1', '{not json')
    expect(readDashboardCache()).toBeNull()

    localStorage.setItem('atto1.dashboard.v1', JSON.stringify({ savedAt: 'nope', result }))
    expect(readDashboardCache()).toBeNull()
  })

  it('clears the cached result', () => {
    saveDashboardCache(result)
    clearDashboardCache()
    expect(readDashboardCache()).toBeNull()
  })
})

describe('formatCacheAge', () => {
  it('formats recent ages', () => {
    const now = new Date('2026-12-15T01:00:00.000Z')
    expect(formatCacheAge('2026-12-15T00:59:30.000Z', now)).toBe('just now')
    expect(formatCacheAge('2026-12-15T00:58:00.000Z', now)).toBe('2 minutes ago')
    expect(formatCacheAge('2026-12-15T00:00:00.000Z', now)).toBe('1 hour ago')
    expect(formatCacheAge('2026-12-13T01:00:00.000Z', now)).toBe('2 days ago')
  })
})
