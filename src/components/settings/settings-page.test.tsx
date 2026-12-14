// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://localhost:5173/"}

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SettingsPage } from './settings-page'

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

describe('SettingsPage', () => {
  it('shows a Font setting with IBM Plex Sans (default) and Aspekta + Azeret Mono', async () => {
    const onFontChange = vi.fn()
    await act(async () => {
      root.render(<SettingsPage font="default" onFontChange={onFontChange} onClose={() => {}} />)
    })

    expect(container.textContent).toContain('Font')
    const options = [...container.querySelectorAll('[role="radio"]')]
    expect(options).toHaveLength(2)
    expect(options[0].textContent).toContain('IBM Plex Sans')
    expect(options[1].textContent).toContain('Aspekta + Azeret Mono')
    expect(options[0].getAttribute('aria-checked')).toBe('true')
    expect(options[1].getAttribute('aria-checked')).toBe('false')

    await act(async () => {
      ;(options[1] as HTMLButtonElement).click()
    })
    expect(onFontChange).toHaveBeenCalledWith('aspekta')
  })
})
