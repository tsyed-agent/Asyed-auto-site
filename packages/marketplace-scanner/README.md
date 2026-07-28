# GTA vehicle deal scanner

This repository contains a local-first vehicle scanner for Toronto/GTA. It searches Kijiji and AutoTrader, preserves source evidence in SQLite, classifies seller evidence, and ranks candidates with repair-adjusted asking-price estimates.

```mermaid
flowchart LR
  plan["Plan model and source tasks"] --> search["Search Kijiji and AutoTrader"]
  search --> filter["Apply model, year, km, price, keyword, and seller filters"]
  filter --> enrich["Prioritize and enrich listing details"]
  enrich --> persist["Persist listings, images, attributes, and evidence"]
  persist --> api["Expose REST search and image-pointer API"]
  persist --> deal["Optional run: verify URLs, value, score, and gate"]
```

## Latest verified snapshot

All figures in this section are the **2026-07-21 run snapshot**, run `run_1784659605436`, Toronto/GTA, smoke mode. They are documentation evidence, not a live dashboard.

| Measure | Snapshot |
|---|---:|
| Planned/completed search tasks | 6 / 6 |
| Search requests | 6 |
| Raw observations | 219 |
| Unique candidates after source filtering/dedupe | 92 |
| Prioritized detail requests / enriched | 12 / 12 |
| Task failures / runtime errors | 0 / 0 |
| Duration | 24.502 seconds |
| Enriched seller classifications | 6 private, 6 unknown, 0 dealer, 0 conflict |
| Final tiers | 9 discard, 3 review, 0 alerts |
| Facebook requests | 0; disabled |

The raw-source split was Kijiji `179` over four searches and AutoTrader `40` over two searches. A further `91` dealer-marked search stubs were source-filtered before detail. The remaining malformed/duplicate/source-skip split was not separately instrumented and must not be derived from these totals.

## Source truth

| Source | Current truth |
|---|---|
| Kijiji | Enabled direct HTTP scraper; live in the snapshot |
| AutoTrader Canada | Enabled direct HTTP scraper; live in the snapshot |
| Facebook Marketplace | Client exists, but disabled; 0 requests in the snapshot and not live-verified |
| KBB / Canadian Black Book | No unattended numeric runtime method validated |
| MCP | No MCP server or tool runtime exists; the app exposes REST only |

## Quick start

```bash
cd kijiji-vehicle-scanner
npm test
node src/cli.js scan --smoke --max-details 12
node src/cli.js run --smoke --max-details 12 --max-url-checks 12 --max-valuations 1
node src/cli.js api --port 8787
```

The first command scans only. `run` additionally performs the optional URL, valuation, and deal-score pipeline. Use `node src/cli.js scan` for configured full mode; it is planned and budgeted but has not yet been live-validated as a complete 12-model crawl.

## Documentation

- [Application operator guide](kijiji-vehicle-scanner/README.md)
- [Product requirements](kijiji-vehicle-scanner/docs/PRD.md)
- [Pipeline dashboard snapshot](kijiji-vehicle-scanner/docs/pipeline-dashboard.md)
- [Architecture and API](kijiji-vehicle-scanner/docs/architecture.md)
- [Dealer detection](kijiji-vehicle-scanner/docs/dealer-detection.md)
- [Pricing methodology](kijiji-vehicle-scanner/docs/pricing.md)
- [Deployment options](kijiji-vehicle-scanner/docs/deployment-options.md)
- [Handoff](kijiji-vehicle-scanner/docs/HANDOFF.md)
- [Seller outreach design](kijiji-vehicle-scanner/docs/seller-outreach-design.md)

## Explicit status boundary

This project is **not finished**. Full production coverage, scheduling, Facebook collection, KBB/CBB runtime pricing, MCP integration, seller messaging, complete funnel instrumentation, and final end-to-end acceptance remain unverified or unimplemented. The documentation describes what exists, what the snapshot proves, and what still needs evidence.
