import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nowIso } from './util.js';

/**
 * Atomic JSON cache for listings, task checkpoints, and circuit state.
 */
export class CacheStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      version: 1,
      updatedAt: null,
      listings: {}, // id -> listing record
      seenIds: {}, // id -> firstSeenAt
      tasks: {}, // taskKey -> state
      circuits: {}, // source -> { state, openUntil, failures, successes }
      runs: [],
    };
  }

  load() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    if (!existsSync(this.filePath)) {
      this.save();
      return this;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
      this.data = { ...this.data, ...parsed };
      this.data.listings ||= {};
      this.data.seenIds ||= {};
      this.data.tasks ||= {};
      this.data.circuits ||= {};
      this.data.runs ||= [];
    } catch (err) {
      // Corrupt cache → quarantine and start fresh
      const bak = `${this.filePath}.corrupt.${Date.now()}`;
      try {
        renameSync(this.filePath, bak);
      } catch {}
      console.error(`[cache] corrupt cache quarantined to ${bak}: ${err.message}`);
      this.save();
    }
    return this;
  }

  save() {
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.data.updatedAt = nowIso();
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.filePath);
  }

  getListing(id) {
    return this.data.listings[id];
  }

  upsertListing(listing, { isNew }) {
    const id = listing.id;
    const prev = this.data.listings[id];
    const firstSeenAt = this.data.seenIds[id] || nowIso();
    this.data.seenIds[id] = firstSeenAt;
    this.data.listings[id] = {
      ...prev,
      ...listing,
      firstSeenAt,
      lastSeenAt: nowIso(),
      isNew: isNew || !prev,
    };
    return { isNew: !prev, record: this.data.listings[id] };
  }

  markTask(taskKey, state, extra = {}) {
    this.data.tasks[taskKey] = {
      ...(this.data.tasks[taskKey] || {}),
      ...extra,
      state,
      updatedAt: nowIso(),
    };
  }

  getTask(taskKey) {
    return this.data.tasks[taskKey];
  }

  beginRun(meta = {}) {
    const run = {
      id: meta.id || `run_${Date.now()}`,
      startedAt: nowIso(),
      ...meta,
      stats: {},
      finishedAt: null,
    };
    // ensure id from meta wins after spread
    if (meta.id) run.id = meta.id;
    this.data.runs.push(run);
    // keep last 30 runs
    if (this.data.runs.length > 30) this.data.runs = this.data.runs.slice(-30);
    return run;
  }

  finishRun(runId, stats, status) {
    const run = this.data.runs.find((r) => r.id === runId);
    if (run) {
      run.finishedAt = nowIso();
      run.stats = stats;
      run.status = status;
    }
  }
}

export function defaultCachePath(root) {
  return join(root, 'data', 'cache.json');
}
