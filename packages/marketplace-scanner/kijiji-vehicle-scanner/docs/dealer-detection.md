# Dealer detection and seller evidence

Seller detection is evidence classification, not identity certainty. The runtime preserves `private`, `dealer`, and `unknown`, plus confidence, private confidence, reason codes, signals, and conflict state. Unknown is a valid outcome.

## Decision flow

```mermaid
flowchart TD
  input["Seller or listing payload"] --> signals["Walk bounded nested fields and collect deterministic signals"]
  signals --> strong{ "Dealer and private signals both >= 0.8?" }
  strong -->|yes| conflict["classification unknown; conflict true; confidence 0.5"]
  strong -->|no| dealer{ "Strong dealer signal >= 0.8?" }
  dealer -->|yes| dealerOut["dealer; dealer confidence; private confidence 0"]
  dealer -->|no| private{ "Strong private signal >= 0.8?" }
  private -->|yes| privateOut["private; private confidence = strongest private signal"]
  private -->|no| unknown["unknown; preserve observed signals"]
  conflict --> release["Private release fails"]
  dealerOut --> release
  unknown --> release
  privateOut --> threshold{ "private confidence >= 0.6 and no conflict?" }
  threshold -->|yes| pass["Private release may pass"]
  threshold -->|no| release
```

## Signal catalogue

The following behavior is implemented in `src/seller/classify.js`.

| Signal | Classification | Confidence | Source/effect |
|---|---|---:|---|
| `native_is_dealer` | dealer | 1.00 | `is_dealer` true/1/`true` |
| `native_not_dealer_weak` | private | 0.55 | `is_dealer` false/0/`false`; deliberately below strong threshold |
| `for_sale_by_dealer` | dealer | 1.00 | Normalized `for_sale_by` dealer type |
| `for_sale_by_private` | private | 0.95 | Normalized `for_sale_by` private type |
| `seller_type_dealer` | dealer | 1.00 | Normalized `seller_type` dealer type |
| `seller_type_private` | private | 0.95 | Normalized `seller_type` private type |
| `user_type_dealer` | dealer | 1.00 | Normalized `user_type` dealer type |
| `user_type_private` | private | 0.95 | Normalized `user_type` private type |
| `commercial_profile` | dealer | 1.00 | `typeName` or `profileType` is `commercialProfileV2` |
| `standard_profile` | private | 0.90 | `typeName` or `profileType` is `standardProfileV2` |
| `business_profile_asset` | dealer | 0.85 | Non-empty website, website URL, logo, or logo URL |
| `dealer_image_channel` | dealer | 0.90 | Image path contains `ca-prod-dealer-ads` |
| `fsbo_image_channel` | private | 0.90 | Image path contains `ca-prod-fsbo-ads` |

Dealer types are `commercial`, `dealer`, `dealership`, and `pvdealer`. Private types are `fsbo`, `private`, `owner`, and `privateseller`, after normalization. Signal collection is bounded to depth 5 and 100 values; duplicate signals are removed.

## Release rules

| State | Default behavior |
|---|---|
| Strong dealer | Exclude before detail when `exclude_dealers` is true. |
| Private, confidence ≥ 0.6, no conflict | Eligible for private release; other inventory and deal gates still apply. |
| Unknown | Preserve and route to review when otherwise useful; never treat as private confirmation. |
| Conflict | Force confidence/private confidence to 0.5 and block private release. |
| Weak `is_dealer=false` only | Remains below the 0.8 strong threshold and does not satisfy the 0.6 private release rule by itself. |

`meetsPrivateConfidence` requires a valid classification, `classification === private`, `conflict === false`, and `private_confidence >= 0.6`. When dealer exclusion is disabled for an invocation, seller release is not the limiting gate, but the evidence is still stored.

## 2026-07-21 run snapshot

This is the smoke run `run_1784659605436`, not a live seller dashboard.

| Enriched source | Private | Dealer | Unknown | Conflict |
|---|---:|---:|---:|---:|
| Kijiji | 5 | 0 | 1 | 0 |
| AutoTrader | 1 | 0 | 5 | 0 |
| Total | 6 | 0 | 6 | 0 |

The run also observed 91 dealer-marked search stubs that were source-filtered before detail. Those stubs were not all detail-enriched and are not equivalent to 91 persisted seller-classification rows. The remaining malformed/duplicate/source-skip split was not instrumented.

## Audit and limitations

- Seller evidence is source-native and can be missing, stale, or contradictory.
- `is_dealer=false` is intentionally weak evidence, not a proof of private ownership.
- A seller name alone does not create a private or dealer classification.
- Classifications are run-scoped in `seller_classifications`; the latest API view must not be mistaken for a historical decision.
- Broader source-specific audits are still needed before claiming dealer-detection completeness.
- The future save-every-listing requirement must reconcile current dealer prefiltering with preserving dealer stubs for audit.
