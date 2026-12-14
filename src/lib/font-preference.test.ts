// @vitest-environment happy-dom
// @vitest-environment-options {"url":"http://localhost:5173/"}

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  DEFAULT_FONT,
  FONT_COOKIE_NAME,
  FONTS,
  applyFont,
  fontInitScript,
  parseFont,
  readFont,
  setFont,
} from './font-preference'

beforeEach(() => {
  localStorage.clear()
  document.cookie = `${FONT_COOKIE_NAME}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/`
  document.documentElement.removeAttribute('data-font')
})

afterEach(() => {
  localStorage.clear()
  document.documentElement.removeAttribute('data-font')
})

describe('font preference', () => {
  it('offers IBM Plex Sans (default) and Aspekta + Azeret Mono', () => {
    expect(FONTS).toEqual(['default', 'aspekta'])
    expect(DEFAULT_FONT).toBe('default')
  })

  it('parses unknown values as the default', () => {
    expect(parseFont('aspekta')).toBe('aspekta')
    expect(parseFont('default')).toBe('default')
    expect(parseFont('comic-sans')).toBe('default')
    expect(parseFont(null)).toBe('default')
  })

  it('applies the aspekta attribute and removes it for the default', () => {
    applyFont('aspekta')
    expect(document.documentElement.dataset.font).toBe('aspekta')

    applyFont('default')
    expect(document.documentElement.dataset.font).toBeUndefined()
  })

  it('persists the choice and reads it back', () => {
    setFont('aspekta')
    expect(document.documentElement.dataset.font).toBe('aspekta')
    expect(readFont()).toBe('aspekta')
    expect(localStorage.getItem(FONT_COOKIE_NAME)).toBe('aspekta')

    setFont('default')
    expect(document.documentElement.dataset.font).toBeUndefined()
    expect(readFont()).toBe('default')
  })
})

describe('font init script', () => {
  it('applies the stored font before first paint', () => {
    localStorage.setItem(FONT_COOKIE_NAME, 'aspekta')
    // oxlint-disable-next-line typescript/no-implied-eval -- the test must execute the inline head script
    new Function(fontInitScript())()

    expect(document.documentElement.dataset.font).toBe('aspekta')
  })

  it('leaves the default font when nothing is stored', () => {
    // oxlint-disable-next-line typescript/no-implied-eval -- the test must execute the inline head script
    new Function(fontInitScript())()

    expect(document.documentElement.dataset.font).toBeUndefined()
  })
})
