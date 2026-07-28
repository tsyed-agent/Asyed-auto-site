import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateDealPolicy } from './deal-policy.js';
import { validateRepairCosts } from '../pricing/repairs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '../..');

export function loadConfig(configPath) {
  const path = configPath || join(ROOT, 'config/models.json');
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!raw.defaults || !raw.models?.length || !raw.locations) {
    throw new Error(`Invalid config at ${path}`);
  }
  const policyPath = join(dirname(path), 'deal_policy.json');
  const policy = validateDealPolicy(JSON.parse(readFileSync(policyPath, 'utf8')));
  const repairCostsPath = join(dirname(path), 'repair_costs.json');
  const repairCosts = validateRepairCosts(JSON.parse(readFileSync(repairCostsPath, 'utf8')));
  raw.deal_policy = policy;
  raw.repair_costs = repairCosts;
  raw.defaults.year_min = policy.inventory.year_min;
  raw.defaults.year_max = policy.inventory.year_max;
  raw.defaults.max_km = policy.inventory.max_km_exclusive;
  raw.defaults.exclude_dealers = policy.seller.exclude_dealers;
  raw._path = path;
  raw._policyPath = policyPath;
  raw._repairCostsPath = repairCostsPath;
  raw._root = ROOT;
  return raw;
}

/**
 * Narrow a scan to a model group and/or a single source, in place. Used to split
 * the daily crawl across schedules (e.g. group "am" in the morning, "pm" in the
 * evening) so no single platform is hit with the full model set at once.
 *
 * `segment` narrows further to one of the three density-balanced thirds within a
 * group (e.g. "am2") — six segments total, spread across six fuzzy-start crons
 * instead of two, so the scrape pattern is harder to fingerprint. `group` still
 * selects the full superset of its segments' models (back-compat with existing
 * `--group am|pm` runs). Passing both is redundant but not an error as long as
 * they agree; `segment` is the more specific filter and wins.
 */
export function applyScanScope(config, { group, source, segment } = {}) {
  if (group) {
    const g = String(group).toLowerCase();
    const models = config.models.filter((m) => String(m.group || '').toLowerCase() === g);
    if (!models.length) {
      const known = [...new Set(config.models.map((m) => m.group).filter(Boolean))].join(', ');
      throw new Error(`No models in group "${group}". Known groups: ${known || '(none tagged)'}`);
    }
    config.models = models;
  }
  if (segment) {
    const s = String(segment).toLowerCase();
    const models = config.models.filter((m) => String(m.segment || '').toLowerCase() === s);
    if (!models.length) {
      const known = [...new Set(config.models.map((m) => m.segment).filter(Boolean))].join(', ');
      throw new Error(`No models in segment "${segment}". Known segments: ${known || '(none tagged)'}`);
    }
    config.models = models;
  }
  if (source) {
    const s = String(source).toLowerCase();
    if (!config.sources?.[s]) throw new Error(`Unknown source "${source}"`);
    for (const name of Object.keys(config.sources)) {
      config.sources[name] = { ...config.sources[name], enabled: name === s };
    }
  }
  return config;
}

export function modelYearRange(model, defaults) {
  if (Array.isArray(model.years) && model.years.length === 2) {
    return { yearMin: model.years[0], yearMax: model.years[1] };
  }
  return { yearMin: defaults.year_min, yearMax: defaults.year_max };
}

export function modelQueries(model) {
  const primary = model.query || `${model.make} ${model.model}`;
  const aliases = (model.aliases || []).map((a) => `${model.make} ${a}`);
  return [...new Set([primary, ...aliases])];
}
