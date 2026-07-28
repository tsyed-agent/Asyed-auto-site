# Seller Outreach Design Report

**Date:** 2026-07-21
**Scope:** Human-in-the-loop seller contact assistant for v1; no automatic message transmission.
**Status:** Design document — not yet implemented.

---

## 1. Executive Decision

**The recommended future v1 is a human-in-the-loop contact assistant.** It would select an evidence-backed deal from `confirmed.json`, generate a deterministic draft from `score.components.max_bid_cents` and the deal evidence, copy the draft, and open the already-verified live listing URL. A person would review, edit, and click **Send**. This phase is design only: none of that contact workflow is implemented and no message is transmitted.

This decision is consistent with the engineering decision recorded in `docs/decisions.md` (2026-07-21): "The system will calculate a suggested maximum bid and prepare outreach guidance, but it will not send Facebook, Kijiji, AutoTrader, email, or SMS messages. Seller contact is a documented human-in-the-loop boundary."

---

## 2. Approach Comparison

| Approach | Setup Cost | Ongoing Cost | Reliability | Maintenance | User Effort | Operational Risk |
|---|---|---|---|---|---|---|
| **A. Manual native send via deep link / clipboard (RECOMMENDED v1)** | Free | Free | High (native UI) | Near zero | Medium (review, edit, click Send) | Lowest — human clicks Send |
| **B. Browser extension / local companion fills composer; human clicks Send** | Low (dev time) | Free | High (native composer) | Low (browser updates) | Low (review, click Send) | Low — human clicks Send; extension maintenance |
| **C. Browser agent automation with explicit per-message approval** | Medium (Playwright/extension) | Low | Medium (DOM changes) | Medium (selectors break) | Low (approve each) | Medium — DOM fragility, platform detection risk |
| **D. Official / partner API if a source later offers and grants seller messaging** | Unknown (partner access) | Unknown (API fees?) | High (official) | Low (stable API) | Lowest (automated) | Unknown — no public consumer seller-message API identified in reviewed official pages |
| **E. Optional direct email / SMS / phone only when contact data is legitimately present and human chooses it** | Low | Low/unknown | Medium (delivery varies) | Low | Medium (copy/paste, dial) | Medium — separate channel and consent handling |

**Recommendation:** Approach A for a future v1. It adds no paid service and has the lowest automation and maintenance risk. Approaches B–E remain optional future paths behind measurable gates (see §8).

---

## 3. Cost-Efficient AI Strategy

- **Default: deterministic templates.** Zero LLM calls. Templates are pure functions of deal evidence (`score.components.max_bid_cents`, repair items, comps median, asking price, year, km, seller type, live URL). Zero token cost, zero latency, deterministic output, auditable.
- **Optional cheap model (optional, opt-in):** Only for *tone polish* or a one-paragraph *response summary* after a seller replies. Never for:
  - Choosing or adjusting `max_bid_cents`
  - Inventing facts, repairs, history, or condition claims
  - Deciding to send or not send
- **Token/cost controls:** Hard cap (e.g., 500 tokens per call), model pinned to a specific cheap model id, daily/monthly spend caps enforced in code, circuit-breaker fallback to deterministic template if model unavailable or over budget.
- **Fallback:** Deterministic template is always the default and the fallback. LLM output is advisory text only, never sent without human edit + click.

No LLM tokens are spent in the default v1 path.

---

## 4. Workflow / State Machine

```
eligible (confirmed deal in confirmed.json)
    │
    ▼
drafted (deterministic template rendered, clipboard filled, URL opened)
    │
    ▼
awaiting_review (human reads draft, edits if needed)
    │
    ├─ cancel ──► cancelled (audit: actor, timestamp, reason)
    │
    ├─ stale_url (URL recheck fails before send) ──► stale_url (audit)
    │
    ▼
approved (human clicks "Approve" in CLI/UI)
    │
    ▼
opened_copied (live URL opened in browser, draft on clipboard)
    │
    ├─ cancel ──► cancelled
    │
    ├─ stale_url (recheck fails at send time) ──► stale_url
    │
    ▼
human_marked_sent (human clicks Send in browser, then clicks "Mark Sent" in CLI/UI)
    │
    ▼
response_recorded (human pastes seller reply or selects "No reply yet" / "Declined" / "Negotiating")
    │
    ├─ negotiation ──► negotiation (iterative, human-driven, max_bid_cents ceiling enforced)
    │
    └─ closed_won / closed_lost / closed_no_response ──► closed
```

**Proposed future state fields (`outreach_threads` current state plus append-only `outreach_events`):**

| Field | Type | Notes |
|---|---|---|
| id | TEXT PK | ULID |
| listing_id | TEXT | FK to listings |
| dedupe_key | TEXT | Groups cross-source duplicates |
| state | TEXT | Enum above |
| actor | TEXT | "human" or "system" |
| approval | TEXT | "explicit" / "cancelled" / "stale_url" |
| channel | TEXT | "kijiji" \| "facebook" \| "autotrader" \| "email" \| "sms" \| "phone" |
| timestamp | TEXT | ISO 8601 UTC |
| idempotency_key | TEXT | `outreach:{listing_id}:{run_id}:v1` |
| message_hash | TEXT | SHA-256 of final sent text (empty if not sent) |
| url_recheck_ok | BOOLEAN | Result of live URL check immediately before open/send |
| seller_reply_hash | TEXT | SHA-256 only when the human records exact reply text; raw text is not required |
| result | TEXT | "sent" \| "cancelled" \| "stale_url" \| "no_reply" \| "negotiating" \| "closed_won" \| "closed_lost" |

**Cancellation / stale URL:** Any transition to `cancelled` or `stale_url` would append an immutable event with actor, timestamp, and reason. A proposed `outreach_threads` table would enforce one open conversation with a partial unique index on `dedupe_key WHERE closed_at IS NULL`; `outreach_events` remains append-only history.

---

## 5. First-Contact & Follow-Up Sequence

**Guiding principle:** Every question targets information that affects `score.components.max_bid_cents` (repairs, ownership history, condition, inspection access). Negotiation never exceeds `max_bid_cents` from `score.components`.

### 5.1 First-Contact Template (deterministic, not sent)

```
Subject: {{year}} {{make}} {{model}} — {{km}} km — question before viewing

Hi {{seller_name | "there"}},

I'm {{buyer_name}} with {{buyer_business_name}}, a GTA vehicle buyer. I'm looking at your {{year}} {{make}} {{model}} ({{km}} km, listed at ${{asking_price}}). Before I book a look, a few quick questions:

1. Are you the original owner? How long have you had it?
2. Any accidents, insurance claims, or rebuilt/salvage status?
3. Service records available? Recent work (brakes, tires, fluids, timing belt/chain)?
4. Any current issues — lights, leaks, noises, A/C, electronics, rust?
5. Has it been inspected for an Ontario safety certificate recently? Are you aware of anything that would prevent it from passing?
6. Open to a pre-purchase inspection at a shop of my choice (my cost)?
7. Why are you selling?

If the answers line up and the car checks out at an inspection, I can make a straightforward offer and move quickly.

Thanks,
{{buyer_name}}, {{buyer_business_name}}
{{phone_if_provided}}
```

**Prohibited claims (never in template):** "certified mechanic inspected," "accident-free guarantee," "no accidents" (unless seller states it), "financing arranged," "warranty included," any price commitment above `max_bid_cents`, or language that reveals `max_bid_cents` as the buyer's ceiling.

The first contact does not reveal a maximum bid. After answers and inspection,
the human may choose an opening offer and counters, but every proposed amount is
validated in cents and must be less than or equal to the persisted
`score.components.max_bid_cents`. The system labels that value **internal — do
not send**.

### 5.2 Follow-Up Sequence (human-driven, deterministic reminders)

| Step | Timing | Trigger | Template Focus |
|---|---|---|---|
| 1 | Day 0 | First contact sent | Availability + 7 questions above |
| 2 | Day 2–3 | No reply | Polite nudge; reiterate serious buyer, quick decision |
| 3 | Day 5–7 | No reply | Final nudge; "moving on to other cars" |
| 4 | On reply | Seller responds | Human reads and records the outcome; schedule inspection before price when condition is unclear |
| 5 | Post-inspection | Inspection done | Share relevant findings; confirm or adjust offer within `max_bid_cents` |

**Negotiation ceiling:** Every offer and counter is capped at `score.components.max_bid_cents` from the deal evidence. Human may choose lower; never higher. The ceiling itself is never inserted into a seller-facing template.

---

## 6. Future Integration Contracts (Schema Examples)

The values below are illustrative placeholders for the future contract, not
live evidence, a real seller, or a message queued for transmission. Production
code must populate every value from persisted listing, valuation, repair, URL,
and score records.

### 6.1 OutreachCandidate (input to drafter)

```json
{
  "version": 1,
  "listing": {
    "id": "kijiji:123456789",
    "run_id": "run_20260721_001",
    "source": "kijiji",
    "live_url": "https://www.kijiji.ca/v-cars-trucks/...",
    "url_check_timestamp": "2026-07-21T14:30:00Z",
    "url_check_ok": true
  },
  "seller": {
    "type": "private",
    "name": "{{seller_name_if_present}}",
    "confidence": 0.85
  },
  "asking_price_cents": 1250000,
  "estimates": [
    { "method": "autotrader_asking_comps", "estimated_value_cents": 1550000, "sample_size": 7, "retrieved_at": "2026-07-21T14:15:00Z" },
    { "method": "kijiji_asking_comps", "estimated_value_cents": 1520000, "sample_size": 5, "retrieved_at": "2026-07-21T14:18:00Z" }
  ],
  "repairs": [
    { "item": "rear brakes", "cost_cents": 35000, "matched_phrase": "rear brakes need replacement" },
    { "item": "tires", "cost_cents": 60000, "matched_phrase": "tires worn" }
  ],
  "score": {
    "score": 78,
    "components": {
      "max_bid_cents": 1050000,
      "market_after_repairs_cents": 1415000,
      "repair_cost_cents": 95000,
      "required_discount_cents": 353750,
      "residual_margin_cents": 165000
    },
    "is_deal": true
  },
  "evidence": {
    "valuation_state": "ok",
    "url_check_ok": true,
    "photo_count": 12,
    "year": 2018,
    "km": 145000
  }
}
```

### 6.2 OutreachDraft (output from drafter)

```json
{
  "version": 1,
  "candidate_id": "kijiji:123456789",
  "template_version": "v1_first_contact",
  "message": "Hi {{seller_name_if_present}},\n\nI'm {{buyer_name}} with {{buyer_business_name}}, a GTA vehicle buyer looking at your {{vehicle}}...",
  "question_list": [
    "Are you the original owner?",
    "Any accidents or rebuilt status?",
    "Service records available?",
    "Any current issues?",
    "Will it pass a safety today?",
    "Open to pre-purchase inspection?",
    "Why are you selling?"
  ],
  "prohibited_claims": [
    "certified mechanic inspected",
    "accident-free guarantee",
    "financing arranged",
    "warranty included"
  ],
  "internal_max_bid_cents": 1050000,
  "internal_fields_seller_visible": false,
  "expiry": "2026-07-28T14:30:00Z",
  "idempotency_key": "outreach:kijiji:123456789:run_20260721_001:v1"
}
```

### 6.3 OutreachAction (audit event)

```json
{
  "id": "01J3K2M4N5P6Q7R8S9T0V1W2X3",
  "listing_id": "kijiji:123456789",
  "dedupe_key": "dedupe:abc123",
  "state": "human_marked_sent",
  "actor": "human",
  "approval": "explicit",
  "channel": "kijiji",
  "timestamp": "2026-07-21T15:05:12Z",
  "idempotency_key": "outreach:kijiji:123456789:run_20260721_001:v1",
  "message_hash": "sha256:3f2a1b8c9d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0",
  "url_recheck_ok": true,
  "seller_reply_hash": null,
  "result": "sent"
}
```

---

## 7. Safety & Operations

- **Secrets:** Stored only in OS keychain / user browser profile. No passwords, session cookies, or tokens in SQLite, logs, or repo.
- **No credentials in logs/SQLite:** Audit events store hashes and metadata only.
- **Idempotency:** One `outreach_events` row per `idempotency_key` (unique index).
- **One open conversation per listing:** A partial unique index on `outreach_threads(dedupe_key) WHERE closed_at IS NULL`.
- **Cooldowns:** Minimum 48 hours between follow-ups; max 3 follow-ups per listing unless seller replies.
- **Opt-out / suppression:** `suppressed_listings` table (dedupe_key, reason, timestamp); drafter skips suppressed keys.
- **Rate caps:** Human-scale only (manual send). No automated rate limits needed in v1.
- **Immutable audit:** `outreach_events` append-only; no UPDATE/DELETE.
- **URL recheck:** Live URL verified immediately before `opened_copied` transition; fail → `stale_url`.
- **Seller responses:** Treated as untrusted text. The human may record only an outcome, or a separately protected transcript with its hash in the audit event. Responses never change `max_bid_cents` automatically.
- **Escalation:** Any negotiation above `max_bid_cents`, safety concern, or seller pressure → human decision required; system never auto-escalates.

---

## 8. Phased Future Implementation Plan (Explicitly Outside v1)

| Phase | Gate (Measurable) | Scope | Cost Estimate |
|---|---|---|---|
| **Phase 4 (current)** | This report covers every issue #7 criterion and repository search confirms no transmission code | Design/contracts only | Free |
| **Future v1** | Separate authorization; deterministic templates pass tests; CLI only drafts/copies/opens; audit events prove 0 auto-sends | Manual clipboard + browser open | Free/low development time |
| **Future v1.1** | 10+ real deals drafted, human sends, 0 auto-sends verified in audit | Browser extension (Manifest V3) fills Kijiji/FB/AT composer; human clicks Send | Low (dev time) |
| **v1.2** | Extension used for 20+ sends with 0 selector breaks over 30 days | Extension supports all three sources; selector health check in CI | Low |
| **v2** | Partner API documented + access granted + seller-messaging scope confirmed | Official/partner API integration (Approach D) | Unknown (partner terms) |
| **v2.1** | Channel/consent review completed; opt-in and suppression flow built | Direct email/SMS/phone (Approach E) when contact data is present | Low/unknown |

**No code for v1.1+ is written until its gate is met and a new design doc is approved.**

---

## 9. Explicit Non-Goals & Verification Checklist

### Non-Goals (v1)
- No automatic message transmission (no API calls, no DOM click on Send, no headless send)
- No LLM-generated facts, prices, or negotiation decisions
- No seller contact data scraping (email, phone, name) beyond what the listing page visibly shows
- No legal or consent determination automation — human owns channel choice
- No persistent browser sessions, cookie jars, or stored logins
- No A/B testing of messages, no auto-follow-up sending
- No integration with CRM, email, SMS gateway, or telephony

### Current Verification Checklist (prove this phase added no auto-DM code)

- [x] Git diff contains documentation/state/evidence only.
- [x] No `src/outreach/` module or executable outreach command exists.
- [x] `package.json` contains no Playwright, Puppeteer, WebDriver, Selenium, email, SMS, or telephony dependency added by this phase.
- [x] A repository search finds no `outreach send`, seller-message API endpoint, or automated click on a Send control.
- [x] No `outreach_events` table is claimed as implemented; it remains a future contract in this report.
- [x] The Phase 4 evidence summary states that no seller message was sent.

---

## 10. Operational Caveats (Platform / TOS / CASL)

- No public consumer seller-message API was identified in the reviewed official pages:
  - https://www.facebook.com/legal/terms
  - https://help.kijiji.ca/policies/kijiji-terms-of-use
  - https://www.autotrader.ca/Cms/TermsConditions/
  - https://crtc.gc.ca/eng/com500/faq500.htm
- This is not an exhaustive legal review and is not legal advice.
- Channel choice and message approval remain the human operator's responsibility.
- v1 uses only the platform's native web UI via manual click; no automated API or DOM interaction.

---

## 11. Recommended Low-Cost Path & Why

**Path A (manual native send via deep link / clipboard) is the cheapest and most reliable for v1 because:**

- **$0 setup, $0 ongoing** — uses the browser and clipboard already on the machine.
- **Zero maintenance** — no selectors, no extension updates, no API keys, no partner contracts.
- **Highest practical reliability of the compared paths** — the user works in the source's current native UI and handles login or interface changes directly.
- **Lowest automation risk** — a human reviews every word and clicks Send; the system never claims delivery from merely opening a page.
- **Auditable by design** — a future implementation can append an event only after the human marks the message sent.
- **Smallest future build** — deterministic template renderer, clipboard/open action, and append-only audit events.

All other approaches add cost, maintenance, or risk without improving the v1 outcome (a reviewed, human-sent message backed by deal evidence). Future phases (B–E) are gated behind measurable adoption and partner access — not speculation.

---

*End of design report. This is an optional future implementation specification; Phase 4 itself delivers design only.*
