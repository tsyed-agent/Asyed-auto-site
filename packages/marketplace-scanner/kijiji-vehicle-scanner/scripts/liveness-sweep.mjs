#!/usr/bin/env node
/**
 * Delisting sweep — find listings that are no longer live and mark them in D1.
 *
 * The dashboard was recommending cars that had already sold. Nothing was wrong
 * with the verifier in src/verify/url.js; it simply never ran at corpus scale.
 * runDealPipeline checks at most 60 URLs per scan, only for fresh deal candidates,
 * and writes the result to the local SQLite `url_checks` table — which is not in
 * SYNC_TABLES, so D1 has had exactly zero rows in it since the day it was created.
 * Nothing has ever marked a stored listing dead.
 *
 * Cost. A full-body GET of a listing page measured ~590ms and ~358KB against live
 * hosts; sweeping 19k listings four times a day that way is ~28GB/day of transfer
 * and hours of wall time. A HEAD request is enough for this job and transfers no
 * body at all: a dead AutoTrader listing redirects off /offers/ to a category page,
 * a dead Kijiji ad 404s, and delisted pages return 410. That is ~150MB/day and
 * ~15 minutes per sweep — see docs for the measured numbers.
 *
 * The binding constraint is therefore NOT compute, it is politeness: 19k requests
 * per sweep from the residential IP the scraper depends on. CONCURRENCY and
 * MIN_INTERVAL_MS below hold the sweep to a few requests a second, which stretches
 * a full pass to roughly an hour and keeps it far under any plausible rate limit.
 *
 * Marking is conservative and reversible. A listing is only marked delisted after
 * CONFIRMATIONS consecutive dead readings, so one timeout or one blocked response
 * never removes a live car; any live reading resets the counter and revives a row
 * that was previously marked.
 *
 * Usage:
 *   node scripts/liveness-sweep.mjs                 # sweep everything
 *   node scripts/liveness-sweep.mjs --limit 500     # sample
 *   node scripts/liveness-sweep.mjs --dry-run       # report, write nothing
 *   node scripts/liveness-sweep.mjs --stale-hours N # only rows unchecked for N hours
 *   node scripts/liveness-sweep.mjs --min-strikes 1 # re-confirm suspected-dead rows first
 *
 * --min-strikes exists because the default ordering (least-recently-checked first)
 * puts never-checked rows ahead of everything else, so on a corpus this size a row
 * that already has a strike waits for a full pass before it can earn its second one.
 * Pointing a sweep at the suspects settles them in minutes instead.
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DB = 'kijiji-scanner';
const CONCURRENCY = 4;
const MIN_INTERVAL_MS = 220;      // per worker → ~4 requests/sec across the sweep
const TIMEOUT_MS = 12000;
const CONFIRMATIONS = 2;          // consecutive dead readings before a row is marked
const STATEMENTS_PER_FILE = 3000;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const num = (flag, dflt) => { const i = args.indexOf(flag); return i >= 0 ? Number(args[i + 1]) : dflt; };
const limit = num('--limit', Infinity);
const staleHours = num('--stale-hours', 0);
const minStrikes = num('--min-strikes', 0);

const q = (s) => (s == null ? 'NULL' : `'${String(s).replace(/'/g, "''")}'`);

function d1(sql, { file = false } = {}) {
  const cmd = file
    ? ['d1', 'execute', DB, '--remote', '--json', '--file', sql]
    : ['d1', 'execute', DB, '--remote', '--json', '--command', sql];
  const out = execFileSync('npx', ['wrangler', ...cmd], {
    encoding: 'utf8', maxBuffer: 1024 * 1024 * 512, stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.slice(out.indexOf('[')));
}

/* Alive means: the response landed on a real detail page for the same site.
   Mirrors isDetailPath in src/verify/url.js — kept in sync deliberately rather
   than imported, because that module's verifyListingUrl does a full GET and this
   sweep must stay HEAD-only. */
function isDetailUrl(u) {
  try {
    const url = new URL(u);
    const host = url.hostname.toLowerCase();
    if (host.endsWith('kijiji.ca')) return /^\/v-[^/]+\/.+\/\d+\/?$/i.test(url.pathname);
    if (host.endsWith('autotrader.ca')) return /^\/offers\/.+/i.test(url.pathname);
    if (host.endsWith('facebook.com')) return /^\/marketplace\/item\/\d+/i.test(url.pathname);
    return false;
  } catch { return false; }
}

async function probe(url) {
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { 'user-agent': UA, 'accept-language': 'en-CA,en;q=0.9' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status === 404 || res.status === 410) return { alive: false, status: res.status, reason: `http_${res.status}` };
    if (res.status === 403 || res.status === 429) {
      // Being blocked or throttled says nothing about the listing. Treated as
      // unknown so a bot-defence response can never delete inventory.
      return { alive: null, status: res.status, reason: `blocked_${res.status}` };
    }
    if (res.status >= 500) return { alive: null, status: res.status, reason: `server_${res.status}` };
    if (!isDetailUrl(res.url || url)) return { alive: false, status: res.status, reason: 'redirected_off_detail', final: res.url };
    return { alive: true, status: res.status, reason: 'live_detail_page', final: res.url };
  } catch (err) {
    return { alive: null, status: null, reason: err?.name === 'TimeoutError' ? 'timeout' : `network_error` };
  }
}

const where = [
  "url IS NOT NULL",
  "delisted_at IS NULL",
  staleHours > 0 ? `(last_checked_at IS NULL OR last_checked_at < datetime('now','-${staleHours} hours'))` : null,
  minStrikes > 0 ? `COALESCE(dead_strikes, 0) >= ${minStrikes}` : null,
].filter(Boolean).join(' AND ');

const rows = d1(`SELECT id, url, COALESCE(dead_strikes, 0) AS strikes FROM listings WHERE ${where}
  ORDER BY COALESCE(last_checked_at, '') ASC ${Number.isFinite(limit) ? `LIMIT ${limit}` : ''}`)[0].results;
console.log(`${rows.length.toLocaleString()} listings to check (concurrency ${CONCURRENCY}, ~${MIN_INTERVAL_MS}ms/req/worker)`);

const started = Date.now();
const results = new Array(rows.length);
let cursor = 0, done = 0;

async function worker() {
  while (cursor < rows.length) {
    const i = cursor++;
    const t0 = Date.now();
    results[i] = await probe(rows[i].url);
    done++;
    if (done % 250 === 0) {
      const rate = done / ((Date.now() - started) / 1000);
      process.stdout.write(`\r  ${done.toLocaleString()}/${rows.length.toLocaleString()}  ${rate.toFixed(1)} req/s  eta ${Math.round((rows.length - done) / rate / 60)}m`);
    }
    const spent = Date.now() - t0;
    if (spent < MIN_INTERVAL_MS) await new Promise((r) => setTimeout(r, MIN_INTERVAL_MS - spent));
  }
}
await Promise.all(Array.from({ length: CONCURRENCY }, worker));
process.stdout.write('\n');

const tally = {};
const statements = [];
let newlyDelisted = 0, revived = 0;
for (let i = 0; i < rows.length; i++) {
  const row = rows[i], res = results[i];
  tally[res.reason] = (tally[res.reason] || 0) + 1;
  if (res.alive === null) {
    // Unknown — record the attempt, leave strikes and status untouched.
    statements.push(`UPDATE listings SET last_checked_at = datetime('now') WHERE id = ${q(row.id)};`);
    continue;
  }
  if (res.alive) {
    if (row.strikes > 0) revived++;
    statements.push(`UPDATE listings SET last_checked_at = datetime('now'), dead_strikes = 0, delisted_at = NULL WHERE id = ${q(row.id)};`);
    continue;
  }
  const strikes = row.strikes + 1;
  if (strikes >= CONFIRMATIONS) {
    newlyDelisted++;
    statements.push(`UPDATE listings SET last_checked_at = datetime('now'), dead_strikes = ${strikes}, delisted_at = datetime('now'), delisted_reason = ${q(res.reason)} WHERE id = ${q(row.id)};`);
  } else {
    statements.push(`UPDATE listings SET last_checked_at = datetime('now'), dead_strikes = ${strikes} WHERE id = ${q(row.id)};`);
  }
}

const mins = ((Date.now() - started) / 60000).toFixed(1);
console.log(`\nswept ${rows.length.toLocaleString()} in ${mins} min`);
for (const [k, v] of Object.entries(tally).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(6)}  ${k}`);
console.log(`\n${newlyDelisted.toLocaleString()} newly marked delisted (after ${CONFIRMATIONS} strikes), ${revived.toLocaleString()} revived`);

if (dryRun) { console.log(`Dry run — ${statements.length.toLocaleString()} statements NOT executed.`); process.exit(0); }

const dir = mkdtempSync(join(tmpdir(), 'liveness-'));
let applied = 0;
for (let i = 0; i < statements.length; i += STATEMENTS_PER_FILE) {
  const chunk = statements.slice(i, i + STATEMENTS_PER_FILE);
  const file = join(dir, `chunk-${i}.sql`);
  writeFileSync(file, chunk.join('\n'));
  d1(file, { file: true });
  applied += chunk.length;
  process.stdout.write(`\r  applied ${applied.toLocaleString()}/${statements.length.toLocaleString()}`);
}
process.stdout.write('\n');
console.log('Sweep written to D1.');
