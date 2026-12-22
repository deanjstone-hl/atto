import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkWorkflows } from './public-safe-rules.ts'

// This repository is public, so a pull request from a fork runs the workflows on its behalf. These
// pin what keeps that safe: only GitHub-hosted runners, no `pull_request_target`, no action from a
// private repository, and no secret in a workflow a pull request can start. GitHub: secure-use
// ("self-hosted runners should almost never be used for public repositories"; forks get no secrets).

const root = join(import.meta.dirname, '..')
const workflowDir = join(root, '.github/workflows')
const workflows = readdirSync(workflowDir)
  .filter((name) => name.endsWith('.yml'))
  .map((name) => {
    const text = readFileSync(join(workflowDir, name), 'utf8')
    // Comment lines explain a workflow and may name what it avoids; only code counts.
    return { name, text, code: text.replace(/^\s*#.*$/gm, '') }
  })

// Two workflows may use the homelab runner: deploy.yml's deploy job (atto/170) and the one that installs the BYD collector on that host
// (atto/18). A self-hosted job in a public repository is safe only when no fork can start it, so it
// must trigger on a push to `deploy` or a dispatch and nothing else (argus-config trunk-readiness
// point 5), and hold no secret.
const HOMELAB_WORKFLOW = 'install-homelab.yml'
const SELF_HOSTED = [HOMELAB_WORKFLOW, 'deploy.yml']

describe.each(workflows)('.github/workflows/$name', ({ name, code }) => {
  it.skipIf(SELF_HOSTED.includes(name))('runs on ubuntu-latest only: no self-hosted runner, no variable that could pick one', () => {
    const runsOn = [...code.matchAll(/^\s*runs-on:\s*(.+)$/gm)].map((match) => match[1].trim())
    expect(runsOn.length).toBeGreaterThan(0)
    expect(runsOn.filter((value) => value !== 'ubuntu-latest')).toEqual([])
    expect(code).not.toMatch(/CI_RUNS_ON|runner\.environment|self-hosted/)
  })

  it('never uses pull_request_target', () => {
    expect(code).not.toContain('pull_request_target')
  })

  it('uses no action or workflow from a private repository of the owner', () => {
    const uses = [...code.matchAll(/uses:\s*([^\s#]+)/g)].map((match) => match[1])
    expect(uses.filter((value) => value.startsWith('deanjstone/'))).toEqual([])
  })
})

describe(`.github/workflows/${HOMELAB_WORKFLOW}, the collector install job`, () => {
  const homelab = workflows.find(({ name }) => name === HOMELAB_WORKFLOW)!

  it('exists and uses the homelab runner for the install job only', () => {
    expect(homelab).toBeDefined()
    const runsOn = [...homelab.code.matchAll(/^\s*runs-on:\s*(.+)$/gm)].map((match) => match[1].trim())
    expect(runsOn).toEqual(['[self-hosted, homelab, deploy]'])
    expect(homelab.code).not.toMatch(/CI_RUNS_ON|runner\.environment/)
  })

  it('no other workflow names a self-hosted runner', () => {
    expect(workflows.filter(({ name, code }) => !SELF_HOSTED.includes(name) && /self-hosted/.test(code))).toEqual([])
  })

  it('triggers only on a push to deploy or a dispatch, and holds no secret', () => {
    const triggers = homelab.code.match(/^on:\n((?: {2,}.*\n|\n)+)/m)?.[1] ?? ''
    expect([...triggers.matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1])).toEqual(['push', 'workflow_dispatch'])
    expect(triggers).toMatch(/branches: \[deploy\]/)
    expect(homelab.code).not.toMatch(/secrets\./)
    expect(homelab.code).toMatch(/permissions:\s*\n\s+contents: read/)
  })
})

describe('a workflow a pull request starts', () => {
  const pullRequestWorkflows = workflows.filter(({ code }) => /^\s{2}pull_request:/m.test(code))

  it('exists (ci.yml at least)', () => {
    expect(pullRequestWorkflows.map(({ name }) => name)).toContain('ci.yml')
  })

  it.each(pullRequestWorkflows)('$name uses no secret but the read-only GITHUB_TOKEN', ({ code }) => {
    const secrets = [...code.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1])
    expect(secrets.filter((secret) => secret !== 'GITHUB_TOKEN')).toEqual([])
    expect(code).toMatch(/permissions:\s*\n\s+contents: read/)
  })
})

describe('deploy.yml, the other self-hosted job (atto/170)', () => {
  const deploy = workflows.find(({ name }) => name === 'deploy.yml')!

  it('runs the checks on a hosted runner and only the deploy job on the homelab', () => {
    const runsOn = [...deploy.code.matchAll(/^\s*runs-on:\s*(.+)$/gm)].map((match) => match[1].trim())
    expect(runsOn).toEqual(['ubuntu-latest', '[self-hosted, homelab, deploy]'])
    expect(deploy.code).toContain('needs: verify')
  })

  it('holds no secret and no Secrets Manager token', () => {
    expect(deploy.code).not.toMatch(/secrets\.|sm-action|BWS_ACCESS_TOKEN/)
  })

  it('passes the strict argus rules, as every workflow here does', () => {
    expect(checkWorkflows(workflowDir, { forbidBwsToken: true })).toEqual([])
  })
})
