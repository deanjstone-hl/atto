import { useEffect, useState } from 'react'
import { SessionEndedError, type ApiClient } from '@/lib/api'
import { readDashboardCache, saveDashboardCache } from '@/lib/dashboard-cache'
import type { DashboardResult } from '@/lib/dashboard/types'

export type DashboardState =
  | { status: 'loading' }
  | { status: 'ready'; result: DashboardResult; cachedAt: string | null; stale: boolean }
  | { status: 'error'; message: string }

export function useDashboard(api: ApiClient): DashboardState {
  const [state, setState] = useState<DashboardState>({ status: 'loading' })

  useEffect(() => {
    let cancelled = false

    async function load() {
      try {
        const result = await api.dashboard()
        if (cancelled) return
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false
        const previous = readDashboardCache()
        if (offline && previous) {
          // SW may have served the cached response; keep the original saved age.
          setState({ status: 'ready', result, cachedAt: previous.savedAt, stale: true })
          return
        }
        saveDashboardCache(result)
        if (offline) {
          const cached = readDashboardCache()
          setState({ status: 'ready', result, cachedAt: cached?.savedAt ?? new Date().toISOString(), stale: true })
          return
        }
        setState({ status: 'ready', result, cachedAt: null, stale: false })
      } catch (error) {
        if (cancelled) return
        const cached = readDashboardCache()
        if (cached) {
          setState({ status: 'ready', result: cached.result, cachedAt: cached.savedAt, stale: true })
          return
        }
        if (error instanceof SessionEndedError) {
          setState({ status: 'error', message: error.message })
          return
        }
        const message = error instanceof Error ? error.message : String(error)
        setState({ status: 'error', message })
      }
    }

    void load()
    return () => {
      cancelled = true
    }
  }, [api])

  return state
}
