/**
 * Optional Facebook Marketplace source (GraphQL, no login).
 * Datacenter IPs are usually rate-limited — enable only with residential proxy
 * (SMARTPROXY_URL) or from a residential egress environment.
 */

import { sleep, jitter, parseYear, parseKm } from '../core/util.js';
import { stripHtml } from '../db/repo.js';
import { ProxyAgent } from 'undici';

const GRAPHQL_URL = 'https://www.facebook.com/api/graphql/';
const LOCATION_DOC_ID = '5585904654783609';
const SEARCH_DOC_ID = '7111939778879383';
const DETAIL_PHOTOS_DOC_ID = '10059604367394414';
const DETAIL_INFO_DOC_ID = '26090240497332612';
const MAX_PRICE_SENTINEL = 214748364700;

export class FacebookClient {
  constructor({
    userAgent,
    delayMs = 600,
    jitterMs = 300,
    onRequest,
    graphql,
    proxyUrl = process.env.SMARTPROXY_URL,
    requireProxy = false,
  } = {}) {
    if (requireProxy && !proxyUrl) {
      throw new Error('Facebook collection requires SMARTPROXY_URL');
    }
    this.userAgent = userAgent;
    this.delayMs = delayMs;
    this.jitterMs = jitterMs;
    this.onRequest = onRequest;
    this.graphql = graphql;
    this.proxyAgent = proxyUrl ? new ProxyAgent(proxyUrl) : null;
    this.requestCount = 0;
    this.locationCache = new Map();
  }

  async searchModel(model, {
    location = 'Toronto, Ontario',
    radiusKm = 100,
    minPrice,
    maxPrice,
    limit = 24,
    maxPages = 100,
  } = {}) {
    const coords = await this.resolveLocation(location);
    if (!coords) {
      const err = new Error(`Facebook location not found: ${location}`);
      throw err;
    }

    const query = model.query || `${model.make} ${model.model}`;
    const listingsById = new Map();
    const seenCursors = new Set();
    const ceiling = Number.isFinite(Number(maxPages)) && Number(maxPages) > 0
      ? Math.floor(Number(maxPages))
      : 100;
    let cursor = null;
    let rawCount = 0;
    let pagesFetched = 0;
    let stopReason = 'ceiling';

    for (let page = 0; page < ceiling; page += 1) {
      const variables = {
        count: Math.min(Math.max(limit, 24), 50),
        params: {
          bqf: { callsite: 'COMMERCE_MKTPLACE_WWW', query },
          browse_request_params: {
            commerce_enable_local_pickup: true,
            commerce_enable_shipping: true,
            commerce_search_and_rp_available: true,
            commerce_search_and_rp_condition: null,
            commerce_search_and_rp_ctime_days: null,
            filter_location_latitude: coords.latitude,
            filter_location_longitude: coords.longitude,
            filter_price_lower_bound: minPrice ?? 0,
            filter_price_upper_bound: maxPrice ?? MAX_PRICE_SENTINEL,
            filter_radius_km: radiusKm,
          },
          custom_request_params: { surface: 'SEARCH' },
        },
      };
      if (cursor) variables.cursor = cursor;

      const json = await this.#requestGraphql(SEARCH_DOC_ID, JSON.stringify(variables));
      const feed = json?.data?.marketplace_search?.feed_units;
      const edges = feed?.edges;
      if (!edges) {
        const err = new Error('Facebook search: unexpected response (doc_id may be stale or rate-limited)');
        err.rateLimited = Boolean(json?.errors);
        throw err;
      }

      pagesFetched += 1;
      rawCount += edges.length;
      for (const edge of edges) {
        const node = edge?.node;
        if (!node || node.__typename !== 'MarketplaceFeedListingStoryObject') continue;
        const listing = node.listing;
        if (!listing || listing.is_sold || listing.is_live === false || listing.is_pending || listing.is_hidden) {
          continue;
        }
        const stub = this.normalizeStub(listing, model);
        if (stub && !listingsById.has(stub.id)) listingsById.set(stub.id, stub);
      }

      await sleep(jitter(this.delayMs, this.jitterMs));
      const pageInfo = feed.page_info || {};
      if (!pageInfo.has_next_page) {
        stopReason = 'exhausted';
        break;
      }
      const nextCursor = pageInfo.end_cursor;
      if (!nextCursor) {
        stopReason = 'cursor_missing';
        break;
      }
      if (seenCursors.has(nextCursor)) {
        stopReason = 'cursor_cycle';
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return {
      listings: [...listingsById.values()],
      rawCount,
      location: coords,
      pagesFetched,
      stopReason,
    };
  }

  normalizeStub(listing, model) {
    const title = listing.marketplace_listing_title || '';
    const id = String(listing.id);
    const priceStr = listing.listing_price?.formatted_amount || '';
    const priceNum = priceStr ? Number(String(priceStr).replace(/[^\d.]/g, '')) : null;
    const sellerName = listing.marketplace_listing_seller?.name || null;
    const isDealer = detectFacebookDealer(listing, sellerName);

    const imageUri = listing.primary_listing_photo?.image?.uri;
    return {
      id: `fb_${id}`,
      marketplace: 'facebook',
      source: 'facebook',
      remote_id: id,
      title,
      url: `https://www.facebook.com/marketplace/item/${id}`,
      year: parseYear(title),
      km: parseKm(title),
      priceNumeric: Number.isFinite(priceNum) ? priceNum : null,
      price_cents: Number.isFinite(priceNum) ? Math.round(priceNum * 100) : null,
      currency: 'CAD',
      make: model.make,
      model: model.model,
      location: listing.location?.reverse_geocode?.city_page?.display_name || null,
      is_dealer: isDealer,
      for_sale_by: isDealer ? 'Dealer' : 'Owner',
      seller_type: isDealer ? 'COMMERCIAL' : 'FSBO',
      seller: sellerName
        ? {
            id: `fb_seller_${listing.marketplace_listing_seller?.id || hashName(sellerName)}`,
            name: sellerName,
            seller_type: isDealer ? 'COMMERCIAL' : 'FSBO',
          }
        : null,
      images: imageUri ? [imageUri] : [],
      first_image_url: imageUri || null,
      imageCount: imageUri ? 1 : 0,
      scrapedAt: new Date().toISOString(),
    };
  }

  async fetchDetail(listingId) {
    const remoteId = String(listingId).replace(/^fb_/, '');
    const photosVars = JSON.stringify({ targetId: remoteId });
    const infoVars = JSON.stringify({
      targetId: remoteId,
      scale: 2,
      feedbackSource: 56,
      feedLocation: 'MARKETPLACE_MEGAMALL',
      referralCode: 'marketplace_top_picks',
      enableJobEmployerActionBar: false,
      enableJobSeekerActionBar: false,
      useDefaultActor: false,
      __relay_internal__pv__CometUFICommentActionLinksRewriteEnabledrelayprovider: false,
      __relay_internal__pv__CometUFICommentAvatarStickerAnimatedImagerelayprovider: false,
      __relay_internal__pv__CometUFIReactionsEnableShortNamerelayprovider: false,
      __relay_internal__pv__CometUFIShareActionMigrationrelayprovider: true,
      __relay_internal__pv__CometUFI_dedicated_comment_routable_dialog_gkrelayprovider: false,
      __relay_internal__pv__GHLShouldChangeAdIdFieldNamerelayprovider: true,
      __relay_internal__pv__GHLShouldChangeSponsoredDataFieldNamerelayprovider: true,
      __relay_internal__pv__IsWorkUserrelayprovider: false,
      __relay_internal__pv__ShouldUpdateMarketplaceBoostListingBoostedStatusrelayprovider: false,
    });

    const [photosRes, infoRes] = await Promise.all([
      this.#requestGraphql(DETAIL_PHOTOS_DOC_ID, photosVars),
      this.#requestGraphql(DETAIL_INFO_DOC_ID, infoVars),
    ]);

    const photosTarget = photosRes?.data?.viewer?.marketplace_product_details_page?.target;
    const infoTarget = infoRes?.data?.viewer?.marketplace_product_details_page?.target;
    if (!infoTarget && !photosTarget) {
      const err = new Error('Facebook detail empty (rate-limited or stale doc_id)');
      err.rateLimited = true;
      throw err;
    }

    const images = [];
    for (const photo of photosTarget?.listing_photos || []) {
      const uri = photo?.image?.uri;
      if (uri) images.push(uri);
    }

    const sellerNode = infoTarget?.marketplace_listing_seller;
    const sellerName = sellerNode?.name || null;
    const isDealer = detectFacebookDealer(infoTarget || {}, sellerName);
    const description = infoTarget?.redacted_description?.text || null;
    const title = infoTarget?.marketplace_listing_title || infoTarget?.custom_title || `Facebook ${remoteId}`;
    const priceStr = infoTarget?.listing_price?.formatted_amount || '';
    const priceNum = priceStr ? Number(String(priceStr).replace(/[^\d.]/g, '')) : null;

    const imageObjs = images.map((url, position) => ({
      position,
      url,
      url_thumb: url,
      url_medium: url,
      url_full: url,
    }));

    await sleep(jitter(this.delayMs, this.jitterMs));

    return {
      id: `fb_${remoteId}`,
      marketplace: 'facebook',
      url: `https://www.facebook.com/marketplace/item/${remoteId}`,
      title,
      description_html: description,
      description_text: stripHtml(description) || description,
      price_cents: Number.isFinite(priceNum) ? Math.round(priceNum * 100) : null,
      currency: 'CAD',
      year: parseYear(title) ?? parseYear(description || ''),
      km: parseKm(description || '') ?? parseKm(title),
      condition: null,
      make: null,
      model: null,
      for_sale_by: isDealer ? 'Dealer' : 'Owner',
      location_name: infoTarget?.location_text?.text || null,
      latitude: infoTarget?.location?.latitude ?? null,
      longitude: infoTarget?.location?.longitude ?? null,
      posted_at: infoTarget?.creation_time
        ? new Date(Number(infoTarget.creation_time) * 1000).toISOString()
        : null,
      status: infoTarget?.is_live === false ? 'INACTIVE' : 'ACTIVE',
      ad_source: 'facebook',
      is_dealer: isDealer,
      first_image_url: imageObjs[0]?.url || null,
      image_count: imageObjs.length,
      images: imageObjs,
      attributes: [],
      seller: sellerName
        ? {
            id: `fb_seller_${sellerNode?.id || hashName(sellerName)}`,
            name: sellerName,
            seller_type: isDealer ? 'COMMERCIAL' : 'FSBO',
            user_type: isDealer ? 'DEALER' : 'FSBO',
            raw_json: sellerNode,
          }
        : null,
      enriched_at: new Date().toISOString(),
      raw_detail_json: { infoTarget, photosTarget },
    };
  }

  async resolveLocation(query) {
    const key = String(query).toLowerCase().trim();
    if (this.locationCache.has(key)) return this.locationCache.get(key);

    const variables = JSON.stringify({
      params: {
        caller: 'MARKETPLACE',
        page_category: ['CITY', 'SUBCITY', 'NEIGHBORHOOD', 'POSTAL_CODE'],
        query: key,
      },
    });
    const response = await this.#requestGraphql(LOCATION_DOC_ID, variables);
    const edges = response?.data?.city_street_search?.street_results?.edges;
    if (!edges?.length) return null;
    const node = edges[0].node;
    const coords = {
      latitude: node.location.latitude,
      longitude: node.location.longitude,
      name: node.single_line_address || key,
    };
    this.locationCache.set(key, coords);
    return coords;
  }

  async #graphql(docId, variables) {
    this.requestCount += 1;
    this.onRequest?.(this.requestCount, GRAPHQL_URL);

    const headers = {
      'content-type': 'application/x-www-form-urlencoded',
      'sec-fetch-site': 'same-origin',
      'user-agent': this.userAgent,
      accept: '*/*',
    };

    const fetchOpts = {
      method: 'POST',
      headers,
      body: new URLSearchParams({ variables, doc_id: docId }).toString(),
    };

    if (this.proxyAgent) fetchOpts.dispatcher = this.proxyAgent;

    const res = await fetch(GRAPHQL_URL, fetchOpts);
    if (res.status === 429 || res.status === 403) {
      const err = new Error(`Facebook HTTP ${res.status}`);
      err.rateLimited = true;
      throw err;
    }
    if (!res.ok) throw new Error(`Facebook HTTP ${res.status}`);
    const json = await res.json();
    if (json?.errors?.length) {
      const msg = String(json.errors[0].message || 'graphql_error');
      const err = new Error(`Facebook GraphQL: ${msg}`);
      err.rateLimited = /rate|limit|1675004/i.test(msg);
      throw err;
    }
    return json;
  }

  async #requestGraphql(docId, variables) {
    if (!this.graphql) return this.#graphql(docId, variables);
    this.requestCount += 1;
    this.onRequest?.(this.requestCount, GRAPHQL_URL);
    return this.graphql(docId, variables);
  }
}

function detectFacebookDealer(node, sellerName) {
  if (node?.is_marketplace_dealership || node?.marketplace_listing_seller?.is_marketplace_dealership) {
    return true;
  }
  if (node?.listing_is_map_pin_visible === false && node?.is_seller_business_on_facebook) return true;
  const name = String(sellerName || '');
  return /\b(motors|motor\b|auto\s*sales|dealership|dealer\b|autos?)\b/i.test(name);
}

function hashName(name) {
  let h = 0;
  for (const c of String(name)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return String(h);
}
