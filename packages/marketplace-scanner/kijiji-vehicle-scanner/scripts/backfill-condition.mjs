#!/usr/bin/env node
/**
 * Re-run condition extraction over every listing already stored in D1.
 *
 * Condition flags are written once, at scrape time. That means a change to the
 * vocabulary in src/extract/condition.js only ever applies to listings scraped
 * AFTER the change — the ~19k descriptions already in D1 keep whatever the old
 * patterns found, which for the disclosed-fault keys is nothing at all. Since the
 * dashboard's hedonic fit needs a minimum number of rows per flag before it will
 * estimate a coefficient for it, a vocabulary change without this backfill is
 * invisible: the flags exist in code, no listing carries them, and every car with
 * a knocking engine keeps its clean-car valuation.
 *
 * Reads listing text straight from D1, recomputes, and rewrites only the
 * intelligent-extractor condition rows. Feature flags, seller_class and everything
 * else in `extractions` are left alone.
 *
 * Usage:
 *   node scripts/backfill-condition.mjs            # apply
 *   node scripts/backfill-condition.mjs --dry-run  # report what would change
 *   node scripts/backfill-condition.mjs --limit N  # only the first N listings
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeCondition } from '../src/extract/condition.js';

const DB = 'kijiji-scanner';
const PAGE = 2000;          // rows per SELECT — keeps each wrangler response manageable
const STATEMENTS_PER_FILE = 4000;

// Keys this backfill owns. Anything else in `extractions` is another producer's and
// must survive untouched, so the delete below is scoped to exactly this list.
const CONDITION_KEYS = [
  'salvage_title', 'rebuilt_title', 'branded_title', 'write_off', 'as_is', 'flood_damage',
  'accident_damaged', 'frame_damage', 'needs_work', 'project_car', 'no_safety', 'lemon',
  'irreparable', 'engine_knock', 'check_engine_light', 'transmission_issue', 'head_gasket',
  'overheating', 'oil_leak', 'rust_damage', 'electrical_issue', 'ac_not_working',
  'mechanical_issue', 'hard_excluded',
];

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const limitArg = args.indexOf('--limit');
const limit = limitArg >= 0 ? Number(args[limitArg + 1]) : Infinity;

const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

function d1(sql, { file = false } = {}) {
  const cmd = file
    ? ['d1', 'execute', DB, '--remote', '--json', '--file', sql]
    : ['d1', 'execute', DB, '--remote', '--json', '--command', sql];
  const out = execFileSync('npx', ['wrangler', ...cmd], {
    encoding: 'utf8', maxBuffer: 1024 * 1024 * 512, stdio: ['ignore', 'pipe', 'pipe'],
  });
  // wrangler prefixes the JSON with its own banner lines.
  return JSON.parse(out.slice(out.indexOf('[')));
}

function fetchPage(offset, size) {
  const sql = `SELECT id, title, trim, description_text FROM listings
    WHERE description_text IS NOT NULL AND length(description_text) > 30
    ORDER BY id LIMIT ${size} OFFSET ${offset}`;
  return d1(sql)[0].results;
}

const total = d1(`SELECT COUNT(*) AS n FROM listings
  WHERE description_text IS NOT NULL AND length(description_text) > 30`)[0].results[0].n;
const target = Math.min(total, limit);
console.log(`${total.toLocaleString()} listings with usable description text; processing ${target.toLocaleString()}`);

const statements = [];
const tally = new Map();
let scanned = 0, withFlags = 0;

for (let offset = 0; offset < target; offset += PAGE) {
  const rows = fetchPage(offset, Math.min(PAGE, target - offset));
  if (!rows.length) break;
  for (const row of rows) {
    scanned++;
    const text = `${row.title || ''}\n${row.description_text || ''}\n${row.trim || ''}`;
    const result = analyzeCondition(text);
    const found = [
      ...result.flags.map((f) => ({ ...f, hard: false })),
      ...result.hard_exclusions.map((f) => ({ ...f, hard: true })),
    ];
    if (result.hard_exclusions.length) {
      const strongest = result.hard_exclusions.reduce((a, b) => (b.confidence > a.confidence ? b : a));
      found.push({ key: 'hard_excluded', evidence: strongest.key, confidence: strongest.confidence, hard: true });
    }
    if (found.length) withFlags++;
    for (const f of found) tally.set(f.key, (tally.get(f.key) || 0) + 1);

    // Replace-in-place: clear this listing's condition rows, then reinsert. Scoped to
    // CONDITION_KEYS so a listing's feature flags and seller_class are untouched.
    statements.push(`DELETE FROM extractions WHERE listing_id = ${q(row.id)} AND extractor = 'intelligent' AND key IN (${CONDITION_KEYS.map(q).join(',')});`);
    // INSERT OR REPLACE, and dedupe by key first: extractions is UNIQUE on
    // (listing_id, extractor, key), and a plain INSERT aborts the whole chunk —
    // and therefore the whole backfill — on the first collision. Being idempotent
    // also means a failed run can simply be re-run rather than unpicked.
    const seen = new Set();
    for (const f of found) {
      if (seen.has(f.key)) continue;
      seen.add(f.key);
      statements.push(`INSERT OR REPLACE INTO extractions (listing_id, extractor, key, value, confidence, created_at) VALUES (${q(row.id)}, 'intelligent', ${q(f.key)}, ${q(f.evidence)}, ${Number(f.confidence) || 0}, datetime('now'));`);
    }
  }
  process.stdout.write(`\r  scanned ${scanned.toLocaleString()}/${target.toLocaleString()}`);
}
process.stdout.write('\n');

console.log(`\n${withFlags.toLocaleString()} of ${scanned.toLocaleString()} listings carry at least one condition flag (${(100 * withFlags / Math.max(1, scanned)).toFixed(1)}%)`);
for (const [key, n] of [...tally].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(6)}  ${key}`);

if (dryRun) {
  console.log(`\nDry run — ${statements.length.toLocaleString()} statements NOT executed.`);
  process.exit(0);
}

const dir = mkdtempSync(join(tmpdir(), 'cond-backfill-'));
let applied = 0;
for (let i = 0; i < statements.length; i += STATEMENTS_PER_FILE) {
  const chunk = statements.slice(i, i + STATEMENTS_PER_FILE);
  const file = join(dir, `chunk-${i}.sql`);
  writeFileSync(file, chunk.join('\n'));
  d1(file, { file: true });
  applied += chunk.length;
  process.stdout.write(`\r  applied ${applied.toLocaleString()}/${statements.length.toLocaleString()} statements`);
}
process.stdout.write('\n');
console.log('Backfill complete. The dashboard picks this up on its next /api/market fetch (5-min edge cache).');
