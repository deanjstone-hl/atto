import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// listen-byd.py (atto/8) holds one BYD push connection and prints whether the car is charging
// each time a push says so. Like the reader, it only reads: ADR-006, Amendment 2.
const source = readFileSync(join(import.meta.dirname, 'listen-byd.py'), 'utf8')
const code = source
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n')

describe('listen-byd.py source', () => {
  it('calls only get_vehicles, ensure_session and login on the pybyd client', () => {
    const calls = [...code.matchAll(/\bclient\.([a-z_]+)\(/g)].map((match) => match[1])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.filter((name) => !['get_vehicles', 'ensure_session', 'login'].includes(name))).toEqual([])
  })

  // `lock` and `unlock` are the car's remote commands: a call or a name, not the word in prose,
  // since the collector's file lock (flock, ATTO1_LOCK_FILE) is not one.
  it.each(['lock', 'unlock'])('never calls the remote command %s', (name) => {
    expect(code).not.toMatch(new RegExp(`(\\.|["'])${name}\\b`))
  })

  it.each([
    'start_climate',
    'flash_lights',
    'find_car',
    'start_charging',
    'stop_charging',
    'RemoteCommand',
    'set_',
    'verify_command_access',
    'control_password',
    'control_pin',
    'get_gps_info',
    'get_vehicle_realtime',
  ])('never mentions %s', (name) => {
    expect(code).not.toContain(name)
  })

  it('turns MQTT push on', () => {
    expect(code).toMatch(/mqtt_enabled\s*=\s*True/)
  })

  it('does not print credentials, the VIN or the position', () => {
    expect(code).not.toMatch(/print\([^)]*(password|username|latitude|longitude|vin)/i)
  })
})

// Run it against a stand-in for pybyd (no network, no account). The stand-in delivers the
// events in STUB_EVENTS to the on_mqtt_event callback once the listener is idle, as pybyd does
// from its MQTT runtime, and ends the run at the first session refresh.
const STUB = `
import json
import os

class BydAuthenticationError(Exception):
    code = ""

class Paho:
    def __init__(self, connected): self.connected = connected
    def is_connected(self): return self.connected

class Runtime:
    def __init__(self, connected): self._client = Paho(connected)

class Vehicle:
    vin = "STUBVIN"

class OtherVehicle:
    vin = "OTHERVIN"

class BydClient:
    def __init__(self, config, on_mqtt_event=None, on_mqtt_connect=None):
        assert config["mqtt_enabled"] is True
        self.callback = on_mqtt_event
        self.connect_callback = on_mqtt_connect
        self.logged_in = 0
        if os.environ.get("STUB_CONNECTED") is not None:
            self._mqtt_runtime = Runtime(os.environ["STUB_CONNECTED"] == "1")
    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return None
    async def get_vehicles(self):
        if os.environ.get("STUB_LOGIN_REFUSED"):
            error = BydAuthenticationError("refused")
            error.code = os.environ["STUB_LOGIN_REFUSED"]
            raise error
        return [OtherVehicle(), Vehicle()] if os.environ.get("STUB_TWO_VEHICLES") else [Vehicle()]
    async def login(self):
        self.logged_in += 1
        import sys
        print("stub: login", file=sys.stderr, flush=True)
        if os.environ.get("STUB_EVENTS_ON_LOGIN"):
            for event, vin, data in json.loads(os.environ.get("STUB_EVENTS", "[]")):
                self.callback(event, vin, data)
    async def ensure_session(self):
        if self.connect_callback and os.environ.get("STUB_CONNECT_CALLBACK"):
            self.connect_callback()
        if not os.environ.get("STUB_EVENTS_ON_LOGIN"):
            for event, vin, data in json.loads(os.environ.get("STUB_EVENTS", "[]")):
                self.callback(event, vin, data)
        raise SystemExit(0)

class BydConfig:
    @staticmethod
    def from_env(**overrides): return overrides
`

function run(events: unknown[], env: Record<string, string> = {}, input?: string) {
  const root = mkdtempSync(join(tmpdir(), 'listen-byd-'))
  try {
    mkdirSync(join(root, 'pybyd'))
    writeFileSync(join(root, 'pybyd', '__init__.py'), STUB)
    writeFileSync(join(root, 'pybyd', 'exceptions.py'), 'from pybyd import BydAuthenticationError\n')
    const script = join(import.meta.dirname, 'listen-byd.py')
    return spawnSync(
      'python3',
      ['-I', '-c', `import sys, runpy; sys.path.insert(0, sys.argv[1]); sys.argv = ['listen-byd.py']; runpy.run_path(${JSON.stringify(script)}, run_name='__main__')`, root],
      {
        encoding: 'utf8',
        ...(input === undefined ? {} : { input }),
        env: { ...process.env, ATTO1_PUSH_REFRESH_SECONDS: '0.01', STUB_EVENTS: JSON.stringify(events), ...env },
      },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const printed = (stdout: string) => stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line))
const reports = (stdout: string) => printed(stdout).filter((line) => 'mqtt' in line).map((line) => line.mqtt)

describe('listen-byd.py', { timeout: 30_000 }, () => {
  it('prints charging true for a push whose chargeState is 1, and false for 0', () => {
    const result = run([
      ['vehicleInfo', 'STUBVIN', { chargeState: 1, elecPercent: 50 }],
      ['vehicleInfo', 'STUBVIN', { chargeState: 0, elecPercent: 51 }],
    ])
    expect(result.status).toBe(0)
    expect(printed(result.stdout)).toEqual([{ charging: true }, { charging: false }])
  })

  it('counts the idle value 15 as not charging', () => {
    expect(printed(run([['vehicleInfo', 'STUBVIN', { chargeState: 15 }]]).stdout)).toEqual([{ charging: false }])
  })

  it('reads the charge section of a partial push', () => {
    const result = run([
      ['vehicleStatusPush', 'STUBVIN', { chargeStatusDto: { chargingState: 1, soc: 40 } }],
      ['smartCharge', 'STUBVIN', { chargingState: 0 }],
    ])
    expect(printed(result.stdout)).toEqual([{ charging: true }, { charging: false }])
  })

  it.each([
    ['a push with no charge field', { elecPercent: 50 }],
    ['an unknown charge state (-1)', { chargeState: -1 }],
    ['a charge state that is not a number', { chargeState: 'on' }],
    ['a payload that is not an object', 'x'],
  ])('prints nothing for %s', (_label, data) => {
    expect(run([['vehicleInfo', 'STUBVIN', data]]).stdout).toBe('')
  })

  it('ignores a push for another vehicle on the account', () => {
    const result = run(
      [
        ['vehicleInfo', 'OTHERVIN', { chargeState: 1 }],
        ['vehicleInfo', 'STUBVIN', { chargeState: 0 }],
      ],
      { STUB_TWO_VEHICLES: '1', ATTO1_VIN: 'STUBVIN' },
    )
    expect(printed(result.stdout)).toEqual([{ charging: false }])
  })

  it('names no VIN on stdout or stderr', () => {
    const result = run([['vehicleInfo', 'STUBVIN', { chargeState: 1 }]])
    expect(result.stdout + result.stderr).not.toContain('STUBVIN')
  })

  // atto/20: the listener logged only "listening" for 70 minutes, so a missed charge stop could
  // not be told from a silent channel. Each push for our car is logged, with no VIN or payload.
  it('logs each push for our car on stderr as push: charging=<state>, with no VIN or payload', () => {
    const result = run([
      ['vehicleInfo', 'STUBVIN', { chargeState: 1, elecPercent: 50 }],
      ['vehicleInfo', 'STUBVIN', { elecPercent: 51 }],
      ['vehicleInfo', 'STUBVIN', { chargeState: 0 }],
    ])
    expect(result.stderr.match(/^push: charging=.*$/gm)).toEqual([
      'push: charging=true',
      'push: charging=none',
      'push: charging=false',
    ])
    expect(result.stderr).not.toContain('elecPercent')
    expect(result.stderr).not.toContain('STUBVIN')
  })

  it('does not log a push for another vehicle', () => {
    const result = run([['vehicleInfo', 'OTHERVIN', { chargeState: 1 }]], { STUB_TWO_VEHICLES: '1', ATTO1_VIN: 'STUBVIN' })
    expect(result.stderr).not.toContain('push: charging')
  })

  it('explains a login refused with 3008 and prints nothing', () => {
    const result = run([], { STUB_LOGIN_REFUSED: '3008' })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('3008')
    expect(result.stderr).not.toContain('Traceback')
  })

  // atto/40: BYD allows one session per account, so each reader login ends the listener's. push.ts
  // writes `relogin` to stdin after a run; the listener signs in again, under the collector lock.
  it('signs in again when push.ts writes relogin on stdin', () => {
    const result = run([], { ATTO1_PUSH_REFRESH_SECONDS: '2', STUB_EXIT_AFTER_LOGIN: '1' }, 'relogin\n')
    expect(result.status).toBe(0)
    expect(result.stderr.match(/^stub: login$/gm)).toHaveLength(1)
    expect(result.stderr).toMatch(/signed in again/)
  })

  it('ignores a stdin line that is not relogin', () => {
    const result = run([], { ATTO1_PUSH_REFRESH_SECONDS: '0.5' }, 'hello\n')
    expect(result.stderr).not.toContain('stub: login')
  })

  it('reports its subscription after a sign-in: connection, counts and the sign-in age, no VIN', () => {
    const result = run(
      [['vehicleInfo', 'STUBVIN', { chargeState: 1 }]],
      { ATTO1_PUSH_REFRESH_SECONDS: '2', STUB_EXIT_AFTER_LOGIN: '1', STUB_CONNECTED: '1' },
      'relogin\n',
    )
    const [last] = reports(result.stdout).slice(-1)
    expect(last).toMatchObject({ connected: true, connects: 0 })
    expect(typeof last.login_age_s).toBe('number')
    expect(result.stdout + result.stderr).not.toContain('STUBVIN')
  })

  it('says the connection is not up when pybyd reports it down, and unknown when it cannot say', () => {
    const down = run([], { ATTO1_PUSH_REFRESH_SECONDS: '2', STUB_EXIT_AFTER_LOGIN: '1', STUB_CONNECTED: '0' }, 'relogin\n')
    expect(reports(down.stdout).slice(-1)[0].connected).toBe(false)
    const unknown = run([], { ATTO1_PUSH_REFRESH_SECONDS: '2', STUB_EXIT_AFTER_LOGIN: '1' }, 'relogin\n')
    expect(reports(unknown.stdout).slice(-1)[0].connected).toBeNull()
  })

  it('counts every push it hears, for any car, and those for ours', () => {
    const result = run(
      [
        ['vehicleInfo', 'OTHERVIN', { chargeState: 1 }],
        ['vehicleInfo', 'STUBVIN', { chargeState: 1 }],
        ['vehicleInfo', 'STUBVIN', { elecPercent: 5 }],
      ],
      { ATTO1_PUSH_REFRESH_SECONDS: '2', STUB_TWO_VEHICLES: '1', ATTO1_VIN: 'STUBVIN', STUB_EXIT_AFTER_LOGIN: '1', STUB_EVENTS_ON_LOGIN: '1' },
      'relogin\n',
    )
    expect(reports(result.stdout).slice(-1)[0]).toMatchObject({ events: 3, ours: 2 })
  })

  it('reports when pybyd says the push channel connected, counting each connect', () => {
    const result = run([], { STUB_CONNECT_CALLBACK: '1', STUB_CONNECTED: '1' })
    expect(reports(result.stdout)[0]).toMatchObject({ connected: true, connects: 1 })
  })

  it('does not sign in while another run holds the collector lock, and says so', () => {
    const root = mkdtempSync(join(tmpdir(), 'listen-lock-'))
    const lock = join(root, 'collector.lock')
    const holder = spawn('flock', [lock, 'sleep', '30'], { stdio: 'ignore' })
    try {
      // Give flock a moment to take the lock before the listener asks for it.
      spawnSync('sleep', ['0.5'])
      const result = run([], { ATTO1_PUSH_REFRESH_SECONDS: '2', ATTO1_LOCK_FILE: lock, ATTO1_PUSH_LOCK_WAIT_SECONDS: '0.3' }, 'relogin\n')
      expect(result.stderr).not.toContain('stub: login')
      expect(result.stderr).toMatch(/lock .*busy|skipped/)
    } finally {
      holder.kill()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('signs in under the lock when it is free', () => {
    const root = mkdtempSync(join(tmpdir(), 'listen-lock-'))
    try {
      const lock = join(root, 'collector.lock')
      const result = run([], { ATTO1_PUSH_REFRESH_SECONDS: '2', ATTO1_LOCK_FILE: lock, STUB_EXIT_AFTER_LOGIN: '1' }, 'relogin\n')
      expect(result.stderr).toContain('stub: login')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
