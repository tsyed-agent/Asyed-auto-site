import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { nowIso } from '../core/util.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function openDb(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  // Scheduled segments intentionally overlap. Let brief WAL/schema/transaction
  // contention drain instead of failing a whole segment immediately.
  db.exec('PRAGMA busy_timeout = 30000;');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');
  const schema = readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  db.exec(schema);
  migrate(db);
  return db;
}

/**
 * Columns added to `listings` after the table first shipped.
 *
 * schema.sql only runs as CREATE TABLE IF NOT EXISTS, so a column added there is
 * invisible to every database that already exists — and data/kijiji.sqlite is now
 * long-lived and IS the working copy the scan writes to. A column declared in
 * schema.sql but missing here therefore breaks the listing INSERT ("table listings
 * has no column named X") on real machines while passing every test, which starts
 * from an empty DB and takes the CREATE TABLE path. That is exactly how
 * model_source silently zeroed a scan's writes.
 *
 * Adding a column to schema.sql means adding it here too. Keep the two in sync.
 */
const ADDED_LISTING_COLUMNS = [
  ['marketplace', `TEXT DEFAULT 'kijiji'`],
  ['dedupe_key', 'TEXT'],
  ['vehicle_key', 'TEXT'],
  // Provenance of `search_model`: 'listing' when the listing stated its own model,
  // 'search' when it was inferred from the query that found it.
  ['model_source', 'TEXT'],
  ['policy_version', 'INTEGER'],
  // Delisting sweep (scripts/liveness-sweep.mjs).
  ['delisted_at', 'TEXT'],
  ['delisted_reason', 'TEXT'],
  ['dead_strikes', 'INTEGER DEFAULT 0'],
  ['last_checked_at', 'TEXT'],
];

function migrate(db) {
  const cols = db.prepare(`PRAGMA table_info(listings)`).all().map((c) => c.name);
  for (const [name, decl] of ADDED_LISTING_COLUMNS) {
    if (!cols.includes(name)) db.exec(`ALTER TABLE listings ADD COLUMN ${name} ${decl}`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_marketplace ON listings(marketplace)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_is_dealer ON listings(is_dealer)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_dedupe_key ON listings(dedupe_key)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_listings_vehicle_key ON listings(vehicle_key)`);
}

export function defaultDbPath(root) {
  return join(root, 'data', 'kijiji.sqlite');
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

export class ListingRepository {
  constructor(db) {
    this.db = db;
  }

  upsertSeller(seller) {
    if (!seller?.id) return null;
    const now = nowIso();
    const existing = this.db.prepare('SELECT first_seen_at FROM sellers WHERE id = ?').get(seller.id);
    this.db
      .prepare(
        `INSERT INTO sellers (
          id, name, seller_type, user_type, profile_path, phone, website_url, logo_url,
          verified, listing_count, raw_json, first_seen_at, last_seen_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET
          name=COALESCE(excluded.name, sellers.name),
          seller_type=COALESCE(excluded.seller_type, sellers.seller_type),
          user_type=COALESCE(excluded.user_type, sellers.user_type),
          profile_path=COALESCE(excluded.profile_path, sellers.profile_path),
          phone=COALESCE(excluded.phone, sellers.phone),
          website_url=COALESCE(excluded.website_url, sellers.website_url),
          logo_url=COALESCE(excluded.logo_url, sellers.logo_url),
          verified=COALESCE(excluded.verified, sellers.verified),
          listing_count=COALESCE(excluded.listing_count, sellers.listing_count),
          raw_json=COALESCE(excluded.raw_json, sellers.raw_json),
          last_seen_at=excluded.last_seen_at`
      )
      .run(
        seller.id,
        seller.name || null,
        seller.seller_type || null,
        seller.user_type || null,
        seller.profile_path || null,
        seller.phone || null,
        seller.website_url || null,
        seller.logo_url || null,
        seller.verified ? 1 : 0,
        seller.listing_count ?? null,
        seller.raw_json ? JSON.stringify(seller.raw_json) : null,
        existing?.first_seen_at || now,
        now
      );
    return seller.id;
  }

  upsertListing(listing) {
    const now = nowIso();
    const existing = this.db.prepare('SELECT id, first_seen_at FROM listings WHERE id = ?').get(listing.id);
    const firstSeen = existing?.first_seen_at || now;
    const isNew = !existing;

    if (listing.seller) this.upsertSeller(listing.seller);

    this.db
      .prepare(
        `INSERT INTO listings (
          id, marketplace, url, title, description_html, description_text, price_cents, currency, price_rating,
          year, km, condition, make, model, trim, vin, body_type, color, transmission, drivetrain,
          fuel_type, doors, seats, for_sale_by, location_name, address, latitude, longitude,
          posted_at, sorting_at, end_at, status, ad_source, is_top_ad, is_price_drop, is_dealer,
          youtube_video_id, carfax_url, first_image_url, image_count, seller_id, dedupe_key, tier, filter_reasons,
          search_make, search_model, model_source, policy_version, raw_search_json, raw_detail_json, enriched_at,
          first_seen_at, last_seen_at, updated_at
        ) VALUES (
          @id,@marketplace,@url,@title,@description_html,@description_text,@price_cents,@currency,@price_rating,
          @year,@km,@condition,@make,@model,@trim,@vin,@body_type,@color,@transmission,@drivetrain,
          @fuel_type,@doors,@seats,@for_sale_by,@location_name,@address,@latitude,@longitude,
          @posted_at,@sorting_at,@end_at,@status,@ad_source,@is_top_ad,@is_price_drop,@is_dealer,
          @youtube_video_id,@carfax_url,@first_image_url,@image_count,@seller_id,@dedupe_key,@tier,@filter_reasons,
          @search_make,@search_model,@model_source,@policy_version,@raw_search_json,@raw_detail_json,@enriched_at,
          @first_seen_at,@last_seen_at,@updated_at
        )
        ON CONFLICT(id) DO UPDATE SET
          marketplace=COALESCE(excluded.marketplace, listings.marketplace),
          url=excluded.url,
          title=COALESCE(excluded.title, listings.title),
          description_html=COALESCE(excluded.description_html, listings.description_html),
          description_text=COALESCE(excluded.description_text, listings.description_text),
          price_cents=COALESCE(excluded.price_cents, listings.price_cents),
          currency=COALESCE(excluded.currency, listings.currency),
          price_rating=COALESCE(excluded.price_rating, listings.price_rating),
          year=COALESCE(excluded.year, listings.year),
          km=COALESCE(excluded.km, listings.km),
          condition=COALESCE(excluded.condition, listings.condition),
          make=COALESCE(excluded.make, listings.make),
          model=COALESCE(excluded.model, listings.model),
          trim=COALESCE(excluded.trim, listings.trim),
          vin=COALESCE(excluded.vin, listings.vin),
          body_type=COALESCE(excluded.body_type, listings.body_type),
          color=COALESCE(excluded.color, listings.color),
          transmission=COALESCE(excluded.transmission, listings.transmission),
          drivetrain=COALESCE(excluded.drivetrain, listings.drivetrain),
          fuel_type=COALESCE(excluded.fuel_type, listings.fuel_type),
          doors=COALESCE(excluded.doors, listings.doors),
          seats=COALESCE(excluded.seats, listings.seats),
          for_sale_by=COALESCE(excluded.for_sale_by, listings.for_sale_by),
          location_name=COALESCE(excluded.location_name, listings.location_name),
          address=COALESCE(excluded.address, listings.address),
          latitude=COALESCE(excluded.latitude, listings.latitude),
          longitude=COALESCE(excluded.longitude, listings.longitude),
          posted_at=COALESCE(excluded.posted_at, listings.posted_at),
          sorting_at=COALESCE(excluded.sorting_at, listings.sorting_at),
          end_at=COALESCE(excluded.end_at, listings.end_at),
          status=COALESCE(excluded.status, listings.status),
          ad_source=COALESCE(excluded.ad_source, listings.ad_source),
          is_top_ad=COALESCE(excluded.is_top_ad, listings.is_top_ad),
          is_price_drop=COALESCE(excluded.is_price_drop, listings.is_price_drop),
          is_dealer=COALESCE(excluded.is_dealer, listings.is_dealer),
          youtube_video_id=COALESCE(excluded.youtube_video_id, listings.youtube_video_id),
          carfax_url=COALESCE(excluded.carfax_url, listings.carfax_url),
          first_image_url=COALESCE(excluded.first_image_url, listings.first_image_url),
          image_count=COALESCE(excluded.image_count, listings.image_count),
          seller_id=COALESCE(excluded.seller_id, listings.seller_id),
          dedupe_key=COALESCE(excluded.dedupe_key, listings.dedupe_key),
          tier=COALESCE(excluded.tier, listings.tier),
          filter_reasons=COALESCE(excluded.filter_reasons, listings.filter_reasons),
          search_make=COALESCE(excluded.search_make, listings.search_make),
          search_model=COALESCE(excluded.search_model, listings.search_model),
          model_source=COALESCE(excluded.model_source, listings.model_source),
          policy_version=COALESCE(excluded.policy_version, listings.policy_version),
          raw_search_json=COALESCE(excluded.raw_search_json, listings.raw_search_json),
          raw_detail_json=COALESCE(excluded.raw_detail_json, listings.raw_detail_json),
          enriched_at=COALESCE(excluded.enriched_at, listings.enriched_at),
          last_seen_at=excluded.last_seen_at,
          updated_at=excluded.updated_at`
      )
      .run({
        id: listing.id,
        marketplace: listing.marketplace || 'kijiji',
        url: listing.url,
        title: listing.title || null,
        description_html: listing.description_html || null,
        description_text: listing.description_text || stripHtml(listing.description_html) || null,
        price_cents: listing.price_cents ?? null,
        currency: listing.currency || 'CAD',
        price_rating: listing.price_rating || null,
        year: listing.year ?? null,
        km: listing.km ?? null,
        condition: listing.condition || null,
        make: listing.make || null,
        model: listing.model || null,
        trim: listing.trim || null,
        vin: listing.vin || null,
        body_type: listing.body_type || null,
        color: listing.color || null,
        transmission: listing.transmission || null,
        drivetrain: listing.drivetrain || null,
        fuel_type: listing.fuel_type || null,
        doors: listing.doors ?? null,
        seats: listing.seats ?? null,
        for_sale_by: listing.for_sale_by || null,
        location_name: listing.location_name || null,
        address: listing.address || null,
        latitude: listing.latitude ?? null,
        longitude: listing.longitude ?? null,
        posted_at: listing.posted_at || null,
        sorting_at: listing.sorting_at || null,
        end_at: listing.end_at || null,
        status: listing.status || null,
        ad_source: listing.ad_source || null,
        is_top_ad: listing.is_top_ad ? 1 : 0,
        is_price_drop: listing.is_price_drop ? 1 : 0,
        is_dealer: listing.is_dealer ? 1 : 0,
        youtube_video_id: listing.youtube_video_id || null,
        carfax_url: listing.carfax_url || null,
        first_image_url: listing.first_image_url || null,
        image_count: listing.image_count ?? 0,
        seller_id: listing.seller?.id || listing.seller_id || null,
        dedupe_key: listing.dedupe_key || null,
        tier: listing.tier || null,
        filter_reasons: listing.filter_reasons ? JSON.stringify(listing.filter_reasons) : null,
        search_make: listing.search_make || null,
        search_model: listing.search_model || null,
        model_source: listing.model_source || null,
        policy_version: listing.policy_version ?? null,
        raw_search_json: listing.raw_search_json ? JSON.stringify(listing.raw_search_json) : null,
        raw_detail_json: listing.raw_detail_json ? JSON.stringify(listing.raw_detail_json) : null,
        enriched_at: listing.enriched_at || null,
        first_seen_at: firstSeen,
        last_seen_at: now,
        updated_at: now,
      });

    if (Array.isArray(listing.images)) {
      this.replaceImages(listing.id, listing.images);
    }
    if (Array.isArray(listing.attributes)) {
      this.replaceAttributes(listing.id, listing.attributes);
    }

    return { isNew, id: listing.id };
  }

  /**
   * Bulk lookup for page-level "new vs known" / freshness instrumentation:
   * given a batch of listing ids from a just-fetched search page, returns a
   * Map of the ones already present in the DB (from a prior run) to their
   * `posted_at`/`first_seen_at`, used as an age fallback when the search
   * card itself carries no date. Ids absent from the returned Map are new to
   * the DB. A single `IN (...)` query per page, not one query per listing.
   */
  getListingSyncMeta(ids) {
    const map = new Map();
    const uniq = [...new Set((ids || []).filter(Boolean))];
    if (!uniq.length) return map;
    const placeholders = uniq.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT id, posted_at, first_seen_at FROM listings WHERE id IN (${placeholders})`)
      .all(...uniq);
    for (const row of rows) map.set(row.id, row);
    return map;
  }

  /**
   * Bulk metadata used to decide whether a search result needs its detail page
   * downloaded again. Chunking keeps large exhaustive runs below SQLite's
   * bound-variable limit.
   */
  getListingDetailMeta(ids) {
    const map = new Map();
    const uniq = [...new Set((ids || []).filter(Boolean))];
    for (let offset = 0; offset < uniq.length; offset += 500) {
      const chunk = uniq.slice(offset, offset + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db
        .prepare(
          `SELECT id, url, title, year, km, price_cents, enriched_at
           FROM listings
           WHERE id IN (${placeholders})`
        )
        .all(...chunk);
      for (const row of rows) map.set(row.id, row);
    }
    return map;
  }

  getListingsNeedingPolicy(policyVersion) {
    return this.db
      .prepare(
        `SELECT
           id, marketplace, url, title, description_text, price_cents, year, km,
           make, model, for_sale_by, is_dealer, tier, filter_reasons,
           search_make, search_model, policy_version
         FROM listings
         WHERE COALESCE(policy_version, 0) <> ?`
      )
      .all(policyVersion);
  }

  applyPolicyDecisions(decisions, policyVersion, appliedAt = nowIso()) {
    if (!decisions.length) return { evaluated: 0, changed: 0 };
    const update = this.db.prepare(
      `UPDATE listings SET
         tier = @tier,
         filter_reasons = @filter_reasons,
         policy_version = @policy_version,
         updated_at = CASE
           WHEN tier IS NOT @tier OR filter_reasons IS NOT @filter_reasons
             THEN @applied_at
           ELSE updated_at
         END
       WHERE id = @id`
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let changed = 0;
      for (const decision of decisions) {
        if (
          decision.previousTier !== decision.tier ||
          decision.previousFilterReasons !== decision.filter_reasons
        ) {
          changed += 1;
        }
        update.run({
          id: decision.id,
          tier: decision.tier,
          filter_reasons: decision.filter_reasons,
          policy_version: policyVersion,
          applied_at: appliedAt,
        });
      }
      this.db.exec('COMMIT');
      return { evaluated: decisions.length, changed };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Record that unchanged listings were present in today's search without
   * rewriting their detail payloads or moving updated_at. A previously
   * delisted row is reactivated and does move updated_at so D1 receives that
   * meaningful state transition.
   */
  touchListingsSeen(ids, seenAt = nowIso()) {
    const uniq = [...new Set((ids || []).filter(Boolean))];
    if (!uniq.length) return 0;
    const update = this.db.prepare(
      `UPDATE listings SET
         last_seen_at = @seen_at,
         updated_at = CASE
           WHEN delisted_at IS NOT NULL OR dead_strikes > 0 THEN @seen_at
           ELSE updated_at
         END,
         delisted_at = NULL,
         delisted_reason = NULL,
         dead_strikes = 0
       WHERE id = @id`
    );
    this.db.exec('BEGIN IMMEDIATE');
    try {
      let changed = 0;
      for (const id of uniq) changed += Number(update.run({ id, seen_at: seenAt }).changes);
      this.db.exec('COMMIT');
      return changed;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  replaceImages(listingId, images) {
    this.db.prepare('DELETE FROM listing_images WHERE listing_id = ?').run(listingId);
    const ins = this.db.prepare(
      `INSERT INTO listing_images (listing_id, position, url, url_thumb, url_medium, url_full)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    images.forEach((img, i) => {
      const url = typeof img === 'string' ? img : img.url;
      if (!url) return;
      ins.run(
        listingId,
        i,
        url,
        img.url_thumb || rewriteImageRule(url, 'kijijica-200-jpg'),
        img.url_medium || rewriteImageRule(url, 'kijijica-640-webp'),
        img.url_full || rewriteImageRule(url, null)
      );
    });
  }

  replaceAttributes(listingId, attrs) {
    this.db.prepare('DELETE FROM listing_attributes WHERE listing_id = ?').run(listingId);
    const ins = this.db.prepare(
      `INSERT INTO listing_attributes (listing_id, canonical_name, name, value) VALUES (?, ?, ?, ?)`
    );
    for (const a of attrs) {
      if (!a?.canonical_name) continue;
      ins.run(listingId, a.canonical_name, a.name || null, a.value ?? null);
    }
  }

  saveExtractions(listingId, extractor, entries) {
    const ins = this.db.prepare(
      `INSERT INTO extractions (listing_id, extractor, key, value, confidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(listing_id, extractor, key) DO UPDATE SET
         value=excluded.value, confidence=excluded.confidence, created_at=excluded.created_at`
    );
    const now = nowIso();
    for (const e of entries) {
      ins.run(listingId, extractor, e.key, e.value ?? null, e.confidence ?? null, now);
    }
  }

  getListing(id, { includeImages = true, includeAttributes = true, includeSeller = true, includeExtractions = true, includeSellerClassification = true } = {}) {
    const row = this.db.prepare('SELECT * FROM listings WHERE id = ?').get(id);
    if (!row) return null;
    const out = mapListingRow(row);
    if (includeSeller && row.seller_id) {
      out.seller = this.db.prepare('SELECT * FROM sellers WHERE id = ?').get(row.seller_id) || null;
    }
    if (includeImages) {
      out.images = this.db
        .prepare('SELECT position, url, url_thumb, url_medium, url_full FROM listing_images WHERE listing_id = ? ORDER BY position')
        .all(id);
    }
    if (includeAttributes) {
      out.attributes = this.db
        .prepare('SELECT canonical_name, name, value FROM listing_attributes WHERE listing_id = ? ORDER BY name')
        .all(id);
    }
    if (includeExtractions) {
      out.extractions = this.db
        .prepare('SELECT extractor, key, value, confidence FROM extractions WHERE listing_id = ?')
        .all(id);
    }
    if (includeSellerClassification) {
      out.seller_classification = this.getLatestSellerClassification(id);
    }
    return out;
  }

  getImage(listingId, position) {
    return this.db
      .prepare('SELECT * FROM listing_images WHERE listing_id = ? AND position = ?')
      .get(listingId, position);
  }

  search(params = {}) {
    const {
      q,
      make,
      model,
      year_min,
      year_max,
      max_km,
      min_price,
      max_price,
      tier = 'alert',
      condition,
      for_sale_by,
      location,
      seller_id,
      marketplace,
      is_dealer,
      private_only,
      has_images,
      sort = 'posted_at_desc',
      limit = 50,
      offset = 0,
    } = params;

    const threshold = params.minimum_private_confidence !== undefined ? params.minimum_private_confidence : 0.6;
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      throw new Error('minimum_private_confidence must be a number between 0 and 1');
    }

    const where = [];
    const args = {};

    if (tier && tier !== 'all') {
      where.push('l.tier = @tier');
      args.tier = tier;
    }
    if (marketplace) {
      where.push('LOWER(l.marketplace) = LOWER(@marketplace)');
      args.marketplace = marketplace;
    }
    const isPrivateOnly = private_only === true || private_only === '1' || private_only === 'true';
    if (isPrivateOnly) {
      where.push("sc.classification = 'private'");
      where.push("sc.conflict = 0");
      where.push("sc.private_confidence >= @min_private_conf");
      args.min_private_conf = threshold;
    } else {
      if (is_dealer === true || is_dealer === '1' || is_dealer === 'true') {
        where.push('l.is_dealer = 1');
      } else if (is_dealer === false || is_dealer === '0' || is_dealer === 'false') {
        where.push('(l.is_dealer = 0 OR l.is_dealer IS NULL)');
      }
    }
    if (make) {
      where.push('LOWER(l.make) = LOWER(@make)');
      args.make = make;
    }
    if (model) {
      where.push('LOWER(l.model) = LOWER(@model)');
      args.model = model;
    }
    if (year_min != null) {
      where.push('l.year >= @year_min');
      args.year_min = Number(year_min);
    }
    if (year_max != null) {
      where.push('l.year <= @year_max');
      args.year_max = Number(year_max);
    }
    if (max_km != null) {
      where.push('l.km IS NOT NULL AND l.km < @max_km');
      args.max_km = Number(max_km);
    }
    if (min_price != null) {
      where.push('l.price_cents >= @min_price_cents');
      args.min_price_cents = Math.round(Number(min_price) * 100);
    }
    if (max_price != null) {
      where.push('l.price_cents <= @max_price_cents');
      args.max_price_cents = Math.round(Number(max_price) * 100);
    }
    if (condition) {
      where.push('LOWER(l.condition) = LOWER(@condition)');
      args.condition = condition;
    }
    if (for_sale_by) {
      where.push('LOWER(l.for_sale_by) = LOWER(@for_sale_by)');
      args.for_sale_by = for_sale_by;
    }
    if (location) {
      where.push('(LOWER(l.location_name) LIKE LOWER(@location) OR LOWER(l.address) LIKE LOWER(@location))');
      args.location = `%${location}%`;
    }
    if (seller_id) {
      where.push('l.seller_id = @seller_id');
      args.seller_id = seller_id;
    }
    if (has_images === true || has_images === '1' || has_images === 'true') {
      where.push('l.image_count > 0');
    }
    if (q) {
      where.push(
        `(l.title LIKE @q OR l.description_text LIKE @q OR l.make LIKE @q OR l.model LIKE @q OR l.trim LIKE @q OR l.vin LIKE @q)`
      );
      args.q = `%${q}%`;
    }

    const order =
      {
        posted_at_desc: 'l.posted_at DESC NULLS LAST',
        posted_at_asc: 'l.posted_at ASC NULLS LAST',
        price_asc: 'l.price_cents ASC NULLS LAST',
        price_desc: 'l.price_cents DESC NULLS LAST',
        km_asc: 'l.km ASC NULLS LAST',
        year_desc: 'l.year DESC NULLS LAST',
        seen_desc: 'l.last_seen_at DESC',
      }[sort] || 'l.posted_at DESC NULLS LAST';

    const orderSql = order.replace(' NULLS LAST', '');

    const joinSql = `
      LEFT JOIN seller_classifications sc ON sc.id = (
        SELECT latest_sc.id
        FROM seller_classifications latest_sc
        WHERE latest_sc.listing_id = l.id
        ORDER BY latest_sc.classified_at DESC, latest_sc.id DESC
        LIMIT 1
      )
    `;

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limitN = Math.min(Number(limit) || 50, 200);
    const offsetN = Math.max(Number(offset) || 0, 0);

    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM listings l ${joinSql} ${whereSql}`).get(args).n;
    const rows = this.db
      .prepare(
        `SELECT l.*, s.name AS seller_name, s.seller_type AS seller_type,
                sc.id AS sc_id, sc.classification AS sc_classification,
                sc.confidence AS sc_confidence, sc.private_confidence AS sc_private_confidence,
                sc.conflict AS sc_conflict, sc.reason_codes_json AS sc_reason_codes_json,
                sc.signals_json AS sc_signals_json, sc.classified_at AS sc_classified_at,
                sc.run_id AS sc_run_id
         FROM listings l
         LEFT JOIN sellers s ON s.id = l.seller_id
         ${joinSql}
         ${whereSql}
         ORDER BY ${orderSql}
         LIMIT @limit OFFSET @offset`
      )
      .all({ ...args, limit: limitN, offset: offsetN });

    return {
      total,
      limit: limitN,
      offset: offsetN,
      results: rows.map((r) => ({
        ...mapListingRow(r),
        seller_name: r.seller_name || null,
        seller_type: r.seller_type || null,
        seller_classification: r.sc_id ? {
          id: r.sc_id,
          listing_id: r.id,
          run_id: r.sc_run_id,
          classification: r.sc_classification,
          confidence: r.sc_confidence,
          private_confidence: r.sc_private_confidence,
          conflict: !!r.sc_conflict,
          reason_codes: safeJson(r.sc_reason_codes_json),
          signals: safeJson(r.sc_signals_json),
          classified_at: r.sc_classified_at,
        } : null,
      })),
    };
  }

  saveSellerClassification(record) {
    const listingId = requiredText(record?.listing_id, 'listing_id');
    const runId = requiredText(record?.run_id, 'run_id');

    if (!['private', 'dealer', 'unknown'].includes(record?.classification)) {
      throw new Error('classification must be private, dealer, or unknown');
    }

    const confidence = boundedNumber(record?.confidence, 'confidence', 0, 1);
    const privateConfidence = boundedNumber(record?.private_confidence, 'private_confidence', 0, 1);

    if (typeof record?.conflict !== 'boolean') {
      throw new Error('conflict must be a boolean');
    }
    if (!Array.isArray(record?.reason_codes)) {
      throw new Error('reason_codes must be an array');
    }
    if (!Array.isArray(record?.signals)) {
      throw new Error('signals must be an array');
    }

    const classifiedAt = record.classified_at || nowIso();

    this.db.prepare(
      `INSERT INTO seller_classifications (
        listing_id, run_id, classification, confidence, private_confidence, conflict,
        reason_codes_json, signals_json, classified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, run_id) DO UPDATE SET
        classification=excluded.classification,
        confidence=excluded.confidence,
        private_confidence=excluded.private_confidence,
        conflict=excluded.conflict,
        reason_codes_json=excluded.reason_codes_json,
        signals_json=excluded.signals_json,
        classified_at=excluded.classified_at`
    ).run(
      listingId,
      runId,
      record.classification,
      confidence,
      privateConfidence,
      record.conflict ? 1 : 0,
      JSON.stringify(record.reason_codes),
      JSON.stringify(record.signals),
      classifiedAt
    );

    return this.getLatestSellerClassification(listingId, { runId });
  }

  /** All saved extraction rows for a listing (any extractor), e.g. condition
   * flags/hard-exclusions from src/extract/condition.js via 'intelligent'. */
  getExtractions(listingId, { extractor } = {}) {
    requiredText(listingId, 'listing_id');
    return extractor
      ? this.db.prepare(
        `SELECT extractor, key, value, confidence FROM extractions WHERE listing_id = ? AND extractor = ?`
      ).all(listingId, extractor)
      : this.db.prepare(
        `SELECT extractor, key, value, confidence FROM extractions WHERE listing_id = ?`
      ).all(listingId);
  }

  getLatestSellerClassification(listingId, { runId } = {}) {
    requiredText(listingId, 'listing_id');
    const row = runId
      ? this.db.prepare(
        `SELECT * FROM seller_classifications
         WHERE listing_id = ? AND run_id = ?
         ORDER BY classified_at DESC, id DESC LIMIT 1`
      ).get(listingId, requiredText(runId, 'run_id'))
      : this.db.prepare(
        `SELECT * FROM seller_classifications
         WHERE listing_id = ?
         ORDER BY classified_at DESC, id DESC LIMIT 1`
      ).get(listingId);
    return mapSellerClassificationRow(row);
  }


  saveValuation(valuation) {
    const listingId = requiredText(valuation?.listing_id, 'listing_id');
    const runId = requiredText(valuation?.run_id, 'run_id');
    const method = requiredText(valuation?.method, 'method');
    const estimatedValueCents = nonNegativeInteger(
      valuation?.estimated_value_cents,
      'estimated_value_cents'
    );
    const sampleSize = nonNegativeInteger(valuation?.sample_size ?? 0, 'sample_size');
    const privateSampleSize = nonNegativeInteger(
      valuation?.private_sample_size ?? 0,
      'private_sample_size'
    );
    const dealerSampleSize = nonNegativeInteger(
      valuation?.dealer_sample_size ?? 0,
      'dealer_sample_size'
    );
    const confidence = optionalRatio(valuation?.confidence, 'confidence');
    const createdAt = valuation?.created_at || nowIso();

    this.db.prepare(
      `INSERT INTO listing_valuations (
        listing_id, run_id, method, estimated_value_cents, currency, sample_size,
        private_sample_size, dealer_sample_size, confidence, evidence_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, run_id, method) DO UPDATE SET
        estimated_value_cents=excluded.estimated_value_cents,
        currency=excluded.currency,
        sample_size=excluded.sample_size,
        private_sample_size=excluded.private_sample_size,
        dealer_sample_size=excluded.dealer_sample_size,
        confidence=excluded.confidence,
        evidence_json=excluded.evidence_json,
        created_at=excluded.created_at`
    ).run(
      listingId,
      runId,
      method,
      estimatedValueCents,
      valuation.currency || 'CAD',
      sampleSize,
      privateSampleSize,
      dealerSampleSize,
      confidence,
      jsonOrNull(valuation.evidence),
      createdAt
    );
    return this.listValuations(listingId, { runId }).find((row) => row.method === method);
  }

  listValuations(listingId, { runId } = {}) {
    requiredText(listingId, 'listing_id');
    const rows = runId
      ? this.db.prepare(
        `SELECT * FROM listing_valuations
         WHERE listing_id = ? AND run_id = ? ORDER BY created_at DESC, id DESC`
      ).all(listingId, requiredText(runId, 'run_id'))
      : this.db.prepare(
        `SELECT * FROM listing_valuations WHERE listing_id = ? ORDER BY created_at DESC, id DESC`
      ).all(listingId);
    return rows.map(mapValuationRow);
  }

  saveUrlCheck(check) {
    const listingId = requiredText(check?.listing_id, 'listing_id');
    const runId = requiredText(check?.run_id, 'run_id');
    const url = requiredText(check?.url, 'url');
    const checkedAt = check?.checked_at || nowIso();
    const httpStatus = check?.http_status == null
      ? null
      : nonNegativeInteger(check.http_status, 'http_status');

    this.db.prepare(
      `INSERT INTO url_checks (
        listing_id, run_id, url, ok, http_status, final_url, soft_404, reason, checked_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, run_id) DO UPDATE SET
        url=excluded.url,
        ok=excluded.ok,
        http_status=excluded.http_status,
        final_url=excluded.final_url,
        soft_404=excluded.soft_404,
        reason=excluded.reason,
        checked_at=excluded.checked_at`
    ).run(
      listingId,
      runId,
      url,
      check.ok ? 1 : 0,
      httpStatus,
      check.final_url || null,
      check.soft_404 ? 1 : 0,
      check.reason || null,
      checkedAt
    );
    return this.getLatestUrlCheck(listingId, { runId });
  }

  getLatestUrlCheck(listingId, { runId } = {}) {
    requiredText(listingId, 'listing_id');
    const row = runId
      ? this.db.prepare(
        `SELECT * FROM url_checks WHERE listing_id = ? AND run_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1`
      ).get(listingId, requiredText(runId, 'run_id'))
      : this.db.prepare(
        `SELECT * FROM url_checks WHERE listing_id = ? ORDER BY checked_at DESC, id DESC LIMIT 1`
      ).get(listingId);
    return row ? mapUrlCheckRow(row) : null;
  }

  saveDealScore(dealScore) {
    const listingId = requiredText(dealScore?.listing_id, 'listing_id');
    const runId = requiredText(dealScore?.run_id, 'run_id');
    const score = boundedNumber(dealScore?.score, 'score', 0, 100);
    const sellerConfidence = optionalRatio(dealScore?.seller_confidence, 'seller_confidence');
    const createdAt = dealScore?.created_at || nowIso();

    this.db.prepare(
      `INSERT INTO deal_scores (
        listing_id, run_id, score, asking_price_cents, estimated_market_cents,
        repair_cost_cents, market_after_repairs_cents, residual_margin_cents,
        residual_margin_percent, required_discount_cents, is_deal, seller_confidence,
        risk_flags_json, components_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, run_id) DO UPDATE SET
        score=excluded.score,
        asking_price_cents=excluded.asking_price_cents,
        estimated_market_cents=excluded.estimated_market_cents,
        repair_cost_cents=excluded.repair_cost_cents,
        market_after_repairs_cents=excluded.market_after_repairs_cents,
        residual_margin_cents=excluded.residual_margin_cents,
        residual_margin_percent=excluded.residual_margin_percent,
        required_discount_cents=excluded.required_discount_cents,
        is_deal=excluded.is_deal,
        seller_confidence=excluded.seller_confidence,
        risk_flags_json=excluded.risk_flags_json,
        components_json=excluded.components_json,
        created_at=excluded.created_at`
    ).run(
      listingId,
      runId,
      score,
      optionalNonNegativeInteger(dealScore.asking_price_cents, 'asking_price_cents'),
      optionalNonNegativeInteger(dealScore.estimated_market_cents, 'estimated_market_cents'),
      nonNegativeInteger(dealScore.repair_cost_cents ?? 0, 'repair_cost_cents'),
      optionalNonNegativeInteger(dealScore.market_after_repairs_cents, 'market_after_repairs_cents'),
      optionalFiniteNumber(dealScore.residual_margin_cents, 'residual_margin_cents'),
      optionalFiniteNumber(dealScore.residual_margin_percent, 'residual_margin_percent'),
      optionalNonNegativeInteger(dealScore.required_discount_cents, 'required_discount_cents'),
      dealScore.is_deal ? 1 : 0,
      sellerConfidence,
      jsonOrNull(dealScore.risk_flags),
      jsonOrNull(dealScore.components),
      createdAt
    );
    return this.getDealScore(listingId, { runId });
  }

  getDealScore(listingId, { runId } = {}) {
    requiredText(listingId, 'listing_id');
    const row = runId
      ? this.db.prepare(
        `SELECT * FROM deal_scores WHERE listing_id = ? AND run_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`
      ).get(listingId, requiredText(runId, 'run_id'))
      : this.db.prepare(
        `SELECT * FROM deal_scores WHERE listing_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`
      ).get(listingId);
    return row ? mapDealScoreRow(row) : null;
  }

  saveSearchObservation(observation) {
    const runId = requiredText(observation?.run_id, 'run_id');
    const taskKey = requiredText(observation?.task_key, 'task_key');
    const source = requiredText(observation?.source, 'source');
    const pageUrl = requiredText(observation?.page_url, 'page_url');
    const observationKey = requiredText(observation?.observation_key, 'observation_key');
    const observedAt = observation?.observed_at || nowIso();
    const rawJson = JSON.stringify(observation.raw_json ?? {});
    const normalizedJson = JSON.stringify(observation.normalized_json ?? {});
    this.db.prepare(
      `INSERT INTO search_observations (
        run_id, task_key, source, page_url, position, external_id, listing_id, listing_url,
        year, km, price_cents, is_dealer, raw_json, normalized_json, observation_key,
        detail_status, detail_error, observed_at, detail_started_at, detail_finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(observation_key) DO UPDATE SET
        listing_id=COALESCE(excluded.listing_id, search_observations.listing_id),
        listing_url=COALESCE(excluded.listing_url, search_observations.listing_url),
        year=COALESCE(excluded.year, search_observations.year),
        km=COALESCE(excluded.km, search_observations.km),
        price_cents=COALESCE(excluded.price_cents, search_observations.price_cents),
        is_dealer=COALESCE(excluded.is_dealer, search_observations.is_dealer),
        raw_json=excluded.raw_json,
        normalized_json=excluded.normalized_json,
        detail_status=excluded.detail_status,
        detail_error=excluded.detail_error,
        detail_started_at=COALESCE(excluded.detail_started_at, search_observations.detail_started_at),
        detail_finished_at=COALESCE(excluded.detail_finished_at, search_observations.detail_finished_at)`
    ).run(
      runId,
      taskKey,
      source,
      pageUrl,
      observation.position ?? 0,
      observation.external_id || null,
      observation.listing_id || null,
      observation.listing_url || null,
      observation.year ?? null,
      observation.km ?? null,
      observation.price_cents ?? null,
      observation.is_dealer == null ? null : observation.is_dealer ? 1 : 0,
      rawJson,
      normalizedJson,
      observationKey,
      observation.detail_status || 'pending',
      observation.detail_error || null,
      observedAt,
      observation.detail_started_at || null,
      observation.detail_finished_at || null
    );
    return Number(this.db.prepare('SELECT id FROM search_observations WHERE observation_key = ?').get(observationKey).id);
  }

  markSearchObservationDetail(observationKey, detail) {
    const key = requiredText(observationKey, 'observation_key');
    this.db.prepare(
      `UPDATE search_observations SET
        listing_id=COALESCE(?, listing_id),
        detail_status=?, detail_error=?, detail_started_at=COALESCE(?, detail_started_at),
        detail_finished_at=COALESCE(?, detail_finished_at)
       WHERE observation_key=?`
    ).run(
      detail.listing_id || null,
      detail.status || 'pending',
      detail.error || null,
      detail.started_at || null,
      detail.finished_at || null,
      key
    );
  }

  saveListingSnapshot(snapshot) {
    const listingId = requiredText(snapshot?.listing_id, 'listing_id');
    const runId = requiredText(snapshot?.run_id, 'run_id');
    const source = requiredText(snapshot?.source, 'source');
    const capturedAt = snapshot?.captured_at || nowIso();
    this.db.prepare(
      `INSERT INTO listing_snapshots (
        listing_id, run_id, observation_id, source, status, detail_error,
        normalized_json, raw_detail_json, captured_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(listing_id, run_id) DO UPDATE SET
        observation_id=excluded.observation_id,
        source=excluded.source,
        status=excluded.status,
        detail_error=excluded.detail_error,
        normalized_json=excluded.normalized_json,
        raw_detail_json=excluded.raw_detail_json,
        captured_at=excluded.captured_at`
    ).run(
      listingId,
      runId,
      snapshot.observation_id || null,
      source,
      snapshot.status || 'ok',
      snapshot.detail_error || null,
      snapshot.normalized_json == null ? null : JSON.stringify(snapshot.normalized_json),
      snapshot.raw_detail_json == null ? null : JSON.stringify(snapshot.raw_detail_json),
      capturedAt
    );
  }

  saveScrapeTask(task) {
    const runId = requiredText(task?.run_id, 'run_id');
    const taskKey = requiredText(task?.task_key, 'task_key');
    this.db.prepare(
      `INSERT INTO scrape_tasks (run_id, task_key, state, detail_json, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id, task_key) DO UPDATE SET
         state=excluded.state, detail_json=excluded.detail_json, updated_at=excluded.updated_at`
    ).run(
      runId,
      taskKey,
      task.state || 'pending',
      JSON.stringify(task.detail || {}),
      task.updated_at || nowIso()
    );
  }

  createRun(run) {
    this.db
      .prepare(
        `INSERT INTO scrape_runs (id, started_at, finished_at, status, location, stats_json, error_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.started_at,
        run.finished_at || null,
        run.status || 'running',
        run.location || null,
        run.stats_json ? JSON.stringify(run.stats_json) : null,
        run.error_json ? JSON.stringify(run.error_json) : null
      );
  }

  finishRun(id, { status, stats, errors }) {
    this.db
      .prepare(
        `UPDATE scrape_runs SET finished_at=?, status=?, stats_json=?, error_json=? WHERE id=?`
      )
      .run(nowIso(), status, JSON.stringify(stats || {}), JSON.stringify(errors || []), id);
  }
}

export function rewriteImageRule(url, rule) {
  try {
    const u = new URL(url);
    if (rule == null) {
      u.searchParams.delete('rule');
    } else {
      u.searchParams.set('rule', rule);
    }
    return u.toString();
  } catch {
    return url;
  }
}

export function isAllowedImageHost(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:') return false;
    const h = u.hostname;
    return (
      h === 'media.kijiji.ca' ||
      h.endsWith('.kijiji.ca') ||
      h === 'prod.pictures.autoscout24.net' ||
      h.endsWith('.autoscout24.net') ||
      h.endsWith('.autotrader.ca') ||
      h.endsWith('fbcdn.net') ||
      h.endsWith('facebook.com')
    );
  } catch {
    return false;
  }
}

function mapListingRow(row) {
  return {
    id: row.id,
    marketplace: row.marketplace || 'kijiji',
    url: row.url,
    title: row.title,
    description_html: row.description_html,
    description_text: row.description_text,
    price_cents: row.price_cents,
    price: row.price_cents != null ? row.price_cents / 100 : null,
    currency: row.currency,
    price_rating: row.price_rating,
    year: row.year,
    km: row.km,
    condition: row.condition,
    make: row.make,
    model: row.model,
    trim: row.trim,
    vin: row.vin,
    body_type: row.body_type,
    color: row.color,
    transmission: row.transmission,
    drivetrain: row.drivetrain,
    fuel_type: row.fuel_type,
    doors: row.doors,
    seats: row.seats,
    for_sale_by: row.for_sale_by,
    location_name: row.location_name,
    address: row.address,
    latitude: row.latitude,
    longitude: row.longitude,
    posted_at: row.posted_at,
    sorting_at: row.sorting_at,
    end_at: row.end_at,
    status: row.status,
    ad_source: row.ad_source,
    is_top_ad: !!row.is_top_ad,
    is_price_drop: !!row.is_price_drop,
    is_dealer: !!row.is_dealer,
    youtube_video_id: row.youtube_video_id,
    carfax_url: row.carfax_url,
    first_image_url: row.first_image_url,
    image_count: row.image_count,
    seller_id: row.seller_id,
    dedupe_key: row.dedupe_key,
    tier: row.tier,
    filter_reasons: safeJson(row.filter_reasons),
    search_make: row.search_make,
    search_model: row.search_model,
    enriched_at: row.enriched_at,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    updated_at: row.updated_at,
  };
}

function mapValuationRow(row) {
  return {
    ...row,
    evidence: safeJson(row.evidence_json),
  };
}

function mapUrlCheckRow(row) {
  return {
    ...row,
    ok: !!row.ok,
    soft_404: !!row.soft_404,
  };
}

function mapDealScoreRow(row) {
  return {
    ...row,
    is_deal: !!row.is_deal,
    risk_flags: safeJson(row.risk_flags_json),
    components: safeJson(row.components_json),
  };
}

function mapSellerClassificationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    listing_id: row.listing_id,
    run_id: row.run_id,
    classification: row.classification,
    confidence: row.confidence,
    private_confidence: row.private_confidence,
    conflict: !!row.conflict,
    reason_codes: safeJson(row.reason_codes_json),
    signals: safeJson(row.signals_json),
    classified_at: row.classified_at,
  };
}

function requiredText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function nonNegativeInteger(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function optionalNonNegativeInteger(value, name) {
  return value == null ? null : nonNegativeInteger(value, name);
}

function boundedNumber(value, name, min, max) {
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function optionalRatio(value, name) {
  return value == null ? null : boundedNumber(value, name, 0, 1);
}

function optionalFiniteNumber(value, name) {
  if (value == null) return null;
  if (!Number.isFinite(value)) throw new Error(`${name} must be finite`);
  return value;
}

function jsonOrNull(value) {
  return value == null ? null : JSON.stringify(value);
}

function safeJson(s) {
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

export { stripHtml };
