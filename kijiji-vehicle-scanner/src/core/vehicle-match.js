/**
 * Statistical vehicle entity resolution.
 *
 * Decides whether two listings are the *same physical car* — across reposts
 * (new listing id), across marketplaces, and across price/km changes. This is a
 * probabilistic record-linkage model (Fellegi–Sunter style): each feature
 * contributes signed log-odds evidence, the sum is squashed to a match
 * probability, and two thresholds split match / candidate / distinct.
 *
 * Design rules baked in here (all from product intent):
 *   - Price is NEVER an identity signal. The same car at $12,000 and $11,500 is
 *     still the same car — that price drop is signal we want, not a new record.
 *   - km tolerates small drift (car driven / re-rounded between sightings) but a
 *     large gap is strong evidence of a different car.
 *   - Missing fields never penalize (a different seller name, a blank colour —
 *     "even if the seller is different, that's fine").
 *   - Caution first: a false MERGE (two real cars collapsed, one vanishes from
 *     results) is worse than a false SPLIT. So the merge threshold is high and
 *     conflicting hard signals (VIN, colour) pull hard toward "distinct".
 *
 * Nothing here touches the database or the network — pure functions, so the
 * whole model is unit-testable and fast enough for hundreds of thousands of
 * rows when paired with the blocking keys below.
 */

import { createHash } from 'node:crypto';
import { normalizeVin, canonicalListingUrl, normalizeToken } from './identity.js';

/** Tunable evidence weights (log-odds). Calibration can replace these later. */
export const MATCH_WEIGHTS = {
  prior: -3.0, // base rate that two arbitrary listings are the same car
  // Weights follow information content: a feature that agrees often *by chance*
  // (make/model/year within a block; body/trans/drivetrain of a fixed trim)
  // carries little positive weight — its *disagreement* is the informative part.
  // Rare-by-chance agreement (exact km, shared photo) carries the real evidence.
  year: { exact: 1.0, adjacent: 0.2, mismatch: -9.0 }, // model year is reliable structured data; a ≥2yr gap is decisive
  make: { agree: 0.3, disagree: -6.0 },
  model: { agree: 0.5, disagree: -6.0 },
  // Odometer is THE discriminator when there is no VIN: two different used cars
  // rarely share a reading, so near-identical km is strong evidence of one car,
  // while a few-thousand-km gap already argues *against* a match. tau is tight.
  km: { weight: 5.0, tau: 4000 },
  trim: { agree: 0.8, disagree: -1.5 },
  color: { agree: 0.6, disagree: -3.0 }, // most cars are black/white/grey — agreement is weak, conflict is strong
  body_type: { agree: 0.15, disagree: -2.5 },
  transmission: { agree: 0.15, disagree: -2.5 },
  drivetrain: { agree: 0.15, disagree: -2.0 },
  fuel_type: { agree: 0.1, disagree: -2.0 },
  doors: { agree: 0.1, disagree: -1.5 },
  text: { weight: 2.5, floor: 0.3 }, // only genuinely high overlap (copied ad) counts; boilerplate is ignored
  image: { exactUrl: 6.0, filename: 5.0 }, // shared photo ≈ same car
  seller: { agree: 1.0 }, // same seller helps; different never hurts
  location: { agree: 0.2 },
  // Without a VIN, structured attributes describe a *class* of car, not a unique
  // one. An auto-merge then also requires an ad-specific corroborator: a shared
  // photo, or a description this similar over enough distinct tokens that a short
  // repeated dealer tagline cannot fake it (near-certainly a copied/reposted ad).
  corroborationText: 0.6,
  corroborationMinTokens: 8,
  corroborationMaxKm: 1000, // a genuine repost barely moves the odometer
};

/**
 * Physical invariants of a single car, enforced as cluster-level cannot-link
 * constraints so no fuzzy chain can span an impossible range. VIN merges bypass
 * the spread caps (a VIN is decisive even when the odometer looks off).
 */
export const CLUSTER_CONSTRAINTS = { maxYearSpread: 1, maxKmSpread: 3000 };

/**
 * prob ≥ merge → same car; ≤ distinct → different; between → soft "candidate".
 * The merge bar is deliberately high: a false MERGE hides a real distinct car
 * from results, which is the error we most want to avoid.
 */
export const MATCH_THRESHOLDS = { merge: 0.95, distinct: 0.5 };

const ENUM_SYNONYMS = {
  transmission: {
    automatic: 'automatic', auto: 'automatic', at: 'automatic',
    manual: 'manual', standard: 'manual', mt: 'manual', stick: 'manual',
  },
  drivetrain: {
    awd: 'awd', allwheeldrive: 'awd', '4wd': 'awd', '4x4': 'awd', fourwheeldrive: 'awd',
    fwd: 'fwd', frontwheeldrive: 'fwd',
    rwd: 'rwd', rearwheeldrive: 'rwd',
  },
  fuel_type: {
    gas: 'gas', gasoline: 'gas', petrol: 'gas',
    hybrid: 'hybrid', phev: 'hybrid',
    electric: 'electric', ev: 'electric',
    diesel: 'diesel',
  },
};

function sigmoid(x) {
  if (x === Infinity) return 1;
  if (x === -Infinity) return 0;
  return 1 / (1 + Math.exp(-x));
}

function shortHash(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 24);
}

function canonEnum(kind, value) {
  const t = normalizeToken(value).replace(/-/g, '');
  if (!t) return '';
  const map = ENUM_SYNONYMS[kind];
  return (map && map[t]) || t;
}

/** Word-set Jaccard over title + description — cheap textual overlap. */
function textTokens(listing) {
  const blob = `${listing.title || ''} ${listing.description_text || listing.description || ''}`;
  const set = new Set();
  for (const w of normalizeToken(blob).split('-')) {
    if (w.length >= 2) set.add(w);
  }
  return set;
}

function jaccardShared(a, b) {
  if (!a.size || !b.size) return { sim: 0, shared: 0 };
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return { sim: inter / (a.size + b.size - inter), shared: inter };
}

function firstImage(listing) {
  if (listing.first_image_url) return listing.first_image_url;
  if (Array.isArray(listing.images) && listing.images.length) {
    const img = listing.images[0];
    return typeof img === 'string' ? img : img?.url || null;
  }
  return null;
}

/**
 * A cheap exact identifier for a single marketplace posting. Same posting seen
 * again → same key. A repost gets a NEW key (new listing id). Used for the
 * scrape-time skip-fetch gate, not for physical-car grouping.
 */
export function adIdentityKey(listing) {
  const marketplace = normalizeToken(listing?.marketplace || 'kijiji') || 'kijiji';
  const id = listing?.id != null ? String(listing.id).trim() : '';
  if (id) return `${marketplace}:${id}`;
  const url = canonicalListingUrl(listing?.url);
  if (url) return `url:${shortHash(url)}`;
  return null;
}

/**
 * Fingerprint of the mutable, change-worthy content of a posting: price, km,
 * year, and a hash of the title. If this changes for a known ad, something
 * happened (price drop, odometer edit, or the ad was repurposed for a different
 * car) and we must re-observe rather than skip.
 */
export function contentFingerprint(listing) {
  const price = Number.isInteger(listing?.price_cents) ? listing.price_cents : '';
  const km = Number.isFinite(listing?.km) ? Math.round(listing.km) : '';
  const year = Number.isInteger(listing?.year) ? listing.year : '';
  const title = normalizeToken(listing?.title);
  return shortHash(`${price}|${km}|${year}|${title}`);
}

/**
 * Blocking keys for candidate generation. Two listings are only compared if
 * they share a key, which is what keeps clustering near-linear at scale instead
 * of O(n²). Overlapping year (±1) and km bands (two offset systems) guarantee
 * that genuine same-car pairs within ~1 year and ~5,000 km still meet.
 */
export function blockingKeys(listing) {
  const keys = new Set();
  const vin = normalizeVin(listing?.vin);
  if (vin) keys.add(`vin:${vin}`);

  const make = normalizeToken(listing?.make || listing?.search_make);
  const model = normalizeToken(listing?.model || listing?.search_model);
  const year = Number.isInteger(listing?.year) ? listing.year : null;
  if (make && model && year != null) {
    const kmFinite = Number.isFinite(listing?.km);
    const bands = kmFinite
      ? [Math.floor(listing.km / 10000), Math.floor((listing.km - 5000) / 10000)]
      : ['na'];
    for (const y of [year - 1, year, year + 1]) {
      for (const b of new Set(bands)) keys.add(`${make}|${model}|${y}|${b}`);
    }
  }
  return [...keys];
}

function yearContribution(a, b, w) {
  if (!Number.isInteger(a.year) || !Number.isInteger(b.year)) return 0;
  const diff = Math.abs(a.year - b.year);
  if (diff === 0) return w.exact;
  if (diff === 1) return w.adjacent;
  return w.mismatch;
}

function categorical(aRaw, bRaw, w, kind) {
  const a = kind ? canonEnum(kind, aRaw) : normalizeToken(aRaw);
  const b = kind ? canonEnum(kind, bRaw) : normalizeToken(bRaw);
  if (!a || !b) return 0; // missing on either side is neutral, never a penalty
  return a === b ? w.agree : w.disagree;
}

function kmContribution(a, b, w) {
  if (!Number.isFinite(a.km) || !Number.isFinite(b.km)) return 0;
  const sim = Math.exp(-Math.abs(a.km - b.km) / w.tau);
  return w.weight * (2 * sim - 1);
}

function textScore(sim, w) {
  return sim > w.floor ? w.weight * (sim - w.floor) : 0; // low overlap never penalizes
}

function imageContribution(a, b, w) {
  const ua = firstImage(a);
  const ub = firstImage(b);
  if (!ua || !ub) return 0;
  // Only an exact (canonicalized) image URL counts as a shared photo. Matching on
  // filename stems is unreliable — some CDNs put a size transform (e.g. .../640x480.webp)
  // in the last path segment, which is identical across every distinct image.
  const ca = canonicalListingUrl(ua);
  const cb = canonicalListingUrl(ub);
  return ca && cb && ca === cb ? w.exactUrl : 0;
}

/**
 * Score whether two listings are the same physical car.
 * Returns { prob, logOdds, decision, reason, features } where `features` is the
 * per-signal log-odds breakdown so any merge is fully explainable/auditable.
 */
export function vehicleSimilarity(a, b, options = {}) {
  const w = options.weights || MATCH_WEIGHTS;
  const t = options.thresholds || MATCH_THRESHOLDS;

  // Hard overrides: a real VIN is decisive either way.
  const vinA = normalizeVin(a?.vin);
  const vinB = normalizeVin(b?.vin);
  if (vinA && vinB) {
    if (vinA === vinB) {
      return { prob: 1, logOdds: Infinity, decision: 'match', reason: 'vin_exact', features: { vin: Infinity } };
    }
    return { prob: 0, logOdds: -Infinity, decision: 'distinct', reason: 'vin_mismatch', features: { vin: -Infinity } };
  }

  const { sim: textSim, shared: textShared } = jaccardShared(textTokens(a), textTokens(b));
  const imageScore = imageContribution(a, b, w.image);
  const features = {
    year: yearContribution(a, b, w.year),
    make: categorical(a.make || a.search_make, b.make || b.search_make, w.make),
    model: categorical(a.model || a.search_model, b.model || b.search_model, w.model),
    km: kmContribution(a, b, w.km),
    trim: categorical(a.trim, b.trim, w.trim),
    color: categorical(a.color, b.color, w.color),
    body_type: categorical(a.body_type, b.body_type, w.body_type),
    transmission: categorical(a.transmission, b.transmission, w.transmission, 'transmission'),
    drivetrain: categorical(a.drivetrain, b.drivetrain, w.drivetrain, 'drivetrain'),
    fuel_type: categorical(a.fuel_type, b.fuel_type, w.fuel_type, 'fuel_type'),
    doors: categorical(a.doors, b.doors, w.doors),
    text: textScore(textSim, w.text),
    image: imageScore,
    seller: a.seller_id && b.seller_id && a.seller_id === b.seller_id ? w.seller.agree : 0,
    location: categorical(a.location_name, b.location_name, { agree: w.location.agree, disagree: 0 }),
  };

  let logOdds = w.prior;
  for (const v of Object.values(features)) logOdds += v;
  const prob = sigmoid(logOdds);

  let decision = prob >= t.merge ? 'match' : prob <= t.distinct ? 'distinct' : 'candidate';
  let reason = 'features';
  // No reliable VIN pair reached here: require an ad-specific corroborator before
  // auto-merging, so class-level attribute similarity alone stays a candidate.
  if (decision === 'match') {
    const kmClose =
      Number.isFinite(a.km) && Number.isFinite(b.km) && Math.abs(a.km - b.km) <= w.corroborationMaxKm;
    const copiedText = textSim >= w.corroborationText && textShared >= w.corroborationMinTokens && kmClose;
    const corroborated = imageScore > 0 || copiedText;
    if (!corroborated) {
      decision = 'candidate';
      reason = 'uncorroborated_no_vin';
    }
  }
  return { prob, logOdds, decision, reason, features };
}

const minDefined = (a, b) => (a == null ? b : b == null ? a : Math.min(a, b));
const maxDefined = (a, b) => (a == null ? b : b == null ? a : Math.max(a, b));

/**
 * Union-find with cluster-level cannot-link constraints. A cluster models one
 * physical car, so it may hold at most one VIN, a model-year range within
 * `maxYearSpread`, and an odometer range within `maxKmSpread`. Any union that
 * would violate these is refused — which bounds how far a fuzzy chain can spread
 * regardless of individual pairwise scores. `bypassSpread` lets a decisive VIN
 * match merge even across an odometer/year discrepancy (a data anomaly to flag,
 * but still the same car).
 */
class ConstrainedUnionFind {
  constructor(nodes, constraints = CLUSTER_CONSTRAINTS) {
    const n = nodes.length;
    this.parent = Array.from({ length: n }, (_, i) => i);
    this.rank = new Array(n).fill(0);
    this.vin = nodes.map((x) => x.vin || null);
    this.yMin = nodes.map((x) => (Number.isInteger(x.year) ? x.year : null));
    this.yMax = [...this.yMin];
    this.kMin = nodes.map((x) => (Number.isFinite(x.km) ? x.km : null));
    this.kMax = [...this.kMin];
    this.maxYearSpread = constraints.maxYearSpread;
    this.maxKmSpread = constraints.maxKmSpread;
  }
  find(x) {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]];
      x = this.parent[x];
    }
    return x;
  }
  /** @returns {boolean} whether the union was allowed. */
  union(a, b, { bypassSpread = false } = {}) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return true;
    const va = this.vin[ra];
    const vb = this.vin[rb];
    if (va && vb && va !== vb) return false; // distinct VINs never merge

    const yMin = minDefined(this.yMin[ra], this.yMin[rb]);
    const yMax = maxDefined(this.yMax[ra], this.yMax[rb]);
    const kMin = minDefined(this.kMin[ra], this.kMin[rb]);
    const kMax = maxDefined(this.kMax[ra], this.kMax[rb]);
    if (!bypassSpread) {
      if (yMin != null && yMax != null && yMax - yMin > this.maxYearSpread) return false;
      if (kMin != null && kMax != null && kMax - kMin > this.maxKmSpread) return false;
    }

    let root;
    if (this.rank[ra] < this.rank[rb]) { this.parent[ra] = rb; root = rb; }
    else if (this.rank[ra] > this.rank[rb]) { this.parent[rb] = ra; root = ra; }
    else { this.parent[rb] = ra; this.rank[ra] += 1; root = ra; }
    this.vin[root] = va || vb;
    this.yMin[root] = yMin;
    this.yMax[root] = yMax;
    this.kMin[root] = kMin;
    this.kMax[root] = kMax;
    return true;
  }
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

/**
 * Cluster a set of listings into physical-vehicle groups.
 *
 * Blocking → within-block pairwise scoring → union-find. Every posting is kept;
 * clustering only assigns a shared `vehicle_key` and picks a canonical member.
 * Recorded links (prob ≥ recordThreshold) give an audit trail of why anything
 * merged.
 *
 * @returns {{ clusters, links, assignments }}
 *   clusters: [{ vehicle_key, canonical_id, member_ids, sources, size }]
 *   links:    [{ a, b, prob, decision }]  (a,b are listing ids)
 *   assignments: Map<listingId, vehicle_key>
 */
export function clusterVehicles(listings, options = {}) {
  const rows = (listings || []).filter((l) => l && (l.id != null));
  const recordThreshold = options.recordThreshold ?? MATCH_THRESHOLDS.distinct;
  const thresholds = options.thresholds || MATCH_THRESHOLDS;
  const constraints = options.constraints || CLUSTER_CONSTRAINTS;
  const uf = new ConstrainedUnionFind(
    rows.map((r) => ({
      vin: normalizeVin(r.vin),
      year: Number.isInteger(r.year) ? r.year : null,
      km: Number.isFinite(r.km) ? r.km : null,
    })),
    constraints
  );
  const links = [];

  // Bucket indices by blocking key.
  const buckets = new Map();
  rows.forEach((row, i) => {
    for (const key of blockingKeys(row)) {
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(i);
    }
  });

  // Compare each unordered pair at most once, even if they share several keys.
  const seen = new Set();
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    for (let x = 0; x < bucket.length; x++) {
      for (let y = x + 1; y < bucket.length; y++) {
        const i = bucket[x];
        const j = bucket[y];
        const pairId = i < j ? `${i}:${j}` : `${j}:${i}`;
        if (seen.has(pairId)) continue;
        seen.add(pairId);
        const sim = vehicleSimilarity(rows[i], rows[j], { ...options, thresholds });
        if (sim.decision === 'match') uf.union(i, j, { bypassSpread: sim.reason === 'vin_exact' });
        if (sim.prob >= recordThreshold) {
          links.push({ a: rows[i].id, b: rows[j].id, prob: Number(sim.prob.toFixed(4)), decision: sim.decision });
        }
      }
    }
  }

  // Collect clusters by union-find root.
  const groups = new Map();
  rows.forEach((row, i) => {
    const root = uf.find(i);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(row);
  });

  const clusters = [];
  const assignments = new Map();
  for (const members of groups.values()) {
    const canonical = [...members].sort((p, q) => completenessScore(q) - completenessScore(p))[0];
    const vinMember = members.find((m) => normalizeVin(m.vin));
    const vehicleKey = vinMember
      ? `vin:${normalizeVin(vinMember.vin)}`
      : `veh:${shortHash([...members.map((m) => adIdentityKey(m) || String(m.id))].sort().join('|'))}`;
    const sources = [...new Set(members.map((m) => m.marketplace || m.source).filter(Boolean))];
    clusters.push({
      vehicle_key: vehicleKey,
      canonical_id: canonical.id,
      member_ids: members.map((m) => m.id),
      sources,
      size: members.length,
    });
    for (const m of members) assignments.set(m.id, vehicleKey);
  }

  return { clusters, links, assignments };
}
