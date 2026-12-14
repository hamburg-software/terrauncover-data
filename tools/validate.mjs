// Validates the catalogs and every payload they reference. Zero dependencies.
// Usage: node tools/validate.mjs [--root <dir>]    (exit code 1 on any problem)
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const rootIdx = process.argv.indexOf('--root');
const root =
  rootIdx >= 0 && process.argv[rootIdx + 1]
    ? resolve(process.argv[rootIdx + 1])
    : resolve(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const fail = (m) => errors.push(m);
const abs = (p) => resolve(root, p);

// Tolerated drift between a regenerated payload and its catalog entry: bytes are exact,
// sha256 is exact; tunnelCount only has to be plausible.
const MAX_PAYLOAD_BYTES = 35 * 1024 * 1024; // matches the client-side download guard
const MAX_RAIL_PAYLOAD_BYTES = 8 * 1024 * 1024; // hard 8 MiB raw cap for rail regions
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const FESTIVAL_URL_PREFIX = 'https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/festivals/';

function isValidBbox(bbox) {
  if (!Array.isArray(bbox) || bbox.length !== 4) return false;
  if (bbox.some((n) => typeof n !== 'number' || !Number.isFinite(n))) return false;
  const [west, south, east, north] = bbox;
  return west >= -180 && east <= 180 && west <= east && south >= -90 && north <= 90 && south <= north;
}

/** Validates a Google Encoded Polyline (1e5) and returns point count, or -1 if invalid. */
function validateEncodedPolyline(encoded) {
  if (typeof encoded !== 'string' || encoded.length === 0) return -1;
  const len = encoded.length;
  let idx = 0;
  let lat = 0;
  let lng = 0;
  let points = 0;
  while (idx < len) {
    let shift = 0;
    let result = 0;
    let b;
    do {
      if (idx >= len) return -1;
      const code = encoded.charCodeAt(idx++);
      if (code < 63 || code > 126) return -1;
      b = code - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (shift > 35) return -1;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >>> 1) : result >>> 1;

    shift = 0;
    result = 0;
    do {
      if (idx >= len) return -1;
      const code = encoded.charCodeAt(idx++);
      if (code < 63 || code > 126) return -1;
      b = code - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
      if (shift > 35) return -1;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >>> 1) : result >>> 1;

    if (lat < -9_000_000 || lat > 9_000_000 || lng < -18_000_000 || lng > 18_000_000) return -1;
    points++;
  }
  return points;
}

function checkRailPayload(rel, meta) {
  const p = abs(rel);
  if (!existsSync(p)) return fail(`${rel}: missing payload`);
  const buf = readFileSync(p);
  if (buf.length > MAX_RAIL_PAYLOAD_BYTES) {
    fail(`${rel}: ${buf.length} bytes exceeds rail payload guard ${MAX_RAIL_PAYLOAD_BYTES}`);
  }
  if (typeof meta.bytes !== 'number' || meta.bytes !== buf.length) {
    fail(`${rel}: catalog bytes=${meta.bytes} but file is ${buf.length}`);
  }
  if (typeof meta.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(meta.sha256)) {
    fail(`${rel}: missing or invalid sha256 in catalog`);
  } else {
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== meta.sha256) {
      fail(`${rel}: sha256 mismatch (catalog ${meta.sha256.slice(0, 12)}…, file ${sha.slice(0, 12)}…)`);
    }
  }
  if (typeof meta.gzipBytes !== 'number' || !Number.isInteger(meta.gzipBytes) || meta.gzipBytes <= 0) {
    fail(`${rel}: invalid gzipBytes=${meta.gzipBytes}`);
  } else {
    const actualGzip = gzipSync(buf).length;
    const tol = Math.max(256, Math.ceil(actualGzip * 0.25));
    if (meta.gzipBytes > buf.length + 128 || Math.abs(meta.gzipBytes - actualGzip) > tol) {
      fail(`${rel}: implausible gzipBytes=${meta.gzipBytes} (expected ~${actualGzip})`);
    }
  }
  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return fail(`${rel}: invalid JSON (${e.message})`);
  }
  if (!data || typeof data !== 'object') return fail(`${rel}: payload is not an object`);
  if (data.v !== 1) fail(`${rel}: payload v must be 1, got ${data.v}`);
  if (data.id !== meta.id) fail(`${rel}: payload id "${data.id}" != catalog id "${meta.id}"`);
  if (typeof data.attribution !== 'string' || data.attribution.trim().length === 0) {
    fail(`${rel}: payload missing attribution`);
  }
  if (!isValidBbox(data.bbox)) {
    fail(`${rel}: payload has invalid bbox`);
  } else if (isValidBbox(meta.bbox) && data.bbox.some((n, i) => Math.abs(n - meta.bbox[i]) > 2e-4)) {
    fail(`${rel}: payload bbox does not match catalog bbox`);
  }
  if (!Array.isArray(data.tracks) || data.tracks.length === 0) {
    fail(`${rel}: payload tracks[] missing or empty`);
  } else {
    if (typeof meta.trackCount !== 'number' || meta.trackCount !== data.tracks.length) {
      fail(`${rel}: catalog trackCount=${meta.trackCount} but payload has ${data.tracks.length}`);
    }
    let badTracks = 0;
    for (let i = 0; i < data.tracks.length; i++) {
      const tr = data.tracks[i];
      if (
        !Array.isArray(tr) ||
        tr.length !== 2 ||
        !Number.isInteger(tr[0]) ||
        tr[0] < 0 ||
        tr[0] > 31 ||
        (tr[0] & 0x07) > 4 ||
        validateEncodedPolyline(tr[1]) < 2
      ) {
        badTracks++;
        if (badTracks === 1) fail(`${rel}: invalid track entry at index ${i}`);
      }
    }
    if (badTracks > 1) fail(`${rel}: ${badTracks} invalid track entries total`);
  }
  if (!Array.isArray(data.stations)) {
    fail(`${rel}: payload stations[] missing`);
  } else {
    if (typeof meta.stationCount !== 'number' || meta.stationCount !== data.stations.length) {
      fail(`${rel}: catalog stationCount=${meta.stationCount} but payload has ${data.stations.length}`);
    }
    let badStations = 0;
    for (let i = 0; i < data.stations.length; i++) {
      const st = data.stations[i];
      if (
        !Array.isArray(st) ||
        st.length !== 3 ||
        (st[0] !== 0 && st[0] !== 1) ||
        !Number.isInteger(st[1]) ||
        st[1] < -9_000_000 ||
        st[1] > 9_000_000 ||
        !Number.isInteger(st[2]) ||
        st[2] < -18_000_000 ||
        st[2] > 18_000_000
      ) {
        badStations++;
        if (badStations === 1) fail(`${rel}: invalid station entry at index ${i}`);
      }
    }
    if (badStations > 1) fail(`${rel}: ${badStations} invalid station entries total`);
  }
  return data;
}

function loadCatalog(rel, maxBytes) {
  const p = abs(rel);
  if (!existsSync(p)) return fail(`${rel}: missing`), null;
  const size = statSync(p).size;
  if (size > maxBytes) fail(`${rel}: ${size} bytes exceeds catalog guard ${maxBytes}`);
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch (e) {
    return fail(`${rel}: invalid JSON (${e.message})`), null;
  }
}

function checkPayload(rel, meta, label) {
  const p = abs(rel);
  if (!existsSync(p)) return fail(`${rel}: missing payload`);
  const buf = readFileSync(p);
  if (buf.length > MAX_PAYLOAD_BYTES) fail(`${rel}: ${buf.length} bytes exceeds payload guard`);
  if (typeof meta.bytes === 'number' && meta.bytes !== buf.length)
    fail(`${rel}: catalog bytes=${meta.bytes} but file is ${buf.length}`);
  if (meta.sha256) {
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== meta.sha256) fail(`${rel}: sha256 mismatch (catalog ${meta.sha256.slice(0, 12)}…, file ${sha.slice(0, 12)}…)`);
  }
  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    return fail(`${rel}: invalid JSON (${e.message})`);
  }
  if (label === 'tunnel') {
    if (typeof data !== 'object' || !Array.isArray(data.tunnels)) return fail(`${rel}: no tunnels[]`);
    if (typeof meta.tunnelCount === 'number' && meta.tunnelCount !== data.tunnels.length)
      fail(`${rel}: catalog tunnelCount=${meta.tunnelCount} but payload has ${data.tunnels.length}`);
    if (data.id !== meta.id) fail(`${rel}: payload id "${data.id}" != catalog id "${meta.id}"`);
  } else if (typeof data !== 'object' || !data.id) {
    fail(`${rel}: payload has no id`);
  }
  return data;
}

// ---- tunnels ----
const tunRel = 'tunnels/index.json';
const tun = loadCatalog(tunRel, MAX_CATALOG_BYTES);
if (tun) {
  if (tun.v !== 1) fail(`${tunRel}: v must be 1, got ${tun.v}`);
  if (!Array.isArray(tun.regions) || tun.regions.length === 0) fail(`${tunRel}: regions[] empty`);
  const ids = new Set();
  const files = new Set();
  for (const r of tun.regions ?? []) {
    // Land (DE, AT, ...) oder Bundesland nach ISO 3166-2 (DE-BW, DE-SH, ...)
    if (!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(r.id ?? '')) fail(`${tunRel}: bad region id ${r.id}`);
    if (ids.has(r.id)) fail(`${tunRel}: duplicate region ${r.id}`);
    ids.add(r.id);
    if (!/^[a-z]{2}(-[a-z0-9]{1,3})?\.json$/.test(r.file ?? '')) {
      fail(`${tunRel}: region ${r.id} has unsafe file "${r.file}"`);
      continue;
    }
    if (files.has(r.file)) fail(`${tunRel}: duplicate file ${r.file}`);
    files.add(r.file);
    if (r.file !== `${r.id.toLowerCase()}.json`) fail(`${tunRel}: ${r.id} -> ${r.file} name mismatch`);
    if (r.bbox && (!Array.isArray(r.bbox) || r.bbox.length !== 4 || r.bbox.some((n) => typeof n !== 'number')))
      fail(`${tunRel}: ${r.id} has invalid bbox`);
    checkPayload(`tunnels/${r.file}`, r, 'tunnel');
  }
  // bundled-in-app countries must not be published as downloadable
  for (const code of ['DE', 'AT', 'CH', 'FR', 'BE', 'NL', 'LU', 'DK', 'PL', 'CZ'])
    if (ids.has(code)) fail(`${tunRel}: ${code} is bundled with the app and must not be downloadable`);
}

// ---- festivals ----
const festRel = 'festivals/index.json';
const fest = loadCatalog(festRel, MAX_CATALOG_BYTES);
if (fest) {
  if (fest.version !== 1) fail(`${festRel}: version must be 1`);
  if (!Array.isArray(fest.festivals) || fest.festivals.length === 0) fail(`${festRel}: festivals[] empty`);
  const ids = new Set();
  for (const f of fest.festivals ?? []) {
    if (!/^[a-z0-9_-]{1,64}$/i.test(f.id ?? '')) {
      fail(`${festRel}: unsafe festival id "${f.id}"`);
      continue;
    }
    if (ids.has(f.id)) fail(`${festRel}: duplicate festival ${f.id}`);
    ids.add(f.id);
    const expected = `festival_${f.id}.json`;
    if (f.file !== expected) fail(`${festRel}: ${f.id} file must be ${expected}`);
    // Clients (up to the 4.7.x line) consume an absolute url; it must point at this repo's
    // @main branch so a tag bump or host move never strands installed apps.
    if (typeof f.url !== 'string' || !f.url.startsWith(FESTIVAL_URL_PREFIX))
      fail(`${festRel}: ${f.id} url must start with ${FESTIVAL_URL_PREFIX}`);
    else if (!f.url.endsWith(`/festivals/${expected}`))
      fail(`${festRel}: ${f.id} url does not match its file name`);
    checkPayload(`festivals/${f.file}`, f, 'festival');
  }
}

// ---- rail (optional until rail/index.json exists) ----
const railRel = 'rail/index.json';
let rail = null;
if (existsSync(abs(railRel))) {
  rail = loadCatalog(railRel, MAX_CATALOG_BYTES);
  if (rail) {
    if (rail.v !== 1) fail(`${railRel}: v must be 1, got ${rail.v}`);
    if (typeof rail.attribution !== 'string' || !rail.attribution.includes('OpenStreetMap') || !rail.attribution.includes('ODbL')) {
      fail(`${railRel}: missing ODbL OpenStreetMap attribution`);
    }
    if (rail.license !== 'ODbL-1.0') fail(`${railRel}: license must be "ODbL-1.0", got ${rail.license}`);
    if (!Array.isArray(rail.bundled) || !rail.bundled.includes('DE')) {
      fail(`${railRel}: bundled[] must include "DE"`);
    }
    if (!Array.isArray(rail.regions) || rail.regions.length === 0) fail(`${railRel}: regions[] empty`);
    const ids = new Set();
    const files = new Set();
    for (const r of rail.regions ?? []) {
      if (!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(r.id ?? '')) {
        fail(`${railRel}: bad region id ${r.id}`);
        continue;
      }
      if (r.id === 'DE' || r.id.startsWith('DE-')) {
        fail(`${railRel}: ${r.id} is bundled with the app and must not be downloadable`);
      }
      if (ids.has(r.id)) fail(`${railRel}: duplicate region ${r.id}`);
      ids.add(r.id);
      if (typeof r.name !== 'string' || r.name.trim().length === 0) {
        fail(`${railRel}: region ${r.id} missing name`);
      }
      if (!/^[a-z]{2}(-[a-z0-9]{1,3})?\.json$/.test(r.file ?? '')) {
        fail(`${railRel}: region ${r.id} has unsafe file "${r.file}"`);
        continue;
      }
      if (files.has(r.file)) fail(`${railRel}: duplicate file ${r.file}`);
      files.add(r.file);
      if (r.file !== `${r.id.toLowerCase()}.json`) fail(`${railRel}: ${r.id} -> ${r.file} name mismatch`);
      if (!isValidBbox(r.bbox)) fail(`${railRel}: ${r.id} has invalid bbox`);
      checkRailPayload(`rail/${r.file}`, r);
    }
  }
}

if (errors.length) {
  console.error(`✗ ${errors.length} problem(s):`);
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
const railSuffix = rail ? `, ${rail.regions?.length ?? 0} rail regions` : '';
console.log(`✓ catalogs valid: ${tun?.regions.length ?? 0} tunnel regions, ${fest?.festivals.length ?? 0} festivals${railSuffix}`);
