export const SELLER_CLASSIFICATIONS = Object.freeze({
  PRIVATE: 'private',
  DEALER: 'dealer',
  UNKNOWN: 'unknown',
});

const STRONG_SIGNAL = 0.8;
const MAX_DEPTH = 5;
const MAX_VALUES = 100;

const DEALER_TYPES = new Set(['commercial', 'dealer', 'dealership', 'pvdealer']);
const PRIVATE_TYPES = new Set(['fsbo', 'private', 'owner', 'privateseller']);

export function classifySeller(candidate = {}) {
  const signals = collectSignals(candidate);
  const strongestDealer = strongest(signals, SELLER_CLASSIFICATIONS.DEALER);
  const strongestPrivate = strongest(signals, SELLER_CLASSIFICATIONS.PRIVATE);
  const conflict = strongestDealer >= STRONG_SIGNAL && strongestPrivate >= STRONG_SIGNAL;

  let classification = SELLER_CLASSIFICATIONS.UNKNOWN;
  let confidence = Math.max(strongestDealer, strongestPrivate);
  let privateConfidence = strongestPrivate;

  if (conflict) {
    confidence = 0.5;
    privateConfidence = 0.5;
  } else if (strongestDealer >= STRONG_SIGNAL) {
    classification = SELLER_CLASSIFICATIONS.DEALER;
    confidence = strongestDealer;
    privateConfidence = 0;
  } else if (strongestPrivate >= STRONG_SIGNAL) {
    classification = SELLER_CLASSIFICATIONS.PRIVATE;
    confidence = strongestPrivate;
    privateConfidence = strongestPrivate;
  }

  return {
    classification,
    confidence,
    private_confidence: privateConfidence,
    conflict,
    reason_codes: [...new Set(signals.map((signal) => signal.code))],
    signals,
  };
}

export function isSellerClassification(result) {
  return Boolean(
    result
      && typeof result === 'object'
      && Object.values(SELLER_CLASSIFICATIONS).includes(result.classification)
      && Number.isFinite(result.confidence)
      && result.confidence >= 0
      && result.confidence <= 1
      && Number.isFinite(result.private_confidence)
      && result.private_confidence >= 0
      && result.private_confidence <= 1
      && typeof result.conflict === 'boolean'
      && Array.isArray(result.reason_codes)
      && Array.isArray(result.signals)
  );
}

export function resolveSellerClassification(candidate = {}) {
  return isSellerClassification(candidate?.seller_classification)
    ? candidate.seller_classification
    : classifySeller(candidate);
}

export function meetsPrivateConfidence(result, threshold) {
  return Boolean(
    isSellerClassification(result)
      && result.classification === SELLER_CLASSIFICATIONS.PRIVATE
      && result?.conflict === false
      && Number.isFinite(threshold)
      && threshold >= 0
      && threshold <= 1
      && result.private_confidence >= threshold
  );
}

function collectSignals(candidate) {
  const signals = [];
  const seenSignals = new Set();
  const visited = new WeakSet();
  let valuesSeen = 0;

  const add = (code, classification, confidence, source, value) => {
    const rendered = renderValue(value);
    const key = `${code}\u0000${classification}\u0000${source}\u0000${rendered}`;
    if (seenSignals.has(key)) return;
    seenSignals.add(key);
    signals.push({ code, classification, confidence, source, value: rendered });
  };

  const inspect = (key, value, path) => {
    const field = normalizeKey(key);
    const type = normalizeType(value);

    if (field === 'isdealer') {
      if (value === true || value === 1 || type === 'true' || type === '1') {
        add('native_is_dealer', SELLER_CLASSIFICATIONS.DEALER, 1, path, value);
      } else if (value === false || value === 0 || type === 'false' || type === '0') {
        add('native_not_dealer_weak', SELLER_CLASSIFICATIONS.PRIVATE, 0.55, path, value);
      }
    }

    if (field === 'forsaleby') {
      addTypeSignal(type, path, value, 'for_sale_by', add);
    } else if (field === 'sellertype' || field === 'usertype') {
      addTypeSignal(type, path, value, field === 'sellertype' ? 'seller_type' : 'user_type', add);
    } else if (field === 'typename' || field === 'profiletype') {
      if (type === 'commercialprofilev2') {
        add('commercial_profile', SELLER_CLASSIFICATIONS.DEALER, 1, path, value);
      } else if (type === 'standardprofilev2') {
        add('standard_profile', SELLER_CLASSIFICATIONS.PRIVATE, 0.9, path, value);
      }
    }

    if (isBusinessAssetField(field) && hasValue(value)) {
      add('business_profile_asset', SELLER_CLASSIFICATIONS.DEALER, 0.85, path, value);
    }

    if (typeof value === 'string' && isImagePath(path) && looksLikeUrl(value)) {
      const lowered = value.toLowerCase();
      if (lowered.includes('ca-prod-dealer-ads')) {
        add('dealer_image_channel', SELLER_CLASSIFICATIONS.DEALER, 0.9, path, value);
      }
      if (lowered.includes('ca-prod-fsbo-ads')) {
        add('fsbo_image_channel', SELLER_CLASSIFICATIONS.PRIVATE, 0.9, path, value);
      }
    }
  };

  const walk = (value, path, depth) => {
    if (depth >= MAX_DEPTH || valuesSeen >= MAX_VALUES || value == null) return;
    if (typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);

    const entries = Array.isArray(value)
      ? value.map((item, index) => [String(index), item])
      : Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

    for (const [key, child] of entries) {
      if (valuesSeen >= MAX_VALUES) break;
      valuesSeen += 1;
      const childPath = path ? `${path}.${key}` : key;
      inspect(key, child, childPath);
      if (child && typeof child === 'object') walk(child, childPath, depth + 1);
    }
  };

  walk(candidate, '', 0);
  return signals;
}

function addTypeSignal(type, source, value, prefix, add) {
  if (DEALER_TYPES.has(type)) {
    add(`${prefix}_dealer`, SELLER_CLASSIFICATIONS.DEALER, 1, source, value);
  } else if (PRIVATE_TYPES.has(type)) {
    add(`${prefix}_private`, SELLER_CLASSIFICATIONS.PRIVATE, 0.95, source, value);
  }
}

function strongest(signals, classification) {
  return signals
    .filter((signal) => signal.classification === classification)
    .reduce((maximum, signal) => Math.max(maximum, signal.confidence), 0);
}

function normalizeKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function normalizeType(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isBusinessAssetField(field) {
  return field === 'website' || field === 'websiteurl' || field === 'logo' || field === 'logourl';
}

function hasValue(value) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return Boolean(value);
}

function looksLikeUrl(value) {
  return /^(?:https?:)?\/\//i.test(value);
}

function isImagePath(path) {
  return path
    .split('.')
    .some((segment) => /(image|photo|picture|media)/.test(normalizeKey(segment)));
}

function renderValue(value) {
  if (typeof value === 'string') return value;
  if (value == null || typeof value !== 'object') return String(value);
  return '[structured]';
}
