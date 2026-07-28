import { dedupeListings } from './identity.js';
import { verifyListingUrl } from '../verify/url.js';
import { hasValidValuationEvidence, priceAndScoreCandidates } from '../pricing/engine.js';
import { meetsPrivateConfidence } from '../seller/classify.js';

export async function runDealPipeline(
  scanResult,
  {
    repo,
    config,
    options = {},
    verifyUrl = verifyListingUrl,
    priceCandidates = priceAndScoreCandidates,
  }
) {
  const maxUrlChecks = options.maxUrlChecks ?? (options.smoke ? 12 : 60);
  const maxValuationCandidates = options.maxValuationCandidates ?? (options.smoke ? 1 : 10);
  const candidates = dedupeListings(scanResult.matches || []);
  const deals = [];
  const verificationErrors = [];
  const urlChecks = new Map();

  for (const [index, candidate] of candidates.entries()) {
    let urlCheck = null;
    if (index < maxUrlChecks) {
      urlCheck = await verifyUrl(candidate.url, {
        userAgent: config.defaults.user_agent,
        timeoutMs: options.urlTimeoutMs ?? 12000,
      });
      try {
        repo.saveUrlCheck({
          listing_id: candidate.id,
          run_id: scanResult.runId,
          url: candidate.url,
          ok: urlCheck.ok,
          http_status: urlCheck.http_status,
          final_url: urlCheck.final_url,
          soft_404: urlCheck.soft_404,
          reason: urlCheck.reason,
          checked_at: urlCheck.checked_at,
        });
      } catch (error) {
        urlCheck = {
          ...urlCheck,
          ok: false,
          reason: 'url_persist_failed',
        };
        verificationErrors.push({
          listing_id: candidate.id,
          stage: 'url_persist',
          error: String(error?.message || error),
        });
      }
    }
    urlChecks.set(candidate.id, urlCheck);
  }

  const candidatesWithChecks = candidates.map((candidate) => ({
    ...candidate,
    url_check: urlChecks.get(candidate.id) || null,
  }));
  const pricing = await priceCandidates(candidatesWithChecks, {
    repo,
    config,
    runId: scanResult.runId,
    maxCandidates: maxValuationCandidates,
  });

  let sellerReleaseBlocked = 0;
  let hardExclusionBlocked = 0;
  for (const candidate of candidatesWithChecks) {
    const valuations = repo.listValuations(candidate.id, { runId: scanResult.runId });
    const dealScore = repo.getDealScore(candidate.id, { runId: scanResult.runId });
    const sellerClassification = repo.getLatestSellerClassification(candidate.id, { runId: scanResult.runId });

    const excludeDealers = config.defaults?.exclude_dealers ?? config.deal_policy?.seller?.exclude_dealers ?? true;
    const threshold = config.deal_policy?.seller?.minimum_private_confidence ?? 0.6;
    const sellerReleasePassed = !excludeDealers || (
      sellerClassification
        ? meetsPrivateConfidence(sellerClassification, threshold)
        : false
    );

    // Fail-closed semantic condition gate: only a recorded `hard_excluded`
    // extraction (not_running | parts_only, from src/extract/condition.js)
    // bars a listing from deal confirmation. The listing stays in the
    // DB/dashboard with its flags — it just cannot be `confirmed`. Every
    // other condition flag is informational and never blocks.
    const extractions = repo.getExtractions?.(candidate.id, { extractor: 'intelligent' }) || [];
    const hardExclusionHit = extractions.find((row) => row.key === 'hard_excluded');
    const hardExclusionPassed = !hardExclusionHit;

    const validValuations = (valuations || []).filter((valuation) => hasValidValuationEvidence(
      valuation,
      { minimumSamples: config.deal_policy.pricing.minimum_samples }
    ));
    const valuationMethods = new Set(validValuations.map((valuation) => valuation.method));
    const hasDistinctValuations = valuationMethods.size >= 2;

    const otherwiseConfirmable = Boolean(candidate.url_check?.ok && dealScore?.is_deal && hasDistinctValuations);
    if (otherwiseConfirmable && !sellerReleasePassed) {
      sellerReleaseBlocked += 1;
    }
    if (otherwiseConfirmable && sellerReleasePassed && !hardExclusionPassed) {
      hardExclusionBlocked += 1;
    }

    deals.push({
      ...candidate,
      valuations,
      valuation_state: hasDistinctValuations ? 'ready' : 'pending',
      deal_score: dealScore,
      seller_classification: sellerClassification,
      seller_release_passed: sellerReleasePassed,
      hard_excluded: hardExclusionHit ? hardExclusionHit.value : null,
      hard_exclusion_passed: hardExclusionPassed,
      confirmed: Boolean(otherwiseConfirmable && sellerReleasePassed && hardExclusionPassed),
    });
  }

  const confirmed = deals.filter((deal) => deal.confirmed);
  const urlChecked = deals.filter((deal) => deal.url_check);
  return {
    runId: scanResult.runId,
    generatedAt: new Date().toISOString(),
    status: scanResult.status,
    scan: {
      status: scanResult.status,
      stats: scanResult.stats,
      errors: scanResult.errors,
    },
    stats: {
      candidates: candidates.length,
      urlChecks: urlChecked.length,
      liveUrls: urlChecked.filter((deal) => deal.url_check.ok).length,
      staleUrls: urlChecked.filter((deal) => !deal.url_check.ok).length,
      pendingValuation: deals.filter((deal) => deal.valuation_state === 'pending').length,
      pricedCandidates: pricing.processed,
      scoredCandidates: pricing.outcomes.filter((outcome) => outcome.status === 'scored').length,
      confirmed: confirmed.length,
      sellerReleaseBlocked,
      hardExclusionBlocked,
    },
    errors: [...verificationErrors, ...pricing.errors],
    pricing,
    deals,
    confirmed,
  };
}
