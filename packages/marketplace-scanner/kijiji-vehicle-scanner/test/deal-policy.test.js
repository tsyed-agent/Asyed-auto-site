import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.js';
import {
  evaluatePolicyListing,
  evaluateUndervalue,
  requiredDiscountCents,
  resolvePolicyBounds,
  validateDealPolicy,
} from '../src/core/deal-policy.js';
import { configForSource } from '../src/core/orchestrator.js';
import { evaluateListing } from '../src/core/filters.js';

const config = loadConfig();
const policy = config.deal_policy;
const civic = config.models.find((model) => model.make === 'Honda' && model.model === 'Civic');

describe('deal policy configuration', () => {
  it('loads and validates the versioned CAD policy', () => {
    assert.equal(policy.version, 2);
    assert.equal(policy.currency, 'CAD');
    assert.deepEqual(resolvePolicyBounds(policy, civic), {
      yearMin: 2005,
      yearMax: 2022,
      maxKmExclusive: 300000,
    });
    // Dealers are tracked + explicitly tagged, not excluded (see docs/decisions.md).
    assert.equal(config.defaults.exclude_dealers, false);
  });

  it('keeps the reviewed 57-model catalog and expanded market bounds', () => {
    const modelNames = new Set(config.models.map((model) => `${model.make} ${model.model}`));
    const excluded = [
      'Ford F-150',
      'Chevrolet Silverado',
      'Toyota Tacoma',
      'Toyota 4Runner',
      'Ford Explorer',
      'Honda Pilot',
      'Toyota Highlander',
      'Infiniti QX60',
      'Nissan Pathfinder',
    ];
    const retained = [
      'Dodge Grand Caravan',
      'Honda Odyssey',
      'Toyota Sienna',
      'Acura MDX',
      'Mazda CX-9',
    ];

    assert.equal(config.models.length, 57);
    assert.deepEqual(excluded.filter((name) => modelNames.has(name)), []);
    assert.deepEqual(retained.filter((name) => !modelNames.has(name)), []);
    for (const model of config.models) {
      assert.ok(model.years[0] >= 2005, `${model.make} ${model.model} starts before policy`);
      assert.ok(model.years[1] <= 2022, `${model.make} ${model.model} ends after policy`);
      assert.ok(model.years[0] <= model.years[1], `${model.make} ${model.model} has inverted years`);
    }
    assert.deepEqual(
      config.models.find((model) => model.make === 'Hyundai' && model.model === 'Kona').years,
      [2018, 2022]
    );
    assert.deepEqual(
      config.models.find((model) => model.make === 'Mazda' && model.model === 'CX-7').years,
      [2007, 2012]
    );
    assert.deepEqual(resolvePolicyBounds(policy, civic), {
      yearMin: 2005,
      yearMax: 2022,
      maxKmExclusive: 300000,
    });
    assert.match(config.sources.autotrader.query, /(?:^|&)zipr=150(?:&|$)/);
    assert.equal(config.sources.facebook.radius_km, 100);
    assert.equal(config.sources.facebook.max_price, 8000);
    assert.equal(config.sources.facebook.max_km, 200000);
    assert.match(config.locations.toronto_gta.searches[0].query, /radius=150\.0/);
    assert.equal(config.defaults.checkpoint_push_minutes, 0);
    assert.equal(config.defaults.detail_request_delay_ms, 0);
    assert.equal(config.defaults.detail_request_jitter_ms, 50);
  });

  it('fails closed on invalid scoring weights', () => {
    const invalid = structuredClone(policy);
    invalid.scoring.weights.live_url = 11;
    assert.throws(() => validateDealPolicy(invalid), /must total 100/);
  });

  it('applies the narrower Facebook price and odometer policy only to Facebook', () => {
    const listing = {
      title: '2018 Honda Civic LX',
      description: 'Private owner',
      year: 2018,
      km: 220000,
      priceNumeric: 9000,
      make: 'Honda',
      model: 'Civic',
      for_sale_by: 'Owner',
    };
    assert.equal(evaluateListing(listing, civic, config).ok, true);
    assert.deepEqual(
      evaluateListing(listing, civic, configForSource(config, 'facebook')).reasons,
      ['km_high:220000']
    );
  });
});

describe('listing boundaries', () => {
  it('accepts inclusive year boundaries', () => {
    assert.equal(evaluatePolicyListing({ year: 2005, km: 100000 }, civic, policy).pass, true);
    assert.equal(evaluatePolicyListing({ year: 2022, km: 100000 }, civic, policy).pass, true);
  });

  it('rejects years outside the policy range', () => {
    assert.equal(evaluatePolicyListing({ year: 2004, km: 100000 }, civic, policy).pass, false);
    assert.equal(evaluatePolicyListing({ year: 2023, km: 100000 }, civic, policy).pass, false);
  });

  it('uses an exclusive odometer maximum', () => {
    assert.equal(evaluatePolicyListing({ year: 2018, km: 299999 }, civic, policy).pass, true);
    assert.equal(evaluatePolicyListing({ year: 2018, km: 300000 }, civic, policy).pass, false);
  });

  it('does not confirm incomplete boundary data', () => {
    const missingYear = evaluatePolicyListing({ km: 100000 }, civic, policy);
    const missingKm = evaluatePolicyListing({ year: 2018 }, civic, policy);
    assert.equal(missingYear.pass, false);
    assert.equal(missingYear.complete, false);
    assert.equal(missingKm.pass, false);
    assert.equal(missingKm.complete, false);
  });
});

describe('repair-adjusted undervalue rule', () => {
  it('chooses the greater of CAD $3,000 and 25 percent', () => {
    assert.equal(requiredDiscountCents(1000000, policy), 300000);
    assert.equal(requiredDiscountCents(2000000, policy), 500000);
  });

  it('qualifies at equality and rejects one cent above', () => {
    const equal = evaluateUndervalue(
      { askingPriceCents: 1500000, marketAfterRepairsCents: 2000000 },
      policy
    );
    const above = evaluateUndervalue(
      { askingPriceCents: 1500001, marketAfterRepairsCents: 2000000 },
      policy
    );
    assert.equal(equal.isDeal, true);
    assert.equal(equal.maxAskCents, 1500000);
    assert.equal(above.isDeal, false);
  });

  it('rejects invalid money rather than guessing', () => {
    assert.throws(
      () => evaluateUndervalue({ askingPriceCents: -1, marketAfterRepairsCents: 1000000 }, policy),
      /non-negative integer/
    );
    assert.throws(() => requiredDiscountCents(Number.NaN, policy), /non-negative integer/);
  });
});
