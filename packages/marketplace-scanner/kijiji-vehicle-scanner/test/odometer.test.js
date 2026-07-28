import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { correctOdometer } from '../src/core/util.js';

describe('correctOdometer', () => {
  it('corrects thousands-shorthand readings on older cars (200 → 200,000)', () => {
    assert.deepEqual(correctOdometer(200, 2010, 2026), { km: 200000, corrected: true, original_km: 200 });
    assert.deepEqual(correctOdometer(200, 2015, 2026), { km: 200000, corrected: true, original_km: 200 });
    assert.deepEqual(correctOdometer(250, 2018, 2026), { km: 250000, corrected: true, original_km: 250 });
  });

  it('corrects a dropped digit on a mid-age car (10,336 → 103,360)', () => {
    assert.deepEqual(correctOdometer(10336, 2013, 2026), { km: 103360, corrected: true, original_km: 10336 });
  });

  it('corrects a 3-year-old showing double-digit km (103 → 103,000)', () => {
    // ×10 and ×100 land below any plausible floor; ×1000 lands in range
    assert.deepEqual(correctOdometer(103, 2023, 2026), { km: 103000, corrected: true, original_km: 103 });
  });

  it('picks the PLAUSIBLE decimal shift, not a blind ×1000', () => {
    // 2020 at "500": 500,000 km in 6 years is absurd; 50,000 (×100) is the
    // plausible reading closest to age-expected mileage.
    assert.deepEqual(correctOdometer(500, 2020, 2026), { km: 50000, corrected: true, original_km: 500 });
    // 999 → 999,000 would exceed any plausible band; 99,900 is the sane shift.
    assert.equal(correctOdometer(999, 2015, 2026).km, 99900);
  });

  it('leaves a plausible odometer untouched', () => {
    assert.deepEqual(correctOdometer(150000, 2015, 2026), { km: 150000, corrected: false, original_km: null });
    assert.equal(correctOdometer(45000, 2019, 2026).corrected, false);
    assert.equal(correctOdometer(320000, 2008, 2026).corrected, false);
  });

  it('does not correct a nearly-new car (≤2 years old) that can legitimately have low km', () => {
    assert.equal(correctOdometer(300, 2024, 2026).corrected, false); // age 2, not > 2
    assert.equal(correctOdometer(300, 2025, 2026).corrected, false); // age 1
    assert.equal(correctOdometer(300, 2026, 2026).corrected, false); // brand new
  });

  it('ignores missing or invalid inputs', () => {
    assert.equal(correctOdometer(null, 2015, 2026).corrected, false);
    assert.equal(correctOdometer(0, 2015, 2026).corrected, false);
    assert.equal(correctOdometer(200, null, 2026).corrected, false);
    assert.equal(correctOdometer(NaN, 2015, 2026).corrected, false);
  });
});
