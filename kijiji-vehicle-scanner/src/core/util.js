/**
 * Shared helpers
 */

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function jitter(baseMs, jitterMs) {
  return baseMs + Math.floor(Math.random() * (jitterMs + 1));
}

export function slugifyQuery(q) {
  return String(q)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function absUrl(u) {
  if (!u) return null;
  if (typeof u !== 'string') {
    if (u.url) return absUrl(u.url);
    if (u.contentUrl) return absUrl(u.contentUrl);
    return null;
  }
  if (u.startsWith('http')) return u;
  return `https://www.kijiji.ca${u}`;
}

export function parseYear(text) {
  const m = String(text || '').match(/\b(20\d{2}|19\d{2})\b/);
  return m ? Number(m[1]) : null;
}

export function parseKm(text) {
  if (text == null) return null;
  if (typeof text === 'number' && Number.isFinite(text)) return text;
  const t = String(text);
  const patterns = [
    /([\d]{1,3}(?:,\d{3})+|\d{4,7})\s*(?:km|kms|kilometers|kilometres)\b/i,
    /(?:km|kms|odometer|odo|mileage)[:\s]*([\d]{1,3}(?:,\d{3})+|\d{4,7})\b/i,
    /\b(\d{2,3})k\b/i, // 120k
  ];
  for (const re of patterns) {
    const m = t.match(re);
    if (!m) continue;
    let n = Number(m[1].replace(/,/g, ''));
    if (/^\d{2,3}k$/i.test(m[0].replace(/\s/g, '')) && n < 1000) n *= 1000;
    if (n >= 500 && n <= 600000) return n;
  }
  return null;
}

export function chunkYears(yearMin, yearMax, size) {
  const out = [];
  for (let y = yearMin; y <= yearMax; y += size) {
    out.push([y, Math.min(yearMax, y + size - 1)]);
  }
  return out;
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * Correct an obvious odometer data-entry error. Sellers drop digits or the
 * thousands shorthand: a 2010 listed at "200" km means 200,000; a 2013 at
 * "10,336" means 103,360; a 2023 at "103" means 103,000. Detection is
 * age-aware: a reading is suspicious when it's under 1,000 km, or far below
 * any plausible usage for the car's age (< 6% of 18,000 km/yr). Correction
 * picks the decimal shift (×10 / ×100 / ×1000 — a dropped digit is a decimal
 * shift by construction) that lands closest to the age-expected mileage in
 * log space, within a plausible band. Cars ≤2 model years old are never
 * touched — they can legitimately read anything. Returns the corrected value
 * plus whether it was changed and the original, so the caller can tag/audit
 * the correction.
 */
export function correctOdometer(km, year, nowYear = new Date().getFullYear()) {
  const none = { km, corrected: false, original_km: null };
  if (!Number.isFinite(km) || !Number.isInteger(year) || km <= 0) return none;
  const age = nowYear - year;
  if (age <= 2) return none;
  const expected = 18000 * Math.max(1, age);
  const suspicious = km < 1000 || km < expected * 0.06;
  if (!suspicious) return none;
  let best = null;
  for (const mult of [10, 100, 1000]) {
    const cand = km * mult;
    if (cand < 20000 || cand > Math.min(45000 * age, 400000)) continue;
    const dist = Math.abs(Math.log(cand / expected));
    if (!best || dist < best.dist) best = { cand, dist };
  }
  if (!best) return none;
  return { km: best.cand, corrected: true, original_km: km };
}
