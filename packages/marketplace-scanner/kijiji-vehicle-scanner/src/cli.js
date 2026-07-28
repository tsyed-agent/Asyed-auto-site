#!/usr/bin/env node
import { join } from 'node:path';
import { readdirSync } from 'node:fs';
import { loadConfig, applyScanScope } from './core/config.js';
import { CacheStore, defaultCachePath } from './core/cache.js';
import { openDb, defaultDbPath, ListingRepository } from './db/repo.js';
import { runScan } from './core/orchestrator.js';
import { runDealPipeline } from './core/deal-pipeline.js';
import { runArchivePull } from './core/archive.js';
import { runDedupe } from './core/dedupe-pass.js';
import { pullFromD1, pushToD1 } from './db/d1-sync.js';
import { exportRawArchive } from './db/raw-archive.js';
import { runEstimates, exportEstimates, mergeEstimates } from './pricing/at-estimates.js';
import { writeReports } from './report/write.js';
import { writeDealReports } from './report/deals.js';
import { writeDataExports } from './report/export.js';
import { createApiServer } from './api/server.js';

function parseArgs(argv) {
  const args = {
    cmd: argv[2] || 'scan',
    smoke: false,
    resume: true,
    config: null,
    out: null,
    port: 8787,
    maxDetails: null,
    maxAgeDays: null,
    checkpointMinutes: null,
    maxUrlChecks: null,
    maxValuationCandidates: null,
    includeDealers: false,
    make: null,
    model: null,
    yearMin: null,
    yearMax: null,
    batchSize: null,
    maxPages: null,
    startPage: null,
    maxRequests: null,
    source: null,
    group: null,
    segment: null,
    since: null,
    full: false,
    chunk: null,
    atModels: null,
    atYearFrom: null,
    atYearTo: null,
    atKmStep: null,
    atKmMax: null,
    atFreshDays: null,
    atDelay: null,
    atPostal: null,
    shard: null,
    dir: null,
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--smoke') args.smoke = true;
    else if (a === '--no-resume') args.resume = false;
    else if (a === '--include-dealers') args.includeDealers = true;
    else if (a === '--config') args.config = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--max-details') args.maxDetails = Number(argv[++i]);
    else if (a === '--max-age-days') args.maxAgeDays = Number(argv[++i]);
    else if (a === '--checkpoint-minutes') args.checkpointMinutes = Number(argv[++i]);
    else if (a === '--max-url-checks') args.maxUrlChecks = Number(argv[++i]);
    else if (a === '--max-valuations') args.maxValuationCandidates = Number(argv[++i]);
    else if (a === '--make') args.make = argv[++i];
    else if (a === '--model') args.model = argv[++i];
    else if (a === '--year-min') args.yearMin = Number(argv[++i]);
    else if (a === '--year-max') args.yearMax = Number(argv[++i]);
    else if (a === '--batch-size') args.batchSize = Number(argv[++i]);
    else if (a === '--max-pages') args.maxPages = Number(argv[++i]);
    else if (a === '--start-page') args.startPage = Number(argv[++i]);
    else if (a === '--max-requests') args.maxRequests = Number(argv[++i]);
    else if (a === '--source') args.source = argv[++i];
    else if (a === '--group') args.group = argv[++i];
    else if (a === '--segment') args.segment = argv[++i];
    else if (a === '--since') args.since = argv[++i];
    else if (a === '--full') args.full = true;
    else if (a === '--chunk') args.chunk = Number(argv[++i]);
    else if (a === '--models') args.atModels = argv[++i];
    else if (a === '--year-from') args.atYearFrom = Number(argv[++i]);
    else if (a === '--year-to') args.atYearTo = Number(argv[++i]);
    else if (a === '--km-step') args.atKmStep = Number(argv[++i]);
    else if (a === '--km-max') args.atKmMax = Number(argv[++i]);
    else if (a === '--fresh-days') args.atFreshDays = Number(argv[++i]);
    else if (a === '--delay') args.atDelay = Number(argv[++i]);
    else if (a === '--postal') args.atPostal = argv[++i];
    else if (a === '--shard') args.shard = argv[++i];
    else if (a === '--dir') args.dir = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
  }
  return args;
}

function help() {
  console.log(`kijiji-vehicle-scanner

Usage:
  node src/cli.js run [--smoke] [--max-details N] [--max-url-checks N] [--max-valuations N] [--no-resume]
  node src/cli.js scan [--smoke] [--max-details N] [--max-age-days N] [--checkpoint-minutes N] [--no-resume] [--include-dealers] [--group am|pm] [--segment am1|am2|am3|pm1|pm2|pm3] [--source kijiji|autotrader]
  node src/cli.js archive --make Honda --model Civic --year-min 2015 --year-max 2020 [--batch-size N] [--start-page N] [--max-pages N] [--max-requests N]
  node src/cli.js dedupe
  node src/cli.js d1-pull                       # hydrate local SQLite from Cloudflare D1
  node src/cli.js d1-push [--since ISO | --full] # push changed rows to Cloudflare D1
  node src/cli.js raw-archive [--since ISO | --full] # export raw payloads to out/ as NDJSON.gz (for GitHub Release archival)
  node src/cli.js at-estimates [--models civic,cr-v] [--year-from N] [--year-to N] [--km-step N] [--km-max N]
                                [--max-requests N] [--fresh-days N] [--delay N] [--postal M4B1B3]
  node src/cli.js at-export [--out path.sqlite]  # copy at_estimates into a standalone SQLite file
  node src/cli.js at-merge --dir shards/ [--out path.sqlite]  # merge shard exports into one file
                            (at-estimates also takes --shard i/N for swarm workers)
  node src/cli.js api [--port 8787]
  node src/cli.js report
  node src/cli.js export
  node src/cli.js archive --make Honda --model Civic --year-min 2015 --year-max 2020 --batch-size 25
  node src/cli.js search -- [query params as key=value...]

Examples:
  node src/cli.js run --smoke --no-resume
  node src/cli.js scan --smoke --max-details 12
  node src/cli.js scan --include-dealers
  node src/cli.js api --port 8787
  node src/cli.js export
  node src/cli.js search make=Honda model=Civic private_only=1 marketplace=autotrader
  node src/cli.js at-estimates --models civic --year-from 2024 --year-to 2024 --max-requests 8
`);
}

function boot(configPath) {
  const config = loadConfig(configPath);
  const cache = new CacheStore(defaultCachePath(config._root)).load();
  const db = openDb(defaultDbPath(config._root));
  const repo = new ListingRepository(db);
  return { config, cache, db, repo };
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || args.cmd === 'help') {
    help();
    process.exit(0);
  }

  const { config, cache, repo } = boot(args.config);
  const outDir = args.out || join(config._root, 'out');

  if (args.cmd === 'api') {
    createApiServer({ repo, config, port: args.port });
    return; // keep alive
  }

  if (args.cmd === 'report') {
    const stats = {
      listings: repo.db.prepare('SELECT COUNT(*) n FROM listings').get().n,
      alerts: repo.db.prepare(`SELECT COUNT(*) n FROM listings WHERE tier='alert'`).get().n,
      images: repo.db.prepare('SELECT COUNT(*) n FROM listing_images').get().n,
      sellers: repo.db.prepare('SELECT COUNT(*) n FROM sellers').get().n,
      circuit: cache.data.circuits?.kijiji,
      lastRuns: (cache.data.runs || []).slice(-5),
    };
    console.log(JSON.stringify(stats, null, 2));
    return;
  }

  if (args.cmd === 'search') {
    const q = {};
    for (const part of process.argv.slice(3)) {
      if (!part.includes('=')) continue;
      const [k, ...rest] = part.split('=');
      q[k] = rest.join('=');
    }
    console.log(JSON.stringify(repo.search(q), null, 2));
    return;
  }

  if (args.cmd === 'dedupe') {
    const result = runDedupe(repo);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'd1-pull') {
    const result = await pullFromD1({ dbPath: defaultDbPath(config._root) });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'd1-push') {
    const since = args.full ? null : args.since;
    const opts = { dbPath: defaultDbPath(config._root), since };
    if (args.chunk) opts.chunkSize = args.chunk;
    const result = pushToD1(opts);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'raw-archive') {
    const since = args.full ? null : args.since;
    const result = await exportRawArchive({ dbPath: defaultDbPath(config._root), outDir, since });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'at-estimates') {
    const estimateOpts = {};
    if (args.atModels != null) estimateOpts.models = args.atModels;
    if (args.atYearFrom != null) estimateOpts.yearFrom = args.atYearFrom;
    if (args.atYearTo != null) estimateOpts.yearTo = args.atYearTo;
    if (args.atKmStep != null) estimateOpts.kmStep = args.atKmStep;
    if (args.atKmMax != null) estimateOpts.kmMax = args.atKmMax;
    if (args.maxRequests != null) estimateOpts.maxRequests = args.maxRequests;
    if (args.atFreshDays != null) estimateOpts.freshDays = args.atFreshDays;
    if (args.atDelay != null) estimateOpts.delayMs = args.atDelay;
    if (args.atPostal != null) estimateOpts.postalCode = args.atPostal;
    if (args.shard != null) {
      const m = /^(\d+)\/(\d+)$/.exec(args.shard);
      if (!m) {
        console.error(`Invalid --shard "${args.shard}" (expected i/N, e.g. 3/18)`);
        process.exitCode = 1;
        return;
      }
      estimateOpts.shardIndex = Number(m[1]);
      estimateOpts.shardCount = Number(m[2]);
      if (estimateOpts.shardIndex >= estimateOpts.shardCount) {
        console.error(`--shard index ${m[1]} out of range for ${m[2]} shards`);
        process.exitCode = 1;
        return;
      }
    }
    const result = await runEstimates(repo, config, estimateOpts);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'at-export') {
    const outPath = args.out || join(config._root, 'data', 'at-estimates.sqlite');
    const result = exportEstimates(defaultDbPath(config._root), outPath);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'at-merge') {
    if (!args.dir) {
      console.error('at-merge requires --dir <folder of shard .sqlite files>');
      process.exitCode = 1;
      return;
    }
    const files = readdirSync(args.dir)
      .filter((f) => f.endsWith('.sqlite'))
      .sort()
      .map((f) => join(args.dir, f));
    if (!files.length) {
      console.error(`No .sqlite files found in ${args.dir}`);
      process.exitCode = 1;
      return;
    }
    const outPath = args.out || join(config._root, 'data', 'at-estimates.sqlite');
    const result = mergeEstimates(files, outPath);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd === 'export') {
    const paths = writeDataExports(repo.db, outDir, { databasePath: defaultDbPath(config._root) });
    console.log(JSON.stringify(paths, null, 2));
    return;
  }

  if (args.cmd === 'archive') {
    const result = await runArchivePull(config, {
      repo,
      options: {
        make: args.make,
        model: args.model,
        yearMin: args.yearMin,
        yearMax: args.yearMax,
        batchSize: args.batchSize,
        maxPages: args.maxPages,
        startPage: args.startPage,
        maxRequests: args.maxRequests,
        source: args.source,
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (args.cmd !== 'scan' && args.cmd !== 'run') {
    console.error(`Unknown command: ${args.cmd}`);
    help();
    process.exit(1);
  }

  // inject defaults. max_detail_fetches is left as configured — 0/null/absent
  // means unlimited (see resolveMaxDetails in core/orchestrator.js).
  if (args.includeDealers) config.defaults.exclude_dealers = false;
  applyScanScope(config, { group: args.group, source: args.source, segment: args.segment });

  const result = await runScan(config, {
    cache,
    repo,
    options: {
      smoke: args.smoke,
      resume: args.resume,
      maxDetails: args.maxDetails,
      maxAgeDays: args.maxAgeDays,
      checkpointMinutes: args.checkpointMinutes,
    },
  });

  const paths = writeReports(outDir, result);
  let dealPipeline = null;
  let dealReports = null;
  if (args.cmd === 'run') {
    dealPipeline = await runDealPipeline(result, {
      repo,
      config,
      options: {
        smoke: args.smoke,
        maxUrlChecks: args.maxUrlChecks,
        maxValuationCandidates: args.maxValuationCandidates,
      },
    });
    dealReports = writeDealReports(outDir, dealPipeline);
  }
  console.log(
    JSON.stringify(
      {
        status: result.status,
        stats: result.stats,
        matchCount: result.matches.length,
        newAlerts: result.newAlerts.length,
        db: defaultDbPath(config._root),
        reports: paths,
        dealStats: dealPipeline?.stats || null,
        dealReports,
        apiHint: 'node src/cli.js api --port 8787',
      },
      null,
      2
    )
  );

  if (result.status === 'failed') process.exit(2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
