import { DatabaseSync } from 'node:sqlite';
import { sleep, jitter, nowIso } from '../core/util.js';

/**
 * AutoTrader.ca private-seller price-estimate harvester.
 *
 * Two AutoScout24-stack APIs power this:
 *  - a taxonomy service that maps make/model names to numeric ids and lists the
 *    trim "styles" sold for a given model year (body, fuel, transmission, doors,
 *    msrp);
 *  - AutoTrader's private-seller estimation endpoint, which turns a style +
 *    mileage into a market range ({min, median, max} in dollars).
 *
 * We walk every (model x year x deduped-style-tuple x km-bucket) combination and
 * cache the result in `at_estimates`, skipping combinations that already have a
 * fresh row so a re-run only fills in gaps. Everything is resumable: the caller
 * can bound a single invocation with `maxRequests` and just run it again later.
 */

const TAXONOMY_BASE = 'https://localized-taxonomy.api.autoscout24.com';
const ESTIMATION_URL = 'https://www.autotrader.ca/private-seller-price-estimation/api/estimation';

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

// Verified live against autotrader.ca. Add makes here as coverage grows.
export const MAKE_IDS = {
  Honda: 31,
  Toyota: 70,
  Mazda: 46,
  Hyundai: 33,
  Nissan: 52,
  Ford: 29,
  Chevrolet: 19,
  Volkswagen: 74,
  Subaru: 67,
  Kia: 39,
};

const DEFAULTS = {
  models: null,
  yearFrom: 2006,
  yearTo: 2025,
  kmStep: 25000,
  kmMax: 300000,
  maxRequests: 2500,
  freshDays: 90,
  delayMs: 400,
  jitterMs: 100,
  postalCode: 'M4B1B3',
};

/** [step, step*2, ..., max] — the mileage buckets we price each style at. */
export function kmGrid(step = 25000, max = 300000) {
  const out = [];
  for (let km = step; km <= max; km += step) out.push(km);
  return out;
}

/**
 * Collapse a model year's raw taxonomy "styles" into the unique
 * (body, fuel, transmission, doors, msrp) tuples worth pricing separately.
 * Equipment-only variations of the same tuple collapse into one entry; their
 * trim labels and styleIds are kept (sorted) for traceability.
 */
export function dedupeStyles(styles) {
  const groups = new Map();
  for (const s of styles || []) {
    const bodyId = s?.bodyType?.id ?? null;
    const fuelId = s?.fuelCategory?.id ?? null;
    const transmissionId = s?.transmission?.id ?? null;
    // These four identify what the estimation endpoint actually prices; a style
    // missing any of them can't be requested, so skip it rather than write a
    // row that would violate the table's NOT NULL columns.
    if (bodyId == null || fuelId == null || transmissionId == null) continue;
    const doors = Number.isFinite(s?.doors) ? s.doors : 0;
    const msrp = Number.isFinite(s?.msrp) ? Math.round(s.msrp) : 0;

    const key = [bodyId, fuelId, transmissionId, doors, msrp].join('|');
    let group = groups.get(key);
    if (!group) {
      group = {
        body_id: bodyId,
        body: s?.bodyType?.name ?? null,
        fuel_id: fuelId,
        transmission_id: transmissionId,
        doors,
        msrp,
        trims: new Set(),
        style_ids: new Set(),
      };
      groups.set(key, group);
    }

    const trimLabel = s?.chromeTrimName || s?.trim?.name || s?.nameExtended || null;
    if (trimLabel) group.trims.add(trimLabel);
    const styleId = s?.styleId ?? s?.id;
    if (styleId != null) group.style_ids.add(styleId);
  }

  return [...groups.values()].map((g) => ({
    body_id: g.body_id,
    body: g.body,
    fuel_id: g.fuel_id,
    transmission_id: g.transmission_id,
    doors: g.doors,
    msrp: g.msrp,
    trims: [...g.trims].sort(),
    style_ids: [...g.style_ids].sort((a, b) => Number(a) - Number(b)),
  }));
}

// -- taxonomy model-id resolution -------------------------------------------

function normalizeName(s) {
  return String(s || '').toLowerCase().replace(/[\s-]+/g, '');
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every spelling worth trying against the taxonomy's model name list, in
 * priority order: an explicit `at_model` taxonomy override first, then the
 * config model name, aliases, and query-derived variants. */
function candidateNames(modelConfig) {
  const raw = new Set();
  const push = (s) => {
    if (s) raw.add(String(s).trim());
  };
  push(modelConfig.at_model);
  push(modelConfig.model);
  for (const alias of modelConfig.aliases || []) push(alias);
  push(modelConfig.query);

  // "Mazda 3" (query) with the make word stripped out becomes "3", matching the
  // taxonomy's bare model name even when the config's own `model` field doesn't.
  const makeRe = new RegExp(`\\b${escapeRegex(modelConfig.make)}\\b`, 'i');
  for (const name of [...raw]) {
    const stripped = name.replace(makeRe, '').trim();
    if (stripped) raw.add(stripped);
  }

  return [...raw];
}

/** Resolve a config model entry to its taxonomy {id, name, ...} record. The
 * FIRST candidate spelling that matches wins (candidate priority, not taxonomy
 * list order), so `at_model` can steer e.g. "Silverado" to "Silverado 1500"
 * when the taxonomy splits a nameplate into several entries. */
export function resolveModelId(taxonomyModels, modelConfig) {
  const byName = new Map();
  for (const tm of taxonomyModels || []) {
    const key = normalizeName(tm.name);
    if (!byName.has(key)) byName.set(key, tm);
  }
  for (const cand of candidateNames(modelConfig)) {
    const hit = byName.get(normalizeName(cand));
    if (hit) return hit;
  }
  return null;
}

// -- model selection / ordering ----------------------------------------------

/** Filter to `opts.models` (comma-separated, case-insensitive substring match
 * on model name or alias) and order by priority asc, then config order. */
export function selectModels(allModels, filter) {
  let list = [...(allModels || [])];
  if (filter) {
    const terms = String(filter)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    list = list.filter((m) => {
      const names = [m.model, ...(m.aliases || [])].map((s) => String(s).toLowerCase());
      return terms.some((t) => names.some((n) => n.includes(t)));
    });
  }
  return list
    .map((m, idx) => ({ m, idx }))
    .sort((a, b) => (a.m.priority ?? 99) - (b.m.priority ?? 99) || a.idx - b.idx)
    .map((x) => x.m);
}

// -- HTTP -----------------------------------------------------------------

class RequestBudget {
  constructor(max) {
    this.max = max;
    this.count = 0;
  }
  remaining() {
    return this.count < this.max;
  }
  use() {
    this.count += 1;
  }
}

function taxonomyHeaders() {
  return {
    'Client-Id': 'private-seller-unified-flow',
    'Accept-Language': 'en-CA',
    'User-Agent': BROWSER_UA,
    accept: 'application/json',
  };
}

function estimationHeaders() {
  return { 'User-Agent': BROWSER_UA, accept: 'application/json' };
}

/**
 * GET `url` and return parsed JSON. HTTP 400 is treated as a permanent,
 * non-retryable failure (bad request, e.g. an out-of-range year). 429 is a
 * rate limit: honour the Retry-After header when present, otherwise back off
 * hard (5s, 10s, 20s, 40s, 80s) — short waits never outlast a limit window.
 * Other 4xx/5xx and network errors retry with the usual quick backoff.
 */
async function fetchJson(fetchImpl, url, { headers, budget, attempts = 6 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    if (budget && !budget.remaining()) {
      const err = new Error('request budget exhausted');
      err.budgetExhausted = true;
      throw err;
    }
    budget?.use();

    let res;
    try {
      res = await fetchImpl(url, { headers });
    } catch (networkErr) {
      lastErr = networkErr;
      if (i < attempts - 1) {
        await sleep(jitter(300 * 2 ** i, 150));
        continue;
      }
      throw lastErr;
    }

    if (res.status === 400) {
      let body = null;
      try {
        body = await res.json();
      } catch {
        // no JSON body — leave null
      }
      const err = new Error('HTTP 400');
      err.status = 400;
      err.body = body;
      err.permanent = true;
      throw err;
    }

    if (res.ok) return res.json();

    lastErr = new Error(`HTTP ${res.status}`);
    lastErr.status = res.status;
    if (i < attempts - 1) {
      if (res.status === 429) {
        const retryAfter = Number(res.headers?.get?.('retry-after')) || 0;
        await sleep(Math.min(Math.max(retryAfter * 1000, 5000 * 2 ** i), 120000));
      } else {
        await sleep(jitter(300 * 2 ** i, 150));
      }
      continue;
    }
    throw lastErr;
  }
  throw lastErr;
}

function estimationUrl({ makeId, modelId, bodyId, fuelId, msrp, transmissionId, year, km, doors, postalCode }) {
  const params = new URLSearchParams();
  params.set('cultureIso', 'en-CA');
  params.set('makeId', String(makeId));
  params.set('modelId', String(modelId));
  params.set('bodyId', String(bodyId));
  params.set('fuelId', String(fuelId));
  params.set('powerKw', '0');
  if (msrp) params.set('msrp', String(msrp));
  params.set('transmissionId', String(transmissionId));
  params.set('year', String(year));
  params.set('mileage', String(km));
  params.set('doors', String(doors));
  params.set('postalCode', postalCode);
  return `${ESTIMATION_URL}?${params.toString()}`;
}

// -- repo helpers -----------------------------------------------------------

function isFresh(db, key, freshDays) {
  const row = db
    .prepare(
      `SELECT fetched_at FROM at_estimates
       WHERE model_id=? AND year=? AND body_id=? AND fuel_id=? AND transmission_id=? AND doors=? AND msrp=? AND km=?`
    )
    .get(key.model_id, key.year, key.body_id, key.fuel_id, key.transmission_id, key.doors, key.msrp, key.km);
  if (!row) return false;
  const ageMs = Date.now() - new Date(row.fetched_at).getTime();
  return Number.isFinite(ageMs) && ageMs < freshDays * 24 * 60 * 60 * 1000;
}

function upsertEstimate(db, row) {
  db.prepare(
    `INSERT INTO at_estimates (
      model_id, make, model, year, body_id, body, fuel_id, transmission_id, doors, msrp, trims, style_ids, km,
      price_min, price_median, price_max, postal_code, fetched_at
    ) VALUES (
      @model_id,@make,@model,@year,@body_id,@body,@fuel_id,@transmission_id,@doors,@msrp,@trims,@style_ids,@km,
      @price_min,@price_median,@price_max,@postal_code,@fetched_at
    )
    ON CONFLICT(model_id,year,body_id,fuel_id,transmission_id,doors,msrp,km) DO UPDATE SET
      price_min=excluded.price_min,
      price_median=excluded.price_median,
      price_max=excluded.price_max,
      trims=excluded.trims,
      style_ids=excluded.style_ids,
      postal_code=excluded.postal_code,
      fetched_at=excluded.fetched_at`
  ).run(row);
}

// -- standalone export --------------------------------------------------------

// The deliverable schema: one row per (model, year, TRIM, km) with make/model/
// year/trim as plain separate columns — the working table's `trims` JSON array
// (trims that share one AutoTrader price) is exploded here. Never synced to D1.
const EXPORT_DDL = `
CREATE TABLE IF NOT EXISTS at_estimates (
  make TEXT NOT NULL,
  model TEXT NOT NULL,
  year INTEGER NOT NULL,
  trim TEXT NOT NULL DEFAULT '',
  body TEXT,
  fuel TEXT,
  transmission TEXT,
  doors INTEGER NOT NULL,
  msrp INTEGER NOT NULL DEFAULT 0,
  km INTEGER NOT NULL,
  price_min INTEGER,
  price_median INTEGER,
  price_max INTEGER,
  model_id INTEGER NOT NULL,
  body_id INTEGER NOT NULL,
  fuel_id TEXT NOT NULL,
  transmission_id TEXT NOT NULL,
  style_ids TEXT,
  postal_code TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (model_id, year, trim, body_id, fuel_id, transmission_id, doors, msrp, km)
);
CREATE INDEX IF NOT EXISTS idx_at_estimates_lookup ON at_estimates(make, model, year, trim, km);
`;

const FUEL_NAMES = { B: 'Gasoline', D: 'Diesel', E: 'Electric', L: 'Hybrid', Y: 'Hybrid' };
const TRANSMISSION_NAMES = { A: 'Automatic', M: 'Manual' };

/**
 * Export the working at_estimates table into a standalone SQLite file, one row
 * per trim (the working table groups trims that share a price into a JSON
 * array; this explodes them). Idempotent: upserts by primary key, so the
 * export can be refreshed after each harvest.
 */
export function exportEstimates(mainDbPath, outPath) {
  const src = new DatabaseSync(mainDbPath, { readOnly: true });
  const out = new DatabaseSync(outPath);
  try {
    out.exec(EXPORT_DDL);
    const insert = out.prepare(
      `INSERT INTO at_estimates (
        make, model, year, trim, body, fuel, transmission, doors, msrp, km,
        price_min, price_median, price_max,
        model_id, body_id, fuel_id, transmission_id, style_ids, postal_code, fetched_at
      ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(model_id, year, trim, body_id, fuel_id, transmission_id, doors, msrp, km) DO UPDATE SET
        price_min=excluded.price_min,
        price_median=excluded.price_median,
        price_max=excluded.price_max,
        style_ids=excluded.style_ids,
        postal_code=excluded.postal_code,
        fetched_at=excluded.fetched_at`
    );

    let rows = 0;
    out.exec('BEGIN');
    try {
      for (const r of src.prepare('SELECT * FROM at_estimates').all()) {
        let trims = [];
        try {
          trims = JSON.parse(r.trims || '[]');
        } catch {
          // unparseable trims — fall through to the anonymous-trim row
        }
        if (!trims.length) trims = [''];
        for (const trim of trims) {
          insert.run(
            r.make, r.model, r.year, trim,
            r.body, FUEL_NAMES[r.fuel_id] ?? r.fuel_id, TRANSMISSION_NAMES[r.transmission_id] ?? r.transmission_id,
            r.doors, r.msrp, r.km,
            r.price_min, r.price_median, r.price_max,
            r.model_id, r.body_id, r.fuel_id, r.transmission_id, r.style_ids, r.postal_code, r.fetched_at
          );
          rows += 1;
        }
      }
      out.exec('COMMIT');
    } catch (err) {
      out.exec('ROLLBACK');
      throw err;
    }

    const total = out.prepare('SELECT COUNT(*) n FROM at_estimates').get().n;
    const trims = out.prepare(`SELECT COUNT(DISTINCT make || model || trim) n FROM at_estimates WHERE trim != ''`).get().n;
    const models = out.prepare('SELECT COUNT(DISTINCT make || model) n FROM at_estimates').get().n;
    return { exported: true, outPath, rowsWritten: rows, totalRows: total, models, distinctTrims: trims };
  } finally {
    src.close();
    out.close();
  }
}

/**
 * Merge multiple standalone export files (e.g. swarm shard artifacts) into one.
 * All inputs must be in the export schema; rows upsert by primary key, with the
 * freshest fetched_at winning when shards overlap.
 */
export function mergeEstimates(inputPaths, outPath) {
  const out = new DatabaseSync(outPath);
  try {
    out.exec(EXPORT_DDL);
    let filesMerged = 0;
    for (const p of inputPaths) {
      out.exec(`ATTACH DATABASE '${String(p).replace(/'/g, "''")}' AS shard`);
      out.exec('BEGIN');
      out.exec(
        `INSERT INTO main.at_estimates SELECT * FROM shard.at_estimates WHERE true
         ON CONFLICT(model_id, year, trim, body_id, fuel_id, transmission_id, doors, msrp, km) DO UPDATE SET
           price_min=excluded.price_min,
           price_median=excluded.price_median,
           price_max=excluded.price_max,
           style_ids=excluded.style_ids,
           postal_code=excluded.postal_code,
           fetched_at=excluded.fetched_at
         WHERE excluded.fetched_at >= main.at_estimates.fetched_at`
      );
      out.exec('COMMIT');
      out.exec('DETACH DATABASE shard');
      filesMerged += 1;
    }
    const total = out.prepare('SELECT COUNT(*) n FROM at_estimates').get().n;
    const models = out.prepare('SELECT COUNT(DISTINCT make || model) n FROM at_estimates').get().n;
    return { merged: true, outPath, filesMerged, totalRows: total, models };
  } finally {
    out.close();
  }
}

// -- orchestrator -------------------------------------------------------------

export async function runEstimates(repo, config, opts = {}) {
  const options = { ...DEFAULTS, ...opts };
  const fetchImpl = options.fetchImpl || fetch;
  const log = options.log || console.error;
  const db = repo.db;

  const summary = {
    status: 'complete',
    models: [],
    taxonomyCalls: 0,
    estimateCalls: 0,
    upserted: 0,
    skippedFresh: 0,
    failures: 0,
    failuresByStatus: {},
    yearsSkipped: 0,
  };

  const budget = new RequestBudget(options.maxRequests);
  let modelsToRun = selectModels(config.models, options.models);
  // Deterministic swarm sharding: worker i of N takes every Nth model from the
  // priority-ordered list, so popular (heavy) models spread across workers.
  if (options.shardCount) {
    modelsToRun = modelsToRun.filter((_, i) => i % options.shardCount === options.shardIndex);
  }

  outer: for (const modelConfig of modelsToRun) {
    const makeId = MAKE_IDS[modelConfig.make];
    if (!makeId) {
      log(`[at-estimates] unknown make "${modelConfig.make}" — skipping ${modelConfig.model}`);
      continue;
    }
    if (!budget.remaining()) {
      summary.status = 'partial';
      break;
    }

    let taxonomyModelId;
    try {
      const taxModels = await fetchJson(fetchImpl, `${TAXONOMY_BASE}/references/makes/${makeId}/models`, {
        headers: taxonomyHeaders(),
        budget,
      });
      summary.taxonomyCalls += 1;
      const match = resolveModelId(taxModels, modelConfig);
      taxonomyModelId = match?.id ?? null;
    } catch (err) {
      if (err.budgetExhausted) {
        summary.status = 'partial';
        break;
      }
      log(`[at-estimates] taxonomy model lookup failed for ${modelConfig.make} ${modelConfig.model}: ${err.message}`);
      continue;
    }

    if (!taxonomyModelId) {
      log(`[at-estimates] could not resolve taxonomy model id for ${modelConfig.make} ${modelConfig.model} — skipping`);
      continue;
    }

    summary.models.push(`${modelConfig.make} ${modelConfig.model}`);

    for (let year = options.yearTo; year >= options.yearFrom; year--) {
      if (!budget.remaining()) {
        summary.status = 'partial';
        break outer;
      }

      let styles;
      try {
        styles = await fetchJson(
          fetchImpl,
          `${TAXONOMY_BASE}/vehicles/CA/make/${makeId}?modelId=${taxonomyModelId}&modelYear=${year}`,
          { headers: taxonomyHeaders(), budget }
        );
        summary.taxonomyCalls += 1;
      } catch (err) {
        if (err.budgetExhausted) {
          summary.status = 'partial';
          break outer;
        }
        log(`[at-estimates] ${modelConfig.make} ${modelConfig.model} ${year}: style lookup failed (${err.message}) — skipping year`);
        summary.yearsSkipped += 1;
        continue;
      }

      if (!Array.isArray(styles) || !styles.length) {
        summary.yearsSkipped += 1;
        log(`[at-estimates] ${modelConfig.make} ${modelConfig.model} ${year}: no styles, skipping`);
        continue;
      }

      const tuples = dedupeStyles(styles);
      let yearUpserted = 0;
      let yearSkippedFresh = 0;
      let yearFailures = 0;

      for (const tuple of tuples) {
        for (const km of kmGrid(options.kmStep, options.kmMax)) {
          if (!budget.remaining()) {
            summary.status = 'partial';
            break outer;
          }

          const key = {
            model_id: taxonomyModelId,
            year,
            body_id: tuple.body_id,
            fuel_id: tuple.fuel_id,
            transmission_id: tuple.transmission_id,
            doors: tuple.doors,
            msrp: tuple.msrp,
            km,
          };

          if (isFresh(db, key, options.freshDays)) {
            summary.skippedFresh += 1;
            yearSkippedFresh += 1;
            continue;
          }

          const url = estimationUrl({
            makeId,
            modelId: taxonomyModelId,
            bodyId: tuple.body_id,
            fuelId: tuple.fuel_id,
            msrp: tuple.msrp,
            transmissionId: tuple.transmission_id,
            year,
            km,
            doors: tuple.doors,
            postalCode: options.postalCode,
          });

          try {
            const data = await fetchJson(fetchImpl, url, { headers: estimationHeaders(), budget });
            summary.estimateCalls += 1;
            upsertEstimate(db, {
              model_id: taxonomyModelId,
              make: modelConfig.make,
              model: modelConfig.model,
              year,
              body_id: tuple.body_id,
              body: tuple.body,
              fuel_id: tuple.fuel_id,
              transmission_id: tuple.transmission_id,
              doors: tuple.doors,
              msrp: tuple.msrp,
              trims: JSON.stringify(tuple.trims),
              style_ids: JSON.stringify(tuple.style_ids),
              km,
              price_min: data?.marketplace?.min ?? null,
              price_median: data?.marketplace?.median ?? null,
              price_max: data?.marketplace?.max ?? null,
              postal_code: options.postalCode,
              fetched_at: nowIso(),
            });
            summary.upserted += 1;
            yearUpserted += 1;
          } catch (err) {
            if (err.budgetExhausted) {
              summary.status = 'partial';
              break outer;
            }
            summary.estimateCalls += 1;
            summary.failures += 1;
            const status = err.status ?? 'network';
            summary.failuresByStatus[status] = (summary.failuresByStatus[status] || 0) + 1;
            yearFailures += 1;
          }

          await sleep(jitter(options.delayMs, options.jitterMs));
        }
      }

      log(
        `[at-estimates] ${modelConfig.make} ${modelConfig.model} ${year}: tuples=${tuples.length} ` +
          `upserted=${yearUpserted} skippedFresh=${yearSkippedFresh} failures=${yearFailures}`
      );
    }
  }

  return summary;
}
