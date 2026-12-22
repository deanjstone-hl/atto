import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The vendored link check reads the frontend registry's links.json from the deanjstone-hl owner
// directly. The deanjstone owner only reaches it through a redirect, which a publish under the new
// owner would break. This pins the URL the script fetches.

const root = join(import.meta.dirname, '..')
const script = readFileSync(join(root, 'scripts/link-check.sh'), 'utf8')

describe('link-check upstream', () => {
  it('reads links.json from deanjstone-hl, not through the old owner', () => {
    expect(script).toContain(
      'https://raw.githubusercontent.com/deanjstone-hl/frontend/main/registry/links/links.json',
    )
    expect(script).not.toContain('githubusercontent.com/deanjstone/frontend')
  })
})
