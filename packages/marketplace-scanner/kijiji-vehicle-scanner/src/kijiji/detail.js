import { absUrl } from '../core/util.js';
import { rewriteImageRule, stripHtml } from '../db/repo.js';

/**
 * Fetch Kijiji listing detail and parse __NEXT_DATA__ Apollo AutosListing.
 */
export async function fetchListingDetail(url, { userAgent, clientFetch } = {}) {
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
    const err = new Error(`Kijiji detail HTTP ${res.status}`);
    err.rateLimited = true;
    throw err;
  }
  if (!res.ok) throw new Error(`Kijiji detail HTTP ${res.status}`);

  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) throw new Error('NEXT_DATA missing on detail page');
  const next = JSON.parse(m[1]);
  const state = next?.props?.pageProps?.__APOLLO_STATE__;
  if (!state) throw new Error('APOLLO_STATE missing');

  const listingKey = Object.keys(state).find((k) => k.startsWith('AutosListing:'));
  if (!listingKey) throw new Error('AutosListing node missing');
  const raw = state[listingKey];
  return parseApolloListing(raw, state, url);
}

export function parseApolloListing(raw, state = {}, fallbackUrl = null) {
  const attrs = {};
  const attrList = [];
  for (const a of raw.attributes?.all || []) {
    const value = Array.isArray(a.values) ? a.values[0] : a.values;
    attrs[a.canonicalName] = value;
    attrList.push({
      canonical_name: a.canonicalName,
      name: a.name,
      value: value != null ? String(value) : null,
    });
  }

  const profile =
    Object.values(state).find(
      (n) =>
        n &&
        typeof n === 'object' &&
        (n.__typename === 'CommercialProfileV2' || n.__typename === 'StandardProfileV2') &&
        (n.id === raw.posterInfo?.posterId || String(n.id) === String(raw.posterInfo?.posterId))
    ) ||
    Object.values(state).find(
      (n) => n && typeof n === 'object' && (n.__typename === 'CommercialProfileV2' || n.__typename === 'StandardProfileV2')
    );

  const seller = raw.posterInfo
    ? {
        id: String(raw.posterInfo.posterId || profile?.id),
        name: profile?.name || null,
        seller_type: raw.posterInfo.sellerType || null,
        user_type: profile?.userType || null,
        profile_path: profile?.profilePath || null,
        phone: raw.posterInfo.phoneNumber || null,
        website_url: raw.posterInfo.websiteUrl || null,
        logo_url: profile?.logoUrl || profile?.imageUrl || null,
        verified: Boolean(raw.posterInfo.verified),
        listing_count: profile?.numberOfListings ?? null,
        raw_json: { posterInfo: raw.posterInfo, profile },
      }
    : null;

  const imageUrls = Array.isArray(raw.imageUrls) ? raw.imageUrls.filter(Boolean) : [];
  const images = imageUrls.map((url, position) => ({
    position,
    url,
    url_thumb: rewriteImageRule(url, 'kijijica-200-jpg'),
    url_medium: rewriteImageRule(url, 'kijijica-640-webp'),
    url_full: rewriteImageRule(url, null),
  }));

  // price amount is cents
  const priceCents =
    raw.price?.amount != null
      ? Number(raw.price.amount)
      : raw.price?.amount === 0
        ? 0
        : null;

  const descriptionHtml = raw.description || null;

  return {
    id: String(raw.id),
    url: absUrl(raw.url) || fallbackUrl,
    title: raw.title || null,
    description_html: descriptionHtml,
    description_text: stripHtml(descriptionHtml),
    price_cents: priceCents,
    currency: raw.price?.currency || 'CAD',
    price_rating: raw.price?.classification?.rating || null,
    year: num(attrs.caryear),
    km: num(attrs.carmileageinkms),
    condition: attrs.vehicletype || null,
    make: attrs.carmake || null,
    model: attrs.carmodel || null,
    trim: attrs.cartrim || null,
    vin: attrs.vin || null,
    body_type: attrs.carbodytype || null,
    color: attrs.carcolor || null,
    transmission: attrs.cartransmission || null,
    drivetrain: attrs.drivetrain || null,
    fuel_type: attrs.carfueltype || null,
    doors: num(attrs.noofdoors),
    seats: num(attrs.noofseats),
    for_sale_by: attrs.forsaleby || null,
    location_name: raw.location?.name || null,
    address: raw.location?.address || null,
    latitude: raw.location?.coordinates?.latitude ?? null,
    longitude: raw.location?.coordinates?.longitude ?? null,
    posted_at: raw.activationDate || null,
    sorting_at: raw.sortingDate || null,
    end_at: raw.endDate || null,
    status: raw.status || null,
    ad_source: raw.adSource || null,
    marketplace: 'kijiji',
    is_top_ad: Boolean(raw.flags?.topAd),
    is_price_drop: Boolean(raw.flags?.priceDrop),
    is_dealer: Boolean(raw.flags?.isFromAutosDealer) || raw.posterInfo?.sellerType === 'COMMERCIAL',
    youtube_video_id: raw.youtubeVideoId || null,
    carfax_url: attrs.carprooflink || null,
    first_image_url: images[0]?.url_medium || images[0]?.url || null,
    image_count: images.length,
    images,
    attributes: attrList,
    seller,
    attrs,
    enriched_at: new Date().toISOString(),
    raw_detail_json: raw,
  };
}

function num(v) {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : null;
}
