#!/usr/bin/env node
/**
 * Offline evaluation harness for the dashboard's hedonic price model.
 *
 * The dashboard fits its model in the browser, which makes it impossible to ask
 * the questions that actually matter -- is a recency-weighted fit more accurate
 * than an unweighted one, and by how much? what half-life? -- because there is
 * nowhere to run a cross-validation. This script re-implements the same model
 * against the same D1 data so those questions can be answered with numbers
 * instead of intuition, and so any change to the dashboard can be justified by a
 * measured improvement rather than asserted.
 *
 * It deliberately mirrors dashboard/index.html's buildFit(): same design matrix
 * (ln price ~ age + km/10000 + model dummies + condition dummies), same
 * confidence floor, same minimum flag count. If that model changes, change this
 * one too or the numbers stop meaning anything.
 *
 * Usage:
 *   node scripts/model-eval.mjs                 # fetch (cached) + report
 *   node scripts/model-eval.mjs --refresh       # re-pull from D1
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const CACHE = join(ROOT, 'out', 'model-eval-data.json');
const DB = 'kijiji-scanner';
const PAGE = 4000;

const args = process.argv.slice(2);
const refresh = args.includes('--refresh');

function d1(sql) {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', DB, '--remote', '--json', '--command', sql], {
    encoding: 'utf8', maxBuffer: 1024 * 1024 * 512, stdio: ['ignore', 'pipe', 'pipe'], cwd: ROOT,
  });
  return JSON.parse(out.slice(out.indexOf('[')))[0].results;
}

function fetchAll() {
  const total = d1(`SELECT COUNT(*) n FROM listings WHERE delisted_at IS NULL`)[0].n;
  const rows = [];
  for (let off = 0; off < total; off += PAGE) {
    process.stdout.write(`\r  fetching ${rows.length}/${total}`);
    rows.push(...d1(`
      SELECT l.id, l.price_cents, l.year, l.km, l.search_model, l.model_source,
             l.is_dealer, l.marketplace, l.posted_at, l.sorting_at, l.first_seen_at,
             (SELECT group_concat(e.key || '=' || e.confidence, '|') FROM extractions e
               WHERE e.listing_id = l.id AND e.extractor = 'intelligent') AS conds
      FROM listings l WHERE l.delisted_at IS NULL
      ORDER BY l.id LIMIT ${PAGE} OFFSET ${off}`));
  }
  process.stdout.write('\n');
  return rows;
}

if (refresh || !existsSync(CACHE)) {
  mkdirSync(dirname(CACHE), { recursive: true });
  writeFileSync(CACHE, JSON.stringify(fetchAll()));
}
const raw = JSON.parse(readFileSync(CACHE, 'utf8'));
const curves = JSON.parse(readFileSync(join(ROOT, 'dashboard', 'at-curves.json'), 'utf8'));

/* ---------- shared with the dashboard ---------- */
const CUR_YEAR = new Date().getFullYear();
const CONDITION_MIN_CONF = 0.6;
const CONDITION_MIN_N = 25;
const CONDITION_KEYS = [
  'salvage_title', 'rebuilt_title', 'branded_title', 'write_off', 'as_is', 'flood_damage',
  'accident_damaged', 'frame_damage', 'needs_work', 'project_car', 'no_safety', 'lemon',
  'irreparable', 'engine_knock', 'check_engine_light', 'transmission_issue', 'head_gasket',
  'overheating', 'oil_leak', 'rust_damage', 'electrical_issue', 'ac_not_working', 'mechanical_issue',
];

/** AT anchor: linear interpolation on the km axis of curves[model][year]. */
function atMedianAt(model, year, km) {
  const ys = curves.curves?.[model];
  const pts = ys?.[String(year)];
  if (!pts || !pts.length) return null;
  if (km <= pts[0][0]) return pts[0];
  if (km >= pts[pts.length - 1][0]) return pts[pts.length - 1];
  for (let i = 1; i < pts.length; i++) {
    const [k0, ...v0] = pts[i - 1], [k1, ...v1] = pts[i];
    if (km <= k1) {
      const t = (km - k0) / (k1 - k0);
      return [km, ...v0.map((v, j) => v + t * (v1[j] - v))];
    }
  }
  return pts[pts.length - 1];
}

const rows = raw.map((r) => {
  const cond = String(r.conds || '').split('|').filter(Boolean).map((s) => {
    const [k, c] = s.split('=');
    return { k, c: Number(c) };
  });
  // Last activity: a bumped Kijiji ad is live even if first posted months ago.
  // AT has no bump signal, so sorting_at mirrors posted_at there.
  const active = r.sorting_at || r.posted_at || r.first_seen_at;
  return {
    id: r.id,
    p: r.price_cents != null ? r.price_cents / 100 : null,
    y: r.year, km: r.km,
    mdl: r.search_model,
    msrc: r.model_source || 'listing',
    dealer: !!r.is_dealer,
    mkt: r.marketplace,
    ageDays: active ? (Date.now() - new Date(active).getTime()) / 86400000 : null,
    postedDays: r.posted_at ? (Date.now() - new Date(r.posted_at).getTime()) / 86400000 : null,
    cond,
    hardEx: cond.some((c) => c.k === 'hard_excluded'),
  };
});

const has = (r, k) => r.cond.some((c) => c.k === k && c.c >= CONDITION_MIN_CONF);

/* ---------- OLS / WLS ---------- */
function solve(X, y, w) {
  const n = X.length, p = X[0].length;
  const A = Array.from({ length: p }, () => new Float64Array(p));
  const b = new Float64Array(p);
  for (let i = 0; i < n; i++) {
    const wi = w ? w[i] : 1, xi = X[i];
    for (let a = 0; a < p; a++) {
      b[a] += wi * xi[a] * y[i];
      for (let c = a; c < p; c++) A[a][c] += wi * xi[a] * xi[c];
    }
  }
  for (let a = 0; a < p; a++) for (let c = 0; c < a; c++) A[a][c] = A[c][a];
  for (let a = 0; a < p; a++) A[a][a] += 1e-8;            // ridge, for collinear dummies
  // Gaussian elimination with partial pivoting.
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < p; col++) {
    let piv = col;
    for (let r2 = col + 1; r2 < p; r2++) if (Math.abs(M[r2][col]) > Math.abs(M[piv][col])) piv = r2;
    [M[col], M[piv]] = [M[piv], M[col]];
    if (Math.abs(M[col][col]) < 1e-12) continue;
    for (let r2 = 0; r2 < p; r2++) {
      if (r2 === col) continue;
      const f = M[r2][col] / M[col][col];
      for (let c2 = col; c2 <= p; c2++) M[r2][c2] -= f * M[col][c2];
    }
  }
  return Array.from({ length: p }, (_, i) => (Math.abs(M[i][i]) < 1e-12 ? 0 : M[i][p] / M[i][i]));
}

function buildDesign(sample, models, conds) {
  const mIdx = new Map(models.map((m, i) => [m, i]));
  const X = [], y = [];
  for (const r of sample) {
    const row = new Float64Array(3 + models.length + conds.length);
    row[0] = 1;
    row[1] = CUR_YEAR - r.y;
    row[2] = r.km / 10000;
    const mi = mIdx.get(r.mdl);
    if (mi != null) row[3 + mi] = 1;
    conds.forEach((k, i) => { if (has(r, k)) row[3 + models.length + i] = 1; });
    X.push(row);
    y.push(Math.log(r.p));
  }
  return { X, y };
}

const fitPool = rows.filter((r) =>
  r.p > 3000 && r.y >= 2010 && r.km > 0 && !r.hardEx && r.msrc !== 'search' &&
  r.mdl && Number.isFinite(r.ageDays));

console.log(`\n${rows.length.toLocaleString()} live listings; ${fitPool.length.toLocaleString()} usable for the fit`);

const models = [...new Set(fitPool.map((r) => r.mdl))].sort();
const conds = CONDITION_KEYS.filter((k) => fitPool.reduce((n, r) => n + (has(r, k) ? 1 : 0), 0) >= CONDITION_MIN_N);

/** Exponential recency weight. halfLife=Infinity reproduces plain OLS. */
const weightOf = (r, halfLife) => (halfLife === Infinity ? 1 : Math.pow(0.5, r.ageDays / halfLife));

function kfoldRmse(sample, halfLife, k = 5, seed = 7) {
  // Deterministic shuffle so half-lives are compared on identical folds.
  const idx = sample.map((_, i) => i);
  let s = seed;
  for (let i = idx.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    const j = s % (i + 1);
    [idx[i], idx[j]] = [idx[j], idx[i]];
  }
  let se = 0, n = 0;
  for (let f = 0; f < k; f++) {
    const test = new Set(idx.filter((_, i) => i % k === f));
    const tr = sample.filter((_, i) => !test.has(i));
    const te = sample.filter((_, i) => test.has(i));
    const { X, y } = buildDesign(tr, models, conds);
    const beta = solve(X, y, tr.map((r) => weightOf(r, halfLife)));
    const { X: Xt, y: yt } = buildDesign(te, models, conds);
    for (let i = 0; i < Xt.length; i++) {
      let pred = 0;
      for (let j = 0; j < Xt[i].length; j++) pred += beta[j] * Xt[i][j];
      // Scored on FRESH listings only: the question is which fit best predicts
      // today's market, not which best explains the stale tail.
      if (te[i].ageDays <= 14) { se += (pred - yt[i]) ** 2; n++; }
    }
  }
  return Math.sqrt(se / n);
}

console.log(`models=${models.length} conditions=${conds.length}`);
console.log('\n=== recency half-life selection (5-fold CV, scored on listings <=14d old) ===');
const HALF_LIVES = [Infinity, 180, 120, 90, 60, 45, 30, 21, 14, 10, 7];
const results = [];
for (const hl of HALF_LIVES) {
  const rmse = kfoldRmse(fitPool, hl);
  results.push({ hl, rmse });
  const label = hl === Infinity ? 'none (OLS)' : `${hl}d`;
  console.log(`  half-life ${label.padStart(10)}  RMSE(log) ${rmse.toFixed(5)}`);
}
const best = results.reduce((a, b) => (b.rmse < a.rmse ? b : a));
const baseline = results.find((r) => r.hl === Infinity);
console.log(`\n  best: ${best.hl === Infinity ? 'OLS' : best.hl + 'd'} — ` +
  `${((1 - best.rmse / baseline.rmse) * 100).toFixed(2)}% lower RMSE than unweighted`);

/* ---------- fitted model at the chosen half-life ---------- */
const { X, y } = buildDesign(fitPool, models, conds);
const beta = solve(X, y, fitPool.map((r) => weightOf(r, best.hl)));
const condOffset = 3 + models.length;
console.log('\n=== condition penalties (fitted, % of clean price) ===');
conds.map((k, i) => ({ k, pct: (Math.exp(beta[condOffset + i]) - 1) * 100,
  n: fitPool.reduce((a, r) => a + (has(r, k) ? 1 : 0), 0) }))
  .sort((a, b) => a.pct - b.pct)
  .forEach((c) => console.log(`  ${c.pct >= 0 ? '+' : ''}${c.pct.toFixed(1).padStart(6)}%  n=${String(c.n).padStart(5)}  ${c.k}`));

const predOf = (r) => {
  let s = beta[0] + beta[1] * (CUR_YEAR - r.y) + beta[2] * (r.km / 10000);
  const mi = models.indexOf(r.mdl);
  if (mi >= 0) s += beta[3 + mi];
  conds.forEach((k, i) => { if (has(r, k)) s += beta[condOffset + i]; });
  return Math.exp(s);
};

/* ---------- the reported defect: our price vs the AT anchor ---------- */
console.log('\n=== our prediction vs AutoTrader anchor, by disclosed condition ===');
const withAt = fitPool.map((r) => {
  const at = atMedianAt(r.mdl, r.y, r.km);
  if (!at) return null;
  return { r, atMid: at[2], pred: predOf(r), ratio: predOf(r) / at[2] };
}).filter(Boolean);

const med = (a) => { if (!a.length) return null; const s = [...a].sort((x, z) => x - z); return s[Math.floor(s.length / 2)]; };
const groups = {
  'clean (no flags)': (r) => r.cond.filter((c) => c.c >= CONDITION_MIN_CONF).length === 0,
  'any disclosed fault': (r) => conds.some((k) => has(r, k)),
  'transmission_issue': (r) => has(r, 'transmission_issue'),
  'rust_damage': (r) => has(r, 'rust_damage'),
  'as_is': (r) => has(r, 'as_is'),
  'rebuilt/salvage': (r) => has(r, 'rebuilt_title') || has(r, 'salvage_title'),
};
for (const [label, pred] of Object.entries(groups)) {
  const g = withAt.filter((w) => pred(w.r));
  if (!g.length) continue;
  const mr = med(g.map((w) => w.ratio));
  const above = g.filter((w) => w.ratio > 1).length;
  console.log(`  ${label.padEnd(22)} n=${String(g.length).padStart(5)}  median pred/AT ${mr.toFixed(3)}  ` +
    `${((100 * above) / g.length).toFixed(0)}% priced above AT`);
}

console.log('\n=== dealer vs private ===');
for (const [label, pred] of Object.entries({ dealer: (r) => r.dealer, private: (r) => !r.dealer })) {
  const g = withAt.filter((w) => pred(w.r));
  if (!g.length) continue;
  console.log(`  ${label.padEnd(10)} n=${String(g.length).padStart(5)}  median pred/AT ${med(g.map((w) => w.ratio)).toFixed(3)}`);
}

console.log('\n=== listing age (last activity) ===');
for (const [label, lo, hi] of [['<=7d', 0, 7], ['8-14d', 7, 14], ['15-30d', 14, 30], ['31-90d', 30, 90], ['>90d', 90, 1e9]]) {
  const g = rows.filter((r) => r.ageDays != null && r.ageDays > lo && r.ageDays <= hi);
  console.log(`  ${label.padEnd(8)} n=${String(g.length).padStart(6)}  dealer ${(100 * g.filter((r) => r.dealer).length / Math.max(1, g.length)).toFixed(0)}%`);
}
