import { AutoTraderClient } from '../autotrader/client.js';
import { KijijiClient } from '../kijiji/client.js';
import { slugifyQuery } from '../core/util.js';
import { estimateComparableMarket } from './comps.js';

export class LiveComparableEstimator {
  constructor(config, { autotrader, kijiji } = {}) {
    this.config = config;
    const defaults = config.defaults;
    this.autotrader = autotrader || new AutoTraderClient({
      userAgent: defaults.user_agent,
      delayMs: defaults.request_delay_ms,
      jitterMs: defaults.request_jitter_ms,
      baseUrl: config.sources.autotrader?.base_url,
    });
    this.kijiji = kijiji || new KijijiClient({
      userAgent: defaults.user_agent,
      delayMs: defaults.request_delay_ms,
      jitterMs: defaults.request_jitter_ms,
    });
    this.cache = new Map();
  }

  async estimate(source, target) {
    const key = `${source}|${normalize(target.make)}|${normalize(target.model)}`;
    let page = this.cache.get(key);
    if (!page) {
      page = await this.fetchComparablePage(source, target);
      this.cache.set(key, page);
    }
    return estimateComparableMarket(target, page.listings, {
      method: `${source}_asking_comps`,
      source,
      policy: this.config.deal_policy,
      searchUrl: page.url,
    });
  }

  async fetchComparablePage(source, target) {
    const model = this.catalogModel(target);
    if (source === 'autotrader') {
      return this.autotrader.searchPage(
        model,
        1,
        { make: model.make, model: model.model, modelKey: `${model.make}_${model.model}` },
        {
          privateOnly: false,
          pathTemplate: this.config.sources.autotrader?.path_template,
          query: this.config.sources.autotrader?.query,
        }
      );
    }
    if (source === 'kijiji') {
      const location = this.config.locations[this.config.defaults.location_id];
      const searchDef = location.searches.find((search) => search.label === 'gta') || location.searches[0];
      const query = model.query || `${model.make} ${model.model}`;
      return this.kijiji.searchPage(
        searchDef,
        slugifyQuery(query),
        1,
        { make: model.make, model: model.model, modelKey: `${model.make}_${model.model}` }
      );
    }
    throw new Error(`Unsupported comparable source: ${source}`);
  }

  catalogModel(target) {
    const make = normalize(target.make || target.search_make);
    const model = normalize(target.model || target.search_model);
    return this.config.models.find(
      (entry) => normalize(entry.make) === make && normalize(entry.model) === model
    ) || {
      make: target.make || target.search_make,
      model: target.model || target.search_model,
      query: `${target.make || target.search_make} ${target.model || target.search_model}`,
      years: [this.config.deal_policy.inventory.year_min, this.config.deal_policy.inventory.year_max],
    };
  }
}

function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
