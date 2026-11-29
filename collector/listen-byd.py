#!/usr/bin/env python3
"""Listen for the ATTO 1's charge state on the BYD push channel and print it (atto/8, ADR-006
Amendment 2).

Read-only, and it reads nothing: it signs in as the second account, lets pybyd open its MQTT
push connection, and prints one JSON line, {"charging": true} or {"charging": false}, each time
a push for the car carries a charge state. It calls two pybyd methods, get_vehicles (to sign in
and pick the car) and ensure_session (to renew the sign-in before it expires), and nothing else:
no command method, no control PIN, no realtime or GPS read. Nothing else a push carries (doors,
tyres, the position) leaves this process, and neither does the VIN.

collector/push.ts runs it, turns a change of state into charge_start or charge_stop, and runs the
collector once for it. Credentials come from BYD_USERNAME and BYD_PASSWORD in the environment
(push.ts sets them for this one child); they are never printed. Use the second account, as the
reader does.

It never ends by itself: systemd restarts it if it dies, and push.ts exits when it does.

BYD allows one session per account, and a login ends the one before it. The reader logs in on
every run, which ends this listener's session, so a push that comes after a run is not heard
(atto/40: both pushes of 29 Nov came within two minutes of a reader login). push.ts writes
`relogin` on this process's stdin when a run ends, and the listener signs in again to be the
newest session, holding the collector's file lock (ATTO1_LOCK_FILE) while it does so, so the
sign-in never lands in the middle of a run. pybyd's own INFO log (decrypt failures, re-auth,
refused connects) goes to stderr, and a `{"mqtt": {...}}` status line (connection, counts, age of
the sign-in; never the VIN or a payload) goes to stdout on each connect, sign-in and every few
minutes, which push.ts puts in its heartbeat.

  ATTO1_VIN                       pick this car when the account has several (as read-byd.py)
  ATTO1_BYD_BASE_URL / _COUNTRY   as read-byd.py
  ATTO1_PUSH_REFRESH_SECONDS      how often to renew an expiring sign-in (default 600)
  ATTO1_PUSH_STATUS_SECONDS       how often to print the status line (default 300)
  ATTO1_LOCK_FILE                 the collector's lock; held while signing in again
  ATTO1_PUSH_LOCK_WAIT_SECONDS    how long to wait for it before skipping a sign-in (default 120)
"""

import asyncio
import fcntl
import json
import logging
import os
import sys
import threading
import time
import warnings

warnings.filterwarnings("ignore")
logging.basicConfig(stream=sys.stderr, level=logging.WARNING, format="%(name)s: %(message)s")
logging.getLogger("pybyd").setLevel(logging.INFO)

from pybyd import BydClient, BydConfig  # noqa: E402
from pybyd.exceptions import BydAuthenticationError  # noqa: E402

AU_BASE_URL = "https://dilinkappoversea-au.byd.auto"
AU_COUNTRY = "AU"

# See read-byd.py: a new BYD account answers 3008 until it was signed in to once in the phone app.
NEW_ACCOUNT_CODE = "3008"

CHARGING = 1
REFRESH_SECONDS = float(os.environ.get("ATTO1_PUSH_REFRESH_SECONDS") or 600)
STATUS_SECONDS = float(os.environ.get("ATTO1_PUSH_STATUS_SECONDS") or 300)
LOCK_WAIT_SECONDS = float(os.environ.get("ATTO1_PUSH_LOCK_WAIT_SECONDS") or 120)


def as_number(value):
    """A pushed value as a number, or None for missing, for BYD's -1 'unknown' and for anything
    that is not a number."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return None if value == -1 else float(value)


def charging_from(payload):
    """Whether a push says the car is charging: True, False, or None when it carries no charge
    state. A full realtime push has chargeState at the top; a partial push has the charge
    section (chargeStatusDto); a smart-charge push has chargingState. 1 is charging, anything
    else (0, and 15 for connected but idle) is not."""
    if not isinstance(payload, dict):
        return None
    for source in (payload, payload.get("chargeStatusDto")):
        if not isinstance(source, dict):
            continue
        for key in ("chargeState", "chargingState"):
            state = as_number(source.get(key))
            if state is not None:
                return state == CHARGING
    return None


def say(message):
    print(message, file=sys.stderr, flush=True)


def connection_up(client):
    """Whether pybyd's push connection is up right now: True, False, or None when pybyd's
    internals do not say (the runtime is not started, or a pybyd release moved them)."""
    runtime = getattr(client, "_mqtt_runtime", None)
    probe = getattr(getattr(runtime, "_client", None), "is_connected", None)
    if not callable(probe):
        return None
    try:
        return bool(probe())
    except Exception:  # noqa: BLE001
        return None


def take_collector_lock(path, wait_seconds):
    """Take the collector's file lock (the one its timers' units and runs hold), waiting up to
    wait_seconds. Returns the open descriptor, or None when it stayed busy."""
    descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    deadline = time.monotonic() + wait_seconds
    while True:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return descriptor
        except BlockingIOError:
            if time.monotonic() >= deadline:
                os.close(descriptor)
                return None
            time.sleep(0.25)


def read_commands(loop, queue):
    """push.ts writes one word per line; `relogin` is the only one this understands."""
    for line in sys.stdin:
        if line.strip() == "relogin":
            loop.call_soon_threadsafe(queue.put_nowait, "relogin")


async def main():
    base_url = os.environ.get("ATTO1_BYD_BASE_URL") or AU_BASE_URL
    config = BydConfig.from_env(
        base_url=base_url,
        country_code=os.environ.get("ATTO1_BYD_COUNTRY") or AU_COUNTRY,
        time_zone="Australia/Sydney",
        mqtt_enabled=True,
    )
    wanted = os.environ.get("ATTO1_VIN")
    chosen = {"vin": None}
    stats = {"connects": 0, "events": 0, "ours": 0, "signed_in_at": time.monotonic()}
    holder = {"client": None}

    def emit_status():
        print(
            json.dumps(
                {
                    "mqtt": {
                        "connected": connection_up(holder["client"]),
                        "connects": stats["connects"],
                        "events": stats["events"],
                        "ours": stats["ours"],
                        "login_age_s": int(time.monotonic() - stats["signed_in_at"]),
                    }
                }
            ),
            flush=True,
        )

    def on_connect():
        stats["connects"] += 1
        say(f"mqtt: connected ({stats['connects']} so far)")
        emit_status()

    def on_push(_event, vin, payload):
        stats["events"] += 1
        # Before the car is picked, or for another car on the account, a push is not ours.
        if chosen["vin"] is None or vin != chosen["vin"]:
            return
        stats["ours"] += 1
        charging = charging_from(payload)
        # One line per push for our car, to find out why a charge stop was not heard (atto/20):
        # the charge state only, never the VIN, the position or the payload.
        label = "none" if charging is None else str(charging).lower()
        say(f"push: charging={label}")
        if charging is not None:
            print(json.dumps({"charging": charging}), flush=True)

    async with BydClient(config, on_mqtt_event=on_push, on_mqtt_connect=on_connect) as client:
        holder["client"] = client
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
        vehicle = next((v for v in vehicles if not wanted or v.vin == wanted), None)
        if vehicle is None:
            raise SystemExit("the account has no vehicle (is the car authorised to it?)")
        chosen["vin"] = vehicle.vin
        stats["signed_in_at"] = time.monotonic()
        say("listening for charge pushes")

        loop = asyncio.get_running_loop()
        commands = asyncio.Queue()
        threading.Thread(target=read_commands, args=(loop, commands), daemon=True).start()

        async def sign_in_again():
            path = os.environ.get("ATTO1_LOCK_FILE")
            descriptor = None
            if path:
                descriptor = await loop.run_in_executor(None, take_collector_lock, path, LOCK_WAIT_SECONDS)
                if descriptor is None:
                    say(f"mqtt: sign-in skipped, the collector lock stayed busy for {LOCK_WAIT_SECONDS:g}s")
                    return
            try:
                await client.login()
                stats["signed_in_at"] = time.monotonic()
                say("mqtt: signed in again after a run")
            except BydAuthenticationError as error:
                say(f"mqtt: sign-in again refused: code={error.code}")
            except Exception as error:  # noqa: BLE001
                say(f"mqtt: sign-in again failed: {type(error).__name__}")
            finally:
                if descriptor is not None:
                    os.close(descriptor)
            emit_status()

        # pybyd's push connection lives as long as its sign-in. A run ends it early (see the top),
        # which push.ts tells this process; otherwise renew an expiring sign-in on a timer.
        last_status = time.monotonic()
        while True:
            try:
                command = await asyncio.wait_for(commands.get(), timeout=REFRESH_SECONDS)
            except asyncio.TimeoutError:
                command = None
            if command == "relogin":
                # Several runs close together need one sign-in, after the last of them.
                while not commands.empty():
                    commands.get_nowait()
                await sign_in_again()
            else:
                await client.ensure_session()
            if time.monotonic() - last_status >= STATUS_SECONDS:
                last_status = time.monotonic()
                emit_status()


if __name__ == "__main__":
    asyncio.run(main())
