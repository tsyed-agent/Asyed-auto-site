import { absUrl, sleep, jitter, parseYear } from '../core/util.js';
import { stripHtml } from '../db/repo.js';

const DEFAULT_BASE = 'https://www.autotrader.ca';

/**
 * AutoTrader.ca (AutoScout24 stack) — search via __NEXT_DATA__ listings.
 * Use custtype=P when exclude_dealers to request private sellers at the source.
 */
export class AutoTraderClient {
  constructor({ userAgent, delayMs = 400, jitterMs = 250, baseUrl = DEFAULT_BASE, onRequest } = {}) {
    this.userAgent = userAgent;
    this.delayMs = delayMs;
    this.jitterMs = jitterMs;
    this.baseUrl = baseUrl.replace(/\/$/, '');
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
      const err = new Error(`AutoTrader HTTP ${res.status}`);
      err.rateLimited = true;
      err.status = res.status;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`AutoTrader HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    await sleep(jitter(this.delayMs, this.jitterMs));
    return text;
  }

  /** `sort=age&desc=1` is AutoTrader's newest-first ordering — verified
   * empirically against live search pages: fetching each ordering's top
   * results' detail pages and comparing `createdTimestampWithOffset` showed
   * `desc=1` descending from the most-recent post and `desc=0` ascending from
   * the oldest. ("age" is AutoTrader's own sortingKeys value for "Posted
   * Date".) Always on — harmless for a full exhaustive crawl and required for
   * the freshness cutoff to see newest-first pages. */
  buildSearchUrl(model, page, { privateOnly = true, pathTemplate, query } = {}) {
    const make = slugPath(model.make);
    const modelSlug = slugPath(model.at_model || model.model);
    const path = (pathTemplate || '/cars/{make}/{model}/reg_on/cit_toronto/ot_used')
      .replace('{make}', make)
      .replace('{model}', modelSlug);
    const params = new URLSearchParams(query || 'inMarket=advancedSearch&zipr=100');
    if (privateOnly) params.set('custtype', 'P');
    else params.delete('custtype');
    params.set('sort', 'age');
    params.set('desc', '1');
    if (page > 1) params.set('page', String(page));
    return `${this.baseUrl}${path}?${params.toString()}`;
  }

  extractNextListings(html) {
    const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (!m) throw new Error('AutoTrader NEXT_DATA missing on search page');
    const next = JSON.parse(m[1]);
    const pp = next?.props?.pageProps || {};
    return {
      listings: Array.isArray(pp.listings) ? pp.listings : [],
      numberOfResults: pp.numberOfResults ?? 0,
      numberOfPages: pp.numberOfPages ?? 0,
    };
  }

  normalizeStub(raw, meta = {}) {
    const v = raw.vehicle || {};
    const seller = raw.seller || {};
    const details = Array.isArray(raw.vehicleDetails) ? raw.vehicleDetails : [];
    const year =
      num(v.modelYear) ||
      yearFromFirstReg(v.firstRegistrationDateRaw || trackingVal(raw, 'firstRegistration')) ||
      yearFromDetails(details) ||
      parseYear(raw.description || '');

    const km =
      num(v.mileageInKm) ||
      num(trackingVal(raw, 'mileage')) ||
      kmFromDetails(details);

    const priceNum = raw.price?.priceRaw != null ? Number(raw.price.priceRaw) : null;
    const isDealer =
      String(seller.type || '').toLowerCase() === 'dealer' ||
      Boolean(seller.dealer?.companyName) ||
      String(seller.type || '') === 'Dealer';

    const images = (raw.images || []).filter(Boolean).map(String);

    return {
      id: `at_${raw.id}`,
      marketplace: 'autotrader',
      source: 'autotrader',
      remote_id: String(raw.id),
      title:
        [year, v.make || meta.make, v.model || meta.model, v.modelVersionInput || v.variant]
          .filter(Boolean)
          .join(' ') || raw.description || 'AutoTrader listing',
      description: raw.description || '',
      url: absUrl(raw.url) || `${this.baseUrl}/offers/${raw.id}`,
      year,
      km,
      priceNumeric: priceNum,
      price_cents: priceNum != null ? Math.round(priceNum * 100) : null,
      currency: 'CAD',
      make: v.make || meta.make || null,
      model: v.model || meta.model || null,
      location: raw.location?.city || null,
      is_dealer: isDealer || String(seller.type || '') === 'Dealer',
      for_sale_by: isDealer ? 'Dealer' : 'Owner',
      seller_type: seller.type || null,
      seller: seller.id
        ? {
            id: `at_${seller.id}`,
            name: seller.companyName || seller.contactName || null,
            seller_type: seller.type || null,
          }
        : null,
      images,
      imageCount: images.length,
      first_image_url: images[0] || null,
      scrapedAt: new Date().toISOString(),
      searchMeta: meta,
      raw_search_json: raw,
    };
  }

  async searchPage(model, page, meta = {}, opts = {}) {
    const url = this.buildSearchUrl(model, page, opts);
    const html = await this.#get(url);
    const { listings: rawList, numberOfResults, numberOfPages } = this.extractNextListings(html);
    const listings = rawList.map((r) => this.normalizeStub(r, meta));
    return { url, listings, rawCount: rawList.length, numberOfResults, numberOfPages };
  }
}

export async function fetchAutoTraderDetail(url, { userAgent, clientFetch } = {}) {
  const fetchFn = clientFetch || fetch;
  const res = await fetchFn(url, {
    headers: {
      'user-agent': userAgent,
      'accept-language': 'en-CA,en;q=0.9',
      accept: 'text/html',
    },
    redirect: 'follow',
  });
  const html = await res.text();
  if (res.status === 429 || res.status === 403) {
    const err = new Error(`AutoTrader detail HTTP ${res.status}`);
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`AutoTrader detail HTTP ${res.status}`);

  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('NEXT_DATA missing on AutoTrader detail');
  const next = JSON.parse(m[1]);
  const ld = next?.props?.pageProps?.listingDetails;
  if (!ld) throw new Error('listingDetails missing');
  return parseAutoTraderDetail(ld, url, next?.props?.pageProps?.pageTitle);
}

export function parseAutoTraderDetail(ld, fallbackUrl = null, pageTitle = null) {
  const v = ld.vehicle || {};
  const sellerRaw = ld.seller || {};
  const isDealer = Boolean(sellerRaw.isDealer) || String(sellerRaw.type || '').toLowerCase() === 'dealer';

  const priceRaw =
    ld.prices?.public?.priceRaw ??
    ld.price?.priceRaw ??
    (typeof ld.price?.priceFormatted === 'string'
      ? Number(String(ld.price.priceFormatted).replace(/[^\d.]/g, ''))
      : null);

  const year =
    num(v.modelYear) ||
    num(v.productionYear) ||
    yearFromFirstReg(v.firstRegistrationDateRaw) ||
    parseYear(pageTitle || '');

  const imageUrls = (ld.images || []).filter(Boolean).map(String);
  const images = imageUrls.map((url, position) => ({
    position,
    url,
    url_thumb: rewriteAtImage(url, 250, 188),
    url_medium: rewriteAtImage(url, 640, 480),
    url_full: rewriteAtImage(url, 1280, 960),
  }));

  const attrs = [];
  const equipment = v.equipment || {};
  for (const [cat, items] of Object.entries(equipment)) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const name = item?.id || item?.name;
      if (!name) continue;
      attrs.push({ canonical_name: `equip_${slugPath(name)}`, name, value: 'true' });
    }
  }

  const seller = sellerRaw.id
    ? {
        id: `at_${sellerRaw.id}`,
        name: sellerRaw.companyName || sellerRaw.contactName || null,
        seller_type: isDealer ? 'COMMERCIAL' : 'FSBO',
        user_type: isDealer ? 'DEALER' : 'FSBO',
        profile_path: sellerRaw.links?.infoPage || null,
        phone: sellerRaw.phones?.[0]?.callTo || sellerRaw.phones?.[0]?.formattedNumber || null,
        website_url: asString(sellerRaw.dealer?.homepageUrl),
        logo_url: asString(sellerRaw.logo?.big?.href || sellerRaw.logo?.small?.href || sellerRaw.logo),
        verified: false,
        listing_count: null,
        raw_json: sellerRaw,
      }
    : null;

  const descriptionHtml = asString(ld.description) || asString(v.marketingDescription) || null;
  const title =
    pageTitle?.split('|')[0]?.trim() ||
    [year, v.make, v.model, v.modelVersionInput || v.variant].filter(Boolean).join(' ');

  const fuel =
    asString(v.primaryFuel) ||
    asString(v.fuelCategory) ||
    asString(v.allFuelTypes?.[0]) ||
    null;

  return {
    id: `at_${ld.id}`,
    marketplace: 'autotrader',
    url: fallbackUrl || `https://www.autotrader.ca/offers/${ld.id}`,
    title,
    description_html: descriptionHtml,
    description_text: stripHtml(descriptionHtml) || null,
    price_cents: priceRaw != null ? Math.round(Number(priceRaw) * 100) : null,
    currency: 'CAD',
    price_rating: null,
    year,
    km: num(v.mileageInKmRaw) ?? num(String(v.mileageInKm || '').replace(/[^\d]/g, '')),
    condition: 'Used',
    make: asString(v.make),
    model: asString(v.model),
    trim: asString(v.modelVersionInput || v.modelVersionCustom || v.variant),
    vin: asString(v.vin),
    body_type: asString(v.bodyType),
    color: asString(v.bodyColor || v.bodyColorOriginal),
    transmission: asString(v.transmissionType),
    drivetrain: asString(v.driveTrain),
    fuel_type: fuel,
    doors: num(v.numberOfDoors),
    seats: num(v.numberOfSeats),
    for_sale_by: isDealer ? 'Dealer' : 'Owner',
    location_name: asString(ld.location?.city),
    address: [ld.location?.zip, ld.location?.provinceCode].filter(Boolean).join(', ') || null,
    latitude: null,
    longitude: null,
    // `createdTimestampWithOffset` is the only listing-creation timestamp found
    // on the AT detail payload (search-page stubs carry no equivalent field —
    // confirmed by inspecting live search __NEXT_DATA__ listings, which have no
    // date/time key at all). No separate "bumped/renewed" signal like Kijiji's
    // sortingDate was found, so sorting_at mirrors posted_at.
    posted_at: asString(ld.createdTimestampWithOffset) || null,
    sorting_at: asString(ld.createdTimestampWithOffset) || null,
    end_at: null,
    status: asString(ld.status),
    ad_source: 'autotrader',
    is_top_ad: false,
    is_price_drop: false,
    is_dealer: isDealer,
    youtube_video_id: asString(ld.youtubeLink),
    carfax_url: asString(ld.vehicleReport?.url),
    first_image_url: images[0]?.url_medium || images[0]?.url || null,
    image_count: images.length,
    images,
    attributes: attrs,
    seller,
    attrs: Object.fromEntries(attrs.map((a) => [a.canonical_name, a.value])),
    enriched_at: new Date().toISOString(),
    raw_detail_json: ld,
  };
}

function asString(v) {
  if (v == null) return null;
  if (typeof v === 'string') return v || null;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return null;
}

function rewriteAtImage(url, w, h) {
  try {
    // …/file.jpg/1280x960.webp → swap size suffix
    return String(url).replace(/\/\d+x\d+\.(webp|jpg|jpeg|png)$/i, `/${w}x${h}.$1`);
  } catch {
    return url;
  }
}

function slugPath(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '');
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
}

function yearFromFirstReg(s) {
  if (!s) return null;
  const m = String(s).match(/(19|20)\d{2}/);
  return m ? Number(m[0]) : null;
}

function yearFromDetails(details) {
  for (const d of details) {
    if (/registration|year/i.test(d.ariaLabel || '')) {
      const y = yearFromFirstReg(d.data);
      if (y) return y;
    }
  }
  return null;
}

function kmFromDetails(details) {
  for (const d of details) {
    if (/mileage/i.test(d.ariaLabel || '') || /km/i.test(d.data || '')) {
      const n = num(d.data);
      if (n != null) return n;
    }
  }
  return null;
}

function trackingVal(raw, key) {
  return raw?.tracking?.[key];
}
