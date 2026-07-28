import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  coverageProblems,
  makeRunId,
  partitionDetailCandidates,
  reclassifyStoredPolicy,
  shouldFetchDetail,
} from '../src/core/orchestrator.js';
import { loadConfig } from '../src/core/config.js';
import { ListingRepository, openDb } from '../src/db/repo.js';

const NOW = Date.parse('2026-07-28T12:00:00.000Z');

function candidate(overrides = {}) {
  return {
    source: 'kijiji',
    url: 'https://www.kijiji.ca/v-cars-trucks/example/123',
    stub: {
      id: '123',
      url: 'https://www.kijiji.ca/v-cars-trucks/example/123',
      title: '2018 Honda Civic LX',
      year: 2018,
      km: 120000,
      priceNumeric: 12000,
    },
    ...overrides,
  };
}

function stored(overrides = {}) {
  return {
    id: '123',
    url: 'https://www.kijiji.ca/v-cars-trucks/example/123',
    title: '2018 Honda Civic LX',
    year: 2018,
    km: 120000,
    price_cents: 1200000,
    enriched_at: '2026-07-27T12:00:00.000Z',
    ...overrides,
  };
}

describe('incremental detail selection', () => {
  it('fetches every new or never-enriched listing', () => {
    assert.equal(shouldFetchDetail(candidate(), null, { now: NOW, refreshHours: 168 }), true);
    assert.equal(
      shouldFetchDetail(candidate(), stored({ enriched_at: null }), {
        now: NOW,
        refreshHours: 168,
      }),
      true
    );
  });

  it('skips a recently enriched listing whose search-card fields are unchanged', () => {
    assert.equal(
      shouldFetchDetail(candidate(), stored(), { now: NOW, refreshHours: 168 }),
      false
    );
  });

  it('refetches when a visible search-card field changes', () => {
    const changes = [
      { title: '2018 Honda Civic Touring' },
      { year: 2019 },
      { km: 121000 },
      { priceNumeric: 11000 },
      { url: 'https://www.kijiji.ca/v-cars-trucks/example/123-new' },
    ];
    for (const change of changes) {
      const c = candidate({ stub: { ...candidate().stub, ...change }, url: change.url || candidate().url });
      assert.equal(
        shouldFetchDetail(c, stored(), { now: NOW, refreshHours: 168 }),
        true,
        JSON.stringify(change)
      );
    }
  });

  it('periodically refreshes old details without imposing a listing-count cap', () => {
    assert.equal(
      shouldFetchDetail(
        candidate(),
        stored({ enriched_at: '2026-07-20T11:59:59.000Z' }),
        { now: NOW, refreshHours: 168 }
      ),
      true
    );
  });

  it('partitions all candidates in one bulk metadata lookup', () => {
    const fresh = candidate();
    const changed = candidate({
      stub: { ...candidate().stub, id: '456', priceNumeric: 10000 },
      url: 'https://www.kijiji.ca/v-cars-trucks/example/456',
    });
    let lookups = 0;
    const repo = {
      getListingDetailMeta(ids) {
        lookups += 1;
        assert.deepEqual(ids, ['123', '456']);
        return new Map([
          ['123', stored()],
          ['456', stored({ id: '456', price_cents: 1200000 })],
        ]);
      },
    };

    const result = partitionDetailCandidates([fresh, changed], repo, {
      now: NOW,
      refreshHours: 168,
    });

    assert.equal(lookups, 1);
    assert.deepEqual(result.detailCandidates.map((item) => item.stub.id), ['456']);
    assert.deepEqual(result.unchangedListingIds, ['123']);
  });
});

describe('unchanged listing sightings', () => {
  it('moves last_seen without making an unchanged detail eligible for D1, and reactivates delisted rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'listing-touch-'));
    const db = openDb(join(dir, 'test.sqlite'));
    const repo = new ListingRepository(db);
    try {
      repo.upsertListing({
        id: '123',
        marketplace: 'kijiji',
        url: 'https://www.kijiji.ca/v-cars-trucks/example/123',
        title: '2018 Honda Civic LX',
      });
      db.prepare(
        `UPDATE listings
         SET last_seen_at = ?, updated_at = ?, delisted_at = NULL, dead_strikes = 0
         WHERE id = ?`
      ).run('2026-07-20T00:00:00.000Z', '2026-07-20T00:00:00.000Z', '123');

      repo.touchListingsSeen(['123'], '2026-07-28T12:00:00.000Z');
      assert.deepEqual(
        { ...db.prepare(
          'SELECT last_seen_at, updated_at, delisted_at, dead_strikes FROM listings WHERE id = ?'
        ).get('123') },
        {
          last_seen_at: '2026-07-28T12:00:00.000Z',
          updated_at: '2026-07-20T00:00:00.000Z',
          delisted_at: null,
          dead_strikes: 0,
        }
      );

      db.prepare(
        `UPDATE listings SET delisted_at = ?, delisted_reason = ?, dead_strikes = 2 WHERE id = ?`
      ).run('2026-07-25T00:00:00.000Z', 'not_found', '123');
      repo.touchListingsSeen(['123'], '2026-07-28T13:00:00.000Z');
      assert.deepEqual(
        { ...db.prepare(
          'SELECT last_seen_at, updated_at, delisted_at, delisted_reason, dead_strikes FROM listings WHERE id = ?'
        ).get('123') },
        {
          last_seen_at: '2026-07-28T13:00:00.000Z',
          updated_at: '2026-07-28T13:00:00.000Z',
          delisted_at: null,
          delisted_reason: null,
          dead_strikes: 0,
        }
      );
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('stored-listing policy reclassification', () => {
  it('re-evaluates an old decision when the policy version changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'listing-policy-'));
    const db = openDb(join(dir, 'test.sqlite'));
    const repo = new ListingRepository(db);
    try {
      repo.upsertListing({
        id: 'policy_1',
        marketplace: 'kijiji',
        url: 'https://www.kijiji.ca/v-cars-trucks/example/policy_1',
        title: '2008 Honda Civic LX',
        description_text: 'Private owner, 100,000 km',
        make: 'Honda',
        model: 'Civic',
        search_make: 'Honda',
        search_model: 'Civic',
        year: 2008,
        km: 100000,
        price_cents: 800000,
        for_sale_by: 'Owner',
        tier: 'discard',
        filter_reasons: ['year_out:2008'],
        policy_version: 1,
      });

      const result = reclassifyStoredPolicy(repo, loadConfig());
      const row = db.prepare(
        'SELECT tier, filter_reasons, policy_version FROM listings WHERE id = ?'
      ).get('policy_1');

      assert.deepEqual(result, { evaluated: 1, changed: 1 });
      assert.equal(row.tier, 'alert');
      assert.equal(row.policy_version, 2);
      assert.match(row.filter_reasons, /year:2008/);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('coverage health', () => {
  it('reports unfinished tasks, truncated exhaustive searches, and pending details', () => {
    const problems = coverageProblems({
      tasksTotal: 10,
      tasksDone: 7,
      tasksSkipped: 1,
      tasksFailed: 1,
      detailsPending: 4,
      searchStopReason: 'wall_time',
      bySource: { kijiji: { tasksSkippedCircuit: 1 } },
      paginationStats: {
        'kijiji|broad|Honda_Civic': { stopReason: 'ceiling' },
      },
    });

    assert.ok(problems.some((problem) => problem.includes('1 planned task')));
    assert.ok(problems.some((problem) => problem.includes('wall_time')));
    assert.ok(problems.some((problem) => problem.includes('ceiling')));
    assert.ok(problems.some((problem) => problem.includes('4 detail')));
    assert.ok(problems.some((problem) => problem.includes('open circuit')));
  });

  it('does not turn an intentionally capped smoke test into a partial run', () => {
    assert.deepEqual(
      coverageProblems({
        tasksTotal: 6,
        tasksDone: 6,
        tasksSkipped: 0,
        tasksFailed: 0,
        detailsPending: 100,
        paginationStats: {
          'kijiji|smoke': { stopReason: 'fixed_page' },
        },
      }, { smoke: true }),
      []
    );
  });
});

describe('run identity', () => {
  it('does not collide when parallel segments start in the same millisecond', () => {
    const first = makeRunId(() => 1234, () => 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const second = makeRunId(() => 1234, () => 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    assert.notEqual(first, second);
  });
});
