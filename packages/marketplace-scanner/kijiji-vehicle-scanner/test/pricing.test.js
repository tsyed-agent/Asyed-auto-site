import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/core/config.js';
import { median, trimmedMean, estimateComparableMarket } from '../src/pricing/comps.js';
import { estimateRepairs } from '../src/pricing/repairs.js';
import { computeDealScore, sellerConfidence } from '../src/pricing/score.js';
import { priceAndScoreCandidates } from '../src/pricing/engine.js';

const config = loadConfig();
const policy = config.deal_policy;

// Captured live observations from Canadian searches on 2026-07-21.
const CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS = Object.freeze([
  { id: 'at_36b948ac-6022-4b6e-826d-4f9ff6b6460a', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-black-cat_ma31gr200622va2411tr11703-36b948ac-6022-4b6e-826d-4f9ff6b6460a', make: 'Honda', model: 'Civic', year: 2019, km: 127201, price_cents: 1599000 },
  { id: 'at_55343aad-083e-4b26-bf63-c2cc35e989a9', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-grey-cat_ma31gr200622va2411tr11703-55343aad-083e-4b26-bf63-c2cc35e989a9', make: 'Honda', model: 'Civic', year: 2017, km: 120079, price_cents: 1499000 },
  { id: 'at_f0969457-f430-4605-b71e-2012be5b7025', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-red-cat_ma31gr200622va2411tr11703-f0969457-f430-4605-b71e-2012be5b7025', make: 'Honda', model: 'Civic', year: 2019, km: 150179, price_cents: 1499000 },
  { id: 'at_6af1b268-9c9d-4e0f-b4f3-2ed073398f48', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-grey-cat_ma31gr200622va2411tr11703-6af1b268-9c9d-4e0f-b4f3-2ed073398f48', make: 'Honda', model: 'Civic', year: 2019, km: 105468, price_cents: 1699000 },
  { id: 'at_3f594c49-c130-41c9-8b2c-36cd27a0d960', url: 'https://www.autotrader.ca/offers/honda-civic-si-manual-fully-certified-with-warranty-gasoline-black-cat_ma31gr200622va1190mt11700-3f594c49-c130-41c9-8b2c-36cd27a0d960', make: 'Honda', model: 'Civic', year: 2019, km: 163732, price_cents: 1599000 },
  { id: 'at_cba00b6e-ed32-4b21-bb88-b0c760742f9e', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-grey-cat_ma31gr200622va2411tr11703-cba00b6e-ed32-4b21-bb88-b0c760742f9e', make: 'Honda', model: 'Civic', year: 2019, km: 181524, price_cents: 1299000 },
  { id: 'at_f393c0d8-9cb3-4687-abf4-9a604817cdde', url: 'https://www.autotrader.ca/offers/honda-civic-lx-automatic-fully-certified-with-warranty-gasoline-black-cat_ma31gr200622va2411tr11703-f393c0d8-9cb3-4687-abf4-9a604817cdde', make: 'Honda', model: 'Civic', year: 2019, km: 197181, price_cents: 1299000 },
]);

const CAPTURED_LIVE_KIJIJI_CIVIC_COMPS = Object.freeze([
  { id: '1740852812', url: 'https://www.kijiji.ca/v-cars-trucks/city-of-toronto/2018-honda-civic-se/1740852812', make: 'Honda', model: 'Civic', year: 2018, km: 116221, price_cents: 1719000 },
  { id: '1740852663', url: 'https://www.kijiji.ca/v-cars-trucks/city-of-toronto/2018-honda-civic-lx/1740852663', make: 'Honda', model: 'Civic', year: 2018, km: 100965, price_cents: 1779000 },
  { id: '1736380893', url: 'https://www.kijiji.ca/v-cars-trucks/mississauga-peel-region/2018-honda-civic-sedan/1736380893', make: 'Honda', model: 'Civic', year: 2018, km: 179400, price_cents: 1279900 },
  { id: '1740759192', url: 'https://www.kijiji.ca/v-cars-trucks/city-of-toronto/honda-civic-2017/1740759192', make: 'Honda', model: 'Civic', year: 2017, km: 130212, price_cents: 1450000 },
  { id: '1739547120', url: 'https://www.kijiji.ca/v-cars-trucks/oshawa-durham-region/2017-honda-civic-touring/1739547120', make: 'Honda', model: 'Civic', year: 2017, km: 149617, price_cents: 1618800 },
  { id: '1737722316', url: 'https://www.kijiji.ca/v-cars-trucks/oakville-halton-region/2017-honda-civic/1737722316', make: 'Honda', model: 'Civic', year: 2017, km: 171160, price_cents: 2859500 },
]);

const capturedStyleCivic = {
  id: 'at_252ce62e-3a84-4112-97aa-0286b6a8cbe3',
  url: 'https://www.autotrader.ca/offers/honda-civic-lx-cvt-gasoline-cat_ma31gr200622va2411tr11703-252ce62e-3a84-4112-97aa-0286b6a8cbe3',
  title: 'Honda Civic',
  description_text: 'needs brakes and cracked windshield',
  make: 'Honda',
  model: 'Civic',
  year: 2018,
  km: 130000,
  price_cents: 1400000,
  image_count: 5,
  is_dealer: false,
  for_sale_by: 'owner',
  url_check: { ok: true },
};

describe('pricing math', () => {
  it('keeps median and trimmedMean deterministic', () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([10, 2, 4, 8]), 6);
    assert.equal(trimmedMean([1, 2, 3, 4, 5, 6, 7, 8, 100, 200], 0.1), 17);
    assert.equal(trimmedMean([1, 2, 3, 4, 5, 6, 7, 8, 100, 200], 0.1), 17);
  });
});

describe('comparable market estimation', () => {
  it('keeps same-vehicle samples within policy tolerances and returns median evidence', () => {
    const result = estimateComparableMarket(
      capturedStyleCivic,
      CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS,
      { method: 'autotrader_asking_comps', source: 'autotrader', policy, searchUrl: 'captured://autotrader/honda-civic' }
    );

    assert.equal(result.status, 'ok');
    assert.equal(typeof result.estimated_value_cents, 'number');
    assert.equal(result.estimated_value_cents, result.median_cents);
    assert.equal(result.sample_size, CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS.length);
    assert.equal(result.evidence.samples.length, CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS.length);
    for (const sample of result.evidence.samples) {
      const captured = CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS.find((row) => row.id === sample.id);
      assert.ok(captured);
      assert.equal(captured.make, 'Honda');
      assert.equal(captured.model, 'Civic');
      assert.ok(Math.abs(sample.year - capturedStyleCivic.year) <= 1);
      assert.ok(Math.abs(sample.km - capturedStyleCivic.km) <= 75000);
    }
    assert.equal(result.evidence.median_cents, result.median_cents);
  });

  it('returns no estimate when fewer than three comparable samples remain', () => {
    const result = estimateComparableMarket(
      capturedStyleCivic,
      CAPTURED_LIVE_KIJIJI_CIVIC_COMPS.slice(0, 2),
      { method: 'kijiji_asking_comps', source: 'kijiji', policy, searchUrl: 'captured://kijiji/honda-civic' }
    );

    assert.equal(result.status, 'insufficient_samples');
    assert.equal(result.sample_size, 2);
    assert.equal(Object.hasOwn(result, 'estimated_value_cents'), false);
  });
});

describe('repair estimation', () => {
  it('does not charge explicitly resolved brakes or rust', () => {
    const result = estimateRepairs({ title: '2018 Honda Civic', description_text: 'new brakes, no rust' }, config.repair_costs);

    assert.equal(result.total_cents, 0);
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.risk_flags, []);
  });

  it('charges configured sums for brakes and a cracked windshield', () => {
    const result = estimateRepairs({ title: '2018 Honda Civic', description_text: 'needs brakes and cracked windshield' }, config.repair_costs);

    assert.equal(result.total_cents, 120000 + 60000);
    assert.deepEqual(result.items.map((item) => item.key), ['brakes', 'windshield']);
  });
});

describe('deal scoring', () => {
  it('is deterministic, bounded, and lower with risk language', () => {
    const inputs = {
      listing: capturedStyleCivic,
      undervalue: { residualMarginCents: 600000, residualMarginPercent: 0.3 },
      urlOk: true,
      sellerConfidenceValue: sellerConfidence(capturedStyleCivic),
    };
    const clean = computeDealScore(inputs, policy);
    const repeated = computeDealScore(inputs, policy);
    const risky = computeDealScore({ ...inputs, riskFlags: ['brakes', 'windshield'] }, policy);

    assert.deepEqual(repeated, clean);
    assert.ok(clean.score >= 0 && clean.score <= 100);
    assert.ok(risky.score >= 0 && risky.score <= 100);
    assert.ok(risky.score < clean.score);
  });

  it('handles private, dealer, and unknown seller confidence', () => {
    assert.equal(sellerConfidence({ for_sale_by: 'owner' }), 0.95);
    assert.equal(sellerConfidence({ is_dealer: true }), 0);
    assert.equal(sellerConfidence({}), 0);
    assert.equal(sellerConfidence({ is_dealer: false }), 0.55);
  });
});

describe('validated pricing configuration', () => {
  it('exposes validated pricing policy and repair-cost configuration', () => {
    assert.equal(config.deal_policy.version, 2);
    assert.equal(config.deal_policy.currency, 'CAD');
    assert.deepEqual(config.deal_policy.pricing, {
      year_tolerance: 1,
      km_band: 75000,
      minimum_samples: 3,
      trim_fraction: 0.1,
      maximum_samples: 25,
    });
    assert.equal(config.repair_costs.version, 1);
    assert.equal(config.repair_costs.currency, 'CAD');
    assert.ok(config.repair_costs.signals.some((signal) => signal.key === 'brakes' && signal.cost_cents === 120000));
  });
});

describe('candidate pricing engine', () => {
  const validEvidenceForSource = (source) => {
    const comps = source === 'autotrader' ? CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS : CAPTURED_LIVE_KIJIJI_CIVIC_COMPS;
    return {
      search_url: source === 'autotrader'
        ? 'https://www.autotrader.ca/cars/honda/civic/reg_on/cit_toronto/ot_used?inMarket=advancedSearch&zipr=100'
        : 'https://www.kijiji.ca/b-cars-trucks/gta-greater-toronto-area/honda-civic/page-1/k0c174l1700272',
      retrieved_at: '2026-07-21T12:00:00.000Z',
      samples: comps.map((c) => ({
        ...c,
      })),
    };
  };

  it('persists two numeric valuations and one repair-adjusted score without fabricating insufficient values', async () => {
    const savedValuations = [];
    const savedScores = [];
    const repo = {
      saveValuation(payload) {
        savedValuations.push(payload);
        return payload;
      },
      saveDealScore(payload) {
        savedScores.push(payload);
        return payload;
      },
    };
    const estimator = {
      async estimate(source) {
        const comps = source === 'autotrader' ? CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS : CAPTURED_LIVE_KIJIJI_CIVIC_COMPS;
        return {
          method: `${source}_asking_comps`,
          status: 'ok',
          estimated_value_cents: source === 'autotrader' ? 1499000 : 1668900,
          sample_size: comps.length,
          private_sample_size: 0,
          dealer_sample_size: 0,
          confidence: 0.74,
          evidence: validEvidenceForSource(source),
        };
      },
    };

    const result = await priceAndScoreCandidates([capturedStyleCivic], {
      repo,
      config,
      runId: 'captured-style-run',
      estimator,
    });

    assert.equal(result.processed, 1);
    assert.equal(result.outcomes[0].status, 'scored');
    assert.equal(savedValuations.length, 2);
    assert.deepEqual(savedValuations.map((value) => value.method), [
      'autotrader_asking_comps',
      'kijiji_asking_comps',
    ]);
    assert.ok(savedValuations.every((value) => Number.isInteger(value.estimated_value_cents)));
    assert.equal(savedScores.length, 1);
    assert.equal(savedScores[0].estimated_market_cents, 1583950);
    assert.equal(savedScores[0].repair_cost_cents, 180000);
    assert.equal(savedScores[0].market_after_repairs_cents, 1403950);
    assert.equal(typeof savedScores[0].score, 'number');
    assert.equal(typeof savedScores[0].components.max_bid_cents, 'number');
    assert.deepEqual(savedScores[0].components.valuation_methods, [
      'autotrader_asking_comps',
      'kijiji_asking_comps',
    ]);

    const insufficientValuations = [];
    const insufficientScores = [];
    const insufficientRepo = {
      saveValuation(payload) {
        insufficientValuations.push(payload);
        return payload;
      },
      saveDealScore(payload) {
        insufficientScores.push(payload);
        return payload;
      },
    };
    const insufficientEstimator = {
      async estimate(source) {
        if (source === 'kijiji') return { method: 'kijiji_asking_comps', status: 'insufficient_samples', sample_size: 2 };
        const comps = CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS;
        return {
          method: 'autotrader_asking_comps',
          status: 'ok',
          estimated_value_cents: 1499000,
          sample_size: comps.length,
          private_sample_size: 0,
          dealer_sample_size: 0,
          confidence: 0.74,
          evidence: validEvidenceForSource('autotrader'),
        };
      },
    };
    const insufficientResult = await priceAndScoreCandidates([capturedStyleCivic], {
      repo: insufficientRepo,
      config,
      runId: 'captured-style-insufficient-run',
      estimator: insufficientEstimator,
    });

    assert.equal(insufficientValuations.length, 1);
    assert.equal(insufficientScores.length, 0);
    assert.equal(insufficientResult.outcomes.at(-1).status, 'insufficient_methods');
    assert.equal(insufficientResult.outcomes.at(-1).methods, 1);
    assert.equal(Object.hasOwn(insufficientResult.outcomes[1], 'estimated_value_cents'), false);
  });

  it('does not persist or score an "ok" estimate missing required audit evidence, reporting invalid_evidence', async () => {
    const savedValuations = [];
    const savedScores = [];
    const repo = {
      saveValuation(payload) {
        savedValuations.push(payload);
        return payload;
      },
      saveDealScore(payload) {
        savedScores.push(payload);
        return payload;
      },
    };
    const badEvidenceEstimator = {
      async estimate(source) {
        return {
          method: `${source}_asking_comps`,
          status: 'ok',
          estimated_value_cents: 1500000,
          sample_size: 5,
          private_sample_size: 0,
          dealer_sample_size: 0,
          confidence: 0.74,
          evidence: {
            search_url: '',
            retrieved_at: '',
            samples: []
          },
        };
      },
    };

    const result = await priceAndScoreCandidates([capturedStyleCivic], {
      repo,
      config,
      runId: 'bad-evidence-run',
      estimator: badEvidenceEstimator,
    });

    assert.equal(result.processed, 1);
    assert.equal(savedValuations.length, 0);
    assert.equal(savedScores.length, 0);
    const autotraderOutcome = result.outcomes.find(o => o.source === 'autotrader');
    const kijijiOutcome = result.outcomes.find(o => o.source === 'kijiji');
    assert.equal(autotraderOutcome.status, 'invalid_evidence');
    assert.equal(kijijiOutcome.status, 'invalid_evidence');
    const finalOutcome = result.outcomes.find(o => o.status === 'insufficient_methods');
    assert.ok(finalOutcome);
  });

  it('does not produce a score if there are duplicate valuation methods', async () => {
    const savedValuations = [];
    const savedScores = [];
    const repo = {
      saveValuation(payload) {
        const stored = {
          ...payload,
          method: 'autotrader_asking_comps'
        };
        savedValuations.push(stored);
        return stored;
      },
      saveDealScore(payload) {
        savedScores.push(payload);
        return payload;
      },
    };
    const duplicateEstimator = {
      async estimate(source) {
        const comps = source === 'autotrader' ? CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS : CAPTURED_LIVE_KIJIJI_CIVIC_COMPS;
        return {
          method: `${source}_asking_comps`,
          status: 'ok',
          estimated_value_cents: 1500000,
          sample_size: comps.length,
          private_sample_size: 0,
          dealer_sample_size: 0,
          confidence: 0.74,
          evidence: validEvidenceForSource(source),
        };
      },
    };

    const result = await priceAndScoreCandidates([capturedStyleCivic], {
      repo,
      config,
      runId: 'duplicate-methods-run',
      estimator: duplicateEstimator,
    });

    assert.equal(result.processed, 1);
    assert.equal(savedValuations.length, 2);
    assert.equal(savedScores.length, 0);
    const finalOutcome = result.outcomes.find(o => o.status === 'insufficient_methods');
    assert.ok(finalOutcome);
    assert.equal(finalOutcome.methods, 1);
  });

  it('handles seller-classification deals and review gating correctly', async () => {
    const savedScores = [];
    const repo = {
      saveValuation(payload) {
        return payload;
      },
      saveDealScore(payload) {
        savedScores.push(payload);
        return payload;
      },
    };
    const estimator = {
      async estimate(source) {
        const comps = source === 'autotrader' ? CAPTURED_LIVE_AUTOTRADER_CIVIC_COMPS : CAPTURED_LIVE_KIJIJI_CIVIC_COMPS;
        return {
          method: `${source}_asking_comps`,
          status: 'ok',
          estimated_value_cents: 2200000,
          sample_size: comps.length,
          private_sample_size: 0,
          dealer_sample_size: 0,
          confidence: 0.74,
          evidence: validEvidenceForSource(source),
        };
      },
    };

    const candidateUnknown = {
      ...capturedStyleCivic,
      id: 'civic_unknown_seller',
      price_cents: 1200000,
      seller_classification: {
        classification: 'unknown',
        confidence: 0.55,
        private_confidence: 0.55,
        conflict: false,
        reason_codes: [],
        signals: []
      }
    };

    const candidatePrivate = {
      ...capturedStyleCivic,
      id: 'civic_private_seller',
      price_cents: 1200000,
      seller_classification: {
        classification: 'private',
        confidence: 0.95,
        private_confidence: 0.95,
        conflict: false,
        reason_codes: ['for_sale_by_private'],
        signals: []
      }
    };

    // Production policy tracks dealers rather than excluding them
    // (config/deal_policy.json seller.exclude_dealers: false — see
    // docs/decisions.md). The private-seller release gate under test here
    // (src/pricing/engine.js) is still live code, just opt-in; flip it on
    // explicitly to keep exercising the gating behaviour.
    const excludeDealersConfig = { ...config, defaults: { ...config.defaults, exclude_dealers: true } };
    const result = await priceAndScoreCandidates([candidateUnknown, candidatePrivate], {
      repo,
      config: excludeDealersConfig,
      runId: 'pricing-seller-test-run',
      estimator,
    });

    assert.equal(result.processed, 2);
    assert.equal(savedScores.length, 2);

    const scoreUnknown = savedScores.find(s => s.listing_id === 'civic_unknown_seller');
    const scorePrivate = savedScores.find(s => s.listing_id === 'civic_private_seller');

    assert.ok(scoreUnknown);
    assert.ok(scorePrivate);

    assert.equal(scoreUnknown.is_deal, false);
    assert.equal(scoreUnknown.components.seller_release_passed, false);
    assert.equal(scoreUnknown.components.seller_private_confidence, 0.55);

    assert.equal(scorePrivate.is_deal, true);
    assert.equal(scorePrivate.components.seller_release_passed, true);
    assert.equal(scorePrivate.components.seller_private_confidence, 0.95);
  });
});
