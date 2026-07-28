import { evaluateUndervalue } from '../core/deal-policy.js';
import { median } from './comps.js';
import { LiveComparableEstimator } from './live-comps.js';
import { estimateRepairs } from './repairs.js';
import { computeDealScore, sellerConfidence } from './score.js';
import { meetsPrivateConfidence, resolveSellerClassification } from '../seller/classify.js';

export async function priceAndScoreCandidates(
  candidates,
  { repo, config, runId, maxCandidates = 10, estimator = new LiveComparableEstimator(config) }
) {
  const ordered = (candidates || [])
    .filter((candidate) => candidate.url_check?.ok)
    .filter(hasPricingInputs)
    .sort((a, b) => pricingReadiness(b, config) - pricingReadiness(a, config))
    .slice(0, maxCandidates);
  const outcomes = [];
  const errors = [];

  for (const candidate of ordered) {
    const repairs = estimateRepairs(candidate, config.repair_costs);
    const estimates = [];
    for (const source of ['autotrader', 'kijiji']) {
      try {
        const estimate = await estimator.estimate(source, candidate);
        if (!estimate) {
          outcomes.push({ listing_id: candidate.id, source, status: 'invalid_evidence' });
          continue;
        }
        if (estimate.status !== 'ok') {
          outcomes.push({ listing_id: candidate.id, source, status: estimate.status, sample_size: estimate.sample_size });
          continue;
        }

        const expectedMethod = source === 'autotrader' ? 'autotrader_asking_comps' : (source === 'kijiji' ? 'kijiji_asking_comps' : null);
        const minSamples = config?.deal_policy?.pricing?.minimum_samples;

        const isValid = hasValidValuationEvidence(estimate, {
          minimumSamples: minSamples,
          expectedMethod,
        });

        if (!isValid) {
          outcomes.push({ listing_id: candidate.id, source, status: 'invalid_evidence' });
          continue;
        }

        const stored = repo.saveValuation({
          listing_id: candidate.id,
          run_id: runId,
          method: estimate.method,
          estimated_value_cents: estimate.estimated_value_cents,
          currency: 'CAD',
          sample_size: estimate.sample_size,
          private_sample_size: estimate.private_sample_size,
          dealer_sample_size: estimate.dealer_sample_size,
          confidence: estimate.confidence,
          evidence: estimate.evidence,
        });
        estimates.push(stored);
      } catch (error) {
        errors.push({
          listing_id: candidate.id,
          stage: `pricing:${source}`,
          error: String(error?.message || error),
        });
      }
    }

    const distinctMethods = new Set(estimates.map((e) => e.method));
    if (distinctMethods.size < 2) {
      outcomes.push({ listing_id: candidate.id, status: 'insufficient_methods', methods: distinctMethods.size });
      continue;
    }

    const estimatedMarketCents = median(estimates.map((estimate) => estimate.estimated_value_cents));
    const marketAfterRepairsCents = Math.max(0, estimatedMarketCents - repairs.total_cents);
    const undervalue = evaluateUndervalue(
      {
        askingPriceCents: candidate.price_cents,
        marketAfterRepairsCents,
      },
      config.deal_policy
    );

    const sc = resolveSellerClassification(candidate);

    const excludeDealers = config.defaults?.exclude_dealers ?? config.deal_policy?.seller?.exclude_dealers ?? true;
    const threshold = config.deal_policy?.seller?.minimum_private_confidence ?? 0.6;
    const sellerReleasePassed = !excludeDealers || meetsPrivateConfidence(sc, threshold);

    const privateConfidence = sellerConfidence(candidate);
    const scored = computeDealScore(
      {
        listing: candidate,
        undervalue,
        urlOk: candidate.url_check.ok,
        sellerConfidenceValue: privateConfidence,
        riskFlags: repairs.risk_flags,
      },
      config.deal_policy
    );

    let isDeal = Boolean(candidate.url_check.ok && undervalue.isDeal);
    isDeal = isDeal && sellerReleasePassed;

    const savedScore = repo.saveDealScore({
      listing_id: candidate.id,
      run_id: runId,
      score: scored.score,
      asking_price_cents: candidate.price_cents,
      estimated_market_cents: estimatedMarketCents,
      repair_cost_cents: repairs.total_cents,
      market_after_repairs_cents: marketAfterRepairsCents,
      residual_margin_cents: undervalue.residualMarginCents,
      residual_margin_percent: undervalue.residualMarginPercent,
      required_discount_cents: undervalue.requiredDiscountCents,
      is_deal: isDeal,
      seller_confidence: privateConfidence,
      risk_flags: repairs.risk_flags,
      components: {
        max_bid_cents: undervalue.maxAskCents,
        repair_items: repairs.items,
        valuation_methods: estimates.map((estimate) => estimate.method),
        score_raw: scored.raw,
        score_points: scored.points,
        seller_classification: sc,
        seller_private_confidence: sc.private_confidence,
        seller_release_passed: sellerReleasePassed,
      },
    });
    outcomes.push({
      listing_id: candidate.id,
      status: 'scored',
      methods: estimates.length,
      is_deal: savedScore.is_deal,
      score: savedScore.score,
    });
  }

  return { processed: ordered.length, outcomes, errors };
}

export function hasValidValuationEvidence(
  valuation,
  { minimumSamples, expectedMethod } = {}
) {
  const evidence = valuation?.evidence;
  const methodAllowed = expectedMethod
    ? valuation?.method === expectedMethod
    : ['autotrader_asking_comps', 'kijiji_asking_comps'].includes(valuation?.method);
  return Boolean(
    Number.isInteger(valuation?.estimated_value_cents)
    && valuation.estimated_value_cents >= 0
    && methodAllowed
    && Number.isInteger(valuation?.sample_size)
    && Number.isInteger(minimumSamples)
    && valuation.sample_size >= minimumSamples
    && evidence
    && typeof evidence === 'object'
    && typeof evidence.search_url === 'string'
    && evidence.search_url.trim()
    && typeof evidence.retrieved_at === 'string'
    && evidence.retrieved_at.trim()
    && Array.isArray(evidence.samples)
    && evidence.samples.length >= valuation.sample_size
    && evidence.samples.every((sample) => (
      sample
      && typeof sample.id === 'string'
      && sample.id.trim()
      && typeof sample.url === 'string'
      && sample.url.trim()
      && Number.isInteger(sample.year)
      && Number.isFinite(sample.km)
      && Number.isInteger(sample.price_cents)
      && sample.price_cents >= 0
    ))
  );
}

function hasPricingInputs(candidate) {
  return Boolean(
    candidate?.id
    && candidate?.url
    && candidate?.make
    && candidate?.model
    && Number.isInteger(candidate?.year)
    && Number.isFinite(candidate?.km)
    && Number.isInteger(candidate?.price_cents)
  );
}

function pricingReadiness(candidate, config) {
  // Marketplace result pages contain more useful samples near the newer end of
  // the inventory window. Prefer that coverage without changing deal policy.
  const coverageYear = Math.max(
    config.deal_policy.inventory.year_min,
    config.deal_policy.inventory.year_max - 2
  );
  let score = 100 - Math.abs(candidate.year - coverageYear) * 4;
  score += Math.min(candidate.image_count || 0, 10);
  // Within otherwise similar inventory, a lower ask is cheaper to validate and
  // more likely to satisfy the wholesale-margin gate.
  score -= candidate.price_cents / 100000;
  if (candidate.marketplace === 'autotrader') score += 2;
  if (/civic|corolla|cr-v|rav4/i.test(candidate.model || '')) score += 3;
  return score;
}
