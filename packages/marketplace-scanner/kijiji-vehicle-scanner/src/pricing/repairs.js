export function validateRepairCosts(config) {
  if (!config || config.version !== 1 || config.currency !== 'CAD' || !Array.isArray(config.signals)) {
    throw new Error('Invalid repair costs configuration');
  }
  const keys = new Set();
  for (const signal of config.signals) {
    if (!signal?.key || keys.has(signal.key)) throw new Error('Invalid repair costs: unique key required');
    keys.add(signal.key);
    if (!Number.isInteger(signal.cost_cents) || signal.cost_cents < 0) {
      throw new Error(`Invalid repair cost for ${signal.key}`);
    }
    if (!Array.isArray(signal.patterns) || !signal.patterns.length) {
      throw new Error(`Invalid repair patterns for ${signal.key}`);
    }
  }
  return config;
}

export function estimateRepairs(listing, config) {
  validateRepairCosts(config);
  const original = `${listing?.title || ''}\n${listing?.description_text || listing?.description || ''}`.toLowerCase();
  const items = [];
  for (const signal of config.signals) {
    let text = original;
    for (const phrase of signal.negations || []) {
      text = text.split(String(phrase).toLowerCase()).join(' ');
    }
    const matched = signal.patterns.find((pattern) => text.includes(String(pattern).toLowerCase()));
    if (!matched) continue;
    items.push({
      key: signal.key,
      cost_cents: signal.cost_cents,
      matched_pattern: matched,
    });
  }
  return {
    currency: config.currency,
    total_cents: items.reduce((sum, item) => sum + item.cost_cents, 0),
    items,
    risk_flags: items.map((item) => item.key),
  };
}
