import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db/repo.js';
import { importMarketplaceFromDb } from '../src/db/import.js';

function insertListing(db, { id, marketplace, updatedAt, title = `${marketplace} ${id}` }) {
  db.prepare(`
    INSERT INTO listings (
      id, marketplace, url, title, first_seen_at, last_seen_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    marketplace,
    `https://example.test/${id}`,
    title,
    '2026-07-28T00:00:00.000Z',
    updatedAt,
    updatedAt
  );
}

describe('importMarketplaceFromDb', () => {
  it('idempotently imports only the requested marketplace and its dependent rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marketplace-import-'));
    const sourcePath = join(dir, 'source.sqlite');
    const targetPath = join(dir, 'target.sqlite');

    try {
      const source = openDb(sourcePath);
      insertListing(source, {
        id: 'fb_100',
        marketplace: 'facebook',
        updatedAt: '2026-07-28T02:00:00.000Z',
      });
      insertListing(source, {
        id: 'at_200',
        marketplace: 'autotrader',
        updatedAt: '2026-07-28T02:00:00.000Z',
      });
      source.prepare(`
        INSERT INTO listing_images (listing_id, position, url)
        VALUES ('fb_100', 0, 'https://images.test/fb_100.jpg')
      `).run();
      source.prepare(`
        INSERT INTO extractions (
          listing_id, extractor, key, value, confidence, created_at
        ) VALUES (
          'fb_100', 'intelligent', 'seller_class', 'private', 0.9,
          '2026-07-28T02:00:00.000Z'
        )
      `).run();
      source.prepare(`
        INSERT INTO listing_attributes (listing_id, canonical_name, name, value)
        VALUES ('fb_100', 'vehicle_trim', 'Trim', 'LX')
      `).run();
      source.prepare(`
        INSERT INTO scrape_runs (id, started_at, finished_at, status, location)
        VALUES (
          'fb_run_1', '2026-07-28T01:00:00.000Z', '2026-07-28T02:00:00.000Z',
          'ok', 'Toronto / GTA'
        )
      `).run();
      source.prepare(`
        INSERT INTO seller_classifications (
          listing_id, run_id, classification, confidence, private_confidence,
          conflict, reason_codes_json, signals_json, classified_at
        ) VALUES (
          'fb_100', 'fb_run_1', 'private', 0.9, 0.9, 0, '[]', '[]',
          '2026-07-28T02:00:00.000Z'
        )
      `).run();
      source.close();

      openDb(targetPath).close();

      const first = importMarketplaceFromDb({
        sourcePath,
        targetPath,
        marketplace: 'facebook',
      });
      const second = importMarketplaceFromDb({
        sourcePath,
        targetPath,
        marketplace: 'facebook',
      });

      assert.deepEqual(first, {
        marketplace: 'facebook',
        sourceListings: 1,
        targetListingsBefore: 0,
        targetListingsAfter: 1,
        imagesAfter: 1,
        attributesAfter: 1,
        extractionsAfter: 1,
        classificationsAfter: 1,
        referencedRuns: 1,
      });
      assert.deepEqual(second, {
        marketplace: 'facebook',
        sourceListings: 1,
        targetListingsBefore: 1,
        targetListingsAfter: 1,
        imagesAfter: 1,
        attributesAfter: 1,
        extractionsAfter: 1,
        classificationsAfter: 1,
        referencedRuns: 1,
      });

      const target = openDb(targetPath);
      assert.equal(target.prepare(`SELECT COUNT(*) n FROM listings`).get().n, 1);
      assert.equal(
        target.prepare(`SELECT COUNT(*) n FROM listings WHERE marketplace = 'autotrader'`).get().n,
        0
      );
      target.close();

      const unchangedSource = openDb(sourcePath);
      assert.equal(unchangedSource.prepare(`SELECT COUNT(*) n FROM listings`).get().n, 2);
      unchangedSource.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not let an older source snapshot overwrite newer target listing fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'marketplace-import-newer-target-'));
    const sourcePath = join(dir, 'source.sqlite');
    const targetPath = join(dir, 'target.sqlite');

    try {
      const source = openDb(sourcePath);
      insertListing(source, {
        id: 'fb_100',
        marketplace: 'facebook',
        updatedAt: '2026-07-28T02:00:00.000Z',
        title: 'Older Mac title',
      });
      source.close();

      const target = openDb(targetPath);
      insertListing(target, {
        id: 'fb_100',
        marketplace: 'facebook',
        updatedAt: '2026-07-28T03:00:00.000Z',
        title: 'Newer OpenClaw title',
      });
      target.close();

      importMarketplaceFromDb({
        sourcePath,
        targetPath,
        marketplace: 'facebook',
      });

      const checked = openDb(targetPath);
      const row = checked.prepare(
        'SELECT title, updated_at, last_seen_at FROM listings WHERE id = ?'
      ).get('fb_100');
      assert.equal(row.title, 'Newer OpenClaw title');
      assert.equal(row.updated_at, '2026-07-28T03:00:00.000Z');
      checked.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
