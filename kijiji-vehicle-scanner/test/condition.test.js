import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCondition, CONDITION_HARD_EXCLUSION_KEYS, CONDITION_FLAG_KEYS } from '../src/extract/condition.js';

function keys(list) {
  return list.map((h) => h.key);
}

describe('analyzeCondition — hard exclusions are limited to the mandate', () => {
  it('only ever exposes not_running and parts_only as hard exclusion keys', () => {
    assert.deepEqual(new Set(CONDITION_HARD_EXCLUSION_KEYS), new Set(['not_running', 'parts_only']));
    assert.equal(CONDITION_FLAG_KEYS.includes('not_running'), false);
    assert.equal(CONDITION_FLAG_KEYS.includes('parts_only'), false);
  });

  it('flags not_running for every mandated phrase', () => {
    const phrases = [
      'does not run', "doesn't run", 'not running', "won't start", 'wont start', "won't run",
      'no engine', 'engine seized', 'seized engine', 'blown engine', 'engine blown',
      "doesn't start", 'does not start', 'not driveable', 'not drivable', 'non runner', 'non-runner',
    ];
    for (const phrase of phrases) {
      const { hard_exclusions } = analyzeCondition(`Selling as-is. ${phrase}. Priced to sell.`);
      assert.ok(
        keys(hard_exclusions).includes('not_running'),
        `expected not_running for phrase "${phrase}", got ${JSON.stringify(hard_exclusions)}`
      );
    }
  });

  it('flags parts_only for every mandated phrase', () => {
    const phrases = ['parts only', 'for parts', 'part out', 'parting out', 'parts car', 'parts vehicle', 'roller'];
    for (const phrase of phrases) {
      const { hard_exclusions } = analyzeCondition(`1998 Civic, ${phrase}, no title.`);
      assert.ok(
        keys(hard_exclusions).includes('parts_only'),
        `expected parts_only for phrase "${phrase}", got ${JSON.stringify(hard_exclusions)}`
      );
    }
  });
});

describe('analyzeCondition — negation awareness (per match, not global mask)', () => {
  it('"no accidents, clean title" yields no flags', () => {
    const result = analyzeCondition('No accidents, clean title, one owner.');
    assert.deepEqual(result.flags, []);
    assert.deepEqual(result.hard_exclusions, []);
  });

  it('"never been in an accident" yields no flags', () => {
    const result = analyzeCondition('Never been in an accident, garage kept.');
    assert.deepEqual(result.flags, []);
  });

  it('"not a salvage title vehicle" suppresses that specific mention', () => {
    const result = analyzeCondition('This is not a salvage title vehicle.');
    assert.equal(keys(result.flags).includes('salvage_title'), false);
  });

  it('"clean title never rebuilt" yields no flags', () => {
    const result = analyzeCondition('Clean title, never rebuilt, all original.');
    assert.deepEqual(result.flags, []);
  });

  it('a later, unnegated mention of the same phrase still flags (per-match, not a global mask)', () => {
    const text = 'This is not a salvage title car. Clean title never rebuilt. '
      + 'Note: previous owner disclosed a genuine salvage title on the carfax report.';
    const result = analyzeCondition(text);
    assert.equal(keys(result.flags).includes('salvage_title'), true);
    const hit = result.flags.find((f) => f.key === 'salvage_title');
    assert.match(hit.evidence, /salvage title/i);
  });

  it('does not let a negation cue bleed across a sentence boundary', () => {
    // "never" negates "rebuilt" in the first sentence; the second sentence's
    // "salvage title" is unrelated and must still flag.
    const text = 'Clean title, never rebuilt. Unrelated note: salvage title on file elsewhere.';
    const result = analyzeCondition(text);
    assert.equal(keys(result.flags).includes('salvage_title'), true);
    assert.equal(keys(result.flags).includes('rebuilt_title'), false);
  });
});

describe('analyzeCondition — positive-assertion guards', () => {
  it('"runs and drives great" never yields not_running', () => {
    const result = analyzeCondition('Runs and drives great, no issues at all.');
    assert.deepEqual(result.hard_exclusions, []);
  });

  it('"runs great/perfect/well" does not trigger not_running', () => {
    for (const phrase of ['runs great', 'runs perfect', 'runs perfectly', 'runs well']) {
      const result = analyzeCondition(`Car ${phrase}, very reliable.`);
      assert.deepEqual(result.hard_exclusions, [], `unexpected hard exclusion for "${phrase}"`);
    }
  });

  it('"everything works" does not trigger needs_work', () => {
    const result = analyzeCondition('Everything works, no issues.');
    assert.equal(keys(result.flags).includes('needs_work'), false);
  });

  it('"accident free" / "accident-free" does not trigger accident_damaged', () => {
    assert.equal(keys(analyzeCondition('Accident free, one owner.').flags).includes('accident_damaged'), false);
    assert.equal(keys(analyzeCondition('Accident-free, garage kept.').flags).includes('accident_damaged'), false);
  });

  it('"clean title" alone does not trigger salvage/rebuilt/branded flags', () => {
    const result = analyzeCondition('Clean title, low km, one owner.');
    assert.deepEqual(result.flags, []);
  });
});

describe('analyzeCondition — hard exclusion combined with informational flags', () => {
  it('"selling as is, does not run" yields an as_is flag plus a not_running hard exclusion', () => {
    const result = analyzeCondition('Selling as is, does not run, needs a new engine.');
    assert.equal(keys(result.flags).includes('as_is'), true);
    assert.deepEqual(keys(result.hard_exclusions), ['not_running']);
  });
});

describe('analyzeCondition — word-boundary / substring traps', () => {
  it('"white sedan" does not match any hit key substring', () => {
    const result = analyzeCondition('Beautiful white sedan, low mileage.');
    assert.deepEqual(result.flags, []);
    assert.deepEqual(result.hard_exclusions, []);
  });

  it('"controller included" does not trigger the parts_only "roller" pattern', () => {
    const result = analyzeCondition('Great controller included, roller shade in rear window.');
    assert.deepEqual(result.hard_exclusions, []);
  });

  it('"hit 200k km with no issues" does not trigger accident_damaged', () => {
    const result = analyzeCondition('One owner, drove it to work daily, hit 200k km, no issues.');
    assert.equal(keys(result.flags).includes('accident_damaged'), false);
  });

  it('a genuine standalone "roller" (parts shell) still hard-excludes', () => {
    const result = analyzeCondition('Selling as a roller, no motor, no trans.');
    assert.deepEqual(keys(result.hard_exclusions), ['parts_only']);
  });
});

describe('analyzeCondition — confidence and evidence', () => {
  it('an explicit phrase outranks a loose one for the same key on dedupe', () => {
    const result = analyzeCondition('Rebuilt title on this one, rebuilt from the ground up too.');
    const hits = result.flags.filter((f) => f.key === 'rebuilt_title');
    assert.equal(hits.length, 1, 'dedupes to a single hit per key');
    assert.ok(hits[0].confidence >= 0.9, `expected the explicit "rebuilt title" phrase confidence, got ${hits[0].confidence}`);
  });

  it('every hit carries an evidence snippet containing the matched text', () => {
    const result = analyzeCondition('Great car! Salvage title, sold as is, needs work on the bumper.');
    for (const hit of [...result.flags, ...result.hard_exclusions]) {
      assert.equal(typeof hit.evidence, 'string');
      assert.ok(hit.evidence.length > 0);
    }
  });
});

describe('analyzeCondition — informational flags never appear as hard exclusions', () => {
  it('salvage/rebuilt/branded/write-off/as-is/flood/accident/frame/needs-work/project/no-safety/lemon/irreparable are informational only', () => {
    const text = [
      'salvage title', 'rebuilt title', 'branded title', 'write-off', 'sold as is',
      'flood damage', 'accident damaged', 'frame damage', 'needs work', 'project car',
      'sold uncertified', 'lemon', 'irreparable',
    ].join('. ');
    const result = analyzeCondition(text);
    assert.deepEqual(result.hard_exclusions, []);
    assert.ok(result.flags.length > 0);
  });
});

/* Disclosed mechanical faults.
   Every string below is taken verbatim from a live listing description in the D1
   corpus. They are kept as real text rather than tidy synthetic phrases because the
   failure mode this vocabulary exists to fix is entirely about messy real prose:
   quoted symptoms, faults listed without a verb, and — overwhelmingly — sellers
   ASSERTING the absence of a fault. In this corpus the denials outnumber the
   disclosures several times over, so a pattern set that flags "NO CHECK ENGINE
   LIGHTS" is worse than having no patterns at all. */
describe('analyzeCondition — disclosed mechanical faults', () => {
  const MECHANICAL_KEYS = [
    'engine_knock', 'check_engine_light', 'transmission_issue', 'head_gasket',
    'overheating', 'oil_leak', 'rust_damage', 'electrical_issue', 'ac_not_working',
    'mechanical_issue',
  ];
  const mechanicalKeys = (text) =>
    analyzeCondition(text).flags.map((f) => f.key).filter((k) => MECHANICAL_KEYS.includes(k));

  const DISCLOSURES = [
    ['engine_knock', 'Car Starts, Runs Everything on car is great however there is a "knocking" noise from the engine GREAT DEAL!'],
    ['engine_knock', 'I am selling the car as is It just have a problem that is (knocking in the engine )'],
    ['check_engine_light', 'Check engine light sometimes comes on when you start it'],
    ['check_engine_light', 'Intermittent check engine light. Smooth drive'],
    ['check_engine_light', 'Being sold AS IS Check Engine Light(Cam and Air Pump)'],
    ['transmission_issue', 'transmission slips in third Gear for this reason'],
    ['transmission_issue', 'Transmission slipping and loss of power above 100km/h'],
    ['head_gasket', 'Known issue: engine blown head gasket, getting hot. Selling as is'],
    ['rust_damage', 'Some rust on driver side rear panel'],
    ['rust_damage', 'Body has rust typical for age.'],
    ['ac_not_working', 'A/C not working. Engine and transmission are strong'],
    ['oil_leak', 'Minor oil leak Vehicle is being sold as is'],
    ['electrical_issue', 'Airbag warning light is on. The issue has been diagnosed'],
    // Verbatim from at_cf602e25, a $3,993 2014 Escape. This used to assert only
    // the generic mechanical_issue -- which the hedonic fit prices at -2.5%, so
    // a car needing a transmission was barely marked down and kept surfacing as
    // a deal. "Needs <part>" puts the noun after the verb, which none of the
    // `transmission needs ...` patterns matched.
    ['transmission_issue', 'Accident Free, Needs Transmission is Drivable!'],
    ['transmission_issue', 'needs transmission'],
    ['transmission_issue', 'transmission needs replacing'],
    ['transmission_issue', 'Needs a new transmission, otherwise solid'],
    ['transmission_issue', 'requires transmission'],
    ['transmission_issue', 'trans is blown'],
    ['transmission_issue', 'wont go into gear sometimes'],
  ];
  for (const [key, text] of DISCLOSURES) {
    it(`flags ${key}: ${text.slice(0, 46)}…`, () => {
      assert.ok(mechanicalKeys(text).includes(key), `expected ${key}, got [${mechanicalKeys(text)}]`);
    });
  }

  const DENIALS = [
    'no oil leaks, no oil burn, no engine knocking, extremely clean and quiet vehicle',
    'Mechanically flawless with absolutely no check engine lights or issues.',
    'No check engine lights no hidden problems',
    'RUNS & DRIVES GREAT. NO CHECK ENGINE LIGHTS. NO OIL LEAKS & NO RUST',
    'Never had a check engine light and structurally perfect.',
    'No mechanical issues whatsoever Never had a warning light or check engine light come on',
    'CAR is like new, no rust, no damage.',
    'No rust issues. Manual transmission. Includes winter tires',
    '0 Mechanical Issues: Smooth ride, starts every time',
  ];
  for (const text of DENIALS) {
    it(`stays clean: ${text.slice(0, 46)}…`, () => {
      assert.deepEqual(mechanicalKeys(text), [], `expected no fault flags, got [${mechanicalKeys(text)}]`);
    });
  }

  // Routine service mentions the same noun as a dead gearbox. Widening the
  // "needs transmission" vocabulary makes these the obvious false positive, and a
  // fluid change must never carry a blown-transmission penalty.
  const MAINTENANCE = [
    'needs transmission fluid',
    'needs transmission service',
    'recently did a transmission flush',
    'transmission fluid changed at 100k',
    'transmission filter and fluid recently replaced',
  ];
  for (const text of MAINTENANCE) {
    it(`not a transmission fault: ${text.slice(0, 40)}…`, () => {
      assert.ok(
        !mechanicalKeys(text).includes('transmission_issue'),
        `routine service flagged as a fault, got [${mechanicalKeys(text)}]`
      );
    });
  }

  it('"knock $50 off the price" is a discount, not an engine fault', () => {
    assert.deepEqual(mechanicalKeys('Gonna try fix this before sale or just knock $50 off for new tabs/hangars.'), []);
  });

  it('"reliability you can trust" does not match the rust pattern', () => {
    assert.deepEqual(mechanicalKeys('Honda reliability you can trust – one of the best in its class'), []);
  });

  it('naming a component is not disclosing a fault', () => {
    assert.deepEqual(mechanicalKeys('Automatic transmission, power windows, cruise control, A/C blows cold'), []);
  });

  it('mechanical faults are informational — never hard exclusions', () => {
    const result = analyzeCondition('blown head gasket, engine overheats, transmission slipping, check engine light is on');
    assert.deepEqual(result.hard_exclusions, []);
    assert.ok(result.flags.length > 0);
  });
});
