import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDedupeKey, canonicalListingUrl, dedupeListings } from '../src/core/identity.js';
import { interleaveCandidatesBySource } from '../src/core/orchestrator.js';
import { classifyListingResponse, verifyListingUrl } from '../src/verify/url.js';
import { openDb, ListingRepository } from '../src/db/repo.js';
import { loadConfig } from '../src/core/config.js';
import { runDealPipeline } from '../src/core/deal-pipeline.js';
import { writeDealReports } from '../src/report/deals.js';

function validPersistedEvidence(source) {
  const autotrader = source === 'autotrader';
  return {
    search_url: autotrader
      ? 'https://www.autotrader.ca/cars/honda/civic/reg_on/cit_toronto/ot_used?inMarket=advancedSearch&zipr=100'
      : 'https://www.kijiji.ca/b-cars-trucks/gta-greater-toronto-area/honda-civic/page-1/k0c174l1700272',
    retrieved_at: '2026-07-21T17:47:42.000Z',
    samples: autotrader
      ? [
        { id: 'at_36b948ac-6022-4b6e-826d-4f9ff6b6460a', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-black-cat_ma31gr200622va2411tr11703-36b948ac-6022-4b6e-826d-4f9ff6b6460a', year: 2019, km: 127201, price_cents: 1599000 },
        { id: 'at_55343aad-083e-4b26-bf63-c2cc35e989a9', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-grey-cat_ma31gr200622va2411tr11703-55343aad-083e-4b26-bf63-c2cc35e989a9', year: 2017, km: 120079, price_cents: 1499000 },
        { id: 'at_6af1b268-9c9d-4e0f-b4f3-2ed073398f48', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-grey-cat_ma31gr200622va2411tr11703-6af1b268-9c9d-4e0f-b4f3-2ed073398f48', year: 2019, km: 105468, price_cents: 1699000 },
      ]
      : [
        { id: '1740852812', url: 'https://www.kijiji.ca/v-cars-trucks/city-of-toronto/2018-honda-civic-se/1740852812', year: 2018, km: 116221, price_cents: 1719000 },
        { id: '1740852663', url: 'https://www.kijiji.ca/v-cars-trucks/city-of-toronto/2018-honda-civic-lx/1740852663', year: 2018, km: 100965, price_cents: 1779000 },
        { id: '1736380893', url: 'https://www.kijiji.ca/v-cars-trucks/mississauga-peel-region/2018-honda-civic-sedan/1736380893', year: 2018, km: 179400, price_cents: 1279900 },
      ],
  };
}

// Production policy now tracks dealers rather than excluding them
// (config/deal_policy.json seller.exclude_dealers: false — see
// docs/decisions.md). The private-seller release gate this suite exercises
// is still live code (see src/core/deal-pipeline.js), just opt-in; flip it
// on explicitly here to keep exercising that gating behaviour.
function configWithExcludeDealers(excludeDealers) {
  const config = loadConfig();
  return { ...config, defaults: { ...config.defaults, exclude_dealers: excludeDealers } };
}

function persistClassification(repo, listingId, runId, classification, privateConfidence = 0.95) {
  repo.saveSellerClassification({
    listing_id: listingId,
    run_id: runId,
    classification,
    confidence: privateConfidence,
    private_confidence: privateConfidence,
    conflict: false,
    reason_codes: classification === 'private' ? ['for_sale_by_private'] : [],
    signals: [],
    classified_at: '2026-07-21T12:00:30.000Z',
  });
}

describe('cross-source identity', () => {
  it('prefers a valid VIN across marketplaces', () => {
    const a = buildDedupeKey({ vin: '2HGFC2F59JH000001', url: 'https://www.kijiji.ca/v-x/a/1' });
    const b = buildDedupeKey({ vin: '2hgfc2f59jh000001', url: 'https://www.autotrader.ca/offers/x' });
    assert.equal(a, b);
    assert.match(a, /^vin:/);
  });

  it('uses normalized structured data before URL fallback', () => {
    const kijiji = {
      make: 'Honda', model: 'Civic', year: 2018, km: 120000, price_cents: 1400000,
      url: 'https://www.kijiji.ca/v-cars-trucks/x/a/123?utm_source=test',
    };
    const autotrader = {
      make: ' honda ', model: 'CIVIC', year: 2018, km: 120000, price_cents: 1400000,
      url: 'https://www.autotrader.ca/offers/other',
    };
    assert.equal(buildDedupeKey(kijiji), buildDedupeKey(autotrader));
    assert.equal(
      canonicalListingUrl('http://m.kijiji.ca/v-x/a/1/?utm_source=x&gclid=y'),
      'https://www.kijiji.ca/v-x/a/1'
    );
  });

  it('groups duplicates without deleting source records', () => {
    const base = { make: 'Honda', model: 'Civic', year: 2018, km: 120000, price_cents: 1400000 };
    const grouped = dedupeListings([
      { ...base, id: 'k1', marketplace: 'kijiji', url: 'https://www.kijiji.ca/v-cars-trucks/x/a/123', image_count: 2 },
      { ...base, id: 'a1', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/a1', image_count: 8 },
    ]);
    assert.equal(grouped.length, 1);
    assert.deepEqual(new Set(grouped[0].duplicate_listing_ids), new Set(['k1', 'a1']));
    assert.deepEqual(new Set(grouped[0].duplicate_sources), new Set(['kijiji', 'autotrader']));
  });
});

describe('source-balanced enrichment order', () => {
  it('round-robins sources while preserving each source ranking', () => {
    const input = [
      { source: 'autotrader', id: 'a1' },
      { source: 'autotrader', id: 'a2' },
      { source: 'kijiji', id: 'k1' },
      { source: 'kijiji', id: 'k2' },
      { source: 'facebook', id: 'f1' },
    ];
    assert.deepEqual(
      interleaveCandidatesBySource(input).map((row) => row.id),
      ['k1', 'a1', 'f1', 'k2', 'a2']
    );
  });
});

describe('live URL classification', () => {
  it('accepts a real Kijiji detail response', () => {
    const url = 'https://www.kijiji.ca/v-cars-trucks/toronto/clean-civic/1234567890';
    const result = classifyListingResponse({
      status: 200,
      url,
      finalUrl: url,
      body: '<script id="__NEXT_DATA__">{"AutosListing:1234567890":{"status":"ACTIVE"}}</script>',
    });
    assert.equal(result.ok, true);
  });

  it('rejects soft 404s and redirects away from a detail path', () => {
    const url = 'https://www.autotrader.ca/offers/honda-civic-id';
    assert.equal(classifyListingResponse({
      status: 200, url, finalUrl: url, body: '<h1>Vehicle is no longer available</h1>',
    }).soft_404, true);
    assert.equal(classifyListingResponse({
      status: 200, url, finalUrl: 'https://www.autotrader.ca/cars/', body: '<html></html>',
    }).reason, 'not_detail_path');
  });

  it('uses GET as the authoritative check when HEAD is rejected', async () => {
    const url = 'https://www.autotrader.ca/offers/honda-civic-id';
    const fetchImpl = async (_url, options) => {
      if (options.method === 'HEAD') return { status: 405, url, text: async () => '' };
      return {
        status: 200,
        url,
        text: async () => '<script id="__NEXT_DATA__">{"listingDetails":{"id":"id"}}</script>',
      };
    };
    const result = await verifyListingUrl(url, { fetchImpl });
    assert.equal(result.ok, true);
    assert.equal(result.head_status, 405);
  });
});

describe('deal report gating', () => {
  it('writes confirmed JSON only for live URLs with a passing deal score', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deal-pipeline-'));
    const db = openDb(join(dir, 'pipeline.sqlite'));
    const repo = new ListingRepository(db);
    const runId = 'run_phase2_test';
    repo.createRun({ id: runId, started_at: '2026-07-21T12:00:00.000Z' });
    const listings = [
      {
        id: 'live_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/live-deal',
        title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
        price_cents: 1200000, dedupe_key: 'vehicle:live', tier: 'alert', image_count: 3,
      },
      {
        id: 'stale_deal', marketplace: 'kijiji', url: 'https://www.kijiji.ca/v-cars-trucks/x/stale/1234567890',
        title: '2017 Toyota Corolla', make: 'Toyota', model: 'Corolla', year: 2017, km: 130000,
        price_cents: 1000000, dedupe_key: 'vehicle:stale', tier: 'alert', image_count: 2,
      },
      {
        id: 'unknown_seller_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/unknown-seller-deal',
        title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
        price_cents: 1200000, dedupe_key: 'vehicle:unknown_seller', tier: 'alert', image_count: 3,
      },
    ];
    for (const listing of listings) {
      repo.upsertListing(listing);
      repo.saveDealScore({ listing_id: listing.id, run_id: runId, score: 85, is_deal: true });
      repo.saveValuation({
        listing_id: listing.id,
        run_id: runId,
        method: 'autotrader_asking_comps',
        estimated_value_cents: 1500000,
        currency: 'CAD',
        sample_size: 3,
        confidence: 0.75,
        evidence: validPersistedEvidence('autotrader')
      });
      repo.saveValuation({
        listing_id: listing.id,
        run_id: runId,
        method: 'kijiji_asking_comps',
        estimated_value_cents: 1600000,
        currency: 'CAD',
        sample_size: 3,
        confidence: 0.75,
        evidence: validPersistedEvidence('kijiji')
      });
    }

    persistClassification(repo, 'live_deal', runId, 'private', 0.95);
    persistClassification(repo, 'stale_deal', runId, 'private', 0.95);
    persistClassification(repo, 'unknown_seller_deal', runId, 'unknown', 0.55);

    const verifyUrl = async (url) => ({
      ok: url.includes('live-deal') || url.includes('unknown-seller-deal'),
      source: url.includes('autotrader') ? 'autotrader' : 'kijiji',
      url,
      final_url: url,
      http_status: 200,
      soft_404: !(url.includes('live-deal') || url.includes('unknown-seller-deal')),
      reason: (url.includes('live-deal') || url.includes('unknown-seller-deal')) ? 'live_detail_page' : 'soft_404_text',
      checked_at: '2026-07-21T12:01:00.000Z',
    });
    const result = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: listings },
      {
        repo,
        config: configWithExcludeDealers(true),
        options: { maxUrlChecks: 3 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );
    assert.equal(result.confirmed.length, 1);
    assert.equal(result.confirmed[0].id, 'live_deal');
    assert.equal(result.confirmed.every((deal) => deal.url_check.ok && deal.deal_score.is_deal), true);

    const unknownDeal = result.deals.find((d) => d.id === 'unknown_seller_deal');
    assert.ok(unknownDeal);
    assert.equal(unknownDeal.confirmed, false);
    assert.equal(unknownDeal.seller_release_passed, false);
    assert.equal(result.stats.sellerReleaseBlocked, 1);

    const paths = writeDealReports(dir, result);
    const confirmed = JSON.parse(readFileSync(paths.confirmedJsonPath, 'utf8'));
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].url_check.ok, true);
    assert.ok(confirmed[0].seller_classification);
    assert.equal(confirmed[0].seller_release_passed, true);

    const latestJson = JSON.parse(readFileSync(paths.latestJsonPath, 'utf8'));
    const unknownReport = latestJson.deals.find((d) => d.id === 'unknown_seller_deal');
    assert.ok(unknownReport);
    assert.ok(unknownReport.seller_classification);
    assert.equal(unknownReport.seller_release_passed, false);

    const latestMd = readFileSync(paths.latestMdPath, 'utf8');
    assert.ok(latestMd.includes('qualified private-seller gate'));
    assert.ok(latestMd.includes('private 95% (for_sale_by_private)'));
    assert.ok(latestMd.includes('unknown 55%'));

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('blocks confirmation when URL check database persistence fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deal-pipeline-fail-'));
    const db = openDb(join(dir, 'pipeline.sqlite'));
    const repo = new ListingRepository(db);
    const runId = 'run_url_persist_fail_test';
    repo.createRun({ id: runId, started_at: '2026-07-21T12:00:00.000Z' });
    const listing = {
      id: 'persist_fail_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/persist-fail',
      title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
      price_cents: 1200000, dedupe_key: 'vehicle:persist_fail', tier: 'alert', image_count: 3,
    };
    repo.upsertListing(listing);
    repo.saveDealScore({ listing_id: listing.id, run_id: runId, score: 85, is_deal: true });
    repo.saveValuation({
      listing_id: listing.id,
      run_id: runId,
      method: 'autotrader_asking_comps',
      estimated_value_cents: 1500000,
      currency: 'CAD',
      sample_size: 3,
      confidence: 0.75,
      evidence: validPersistedEvidence('autotrader')
    });
    repo.saveValuation({
      listing_id: listing.id,
      run_id: runId,
      method: 'kijiji_asking_comps',
      estimated_value_cents: 1600000,
      currency: 'CAD',
      sample_size: 3,
      confidence: 0.75,
      evidence: validPersistedEvidence('kijiji')
    });

    persistClassification(repo, 'persist_fail_deal', runId, 'private', 0.95);

    repo.saveUrlCheck = () => {
      throw new Error('Database write constraint check failed or SQLite disk full');
    };

    const verifyUrl = async (url) => ({
      ok: true,
      source: 'autotrader',
      url,
      final_url: url,
      http_status: 200,
      soft_404: false,
      reason: 'live_detail_page',
      checked_at: '2026-07-21T12:01:00.000Z',
    });

    const result = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: [listing] },
      {
        repo,
        config: loadConfig(),
        options: { maxUrlChecks: 1 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );

    assert.equal(result.confirmed.length, 0);
    const deal = result.deals[0];
    assert.equal(deal.confirmed, false);
    assert.equal(deal.url_check.ok, false);
    assert.equal(deal.url_check.reason, 'url_persist_failed');
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].stage, 'url_persist');
    assert.match(result.errors[0].error, /Database write constraint check failed/);

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('cannot confirm a deal score when there are fewer than two distinct persisted valuation methods', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deal-pipeline-distinct-val-'));
    const db = openDb(join(dir, 'pipeline.sqlite'));
    const repo = new ListingRepository(db);
    const runId = 'run_distinct_val_test';
    repo.createRun({ id: runId, started_at: '2026-07-21T12:00:00.000Z' });
    const listing = {
      id: 'distinct_val_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/distinct-val',
      title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
      price_cents: 1200000, dedupe_key: 'vehicle:distinct_val', tier: 'alert', image_count: 3,
    };
    repo.upsertListing(listing);
    repo.saveDealScore({ listing_id: listing.id, run_id: runId, score: 85, is_deal: true });

    repo.saveValuation({
      listing_id: listing.id,
      run_id: runId,
      method: 'autotrader_asking_comps',
      estimated_value_cents: 1500000,
      currency: 'CAD',
      sample_size: 3,
      confidence: 0.75,
      evidence: validPersistedEvidence('autotrader')
    });

    persistClassification(repo, 'distinct_val_deal', runId, 'private', 0.95);

    const verifyUrl = async (url) => ({
      ok: true,
      source: 'autotrader',
      url,
      final_url: url,
      http_status: 200,
      soft_404: false,
      reason: 'live_detail_page',
      checked_at: '2026-07-21T12:01:00.000Z',
    });

    const resultWithOneValuation = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: [listing] },
      {
        repo,
        config: loadConfig(),
        options: { maxUrlChecks: 1 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );

    assert.equal(resultWithOneValuation.confirmed.length, 0);
    assert.equal(resultWithOneValuation.deals[0].valuation_state, 'pending');

    repo.saveValuation({
      listing_id: listing.id,
      run_id: runId,
      method: 'autotrader_asking_comps',
      estimated_value_cents: 1550000,
      currency: 'CAD',
      sample_size: 3,
      confidence: 0.75,
      evidence: validPersistedEvidence('autotrader')
    });

    const resultWithDuplicateValuations = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: [listing] },
      {
        repo,
        config: loadConfig(),
        options: { maxUrlChecks: 1 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );

    assert.equal(resultWithDuplicateValuations.confirmed.length, 0);
    assert.equal(resultWithDuplicateValuations.deals[0].valuation_state, 'pending');

    repo.saveValuation({
      listing_id: listing.id,
      run_id: runId,
      method: 'kijiji_asking_comps',
      estimated_value_cents: 1600000,
      currency: 'CAD',
      sample_size: 3,
      confidence: 0.75,
      evidence: validPersistedEvidence('kijiji')
    });

    const resultWithTwoDistinctValuations = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: [listing] },
      {
        repo,
        config: loadConfig(),
        options: { maxUrlChecks: 1 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );

    assert.equal(resultWithTwoDistinctValuations.confirmed.length, 1);
    assert.equal(resultWithTwoDistinctValuations.deals[0].valuation_state, 'ready');

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('only a recorded hard_excluded extraction (not_running | parts_only) blocks confirmation; other flags never do', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deal-pipeline-hard-exclusion-'));
    const db = openDb(join(dir, 'pipeline.sqlite'));
    const repo = new ListingRepository(db);
    const runId = 'run_hard_exclusion_test';
    repo.createRun({ id: runId, started_at: '2026-07-21T12:00:00.000Z' });
    const listings = [
      {
        id: 'not_running_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/not-running-deal',
        title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
        price_cents: 1200000, dedupe_key: 'vehicle:not_running', tier: 'alert', image_count: 3,
      },
      {
        id: 'flagged_only_deal', marketplace: 'autotrader', url: 'https://www.autotrader.ca/offers/flagged-only-deal',
        title: '2018 Honda Civic', make: 'Honda', model: 'Civic', year: 2018, km: 120000,
        price_cents: 1200000, dedupe_key: 'vehicle:flagged_only', tier: 'alert', image_count: 3,
      },
    ];
    for (const listing of listings) {
      repo.upsertListing(listing);
      repo.saveDealScore({ listing_id: listing.id, run_id: runId, score: 85, is_deal: true });
      repo.saveValuation({
        listing_id: listing.id, run_id: runId, method: 'autotrader_asking_comps',
        estimated_value_cents: 1500000, currency: 'CAD', sample_size: 3, confidence: 0.75,
        evidence: validPersistedEvidence('autotrader'),
      });
      repo.saveValuation({
        listing_id: listing.id, run_id: runId, method: 'kijiji_asking_comps',
        estimated_value_cents: 1600000, currency: 'CAD', sample_size: 3, confidence: 0.75,
        evidence: validPersistedEvidence('kijiji'),
      });
      persistClassification(repo, listing.id, runId, 'private', 0.95);
    }

    // not_running_deal: a genuine hard exclusion (semantic condition layer).
    repo.saveExtractions('not_running_deal', 'intelligent', [
      { key: 'not_running', value: 'engine seized, does not run', confidence: 0.95 },
      { key: 'hard_excluded', value: 'not_running', confidence: 0.95 },
    ]);
    // flagged_only_deal: informational flags only (salvage/needs-work) — must NOT block.
    repo.saveExtractions('flagged_only_deal', 'intelligent', [
      { key: 'salvage_title', value: 'salvage title on record', confidence: 0.85 },
      { key: 'needs_work', value: 'needs some tlc', confidence: 0.6 },
    ]);

    const verifyUrl = async (url) => ({
      ok: true,
      source: 'autotrader',
      url,
      final_url: url,
      http_status: 200,
      soft_404: false,
      reason: 'live_detail_page',
      checked_at: '2026-07-21T12:01:00.000Z',
    });

    const result = await runDealPipeline(
      { runId, status: 'ok', stats: {}, errors: [], matches: listings },
      {
        repo,
        config: loadConfig(),
        options: { maxUrlChecks: 2 },
        verifyUrl,
        priceCandidates: async () => ({ processed: 0, outcomes: [], errors: [] }),
      }
    );

    const notRunning = result.deals.find((d) => d.id === 'not_running_deal');
    const flaggedOnly = result.deals.find((d) => d.id === 'flagged_only_deal');

    assert.equal(notRunning.hard_exclusion_passed, false);
    assert.equal(notRunning.hard_excluded, 'not_running');
    assert.equal(notRunning.confirmed, false);

    assert.equal(flaggedOnly.hard_exclusion_passed, true);
    assert.equal(flaggedOnly.hard_excluded, null);
    assert.equal(flaggedOnly.confirmed, true);

    assert.deepEqual(result.confirmed.map((d) => d.id), ['flagged_only_deal']);
    assert.equal(result.stats.hardExclusionBlocked, 1);

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
