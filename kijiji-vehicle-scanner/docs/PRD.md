# Product requirements: GTA vehicle deal scanner

## Mission

Help a GTA vehicle buyer find potentially underpriced used vehicles while preserving enough source, seller, pricing, and URL evidence for a person to audit every recommendation. The system must fail closed when evidence is missing or contradictory.

## Users and problem

| User | Need |
|---|---|
| GTA buyer/operator | Run bounded searches, inspect candidates, compare asking prices, and see why a listing was retained, reviewed, or discarded. |
| Reviewer | Reproduce the evidence behind a score, seller classification, repair adjustment, and confirmation decision. |
| Future integrator | Consume stable REST records without confusing the REST API with an MCP server. |

The problem is fragmented marketplace evidence: search results are noisy, seller identity is incomplete, listings change, and asking prices do not directly reveal a safe wholesale bid. The product addresses this with deterministic filters, preserved pointers and JSON evidence, run-scoped records, and explicit gates.

## Measurable business rules

| Rule | Requirement |
|---|---|
| Inventory | Inclusive years 2012–2020; odometer strictly below 200,000 km. |
| Price | CAD 3,000–80,000 when a price is present. Missing price is preserved, not invented. |
| Geography | Toronto/GTA configuration. |
| Models | Token-aware configured make/model matching, including configured aliases. |
| Exclusions | Apply the complete configured exclusion keyword list after masking configured negations. |
| Seller release | With dealer exclusion enabled, only non-conflict `private` classification at private confidence ≥ 0.6 may pass the private release gate. |
| Valuation | Each live asking-comps method needs 3–25 valid same-make/model samples within year ±1 and km ±75,000. |
| Deal math | Use the repair-adjusted median, required discount `max(CAD 3,000, 25%)`, and max-bid formula in [pricing](pricing.md). |
| Confirmation | Require a current successful URL check, passing deal score, two distinct valid valuation methods, and the current-run seller gate. |
| Messaging | Drafting/contact remains design-only and requires a human review and send action; no transmission is implemented. |

## Functional requirements

1. Plan enabled-source tasks for the configured catalog, with smoke and full modes.
2. Search Kijiji and AutoTrader directly, preserving source and request/run context.
3. Filter by model, year, km, price, exclusion language, and seller evidence without silently guessing missing values.
4. Preserve source listings and cross-source identity evidence; dedupe for decisions without deleting source rows.
5. Enrich a bounded number of prioritized details and persist listing, seller, image-pointer, attribute, extraction, and task data.
6. Classify seller evidence as private, dealer, or unknown with reason codes, confidence, signals, and conflict state.
7. Expose REST health, stats, runs, listing search/detail, image pointers, and seller endpoints.
8. In `run` mode, verify live URLs, collect AutoTrader and Kijiji asking comps, extract configured repairs, score candidates, and write deal reports.
9. Keep a complete audit chain from a valuation, URL check, score, or classification back to both listing and scrape run.

## Nonfunctional requirements

| Area | Requirement |
|---|---|
| Evidence | Store real URLs, retrieval times, IDs, prices, years, km, and method names for live valuation evidence. |
| Safety | Fail closed on invalid valuation evidence, missing live URL checks, seller conflicts, or insufficient methods. |
| Cost | Use local Node.js, SQLite, and direct source clients by default; do not require paid databases, proxies, pricing APIs, or LLMs. |
| Resilience | Respect request, detail, wall-clock, reuse, circuit-breaker, and resume boundaries. |
| Privacy/security | Do not hardcode credentials; do not transmit seller messages; restrict image proxying to the allowed host. |
| Explainability | Retain filter reasons, extraction keys, seller signals, score components, and pricing samples. |
| Reproducibility | Run-scoped records must make retries idempotent and historical decisions attributable. |

## Data provenance rules

- Live reports may contain only live-source listings; fixtures are test-only.
- Images are CDN pointers, not downloaded blobs.
- Every valuation, URL check, deal score, seller classification, and task belongs to a `run_id`.
- Unknown, missing, malformed, duplicate, dealer, and conflict states remain distinguishable when instrumented; uninstrumented splits are labeled as such.
- Asking-price estimates must never be described as completed-sale prices.
- KBB/CBB values are not reported without a validated unattended numeric method.
- Every static metric in the documentation must identify its run date and run ID.

## Non-goals

- Facebook collection while its source is disabled and unverified.
- An MCP server, MCP tool runtime, or implied MCP compatibility.
- Guaranteed full-market coverage or final production acceptance.
- Automated seller messaging, scraping of private messages, or clicking Send.
- Invented prices, inferred repairs, guessed seller identity, or hidden funnel losses.
- A live interactive dashboard in this documentation package.

## Success metrics

Success is measured by evidence quality, not by an attractive count of results:

- Every confirmed deal has the required current URL, two valid methods, repair math, score, and seller release evidence.
- A run can report task completion, request counts, detail counts, source split, failures, and tier outputs without conflating unknown counts with zero.
- Full-mode yield and every funnel loss are measured before filters or budgets are widened.
- A reviewer can follow each score and classification to source URLs and run-scoped records.
- No automatic seller message is transmitted.

The 2026-07-21 smoke snapshot is evidence for these observability goals only; it is not a success claim for full production coverage.

## Acceptance criteria

| Area | Accepted when |
|---|---|
| Search | Enabled Kijiji and AutoTrader tasks can run within configured budgets and persist status. |
| Filtering | The inclusive year, strict km, price, model, keyword/negation, and seller rules are deterministic and reason-coded. |
| Preservation | Search/detail evidence, image pointers, attributes, seller records, and run/task records survive retries. |
| Seller safety | Strong dealer evidence is excluded by default; unknown/conflict cannot become confirmed private. |
| Pricing safety | A valuation is persisted only with valid method, sample, URL, timestamp, and numeric evidence. |
| Confirmation | A candidate cannot enter confirmed output without every current-run gate. |
| API | REST endpoints return documented data and image pointers without claiming MCP behavior. |
| Operations | Full-mode run, scheduling, Facebook, and final acceptance are separately verified rather than assumed. |

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Source layout/rate-limit changes | Circuit breaker, bounded requests, cached task state, and explicit live verification. |
| Dealer false negatives | Preserve signals/confidence/conflicts, retain unknown, and audit source-specific samples. |
| Duplicate or malformed results | Keep source rows, dedupe only for decisions, and instrument each loss category. |
| Asking-price bias | Use two live asking methods and label estimates; require human inspection and history checks. |
| Budget starvation | Measure task/detail yield and tune priorities only after full-mode evidence. |
| Stale URLs | Recheck URLs in the deal pipeline immediately before confirmation. |
| Messaging misuse | Keep outreach as human-in-the-loop design with no transmission code. |
| False completion signal | Maintain explicit not-finished boundaries in README and state documentation. |

## Staged roadmap

| Stage | Scope | Gate |
|---|---|---|
| 1. Baseline | Local scanner, SQLite, source clients, deterministic filters, reports, REST | Tests and bounded smoke evidence |
| 2. Evidence and policy | Run-scoped valuations, URL checks, seller classifications, repair-adjusted score | Fail-closed tests and auditable records |
| 3. Live pricing | Two independent asking-comp methods and confirmation gates | Separate live run with real URLs and persisted evidence |
| 4. Outreach design | Human-approved draft/clipboard/native-page design only | Prove no transmission implementation |
| 5. Coverage and operations | Full 12-model crawl, scheduler, source-specific funnel instrumentation, dealer audit | Live validation, measured yield, and final acceptance review |

## Done / not-done matrix

| Capability | Current state |
|---|---|
| Kijiji + AutoTrader direct scanning | Implemented and smoke-validated |
| SQLite evidence store and REST API | Implemented; operational hardening remains to verify |
| Deterministic filters, tags, repair rules | Implemented/configured |
| Seller classification | Implemented; broader audit remains |
| Live AutoTrader/Kijiji asking comps | Implemented and evidenced in the separate Phase 3 run |
| Full 12-model production crawl | Configured, not live-validated end to end |
| Facebook | Disabled, not live-verified |
| KBB/CBB runtime values | Not implemented |
| Scheduler | Not verified in this checkout |
| MCP runtime | Not implemented |
| Seller messaging | Design only; not implemented |
| Complete funnel-loss instrumentation | Not done |
| Final acceptance / project completion | Not done |
