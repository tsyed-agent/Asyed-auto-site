import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, ListingRepository } from '../src/db/repo.js';
import { pushToD1 } from '../src/db/d1-sync.js';

describe('D1 push resilience', () => {
  let dir;
  let dbPath;
  let callsPath;
  let originalPath;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'd1-sync-resilience-'));
    dbPath = join(dir, 'listings.sqlite');
    callsPath = join(dir, 'wrangler-calls.log');

    const repo = new ListingRepository(openDb(dbPath));
    repo.upsertListing({
      id: 'listing-1',
      url: 'https://example.test/listing-1',
      title: 'Test vehicle',
      updated_at: '2026-07-28T12:00:00.000Z',
    });
    repo.db.close();

    const binDir = join(dir, 'bin');
    mkdirSync(binDir);
    const fakeNpx = join(binDir, 'npx');
    writeFileSync(
      fakeNpx,
      `#!/bin/sh
printf '%s\\n' "$*" >> "$KVS_FAKE_NPX_CALLS"
if [ "$KVS_FAKE_NPX_MODE" = "auth-fail" ]; then
  echo "SQLITE_ERROR: simulated authentication failure" >&2
  exit 1
fi
if [ "$KVS_FAKE_NPX_MODE" = "slow-success" ]; then
  case "$*" in
    *--file=*) sleep 0.25 ;;
  esac
fi
if [ "$KVS_FAKE_NPX_MODE" = "write-outage" ]; then
  case "$*" in
    *--file=*)
      echo "fetch failed: simulated D1 outage"
      exit 1
      ;;
  esac
fi
if [ "$KVS_FAKE_NPX_MODE" = "capture-sql" ]; then
  for arg in "$@"; do
    case "$arg" in
      --file=*) sed 's/^/SQL: /' "\${arg#--file=}" >> "$KVS_FAKE_SQL_CAPTURE" ;;
    esac
  done
fi
exit 0
`
    );
    chmodSync(fakeNpx, 0o755);

    originalPath = process.env.PATH;
    process.env.PATH = `${binDir}:${originalPath}`;
    process.env.KVS_FAKE_NPX_CALLS = callsPath;
  });

  afterEach(() => {
    process.env.PATH = originalPath;
    delete process.env.KVS_FAKE_NPX_CALLS;
    delete process.env.KVS_FAKE_NPX_MODE;
    delete process.env.KVS_FAKE_SQL_CAPTURE;
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails authentication preflight before attempting a write batch', () => {
    process.env.KVS_FAKE_NPX_MODE = 'auth-fail';

    assert.throws(
      () => pushToD1({ dbPath, dbName: 'test-db' }),
      /D1 preflight failed/
    );

    const calls = readFileSync(callsPath, 'utf8').trim().split('\n');
    assert.equal(calls.length, 1);
    assert.match(calls[0], /d1 execute test-db --remote --command SELECT 1;/);
    assert.doesNotMatch(calls[0], /--file=/);
  });

  it('stops a push when its total time budget is exhausted', () => {
    process.env.KVS_FAKE_NPX_MODE = 'slow-success';
    const startedAt = Date.now();

    assert.throws(
      () => pushToD1({
        dbPath,
        dbName: 'test-db',
        chunkSize: 1,
        maxDurationMs: 500,
      }),
      /time budget/
    );

    assert.ok(Date.now() - startedAt < 1_000);
  });

  it('bounds retries for a failed write batch', () => {
    process.env.KVS_FAKE_NPX_MODE = 'write-outage';
    const startedAt = Date.now();

    assert.throws(
      () => pushToD1({
        dbPath,
        dbName: 'test-db',
        batchAttempts: 2,
        retryDelayMs: 0,
        maxDurationMs: 5_000,
      }),
      /1\/1 attempted batches failed/
    );

    const calls = readFileSync(callsPath, 'utf8').trim().split('\n');
    assert.equal(calls.length, 3);
    assert.ok(Date.now() - startedAt < 1_000);
  });

  it('keeps listing publication idempotent and never deletes listing rows', () => {
    const capturePath = join(dir, 'captured.sql');
    process.env.KVS_FAKE_NPX_MODE = 'capture-sql';
    process.env.KVS_FAKE_SQL_CAPTURE = capturePath;

    const result = pushToD1({ dbPath, dbName: 'test-db' });
    const sql = readFileSync(capturePath, 'utf8');

    assert.equal(result.pushed, true);
    assert.match(sql, /INSERT INTO listings .+ ON CONFLICT\(id\) DO UPDATE SET/);
    assert.doesNotMatch(sql, /DELETE FROM listings\b/);
  });

  it('publishes a lightweight unchanged sighting without refreshing child rows', () => {
    const capturePath = join(dir, 'captured-sighting.sql');
    process.env.KVS_FAKE_NPX_MODE = 'capture-sql';
    process.env.KVS_FAKE_SQL_CAPTURE = capturePath;
    const db = openDb(dbPath);
    db.prepare(
      `UPDATE listings
       SET updated_at = '2026-07-20T00:00:00.000Z',
           last_seen_at = '2026-07-28T12:00:00.000Z'
       WHERE id = 'listing-1'`
    ).run();
    db.close();

    pushToD1({
      dbPath,
      dbName: 'test-db',
      since: '2026-07-27T00:00:00.000Z',
    });
    const sql = readFileSync(capturePath, 'utf8');

    assert.match(sql, /INSERT INTO listings /);
    assert.doesNotMatch(sql, /DELETE FROM listing_(images|attributes)/);
  });
});
