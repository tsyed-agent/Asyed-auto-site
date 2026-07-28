import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, ListingRepository } from '../src/db/repo.js';
import { runDedupe } from '../src/core/dedupe-pass.js';

const copiedDescription = 'Well maintained 2015 Honda Civic EX, black, automatic, no accidents, safetied, certified, drives great.';

function listing(id, over = {}) {
  return {
    id,
    marketplace: 'kijiji',
    url: `https://www.kijiji.ca/v-cars/toronto/civic/${id}`,
    title: '2015 Honda Civic EX',
    description_text: copiedDescription,
    make: 'Honda', model: 'Civic', trim: 'EX', year: 2015, km: 152300,
    price_cents: 1200000, color: 'Black', body_type: 'Sedan', transmission: 'Automatic',
    location_name: 'Toronto', image_count: 6,
    ...over,
  };
}

describe('runDedupe', () => {
  let dir;
  let repo;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'kijiji-dedupe-'));
    repo = new ListingRepository(openDb(join(dir, 'd.sqlite')));
    repo.upsertListing(listing('k1'));
    repo.upsertListing(listing('k1b', { km: 152600, price_cents: 1150000 })); // repost, price drop
    repo.upsertListing(listing('k2', { // genuinely different car
      id: 'k2', color: 'Silver', trim: 'LX', km: 98000,
      title: '2015 Honda Civic LX', description_text: 'Silver LX, lady driven, winter tires, low kms, non smoker.',
    }));
  });

  it('assigns vehicle keys, groups the repost, and keeps the distinct car separate', () => {
    const r = runDedupe(repo);
    assert.equal(r.listings, 3);
    assert.equal(r.vehicles, 2, 'repost pair + one distinct car → 2 vehicles');
    assert.equal(r.duplicateGroups, 1);
    assert.equal(r.vehicleKeysUpdated, 3, 'all three get a key on first run');

    const key = (id) => repo.db.prepare('SELECT vehicle_key FROM listings WHERE id = ?').get(id).vehicle_key;
    assert.ok(key('k1'));
    assert.equal(key('k1'), key('k1b'), 'repost shares a vehicle_key');
    assert.notEqual(key('k1'), key('k2'), 'distinct car has its own vehicle_key');
  });

  it('is idempotent — a second run writes no vehicle_key changes (delta writes)', () => {
    const r = runDedupe(repo);
    assert.equal(r.vehicleKeysUpdated, 0, 'nothing changed, so nothing rewritten');
    assert.equal(r.vehicles, 2);
  });

  it('records an explainable match link for the repost pair', () => {
    const link = repo.db
      .prepare(`SELECT * FROM listing_links WHERE decision = 'match' AND (listing_a IN ('k1','k1b') AND listing_b IN ('k1','k1b'))`)
      .get();
    assert.ok(link, 'a match link between the repost pair exists');
    assert.ok(link.match_prob >= 0.95);
    assert.ok(link.vehicle_key);
  });

  it('cleanup', () => {
    repo.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
