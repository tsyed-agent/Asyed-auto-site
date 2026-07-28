import { createHash } from 'node:crypto';

export function normalizeToken(value) {
  return String(value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-');
}

export function normalizeVin(value) {
  const vin = String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)) return null;
  if (/^(.)\1{16}$/.test(vin)) return null;
  return vin;
}

export function canonicalListingUrl(value) {
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) return null;
    url.protocol = 'https:';
    url.hostname = url.hostname.toLowerCase().replace(/^m\./, 'www.');
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|fbclid$|gclid$|ref$|referrer$|source$)/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    url.pathname = url.pathname.replace(/\/{2,}/g, '/').replace(/\/$/, '') || '/';
    return url.toString();
  } catch {
    return null;
  }
}

export function buildDedupeKey(listing) {
  const vin = normalizeVin(listing?.vin);
  if (vin) return `vin:${vin}`;

  const make = normalizeToken(listing?.make || listing?.search_make);
  const model = normalizeToken(listing?.model || listing?.search_model);
  const year = Number.isInteger(listing?.year) ? String(listing.year) : '';
  const km = Number.isFinite(listing?.km) ? String(Math.round(listing.km)) : '';
  const priceCents = Number.isInteger(listing?.price_cents)
    ? String(listing.price_cents)
    : Number.isFinite(listing?.priceNumeric)
      ? String(Math.round(listing.priceNumeric * 100))
      : '';
  const title = normalizeToken(listing?.title);
  const structured = [make, model, year, km, priceCents].join('|');
  if (make && model && year && km && priceCents) return `vehicle:${shortHash(structured)}`;

  const url = canonicalListingUrl(listing?.url);
  if (url) return `url:${shortHash(url)}`;
  if (title && year) return `title:${shortHash(`${title}|${year}|${km}|${priceCents}`)}`;
  throw new Error('Cannot build listing identity without VIN, structured fields, URL, or title/year');
}

export function dedupeListings(listings) {
  const groups = new Map();
  for (const listing of listings || []) {
    const key = listing.dedupe_key || buildDedupeKey(listing);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...listing, dedupe_key: key });
  }

  return [...groups.entries()].map(([key, group]) => {
    const ranked = [...group].sort((a, b) => completenessScore(b) - completenessScore(a));
    const chosen = ranked[0];
    return {
      ...chosen,
      dedupe_key: key,
      duplicate_listing_ids: group.map((row) => row.id),
      duplicate_sources: [...new Set(group.map((row) => row.marketplace || row.source).filter(Boolean))],
    };
  });
}

function completenessScore(listing) {
  let score = 0;
  for (const key of ['vin', 'make', 'model', 'year', 'km', 'price_cents', 'description_text', 'seller_id']) {
    if (listing[key] != null && listing[key] !== '') score += 1;
  }
  score += Math.min(Number(listing.image_count || 0), 10) / 10;
  if (listing.marketplace === 'kijiji') score += 0.01;
  return score;
}

function shortHash(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}
