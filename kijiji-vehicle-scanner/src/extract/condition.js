/**
 * Semantic condition analysis over listing text (title + description + trim).
 * Pure function, no network/DB — runs post-save as part of intelligent
 * extraction (see src/extract/intelligent.js).
 *
 * Produces two kinds of signal:
 *  - hard_exclusions: only `not_running` and `parts_only` — the ONLY two
 *    convictions that bar a listing from deal consideration (see
 *    src/core/deal-pipeline.js).
 *  - flags: everything else (salvage/rebuilt/branded title, as-is, flood,
 *    accident/frame damage, needs-work, project car, no-safety, lemon,
 *    irreparable) — informational only, never excludes.
 *
 * Every hit is negation-aware PER MATCH (not a global text mask): a negation
 * cue ("no", "not", "never", "zero", "without", "free of", "isn't", "is not",
 * "wasn't") within roughly 5 words / 40 characters *before* a match
 * suppresses that specific occurrence only — a second, unnegated occurrence
 * of the same phrase elsewhere in the text still flags. Positive-assertion
 * phrases ("accident free", "clean title", "runs and drives", "runs
 * great/perfect/well", "everything works") additionally suppress nearby
 * opposing hits regardless of word order.
 */

const NEGATION_WINDOW_CHARS = 40;
const NEGATION_WINDOW_WORDS = 5;
const ASSERTION_PROXIMITY_CHARS = 20;
const EVIDENCE_PAD_CHARS = 25;

// '0' and 'none' earn their place from the live corpus: sellers write "0 Mechanical
// Issues" and "none known" as denials, and without the digit those read as disclosures.
const NEGATION_CUES = ['no', 'not', 'never', 'zero', '0', 'none', 'without', 'free of', "isn't", 'is not', "wasn't"];

/**
 * Positive-assertion guards for phrases whose flagged keyword appears as a
 * *substring* of an otherwise positive claim — e.g. "accident" inside
 * "accident free". Kept intentionally short-range (~20 chars, i.e.
 * essentially adjacent) so a positive assertion never reaches across the
 * text to suppress a genuinely separate, unrelated hit elsewhere.
 *
 * Phrases like "clean title", "runs and drives", "runs great/perfect/well"
 * and "everything works" are NOT listed here: none of them share a matchable
 * substring with any flag/hard-exclusion pattern (e.g. "runs and drives"
 * contains no substring of "not running" / "won't start" / etc.), so they
 * can never trigger an opposing flag in the first place — no suppression
 * needed. See condition.test.js for the guard coverage.
 */
const POSITIVE_ASSERTIONS = [
  { re: /\baccident[\s-]?free\b/i, suppress: ['accident_damaged'] },
];

/** Escape a literal string for embedding in a RegExp. */
function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Build a case-insensitive, whitespace-flexible, word-bounded regex from a literal phrase. */
function phraseRegex(phrase) {
  const body = phrase
    .split(/\s+/)
    .map((word) => escapeRegExp(word))
    .join('\\s+');
  return new RegExp(`\\b${body}\\b`, 'i');
}

function phrase(text, confidence) {
  return { re: phraseRegex(text), confidence };
}

const NEGATION_RES = NEGATION_CUES.map((cue) => phraseRegex(cue));

/** Hard exclusions — ONLY these two keys may ever appear here. */
const HARD_EXCLUSION_DEFS = [
  {
    key: 'not_running',
    patterns: [
      phrase('does not run', 0.95),
      phrase("doesn't run", 0.95),
      phrase('not running', 0.95),
      phrase("won't start", 0.93),
      phrase('wont start', 0.93),
      phrase("won't run", 0.93),
      phrase('no engine', 0.8),
      phrase('engine seized', 0.95),
      phrase('seized engine', 0.95),
      phrase('blown engine', 0.9),
      phrase('engine blown', 0.9),
      phrase("doesn't start", 0.93),
      phrase('does not start', 0.93),
      phrase('not driveable', 0.9),
      phrase('not drivable', 0.9),
      phrase('non runner', 0.85),
      phrase('non-runner', 0.85),
    ],
  },
  {
    key: 'parts_only',
    patterns: [
      phrase('parts only', 0.95),
      phrase('for parts', 0.85),
      phrase('part out', 0.85),
      phrase('parting out', 0.9),
      phrase('parts car', 0.9),
      phrase('parts vehicle', 0.9),
      // Bare "roller" is ambiguous (roller shade/blind/door/skate are common
      // non-condition uses) — exclude those before treating it as the
      // car-industry slang for a non-running shell sold for parts.
      { re: /\broller\b(?!\s*(?:shades?|blinds?|doors?|skates?|coasters?|bags?|luggage|derby|derbies)\b)/i, confidence: 0.65 },
    ],
  },
];

/** Informational flags — never exclude a listing. */
const FLAG_DEFS = [
  {
    key: 'salvage_title',
    patterns: [
      phrase('salvage title', 0.95),
      phrase('salvage vehicle', 0.85),
      phrase('salvaged title', 0.95),
      { re: /\bsalvage[d]?\b/i, confidence: 0.7 },
    ],
  },
  {
    key: 'rebuilt_title',
    patterns: [
      phrase('rebuilt title', 0.95),
      phrase('rebuilt status', 0.85),
      { re: /\brebuilt\b/i, confidence: 0.6 },
    ],
  },
  {
    key: 'branded_title',
    patterns: [phrase('branded title', 0.95), phrase('brand title', 0.85)],
  },
  {
    key: 'write_off',
    patterns: [
      { re: /\bwrite[\s-]?off\b/i, confidence: 0.9 },
      phrase('written off', 0.9),
    ],
  },
  {
    key: 'as_is',
    patterns: [{ re: /\bas[\s-]is\b/i, confidence: 0.8 }],
  },
  {
    key: 'flood_damage',
    patterns: [
      phrase('water damage', 0.9),
      phrase('flood damage', 0.92),
      phrase('flooded', 0.85),
      { re: /\bflood\b/i, confidence: 0.7 },
    ],
  },
  {
    key: 'accident_damaged',
    patterns: [
      phrase('accident damaged', 0.9),
      { re: /\bdamaged\s+in\s+(?:an?\s+)?accident\b/i, confidence: 0.9 },
      phrase('prior accident', 0.8),
      phrase('previous accident', 0.8),
      { re: /\baccidents?\b/i, confidence: 0.55 },
    ],
  },
  {
    key: 'frame_damage',
    patterns: [phrase('frame damage', 0.92), phrase('structural damage', 0.92)],
  },
  {
    key: 'needs_work',
    patterns: [
      { re: /\bneeds?\s+(?:some\s+)?(?:work|repair|repairs|fixing|attention)\b/i, confidence: 0.85 },
      { re: /\bmechanic'?s?\s+special\b/i, confidence: 0.85 },
      { re: /\bneeds?\s+(?:a\s+little\s+)?tlc\b/i, confidence: 0.75 },
      { re: /\btlc\b/i, confidence: 0.5 },
      { re: /\bfixer[\s-]?upper\b/i, confidence: 0.8 },
    ],
  },
  {
    key: 'project_car',
    patterns: [phrase('project car', 0.85), phrase('project vehicle', 0.8)],
  },
  {
    key: 'no_safety',
    patterns: [
      { re: /\bno\s+safety\b(?!\s+(?:issues?|concerns?|problems?|defects?))/i, confidence: 0.85 },
      phrase('sold uncertified', 0.9),
      { re: /\buncertified\b/i, confidence: 0.6 },
      { re: /\bunfit\b/i, confidence: 0.65 },
      { re: /\bno\s+e[\s-]?test\b/i, confidence: 0.85 },
    ],
  },
  {
    key: 'lemon',
    patterns: [{ re: /\blemon\b/i, confidence: 0.7 }],
  },
  {
    key: 'irreparable',
    patterns: [{ re: /\birreparable\b/i, confidence: 0.9 }],
  },

  /* ---- disclosed mechanical faults ----
     Sellers describe these plainly and they are the single biggest reason a car
     is cheap, but nothing here was detected before: a 2017 Civic at $4,500 whose
     description reads "there is a knocking noise from the engine" scored as a
     −66% bargain because the pricing model saw a clean 2017 Civic.

     Two things make these patterns harder than the title-status flags above.
     First, the overwhelming majority of mentions are NEGATIVE claims — "no rust",
     "NO CHECK ENGINE LIGHTS", "never had a check engine light" — so a bare keyword
     match is worse than no match at all ("transmission" appears in 5,903 of 18,003
     live descriptions, almost all of them "automatic transmission"). Every pattern
     here is therefore written to match the FAULT being asserted, not the component
     being named, and leans on the negation machinery for the rest.

     Second, the negation cue often sits further back than the default five-word
     window ("Never had a warning light or check engine light come on"), so these
     defs widen it — see NEGATION_WINDOW_WORDS_WIDE. */
  {
    key: 'engine_knock',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      // "knock" must be tied to the engine: "knock $50 off the price" is a discount,
      // not a fault, and appears in this corpus.
      { re: /\b(?:engine|motor)\s+(?:is\s+)?knock(?:ing|s)?\b/i, confidence: 0.92 },
      // Sellers quote the symptom — `a "knocking" noise from the engine` — so the
      // gap between words has to tolerate quotes and punctuation, not just spaces.
      { re: /\bknock(?:ing)?["'\u201c\u201d]?[\s,]*(?:noise[\s,]*)?(?:from|in|coming\s+from)\s+the\s+(?:engine|motor)\b/i, confidence: 0.92 },
      { re: /\b(?:rod|piston|valve)\s+knock\b/i, confidence: 0.93 },
      { re: /\bengine\s+(?:tick|ticking|tapping)\b/i, confidence: 0.7 },
    ],
  },
  {
    key: 'check_engine_light',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\bcheck\s+engine\s+light\s+(?:is\s+)?(?:on|comes?\s+on|came\s+on|stays?\s+on|illuminated)\b/i, confidence: 0.9 },
      { re: /\b(?:intermittent|active|current)\s+check\s+engine\s+light\b/i, confidence: 0.88 },
      { re: /\bhas\s+an?\s+check\s+engine\s+light\b/i, confidence: 0.88 },
      { re: /\bcheck\s+engine\s+(?:light\s+)?is\s+on\b/i, confidence: 0.9 },
      { re: /\bengine\s+light\s+(?:is\s+)?on\b/i, confidence: 0.8 },
      // Bare mention, lower confidence. Sellers list it as a known issue without a
      // verb ("Being sold AS IS Check Engine Light(Cam and Air Pump)"), and the
      // common denials are all negation-cued ("no"/"never"/"without"), so the
      // negation pass above already removes them.
      { re: /\bcheck\s+engine\s+light\b/i, confidence: 0.6 },
    ],
  },
  {
    key: 'transmission_issue',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\btransmission\s+(?:is\s+)?(?:slipping|slips|failing|failed|shot|gone|bad|noisy|jerky)\b/i, confidence: 0.92 },
      { re: /\b(?:slipping|failing|bad|blown)\s+transmission\b/i, confidence: 0.92 },
      { re: /\btransmission\s+(?:issue|issues|problem|problems|fault)\b/i, confidence: 0.88 },
      { re: /\btransmission\s+needs?\s+(?:to\s+be\s+)?(?:replaced|replacing|rebuilt|rebuilding|work|repair|repairs|repairing)\b/i, confidence: 0.93 },
      // "Needs transmission" is how a seller disclosing a dead gearbox actually
      // writes it -- the noun trails the verb, so the `transmission needs ...`
      // pattern above never fires. Without this the phrase fell through to the
      // generic mechanical_issue bucket, which the hedonic fit prices at only
      // -2.5%; a car needing a transmission was taking a 2.5% haircut. Observed
      // on at_cf602e25 ("*AS IS Special Accident Free, Needs Transmission is
      // Drivable!"), a $3,993 2014 Escape the radar declined to downgrade.
      // The negative lookahead keeps routine maintenance out: "needs transmission
      // fluid/flush/filter/service" is a $200 job, not a dead gearbox, and must not
      // carry the same penalty.
      { re: /\b(?:needs?|requires?)\s+(?:a\s+)?(?:new\s+|another\s+|replacement\s+|rebuilt\s+)?trans(?:mission)?\b(?!\s*(?:fluid|flush|filter|oil|service|servicing|change|top\s*up))/i, confidence: 0.93 },
      { re: /\btrans(?:mission)?\s+(?:is\s+)?(?:blown|dead|toast|seized)\b/i, confidence: 0.94 },
      { re: /\bhard\s+shift(?:ing|s)?\b/i, confidence: 0.7 },
      { re: /\b(?:wont|won't|does\s*n[o']?t|not)\s+(?:go\s+into|shift\s+into|engage)\s+(?:gear|reverse|drive)\b/i, confidence: 0.9 },
    ],
  },
  {
    key: 'head_gasket',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\bhead\s+gasket\s+(?:is\s+)?(?:blown|gone|leaking|failed|bad)\b/i, confidence: 0.93 },
      { re: /\b(?:blown|leaking|bad)\s+head\s+gasket\b/i, confidence: 0.93 },
      { re: /\bhead\s+gasket\s+(?:issue|issues|problem|problems)\b/i, confidence: 0.9 },
      { re: /\bneeds?\s+(?:a\s+)?head\s+gasket\b/i, confidence: 0.9 },
    ],
  },
  {
    key: 'overheating',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\b(?:it\s+|car\s+|engine\s+)?overheat(?:s|ing|ed)\b/i, confidence: 0.88 },
      { re: /\brun(?:s|ning)\s+hot\b/i, confidence: 0.7 },
    ],
  },
  {
    key: 'oil_leak',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\boil\s+leak(?:s|ing)?\b/i, confidence: 0.8 },
      { re: /\bleak(?:s|ing)\s+oil\b/i, confidence: 0.85 },
      { re: /\bburn(?:s|ing)\s+oil\b/i, confidence: 0.8 },
      { re: /\bcoolant\s+leak(?:s|ing)?\b/i, confidence: 0.82 },
    ],
  },
  {
    key: 'rust_damage',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      // Only rust that the seller volunteers as present. "\brust\b" already avoids
      // "trust"; the qualifier is what separates "some rust on the hood" from the
      // far more common "no rust".
      { re: /\b(?:some|a\s+little|minor|light|surface|heavy|bad|lots?\s+of)\s+rust\b/i, confidence: 0.75 },
      { re: /\brust\s+(?:spots?|holes?|damage|through|issues?|problems?)\b/i, confidence: 0.8 },
      { re: /\brust(?:ed|ing|y)\b/i, confidence: 0.7 },
      { re: /\bhas\s+rust\b/i, confidence: 0.85 },
    ],
  },
  {
    key: 'electrical_issue',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\belectrical\s+(?:issue|issues|problem|problems|fault|gremlins?)\b/i, confidence: 0.85 },
      { re: /\b(?:abs|airbag|srs|traction\s+control)\s+(?:warning\s+)?light\s+(?:is\s+)?on\b/i, confidence: 0.85 },
    ],
  },
  {
    key: 'ac_not_working',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      { re: /\b(?:a\/?c|air\s+conditioning)\s+(?:does\s*n[o']?t\s+work|not\s+working|is\s+not\s+working|needs?\s+(?:a\s+)?(?:recharge|charge|work))\b/i, confidence: 0.85 },
      { re: /\bno\s+(?:working\s+)?a\/?c\b/i, confidence: 0.7 },
    ],
  },
  {
    key: 'mechanical_issue',
    negationWords: 9,
    negationChars: 70,
    patterns: [
      // Generic catch-all for sellers who disclose without naming the part.
      { re: /\bmechanical\s+(?:issue|issues|problem|problems)\b/i, confidence: 0.85 },
      { re: /\bknown\s+issues?\b/i, confidence: 0.8 },
      { re: /\bengine\s+(?:issue|issues|problem|problems)\b/i, confidence: 0.9 },
      { re: /\bneeds?\s+(?:a\s+new\s+|an?\s+)?(?:engine|transmission|motor)\b/i, confidence: 0.92 },
    ],
  },
];

function normalize(text) {
  return String(text || '').replace(/[‘’]/g, "'");
}

/** Index just past the nearest sentence terminator before idx, or 0. Keeps the
 * negation window from bleeding a cue across a full stop into the next
 * sentence (e.g. "...never rebuilt. Elsewhere: salvage title..." must not
 * let "never" suppress the unrelated later "salvage title"). */
function clauseStart(text, idx) {
  for (let i = idx - 1; i >= 0; i--) {
    if (text[i] === '.' || text[i] === '!' || text[i] === '?' || text[i] === '\n') return i + 1;
  }
  return 0;
}

/* The lookback window is per-definition. The title-status flags keep the original
   tight 5-word/40-char window; the disclosed-fault flags widen it, because sellers
   phrase those denials with more words between the cue and the keyword — "Never had
   a warning light or check engine light come on" puts seven words between "never"
   and the match, and at the default window that sentence would flag as a fault. */
function precedingWindow(text, idx, words = NEGATION_WINDOW_WORDS, chars = NEGATION_WINDOW_CHARS) {
  const start = Math.max(clauseStart(text, idx), idx - chars);
  const windowText = text.slice(start, idx);
  const parts = windowText.trim().split(/\s+/).filter(Boolean);
  return parts.slice(-words).join(' ');
}

function hasNegationBefore(text, idx, words, chars) {
  const window = precedingWindow(text, idx, words, chars);
  if (!window) return false;
  return NEGATION_RES.some((re) => re.test(window));
}

function suppressedByAssertion(text, key, matchStart, matchEnd) {
  for (const assertion of POSITIVE_ASSERTIONS) {
    if (!assertion.suppress.includes(key)) continue;
    const re = new RegExp(assertion.re.source, assertion.re.flags.includes('g') ? assertion.re.flags : `${assertion.re.flags}g`);
    let m;
    while ((m = re.exec(text))) {
      const aStart = m.index;
      const aEnd = aStart + m[0].length;
      if (matchStart >= aStart - ASSERTION_PROXIMITY_CHARS && matchStart <= aEnd + ASSERTION_PROXIMITY_CHARS) {
        return true;
      }
      if (m[0].length === 0) re.lastIndex += 1; // guard against zero-width loops
    }
  }
  return false;
}

function evidenceSnippet(text, idx, len) {
  const start = Math.max(0, idx - EVIDENCE_PAD_CHARS);
  const end = Math.min(text.length, idx + len + EVIDENCE_PAD_CHARS);
  let snippet = text.slice(start, end).trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < text.length) snippet = `${snippet}…`;
  return snippet;
}

function collectHits(text, defs, hard) {
  const hits = [];
  for (const def of defs) {
    for (const pattern of def.patterns) {
      const flags = pattern.re.flags.includes('g') ? pattern.re.flags : `${pattern.re.flags}g`;
      const re = new RegExp(pattern.re.source, flags);
      let m;
      while ((m = re.exec(text))) {
        const idx = m.index;
        const len = m[0].length;
        if (len === 0) {
          re.lastIndex += 1;
          continue;
        }
        if (hasNegationBefore(text, idx, def.negationWords, def.negationChars)) continue;
        if (suppressedByAssertion(text, def.key, idx, idx + len)) continue;
        hits.push({
          key: def.key,
          hard,
          confidence: pattern.confidence,
          evidence: evidenceSnippet(text, idx, len),
        });
      }
    }
  }
  return hits;
}

function dedupeByKey(hits) {
  const byKey = new Map();
  for (const hit of hits) {
    const existing = byKey.get(hit.key);
    if (!existing || hit.confidence > existing.confidence) byKey.set(hit.key, hit);
  }
  return [...byKey.values()];
}

/**
 * Analyze free text for condition risk signals.
 * @param {string} text
 * @returns {{ flags: Array<{key:string,confidence:number,evidence:string}>, hard_exclusions: Array<{key:string,confidence:number,evidence:string}> }}
 */
export function analyzeCondition(text) {
  const normalized = normalize(text);
  const hardHits = dedupeByKey(collectHits(normalized, HARD_EXCLUSION_DEFS, true));
  const flagHits = dedupeByKey(collectHits(normalized, FLAG_DEFS, false));

  const strip = ({ key, confidence, evidence }) => ({ key, confidence, evidence });

  return {
    flags: flagHits.map(strip),
    hard_exclusions: hardHits.map(strip),
  };
}

export const CONDITION_HARD_EXCLUSION_KEYS = Object.freeze(HARD_EXCLUSION_DEFS.map((d) => d.key));
export const CONDITION_FLAG_KEYS = Object.freeze(FLAG_DEFS.map((d) => d.key));
