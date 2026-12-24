// Validates the catalogs and every payload they reference. Zero dependencies.
// Usage: node tools/validate.mjs [--root <dir>]    (exit code 1 on any problem)
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, join } from 'node:path';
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
const MAX_FESTIVAL_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_RELAYS_BYTES = 64 * 1024;
const RELAY_MIN_COUNT = 2;
const RELAY_MAX_COUNT = 8;
const RELAY_HINT_URL_KEYS = ['infoUrl', 'docsUrl', 'noticeUrl', 'operatorUrl', 'policyUrl', 'homepage'];
const FESTIVAL_URL_PREFIX = 'https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/festivals/';
const VALID_FESTIVAL_QUALITIES = new Set(['gold', 'silver', 'bronze']);
const VALID_FESTIVAL_ZONE_KINDS = new Set([
  'stage',
  'infield',
  'campground',
  'market',
  'food',
  'sanitary',
  'entrance',
]);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const IANA_TZ_RE = /^[A-Za-z_][A-Za-z0-9_+-]{0,30}(?:\/[A-Za-z0-9_+-]{1,40}){0,3}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function isValidIsoCalendarDate(raw) {
  if (typeof raw !== 'string') return false;
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isValidIanaTimezone(tz) {
  if (typeof tz !== 'string' || !IANA_TZ_RE.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isIpLiteralHost(hostname) {
  const host = String(hostname ?? '').toLowerCase();
  if (host.startsWith('[') || host.includes(':')) return true; // IPv6 literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true; // IPv4 literal
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true; // integer/hex IP
  return false;
}

function isSafeHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 500) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && Boolean(u.hostname) && !u.username && !u.password && !isIpLiteralHost(u.hostname);
  } catch {
    return false;
  }
}

function normalizeWssRelayUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'wss:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    return null;
  }
  if (isIpLiteralHost(host)) return null;
  const port = parsed.port ? `:${parsed.port}` : '';
  const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `wss://${host}${port}${path}`;
}

function validateFestivalV2Fields(obj, ctx) {
  if (obj.country !== undefined) {
    if (typeof obj.country !== 'string' || !/^[A-Z]{2}$/.test(obj.country)) {
      fail(`${ctx}: invalid country "${obj.country}" (expected ISO 3166-1 alpha-2 uppercase)`);
    }
  }
  if (obj.quality !== undefined) {
    if (typeof obj.quality !== 'string' || !VALID_FESTIVAL_QUALITIES.has(obj.quality)) {
      fail(`${ctx}: invalid quality "${obj.quality}" (expected gold|silver|bronze)`);
    }
  }
  if (obj.attribution !== undefined) {
    if (
      typeof obj.attribution !== 'string' ||
      obj.attribution.trim().length === 0 ||
      obj.attribution.length > 300 ||
      CONTROL_CHARS_RE.test(obj.attribution)
    ) {
      fail(`${ctx}: invalid attribution (non-empty string <= 300 chars without control chars)`);
    }
  }
  if (obj.sources !== undefined) {
    if (!Array.isArray(obj.sources) || obj.sources.length > 6) {
      fail(`${ctx}: sources must be an array with at most 6 entries`);
    } else {
      for (let i = 0; i < obj.sources.length; i++) {
        const s = obj.sources[i];
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          fail(`${ctx}: sources[${i}] must be an object`);
          continue;
        }
        if (typeof s.name !== 'string' || s.name.trim().length === 0 || s.name.length > 120) {
          fail(`${ctx}: sources[${i}].name invalid`);
        }
        if (typeof s.license !== 'string' || s.license.trim().length === 0 || s.license.length > 80) {
          fail(`${ctx}: sources[${i}].license invalid`);
        }
        if (!isSafeHttpsUrl(s.url)) {
          fail(`${ctx}: sources[${i}].url must be a valid https:// URL without credentials`);
        }
      }
    }
  }
  if (obj.timezone !== undefined) {
    if (!isValidIanaTimezone(obj.timezone)) {
      fail(`${ctx}: invalid IANA timezone "${obj.timezone}"`);
    }
  }
  if (obj.edition !== undefined) {
    if (!obj.edition || typeof obj.edition !== 'object' || Array.isArray(obj.edition)) {
      fail(`${ctx}: edition must be an object { start, end }`);
    } else if (
      !isValidIsoCalendarDate(obj.edition.start) ||
      !isValidIsoCalendarDate(obj.edition.end) ||
      obj.edition.start > obj.edition.end
    ) {
      fail(`${ctx}: edition must have valid ISO dates start <= end`);
    }
  }
}

function validateFestivalLayoutStructure(data, ctx) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail(`${ctx}: layout payload must be an object`);
    return;
  }
  if (typeof data.id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(data.id)) {
    fail(`${ctx}: invalid layout id "${data.id}"`);
  }
  if (typeof data.name !== 'string' || data.name.trim().length === 0 || data.name.length > 160) {
    fail(`${ctx}: invalid layout name`);
  }
  if (
    !Array.isArray(data.center) ||
    data.center.length !== 2 ||
    typeof data.center[0] !== 'number' ||
    typeof data.center[1] !== 'number' ||
    !Number.isFinite(data.center[0]) ||
    !Number.isFinite(data.center[1]) ||
    Math.abs(data.center[0]) > 90 ||
    Math.abs(data.center[1]) > 180
  ) {
    fail(`${ctx}: invalid center`);
  }
  if (
    !Array.isArray(data.bbox) ||
    data.bbox.length !== 4 ||
    data.bbox.some((n) => typeof n !== 'number' || !Number.isFinite(n)) ||
    Math.abs(data.bbox[0]) > 90 ||
    Math.abs(data.bbox[1]) > 90 ||
    Math.abs(data.bbox[2]) > 180 ||
    Math.abs(data.bbox[3]) > 180 ||
    data.bbox[0] > data.bbox[1]
  ) {
    fail(`${ctx}: invalid bbox`);
  }
  if (
    !data.defaultQuietHours ||
    typeof data.defaultQuietHours !== 'object' ||
    !Number.isInteger(data.defaultQuietHours.startHour) ||
    !Number.isInteger(data.defaultQuietHours.endHour) ||
    data.defaultQuietHours.startHour < 0 ||
    data.defaultQuietHours.startHour > 23 ||
    data.defaultQuietHours.endHour < 0 ||
    data.defaultQuietHours.endHour > 23
  ) {
    fail(`${ctx}: invalid defaultQuietHours`);
  }
  if (!Array.isArray(data.zones) || data.zones.length === 0 || data.zones.length > 64) {
    fail(`${ctx}: zones must be a non-empty array (<= 64)`);
  } else {
    for (let i = 0; i < data.zones.length; i++) {
      const z = data.zones[i];
      if (
        !z ||
        typeof z !== 'object' ||
        typeof z.id !== 'string' ||
        !z.id.trim() ||
        typeof z.name !== 'string' ||
        !z.name.trim() ||
        !VALID_FESTIVAL_ZONE_KINDS.has(z.kind) ||
        (z.color !== undefined && (typeof z.color !== 'string' || !HEX_COLOR_RE.test(z.color))) ||
        !Array.isArray(z.polygon) ||
        z.polygon.length < 3 ||
        z.polygon.length > 256 ||
        z.polygon.some(
          (pt) =>
            !Array.isArray(pt) ||
            pt.length !== 2 ||
            typeof pt[0] !== 'number' ||
            typeof pt[1] !== 'number' ||
            !Number.isFinite(pt[0]) ||
            !Number.isFinite(pt[1]) ||
            Math.abs(pt[0]) > 90 ||
            Math.abs(pt[1]) > 180
        )
      ) {
        fail(`${ctx}: invalid zone at index ${i}`);
        break;
      }
    }
  }
  validateFestivalV2Fields(data, ctx);
}

function collectJsonFiles(dirAbs, relPrefix) {
  const out = [];
  for (const entry of readdirSync(dirAbs, { withFileTypes: true })) {
    const childAbs = join(dirAbs, entry.name);
    const childRel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...collectJsonFiles(childAbs, childRel));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push({ abs: childAbs, rel: childRel, name: entry.name });
    }
  }
  return out;
}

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
  // Since app 4.9.2 nothing is bundled any more: every country (incl. DE, AT, CH, FR, BE, NL, LU, DK, PL, CZ) is a download.
}

const REQUIRED_GEO_LANGS = ['de', 'en', 'es', 'fr', 'pt', 'it'];
const GEO_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function validateGeoNames(names, ctx) {
  if (!names || typeof names !== 'object' || Array.isArray(names)) {
    fail(`${ctx}: names must be an object with ${REQUIRED_GEO_LANGS.join(', ')}`);
    return;
  }
  for (const lang of REQUIRED_GEO_LANGS) {
    const v = names[lang];
    if (typeof v !== 'string' || v.trim().length === 0 || v.length > 120 || CONTROL_CHARS_RE.test(v)) {
      fail(`${ctx}: missing or invalid names.${lang}`);
    }
  }
}

function validateFestivalGeo(fest) {
  const geoRel = 'festivals/geo.json';
  const geoAbs = abs(geoRel);
  const geoExists = existsSync(geoAbs);
  if (!geoExists && fest?.geo === undefined) return null;

  if (geoExists && (fest?.geo === undefined || fest?.geo === null)) {
    fail(`festivals/index.json: ${geoRel} exists but catalog is missing "geo" metadata`);
  }
  if (!geoExists) {
    fail(`festivals/index.json: catalog references geo file but ${geoRel} is missing`);
    return null;
  }

  const buf = readFileSync(geoAbs);
  if (buf.length > MAX_CATALOG_BYTES) {
    fail(`${geoRel}: ${buf.length} bytes exceeds catalog guard ${MAX_CATALOG_BYTES}`);
  }

  if (fest?.geo !== undefined) {
    if (!fest.geo || typeof fest.geo !== 'object' || Array.isArray(fest.geo)) {
      fail('festivals/index.json: geo must be an object { file, bytes, sha256 }');
    } else {
      if (fest.geo.file !== 'geo.json') {
        fail(`festivals/index.json: geo.file must be "geo.json", got "${fest.geo.file}"`);
      }
      if (typeof fest.geo.bytes !== 'number' || fest.geo.bytes !== buf.length) {
        fail(`festivals/index.json: geo.bytes=${fest.geo.bytes} but ${geoRel} is ${buf.length}`);
      }
      if (typeof fest.geo.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fest.geo.sha256)) {
        fail('festivals/index.json: geo.sha256 missing or invalid');
      } else {
        const actualSha = createHash('sha256').update(buf).digest('hex');
        if (actualSha !== fest.geo.sha256) {
          fail(`${geoRel}: sha256 mismatch (catalog ${fest.geo.sha256.slice(0, 12)}…, file ${actualSha.slice(0, 12)}…)`);
        }
      }
    }
  }

  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    fail(`${geoRel}: invalid JSON (${e.message})`);
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail(`${geoRel}: root must be an object`);
    return null;
  }
  if (data.version !== 1) {
    fail(`${geoRel}: version must be 1, got ${data.version}`);
  }

  const continentIds = new Set();
  if (!Array.isArray(data.continents) || data.continents.length === 0) {
    fail(`${geoRel}: continents[] missing or empty`);
  } else {
    for (let i = 0; i < data.continents.length; i++) {
      const c = data.continents[i];
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        fail(`${geoRel}: continents[${i}] must be an object`);
        continue;
      }
      if (typeof c.id !== 'string' || !GEO_ID_RE.test(c.id)) {
        fail(`${geoRel}: continents[${i}] invalid id "${c.id}"`);
        continue;
      }
      if (continentIds.has(c.id)) {
        fail(`${geoRel}: duplicate continent id "${c.id}"`);
      }
      continentIds.add(c.id);
      validateGeoNames(c.names, `${geoRel}: continent "${c.id}"`);
    }
  }

  const regionIds = new Set();
  if (!Array.isArray(data.regions) || data.regions.length === 0) {
    fail(`${geoRel}: regions[] missing or empty`);
  } else {
    for (let i = 0; i < data.regions.length; i++) {
      const r = data.regions[i];
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        fail(`${geoRel}: regions[${i}] must be an object`);
        continue;
      }
      if (typeof r.id !== 'string' || !GEO_ID_RE.test(r.id)) {
        fail(`${geoRel}: regions[${i}] invalid id "${r.id}"`);
        continue;
      }
      if (regionIds.has(r.id)) {
        fail(`${geoRel}: duplicate region id "${r.id}"`);
      }
      regionIds.add(r.id);
      if (typeof r.continent !== 'string' || !continentIds.has(r.continent)) {
        fail(`${geoRel}: region "${r.id}" references unknown continent "${r.continent}"`);
      }
      validateGeoNames(r.names, `${geoRel}: region "${r.id}"`);
    }
  }

  const countryCodes = new Set();
  if (!data.countries || typeof data.countries !== 'object' || Array.isArray(data.countries)) {
    fail(`${geoRel}: countries must be an object`);
  } else {
    const entries = Object.entries(data.countries);
    if (entries.length === 0) fail(`${geoRel}: countries object is empty`);
    for (const [iso, entry] of entries) {
      if (!/^[A-Z]{2}$/.test(iso)) {
        fail(`${geoRel}: invalid country ISO-2 key "${iso}"`);
        continue;
      }
      if (countryCodes.has(iso)) {
        fail(`${geoRel}: duplicate country "${iso}"`);
      }
      countryCodes.add(iso);
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(`${geoRel}: country "${iso}" must be an object`);
        continue;
      }
      if (typeof entry.region !== 'string' || !regionIds.has(entry.region)) {
        fail(`${geoRel}: country "${iso}" references unknown region "${entry.region}"`);
      }
      if (entry.names !== undefined) {
        validateGeoNames(entry.names, `${geoRel}: country "${iso}"`);
      }
    }
  }

  return { continentIds, regionIds, countryCodes };
}

function validateFestivalRelays(fest) {
  const relaysRel = 'festivals/relays.json';
  const relaysAbs = abs(relaysRel);
  const relaysExists = existsSync(relaysAbs);
  if (!relaysExists && fest?.relays === undefined) return null;

  if (relaysExists && (fest?.relays === undefined || fest?.relays === null)) {
    fail(`festivals/index.json: ${relaysRel} exists but catalog is missing "relays" metadata`);
  }
  if (!relaysExists) {
    fail(`festivals/index.json: catalog references relays file but ${relaysRel} is missing`);
    return null;
  }

  const buf = readFileSync(relaysAbs);
  if (buf.length > MAX_RELAYS_BYTES) {
    fail(`${relaysRel}: ${buf.length} bytes exceeds relays guard ${MAX_RELAYS_BYTES}`);
  }

  if (fest?.relays !== undefined) {
    if (!fest.relays || typeof fest.relays !== 'object' || Array.isArray(fest.relays)) {
      fail('festivals/index.json: relays must be an object { file, bytes, sha256 }');
    } else {
      if (fest.relays.file !== 'relays.json') {
        fail(`festivals/index.json: relays.file must be "relays.json", got "${fest.relays.file}"`);
      }
      if (typeof fest.relays.bytes !== 'number' || fest.relays.bytes !== buf.length) {
        fail(`festivals/index.json: relays.bytes=${fest.relays.bytes} but ${relaysRel} is ${buf.length}`);
      }
      if (typeof fest.relays.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(fest.relays.sha256)) {
        fail('festivals/index.json: relays.sha256 missing or invalid');
      } else {
        const actualSha = createHash('sha256').update(buf).digest('hex');
        if (actualSha !== fest.relays.sha256) {
          fail(`${relaysRel}: sha256 mismatch (catalog ${fest.relays.sha256.slice(0, 12)}…, file ${actualSha.slice(0, 12)}…)`);
        }
      }
      if (fest.relays.url !== undefined && fest.relays.url !== `${FESTIVAL_URL_PREFIX}relays.json`) {
        fail(`festivals/index.json: relays.url must be "${FESTIVAL_URL_PREFIX}relays.json" when present`);
      }
    }
  }

  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    fail(`${relaysRel}: invalid JSON (${e.message})`);
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    fail(`${relaysRel}: root must be an object`);
    return null;
  }
  if (data.v !== 1) {
    fail(`${relaysRel}: v must be 1, got ${data.v}`);
  }
  if (!isValidIsoCalendarDate(data.updatedAt)) {
    fail(`${relaysRel}: invalid updatedAt "${data.updatedAt}" (expected YYYY-MM-DD)`);
  }
  for (const key of RELAY_HINT_URL_KEYS) {
    if (data[key] !== undefined && !isSafeHttpsUrl(data[key])) {
      fail(`${relaysRel}: ${key} must be a valid https:// URL without credentials or IP literal`);
    }
  }
  if (data.notice !== undefined) {
    if (typeof data.notice !== 'string' || !data.notice.trim() || data.notice.length > 300 || CONTROL_CHARS_RE.test(data.notice)) {
      fail(`${relaysRel}: notice must be a non-empty string <= 300 chars without control chars`);
    }
  }

  if (!Array.isArray(data.relays) || data.relays.length < RELAY_MIN_COUNT || data.relays.length > RELAY_MAX_COUNT) {
    fail(`${relaysRel}: relays[] must contain between ${RELAY_MIN_COUNT} and ${RELAY_MAX_COUNT} entries`);
    return null;
  }

  const seenUrls = new Set();
  let primaryCount = 0;
  for (let i = 0; i < data.relays.length; i++) {
    const r = data.relays[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      fail(`${relaysRel}: relays[${i}] must be an object`);
      continue;
    }
    const normUrl = normalizeWssRelayUrl(r.url);
    if (!normUrl) {
      fail(`${relaysRel}: relays[${i}].url "${r.url}" must be a valid wss:// domain URL (no IP literals, no credentials, no query/fragment)`);
    } else if (seenUrls.has(normUrl)) {
      fail(`${relaysRel}: duplicate relay url "${normUrl}"`);
    } else {
      seenUrls.add(normUrl);
    }
    if (r.role !== 'primary' && r.role !== 'reserve') {
      fail(`${relaysRel}: relays[${i}].role must be "primary" or "reserve"`);
    } else if (r.role === 'primary') {
      primaryCount++;
    }
    if (r.region !== undefined && (typeof r.region !== 'string' || !/^[A-Z]{2,8}$/.test(r.region))) {
      fail(`${relaysRel}: relays[${i}].region "${r.region}" must be 2–8 uppercase ASCII letters`);
    }
    for (const key of RELAY_HINT_URL_KEYS) {
      if (r[key] !== undefined && !isSafeHttpsUrl(r[key])) {
        fail(`${relaysRel}: relays[${i}].${key} must be a valid https:// URL without credentials or IP literal`);
      }
    }
    if (r.note !== undefined) {
      if (typeof r.note !== 'string' || !r.note.trim() || r.note.length > 200 || CONTROL_CHARS_RE.test(r.note)) {
        fail(`${relaysRel}: relays[${i}].note must be a non-empty string <= 200 chars without control chars`);
      }
    }
  }
  if (primaryCount === 0) {
    fail(`${relaysRel}: relays[] must contain at least one primary relay`);
  }

  return { count: data.relays.length, primaryCount };
}

// ---- festivals ----
const festRel = 'festivals/index.json';
const fest = loadCatalog(festRel, MAX_CATALOG_BYTES);
const geoSummary = validateFestivalGeo(fest);
const relaysSummary = validateFestivalRelays(fest);
const indexedFestivalIds = new Set();
if (fest) {
  if (fest.version !== 1) fail(`${festRel}: version must be 1`);
  if (!Array.isArray(fest.festivals) || fest.festivals.length === 0) fail(`${festRel}: festivals[] empty`);
  for (const f of fest.festivals ?? []) {
    if (!/^[a-z0-9_-]{1,64}$/i.test(f.id ?? '')) {
      fail(`${festRel}: unsafe festival id "${f.id}"`);
      continue;
    }
    if (indexedFestivalIds.has(f.id)) fail(`${festRel}: duplicate festival ${f.id}`);
    indexedFestivalIds.add(f.id);
    const expected = `festival_${f.id}.json`;
    if (typeof f.file === 'string' && f.file.includes('_drafts')) {
      fail(`${festRel}: ${f.id} references _drafts in file`);
    }
    if (f.file !== expected) fail(`${festRel}: ${f.id} file must be ${expected}`);
    // Clients (up to the 4.7.x line) consume an absolute url; it must point at this repo's
    // @main branch so a tag bump or host move never strands installed apps.
    if (typeof f.url === 'string' && f.url.includes('_drafts')) {
      fail(`${festRel}: ${f.id} references _drafts in url`);
    }
    if (typeof f.url !== 'string' || !f.url.startsWith(FESTIVAL_URL_PREFIX))
      fail(`${festRel}: ${f.id} url must start with ${FESTIVAL_URL_PREFIX}`);
    else if (!f.url.endsWith(`/festivals/${expected}`))
      fail(`${festRel}: ${f.id} url does not match its file name`);

    validateFestivalV2Fields(f, `${festRel}[${f.id}]`);
    if (geoSummary && typeof f.country === 'string' && /^[A-Z]{2}$/.test(f.country) && !geoSummary.countryCodes.has(f.country)) {
      fail(`${festRel}[${f.id}]: country "${f.country}" is not defined in festivals/geo.json`);
    }
    const payload = checkPayload(`festivals/${f.file}`, f, 'festival');
    if (payload) {
      validateFestivalLayoutStructure(payload, `festivals/${f.file}`);
      if (payload.id !== f.id) fail(`festivals/${f.file}: payload id "${payload.id}" != catalog id "${f.id}"`);
      if (geoSummary && typeof payload.country === 'string' && /^[A-Z]{2}$/.test(payload.country) && !geoSummary.countryCodes.has(payload.country)) {
        fail(`festivals/${f.file}: country "${payload.country}" is not defined in festivals/geo.json`);
      }
      if (f.country !== undefined && payload.country !== undefined && f.country !== payload.country) {
        fail(`festivals/${f.file}: country "${payload.country}" != catalog country "${f.country}"`);
      }
      if (f.quality !== undefined && payload.quality !== undefined && f.quality !== payload.quality) {
        fail(`festivals/${f.file}: quality "${payload.quality}" != catalog quality "${f.quality}"`);
      }
      if (f.timezone !== undefined && payload.timezone !== undefined && f.timezone !== payload.timezone) {
        fail(`festivals/${f.file}: timezone "${payload.timezone}" != catalog timezone "${f.timezone}"`);
      }
    }
  }
}

// ---- festival drafts (validated as layouts, never indexed, excluded from catalog size) ----
const draftsDirAbs = abs('festivals/_drafts');
let draftCount = 0;
if (existsSync(draftsDirAbs) && statSync(draftsDirAbs).isDirectory()) {
  const draftFiles = collectJsonFiles(draftsDirAbs, 'festivals/_drafts');
  for (const df of draftFiles) {
    draftCount++;
    const buf = readFileSync(df.abs);
    if (buf.length > MAX_FESTIVAL_PAYLOAD_BYTES) {
      fail(`${df.rel}: ${buf.length} bytes exceeds festival payload guard ${MAX_FESTIVAL_PAYLOAD_BYTES}`);
      continue;
    }
    let data;
    try {
      data = JSON.parse(buf.toString('utf8'));
    } catch (e) {
      fail(`${df.rel}: invalid JSON (${e.message})`);
      continue;
    }
    validateFestivalLayoutStructure(data, df.rel);
    if (geoSummary && typeof data?.country === 'string' && /^[A-Z]{2}$/.test(data.country) && !geoSummary.countryCodes.has(data.country)) {
      fail(`${df.rel}: country "${data.country}" is not defined in festivals/geo.json`);
    }
    if (typeof data?.id === 'string' && indexedFestivalIds.has(data.id)) {
      fail(`${df.rel}: draft festival "${data.id}" must not appear in festivals/index.json`);
    }
    const fnameMatch = /^festival_([a-z0-9_-]{1,64})\.json$/i.exec(df.name);
    if (fnameMatch && indexedFestivalIds.has(fnameMatch[1])) {
      fail(`${df.rel}: draft filename matches indexed festival "${fnameMatch[1]}"`);
    }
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
    // bundled[] is kept for old app versions (4.9.x); since 4.9.2 it is empty and DE is a normal download.
    if (rail.bundled !== undefined) {
      if (!Array.isArray(rail.bundled)) {
        fail(`${railRel}: bundled must be an array when present`);
      } else {
        for (const b of rail.bundled) {
          if (typeof b !== 'string' || !/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(b)) {
            fail(`${railRel}: bad bundled region id ${String(b)}`);
          }
        }
      }
    }
    if (!Array.isArray(rail.regions) || rail.regions.length === 0) fail(`${railRel}: regions[] empty`);
    const ids = new Set();
    const files = new Set();
    for (const r of rail.regions ?? []) {
      if (!/^[A-Z]{2}(-[A-Z0-9]{1,3})?$/.test(r.id ?? '')) {
        fail(`${railRel}: bad region id ${r.id}`);
        continue;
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

// ---- regions (worldwide Admin-1 / Admin-2 boundary packs) ----
const MAX_REGION_PAYLOAD_BYTES = 3_500_000;
const regionsRel = 'regions/index.json';
let regionsCat = null;
if (existsSync(abs(regionsRel))) {
  regionsCat = loadCatalog(regionsRel, MAX_CATALOG_BYTES);
  if (regionsCat) {
    if (regionsCat.v !== 1) fail(`${regionsRel}: v must be 1, got ${regionsCat.v}`);
    if (typeof regionsCat.attribution !== 'string' || !regionsCat.attribution.includes('geoBoundaries')) {
      fail(`${regionsRel}: missing geoBoundaries attribution`);
    }
    if (!Array.isArray(regionsCat.countries) || regionsCat.countries.length === 0) {
      fail(`${regionsRel}: countries[] empty`);
    }
    const iso2Seen = new Set();
    const fileSeen = new Set();
    for (const c of regionsCat.countries ?? []) {
      if (typeof c.iso2 !== 'string' || !/^[A-Z]{2}$/.test(c.iso2)) {
        fail(`${regionsRel}: invalid iso2 "${c.iso2}"`);
        continue;
      }
      if (iso2Seen.has(c.iso2)) fail(`${regionsRel}: duplicate iso2 ${c.iso2}`);
      iso2Seen.add(c.iso2);
      const expectedFile = `${c.iso2.toLowerCase()}.json`;
      if (c.file !== expectedFile) {
        fail(`${regionsRel}: ${c.iso2} file "${c.file}" must be "${expectedFile}"`);
        continue;
      }
      if (fileSeen.has(c.file)) fail(`${regionsRel}: duplicate file ${c.file}`);
      fileSeen.add(c.file);
      if (typeof c.name !== 'string' || c.name.trim().length === 0) {
        fail(`${regionsRel}: ${c.iso2} missing name`);
      }
      const rel = `regions/${c.file}`;
      const p = abs(rel);
      if (!existsSync(p)) {
        fail(`${rel}: missing payload`);
        continue;
      }
      const buf = readFileSync(p);
      if (buf.length > MAX_REGION_PAYLOAD_BYTES) {
        fail(`${rel}: ${buf.length} bytes exceeds region payload guard ${MAX_REGION_PAYLOAD_BYTES}`);
      }
      if (typeof c.bytes !== 'number' || c.bytes !== buf.length) {
        fail(`${rel}: catalog bytes=${c.bytes} but file is ${buf.length}`);
      }
      if (typeof c.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(c.sha256)) {
        fail(`${rel}: missing or invalid sha256 in catalog`);
      } else {
        const sha = createHash('sha256').update(buf).digest('hex');
        if (sha !== c.sha256) {
          fail(`${rel}: sha256 mismatch (catalog ${c.sha256.slice(0, 12)}…, file ${sha.slice(0, 12)}…)`);
        }
      }
      let data;
      try {
        data = JSON.parse(buf.toString('utf8'));
      } catch (e) {
        fail(`${rel}: invalid JSON (${e.message})`);
        continue;
      }
      if (!data || typeof data !== 'object' || data.v !== 1 || data.iso2 !== c.iso2) {
        fail(`${rel}: invalid pack header (expected v=1, iso2=${c.iso2})`);
        continue;
      }
      if (!Array.isArray(data.units) || data.units.length === 0) {
        fail(`${rel}: units[] missing or empty`);
        continue;
      }
      let adm1 = 0;
      let adm2 = 0;
      let badUnit = false;
      for (let i = 0; i < data.units.length; i++) {
        const u = data.units[i];
        const b = u?.border;
        const bbox = b?.bbox;
        if (
          !u ||
          typeof u.id !== 'string' ||
          !u.id ||
          typeof u.label !== 'string' ||
          !u.label ||
          (u.kind !== 'adm1' && u.kind !== 'adm2') ||
          typeof u.areaKm2 !== 'number' ||
          u.areaKm2 <= 0 ||
          !b ||
          typeof b.scale !== 'number' ||
          b.scale <= 0 ||
          !Array.isArray(bbox) ||
          bbox.length !== 4 ||
          bbox.some((n) => typeof n !== 'number' || !Number.isFinite(n)) ||
          bbox[0] < -90 ||
          bbox[1] > 90 ||
          bbox[0] > bbox[1] ||
          bbox[2] < -180 ||
          bbox[3] > 180 ||
          bbox[2] > bbox[3] ||
          !Array.isArray(b.parts) ||
          b.parts.length === 0 ||
          b.parts.some(
            (part) =>
              !part ||
              !Array.isArray(part.rings) ||
              part.rings.length === 0 ||
              part.rings.some((ring) => !Array.isArray(ring) || ring.length < 6 || ring.length % 2 !== 0)
          )
        ) {
          badUnit = true;
          fail(`${rel}: invalid unit/border at index ${i}`);
          break;
        }
        if (u.kind === 'adm1') adm1++;
        else adm2++;
      }
      if (!badUnit) {
        if (c.adm1Count !== adm1) fail(`${rel}: catalog adm1Count=${c.adm1Count} != payload ${adm1}`);
        if (c.adm2Count !== adm2) fail(`${rel}: catalog adm2Count=${c.adm2Count} != payload ${adm2}`);
      }
    }
  }
}

// ---- tours (optional until tours/index.json exists) ----
const MAX_TOUR_PAYLOAD_BYTES = 512 * 1024;
const MAX_TOUR_CIRCLES = 150;
const VALID_TOUR_KINDS = new Set(['river', 'ferry', 'sea', 'ocean']);
const VALID_OSM_TYPES = new Set(['node', 'way', 'relation']);
const toursRel = 'tours/index.json';
let toursCat = null;
if (existsSync(abs(toursRel))) {
  toursCat = loadCatalog(toursRel, MAX_CATALOG_BYTES);
  if (toursCat) {
    if (toursCat.v !== 1) fail(`${toursRel}: v must be 1, got ${toursCat.v}`);
    if (
      typeof toursCat.attribution !== 'string' ||
      !toursCat.attribution.includes('OpenStreetMap') ||
      !toursCat.attribution.includes('ODbL')
    ) {
      fail(`${toursRel}: missing ODbL OpenStreetMap attribution`);
    }
    if (toursCat.license !== 'ODbL-1.0') {
      fail(`${toursRel}: license must be "ODbL-1.0", got ${toursCat.license}`);
    }
    if (typeof toursCat.generatedAt !== 'string' || Number.isNaN(Date.parse(toursCat.generatedAt))) {
      fail(`${toursRel}: invalid generatedAt "${toursCat.generatedAt}"`);
    }
    if (!Array.isArray(toursCat.tours) || toursCat.tours.length === 0) {
      fail(`${toursRel}: tours[] empty`);
    }
    const tourIds = new Set();
    const tourFiles = new Set();
    for (const t of toursCat.tours ?? []) {
      if (!t || typeof t !== 'object' || Array.isArray(t)) {
        fail(`${toursRel}: invalid tour entry`);
        continue;
      }
      if (typeof t.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(t.id)) {
        fail(`${toursRel}: invalid tour id "${t.id}"`);
        continue;
      }
      if (tourIds.has(t.id)) fail(`${toursRel}: duplicate tour id "${t.id}"`);
      tourIds.add(t.id);

      const expectedFile = `${t.id}.json`;
      if (t.file !== expectedFile) {
        fail(`${toursRel}: ${t.id} file "${t.file}" must be "${expectedFile}"`);
        continue;
      }
      if (tourFiles.has(t.file)) fail(`${toursRel}: duplicate tour file "${t.file}"`);
      tourFiles.add(t.file);

      if (
        !t.name ||
        typeof t.name !== 'object' ||
        typeof t.name.de !== 'string' ||
        !t.name.de.trim() ||
        typeof t.name.en !== 'string' ||
        !t.name.en.trim()
      ) {
        fail(`${toursRel}: ${t.id} missing localized name {de, en}`);
      }
      if (typeof t.region !== 'string' || !t.region.trim()) {
        fail(`${toursRel}: ${t.id} missing region`);
      }
      if (!VALID_TOUR_KINDS.has(t.kind)) {
        fail(`${toursRel}: ${t.id} invalid kind "${t.kind}"`);
      }
      if (!Number.isInteger(t.circleCount) || t.circleCount < 1 || t.circleCount > MAX_TOUR_CIRCLES) {
        fail(`${toursRel}: ${t.id} circleCount=${t.circleCount} must be integer in [1, ${MAX_TOUR_CIRCLES}]`);
      }
      if (typeof t.lengthKm !== 'number' || !Number.isFinite(t.lengthKm) || t.lengthKm <= 0) {
        fail(`${toursRel}: ${t.id} invalid lengthKm=${t.lengthKm}`);
      }
      const bboxOk =
        Array.isArray(t.bbox) &&
        t.bbox.length === 4 &&
        t.bbox.every((n) => typeof n === 'number' && Number.isFinite(n)) &&
        t.bbox[0] >= -85 &&
        t.bbox[1] <= 85 &&
        t.bbox[0] <= t.bbox[1] &&
        t.bbox[2] >= -180 &&
        t.bbox[3] <= 180 &&
        t.bbox[2] <= t.bbox[3];
      if (!bboxOk) {
        fail(`${toursRel}: ${t.id} has invalid bbox [s,n,w,e]`);
      }

      const rel = `tours/${t.file}`;
      const p = abs(rel);
      if (!existsSync(p)) {
        fail(`${rel}: missing payload`);
        continue;
      }
      const buf = readFileSync(p);
      if (buf.length > MAX_TOUR_PAYLOAD_BYTES) {
        fail(`${rel}: ${buf.length} bytes exceeds tour payload guard ${MAX_TOUR_PAYLOAD_BYTES}`);
      }
      if (t.bytes !== undefined && (typeof t.bytes !== 'number' || t.bytes !== buf.length)) {
        fail(`${rel}: catalog bytes=${t.bytes} but file is ${buf.length}`);
      }
      if (typeof t.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(t.sha256)) {
        fail(`${rel}: missing or invalid sha256 in catalog`);
      } else {
        const sha = createHash('sha256').update(buf).digest('hex');
        if (sha !== t.sha256) {
          fail(`${rel}: sha256 mismatch (catalog ${t.sha256.slice(0, 12)}…, file ${sha.slice(0, 12)}…)`);
        }
      }

      let data;
      try {
        data = JSON.parse(buf.toString('utf8'));
      } catch (e) {
        fail(`${rel}: invalid JSON (${e.message})`);
        continue;
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        fail(`${rel}: payload is not an object`);
        continue;
      }
      if (data.v !== 1) fail(`${rel}: v must be 1, got ${data.v}`);
      if (data.id !== t.id) fail(`${rel}: payload id "${data.id}" != catalog id "${t.id}"`);
      if (data.kind !== t.kind) fail(`${rel}: payload kind "${data.kind}" != catalog kind "${t.kind}"`);
      if (data.name?.de !== t.name?.de || data.name?.en !== t.name?.en) {
        fail(`${rel}: payload name != catalog name`);
      }
      if (
        typeof data.attribution !== 'string' ||
        !data.attribution.includes('OpenStreetMap') ||
        !data.attribution.includes('ODbL')
      ) {
        fail(`${rel}: missing ODbL OpenStreetMap attribution`);
      }
      if (data.license !== 'ODbL-1.0') {
        fail(`${rel}: license must be "ODbL-1.0", got ${data.license}`);
      }

      let minLat = Infinity;
      let maxLat = -Infinity;
      let minLng = Infinity;
      let maxLng = -Infinity;

      if (!Array.isArray(data.waypoints) || data.waypoints.length === 0) {
        fail(`${rel}: waypoints[] must contain at least one waypoint`);
      } else {
        for (let i = 0; i < data.waypoints.length; i++) {
          const wp = data.waypoints[i];
          if (
            !wp ||
            typeof wp !== 'object' ||
            typeof wp.name !== 'string' ||
            !wp.name.trim() ||
            typeof wp.lat !== 'number' ||
            !Number.isFinite(wp.lat) ||
            wp.lat < -85 ||
            wp.lat > 85 ||
            typeof wp.lng !== 'number' ||
            !Number.isFinite(wp.lng) ||
            wp.lng < -180 ||
            wp.lng > 180 ||
            typeof wp.countryCode !== 'string' ||
            !/^[A-Z]{2}$/.test(wp.countryCode) ||
            !VALID_OSM_TYPES.has(wp.osmType) ||
            !Number.isInteger(wp.osmId) ||
            wp.osmId <= 0 ||
            typeof wp.displayName !== 'string' ||
            !wp.displayName.trim()
          ) {
            fail(`${rel}: invalid waypoint at index ${i}`);
            break;
          }
          if (bboxOk && (wp.lat < t.bbox[0] || wp.lat > t.bbox[1] || wp.lng < t.bbox[2] || wp.lng > t.bbox[3])) {
            fail(`${rel}: waypoint "${wp.name}" (${wp.lat}, ${wp.lng}) lies outside catalog bbox`);
          }
          if (wp.lat < minLat) minLat = wp.lat;
          if (wp.lat > maxLat) maxLat = wp.lat;
          if (wp.lng < minLng) minLng = wp.lng;
          if (wp.lng > maxLng) maxLng = wp.lng;
        }
      }

      if (!Array.isArray(data.circles) || data.circles.length === 0) {
        fail(`${rel}: circles[] missing or empty`);
      } else {
        if (data.circles.length > MAX_TOUR_CIRCLES) {
          fail(`${rel}: circles.length=${data.circles.length} exceeds ${MAX_TOUR_CIRCLES}`);
        }
        if (data.circles.length !== t.circleCount) {
          fail(`${rel}: catalog circleCount=${t.circleCount} but payload has ${data.circles.length}`);
        }
        for (let i = 0; i < data.circles.length; i++) {
          const c = data.circles[i];
          if (
            !c ||
            typeof c !== 'object' ||
            typeof c.lat !== 'number' ||
            !Number.isFinite(c.lat) ||
            c.lat < -85 ||
            c.lat > 85 ||
            typeof c.lng !== 'number' ||
            !Number.isFinite(c.lng) ||
            c.lng < -180 ||
            c.lng > 180 ||
            typeof c.radiusM !== 'number' ||
            !Number.isFinite(c.radiusM) ||
            c.radiusM < 100 ||
            c.radiusM > 25000
          ) {
            fail(`${rel}: invalid circle at index ${i}`);
            break;
          }
          if (bboxOk && (c.lat < t.bbox[0] || c.lat > t.bbox[1] || c.lng < t.bbox[2] || c.lng > t.bbox[3])) {
            fail(`${rel}: circle[${i}] (${c.lat}, ${c.lng}) lies outside catalog bbox`);
            break;
          }
          if (c.lat < minLat) minLat = c.lat;
          if (c.lat > maxLat) maxLat = c.lat;
          if (c.lng < minLng) minLng = c.lng;
          if (c.lng > maxLng) maxLng = c.lng;
        }
      }

      if (bboxOk && Number.isFinite(minLat)) {
        const expectedBbox = [minLat, maxLat, minLng, maxLng];
        if (expectedBbox.some((n, i) => Math.abs(n - t.bbox[i]) > 1e-4)) {
          fail(`${rel}: catalog bbox [${t.bbox.join(', ')}] does not match payload bounds [${expectedBbox.join(', ')}]`);
        }
      }
    }
  }
}

if (errors.length) {
  console.error(`✗ ${errors.length} problem(s):`);
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
const railSuffix = rail ? `, ${rail.regions?.length ?? 0} rail regions` : '';
const regionsSuffix = regionsCat ? `, ${regionsCat.countries?.length ?? 0} admin-region countries` : '';
const toursSuffix = toursCat ? `, ${toursCat.tours?.length ?? 0} tours` : '';
const draftSuffix = draftCount > 0 ? `, ${draftCount} festival draft(s)` : '';
const geoSuffix = geoSummary ? `, ${geoSummary.countryCodes.size} geo countries` : '';
const relaysSuffix = relaysSummary ? `, ${relaysSummary.count} relays` : '';
console.log(`✓ catalogs valid: ${tun?.regions.length ?? 0} tunnel regions, ${fest?.festivals.length ?? 0} festivals${geoSuffix}${relaysSuffix}${draftSuffix}${railSuffix}${regionsSuffix}${toursSuffix}`);
