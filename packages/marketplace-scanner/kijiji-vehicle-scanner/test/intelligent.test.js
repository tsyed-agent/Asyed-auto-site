import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractFromListing } from '../src/extract/intelligent.js';
import { evaluateListing } from '../src/core/filters.js';
import { loadConfig } from '../src/core/config.js';

function findRow(rows, key) {
  return rows.find((r) => r.key === key);
}

describe('extractFromListing — explicit seller tagging (dealers tracked, not hidden)', () => {
  it('always emits a seller_class row, even with no seller evidence at all', () => {
    const rows = extractFromListing({ title: '2018 Honda Civic', description_text: 'Clean car.' });
    const sellerClass = findRow(rows, 'seller_class');
    assert.ok(sellerClass, 'seller_class row missing');
    assert.equal(sellerClass.value, 'unknown');
  });

  it('tags a dealer listing as dealer using resolveSellerClassification as the source of truth', () => {
    const rows = extractFromListing({
      title: '2019 Toyota RAV4',
      description_text: 'Certified pre-owned, warranty included.',
      is_dealer: true,
      for_sale_by: 'Dealer',
      seller: { seller_type: 'COMMERCIAL' },
    });
    const sellerClass = findRow(rows, 'seller_class');
    assert.equal(sellerClass.value, 'dealer');
    assert.ok(sellerClass.confidence >= 0.8);
  });

  it('tags a private listing as private', () => {
    const rows = extractFromListing({
      title: '2017 Mazda CX-5',
      description_text: 'One owner, selling myself.',
      is_dealer: false,
      for_sale_by: 'Owner',
      seller: { seller_type: 'FSBO' },
    });
    const sellerClass = findRow(rows, 'seller_class');
    assert.equal(sellerClass.value, 'private');
  });

  it('tags an ambiguous listing (no usable signals) as unknown', () => {
    const rows = extractFromListing({
      title: '2016 Ford Escape',
      description_text: 'Great condition, low km.',
    });
    const sellerClass = findRow(rows, 'seller_class');
    assert.equal(sellerClass.value, 'unknown');
  });

  it('respects a precomputed seller_classification (resolveSellerClassification short-circuits on a valid shape)', () => {
    const rows = extractFromListing({
      title: '2018 Honda Civic',
      description_text: 'Clean car.',
      seller_classification: {
        classification: 'dealer',
        confidence: 1,
        private_confidence: 0,
        conflict: false,
        reason_codes: ['commercial_profile'],
        signals: [],
      },
    });
    assert.equal(findRow(rows, 'seller_class').value, 'dealer');
  });
});

describe('extractFromListing — semantic condition wiring', () => {
  it('emits informational flag rows without a hard_excluded summary row', () => {
    const rows = extractFromListing({
      title: '2015 Honda Civic',
      description_text: 'Salvage title, priced to sell, runs and drives great.',
    });
    assert.ok(findRow(rows, 'salvage_title'));
    assert.equal(findRow(rows, 'hard_excluded'), undefined);
    assert.equal(findRow(rows, 'not_running'), undefined);
  });

  it('emits hard exclusion rows plus a hard_excluded summary row naming the strongest conviction', () => {
    const rows = extractFromListing({
      title: '2015 Honda Civic',
      description_text: 'For parts only, does not run, no title.',
    });
    assert.ok(findRow(rows, 'parts_only'));
    assert.ok(findRow(rows, 'not_running'));
    const summary = findRow(rows, 'hard_excluded');
    assert.ok(summary);
    assert.ok(['parts_only', 'not_running'].includes(summary.value));
  });

  it('a clean, unremarkable listing gets no condition rows at all', () => {
    const rows = extractFromListing({
      title: '2018 Honda Civic LX',
      description_text: 'One owner, no accidents, clean title, runs and drives great.',
    });
    const conditionKeys = ['salvage_title', 'rebuilt_title', 'branded_title', 'write_off', 'as_is',
      'flood_damage', 'accident_damaged', 'frame_damage', 'needs_work', 'project_car', 'no_safety',
      'lemon', 'irreparable', 'not_running', 'parts_only', 'hard_excluded'];
    for (const key of conditionKeys) assert.equal(findRow(rows, key), undefined, `unexpected ${key} row`);
  });
});

describe('evaluateListing — dealer listings pass through under the production policy', () => {
  it('a dealer listing is not discarded by the real config/deal_policy.json (dealers tracked, not excluded)', () => {
    const config = loadConfig();
    const civic = config.models.find((m) => m.make === 'Honda' && m.model === 'Civic');
    const verdict = evaluateListing(
      {
        title: '2018 Honda Civic LX',
        description: 'Certified pre-owned, dealer warranty included.',
        priceNumeric: 17790,
        year: 2018,
        km: 100965,
        is_dealer: true,
        for_sale_by: 'Dealer',
        seller: { seller_type: 'COMMERCIAL' },
      },
      civic,
      config
    );
    assert.equal(verdict.ok, true);
    assert.equal(verdict.seller_classification.classification, 'dealer');
  });
});
