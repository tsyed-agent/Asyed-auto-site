import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseApolloListing } from '../src/kijiji/detail.js';
import { openDb, ListingRepository, rewriteImageRule, isAllowedImageHost } from '../src/db/repo.js';
import { extractFromListing } from '../src/extract/intelligent.js';

const sampleRaw = {
  __typename: 'AutosListing',
  id: '1739968078',
  activationDate: '2026-07-01T10:04:38.000Z',
  sortingDate: '2026-07-20T22:35:31.000Z',
  title: '2023 Honda Civic Hatchback',
  description: 'Nice car<br />no accidents',
  url: '/v-cars-trucks/hamilton/2023-honda-civic/1739968078',
  status: 'ACTIVE',
  adSource: 'ORGANIC',
  youtubeVideoId: null,
  endDate: null,
  imageUrls: [
    'https://media.kijiji.ca/api/v1/x/images/aa/aa1?rule=kijijica-640-webp',
    'https://media.kijiji.ca/api/v1/x/images/bb/bb1?rule=kijijica-640-webp',
  ],
  price: {
    amount: 2411500,
    currency: 'CAD',
    classification: { rating: 'FAIR' },
  },
  location: {
    name: 'Hamilton',
    address: '1495 Upper James Street',
    coordinates: { latitude: 43.2, longitude: -79.8 },
  },
  posterInfo: {
    posterId: 'COMMERCIAL_9241',
    sellerType: 'COMMERCIAL',
    phoneNumber: '+1905555xxxx',
    websiteUrl: null,
    verified: false,
  },
  flags: { topAd: true, priceDrop: false, isFromAutosDealer: true },
  attributes: {
    all: [
      { canonicalName: 'carmake', name: 'Make', values: ['Honda'] },
      { canonicalName: 'carmodel', name: 'Model', values: ['Civic'] },
      { canonicalName: 'caryear', name: 'Year', values: ['2023'] },
      { canonicalName: 'carmileageinkms', name: 'Kilometers', values: ['100000'] },
      { canonicalName: 'vehicletype', name: 'Condition', values: ['Used'] },
      { canonicalName: 'forsaleby', name: 'For Sale By', values: ['Dealer'] },
      { canonicalName: 'vin', name: 'VIN', values: ['19XTEST'] },
    ],
  },
};

const state = {
  'AutosListing:1739968078': sampleRaw,
  'CommercialProfileV2:COMMERCIAL_9241': {
    __typename: 'CommercialProfileV2',
    id: 'COMMERCIAL_9241',
    name: 'Sterling Honda',
    numberOfListings: 10,
    userType: 'PV_DEALER',
    profilePath: '/o-sterling-honda/9241/listings/1',
  },
};

describe('detail parser', () => {
  it('parses apollo listing with seller + images', () => {
    const d = parseApolloListing(sampleRaw, state);
    assert.equal(d.id, '1739968078');
    assert.equal(d.price_cents, 2411500);
    assert.equal(d.year, 2023);
    assert.equal(d.km, 100000);
    assert.equal(d.make, 'Honda');
    assert.equal(d.model, 'Civic');
    assert.equal(d.condition, 'Used');
    assert.equal(d.seller.name, 'Sterling Honda');
    assert.equal(d.image_count, 2);
    assert.ok(d.first_image_url.includes('media.kijiji.ca'));
    assert.ok(d.images[0].url_thumb.includes('kijijica-200'));
    assert.equal(d.posted_at, '2026-07-01T10:04:38.000Z');
  });
});

describe('db + search', () => {
  it('waits through brief contention between overlapping scan segments', () => {
    const timeout = repo.db.prepare('PRAGMA busy_timeout').get();
    assert.equal(timeout.timeout, 30000);
  });

  let dir;
  let repo;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'kijiji-db-'));
    const db = openDb(join(dir, 't.sqlite'));
    repo = new ListingRepository(db);
  });

  it('upserts listing with relations and searches', () => {
    const d = parseApolloListing(sampleRaw, state);
    d.tier = 'alert';
    d.filter_reasons = ['year:2023'];
    const { isNew } = repo.upsertListing(d);
    assert.equal(isNew, true);
    repo.saveExtractions(d.id, 'intelligent', extractFromListing(d));

    const got = repo.getListing(d.id);
    assert.equal(got.seller.name, 'Sterling Honda');
    assert.equal(got.images.length, 2);
    assert.ok(got.attributes.some((a) => a.canonical_name === 'vin'));

    const search = repo.search({ make: 'Honda', model: 'Civic', tier: 'alert', year_min: 2020 });
    assert.ok(search.total >= 1);
    assert.equal(search.results[0].id, d.id);
  });

  it('round-trips valuation, URL-check, and deal-score audit records', () => {
    const d = parseApolloListing(sampleRaw, state);
    d.tier = 'alert';
    repo.upsertListing(d);
    repo.createRun({ id: 'run_phase1_audit', started_at: '2026-07-21T12:00:00.000Z' });

    const valuation = repo.saveValuation({
      listing_id: d.id,
      run_id: 'run_phase1_audit',
      method: 'autotrader_comps',
      estimated_value_cents: 2200000,
      sample_size: 12,
      private_sample_size: 5,
      dealer_sample_size: 7,
      confidence: 0.82,
      evidence: { median_cents: 2200000, sample_ids: ['real-pointer-1'] },
    });
    assert.equal(valuation.estimated_value_cents, 2200000);
    assert.deepEqual(valuation.evidence.sample_ids, ['real-pointer-1']);
    assert.equal(repo.listValuations(d.id, { runId: 'run_phase1_audit' }).length, 1);

    const urlCheck = repo.saveUrlCheck({
      listing_id: d.id,
      run_id: 'run_phase1_audit',
      url: d.url,
      ok: true,
      http_status: 200,
      final_url: d.url,
      soft_404: false,
      reason: 'detail_page',
    });
    assert.equal(urlCheck.ok, true);
    assert.equal(urlCheck.soft_404, false);
    assert.equal(repo.getLatestUrlCheck(d.id).http_status, 200);

    const score = repo.saveDealScore({
      listing_id: d.id,
      run_id: 'run_phase1_audit',
      score: 87.5,
      asking_price_cents: 1500000,
      estimated_market_cents: 2300000,
      repair_cost_cents: 200000,
      market_after_repairs_cents: 2100000,
      residual_margin_cents: 600000,
      residual_margin_percent: 600000 / 2100000,
      required_discount_cents: 525000,
      is_deal: true,
      seller_confidence: 0.9,
      risk_flags: ['windshield'],
      components: { live_url: 10, undervalue_amount: 23 },
    });
    assert.equal(score.is_deal, true);
    assert.deepEqual(score.risk_flags, ['windshield']);
    assert.equal(score.components.live_url, 10);
    assert.throws(
      () => repo.saveDealScore({ listing_id: d.id, run_id: 'run_phase1_audit', score: 101 }),
      /score must be between 0 and 100/
    );
  });

  it('round-trips classification evidence including reason_codes/signals and getListing attachment', () => {
    const listingId = 'test_listing_123';
    repo.upsertListing({
      id: listingId,
      url: 'https://example.com/test_listing_123',
      title: 'Test Listing 123',
      year: 2022,
      price_cents: 1000000,
    });
    repo.createRun({ id: 'test_run_123', started_at: '2026-07-21T13:00:00.000Z' });

    const classification = {
      listing_id: listingId,
      run_id: 'test_run_123',
      classification: 'private',
      confidence: 0.95,
      private_confidence: 0.95,
      conflict: false,
      reason_codes: ['for_sale_by_private'],
      signals: [{ code: 'for_sale_by_private', classification: 'private', confidence: 0.95, source: 'for_sale_by', value: 'Owner' }],
    };

    const saved = repo.saveSellerClassification(classification);
    assert.ok(saved);
    assert.equal(saved.listing_id, listingId);
    assert.equal(saved.run_id, 'test_run_123');
    assert.equal(saved.classification, 'private');
    assert.equal(saved.confidence, 0.95);
    assert.equal(saved.private_confidence, 0.95);
    assert.equal(saved.conflict, false);
    assert.deepEqual(saved.reason_codes, ['for_sale_by_private']);
    assert.equal(saved.signals.length, 1);
    assert.equal(saved.signals[0].code, 'for_sale_by_private');

    const gotLatest = repo.getLatestSellerClassification(listingId);
    assert.ok(gotLatest);
    assert.equal(gotLatest.run_id, 'test_run_123');

    const listing = repo.getListing(listingId);
    assert.ok(listing);
    assert.ok(listing.seller_classification);
    assert.equal(listing.seller_classification.classification, 'private');
    assert.equal(listing.seller_classification.confidence, 0.95);

    const listingNoAttach = repo.getListing(listingId, { includeSellerClassification: false });
    assert.ok(listingNoAttach);
    assert.equal(listingNoAttach.seller_classification, undefined);
  });

  it('same listing/run upsert updates instead of duplicates', () => {
    const listingId = 'test_listing_upsert';
    repo.upsertListing({
      id: listingId,
      url: 'https://example.com/test_listing_upsert',
      title: 'Test Listing Upsert',
      year: 2022,
      price_cents: 1000000,
    });
    repo.createRun({ id: 'test_run_upsert', started_at: '2026-07-21T13:00:00.000Z' });

    const first = {
      listing_id: listingId,
      run_id: 'test_run_upsert',
      classification: 'unknown',
      confidence: 0.5,
      private_confidence: 0.5,
      conflict: true,
      reason_codes: ['conflict'],
      signals: [],
    };

    repo.saveSellerClassification(first);

    const second = {
      listing_id: listingId,
      run_id: 'test_run_upsert',
      classification: 'private',
      confidence: 0.8,
      private_confidence: 0.8,
      conflict: false,
      reason_codes: ['some_code'],
      signals: [],
    };

    const saved = repo.saveSellerClassification(second);
    assert.equal(saved.classification, 'private');
    assert.equal(saved.confidence, 0.8);
    assert.equal(saved.conflict, false);

    const rows = repo.db.prepare('SELECT COUNT(*) as cnt FROM seller_classifications WHERE listing_id = ? AND run_id = ?').get(listingId, 'test_run_upsert');
    assert.equal(rows.cnt, 1);
  });

  it('selects the newest classification across scrape runs for detail and search', () => {
    const listingId = 'test_listing_latest_classification';
    repo.upsertListing({
      id: listingId,
      url: 'https://example.com/test_listing_latest_classification',
      title: 'Latest classification selection',
      tier: 'alert',
    });
    repo.createRun({ id: 'test_run_latest_old', started_at: '2026-07-21T13:00:00.000Z' });
    repo.createRun({ id: 'test_run_latest_new', started_at: '2026-07-21T14:00:00.000Z' });

    repo.saveSellerClassification({
      listing_id: listingId,
      run_id: 'test_run_latest_old',
      classification: 'dealer',
      confidence: 1,
      private_confidence: 0,
      conflict: false,
      reason_codes: ['seller_type_dealer'],
      signals: [],
      classified_at: '2026-07-21T13:01:00.000Z',
    });
    repo.saveSellerClassification({
      listing_id: listingId,
      run_id: 'test_run_latest_new',
      classification: 'private',
      confidence: 0.95,
      private_confidence: 0.95,
      conflict: false,
      reason_codes: ['for_sale_by_private'],
      signals: [],
      classified_at: '2026-07-21T14:01:00.000Z',
    });

    assert.equal(repo.getListing(listingId).seller_classification.run_id, 'test_run_latest_new');
    const search = repo.search({ private_only: true, tier: 'alert' });
    const result = search.results.find((row) => row.id === listingId);
    assert.equal(result?.seller_classification?.run_id, 'test_run_latest_new');
  });

  it('private_only excludes missing, dealer, unknown, conflict, and below-threshold records and includes only private at/above 0.6', () => {
    repo.createRun({ id: 'test_run_search', started_at: '2026-07-21T14:00:00.000Z' });

    repo.upsertListing({ id: 'l_missing', url: 'https://example.com/l_missing', title: 'Missing', tier: 'alert' });

    repo.upsertListing({ id: 'l_dealer', url: 'https://example.com/l_dealer', title: 'Dealer', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_dealer', run_id: 'test_run_search',
      classification: 'dealer', confidence: 0.9, private_confidence: 0.0, conflict: false,
      reason_codes: [], signals: []
    });

    repo.upsertListing({ id: 'l_unknown', url: 'https://example.com/l_unknown', title: 'Unknown', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_unknown', run_id: 'test_run_search',
      classification: 'unknown', confidence: 0.5, private_confidence: 0.5, conflict: false,
      reason_codes: [], signals: []
    });

    repo.upsertListing({ id: 'l_conflict', url: 'https://example.com/l_conflict', title: 'Conflict', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_conflict', run_id: 'test_run_search',
      classification: 'private', confidence: 0.8, private_confidence: 0.8, conflict: true,
      reason_codes: [], signals: []
    });

    repo.upsertListing({ id: 'l_below', url: 'https://example.com/l_below', title: 'Below', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_below', run_id: 'test_run_search',
      classification: 'private', confidence: 0.5, private_confidence: 0.5, conflict: false,
      reason_codes: [], signals: []
    });

    repo.upsertListing({ id: 'l_valid', url: 'https://example.com/l_valid', title: 'Valid', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_valid', run_id: 'test_run_search',
      classification: 'private', confidence: 0.6, private_confidence: 0.6, conflict: false,
      reason_codes: [], signals: []
    });

    repo.upsertListing({ id: 'l_valid_high', url: 'https://example.com/l_valid_high', title: 'Valid High', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_valid_high', run_id: 'test_run_search',
      classification: 'private', confidence: 0.9, private_confidence: 0.9, conflict: false,
      reason_codes: [], signals: []
    });

    const res = repo.search({ private_only: true, tier: 'alert' });
    const ids = res.results.map(r => r.id);
    assert.ok(ids.includes('l_valid'));
    assert.ok(ids.includes('l_valid_high'));
    for (const excluded of ['l_missing', 'l_dealer', 'l_unknown', 'l_conflict', 'l_below']) {
      assert.equal(ids.includes(excluded), false);
    }

    const validRow = res.results.find(r => r.id === 'l_valid');
    assert.ok(validRow.seller_classification);
    assert.equal(validRow.seller_classification.classification, 'private');
    assert.equal(validRow.seller_classification.private_confidence, 0.6);
  });

  it('minimum_private_confidence 0.95 excludes a 0.9 private record', () => {
    repo.createRun({ id: 'test_run_threshold', started_at: '2026-07-21T15:00:00.000Z' });

    repo.upsertListing({ id: 'l_nine_zero', url: 'https://example.com/l_nine_zero', title: '0.9 Private', tier: 'alert' });
    repo.saveSellerClassification({
      listing_id: 'l_nine_zero', run_id: 'test_run_threshold',
      classification: 'private', confidence: 0.9, private_confidence: 0.9, conflict: false,
      reason_codes: [], signals: []
    });

    const resDefault = repo.search({ private_only: true, tier: 'alert', minimum_private_confidence: 0.6 });
    assert.ok(resDefault.results.some(r => r.id === 'l_nine_zero'));

    const resHigh = repo.search({ private_only: true, tier: 'alert', minimum_private_confidence: 0.95 });
    assert.ok(!resHigh.results.some(r => r.id === 'l_nine_zero'));
  });

  it('invalid classifications, ratios, arrays, boolean conflict, and search threshold throw', () => {
    const listingId = 'test_listing_throws';
    repo.upsertListing({ id: listingId, url: 'https://example.com/test_listing_throws' });
    repo.createRun({ id: 'test_run_throws', started_at: '2026-07-21T15:00:00.000Z' });

    const validRecord = {
      listing_id: listingId,
      run_id: 'test_run_throws',
      classification: 'private',
      confidence: 0.8,
      private_confidence: 0.8,
      conflict: false,
      reason_codes: [],
      signals: []
    };

    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, classification: 'bad' }),
      /classification must be private, dealer, or unknown/
    );

    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, confidence: 1.1 }),
      /confidence must be between 0 and 1/
    );
    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, private_confidence: -0.1 }),
      /private_confidence must be between 0 and 1/
    );
    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, confidence: NaN }),
      /confidence must be between 0 and 1/
    );

    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, reason_codes: 'not_an_array' }),
      /reason_codes must be an array/
    );
    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, signals: {} }),
      /signals must be an array/
    );

    assert.throws(
      () => repo.saveSellerClassification({ ...validRecord, conflict: 1 }),
      /conflict must be a boolean/
    );

    assert.throws(
      () => repo.search({ private_only: true, minimum_private_confidence: -0.1 }),
      /minimum_private_confidence must be a number between 0 and 1/
    );
    assert.throws(
      () => repo.search({ private_only: true, minimum_private_confidence: 1.5 }),
      /minimum_private_confidence must be a number between 0 and 1/
    );
    assert.throws(
      () => repo.search({ private_only: true, minimum_private_confidence: '0.6' }),
      /minimum_private_confidence must be a number between 0 and 1/
    );
  });
});

describe('image pointers', () => {
  it('rewrites rules and allowlists host', () => {
    const u = 'https://media.kijiji.ca/api/v1/x/images/aa/aa1?rule=kijijica-640-webp';
    assert.ok(rewriteImageRule(u, 'kijijica-200-jpg').includes('kijijica-200-jpg'));
    assert.ok(!rewriteImageRule(u, null).includes('rule='));
    assert.equal(isAllowedImageHost(u), true);
    assert.equal(isAllowedImageHost('https://evil.com/x'), false);
  });
});

describe('idempotent schema migration', () => {
  it('reopens an existing database without losing listing data', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kijiji-migrate-'));
    const dbPath = join(dir, 'existing.sqlite');
    let db = openDb(dbPath);
    let repo = new ListingRepository(db);
    repo.createRun({ id: 'legacy_run', started_at: '2026-07-21T10:00:00.000Z' });
    repo.upsertListing({
      id: 'legacy_listing',
      marketplace: 'kijiji',
      url: 'https://www.kijiji.ca/v-cars-trucks/example/legacy_listing',
      title: 'Legacy persisted listing',
      year: 2018,
      km: 120000,
      price_cents: 1200000,
    });
    db.exec(`DROP INDEX IF EXISTS idx_listings_dedupe_key`);
    db.exec(`ALTER TABLE listings DROP COLUMN dedupe_key`);
    db.close();

    db = openDb(dbPath);
    repo = new ListingRepository(db);
    assert.equal(repo.getListing('legacy_listing').title, 'Legacy persisted listing');
    assert.equal(db.prepare(`PRAGMA table_info(listings)`).all().some((column) => column.name === 'dedupe_key'), true);
    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((row) => row.name)
    );
    assert.equal(tables.has('listing_valuations'), true);
    assert.equal(tables.has('url_checks'), true);
    assert.equal(tables.has('deal_scores'), true);
    assert.equal(tables.has('seller_classifications'), true);
    const indexes = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type='index'`).all().map((row) => row.name)
    );
    assert.equal(indexes.has('idx_valuations_listing'), true);
    assert.equal(indexes.has('idx_url_checks_listing'), true);
    assert.equal(indexes.has('idx_deal_scores_listing'), true);
    assert.equal(indexes.has('idx_seller_classifications_listing'), true);
    assert.equal(indexes.has('idx_seller_classifications_run'), true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
