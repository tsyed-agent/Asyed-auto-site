# Phase 1 verification

Date: 2026-07-21

## PASS — versioned deal policy

`config/deal_policy.json` is version 1 and encodes CAD, model years 2012–2020 inclusive, odometer below 200,000 km, private/dealer defaults, and the greater of CAD $3,000 or 25% repair-adjusted undervalue rule. Pure tests prove both year boundaries, the 199,999/200,000 km boundary, incomplete-data failure, fixed-versus-percentage discount selection, equality qualification, and one-cent rejection.

## PASS — automated tests

Command: `npm test`

Result: 30 tests passed, 0 failed. This includes all 18 inherited tests plus policy, audit persistence, and idempotent migration coverage. Full local transcript: `npm-test.log` (intentionally git-ignored).

## PASS — non-destructive existing-database migration

Commands: `node src/cli.js report` followed by SQLite table/index/count queries.

The existing live-smoke database contained 12 listings and 127 image pointers before migration and the same 12 listings and 127 pointers afterward. The migration created `listing_valuations`, `url_checks`, and `deal_scores`, plus their listing lookup indexes. The automated migration test also opens the same database twice and proves its original listing remains.

## PASS — audit repository round trips

Focused tests save and reload valuation evidence/sample counts, URL status/final URL/soft-404 state, and deal-score components/risk flags. Invalid scores over 100 are rejected.
