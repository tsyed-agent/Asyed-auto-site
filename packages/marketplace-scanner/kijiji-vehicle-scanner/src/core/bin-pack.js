/**
 * Greedy LPT (Longest Processing Time first) bin-packing.
 *
 * Sorts items by count descending, then repeatedly drops the next-heaviest
 * item into whichever bin currently has the smallest total. This is the
 * standard approximation for balanced multiway number partitioning: it
 * naturally isolates a single dominant item into its own bin (nothing else
 * gets added on top of it once it has made that bin the heaviest) while
 * spreading the long tail of small items evenly across the rest.
 *
 * Ties on total (most commonly a run of zero-count items — several models in
 * the scanner's catalog have no listings recorded yet) are broken left-to-right:
 * the first bin that is not strictly heavier than the others keeps winning, so
 * a whole run of equal-weight items can end up on one bin (adding 0 never makes
 * a bin heavier, so whichever bin is already the unique lightest stays that
 * way). That's an accepted property of "assign each to the currently lightest
 * segment" as specified, not a bug: it keeps the weighted total optimally
 * balanced, which is the one thing this function is asked to balance. Model
 * *count* per segment can end up uneven as a result — expected to smooth out
 * as more models accumulate real listings and scripts/balance-segments.mjs is
 * rerun.
 *
 * Pure and DB-free so it can be unit tested directly; scripts/balance-segments.mjs
 * supplies the real per-model listing counts.
 */
export function lptBinPack(items, numBins) {
  if (!Number.isInteger(numBins) || numBins < 1) {
    throw new Error(`numBins must be a positive integer, got ${numBins}`);
  }
  const bins = Array.from({ length: numBins }, () => ({ items: [], total: 0 }));
  const sorted = [...items].sort((a, b) => b.count - a.count);
  for (const item of sorted) {
    let lightest = bins[0];
    for (const bin of bins) {
      if (bin.total < lightest.total) lightest = bin;
    }
    lightest.items.push(item);
    lightest.total += item.count;
  }
  return bins;
}
