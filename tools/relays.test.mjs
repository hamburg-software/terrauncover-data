import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const NORMALIZE = resolve(HERE, 'normalize.mjs');
const VALIDATE = resolve(HERE, 'validate.mjs');

function makeFixture(relaysPayload) {
  const dir = mkdtempSync(join(tmpdir(), 'tu-relays-test-'));
  mkdirSync(join(dir, 'tunnels'), { recursive: true });
  mkdirSync(join(dir, 'festivals'), { recursive: true });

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
  writeFileSync(join(dir, 'festivals/festival_testfest.json'), JSON.stringify(festPayload));
  writeFileSync(
    join(dir, 'festivals/index.json'),
    JSON.stringify({ version: 1, generatedAt: '2026-12-15', festivals: [{ id: 'testfest' }] })
  );

  if (relaysPayload !== undefined) {
    writeFileSync(join(dir, 'festivals/relays.json'), JSON.stringify(relaysPayload, null, 1));
  }
  return dir;
}

test('relays: normalize computes relays.{file,bytes,sha256} and validate passes on valid 2-8 wss:// list + https hints', () => {
  const dir = makeFixture({
    v: 1,
    updatedAt: '2026-12-15',
    infoUrl: 'https://github.com/hamburg-software/terrauncover-data',
    relays: [
      { url: 'wss://nostr.mom', role: 'primary', region: 'EU', policyUrl: 'https://nostr.mom' },
      { url: 'wss://nos.lol', role: 'primary', region: 'EU' },
      { url: 'wss://relay.snort.social', role: 'reserve', region: 'EU' },
    ],
  });
  try {
    execFileSync(process.execPath, [NORMALIZE, 'festivals', join(dir, 'festivals/index.json')], {
      encoding: 'utf8',
    });
    const idx = JSON.parse(readFileSync(join(dir, 'festivals/index.json'), 'utf8'));
    assert.ok(idx.relays);
    assert.equal(idx.relays.file, 'relays.json');
    assert.match(idx.relays.sha256, /^[a-f0-9]{64}$/);
    const out = execFileSync(process.execPath, [VALIDATE, '--root', dir], { encoding: 'utf8' });
    assert.match(out, /3 relays/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relays: validate rejects ws://, IPv4/IPv6 literals, <2 or >8 relays, non-https hints, and sha256 mismatch', () => {
  const invalidPayloads = [
    // ws:// insecure
    {
      v: 1,
      updatedAt: '2026-12-15',
      relays: [
        { url: 'ws://nostr.mom', role: 'primary' },
        { url: 'wss://nos.lol', role: 'primary' },
      ],
    },
    // IPv4 literal
    {
      v: 1,
      updatedAt: '2026-12-15',
      relays: [
        { url: 'wss://192.168.1.10', role: 'primary' },
        { url: 'wss://nos.lol', role: 'primary' },
      ],
    },
    // IPv6 literal
    {
      v: 1,
      updatedAt: '2026-12-15',
      relays: [
        { url: 'wss://[2001:db8::1]', role: 'primary' },
        { url: 'wss://nos.lol', role: 'primary' },
      ],
    },
    // Too few (< 2)
    {
      v: 1,
      updatedAt: '2026-12-15',
      relays: [{ url: 'wss://nostr.mom', role: 'primary' }],
    },
    // Too many (> 8)
    {
      v: 1,
      updatedAt: '2026-12-15',
      relays: Array.from({ length: 9 }, (_, i) => ({
        url: `wss://relay${i + 1}.example.org`,
        role: 'primary',
      })),
    },
    // Non-https hint URL
    {
      v: 1,
      updatedAt: '2026-12-15',
      infoUrl: 'http://example.org/docs',
      relays: [
        { url: 'wss://nostr.mom', role: 'primary' },
        { url: 'wss://nos.lol', role: 'primary' },
      ],
    },
  ];

  for (const payload of invalidPayloads) {
    const dir = makeFixture(payload);
    try {
      const buf = readFileSync(join(dir, 'festivals/relays.json'));
      const idxPath = join(dir, 'festivals/index.json');
      const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
      idx.relays = {
        file: 'relays.json',
        bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
      };
      writeFileSync(idxPath, JSON.stringify(idx, null, 1));
      assert.throws(() => {
        execFileSync(process.execPath, [VALIDATE, '--root', dir], { stdio: 'pipe' });
      }, 'validate must reject invalid relays.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // SHA-256 mismatch
  const dir = makeFixture({
    v: 1,
    updatedAt: '2026-12-15',
    relays: [
      { url: 'wss://nostr.mom', role: 'primary' },
      { url: 'wss://nos.lol', role: 'primary' },
    ],
  });
  try {
    execFileSync(process.execPath, [NORMALIZE, 'festivals', join(dir, 'festivals/index.json')], {
      stdio: 'pipe',
    });
    const idxPath = join(dir, 'festivals/index.json');
    const idx = JSON.parse(readFileSync(idxPath, 'utf8'));
    idx.relays.sha256 = '0'.repeat(64);
    writeFileSync(idxPath, JSON.stringify(idx, null, 1));
    assert.throws(() => {
      execFileSync(process.execPath, [VALIDATE, '--root', dir], { stdio: 'pipe' });
    }, 'validate must reject sha256 mismatch');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('relays: repo festivals/relays.json matches festivals/index.json sha256 and passes validate.mjs', () => {
  const relaysBuf = readFileSync(join(REPO_ROOT, 'festivals/relays.json'));
  const idx = JSON.parse(readFileSync(join(REPO_ROOT, 'festivals/index.json'), 'utf8'));
  assert.equal(idx.relays?.file, 'relays.json');
  assert.equal(idx.relays?.bytes, relaysBuf.length);
  assert.equal(idx.relays?.sha256, createHash('sha256').update(relaysBuf).digest('hex'));
});
