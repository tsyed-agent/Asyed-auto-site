# Scan scheduling and execution host

Where the daily crawl actually runs, and what is known to be healthy.

## Current host: the OpenClaw VM, via systemd user timers (since 2026-07-25)

Three hosts were tried, in order, and each was missing something:

1. **GitHub Actions** had Cloudflare secrets but scraped Kijiji from a
   datacenter IP that drew `429`s (2026-07-24: 4,156 AutoTrader listings vs.
   10 Kijiji). Actions also stopped being viable outright that day — every job
   began failing in 3–6 seconds on a billing error. All four workflows are
   **disabled at GitHub** (`gh workflow disable`) *and* have had their
   `schedule:`/`push:` triggers removed, so re-enabling one cannot silently
   start a second scheduler against the same D1 database. `scan-watchdog.yml`
   was deleted outright. What remains is dispatch-only, as break-glass if
   Actions billing is ever restored.
2. **This Mac**, via launchd, had Cloudflare OAuth and clean residential
   egress to Kijiji, but sleeps and is not always on — a scan mid-run dies if
   the lid closes past what `caffeinate -i` covers, and nothing runs at all
   while the laptop is off. **The launchd schedule has been uninstalled** —
   nothing scan-related runs on this Mac anymore.
3. **The OpenClaw VM** is always up and its egress reaches Kijiji unthrottled
   (2026-07-24: 48/48 Kijiji searches per segment, ~950 pages, 8,104 listings,
   zero rate limits) — the datacenter IP problem was GitHub's runners
   specifically, not "any cloud host." On 2026-07-28 the VM's Wrangler
   credential was found expired. Scans still write the durable local SQLite
   database, but D1 publication is blocked until authentication is restored.

The scanner now runs exclusively on the VM:

```
scripts/launchd/run-segment.sh     one segment: scan → dedupe → d1-push
scripts/launchd/run-sweep.sh       one delisting sweep
scripts/systemd/install.sh         installs/enables the ten systemd user timers
scripts/systemd/install.sh --status        what's loaded, plus recent logs
scripts/systemd/install.sh --uninstall     remove the schedule
```

Both `run-segment.sh` and `run-sweep.sh` are shared with the (now retired)
launchd path — they probe for `node`/`caffeinate` at runtime rather than
branching on OS, so the runner logic itself never forked.

Six scan timers at the same Toronto nominals the Actions crons targeted, each
fuzzed 0–20 min by the runner: **am1 06:00, am2 07:15, am3 08:30, pm1 22:00,
pm2 23:15, pm3 00:30**. Four delisting-sweep timers run outside those windows.
All ten are `systemctl --user enabled`, and `loginctl enable-linger ubuntu`
keeps them firing across SSH logout — nothing needs to stay attached to the
box for the schedule to run.

`OnCalendar` carries an explicit `America/Toronto` suffix (systemd ≥ 252)
because the VM's system clock is UTC — this keeps the scan windows anchored to
local market hours and avoids the DST drift the old UTC Actions crons had.
`Persistent=true` replays a slot missed while the VM was down instead of
skipping the day, and `TimeoutStartSec=6h` kills a wedged run rather than
letting it hold its segment lock into the next day.

### Verifying it is actually writing

```bash
npx wrangler d1 execute kijiji-scanner --remote --command \
  "select marketplace, count(*) n, max(last_seen_at) newest from listings group by 1;"
```

`newest` should be within a few hours of the last scheduled segment. Verified
end-to-end on 2026-07-25: am1/am2/am3 each completed (`systemctl --user status
kijiji-scan-am1.service` → `code=exited, status=0/SUCCESS`) and pushed —
24,159 new listings landed in D1 that morning (14,735 AutoTrader, 9,424
Kijiji), a healthy mix rather than the AutoTrader-only skew earlier hosts
produced. To check on the VM directly:

```bash
ssh openclaw "systemctl --user list-timers"
ssh openclaw "systemctl --user status kijiji-scan-am1.service --no-pager"
```

### D1 publication recovery and watermark

The scheduled publisher first runs a read-only D1 preflight. It has a bounded
60-second internal budget, two attempts per batch, a 75-second process
deadline, and one global publisher lock. The first exhausted batch stops the
push; remaining idempotent rows are deferred. The segment service exits `3`
when scanning succeeded but publication did not, so systemd cannot report a
false success.

The durable cursor is `data/d1-publish-watermark`. A failed push never advances
it. A missing cursor fails closed rather than guessing that the current run is
a safe starting point. After restoring Wrangler authentication, run a complete
reconciliation, verify source counts in D1 against the local DB, and only then
write that verified reconciliation timestamp to the cursor file.

## Dashboard deploys

The push-triggered deploy workflow is retired. Deploy locally (or from the
VM, or from any machine with `wrangler` authenticated to this account):

```bash
cd kijiji-vehicle-scanner/dashboard && npx wrangler deploy
```

`/api/market` is edge-cached 30 min (`worker.js`); append a cache-buster
(`?v=2`) to `index.html` when verifying a fresh deploy, since that route is
`no-cache` already and won't need one.

## Resolved: Kijiji was being starved, twice over

Between 2026-07-21 and 07-24 Kijiji returned almost nothing — 293 listings
against AutoTrader's 19,044 (98.5%), pushing the corpus to 79% dealer and
undercutting the private-seller premise. Two independent causes, both fixed:

1. **Datacenter IP.** GitHub's runners were getting `HTTP 429` from Kijiji.
   Both this Mac's residential IP and the OpenClaw VM's egress fetch full
   result pages with no rate limiting at all, including private-seller
   details. Moving the host fixed this outright.
2. **The circuit breaker treated a 429 as an outage.** One rate-limit
   response opened a flat **2 h** circuit — longer than the rest of the run —
   and every remaining Kijiji task was marked `skipped`, not `failed`, so a
   scan that reached one of 88 planned searches still reported `ok`.

   `src/core/circuit.js` now separates the two failure modes: rate limits get
   a short exponential backoff (1m → 2m → 4m …, capped at 15m) that never
   counts toward the hard-failure threshold, while genuine failures still open
   the long cooldown. The task loop **waits out** a short pause when the wall
   budget allows instead of abandoning the source, and `starvedSources()`
   marks any run where a planned source completed zero searches as `partial`.

## Mac-side cleanup (2026-07-25)

The Mac's `data/kijiji.sqlite` working copy, `out/` exports, `.wrangler`
caches, and the retired launchd schedule were removed once (a) any local rows
not yet in D1 were reconciled with a manual `d1-push`, and (b)
`data/at-estimates.sqlite` — a standalone dataset never synced to D1 — was
copied to the VM and archived as a GitHub Release asset
(`at-estimates-backup-2026-07-25`). The Mac now holds only the git-tracked
source; all scanner state lives in D1 (durable) and on the VM (working copy).
