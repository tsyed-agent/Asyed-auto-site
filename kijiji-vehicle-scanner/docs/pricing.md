# Pricing, repair adjustment, and deal scoring

This document describes the implemented pricing boundary. Values are retained only when the runtime can preserve real comparable-listing evidence. A missing or weak source remains `insufficient_samples`; the runtime does not substitute a guessed number.

## Runtime pricing boundary

```mermaid
flowchart LR
  candidate["Candidate with current live URL"] --> sourceA["AutoTrader Canada asking comps"]
  candidate --> sourceB["Kijiji GTA asking comps"]
  sourceA --> qualify["Normalize make/model; year ±1; km ±75,000; 3–25 valid samples"]
  sourceB --> qualify
  qualify --> estimates["Median per method; retain trimmed mean and URL evidence"]
  estimates --> consensus["Median of valid method estimates"]
  consensus --> repairs["Subtract explicit configured repair costs"]
  repairs --> gate["Apply discount, score, live URL, and private-seller gates"]
  gate --> result["Rank, review, or confirm only when all gates pass"]
```

## Exact live-source truth

| Method | Runtime status | Evidence retained | Numeric meaning |
|---|---|---|---|
| `autotrader_asking_comps` | Implemented and live-validated | AutoTrader search URL, retrieval time, listing IDs, live URLs, prices, years, km, observed seller classification | Median asking price of qualifying AutoTrader Canada listings |
| `kijiji_asking_comps` | Implemented and live-validated | Kijiji GTA search URL, retrieval time, listing IDs, live URLs, prices, years, km, observed seller classification | Median asking price of qualifying Kijiji GTA listings |
| KBB Canada | Not implemented as a runtime method | No stable unattended numeric endpoint validated | No KBB value is claimed |
| Canadian Black Book | Not implemented as a runtime method | No stable unattended numeric endpoint validated | No CBB value is claimed |

Both live methods use the same normalized make/model, target year within ±1, target km within ±75,000, minimum 3 and maximum 25 samples. Obvious wanted, parts-only, non-running, salvage, rebuilt, and as-is listings are excluded. The median is the estimate; a trimmed mean remains audit evidence. These are asking-price estimates, not completed-sale data.

## Calculation and ranking

```text
market_after_repairs = median(valid estimator values) - repair costs
required_discount = max(CAD 3,000, 25% of market_after_repairs)
max_bid = market_after_repairs - required_discount
residual_margin = market_after_repairs - asking price
```

| Score component | Weight |
|---|---:|
| Undervalue dollars | 25 |
| Undervalue percentage | 20 |
| Odometer | 10 |
| Year | 10 |
| Private-seller confidence | 10 |
| Live URL | 10 |
| Photos | 10 |
| Risk flags | 5 |

The score is a 0–100 ranking aid. Confirmation additionally requires a current successful URL check, a passing deal score, two distinct valid methods, and the current-run private seller gate. A live URL alone is not a deal.

## Repairs

Repair signals are explicit configured language in `config/repair_costs.json`; negations are checked before a cost is charged. Current CAD assumptions are:

| Signal | Cost |
|---|---:|
| Brakes | 1,200 |
| Tires | 1,000 |
| Battery | 250 |
| Windshield | 600 |
| Rust | 2,500 |
| Check engine | 1,800 |
| Accident/body | 2,000 |
| Air conditioning | 1,200 |

These are deterministic screening assumptions, not inspection quotes. Missing damage is not inferred; a physical inspection and vehicle-history report remain required.

## Phase 3 live deal evidence

The following is **separate from the 2026-07-21 CLI scan snapshot**. It is the Phase 3 live deal run evidence for `run_1784656778130`.

| Evidence | Result |
|---|---:|
| Current candidates / detail requests | 91 / 12 |
| Live URL checks | 12 / 12 |
| Real listing | 2018 Honda Civic LX CVT, 130,000 km |
| Asking price | CAD 14,000 |
| AutoTrader comps | CAD 15,490 from 6 listings |
| Kijiji comps | CAD 16,689 from 6 listings |
| Consensus estimate | CAD 16,089.50 |
| Repairs | CAD 0 |
| Required discount | CAD 4,022.38 |
| Maximum bid | CAD 12,067.12 |
| Score | 53.7 / 100 |
| Result | Not confirmed: asking price exceeded maximum bid |

The current run `run_1784659605436` used the CLI `scan` path, so it did **not** execute URL checks or pricing. Do not merge its 12 enriched listings with these Phase 3 valuation results.

## KBB/CBB boundary

KBB Canada routes its consumer valuation experience through AutoTrader Canada, but no stable documented vehicle-value endpoint was validated for unattended use. Canadian Black Book exposes an interactive valuation flow, but no stable programmatic numeric response was validated from the public page. Neither source is scraped or reverse-engineered here. An official licensed endpoint can be added later as a separately identified method without rewriting historical evidence.

## Limitations and widening rule

- Asking prices can differ from final transaction prices.
- Trim, drivetrain, accident history, options, and condition are used only when reliably present.
- A first page can yield insufficient samples; the runtime reports that state rather than widening silently.
- The recommended order is: run configured full mode, instrument funnel losses, then tune page count, detail cap, and model priorities from measured yield. Do not weaken safety filters first.
