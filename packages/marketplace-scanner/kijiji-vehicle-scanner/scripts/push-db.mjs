#!/usr/bin/env node
/**
 * Push an arbitrary SQLite file to D1.
 *
 * `node src/cli.js d1-push` only ever pushes data/kijiji.sqlite, which is right
 * for a host that scans into its own working copy. This exists for the case that
 * is not: a database produced somewhere else that needs to reach D1.
 *
 * That case is real. Before the move to the VM, three scan checkouts on the
 * OpenClaw box (~/scan-am1, ~/scan-am2, ~/scan-am3) accumulated 21,082 listings
 * -- 8,104 of them Kijiji, the bulk of the private-seller inventory the project
 * exists to find -- and none of it reached D1, because wrangler is not
 * authenticated on that host and run-segment.sh's d1-push step therefore never
 * ran. The rows were never lost, only stranded: the scans wrote them locally and
 * they sat there. This script is how they get across.
 *
 * openDb() is called first purely for its migrate(): a database written by an
 * older checkout predates model_source and the delisting columns, and pushToD1
 * reads the current column list. Opening it once brings it up to schema.
 *
 * Usage:
 *   node scripts/push-db.mjs <path-to-sqlite>             # full push
 *   node scripts/push-db.mjs <path-to-sqlite> <since-ISO> # delta push
 *
 * Requires wrangler auth wherever it runs (`npx wrangler whoami`).
 */
import { pushToD1 } from '../src/db/d1-sync.js';
import { openDb } from '../src/db/repo.js';

const [dbPath, since = null] = process.argv.slice(2);
if (!dbPath) {
  console.error('usage: node scripts/push-db.mjs <path-to-sqlite> [since-ISO]');
  process.exit(1);
}

openDb(dbPath).close();
const result = await pushToD1({ dbPath, since });
console.log(JSON.stringify(result, null, 2));
