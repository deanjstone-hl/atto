// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://localhost:5173/"}

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import indexHtml from '../index.html?raw'
import { fontInitScript } from './lib/font-preference'

function inlineHeadScripts() {
  const head = indexHtml.match(/<head>([\s\S]*?)<\/head>/)?.[1] ?? ''
  return [...head.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1])
}

function runFontInitScript() {
  const script = inlineHeadScripts().find((value) => value.includes('ds-font'))
  // oxlint-disable-next-line typescript/no-implied-eval -- the test must execute index.html's inline head script
  new Function(script ?? '')()
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-font')
})

afterEach(() => localStorage.clear())

describe('index.html font bootstrap', () => {
  it('inlines the registry fontInitScript in <head>, unchanged', () => {
    expect(inlineHeadScripts()).toContain(fontInitScript())
  })

  it('applies the stored Aspekta choice before the app mounts', () => {
    localStorage.setItem('ds-font', 'aspekta')
    runFontInitScript()

    expect(document.documentElement.dataset.font).toBe('aspekta')
  })

  it('leaves the default IBM Plex Sans when nothing is stored', () => {
    runFontInitScript()

    expect(document.documentElement.dataset.font).toBeUndefined()
  })
})
