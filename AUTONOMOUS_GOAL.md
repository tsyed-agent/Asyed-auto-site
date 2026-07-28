# AUTONOMOUS GOAL — Wholesale Vehicle Deal System (GTA)

**Paste this entire document as the sole instruction set for Sol / GPT-5.6 Ultra (or equivalent).**  
**Human will not answer questions. Loop must not block on human input.**

---

## 0. Hard operating rules (non-negotiable)

1. **Never ask the human for help, permission, credentials, clarification, or decisions.** If something is ambiguous, choose the safest reversible default, document it in `docs/decisions.md`, and continue.
2. **Never invent data.** No mock listings, no fake KBB values, no synthetic sellers, no fabricated comps. If a live source fails, record the failure, use circuit breakers / retries / alternate real sources, and keep going with what is real.
3. **Validate; do not guess.** Every claim that a feature “works” must be backed by a command you ran and its exit code / output saved under `out/verification/`.
4. **If stuck: reason → try alternatives → pick the cheapest working path → document → continue.** Stuckness is not a stopping condition.
5. **Commit to git often** (small, descriptive commits) on branch `cursor/kijiji-vehicle-scanner-ec1f` (or create `cursor/deal-system-<short>-ec1f` if that branch is unavailable). Push after every completed phase.
6. **Prefer code over LLM calls** for classification, scoring, extraction, and deal math. Use the LLM only for: (a) design reports, (b) rare ambiguous text that code cannot parse, (c) writing the seller-outreach *design* doc. Token budget mindset: minimize model spend; maximize deterministic code.
7. **Do not implement seller auto-messaging.** Phase 4 is a **design report only**.
8. **Definition of Done is binary** — see §9. You are not finished until every checkbox there is true and verified.

---

## 1. Mission

Build a **production-ready, testable, schedulable deal-finding system** for a used-car wholesale buyer in the **Toronto / GTA** area.

### Business idea (context)
Carvana-style margin: buy private-party cars below wholesale/private-party market, light reconditioning, resell. AI runs every morning across **Facebook Marketplace + AutoTrader.ca + Kijiji**, scores deals with **multi-source market estimates minus estimated repair**, flags only high-margin candidates, and produces a clean report. Outreach to sellers is designed but **not** auto-sent in v1.

### Existing codebase (start here — do not rewrite from scratch)
Repo already contains `kijiji-vehicle-scanner/` with:
- Kijiji + AutoTrader scrapers, optional Facebook client (disabled; datacenter rate limits)
- SQLite schema (listings, sellers, image URL pointers, extractions, runs)
- `exclude_dealers: true` by default
- HTTP search/stream API, CLI, unit tests, GitHub Action stub

**Your job:** evolve this into the full deal system below. Extend, harden, complete — do not throw away working scrapers.

---

## 2. Deal criteria (measurable — encode in config + code)

Encode these as versioned config (`config/deal_policy.json` or extend `config/models.json`) **and** unit-tested pure functions.

| Parameter | Rule |
|-----------|------|
| Years | **2012–2020** inclusive (override per-model allowed) |
| Odometer | **&lt; 200,000 km** |
| Models | Mainstream / quick-turn GTA inventory (Civic, Corolla, CR-V, RAV4, Mazda3, CX-5, Elantra, Sportage, etc.). Keep catalog editable. |
| Seller | Prefer **private / FSBO**. Dealer listings excluded by default; keep toggle. |
| Exclude | Salvage / rebuilt / irreparable / parts-only / not running / flood — negation-aware (do not drop “no accidents”). |
| Market undervalue | Flag if **asking ≤ estimated_market_after_repairs − max($3,000, 25% of estimated_market_after_repairs)** |
| Margin framing | Treat buyer as wholesale dealer: score on **post-repair residual margin**, not sticker vs KBB alone. |
| URL liveness | Before any listing appears in “confirmed deals” report, **HTTP-check live URL** (2xx/3xx to real detail page; not soft-404). Dead links → `tier=stale` / exclude from confirmed. |

### Estimated market (require ≥2 real methods; 3 preferred)
Implement programmatic estimators (code), each writing to DB:

1. **KBB / similar guide** — private-party (or closest CA-available equivalent if KBB.ca/US blocked). Prefer Canada-relevant values. If official API unavailable, scrape/public page **only if reliably parseable**; else use **Canadian AutoTrader sold/asking comps** as primary and document KBB gap.
2. **AutoTrader.ca comps** — same make/model/year ±1, similar km band, private+dealer mix recorded separately; compute median/trimmed mean.
3. **Third estimator (pick best real option after spike):** Kijiji comparable medians, Canadian Black Book public tools, or Unhaggle/similar — **whichever you can validate live**. Document chosen method in `docs/pricing.md`.

### Repair adjustment (code-first)
- Extract repair signals from description/title/attrs (keywords + structured flags).
- Maintain a **editable repair cost table** (`config/repair_costs.json`) with conservative CAD defaults (e.g. brakes, tires, battery, windshield, rust, check-engine, accident mention).
- `estimated_market_after_repairs = estimated_market − sum(estimated_repairs)`.
- Never invent per-car repair quotes from the LLM without a coded rule; LLM may only suggest new rule candidates into a markdown inbox for later promotion to config.

### Deal score (deterministic)
Produce `deal_score` 0–100 from: undervalue $, undervalue %, km, year, private seller confidence, live URL, photo count, risk flags. Unit-test the formula with fixtures derived from **real scraped rows** (export anonymized fixtures from live smoke — not handmade fantasy cars).

---

## 3. System capabilities to build

### A. Ingest (morning pipeline)
1. Search Facebook Marketplace, AutoTrader, Kijiji with deal policy filters.
2. Dedupe across sources (VIN &gt; normalized title+year+km+price &gt; URL).
3. For each **new** listing: persist price, mileage, year, trim, location, seller, **live URL**, full metadata, **1 primary photo URL + pointers for the rest** (no bulk image download).
4. Smart tags / keyword extraction in code (`src/extract/`).
5. Private-vs-dealer classification with confidence; exclude dealers by default.

### B. Price intelligence
1. Run ≥2 market estimators per candidate.
2. Apply repair adjustments.
3. Flag deals per §2.
4. Store all estimate components for audit (`listing_valuations` table).

### C. Seller outreach — **REPORT ONLY (do not build automation)**
Write `docs/seller-outreach-design.md` covering options ranked by **cost, reliability, ToS/legal risk, and GTA practicality**:
- Native FB/Kijiji/AutoTrader messaging constraints
- Browser-agent vs official APIs vs email/SMS if phone present
- Cheap stack proposals (code + minimal LLM draft templates)
- Human-in-the-loop recommendation for v1
- Pseudo-sequence: “still available?” → reason for selling → negotiate to `max_bid`
- Explicit non-implementation in this goal

### D. Reporting
Each run writes:
- `out/deals/latest.md` — human report: car, ask, estimates (each method), repair adj, margin, seller type, live URL, score
- `out/deals/latest.json` — machine readable
- `out/deals/confirmed.json` — **only** live-URL-verified + policy-pass deals
- Optional: keep existing `out/latest.md` scan report

### E. API / ops
- Keep/extend HTTP API: search, listing detail, valuations, image stream, health, stats
- Scheduled run via GitHub Actions (cron) and local CLI `node src/cli.js run` (scan → value → score → report)
- Circuit breakers, budgets, resume, structured errors already partially present — harden across all sources
- Smoke + integration tests against **live** Kijiji + AutoTrader; Facebook best-effort (if rate-limited, document + keep disabled with clear enable path — **not** a permanent blocker for Done, but Kijiji+AutoTrader valuation+report **are** blockers)

---

## 4. Phased execution plan (complete in order; commit after each)

Use sub-agents in parallel **within** a phase when independent. Main agent monitors, merges, re-tests.

### Phase 0 — Baseline lock (≤1 commit cycle)
- [ ] Run `npm test` in `kijiji-vehicle-scanner`; fix breakages
- [ ] Live smoke: Kijiji + AutoTrader private-only; save logs to `out/verification/phase0/`
- [ ] Write `docs/decisions.md` with current defaults
**Exit:** tests green + smoke produced ≥1 real enriched listing in SQLite

### Phase 1 — Policy + schema
- [ ] Add `config/deal_policy.json` (years 2012–2020, max_km 200000, undervalue rules, exclude_dealers)
- [ ] Expand/trim model catalog for quick-turn GTA cars
- [ ] Schema: `listing_valuations`, `deal_scores`, `url_checks`, ensure `marketplace`, image pointers
- [ ] Migrations safe for existing DB
- [ ] Unit tests for policy predicates
**Exit:** `npm test` green; migration on existing DB succeeds

### Phase 2 — Live URL verification + report skeleton
- [ ] `src/verify/url.js` — HEAD/GET with redirect follow; detect soft-404 patterns per source
- [ ] Only `confirmed` deals pass live check
- [ ] Wire CLI `run` that ends in markdown/json reports (even if valuations stubbed as “pending”)
**Exit:** smoke run shows confirmed subset ⊆ listings with `url_ok=true` verified live

### Phase 3 — Pricing engines (real data only)
- [ ] Implement AutoTrader comps estimator (live)
- [ ] Implement second estimator (KBB or best available CA alternative — live validated)
- [ ] Optional third estimator if Phase 3 time allows
- [ ] Repair cost engine + tests
- [ ] Flagging math + tests
- [ ] Persist valuations; include in reports
**Exit:** on a live smoke, ≥1 listing has ≥2 real numeric estimates stored; report shows them

### Phase 4 — Seller outreach design (doc only)
- [ ] `docs/seller-outreach-design.md` complete per §3C
**Exit:** file exists, ranks ≥3 approaches with cost/risk, recommends v1 HITL path

### Phase 5 — Private vs dealer intelligence
- [ ] Audit current signals (Kijiji `COMMERCIAL`/`forsaleby`, AutoTrader `custtype`/`isDealer`, FB heuristics)
- [ ] Improve classifier with confidence score; false-positive review using live samples
- [ ] If a source cannot be solved cleanly: document in `docs/dealer-detection.md` and continue (non-blocker)
**Exit:** unit tests + live sample audit table in docs

### Phase 6 — Facebook path
- [ ] Attempt live FB search; if rate-limited, keep `enabled:false`, document residential proxy path, add health check
- [ ] Do **not** fake FB success
**Exit:** either live FB listings ingested OR documented blocker with enable runbook + code path ready

### Phase 7 — Hardening & ops
- [ ] Error handling, budgets, idempotent re-runs
- [ ] GitHub Action runs `run` smoke or full with artifacts
- [ ] API endpoints for deals/valuations
- [ ] README updated to single “how to operate” path
**Exit:** CI workflow file valid; local `run` + `api` smoke pass; README accurate

### Phase 8 — End-to-end acceptance (mandatory)
Execute and save evidence under `out/verification/phase8/`:
1. `npm test` — all pass  
2. `node src/cli.js run --smoke` (or equivalent) — live Kijiji+AutoTrader  
3. SQLite contains new listings with metadata + image pointers  
4. ≥2 valuation methods present on ≥1 flagged or scored listing  
5. `out/deals/confirmed.json` only contains live-verified URLs (spot-check 3 URLs with curl)  
6. Report readable by human (`latest.md`)  
7. `docs/seller-outreach-design.md` present  
8. No mock/fixture masquerading as live deals in confirmed output  

**Exit:** `out/verification/phase8/SUMMARY.md` lists each check with PASS and command used.

---

## 5. Efficiency rules (token + runtime)

1. Spike with the smallest live probe (`curl` / 20-line script) before large refactors.
2. Evaluate 2–3 implementation paths for pricing and outreach **briefly in docs**, then implement **one**.
3. Parallelize independent scrapes / sub-agents; serialize DB migrations and release commits.
4. Cap expensive detail fetches; prefer search stubs → prioritized enrich (already partially there).
5. Do not re-scrape images into disk; pointers only.
6. Avoid rewriting working Kijiji/AutoTrader parsers unless tests prove breakage.

---

## 6. Sub-agent protocol

Main agent may spawn sub-agents for: scraper hardening, pricing spike, tests, docs.  
Main agent **must**:
- Assign a single measurable exit criterion per sub-agent
- Merge results itself
- Re-run the relevant tests
- Not mark a phase done until main agent verification passes

---

## 7. Git & PR discipline

- Commit after each phase (minimum)
- Push branch; update PR description with phase checklist progress
- Never commit secrets, `data/*.sqlite`, bulk HTML dumps, or `mcp-eval/`
- Keep `out/verification/` small text logs; OK to commit SUMMARY.md files

---

## 8. Explicit non-goals (do not build now)

- Auto-send messages to sellers
- Payment / escrow / title logistics
- Mobile apps
- Paying for proxies unless already available via env (`SMARTPROXY_URL`); if missing, document and skip FB
- Perfect US KBB if inaccessible — substitute best **live Canadian** estimate and document

---

## 9. Definition of Done (all must be true)

| # | Criterion |
|---|-----------|
| 1 | `npm test` passes |
| 2 | Live smoke ingests real Kijiji **and** AutoTrader listings into SQLite |
| 3 | Deal policy enforced in code (2012–2020, &lt;200k km, private default, undervalue rule) |
| 4 | Image pointers stored; no bulk image blobs in repo/DB |
| 5 | Live URL verification gates `confirmed` deals |
| 6 | ≥2 real market estimators write numeric values for real listings |
| 7 | Repair-adjusted margin used in flagging |
| 8 | Human + JSON deal reports generated each run |
| 9 | Seller outreach **design doc** complete; no auto-DM code claimed as done |
| 10 | Dealer detection documented + default exclude; imperfect FB not a blocker |
| 11 | `out/verification/phase8/SUMMARY.md` shows all PASS |
| 12 | Changes committed and pushed |

When §9 is fully satisfied, stop. Write a final `out/verification/DONE.md` with links to evidence and how to run daily.

---

## 10. First actions (start immediately)

1. Read `kijiji-vehicle-scanner/README.md`, `src/core/orchestrator.js`, `src/db/schema.sql`, `config/models.json`.
2. Run Phase 0.
3. Proceed Phase 1→8 without waiting for human input.

**Begin now.**
