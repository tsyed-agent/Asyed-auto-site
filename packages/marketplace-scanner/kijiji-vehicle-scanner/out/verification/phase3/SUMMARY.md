# Phase 3 verification — real pricing and scoring

Date: 2026-07-21

## Automated checks

- `npm test`: 51 passed, 0 failed.
- `git diff --check`: passed.
- Added fail-closed tests for invalid valuation evidence, duplicate methods,
  URL-check persistence failure, and confirmation without two valid methods.

## Live smoke

Command:

```bash
node src/cli.js run --smoke --no-resume --max-details 12 --max-url-checks 12 --max-valuations 1
```

Run `run_1784656778130` completed with status `ok` and no pipeline errors:

- 91 current search candidates from Kijiji and AutoTrader.
- 12 detail requests; 4 policy-pass alerts and 8 honest exclusions.
- 12 / 12 checked listing URLs were live.
- One real listing was priced and scored with two distinct persisted methods.

## Audited real listing

- Listing: 2018 Honda Civic LX CVT, 130,000 km.
- Ask: CAD $14,000.00.
- Live URL: <https://www.autotrader.ca/offers/honda-civic-lx-cvt-gasoline-cat_ma31gr200622va2411tr11703-252ce62e-3a84-4112-97aa-0286b6a8cbe3>
- AutoTrader asking comps: CAD $15,490.00 from 6 retained sample listings.
- Kijiji asking comps: CAD $16,689.00 from 6 retained sample listings.
- Consensus market after identified repairs: CAD $16,089.50.
- Identified repairs: CAD $0.00.
- Residual margin: CAD $2,089.50.
- Required wholesale discount: CAD $4,022.38.
- Maximum bid: CAD $12,067.12.
- Deterministic score: 53.7 / 100.
- Result: not a confirmed deal because the real ask exceeds the repair-adjusted
  wholesale maximum bid. `confirmed.json` is correctly empty.

Each valuation retains its real search URL, retrieval time, numeric inputs, and
six listing IDs/URLs. Confirmation revalidates persisted evidence, distinct
methods, score, and current URL-check persistence. Runtime reports never read
test fixtures. Repair rules are editable in `config/repair_costs.json`, and
`docs/pricing.md` records why no KBB/CBB value is claimed without a validated
programmatic Canadian source.

Exit criterion: **PASS** — the same real listing has two independently stored
numeric estimates, repair-adjusted math, live URL evidence, and a deterministic
score without fabricated values.
