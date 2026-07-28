import test from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker } from '../src/core/circuit.js';
import { starvedSources } from '../src/core/orchestrator.js';

const fakeCache = () => ({ data: { circuits: {} } });

test('a rate limit pauses briefly instead of opening the long cooldown', () => {
  const c = new CircuitBreaker(fakeCache(), { source: 'kijiji', openMs: 2 * 60 * 60 * 1000, rateLimitMs: 60_000 });
  c.recordFailure(new Error('Kijiji HTTP 429'), { rateLimited: true });

  assert.equal(c.status().state, 'open');
  assert.equal(c.canExecute(), false);
  // The regression this guards: one 429 used to open a 2h circuit that outlasted
  // the rest of the run, silently starving the source.
  const wait = c.msUntilClose();
  assert.ok(wait > 0 && wait <= 60_000, `expected a <=60s pause, got ${wait}ms`);
});

test('consecutive rate limits back off exponentially and stay capped', () => {
  const c = new CircuitBreaker(fakeCache(), { source: 'kijiji', rateLimitMs: 60_000, rateLimitMaxMs: 15 * 60_000 });
  const pauses = [];
  for (let i = 0; i < 6; i++) {
    c.recordFailure(new Error('429'), { rateLimited: true });
    pauses.push(c.status().lastPauseMs);
  }
  assert.deepEqual(pauses.slice(0, 4), [60_000, 120_000, 240_000, 480_000]);
  assert.equal(pauses[4], 900_000, 'capped at rateLimitMaxMs');
  assert.equal(pauses[5], 900_000, 'stays capped');
});

test('rate limits never accumulate into the hard-failure threshold', () => {
  const c = new CircuitBreaker(fakeCache(), { source: 'kijiji', failureThreshold: 3, openMs: 6 * 60 * 60 * 1000 });
  for (let i = 0; i < 5; i++) c.recordFailure(new Error('429'), { rateLimited: true });

  assert.equal(c.status().failures, 0, 'politeness pauses are not failures');
  assert.ok(c.status().lastPauseMs < 60 * 60 * 1000, 'never escalates to the multi-hour cooldown');
});

test('hard failures still open the long cooldown at the threshold', () => {
  const c = new CircuitBreaker(fakeCache(), { source: 'kijiji', failureThreshold: 3, openMs: 2 * 60 * 60 * 1000 });
  c.recordFailure(new Error('boom'));
  c.recordFailure(new Error('boom'));
  assert.equal(c.status().state, 'closed', 'below threshold the source stays usable');

  c.recordFailure(new Error('boom'));
  assert.equal(c.status().state, 'open');
  assert.ok(c.msUntilClose() > 60 * 60 * 1000, 'hard failures get the long cooldown');
});

test('a success clears the backoff ladder', () => {
  const c = new CircuitBreaker(fakeCache(), { source: 'kijiji', rateLimitMs: 60_000 });
  c.recordFailure(new Error('429'), { rateLimited: true });
  c.recordFailure(new Error('429'), { rateLimited: true });
  c.recordSuccess();
  assert.equal(c.status().state, 'closed');
  assert.equal(c.msUntilClose(), 0);

  c.recordFailure(new Error('429'), { rateLimited: true });
  assert.equal(c.status().lastPauseMs, 60_000, 'next 429 starts at the bottom of the ladder again');
});

test('msUntilClose reports 0 for a closed circuit and after the window elapses', () => {
  const cache = fakeCache();
  const c = new CircuitBreaker(cache, { source: 'kijiji', rateLimitMs: 60_000 });
  assert.equal(c.msUntilClose(), 0);

  c.recordFailure(new Error('429'), { rateLimited: true });
  // status() hands back a copy, so rewind the window on the backing store.
  cache.data.circuits.kijiji.openUntil = new Date(Date.now() - 1000).toISOString();
  assert.equal(c.msUntilClose(), 0);
  assert.equal(c.canExecute(), true, 'elapsed window allows a half-open probe');
});

test('starvedSources flags a planned source that never completed a search', () => {
  const tasks = [{ source: 'kijiji' }, { source: 'kijiji' }, { source: 'autotrader' }];

  // The 2026-07-21 shape: AutoTrader healthy, Kijiji reached one page then skipped
  // the rest on an open circuit — which used to report `ok`.
  assert.deepEqual(starvedSources(tasks, { bySource: { autotrader: { searchOk: 11 } } }), ['kijiji']);
  assert.deepEqual(starvedSources(tasks, { bySource: { kijiji: { searchOk: 1 }, autotrader: { searchOk: 11 } } }), []);
  assert.deepEqual(starvedSources(tasks, { bySource: {} }).sort(), ['autotrader', 'kijiji']);
  assert.deepEqual(starvedSources([], { bySource: {} }), []);
});
