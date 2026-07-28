import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateListing } from '../src/core/filters.js';
import { loadConfig } from '../src/core/config.js';
import { planTasks } from '../src/core/planner.js';
import { chunkYears, slugifyQuery, parseKm } from '../src/core/util.js';

const baseConfig = {
  defaults: {
    year_min: 2015,
    year_max: 2020,
    max_km: 165000,
    min_price: 3000,
    max_price: 80000,
    location_id: 'toronto_gta',
    year_bucket_size: 4,
    broad_pages: 1,
    deep_pages: 1,
  },
  locations: {
    toronto_gta: {
      name: 'Toronto / GTA',
      searches: [
        {
          label: 'city_of_toronto',
          path_template: '/b-cars-trucks/city-of-toronto/{slug}/page-{page}/k0c174l1700273',
          query: '',
        },
      ],
    },
  },
  models: [
    { make: 'Honda', model: 'Civic', query: 'Honda Civic', years: [2015, 2020], priority: 1 },
    { make: 'Mazda', model: 'CX-5', query: 'Mazda CX-5', aliases: ['CX5'], years: [2015, 2020], priority: 2 },
  ],
};

describe('filters', () => {
  it('alerts on clean matching civic', () => {
    const v = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'One owner, no accidents, 100965 km',
        priceNumeric: 17790,
        year: 2018,
        km: 100965,
        is_dealer: false,
        for_sale_by: 'Owner',
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(v.ok, true);
    assert.equal(v.tier, 'alert');
  });

  it('excludes dealers by default', () => {
    const v = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100965,
        is_dealer: true,
        for_sale_by: 'Dealer',
      },
      baseConfig.models[0],
      { ...baseConfig, defaults: { ...baseConfig.defaults, exclude_dealers: true } }
    );
    assert.equal(v.ok, false);
    assert.equal(v.reasons[0], 'dealer_excluded');
  });

  it('allows dealers when exclude_dealers=false', () => {
    const v = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100965,
        is_dealer: true,
        for_sale_by: 'Dealer',
      },
      baseConfig.models[0],
      { ...baseConfig, defaults: { ...baseConfig.defaults, exclude_dealers: false } }
    );
    assert.equal(v.ok, true);
  });

  it('does not match Mazda 3 on year digit alone', () => {
    const mazda3 = { make: 'Mazda', model: '3', years: [2015, 2020] };
    const v = evaluateListing(
      {
        title: '2018 Mazda CX-5 GT',
        description: 'AWD SUV',
        priceNumeric: 22000,
        year: 2018,
        km: 80000,
        make: 'Mazda',
        model: 'CX-5',
        is_dealer: false,
      },
      mazda3,
      baseConfig
    );
    assert.equal(v.ok, false);
    assert.equal(v.reasons[0], 'model_mismatch');
  });

  it('uses the versioned policy boundaries in the production config', () => {
    const cfg = loadConfig();
    const civic = cfg.models.find((model) => model.make === 'Honda' && model.model === 'Civic');
    const accepted = evaluateListing(
      {
        title: '2005 Honda Civic LX',
        description: 'Private owner, no accidents',
        priceNumeric: 8000,
        year: 2005,
        km: 299999,
        is_dealer: false,
        for_sale_by: 'Owner',
      },
      civic,
      cfg
    );
    const rejected = evaluateListing(
      {
        title: '2005 Honda Civic LX',
        description: 'Private owner, no accidents',
        priceNumeric: 8000,
        year: 2005,
        km: 300000,
        is_dealer: false,
        for_sale_by: 'Owner',
      },
      civic,
      cfg
    );
    assert.equal(accepted.ok, true);
    assert.equal(accepted.tier, 'alert');
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.reasons, ['km_high:300000']);
  });

  it('handles seller classification integration cases', () => {
    const owner = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        seller_classification: {
          classification: 'private',
          confidence: 0.95,
          private_confidence: 0.95,
          conflict: false,
          reason_codes: ['for_sale_by_private'],
          signals: []
        }
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(owner.ok, true);
    assert.equal(owner.tier, 'alert');
    assert.ok(owner.seller_classification);

    const isDealerFalse = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        is_dealer: false,
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(isDealerFalse.ok, true);
    assert.equal(isDealerFalse.tier, 'review');
    assert.ok(isDealerFalse.reasons.includes('seller_unknown'));

    const empty = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(empty.ok, true);
    assert.equal(empty.tier, 'review');
    assert.ok(empty.reasons.includes('seller_unknown'));

    const dealer = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        seller_classification: {
          classification: 'dealer',
          confidence: 1.0,
          private_confidence: 0,
          conflict: false,
          reason_codes: [],
          signals: []
        }
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(dealer.ok, false);
    assert.equal(dealer.tier, 'discard');
    assert.ok(dealer.reasons.includes('dealer_excluded'));

    const conflict = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        seller_classification: {
          classification: 'unknown',
          confidence: 0.5,
          private_confidence: 0.5,
          conflict: true,
          reason_codes: [],
          signals: []
        }
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(conflict.ok, true);
    assert.equal(conflict.tier, 'review');
    assert.ok(conflict.reasons.includes('seller_conflict'));

    const belowThreshold = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        seller_classification: {
          classification: 'private',
          confidence: 0.5,
          private_confidence: 0.5,
          conflict: false,
          reason_codes: [],
          signals: []
        }
      },
      baseConfig.models[0],
      baseConfig
    );
    assert.equal(belowThreshold.ok, true);
    assert.equal(belowThreshold.tier, 'review');
    assert.ok(belowThreshold.reasons.includes('seller_unknown'));

    const dealerAllowed = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Clean car',
        priceNumeric: 17790,
        year: 2018,
        km: 100000,
        seller_classification: {
          classification: 'dealer',
          confidence: 1.0,
          private_confidence: 0,
          conflict: false,
          reason_codes: [],
          signals: []
        }
      },
      baseConfig.models[0],
      { ...baseConfig, defaults: { ...baseConfig.defaults, exclude_dealers: false } }
    );
    assert.equal(dealerAllowed.ok, true);
    assert.equal(dealerAllowed.tier, 'alert');
  });
});

describe('planner', () => {
  it('creates broad and deep tasks', () => {
    const cfg = {
      ...baseConfig,
      sources: { kijiji: { enabled: true }, autotrader: { enabled: true, pages: 1 }, facebook: { enabled: false } },
    };
    const { tasks } = planTasks(cfg);
    assert.ok(tasks.some((t) => t.source === 'kijiji' && t.kind === 'broad'));
    assert.ok(tasks.some((t) => t.source === 'kijiji' && t.kind === 'deep'));
    assert.ok(tasks.some((t) => t.source === 'autotrader'));
  });

  it('smoke limits models', () => {
    const cfg = {
      ...baseConfig,
      sources: { kijiji: { enabled: true }, autotrader: { enabled: false }, facebook: { enabled: false } },
    };
    const { tasks } = planTasks(cfg, { smoke: true });
    assert.ok(tasks.every((t) => t.kind === 'broad'));
    assert.ok(tasks.length <= 2);
  });
});

describe('util', () => {
  it('slugifies queries', () => {
    assert.equal(slugifyQuery('Honda CR-V'), 'honda-cr-v');
  });
  it('chunks years', () => {
    assert.deepEqual(chunkYears(2015, 2020, 4), [
      [2015, 2018],
      [2019, 2020],
    ]);
  });
  it('parses km', () => {
    assert.equal(parseKm('only 120,000 km highway'), 120000);
    assert.equal(parseKm('120k'), 120000);
  });
});
