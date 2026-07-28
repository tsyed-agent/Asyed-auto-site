# Kijiji vehicle scanner

The app is a local Node.js CLI that searches Toronto/GTA vehicle listings from Kijiji and AutoTrader, applies configured safety filters, stores source evidence in SQLite, and serves a small REST API. It is an evidence-preserving scanner and ranking aid, not a completed production buying system.

The July 28 production incident, data reconciliation, and performance changes
are documented in [2026-07-28 scanner recovery](docs/2026-07-28-recovery.md).

## Operator commands

Run from this directory with Node.js 22 or newer:

```bash
npm test
node src/cli.js scan --smoke --max-details 12
node src/cli.js scan
node src/cli.js export
node src/cli.js archive --source kijiji --make Honda --model Civic --year-min 2015 --year-max 2020 --batch-size 25
node src/cli.js run --smoke --max-details 12 --max-url-checks 12 --max-valuations 1
node src/cli.js api --port 8787
node src/cli.js report
node src/cli.js search -- make=Honda model=Civic private_only=1 marketplace=autotrader
```

| Command | Behavior |
|---|---|
| `scan` | Search, filter, enrich, persist, and write scan reports. It does not run URL checks or pricing. |
| `export` | Export the complete persisted SQLite database to `out/export/full.json`, listing evidence to `out/export/listings.csv`, and every search observation to `out/export/search_observations.csv`. |
| `archive` | Stream every paginated search observation and detailed listing snapshot for an explicit make/model/year scope, including dealers, without price/km/risk filtering. |
| `run` | Runs the scan and then the optional deal pipeline: URL checks, live asking comps, repair extraction, scoring, and confirmation gates. |
| `--smoke` | Uses the first two models, 6 planned tasks, Kijiji broad searches only, and AutoTrader broad searches; no Kijiji deep tasks. |
| `--no-resume` | Ignores reusable task checkpoints for the invocation. |
| `--include-dealers` | Includes dealer listings in the scan; this overrides the default exclusion for that invocation. |
| `--max-details N` | Caps detail enrichment for the scan. |
| `--max-url-checks N` / `--max-valuations N` | Caps optional `run` pipeline work. |

## Current source status

| Source or feature | Status in this checkout |
|---|---|
| Kijiji | Enabled direct HTTP scraper; Toronto/GTA search and detail paths are implemented. |
| AutoTrader Canada | Enabled direct HTTP scraper; search and detail paths are implemented. |
| Facebook Marketplace | Cursor pagination and proxy support are implemented. Config remains disabled until `SMARTPROXY_URL` is installed on OpenClaw; proxy setup fails closed. The July 28 recovery imported 490 historical Facebook rows into the working DB. |
| MCP | Not implemented. `KijijiClient`, `AutoTraderClient`, and `FacebookClient` are direct HTTP clients; the API below is REST, not MCP. |
| KBB / Canadian Black Book | Not implemented as unattended numeric methods. |
| Seller messaging | Not implemented; see [seller outreach design](docs/seller-outreach-design.md). |
| Scheduling | Six segmented systemd user timers run on OpenClaw. The runner now bounds final publication and reports D1 failure separately from scan success. |
| Full coverage | The reviewed catalog has 57 models. Kijiji and AutoTrader exhaust pagination; the emergency 100-page ceiling is reported as partial rather than healthy. |

## 2026-07-21 run snapshot

The following is a static documentation snapshot, not a live dashboard: run `run_1784659605436`, Toronto/GTA, smoke mode.

| Measure | Value |
|---|---:|
| Models | Civic and Accord |
| Search tasks / requests | 6 / 6 |
| Raw observations | Kijiji 179; AutoTrader 40; total 219 |
| Unique candidates after source filtering/dedupe | Kijiji 52; AutoTrader 40; total 92 |
| Detail requests / enriched | 12 / 12, balanced 6 Kijiji / 6 AutoTrader |
| Task failures / runtime errors | 0 / 0 |
| Duration | 24.502 seconds |
| Seller classification | Kijiji 5 private / 1 unknown; AutoTrader 1 private / 5 unknown |
| Tiers | Kijiji 6 discard; AutoTrader 3 discard / 3 review; total 9 discard / 3 review / 0 alerts |
| Facebook | 0 requests; disabled |

The 91 dealer-marked search stubs were source-filtered before detail. The remaining malformed/duplicate/source-skip split is not separately instrumented. The current CLI scan did not execute URL checks or pricing; those results must not be mixed with the separate Phase 3 live deal run documented in [pricing](docs/pricing.md).

## Coverage and budgets

The configured catalog has 57 reviewed models split across six density-balanced
segments. The global inventory policy spans model years 2005–2022 and each
model narrows that range to its real production years. Kijiji and AutoTrader
search pagination and detail selection are uncapped (`0`); the hard safeguards
are 20,000 requests, a five-hour wall clock, and a 100-page per-search emergency
ceiling. Reaching one of those guards makes the run `partial`.

Details are incremental rather than count-capped: new, never-enriched, visibly
changed, and seven-day-stale listings are downloaded; unchanged rows only move
`last_seen_at`. This preserves breadth while avoiding repeated detail requests.
Smoke mode intentionally plans 6 shallow tasks across the first two models.

## Filters and tags

The Kijiji/AutoTrader policy is inclusive years 2005–2022 (further narrowed by
model), odometer strictly below 300,000 km, CAD $3,000–$80,000 when a price is
present, a 150 km GTA radius, and configured make/model token matching.
Facebook's source-specific policy is 100 km, CAD $3,000–$8,000, and strictly
below 200,000 km. Dealer inventory is currently retained and tagged rather than
discarded. Missing year, km, price, or seller evidence is preserved and can
remain `review`; it is not silently promoted to a confirmed deal.

The complete exclusion keyword and negation lists, feature tags, risk tags, seller evidence signals, and widening plan are in [pipeline dashboard](docs/pipeline-dashboard.md) and [dealer detection](docs/dealer-detection.md).

## Stored data and outputs

| Path | Purpose |
|---|---|
| `data/kijiji.sqlite` | SQLite evidence store: sellers, listings, image pointers, attributes, runs, tasks, extractions, valuations, URL checks, scores, and seller classifications. |
| `data/cache.json` | Task checkpoints, reusable results, circuit state, and run cache. |
| `out/latest.json` | Latest scan payload. |
| `out/latest.md` | Latest human-readable scan report. |
| `out/new-alerts.json` | Newly detected scan alerts. |
| `out/deals/latest.json` / `out/deals/latest.md` | Optional `run` pipeline output. |

Images are not downloaded into SQLite. The database stores CDN URL pointers; the API can redirect to the allowed Kijiji CDN or proxy bytes on demand.

## REST API

Start it with `node src/cli.js api --port 8787`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Liveness and configured location. |
| GET | `/api/stats` | Listing, alert, image, seller, run, make, and recent-run counts. |
| GET | `/api/runs` | Up to 20 runs with parsed stats. |
| GET | `/api/listings` | Filtered listing search. |
| GET | `/api/listings/:id` | Full listing, seller, images, attributes, extractions, and latest seller classification. |
| GET | `/api/listings/:id/images` | Image-pointer catalog and stream paths. |
| GET or HEAD | `/api/images/:listingId/:index?size=thumb\|medium\|full&mode=redirect\|proxy` | Redirect or proxy an allowed Kijiji CDN image pointer. |
| GET | `/api/sellers/:id` | Seller and up to 100 matching listings. |
| GET | `/` or `/api` | Endpoint and sort-option index. |

Listing query parameters are `make`, `model`, `year_min`, `year_max`, `max_km`, `min_price`, `max_price`, `q`, `tier` (`alert` default, or `review`, `discard`, `all`), `condition`, `for_sale_by`, `location`, `seller_id`, `marketplace`, `private_only`, `minimum_private_confidence`, `is_dealer`, `has_images`, `sort`, `limit`, `offset`, and `lite=1`. Sort options are `posted_at_desc`, `posted_at_asc`, `price_asc`, `price_desc`, `km_asc`, `year_desc`, and `seen_desc`.

```bash
curl 'http://127.0.0.1:8787/api/listings?make=Honda&model=Civic&year_min=2015&year_max=2020&max_km=165000&private_only=1&lite=1'
curl -I 'http://127.0.0.1:8787/api/images/<listingId>/0?size=medium&mode=redirect'
```

The server exposes `minimum_private_confidence`, but custom numeric threshold handling over raw HTTP query strings is not separately validated in this documentation task; rely on the default `0.6` gate unless that behavior is tested in product code.

## Detailed documentation

- [PRD](docs/PRD.md)
- [Pipeline dashboard snapshot](docs/pipeline-dashboard.md)
- [Architecture and API](docs/architecture.md)
- [Dealer detection](docs/dealer-detection.md)
- [Pricing](docs/pricing.md)
- [Deployment options](docs/deployment-options.md)
- [Handoff](docs/HANDOFF.md)
- [Engineering decisions](docs/decisions.md)
- [Seller outreach design](docs/seller-outreach-design.md)

## Not finished

This app does not claim an enabled recurring Facebook run until OpenClaw has a
working proxy credential, KBB/CBB pricing, MCP tools, automated seller
messaging, or final acceptance. Cloudflare publication also remains unhealthy
until OpenClaw authentication is restored and a verified reconciliation
watermark is initialized. See the July 28 recovery document for the exact
remaining gates and the measured-data plan for a 30-minute segment target.
