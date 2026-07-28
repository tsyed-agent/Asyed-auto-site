# Pipeline dashboard snapshot

This is a documentation dashboard, not an interactive UI. Unless a row says `planned` or `configured`, every metric below is the **2026-07-21 run snapshot** for `run_1784659605436`, Toronto/GTA, smoke mode. It is not live data.

## Measured funnel

```mermaid
flowchart LR
  raw["219 raw observations<br/>Kijiji 179; AutoTrader 40"] --> candidates["92 unique candidates<br/>Kijiji 52; AutoTrader 40"]
  raw -. "91 dealer-marked stubs were source-filtered before detail" .-> prefilter["Source filter before detail"]
  raw -. "Remaining malformed / duplicate / source-skip split is not instrumented" .-> gap["Uninstrumented loss annotation"]
  gap -. "do not derive missing categories" .-> candidates
  candidates --> detail["12 prioritized detail requests"]
  detail --> enriched["12 enriched<br/>6 Kijiji; 6 AutoTrader"]
  enriched --> tiers["9 discard; 3 review; 0 alerts"]
```

The 91 dealer-marked stubs and the 92 unique candidates are different funnel views; they must not be added or subtracted to infer an unmeasured category. The dashboard intentionally reports the loss boundary rather than inventing malformed, duplicate, or source-skip counts.

## Per-source snapshot

| Source | Search tasks | Requests | Raw observations | Candidate additions after source filtering/dedupe | Details prioritized / enriched | Persisted classification | Final tiers |
|---|---:|---:|---:|---:|---:|---|---|
| Kijiji | 4 | 4 | 179 | 52 | 6 / 6 | 5 private, 1 unknown | 6 discard |
| AutoTrader | 2 | 2 | 40 | 40 | 6 / 6 | 1 private, 5 unknown | 3 discard, 3 review |
| Total | 6 | 6 | 219 | 92 | 12 / 12 | 6 private, 6 unknown, 0 dealer, 0 conflict | 9 discard, 3 review, 0 alerts |

## Seller classification chart

The pie is for the 12 enriched listings in this run only; it is not a count of all raw stubs or all persisted listings.

```mermaid
pie title "2026-07-21 run snapshot — enriched seller classifications"
  "Private" : 6
  "Unknown" : 6
  "Dealer" : 0
  "Conflict" : 0
```

## Final tier chart

```mermaid
flowchart LR
  enriched["12 enriched listings"] --> discard["9 discard"]
  enriched --> review["3 review"]
  enriched --> alerts["0 alerts"]
```

Review records were all AutoTrader unknown-seller evidence. No alert is a confirmed deal; this scan path did not execute URL checks or pricing.

## Full versus smoke task plan

This is a configured/planned comparison, not a live full-crawl result.

```mermaid
flowchart TB
  full["Full mode — 216 planned tasks"] --> fullK["Kijiji broad 48"]
  full --> fullD["Kijiji deep 144"]
  full --> fullA["AutoTrader broad 24"]
  smoke["Smoke mode — 6 planned tasks"] --> smokeK["Kijiji broad 4"]
  smoke --> smokeA["AutoTrader broad 2"]
  smoke -. "first 2 models; no Kijiji deep" .-> scope["Smoke scope"]
```

Full mode covers 12 configured models and years 2012–2020, subject to 900 requests, 120 detail enrichments, 12 minutes, and 8-hour task reuse. It excludes disabled Facebook and has not been live-validated.

## Filter-by-filter flow

```mermaid
flowchart LR
  input["Source search result"] --> model["Configured make/model token match"]
  model --> year["Year 2012–2020 inclusive"]
  year --> km["km < 200,000"]
  km --> price["CAD 3,000–80,000 when present"]
  price --> words["Exclusion keywords after negation masking"]
  words --> seller["Dealer exclusion and private-confidence gate"]
  seller --> review["Alert when complete; otherwise review or discard"]
```

Unknown year, km, price, or seller evidence is preserved. Unknown seller evidence can remain review; it is not an alert/private confirmation.

## Exclusion keywords and negations

The following are copied from `config/models.json` and are the complete configured lists.

| Type | Values |
|---|---|
| Exclusion keywords | `salvage`, `salvaged`, `rebuilt title`, `rebuilt`, `irreparable`, `frame damage`, `structural damage`, `needs repair`, `needs work`, `as is`, `parts only`, `part out`, `not running`, `won't start`, `wont start`, `no engine`, `flood`, `flooded`, `lemon`, `write-off`, `writeoff`, `write off`, `branded title`, `accident damaged`, `for parts`, `project car`, `roller` |
| Negations masked first | `no accidents`, `never been in an accident`, `never damaged`, `no damage`, `accident free`, `accident-free`, `no accident`, `clean title`, `never rebuilt` |

## Feature, risk, and reference tags

| Tag group | Keys |
|---|---|
| Features | `backup_camera`, `sunroof`, `leather`, `navigation`, `apple_carplay`, `android_auto`, `heated_seats`, `awd`, `one_owner`, `no_accidents`, `certified`, `winter_tires`, `bluetooth`, `has_carfax`, `price_per_km` |
| Risks | `salvage_mention`, `needs_work`, `not_running`, `flood` |
| Seller/reference | `seller_name`, `seller_class`, persisted seller classification reason codes and signals |

Feature tags are evidence of matching text or structured attributes, not a guarantee that the feature works. Risk tags are screening signals, not an inspection diagnosis.

## Widening plan

| Order | Action | Safety boundary |
|---:|---|---|
| 1 | Run full configured mode before changing filters. | Keep current exclusion and seller gates. |
| 2 | Instrument raw → source-filter → malformed → duplicate → dedupe → detail → enriched → tier losses separately. | Do not infer missing categories from totals. |
| 3 | Measure yield by source, model, page, year bucket, and seller state. | Preserve source URLs and run IDs. |
| 4 | Tune page count, detail cap, and model priorities from measured yield. | Stay within request, detail, wall-clock, and reuse budgets. |
| 5 | Reconcile dealer prefiltering with the future save-every-listing requirement. | Dealer stubs are not fully enriched/persisted today. |

## What is not shown

URL checks, pricing, repair totals, score distributions, confirmed deals, and live dashboard refreshes are not part of this CLI scan snapshot. The separate Phase 3 live run contains 12 URL checks, two pricing methods, and zero confirmed deals for its audited Civic; see [pricing](pricing.md).
