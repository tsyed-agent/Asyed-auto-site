function finiteNumber(value, name) {
  if (!Number.isFinite(value)) throw new Error(`Invalid deal policy: ${name} must be finite`);
  return value;
}

function nonNegativeInteger(value, name) {
  finiteNumber(value, name);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid deal policy: ${name} must be a non-negative integer`);
  }
  return value;
}

export function validateDealPolicy(policy) {
  if (!policy || typeof policy !== 'object') throw new Error('Invalid deal policy: object required');
  if (![1, 2].includes(policy.version)) {
    throw new Error('Invalid deal policy: unsupported version');
  }
  if (policy.currency !== 'CAD') throw new Error('Invalid deal policy: currency must be CAD');

  const inventory = policy.inventory || {};
  const yearMin = nonNegativeInteger(inventory.year_min, 'inventory.year_min');
  const yearMax = nonNegativeInteger(inventory.year_max, 'inventory.year_max');
  if (yearMin > yearMax) throw new Error('Invalid deal policy: year_min exceeds year_max');
  if (yearMin < 1900 || yearMax > 2100) throw new Error('Invalid deal policy: year range is not plausible');
  if (nonNegativeInteger(inventory.max_km_exclusive, 'inventory.max_km_exclusive') === 0) {
    throw new Error('Invalid deal policy: max_km_exclusive must be greater than zero');
  }

  const seller = policy.seller || {};
  if (typeof seller.prefer_private !== 'boolean' || typeof seller.exclude_dealers !== 'boolean') {
    throw new Error('Invalid deal policy: seller booleans are required');
  }
  const privateConfidence = finiteNumber(
    seller.minimum_private_confidence,
    'seller.minimum_private_confidence'
  );
  if (privateConfidence < 0 || privateConfidence > 1) {
    throw new Error('Invalid deal policy: minimum_private_confidence must be between 0 and 1');
  }

  const undervalue = policy.undervalue || {};
  if (nonNegativeInteger(undervalue.minimum_amount_cents, 'undervalue.minimum_amount_cents') === 0) {
    throw new Error('Invalid deal policy: minimum_amount_cents must be greater than zero');
  }
  const fraction = finiteNumber(undervalue.minimum_fraction, 'undervalue.minimum_fraction');
  if (fraction <= 0 || fraction >= 1) {
    throw new Error('Invalid deal policy: minimum_fraction must be between 0 and 1');
  }

  const pricing = policy.pricing || {};
  nonNegativeInteger(pricing.year_tolerance, 'pricing.year_tolerance');
  if (nonNegativeInteger(pricing.km_band, 'pricing.km_band') === 0) {
    throw new Error('Invalid deal policy: pricing.km_band must be greater than zero');
  }
  const minimumSamples = nonNegativeInteger(pricing.minimum_samples, 'pricing.minimum_samples');
  const maximumSamples = nonNegativeInteger(pricing.maximum_samples, 'pricing.maximum_samples');
  if (minimumSamples === 0 || maximumSamples < minimumSamples) {
    throw new Error('Invalid deal policy: pricing sample limits are inconsistent');
  }
  const trimFraction = finiteNumber(pricing.trim_fraction, 'pricing.trim_fraction');
  if (trimFraction < 0 || trimFraction >= 0.5) {
    throw new Error('Invalid deal policy: pricing.trim_fraction must be between 0 and 0.5');
  }

  const weights = policy.scoring?.weights;
  if (!weights || typeof weights !== 'object') throw new Error('Invalid deal policy: scoring weights required');
  const total = Object.entries(weights).reduce((sum, [key, value]) => {
    finiteNumber(value, `scoring.weights.${key}`);
    if (value < 0) throw new Error(`Invalid deal policy: scoring.weights.${key} must be non-negative`);
    return sum + value;
  }, 0);
  if (Math.abs(total - 100) > Number.EPSILON) {
    throw new Error(`Invalid deal policy: scoring weights must total 100, got ${total}`);
  }

  return policy;
}

export function resolvePolicyBounds(policy, model = {}) {
  validateDealPolicy(policy);
  const years = Array.isArray(model.years) && model.years.length === 2
    ? model.years
    : [policy.inventory.year_min, policy.inventory.year_max];
  const yearMin = nonNegativeInteger(years[0], 'model.years[0]');
  const yearMax = nonNegativeInteger(years[1], 'model.years[1]');
  if (yearMin > yearMax) throw new Error('Invalid deal policy: model year_min exceeds year_max');
  if (yearMin < policy.inventory.year_min || yearMax > policy.inventory.year_max) {
    throw new Error('Invalid deal policy: model year override exceeds the global policy range');
  }
  return {
    yearMin,
    yearMax,
    maxKmExclusive: policy.inventory.max_km_exclusive,
  };
}

export function evaluatePolicyListing(listing, model, policy) {
  const { yearMin, yearMax, maxKmExclusive } = resolvePolicyBounds(policy, model);
  const reasons = [];
  if (!Number.isInteger(listing?.year)) reasons.push('year_missing');
  else if (listing.year < yearMin || listing.year > yearMax) reasons.push(`year_out:${listing.year}`);

  if (!Number.isFinite(listing?.km)) reasons.push('km_missing');
  else if (listing.km < 0) reasons.push(`km_invalid:${listing.km}`);
  else if (listing.km >= maxKmExclusive) reasons.push(`km_high:${listing.km}`);

  return {
    pass: reasons.length === 0,
    complete: !reasons.includes('year_missing') && !reasons.includes('km_missing'),
    reasons,
    yearMin,
    yearMax,
    maxKmExclusive,
  };
}

function moneyCents(value, name) {
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer number of cents`);
  }
  return value;
}

export function requiredDiscountCents(marketAfterRepairsCents, policy) {
  validateDealPolicy(policy);
  const market = moneyCents(marketAfterRepairsCents, 'marketAfterRepairsCents');
  return Math.max(
    policy.undervalue.minimum_amount_cents,
    Math.round(market * policy.undervalue.minimum_fraction)
  );
}

export function evaluateUndervalue({ askingPriceCents, marketAfterRepairsCents }, policy) {
  const asking = moneyCents(askingPriceCents, 'askingPriceCents');
  const market = moneyCents(marketAfterRepairsCents, 'marketAfterRepairsCents');
  const required = requiredDiscountCents(market, policy);
  const maxAskCents = market - required;
  const residualMarginCents = market - asking;
  return {
    isDeal: asking <= maxAskCents,
    askingPriceCents: asking,
    marketAfterRepairsCents: market,
    requiredDiscountCents: required,
    maxAskCents,
    residualMarginCents,
    residualMarginPercent: market > 0 ? residualMarginCents / market : null,
  };
}
