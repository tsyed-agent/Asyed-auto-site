import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './repo.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '../..');

/**
 * Durable sync between the runner's local SQLite file and Cloudflare D1.
 *
 * The scanner always works against a fast local SQLite database on the (ephemeral)
 * runner. D1 is the always-on source of truth that survives between runs. At the
 * start of a run we hydrate the local file from D1; at the end we push only the
 * rows that changed. Nothing is ever deleted from D1 wholesale — pushes are
 * INSERT ... ON CONFLICT DO UPDATE (upserts), so the historical record only grows.
 *
 * Delta pushes (bounded by `since`) keep a daily run far under D1's free write
 * budget even as the table grows to hundreds of thousands of rows.
 */

// Tables that make up the durable vehicle knowledge base, in FK-safe order
// (parents before children). Everything else (per-run valuations, deal scores,
// url checks, seller classifications, scrape bookkeeping) is regenerated from
// these each run and is intentionally not synced.
// NOTE: at_estimates is deliberately NOT synced — AutoTrader price estimates
// live in their own standalone SQLite export (see `at-export`), not in D1.
export const SYNC_TABLES = ['sellers', 'listings', 'listing_images', 'listing_attributes', 'extractions', 'listing_links'];

// Raw scrape payloads are write-once blobs nothing reads back at runtime
// (extraction happens at fetch time; the dashboard queries structured columns
// only). They were ~63% of the per-listing D1 footprint, so they are kept out
// of the cloud DB to stay far under D1's free-tier 5GB cap. Full-fidelity
// copies are preserved for free via `raw-archive` (NDJSON.gz uploaded to
// GitHub Releases by the daily workflow) and remain in each runner's local DB.
export const HEAVY_LISTING_COLUMNS = [
  'raw_search_json',
  'raw_detail_json',
  'description_html',
  // Local invalidation key. The dashboard does not consume it and the existing
  // D1 schema need not be altered for a scanner policy rollout.
  'policy_version',
];

// How each table detects "rows that changed this run" and how a push resolves
// conflicts. Parent tables upsert on their business primary key. Child tables
// (no natural key / autoincrement id) are refreshed per changed parent listing.
export const TABLE_SYNC = {
  sellers: { kind: 'upsert', conflict: ['id'], changeCol: 'last_seen_at' },
  listings: {
    kind: 'upsert',
    conflict: ['id'],
    changeCols: ['updated_at', 'last_seen_at'],
    omit: HEAVY_LISTING_COLUMNS,
  },
  extractions: { kind: 'upsert', conflict: ['listing_id', 'extractor', 'key'], changeCol: 'created_at', omit: ['id'] },
  listing_links: { kind: 'upsert', conflict: ['listing_a', 'listing_b'], changeCol: 'created_at', omit: ['id'] },
  listing_images: { kind: 'child', parent: 'listing_id', omit: ['id'] },
  listing_attributes: { kind: 'child', parent: 'listing_id', omit: ['id'] },
};

export function d1DatabaseName() {
  return process.env.D1_DATABASE || 'kijiji-scanner';
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function timeBudgetError() {
  const error = new Error('D1 push time budget exhausted; remaining batches were not attempted and the next run can reconcile them.');
  error.code = 'D1_SYNC_DEADLINE';
  return error;
}

// Wrangler's remote D1 calls fail intermittently — "fetch failed", 5xx, and
// (seen 2026-07-23 mid-push, batch 618 of 600+) an execute that uploads the SQL
// file then dies in the execution phase with no clear error, aborting the whole
// push. A failed execute leaves the DB in its original state (per Wrangler) and
// our SQL is idempotent upserts, so retrying is ALWAYS safe. So retry by default
// and only give up when the error is clearly DETERMINISTIC (bad SQL / schema
// mismatch) — those will fail identically every attempt, so burning retries on
// them just delays the inevitable throw. Everything else gets backed off and
// retried.
const DETERMINISTIC_SQL_ERR = /SQLITE_(CONSTRAINT|ERROR|MISMATCH|RANGE)|syntax error|no such (table|column)|has no column|UNIQUE constraint|NOT NULL constraint|datatype mismatch|too many SQL variables/i;
function wrangler(args, {
  input,
  attempts = 5,
  timeoutMs = 30_000,
  deadlineAt = Number.POSITIVE_INFINITY,
  retryDelayMs = 1_000,
} = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) throw timeBudgetError();
    try {
      return execFileSync('npx', ['--yes', 'wrangler', ...args], {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 512 * 1024 * 1024,
        timeout: Math.max(1, Math.min(timeoutMs, remainingMs)),
        killSignal: 'SIGTERM',
        input,
        stdio: ['pipe', 'pipe', 'inherit'],
      });
    } catch (err) {
      lastErr = err;
      const out = `${err.stdout || ''}${err.stderr || ''}`;
      const deterministic = DETERMINISTIC_SQL_ERR.test(out);
      if (i < attempts - 1 && !deterministic) {
        const delayMs = retryDelayMs * 2 ** i;
        if (Date.now() + delayMs >= deadlineAt) throw timeBudgetError();
        if (delayMs > 0) sleepSync(delayMs);
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr;
}

/**
 * Verify both Wrangler authentication and access to the target remote database
 * with a read-only query. Do this before opening SQLite or generating SQL so an
 * expired login cannot turn into hundreds of doomed write attempts.
 */
function preflightD1(dbName, { timeoutMs = 10_000, deadlineAt } = {}) {
  try {
    wrangler(
      ['d1', 'execute', dbName, '--remote', '--command', 'SELECT 1;'],
      { attempts: 1, timeoutMs, deadlineAt }
    );
  } catch (cause) {
    if (cause?.code === 'D1_SYNC_DEADLINE') throw cause;
    const error = new Error(
      'D1 preflight failed: Wrangler authentication or remote database access is unavailable; no write batches were attempted.'
    );
    error.cause = cause;
    throw error;
  }
}

/** Serialize a JS value from node:sqlite into a SQL literal. */
function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'bigint') return v.toString();
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof Uint8Array) {
    // blobs are not expected in synced tables; encode defensively as hex
    return `X'${Buffer.from(v).toString('hex')}'`;
  }
  return `'${String(v).replace(/'/g, "''")}'`;
}

function columnsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

function insertRow(table, cols, row, conflict) {
  const colList = cols.join(', ');
  const valList = cols.map((c) => lit(row[c])).join(', ');
  if (!conflict) {
    return `INSERT INTO ${table} (${colList}) VALUES (${valList});`;
  }
  const updates = cols
    .filter((c) => !conflict.includes(c))
    .map((c) => `${c}=excluded.${c}`)
    .join(', ');
  const onConflict = updates
    ? `ON CONFLICT(${conflict.join(', ')}) DO UPDATE SET ${updates}`
    : `ON CONFLICT(${conflict.join(', ')}) DO NOTHING`;
  return `INSERT INTO ${table} (${colList}) VALUES (${valList}) ${onConflict};`;
}

/**
 * Stream a D1 SQL dump into an open local DB, keeping only real data-insert
 * statements (bookkeeping tables and stray DDL are dropped). Line-based
 * streaming instead of one readFileSync: the dump routinely exceeds Node's
 * ~512MB max string length (ERR_STRING_TOO_LONG took down every scheduled
 * run of 2026-07-23), and a dump of any size streams fine. Statements are
 * exec'd in chunks so the SQLite call stays small. Caller owns the
 * transaction.
 */
export async function loadDumpIntoDb(db, dumpPath, { chunk = 500 } = {}) {
  let rowsLoaded = 0;
  const rl = createInterface({ input: createReadStream(dumpPath, { encoding: 'utf8' }), crlfDelay: Infinity });
  let batch = [];
  for await (const line of rl) {
    const s = line.trim();
    if (!/^INSERT INTO /i.test(s)) continue;
    if (/^INSERT INTO (sqlite_sequence|d1_migrations|_cf_)/i.test(s)) continue;
    batch.push(line);
    rowsLoaded += 1;
    if (batch.length >= chunk) { db.exec(batch.join('\n')); batch = []; }
  }
  if (batch.length) db.exec(batch.join('\n'));
  return rowsLoaded;
}

/**
 * Pull the durable tables from D1 into a fresh local SQLite file. Safe to run on
 * an empty runner (D1 empty → local stays empty with just the schema).
 */
export async function pullFromD1({ dbPath, dbName = d1DatabaseName() } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'd1-pull-'));
  const dumpPath = join(tmp, 'dump.sql');
  try {
    const tableFlags = SYNC_TABLES.flatMap((t) => ['--table', t]);
    wrangler(['d1', 'export', dbName, '--remote', '--no-schema', '--output', dumpPath, ...tableFlags]);

    const db = openDb(dbPath);
    let rowsLoaded = 0;
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec('BEGIN');
    try {
      for (const t of [...SYNC_TABLES].reverse()) db.exec(`DELETE FROM ${t};`);
      if (existsSync(dumpPath)) rowsLoaded = await loadDumpIntoDb(db, dumpPath);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    db.exec('PRAGMA foreign_keys = ON;');

    const counts = {};
    for (const t of SYNC_TABLES) counts[t] = db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
    db.close();
    return { hydrated: true, rowsLoaded, counts };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Push rows changed since `since` (ISO string) from the local SQLite file to D1.
 * Pass `since = null` for a full seed (every row). Executes in chunked SQL files
 * so a large first seed does not exceed Wrangler's per-call statement limit.
 */
export function pushToD1({
  dbPath,
  dbName = d1DatabaseName(),
  since = null,
  chunkSize = 400,
  preflightTimeoutMs = 10_000,
  maxDurationMs = null,
  batchAttempts = 2,
  batchTimeoutMs = 20_000,
  retryDelayMs = 500,
} = {}) {
  if (!existsSync(dbPath)) throw new Error(`Local DB not found: ${dbPath}`);
  // Scheduled delta pushes get a tight wall budget; an explicit full seed is a
  // maintenance operation and may legitimately need longer while still being
  // protected from an unbounded run.
  const durationMs = maxDurationMs ?? (since ? 60_000 : 30 * 60_000);
  if (!(durationMs > 0)) throw new TypeError('maxDurationMs must be greater than zero');
  const deadlineAt = Date.now() + durationMs;
  preflightD1(dbName, { timeoutMs: preflightTimeoutMs, deadlineAt });
  const db = openDb(dbPath);
  const statements = [];
  const changed = {
    sellers: 0,
    listings: 0,
    listing_images: 0,
    listing_attributes: 0,
    extractions: 0,
    listing_links: 0,
  };

  try {
    // Parent + upsert tables.
    for (const table of ['sellers', 'listings', 'extractions', 'listing_links']) {
      const spec = TABLE_SYNC[table];
      const omit = new Set(spec.omit || []);
      const cols = columnsOf(db, table).filter((c) => !omit.has(c));
      const changeCols = spec.changeCols || [spec.changeCol];
      const where = since
        ? `WHERE ${changeCols.map((column) => `${column} >= @since`).join(' OR ')}`
        : '';
      const rows = db.prepare(`SELECT ${cols.join(', ')} FROM ${table} ${where}`).all(since ? { since } : {});
      for (const row of rows) statements.push(insertRow(table, cols, row, spec.conflict));
      changed[table] = rows.length;
    }

    // Child tables: refresh images/attributes for every listing that changed.
    const changedListings = since
      ? db.prepare('SELECT id FROM listings WHERE enriched_at >= @since').all({ since }).map((r) => r.id)
      : db.prepare('SELECT id FROM listings').all().map((r) => r.id);
    for (const table of ['listing_images', 'listing_attributes']) {
      const spec = TABLE_SYNC[table];
      const omit = new Set(spec.omit || []);
      const cols = columnsOf(db, table).filter((c) => !omit.has(c));
      const sel = db.prepare(`SELECT ${cols.join(', ')} FROM ${table} WHERE ${spec.parent} = ?`);
      for (const listingId of changedListings) {
        const rows = sel.all(listingId);
        statements.push(`DELETE FROM ${table} WHERE ${spec.parent} = ${lit(listingId)};`);
        for (const row of rows) statements.push(insertRow(table, cols, row, null));
        changed[table] += rows.length;
      }
    }
  } finally {
    db.close();
  }

  const executed = executeStatements(statements, {
    dbName,
    chunkSize,
    deadlineAt,
    batchAttempts,
    batchTimeoutMs,
    retryDelayMs,
  });
  return { pushed: true, since: since || 'full', changed, statements: statements.length, batches: executed };
}

function executeStatements(statements, {
  dbName,
  chunkSize,
  deadlineAt,
  batchAttempts,
  batchTimeoutMs,
  retryDelayMs,
}) {
  if (!statements.length) return 0;
  const tmp = mkdtempSync(join(tmpdir(), 'd1-push-'));
  let batches = 0;
  // Each batch is independent (foreign_keys=OFF, idempotent upserts). Stop after
  // the first batch exhausts its small retry allowance: during a remote outage,
  // trying every remaining batch only amplifies the failure. Already-landed
  // batches remain safe, and the next delta run reconciles the remainder.
  const failed = [];
  try {
    for (let i = 0; i < statements.length; i += chunkSize) {
      if (Date.now() >= deadlineAt) throw timeBudgetError();
      const idx = batches;
      const chunk = statements.slice(i, i + chunkSize).join('\n');
      const file = join(tmp, `push-${idx}.sql`);
      writeFileSync(file, `PRAGMA foreign_keys = OFF;\n${chunk}\n`);
      try {
        wrangler(
          ['d1', 'execute', dbName, '--remote', `--file=${file}`],
          {
            attempts: batchAttempts,
            timeoutMs: batchTimeoutMs,
            deadlineAt,
            retryDelayMs,
          }
        );
      } catch (err) {
        if (err?.code === 'D1_SYNC_DEADLINE') throw err;
        failed.push(idx);
        console.error(`d1-push: batch ${idx} failed after bounded retries; remaining batches deferred`);
      }
      batches += 1;
      if (failed.length) break;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (failed.length) {
    throw new Error(`d1-push: ${failed.length}/${batches} attempted batches failed to land (indices ${failed.join(', ')}); remaining batches were deferred and the next run will reconcile.`);
  }
  return batches;
}
