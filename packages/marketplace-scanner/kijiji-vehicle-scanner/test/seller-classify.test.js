import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifySeller,
  isSellerClassification,
  meetsPrivateConfidence,
  resolveSellerClassification,
  SELLER_CLASSIFICATIONS,
} from '../src/seller/classify.js';

describe('seller classification', () => {
  it('classifies Kijiji commercial profile evidence as dealer', () => {
    const result = classifySeller({
      is_dealer: true,
      seller: { __typename: 'CommercialProfileV2', user_type: 'PV_DEALER' },
    });
    assert.equal(result.classification, 'dealer');
    assert.equal(result.confidence, 1);
    assert.equal(result.private_confidence, 0);
    assert.ok(result.reason_codes.includes('commercial_profile'));
  });

  it('classifies Kijiji standard owner evidence as private', () => {
    const result = classifySeller({
      for_sale_by: 'Owner',
      seller: { __typename: 'StandardProfileV2' },
    });
    assert.equal(result.classification, 'private');
    assert.equal(result.private_confidence, 0.95);
    assert.equal(result.conflict, false);
  });

  it('classifies AutoTrader FSBO evidence as private', () => {
    const result = classifySeller({ seller_type: 'FSBO', seller: { user_type: 'FSBO' } });
    assert.equal(result.classification, 'private');
    assert.equal(result.confidence, 0.95);
  });

  it('fails closed when strong dealer and private signals conflict', () => {
    const result = classifySeller({ is_dealer: true, for_sale_by: 'owner' });
    assert.deepEqual(
      { classification: result.classification, confidence: result.confidence, private: result.private_confidence, conflict: result.conflict },
      { classification: 'unknown', confidence: 0.5, private: 0.5, conflict: true }
    );
  });

  it('does not promote a parser default of is_dealer false', () => {
    const result = classifySeller({ is_dealer: false });
    assert.equal(result.classification, 'unknown');
    assert.equal(result.confidence, 0.55);
    assert.equal(result.private_confidence, 0.55);
  });

  it('returns evidence-free unknown without inventing signals', () => {
    assert.deepEqual(classifySeller({}), {
      classification: 'unknown',
      confidence: 0,
      private_confidence: 0,
      conflict: false,
      reason_codes: [],
      signals: [],
    });
  });

  it('uses source-native dealer and private image channels', () => {
    const dealer = classifySeller({ images: [{ url: 'https://cdn.example/ca-prod-dealer-ads/a.jpg' }] });
    const privateSeller = classifySeller({ raw: { photos: ['https://cdn.example/ca-prod-fsbo-ads/b.jpg'] } });
    assert.equal(dealer.classification, 'dealer');
    assert.equal(dealer.confidence, 0.9);
    assert.equal(privateSeller.classification, 'private');
    assert.equal(privateSeller.private_confidence, 0.9);
  });

  it('handles cyclic and overly deep data within fixed traversal bounds', () => {
    const cyclic = { is_dealer: false };
    cyclic.self = cyclic;
    cyclic.deep = { next: { next: { next: { next: { for_sale_by: 'owner' } } } } };
    const result = classifySeller(cyclic);
    assert.equal(result.classification, 'unknown');
    assert.equal(result.private_confidence, 0.55);
  });

  it('accepts evidence at depth five and ignores evidence at depth six', () => {
    const atFive = { a: { b: { c: { d: { for_sale_by: 'owner' } } } } };
    const atSix = { a: { b: { c: { d: { e: { for_sale_by: 'owner' } } } } } };
    assert.equal(classifySeller(atFive).classification, 'private');
    assert.equal(classifySeller(atSix).classification, 'unknown');
  });

  it('stops after one hundred inspected values', () => {
    const listing = Object.fromEntries(
      Array.from({ length: 100 }, (_, index) => [`a${String(index).padStart(3, '0')}`, index])
    );
    listing.for_sale_by = 'owner';
    assert.equal(classifySeller(listing).classification, 'unknown');
  });

  it('lets strong dealer evidence override weak parser-default private evidence', () => {
    const result = classifySeller({ is_dealer: false, seller_type: 'commercial' });
    assert.equal(result.classification, 'dealer');
    assert.equal(result.conflict, false);
    assert.equal(result.private_confidence, 0);
  });

  it('does not accept image-channel text from unstructured fields', () => {
    const result = classifySeller({
      description: 'https://cdn.example/ca-prod-fsbo-ads/spoof.jpg',
    });
    assert.equal(result.classification, 'unknown');
    assert.deepEqual(result.reason_codes, []);
  });

  it('does not treat empty website or logo placeholders as dealer evidence', () => {
    const result = classifySeller({ seller: { website: {}, logo: [] } });
    assert.equal(result.classification, 'unknown');
    assert.deepEqual(result.reason_codes, []);
  });

  it('is deterministic and deduplicates reason codes', () => {
    const listing = { for_sale_by: 'owner', seller: { seller_type: 'private', user_type: 'FSBO' } };
    const first = classifySeller(listing);
    assert.deepEqual(classifySeller(listing), first);
    assert.equal(new Set(first.reason_codes).size, first.reason_codes.length);
  });

  it('enforces valid private release thresholds', () => {
    const privateSeller = classifySeller({ for_sale_by: 'owner' });
    const conflict = classifySeller({ is_dealer: true, for_sale_by: 'owner' });
    assert.equal(meetsPrivateConfidence(privateSeller, 0.95), true);
    assert.equal(meetsPrivateConfidence(privateSeller, 0.951), false);
    assert.equal(meetsPrivateConfidence(conflict, 0.5), false);
    for (const threshold of [-1, 1.1, NaN, Infinity, undefined]) {
      assert.equal(meetsPrivateConfidence(privateSeller, threshold), false);
    }
    assert.equal(SELLER_CLASSIFICATIONS.UNKNOWN, 'unknown');
  });

  it('rejects partial stored classifications and recomputes from structured evidence', () => {
    const partial = { classification: 'private', private_confidence: 1, conflict: false };
    assert.equal(isSellerClassification(partial), false);
    assert.equal(meetsPrivateConfidence(partial, 0.6), false);
    const resolved = resolveSellerClassification({
      is_dealer: true,
      seller_classification: partial,
    });
    assert.equal(resolved.classification, 'dealer');
  });

  it('ignores names, descriptions, price, location, and listing counts', () => {
    const result = classifySeller({
      title: 'Dealer liquidation',
      description: 'private owner dealer sale',
      price: 1,
      location: 'Dealer Road',
      seller: { name: 'Toronto Motors', listing_count: 999 },
    });
    assert.equal(result.classification, 'unknown');
    assert.deepEqual(result.reason_codes, []);
  });
});
