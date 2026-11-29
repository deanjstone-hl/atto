---
summary: "Runbook for the CarPlay trigger (atto/6) and the Charge check Shortcut (atto/43): the iOS Shortcuts that post a connect, a disconnect or a manual charge check to atto1, the owner steps that make the endpoint and the homelab pick-up live, how to check a trip or a charge check was recorded, and what leaves the phone"
read_when:
  - "setting up or repairing the CarPlay connect and disconnect automations on the iPhone"
  - "a trip is missing from the dashboard, or a trip has no position"
  - "rotating the atto1-carplay-phone Access service token"
  - "asking what the phone sends to atto1 and what is stored"
  - "building or repairing the Charge check Shortcut (a manual charge check from the phone)"
---

# The CarPlay trigger

Decision and trade-offs: [ADR-006, Amendment 1](decisions/adr-006-read-only-byd-import-via-second-account.md#amendment-1-carplay-triggers-and-the-position-atto6).
The collector it triggers: [byd-collector.md](byd-collector.md).

## What it does

When the iPhone connects to or leaves CarPlay, a Shortcut posts the event to
`POST /api/collect/trigger` on atto1. Within about a minute the homelab runs the collector once,
tags that reading `carplay_connect` or `carplay_disconnect` and adds the car's position to it. The
dashboard pairs each connect with the next disconnect into a trip (duration, distance, charge
and range used, start and end point).

The phone sends only the event name. It never sees or sends a position: the position comes from
the car, through the second BYD account, and is stored only in the private D1 database.

A third event, `manual`, is for the **Charge check** Shortcut ([below](#the-charge-check-shortcut)):
it runs the collector once, reads no position and is never part of a trip.

## Owner steps, in order

These are live changes, so they are yours (tracked in
[atto/7](https://github.com/deanjstone/atto/issues/7)); the code that makes them useful is on `main`.

1. **Let the phone's token through Access, then tell the Worker its Client ID.** One command does
   steps 1 and 2 (the token `atto1-carplay-phone` already exists; this never creates or rotates it):

   ```bash
   bash scripts/owner-steps/7.sh --dry-run   # reads state, prints every action, changes nothing
   bash scripts/owner-steps/7.sh
   ```

   It adds the Access policy `carplay-trigger` (Service Auth, include that token) to the existing
   `atto1.myargus.cc` application, the way `ingest` admits the collector's token. It must be that
   application and not a separate one for `/api/collect/trigger`: every Access application has its
   own audience tag, and the Worker checks the one `ACCESS_AUD` (`worker/access.ts`), so a token
   issued through a path-specific application would be refused as `wrong audience`. Access then
   lets the token reach every path, and the Worker is what limits it: the phone token is accepted on
   `POST /api/collect/trigger` and answered 403 everywhere else, including `/api/ingest/byd`
   (`worker/collect.test.ts` pins this).
2. **Tell the Worker which token is the phone's.** The same script reads the token's Client ID from
   the Bitwarden item `atto1 CarPlay trigger (Access service token)` (the login username) and
   writes it to the Actions secret `ATTO_TRIGGER_CLIENT_ID` on `deanjstone/atto` and to Secrets
   Manager under the same name ([public-cutover.md](public-cutover.md)). It must be done
   **before** the next promotion: `deploy.yml` renders `wrangler.jsonc` from the Actions secrets
   and stops, changing nothing, while one is missing. (Since atto/10 `deploy.yml` reads the six `ATTO_*` values from the `actions` project of Secrets Manager instead; this step ran before that, and the key is now in `actions`.) It prints no value, and checks by reading
   back that the policy, the Actions secret and the Secrets Manager key exist.
3. **Promote** `main` as usual ([deploy-branch.md](deploy-branch.md)). The push to `deploy`
   applies migration `0002_collect_triggers.sql` and deploys the Worker.
4. **The homelab pick-up installs itself** when the promotion in step 3 runs
   `install-homelab.yml` (atto/18): it moves `~/repos/atto` to the promoted SHA, links
   `atto1-collector-trigger.service` and `.timer`, copies the collector's drop-in to the trigger
   service, reloads and enables the timer. The collector must already be installed with
   `scripts/owner-steps/77.sh` (the workflow stops, changing nothing, without its drop-in). Both
   services share a lock, so a timer run and a triggered run never read the car together. Check
   it: `gh run list --workflow install-homelab.yml --limit 1`, then
   `systemctl --user list-timers atto1-collector-trigger.timer`.
5. **Build the two automations on the iPhone** (below), then drive somewhere.

## The Shortcut

Make it twice, once per CarPlay event. On the iPhone: Shortcuts > Automation > New Automation >
**CarPlay**, then pick **Connects** (or **Disconnects**) and **Run Immediately** (not "Run After
Confirmation"). Turn **Notify When Run** off. Add one action, **Get Contents of URL**:

| Setting | Value |
|---|---|
| URL | `https://atto1.myargus.cc/api/collect/trigger` |
| Method | `POST` |
| Headers | `CF-Access-Client-Id`: `<the service token's Client ID>` |
| | `CF-Access-Client-Secret`: `<the service token's Client Secret>` |
| Request Body | `JSON`, one field: `event` (Text) = `carplay_connect` on the Connects automation, `carplay_disconnect` on the Disconnects one |

The Client ID and Secret are in the Bitwarden item `atto1 CarPlay trigger (Access service token)`.
Paste them into the Shortcut only; they are not in this repository and should not be in a
screenshot, a chat or a note. The JSON body type makes the Shortcut send
`Content-Type: application/json`, which the Worker requires (415 otherwise).

An answer of `202` with `{"id": ..., "event": ...}` means it was filed. The Shortcut has no
reason to look at it; a failure is silent on the phone, so check the homelab (next section) the
first time.

## The Charge check Shortcut

A button on the phone that reads the car's charge now (atto/43). It needs the same token, URL and
promotion as the CarPlay ones, so build it after the owner steps above. It is a normal Shortcut,
not an automation, so Siri, the Home Screen and the Action Button all work.

On the iPhone: Shortcuts > **+** > name it **Charge check**. Add these actions:

1. **Get Contents of URL**, set exactly as the CarPlay ones above (URL
   `https://atto1.myargus.cc/api/collect/trigger`, `POST`, the two `CF-Access-Client-*` headers,
   Request Body `JSON`) with one field: `event` (Text) = `manual`.
2. **Get Dictionary from Input** (the answer of step 1).
3. **Get Dictionary Value** for each field you want to show, or one **Show Result** / **Show
   Notification** that uses them:

   | Key | Meaning |
   |---|---|
   | `soc_pct` | Charge, percent |
   | `range_km` | Range the car shows, km |
   | `charging` | `true` while a charge is open, else `false` (use **If** on it) |
   | `charge_started_at` | When the open charge began (null when not charging) |
   | `charge_energy_kwh` | kWh put in so far (null when not charging, or no battery capacity is set) |
   | `read_at` | When the car took the reading (UTC; use **Format Date** for local time) |

   Every field is `null` before the first reading ever stored, with `charging` `false`. There is
   never a position in the answer.
4. Name it **Charge check**. Then: **Add to Home Screen** (the Shortcut's share sheet), say "Hey
   Siri, Charge check", or set it under Settings > Action Button > Shortcut.

The answer is the **latest reading already stored**, so it shows at once and may be up to 15
minutes old (the timer's period). The tap also files a `manual` trigger: within about a minute the
homelab reads the car, tagged `manual`, and a second tap a minute later shows that fresh reading.
Taps closer than two minutes to the last run wait for a later tick (the same debounce as the CarPlay
events), and a trigger waiting longer than 30 minutes is dropped. Check it: after a tap, on the
homelab within two minutes, `journalctl --user -u atto1-collector.service -n 20 --no-pager` ends
`tagged manual` (and no `position` text).

## The Scriptable widget (atto/50)

A home-screen widget that shows the charge without waking the car.
Its script is [scriptable/atto-charge-widget.js](scriptable/atto-charge-widget.js).

- **Refresh** calls `GET /api/collect/peek` with the same phone token. It answers the same fields
  as a `manual` check (`soc_pct`, `range_km`, `charging`, `charge_started_at`,
  `charge_energy_kwh`, `read_at`, never a position), reads the latest stored reading and files
  **no** trigger. iOS refreshes the widget on its own schedule, so a `manual` refresh would wake
  the car's telematics every time.
- **A tap** on the widget opens the Charge check Shortcut (`shortcuts://run-shortcut?name=Charge%20check`),
  which files a `manual` trigger as described above. A tap is the only thing that wakes the car.

Build it (owner steps, after the Charge check Shortcut works):

1. In Scriptable, create a script named `atto1 charge` and paste in the file's contents.
2. Store the peek URL (the Worker's `/api/collect/peek` address, the same host as the Shortcuts)
   and the token in the Scriptable Keychain, once, from the Scriptable console. The token values are
   the Client ID and Secret of the Bitwarden item `atto1 CarPlay trigger (Access service token)`;
   do not put them in the script or in a chat:

   ```js
   Keychain.set("atto1-peek-url", "<the /api/collect/peek URL>")
   Keychain.set("atto1-client-id", "<Client ID>")
   Keychain.set("atto1-client-secret", "<Client Secret>")
   ```

3. Run the script once. It previews the widget; then long-press the Home Screen, add a Scriptable
   widget, and pick `atto1 charge`.

The `peek` path is live only after the promotion that ships it. Until then the widget shows
"No answer from atto1; will retry".

Check it: after a widget refresh, on the homelab, `journalctl --user -u atto1-collector.service -n 20 --no-pager`
has no new `tagged manual` line. A tap on the widget adds one within about a minute.

## Check it worked

Tap the automation's **Run** once, or connect to CarPlay, then on the homelab within two minutes:

```bash
journalctl --user -u atto1-collector-trigger.service -n 20 --no-pager
journalctl --user -u atto1-collector.service -n 20 --no-pager
```

Expect `atto1-collector-trigger: 1 trigger(s) pending; running once for carplay_connect`, and a
collector line ending `, tagged carplay_connect, position read` (or `no position`). The Trips
card on the dashboard then shows the trip in progress; it completes when the disconnect is read.

## What gets stored and when

- One `collect_triggers` row per request, one `collect_acks` row when the homelab has handled
  it, a tagged reading with its position (migration `0002`). Nothing is updated or deleted.
- Each event gets its own run, oldest first, tagged with that event: a connect and a disconnect
  filed together are two runs, so the trip's connect reading survives. Repeats of the same event
  at the head of the queue share one run. No run starts within two minutes of the end of the
  last (either timer), so the next event waits for a later tick. A run that fails leaves its
  triggers pending and is tried again, up to three runs per trigger, then dropped. A trigger
  older than 30 minutes is dropped from the list.
- A `manual` run is stored the same way: one trigger row, one ack row, a reading tagged `manual`
  with no position. Trips skip it.
- The 15-minute timer's readings carry no tag and no position, as before.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Nothing in the trigger journal | The Shortcut did not run (check the automation is **Run Immediately** and CarPlay really connected), Access refused the token (step 1), or the timer is not enabled (`systemctl --user list-timers atto1-collector-trigger.timer`). |
| `the Worker answered 302 to the pending list` | The collector's own token is not admitted by Access; see [byd-collector.md](byd-collector.md). |
| Phone gets 401 | The Worker does not know the token: `ATTO_TRIGGER_CLIENT_ID` is empty or wrong in the deployed Worker (step 2, then a promotion). |
| Phone gets 403 | The token reached the Worker but is the collector's, or the path is wrong. The phone token reaches `/api/collect/trigger` only. |
| Phone gets 415 or 422 | The body is not JSON, or `event` is not exactly `carplay_connect`, `carplay_disconnect` or `manual`. |
| A trip shows `Start: unknown` (or `End: unknown`) | The GPS read failed or the car had no fix (`no position` in the log; BYD answers 0, 0 for no fix, which is never stored as a place, atto/21), or the car was asleep or offline; the reading is still stored and the trip still counts. |
| A trip never completes | The disconnect Shortcut did not run, or its reading failed. A connect followed by another connect starts a new trip; a lone disconnect is skipped. |
| `waiting` in the log | Another run was under two minutes ago. The trigger stays pending and is picked up on a later tick. |

## Rotating the token

Rotate `atto1-carplay-phone` in Zero Trust > Access > Service credentials, update the Bitwarden
item and `ATTO_TRIGGER_CLIENT_ID` (Actions and Secrets Manager), promote, then paste the new
Client ID and Secret into all three Shortcuts (the two CarPlay automations and Charge check). A leaked token can only file triggers, which cost at
most one collector run every two minutes, and read the latest charge, range and charging state
through a `manual` answer (never a position).
