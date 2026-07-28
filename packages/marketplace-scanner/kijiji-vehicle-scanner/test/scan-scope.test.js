import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, applyScanScope } from '../src/core/config.js';
import { planTasks } from '../src/core/planner.js';
import { resolveModelName } from '../src/core/orchestrator.js';

const modelNames = (config) => config.models.map((m) => `${m.make} ${m.model}`);

describe('applyScanScope — model groups', () => {
  it('every configured model is tagged into a known group', () => {
    const config = loadConfig();
    for (const m of config.models) {
      assert.ok(['am', 'pm'].includes(m.group), `${m.make} ${m.model} has group "${m.group}"`);
    }
  });

  it('splits the catalog into two non-empty, disjoint halves that cover everything', () => {
    const full = modelNames(loadConfig());
    const am = modelNames(applyScanScope(loadConfig(), { group: 'am' }));
    const pm = modelNames(applyScanScope(loadConfig(), { group: 'pm' }));
    assert.ok(am.length > 0 && pm.length > 0);
    assert.equal(am.length + pm.length, full.length);
    assert.equal(am.filter((n) => pm.includes(n)).length, 0, 'groups overlap');
    assert.deepEqual([...am, ...pm].sort(), [...full].sort());
  });

  it('the named popular models land in the morning group', () => {
    const am = modelNames(applyScanScope(loadConfig(), { group: 'am' }));
    for (const name of ['Honda Civic', 'Honda CR-V', 'Mazda 3']) assert.ok(am.includes(name), `${name} missing from am`);
  });

  it('throws for an unknown group', () => {
    assert.throws(() => applyScanScope(loadConfig(), { group: 'midnight' }), /No models in group/);
  });
});

describe('applyScanScope — segments', () => {
  it('every configured model is tagged into a known segment consistent with its group', () => {
    const config = loadConfig();
    for (const m of config.models) {
      assert.ok(['am1', 'am2', 'am3', 'pm1', 'pm2', 'pm3'].includes(m.segment), `${m.make} ${m.model} has segment "${m.segment}"`);
      assert.ok(m.segment.startsWith(m.group), `${m.make} ${m.model} segment "${m.segment}" does not match group "${m.group}"`);
    }
  });

  it('splits each group into three non-empty, disjoint segments that cover the group', () => {
    for (const group of ['am', 'pm']) {
      const groupModels = modelNames(applyScanScope(loadConfig(), { group }));
      const segments = [1, 2, 3].map((n) => modelNames(applyScanScope(loadConfig(), { segment: `${group}${n}` })));
      for (const seg of segments) assert.ok(seg.length > 0, `${group} has an empty segment`);
      const combined = segments.flat();
      assert.equal(combined.length, groupModels.length);
      assert.deepEqual([...combined].sort(), [...groupModels].sort());
      // pairwise disjoint
      for (let i = 0; i < segments.length; i++) {
        for (let j = i + 1; j < segments.length; j++) {
          assert.equal(segments[i].filter((n) => segments[j].includes(n)).length, 0, `${group}${i + 1} and ${group}${j + 1} overlap`);
        }
      }
    }
  });

  it('a segment filter narrows to exactly its own models', () => {
    const config = applyScanScope(loadConfig(), { segment: 'am1' });
    for (const m of config.models) assert.equal(m.segment, 'am1');
  });

  it('throws for an unknown segment', () => {
    assert.throws(() => applyScanScope(loadConfig(), { segment: 'am4' }), /No models in segment/);
  });

  it('--group still selects the full superset of its segments (back-compat)', () => {
    const viaGroup = modelNames(applyScanScope(loadConfig(), { group: 'am' }));
    const viaSegments = [1, 2, 3].flatMap((n) => modelNames(applyScanScope(loadConfig(), { segment: `am${n}` })));
    assert.deepEqual([...viaGroup].sort(), [...viaSegments].sort());
  });
});

describe('applyScanScope — source restriction', () => {
  it('restricting to kijiji disables autotrader', () => {
    const config = applyScanScope(loadConfig(), { source: 'kijiji' });
    assert.equal(config.sources.kijiji.enabled, true);
    assert.equal(config.sources.autotrader.enabled, false);
  });

  it('throws for an unknown source', () => {
    assert.throws(() => applyScanScope(loadConfig(), { source: 'craigslist' }), /Unknown source/);
  });
});

describe('planTasks respects the scan scope', () => {
  it('only plans tasks for the selected group and source', () => {
    const config = applyScanScope(loadConfig(), { group: 'am', source: 'kijiji' });
    const { tasks } = planTasks(config);
    const amModelKeys = new Set(config.models.map((m) => `${m.make}_${m.model}`.replace(/\s+/g, '_')));
    assert.ok(tasks.length > 0);
    for (const t of tasks) {
      assert.equal(t.source, 'kijiji', `unexpected source ${t.source}`);
      assert.ok(amModelKeys.has(t.modelKey), `unexpected model ${t.modelKey}`);
    }
    // A pm-only model must not appear.
    assert.equal(tasks.some((t) => t.modelKey === 'Honda_Odyssey'), false);
  });
});

/* Model provenance.
   resolveModelName is the single place the scanner decides what model a listing is,
   and its fallback is the reason a listing can end up filed under a model it isn't:
   when the listing states nothing usable, the model of the SEARCH that found it is
   adopted. That guess is fine for browsing and wrong for pricing — the hedonic fit
   carries a per-model dummy, so a guessed model values the car as whatever it was
   filed under. Returning the provenance is what lets the pricing layer decline. */
describe('resolveModelName', () => {
  const config = { make: 'Toyota', model: 'Tacoma' };

  it('trusts a model the listing states', () => {
    assert.deepEqual(resolveModelName('Corolla', config), { model: 'Corolla', source: 'listing' });
  });

  it('keeps the stated model even when it disagrees with the search', () => {
    // Filing this under Tacoma is exactly the bug; the listing wins.
    assert.deepEqual(resolveModelName('ILX', config), { model: 'ILX', source: 'listing' });
  });

  for (const placeholder of ['', '   ', 'Other', 'other', 'Unknown', 'Unspecified', 'unspecified']) {
    it(`falls back to the search model for placeholder ${JSON.stringify(placeholder)}, marked as a guess`, () => {
      assert.deepEqual(resolveModelName(placeholder, config), { model: 'Tacoma', source: 'search' });
    });
  }

  it('marks null/undefined as a guess rather than throwing', () => {
    assert.equal(resolveModelName(null, config).source, 'search');
    assert.equal(resolveModelName(undefined, config).source, 'search');
  });
});
