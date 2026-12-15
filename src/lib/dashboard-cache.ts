import type { DashboardResult } from './dashboard/types'

const KEY = 'atto1.dashboard.v1'

export type CachedDashboard = {
  savedAt: string
  result: DashboardResult
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export function saveDashboardCache(result: DashboardResult, now = new Date()): void {
  const store = storage()
  if (!store) return
  const value: CachedDashboard = { savedAt: now.toISOString(), result }
  try {
    store.setItem(KEY, JSON.stringify(value))
  } catch {
    // Storage can be full or unavailable; the live app still works.
  }
}

export function readDashboardCache(): CachedDashboard | null {
  const store = storage()
  if (!store) return null
  try {
    const raw = store.getItem(KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CachedDashboard>
    if (typeof parsed.savedAt !== 'string' || !parsed.result || typeof parsed.result !== 'object') return null
    const savedAt = new Date(parsed.savedAt)
    if (Number.isNaN(savedAt.getTime())) return null
    return { savedAt: parsed.savedAt, result: parsed.result as DashboardResult }
  } catch {
    return null
  }
}

export function clearDashboardCache(): void {
  const store = storage()
  if (!store) return
  try {
    store.removeItem(KEY)
  } catch {
    // ignore
  }
}

export function formatCacheAge(savedAt: string, now = new Date()): string {
  const ms = now.getTime() - new Date(savedAt).getTime()
  if (!Number.isFinite(ms) || ms < 0) return 'just now'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`
  const days = Math.floor(hours / 24)
  return `${days} day${days === 1 ? '' : 's'} ago`
}
