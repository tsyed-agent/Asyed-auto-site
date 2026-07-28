import { absUrl, parseKm, parseYear, sleep, jitter } from '../core/util.js';

const BASE = 'https://www.kijiji.ca';

export class KijijiClient {
  constructor({ userAgent, delayMs = 400, jitterMs = 250, onRequest } = {}) {
    this.userAgent = userAgent;
    this.delayMs = delayMs;
    this.jitterMs = jitterMs;
    this.onRequest = onRequest;
    this.requestCount = 0;
  }

  async #get(url) {
    this.requestCount += 1;
    this.onRequest?.(this.requestCount, url);
    const res = await fetch(url, {
      headers: {
        'user-agent': this.userAgent,
        'accept-language': 'en-CA,en;q=0.9',
        accept: 'text/html,application/xhtml+xml',
      },
      redirect: 'follow',
    });
    const text = await res.text();
    if (res.status === 429 || res.status === 403) {
      const err = new Error(`Kijiji HTTP ${res.status}`);
      err.rateLimited = true;
      err.status = res.status;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Kijiji HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    await sleep(jitter(this.delayMs, this.jitterMs));
    return text;
  }

  /** `sort=dateDesc` is Kijiji's newest-first ordering — verified empirically
   * (organic listings descend strictly by sortingDate under this param; top/
   * featured ads stay pinned above the fold regardless of sort, same as any
   * classifieds site). Composed via URLSearchParams so it merges correctly
   * whether the search variant already carries query params (city_of_toronto)
   * or none at all (gta). Always on — harmless for a full exhaustive crawl and
   * required for the freshness cutoff to see newest-first pages. */
  buildSearchUrl(searchDef, slug, page) {
    const path = searchDef.path_template
      .replace('{slug}', slug)
      .replace('{page}', String(page));
    const params = new URLSearchParams(searchDef.query || '');
    params.set('sort', 'dateDesc');
    const q = params.toString();
    return `${BASE}${path}${q ? `?${q}` : ''}`;
  }

  /** Search-result pages carry a Apollo `__NEXT_DATA__` state alongside the
   * ld+json cards used for `normalizeCar` — it has per-listing `activationDate`
   * / `sortingDate` (the same fields `kijiji/detail.js` maps to posted_at /
   * sorting_at from the detail page), keyed by listing id. Pulling them here
   * gives the freshness cutoff a real card-level date signal on Kijiji without
   * a detail fetch. Best-effort: absent/unparseable state yields `{}` and
   * callers fall back to DB lookups or treat the age as unknown. */
  extractApolloDates(html) {
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return {};
    try {
      const next = JSON.parse(m[1]);
      const state = next?.props?.pageProps?.__APOLLO_STATE__;
      if (!state) return {};
      const out = {};
      for (const [key, node] of Object.entries(state)) {
        if (!key.startsWith('AutosListing:') || !node || typeof node !== 'object') continue;
        const id = node.id != null ? String(node.id) : key.slice('AutosListing:'.length);
        out[id] = { posted_at: node.activationDate || null, sorting_at: node.sortingDate || null };
      }
      return out;
    } catch {
      return {};
    }
  }

  /** Kijiji publishes the exact result total and page size in its Apollo
   * SearchResultsPage payload. Use that source-native boundary instead of
   * requesting synthetic pages where Kijiji reshuffles the same promoted ads. */
  extractPagination(html) {
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) return {};
    try {
      const state = JSON.parse(m[1])?.props?.pageProps?.__APOLLO_STATE__;
      const page = Object.values(state?.ROOT_QUERY || {}).find(
        (value) => value?.__typename === 'SearchResultsPage' && value?.pagination
      );
      const totalCount = Number(page?.pagination?.totalCount);
      const limit = Number(page?.pagination?.limit);
      if (!Number.isFinite(totalCount) || !Number.isFinite(limit) || limit <= 0) return {};
      return {
        totalCount,
        pageSize: limit,
        numberOfPages: Math.max(1, Math.ceil(totalCount / limit)),
      };
    } catch {
      return {};
    }
  }

  extractLdCars(html) {
    const out = [];
    for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
      try {
        const j = JSON.parse(m[1]);
        if (j['@type'] === 'ItemList' && Array.isArray(j.itemListElement)) {
          for (const el of j.itemListElement) {
            if (el?.item) out.push(el.item);
          }
        }
      } catch {
        // skip bad blocks
      }
    }
    return out;
  }

  normalizeCar(car, meta = {}) {
    const title = car.name || '';
    const description = car.description || '';
    const url = absUrl(car.url);
    const id =
      url?.split('/').filter(Boolean).pop() ||
      `${meta.modelKey || 'unk'}_${Buffer.from(title).toString('base64url').slice(0, 12)}`;

    let year = car.vehicleModelDate ? Number(car.vehicleModelDate) : null;
    year = year || parseYear(title) || parseYear(description);

    let km = null;
    if (car.mileageFromOdometer?.value != null) km = Number(car.mileageFromOdometer.value);
    if (km == null) km = parseKm(description) || parseKm(title);

    const priceNum = car.offers?.price != null ? Number(car.offers.price) : null;
    let images = [];
    if (Array.isArray(car.image)) images = car.image.map(absUrl).filter(Boolean);
    else if (typeof car.image === 'string') images = [absUrl(car.image)].filter(Boolean);
    const imageEvidence = images.join(' ').toLowerCase();
    const imageDealer = imageEvidence.includes('ca-prod-dealer-ads');
    const imagePrivate = imageEvidence.includes('ca-prod-fsbo-ads');
    const isDealer = imageDealer ? true : imagePrivate ? false : null;

    return {
      id: String(id),
      source: 'kijiji',
      title,
      description,
      url,
      year,
      km,
      price: priceNum != null ? `$${priceNum.toLocaleString('en-CA')}` : null,
      priceNumeric: priceNum,
      currency: car.offers?.priceCurrency || 'CAD',
      location:
        car.offers?.availableAtOrFrom?.address?.addressLocality ||
        car.offers?.seller?.address?.addressLocality ||
        null,
      is_dealer: isDealer,
      for_sale_by: isDealer === true ? 'Dealer' : isDealer === false ? 'Owner' : null,
      seller_type: isDealer === true ? 'COMMERCIAL' : isDealer === false ? 'FSBO' : null,
      seller: car.offers?.seller?.name || car.brand?.name || null,
      brand: car.brand?.name || meta.make || null,
      model: car.model || meta.model || null,
      color: car.color || null,
      bodyType: car.bodyType || null,
      fuelType: car.fuelType || null,
      transmission: car.vehicleTransmission || null,
      drive: car.driveWheelConfiguration || null,
      vin: car.vehicleIdentificationNumber || null,
      images,
      imageCount: images.length,
      raw_search_json: car,
      scrapedAt: new Date().toISOString(),
      searchMeta: meta,
    };
  }

  async searchPage(searchDef, slug, page, meta = {}) {
    const url = this.buildSearchUrl(searchDef, slug, page);
    const html = await this.#get(url);
    const cars = this.extractLdCars(html);
    const dates = this.extractApolloDates(html);
    const pagination = this.extractPagination(html);
    const listings = cars.map((c) => {
      const normalized = this.normalizeCar(c, meta);
      const d = dates[normalized.id];
      if (d) {
        normalized.posted_at = d.posted_at;
        normalized.sorting_at = d.sorting_at;
      }
      return normalized;
    });
    return { url, listings, rawCount: cars.length, ...pagination };
  }
}
