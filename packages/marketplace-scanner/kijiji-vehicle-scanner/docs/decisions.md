# Engineering decisions

This file records reversible defaults chosen while completing the GTA wholesale vehicle deal system.

## 2026-07-21 — Preserve and extend the existing scanner

The implementation on `cursor/kijiji-vehicle-scanner-ec1f` is the baseline. Its Kijiji, AutoTrader, optional Facebook, SQLite, API, caching, and circuit-breaker code will be extended in place. Rewriting the scanner would discard tested behavior without helping the deal-intelligence requirements.

## 2026-07-21 — Local-first, zero-paid-service operation

SQLite, the Node.js CLI, and GitHub Actions remain the default operating stack. The production path must not require a paid database, proxy, pricing API, or LLM. Facebook remains optional when a residential connection is unavailable; Kijiji and AutoTrader are required.

## 2026-07-21 — Real data and auditable estimates only

Confirmed output may contain only listings scraped from live sources. Market estimates must be computed from real comparable listings and retain source, sample size, calculation method, and timestamps in SQLite. Tests may use captured/anonymized fixtures, but fixtures must never flow into live reports.

## 2026-07-21 — Human approval for seller contact

The system will calculate a suggested maximum bid and prepare outreach guidance, but it will not send Facebook, Kijiji, AutoTrader, email, or SMS messages. Seller contact is a documented human-in-the-loop boundary.

## 2026-07-21 — Baseline smoke observation

The inherited smoke scan searched Kijiji and AutoTrader successfully and persisted 12 real AutoTrader details. Its shared detail budget selected no Kijiji details, so source-balanced enrichment is required before end-to-end acceptance. The baseline policy values are also not final: Phase 1 will encode the required 2012–2020 years and odometer below 200,000 km in a versioned deal-policy file.

## 2026-07-21 — Policy is authoritative and fail-closed

`config/deal_policy.json` is the business-policy authority. The loader validates it and synchronizes scanner defaults so search planning and filtering cannot silently diverge. Per-model year ranges may narrow the global 2012–2020 window but may not expand beyond it. Missing year or odometer data can be reviewed, but it cannot be treated as a confirmed policy pass.

## 2026-07-21 — Audit records are run-scoped

Valuations, URL checks, and deal scores require both a listing and scrape-run identifier. This keeps every price estimate and confirmation decision attributable to one run and prevents a stale result from silently replacing current evidence. Unique run-scoped records are updated idempotently when the same stage is retried.

## 2026-07-21 — Balance detail work across sources

Search candidates remain ranked within each source, then detail enrichment round-robins Kijiji, AutoTrader, and enabled Facebook candidates. This prevents a stronger source-level private-seller signal from consuming the entire detail budget and guarantees bounded smoke coverage when each source has candidates.

## 2026-07-21 — Preserve duplicates, group them for decisions

Cross-source identity prefers a valid VIN, then normalized make/model/year/km/price, then canonical URL. Each source row remains in SQLite for audit; reports group records by `dedupe_key` and select the most complete representative. Dedupe never deletes source evidence.

## 2026-07-21 — Confirmation fails closed

A listing enters `confirmed.json` only when its current run has a successful source-aware URL check and a deterministic deal score marked as a deal. A live URL without two real valuations and repair-adjusted scoring remains unconfirmed.

## 2026-07-22 — Dealers are tracked and explicitly tagged, not hidden

`config/deal_policy.json` now ships `seller.exclude_dealers: false`: dealer listings are scraped, priced, and stored exactly like private-seller listings instead of being discarded at the source or filter stage. AutoTrader search requests drop `custtype=P` whenever `exclude_dealers` is false, so dealer inventory is actually requested rather than merely un-filtered. `src/extract/intelligent.js` now unconditionally emits a `seller_class` extraction row (`dealer` | `private` | `unknown`, with confidence) for every listing, sourced from `resolveSellerClassification` — previously this row was only written when a dealer or FSBO signal happened to be present, so ambiguous listings had no explicit tag at all. `listings.is_dealer` / `listings.for_sale_by` and the `extractions` table (which now always carries `seller_class`) are both already in `d1-sync.js`'s `SYNC_TABLES`, so the dashboard can segment by seller class without further sync changes. The private-seller *release gate* in `src/core/deal-pipeline.js` and `src/pricing/engine.js` (`meetsPrivateConfidence`) is unchanged code-wise — it simply becomes a no-op while `exclude_dealers` is false, and stays available for anyone who wants a private-only run.

## 2026-07-22 — Text-keyword exclusion replaced by a semantic condition layer; only two convictions are hard

The old `exclude_keywords` / `exclude_negations` substring-match-and-mask list in `config/models.json` and `src/core/filters.js` is gone. In its place, `src/extract/condition.js` runs post-save (via `extractFromListing`) and does negation-aware analysis *per match* — a negation cue ("no", "not", "never", "zero", "without", "free of", "isn't", "is not", "wasn't") within ~5 words/40 characters before a specific hit suppresses only that occurrence, clipped at the sentence boundary so a negation in one sentence can't bleed into suppressing an unrelated hit in the next ("...never rebuilt. Elsewhere: salvage title on file." still flags `salvage_title`). Of its thirteen+ condition keys, only `not_running` and `parts_only` are hard exclusions; every other key (`salvage_title`, `rebuilt_title`, `branded_title`, `write_off`, `as_is`, `flood_damage`, `accident_damaged`, `frame_damage`, `needs_work`, `project_car`, `no_safety`, `lemon`, `irreparable`) is informational only and is stored alongside the listing without ever blocking it. `src/core/deal-pipeline.js` reads the listing's `extractions` for a `hard_excluded` row and — fail-closed, matching the existing seller-release-gate pattern — refuses to set `confirmed: true` when one is present, while leaving the listing and its flags fully visible in SQLite/the dashboard. Bare "roller" (one of the mandated `parts_only` phrases) gets a negative lookahead against `roller shade/blind/door/...` since those are common non-condition uses of the word; this is the one deliberate deviation from the literal phrase list, taken to avoid a false hard exclusion on accessory mentions.

## 2026-07-22 — Six density-balanced scan segments with fuzzy start times, replacing the two-cron am/pm split

The daily crawl now runs as six schedules instead of two — `am1`/`am2`/`am3` and `pm1`/`pm2`/`pm3` — each a density-balanced third of its parent group's 18 models, plus a randomized ±20-minute start. Rationale: a scan that always starts at exactly `13:11`/`23:11` UTC and always covers the same 18-model batch is an easy fixed fingerprint to detect and rate-limit against; splitting into six smaller, timing-jittered runs spreads request volume more evenly across the day and removes the "identical shape every day" signal, while keeping the same D1-hydrate → scan → dedupe → D1-push pipeline and `kijiji-d1-sync` concurrency serialization unchanged.

Each model in `config/models.json` keeps its existing `group` (`am`/`pm`, back-compat: `--group am` still selects all 18 of a group's models) and gains a `segment` field (`am1`/`am2`/`am3` or `pm1`/`pm2`/`pm3`). Segments are assigned by `scripts/balance-segments.mjs`, a rerunnable script that counts real per-model listings in the local SQLite DB (joined on `listings.search_make`/`search_model`, which are written verbatim from the model config at scrape time — an exact key, unlike the extracted `make`/`model` columns which vary in casing/aliasing) and bin-packs each group's models into three segments with greedy LPT (`src/core/bin-pack.js`'s `lptBinPack`: sort by count desc, assign each item to the currently-lightest bin). Rerun it whenever the listing mix shifts meaningfully — there's no cron or hook driving it automatically. `applyScanScope` (`src/core/config.js`) grew a matching `segment` option, and `src/cli.js scan` a `--segment am2`-style flag; unknown segments throw the same style of error as unknown groups.

`.github/workflows/daily-scan.yml` now declares six `schedule` crons, each set 20 minutes before its nominal Toronto local time (`04:00`/`06:00`/`07:00` for am1-3, `16:00`/`18:00`/`19:00` for pm1-3); the job's first step sleeps a random `0-2400` seconds on `schedule`-triggered runs only (skipped for `workflow_dispatch`), landing the real start uniformly within nominal ±20 minutes. A "Resolve scan scope" step maps `github.event.schedule` to its segment (or, for manual dispatch, reads an expanded `scope` choice input: `am`, `pm`, or any of the six segments) and picks `--group`/`--segment` accordingly. Cron times are UTC and not DST-adjusted, so nominal Toronto times drift an hour later once EST begins — accepted for now, revisit at the DST changeover if exact local times matter.

Judgment call: `lptBinPack` ties are broken left-to-right (whichever bin is already the unique lightest keeps winning), so a long run of same-weight items — in practice, several models with zero recorded listings so far — piles onto a single segment rather than round-robining across all three. This keeps the *weighted* balance the task asks for exactly optimal; it does mean segment *model counts* can be uneven in the current (still-early, 21-of-36-models-represented) dataset — e.g. `pm3` currently holds 11 of `pm`'s 18 models, mostly zero-count ones, versus 4 and 3 for `pm1`/`pm2`. This is expected to smooth out as more models accumulate real listings and the script is rerun; it wasn't "fixed" with an item-count tiebreak because that only changes outcomes for exact total ties (which the real dataset rarely hits) and isn't what the LPT algorithm as specified calls for.

## 2026-07-22 — No per-run cap on detail fetches or search pagination

`config/models.json` defaults now read `max_detail_fetches: 0`, `broad_pages: 0`, `deep_pages: 0`, and `sources.autotrader.pages: 0` — `0` (or `null`/absent) means "unlimited" everywhere it's read (`resolveMaxDetails` in `src/core/orchestrator.js`; `resolvePages` in `src/core/planner.js`), while a positive number still behaves as a fixed cap for anyone who wants one. Search tasks tagged `exhaustive: true` fetch page after page (`paginateExhaustive` in `src/core/orchestrator.js`) until a page comes back empty, a page duplicates the previous page's listing identities (some sites re-serve the last page past the real end), AutoTrader's own `numberOfPages` signal says to stop, or a 25-page-per-search safety ceiling (`MAX_EXHAUSTIVE_PAGES`) is hit — whichever comes first. Kijiji has no native end-of-results field, so it relies on the empty-page and duplicate-page checks; AutoTrader additionally gets the authoritative `numberOfPages` count from its own search payload. Every page, seed or continuation, goes through the same client pacing (`request_delay_ms`/`request_jitter_ms`) and the same run-level budgets (`max_wall_ms` raised to 5h, `max_requests` raised to 20000) and circuit breaker as before — pagination adds no separate allowance. Smoke mode is untouched: it forces a single page per search regardless of the exhaustive config, via its own hardcoded/`smoke_pages` override. `.github/workflows/daily-scan.yml` timeout raised from 30 to 330 minutes to give an unbounded run room to finish. Run status (`ok` / `partial` / `failed`) is computed purely from whether any stage recorded an `errors[]` entry — a budget or ceiling truncating a run does not by itself flip a run to `partial`.
