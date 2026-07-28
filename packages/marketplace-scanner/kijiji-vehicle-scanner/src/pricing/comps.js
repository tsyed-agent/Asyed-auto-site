import { canonicalListingUrl } from '../core/identity.js';

const NON_COMPARABLE_TEXT = [
  /\bwanted\b/i,
  /looking to buy/i,
  /\bparts? only\b/i,
  /\bnot running\b/i,
  /\bsalvage\b/i,
  /\brebuilt\b/i,
  /\bas[- ]is\b/i,
];

export function median(values) {
  const sorted = numericSorted(values);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function trimmedMean(values, trimFraction = 0.1) {
  const sorted = numericSorted(values);
  if (!sorted.length) return null;
  const trim = Math.min(Math.floor(sorted.length * trimFraction), Math.floor((sorted.length - 1) / 2));
  const kept = sorted.slice(trim, sorted.length - trim);
  return Math.round(kept.reduce((sum, value) => sum + value, 0) / kept.length);
}

export function estimateComparableMarket(target, rows, { method, source, policy, searchUrl }) {
  const pricing = policy.pricing;
  const comparableRows = (rows || [])
    .map(toComparable)
    .filter(Boolean)
    .filter((row) => row.id !== target.id)
    .filter((row) => canonicalListingUrl(row.url) !== canonicalListingUrl(target.url))
    .filter((row) => sameVehicle(target, row))
    .filter((row) => Math.abs(row.year - target.year) <= pricing.year_tolerance)
    .filter((row) => Math.abs(row.km - target.km) <= pricing.km_band)
    .filter((row) => !NON_COMPARABLE_TEXT.some((pattern) => pattern.test(`${row.title}\n${row.description}`)))
    .sort((a, b) => similarityDistance(target, a) - similarityDistance(target, b))
    .slice(0, pricing.maximum_samples);

  const samplePrices = comparableRows.map((row) => row.price_cents);
  const sampleSize = samplePrices.length;
  const base = {
    method,
    source,
    status: sampleSize >= pricing.minimum_samples ? 'ok' : 'insufficient_samples',
    sample_size: sampleSize,
    private_sample_size: comparableRows.filter((row) => row.seller_class === 'private').length,
    dealer_sample_size: comparableRows.filter((row) => row.seller_class === 'dealer').length,
    unknown_sample_size: comparableRows.filter((row) => row.seller_class === 'unknown').length,
    evidence: {
      search_url: searchUrl,
      retrieved_at: new Date().toISOString(),
      year_tolerance: pricing.year_tolerance,
      km_band: pricing.km_band,
      samples: comparableRows.map((row) => ({
        id: row.id,
        url: row.url,
        year: row.year,
        km: row.km,
        price_cents: row.price_cents,
        seller_class: row.seller_class,
      })),
    },
  };
  if (base.status !== 'ok') return base;

  const medianCents = median(samplePrices);
  const trimmedMeanCents = trimmedMean(samplePrices, pricing.trim_fraction);
  return {
    ...base,
    estimated_value_cents: medianCents,
    median_cents: medianCents,
    trimmed_mean_cents: trimmedMeanCents,
    confidence: Math.min(0.95, 0.5 + sampleSize * 0.04),
    evidence: {
      ...base.evidence,
      median_cents: medianCents,
      trimmed_mean_cents: trimmedMeanCents,
      estimate_rule: 'median',
    },
  };
}

function toComparable(row) {
  const year = Number(row?.year);
  const km = Number(row?.km);
  const priceCents = Number.isInteger(row?.price_cents)
    ? row.price_cents
    : Number.isFinite(row?.priceNumeric)
      ? Math.round(row.priceNumeric * 100)
      : null;
  if (!Number.isInteger(year) || !Number.isFinite(km) || !Number.isInteger(priceCents)) return null;
  if (km < 500 || priceCents < 200000 || priceCents > 10000000) return null;
  return {
    id: row.id,
    url: row.url,
    title: row.title || '',
    description: row.description || row.description_text || '',
    make: row.make || row.brand || row.search_make,
    model: row.model || row.search_model,
    trim: row.trim,
    year,
    km,
    price_cents: priceCents,
    seller_class: row.is_dealer === true || row.is_dealer === 1
      ? 'dealer'
      : row.is_dealer === false || row.is_dealer === 0
        ? 'private'
        : 'unknown',
  };
}

function sameVehicle(target, row) {
  return normalizeName(target.make || target.search_make) === normalizeName(row.make)
    && normalizeName(target.model || target.search_model) === normalizeName(row.model);
}

function normalizeName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function similarityDistance(target, row) {
  const trimPenalty = target.trim && row.trim && normalizeName(target.trim) !== normalizeName(row.trim) ? 25000 : 0;
  return Math.abs(target.year - row.year) * 100000 + Math.abs(target.km - row.km) + trimPenalty;
}

function numericSorted(values) {
  return (values || []).filter(Number.isFinite).sort((a, b) => a - b);
}
