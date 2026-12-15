// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'

import { registerServiceWorker } from './pwa'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('registerServiceWorker', () => {
  it('does nothing when service workers are unavailable', () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
    Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
    expect(() => registerServiceWorker()).not.toThrow()
    if (original) Object.defineProperty(navigator, 'serviceWorker', original)
  })
})
