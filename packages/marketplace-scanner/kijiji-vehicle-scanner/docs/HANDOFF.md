# Handoff

## Current status

The project is almost done, but not finished. The core scanner, evidence store, deterministic filters, seller classification, REST API, live asking-price methods, repair adjustment, deal score, and documentation are near complete. The remaining acceptance work is operational and end-to-end: full crawl, Facebook path decision/validation, cloud-run smoke, API smoke, Phase 8 acceptance, and final PR merge.

### Latest verified snapshot

This is the **2026-07-21 run snapshot**, run `run_1784659605436`, Toronto/GTA, smoke mode; it is not a live dashboard.

| Measure | Result |
|---|---:|
| Models | Civic and Accord |
| Tasks / search requests | 6 / 6 |
| Raw observations | 219: Kijiji 179, AutoTrader 40 |
| Unique candidates | 92: Kijiji 52, AutoTrader 40 |
| Detail requests / enriched | 12 / 12: 6 per source |
| Failures / runtime errors | 0 / 0 |
| Duration | 24.502 seconds |
| Classification | 6 private, 6 unknown, 0 dealer, 0 conflict |
| Tiers | 9 discard, 3 review, 0 alerts |
| Facebook | 0 requests; disabled |

The 91 dealer-marked search stubs were dropped before detail. The malformed/duplicate/source-skip split is not instrumented. The current scan did not run URL checks or pricing.

## Working and not working

| Area | Status |
|---|---|
| Kijiji and AutoTrader local scanning | Working and smoke-validated |
| Filters and metadata | Working: 2012–2020 inclusive, km <200,000, CAD 3,000–80,000 when present, GTA/model matching, negation-aware exclusions, seller evidence, vehicle fields, attributes, image pointers, extractions, run/task records |
| Live pricing | Working in the separate Phase 3 run for AutoTrader and Kijiji asking comps; not part of the latest CLI scan |
| REST API | Implemented, not live-smoked |
| Full 216-task crawl | Configured, not end-to-end live-validated |
| Facebook path | Client exists but disabled and not live-verified |
| KBB/CBB | Absent as unattended numeric methods |
| MCP | Absent; REST is the only API boundary |
| Seller messaging | Design only; no transmission implementation |
| Cloud deployment | No deployment live-verified |

Known gaps are exact and intentional: dealer stubs are dropped before full persistence; per-filter funnel counters are not instrumented; KBB/CBB are absent; MCP is absent; the REST API has not been live-smoked; and `as-is`/`needs-work` are currently hard exclusions even though repairable signals are scored elsewhere. Measure yield and false exclusions before changing those rules.

## Overlap and archive assessment

- The current listings table is current-state, with idempotent upsert by listing ID and unique URL. `first_seen_at` is preserved; `last_seen_at` and `updated_at` refresh. Cross-source duplicates are grouped for decisions, but source records remain.
- Run-scoped history exists for `scrape_runs`/`scrape_tasks`, valuations, URL checks, deal scores, and seller classifications.
- Missing: a listing observation/price history table. Price/detail changes overwrite current listing fields, so this is not a complete archive.
- Task-cache reuse is 8 hours, but after expiry the planner can search and re-enrich old records; there is no strong unchanged-fingerprint/detail-refresh TTL gate yet.
- The workflow is now configured for one serialized run per day with `cancel-in-progress: false`; hosted execution is not yet verified.
- Recommended next data fix: add `listing_observations` or `price_history` keyed by `listing_id`/`run_id` plus a search-stub fingerprint; skip unchanged details for 24–72 hours; always refresh alert/review candidates and stale URLs.

This archival/incremental optimization is not implemented yet and is a final hardening item.

## Commands

From `/Users/talha/Code/FB - Kijiji Car buying MCP/kijiji-vehicle-scanner`:

```bash
npm test
node src/cli.js scan --smoke --max-details 12 --no-resume
node src/cli.js scan --no-resume
node src/cli.js run --smoke --no-resume --max-details 12 --max-url-checks 12 --max-valuations 1
node src/cli.js api --port 8787
node src/cli.js report
node src/cli.js search -- make=Honda model=Civic private_only=1 marketplace=autotrader
```

`scan` is search/filter/enrich/persist only. `run` adds URL checks, live comps, repair extraction, scoring, and confirmation gates. Full mode is the 216-task plan and must not be described as complete until its terminal evidence is captured.

## One source of truth

The current checkout and branch `cursor/kijiji-vehicle-scanner-ec1f` are the working source for this handoff. After intentional commit, use one canonical branch and its single PR as the source of truth; do not treat parallel worktrees, archives, or stale branches as merged product state. A PR is mergeable only after the exact acceptance checks below are green and the current diff has been reviewed.

## Immediate next five steps

1. Run the full 216-task crawl once with captured terminal output, budgets, resume state, and source-specific results.
2. Add or verify per-filter funnel counters and reconcile dealer prefiltering with the requirement to save every listing for audit.
3. Run a cloud smoke sequentially in GitHub Actions, including artifact/state handling and source-blocking comparison.
4. Start the REST API locally and smoke `/api/health`, `/api/stats`, `/api/runs`, listing search/detail, seller detail, and image-pointer routes.
5. Complete Phase 8 acceptance, review the single PR, and merge only after the full/not-finished boundaries are resolved or explicitly accepted.

## Stop/go boundary

**STOP:** do not claim production completion, scheduled reliability, full coverage, or a confirmed deal system if the full crawl has no terminal evidence, cloud runner state is ephemeral/unverified, the REST API has not been smoke-tested, or funnel losses remain hidden.

**GO:** only after full-crawl evidence, a documented Facebook enable/disable decision with live evidence, one cloud-run smoke, API smoke, Phase 8 acceptance, and final review of the canonical PR all pass. KBB/CBB and MCP may remain explicit non-goals, but they must not be described as implemented.
