import { AutoTraderClient, fetchAutoTraderDetail } from '../autotrader/client.js';
import { classifySeller } from '../seller/classify.js';
import { extractFromListing } from '../extract/intelligent.js';
import { KijijiClient } from '../kijiji/client.js';
import { buildDedupeKey } from './identity.js';
import { nowIso, sleep, jitter, slugifyQuery } from './util.js';

export async function runArchivePull(config, { repo, options = {} } = {}) {
  const defaults = config.defaults;
  const source = options.source || 'all';
  const sources = source === 'all' ? ['kijiji', 'autotrader'] : [source];
  const make = options.make || 'Honda';
  const modelName = options.model || 'Civic';
  const yearMin = Number(options.yearMin ?? 2015);
  const yearMax = Number(options.yearMax ?? 2020);
  const maxPages = Number(options.maxPages ?? 100);
  const startPage = Math.max(1, Number(options.startPage ?? 1));
  const maxRequests = Number(options.maxRequests ?? Math.max(defaults.max_requests || 900, 2000));
  const batchSize = Math.max(1, Number(options.batchSize ?? 25));
  const model = findModel(config, make, modelName, yearMin, yearMax);
  const location = config.locations[defaults.location_id];
  if (!location) throw new Error(`Unknown location_id: ${defaults.location_id}`);
  if (!sources.every((entry) => ['kijiji', 'autotrader'].includes(entry))) {
    throw new Error(`Unsupported archive source: ${source}`);
  }

  const runId = `archive_${Date.now()}`;
  repo.createRun({ id: runId, started_at: nowIso(), status: 'running', location: location.name });
  const kijiji = new KijijiClient({
    userAgent: defaults.user_agent,
    delayMs: defaults.request_delay_ms,
    jitterMs: defaults.request_jitter_ms,
  });
  const autotrader = new AutoTraderClient({
    userAgent: defaults.user_agent,
    delayMs: defaults.request_delay_ms,
    jitterMs: defaults.request_jitter_ms,
    baseUrl: config.sources?.autotrader?.base_url,
  });
  const stats = {
    runId,
    source,
    make,
    model: modelName,
    yearMin,
    yearMax,
    includeDealers: true,
    filters: { year_only: true, price: null, km: null, location: null, keywords: null },
    maxPages,
    startPage,
    maxRequests,
    batchSize,
    pages: 0,
    tasksDone: 0,
    tasksFailed: 0,
    searchObservations: 0,
    uniqueCandidates: 0,
    detailsAttempted: 0,
    detailRequests: 0,
    detailsOk: 0,
    detailsFailed: 0,
    outOfScope: 0,
    batchesCommitted: 0,
    requests: 0,
    bySource: {},
  };
  const errors = [];
  const candidates = new Map();
  let detailBatch = 0;

  const recordSource = (name, key) => {
    stats.bySource[name] ||= { pages: 0, observations: 0, candidates: 0, detailsOk: 0, detailsFailed: 0 };
    stats.bySource[name][key] += 1;
  };

  const saveObservation = (task, page, stub, position) => {
    const externalId = String(stub.id || `${position}`);
    const observationKey = `${runId}|${task.key}|${externalId}|${position}`;
    const observationId = repo.saveSearchObservation({
      run_id: runId,
      task_key: task.key,
      source: task.source,
      page_url: page.url,
      position,
      external_id: externalId,
      listing_url: stub.url,
      year: stub.year,
      km: stub.km,
      price_cents: stub.price_cents ?? (stub.priceNumeric == null ? null : Math.round(stub.priceNumeric * 100)),
      is_dealer: stub.is_dealer,
      raw_json: stub.raw_search_json || stub,
      normalized_json: stub,
      observation_key: observationKey,
      observed_at: nowIso(),
    });
    stats.searchObservations += 1;
    recordSource(task.source, 'observations');
    const candidateKey = `${task.source}|${externalId}`;
    const candidate = candidates.get(candidateKey) || {
      key: candidateKey,
      source: task.source,
      stub,
      observations: [],
    };
    candidate.observations.push({ observationId, observationKey, year: stub.year });
    candidates.set(candidateKey, candidate);
  };

  const searchPage = async (task, pageNumber) => {
    const page = task.source === 'kijiji'
      ? await kijiji.searchPage(task.searchDef, task.slug, pageNumber, {
          make: model.make,
          model: model.model,
          modelKey: `${model.make}_${model.model}`,
        })
      : await autotrader.searchPage(
          model,
          pageNumber,
          { make: model.make, model: model.model, modelKey: `${model.make}_${model.model}` },
          {
            privateOnly: false,
            pathTemplate: config.sources.autotrader?.path_template,
            query: config.sources.autotrader?.query,
          }
        );
    stats.requests = kijiji.requestCount + autotrader.requestCount;
    stats.pages += 1;
    recordSource(task.source, 'pages');
    for (const [position, stub] of page.listings.entries()) saveObservation(task, page, stub, position);
    return page;
  };

  const runPageSeries = async (task, { stopAtPages } = {}) => {
    let previousSignature = null;
    let repeated = 0;
    const pageLimit = Math.min(maxPages, stopAtPages || maxPages);
    for (let pageNumber = startPage; pageNumber <= pageLimit; pageNumber++) {
      if (stats.requests >= maxRequests) break;
      const pageTask = { ...task, key: `${task.key}|p${pageNumber}` };
      repo.saveScrapeTask({ run_id: runId, task_key: pageTask.key, state: 'leased', detail: { page: pageNumber } });
      try {
        const candidatesBefore = candidates.size;
        const page = await searchPage(pageTask, pageNumber);
        const newCandidates = candidates.size - candidatesBefore;
        const signature = page.listings.map((listing) => listing.id).join('|');
        if (signature && signature === previousSignature) repeated += 1;
        else repeated = 0;
        previousSignature = signature;
        repo.saveScrapeTask({
          run_id: runId,
          task_key: pageTask.key,
          state: 'done',
          detail: { pageUrl: page.url, rawCount: page.rawCount, added: page.listings.length, numberOfPages: page.numberOfPages || null },
        });
        stats.tasksDone += 1;
        if (!page.rawCount || newCandidates === 0 || repeated >= 1) break;
        if (pageNumber === pageLimit) stats.pageLimitReached = (stats.pageLimitReached || 0) + 1;
        if (page.numberOfPages && pageNumber >= page.numberOfPages) break;
        if (stopAtPages && pageNumber >= stopAtPages) break;
      } catch (error) {
        stats.tasksFailed += 1;
        const message = String(error?.message || error);
        errors.push({ stage: 'archive_search', task: pageTask.key, source: task.source, error: message });
        repo.saveScrapeTask({ run_id: runId, task_key: pageTask.key, state: 'failed', detail: { error: message } });
      }
    }
  };

  try {
    if (sources.includes('kijiji')) {
      const slug = slugifyQuery(`${model.make} ${model.model}`);
      for (const searchDef of location.searches) {
        await runPageSeries({
          key: `archive|kijiji|${searchDef.label}`,
          source: 'kijiji',
          searchDef,
          slug,
        });
      }
    }
    if (sources.includes('autotrader') && stats.requests < maxRequests) {
      const at = config.sources?.autotrader || {};
      await runPageSeries({ key: 'archive|autotrader', source: 'autotrader' });
    }
    stats.uniqueCandidates = candidates.size;
    for (const candidate of candidates.values()) {
      recordSource(candidate.source, 'candidates');
    }
    for (const candidate of candidates.values()) {
      const knownYear = candidate.stub.year;
      if (knownYear != null && (knownYear < yearMin || knownYear > yearMax)) {
        stats.outOfScope += 1;
        for (const observation of candidate.observations) {
          repo.markSearchObservationDetail(observation.observationKey, { status: 'out_of_scope' });
        }
        continue;
      }
      if (stats.requests >= maxRequests) break;
      stats.detailRequests += 1;
      stats.requests = kijiji.requestCount + autotrader.requestCount + stats.detailRequests;
      stats.detailsAttempted += 1;
      const startedAt = nowIso();
      for (const observation of candidate.observations) {
        repo.markSearchObservationDetail(observation.observationKey, { status: 'fetching', started_at: startedAt });
      }
      try {
        const detail = candidate.source === 'kijiji'
          ? await (async () => {
              const value = await import('../kijiji/detail.js');
              return value.fetchListingDetail(candidate.stub.url, { userAgent: defaults.user_agent });
            })()
          : await fetchAutoTraderDetail(candidate.stub.url, { userAgent: defaults.user_agent });
        const year = detail.year;
        const scopeStatus = year == null ? 'year_unknown' : year < yearMin || year > yearMax ? 'out_of_scope' : 'ok';
        const merged = {
          ...detail,
          marketplace: detail.marketplace || candidate.source,
          search_make: model.make,
          search_model: model.model,
          raw_search_json: candidate.stub,
          tier: 'raw',
          filter_reasons: [scopeStatus === 'ok' ? 'archive_year_scope' : `archive_${scopeStatus}`],
        };
        merged.dedupe_key = buildDedupeKey(merged);
        merged.seller_classification = classifySeller(merged);
        repo.upsertListing(merged);
        repo.saveSellerClassification({
          listing_id: merged.id,
          run_id: runId,
          classification: merged.seller_classification.classification,
          confidence: merged.seller_classification.confidence,
          private_confidence: merged.seller_classification.private_confidence,
          conflict: merged.seller_classification.conflict,
          reason_codes: merged.seller_classification.reason_codes,
          signals: merged.seller_classification.signals,
          classified_at: nowIso(),
        });
        repo.saveExtractions(merged.id, 'intelligent', extractFromListing(merged));
        repo.saveListingSnapshot({
          listing_id: merged.id,
          run_id: runId,
          observation_id: candidate.observations[0].observationId,
          source: candidate.source,
          status: scopeStatus,
          normalized_json: stripRawFields(merged),
          raw_detail_json: detail.raw_detail_json || detail,
        });
        for (const observation of candidate.observations) {
          repo.markSearchObservationDetail(observation.observationKey, {
            listing_id: merged.id,
            status: scopeStatus,
            finished_at: nowIso(),
          });
        }
        stats.detailsOk += 1;
        if (scopeStatus !== 'ok') stats.outOfScope += 1;
        recordSource(candidate.source, 'detailsOk');
      } catch (error) {
        const message = String(error?.message || error);
        stats.detailsFailed += 1;
        errors.push({ stage: 'archive_detail', source: candidate.source, id: candidate.stub.id, error: message });
        for (const observation of candidate.observations) {
          repo.markSearchObservationDetail(observation.observationKey, { status: 'error', error: message, finished_at: nowIso() });
        }
        repo.saveListingSnapshot({
          listing_id: candidate.stub.id,
          run_id: runId,
          observation_id: candidate.observations[0].observationId,
          source: candidate.source,
          status: 'error',
          detail_error: message,
          normalized_json: candidate.stub,
        });
        recordSource(candidate.source, 'detailsFailed');
      }
      detailBatch += 1;
      if (detailBatch >= batchSize) {
        detailBatch = 0;
        stats.batchesCommitted += 1;
        console.error(`[archive] committed batch ${stats.batchesCommitted} · details ${stats.detailsOk}/${stats.detailsAttempted}`);
      }
      if (stats.requests >= maxRequests) break;
      await sleep(jitter(defaults.request_delay_ms, defaults.request_jitter_ms));
    }
    stats.requests = kijiji.requestCount + autotrader.requestCount + stats.detailRequests;
    stats.batchesCommitted += detailBatch > 0 ? 1 : 0;
    const status = errors.length || stats.pageLimitReached ? 'partial' : 'ok';
    repo.finishRun(runId, { status, stats, errors });
    return { runId, status, stats, errors };
  } catch (error) {
    const message = String(error?.message || error);
    errors.push({ stage: 'archive', error: message });
    repo.finishRun(runId, { status: 'failed', stats, errors });
    throw error;
  }
}

function findModel(config, make, modelName, yearMin, yearMax) {
  const existing = config.models.find(
    (entry) => entry.make.toLowerCase() === make.toLowerCase() && entry.model.toLowerCase() === modelName.toLowerCase()
  );
  return existing || { make, model: modelName, query: `${make} ${modelName}`, years: [yearMin, yearMax] };
}

function stripRawFields(detail) {
  const { raw_detail_json, raw_search_json, ...normalized } = detail;
  return normalized;
}
