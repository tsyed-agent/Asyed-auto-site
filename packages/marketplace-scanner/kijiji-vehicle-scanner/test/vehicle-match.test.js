import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  vehicleSimilarity,
  clusterVehicles,
  adIdentityKey,
  contentFingerprint,
  blockingKeys,
} from '../src/core/vehicle-match.js';

// A well-populated 2015 black Honda Civic EX private listing on Kijiji.
function baseCar(overrides = {}) {
  return {
    id: 'k1',
    marketplace: 'kijiji',
    url: 'https://www.kijiji.ca/v-cars/toronto/2015-honda-civic/k1',
    title: '2015 Honda Civic EX - one owner, no accidents',
    description_text: 'Well maintained 2015 Honda Civic EX, black, automatic, no accidents, safetied.',
    make: 'Honda',
    model: 'Civic',
    trim: 'EX',
    year: 2015,
    km: 152300,
    price_cents: 1200000,
    color: 'Black',
    body_type: 'Sedan',
    transmission: 'Automatic',
    drivetrain: 'FWD',
    fuel_type: 'Gas',
    doors: 4,
    seller_id: 'seller_a',
    location_name: 'Toronto',
    image_count: 8,
    ...overrides,
  };
}

describe('vehicleSimilarity — VIN hard overrides', () => {
  it('equal VINs match even when price, km, and colour differ', () => {
    const a = baseCar({ vin: '2HGFC2F50FH000001', price_cents: 1200000, km: 152000, color: 'Black' });
    const b = baseCar({ id: 'k2', vin: '2hgfc2f50fh000001', price_cents: 1050000, km: 168000, color: 'White' });
    const r = vehicleSimilarity(a, b);
    assert.equal(r.decision, 'match');
    assert.equal(r.reason, 'vin_exact');
    assert.equal(r.prob, 1);
  });

  it('different VINs are distinct even when everything else is identical', () => {
    const a = baseCar({ vin: '2HGFC2F50FH000001' });
    const b = baseCar({ id: 'k2', vin: '2HGFC2F50FH999999' });
    const r = vehicleSimilarity(a, b);
    assert.equal(r.decision, 'distinct');
    assert.equal(r.reason, 'vin_mismatch');
    assert.equal(r.prob, 0);
  });
});

describe('vehicleSimilarity — price drop is the same car (core requirement)', () => {
  it('same car re-listed cheaper (no VIN) still matches', () => {
    const a = baseCar({ price_cents: 1200000 });
    const b = baseCar({ id: 'k2', price_cents: 1150000 }); // $500 drop, everything else equal
    const r = vehicleSimilarity(a, b);
    assert.equal(r.decision, 'match');
    assert.ok(r.prob > 0.9, `expected high prob, got ${r.prob}`);
  });

  it('a large price gap does not by itself change the identity verdict', () => {
    const cheap = baseCar({ price_cents: 900000 });
    const dear = baseCar({ id: 'k2', price_cents: 1400000 });
    assert.equal(vehicleSimilarity(cheap, dear).decision, 'match');
  });
});

describe('vehicleSimilarity — reposts and cross-source', () => {
  it('a repost with a new id and drifted km matches', () => {
    const a = baseCar({ km: 152300 });
    const b = baseCar({ id: 'k9', url: 'https://www.kijiji.ca/v-cars/toronto/2015-honda-civic/k9', km: 153100 });
    assert.equal(vehicleSimilarity(a, b).decision, 'match');
  });

  it('the same car cross-posted to AutoTrader (different seller name) matches', () => {
    const a = baseCar();
    const b = baseCar({
      id: 'at1',
      marketplace: 'autotrader',
      url: 'https://www.autotrader.ca/a/honda/civic/toronto/on/at1',
      seller_id: 'seller_b',
      km: 152500,
      price_cents: 1250000,
    });
    assert.equal(vehicleSimilarity(a, b).decision, 'match');
  });

  it('a colour-label typo on an otherwise identical repost does not split it', () => {
    const a = baseCar({ color: 'Black' });
    const b = baseCar({ id: 'k2', color: 'Grey' }); // same km, same description, same everything else
    assert.equal(vehicleSimilarity(a, b).decision, 'match');
  });
});

describe('vehicleSimilarity — genuinely different cars stay apart (caution)', () => {
  it('a realistically different same-block car (different km, colour, trim, text) is distinct', () => {
    const a = baseCar({ km: 152300, color: 'Black', trim: 'EX' });
    const b = baseCar({
      id: 'k2', km: 98000, color: 'Silver', trim: 'LX',
      title: '2015 Honda Civic LX silver low kms',
      description_text: 'Silver 2015 Civic LX, lady driven, non smoker, winter tires included.',
    });
    const r = vehicleSimilarity(a, b);
    assert.equal(r.decision, 'distinct', `prob was ${r.prob}`);
  });

  it('a different trim car (Si vs EX) at different mileage is not a match', () => {
    const a = baseCar({ trim: 'EX', km: 152300 });
    const b = baseCar({ id: 'k2', trim: 'Si', color: 'Red', km: 88000, title: '2015 Honda Civic Si', description_text: 'Civic Si red manual coupe' });
    assert.notEqual(vehicleSimilarity(a, b).decision, 'match', `prob was ${vehicleSimilarity(a, b).prob}`);
  });

  it('a 50,000 km gap keeps the model from auto-merging (stays a candidate, not a match)', () => {
    const a = baseCar({ km: 150000 });
    const b = baseCar({ id: 'k2', km: 200000 }); // identical text/attrs otherwise — the ambiguous corner
    assert.notEqual(vehicleSimilarity(a, b).decision, 'match');
  });

  it('a two-year gap is not treated as the same car', () => {
    const a = baseCar({ year: 2015, km: 152300 });
    const b = baseCar({ id: 'k2', year: 2017, km: 110000 });
    assert.equal(vehicleSimilarity(a, b).decision, 'distinct');
  });

  it('two structurally-similar no-VIN cars with different text and no shared photo stay a candidate, not a merge', () => {
    // Same year/make/model/trim/colour and nearby km, but distinct descriptions
    // and no shared image — the real-data false-merge case. Must NOT auto-merge.
    const a = {
      id: 'a1', marketplace: 'autotrader', make: 'Honda', model: 'Civic', trim: 'LX', year: 2018,
      color: 'White', km: 130000, price_cents: 1600000, body_type: 'Sedan', transmission: 'Automatic',
      title: '2018 Honda Civic LX', description_text: 'Certified, Honda Sensing, backup camera, heated seats.',
      url: 'https://www.autotrader.ca/a/honda/civic/x/a1',
    };
    const b = {
      id: 'b1', marketplace: 'autotrader', make: 'Honda', model: 'Civic', trim: 'LX', year: 2018,
      color: 'White', km: 131000, price_cents: 1580000, body_type: 'Sedan', transmission: 'Automatic',
      title: '2018 Honda Civic LX', description_text: 'One owner, no accidents, clean carfax, winter tires included.',
      url: 'https://www.autotrader.ca/a/honda/civic/x/b1',
    };
    const r = vehicleSimilarity(a, b);
    assert.notEqual(r.decision, 'match', `prob was ${r.prob}, reason ${r.reason}`);
  });
});

describe('vehicleSimilarity — missing data never penalizes', () => {
  it('two sparse listings (no colour/trim/body) still match on year+km+text', () => {
    const a = baseCar({ trim: null, color: null, body_type: null, transmission: null, drivetrain: null, fuel_type: null, doors: null });
    const b = baseCar({ id: 'k2', trim: null, color: null, body_type: null, transmission: null, drivetrain: null, fuel_type: null, doors: null, km: 152600 });
    assert.equal(vehicleSimilarity(a, b).decision, 'match');
  });

  it('a different seller does not reduce a match', () => {
    const a = baseCar({ seller_id: 'seller_a' });
    const b = baseCar({ id: 'k2', seller_id: 'seller_z' });
    assert.equal(vehicleSimilarity(a, b).decision, 'match');
  });
});

describe('vehicleSimilarity — enum synonyms', () => {
  it('"Automatic" and "Auto" transmissions are not treated as a conflict', () => {
    const a = baseCar({ transmission: 'Automatic' });
    const b = baseCar({ id: 'k2', transmission: 'Auto' });
    const r = vehicleSimilarity(a, b);
    assert.ok(r.features.transmission >= 0, `transmission contribution was ${r.features.transmission}`);
    assert.equal(r.decision, 'match');
  });
});

describe('adIdentityKey', () => {
  it('keys by marketplace + id', () => {
    assert.equal(adIdentityKey({ marketplace: 'kijiji', id: '123' }), 'kijiji:123');
    assert.equal(adIdentityKey({ marketplace: 'AutoTrader', id: 'at9' }), 'autotrader:at9');
  });
  it('falls back to a canonical-url hash when id is absent', () => {
    const k = adIdentityKey({ url: 'https://www.kijiji.ca/v-cars/x/1?utm_source=fb' });
    assert.ok(k.startsWith('url:'));
  });
  it('returns null with no id and no url', () => {
    assert.equal(adIdentityKey({}), null);
  });
});

describe('contentFingerprint — change detection', () => {
  it('is stable when nothing changed', () => {
    const a = baseCar();
    assert.equal(contentFingerprint(a), contentFingerprint({ ...a }));
  });
  it('changes when the price drops', () => {
    const a = baseCar({ price_cents: 1200000 });
    const b = baseCar({ price_cents: 1150000 });
    assert.notEqual(contentFingerprint(a), contentFingerprint(b));
  });
  it('changes when km changes', () => {
    assert.notEqual(contentFingerprint(baseCar({ km: 152300 })), contentFingerprint(baseCar({ km: 153000 })));
  });
  it('changes when the title is swapped for a different car (ad repurposed)', () => {
    const a = baseCar({ title: '2015 Honda Civic EX' });
    const b = baseCar({ title: '2018 Toyota Corolla LE' });
    assert.notEqual(contentFingerprint(a), contentFingerprint(b));
  });
});

describe('blockingKeys', () => {
  it('two same-ish cars (±1 year, close km) share at least one key', () => {
    const a = blockingKeys(baseCar({ year: 2015, km: 152300 }));
    const b = blockingKeys(baseCar({ id: 'k2', year: 2016, km: 153100 }));
    assert.ok(a.some((k) => b.includes(k)), `no shared block key between ${a} and ${b}`);
  });
  it('different models never share a block key', () => {
    const a = blockingKeys(baseCar({ make: 'Honda', model: 'Civic' }));
    const b = blockingKeys(baseCar({ id: 'k2', make: 'Toyota', model: 'Corolla' }));
    assert.equal(a.some((k) => b.includes(k)), false);
  });
  it('emits a VIN block so identical VINs always compare', () => {
    assert.ok(blockingKeys(baseCar({ vin: '2HGFC2F50FH000001' })).some((k) => k.startsWith('vin:')));
  });
});

describe('clusterVehicles', () => {
  it('groups a repost + cross-source copy into one vehicle (transitivity)', () => {
    const kijiji = baseCar({ id: 'k1' });
    const repost = baseCar({ id: 'k1b', km: 152600, price_cents: 1150000 });
    const autotrader = baseCar({
      id: 'at1', marketplace: 'autotrader', seller_id: 'seller_b',
      url: 'https://www.autotrader.ca/a/honda/civic/toronto/on/at1', km: 152800,
    });
    const other = baseCar({ id: 'x1', color: 'Silver', trim: 'LX', km: 98000, title: '2015 Honda Civic LX silver low kms', description_text: 'Silver 2015 Civic LX, non smoker, lady driven' });

    const { clusters, assignments } = clusterVehicles([kijiji, repost, autotrader, other]);
    // The three copies collapse to one vehicle_key; the silver LX stays separate.
    assert.equal(assignments.get('k1'), assignments.get('k1b'));
    assert.equal(assignments.get('k1'), assignments.get('at1'));
    assert.notEqual(assignments.get('k1'), assignments.get('x1'));
    assert.equal(clusters.length, 2);

    const main = clusters.find((c) => c.member_ids.includes('k1'));
    assert.equal(main.size, 3);
    assert.deepEqual([...main.sources].sort(), ['autotrader', 'kijiji']);
  });

  it('a shared VIN groups across price and km changes', () => {
    const a = baseCar({ id: 'v1', vin: '2HGFC2F50FH000001', price_cents: 1300000, km: 140000 });
    const b = baseCar({ id: 'v2', vin: '2HGFC2F50FH000001', price_cents: 1100000, km: 175000, color: 'Blue' });
    const { clusters, assignments } = clusterVehicles([a, b]);
    assert.equal(assignments.get('v1'), assignments.get('v2'));
    assert.equal(clusters.length, 1);
    assert.ok(clusters[0].vehicle_key.startsWith('vin:'));
  });

  it('distinct VINs never merge even inside the same block', () => {
    const a = baseCar({ id: 'v1', vin: '2HGFC2F50FH000001' });
    const b = baseCar({ id: 'v2', vin: '2HGFC2F50FH000002' });
    const { clusters } = clusterVehicles([a, b]);
    assert.equal(clusters.length, 2);
  });

  it('picks the most complete listing as canonical', () => {
    const sparse = { id: 's1', marketplace: 'kijiji', make: 'Honda', model: 'Civic', year: 2015, km: 152300, title: '2015 Civic', url: 'https://www.kijiji.ca/x/s1' };
    const rich = baseCar({ id: 'r1', km: 152500, vin: '2HGFC2F50FH000001' });
    const { clusters } = clusterVehicles([sparse, rich]);
    // Not guaranteed to merge (sparse has no VIN); assert canonical logic on whatever cluster holds rich.
    const richCluster = clusters.find((c) => c.member_ids.includes('r1'));
    assert.equal(richCluster.canonical_id, 'r1');
  });

  it('every listing gets exactly one vehicle_key assignment', () => {
    const rows = [baseCar({ id: 'a' }), baseCar({ id: 'b', color: 'White' }), baseCar({ id: 'c', model: 'Corolla', make: 'Toyota' })];
    const { assignments } = clusterVehicles(rows);
    assert.equal(assignments.size, 3);
    for (const row of rows) assert.ok(assignments.get(row.id));
  });

  it('scales: 500 distinct cars each with one repost → exactly 500 clusters', () => {
    // Each distinct car carries a unique VIN; its repost shares that VIN but drops
    // the price and adds km. This exercises blocking + union-find at scale with a
    // deterministic ground truth (VIN), independent of the fuzzy text path.
    const vin = (i) => `1HGBH41JXMN${String(100000 + i).slice(-6)}`;
    const rows = [];
    for (let i = 0; i < 500; i++) {
      const year = 2012 + (i % 8);
      const km = 40000 + i * 300;
      const common = {
        make: 'Honda', model: 'Civic', year, trim: 'EX', color: 'Black', vin: vin(i),
        title: `${year} Honda Civic EX unit ${i}`,
        description_text: `${year} Honda Civic EX car number ${i}`,
      };
      rows.push({ ...common, id: `orig_${i}`, marketplace: 'kijiji', km, price_cents: 1000000 + i * 100, url: `https://www.kijiji.ca/x/orig_${i}` });
      rows.push({ ...common, id: `rep_${i}`, marketplace: 'kijiji', km: km + 900, price_cents: 950000 + i * 100, url: `https://www.kijiji.ca/x/rep_${i}` });
    }
    const start = Date.now();
    const { clusters, assignments } = clusterVehicles(rows);
    const ms = Date.now() - start;
    assert.equal(assignments.size, 1000);
    assert.equal(clusters.length, 500);
    assert.ok(clusters.every((c) => c.size === 2 && c.vehicle_key.startsWith('vin:')));
    assert.ok(ms < 4000, `clustering 1000 listings took ${ms}ms`);
  });
});
