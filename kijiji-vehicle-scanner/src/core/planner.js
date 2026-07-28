import { modelQueries, modelYearRange } from '../core/config.js';
import { chunkYears, slugifyQuery } from '../core/util.js';

/**
 * Safety ceiling for exhaustive pagination (config `*_pages: 0`) — a search
 * keeps paginating until an empty page, a duplicate/looped page, or a
 * source's own end-of-results signal is hit, whichever comes first, but
 * never beyond this many pages of any single search.
 */
export const MAX_EXHAUSTIVE_PAGES = 100;

/**
 * Per-run override for the ceiling: `defaults.max_search_pages` in config
 * (positive integer). 0/absent keeps MAX_EXHAUSTIVE_PAGES. The first
 * dealer-included crawl showed several models pinned uniformly at ~25 pages
 * of results — the old ceiling of 25 was truncating real inventory.
 */
export function resolvePageCeiling(defaults) {
  const n = Number(defaults?.max_search_pages);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : MAX_EXHAUSTIVE_PAGES;
}

/**
 * `0` (or absent/non-positive) means "exhaustive" — the task-level page loop
 * emits a single seed task (page 1) tagged `exhaustive: true`; the
 * orchestrator keeps fetching further pages for that task until exhausted.
 * A positive integer keeps the old fixed-page-count behaviour (still used by
 * smoke mode, and available for anyone who wants a bounded run).
 */
function resolvePages(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return { exhaustive: true, count: 1 };
  return { exhaustive: false, count: n };
}

/**
 * Expand catalog into prioritized atomic search tasks across enabled sources.
 */
export function planTasks(config, { smoke = false } = {}) {
  const d = config.defaults;
  const pageCeiling = resolvePageCeiling(d);
  const location = config.locations[d.location_id];
  if (!location) throw new Error(`Unknown location_id: ${d.location_id}`);

  const sources = config.sources || { kijiji: { enabled: true } };
  const models = smoke ? config.models.slice(0, 2) : config.models;
  const tasks = [];

  for (const model of models) {
    const { yearMin, yearMax } = modelYearRange(model, d);
    const queries = modelQueries(model);
    const primary = queries[0];
    const slug = slugifyQuery(primary);
    const modelKey = `${model.make}_${model.model}`.replace(/\s+/g, '_');
    const priority = model.priority ?? 5;

    if (sources.kijiji?.enabled !== false) {
      for (const searchDef of location.searches) {
        const broad = smoke ? { exhaustive: false, count: 1 } : resolvePages(d.broad_pages);
        for (let page = 1; page <= broad.count; page++) {
          tasks.push({
            key: `kijiji|broad|${modelKey}|${searchDef.label}|p${page}`,
            source: 'kijiji',
            kind: 'broad',
            priority: priority * 100 + page,
            model,
            modelKey,
            searchDef,
            slug,
            page,
            yearMin,
            yearMax,
            queryLabel: primary,
            exhaustive: broad.exhaustive,
            maxPages: pageCeiling,
          });
        }

        if (smoke) continue;

        const deep = resolvePages(d.deep_pages);
        const buckets = chunkYears(yearMin, yearMax, d.year_bucket_size);
        for (const [bMin, bMax] of buckets) {
          const deepQuery = `${model.make} ${model.model} ${bMin}`;
          const deepSlug = slugifyQuery(deepQuery);
          for (let page = 1; page <= deep.count; page++) {
            tasks.push({
              key: `kijiji|deep|${modelKey}|${bMin}-${bMax}|${searchDef.label}|p${page}`,
              source: 'kijiji',
              kind: 'deep',
              priority: priority * 100 + 50 + page,
              model,
              modelKey,
              searchDef,
              slug: deepSlug,
              page,
              yearMin: bMin,
              yearMax: bMax,
              queryLabel: deepQuery,
              exhaustive: deep.exhaustive,
              maxPages: pageCeiling,
            });
          }
        }
      }
    }

    if (sources.autotrader?.enabled) {
      const at = sources.autotrader;
      const resolved = smoke
        ? { exhaustive: false, count: at.smoke_pages ?? 1 }
        : resolvePages(at.pages ?? d.broad_pages);
      for (let page = 1; page <= resolved.count; page++) {
        tasks.push({
          key: `autotrader|broad|${modelKey}|p${page}`,
          source: 'autotrader',
          kind: 'broad',
          priority: priority * 100 + 10 + page,
          model,
          modelKey,
          page,
          yearMin,
          yearMax,
          queryLabel: primary,
          atConfig: at,
          exhaustive: resolved.exhaustive,
          maxPages: pageCeiling,
        });
      }
    }

    if (sources.facebook?.enabled) {
      tasks.push({
        key: `facebook|search|${modelKey}`,
        source: 'facebook',
        kind: 'broad',
        priority: priority * 100 + 20,
        model,
        modelKey,
        yearMin,
        yearMax,
        queryLabel: primary,
        fbConfig: sources.facebook,
      });
    }
  }

  tasks.sort((a, b) => a.priority - b.priority || a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key));
  return { location, tasks };
}
