import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  paginateExhaustive,
  computePageStats,
  resolveListingAgeMs,
  resolveMaxAgeDays,
  searchStatsKey,
  resolveCheckpointConfig,
  shouldCheckpoint,
  runCheckpoint,
} from '../src/core/orchestrator.js';
import { openDb, ListingRepository } from '../src/db/repo.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-07-22T12:00:00.000Z');

function fakeCircuit() {
  return {
    open: false,
    canExecute() { return !this.open; },
    recordSuccess() {},
    recordFailure() { this.open = true; },
    status() { return { state: this.open ? 'open' : 'closed' }; },
  };
}

function stub(id, url, extra = {}) {
  return { id, url, is_dealer: false, ...extra };
}

function fakeKijijiClient(pagesById) {
  return {
    requestCount: 0,
    calls: [],
    async searchPage(searchDef, slug, pageNum) {
      this.requestCount += 1;
      this.calls.push(pageNum);
      const listings = pagesById[pageNum] || [];
      return { url: `https://kijiji.example/${pageNum}`, listings, rawCount: listings.length };
    },
  };
}

/** Fake repo exposing only the bulk lookup paginateExhaustive/computePageStats
 * need — id -> { posted_at, first_seen_at } for ids already "known" from a
 * prior run. */
function fakeRepo(knownById) {
  return {
    getListingSyncMeta(ids) {
      const map = new Map();
      for (const id of ids || []) {
        if (knownById[id]) map.set(id, knownById[id]);
      }
      return map;
    },
  };
}

function baseCtx({ kijiji, repo, cutoffAt, stats, candidateMap }) {
  return {
    kijiji,
    autotrader: { requestCount: 0 },
    facebook: { requestCount: 0 },
    excludeDealers: false,
    smoke: false,
    d: { max_wall_ms: 10 * 60 * 1000, max_requests: 20000 },
    started: Date.now(),
    circuit: fakeCircuit(),
    stats: stats || { dealersExcluded: 0, circuitOpens: 0 },
    errors: [],
    candidateMap: candidateMap || new Map(),
    repo,
    cutoffAt,
  };
}

describe('resolveMaxAgeDays', () => {
  it('treats 0/null/undefined/negative as disabled (0)', () => {
    assert.equal(resolveMaxAgeDays(0), 0);
    assert.equal(resolveMaxAgeDays(null), 0);
    assert.equal(resolveMaxAgeDays(undefined), 0);
    assert.equal(resolveMaxAgeDays(-5), 0);
  });
  it('keeps a positive number as the cutoff in days', () => {
    assert.equal(resolveMaxAgeDays(14), 14);
    assert.equal(resolveMaxAgeDays('14'), 14);
  });
});

describe('resolveListingAgeMs', () => {
  it('prefers the stub card-level date over any DB fallback', () => {
    const stubWithDate = { posted_at: '2026-07-20T00:00:00.000Z' };
    const dbMeta = { posted_at: '2020-01-01T00:00:00.000Z' };
    assert.equal(resolveListingAgeMs(stubWithDate, dbMeta), Date.parse('2026-07-20T00:00:00.000Z'));
  });
  it('falls back to DB posted_at/first_seen_at when the card has no date', () => {
    const bare = { id: 'x' };
    assert.equal(resolveListingAgeMs(bare, { posted_at: '2026-07-15T00:00:00.000Z' }), Date.parse('2026-07-15T00:00:00.000Z'));
    assert.equal(
      resolveListingAgeMs(bare, { posted_at: null, first_seen_at: '2026-07-01T00:00:00.000Z' }),
      Date.parse('2026-07-01T00:00:00.000Z')
    );
  });
  it('returns null when genuinely unknown — never treats it as old', () => {
    assert.equal(resolveListingAgeMs({ id: 'x' }, null), null);
    assert.equal(resolveListingAgeMs({ id: 'x' }, undefined), null);
  });
});

describe('computePageStats — new-vs-known and freshness counts (work item 4)', () => {
  it('counts new (not in DB) vs known, and fresh vs stale against a cutoff', () => {
    const repo = fakeRepo({
      old1: { posted_at: '2020-01-01T00:00:00.000Z' },
    });
    const page = {
      listings: [
        stub('new1', 'u1', { posted_at: '2026-07-22T00:00:00.000Z' }), // new to DB, fresh
        stub('old1', 'u2'), // known to DB, stale (from dbMeta)
        stub('unknown1', 'u3'), // new to DB, no date anywhere -> unknown age
      ],
    };
    const cutoffAt = NOW - 3 * DAY_MS;
    const result = computePageStats(page, { repo, cutoffAt });
    assert.equal(result.total, 3);
    assert.equal(result.newCount, 2); // new1, unknown1
    assert.equal(result.knownAgeCount, 2); // new1 (card date), old1 (db date)
    assert.equal(result.freshCount, 1); // only new1 clears the cutoff
  });

  it('with no cutoff active, freshCount mirrors knownAgeCount', () => {
    const page = { listings: [stub('a', 'u1', { posted_at: '2026-07-20T00:00:00.000Z' }), stub('b', 'u2')] };
    const result = computePageStats(page, { repo: null, cutoffAt: null });
    assert.equal(result.knownAgeCount, 1);
    assert.equal(result.freshCount, 1);
  });

  it('works with no repo at all (every listing counts as new)', () => {
    const page = { listings: [stub('a', 'u1'), stub('b', 'u2')] };
    const result = computePageStats(page, {});
    assert.equal(result.newCount, 2);
  });
});

describe('ListingRepository#getListingSyncMeta — real SQLite (bulk "known to DB" lookup for work item 4)', () => {
  let repo;

  before(() => {
    const dir = mkdtempSync(join(tmpdir(), 'kijiji-freshness-'));
    const db = openDb(join(dir, 't.sqlite'));
    repo = new ListingRepository(db);
    repo.upsertListing({
      id: 'known1',
      url: 'https://kijiji.example/known1',
      title: 'Known listing',
      posted_at: '2026-07-01T00:00:00.000Z',
    });
  });

  it('returns posted_at/first_seen_at for ids already in the DB and omits unknown ids', () => {
    const map = repo.getListingSyncMeta(['known1', 'brand-new-id']);
    assert.equal(map.has('known1'), true);
    assert.equal(map.get('known1').posted_at, '2026-07-01T00:00:00.000Z');
    assert.equal(map.has('brand-new-id'), false);
  });

  it('returns an empty Map for an empty/absent id list without querying', () => {
    assert.equal(repo.getListingSyncMeta([]).size, 0);
    assert.equal(repo.getListingSyncMeta(undefined).size, 0);
  });
});

describe('searchStatsKey', () => {
  it('strips the trailing |pN so every page of a search shares one bucket', () => {
    assert.equal(searchStatsKey({ key: 'kijiji|broad|Honda_Civic|gta|p1' }), 'kijiji|broad|Honda_Civic|gta');
    assert.equal(searchStatsKey({ key: 'kijiji|broad|Honda_Civic|gta|p12' }), 'kijiji|broad|Honda_Civic|gta');
  });
});

describe('paginateExhaustive — freshness cutoff (work item 3)', () => {
  it('stops once a fetched page has zero fresh listings out of a known-age set', async () => {
    const cutoffAt = NOW - 3 * DAY_MS; // last 3 days
    const kijiji = fakeKijijiClient({
      1: [
        stub('k1', 'https://k/1', { posted_at: new Date(NOW - 1 * DAY_MS).toISOString() }), // fresh
        stub('k2', 'https://k/2', { posted_at: new Date(NOW - 2 * DAY_MS).toISOString() }), // fresh
      ],
      2: [
        stub('k3', 'https://k/3', { posted_at: new Date(NOW - 10 * DAY_MS).toISOString() }), // stale
        stub('k4', 'https://k/4', { posted_at: new Date(NOW - 20 * DAY_MS).toISOString() }), // stale
      ],
      3: [stub('k5', 'https://k/5')], // must never be requested
    });
    const task = { key: 'kijiji|broad|Honda_Civic|gta|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, repo: fakeRepo({}), cutoffAt, candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(kijiji.calls.join(','), '1,2'); // page 3 never fetched
    assert.equal(result.stopReason, 'cutoff');
    assert.equal(result.pageStats.length, 2);
    assert.equal(result.pageStats[0].freshCount, 2);
    assert.equal(result.pageStats[1].freshCount, 0);
    assert.equal(result.pageStats[1].knownAgeCount, 2);
  });

  it('does NOT stop on a page whose ages are all unknown — fails open', async () => {
    const cutoffAt = NOW - 3 * DAY_MS;
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1', { posted_at: new Date(NOW - 1 * DAY_MS).toISOString() })], // fresh
      2: [stub('k2', 'https://k/2'), stub('k3', 'https://k/3')], // unknown age, no DB record either
      3: [], // exhausted here instead
    });
    const task = { key: 'kijiji|broad|Honda_Civic|gta|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, repo: fakeRepo({}), cutoffAt, candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    // page 2 (all-unknown) must not trigger the cutoff stop; pagination
    // continues to page 3, which stops it for the ordinary "exhausted" reason.
    assert.equal(kijiji.calls.join(','), '1,2,3');
    assert.equal(result.stopReason, 'exhausted');
    assert.equal(result.pageStats[1].knownAgeCount, 0);
    assert.equal(result.pageStats[1].freshCount, 0);
  });

  it('cutoff off (cutoffAt null) leaves pagination behaviour unchanged', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1', { posted_at: new Date(NOW - 100 * DAY_MS).toISOString() })],
      2: [stub('k2', 'https://k/2', { posted_at: new Date(NOW - 200 * DAY_MS).toISOString() })],
      3: [],
    });
    const task = { key: 'kijiji|broad|Honda_Civic|gta|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, repo: fakeRepo({}), cutoffAt: null, candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    // Every page is "stale" relative to any hypothetical cutoff, but with no
    // cutoff active it must still crawl until the ordinary empty-page stop.
    assert.equal(kijiji.calls.join(','), '1,2,3');
    assert.equal(result.stopReason, 'exhausted');
  });

  it('still records per-page stats and a stop reason when no cutoff is set (needed for tomorrow\'s analysis)', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1'), stub('k2', 'https://k/2')],
      2: [],
    });
    const task = { key: 'kijiji|broad|Honda_Civic|gta|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const ctx = baseCtx({ kijiji, repo: undefined, cutoffAt: null, candidateMap: new Map() });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(result.pageStats.length, 2);
    assert.equal(result.pageStats[0].total, 2);
    assert.equal(result.pageStats[0].newCount, 2);
    assert.equal(result.stopReason, 'exhausted');
  });
});

describe('D1 checkpointing — resolveCheckpointConfig / shouldCheckpoint / runCheckpoint (work item 7)', () => {
  it('is disabled when checkpoint_push_minutes is 0', () => {
    const cfg = resolveCheckpointConfig(
      { defaults: { checkpoint_push_minutes: 0 } },
      {},
      { CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'y' }
    );
    assert.equal(cfg.enabled, false);
  });

  it('is disabled when CLOUDFLARE_* env vars are absent, even with a positive interval', () => {
    const cfg = resolveCheckpointConfig({ defaults: { checkpoint_push_minutes: 5 } }, {}, {});
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.intervalMs, 5 * 60000);
  });

  it('is enabled with a positive interval and both env vars present; CLI option overrides config', () => {
    const env = { CLOUDFLARE_API_TOKEN: 'x', CLOUDFLARE_ACCOUNT_ID: 'y' };
    const cfg = resolveCheckpointConfig({ defaults: { checkpoint_push_minutes: 5 } }, { checkpointMinutes: 2 }, env);
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.intervalMs, 2 * 60000);
  });

  it('shouldCheckpoint fires only once the interval has elapsed', () => {
    const state = { enabled: true, intervalMs: 60000, lastAt: 1000 };
    assert.equal(shouldCheckpoint(state, 1000 + 59000), false);
    assert.equal(shouldCheckpoint(state, 1000 + 60000), true);
    assert.equal(shouldCheckpoint({ ...state, enabled: false }, 1000 + 60000), false);
  });

  it('runCheckpoint invokes the injected push function and advances the watermark on success', () => {
    const calls = [];
    const pushFn = (opts) => { calls.push(opts); };
    const result = runCheckpoint({ pushFn, dbPath: '/tmp/x.sqlite', watermark: '2026-07-22T00:00:00.000Z' });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], { dbPath: '/tmp/x.sqlite', since: '2026-07-22T00:00:00.000Z' });
    assert.notEqual(result.watermark, undefined);
  });

  it('tolerates a failed push: does not throw, and reports the watermark unchanged', () => {
    const pushFn = () => { throw new Error('wrangler exploded'); };
    const result = runCheckpoint({ pushFn, dbPath: '/tmp/x.sqlite', watermark: '2026-07-22T00:00:00.000Z' });
    assert.equal(result.ok, false);
    assert.equal(result.watermark, '2026-07-22T00:00:00.000Z');
    assert.match(result.error.message, /wrangler exploded/);
  });
});
