const SOFT_404_PATTERNS = [
  /page (?:was )?not found/i,
  /listing (?:is|was) no longer available/i,
  /ad (?:is|was) no longer available/i,
  /vehicle (?:is|was) no longer available/i,
  /this ad has expired/i,
  /content (?:is|was) unavailable/i,
];

export function listingSourceFromUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    if (host === 'kijiji.ca' || host.endsWith('.kijiji.ca')) return 'kijiji';
    if (host === 'autotrader.ca' || host.endsWith('.autotrader.ca')) return 'autotrader';
    if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
    return null;
  } catch {
    return null;
  }
}

export function classifyListingResponse({ source, status, url, finalUrl, body = '' }) {
  const resolvedSource = source || listingSourceFromUrl(url);
  const finalSource = listingSourceFromUrl(finalUrl || url);
  const result = {
    ok: false,
    source: resolvedSource,
    http_status: Number.isInteger(status) ? status : null,
    final_url: finalUrl || url || null,
    soft_404: false,
    reason: null,
  };

  if (!resolvedSource) return { ...result, reason: 'unsupported_host' };
  if (finalSource !== resolvedSource) return { ...result, reason: 'redirected_off_source' };
  if (!Number.isInteger(status) || status < 200 || status >= 400) {
    return { ...result, reason: `http_${status ?? 'unknown'}` };
  }

  const path = safePath(finalUrl || url);
  if (!isDetailPath(resolvedSource, path)) {
    return { ...result, soft_404: true, reason: 'not_detail_path' };
  }

  const text = String(body || '');
  const hasMarker = hasLiveDetailMarker(resolvedSource, text);
  if (!hasMarker) {
    const softPattern = SOFT_404_PATTERNS.find((pattern) => pattern.test(text));
    return {
      ...result,
      soft_404: true,
      reason: softPattern ? 'soft_404_text' : 'detail_marker_missing',
    };
  }

  if (/"status"\s*:\s*"(?:EXPIRED|DELETED|INACTIVE|SOLD)"/i.test(text)) {
    return { ...result, soft_404: true, reason: 'inactive_listing_status' };
  }

  return { ...result, ok: true, reason: 'live_detail_page' };
}

export async function verifyListingUrl(
  url,
  { fetchImpl = globalThis.fetch, timeoutMs = 12000, userAgent } = {}
) {
  const checkedAt = new Date().toISOString();
  const source = listingSourceFromUrl(url);
  if (!source) {
    return {
      ok: false,
      source: null,
      url,
      final_url: url || null,
      http_status: null,
      head_status: null,
      soft_404: false,
      reason: 'unsupported_host',
      checked_at: checkedAt,
    };
  }

  const headers = {
    'user-agent': userAgent || 'Mozilla/5.0 (compatible; GTA-Deal-Scanner/1.0)',
    'accept-language': 'en-CA,en;q=0.9',
    accept: 'text/html,application/xhtml+xml',
  };
  let headStatus = null;
  try {
    const head = await fetchImpl(url, {
      method: 'HEAD',
      headers,
      redirect: 'follow',
      signal: timeoutSignal(timeoutMs),
    });
    headStatus = head.status;
    if (head.status === 404 || head.status === 410) {
      return {
        ok: false,
        source,
        url,
        final_url: head.url || url,
        http_status: head.status,
        head_status: headStatus,
        soft_404: false,
        reason: `http_${head.status}`,
        checked_at: checkedAt,
      };
    }
  } catch {
    // Some marketplace CDNs reject HEAD. GET remains authoritative.
  }

  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers,
      redirect: 'follow',
      signal: timeoutSignal(timeoutMs),
    });
    const body = await response.text();
    return {
      ...classifyListingResponse({
        source,
        status: response.status,
        url,
        finalUrl: response.url || url,
        body,
      }),
      url,
      head_status: headStatus,
      checked_at: checkedAt,
    };
  } catch (error) {
    return {
      ok: false,
      source,
      url,
      final_url: url,
      http_status: null,
      head_status: headStatus,
      soft_404: false,
      reason: error?.name === 'TimeoutError' || error?.name === 'AbortError'
        ? 'timeout'
        : `network_error:${String(error?.message || error)}`,
      checked_at: checkedAt,
    };
  }
}

function safePath(value) {
  try {
    return new URL(value).pathname;
  } catch {
    return '';
  }
}

function isDetailPath(source, path) {
  if (source === 'kijiji') return /^\/v-[^/]+\/.+\/\d+\/?$/i.test(path);
  if (source === 'autotrader') return /^\/offers\/.+/i.test(path);
  if (source === 'facebook') return /^\/marketplace\/item\/\d+/i.test(path);
  return false;
}

function hasLiveDetailMarker(source, body) {
  if (source === 'kijiji') return /AutosListing:[^"<]+/.test(body) && /__NEXT_DATA__/.test(body);
  if (source === 'autotrader') return /"listingDetails"\s*:/.test(body) && /__NEXT_DATA__/.test(body);
  if (source === 'facebook') return /marketplace_listing|marketplace\/item/i.test(body);
  return false;
}

function timeoutSignal(timeoutMs) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined;
}
