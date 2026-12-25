---
title: ADR-006 — Read-only BYD import through a second account
status: accepted
date: 2026-11-07
context: atto1/77 (owner decision, 7 Nov 2026 12:40 AEDT, in Aquila); account set up in atto1/76
summary: "ADR-006: atto1 reads the ATTO 1's state from the BYD cloud with pybyd through a dedicated second account, read-only, from a homelab timer that posts to the Worker as one named Access service token; supersedes the no-import position. Amendment 1 (atto/6): a CarPlay connect or disconnect also triggers a run, tags its reading and reads the car's position for that reading only. Amendment 2 (atto/8): a read-only listener on BYD's push channel runs the collector when a charge starts or stops, and tags that reading. Amendment 4 (atto/43): a `manual` trigger from a Charge check Shortcut runs the collector once with no position, and its answer carries the latest reading"
read_when:
  - changing or running the BYD collector (collector/)
  - touching the ingest endpoint or the service-token path in worker/access.ts
  - deciding what BYD data atto1 may read, or which grant the second account needs
  - asking why charging sessions or readings appear without being entered
---

# ADR-006: Read-only BYD import through a second account

## Context

[ADR-003](adr-003-data-model.md) kept charging sessions manual and said an import from BYD
would wait for the privacy audit in [atto1/10](https://github.com/deanjstone/atto1/issues/10).
[docs/byd-telemetry-research.md](../byd-telemetry-research.md) §6 laid out what an import
implies: the only route is the reverse-engineered pybyd client, which logs in with an account
password (no scopes, no OAuth), sends a fabricated device profile, can also lock, unlock and
drive the car, breaches the BYD User Agreement's no-reverse-engineering clause, and can break
whenever BYD changes its app. Its safer alternative was "a read-only second account without a
control PIN, accepting single-session logout".

On 7 Nov 2026 the owner decided to go that way so atto1 can gather data: a second BYD account,
with the car authorised to it (atto1/76). BYD allows one app session per
account, so a login with the second account does not sign the phone app out
(the Minis session's handoff note, §6, kept in the private archive).

## Decision

- **Account.** The collector signs in only as the second account. Its login lives in Bitwarden
  (`atto1 BYD second account`) and, for the unattended run, in Bitwarden Secrets Manager as
  `atto1-byd-username` and `atto1-byd-password`. The owner's main account is never used.
- **Client: pybyd, read-only.** `collector/read-byd.py` calls `get_vehicles` and
  `get_vehicle_realtime` and nothing else. It never calls a command method (`RemoteCommand`,
  lock, unlock, climate, charging, windows, lights), never sets or uses a control PIN, never
  turns MQTT push on (the push listener of [Amendment 2](#amendment-2-charge-start-and-stop-from-the-byd-push-channel-atto8) is a separate script), and calls the GPS endpoint only with `--with-location`, which only a
  CarPlay-triggered run passes ([Amendment 1](#amendment-1-carplay-triggers-and-the-position-atto6)).
  `collector/read-byd.test.ts` fails if the source names any of them, and pins the GPS call to
  that one branch. pybyd is pinned (`pybyd==0.0.97`, at or above the first release that declares a guest account and the first whose login BYD accepts again (0.0.96 gets code 1033, atto/181); BYD requires that release of a shared car's account since 12 Nov 2026, [atto/3](https://github.com/deanjstone/atto/issues/3); the pin never goes below it).
- **Fixed fields.** The reader prints eight values: VIN, model name, online flag, the car's
  timestamp, state of charge, range, odometer and pybyd's charge state. Location, doors,
  tyres and the other 130-odd realtime fields never leave the reader's process, so the privacy
  cost of the import is the three numbers the dashboard shows plus the charge state. (Amendment 1
  adds the position on a CarPlay-triggered reading, and nothing else.)
- **Where and how often.** A systemd `--user` timer on the homelab runs
  `collector/run.ts` once every 15 minutes (`collector/systemd/`). Each run is one login and
  one realtime request; the realtime request wakes the car's telematics unit, so the interval
  is a battery trade-off (the hass-byd-vehicle README warns of 12 V drain from frequent
  polling) and is not shortened without a reason. The timer ships in the repo and is enabled
  by the owner ([docs/byd-collector.md](../byd-collector.md)); CI never runs the reader and
  nothing runs it from a Worker.
- **How it authenticates to the Worker.** One Cloudflare Access service token, `atto1-ingest`,
  sent as `CF-Access-Client-Id` and `CF-Access-Client-Secret`. The Access policy admits it
  with a Service Auth rule; the Worker then admits only the token whose client id equals
  `INGEST_CLIENT_ID` (compared in constant time against the JWT's `common_name`), and it acts
  as the owner by `INGEST_OWNER_SUBJECT` (the owner's Access `sub`). Both are plain `vars` in
  `wrangler.jsonc`, empty until the owner fills them; while either is empty, every service
  token is refused, as before. This amends ADR-005's "a token without a `sub` is refused": it
  still is, unless it is that one token.
- **The service token reaches one path.** `POST /api/ingest/byd`, insert-only with one
  exception: it finds the vehicle by (owner, VIN), or takes the owner's only vehicle when
  that has no VIN (a car added by hand first,
  [atto/5](https://github.com/deanjstone/atto/issues/5)) and fills in its VIN, or creates it,
  and adds a reading and, when a charge ended, a session. Filling a missing VIN is the only
  change it ever makes to an existing row (never the nickname or any other field), and it
  never deletes. A repeat of a stored reading or session is reported as
  `duplicate` instead of stored, and every other route (reads, assets, the entity `POST`s)
  answers 403. A signed-in person gets 403 on the ingest path. Rows are owned by
  `INGEST_OWNER_SUBJECT`, never by anything in the body.
- **Mapping into the ADR-005 tables.**

  | BYD realtime field | Table.column |
  |---|---|
  | VIN, model name | `vehicles.vin`, `vehicles.nickname` (configured; default `ATTO 1`), `battery_capacity_kwh` (configured) |
  | `elec_percent` | `range_observations.soc_pct` (rounded) |
  | `endurance_mileage` | `range_observations.displayed_range_km` (rounded) |
  | `total_mileage` | `range_observations.odometer_km` (rounded) |
  | car timestamp | `range_observations.observed_at` (the collector's clock if the car sent none) |
  | `charge_state` | not stored: drives session detection |

  Not mapped: outside temperature (the car reports cabin temperature only) and `climate_on`
  (no field confirmed). Both stay null.
- **Charging sessions are derived, and approximate.** BYD reports state, not sessions. A
  session opens on the first poll with `charge_state` = 1 (pybyd's authoritative charging
  state; value 15, "connected", is documented as unreliable and ignored) and closes on the
  first poll that is not. `started_at` and `ended_at` are poll times; `energy_kwh` is the
  charge gained times the configured battery capacity (no capacity configured: no session is
  recorded); `charger_type` is `dc_fast` above 12 kW average and `ac_home` otherwise, a guess.
  `notes` says so on every such row. A silence of more than six hours closes the session at the
  last poll that saw it. The rules are tested with synthetic polls; no real charge has been
  observed yet, so the first one should be checked against the car's own record.
- **No `source` column.** ADR-003 expected one. Adding it is a migration, which is a live step,
  for little gain: a collected session says so in its `notes`; a reading has no notes field in use, so
  it is not marked. Revisit if manual and collected rows need
  separating in queries.

## Consequences

- **Privacy trade-off, as research §6 states it.** Each poll is another server-side request
  logged against the VIN; BYD already holds the data, so this adds no new disclosure, but it
  adds a stored credential and a device fingerprint BYD never issued. The reverse-engineering
  clause in the User Agreement is breached, as the owner accepted on 7 Nov 2026. BYD can break
  or block the reader without notice; the failure mode is a failed timer run and no new rows,
  never a wrong write.
- **The credential is the risk, and the grant is already at the BYD app's minimum.** The
  account's password is stored in Bitwarden Secrets Manager on the homelab. The account holds
  Keys and control (Basic control), More control (Charging reservation) and Privacy (Vehicle
  location). The owner checked in the BYD app on 7 Nov 2026 (15:49 AEDT) that this is the
  lowest grant the app allows; nobody narrowed it further, and no run measured which grant
  fills which field. The live `read-byd.py --audit` at 15:26 AEDT on 7 Nov 2026 found 87 of
  139 realtime fields populated with this grant, including every field the collector maps
  (`online_state`, `elec_percent`, `endurance_mileage`, `total_mileage`, `charge_state`).
  The collector only reads: it calls `get_vehicles` and `get_vehicle_realtime`, never a
  control method and, outside a CarPlay-triggered run, never the GPS method (a test fails if the
  source names one anywhere but behind `--with-location`). **Residual
  risk:** a leaked password plus Basic control could lock and unlock the car, because the
  grant cannot be lowered below it.
- Remote Control Verification is off on the owner's car, so a command needs no PIN
  (the Minis session's handoff note, §4, kept in the private archive). No PIN is configured for this
  account either, which means a leaked password with a control grant could act on the car.
  That is why the grant is held at the app's minimum and the password stays in Secrets Manager.
- `pybyd` is an alpha, unofficial library; pinning it means a BYD-side change needs an
  explicit bump and a fixture refresh.
- The Worker gains two settings, `INGEST_CLIENT_ID` and `INGEST_OWNER_SUBJECT`, and a path
  that accepts a credential other than a person's sign-in. Both are covered by
  `worker/ingest.test.ts`, which also pins what the token may not do.
- The dashboard needs no change: it already reads `range_observations` and `charging_sessions`.
- Follow-ups: verify session detection against the
  first real charge; consider a `source` column if collected and manual rows need telling apart.

## Amendment 1: CarPlay triggers and the position (atto/6)

Owner decisions, 21 Nov 2026: a connect or disconnect of the iPhone to CarPlay triggers a
collector run (09:28 and 09:29 AEDT, in [atto/6](https://github.com/deanjstone/atto/issues/6));
each such reading is tagged with its event; and the reading carries the car's position (09:38
AEDT). The position amends this ADR, which kept location inside the collector.

- **Trigger path.** The phone's Shortcut posts `{"event": "carplay_connect"}` or
  `"carplay_disconnect"` to `POST /api/collect/trigger` as a second Access service token,
  `atto1-carplay-phone`, whose client id the Worker holds as `TRIGGER_CLIENT_ID`. That token
  reaches that one path and nothing else (not `/api/ingest/byd`, not the dashboard), and the
  collector's token does not reach it: each token has its own paths, and a token that matches
  both settings is the collector's. Like `ingest`, the phone's Access policy (`carplay-trigger`,
  Service Auth) sits on the whole-hostname `atto1` application, not on a separate application for
  the path: each application has its own audience tag and the Worker checks the one `ACCESS_AUD`,
  so a token issued through a path-specific application would fail as `wrong audience`. Access
  admits the token everywhere on the hostname and the Worker's role check is what limits it. A homelab timer, `atto1-collector-trigger.timer`, asks
  `GET /api/collect/pending` every minute with the collector's token and, when a trigger is
  pending, runs the collector once and posts an acknowledgement (`POST /api/collect/ack`).
  Triggers, acknowledgements and readings are all inserted, never updated (migration `0002`).
- **Debounce.** Each event gets its own run, oldest first, tagged with that event (atto/16: the
  first version folded everything pending into one run tagged with the newest event, which lost
  a drive's connect), and no run starts within two minutes of the end of the last one from either timer, so the extra
  polls this adds are bounded: at most one per two minutes, and only when the phone asks. A
  trigger older than 30 minutes is no longer offered, so a reading is never tagged with an event
  from long before it. A run that fails leaves its triggers pending and counts the attempt
  (atto/16; the first version acknowledged a failed run's triggers, which lost a drive's connect
  when the read timed out), and after three failed runs a trigger is acknowledged, so a broken
  login is tried three times and not once a minute.
- **Tag.** `range_observations.trigger_event` holds `carplay_connect` or `carplay_disconnect`;
  a timer reading has none. The Worker owns the event list (`worker/trigger-events.ts`) and the
  database checks only the shape of the name, so atto/8 can add `charge_start` and `charge_stop`
  without rebuilding the table. [Amendment 2](#amendment-2-charge-start-and-stop-from-the-byd-push-channel-atto8) adds them.
- **Position.** `range_observations.latitude` and `longitude`, only on a tagged reading and
  both or neither (a database CHECK says so, and so does `validateRangeObservation`). The reader
  calls pybyd's `get_gps_info` only when run with `--with-location`, which only a triggered run
  passes; the 15-minute timer never asks. A failed GPS read costs only the position: the tagged
  reading is still sent. The position lives only in the private D1 database. It is never in a
  fixture beyond an obvious fake (0, 0), a log (the run logs whether a position was read, never
  its value), a commit or a comment, and no third-party service is called with it: the trips
  view shows a coordinate and an OpenStreetMap link the owner opens by clicking.
  `get_gps_info` is a trigger-and-poll call on BYD's `/control/` path, so it wakes the car's
  telematics unit like a realtime read does; it changes nothing on the car.
- **Reading and trips.** The dashboard pairs each connect reading with the next disconnect into
  a trip (`src/lib/dashboard/trips.ts`): duration, distance (odometer difference), charge used
  (state of charge difference, and kWh at the vehicle's battery capacity) and range used. An
  unpaired connect is "in progress", an unpaired disconnect is skipped, and a connect that
  follows another connect starts the trip (the earlier one never saw its disconnect).
- **Consequences.** The grant is unchanged: Privacy (Vehicle location) was already held. The
  phone sends only an event name; the position comes from the car through BYD, not the phone.
  A second service token can file triggers, which are inert until the collector picks one up
  and bounded by the debounce, so the worst a leaked phone token does is cause a collector run
  every two minutes. Rotating it is an owner step in
  [atto/7](https://github.com/deanjstone/atto/issues/7).

## Amendment 2: charge start and stop from the BYD push channel (atto/8)

Owner decision, 24 Nov 2026 06:27 AEDT, asked which route the issue should take: "BYD push
listener, if pybyd doesn't have one we will vendor one." Adaptive polling and a charger
integration were not chosen.

- **pybyd already has the push client**, so nothing is vendored. Since 0.0.80 `BydClient` opens
  BYD's MQTT push connection after a sign-in when `mqtt_enabled` is true and hands every decrypted
  push to an `on_mqtt_event(event, vin, payload)` callback. 0.0.90 (22 Nov 2026) adds typed
  handling of partial `vehicleStatusPush` messages, but the callback is the same on every version
  and the listener uses only it, so this needs no pin change.
- **A second script, not a change to the reader.** `collector/listen-byd.py` signs in as the
  second account, picks the car, and prints `{"charging": true|false}` each time a push for that
  car carries a charge state (`chargeState` or `chargingState`, 1 meaning charging). It calls
  `get_vehicles` and `ensure_session` only (the second renews the sign-in, which restarts pybyd's
  push connection with fresh credentials) and prints nothing else from a push: no VIN, position,
  door or tyre field. `collector/listen-byd.test.ts` pins both facts as `read-byd.test.ts` does for
  the reader, and the reader still keeps MQTT off.
- **From a change of state to a run.** `collector/push.ts`, run by `atto1-collector-push.service`,
  supervises the listener. The first state it sees is a baseline; a change to charging is
  `charge_start` and a change away from it is `charge_stop`. Each event runs
  `collector/run.ts --event <event>` once, under the same `flock` the timer and the CarPlay
  pick-up hold, so a run reads the car and writes `state.json` alone. The reading is tagged with
  the event.
- **Debounce and retry, as for CarPlay.** No run starts within two minutes of the end of the last
  one from any trigger; an event inside the window waits, in order, one run per event; a failed
  run is tried again, up to three runs, then given up on in the journal. The 15-minute timer is
  unchanged and still brackets a session if a push is missed.
- **Tag and position.** The Worker accepts `charge_start` and `charge_stop` on a reading
  (`READING_EVENTS` in `worker/trigger-events.ts`) but not as a phone trigger, which stays
  CarPlay-only. A charge run never asks for the position, and the Worker refuses one on a charge
  reading. Sessions need no new logic: the run at each end is a poll that sees the charge start or
  stop, so `collector/sessions.ts` takes its bounds from those polls.
- **Consequences.** The listener holds a sign-in as the second account for as long as it runs,
  where the reader signs in for a few seconds every 15 minutes; the grant is unchanged and the
  push channel is read-only. A login by the 15-minute reader may end the listener's push
  connection (pybyd re-signs in after repeated refusals, and the unit restarts the listener if it
  dies); this is not tested live here, so the first real charge is the check
  ([docs/byd-collector.md](../byd-collector.md)). The pushes' payload shape was read from
  pybyd's source, not from a live capture. A start the push reports before the cloud's realtime
  read agrees leaves the tagged reading showing "not charging" and the session unopened until the
  next poll; the timer is the fallback.

## Amendment 3: the poll period is 15 minutes (atto/41)

- **Decision.** The owner chose a 15-minute poll on 29 Nov 2026 (18:05 AEDT), replacing the 30-minute
  timer in the Decision. `collector/systemd/atto1-collector.timer` is `OnCalendar=*:00/15`, and the
  Decision's "every 30 minutes" reads 15 everywhere else in this ADR.
- **Trade-off accepted.** Each run is still one telematics wake-up, so a parked car gets twice as
  many as before: more 12 V drain. More BYD `1008 service busy` refusals are possible; three were
  refused in the 24 h to 18:05 AEDT. [atto/39](https://github.com/deanjstone-hl/atto/issues/39)
  makes the unit retry them.
- **Deploy.** `scripts/install-homelab.sh` restarts the timers when `collector/systemd/` changed in
  the promotion, after `daemon-reload`, so the new interval takes effect on promotion.

## Amendment 4: a manual charge check from an iOS Shortcut (atto/43)

Owner request, 29 Nov 2026 18:07 AEDT: "I want a shortcut I can trigger for charge checks".

- **A third phone event, `manual`.** `TRIGGER_EVENTS` in `worker/trigger-events.ts` is now the
  CarPlay pair plus `manual`; the phone token files it on `POST /api/collect/trigger` like the
  others, and the same pick-up runs the collector once for it, tagged `manual`. Firing a CarPlay
  event by hand would have made a false trip, which is why this is its own event.
- **No position.** Only a CarPlay run reads the car's position (`isCarplayEvent`). A `manual` run
  starts the reader without `--with-location`, `toObservation` drops any position, the Worker
  refuses one on a `manual` reading (`validateRangeObservation`), and the trip view pairs only
  `carplay_connect` and `carplay_disconnect`, so a tap during a drive neither opens nor closes a
  trip. The dashboard's trip-reading query now selects only those two events, so manual taps
  cannot use up its 200-row cap.
- **The answer is the latest reading, never a position.** For `manual` only, the `202` carries
  `id`, `event` and the newest stored reading's `soc_pct`, `range_km`, `read_at` (the car's time),
  `charging`, `charge_started_at` and `charge_energy_kwh` (`worker/charge-check.ts`). `charging` is
  the dashboard's own "charge in progress" rule, shared in `worker/open-charge.ts`. The query
  selects no latitude or longitude. A CarPlay trigger still answers `id` and `event` only. A failed
  read of the latest reading costs the fields, not the trigger.
- **Consequences.** The phone token, which could only file triggers, can now also read the
  caller's own latest charge, range and charging state through that one answer. It still reaches
  no other path (`worker/collect.test.ts` pins this) and never a position. A leaked token's worst
  case is the same collector run every two minutes plus that charge state. The debounce is
  unchanged: no run within two minutes of the last, so a tap inside the window waits as a pending
  trigger and runs on a later tick; the answer then shows the last stored reading, and a tap a
  minute later shows the new one.
