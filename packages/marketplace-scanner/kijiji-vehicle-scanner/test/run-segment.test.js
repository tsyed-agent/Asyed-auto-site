import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const sourceRunner = new URL('../scripts/launchd/run-segment.sh', import.meta.url);

describe('run-segment D1 publication status', () => {
  let dir;
  let runner;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'run-segment-'));
    mkdirSync(join(dir, 'scripts', 'launchd'), { recursive: true });
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'data'), { recursive: true });
    runner = join(dir, 'scripts', 'launchd', 'run-segment.sh');
    copyFileSync(sourceRunner, runner);
    writeFileSync(join(dir, 'data', 'kijiji.sqlite'), '');
    writeFileSync(join(dir, 'data', 'd1-publish-watermark'), '2026-07-27T00:00:00.000Z\n');
    writeFileSync(
      join(dir, 'src', 'cli.js'),
      `const command = process.argv[2];
if (process.env.KVS_TEST_CALLS_FILE) {
  const { appendFileSync } = await import('node:fs');
  appendFileSync(process.env.KVS_TEST_CALLS_FILE, JSON.stringify(process.argv.slice(2)) + '\\n');
}
if (command === 'd1-push') {
  if (process.env.KVS_TEST_CHILD_PID_FILE) {
    const { spawn } = await import('node:child_process');
    const { writeFileSync } = await import('node:fs');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    writeFileSync(process.env.KVS_TEST_CHILD_PID_FILE, String(child.pid));
  }
  const delayMs = Number(process.env.KVS_TEST_PUSH_DELAY_MS || 0);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  process.exit(Number(process.env.KVS_TEST_PUSH_EXIT || 0));
}
process.exit(0);
`
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('returns a distinct failure when scanning succeeds but final publication fails', () => {
    const cursorPath = join(dir, 'data', 'd1-publish-watermark');
    const previousCursor = '2026-07-27T00:00:00.000Z';
    writeFileSync(cursorPath, `${previousCursor}\n`);
    const result = spawnSync('/bin/bash', [runner, 'am1', '--no-fuzz'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        KVS_TEST_PUSH_EXIT: '9',
      },
      timeout: 5_000,
    });

    assert.equal(result.status, 3, result.stderr || result.stdout);
    assert.match(result.stdout, /D1 publish failed/);
    assert.doesNotMatch(result.stdout, /d1-push FAILED[\s\S]*scan am1 done \(scan exit 0\)/);
    assert.equal(readFileSync(cursorPath, 'utf8').trim(), previousCursor);
  });

  it('terminates and reports a final publication that exceeds its deadline', () => {
    const startedAt = Date.now();
    const result = spawnSync('/bin/bash', [runner, 'am1', '--no-fuzz'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        D1_PUSH_TIMEOUT_SECONDS: '1',
        KVS_TEST_PUSH_DELAY_MS: '5000',
      },
      timeout: 3_000,
    });

    assert.equal(result.status, 3, result.stderr || result.stdout);
    assert.match(result.stdout, /D1 publish timed out after 1s/);
    assert.ok(Date.now() - startedAt < 2_500);
  });

  it('terminates publisher descendants when the outer deadline fires', () => {
    const childPidPath = join(dir, 'publisher-child.pid');
    const result = spawnSync('/bin/bash', [runner, 'am1', '--no-fuzz'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        D1_PUSH_TIMEOUT_SECONDS: '1',
        KVS_TEST_PUSH_DELAY_MS: '5000',
        KVS_TEST_CHILD_PID_FILE: childPidPath,
      },
      timeout: 3_000,
    });

    assert.equal(result.status, 3, result.stderr || result.stdout);
    const childPid = Number(readFileSync(childPidPath, 'utf8'));
    let alive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(childPid, 'SIGKILL');
    assert.equal(alive, false, `publisher descendant ${childPid} was orphaned`);
  });

  it('retries from the last successful publication watermark and advances it only on success', () => {
    const cursorPath = join(dir, 'data', 'd1-publish-watermark');
    const callsPath = join(dir, 'cli-calls.ndjson');
    const previousCursor = '2026-07-27T00:00:00.000Z';
    writeFileSync(cursorPath, `${previousCursor}\n`);

    const result = spawnSync('/bin/bash', [runner, 'am1', '--no-fuzz'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        KVS_TEST_CALLS_FILE: callsPath,
      },
      timeout: 5_000,
    });

    assert.equal(result.status, 0, result.stderr || result.stdout);
    const calls = readFileSync(callsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(calls[0], ['scan', '--segment', 'am1', '--checkpoint-minutes', '0']);
    assert.deepEqual(calls.at(-1), ['d1-push', '--since', previousCursor]);
    const advancedCursor = readFileSync(cursorPath, 'utf8').trim();
    assert.match(advancedCursor, /^\d{4}-\d{2}-\d{2}T/);
    assert.notEqual(advancedCursor, previousCursor);
  });

  it('fails closed instead of skipping a backlog when no publication watermark exists', () => {
    rmSync(join(dir, 'data', 'd1-publish-watermark'));
    const callsPath = join(dir, 'cli-calls.ndjson');
    const result = spawnSync('/bin/bash', [runner, 'am1', '--no-fuzz'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        KVS_TEST_CALLS_FILE: callsPath,
      },
      timeout: 5_000,
    });

    assert.equal(result.status, 3, result.stderr || result.stdout);
    assert.match(result.stdout, /publication watermark is missing/);
    const calls = readFileSync(callsPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(calls.some((args) => args[0] === 'd1-push'), false);
  });
});
