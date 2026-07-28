/**
 * Post-scrape intelligent extraction (runs after DB save).
 * Pure functions over listing text/attrs — no network.
 */

import { analyzeCondition } from './condition.js';
import { resolveSellerClassification } from '../seller/classify.js';

const FEATURE_PATTERNS = [
  ['backup_camera', /\b(backup|rear(\s|-)?view)\s+camera\b|\breverse\s+cam(era)?\b/i],
  ['sunroof', /\bsun(\s|\/|-)?roof\b|\bmoonroof\b/i],
  ['leather', /\bleather\b/i],
  ['navigation', /\bnav(igation)?\b|\bgps\b/i],
  ['apple_carplay', /\bapple\s*carplay\b|\bcarplay\b/i],
  ['android_auto', /\bandroid\s*auto\b/i],
  ['heated_seats', /\bheated\s+seats?\b/i],
  ['awd', /\b(awd|all[\s-]?wheel)\b/i],
  ['one_owner', /\b(one|1)[\s-]?owner\b/i],
  ['no_accidents', /\bno\s+accidents?\b|\baccident[\s-]?free\b/i],
  ['certified', /\b(certified|safety\s+certified|safetied)\b/i],
  ['winter_tires', /\bwinter\s+tires?\b|\bsnow\s+tires?\b/i],
];

export function extractFromListing(listing) {
  const text = `${listing.title || ''}\n${listing.description_text || ''}\n${listing.trim || ''}`;
  const out = [];

  for (const [key, re] of FEATURE_PATTERNS) {
    if (re.test(text)) out.push({ key, value: 'true', confidence: 0.8 });
  }

  // Semantic condition analysis (src/extract/condition.js) — negation-aware,
  // per-match. Only `not_running` and `parts_only` are hard exclusions; every
  // other key is an informational flag that never blocks a deal.
  const condition = analyzeCondition(text);
  for (const flag of condition.flags) {
    out.push({ key: flag.key, value: flag.evidence, confidence: flag.confidence });
  }
  for (const exclusion of condition.hard_exclusions) {
    out.push({ key: exclusion.key, value: exclusion.evidence, confidence: exclusion.confidence });
  }
  if (condition.hard_exclusions.length) {
    const strongest = condition.hard_exclusions.reduce((a, b) => (b.confidence > a.confidence ? b : a));
    out.push({ key: 'hard_excluded', value: strongest.key, confidence: strongest.confidence });
  }

  // attrs already structured
  if (listing.attrs?.bluetooth === 'true' || listing.attrs?.bluetooth === true) {
    out.push({ key: 'bluetooth', value: 'true', confidence: 1 });
  }
  if (listing.carfax_url) {
    out.push({ key: 'has_carfax', value: 'true', confidence: 1 });
  }

  // price per km heuristic
  if (listing.price_cents != null && listing.km > 0) {
    const price = listing.price_cents / 100;
    const ppk = price / listing.km;
    out.push({ key: 'price_per_km', value: String(Number(ppk.toFixed(4))), confidence: 1 });
  }

  // seller class
  if (listing.seller?.name) {
    out.push({ key: 'seller_name', value: listing.seller.name, confidence: 1 });
  }
  // Always emit an explicit seller_class row — 'dealer' | 'private' | 'unknown' —
  // using resolveSellerClassification (the seller-class source of truth) so every
  // listing, dealer or private, is explicitly tagged for dashboard segmentation.
  const sellerClassification = resolveSellerClassification(listing);
  out.push({
    key: 'seller_class',
    value: sellerClassification.classification,
    confidence: sellerClassification.confidence,
  });

  return out;
}
