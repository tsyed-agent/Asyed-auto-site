import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { lptBinPack } from '../src/core/bin-pack.js';

function totals(bins) {
  return bins.map((b) => b.total);
}

describe('lptBinPack', () => {
  it('isolates a single dominant item into its own bin', () => {
    const items = [
      { key: 'Civic', count: 854 },
      { key: 'Equinox', count: 30 },
      { key: 'Elantra', count: 26 },
      { key: 'Accord', count: 18 },
      { key: 'Camry', count: 13 },
      { key: 'Escape', count: 13 },
    ];
    const bins = lptBinPack(items, 3);
    const civicBin = bins.find((b) => b.items.some((it) => it.key === 'Civic'));
    assert.equal(civicBin.items.length, 1, 'Civic should not share a bin once it dominates');
    assert.equal(civicBin.total, 854);
  });

  it('balances near-equal items evenly across bins', () => {
    const items = Array.from({ length: 9 }, (_, i) => ({ key: `m${i}`, count: 10 }));
    const bins = lptBinPack(items, 3);
    for (const t of totals(bins)) assert.equal(t, 30);
    for (const b of bins) assert.equal(b.items.length, 3);
  });

  it('every input item appears in exactly one output bin', () => {
    const items = [
      { key: 'a', count: 5 },
      { key: 'b', count: 0 },
      { key: 'c', count: 12 },
      { key: 'd', count: 3 },
      { key: 'e', count: 7 },
    ];
    const bins = lptBinPack(items, 2);
    const seen = bins.flatMap((b) => b.items.map((it) => it.key)).sort();
    assert.deepEqual(seen, items.map((it) => it.key).sort());
  });

  it('a run of tied (e.g. zero-count) items all lands on the one bin that is already the unique lightest', () => {
    // Documents the accepted tie-break: "assign to the currently lightest bin"
    // means whichever bin is uniquely lightest keeps winning every tie, since
    // adding a zero-weight item never makes it heavier. Weighted totals stay
    // perfectly balanced (all bins end at 0); model *count* does not.
    const items = Array.from({ length: 6 }, (_, i) => ({ key: `z${i}`, count: 0 }));
    const bins = lptBinPack(items, 3);
    const counts = bins.map((b) => b.items.length);
    assert.deepEqual(counts, [6, 0, 0]);
    for (const b of bins) assert.equal(b.total, 0);
  });

  it('a light nonzero bin still absorbs the whole zero-count tail rather than sharing it', () => {
    // Mirrors the real catalog: a couple of models with real listings, plus a
    // long tail of models with none recorded yet. Whichever bin ends up
    // strictly lightest after the weighted items are placed keeps absorbing
    // every zero-count item after that, by design (see lptBinPack's doc comment).
    const items = [
      { key: 'SantaFe', count: 31 },
      { key: 'Kona', count: 7 },
      ...Array.from({ length: 9 }, (_, i) => ({ key: `zero${i}`, count: 0 })),
    ];
    const bins = lptBinPack(items, 3);
    const sizes = bins.map((b) => b.items.length);
    assert.equal(sizes.reduce((a, b) => a + b, 0), 11);
    // The two weighted items land in separate bins (31 and 7 are never tied),
    // and every zero-count item piles onto the single bin left at total 0.
    assert.deepEqual(sizes.sort((a, b) => a - b), [1, 1, 9]);
  });

  it('handles more bins than items by leaving some bins empty', () => {
    const items = [{ key: 'a', count: 1 }, { key: 'b', count: 2 }];
    const bins = lptBinPack(items, 3);
    assert.equal(bins.length, 3);
    assert.equal(bins.filter((b) => b.items.length === 0).length, 1);
  });

  it('throws for a non-positive bin count', () => {
    assert.throws(() => lptBinPack([{ key: 'a', count: 1 }], 0), /numBins/);
    assert.throws(() => lptBinPack([{ key: 'a', count: 1 }], -1), /numBins/);
  });

  it('does not mutate the input array', () => {
    const items = [{ key: 'a', count: 1 }, { key: 'b', count: 5 }];
    const copy = items.map((it) => ({ ...it }));
    lptBinPack(items, 2);
    assert.deepEqual(items, copy);
  });
});
