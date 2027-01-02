#!/usr/bin/env python3
"""Read the ATTO 1's state from the BYD cloud, once, and print it as JSON (ADR-006).

Read-only. It calls four pybyd methods, get_vehicles, get_vehicle_realtime,
get_energy_consumption and, only with --with-location, the client's GPS read, and nothing else:
no command method, no control PIN, no MQTT push. It prints a fixed handful of fields, so doors
and tyres never leave this process. The position is read and printed only when the run was
triggered from the phone's CarPlay connect or disconnect (atto/6, the ADR-006 amendment); the
15-minute timer never asks for it.

Credentials come from BYD_USERNAME and BYD_PASSWORD in the environment (run.ts sets them
for this one child); they are never printed. Use the second account (`atto1-byd-username`), not
the owner's: BYD allows one app session per account, and a login here ends it.

  read-byd.py           print the reading
  read-byd.py --with-location
                        print the reading and the car's position (latitude, longitude);
                        a failed GPS read prints null for both and still prints the reading
  read-byd.py --audit   print which grant the account holds and which realtime fields came
                        back populated, by name only, for narrowing the grant (ADR-006)
"""

import asyncio
import datetime
import json
import os
import sys
import warnings

warnings.filterwarnings("ignore")

from pybyd import BydClient, BydConfig  # noqa: E402
from pybyd.exceptions import BydAuthenticationError, BydEndpointNotSupportedError, BydServiceBusyError  # noqa: E402

AU_BASE_URL = "https://dilinkappoversea-au.byd.auto"
AU_COUNTRY = "AU"

# A new BYD account answers the login with 3008 "Wrong email or password" until it has been
# signed in to once in the BYD phone app, even with the right password (7 Nov 2026: the second
# account's first sign-in on the phone cleared it). BYD also serves each account from one
# regional node, so an account registered outside Australia needs ATTO1_BYD_BASE_URL and
# ATTO1_BYD_COUNTRY (default AU).
NEW_ACCOUNT_CODE = "3008"

# BYD's catch-all "not supported" code. From 12 Nov 2026 the cloud also answers it to a guest
# account (a car shared through Family and friends) on every request that reaches the car, unless
# the request declares the account as a guest; pybyd 0.0.80 and later do that from the vehicle
# list's sharing flag. pybyd 0.0.79 does not, so a collector on 0.0.79 reads the car as
# "not supported" (atto/3). pybyd's own message carries the VIN, so it is never printed.
NOT_SUPPORTED_CODE = "1001"


# BYD answers a placeholder realtime when the car's data is not ready: no timestamp, and charge,
# range and odometer all 0 (24 Nov 2026, atto/20, at the moment the charger stopped). It is not
# a reading. The reader polls again a few seconds later and, if the car still sends nothing, fails.
EMPTY_READING_POLLS = 3
EMPTY_READING_WAIT_SECONDS = float(os.environ.get("ATTO1_EMPTY_RETRY_SECONDS") or 5)

# BYD's realtime endpoint sometimes refuses with code 1008 "Service error" (pybyd's
# BydServiceBusyError; 29 Nov 2026, atto/39). It clears on its own, so the read is retried twice, after
# 20 s and then 60 s, before the run gives up. Giving up exits 75 (EX_TEMPFAIL) with nothing on stdout,
# which run.ts reads as "busy, skipped" rather than a failed run.
BUSY_RETRY_SECONDS = [float(part) for part in (os.environ.get("ATTO1_BUSY_RETRY_SECONDS") or "20,60").split(",")]
BUSY_EXIT_CODE = 75


# pybyd's ChargingState value for "charging" (atto/34).
CHARGING_STATE = 1


def charge_power_kw(realtime):
    """The charge power in kW while the car is charging, else None. pybyd reads it from `gl`, the
    battery's instantaneous power in watts; that field's sign is not confirmed, so the magnitude is
    sent. The figure is only as good as that field (atto/34)."""
    if as_number(realtime.charge_state) != CHARGING_STATE:
        return None
    watts = as_number(getattr(realtime, "gl", None))
    if watts is None:
        return None
    return round(abs(watts) / 1000, 2)


def time_to_full_minutes(realtime):
    """BYD's own estimate of the minutes to a full charge, from its hours and minutes parts, or None."""
    hours = as_number(getattr(realtime, "full_hour", None))
    minutes = as_number(getattr(realtime, "full_minute", None))
    if hours is None or minutes is None:
        return None
    return int(hours * 60 + minutes)


# Timeout for the optional energy-consumption read (atto/35): a slow or hanging call must
# never delay or kill the main reading.
ENERGY_TIMEOUT_SECONDS = float(os.environ.get("ATTO1_ENERGY_TIMEOUT_SECONDS") or 10)


def byd_consumption_kwh_per_100km(energy):
    """BYD's own recent EV energy consumption (kWh/100 km) from nearest_energy_consumption.avg_ev_consumption,
    or None when missing, negative, or not in kWh/100km."""
    nearest = getattr(energy, "nearest_energy_consumption", None)
    if nearest is None:
        return None
    unit = getattr(nearest, "ev_unit", None)
    if unit is not None and unit != "kWh/100km":
        return None
    value = as_number(getattr(nearest, "avg_ev_consumption", None))
    if value is None or value < 0:
        return None
    return round(value, 2)


def is_empty_reading(reading):
    return reading["observed_at"] is None or (
        reading["soc_pct"] == 0 and reading["range_km"] == 0 and reading["odometer_km"] == 0
    )


def as_number(value):
    """A pybyd value as a plain number, or None for missing, for BYD's -1 'unknown' and for
    anything that is not a number or an enum (unit strings such as 'km', timestamps)."""
    if value is None:
        return None
    try:
        number = float(int(value)) if hasattr(value, "value") else float(value)
    except (TypeError, ValueError):
        return None
    return None if number == -1 else number


def as_iso(moment):
    if moment is None:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=datetime.timezone.utc)
    return moment.astimezone(datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def scope_names(scopes):
    return [
        {"code": scope.code, "name": scope.name, "children": scope_names(scope.children)}
        for scope in scopes
    ]


async def main(audit, with_location):
    base_url = os.environ.get("ATTO1_BYD_BASE_URL") or AU_BASE_URL
    config = BydConfig.from_env(
        base_url=base_url,
        country_code=os.environ.get("ATTO1_BYD_COUNTRY") or AU_COUNTRY,
        time_zone="Australia/Sydney",
        mqtt_enabled=False,
    )
    async with BydClient(config) as client:
        try:
            vehicles = await client.get_vehicles()
        except BydAuthenticationError as error:
            if error.code == NEW_ACCOUNT_CODE:
                raise SystemExit(
                    "BYD login refused with code 3008 (Wrong email or password). A new BYD account answers "
                    "3008 until it has been signed in to once in the BYD phone app; check that first. For an "
                    f"account registered outside Australia, set ATTO1_BYD_BASE_URL and ATTO1_BYD_COUNTRY (now {base_url})."
                )
            raise SystemExit(f"BYD login failed: code={error.code}")
        wanted = os.environ.get("ATTO1_VIN")
        vehicle = next((v for v in vehicles if not wanted or v.vin == wanted), None)
        if vehicle is None:
            raise SystemExit("the account has no vehicle (is the car authorised to it?)")

        async def read_realtime():
            for wait in [*BUSY_RETRY_SECONDS, None]:
                try:
                    return await client.get_vehicle_realtime(vehicle.vin)
                except BydServiceBusyError:
                    if wait is None:
                        # No message from pybyd: it carries the VIN.
                        print("BYD busy (1008), skipped", file=sys.stderr)
                        raise SystemExit(BUSY_EXIT_CODE)
                    print(f"BYD busy (1008), retrying in {wait:g} s", file=sys.stderr)
                    await asyncio.sleep(wait)
                except BydEndpointNotSupportedError as error:
                    raise SystemExit(
                        f"BYD refused the realtime read with code {error.code or NOT_SUPPORTED_CODE} (endpoint not "
                        "supported for this vehicle). The usual cause is the car being shared to this second account: "
                        "since 12 Nov 2026 BYD refuses a shared (guest) account unless pybyd declares it, which needs "
                        "pybyd 0.0.80 or later (re-run scripts/owner-steps/77.sh to update the pin). If the venv is "
                        "already on 0.0.80 or later, the account's grant may exclude live vehicle data: run "
                        "read-byd.py --audit with the owner's approval and check the granted scopes."
                    )

        realtime = await read_realtime()

        if audit:
            populated = {
                name: as_number(getattr(realtime, name, None)) is not None
                for name in type(realtime).model_fields
                if name != "raw"
            }
            print(
                json.dumps(
                    {
                        "is_shared": vehicle.is_shared,
                        "granted_scopes": scope_names(vehicle.range_detail_list),
                        "realtime_populated": populated,
                    },
                    indent=2,
                )
            )
            return

        def to_reading(realtime):
            return {
                "vin": vehicle.vin,
                "model_name": vehicle.model_name or None,
                "online": int(realtime.online_state) == 1,
                "observed_at": as_iso(realtime.timestamp),
                "soc_pct": as_number(realtime.elec_percent),
                "range_km": as_number(realtime.endurance_mileage),
                "odometer_km": as_number(realtime.total_mileage),
                "charge_state": as_number(realtime.charge_state),
                "charge_power_kw": charge_power_kw(realtime),
                "time_to_full_minutes": time_to_full_minutes(realtime),
            }

        reading = to_reading(realtime)
        for _ in range(EMPTY_READING_POLLS - 1):
            if not is_empty_reading(reading):
                break
            await asyncio.sleep(EMPTY_READING_WAIT_SECONDS)
            reading = to_reading(await read_realtime())
        if is_empty_reading(reading):
            raise SystemExit("the car sent an empty reading")
        if with_location:
            try:
                gps = await client.get_gps_info(vehicle.vin)
                reading["latitude"] = as_number(gps.latitude)
                reading["longitude"] = as_number(gps.longitude)
            except Exception as error:  # the reading is worth more than the position
                # The class name only: pybyd's message can carry the VIN.
                print(f"GPS read failed: {type(error).__name__}", file=sys.stderr)
                reading["latitude"] = None
                reading["longitude"] = None
        try:
            energy = await asyncio.wait_for(
                client.get_energy_consumption(vehicle.vin),
                timeout=ENERGY_TIMEOUT_SECONDS,
            )
            reading["byd_consumption_kwh_per_100km"] = byd_consumption_kwh_per_100km(energy)
        except Exception as error:  # the reading is worth more than the energy figure
            # The class name only: pybyd's message can carry the VIN.
            print(f"Energy consumption read failed: {type(error).__name__}", file=sys.stderr)
            reading["byd_consumption_kwh_per_100km"] = None
        print(json.dumps(reading))


if __name__ == "__main__":
    arguments = sys.argv[1:]
    asyncio.run(main("--audit" in arguments, "--with-location" in arguments))
