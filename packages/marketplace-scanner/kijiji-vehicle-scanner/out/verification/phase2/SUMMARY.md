# Phase 2 verification

Date: 2026-07-21

## PASS — automated behavior

Command: `npm test`

Result: 38 tests passed, 0 failed. Coverage includes source-balanced ordering, VIN/structured/URL identity, non-destructive cross-source grouping, legacy-column migration, detail-path and soft-404 URL classification, HEAD-to-GET fallback, and the invariant that confirmed JSON requires both a live URL and a passing deal score.

## PASS — one real source-balanced run

Command: `node src/cli.js run --smoke --max-details 12 --max-url-checks 12 --no-resume`

Run: `run_1784655045671`, status `ok`.

- Six live Kijiji and six live AutoTrader detail pages were enriched in the same run.
- All 12 details were persisted with deterministic identity and image URL pointers.
- Kijiji rows were retained honestly as `discard`: two dealers, four outside/invalid odometer policy. None were promoted to a deal.
- Five new policy-pass AutoTrader rows were saved; the report contained 15 current/all alert candidates.
- Twelve report candidates received current successful URL checks; zero were stale among those checked.
- `out/deals/latest.md`, `latest.json`, and `confirmed.json` were written.

Full local transcript: `live-run.log` (intentionally git-ignored).

## PASS — confirmed output fails closed

`confirmed.json` contains zero rows because Phase 3 real valuations and deal scores are not yet available. This is expected and correct: the pipeline requires `url_check.ok=true` and `deal_score.is_deal=true`, so URL liveness alone cannot manufacture a confirmed deal.

## Defect found and corrected during validation

The first live attempt exposed an existing-database migration ordering error: the new identity index was created before the legacy database received its `dedupe_key` column. The index creation now occurs after the guarded column migration. The regression test removes the column from a populated database, reopens it, and proves the listing survives and the column/index are restored.
