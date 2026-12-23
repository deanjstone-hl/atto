import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The vendored link check reads the frontend registry's links.json from the deanjstone owner
// directly, the repo's public home since the move. The old deanjstone-hl owner is no longer read.
// This pins the URL the script fetches.

const root = join(import.meta.dirname, '..')
const script = readFileSync(join(root, 'scripts/link-check.sh'), 'utf8')

describe('link-check upstream', () => {
  it('reads links.json from deanjstone/frontend, not the old owner', () => {
    expect(script).toContain(
      'https://raw.githubusercontent.com/deanjstone/frontend/main/registry/links/links.json',
    )
    expect(script).not.toContain('githubusercontent.com/deanjstone-hl/frontend')
  })
})
