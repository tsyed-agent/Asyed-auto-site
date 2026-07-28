// kijiji-market-dashboard — live market analytics served straight from the D1 store.
//   GET /            self-contained HTML dashboard (no external assets)
//   GET /api/market  live listing rows + reference curves, JSON
// The stats (hedonic fit, residuals, deal ranking) run client-side so filter
// changes recompute instantly against the same live slice.
//
// Payload shape (additive — the client feature-detects `capped`):
//   { fetched_at, d1, at_curves,
//     listings: [ {id,mp,t,u,p,y,km,tr,d,fsb,tier,mk,mdl,loc,drop,fs,pa,vin,imgs,fl,
//                  sc,scConf,cond:[{k,c}],hardEx,hardExConf}, ... ],
//     capped: false }                          // <= CAP rows: full data, unchanged legacy path
//   OR, when the live row count exceeds CAP:
//   { ..., listings: [ up to CAP rows, same shape, ranked by a stratified
//                       SQL proxy — see rankedListingsQ below ],
//     capped: true, cap: CAP, total_matching: N,
//     bins: [ {mdl,y,kmb,d,n,p25,p50,p75}, ... ] }  // full-market aggregates,
//     the client uses `bins` to extend the density layer and the dealer
//     ribbon beyond what fits in `listings`.
//   GET /api/runs?limit=50 returns durable scrape-run history and metrics.
import html from './index.html';
import atCurves from './at-curves.json';

// Feature-flag keys (existing text-mined booleans used by the coefficient plot / deal chips).
const FEATURE_KEYS = ['no_accidents', 'one_owner', 'leather', 'certified', 'winter_tires', 'sunroof', 'heated_seats', 'backup_camera', 'navigation', 'apple_carplay', 'android_auto', 'awd'];
// Condition flags (src/extract/condition.js) — informational only, never exclude a listing.
const CONDITION_KEYS = ['salvage_title', 'rebuilt_title', 'branded_title', 'write_off', 'as_is', 'flood_damage', 'accident_damaged', 'frame_damage', 'needs_work', 'project_car', 'no_safety', 'lemon', 'irreparable',
  // Disclosed mechanical faults (src/extract/condition.js). These are the flags that
  // explain why a car is cheap, so the client folds them into the hedonic fit rather
  // than only badging them — see CONDITION_PRICE_KEYS in index.html.
  'engine_knock', 'check_engine_light', 'transmission_issue', 'head_gasket', 'overheating', 'oil_leak', 'rust_damage', 'electrical_issue', 'ac_not_working', 'mechanical_issue'];
const ALL_FLAG_KEYS = [...FEATURE_KEYS, ...CONDITION_KEYS];

// Safety valve only. The dashboard ships the WHOLE live market — every matching row —
// because a capped sample silently hides deals, which is the one thing this page exists
// to surface. The stratified-sample path below stays wired up as a guard against a
// future market size that genuinely can't be serialized, but at present-day volume
// (~19k rows, ~2 MB gzipped) it never fires.
const ROW_CAP = 250000;
const RUN_HISTORY_LIMIT = 100;
// KMB bucket edges mirrored from index.html's KMB (0,60k,120k,180k,240k,300k,500k) — CAST(km/60000) collapses
// 300k-500k into one open-ended top bucket (bi=5) same as the client's last band.
const KM_BUCKET_SQL = 'MIN(CAST(km / 60000 AS INTEGER), 5)';

const LISTING_COLS = `id, marketplace, title, url, price_cents, year, km, trim,
           is_dealer, for_sale_by, tier, search_make, search_model, model_source,
           location_name, is_price_drop, posted_at,
           substr(first_seen_at, 1, 10) AS first_seen, first_seen_at,
           last_seen_at, vin, image_count`;
// km floor is 1 (not 1000): implausibly low readings are usually decimal-shift
// typos ("200" for 200,000) — the client re-derives the plausible reading
// (mirror of src/core/util.js correctOdometer) instead of dropping the row.
// delisted_at is set by scripts/liveness-sweep.mjs after repeated confirmations that
// the listing's page is gone. A sold car is not market data — leaving it in inflates
// the comparable set with prices nobody can act on, and recommending one wastes the
// only thing this dashboard is for.
const LISTING_WHERE = `WHERE price_cents > 200000 AND price_cents < 10000000
      AND km BETWEEN 1 AND 500000
      AND year BETWEEN 2005 AND 2026
      AND delisted_at IS NULL`;
// Used only for the stratified ranking candidate pool (not the uncapped path, not the bins
// aggregate — both of those should still reflect hard_excluded rows for market-mass accuracy).
// hard_excluded status lives in `extractions`, resolved separately from this table, so without
// this exclusion a handful of near-worthless parts-only/not-running listings can occupy the
// cheapest-in-stratum ranking slots and crowd out genuine deep-discount or dealer-clearance
// signal out of the capped sample entirely.
const LISTING_WHERE_RANKABLE = `${LISTING_WHERE}
      AND NOT EXISTS (
        SELECT 1 FROM extractions e
        WHERE e.listing_id = listings.id AND e.extractor = 'intelligent' AND e.key = 'hard_excluded'
      )`;

function parseRunStats(raw) {
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function shapeRun(row) {
  const stats = parseRunStats(row.stats_json);
  const errors = parseRunStats(row.error_json);
  const started = row.started_at ? new Date(row.started_at).getTime() : NaN;
  const finished = row.finished_at ? new Date(row.finished_at).getTime() : NaN;
  const durationMs = Number.isFinite(Number(stats.durationMs))
    ? Number(stats.durationMs)
    : Number.isFinite(started) && Number.isFinite(finished)
      ? Math.max(0, finished - started)
      : null;
  return {
    id: row.id,
    started_at: row.started_at,
    finished_at: row.finished_at,
    status: row.status || 'unknown',
    location: row.location || null,
    duration_ms: durationMs,
    tasks_total: Number(stats.tasksTotal || 0),
    tasks_done: Number(stats.tasksDone || 0),
    tasks_skipped: Number(stats.tasksSkipped || 0),
    tasks_failed: Number(stats.tasksFailed || 0),
    search_requests: Number(stats.searchRequests || 0),
    records_seen: Number(stats.searchResultsSeen || 0),
    unique_candidates: Number(stats.uniqueCandidates ?? stats.candidates ?? 0),
    duplicates_found: Number(stats.duplicatesFound || 0),
    known_records: Number(stats.knownCandidates || 0),
    new_candidates: Number(stats.newCandidates || 0),
    new_records: Number(stats.newListings || 0),
    detail_requests: Number(stats.detailRequests || 0),
    details_enriched: Number(stats.enriched || 0),
    details_skipped: Number(stats.detailsSkippedUnchanged || 0),
    details_pending: Number(stats.detailsPending || 0),
    alerts: Number(stats.savedAlert || 0),
    reviews: Number(stats.savedReview || 0),
    excluded: Number(stats.excluded || 0),
    errors: Array.isArray(errors) ? errors.length : 0,
    error_samples: Array.isArray(errors) ? errors.slice(0, 3) : [],
    by_source: stats.bySource || {},
  };
}

async function runHistoryPayload(env, request) {
  const url = new URL(request.url);
  const requested = Number(url.searchParams.get('limit') || 50);
  const limit = Math.max(1, Math.min(RUN_HISTORY_LIMIT, Number.isFinite(requested) ? Math.floor(requested) : 50));
  const rows = await env.DB.prepare(
    `SELECT id, started_at, finished_at, status, location, stats_json, error_json
       FROM scrape_runs ORDER BY started_at DESC LIMIT ?`
  ).bind(limit).all();
  return { fetched_at: new Date().toISOString(), runs: rows.results.map(shapeRun) };
}

function shapeListingRow(r, flagMap, sellerMap, hardMap) {
  const flags = flagMap.get(r.id) || [];
  const cond = flags.filter((f) => CONDITION_KEYS.includes(f.key)).map((f) => ({ k: f.key, c: f.confidence }));
  const fl = flags.filter((f) => FEATURE_KEYS.includes(f.key)).map((f) => f.key);
  const sc = sellerMap.get(r.id);
  const hard = hardMap.get(r.id);
  return {
    id: r.id,
    mp: r.marketplace,
    t: r.title,
    u: r.url,
    p: Math.round(r.price_cents / 100),
    y: r.year,
    km: r.km,
    tr: r.trim,
    d: r.is_dealer ? 1 : 0,
    fsb: r.for_sale_by,
    tier: r.tier,
    mk: r.search_make,
    mdl: r.search_model,
    // 'search' means the model was inferred from the query that found this listing,
    // not read from the listing itself — the client refuses to price those.
    msrc: r.model_source || 'listing',
    loc: r.location_name,
    drop: r.is_price_drop ? 1 : 0,
    fs: r.first_seen,
    // The marketplace's OWN posting date, or null — deliberately NOT falling back
    // to first_seen_at. The fallback made every row look dated and left the client
    // unable to tell a real posting date from the day we happened to crawl it, so
    // the posting-activity chart silently counted ~641 undated AutoTrader stubs on
    // their scrape date and reported zero missing. Consumers that only need an age
    // (listingAgeDays) still fall back to `fs` themselves.
    pa: r.posted_at || null,
    vin: r.vin ? 1 : 0,
    imgs: r.image_count || 0,
    fl,
    sc: sc ? sc.classification : null,
    scConf: sc ? sc.confidence : null,
    cond,
    hardEx: hard ? hard.key : null,
    hardExConf: hard ? hard.confidence : null,
  };
}

async function marketPayload(env) {
  const countQ = env.DB.prepare(`SELECT COUNT(*) AS n FROM listings ${LISTING_WHERE}`);
  const freshQ = env.DB.prepare(`
    SELECT MAX(COALESCE(last_seen_at, updated_at, first_seen_at)) AS last_seen,
           MAX(updated_at) AS last_activity,
           (SELECT COUNT(*) FROM listings) AS total_rows,
           (SELECT COUNT(*) FROM scrape_runs) AS runs,
           (SELECT MAX(started_at) FROM scrape_runs) AS last_run_started_at,
           (SELECT MAX(finished_at) FROM scrape_runs) AS last_run_finished_at
    FROM listings
  `);
  const [countRes, freshRes] = await env.DB.batch([countQ, freshQ]);
  const matching = countRes.results[0].n;
  const capped = matching > ROW_CAP;

  // Row selection: unchanged full-scan below the cap; a stratified SQL proxy above it.
  // Partitioned by exact year (not a wide multi-year bucket) so within-cell price variation
  // is genuinely about condition/pricing, not just "this cell also contains older/higher-km
  // cars that are cheaper on fundamentals" — a coarser bucket systematically under-selects
  // real discounts on newer/lower-km cars once the model has enough volume. is_dealer is
  // also in the partition key so dealer-clearance rows get their own reserved cheapest-in-
  // stratum slots instead of being crowded out by the (almost always cheaper) private rows
  // in the same model/year/km cell.
  const listingsQ = capped
    ? env.DB.prepare(`
        SELECT ${LISTING_COLS} FROM (
          SELECT ${LISTING_COLS},
            ROW_NUMBER() OVER (
              PARTITION BY search_model, year, ${KM_BUCKET_SQL}, is_dealer
              ORDER BY price_cents ASC
            ) AS strat_rank
          FROM listings ${LISTING_WHERE_RANKABLE}
        ) AS ranked_listings
        ORDER BY strat_rank ASC, price_cents ASC
        LIMIT ${ROW_CAP}
      `)
    : env.DB.prepare(`SELECT ${LISTING_COLS} FROM listings ${LISTING_WHERE}`);

  const flagsQ = env.DB.prepare(`
    SELECT listing_id, key, value, confidence FROM extractions
    WHERE extractor = 'intelligent' AND key IN (${ALL_FLAG_KEYS.map(() => '?').join(',')})
  `).bind(...ALL_FLAG_KEYS);
  const sellerQ = env.DB.prepare(`
    SELECT listing_id, value AS classification, confidence FROM extractions
    WHERE extractor = 'intelligent' AND key = 'seller_class'
  `);
  const hardQ = env.DB.prepare(`
    SELECT listing_id, value AS key, confidence FROM extractions
    WHERE extractor = 'intelligent' AND key = 'hard_excluded'
  `);

  const batch = [listingsQ, flagsQ, sellerQ, hardQ];
  // Aggregate bins (median via the classic ROW_NUMBER/COUNT nearest-rank trick — D1's
  // SQLite build supports window functions but not always FILTER, so we avoid it) —
  // only computed when the row cap actually bites, so the sub-8k path stays as cheap
  // as it always was.
  if (capped) {
    batch.push(env.DB.prepare(`
      WITH ranked AS (
        SELECT search_model AS mdl, year AS y, ${KM_BUCKET_SQL} AS kmb, is_dealer AS d, price_cents,
          ROW_NUMBER() OVER (PARTITION BY search_model, year, ${KM_BUCKET_SQL}, is_dealer ORDER BY price_cents) AS rn,
          COUNT(*) OVER (PARTITION BY search_model, year, ${KM_BUCKET_SQL}, is_dealer) AS cnt
        FROM listings ${LISTING_WHERE}
      )
      SELECT mdl, y, kmb, d, cnt AS n,
        AVG(CASE WHEN rn IN ((cnt + 1) / 2, (cnt + 2) / 2) THEN price_cents END) / 100.0 AS p50,
        AVG(CASE WHEN rn = MAX(1, CAST(cnt * 0.25 AS INTEGER)) THEN price_cents END) / 100.0 AS p25,
        AVG(CASE WHEN rn = MAX(1, CAST(cnt * 0.75 AS INTEGER)) THEN price_cents END) / 100.0 AS p75
      FROM ranked
      GROUP BY mdl, y, kmb, d
    `));
  }

  const results = await env.DB.batch(batch);
  const [listings, flags, sellers, hards] = results;
  const binsRes = capped ? results[4] : null;

  const flagMap = new Map();
  for (const f of flags.results) {
    if (!flagMap.has(f.listing_id)) flagMap.set(f.listing_id, []);
    flagMap.get(f.listing_id).push({ key: f.key, value: f.value, confidence: f.confidence });
  }
  const sellerMap = new Map(sellers.results.map((s) => [s.listing_id, s]));
  const hardMap = new Map(hards.results.map((h) => [h.listing_id, h]));

  const rows = listings.results.map((r) => shapeListingRow(r, flagMap, sellerMap, hardMap));

  const payload = {
    fetched_at: new Date().toISOString(),
    d1: {
      last_seen: freshRes.results[0].last_seen,
      last_activity: freshRes.results[0].last_activity,
      last_run_started_at: freshRes.results[0].last_run_started_at,
      last_run_finished_at: freshRes.results[0].last_run_finished_at,
      total_rows: freshRes.results[0].total_rows,
      runs: freshRes.results[0].runs,
    },
    at_curves: atCurves,
    listings: rows,
    capped,
  };
  if (capped) {
    payload.cap = ROW_CAP;
    payload.total_matching = matching;
    payload.bins = binsRes.results.map((b) => ({ mdl: b.mdl, y: b.y, kmb: b.kmb, d: b.d, n: b.n, p25: b.p25, p50: b.p50, p75: b.p75 }));
  }
  return payload;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/market') {
      const cache = caches.default;
      const cacheKey = new Request(url.origin + '/api/market');
      let res = await cache.match(cacheKey);
      if (!res) {
        const payload = await marketPayload(env);
        res = new Response(JSON.stringify(payload), {
          headers: {
            'content-type': 'application/json; charset=utf-8',
            // 30 min, not 5: the underlying D1 data only changes ~6x/day (scan segments),
            // so a short TTL just forces frequent full-market rebuilds (D1 scan + shape +
            // stringify ~16MB JSON) for no freshness benefit — and that rebuild occasionally
            // exceeds the Worker's CPU budget, which Cloudflare surfaces to the client as a
            // bare 503 (seen in production: 30/634 requests over 7 days, all "exceededResources").
            'cache-control': 'public, max-age=1800',
            'access-control-allow-origin': '*',
          },
        });
        ctx.waitUntil(cache.put(cacheKey, res.clone()));
      }
      return res;
    }

    if (url.pathname === '/api/runs') {
      const payload = await runHistoryPayload(env, request);
      return new Response(JSON.stringify(payload), {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*',
        },
      });
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      return new Response(html, {
        headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' },
      });
    }

    return new Response('not found', { status: 404 });
  },
};
