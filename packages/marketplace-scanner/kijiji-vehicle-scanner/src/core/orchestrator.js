import { evaluateListing } from './filters.js';
import { classifySeller } from '../seller/classify.js';
import { CircuitBreaker } from './circuit.js';
import { KijijiClient } from '../kijiji/client.js';
import { fetchListingDetail } from '../kijiji/detail.js';
import { AutoTraderClient, fetchAutoTraderDetail } from '../autotrader/client.js';
import { FacebookClient } from '../facebook/client.js';
import { extractFromListing } from '../extract/intelligent.js';
import { planTasks, MAX_EXHAUSTIVE_PAGES } from './planner.js';
import { nowIso, sleep, jitter, parseYear } from './util.js';
import { buildDedupeKey } from './identity.js';
import { defaultDbPath } from '../db/repo.js';
import { pushToD1 } from '../db/d1-sync.js';
import { randomUUID } from 'node:crypto';

/**
 * Slack required before the task loop will sleep through an open circuit: the
 * pause has to fit inside the remaining wall budget with this much room left to
 * actually do the work afterwards, otherwise waiting just burns the run.
 */
export const CIRCUIT_WAIT_HEADROOM_MS = 10 * 60 * 1000;

export function makeRunId(now = Date.now, uuid = randomUUID) {
  return `run_${now()}_${uuid().replaceAll('-', '').slice(0, 12)}`;
}

/**
 * A source is "starved" when tasks were planned for it but not one search ever
 * succeeded — the shape of the Kijiji outage that reported `ok` for three days.
 * Skipped tasks were counted separately from failures, so a run that scraped a
 * single Kijiji page out of 88 planned looked indistinguishable from a healthy one.
 */
export function starvedSources(tasks, stats) {
  const planned = new Set(tasks.map((t) => t.source));
  return [...planned].filter((s) => !(stats.bySource?.[s]?.searchOk > 0));
}

/** Fetch one search-result page for a task, dispatched by source. Shared by
 * the task's seed page and, for `exhaustive` tasks, every subsequent page. */
export async function fetchTaskPage(task, pageNum, { kijiji, autotrader, facebook, excludeDealers, smoke, d }) {
  if (task.source === 'kijiji') {
    return kijiji.searchPage(task.searchDef, task.slug, pageNum, {
      make: task.model.make,
      model: task.model.model,
      modelKey: task.modelKey,
    });
  }
  if (task.source === 'autotrader') {
    return autotrader.searchPage(
      task.model,
      pageNum,
      { make: task.model.make, model: task.model.model, modelKey: task.modelKey },
      {
        privateOnly: excludeDealers,
        pathTemplate: task.atConfig?.path_template,
        query: task.atConfig?.query,
      }
    );
  }
  if (task.source === 'facebook') {
    return facebook.searchModel(task.model, {
      location: task.fbConfig?.location || 'Toronto, Ontario',
      radiusKm: task.fbConfig?.radius_km || 100,
      minPrice: task.fbConfig?.min_price ?? d.min_price,
      maxPrice: task.fbConfig?.max_price ?? d.max_price,
      maxPages: task.fbConfig?.max_pages ?? 100,
      limit: smoke ? 24 : 48,
    });
  }
  throw new Error(`Unknown source ${task.source}`);
}

/** Fold a search-result page's stubs into the candidate map, applying the
 * source-level private filter. Returns how many *new* candidates were added. */
export function ingestSearchPage(page, task, { candidateMap, stats, excludeDealers }) {
  let added = 0;
  stats.searchResultsSeen = (stats.searchResultsSeen || 0) + (page?.listings?.length || 0);
  for (const stub of page.listings) {
    if (!stub.id || !stub.url) continue;
    if (excludeDealers && stub.is_dealer === true) {
      stats.dealersExcluded += 1;
      continue;
    }
    if (candidateMap.has(stub.id)) {
      stats.duplicatesFound = (stats.duplicatesFound || 0) + 1;
      continue;
    }
    candidateMap.set(stub.id, {
      url: stub.url,
      model: task.model,
      yearMin: task.yearMin,
      yearMax: task.yearMax,
      source: task.source,
      stub,
    });
    added += 1;
  }
  return added;
}

/** Stable fingerprint of a page's listing identities, used to detect a
 * site looping the same (usually last) page back for out-of-range page
 * numbers instead of signalling end-of-results. */
export function pageSignature(listings) {
  if (!Array.isArray(listings) || listings.length === 0) return null;
  return listings
    .map((l) => l.id || l.url)
    .filter(Boolean)
    .sort()
    .join('|');
}

/** `0`, `null`, or absent means "no freshness cutoff" — full deep exhaustive
 * crawl, matching today's behaviour. A positive integer is the cutoff in days. */
export function resolveMaxAgeDays(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Best-known post/sort date for a search-result stub, as epoch millis, or
 * `null` when genuinely unknown. Priority order:
 *  1) the stub's own card-level date, when the source's search page carries
 *     one (Kijiji does, via `KijijiClient#extractApolloDates`; AutoTrader's
 *     search stubs don't — confirmed empirically, see autotrader/client.js).
 *  2) `dbMeta` — `posted_at`/`first_seen_at` already recorded for this id
 *     from a prior run (looked up in bulk via `repo.getListingSyncMeta`).
 *  3) `null` — callers must fail open on this, never treat it as "old".
 */
export function resolveListingAgeMs(stub, dbMeta) {
  const cardDate = stub?.posted_at || stub?.sorting_at;
  if (cardDate) {
    const t = new Date(cardDate).getTime();
    if (!Number.isNaN(t)) return t;
  }
  if (dbMeta) {
    const t = new Date(dbMeta.posted_at || dbMeta.first_seen_at).getTime();
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

/**
 * Page-level new-vs-known + freshness instrumentation for one search-result
 * page (work item 4 — needed to measure, per search, how many pages deep
 * "new" listings extend). `repo` supplies a bulk "was this id already in the
 * DB before this run" / age-fallback lookup; pass `null`/absent to skip it
 * (every listing then counts as new and age falls back to unknown unless the
 * card itself carries a date). `cutoffAt` is an epoch-millis freshness
 * threshold or `null` when no cutoff is active — `freshCount` is only
 * meaningful (and only computed against the threshold) when it is set;
 * with no cutoff, `freshCount` mirrors `knownAgeCount` since every known-age
 * listing trivially clears a threshold of "none".
 */
export function computePageStats(page, { repo, cutoffAt } = {}) {
  const listings = page?.listings || [];
  const ids = listings.map((l) => l.id).filter(Boolean);
  const known = repo ? repo.getListingSyncMeta(ids) : new Map();
  let newCount = 0;
  let knownAgeCount = 0;
  let freshCount = 0;
  for (const l of listings) {
    if (!l.id || !known.has(l.id)) newCount += 1;
    const ageMs = resolveListingAgeMs(l, known.get(l.id));
    if (ageMs != null) {
      knownAgeCount += 1;
      if (cutoffAt == null || ageMs >= cutoffAt) freshCount += 1;
    }
  }
  return { total: listings.length, newCount, knownAgeCount, freshCount };
}

/** Stable per-search grouping key — the same value for every page of the same
 * search task, regardless of page number (`task.key` ends `|p{N}`). Used to
 * bucket `pagination_stats` and the `[pages]` log line by search, not by page. */
export function searchStatsKey(task) {
  return String(task.key || '').replace(/\|p\d+$/, '');
}

/** Fold one search task's per-page stats into `stats.paginationStats` (keyed
 * by `searchStatsKey`) and emit the compact `[pages] …` summary line. Runs
 * for every kijiji/autotrader search task regardless of whether a freshness
 * cutoff is active, so today's full-depth crawls still produce the stats
 * tomorrow's analysis needs. */
export function recordPaginationStats(stats, task, { pageStats, stopReason }) {
  const key = searchStatsKey(task);
  const label = task.searchDef?.label || task.kind || 'search';
  stats.paginationStats = stats.paginationStats || {};
  stats.paginationStats[key] = {
    source: task.source,
    make: task.model?.make ?? null,
    model: task.model?.model ?? null,
    modelKey: task.modelKey ?? null,
    searchLabel: label,
    pages: pageStats,
    stopReason,
  };

  const modelSlug = String(task.model?.model || task.modelKey || '').toLowerCase();
  const pageParts = pageStats.map((p) => `p${p.page} ${p.newCount}/${p.total} new`).join(', ');
  console.error(`[pages] ${task.source} ${modelSlug} ${label}: ${pageParts} -> stopped(${stopReason})`);
}

/**
 * For an `exhaustive` task (config `*_pages: 0`), keep fetching subsequent
 * pages of the same search past its seed page until one of:
 *  - the page comes back empty (no raw results)
 *  - the page repeats any earlier page (some sites cycle promoted rows after
 *    the true end instead of signalling end-of-results)
 *  - a source-native end-of-results signal fires (AutoTrader's
 *    `numberOfPages` from its own search payload)
 *  - the safety ceiling (`task.maxPages`, default MAX_EXHAUSTIVE_PAGES) is hit
 *  - the run's wall-clock or request budget is exhausted, or the source's
 *    circuit breaker opens
 *  - (when `ctx.cutoffAt` is set) a fetched page has at least one listing
 *    whose age is known and NONE of them are within the cutoff — a page made
 *    up entirely of unknown-age listings never triggers this; it fails open
 *    and pagination keeps going, deferring to the other stop conditions
 * Runs through the same request pacing (client delay/jitter) and budget
 * accounting as every other request — no separate allowance. No adaptive/
 * intelligent depth logic here: the cutoff is a plain mechanical threshold.
 */
export async function paginateExhaustive({ task, firstPage, ctx }) {
  const { kijiji, autotrader, facebook, excludeDealers, smoke, d, started, circuit, stats, errors, candidateMap, repo, cutoffAt } = ctx;
  let page = firstPage;
  let currentPageNum = task.page;
  let prevSignature = pageSignature(page.listings);
  const seenSignatures = new Set(prevSignature ? [prevSignature] : []);
  let pagesFetched = 1;
  let totalAdded = 0;
  const ceiling = task.maxPages || MAX_EXHAUSTIVE_PAGES;

  const isStale = (pageStat) => cutoffAt != null && pageStat.knownAgeCount > 0 && pageStat.freshCount === 0;

  const pageStats = [computePageStats(page, { repo, cutoffAt })];
  pageStats[0].page = currentPageNum;
  let stopReason = isStale(pageStats[0]) ? 'cutoff' : null;

  for (;;) {
    if (stopReason) break;
    if (page.rawCount === 0) { stopReason = 'exhausted'; break; }
    if (page.numberOfPages && currentPageNum >= page.numberOfPages) {
      stopReason = 'source_signal';
      break;
    }
    if (currentPageNum >= ceiling) { stopReason = 'ceiling'; break; }
    if (Date.now() - started > d.max_wall_ms) { stopReason = 'wall_time'; break; }
    const totalRequests = kijiji.requestCount + autotrader.requestCount + facebook.requestCount;
    if (totalRequests >= d.max_requests) { stopReason = 'request_budget'; break; }
    if (!circuit.canExecute()) { stopReason = 'circuit_open'; break; }

    const nextPageNum = currentPageNum + 1;
    let nextPage;
    try {
      nextPage = await fetchTaskPage(task, nextPageNum, { kijiji, autotrader, facebook, excludeDealers, smoke, d });
    } catch (err) {
      circuit.recordFailure(err, { rateLimited: Boolean(err.rateLimited) });
      if (circuit.status().state === 'open') stats.circuitOpens += 1;
      errors.push({
        stage: 'search',
        task: `${task.key}|p${nextPageNum}`,
        source: task.source,
        error: String(err.message || err),
      });
      stopReason = 'error';
      break;
    }
    circuit.recordSuccess();
    pagesFetched += 1;

    const signature = pageSignature(nextPage.listings);
    const isAdjacentDuplicate = nextPage.rawCount > 0 && signature && signature === prevSignature;
    const isCycle = nextPage.rawCount > 0 && signature && seenSignatures.has(signature);
    if (nextPage.rawCount === 0 || isCycle) {
      currentPageNum = nextPageNum;
      page = nextPage;
      const nextStat = computePageStats(nextPage, { repo, cutoffAt });
      nextStat.page = nextPageNum;
      pageStats.push(nextStat);
      stopReason = nextPage.rawCount === 0 ? 'exhausted' : isAdjacentDuplicate ? 'duplicate' : 'cycle';
      break;
    }

    const added = ingestSearchPage(nextPage, task, { candidateMap, stats, excludeDealers });
    totalAdded += added;
    const nextStat = computePageStats(nextPage, { repo, cutoffAt });
    nextStat.page = nextPageNum;
    pageStats.push(nextStat);
    console.error(`  [page ${nextPageNum}] raw=${nextPage.rawCount} +${added} total=${candidateMap.size}`);
    currentPageNum = nextPageNum;
    prevSignature = signature;
    if (signature) seenSignatures.add(signature);
    page = nextPage;

    if (isStale(nextStat)) { stopReason = 'cutoff'; break; }
  }

  return { finalPage: page, pagesFetched, lastPageNum: currentPageNum, totalAdded, pageStats, stopReason: stopReason || 'unknown' };
}

/**
 * Multi-source pipeline (Kijiji + AutoTrader + optional Facebook):
 *  1) search → candidate URLs
 *  2) detail enrich → full metadata + image pointers
 *  3) filter (incl. exclude_dealers) + intelligent extraction → SQLite
 */
/** `0`, `null`, or absent means "unlimited" — every matching listing gets a
 * detail fetch, bounded only by max_wall_ms / max_requests / the circuit
 * breaker. A positive number keeps the old fixed-cap behaviour. */
export function resolveMaxDetails(value) {
  if (value == null) return Infinity;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Infinity;
  return n;
}

/** Apply source-specific collection policy without mutating global Kijiji /
 * AutoTrader limits. Facebook's requested ceiling is narrower. */
export function configForSource(config, source) {
  if (source !== 'facebook') return config;
  const facebook = config.sources?.facebook || {};
  return {
    ...config,
    defaults: {
      ...config.defaults,
      min_price: facebook.min_price ?? config.defaults.min_price,
      max_price: facebook.max_price ?? config.defaults.max_price,
    },
    deal_policy: {
      ...config.deal_policy,
      inventory: {
        ...config.deal_policy.inventory,
        max_km_exclusive:
          facebook.max_km ?? config.deal_policy.inventory.max_km_exclusive,
      },
    },
  };
}

function modelPolicyKey(make, model) {
  return `${String(make || '').trim().toLowerCase()}|${String(model || '').trim().toLowerCase()}`;
}

/**
 * Re-evaluate persisted listings once when deal-policy semantics change.
 * Segmented runs only touch rows whose model is in their own scope, allowing
 * the six normal segments to roll the migration forward without one giant
 * startup transaction. Rows for models no longer collected are left alone.
 */
export function reclassifyStoredPolicy(repo, config) {
  const policyVersion = Number(config.deal_policy?.version);
  if (!Number.isInteger(policyVersion) || policyVersion < 1) {
    return { evaluated: 0, changed: 0 };
  }

  const models = new Map();
  for (const model of config.models || []) {
    models.set(modelPolicyKey(model.make, model.model), model);
    for (const alias of model.aliases || []) {
      models.set(modelPolicyKey(model.make, alias), model);
    }
  }

  const decisions = [];
  for (const listing of repo.getListingsNeedingPolicy(policyVersion)) {
    const model =
      models.get(modelPolicyKey(listing.search_make, listing.search_model)) ||
      models.get(modelPolicyKey(listing.make, listing.model));
    if (!model) continue;

    const verdict = evaluateListing(
      {
        ...listing,
        description: listing.description_text,
        priceNumeric:
          listing.price_cents == null ? null : Number(listing.price_cents) / 100,
      },
      model,
      configForSource(config, listing.marketplace)
    );
    decisions.push({
      id: listing.id,
      tier: verdict.ok ? verdict.tier : 'discard',
      filter_reasons: JSON.stringify(verdict.reasons),
      previousTier: listing.tier,
      previousFilterReasons: listing.filter_reasons,
    });
  }

  return repo.applyPolicyDecisions(decisions, policyVersion);
}

/**
 * Convert silent budget/circuit truncation into explicit run-health problems.
 * A production run is only `ok` when every planned search completed or was
 * deliberately reused, exhaustive pagination reached a valid terminal
 * condition, and every selected detail was attempted.
 */
export function coverageProblems(stats, { smoke = false } = {}) {
  if (smoke) return [];
  const problems = [];
  const unfinished = Math.max(
    0,
    (stats.tasksTotal || 0) -
      (stats.tasksDone || 0) -
      (stats.tasksSkipped || 0) -
      (stats.tasksFailed || 0)
  );
  if (unfinished) {
    problems.push(`${unfinished} planned task${unfinished === 1 ? '' : 's'} never reached a terminal state`);
  }
  if (stats.searchStopReason) {
    problems.push(`search loop stopped on ${stats.searchStopReason}`);
  }

  const truncated = Object.entries(stats.paginationStats || {}).filter(([, value]) =>
    ['ceiling', 'wall_time', 'request_budget', 'circuit_open', 'error', 'unknown']
      .includes(value?.stopReason)
  );
  for (const [key, value] of truncated) {
    problems.push(`exhaustive search ${key} stopped on ${value.stopReason}`);
  }

  const circuitSkips = Object.values(stats.bySource || {}).reduce(
    (sum, source) => sum + Number(source?.tasksSkippedCircuit || 0),
    0
  );
  if (circuitSkips) {
    problems.push(`${circuitSkips} search task${circuitSkips === 1 ? '' : 's'} skipped on an open circuit`);
  }

  if ((stats.detailsPending || 0) > 0) {
    const reason = stats.detailStopReason ? ` (${stats.detailStopReason})` : '';
    problems.push(`${stats.detailsPending} detail request${stats.detailsPending === 1 ? '' : 's'} left pending${reason}`);
  }
  return problems;
}

/**
 * Decide whether a listing needs another detail request. Search still covers
 * every result; this only avoids downloading an unchanged detail page again.
 * New/never-enriched rows, visible card changes, and periodic refreshes all
 * remain eligible, so there is no count-based coverage cap.
 */
export function shouldFetchDetail(candidate, existing, {
  now = Date.now(),
  refreshHours = 168,
} = {}) {
  if (!existing?.enriched_at) return true;

  const stub = candidate?.stub || {};
  const comparisons = [
    [stub.url || candidate?.url, existing.url],
    [stub.title, existing.title],
    [stub.year, existing.year],
    [stub.km, existing.km],
    [
      stub.price_cents ??
        (stub.priceNumeric != null && Number.isFinite(Number(stub.priceNumeric))
          ? Math.round(Number(stub.priceNumeric) * 100)
          : null),
      existing.price_cents,
    ],
  ];
  if (comparisons.some(([observed, stored]) => observed != null && observed !== stored)) {
    return true;
  }

  const hours = Number(refreshHours);
  if (!(hours > 0)) return false;
  const enrichedAt = new Date(existing.enriched_at).getTime();
  if (!Number.isFinite(enrichedAt)) return true;
  return now - enrichedAt >= hours * 60 * 60 * 1000;
}

/** Bulk-partition candidates so incremental selection adds one metadata query,
 * rather than one SQLite lookup for every search result. */
export function partitionDetailCandidates(candidates, repo, options = {}) {
  const ids = (candidates || []).map((candidate) => candidate?.stub?.id).filter(Boolean);
  const existingById = repo.getListingDetailMeta(ids);
  const detailCandidates = [];
  const unchangedListingIds = [];
  for (const candidate of candidates || []) {
    const id = candidate?.stub?.id;
    if (shouldFetchDetail(candidate, existingById.get(id), options)) {
      detailCandidates.push(candidate);
    } else if (id) {
      unchangedListingIds.push(id);
    }
  }
  return {
    detailCandidates,
    unchangedListingIds,
    knownListingIds: [...existingById.keys()],
  };
}

/**
 * Resolve whether periodic mid-run D1 checkpoint pushes (work item 7) are
 * active, and their interval. `options.checkpointMinutes` (CLI
 * `--checkpoint-minutes`) overrides `config.defaults.checkpoint_push_minutes`
 * (default 5; 0/absent disables). Even when an interval is configured,
 * checkpointing silently no-ops without both CLOUDFLARE_* env vars — that's
 * the normal case for local dev runs, which have no D1 to push to.
 */
export function resolveCheckpointConfig(config, options = {}, env = process.env) {
  const minutes =
    options.checkpointMinutes != null
      ? Number(options.checkpointMinutes)
      : Number(config?.defaults?.checkpoint_push_minutes ?? 5);
  const intervalMs = Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
  const hasEnv =
    (Boolean(env.CLOUDFLARE_API_TOKEN) && Boolean(env.CLOUDFLARE_ACCOUNT_ID)) ||
    env.ENABLE_D1_CHECKPOINT === 'true' ||
    options.checkpointMinutes != null;
  return { intervalMs, enabled: intervalMs > 0 && hasEnv };
}

/** Pure trigger check for a checkpoint boundary — has enough wall-clock time
 * elapsed since the last (attempted) checkpoint to try another one. */
export function shouldCheckpoint({ enabled, intervalMs, lastAt }, now = Date.now()) {
  if (!enabled || !(intervalMs > 0)) return false;
  return now - lastAt >= intervalMs;
}

/**
 * Push whatever has changed in the local SQLite file since `watermark` to D1
 * (via `pushFn`, defaulting to the real `pushToD1`, injectable for tests).
 * A failed push is tolerated — it does NOT throw, and the caller keeps the
 * old watermark so the *next* checkpoint (or the run's final d1-push step in
 * the workflow) still covers the gap. The watermark only advances on a
 * confirmed-successful push, to the instant the push was *started* (not
 * finished) so nothing written during the push itself is skipped next time.
 */
export function runCheckpoint({ pushFn = pushToD1, dbPath, watermark }) {
  const capturedAt = nowIso();
  try {
    pushFn({ dbPath, since: watermark });
    return { ok: true, watermark: capturedAt };
  } catch (err) {
    return { ok: false, error: err, watermark };
  }
}

/** Attempt a checkpoint at a safe task boundary if the interval has elapsed;
 * mutates `state.lastAt`/`state.watermark` and `stats.checkpointsPushed`/
 * `checkpointsFailed` in place. No-ops entirely when disabled. Never called
 * mid-request — only between tasks/candidates in `runScan`'s loops. */
function maybeCheckpoint(state, stats) {
  if (!shouldCheckpoint(state)) return;
  state.lastAt = Date.now(); // reset on attempt, success or failure, to avoid hammering
  const result = runCheckpoint({ pushFn: state.pushFn, dbPath: state.dbPath, watermark: state.watermark });
  if (result.ok) {
    const pushedSince = state.watermark;
    state.watermark = result.watermark;
    stats.checkpointsPushed += 1;
    console.error(`[checkpoint] pushed D1 deltas since ${pushedSince} -> watermark advanced to ${state.watermark}`);
  } else {
    stats.checkpointsFailed += 1;
    console.error(`[checkpoint] push failed, watermark stays at ${state.watermark}: ${result.error?.message || result.error}`);
  }
}

export async function runScan(config, { cache, repo, options = {} }) {
  const smoke = Boolean(options.smoke);
  const d = config.defaults;
  const detailDelayMs = d.detail_request_delay_ms ?? d.request_delay_ms;
  const detailJitterMs = d.detail_request_jitter_ms ?? d.request_jitter_ms;
  const excludeDealers = d.exclude_dealers !== false;
  const maxDetails = options.maxDetails != null
    ? resolveMaxDetails(options.maxDetails)
    : smoke
      ? 20
      : resolveMaxDetails(d.max_detail_fetches);
  const taskReuseHours = d.task_reuse_hours ?? 8;
  const { location, tasks } = planTasks(config, { smoke });

  // Freshness cutoff (work item 3): off by default (0/absent config, no CLI
  // flag) — full exhaustive crawl, unchanged. Never active in smoke mode.
  const maxAgeDays = resolveMaxAgeDays(options.maxAgeDays != null ? options.maxAgeDays : d.max_age_days);
  const cutoffAt = !smoke && maxAgeDays > 0 ? Date.now() - maxAgeDays * 24 * 60 * 60 * 1000 : null;

  // Mid-run D1 checkpointing (work item 7): periodic delta pushes at safe
  // task boundaries so a crash/timeout doesn't lose the whole run's progress.
  const checkpointCfg = resolveCheckpointConfig(config, options);
  const checkpointState = {
    ...checkpointCfg,
    lastAt: Date.now(),
    watermark: null, // set once `run.startedAt` is known, below
    dbPath: defaultDbPath(config._root),
    pushFn: options.pushToD1Fn || pushToD1,
  };

  // openMs applies to HARD failures only. Rate limits (429) use the short
  // exponential ladder in CircuitBreaker (1m → 2m → 4m …, capped), which the task
  // loop waits out rather than abandoning the source for the rest of the run.
  const circuits = {
    kijiji: new CircuitBreaker(cache, { source: 'kijiji', openMs: 2 * 60 * 60 * 1000 }),
    autotrader: new CircuitBreaker(cache, { source: 'autotrader', openMs: 2 * 60 * 60 * 1000 }),
    facebook: new CircuitBreaker(cache, { source: 'facebook', openMs: 6 * 60 * 60 * 1000 }),
  };

  const kijiji = new KijijiClient({
    userAgent: d.user_agent,
    delayMs: d.request_delay_ms,
    jitterMs: d.request_jitter_ms,
  });
  const autotrader = new AutoTraderClient({
    userAgent: d.user_agent,
    delayMs: d.request_delay_ms,
    jitterMs: d.request_jitter_ms,
    baseUrl: config.sources?.autotrader?.base_url,
  });
  const facebook = new FacebookClient({
    userAgent: d.user_agent,
    delayMs: Math.max(d.request_delay_ms, 600),
    jitterMs: d.request_jitter_ms,
    requireProxy: config.sources?.facebook?.enabled === true,
  });

  const runId = makeRunId();
  const run = cache.beginRun({
    id: runId,
    smoke,
    location: location.name,
    taskCount: tasks.length,
    excludeDealers,
  });
  // Prefer shared run id when cache supports it
  const cacheRunId = run.id || runId;
  repo.createRun({
    id: cacheRunId,
    started_at: run.startedAt,
    status: 'running',
    location: location.name,
  });
  checkpointState.watermark = run.startedAt;

  const started = Date.now();
  const stats = {
    tasksTotal: tasks.length,
    tasksDone: 0,
    tasksSkipped: 0,
    tasksFailed: 0,
    searchRequests: 0,
    searchResultsSeen: 0,
    duplicatesFound: 0,
    detailRequests: 0,
    candidates: 0,
    enriched: 0,
    savedAlert: 0,
    savedReview: 0,
    excluded: 0,
    dealersExcluded: 0,
    newListings: 0,
    circuitOpens: 0,
    circuitWaits: 0,
    circuitWaitMs: 0,
    sellerPrivate: 0,
    sellerDealer: 0,
    sellerUnknown: 0,
    sellerConflicts: 0,
    checkpointsPushed: 0,
    checkpointsFailed: 0,
    bySource: {},
    paginationStats: {},
  };
  const errors = [];
  const candidateMap = new Map();

  const policyResult = reclassifyStoredPolicy(repo, config);
  stats.policyRowsEvaluated = policyResult.evaluated;
  stats.policyRowsChanged = policyResult.changed;
  if (policyResult.evaluated) {
    console.error(
      `[policy] v${config.deal_policy.version}: ${policyResult.evaluated} stored listings evaluated, ` +
        `${policyResult.changed} decisions changed`
    );
  }

  const maxDetailsLabel = Number.isFinite(maxDetails) ? maxDetails : 'unlimited';
  console.error(
    `[scan] ${tasks.length} tasks · details≤${maxDetailsLabel} · exclude_dealers=${excludeDealers} · ${location.name}`
  );

  for (const task of tasks) {
    if (Date.now() - started > d.max_wall_ms) {
      stats.searchStopReason = 'wall_time';
      break;
    }
    const totalRequests = kijiji.requestCount + autotrader.requestCount + facebook.requestCount;
    if (totalRequests >= d.max_requests) {
      stats.searchStopReason = 'request_budget';
      break;
    }

    const circuit = circuits[task.source];
    const prev = cache.getTask(task.key);
    if (prev?.state === 'done' && options.resume !== false && isFresh(prev, taskReuseHours)) {
      stats.tasksSkipped += 1;
      continue;
    }
    if (!circuit.canExecute()) {
      // A rate-limit pause is a "come back in a minute", and a multi-hour run can
      // almost always afford that. Skipping instead is what silently reduced Kijiji
      // to one search task per run: the source was written off on its first 429 and
      // never retried, because nothing in the loop ever came back to it.
      const waitMs = circuit.msUntilClose();
      const budgetLeft = d.max_wall_ms - (Date.now() - started);
      if (waitMs > 0 && waitMs + CIRCUIT_WAIT_HEADROOM_MS < budgetLeft) {
        stats.circuitWaits += 1;
        stats.circuitWaitMs += waitMs;
        console.error(`[circuit:${task.source}] paused, waiting ${Math.round(waitMs / 1000)}s before ${task.key}`);
        await sleep(waitMs);
      }
      if (!circuit.canExecute()) {
        cache.markTask(task.key, 'skipped', { reason: 'circuit_open', at: nowIso() });
        stats.tasksSkipped += 1;
        bumpSource(stats, task.source, 'tasksSkippedCircuit');
        continue;
      }
    }

    cache.markTask(task.key, 'leased', { at: nowIso() });
    process.stderr.write(`[search:${task.source}] ${task.key} … `);
    try {
      const pageCtx = { kijiji, autotrader, facebook, excludeDealers, smoke, d };
      let page = await fetchTaskPage(task, task.page, pageCtx);

      circuit.recordSuccess();
      bumpSource(stats, task.source, 'searchOk');

      let added = ingestSearchPage(page, task, { candidateMap, stats, excludeDealers });
      let pagesFetched = 1;

      if (task.exhaustive && (task.source === 'kijiji' || task.source === 'autotrader')) {
        const result = await paginateExhaustive({
          task,
          firstPage: page,
          ctx: { ...pageCtx, started, circuit, stats, errors, candidateMap, repo, cutoffAt },
        });
        pagesFetched = result.pagesFetched;
        page = result.finalPage;
        added += result.totalAdded;
        recordPaginationStats(stats, task, { pageStats: result.pageStats, stopReason: result.stopReason });
      } else if (task.source === 'kijiji' || task.source === 'autotrader') {
        const pageStat = computePageStats(page, { repo, cutoffAt });
        pageStat.page = task.page;
        recordPaginationStats(stats, task, { pageStats: [pageStat], stopReason: 'fixed_page' });
      }

      cache.markTask(task.key, 'done', { at: nowIso(), rawCount: page.rawCount, added, pagesFetched });
      stats.tasksDone += 1;
      bumpSource(stats, task.source, 'pagesFetched', pagesFetched);
      console.error(`ok raw=${page.rawCount} pages=${pagesFetched} +${added} total=${candidateMap.size}`);
    } catch (err) {
      stats.tasksFailed += 1;
      circuit.recordFailure(err, { rateLimited: Boolean(err.rateLimited) });
      if (circuit.status().state === 'open') stats.circuitOpens += 1;
      cache.markTask(task.key, 'failed', { at: nowIso(), error: String(err.message || err) });
      errors.push({ stage: 'search', task: task.key, source: task.source, error: String(err.message || err) });
      console.error(`FAIL ${err.message}`);
      if (err.rateLimited) {
        // continue other sources
      }
    }
    if (stats.tasksDone % 5 === 0) cache.save();
    maybeCheckpoint(checkpointState, stats); // safe boundary: between tasks, never mid-request
  }

  stats.candidates = candidateMap.size;
  stats.searchRequests = kijiji.requestCount + autotrader.requestCount + facebook.requestCount;

  const rankedCandidates = [...candidateMap.values()].sort(
    (a, b) => scoreCandidate(b, repo) - scoreCandidate(a, repo)
  );
  const incremental = partitionDetailCandidates(rankedCandidates, repo, {
    refreshHours: d.detail_refresh_hours ?? 168,
  });
  stats.uniqueCandidates = candidateMap.size;
  stats.knownCandidates = incremental.knownListingIds?.length || 0;
  stats.newCandidates = Math.max(0, stats.uniqueCandidates - stats.knownCandidates);
  repo.touchListingsSeen(incremental.unchangedListingIds);
  stats.detailsSkippedUnchanged = incremental.unchangedListingIds.length;
  const candidates = interleaveCandidatesBySource(incremental.detailCandidates);

  console.error(
    `[enrich] ${Math.min(candidates.length, maxDetails)} / ${candidates.length} details · ` +
      `${stats.detailsSkippedUnchanged} unchanged listings touched without refetch`
  );
  let detailCount = 0;
  for (const c of candidates) {
    maybeCheckpoint(checkpointState, stats); // safe boundary: between candidates, never mid-request
    if (detailCount >= maxDetails) {
      stats.detailStopReason = 'detail_limit';
      break;
    }
    if (Date.now() - started > d.max_wall_ms) {
      stats.detailStopReason = 'wall_time';
      break;
    }
    const circuit = circuits[c.source];
    if (!circuit.canExecute()) {
      // Same reasoning as the search loop: a short rate-limit pause is worth
      // waiting out, because skipping here means the listing's last_seen_at is
      // never refreshed and it looks delisted on the next pass.
      const waitMs = circuit.msUntilClose();
      const budgetLeft = d.max_wall_ms - (Date.now() - started);
      if (waitMs > 0 && waitMs + CIRCUIT_WAIT_HEADROOM_MS < budgetLeft) {
        stats.circuitWaits += 1;
        stats.circuitWaitMs += waitMs;
        console.error(`[circuit:${c.source}] paused, waiting ${Math.round(waitMs / 1000)}s before details`);
        await sleep(waitMs);
      }
      if (!circuit.canExecute()) {
        bumpSource(stats, c.source, 'detailsSkippedCircuit');
        continue;
      }
    }

    detailCount += 1;
    stats.detailRequests += 1;
    process.stderr.write(`[detail:${c.source}] ${c.stub.id} … `);
    try {
      let detail;
      if (c.source === 'kijiji') {
        detail = await fetchListingDetail(c.url, { userAgent: d.user_agent });
        detail.marketplace = 'kijiji';
        await sleep(jitter(detailDelayMs, detailJitterMs));
      } else if (c.source === 'autotrader') {
        detail = await fetchAutoTraderDetail(c.url, { userAgent: d.user_agent });
        await sleep(jitter(detailDelayMs, detailJitterMs));
      } else if (c.source === 'facebook') {
        detail = await facebook.fetchDetail(c.stub.id);
        // fill make/model from search context when FB omits structured fields
        detail.make = detail.make || c.model.make;
        detail.model = detail.model || c.model.model;
      } else {
        throw new Error(`Unknown source ${c.source}`);
      }

      circuit.recordSuccess();
      stats.enriched += 1;
      bumpSource(stats, c.source, 'detailOk');

      const resolvedModel = resolveModelName(detail.model, c.model);
      const makeName = detail.make && detail.make.toLowerCase() !== 'other' ? detail.make : c.model.make;
      const merged = {
        ...detail,
        make: makeName,
        model: resolvedModel.model,
        // 'listing' = the listing stated its own model; 'search' = we inferred it from
        // the query that found this listing, so it must not be priced as fact.
        model_source: resolvedModel.source,
        marketplace: detail.marketplace || c.source,
        search_make: c.model.make,
        search_model: c.model.model,
        raw_search_json: c.stub,
        is_dealer: detail.is_dealer,
        for_sale_by: detail.for_sale_by,
        seller_type: detail.seller?.seller_type,
      };
      merged.dedupe_key = buildDedupeKey(merged);
      merged.seller_classification = classifySeller(merged);

      const modelForFilter = { ...c.model, years: [c.yearMin, c.yearMax] };
      const filterConfig = configForSource(config, c.source);
      const verdict = evaluateListing(
        {
          title: merged.title,
          description: merged.description_text,
          year: merged.year,
          km: merged.km,
          priceNumeric: merged.price_cents != null ? merged.price_cents / 100 : null,
          model: merged.model,
          make: merged.make,
          is_dealer: merged.is_dealer,
          for_sale_by: merged.for_sale_by,
          seller_type: merged.seller_type,
          seller: merged.seller,
          seller_classification: merged.seller_classification,
        },
        modelForFilter,
        filterConfig
      );

      merged.year = verdict.year ?? merged.year;
      merged.km = verdict.km ?? merged.km;
      merged.tier = verdict.ok ? verdict.tier : 'discard';
      merged.filter_reasons = verdict.reasons;
      merged.policy_version = config.deal_policy?.version ?? null;

      const { isNew } = repo.upsertListing(merged);
      if (isNew) stats.newListings += 1;

      repo.saveSellerClassification({
        listing_id: merged.id,
        run_id: cacheRunId,
        classification: merged.seller_classification.classification,
        confidence: merged.seller_classification.confidence,
        private_confidence: merged.seller_classification.private_confidence,
        conflict: merged.seller_classification.conflict,
        reason_codes: merged.seller_classification.reason_codes,
        signals: merged.seller_classification.signals,
        classified_at: nowIso(),
      });

      if (merged.seller_classification.classification === 'private') stats.sellerPrivate += 1;
      else if (merged.seller_classification.classification === 'dealer') stats.sellerDealer += 1;
      else stats.sellerUnknown += 1;

      if (merged.seller_classification.conflict) stats.sellerConflicts += 1;

      if (!verdict.ok) {
        stats.excluded += 1;
        if (verdict.reasons.includes('dealer_excluded')) stats.dealersExcluded += 1;
        console.error(`excl ${verdict.reasons.join(',')}`);
        continue;
      }

      if (verdict.tier === 'alert') stats.savedAlert += 1;
      else stats.savedReview += 1;

      const extracted = extractFromListing({ ...merged, attrs: merged.attrs });
      repo.saveExtractions(merged.id, 'intelligent', extracted);

      console.error(
        `ok ${merged.year || '?'} ${merged.make} ${merged.model} $${merged.price_cents != null ? merged.price_cents / 100 : '?'} km=${merged.km ?? '?'} class=${merged.seller_classification.classification} conf=${merged.seller_classification.confidence} imgs=${merged.image_count} seller=${merged.seller?.name || '?'}`
      );
    } catch (err) {
      circuit.recordFailure(err, { rateLimited: Boolean(err.rateLimited) });
      if (circuit.status().state === 'open') stats.circuitOpens += 1;
      errors.push({ stage: 'detail', id: c.stub.id, source: c.source, error: String(err.message || err) });
      console.error(`FAIL ${err.message}`);
    }
  }

  stats.durationMs = Date.now() - started;
  stats.circuits = Object.fromEntries(Object.entries(circuits).map(([k, v]) => [k, v.status()]));
  stats.searchRequests = kijiji.requestCount + autotrader.requestCount + facebook.requestCount;
  stats.excludeDealers = excludeDealers;
  stats.tasksUnfinished = Math.max(
    0,
    stats.tasksTotal - stats.tasksDone - stats.tasksSkipped - stats.tasksFailed
  );
  stats.detailsPending = Math.max(0, candidates.length - detailCount);
  if (stats.detailsPending > 0 && !stats.detailStopReason) {
    stats.detailStopReason = 'circuit_open';
  }
  stats.coverageProblems = coverageProblems(stats, { smoke });
  for (const problem of stats.coverageProblems) {
    console.error(`[coverage] ${problem}`);
    errors.push({ stage: 'coverage', error: problem });
  }

  // A source that was planned but produced nothing is a partial run even when
  // every other source is healthy and nothing threw. Without this a scan that
  // reached exactly one of 88 planned Kijiji searches still reported `ok`.
  stats.starvedSources = starvedSources(tasks, stats);
  if (stats.starvedSources.length) {
    for (const s of stats.starvedSources) {
      const skipped = stats.bySource?.[s]?.tasksSkippedCircuit || 0;
      console.error(`[starved] ${s}: 0 successful searches (${skipped} tasks skipped on an open circuit)`);
      errors.push({ stage: 'search', source: s, error: `source starved: no successful search (${skipped} skipped on open circuit)` });
    }
  }

  const status =
    stats.enriched === 0 && stats.tasksFailed > 0
      ? 'failed'
      : errors.length || stats.starvedSources.length
        ? 'partial'
        : 'ok';

  cache.finishRun(cacheRunId, stats, status);
  cache.save();
  repo.finishRun(cacheRunId, { status, stats, errors });

  const matches = repo.search({
    tier: 'alert',
    year_min: Math.min(...config.models.map((m) => (m.years || [d.year_min])[0])),
    year_max: Math.max(...config.models.map((m) => (m.years || [d.year_max])[1])),
    max_km: d.max_km,
    private_only: excludeDealers ? '1' : undefined,
    minimum_private_confidence: config.deal_policy?.seller?.minimum_private_confidence ?? 0.6,
    limit: 200,
    sort: 'posted_at_desc',
  });

  const newAlerts = matches.results.filter(
    (m) => m.first_seen_at && new Date(m.first_seen_at).getTime() >= new Date(run.startedAt).getTime()
  );

  return {
    runId: cacheRunId,
    status,
    location: location.name,
    stats,
    errors,
    matches: matches.results,
    newAlerts,
    startedAt: run.startedAt,
    finishedAt: nowIso(),
  };
}

function isFresh(prev, hours) {
  const ts = prev.at || prev.updatedAt || prev.runDay;
  if (!ts) return false;
  // legacy runDay (YYYY-MM-DD) → treat as start of that UTC day
  const when = /^\d{4}-\d{2}-\d{2}$/.test(ts) ? new Date(`${ts}T00:00:00Z`) : new Date(ts);
  if (Number.isNaN(when.getTime())) return false;
  return Date.now() - when.getTime() < hours * 3600 * 1000;
}

function bumpSource(stats, source, key, by = 1) {
  if (!stats.bySource[source]) stats.bySource[source] = {};
  stats.bySource[source][key] = (stats.bySource[source][key] || 0) + by;
}

/* Resolve the model, and say where it came from.
   The fallback here is load-bearing and was previously invisible. When a listing
   carries no usable model of its own, this returns the model of the SEARCH that
   found the listing — a guess, and usually a good one, but a guess. Downstream that
   guess became `search_model`, which the pricing model treats as fact: it fits a
   per-model dummy, so a listing filed under the wrong model is valued as that model.
   A 2026 listing whose own page says only "Toyota for $12,333" was priced as a
   $80,000 Tacoma and went straight to the top of the buy list at -85%.
   Returning the provenance lets the pricing layer decline to price a guess, instead
   of every consumer having to re-derive which models were inferred. */
export function resolveModelName(detailModel, configModel) {
  const m = String(detailModel || '').trim();
  if (!m || /^other$/i.test(m) || /^unknown$/i.test(m) || /^unspecified$/i.test(m)) {
    return { model: configModel.model, source: 'search' };
  }
  return { model: m, source: 'listing' };
}

function scoreCandidate(c, repo) {
  let score = 0;
  const title = c.stub.title || '';
  const y = parseYear(title) ?? c.stub.year;
  if (y != null && y >= c.yearMin && y <= c.yearMax) score += 50;
  else if (y != null) score -= 20;
  const names = [c.model.model, ...(c.model.aliases || [])].map((x) => String(x).toLowerCase());
  if (names.some((n) => title.toLowerCase().includes(n.toLowerCase()) && n.length > 1)) score += 20;
  if (title.toLowerCase().includes(String(c.model.make).toLowerCase())) score += 5;
  if (c.stub.is_dealer === false) score += 15;
  if (c.stub.is_dealer === true) score -= 30;
  const row = repo.db.prepare('SELECT enriched_at, tier FROM listings WHERE id = ?').get(c.stub.id);
  if (!row?.enriched_at) score += 10;
  if (row?.tier === 'alert') score -= 5;
  return score;
}

export function interleaveCandidatesBySource(candidates, sourceOrder = ['kijiji', 'autotrader', 'facebook']) {
  const groups = new Map();
  for (const candidate of candidates || []) {
    const source = candidate.source || 'unknown';
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push(candidate);
  }
  const orderedSources = [
    ...sourceOrder.filter((source) => groups.has(source)),
    ...[...groups.keys()].filter((source) => !sourceOrder.includes(source)).sort(),
  ];
  const out = [];
  let index = 0;
  while (out.length < (candidates || []).length) {
    let added = false;
    for (const source of orderedSources) {
      const candidate = groups.get(source)?.[index];
      if (!candidate) continue;
      out.push(candidate);
      added = true;
    }
    if (!added) break;
    index += 1;
  }
  return out;
}
