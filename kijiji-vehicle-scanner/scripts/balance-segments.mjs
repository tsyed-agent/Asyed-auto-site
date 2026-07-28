#!/usr/bin/env node
/**
 * Rebalance the `segment` field on every model in config/models.json.
 *
 * Splits each existing `group` ("am"/"pm") into three density-balanced
 * segments (am1..3 / pm1..3) using greedy LPT bin-packing on real per-model
 * listing counts pulled from the local SQLite DB (data/kijiji.sqlite — run
 * `node src/cli.js d1-pull` first to hydrate it from the live Cloudflare D1
 * store; this script does not do that for you).
 *
 * Rerunnable: as the catalog's listing mix shifts over time, rerun this to
 * rebalance the six scan segments so no single cron ends up doing most of
 * the work. Rewrites config/models.json in place, editing only the
 * `"segment": "..."` field per model line so the rest of the file's
 * formatting/key order is untouched.
 *
 * Usage: node scripts/balance-segments.mjs [--db path/to/kijiji.sqlite] [--dry-run]
 */
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lptBinPack } from '../src/core/bin-pack.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MODELS_PATH = join(ROOT, 'config/models.json');
const SEGMENTS_PER_GROUP = 3;

function parseArgs(argv) {
  const args = { db: join(ROOT, 'data/kijiji.sqlite'), dryRun: false };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--db') args.db = argv[++i];
    else if (argv[i] === '--dry-run') args.dryRun = true;
  }
  return args;
}

function normalize(s) {
  return String(s || '').trim().toLowerCase();
}

/**
 * Count listings per configured model, matched via the `search_make`/`search_model`
 * columns — these are written verbatim from the model config at scrape time
 * (see src/core/orchestrator.js / src/core/archive.js), so they're an exact,
 * un-mangled join key, unlike the extracted `make`/`model` columns which vary in
 * casing/aliasing (e.g. "Elantra" vs "ELANTRA") depending on listing text.
 */
function countListingsPerModel(dbPath, models) {
  if (!existsSync(dbPath)) {
    throw new Error(`No SQLite DB at ${dbPath}. Run "node src/cli.js d1-pull" first, or pass --db.`);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db
    .prepare(`SELECT search_make AS make, search_model AS model, COUNT(*) AS n FROM listings GROUP BY search_make, search_model`)
    .all();
  db.close();

  const counts = new Map();
  for (const r of rows) counts.set(`${normalize(r.make)}|${normalize(r.model)}`, r.n);

  return models.map((m) => ({
    key: `${m.make} ${m.model}`,
    make: m.make,
    model: m.model,
    group: m.group,
    count: counts.get(`${normalize(m.make)}|${normalize(m.model)}`) || 0,
  }));
}

/**
 * Bin-pack one group's models into SEGMENTS_PER_GROUP segments and label them
 * `${group}1..N`, heaviest bin first (purely cosmetic — makes the printed table
 * and the resulting config read naturally, e.g. am1 usually ends up holding the
 * single dominant model like Civic).
 */
function assignSegments(groupModels, groupLabel) {
  const bins = lptBinPack(groupModels, SEGMENTS_PER_GROUP);
  bins.sort((a, b) => b.total - a.total);
  const assignment = new Map();
  bins.forEach((bin, idx) => {
    const segment = `${groupLabel}${idx + 1}`;
    for (const item of bin.items) assignment.set(item.key, segment);
  });
  return { assignment, bins };
}

/**
 * Rewrite config/models.json in place, surgically. Every model lives on one
 * line in the source file (`{ "make": ..., ..., "group": "am", ... }`), so
 * rather than round-tripping through JSON.stringify (which would blow up the
 * compact one-line-per-model formatting), we edit each model's line directly:
 * replace an existing `"segment": "..."` value, or insert a new `"segment"`
 * key right after `"group"` if none exists yet.
 */
function rewriteModelsFile(path, segmentByKey) {
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  const modelLineRe = /"make":\s*"([^"]+)".*"model":\s*"([^"]+)"/;

  const rewritten = lines.map((line) => {
    const m = line.match(modelLineRe);
    if (!m) return line;
    const key = `${m[1]} ${m[2]}`;
    const segment = segmentByKey.get(key);
    if (!segment) return line; // model not in this run's scope (shouldn't happen)

    if (/"segment":\s*"[^"]*"/.test(line)) {
      return line.replace(/"segment":\s*"[^"]*"/, `"segment": "${segment}"`);
    }
    // Insert right after the group field so key order stays: ...group, segment, aliases/years...
    if (/"group":\s*"[^"]*",\s*/.test(line)) {
      return line.replace(/("group":\s*"[^"]*",\s*)/, `$1"segment": "${segment}", `);
    }
    throw new Error(`Model line for "${key}" has neither "segment" nor "group" to anchor on: ${line}`);
  });

  writeFileSync(path, rewritten.join('\n'));
}

function printTable(label, bins) {
  console.log(`\n${label} group — ${SEGMENTS_PER_GROUP} segments:`);
  for (const bin of bins) {
    const segIdx = bins.indexOf(bin) + 1;
    console.log(`  ${label}${segIdx}  (total ${bin.total} listings)`);
    for (const item of [...bin.items].sort((a, b) => b.count - a.count)) {
      console.log(`    ${String(item.count).padStart(4)}  ${item.key}`);
    }
  }
}

async function main() {
  const args = parseArgs(process.argv);
  const raw = JSON.parse(readFileSync(MODELS_PATH, 'utf8'));
  const groups = [...new Set(raw.models.map((m) => m.group))].sort();

  const segmentByKey = new Map();
  const summary = {};

  for (const group of groups) {
    const groupModels = raw.models.filter((m) => m.group === group);
    const withCounts = countListingsPerModel(args.db, groupModels);
    const { assignment, bins } = assignSegments(withCounts, group);
    for (const [key, segment] of assignment) segmentByKey.set(key, segment);
    printTable(group, bins);
    summary[group] = bins.map((b, i) => ({
      segment: `${group}${i + 1}`,
      total: b.total,
      models: b.items.map((it) => it.key),
    }));
  }

  if (args.dryRun) {
    console.log('\n--dry-run: config/models.json not modified.');
  } else {
    rewriteModelsFile(MODELS_PATH, segmentByKey);
    console.log(`\nWrote segment assignments to ${MODELS_PATH}`);
  }

  return summary;
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
