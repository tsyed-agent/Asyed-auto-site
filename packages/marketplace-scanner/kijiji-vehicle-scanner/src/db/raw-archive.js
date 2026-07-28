import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';

import { openDb } from './repo.js';
import { HEAVY_LISTING_COLUMNS } from './d1-sync.js';

/**
 * Export raw scrape payloads to a gzipped NDJSON file so they can be archived
 * for free on GitHub Releases. These columns are excluded from the D1 sync
 * (see HEAVY_LISTING_COLUMNS) — this archive is their durable home once the
 * ephemeral CI runner is gone. One JSON object per line:
 *   { id, url, updated_at, raw_search_json, raw_detail_json, description_html }
 *
 * Pass `since = null` to export every listing (one-time backfill); otherwise
 * only rows whose updated_at >= since, matching the d1-push watermark so each
 * run archives exactly what it scraped.
 */
export async function exportRawArchive({ dbPath, outDir, since = null } = {}) {
  if (!existsSync(dbPath)) throw new Error(`Local DB not found: ${dbPath}`);
  mkdirSync(outDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outPath = join(outDir, `raw-archive-${stamp}.ndjson.gz`);

  const db = openDb(dbPath);
  try {
    const cols = ['id', 'url', 'updated_at', ...HEAVY_LISTING_COLUMNS];
    const nonEmpty = HEAVY_LISTING_COLUMNS.map((c) => `${c} IS NOT NULL`).join(' OR ');
    const where = since
      ? `WHERE updated_at >= @since AND (${nonEmpty})`
      : `WHERE ${nonEmpty}`;
    const rows = db.prepare(`SELECT ${cols.join(', ')} FROM listings ${where}`).all(since ? { since } : {});

    if (!rows.length) {
      return { archived: 0, since: since || 'full', outPath: null };
    }

    const lines = Readable.from((function* () {
      for (const row of rows) yield `${JSON.stringify(row)}\n`;
    })());
    await pipeline(lines, createGzip({ level: 9 }), createWriteStream(outPath));

    return { archived: rows.length, since: since || 'full', outPath };
  } finally {
    db.close();
  }
}
