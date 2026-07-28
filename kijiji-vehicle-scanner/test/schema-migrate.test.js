import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db/repo.js';

const here = dirname(fileURLToPath(import.meta.url));
const schemaSql = readFileSync(join(here, '../src/db/schema.sql'), 'utf8');

/** Column names declared in schema.sql's `listings` CREATE TABLE. */
function schemaListingColumns() {
  const body = schemaSql.match(/CREATE TABLE IF NOT EXISTS listings\s*\(([\s\S]*?)\n\);/i)?.[1];
  assert.ok(body, 'could not locate the listings CREATE TABLE in schema.sql');
  return body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('--') && !/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT)\b/i.test(l))
    .map((l) => l.split(/\s+/)[0])
    .filter(Boolean);
}

const tmpDb = () => join(mkdtempSync(join(tmpdir(), 'schema-migrate-')), 'test.sqlite');

/**
 * Build a database representing the schema *before* `omit` was introduced: the real
 * schema.sql with those column declarations (and any index over them) stripped out.
 * Derived from schema.sql rather than hardcoded so the fixture cannot go stale, and
 * so every other column and index still exists for openDb() to run against.
 */
function legacyDb(omit) {
  const stripped = schemaSql
    .split('\n')
    .filter((line) => {
      const col = line.trim().split(/\s+/)[0]?.replace(/,$/, '');
      if (/^CREATE (UNIQUE )?INDEX/i.test(line.trim())) {
        return !omit.some((c) => new RegExp(`\\b${c}\\b`).test(line));
      }
      return !omit.includes(col);
    })
    .join('\n')
    // The last surviving column now carries a trailing comma. Comment lines often sit
    // between it and the closing `);`, so skip over those when removing it.
    .replace(/,((?:[ \t]*(?:--[^\n]*)?\n)*[ \t]*\);)/g, '$1');

  const path = tmpDb();
  const db = new DatabaseSync(path);
  db.exec(stripped);
  db.close();
  return path;
}

describe('listings schema migration', () => {
  // The bug this guards: schema.sql runs as CREATE TABLE IF NOT EXISTS, so columns
  // added there never reach a database that already exists. data/kijiji.sqlite is
  // long-lived and IS the scan's working copy, so a column in schema.sql but not in
  // repo.js's migrate() throws "table listings has no column named X" on every
  // insert — on real machines only. Tests that start from an empty file take the
  // CREATE TABLE path and stay green, which is exactly how model_source shipped and
  // silently zeroed a scan's writes.
  it('migrate() brings a pre-existing database up to the full schema.sql column set', () => {
    const expected = schemaListingColumns();
    const added = ['marketplace', 'dedupe_key', 'vehicle_key', 'model_source',
      'delisted_at', 'delisted_reason', 'dead_strikes', 'last_checked_at'];

    const db = openDb(legacyDb(added));
    const actual = db.prepare('PRAGMA table_info(listings)').all().map((c) => c.name);

    const missing = expected.filter((c) => !actual.includes(c));
    assert.deepEqual(
      missing,
      [],
      `schema.sql declares ${missing.join(', ')} but migrate() does not add them — ` +
        'add each to ADDED_LISTING_COLUMNS in src/db/repo.js'
    );
  });

  it('migrate() is idempotent — reopening an already-current database is a no-op', () => {
    const path = tmpDb();
    const first = openDb(path);
    const before = first.prepare('PRAGMA table_info(listings)').all().map((c) => c.name);
    first.close();

    const second = openDb(path);
    const after = second.prepare('PRAGMA table_info(listings)').all().map((c) => c.name);
    assert.deepEqual(after, before);
  });

  it('the columns the scan writes all survive a migration from an old database', () => {
    // Guards the specific columns whose absence broke the 2026-07-24 scan.
    const broke = ['model_source', 'delisted_at', 'delisted_reason', 'dead_strikes', 'last_checked_at'];
    const cols = openDb(legacyDb(broke)).prepare('PRAGMA table_info(listings)').all().map((c) => c.name);
    for (const c of broke) {
      assert.ok(cols.includes(c), `migrate() did not add ${c}`);
    }
  });
});
