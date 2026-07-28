#!/usr/bin/env node
// Regenerate at-curves.json from the standalone AutoTrader estimates dataset
// (data/at-estimates.sqlite — the full 63k-row swarm harvest across 36 models;
// falls back to the small at_estimates table inside kijiji.sqlite if the
// standalone file is missing). at_estimates is deliberately kept out of D1
// (see commit f27fdda), so the dashboard embeds this slowly-changing reference
// dataset at deploy time.
// Usage: node dashboard/gen-at-curves.mjs
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const standalone = join(here, '..', 'data', 'at-estimates.sqlite');
const source = existsSync(standalone) ? standalone : join(here, '..', 'data', 'kijiji.sqlite');
const db = new DatabaseSync(source, { readOnly: true });

const rows = db.prepare(`
  SELECT make, model, year, trim, km, price_min, price_median, price_max
  FROM at_estimates
  WHERE price_median IS NOT NULL
`).all();

const median = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const quantile = (a, p) => {
  const s = [...a].sort((x, y) => x - y);
  const i = (s.length - 1) * p, lo = Math.floor(i);
  return s[lo] + (s[lo + 1] !== undefined ? (i - lo) * (s[lo + 1] - s[lo]) : 0);
};

// model -> year -> km -> {min[], med[], max[]} aggregated across trims/bodies
const acc = new Map();
const makes = {}; // model -> make (model names are unique across scanned makes)
for (const r of rows) {
  makes[r.model] ??= r.make;
  const key = `${r.model}|${r.year}|${r.km}`;
  if (!acc.has(key)) acc.set(key, { model: r.model, year: r.year, km: r.km, min: [], med: [], max: [] });
  const g = acc.get(key);
  g.min.push(r.price_min);
  g.med.push(r.price_median);
  g.max.push(r.price_max);
}

const out = {}; // { Civic: { 2015: [[km, min, med, max], ...] } }
for (const g of acc.values()) {
  out[g.model] ??= {};
  out[g.model][g.year] ??= [];
  out[g.model][g.year].push([g.km, median(g.min), median(g.med), median(g.max)]);
}
for (const model of Object.values(out))
  for (const pts of Object.values(model)) pts.sort((a, b) => a[0] - b[0]);

// Trim spread: relative IQR of per-trim median price at the 100k-km grid point
// (nearest available otherwise). When the dashboard anchors a listing of
// unknown trim to the cross-trim median, this is the honest uncertainty of
// that anchor — wide-spread model-years (many trim levels) deserve wider
// negotiation corridors than one-trim econoboxes.
const tspread = {}; // { Civic: { 2015: 0.18 } }
{
  const byMY = new Map(); // model|year -> trim -> [{km, med}]
  for (const r of rows) {
    const k = `${r.model}|${r.year}`;
    if (!byMY.has(k)) byMY.set(k, new Map());
    const t = byMY.get(k);
    if (!t.has(r.trim)) t.set(r.trim, []);
    t.get(r.trim).push({ km: r.km, med: r.price_median });
  }
  for (const [k, trims] of byMY) {
    if (trims.size < 2) continue;
    const meds = [];
    for (const pts of trims.values()) {
      const best = pts.reduce((a, b) => (Math.abs(b.km - 100000) < Math.abs(a.km - 100000) ? b : a));
      meds.push(best.med);
    }
    const md = median(meds);
    if (!md) continue;
    const [model, year] = k.split('|');
    tspread[model] ??= {};
    tspread[model][year] = Math.round(((quantile(meds, 0.75) - quantile(meds, 0.25)) / md) * 1000) / 1000;
  }
}

const meta = db.prepare(`SELECT MAX(fetched_at) AS at FROM at_estimates`).get();
const payload = {
  generated_at: new Date().toISOString(),
  source_fetched_at: meta.at,
  source: source.endsWith('at-estimates.sqlite') ? 'at-estimates.sqlite' : 'kijiji.sqlite',
  points: rows.length,
  makes,
  tspread,
  curves: out,
};
writeFileSync(join(here, 'at-curves.json'), JSON.stringify(payload));
console.log(`at-curves.json written from ${payload.source} (${rows.length.toLocaleString()} source points): ${Object.keys(out).length} models, ${Object.values(out).reduce((s, m) => s + Object.keys(m).length, 0)} model-years`);
