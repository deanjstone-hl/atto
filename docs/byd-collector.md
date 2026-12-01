---
summary: "Runbook for the BYD collector (ADR-006): what it reads, the owner steps that turn it on (Access service token, Secrets Manager entries, timer), the first run, how the CarPlay trigger adds tagged readings with a position, how the push listener runs it when a charge starts or stops, and the audit that shows the grant the second BYD account holds"
read_when:
  - "turning the BYD collector on, off or debugging a failed run"
  - "creating or rotating the atto1-ingest Access service token"
  - "checking what the second BYD account is authorised for"
  - "asking why the dashboard has no collected readings"
---

# The BYD collector

Decision and trade-offs: [ADR-006](decisions/adr-006-read-only-byd-import-via-second-account.md).
The library is [pyBYD](https://github.com/jkaberg/pyBYD) (MIT).

## What it is

every 15 minutes a systemd timer on the homelab runs `collector/run.ts` once:

1. `collector/read-byd.py` signs in as the **second** BYD account (its email is in Secrets Manager as `atto1-byd-username`) with
   pybyd and prints eight values: VIN, model, online flag, the car's timestamp, state of charge,
   range, odometer and charge state. It calls `get_vehicles` and `get_vehicle_realtime` and
   nothing else.
2. `collector/map.ts` turns that into a `range_observations` row, `collector/sessions.ts` works
   out a `charging_sessions` row when a charge has ended, and `collector/run.ts` posts both to
   `POST /api/ingest/byd` with the `atto1-ingest` service token. While a charge is open, each
   poll also carries it as `open_charging_session` (start time, state of charge at the start and
   now, kWh so far), which the Worker stores in `charge_progress` (migration `0003`, one
   insert-only row per poll) and the dashboard API returns as `chargeInProgress` (atto/19). A
   finished charge still lands once, as a `charging_sessions` row; the open row is hidden from
   then on. The dashboard renders the open charge as a "Charging now" row while it is going.
3. It writes `~/.local/state/atto1-collector/state.json` (the last poll time and any open
   charge), only after the Worker accepted the post. A refused poll is read again next run.

Never run it with the owner's main account, and never add a command call to the reader:
`collector/read-byd.test.ts` fails if the source names one.

## CarPlay triggers (atto/6)

The same run also happens when the iPhone connects to or leaves CarPlay
([carplay-shortcut.md](carplay-shortcut.md)). The phone files a trigger at `POST
/api/collect/trigger` with its own Access service token (`atto1-carplay-phone`); a second timer,
`atto1-collector-trigger.timer`, asks `GET /api/collect/pending` every minute with the
collector's token and runs `collector/trigger.ts`. When something is pending, that runs
`collector/run.ts`'s run once with the oldest pending event:

- the reader is started with `--with-location`, which makes the one GPS call
  (`get_gps_info`) and prints `latitude` and `longitude` beside the usual eight fields (a failed
  GPS read prints `null` for both and still prints the reading);
- the reading is posted with `trigger_event` (`carplay_connect` or `carplay_disconnect`) and the
  position (a `manual` one carries neither the position nor a trip), which the Worker stores only on a tagged reading;
- the triggers it covered are acknowledged (`POST /api/collect/ack`) once the run worked.

A `manual` trigger (the Charge check Shortcut, atto/43) runs the same way but without
`--with-location`: the reading is tagged `manual`, carries no position and is never part of a
trip. The journal line ends `tagged manual`.

The 15-minute timer never asks for the position and never tags. A connect and a disconnect
are never folded into one run (a trip is paired from the connect reading): each event gets its
own run, oldest first, and repeats of the same event at the head of the queue share one. No run
starts within two minutes of the end of the last one (`last-run.json` in the state directory
records it for both timers), so the next event is picked up on a later tick. Both units hold one `flock` on
`$XDG_RUNTIME_DIR/atto1-collector.lock`, so two runs never read the car or write `state.json`
together. The run logs whether a position was read (`position read` or `no position`), never its
value. A failed run leaves its triggers pending and counts the attempt (`trigger-attempts.json`
in the state directory), so a later tick tries again; after three failed runs the trigger is
acknowledged, so a broken login is tried three times, not once a minute until the Worker stops
listing it. A failure's journal line names how the reader ended (exit code or kill signal, for
example `killed by SIGTERM` at the 150 s timeout) and its stderr, with credentials and any VIN
removed. The promotion installs the trigger units (`install-homelab.yml`, below); the full order of owner
steps is in [carplay-shortcut.md](carplay-shortcut.md).

## A busy BYD, code 1008 (atto/39)

BYD's realtime endpoint sometimes refuses with `code=1008` "Service error" (pybyd's
`BydServiceBusyError`). It clears on its own, so it is not a failed run:

- `read-byd.py` retries the realtime read twice, after 20 s and then 60 s (`ATTO1_BUSY_RETRY_SECONDS`,
  default `20,60`), logging `BYD busy (1008), retrying in N s` to stderr. Still busy, it prints
  `BYD busy (1008), skipped` and exits 75 with nothing on stdout; the reader's timeout is 150 s to fit the
  backoff;
- `run.ts` turns exit 75 into `BydBusyError`. A **timer** run logs `BYD busy (1008), skipped` and exits 0:
  nothing is posted, `state.json` is untouched (an open charge survives) and the unit does not go `failed`;
  the next timer reads again;
- a run an **event** started (a trigger, a charge push) still fails on busy: its caller's bounded retry
  (atto/16) depends on it, and a trigger must not be acknowledged without a reading.

## An empty reading (atto/20)

On 24 Nov 2026 BYD answered a placeholder realtime (no timestamp, 0% / 0 km / odometer 0) at the
moment the charger stopped. Posted as real, it closed the open session below its start and the
night's 21.6 kWh charge was dropped. Now:

- `read-byd.py` reads the realtime up to three times, 5 seconds apart (`ATTO1_EMPTY_RETRY_SECONDS`),
  when it carries no timestamp or has charge, range and odometer all 0; still empty, it exits
  non-zero with `the car sent an empty reading` and prints nothing;
- `toObservation` returns nothing for the same readings, and `runOnce` logs `empty reading, skipped`
  and fails the run: nothing is posted, `state.json` is untouched, and the pick-up's and the
  listener's bounded retry (atto/16) tries again. The car's own timestamp is required; the
  collector clock is no longer a fallback;
- a closing sample more than 5 points below the last charging poll ends the session at that poll
  instead of at the sample, so a bad end sample cannot drop a real charge;
- the Worker's ingest refuses (422) a reading of 0% / 0 km with no odometer or an odometer of 0,
  and a reading whose odometer is lower than the vehicle's highest stored one.

## Charge start and stop (atto/8)

A third trigger runs the same collector when the car starts or stops charging, so a charging
session has a reading at both ends instead of up to 15 minutes late. `atto1-collector-push.service`
is a long-running unit (not a timer) that starts `collector/push.ts`, which supervises
`collector/listen-byd.py`:

- the listener signs in as the second account and holds BYD's push connection (pybyd's MQTT
  client). It prints `{"charging": true|false}` whenever a push for the car carries a charge
  state, and never anything else a push carries. It renews its sign-in every 10 minutes
  (`ATTO1_PUSH_REFRESH_SECONDS`), and the unit restarts it every 12 hours;
- `push.ts` seeds its baseline at start from `state.json` (a session open means the car is
  charging), so a charge already under way when it starts still gets its `charge_stop`; a push that
  arrives first, before the seed, sets the baseline itself. A change to charging is `charge_start`, a change away from it is
  `charge_stop`. Each runs `collector/run.ts --event <event>` once under the shared
  `atto1-collector.lock`, no sooner than two minutes after the last run from any trigger, oldest
  first, and a failed run is tried up to three times;
- the reading is tagged `charge_start` or `charge_stop`, and carries no position. Nothing needs to
  be added to the session logic: the polls at each end are the session's start and end.

The promotion installs the unit (`install-homelab.yml`, below), so the Worker already accepts the
tags when it starts. The listener does not retry a refused login in a loop: the unit waits five
minutes between starts and stops after five in an hour. Each promotion's install resets a `failed`
listener and starts it again (atto/31), so a refused login gets at most five more starts per
promotion. To start it by hand after fixing the cause, without waiting for a promotion:
`systemctl --user reset-failed atto1-collector-push.service && systemctl --user start atto1-collector-push.service`.
To turn it off: `systemctl --user disable --now atto1-collector-push.service`.

A requested stop (`systemctl --user stop`, a restart, the unit's 12-hour `RuntimeMaxSec`) is not a
failure: `push.ts` forwards the SIGTERM to the listener and exits 0, so the unit ends `inactive`
and the next promotion's install starts it. A listener that ends by itself exits 1, so the unit
counts as a failure and `Restart=always` restarts it. Before atto/26 both exited 1, so a stop left the
unit `failed` for good and no charge pushes were collected until the owner reset it.

What it logs, so a missed charge stop can be told from a silent channel (atto/20, atto/40): the
listener writes one `push: charging=true|false|none` line to the journal for each push for the car
(the charge state only: no VIN, position or payload; `none` is a push with no charge state), pybyd's
own INFO log (decrypt failures, re-authentication, refused connects), and `mqtt: connected (n so
far)` on each connect. It also prints a `{"mqtt": {...}}` status line (connection up or not,
connects, pushes seen for any car and for ours, age of the sign-in; no VIN or payload) on each
connect and sign-in and every five minutes, and `push.ts` writes `baseline charging=<state>` at
start and, every 15 minutes, `listening, last push <n> min ago` (or `no push yet`) followed by that
status, e.g. `subscription connected, 2 connects, 7 pushes seen (3 for the car), signed in 4 min
ago (report 5 min old)`. `STALE` after the report age means the listener has said nothing for over
15 minutes.

**One session per account (atto/40).** BYD allows one session per account, and a login ends the
one before it. The reader logs in on every run (the 15-minute timer, a CarPlay pick-up, a charge
run), so each run most likely ended the listener's session (the likely cause, not yet confirmed by a
heard push), and pybyd only signs in again after its own 12-hour timer. On 29 Nov 2026 the stop push (17:32 AEDT) and the start push (17:45) each came
within two minutes of a reader login (17:30, 17:44) and neither was heard, while the listener's
TCP connection to BYD's broker stayed up. So `push.ts` now watches `last-run.json` (every run
saves it as it ends), and when it changes writes `relogin` on the listener's stdin; the listener
signs in again, taking `atto1-collector.lock` (the path in `ATTO1_LOCK_FILE`, waiting up to
`ATTO1_PUSH_LOCK_WAIT_SECONDS`, default 120) so the sign-in never lands in the middle of a run.
`push.ts` logs `a run ended; asking the listener to sign in again`, and the listener
`mqtt: signed in again after a run`. A push that lands in the seconds between a run's login and
the listener's is still missed, and the timer covers it. Whether the new sign-in restores the
pushes is checked on the next real charge:

```bash
journalctl --user -u atto1-collector-push.service --since "1 hour ago" --no-pager
```

Expect `charge_start push seen`, then `atto1-collector: sent ..., tagged charge_start` within a
couple of minutes of plugging in, and the same for `charge_stop`.

## Secrets

Four secrets, all read by name from Bitwarden Secrets Manager (project of your choice) by
`collector/secrets.ts`, with the access token in `~/.bws_token` on the host. None is ever in a
repo file, a unit file or the journal.

| Secret name | Value |
|---|---|
| `atto1-byd-username` | the second account's email address |
| `atto1-byd-password` | the password in the Bitwarden item `atto1 BYD second account` |
| `atto1-ingest-client-id` | the service token's Client ID |
| `atto1-ingest-client-secret` | the service token's Client Secret |

For a one-off run from WSL2 you can instead export `BYD_USERNAME`, `BYD_PASSWORD`,
`CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`; a variable that is set wins over Secrets
Manager.

## Turning it on (owner, once)

Steps 1 to 3 are one script, approved live as one command (the owner-steps convention in
argus-config). Preview it first; it reads state and changes nothing:

```bash
bash scripts/owner-steps/83.sh --dry-run
bash scripts/owner-steps/83.sh
```

It is idempotent, so a re-run after a partial failure is safe. It does, only where the state
is not already right:

1. **Service token.** Creates the Access service token `atto1-ingest` (one year). If the
   token exists but its Client Secret is not in Secrets Manager (the secret is shown once), it
   rotates that token instead of making another.
2. **Secrets Manager.** Writes the four secrets in the table above into the
   `personal-machine-secrets` project: the token's Client ID and Client Secret, and the second
   account's username and password from the Bitwarden item `atto1 BYD second account`. An
   existing secret is left as is. If a secret cannot be stored, the token it just created is
   deleted so a re-run starts clean.
3. **Let it through Access.** Adds the policy `ingest`, action **Service Auth**, include service
   token `atto1-ingest`, to the `atto1` application. The owner's Allow policy is not touched.
   (An Allow policy does not admit a service token.)

It mints one 2-hour Cloudflare token for the run (from `CLOUDFLARE-TOKEN-ADMIN`, the way
homelab's `cf-expose.sh` does) and revokes it on exit, with `CLOUDFLARE-TOKEN-ADMIN` (a token
cannot revoke itself). The read token `CLOUDFLARE-TOKEN-ACCESS` cannot list service tokens: it
answers with an empty list. So the pre-flight stops, changing nothing, if that list is empty
while a policy on the application names a token, and a real run reads the service tokens (and
does its checks) with the minted token before it creates or rotates anything. It prints only the Client ID, ids and
the owner's Access user id, never a secret, and ends with checks: the token, the four secrets
and the policy exist; an unauthenticated request to `/api/me` goes to the Access login; a
request with the service token does not. By hand instead: Zero Trust > Access > Service
credentials (token), Applications > `atto1` > Policies (the policy), and the web vault (the
secrets).

4. **Tell the Worker.** Put the token's Client ID (printed by the script) in `INGEST_CLIENT_ID` and the owner's Access
   `sub` (the script prints the owner's Access user id, which should equal it; or sign in, open `https://atto1.myargus.cc/api/me`, copy `subject`) in
   `INGEST_OWNER_SUBJECT`, both in `wrangler.jsonc`. They are not secrets. Merge to `main`,
   then promote as usual ([deploy-branch.md](deploy-branch.md)). Until then every service token is
   refused. Both are set in `wrangler.jsonc` from the 7 Nov 2026 run (atto1/90); the subject is the
   Access user id the script printed, and a 401/403 on the first collector run means it differs from `/api/me`'s `subject`.
5. **Install the timer** on the homelab, after the promotion, from the checkout at
   `origin/deploy` (the promotion's `install-homelab.yml` run has already moved `~/repos/atto`
   there; on a host it never ran on, `git -C ~/repos/atto fetch && git -C ~/repos/atto switch --detach origin/deploy`
   first). The capacity is the ATTO 1 pack's usable kWh from its spec sheet:

   ```bash
   ATTO1_BATTERY_KWH=<kWh> bash ~/repos/atto/scripts/owner-steps/77.sh --dry-run
   ATTO1_BATTERY_KWH=<kWh> bash ~/repos/atto/scripts/owner-steps/77.sh
   ```

   It checks its pre-flight (including that `~/.local/bin/uv` can make a venv, so the host
   needs no `python3-venv`), builds the venv with `uv venv --clear` and installs `pybyd==0.0.80`
   into it, links the units and enables `atto1-collector.timer`. It is safe to re-run over a
   half-built venv. It changes nothing if a check fails. Without a capacity charging
   sessions are not recorded; readings still are.
6. **First run.** One manual run, then read it:

   ```bash
   systemctl --user start atto1-collector.service
   journalctl --user -u atto1-collector.service -n 20 --no-pager
   ```

   Expect `atto1-collector: sent 53% / 164 km, odometer 3447 km` (your numbers; `odometer unknown` when the car sent none). A `code=3008` from BYD on a new account usually means it has not been signed in to on the BYD phone app yet (see Troubleshooting); a 401 from the Worker means steps 2 or 4 are
   not live yet; a 403 means the token is not the one named in `INGEST_CLIENT_ID`.

To turn it off: `systemctl --user disable --now atto1-collector.timer`. Rows already stored stay.

## What a promotion does on the homelab (atto/18)

The units run `collector/*.ts` from the checkout `~/repos/atto`, not from a runner workspace, so
`deploy.yml` (a hosted runner, the Worker) cannot make a collector change live. The push to
`deploy` also runs `install-homelab.yml` on the homelab runner, which runs
`scripts/install-homelab.sh`:

1. takes the per-host deploy lock and refuses unless its checkout is `origin/deploy`
   (`scripts/require-deploy-checkout.sh`), so a run that waited behind a newer promotion stops;
2. checks, changing nothing if one fails: `~/repos/atto` is a git checkout with no hand-edited
   tracked file, the collector's drop-in exists (`77.sh` writes it), `flock`, node 22.18 or newer,
   `~/.bws_token`;
3. moves `~/repos/atto` to the promoted SHA (detached) and fails unless its HEAD is that SHA;
4. links **every** `.service` and `.timer` in `collector/systemd` into `~/.config/systemd/user`
   (a new unit needs no other step), copies the drop-in to each service but the collector's own,
   and runs `daemon-reload`;
5. enables every unit with an `[Install]` section: timers are enabled and started, and the listener
   is brought up whatever its state (atto/31): a `failed` one is `reset-failed` and started, a
   stopped one is started, and an active one is restarted when anything under `collector/` changed.
   It never starts a one-shot service (a run reads the car);
6. checks that the listener is `active` after a short settle and fails the install if it is not,
   so a listener that stays down shows as a red `install-homelab` run.

Check it after a promotion: `gh run list --workflow install-homelab.yml --limit 1` and
`git -C ~/repos/atto rev-parse HEAD` against `git rev-parse origin/deploy`. Preview by hand, from a
checkout at `origin/deploy`: `bash scripts/install-homelab.sh --dry-run`. The homelab needs a
runner with the `self-hosted`, `homelab` and `deploy` labels for this repository; until one is
registered the run stays queued and `~/repos/atto` stays where it was.

## The second account's grant

The car is authorised to the second account with Keys and control (Basic control), More control
(Charging reservation) and Privacy (Vehicle location). The owner confirmed in the BYD app on
7 Nov 2026 that this is the lowest grant the app allows, so there is nothing to narrow
(ADR-006). The collector only reads, and a leaked password plus Basic control could act on the
car, so keep the password in Secrets Manager only.

To see the grant the account holds and which realtime fields came back populated, by name only
(no value, VIN or location), run the audit. It is a login with the second account, so run it
only when the owner approves:

```bash
# Run from the repo, with the collector's venv (or any Python with pybyd installed).
source ~/repos/argus-config/envs/wsl2/bashrc.d/bitwarden.sh
S=$(bitwarden-session)
export BYD_USERNAME="$(bw get username 'atto1 BYD second account' --session "$S" --nointeraction)"
export BYD_PASSWORD="$(bw get password 'atto1 BYD second account' --session "$S" --nointeraction)"
uv run --no-project --with pybyd==0.0.80 python collector/read-byd.py --audit
```

A login with the second account does not sign the phone app out.

## Troubleshooting

| Symptom | Cause |
|---|---|
| `code=3008 Wrong email or password` | A new BYD account answers 3008 until it has been signed in to once in the BYD phone app, even with the right password. The second account's 3008 on 7 Nov 2026 cleared after its first phone sign-in (cause inferred, not proven). Sign in to the app once with that account, then retry once; do not retry in a loop. If the account is registered under a country other than Australia, set `ATTO1_BYD_BASE_URL` (e.g. `https://dilinkappoversea-sg.byd.auto`) and `ATTO1_BYD_COUNTRY` (e.g. `SG`) in the service's `collector.conf` drop-in. A known account with a wrong password answers 3002 and counts the tries left. |
| `BYD refused the realtime read with code 1001` (`BydEndpointNotSupportedError`) | The second account is a guest of the car (shared through Family and friends). Since 12 Nov 2026 BYD answers 1001 to a guest on every request that reaches the car unless the request declares the account as a guest; pybyd 0.0.80 and later do ([pyBYD#81](https://github.com/jkaberg/pyBYD/pull/81)), 0.0.79 does not. Fix: the venv must be on the pinned version, so re-run `scripts/owner-steps/77.sh` from `origin/deploy` (it rebuilds the venv with `uv venv --clear`). If the venv is already on 0.0.80 or later and 1001 persists, the cause is something else (an unsupported model or region, or a grant without live vehicle data): run `read-byd.py --audit` with the owner's approval and read the granted scopes. |
| `the account has no vehicle` | The ATTO 1 is not authorised to the second account (BYD app > Authorisation management). |
| The dashboard shows an old reading while the collector logs `sent ...` | Two vehicle rows: before [atto/5](https://github.com/deanjstone/atto/issues/5) the Worker made a second vehicle (with the VIN) beside one added by hand, and the dashboard showed the oldest. The Worker now attaches to the only vehicle without a VIN and the dashboard shows the vehicle with the latest reading. To merge two rows already there: `bash scripts/owner-steps/5.sh --dry-run`, then without `--dry-run` (it checks D1 before and after). |
| `the car sent no charge or range` | The car is offline or asleep; the run sends nothing and tries again in 15 minutes. |
| `the Worker answered 302` | Access redirected the request: the service token is wrong, expired, or not in the `ingest` policy. |
| `the Worker answered 401` / `403` | `INGEST_*` are not set in the deployed Worker / the token is not the named one. |
| `atto1-collector-push: the listener ended (...)` | The BYD sign-in was refused or the connection died; the unit starts it again in five minutes. `BYD login refused with code 3008` above it: see the 3008 row. |
| `atto1-collector-push: charge_start run failed (n of 3)` | The collector run for that event failed; the line carries the reader's last stderr line. After three it gives up on that event and the 15-minute timer records the charge. |
| `atto1-collector: BYD busy (1008), skipped` | BYD's realtime endpoint answered 1008 three times running (atto/39). Not a failure: the unit ends `succeeded`, `state.json` is untouched and the next timer reads again. If it persists for hours, check BYD's service status. |
| `atto1-collector-trigger: ... waiting` | A trigger is pending but the last run was under two minutes ago (either timer); it is picked up on a later tick. |
| `atto1-collector-trigger: the Worker answered 302 / 401 / 403 to the pending list` | The collector's token is not admitted (302), the Worker has no `INGEST_*` (401), or the token is not the collector's (403). Same causes as the ingest row above. |
| `atto1-collector-trigger: Command failed: ... (killed by SIGTERM)` | The reader ran past its 150 s timeout. The triggers stay pending and are retried (up to three runs each). The reader's stderr follows in the same line; the cause on the BYD side may be a slow position read while the car is moving. |
| `atto1-collector-trigger: giving up on N trigger(s) after 3 failed runs` | Three runs in a row failed for those triggers; they are acknowledged and no reading was recorded for them. Read the lines above for the cause. |
| `no position` after `tagged carplay_...` | The GPS read failed, the car was asleep, or BYD answered 0, 0 (its no-fix placeholder, never stored as a position, atto/21); the tagged reading was stored without a position and the trip shows `unknown`. |
| `the state file ... is not valid JSON` | Delete `~/.local/state/atto1-collector/state.json`; the next poll starts fresh (an open charge is lost). |
