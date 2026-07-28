import { clusterVehicles } from './vehicle-match.js';
import { nowIso } from './util.js';

const DEDUP_COLUMNS = `
  id, marketplace, url, title, description_text, make, model, trim, year, km,
  price_cents, color, body_type, transmission, drivetrain, fuel_type, doors,
  seller_id, location_name, image_count, first_image_url, vin, vehicle_key
`;

/**
 * Run entity resolution over every listing in the DB and persist the result:
 * assign each listing its physical-car `vehicle_key` and record the pairwise
 * links the matcher found. Writes are deltas only — a listing's `vehicle_key` is
 * updated only when it actually changes — so a daily run over a large table stays
 * well under D1's free write budget. Nothing is ever deleted.
 */
export function runDedupe(repo, options = {}) {
  const db = repo.db;
  const rows = db.prepare(`SELECT ${DEDUP_COLUMNS} FROM listings`).all();
  const { clusters, links, assignments } = clusterVehicles(rows, options);
  const now = nowIso();

  const currentKey = new Map(rows.map((r) => [r.id, r.vehicle_key || null]));
  // Bump updated_at alongside vehicle_key so the D1 delta sync (which selects rows
  // by updated_at >= since) actually propagates dedupe assignments to the durable store.
  const setKey = db.prepare('UPDATE listings SET vehicle_key = ?, updated_at = ? WHERE id = ?');
  const insLink = db.prepare(
    `INSERT INTO listing_links (listing_a, listing_b, match_prob, decision, vehicle_key, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(listing_a, listing_b) DO UPDATE SET
       match_prob = excluded.match_prob,
       decision = excluded.decision,
       vehicle_key = excluded.vehicle_key`
  );

  let vehicleKeysUpdated = 0;
  db.exec('BEGIN');
  try {
    for (const [id, key] of assignments) {
      if (currentKey.get(id) !== key) {
        setKey.run(key, now, id);
        vehicleKeysUpdated += 1;
      }
    }
    for (const link of links) {
      const sameCluster = assignments.get(link.a) === assignments.get(link.b);
      insLink.run(link.a, link.b, link.prob, link.decision, sameCluster ? assignments.get(link.a) : null, now);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  const duplicateGroups = clusters.filter((c) => c.size > 1);
  return {
    listings: rows.length,
    vehicles: clusters.length,
    duplicateGroups: duplicateGroups.length,
    listingsCollapsed: rows.length - clusters.length,
    crossSourceGroups: duplicateGroups.filter((c) => c.sources.length > 1).length,
    vehicleKeysUpdated,
    linksRecorded: links.length,
  };
}
