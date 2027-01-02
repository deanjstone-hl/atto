import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// The reader is the only code that talks to the BYD cloud, and ADR-006 says it only reads.
// These checks are static: CI never runs it, because it needs the live account.
const source = readFileSync(join(import.meta.dirname, 'read-byd.py'), 'utf8')
const code = source
  .split('\n')
  .filter((line) => !line.trim().startsWith('#'))
  .join('\n')

// get_gps_info is the one read added by atto/6, and only behind --with-location (see below).
// get_energy_consumption is the one read added by atto/35.
const READS = ['get_vehicles', 'get_vehicle_realtime', 'get_energy_consumption', 'get_gps_info']

describe('read-byd.py', () => {
  it('calls only the four read methods on the pybyd client', () => {
    const calls = [...code.matchAll(/\bclient\.([a-z_]+)\(/g)].map((match) => match[1])
    expect(calls.length).toBeGreaterThan(0)
    expect(calls.filter((name) => !READS.includes(name))).toEqual([])
  })

  it.each([
    'lock',
    'unlock',
    'start_climate',
    'stop_climate',
    'flash_lights',
    'find_car',
    'open_windows',
    'close_windows',
    'open_trunk',
    'close_trunk',
    'start_charging',
    'stop_charging',
    'RemoteCommand',
    'set_',
    'save_charging_schedule',
    'toggle_smart_charging',
    'rename_vehicle',
    'verify_command_access',
    'control_password',
    'control_pin',
  ])('never mentions %s', (name) => {
    expect(code).not.toContain(name)
  })

  it('defaults to the AU node and lets ATTO1_BYD_BASE_URL and ATTO1_BYD_COUNTRY pick another', () => {
    expect(code).toContain('https://dilinkappoversea-au.byd.auto')
    expect(code).toContain('ATTO1_BYD_BASE_URL')
    expect(code).toContain('ATTO1_BYD_COUNTRY')
    expect(code).not.toMatch(/base_url\s*=\s*AU_BASE_URL/)
  })

  it('explains that code 3008 on a new account means it was never signed in to on the phone app', () => {
    expect(code).toContain('3008')
    expect(code).toMatch(/signed in .* phone app/i)
  })

  it('keeps MQTT push off', () => {
    expect(code).toMatch(/mqtt_enabled\s*=\s*False/)
  })

  it('does not print credentials or the location', () => {
    expect(code).not.toMatch(/print\([^)]*(password|username|latitude|longitude)/i)
  })

  // The position is read only when the run was triggered from the phone (atto/6, the ADR-006
  // amendment): the one GPS call sits behind the --with-location flag, and nowhere else.
  it('names the GPS call once, inside the branch that --with-location guards', () => {
    expect(code.match(/get_gps_info/g)).toHaveLength(1)
    const guard = code.lastIndexOf('if with_location', code.indexOf('get_gps_info'))
    expect(guard).toBeGreaterThan(-1)
    expect(code.slice(guard, code.indexOf('get_gps_info'))).not.toMatch(/\n\S/)
  })
})

// Run --audit against a stand-in for pybyd (no network, no account) whose realtime model
// carries a unit string, a number, an enum-like value and BYD's -1 "unknown".
describe('read-byd.py --audit', () => {
  const STUB = `
import datetime
import enum
import os

class BydAuthenticationError(Exception):
    code = ""

class BydEndpointNotSupportedError(Exception):
    code = "1001"

class BydServiceBusyError(Exception):
    code = "1008"

class Unit(enum.IntEnum):
    on = 1

class Realtime:
    model_fields = {"elec_percent": 1, "endurance_mileage_unit": 1, "charge_state": 1, "cabin_temp": 1, "gear": 1, "raw": 1}
    elec_percent = 0 if os.environ.get("STUB_EMPTY") == "all" else 53
    online_state = Unit.on
    timestamp = None if os.environ.get("STUB_EMPTY") in ("all", "no-timestamp") else datetime.datetime(2026, 11, 7, 1, 0, tzinfo=datetime.timezone.utc)
    endurance_mileage = 0 if os.environ.get("STUB_EMPTY") == "all" else 164
    total_mileage = 0 if os.environ.get("STUB_EMPTY") == "all" else 3447
    endurance_mileage_unit = "km"
    charge_state = Unit.on
    gl = -1600
    full_hour = 7
    full_minute = 30
    cabin_temp = -1
    gear = None

class Scope:
    code, name, children = "1", "Privacy", []

class Vehicle:
    vin = "STUBVIN"
    model_name = "ATTO 1"
    is_shared = True
    range_detail_list = [Scope()]

class Gps:
    latitude = 0.5
    longitude = -0.5

class NearestEnergy:
    def __init__(self, avg, total=6.55, unit="kWh/100km"):
        self.avg_ev_consumption = avg
        self.ev_consumption = total
        self.ev_unit = unit

class Energy:
    def __init__(self, nearest):
        self.nearest_energy_consumption = nearest

class BydClient:
    def __init__(self, config): pass
    async def __aenter__(self): return self
    async def __aexit__(self, *exc): return None
    async def get_vehicles(self): return [Vehicle()]
    async def get_vehicle_realtime(self, vin):
        import sys
        if os.environ.get("STUB_COUNT"):
            print("REALTIME-CALLED", file=sys.stderr)
        busy = int(os.environ.get("STUB_BUSY") or 0)
        if busy:
            calls = int(os.environ.get("STUB_CALLS") or 0) + 1
            os.environ["STUB_CALLS"] = str(calls)
            if calls <= busy:
                raise BydServiceBusyError(
                    f"/vehicleInfo/vehicle/vehicleRealTimeRequest failed for VIN {vin}: code=1008 message=Service error(1008)"
                )
        if os.environ.get("STUB_REALTIME_REFUSED"):
            raise BydEndpointNotSupportedError(
                f"/vehicleInfo/vehicle/vehicleRealTimeRequest not supported for VIN {vin} (code=1001)"
            )
        return Realtime()
    async def get_gps_info(self, vin):
        import sys
        print("GPS-CALLED", file=sys.stderr)
        if os.environ.get("STUB_GPS_FAIL"):
            raise RuntimeError(f"GPS endpoint failed for VIN {vin}")
        return Gps()
    async def get_energy_consumption(self, vin):
        import asyncio
        if os.environ.get("STUB_ENERGY_HANG"):
            await asyncio.sleep(5)
        if os.environ.get("STUB_ENERGY_FAIL"):
            raise RuntimeError(f"Energy endpoint failed for VIN {vin}")
        mode = os.environ.get("STUB_ENERGY")
        if mode == "missing":
            return Energy(None)
        if mode == "unknown":
            return Energy(NearestEnergy(-1))
        if mode == "miles":
            return Energy(NearestEnergy(21.0, unit="kWh/100mi"))
        return Energy(NearestEnergy(13.1))

class BydConfig:
    @staticmethod
    def from_env(**overrides): return overrides
`
  const run = (argv: string[] = ['--audit'], env: Record<string, string> = {}) => {
    const root = mkdtempSync(join(tmpdir(), 'read-byd-'))
    try {
      mkdirSync(join(root, 'pybyd'))
      writeFileSync(join(root, 'pybyd', '__init__.py'), STUB)
      writeFileSync(
        join(root, 'pybyd', 'exceptions.py'),
        'from pybyd import BydAuthenticationError, BydEndpointNotSupportedError, BydServiceBusyError\n',
      )
      const args = JSON.stringify(['read-byd.py', ...argv])
      return spawnSync('python3', ['-I', '-c', `import sys, runpy; sys.path.insert(0, sys.argv[1]); sys.argv = ${args}; runpy.run_path(${JSON.stringify(join(import.meta.dirname, 'read-byd.py'))}, run_name='__main__')`, root], {
        encoding: 'utf8',
        env: { ...process.env, ...env },
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }

  it('sends the charge power and BYD time to full while the car is charging (atto/34)', () => {
    const result = run([])
    expect(result.status).toBe(0)
    const reading = JSON.parse(result.stdout)
    expect(reading.charge_power_kw).toBe(1.6)
    expect(reading.time_to_full_minutes).toBe(450)
  })

  it('does not crash on a unit string and counts only numeric and enum fields as populated', () => {
    const result = run()
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    const audit = JSON.parse(result.stdout)
    expect(audit.realtime_populated).toEqual({
      elec_percent: true,
      endurance_mileage_unit: false,
      charge_state: true,
      cabin_temp: false,
      gear: false,
    })
    expect(audit.granted_scopes).toEqual([{ code: '1', name: 'Privacy', children: [] }])
    expect(result.stdout).not.toContain('STUBVIN')
  })

  // Code 1001 is BYD's catch-all "not supported". Since 12 Nov 2026 it is also what the cloud
  // answers a guest account (a car shared through Family and friends) that does not declare
  // itself, which pybyd 0.0.80 fixes. The run must say so, not dump a traceback.
  it('turns a refused realtime read (code 1001) into a clear message that names no VIN', () => {
    const result = run([], { STUB_REALTIME_REFUSED: '1' })
    expect(result.status).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('1001')
    expect(result.stderr).toMatch(/shared|guest/i)
    expect(result.stderr).toContain('pybyd')
    expect(result.stderr).not.toContain('Traceback')
    expect(result.stderr).not.toContain('STUBVIN')
  })

  // atto/20: BYD answered with a placeholder (no timestamp, 0% / 0 km / odometer 0) the moment the
  // charger stopped. The reader re-polls and, when it stays empty, fails instead of printing it.
  describe('an empty realtime (atto/20)', () => {
    const fast = { ATTO1_EMPTY_RETRY_SECONDS: '0' }

    it('exits non-zero with "the car sent an empty reading" and prints no reading', () => {
      const result = run([], { ...fast, STUB_EMPTY: 'all' })
      expect(result.status).not.toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('the car sent an empty reading')
      expect(result.stderr).not.toContain('Traceback')
      expect(result.stderr).not.toContain('STUBVIN')
    })

    it('treats a missing timestamp alone as not ready', () => {
      const result = run([], { ...fast, STUB_EMPTY: 'no-timestamp' })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('the car sent an empty reading')
    })

    it('polls the realtime three times before giving up', () => {
      const result = run([], { ...fast, STUB_EMPTY: 'all', STUB_COUNT: '1' })
      expect(result.stderr.match(/REALTIME-CALLED/g)).toHaveLength(3)
    })

    it('prints a real reading on the first poll', () => {
      const result = run([], { ...fast, STUB_COUNT: '1' })
      expect(result.status).toBe(0)
      expect(result.stderr.match(/REALTIME-CALLED/g)).toHaveLength(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, observed_at: '2026-11-07T01:00:00.000Z' })
    })
  })

  // atto/39: BYD's realtime endpoint sometimes answers code 1008 "Service error" (pybyd's
  // BydServiceBusyError). The reader retries twice, then exits 75 (EX_TEMPFAIL) so run.ts can tell
  // "busy" from a real failure; it never prints a traceback or the VIN.
  describe('a busy realtime (code 1008, atto/39)', () => {
    const fast = { ATTO1_BUSY_RETRY_SECONDS: '0,0', ATTO1_EMPTY_RETRY_SECONDS: '0', STUB_COUNT: '1' }

    it('waits 20 s, then 60 s, between its two retries by default', () => {
      expect(code).toMatch(/ATTO1_BUSY_RETRY_SECONDS[\s\S]*"20,\s*60"/)
    })

    it('retries twice and prints the reading when the third read answers', () => {
      const result = run([], { ...fast, STUB_BUSY: '2' })
      expect(result.status).toBe(0)
      expect(result.stderr.match(/REALTIME-CALLED/g)).toHaveLength(3)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53 })
    })

    it('retries once when the second read answers', () => {
      const result = run([], { ...fast, STUB_BUSY: '1' })
      expect(result.status).toBe(0)
      expect(result.stderr.match(/REALTIME-CALLED/g)).toHaveLength(2)
    })

    it('exits 75 with "BYD busy (1008)" after three busy reads, printing nothing and no VIN', () => {
      const result = run([], { ...fast, STUB_BUSY: '99' })
      expect(result.status).toBe(75)
      expect(result.stdout).toBe('')
      expect(result.stderr).toContain('BYD busy (1008)')
      expect(result.stderr.match(/REALTIME-CALLED/g)).toHaveLength(3)
      expect(result.stderr).not.toContain('Traceback')
      expect(result.stderr).not.toContain('STUBVIN')
    })
  })

  describe('the position (atto/6)', () => {
    it('is never read or printed without --with-location', () => {
      const result = run([])
      expect(result.status).toBe(0)
      expect(result.stderr).toBe('')
      const printed = JSON.parse(result.stdout)
      expect(Object.keys(printed).sort()).toEqual(
        [
          'byd_consumption_kwh_per_100km',
          'charge_power_kw',
          'charge_state',
          'model_name',
          'observed_at',
          'odometer_km',
          'online',
          'range_km',
          'soc_pct',
          'time_to_full_minutes',
          'vin',
        ],
      )
    })

    it('is read once and printed with --with-location', () => {
      const result = run(['--with-location'])
      expect(result.status).toBe(0)
      expect(result.stderr.match(/GPS-CALLED/g)).toHaveLength(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, latitude: 0.5, longitude: -0.5 })
    })

    it('does not stop the reading when the GPS read fails: the position is null and the log names no VIN', () => {
      const result = run(['--with-location'], { STUB_GPS_FAIL: '1' })
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, latitude: null, longitude: null })
      expect(result.stderr).toContain('GPS read failed: RuntimeError')
      expect(result.stderr).not.toContain('STUBVIN')
    })

    it('is not part of --audit', () => {
      const result = run(['--audit', '--with-location'])
      expect(result.stderr).not.toContain('GPS-CALLED')
      expect(result.stdout).not.toMatch(/latitude|longitude/)
    })
  })

  describe('BYD energy consumption (atto/35)', () => {
    it('prints nearest_energy_consumption.avg_ev_consumption on a normal reply', () => {
      const result = run([])
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, byd_consumption_kwh_per_100km: 13.1 })
    })

    it('prints null when the endpoint returns no figure, an unknown value, or a non-km unit', () => {
      for (const mode of ['missing', 'unknown', 'miles']) {
        const result = run([], { STUB_ENERGY: mode })
        expect(result.status).toBe(0)
        expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, byd_consumption_kwh_per_100km: null })
      }
    })

    it('does not stop the reading when the energy call fails or times out, and logs no VIN', () => {
      const result = run([], { STUB_ENERGY_FAIL: '1' })
      expect(result.status).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ soc_pct: 53, byd_consumption_kwh_per_100km: null })
      expect(result.stderr).toContain('Energy consumption read failed: RuntimeError')
      expect(result.stderr).not.toContain('STUBVIN')

      const slow = run([], { STUB_ENERGY_HANG: '1', ATTO1_ENERGY_TIMEOUT_SECONDS: '0.05' })
      expect(slow.status).toBe(0)
      expect(JSON.parse(slow.stdout)).toMatchObject({ soc_pct: 53, byd_consumption_kwh_per_100km: null })
      expect(slow.stderr).toContain('Energy consumption read failed: TimeoutError')
      expect(slow.stderr).not.toContain('STUBVIN')
    })
  })

  it('does the same in --audit mode', () => {
    const result = run(['--audit'], { STUB_REALTIME_REFUSED: '1' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('1001')
    expect(result.stderr).not.toContain('STUBVIN')
  })
})
