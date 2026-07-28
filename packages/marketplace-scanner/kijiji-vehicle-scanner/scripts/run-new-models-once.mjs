#!/usr/bin/env node
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/core/config.js';
import { CacheStore, defaultCachePath } from '../src/core/cache.js';
import { openDb, defaultDbPath, ListingRepository } from '../src/db/repo.js';
import { runScan } from '../src/core/orchestrator.js';
import { runDedupe } from '../src/core/dedupe-pass.js';
import { pushToD1 } from '../src/db/d1-sync.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const NEW_MODEL_KEYS = new Set([
  'Ford Fusion', 'Ford Focus', 'Subaru Crosstrek', 'Subaru Impreza',
  'Toyota Prius', 'Toyota Yaris', 'Honda Fit', 'Acura ILX',
  'Mazda CX-7', 'Dodge Grand Caravan', 'BMW X1', 'Infiniti G37',
  'Kia Soul', 'Ford Explorer', 'Toyota Sienna', 'Toyota 4Runner',
  'Honda Pilot', 'Lexus RX 350', 'Lexus IS 250', 'Lexus NX 200t',
  'Lexus ES 350', 'Acura RDX', 'Acura MDX', 'Acura TLX',
  'Mazda CX-9', 'BMW X3', 'Infiniti Q50', 'Infiniti QX60',
  'Infiniti QX50', 'Nissan Pathfinder'
]);

async function main() {
  const config = loadConfig(join(ROOT, 'config/models.json'));
  const newModels = config.models.filter((m) => NEW_MODEL_KEYS.has(`${m.make} ${m.model}`));
  
  console.log(`Starting one-time scan for ${newModels.length} newly added models...`);
  config.models = newModels;

  const cache = new CacheStore(defaultCachePath(config._root)).load();
  const db = openDb(defaultDbPath(config._root));
  const repo = new ListingRepository(db);

  const watermark = new Date().toISOString();
  console.log(`Watermark: ${watermark}`);

  const result = await runScan(config, {
    cache,
    repo,
    options: { smoke: false, resume: true, checkpointMinutes: 5 }
  });

  console.log(`Scan completed with status: ${result.status}`);
  console.log(`Matches found: ${result.matches.length}, New alerts: ${result.newAlerts.length}`);

  console.log('Running dedupe pass...');
  runDedupe(repo);

  console.log('Pushing updates to Cloudflare D1...');
  pushToD1({ dbPath: defaultDbPath(config._root), since: watermark });

  console.log('One-time new models scan complete!');
}

main().catch((err) => {
  console.error('One-time scan error:', err);
  process.exit(1);
});
