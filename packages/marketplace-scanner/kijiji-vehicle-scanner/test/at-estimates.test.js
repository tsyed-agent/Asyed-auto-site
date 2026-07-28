import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, ListingRepository } from '../src/db/repo.js';
import { dedupeStyles, kmGrid, runEstimates, exportEstimates, mergeEstimates, resolveModelId, MAKE_IDS } from '../src/pricing/at-estimates.js';
import { DatabaseSync } from 'node:sqlite';
import { SYNC_TABLES, TABLE_SYNC } from '../src/db/d1-sync.js';

function jsonResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
  };
}

// A minimal Honda CR-V style list for model year 2018: two equipment-only
// variants of the same tuple (should collapse), plus a manual-transmission
// variant (should stay separate).
const CRV_2018_STYLES = [
  {
    id: '396953_1048',
    styleId: 396953,
    modelYear: 2018,
    name: 'CR-V',
    nameExtended: 'Touring CVT',
    chromeTrimName: 'Touring',
    make: { id: 31, name: 'Honda' },
    model: { id: 1775, name: 'CRV' },
    trim: { id: 1, name: 'Touring' },
    fuelCategory: { id: 'B', name: 'Gasoline' },
    transmission: { id: 'A', name: 'Automatic' },
    drivetrain: { id: 'F' },
    bodyType: { id: 6, name: 'SUV' },
    doors: 4,
    seats: 5,
    power: { hp: 190 },
    msrp: 33000,
  },
  {
    id: '396954_1048',
    styleId: 396954,
    modelYear: 2018,
    name: 'CR-V',
    nameExtended: 'Touring CVT w/Nav',
    chromeTrimName: 'Touring',
    make: { id: 31, name: 'Honda' },
    model: { id: 1775, name: 'CRV' },
    trim: { id: 1, name: 'Touring' },
    fuelCategory: { id: 'B', name: 'Gasoline' },
    transmission: { id: 'A', name: 'Automatic' },
    drivetrain: { id: 'F' },
    bodyType: { id: 6, name: 'SUV' },
    doors: 4,
    seats: 5,
    power: { hp: 190 },
    msrp: 33000,
  },
  {
    id: '396955_1048',
    styleId: 396955,
    modelYear: 2018,
    name: 'CR-V',
    nameExtended: 'LX Manual',
    chromeTrimName: 'LX',
    make: { id: 31, name: 'Honda' },
    model: { id: 1775, name: 'CRV' },
    trim: { id: 2, name: 'LX' },
    fuelCategory: { id: 'B', name: 'Gasoline' },
    transmission: { id: 'M', name: 'Manual' },
    drivetrain: { id: 'F' },
    bodyType: { id: 6, name: 'SUV' },
    doors: 4,
    seats: 5,
    power: { hp: 190 },
    // no msrp on this style
  },
];

describe('dedupeStyles', () => {
  it('collapses equipment-only variants of the same tuple', () => {
    const tuples = dedupeStyles(CRV_2018_STYLES);
    assert.equal(tuples.length, 2, 'automatic tuple + manual tuple');

    const automatic = tuples.find((t) => t.transmission_id === 'A');
    assert.ok(automatic);
    assert.equal(automatic.body_id, 6);
    assert.equal(automatic.fuel_id, 'B');
    assert.equal(automatic.doors, 4);
    assert.equal(automatic.msrp, 33000);
    assert.deepEqual(automatic.trims, ['Touring']);
    assert.deepEqual(automatic.style_ids, [396953, 396954]);
  });

  it('defaults missing msrp to 0', () => {
    const tuples = dedupeStyles(CRV_2018_STYLES);
    const manual = tuples.find((t) => t.transmission_id === 'M');
    assert.ok(manual);
    assert.equal(manual.msrp, 0);
    assert.deepEqual(manual.trims, ['LX']);
    assert.deepEqual(manual.style_ids, [396955]);
  });

  it('different transmission produces a separate tuple even with identical body/fuel/doors', () => {
    const styles = [
      { ...CRV_2018_STYLES[0], transmission: { id: 'A', name: 'Automatic' } },
      { ...CRV_2018_STYLES[0], id: 'x2', styleId: 999, transmission: { id: 'M', name: 'Manual' } },
    ];
    const tuples = dedupeStyles(styles);
    assert.equal(tuples.length, 2);
  });

  it('skips styles missing an identifying field', () => {
    const tuples = dedupeStyles([{ ...CRV_2018_STYLES[0], bodyType: undefined }]);
    assert.equal(tuples.length, 0);
  });
});

describe('kmGrid', () => {
  it('produces 12 points from 25000 to 300000 by default', () => {
    const grid = kmGrid();
    assert.equal(grid.length, 12);
    assert.equal(grid[0], 25000);
    assert.equal(grid[grid.length - 1], 300000);
    assert.deepEqual(grid, [25000, 50000, 75000, 100000, 125000, 150000, 175000, 200000, 225000, 250000, 275000, 300000]);
  });

  it('respects custom step/max', () => {
    assert.deepEqual(kmGrid(150000, 300000), [150000, 300000]);
  });
});

function newRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'at-estimates-'));
  const repo = new ListingRepository(openDb(join(dir, 'd.sqlite')));
  return { repo, cleanup: () => { repo.db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

describe('runEstimates end-to-end (fake fetch)', () => {
  // Tests 1 and 2 deliberately share one repo/db to exercise the
  // fresh-row-skip behavior across two sequential runs. Every other test in
  // this block opens its own isolated repo so PKs from one test can't shadow
  // another test's freshness assertions.
  let dir;
  let repo;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'at-estimates-shared-'));
    repo = new ListingRepository(openDb(join(dir, 'd.sqlite')));
  });

  after(() => {
    repo.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const baseConfig = {
    models: [
      {
        make: 'Honda',
        model: 'CR-V',
        query: 'Honda CR-V',
        aliases: ['CRV', 'CR V'],
        years: [2018, 2018],
        priority: 1,
      },
    ],
  };

  function makeFetch({ onCall } = {}) {
    return async (url, opts) => {
      onCall?.(url, opts);
      if (url.includes('/references/makes/')) {
        // taxonomy name has no dash — exercises alias/normalization matching
        // against the config's "CR-V" spelling.
        return jsonResponse(200, [{ id: 1775, name: 'CRV', vehicleType: 'C' }]);
      }
      if (url.includes('/vehicles/CA/make/')) {
        return jsonResponse(200, CRV_2018_STYLES);
      }
      if (url.includes('/private-seller-price-estimation/api/estimation')) {
        return jsonResponse(200, { marketplace: { max: 20000, median: 18000, min: 16000 } });
      }
      throw new Error(`unexpected url ${url}`);
    };
  }

  it('resolves the taxonomy model id via alias and upserts estimate rows', async () => {
    const summary = await runEstimates(repo, baseConfig, {
      models: 'CR-V',
      yearFrom: 2018,
      yearTo: 2018,
      kmStep: 300000,
      kmMax: 300000,
      maxRequests: 50,
      delayMs: 0,
      jitterMs: 0,
      fetchImpl: makeFetch(),
      log: () => {},
    });

    assert.equal(summary.status, 'complete');
    assert.deepEqual(summary.models, ['Honda CR-V']);
    assert.equal(summary.taxonomyCalls, 2, 'one make/models call + one styles call');
    assert.equal(summary.estimateCalls, 2, 'two tuples x one km bucket');
    assert.equal(summary.upserted, 2);
    assert.equal(summary.skippedFresh, 0);
    assert.equal(summary.failures, 0);

    const rows = repo.db.prepare('SELECT * FROM at_estimates ORDER BY transmission_id').all();
    assert.equal(rows.length, 2);
    const automaticRow = rows.find((r) => r.transmission_id === 'A');
    assert.equal(automaticRow.model_id, 1775);
    assert.equal(automaticRow.make, 'Honda');
    assert.equal(automaticRow.model, 'CR-V');
    assert.equal(automaticRow.km, 300000);
    assert.equal(automaticRow.price_median, 18000);
    assert.equal(automaticRow.price_min, 16000);
    assert.equal(automaticRow.price_max, 20000);
    assert.deepEqual(JSON.parse(automaticRow.trims), ['Touring']);
  });

  it('a second run over the same window skips every fresh row and makes no estimate calls', async () => {
    const summary = await runEstimates(repo, baseConfig, {
      models: 'CR-V',
      yearFrom: 2018,
      yearTo: 2018,
      kmStep: 300000,
      kmMax: 300000,
      maxRequests: 50,
      freshDays: 90,
      delayMs: 0,
      jitterMs: 0,
      fetchImpl: makeFetch(),
      log: () => {},
    });

    assert.equal(summary.status, 'complete');
    assert.equal(summary.estimateCalls, 0);
    assert.equal(summary.upserted, 0);
    assert.equal(summary.skippedFresh, 2);
  });

  it('stops cleanly at maxRequests and reports status "partial"', async () => {
    const { repo: isolatedRepo, cleanup } = newRepo();
    try {
      // Budget covers the two taxonomy calls plus exactly one of the two
      // estimate calls the window would otherwise need.
      const summary = await runEstimates(isolatedRepo, baseConfig, {
        models: 'CR-V',
        yearFrom: 2018,
        yearTo: 2018,
        kmStep: 150000,
        kmMax: 300000,
        maxRequests: 3,
        freshDays: -1, // force every row to be treated as stale
        delayMs: 0,
        jitterMs: 0,
        fetchImpl: makeFetch(),
        log: () => {},
      });

      assert.equal(summary.status, 'partial');
      assert.ok(summary.taxonomyCalls + summary.estimateCalls <= 3);
    } finally {
      cleanup();
    }
  });

  it('records an estimation HTTP 400 as a failure, writes no row, and keeps going', async () => {
    const { repo: isolatedRepo, cleanup } = newRepo();
    try {
      const fetchImpl = async (url) => {
        if (url.includes('/references/makes/')) return jsonResponse(200, [{ id: 1775, name: 'CRV' }]);
        if (url.includes('/vehicles/CA/make/')) return jsonResponse(200, [CRV_2018_STYLES[0]]); // single tuple
        if (url.includes('/private-seller-price-estimation/api/estimation')) {
          const km = new URL(url).searchParams.get('mileage');
          if (km === '150000') return jsonResponse(400, { error: { code: 'invalid_year' }, status: 400 });
          return jsonResponse(200, { marketplace: { max: 20000, median: 18000, min: 16000 } });
        }
        throw new Error(`unexpected url ${url}`);
      };

      const summary = await runEstimates(isolatedRepo, baseConfig, {
        models: 'CR-V',
        yearFrom: 2018,
        yearTo: 2018,
        kmStep: 150000,
        kmMax: 300000, // two km buckets: 150000 fails (400), 300000 succeeds
        maxRequests: 50,
        freshDays: -1,
        delayMs: 0,
        jitterMs: 0,
        fetchImpl,
        log: () => {},
      });

      assert.equal(summary.status, 'complete');
      assert.equal(summary.failures, 1);
      assert.equal(summary.upserted, 1);

      const row150k = isolatedRepo.db
        .prepare('SELECT * FROM at_estimates WHERE km = 150000 AND transmission_id = ?')
        .get('A');
      assert.equal(row150k, undefined, 'the failed request must not write a row');
      const row300k = isolatedRepo.db
        .prepare('SELECT * FROM at_estimates WHERE km = 300000 AND transmission_id = ?')
        .get('A');
      assert.ok(row300k, 'the succeeding bucket does get a row, proving the run continued');
    } finally {
      cleanup();
    }
  });

  it('omits the msrp query param when the tuple has no msrp', async () => {
    const { repo: isolatedRepo, cleanup } = newRepo();
    try {
      const urls = [];
      const fetchImpl = async (url) => {
        urls.push(url);
        if (url.includes('/references/makes/')) return jsonResponse(200, [{ id: 1775, name: 'CRV' }]);
        if (url.includes('/vehicles/CA/make/')) return jsonResponse(200, [CRV_2018_STYLES[2]]); // manual, no msrp
        if (url.includes('/private-seller-price-estimation/api/estimation')) {
          return jsonResponse(200, { marketplace: { max: 20000, median: 18000, min: 16000 } });
        }
        throw new Error(`unexpected url ${url}`);
      };

      await runEstimates(isolatedRepo, baseConfig, {
        models: 'CR-V',
        yearFrom: 2018,
        yearTo: 2018,
        kmStep: 300000,
        kmMax: 300000,
        maxRequests: 50,
        freshDays: -1,
        delayMs: 0,
        jitterMs: 0,
        fetchImpl,
        log: () => {},
      });

      const estimateUrls = urls.filter((u) => u.includes('/private-seller-price-estimation/'));
      assert.ok(estimateUrls.length >= 1);
      for (const u of estimateUrls) {
        assert.ok(!u.includes('msrp='), `expected no msrp param in ${u}`);
      }
    } finally {
      cleanup();
    }
  });

  it('skips unknown makes without throwing', async () => {
    const { repo: isolatedRepo, cleanup } = newRepo();
    try {
      const config = { models: [{ make: 'Tesla', model: 'Model 3', query: 'Tesla Model 3', priority: 1 }] };
      const summary = await runEstimates(isolatedRepo, config, {
        fetchImpl: async () => {
          throw new Error('should not be called for an unknown make');
        },
        log: () => {},
      });
      assert.equal(summary.status, 'complete');
      assert.deepEqual(summary.models, []);
      assert.equal(summary.taxonomyCalls, 0);
    } finally {
      cleanup();
    }
  });
});

describe('MAKE_IDS', () => {
  it('covers the ten hardcoded makes', () => {
    assert.equal(MAKE_IDS.Honda, 31);
    assert.equal(MAKE_IDS.Toyota, 70);
    assert.equal(MAKE_IDS.Mazda, 46);
    assert.equal(MAKE_IDS.Hyundai, 33);
    assert.equal(MAKE_IDS.Nissan, 52);
    assert.equal(MAKE_IDS.Ford, 29);
    assert.equal(MAKE_IDS.Chevrolet, 19);
    assert.equal(MAKE_IDS.Volkswagen, 74);
    assert.equal(MAKE_IDS.Subaru, 67);
    assert.equal(MAKE_IDS.Kia, 39);
  });
});

// Estimates are exported to their own standalone SQLite file (at-export) by
// explicit decision — they must never ride along in the D1 listings sync.
describe('d1-sync exclusion of at_estimates', () => {
  it('is not part of the D1 sync manifest', () => {
    assert.ok(!SYNC_TABLES.includes('at_estimates'));
    assert.equal(TABLE_SYNC.at_estimates, undefined);
  });
});

describe('resolveModelId — candidate priority', () => {
  const taxonomy = [
    { id: 15983, name: 'Silverado' },
    { id: 77592, name: 'Silverado 1500' },
    { id: 77593, name: 'Silverado 2500' },
  ];

  it('at_model override outranks the bare model name and taxonomy list order', () => {
    const hit = resolveModelId(taxonomy, {
      make: 'Chevrolet',
      model: 'Silverado',
      query: 'Chevrolet Silverado 1500',
      aliases: ['Silverado'],
      at_model: 'Silverado 1500',
    });
    assert.equal(hit.id, 77592);
  });

  it('falls back to the model name when no override is set', () => {
    const hit = resolveModelId(taxonomy, { make: 'Chevrolet', model: 'Silverado', query: 'Chevrolet Silverado' });
    assert.equal(hit.id, 15983);
  });
});

describe('mergeEstimates', () => {
  it('merges shard exports by primary key with the freshest row winning', () => {
    const dir = mkdtempSync(join(tmpdir(), 'at-merge-'));
    try {
      const mkExport = (name, { modelId, model, year, km, median, fetchedAt }) => {
        const mainPath = join(dir, `${name}-main.sqlite`);
        const repo = new ListingRepository(openDb(mainPath));
        repo.db
          .prepare(
            `INSERT INTO at_estimates (model_id, make, model, year, body_id, body, fuel_id, transmission_id, doors,
               msrp, trims, style_ids, km, price_min, price_median, price_max, postal_code, fetched_at)
             VALUES (?,'Honda',?,?,6,'Sedan','B','A',4,27000,'["EX"]','[1]',?,?,?,?,'M4B1B3',?)`
          )
          .run(modelId, model, year, km, median - 2500, median, median + 2500, fetchedAt);
        repo.db.close();
        const outPath = join(dir, `${name}.sqlite`);
        exportEstimates(mainPath, outPath);
        return outPath;
      };

      // Shard A and B cover different rows; shard C overlaps A with a fresher price.
      const a = mkExport('a', { modelId: 1775, model: 'Civic', year: 2019, km: 50000, median: 11000, fetchedAt: '2026-07-22T01:00:00.000Z' });
      const b = mkExport('b', { modelId: 1776, model: 'Accord', year: 2019, km: 50000, median: 15000, fetchedAt: '2026-07-22T01:00:00.000Z' });
      const c = mkExport('c', { modelId: 1775, model: 'Civic', year: 2019, km: 50000, median: 12000, fetchedAt: '2026-07-22T02:00:00.000Z' });

      const outPath = join(dir, 'merged.sqlite');
      const summary = mergeEstimates([a, b, c], outPath);
      assert.equal(summary.filesMerged, 3);
      assert.equal(summary.totalRows, 2, 'overlap deduped by PK');

      const out = new DatabaseSync(outPath, { readOnly: true });
      const civic = out.prepare(`SELECT price_median FROM at_estimates WHERE model='Civic'`).get();
      assert.equal(civic.price_median, 12000, 'freshest fetched_at wins');
      out.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('exportEstimates', () => {
  it('explodes grouped trims into one row per trim with separate columns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'at-export-'));
    try {
      const mainPath = join(dir, 'main.sqlite');
      const repo = new ListingRepository(openDb(mainPath));
      const base = {
        model_id: 1775, make: 'Honda', model: 'Civic', year: 2019, body_id: 6, body: 'Sedan',
        fuel_id: 'B', transmission_id: 'A', doors: 4, km: 50000,
        price_min: 9000, price_median: 11500, price_max: 14000,
        postal_code: 'M4B1B3', fetched_at: '2026-07-22T00:00:00.000Z',
      };
      const ins = repo.db.prepare(
        `INSERT INTO at_estimates (model_id, make, model, year, body_id, body, fuel_id, transmission_id, doors,
           msrp, trims, style_ids, km, price_min, price_median, price_max, postal_code, fetched_at)
         VALUES (@model_id,@make,@model,@year,@body_id,@body,@fuel_id,@transmission_id,@doors,
           @msrp,@trims,@style_ids,@km,@price_min,@price_median,@price_max,@postal_code,@fetched_at)`
      );
      // Two trims sharing one price tuple, plus a tuple with no trim label at all.
      ins.run({ ...base, msrp: 27000, trims: JSON.stringify(['EX', 'Touring']), style_ids: '[1,2]' });
      ins.run({ ...base, msrp: 0, trims: '[]', style_ids: '[3]' });
      repo.db.close();

      const outPath = join(dir, 'export.sqlite');
      const summary = exportEstimates(mainPath, outPath);
      assert.equal(summary.rowsWritten, 3, 'two exploded trim rows + one anonymous row');

      const out = new DatabaseSync(outPath, { readOnly: true });
      const rows = out.prepare('SELECT trim, make, model, year, fuel, transmission, price_median FROM at_estimates ORDER BY trim').all();
      assert.deepEqual(rows.map((r) => r.trim), ['', 'EX', 'Touring']);
      for (const r of rows) {
        assert.equal(r.make, 'Honda');
        assert.equal(r.model, 'Civic');
        assert.equal(r.year, 2019);
        assert.equal(r.fuel, 'Gasoline');
        assert.equal(r.transmission, 'Automatic');
        assert.equal(r.price_median, 11500);
      }
      // Only the estimates table ships in the standalone file.
      const tables = out.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((t) => t.name);
      assert.deepEqual(tables, ['at_estimates']);
      out.close();

      // Idempotent: re-export upserts, no duplicates.
      const again = exportEstimates(mainPath, outPath);
      assert.equal(again.totalRows, 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
