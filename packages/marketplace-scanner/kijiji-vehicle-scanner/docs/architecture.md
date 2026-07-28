# Architecture and API

## System boundary

```mermaid
flowchart LR
  operator["Operator"] --> cli["Node.js CLI"]
  cli --> planner["Task planner"]
  planner --> kijiji["KijijiClient<br/>direct HTTP"]
  planner --> auto["AutoTraderClient<br/>direct HTTP"]
  planner -. "disabled and not live-verified" .-> facebook["FacebookClient<br/>direct HTTP"]
  kijiji --> orchestrator["Scan orchestrator"]
  auto --> orchestrator
  facebook -. "no requests while disabled" .-> orchestrator
  orchestrator --> filters["Filters, dedupe, extraction"]
  filters --> sqlite["SQLite repository"]
  sqlite --> reports["JSON / Markdown reports"]
  sqlite --> api["REST API"]
  sqlite --> deal["Optional URL, pricing, and score pipeline"]
  future["Future optional MCP adapter"] -. "not implemented" .-> api
```

There is no MCP server or tool runtime in this checkout. The marketplace clients are direct HTTP scraper clients. The HTTP API is REST and is not an MCP transport. An MCP adapter could be added later as a separate boundary over stable REST/domain contracts; it is not part of the current implementation.

## Scan sequence

```mermaid
sequenceDiagram
  participant O as Operator
  participant C as CLI
  participant P as Planner
  participant S as Source clients
  participant F as Filters and dedupe
  participant R as SQLite repository
  participant W as Report writer
  O->>C: scan or run command
  C->>P: load config and plan tasks
  P-->>C: ordered tasks and budgets
  loop enabled tasks
    C->>S: fetch search page
    S-->>C: raw observations
    C->>F: model, year, km, price, keyword, seller evaluation
    F-->>C: matches, reasons, and candidate state
    C->>R: persist run, task, listing, seller, image pointers, attributes
  end
  C->>R: persist extractions and run stats
  C->>W: write latest JSON and Markdown reports
```

Full mode plans 216 configured tasks; smoke mode plans 6. Budgets and resume state can stop or skip work. The 2026-07-21 smoke snapshot completed 6 of 6 tasks with 6 requests, 12 detail enrichments, and no task or runtime errors.

## Deal sequence

```mermaid
sequenceDiagram
  participant C as CLI run
  participant R as SQLite repository
  participant U as URL verifier
  participant V as Live comparable estimator
  participant E as Repair and score engine
  participant G as Confirmation gate
  C->>R: load deduped candidates
  loop bounded candidates
    C->>U: check current source URL
    U-->>R: run-scoped url_check
    C->>V: request AutoTrader asking comps
    V-->>R: run-scoped valuation with URL evidence
    C->>V: request Kijiji asking comps
    V-->>R: run-scoped valuation with URL evidence
    C->>E: subtract configured repairs and compute score/max bid
    E-->>R: run-scoped deal_score
  end
  C->>G: require live URL, score pass, 2 methods, private release
  G-->>C: confirmed or honest non-confirmed report
```

The current CLI scan snapshot did not execute this deal sequence. The separate Phase 3 live run did; its evidence is summarized in [pricing](pricing.md).

## Persistence ERD

```mermaid
erDiagram
  sellers o|--o{ listings : "optional seller_id"
  listings ||--o{ listing_images : "listing_id"
  listings ||--o{ listing_attributes : "listing_id"
  scrape_runs ||--o{ scrape_tasks : "run_id"
  listings ||--o{ extractions : "listing_id"
  listings ||--o{ listing_valuations : "listing_id"
  scrape_runs ||--o{ listing_valuations : "run_id"
  listings ||--o{ url_checks : "listing_id"
  scrape_runs ||--o{ url_checks : "run_id"
  listings ||--o{ deal_scores : "listing_id"
  scrape_runs ||--o{ deal_scores : "run_id"
  listings ||--o{ seller_classifications : "listing_id"
  scrape_runs ||--o{ seller_classifications : "run_id"

  sellers {
    TEXT id PK
    TEXT name
    TEXT seller_type
    TEXT user_type
    TEXT profile_path
    TEXT phone
    TEXT website_url
    TEXT logo_url
    INTEGER verified
    INTEGER listing_count
    TEXT raw_json
    TEXT first_seen_at
    TEXT last_seen_at
  }
  listings {
    TEXT id PK
    TEXT marketplace
    TEXT url UK
    TEXT title
    TEXT description_html
    TEXT description_text
    INTEGER price_cents
    TEXT currency
    TEXT price_rating
    INTEGER year
    INTEGER km
    TEXT condition
    TEXT make
    TEXT model
    TEXT trim
    TEXT vin
    TEXT body_type
    TEXT color
    TEXT transmission
    TEXT drivetrain
    TEXT fuel_type
    INTEGER doors
    INTEGER seats
    TEXT for_sale_by
    TEXT location_name
    TEXT address
    REAL latitude
    REAL longitude
    TEXT posted_at
    TEXT sorting_at
    TEXT end_at
    TEXT status
    TEXT ad_source
    INTEGER is_top_ad
    INTEGER is_price_drop
    INTEGER is_dealer
    TEXT youtube_video_id
    TEXT carfax_url
    TEXT first_image_url
    INTEGER image_count
    TEXT seller_id FK
    TEXT dedupe_key
    TEXT tier
    TEXT filter_reasons
    TEXT search_make
    TEXT search_model
    TEXT raw_search_json
    TEXT raw_detail_json
    TEXT enriched_at
    TEXT first_seen_at
    TEXT last_seen_at
    TEXT updated_at
  }
  listing_images {
    INTEGER id PK
    TEXT listing_id FK
    INTEGER position
    TEXT url
    TEXT url_thumb
    TEXT url_medium
    TEXT url_full
  }
  listing_attributes {
    INTEGER id PK
    TEXT listing_id FK
    TEXT canonical_name
    TEXT name
    TEXT value
  }
  scrape_runs {
    TEXT id PK
    TEXT started_at
    TEXT finished_at
    TEXT status
    TEXT location
    TEXT stats_json
    TEXT error_json
  }
  scrape_tasks {
    TEXT run_id PK, FK
    TEXT task_key PK
    TEXT state
    TEXT detail_json
    TEXT updated_at
  }
  extractions {
    INTEGER id PK
    TEXT listing_id FK
    TEXT extractor
    TEXT key
    TEXT value
    REAL confidence
    TEXT created_at
  }
  listing_valuations {
    INTEGER id PK
    TEXT listing_id FK
    TEXT run_id FK
    TEXT method
    INTEGER estimated_value_cents
    TEXT currency
    INTEGER sample_size
    INTEGER private_sample_size
    INTEGER dealer_sample_size
    REAL confidence
    TEXT evidence_json
    TEXT created_at
  }
  url_checks {
    INTEGER id PK
    TEXT listing_id FK
    TEXT run_id FK
    TEXT url
    INTEGER ok
    INTEGER http_status
    TEXT final_url
    INTEGER soft_404
    TEXT reason
    TEXT checked_at
  }
  deal_scores {
    INTEGER id PK
    TEXT listing_id FK
    TEXT run_id FK
    REAL score
    INTEGER asking_price_cents
    INTEGER estimated_market_cents
    INTEGER repair_cost_cents
    INTEGER market_after_repairs_cents
    INTEGER residual_margin_cents
    REAL residual_margin_percent
    INTEGER required_discount_cents
    INTEGER is_deal
    REAL seller_confidence
    TEXT risk_flags_json
    TEXT components_json
    TEXT created_at
  }
  seller_classifications {
    INTEGER id PK
    TEXT listing_id FK
    TEXT run_id FK
    TEXT classification
    REAL confidence
    REAL private_confidence
    INTEGER conflict
    TEXT reason_codes_json
    TEXT signals_json
    TEXT classified_at
  }
```

The run-scoped tables deliberately reference both a listing and a scrape run. A listing can have many historical checks, valuations, scores, and classifications across runs; uniqueness constraints make a repeated stage for the same listing/run/method idempotent.

## REST API from `src/api/server.js`

| Method | Route | Behavior |
|---|---|---|
| GET | `/api/health` | Returns `{ ok, service, location }`. |
| GET | `/api/stats` | Returns listing, alert, image, seller, run, by-make, and recent-run counts. |
| GET | `/api/runs` | Returns up to 20 runs with parsed `stats_json`. |
| GET | `/api/listings` | Search with make/model/year/km/price/text/tier/seller/source/image/sort/page filters. `lite=1` reduces fields. |
| GET | `/api/listings/:id` | Full listing plus seller, image pointers, attributes, extractions, and latest classification. |
| GET | `/api/listings/:id/images` | Image pointers and generated stream paths. |
| GET or HEAD | `/api/images/:listingId/:index` | `size=thumb|medium|full`; `mode=redirect|proxy`; Kijiji host allowlist applies. |
| GET | `/api/sellers/:id` | Seller and up to 100 matching listings. |
| GET | `/` or `/api` | Returns the endpoint and sort-option index. |

The listing endpoint accepts `make`, `model`, `year_min`, `year_max`, `max_km`, `min_price`, `max_price`, `q`, `tier`, `condition`, `for_sale_by`, `location`, `seller_id`, `marketplace`, `private_only`, `minimum_private_confidence`, `is_dealer`, `has_images`, `sort`, `limit`, `offset`, and `lite`. Sorts are `posted_at_desc`, `posted_at_asc`, `price_asc`, `price_desc`, `km_asc`, `year_desc`, and `seen_desc`.

## Operational boundaries

- SQLite is local and images are URL pointers; no image blobs are persisted.
- Facebook is present as an optional client but disabled by configuration and not live-verified.
- No MCP adapter, authentication layer, or seller-message sender is claimed by this package. A daily GitHub Actions workflow is configured but has not completed a verified hosted run.
- Seller outreach remains a human-in-the-loop design in [seller-outreach-design.md](seller-outreach-design.md).
