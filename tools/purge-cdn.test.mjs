import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ALWAYS_PURGE_PATHS,
  buildPurgeTargets,
  buildPurgeUrl,
  JSDELIVR_PURGE_BASE,
  normalizePurgePath,
  purgeOneUrl,
  purgePaths,
} from './purge-cdn.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = resolve(HERE, 'purge-cdn.mjs');

test('purge-cdn: normalizePurgePath allows festivals/tunnels/rail/regions and rejects drafts/traversal/other', () => {
  assert.equal(normalizePurgePath('festivals/index.json'), 'festivals/index.json');
  assert.equal(normalizePurgePath('./tunnels/it.json'), 'tunnels/it.json');
  assert.equal(normalizePurgePath('/rail/us-ca.json'), 'rail/us-ca.json');
  assert.equal(normalizePurgePath('regions/index.json'), 'regions/index.json');
  assert.equal(normalizePurgePath('./regions/de.json'), 'regions/de.json');
  assert.equal(normalizePurgePath('festivals\\_drafts\\foo.json'), null);
  assert.equal(normalizePurgePath('festivals/_drafts/festival_x.json'), null);
  assert.equal(normalizePurgePath('festivals/../README.md'), null);
  assert.equal(normalizePurgePath('README.md'), null);
  assert.equal(normalizePurgePath('.github/workflows/validate.yml'), null);
  assert.equal(normalizePurgePath('tools/validate.mjs'), null);
});

test('purge-cdn: buildPurgeTargets always includes festival index+geo, deduplicates and sorts extras', () => {
  const targets = buildPurgeTargets([
    'README.md',
    'festivals/_drafts/festival_secret.json',
    'tunnels/es.json',
    'festivals/festival_coachella.json',
    'festivals/index.json',
    'rail/jp-kan.json',
    'tunnels/es.json',
  ]);
  assert.deepEqual(targets, [
    ...ALWAYS_PURGE_PATHS,
    'festivals/festival_coachella.json',
    'rail/jp-kan.json',
    'tunnels/es.json',
  ]);
  assert.equal(
    buildPurgeUrl('festivals/geo.json'),
    `${JSDELIVR_PURGE_BASE}/festivals/geo.json`
  );
});

test('purge-cdn: dry-run makes zero network calls (API and CLI)', async () => {
  let called = 0;
  const res = await purgePaths(['festivals/festival_wacken.json', 'tunnels/de.json'], {
    dryRun: true,
    fetchImpl: async () => {
      called++;
      throw new Error('fetch must not be called during dry-run');
    },
  });
  assert.equal(called, 0);
  assert.equal(res.failCount, 0);
  assert.equal(res.okCount, 4);
  assert.deepEqual(res.targets, [
    'festivals/index.json',
    'festivals/geo.json',
    'festivals/festival_wacken.json',
    'tunnels/de.json',
  ]);

  const tmp = mkdtempSync(join(tmpdir(), 'purge-cdn-test-'));
  try {
    const listFile = join(tmp, 'changed.txt');
    writeFileSync(
      listFile,
      ['README.md', 'festivals/festival_wacken.json', 'festivals/_drafts/draft.json', 'rail/index.json'].join('\n')
    );
    const stdout = execFileSync(process.execPath, [SCRIPT, '--dry-run', '--paths-file', listFile], {
      encoding: 'utf8',
    });
    assert.match(stdout, /\[dry-run\] GET https:\/\/purge\.jsdelivr\.net\/gh\/hamburg-software\/terrauncover-data@main\/festivals\/index\.json/);
    assert.match(stdout, /\[dry-run\] GET https:\/\/purge\.jsdelivr\.net\/gh\/hamburg-software\/terrauncover-data@main\/festivals\/geo\.json/);
    assert.match(stdout, /\[dry-run\] GET https:\/\/purge\.jsdelivr\.net\/gh\/hamburg-software\/terrauncover-data@main\/festivals\/festival_wacken\.json/);
    assert.match(stdout, /\[dry-run\] GET https:\/\/purge\.jsdelivr\.net\/gh\/hamburg-software\/terrauncover-data@main\/rail\/index\.json/);
    assert.doesNotMatch(stdout, /_drafts/);
    assert.doesNotMatch(stdout, /README\.md/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('purge-cdn: retries transient 5xx/network errors and fails cleanly after exhausting retries', async () => {
  let attempts = 0;
  const sleeps = [];
  const okAfterRetry = await purgeOneUrl(buildPurgeUrl('festivals/index.json'), {
    retries: 3,
    retryDelayMs: 10,
    sleepFn: async (ms) => {
      sleeps.push(ms);
    },
    fetchImpl: async () => {
      attempts++;
      if (attempts === 1) throw new Error('ECONNRESET');
      if (attempts === 2) return { ok: false, status: 503 };
      return { ok: true, status: 200 };
    },
  });
  assert.equal(okAfterRetry.ok, true);
  assert.equal(okAfterRetry.status, 200);
  assert.equal(okAfterRetry.attempts, 3);
  assert.deepEqual(sleeps, [10, 20]);

  const persistentFail = await purgeOneUrl(buildPurgeUrl('festivals/geo.json'), {
    retries: 2,
    retryDelayMs: 5,
    sleepFn: async () => {},
    fetchImpl: async () => ({ ok: false, status: 502 }),
  });
  assert.equal(persistentFail.ok, false);
  assert.equal(persistentFail.status, 502);
  assert.equal(persistentFail.attempts, 2);
});
