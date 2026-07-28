import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseAutoTraderDetail, AutoTraderClient } from '../src/autotrader/client.js';

const sample = {
  id: '252ce62e-3a84-4112-97aa-0286b6a8cbe3',
  description: 'Private sale Civic',
  createdTimestampWithOffset: '2026-07-18T20:40:01.577Z',
  images: [
    'https://prod.pictures.autoscout24.net/listing-images/252ce62e/x.jpg/1280x960.webp',
  ],
  prices: { public: { priceRaw: 14000 } },
  price: { priceFormatted: '$ 14,000' },
  vehicle: {
    make: 'Honda',
    model: 'Civic',
    modelVersionInput: 'LX CVT',
    mileageInKmRaw: 130000,
    firstRegistrationDateRaw: '2018-01-01',
    bodyType: 'Sedan',
    transmissionType: 'Automatic',
    driveTrain: 'Front Wheel Drive',
    equipment: {
      comfortAndConvenience: [{ id: 'Heated Seats' }],
    },
  },
  seller: {
    id: '62541475',
    isDealer: false,
    type: 'PrivateSeller',
    companyName: null,
    contactName: 'Alex',
    phones: [{ callTo: '+16475551212' }],
  },
  location: { city: 'North York', zip: 'M3J2V1', provinceCode: 'ON' },
  status: 'ACTIVE',
};

describe('autotrader detail', () => {
  it('parses private seller listing', () => {
    const d = parseAutoTraderDetail(sample, 'https://www.autotrader.ca/offers/x', '2018 Honda Civic | $14000');
    assert.equal(d.id, 'at_252ce62e-3a84-4112-97aa-0286b6a8cbe3');
    assert.equal(d.marketplace, 'autotrader');
    assert.equal(d.is_dealer, false);
    assert.equal(d.for_sale_by, 'Owner');
    assert.equal(d.year, 2018);
    assert.equal(d.km, 130000);
    assert.equal(d.price_cents, 1400000);
    assert.equal(d.seller.name, 'Alex');
    assert.ok(d.images.length >= 1);
  });

  it('maps createdTimestampWithOffset to posted_at/sorting_at (work item 1)', () => {
    const d = parseAutoTraderDetail(sample, 'https://www.autotrader.ca/offers/x', '2018 Honda Civic | $14000');
    assert.equal(d.posted_at, '2026-07-18T20:40:01.577Z');
    assert.equal(d.sorting_at, '2026-07-18T20:40:01.577Z');
  });

  it('leaves posted_at/sorting_at null when the payload has no createdTimestampWithOffset', () => {
    const { createdTimestampWithOffset, ...withoutDate } = sample;
    const d = parseAutoTraderDetail(withoutDate, 'https://www.autotrader.ca/offers/x', null);
    assert.equal(d.posted_at, null);
    assert.equal(d.sorting_at, null);
  });

  it('marks dealers', () => {
    const d = parseAutoTraderDetail(
      {
        ...sample,
        seller: { ...sample.seller, isDealer: true, type: 'Dealer', companyName: 'Honda World' },
      },
      null,
      null
    );
    assert.equal(d.is_dealer, true);
    assert.equal(d.for_sale_by, 'Dealer');
  });
});

describe('autotrader search url', () => {
  it('uses an AutoTrader-specific model slug when the public route differs', () => {
    const client = new AutoTraderClient({});
    const url = client.buildSearchUrl(
      { make: 'Toyota', model: 'RAV4', at_model: 'RAV-4' },
      1
    );
    assert.match(url, /\/toyota\/rav-4\//);
  });

  it('adds custtype=P for private only', () => {
    const c = new AutoTraderClient({ userAgent: 'test' });
    const url = c.buildSearchUrl({ make: 'Honda', model: 'Civic' }, 1, { privateOnly: true });
    assert.match(url, /custtype=P/);
    const url2 = c.buildSearchUrl({ make: 'Honda', model: 'Civic' }, 2, { privateOnly: false });
    assert.ok(!url2.includes('custtype=P'));
    assert.match(url2, /page=2/);
  });

  it('always composes sort=age&desc=1 (newest-first — verified empirically, see client.js)', () => {
    const c = new AutoTraderClient({ userAgent: 'test' });
    const url = c.buildSearchUrl({ make: 'Honda', model: 'Civic' }, 1, { privateOnly: true });
    assert.match(url, /sort=age/);
    assert.match(url, /desc=1/);
    // still composes correctly with a caller-supplied query + custtype + page
    const url2 = c.buildSearchUrl(
      { make: 'Chevrolet', model: 'Silverado 1500' },
      3,
      { privateOnly: false, query: 'inMarket=advancedSearch&zipr=100' }
    );
    const params = new URL(url2).searchParams;
    assert.equal(params.get('sort'), 'age');
    assert.equal(params.get('desc'), '1');
    assert.equal(params.get('page'), '3');
    assert.equal(params.get('inMarket'), 'advancedSearch');
  });
});
