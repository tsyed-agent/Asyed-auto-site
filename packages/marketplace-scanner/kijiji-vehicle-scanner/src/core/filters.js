/**
 * Year/km/price/model matching + dealer filter.
 *
 * Text-based "junk keyword" exclusion has moved to the semantic condition
 * layer (src/extract/condition.js), which runs post-save and distinguishes
 * hard exclusions (not_running, parts_only) from informational flags. This
 * module no longer discards listings on keyword content.
 */

import { parseKm, parseYear, correctOdometer } from './util.js';
import { resolvePolicyBounds } from './deal-policy.js';
import { meetsPrivateConfidence, resolveSellerClassification } from '../seller/classify.js';

/** Word-boundary-ish match so model "3" does not hit years / CX-3 / etc. */
export function includesModelToken(blob, token) {
  const n = String(token || '').toLowerCase().trim();
  if (!n) return false;
  const text = String(blob || '').toLowerCase();
  if (n.length <= 2 || /^\d+$/.test(n)) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(n)}(?:[^a-z0-9]|$)`, 'i');
    return re.test(text);
  }
  if (text.includes(n)) return true;
  const compact = n.replace(/[-\s]/g, '');
  return compact.length >= 2 && text.replace(/[-\s]/g, '').includes(compact);
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesModel(listing, model) {
  const blob = `${listing.title || ''} ${listing.description || ''} ${listing.model || ''} ${listing.make || ''}`;
  const make = String(model.make).toLowerCase();
  const names = [model.model, ...(model.aliases || [])].map((x) => String(x).toLowerCase());

  const makeOk =
    blob.toLowerCase().includes(make) ||
    blob.toLowerCase().includes(make.replace(/-/g, '')) ||
    (listing.make && String(listing.make).toLowerCase() === make);

  if (!makeOk) return false;

  if (listing.model) {
    const lm = String(listing.model).toLowerCase().replace(/[-\s]/g, '');
    if (names.some((n) => lm === n.replace(/[-\s]/g, ''))) {
      return true;
    }
  }

  return names.some((n) => includesModelToken(blob, n));
}

/**
 * True when listing should be treated as a dealer / commercial sale.
 */
export function isDealerListing(listing) {
  if (listing == null) return false;
  const resolved = resolveSellerClassification(listing);
  return resolved.classification === 'dealer';
}

export function evaluateListing(listing, model, config) {
  const d = config.defaults || {};
  const sc = resolveSellerClassification(listing);

  const { yearMin, yearMax } = (() => {
    if (config.deal_policy) {
      const bounds = resolvePolicyBounds(config.deal_policy, model);
      return { yearMin: bounds.yearMin, yearMax: bounds.yearMax };
    }
    if (Array.isArray(model.years) && model.years.length === 2) {
      return { yearMin: model.years[0], yearMax: model.years[1] };
    }
    return { yearMin: d.year_min, yearMax: d.year_max };
  })();

  const reasons = [];
  const title = listing.title || '';
  const description = listing.description || listing.description_text || '';

  let year = listing.year ?? parseYear(title) ?? parseYear(description);
  const titleYear = parseYear(title);
  if (titleYear && titleYear >= 1990 && titleYear <= 2030) year = titleYear;

  let km = listing.km ?? parseKm(description) ?? parseKm(title);
  const odo = correctOdometer(km, year);
  if (odo.corrected) {
    km = odo.km;
    reasons.push(`km_corrected:${odo.original_km}->${km}`);
  }
  const price = listing.priceNumeric ?? (listing.price_cents != null ? listing.price_cents / 100 : null);

  if (!matchesModel(listing, model)) {
    return { ok: false, tier: 'discard', reasons: ['model_mismatch'], year, km, seller_classification: sc };
  }

  const excludeDealers = d.exclude_dealers ?? config.deal_policy?.seller?.exclude_dealers ?? true;
  if (excludeDealers && sc.classification === 'dealer') {
    return { ok: false, tier: 'discard', reasons: ['dealer_excluded'], year, km, seller_classification: sc };
  }

  if (year == null) reasons.push('year_unknown');
  else if (year < yearMin || year > yearMax) {
    return { ok: false, tier: 'discard', reasons: [`year_out:${year}`], year, km, seller_classification: sc };
  } else reasons.push(`year:${year}`);

  const maxKmExclusive = config.deal_policy?.inventory?.max_km_exclusive ?? d.max_km;
  if (km == null) reasons.push('km_unknown');
  else if (km >= maxKmExclusive) {
    return { ok: false, tier: 'discard', reasons: [`km_high:${km}`], year, km, seller_classification: sc };
  } else if (km < 500) {
    return { ok: false, tier: 'discard', reasons: [`km_suspicious:${km}`], year, km, seller_classification: sc };
  } else reasons.push(`km:${km}`);

  if (price != null) {
    if (price < d.min_price) {
      return { ok: false, tier: 'discard', reasons: [`price_low:${price}`], year, km, seller_classification: sc };
    }
    if (price > d.max_price) {
      return { ok: false, tier: 'discard', reasons: [`price_high:${price}`], year, km, seller_classification: sc };
    }
    reasons.push(`price:${price}`);
  } else reasons.push('price_unknown');

  const threshold = config.deal_policy?.seller?.minimum_private_confidence ?? 0.6;
  const isPrivateQualified = meetsPrivateConfidence(sc, threshold);

  if (excludeDealers && !isPrivateQualified) {
    if (sc.conflict) {
      reasons.push('seller_conflict');
    } else {
      reasons.push('seller_unknown');
    }
  }

  const yearKmComplete = year != null && km != null;
  const sellerQualified = excludeDealers ? isPrivateQualified : true;
  const confident = yearKmComplete && sellerQualified;

  return {
    ok: true,
    tier: confident ? 'alert' : 'review',
    reasons,
    year,
    km,
    seller_classification: sc,
  };
}
