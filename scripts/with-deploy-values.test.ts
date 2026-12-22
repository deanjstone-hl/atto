import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { templateKeys } from './render-wrangler.ts'

// atto/170: the deploy host reads its own Secrets Manager values, so no workflow holds a token.

const root = join(import.meta.dirname, '..')
const script = join(root, 'scripts/with-deploy-values.sh')
const CLOUDFLARE_KEYS = ['ATTO_CLOUDFLARE_API_TOKEN', 'ATTO_CLOUDFLARE_ACCOUNT_ID']
const KEYS = [...templateKeys(readFileSync(join(root, 'wrangler.jsonc'), 'utf8')), ...CLOUDFLARE_KEYS]
const valueOf = (key: string) => `value-of-${key.toLowerCase()}`

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'deploy-values-'))
  writeFileSync(join(home, '.bws_token'), 'BWS_ACCESS_TOKEN=stub-token\n')
})
afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

function run(args: string[], entries = KEYS.map((key) => ({ key, value: valueOf(key) })), env: Record<string, string> = {}) {
  const bin = join(home, 'bin')
  spawnSync('mkdir', ['-p', bin])
  writeFileSync(join(home, 'listing.json'), JSON.stringify(entries))
  writeFileSync(join(bin, 'bws'), '#!/bin/bash\n[ "$BWS_ACCESS_TOKEN" = stub-token ] || exit 1\ncat "$HOME/listing.json"\n')
  chmodSync(join(bin, 'bws'), 0o755)
  const result = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, ...env },
  })
  return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}` }
}

describe('scripts/with-deploy-values.sh', () => {
  it('--check says set for every value the deploy needs, and prints no value', () => {
    const result = run(['--check'])
    expect(result.status, result.output).toBe(0)
    for (const key of KEYS) expect(result.output).toContain(`${key}: set`)
    expect(result.output).not.toContain('value-of-')
  })

  it.each([
    ['missing', KEYS.slice(1).map((key) => ({ key, value: valueOf(key) }))],
    ['empty', KEYS.map((key, index) => ({ key, value: index === 0 ? ' ' : valueOf(key) }))],
    ['present twice', [...KEYS, KEYS[0]].map((key) => ({ key, value: valueOf(key) }))],
  ])('runs nothing when a value is %s, naming the key', (_case, entries) => {
    const result = run(['--', 'echo', 'ran'], entries)
    expect(result.status).toBe(1)
    expect(result.output).toContain(`${KEYS[0]}: not set`)
    expect(result.stdout).not.toContain('ran\n')
    expect(result.output).not.toContain('value-of-')
  })

  it('hands the command every value under the name it reads, and not the token', () => {
    const result = run(['--', 'env'], undefined, { BWS_ACCESS_TOKEN: 'stub-token' })
    expect(result.status, result.output).toBe(0)
    for (const key of KEYS) {
      expect(result.stdout).toContain(`${key.replace('ATTO_CLOUDFLARE_', 'CLOUDFLARE_')}=${valueOf(key)}\n`)
    }
    expect(result.stdout).not.toContain('BWS_ACCESS_TOKEN')
  })

  it('masks every value in GitHub Actions', () => {
    const result = run(['--', 'true'], undefined, { GITHUB_ACTIONS: 'true' })
    for (const key of KEYS) expect(result.stdout).toContain(`::add-mask::${valueOf(key)}\n`)
  })

  it('fails without a token', () => {
    rmSync(join(home, '.bws_token'))
    const result = run(['--check'])
    expect(result.status).toBe(1)
    expect(result.output).toContain('BWS_ACCESS_TOKEN')
  })

  it('refuses a call with neither --check nor a command', () => {
    expect(run([]).status).toBe(2)
  })
})
