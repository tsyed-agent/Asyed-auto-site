import { nowIso } from './util.js';

/**
 * Per-source circuit breaker with cooldown + half-open probe.
 *
 * Two failure modes are deliberately separated, because they mean opposite
 * things and a single cooldown for both is what took Kijiji offline for three
 * days (2026-07-21 → 07-24):
 *
 *  - **Rate limiting (HTTP 429)** is the site saying "slow down", not "I am
 *    broken". It deserves a SHORT, escalating pause the run can afford to wait
 *    out. The old code opened the circuit for a flat 2 h on the very first 429,
 *    which outlasted the remainder of every run — one 429 twenty minutes into a
 *    scan meant every remaining Kijiji task was skipped, and the corpus drifted
 *    to 98.5% AutoTrader without anything reporting a failure.
 *  - **Hard failures** (5xx, parse errors, connection resets) accumulate against
 *    `failureThreshold` and then open the circuit for the long `openMs`, which
 *    is the right response to a source that is genuinely down or has changed
 *    shape under us.
 *
 * Rate-limit backoff is exponential in the number of CONSECUTIVE rate limits and
 * capped, so a source that keeps saying "slow down" is progressively backed off
 * without ever being written off for the rest of the run. Any success resets it.
 */
export class CircuitBreaker {
  constructor(cache, opts = {}) {
    this.cache = cache;
    this.failureThreshold = opts.failureThreshold ?? 3;
    this.openMs = opts.openMs ?? 6 * 60 * 60 * 1000; // 6h — hard failures only
    this.rateLimitMs = opts.rateLimitMs ?? 60 * 1000; // first 429 → 1 min
    this.rateLimitMaxMs = opts.rateLimitMaxMs ?? 15 * 60 * 1000; // cap the doubling
    this.source = opts.source || 'kijiji';
  }

  #state() {
    const circuits = this.cache.data.circuits;
    if (!circuits[this.source]) {
      circuits[this.source] = {
        state: 'closed',
        failures: 0,
        successes: 0,
        openUntil: null,
        lastError: null,
      };
    }
    const s = circuits[this.source];
    // Older cached circuit records predate rate-limit tracking.
    if (s.rateLimits == null) s.rateLimits = 0;
    return s;
  }

  canExecute() {
    const s = this.#state();
    if (s.state === 'closed') return true;
    if (s.state === 'open') {
      if (s.openUntil && Date.now() >= new Date(s.openUntil).getTime()) {
        s.state = 'half_open';
        return true; // one probe
      }
      return false;
    }
    if (s.state === 'half_open') return true;
    return true;
  }

  /**
   * Milliseconds until an open circuit is eligible for its half-open probe, or
   * 0 when it can already execute. Callers use this to decide between waiting
   * the pause out and abandoning the task — a 60 s rate-limit pause is worth
   * sleeping through in a multi-hour run; a 6 h hard-failure cooldown is not.
   */
  msUntilClose() {
    const s = this.#state();
    if (s.state !== 'open' || !s.openUntil) return 0;
    return Math.max(0, new Date(s.openUntil).getTime() - Date.now());
  }

  recordSuccess() {
    const s = this.#state();
    s.successes += 1;
    s.failures = 0;
    s.rateLimits = 0; // the source is answering again — forget the backoff ladder
    s.state = 'closed';
    s.openUntil = null;
    s.lastError = null;
  }

  recordFailure(err, { rateLimited = false } = {}) {
    const s = this.#state();
    s.lastError = String(err?.message || err);
    s.lastFailureAt = nowIso();

    if (rateLimited) {
      // Backoff ladder, not a shutdown: 1m, 2m, 4m, 8m, capped at rateLimitMaxMs.
      // Deliberately does NOT touch `failures`, so politeness pauses can never
      // accumulate into the hard-failure threshold.
      s.rateLimits += 1;
      const backoff = Math.min(this.rateLimitMaxMs, this.rateLimitMs * 2 ** (s.rateLimits - 1));
      s.state = 'open';
      s.openUntil = new Date(Date.now() + backoff).toISOString();
      s.lastPauseMs = backoff;
      return;
    }

    s.failures += 1;
    if (s.failures >= this.failureThreshold || s.state === 'half_open') {
      s.state = 'open';
      s.openUntil = new Date(Date.now() + this.openMs).toISOString();
      s.lastPauseMs = this.openMs;
    }
  }

  status() {
    return { ...this.#state() };
  }
}
