import { resolveSellerClassification } from '../seller/classify.js';

export function sellerConfidence(listing) {
  return resolveSellerClassification(listing || {}).private_confidence;
}

export function computeDealScore(
  { listing, undervalue, urlOk, sellerConfidenceValue, riskFlags = [] },
  policy
) {
  const weights = policy.scoring.weights;
  const minYear = policy.inventory.year_min;
  const maxYear = policy.inventory.year_max;
  const raw = {
    undervalue_amount: clamp(undervalue.residualMarginCents / 1000000),
    undervalue_percent: clamp(undervalue.residualMarginPercent == null ? 0 : undervalue.residualMarginPercent / 0.4),
    odometer: clamp(1 - Number(listing.km) / policy.inventory.max_km_exclusive),
    year: maxYear === minYear ? 1 : clamp((Number(listing.year) - minYear) / (maxYear - minYear)),
    private_seller_confidence: clamp(sellerConfidenceValue),
    live_url: urlOk ? 1 : 0,
    photo_count: clamp(Number(listing.image_count || 0) / 10),
    risk_flags: clamp(1 - riskFlags.length / 4),
  };
  const points = {};
  let total = 0;
  for (const [key, weight] of Object.entries(weights)) {
    const value = raw[key] ?? 0;
    points[key] = round(value * weight, 2);
    total += points[key];
  }
  return {
    score: round(clamp(total / 100) * 100, 1),
    raw,
    points,
  };
}

function clamp(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round(value, places) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}
