import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const TOURS_DIR = join(REPO_ROOT, 'tours');
const VALIDATE = resolve(HERE, 'validate.mjs');

const VALID_KINDS = new Set(['river', 'ferry', 'sea', 'ocean']);
const VALID_OSM_TYPES = new Set(['node', 'way', 'relation']);

function loadIndex() {
  return JSON.parse(readFileSync(join(TOURS_DIR, 'index.json'), 'utf8'));
}

test('tours: catalog header has required metadata and non-empty tours[]', () => {
  const index = loadIndex();
  assert.equal(index.v, 1);
  assert.equal(index.attribution, '© OpenStreetMap contributors (ODbL)');
  assert.equal(index.license, 'ODbL-1.0');
  assert.equal(typeof index.generatedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(index.generatedAt)), 'generatedAt must be valid ISO date');
  assert.ok(Array.isArray(index.tours) && index.tours.length >= 17, 'tours[] must contain all 17 template tours');
});

test('tours: every catalog entry matches its payload (id, file, circleCount, bbox, sha256) with no stray files', () => {
  const index = loadIndex();
  const seenIds = new Set();
  const seenFiles = new Set();

  for (const entry of index.tours) {
    assert.match(entry.id, /^[a-z0-9][a-z0-9-]{0,63}$/);
    assert.ok(!seenIds.has(entry.id), `duplicate tour id: ${entry.id}`);
    seenIds.add(entry.id);

    assert.equal(entry.file, `${entry.id}.json`);
    assert.ok(!seenFiles.has(entry.file), `duplicate tour file: ${entry.file}`);
    seenFiles.add(entry.file);

    assert.equal(typeof entry.name?.de, 'string');
    assert.ok(entry.name.de.trim().length > 0);
    assert.equal(typeof entry.name?.en, 'string');
    assert.ok(entry.name.en.trim().length > 0);
    assert.equal(typeof entry.region, 'string');
    assert.ok(entry.region.trim().length > 0);
    assert.ok(VALID_KINDS.has(entry.kind), `invalid kind: ${entry.kind}`);
    assert.ok(Number.isFinite(entry.lengthKm) && entry.lengthKm > 0, `invalid lengthKm for ${entry.id}`);

    const filePath = join(TOURS_DIR, entry.file);
    const buf = readFileSync(filePath);
    const actualSha = createHash('sha256').update(buf).digest('hex');
    assert.equal(entry.sha256, actualSha, `sha256 mismatch for ${entry.id}`);
    if (entry.bytes !== undefined) {
      assert.equal(entry.bytes, buf.length, `bytes mismatch for ${entry.id}`);
    }

    const payload = JSON.parse(buf.toString('utf8'));
    assert.equal(payload.v, 1);
    assert.equal(payload.id, entry.id);
    assert.equal(payload.kind, entry.kind);
    assert.deepEqual(payload.name, entry.name);
    assert.equal(payload.attribution, '© OpenStreetMap contributors (ODbL)');
    assert.equal(payload.license, 'ODbL-1.0');

    assert.ok(Array.isArray(payload.circles), `${entry.id}: circles must be array`);
    assert.equal(payload.circles.length, entry.circleCount, `${entry.id}: circleCount mismatch`);
    assert.ok(
      entry.circleCount >= 1 && entry.circleCount <= 150,
      `${entry.id}: circleCount=${entry.circleCount} must be in [1, 150]`
    );

    // bbox [s, n, w, e] consistency against all waypoints and circles
    assert.ok(Array.isArray(entry.bbox) && entry.bbox.length === 4, `${entry.id}: bbox must have 4 numbers`);
    const [s, n, w, e] = entry.bbox;
    assert.ok(s >= -85 && n <= 85 && s <= n, `${entry.id}: invalid lat bounds [${s}, ${n}]`);
    assert.ok(w >= -180 && e <= 180 && w <= e, `${entry.id}: invalid lng bounds [${w}, ${e}]`);

    const allPts = [...payload.waypoints, ...payload.circles];
    const minLat = Math.min(...allPts.map((p) => p.lat));
    const maxLat = Math.max(...allPts.map((p) => p.lat));
    const minLng = Math.min(...allPts.map((p) => p.lng));
    const maxLng = Math.max(...allPts.map((p) => p.lng));
    assert.ok(Math.abs(s - minLat) <= 1e-5, `${entry.id}: bbox south mismatch`);
    assert.ok(Math.abs(n - maxLat) <= 1e-5, `${entry.id}: bbox north mismatch`);
    assert.ok(Math.abs(w - minLng) <= 1e-5, `${entry.id}: bbox west mismatch`);
    assert.ok(Math.abs(e - maxLng) <= 1e-5, `${entry.id}: bbox east mismatch`);
  }

  const diskJsonFiles = readdirSync(TOURS_DIR)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .sort();
  assert.deepEqual(diskJsonFiles, [...seenFiles].sort(), 'tours/ must not contain unindexed .json files');
});

test('tours: all waypoints and circles satisfy coordinate, radius, bbox, OSM provenance, and waypoint-circle rules', () => {
  const index = loadIndex();

  for (const entry of index.tours) {
    const payload = JSON.parse(readFileSync(join(TOURS_DIR, entry.file), 'utf8'));
    const [s, n, w, e] = entry.bbox;

    assert.ok(
      Array.isArray(payload.waypoints) && payload.waypoints.length >= 2,
      `${entry.id}: must have at least two waypoints`
    );

    for (const wp of payload.waypoints) {
      assert.equal(typeof wp.name, 'string');
      assert.ok(wp.name.trim().length > 0);
      assert.ok(Number.isFinite(wp.lat) && wp.lat >= -85 && wp.lat <= 85, `${entry.id}: wp.lat out of [-85,85]`);
      assert.ok(Number.isFinite(wp.lng) && wp.lng >= -180 && wp.lng <= 180, `${entry.id}: wp.lng out of [-180,180]`);
      assert.ok(
        wp.lat >= s && wp.lat <= n && wp.lng >= w && wp.lng <= e,
        `${entry.id}: waypoint "${wp.name}" (${wp.lat}, ${wp.lng}) outside bbox [${entry.bbox.join(', ')}]`
      );
      assert.match(wp.countryCode, /^[A-Z]{2}$/, `${entry.id}: waypoint "${wp.name}" missing valid countryCode`);
      assert.ok(VALID_OSM_TYPES.has(wp.osmType), `${entry.id}: invalid osmType "${wp.osmType}"`);
      assert.ok(Number.isInteger(wp.osmId) && wp.osmId > 0, `${entry.id}: invalid osmId "${wp.osmId}"`);
      assert.equal(typeof wp.displayName, 'string');
      assert.ok(wp.displayName.trim().length > 0, `${entry.id}: empty displayName`);

      // Each waypoint must have an additional circle with R=3000 m
      const hasWpCircle = payload.circles.some(
        (c) => c.lat === wp.lat && c.lng === wp.lng && c.radiusM === 3000
      );
      assert.ok(hasWpCircle, `${entry.id}: waypoint "${wp.name}" missing R=3000 m circle`);
    }

    for (const c of payload.circles) {
      assert.ok(Number.isFinite(c.lat) && c.lat >= -85 && c.lat <= 85, `${entry.id}: circle.lat out of [-85,85]`);
      assert.ok(Number.isFinite(c.lng) && c.lng >= -180 && c.lng <= 180, `${entry.id}: circle.lng out of [-180,180]`);
      assert.ok(
        Number.isFinite(c.radiusM) && c.radiusM >= 100 && c.radiusM <= 25000,
        `${entry.id}: circle.radiusM=${c.radiusM} out of [100, 25000]`
      );
    }
  }
});

function makeValidateFixture(tourIndexMutator, tourPayloadMutator) {
  const dir = mkdtempSync(join(tmpdir(), 'tu-tours-test-'));
  mkdirSync(join(dir, 'tunnels'), { recursive: true });
  mkdirSync(join(dir, 'festivals'), { recursive: true });
  mkdirSync(join(dir, 'tours'), { recursive: true });

  const tunRaw = JSON.stringify({ id: 'ZZ', tunnels: [[0, 100000, 100000, 100, 100]] });
  writeFileSync(join(dir, 'tunnels/zz.json'), tunRaw);
  writeFileSync(
    join(dir, 'tunnels/index.json'),
    JSON.stringify({
      v: 1,
      regions: [
        {
          id: 'ZZ',
          name: 'Test',
          file: 'zz.json',
          bytes: Buffer.byteLength(tunRaw),
          tunnelCount: 1,
          sha256: createHash('sha256').update(tunRaw).digest('hex'),
        },
      ],
    })
  );

  const festPayload = {
    id: 'testfest',
    name: 'Test Festival',
    shortName: 'TestFest',
    city: 'Hamburg',
    region: 'HH',
    center: [53.55, 9.99],
    bbox: [53.54, 53.56, 9.98, 10.0],
    typicalMonth: 'Juli',
    defaultQuietHours: { startHour: 2, endHour: 10 },
    updatedAt: '2026-12-15',
    zones: [
      {
        id: 'main',
        name: 'Main Stage',
        kind: 'stage',
        polygon: [
          [53.551, 9.989],
          [53.551, 9.991],
          [53.549, 9.991],
          [53.549, 9.989],
        ],
      },
    ],
  };
  const festRaw = JSON.stringify(festPayload);
  writeFileSync(join(dir, 'festivals/festival_testfest.json'), festRaw);
  writeFileSync(
    join(dir, 'festivals/index.json'),
    JSON.stringify({
      version: 1,
      generatedAt: '2026-12-15',
      festivals: [
        {
          id: 'testfest',
          file: 'festival_testfest.json',
          bytes: Buffer.byteLength(festRaw),
          sha256: createHash('sha256').update(festRaw).digest('hex'),
          url: 'https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/festivals/festival_testfest.json',
        },
      ],
    })
  );

  const payload = {
    v: 1,
    id: 'sample-tour',
    name: { de: 'Beispiel-Tour', en: 'Sample Tour' },
    kind: 'river',
    waypoints: [
      {
        name: 'Hamburg',
        lat: 53.55,
        lng: 9.99,
        countryCode: 'DE',
        osmType: 'relation',
        osmId: 62782,
        displayName: 'Hamburg, Germany',
      },
    ],
    circles: [{ lat: 53.55, lng: 9.99, radiusM: 3000 }],
    attribution: '© OpenStreetMap contributors (ODbL)',
    license: 'ODbL-1.0',
  };
  if (tourPayloadMutator) tourPayloadMutator(payload);
  const tourRaw = JSON.stringify(payload, null, 2);
  writeFileSync(join(dir, 'tours/sample-tour.json'), tourRaw);

  const index = {
    v: 1,
    attribution: '© OpenStreetMap contributors (ODbL)',
    license: 'ODbL-1.0',
    generatedAt: '2026-12-24T12:00:00Z',
    tours: [
      {
        id: 'sample-tour',
        name: { de: 'Beispiel-Tour', en: 'Sample Tour' },
        region: 'central-europe',
        kind: 'river',
        file: 'sample-tour.json',
        bytes: Buffer.byteLength(tourRaw),
        circleCount: payload.circles.length,
        lengthKm: 10,
        bbox: [53.55, 53.55, 9.99, 9.99],
        sha256: createHash('sha256').update(tourRaw).digest('hex'),
      },
    ],
  };
  if (tourIndexMutator) tourIndexMutator(index);
  writeFileSync(join(dir, 'tours/index.json'), JSON.stringify(index, null, 2));
  return dir;
}

test('tours: validate.mjs passes on valid fixture and rejects circleCount>150, bad sha256, bad radius, missing countryCode, waypoint outside bbox', () => {
  const validDir = makeValidateFixture();
  try {
    const out = execFileSync(process.execPath, [VALIDATE, '--root', validDir], { encoding: 'utf8' });
    assert.match(out, /1 tours/);
  } finally {
    rmSync(validDir, { recursive: true, force: true });
  }

  const invalidCases = [
    // > 150 circles
    makeValidateFixture(null, (p) => {
      p.circles = Array.from({ length: 151 }, () => ({ lat: 53.55, lng: 9.99, radiusM: 3000 }));
    }),
    // sha256 mismatch
    makeValidateFixture((idx) => {
      idx.tours[0].sha256 = '0'.repeat(64);
    }),
    // radiusM > 25000
    makeValidateFixture(null, (p) => {
      p.circles[0].radiusM = 30000;
    }),
    // lat > 85
    makeValidateFixture(
      (idx) => {
        idx.tours[0].bbox = [86, 86, 9.99, 9.99];
      },
      (p) => {
        p.waypoints[0].lat = 86;
        p.circles[0].lat = 86;
      }
    ),
    // missing countryCode
    makeValidateFixture(null, (p) => {
      delete p.waypoints[0].countryCode;
    }),
    // waypoint outside bbox
    makeValidateFixture((idx) => {
      idx.tours[0].bbox = [50.0, 51.0, 9.99, 9.99];
    }),
  ];

  for (const dir of invalidCases) {
    try {
      assert.throws(() => {
        execFileSync(process.execPath, [VALIDATE, '--root', dir], { stdio: 'pipe' });
      }, 'validate.mjs must reject invalid tours fixture');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
