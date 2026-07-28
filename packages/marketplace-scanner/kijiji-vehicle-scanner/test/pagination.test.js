import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  paginateExhaustive,
  pageSignature,
  ingestSearchPage,
  resolveMaxDetails,
} from '../src/core/orchestrator.js';
import { planTasks, MAX_EXHAUSTIVE_PAGES } from '../src/core/planner.js';

function fakeCircuit() {
  return {
    open: false,
    canExecute() { return !this.open; },
    recordSuccess() {},
    recordFailure() { this.open = true; },
    status() { return { state: this.open ? 'open' : 'closed' }; },
  };
}

function stub(id, url) {
  return { id, url, is_dealer: false };
}

/** A fake kijiji-shaped client backed by an ordered array of canned pages
 * (1-indexed). Falling off the end returns an empty page. */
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

function fakeAutoTraderClient(pagesById, numberOfPages) {
  return {
    requestCount: 0,
    calls: [],
    async searchPage(model, pageNum) {
      this.requestCount += 1;
      this.calls.push(pageNum);
      const listings = pagesById[pageNum] || [];
      return { url: `https://autotrader.example/${pageNum}`, listings, rawCount: listings.length, numberOfPages };
    },
  };
}

function baseCtx({ kijiji, autotrader, facebook = { requestCount: 0 }, d, circuit, candidateMap, stats, errors }) {
  return {
    kijiji,
    autotrader,
    facebook,
    excludeDealers: false,
    smoke: false,
    d: { max_wall_ms: 10 * 60 * 1000, max_requests: 20000, ...d },
    started: Date.now(),
    circuit,
    stats: stats || { dealersExcluded: 0, circuitOpens: 0 },
    errors: errors || [],
    candidateMap: candidateMap || new Map(),
  };
}

describe('pageSignature', () => {
  it('is order-independent and stable for the same listing identities', () => {
    const a = pageSignature([stub('1', 'u1'), stub('2', 'u2')]);
    const b = pageSignature([stub('2', 'u2'), stub('1', 'u1')]);
    assert.equal(a, b);
  });

  it('is null for an empty or missing page', () => {
    assert.equal(pageSignature([]), null);
    assert.equal(pageSignature(undefined), null);
  });

  it('differs when the listing set differs', () => {
    const a = pageSignature([stub('1', 'u1')]);
    const b = pageSignature([stub('2', 'u2')]);
    assert.notEqual(a, b);
  });
});

describe('paginateExhaustive — stops on an empty page', () => {
  it('fetches until a page returns zero results', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1'), stub('k2', 'https://k/2')],
      2: [stub('k3', 'https://k/3')],
      3: [],
    });
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(result.pagesFetched, 3); // page1 (seed, counted) + page2 + page3(empty, stops)
    assert.equal(kijiji.calls.join(','), '1,2,3'); // includes the manual seed fetch above
    assert.equal(result.totalAdded, 1); // only page 2's k3 ingested by paginateExhaustive itself
    assert.equal(candidateMap.size, 1);
  });
});

describe('paginateExhaustive — stops on a duplicate/looped page', () => {
  it('stops when a page repeats the previous page\'s listing identities', async () => {
    const samePage = [stub('k1', 'https://k/1'), stub('k2', 'https://k/2')];
    const kijiji = fakeKijijiClient({ 1: samePage, 2: samePage, 3: samePage });
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    // Page 2 duplicates page 1's signature -> fetched once more, then stop (page 3 never requested).
    assert.equal(result.pagesFetched, 2);
    assert.equal(kijiji.calls.join(','), '1,2');
    assert.equal(result.totalAdded, 0);
  });

  it('stops when a page repeats any earlier page in a non-adjacent cycle', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1')],
      2: [stub('k2', 'https://k/2')],
      3: [stub('k3', 'https://k/3')],
      4: [stub('k1', 'https://k/1')],
      5: [stub('k5', 'https://k/5')], // must never be requested
    });
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(result.stopReason, 'cycle');
    assert.equal(result.pagesFetched, 4);
    assert.equal(kijiji.calls.join(','), '1,2,3,4');
    assert.equal(candidateMap.has('k5'), false);
  });

  it('continues through reordered known pages so a later unseen listing is not missed', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1'), stub('k2', 'https://k/2'), stub('k3', 'https://k/3')],
      2: [stub('k2', 'https://k/2'), stub('k3', 'https://k/3'), stub('k4', 'https://k/4')],
      3: [stub('k1', 'https://k/1'), stub('k2', 'https://k/2'), stub('k4', 'https://k/4')],
      4: [stub('k1', 'https://k/1'), stub('k3', 'https://k/3'), stub('k4', 'https://k/4')],
      5: [stub('k5', 'https://k/5')],
      6: [],
    });
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(result.stopReason, 'exhausted');
    assert.equal(result.pagesFetched, 6);
    assert.equal(kijiji.calls.join(','), '1,2,3,4,5,6');
    assert.equal(candidateMap.has('k5'), true);
  });
});

describe('paginateExhaustive — respects the safety ceiling', () => {
  it('never exceeds task.maxPages even with endless distinct results', async () => {
    const pages = {};
    for (let p = 1; p <= 50; p++) pages[p] = [stub(`k${p}`, `https://k/${p}`)];
    const kijiji = fakeKijijiClient(pages);
    const task = {
      key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, maxPages: 5,
      model: { make: 'Honda', model: 'Civic' },
    };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(result.lastPageNum, 5);
    assert.equal(result.pagesFetched, 5);
    assert.equal(kijiji.calls.join(','), '1,2,3,4,5');
  });

  it('defaults to MAX_EXHAUSTIVE_PAGES when task.maxPages is not set', async () => {
    const pages = {};
    for (let p = 1; p <= MAX_EXHAUSTIVE_PAGES + 10; p++) pages[p] = [stub(`k${p}`, `https://k/${p}`)];
    const kijiji = fakeKijijiClient(pages);
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });
    assert.equal(result.lastPageNum, MAX_EXHAUSTIVE_PAGES);
  });
});

describe('paginateExhaustive — AutoTrader end-of-results signal', () => {
  it('stops as soon as currentPageNum reaches the payload\'s numberOfPages', async () => {
    const autotrader = fakeAutoTraderClient({
      1: [stub('a1', 'https://a/1')],
      2: [stub('a2', 'https://a/2')],
      3: [stub('a3', 'https://a/3')], // must never be requested
    }, 2);
    const task = { key: 'autotrader|broad|Honda_Civic|p1', source: 'autotrader', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await autotrader.searchPage(task.model, 1);
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji: { requestCount: 0 }, autotrader, circuit: fakeCircuit(), candidateMap });

    const result = await paginateExhaustive({ task, firstPage, ctx });

    assert.equal(autotrader.calls.join(','), '1,2');
    assert.equal(result.lastPageNum, 2);
    assert.equal(candidateMap.size, 1);
  });
});

describe('paginateExhaustive — respects run budgets and the circuit breaker', () => {
  it('stops once max_requests is reached mid-pagination', async () => {
    const pages = {};
    for (let p = 1; p <= 10; p++) pages[p] = [stub(`k${p}`, `https://k/${p}`)];
    const kijiji = fakeKijijiClient(pages);
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1); // requestCount now 1
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit: fakeCircuit(), candidateMap, d: { max_requests: 3 } });

    const result = await paginateExhaustive({ task, firstPage, ctx });
    // budget allows kijiji.requestCount to reach 3 before stopping (1 seed + 2 more)
    assert.equal(kijiji.requestCount, 3);
    assert.equal(result.pagesFetched, 3);
  });

  it('stops once the circuit breaker opens', async () => {
    const kijiji = fakeKijijiClient({
      1: [stub('k1', 'https://k/1')],
      2: [stub('k2', 'https://k/2')],
      3: [stub('k3', 'https://k/3')],
    });
    const task = { key: 'kijiji|broad|Honda_Civic|p1', source: 'kijiji', page: 1, exhaustive: true, model: { make: 'Honda', model: 'Civic' } };
    const firstPage = await kijiji.searchPage(task.searchDef, task.slug, 1);
    const circuit = fakeCircuit();
    const candidateMap = new Map();
    const ctx = baseCtx({ kijiji, autotrader: { requestCount: 0 }, circuit, candidateMap });
    circuit.open = true; // simulate an already-open circuit before pagination begins

    const result = await paginateExhaustive({ task, firstPage, ctx });
    assert.equal(result.pagesFetched, 1); // never got past the seed page
    assert.equal(kijiji.calls.length, 1); // only the manual seed fetch made above
  });
});

describe('ingestSearchPage', () => {
  it('excludes dealer stubs only when excludeDealers is true', () => {
    const page = { listings: [{ id: '1', url: 'u1', is_dealer: true }, { id: '2', url: 'u2', is_dealer: false }] };
    const task = { model: {}, source: 'kijiji' };
    const stats = { dealersExcluded: 0 };

    const candidateMapExcluding = new Map();
    const addedExcluding = ingestSearchPage(page, task, { candidateMap: candidateMapExcluding, stats, excludeDealers: true });
    assert.equal(addedExcluding, 1);
    assert.equal(stats.dealersExcluded, 1);

    const candidateMapIncluding = new Map();
    const statsIncluding = { dealersExcluded: 0 };
    const addedIncluding = ingestSearchPage(page, task, { candidateMap: candidateMapIncluding, stats: statsIncluding, excludeDealers: false });
    assert.equal(addedIncluding, 2);
    assert.equal(statsIncluding.dealersExcluded, 0);
  });

  it('records total search results and repeated candidate ids', () => {
    const page = { listings: [
      { id: '1', url: 'u1', is_dealer: false },
      { id: '1', url: 'u1', is_dealer: false },
      { id: '2', url: 'u2', is_dealer: false },
    ] };
    const stats = { dealersExcluded: 0 };
    const candidates = new Map();
    assert.equal(ingestSearchPage(page, { model: {}, source: 'kijiji' }, {
      candidateMap: candidates, stats, excludeDealers: false,
    }), 2);
    assert.equal(stats.searchResultsSeen, 3);
    assert.equal(stats.duplicatesFound, 1);
  });
});

describe('resolveMaxDetails — unlimited detail fetch when max_detail_fetches is 0/null/absent', () => {
  it('treats 0 as unlimited', () => {
    assert.equal(resolveMaxDetails(0), Infinity);
  });
  it('treats null/undefined as unlimited', () => {
    assert.equal(resolveMaxDetails(null), Infinity);
    assert.equal(resolveMaxDetails(undefined), Infinity);
  });
  it('keeps a positive number as a real cap', () => {
    assert.equal(resolveMaxDetails(120), 120);
  });
});

describe('planTasks — exhaustive pagination seeding', () => {
  it('emits a single exhaustive seed task per search when *_pages is 0', () => {
    const config = {
      defaults: {
        year_min: 2015, year_max: 2020, broad_pages: 0, deep_pages: 0, year_bucket_size: 4,
        location_id: 'toronto_gta',
      },
      locations: {
        toronto_gta: {
          name: 'Toronto / GTA',
          searches: [{ label: 'city', path_template: '/x/{slug}/page-{page}', query: '' }],
        },
      },
      sources: { kijiji: { enabled: true }, autotrader: { enabled: true, pages: 0 }, facebook: { enabled: false } },
      models: [{ make: 'Honda', model: 'Civic', query: 'Honda Civic', years: [2015, 2020], priority: 1 }],
    };
    const { tasks } = planTasks(config);
    const kijijiBroad = tasks.filter((t) => t.source === 'kijiji' && t.kind === 'broad');
    const autotraderTasks = tasks.filter((t) => t.source === 'autotrader');
    assert.equal(kijijiBroad.length, 1);
    assert.equal(kijijiBroad[0].exhaustive, true);
    assert.equal(kijijiBroad[0].maxPages, MAX_EXHAUSTIVE_PAGES);
    assert.equal(autotraderTasks.length, 1);
    assert.equal(autotraderTasks[0].exhaustive, true);
  });

  it('keeps the old fixed-page-count behaviour when *_pages is a positive number', () => {
    const config = {
      defaults: {
        year_min: 2015, year_max: 2020, broad_pages: 3, deep_pages: 1, year_bucket_size: 4,
        location_id: 'toronto_gta',
      },
      locations: {
        toronto_gta: {
          name: 'Toronto / GTA',
          searches: [{ label: 'city', path_template: '/x/{slug}/page-{page}', query: '' }],
        },
      },
      sources: { kijiji: { enabled: true }, autotrader: { enabled: false }, facebook: { enabled: false } },
      models: [{ make: 'Honda', model: 'Civic', query: 'Honda Civic', years: [2015, 2020], priority: 1 }],
    };
    const { tasks } = planTasks(config);
    const kijijiBroad = tasks.filter((t) => t.source === 'kijiji' && t.kind === 'broad');
    assert.equal(kijijiBroad.length, 3);
    assert.ok(kijijiBroad.every((t) => t.exhaustive === false));
  });

  it('smoke mode always stays a single small fixed page regardless of exhaustive config', () => {
    const config = {
      defaults: {
        year_min: 2015, year_max: 2020, broad_pages: 0, deep_pages: 0, year_bucket_size: 4,
        location_id: 'toronto_gta',
      },
      locations: {
        toronto_gta: {
          name: 'Toronto / GTA',
          searches: [{ label: 'city', path_template: '/x/{slug}/page-{page}', query: '' }],
        },
      },
      sources: { kijiji: { enabled: true }, autotrader: { enabled: true, pages: 0, smoke_pages: 1 }, facebook: { enabled: false } },
      models: [
        { make: 'Honda', model: 'Civic', query: 'Honda Civic', years: [2015, 2020], priority: 1 },
        { make: 'Toyota', model: 'Corolla', query: 'Toyota Corolla', years: [2015, 2020], priority: 2 },
      ],
    };
    const { tasks } = planTasks(config, { smoke: true });
    assert.ok(tasks.every((t) => t.exhaustive === false));
    assert.ok(tasks.every((t) => t.kind === 'broad'));
  });
});
