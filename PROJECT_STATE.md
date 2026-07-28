# Project State

## What this project is

Marketplace-Autoonomus-Car-Deal-hunter finds and evaluates wholesale vehicle deals from online marketplaces in the GTA. It preserves real listing and comparable evidence, prices repair risk, and fails closed rather than publishing guessed values.

## Current status

- Works: Phases 0–5 are complete and 76 tests pass. Kijiji and AutoTrader live smoke scans, deterministic filtering, persisted seller classification, two independently evidenced asking-price methods, repair adjustment, wholesale max-bid logic, deal scoring, reports, and the REST API are implemented. Confirmation fails closed unless the URL is current, two valid valuation methods exist, the score passes, and current-run evidence supports a private seller.
- Broken: The normal filtered scan still returns `partial` for the two AutoTrader Toyota RAV4 HTTP 404 searches, and the main market-value goal is incomplete: runtime pricing uses live Kijiji/AutoTrader asking-price comparables, not KBB/CBB or completed-sale wholesale/retail values. The new archive pull is separate from those filters and preserves raw search observations and run-scoped detail snapshots.
- Untested/incomplete: GitHub-hosted cloud execution, REST API smoke, Facebook path, complete per-filter funnel counters, KBB/CBB or other licensed market-value method, and Phase 8 acceptance. MCP is not implemented. Seller messaging remains design-only.

## Execution host (2026-07-24)

The scheduled scan runs **on this Mac via launchd**, not GitHub Actions — Actions
began refusing every job on billing. All workflows are disabled at GitHub and had
their schedule/push triggers removed; `scan-watchdog.yml` was deleted. Six segments
at Toronto local nominals (am1 06:00 … pm3 00:30), installed with
`kijiji-vehicle-scanner/scripts/launchd/install.sh`. Dashboard deploys are manual:
`npx wrangler deploy` from `kijiji-vehicle-scanner/dashboard/`.

This also fixed Kijiji, which had been starved since 2026-07-21 (293 listings vs
AutoTrader's 19,044). Two causes: GitHub's datacenter IP was drawing `HTTP 429`
where this Mac's residential IP is not rate-limited at all, and the circuit breaker
treated a single 429 as a 2 h outage while reporting skipped tasks as `ok`. See
`kijiji-vehicle-scanner/docs/scheduling.md`.

## Last session

2026-07-21 — Merged PR #1 into `main` as `987a718` and deleted the implementation branch, leaving one local and remote source-of-truth branch. Ran the full live 216-task crawl: 214 tasks succeeded, 2 AutoTrader RAV4 tasks returned HTTP 404, 763 candidates were found, 120 details were enriched, 16 new alerts and 46 reviews were saved, and the run completed as `partial` in 586.6 seconds. Added and ran the dealer-inclusive archive pull for Honda Civic years 2015–2020 with no price/km/risk filtering: Kijiji persisted 9,670 search observations and 257 detail snapshots across the initial and corrected continuation runs; AutoTrader completed 82 pages, 1,626 observations, and 596 detail snapshots with zero detail failures. The final export contains 15,214 search observations, 1,373 snapshots, 948 listings, 15,498 attributes, and 5,512 extracted tags. Verified the full suite at 76/76. Created `out/export/listings_requested.csv` with the requested 17 listing fields and all 948 listings. Confirmed that current runtime pricing is Kijiji/AutoTrader asking comps only; KBB/CBB is not implemented. Phase 5, documentation, and the once-daily serialized workflow are merged; cloud execution, Facebook, API smoke, and later acceptance gates remain unverified.

## Next task

First choose and validate an authorized market-value source for wholesale/retail ranges (KBB/CBB licensed endpoint, another documented valuation provider, or an explicitly accepted asking-price proxy), then add it as a separately identified valuation method with evidence and compare it against the existing Kijiji/AutoTrader asking comps. Diagnose the AutoTrader Toyota RAV4 HTTP 404s in `kijiji-vehicle-scanner/src/autotrader/client.js`, then rerun the normal filtered scan. After that, run `.github/workflows/kijiji-scan.yml` manually in smoke mode and smoke the REST routes from `src/api/server.js`.

## Key files map

- `README.md` — current repository documentation.
- `PROJECT_STATE.md` — plain-English project status and handoff.
- `kijiji-vehicle-scanner/` — scanner application.
- `kijiji-vehicle-scanner/docs/decisions.md` — recorded operating choices and constraints.
- `kijiji-vehicle-scanner/out/verification/phase0/SUMMARY.md` — baseline test and live-smoke evidence.
- `kijiji-vehicle-scanner/config/deal_policy.json` — authoritative business policy.
- `kijiji-vehicle-scanner/out/verification/phase1/SUMMARY.md` — policy/schema/migration evidence.
- `kijiji-vehicle-scanner/src/verify/url.js` — source-aware live detail verification.
- `kijiji-vehicle-scanner/src/core/identity.js` — deterministic cross-source grouping.
- `kijiji-vehicle-scanner/out/verification/phase2/SUMMARY.md` — balanced live-run and report evidence.
- `kijiji-vehicle-scanner/src/pricing/` — comparable valuation, repair extraction, and deterministic score.
- `kijiji-vehicle-scanner/config/repair_costs.json` — editable CAD repair assumptions.
- `kijiji-vehicle-scanner/docs/pricing.md` — pricing methodology and KBB/CBB validation boundary.
- `kijiji-vehicle-scanner/docs/pipeline-dashboard.md` — exact measured scrape funnel and configured full-plan comparison.
- `kijiji-vehicle-scanner/docs/architecture.md` — runtime flow, deal sequence, database ERD, and API map.
- `kijiji-vehicle-scanner/docs/dealer-detection.md` — seller evidence, thresholds, live audit, and limitations.
- `kijiji-vehicle-scanner/docs/deployment-options.md` — daily schedule, cloud choices, overlap, and archive boundary.
- `kijiji-vehicle-scanner/docs/HANDOFF.md` — operator commands, status, next gates, and stop/go boundary.
- `kijiji-vehicle-scanner/out/verification/phase3/SUMMARY.md` — two-method live valuation evidence.
- `kijiji-vehicle-scanner/docs/seller-outreach-design.md` — future human-approved contact architecture; no send implementation.
- `kijiji-vehicle-scanner/docs/seller-outreach-research.md` — concise primary-source contact-channel note.
- `kijiji-vehicle-scanner/out/verification/phase4/SUMMARY.md` — non-transmission and design evidence.
- `kijiji-vehicle-scanner/docs/scheduling.md` — execution host (OpenClaw), deploy path, and Kijiji circuit-breaker issue.
- `.github/workflows/daily-scan.yml`, `scan-watchdog.yml` — the six-segment Actions crons; superseded by OpenClaw and currently failing on billing.
- GitHub Project #3 / issue #2 — remaining execution tracker and program gate. PR #1 is merged.
