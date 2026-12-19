// Normalizes freshly built payloads into the published catalog format.
//
//   node tools/normalize.mjs tunnels   <catalog.json>          (payloads sit next to the catalog)
//   node tools/normalize.mjs rail      <catalog.json>          (payloads sit next to the catalog)
//   node tools/normalize.mjs festivals <in-index.json> [out.json] [--scan]
//
// Rewrites bytes + sha256 from the real files (and, for festivals, the canonical file name,
// public url, and optional v2 metadata: country, quality, attribution, sources, timezone, edition),
// so a build pipeline or manual festival PR never has to compute checksums itself.
// Files under festivals/_drafts/ are always ignored and never added to index.json.
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

const rawArgs = process.argv.slice(2);
const scanFlag = rawArgs.includes('--scan');
const positional = rawArgs.filter((a) => a !== '--scan');
const [mode, ...paths] = positional;

// Stable key order + canonical comparison, so a rebuild of unchanged data is byte-identical.
const FIELD_ORDER = [
  'id',
  'name',
  'shortName',
  'city',
  'region',
  'country',
  'center',
  'typicalMonth',
  'edition',
  'timezone',
  'quality',
  'attribution',
  'sources',
  'zoneCount',
  'stageCount',
  'updatedAt',
  'file',
  'bytes',
  'sha256',
  'url',
];
const VALID_FESTIVAL_QUALITIES = new Set(['gold', 'silver', 'bronze']);
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const IANA_TZ_RE = /^[A-Za-z_][A-Za-z0-9_+-]{0,30}(?:\/[A-Za-z0-9_+-]{1,40}){0,3}$/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const RELAY_MIN_COUNT = 2;
const RELAY_MAX_COUNT = 8;
const RELAY_HINT_URL_KEYS = ['infoUrl', 'docsUrl', 'noticeUrl', 'operatorUrl', 'policyUrl', 'homepage'];

function isIpLiteralHost(hostname) {
  const host = hostname.toLowerCase();
  if (host.startsWith('[') || host.includes(':')) return true; // IPv6 literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true; // IPv4 literal
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(host)) return true; // integer/hex IP
  return false;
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

function isSafeHttpsHintUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 500) return false;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && Boolean(u.hostname) && !u.username && !u.password && !isIpLiteralHost(u.hostname);
  } catch {
    return false;
  }
}

function validateRelaysPayloadForNormalize(buf, ctx) {
  let data;
  try {
    data = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    console.error(`${ctx}: invalid JSON (${e.message})`);
    process.exit(1);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.v !== 1) {
    console.error(`${ctx}: root must be an object with v=1`);
    process.exit(1);
  }
  if (!isValidIsoCalendarDate(data.updatedAt)) {
    console.error(`${ctx}: invalid updatedAt "${data.updatedAt}"`);
    process.exit(1);
  }
  for (const key of RELAY_HINT_URL_KEYS) {
    if (data[key] !== undefined && !isSafeHttpsHintUrl(data[key])) {
      console.error(`${ctx}: ${key} must be an https:// URL without credentials or IP literal`);
      process.exit(1);
    }
  }
  if (!Array.isArray(data.relays) || data.relays.length < RELAY_MIN_COUNT || data.relays.length > RELAY_MAX_COUNT) {
    console.error(`${ctx}: relays must contain between ${RELAY_MIN_COUNT} and ${RELAY_MAX_COUNT} entries`);
    process.exit(1);
  }
  const seen = new Set();
  let primaryCount = 0;
  for (let i = 0; i < data.relays.length; i++) {
    const r = data.relays[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      console.error(`${ctx}: relays[${i}] must be an object`);
      process.exit(1);
    }
    const norm = normalizeWssRelayUrl(r.url);
    if (!norm) {
      console.error(`${ctx}: relays[${i}].url "${r.url}" must be a valid wss:// domain URL without IP literal`);
      process.exit(1);
    }
    if (seen.has(norm)) {
      console.error(`${ctx}: duplicate relay url "${norm}"`);
      process.exit(1);
    }
    seen.add(norm);
    if (r.role !== 'primary' && r.role !== 'reserve') {
      console.error(`${ctx}: relays[${i}].role must be primary|reserve`);
      process.exit(1);
    }
    if (r.role === 'primary') primaryCount++;
    if (r.region !== undefined && (typeof r.region !== 'string' || !/^[A-Z]{2,8}$/.test(r.region))) {
      console.error(`${ctx}: relays[${i}].region invalid`);
      process.exit(1);
    }
    for (const key of RELAY_HINT_URL_KEYS) {
      if (r[key] !== undefined && !isSafeHttpsHintUrl(r[key])) {
        console.error(`${ctx}: relays[${i}].${key} must be an https:// URL without credentials or IP literal`);
        process.exit(1);
      }
    }
  }
  if (primaryCount === 0) {
    console.error(`${ctx}: relays must include at least one primary relay`);
    process.exit(1);
  }
}

function isValidIsoCalendarDate(raw) {
  if (typeof raw !== 'string') return false;
  const m = ISO_DATE_RE.exec(raw);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function validateAndPickFestivalV2Fields(payload, fallbackEntry, ctx) {
  const out = {};
  const pick = (key) => (payload[key] !== undefined ? payload[key] : fallbackEntry?.[key]);

  const country = pick('country');
  if (country !== undefined) {
    if (typeof country !== 'string' || !/^[A-Z]{2}$/.test(country)) {
      console.error(`${ctx}: invalid country "${country}" (expected ISO 3166-1 alpha-2 uppercase)`);
      process.exit(1);
    }
    out.country = country;
  }

  const quality = pick('quality');
  if (quality !== undefined) {
    if (typeof quality !== 'string' || !VALID_FESTIVAL_QUALITIES.has(quality)) {
      console.error(`${ctx}: invalid quality "${quality}" (expected gold|silver|bronze)`);
      process.exit(1);
    }
    out.quality = quality;
  }

  const attribution = pick('attribution');
  if (attribution !== undefined) {
    if (
      typeof attribution !== 'string' ||
      attribution.trim().length === 0 ||
      attribution.length > 300 ||
      CONTROL_CHARS_RE.test(attribution)
    ) {
      console.error(`${ctx}: invalid attribution (non-empty string <= 300 chars without control chars)`);
      process.exit(1);
    }
    out.attribution = attribution;
  }

  const sources = pick('sources');
  if (sources !== undefined) {
    if (!Array.isArray(sources) || sources.length > 6) {
      console.error(`${ctx}: sources must be an array with at most 6 entries`);
      process.exit(1);
    }
    out.sources = sources.map((s, i) => {
      if (!s || typeof s !== 'object' || Array.isArray(s)) {
        console.error(`${ctx}: sources[${i}] must be an object`);
        process.exit(1);
      }
      if (typeof s.name !== 'string' || !s.name.trim() || s.name.length > 120) {
        console.error(`${ctx}: sources[${i}].name invalid`);
        process.exit(1);
      }
      if (typeof s.license !== 'string' || !s.license.trim() || s.license.length > 80) {
        console.error(`${ctx}: sources[${i}].license invalid`);
        process.exit(1);
      }
      let parsedUrl;
      try {
        parsedUrl = new URL(String(s.url ?? ''));
      } catch {
        console.error(`${ctx}: sources[${i}].url invalid`);
        process.exit(1);
      }
      if (parsedUrl.protocol !== 'https:' || !parsedUrl.hostname || parsedUrl.username || parsedUrl.password) {
        console.error(`${ctx}: sources[${i}].url must be https:// without credentials`);
        process.exit(1);
      }
      return { name: s.name, license: s.license, url: s.url };
    });
  }

  const timezone = pick('timezone');
  if (timezone !== undefined) {
    if (typeof timezone !== 'string' || !IANA_TZ_RE.test(timezone)) {
      console.error(`${ctx}: invalid timezone "${timezone}"`);
      process.exit(1);
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      console.error(`${ctx}: unknown IANA timezone "${timezone}"`);
      process.exit(1);
    }
    out.timezone = timezone;
  }

  const edition = pick('edition');
  if (edition !== undefined) {
    if (
      !edition ||
      typeof edition !== 'object' ||
      Array.isArray(edition) ||
      !isValidIsoCalendarDate(edition.start) ||
      !isValidIsoCalendarDate(edition.end) ||
      edition.start > edition.end
    ) {
      console.error(`${ctx}: invalid edition { start, end }`);
      process.exit(1);
    }
    out.edition = { start: edition.start, end: edition.end };
  }

  return out;
}
function orderedEntry(entry) {
  const out = {};
  for (const k of FIELD_ORDER) if (k in entry) out[k] = entry[k];
  for (const k of Object.keys(entry).sort()) if (!(k in out)) out[k] = entry[k];
  return out;
}
function canon(value) {
  if (Array.isArray(value)) return '[' + value.map(canon).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canon(value[k])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const TUNNEL_FIELD_ORDER = ['id', 'name', 'continent', 'file', 'bytes', 'tunnelCount', 'bbox',
  'generatedAt', 'sha256'];
function orderedTunnel(entry) {
  const out = {};
  for (const k of TUNNEL_FIELD_ORDER) if (k in entry) out[k] = entry[k];
  for (const k of Object.keys(entry).sort()) if (!(k in out)) out[k] = entry[k];
  return out;
}
const RAIL_CATALOG_FIELD_ORDER = ['v', 'generatedAt', 'attribution', 'license', 'bundled', 'regions'];
const RAIL_REGION_FIELD_ORDER = ['id', 'name', 'file', 'bytes', 'gzipBytes', 'sha256', 'trackCount',
  'stationCount', 'bbox', 'generatedAt', 'sourceDate', 'sourceFiles'];
function orderedRailCatalog(cat) {
  const out = {};
  for (const k of RAIL_CATALOG_FIELD_ORDER) if (k in cat) out[k] = cat[k];
  for (const k of Object.keys(cat).sort()) if (!(k in out)) out[k] = cat[k];
  return out;
}
function orderedRailRegion(entry) {
  const out = {};
  for (const k of RAIL_REGION_FIELD_ORDER) if (k in entry) out[k] = entry[k];
  for (const k of Object.keys(entry).sort()) if (!(k in out)) out[k] = entry[k];
  return out;
}
function computeRailBboxFromPayload(data) {
  let minLat = Infinity;
  let minLng = Infinity;
  let maxLat = -Infinity;
  let maxLng = -Infinity;
  const round4 = (v) => Math.round(v * 1e4) / 1e4;
  for (const tr of data.tracks ?? []) {
    if (!Array.isArray(tr) || typeof tr[1] !== 'string') continue;
    const encoded = tr[1];
    let idx = 0;
    let lat = 0;
    let lng = 0;
    while (idx < encoded.length) {
      let shift = 0;
      let res = 0;
      let b;
      do {
        b = encoded.charCodeAt(idx++) - 63;
        res |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && idx < encoded.length);
      lat += res & 1 ? ~(res >>> 1) : res >>> 1;
      shift = 0;
      res = 0;
      do {
        b = encoded.charCodeAt(idx++) - 63;
        res |= (b & 0x1f) << shift;
        shift += 5;
      } while (b >= 0x20 && idx < encoded.length);
      lng += res & 1 ? ~(res >>> 1) : res >>> 1;
      const dLat = lat / 1e5;
      const dLng = lng / 1e5;
      if (dLat < minLat) minLat = dLat;
      if (dLat > maxLat) maxLat = dLat;
      if (dLng < minLng) minLng = dLng;
      if (dLng > maxLng) maxLng = dLng;
    }
  }
  for (const st of data.stations ?? []) {
    if (!Array.isArray(st) || st.length < 3) continue;
    const dLat = st[1] / 1e5;
    const dLng = st[2] / 1e5;
    if (dLat < minLat) minLat = dLat;
    if (dLat > maxLat) maxLat = dLat;
    if (dLng < minLng) minLng = dLng;
    if (dLng > maxLng) maxLng = dLng;
  }
  return Number.isFinite(minLat) ? [round4(minLng), round4(minLat), round4(maxLng), round4(maxLat)] : null;
}
const PUBLIC_BASE = 'https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main';

if (mode === 'tunnels' && paths[0]) {
  const catalogPath = resolve(paths[0]);
  const dir = dirname(catalogPath);
  const cat = JSON.parse(readFileSync(catalogPath, 'utf8'));
  let updated = 0;
  for (const region of cat.regions ?? []) {
    const file = resolve(dir, region.file);
    if (!existsSync(file)) {
      console.error(`missing payload: ${region.file}`);
      process.exit(1);
    }
    const buf = readFileSync(file);
    const sha = createHash('sha256').update(buf).digest('hex');
    const data = JSON.parse(buf.toString('utf8'));
    const tunnelCount = Array.isArray(data.tunnels) ? data.tunnels.length : region.tunnelCount;
    if (region.bytes !== buf.length || region.sha256 !== sha || region.tunnelCount !== tunnelCount) updated++;
    region.bytes = buf.length;
    region.sha256 = sha;
    region.tunnelCount = tunnelCount;
  }
  cat.regions = (cat.regions ?? []).map(orderedTunnel);
  writeFileSync(catalogPath, JSON.stringify(cat, null, 1));
  console.log(`tunnels: ${cat.regions.length} regions, ${updated} entries refreshed`);
} else if (mode === 'rail' && paths[0]) {
  const catalogPath = resolve(paths[0]);
  const dir = dirname(catalogPath);
  const prevCat = JSON.parse(readFileSync(catalogPath, 'utf8'));
  let updated = 0;
  const regions = [];
  for (const region of prevCat.regions ?? []) {
    const file = resolve(dir, region.file);
    if (!existsSync(file)) {
      console.error(`missing payload: ${region.file}`);
      process.exit(1);
    }
    const buf = readFileSync(file);
    const sha = createHash('sha256').update(buf).digest('hex');
    const gz = gzipSync(buf).length;
    const data = JSON.parse(buf.toString('utf8'));
    const trackCount = Array.isArray(data.tracks) ? data.tracks.length : region.trackCount;
    const stationCount = Array.isArray(data.stations) ? data.stations.length : region.stationCount;
    const computedBbox = computeRailBboxFromPayload(data);
    const hasValidPayloadBbox =
      Array.isArray(data.bbox) &&
      data.bbox.length === 4 &&
      data.bbox.every((n) => typeof n === 'number' && Number.isFinite(n));
    // Prefer payload's own bbox when it agrees with decoded coordinates within 1e-3 deg
    // (avoids 0.0001 rounding drift between float64 pre-encoding and 1e5-quantized polylines).
    const bbox =
      hasValidPayloadBbox &&
      (!computedBbox || data.bbox.every((n, i) => Math.abs(n - computedBbox[i]) <= 1e-3))
        ? data.bbox
        : computedBbox ?? region.bbox ?? null;
    const next = orderedRailRegion({
      ...region,
      id: data.id ?? region.id,
      name: data.name ?? region.name,
      bytes: buf.length,
      gzipBytes: gz,
      sha256: sha,
      trackCount,
      stationCount,
      bbox,
      generatedAt: data.generatedAt ?? region.generatedAt,
      sourceDate: 'sourceDate' in data ? data.sourceDate : region.sourceDate ?? null,
      sourceFiles: Array.isArray(data.sourceFiles) ? data.sourceFiles : region.sourceFiles ?? [],
    });
    if (canon(region) !== canon(next)) updated++;
    regions.push(next);
  }
  regions.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let generatedAt = prevCat.generatedAt ?? new Date().toISOString().slice(0, 10);
  if (updated > 0 && !prevCat.generatedAt) {
    generatedAt = new Date().toISOString().slice(0, 10);
  }
  const outCat = orderedRailCatalog({
    ...prevCat,
    v: 1,
    generatedAt,
    attribution: prevCat.attribution ?? '© OpenStreetMap contributors (ODbL)',
    license: prevCat.license ?? 'ODbL-1.0',
    bundled: Array.isArray(prevCat.bundled) ? prevCat.bundled : [],
    regions,
  });
  writeFileSync(catalogPath, JSON.stringify(outCat, null, 1) + '\n');
  console.log(`rail: ${regions.length} regions, ${updated} entries refreshed`);
} else if (mode === 'festivals' && paths[0]) {
  const firstPath = resolve(paths[0]);
  const isDirInput = existsSync(firstPath) && statSync(firstPath).isDirectory();
  const inIndexPath = isDirInput ? resolve(firstPath, 'index.json') : firstPath;
  const srcDir = isDirInput ? firstPath : dirname(firstPath);
  const outPath = paths[1] ? resolve(paths[1]) : inIndexPath;
  const outDir = dirname(outPath);
  const shouldScanDir = scanFlag || isDirInput || !paths[1];

  const src = existsSync(inIndexPath)
    ? JSON.parse(readFileSync(inIndexPath, 'utf8'))
    : { version: 1, generatedAt: new Date().toISOString().slice(0, 10), festivals: [] };

  const existingEntries = Array.isArray(src.festivals) ? src.festivals : [];
  const entriesToProcess = [];
  const seenIds = new Set();

  for (const f of existingEntries) {
    if (!f || typeof f !== 'object') continue;
    const id = String(f.id ?? '');
    if (!id || seenIds.has(id)) continue;
    if (String(f.file ?? '').includes('_drafts') || String(f.url ?? '').includes('_drafts')) {
      console.error(`festivals: entry "${id}" references _drafts (drafts must not be in index.json)`);
      process.exit(1);
    }
    seenIds.add(id);
    entriesToProcess.push(f);
  }

  // When scanning a directory directly (e.g. `node tools/normalize.mjs festivals festivals/index.json`),
  // pick up newly added `festival_<id>.json` files in srcDir (strictly excluding `_drafts/`).
  if (shouldScanDir && existsSync(srcDir)) {
    const discovered = readdirSync(srcDir, { withFileTypes: true })
      .filter((d) => d.isFile() && /^festival_[a-z0-9_-]{1,64}\.json$/i.test(d.name))
      .map((d) => d.name)
      .sort();
    for (const fileName of discovered) {
      const id = fileName.slice('festival_'.length, -'.json'.length);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      entriesToProcess.push({ id });
    }
  }

  const festivals = entriesToProcess.map((f) => {
    const id = String(f.id);
    const file = `festival_${id}.json`;
    const abs = resolve(srcDir, id.startsWith('festival_') ? `${id}.json` : file);
    if (!existsSync(abs)) {
      console.error(`missing payload: ${abs}`);
      process.exit(1);
    }
    const buf = readFileSync(abs);
    const copyTarget = resolve(outDir, file);
    // The builder stamps today's date on every run; keep the published `updatedAt` when the
    // actual layout did not change, so a rebuild of unchanged data produces no commit.
    let payload = JSON.parse(buf.toString('utf8'));
    if (existsSync(copyTarget)) {
      try {
        const prev = JSON.parse(readFileSync(copyTarget, 'utf8'));
        const strip = (o) => JSON.stringify({ ...o, updatedAt: null });
        if (prev.updatedAt && strip(prev) === strip(payload)) payload = { ...payload, updatedAt: prev.updatedAt };
      } catch {
        // unreadable old payload: fall through and publish the new one
      }
    }
    const v2 = validateAndPickFestivalV2Fields(payload, f, `festival_${id}.json`);
    const outBuf = copyTarget !== abs ? Buffer.from(JSON.stringify(payload)) : buf;
    if (copyTarget !== abs) writeFileSync(copyTarget, outBuf);
    const zones = Array.isArray(payload.zones) ? payload.zones : [];
    const zoneCount = zones.length > 0 ? zones.length : (f.zoneCount ?? 0);
    const stageCount =
      zones.length > 0
        ? zones.filter((z) => z && z.kind === 'stage').length
        : (f.stageCount ?? 0);

    return orderedEntry({
      ...f,
      id,
      name: payload.name ?? f.name,
      shortName: payload.shortName ?? f.shortName ?? payload.name ?? f.name,
      city: payload.city ?? f.city ?? '',
      region: payload.region ?? f.region ?? '',
      center: payload.center ?? f.center,
      typicalMonth: payload.typicalMonth ?? f.typicalMonth ?? '',
      zoneCount,
      stageCount,
      ...v2,
      file,
      updatedAt: payload.updatedAt ?? f.updatedAt,
      bytes: outBuf.length,
      sha256: createHash('sha256').update(outBuf).digest('hex'),
      url: `${PUBLIC_BASE}/festivals/${file}`,
    });
  });
  // Compute additive `geo` metadata when `festivals/geo.json` sits next to the catalog.
  const geoPath = existsSync(resolve(outDir, 'geo.json'))
    ? resolve(outDir, 'geo.json')
    : existsSync(resolve(srcDir, 'geo.json'))
      ? resolve(srcDir, 'geo.json')
      : null;
  let geoMeta;
  if (geoPath) {
    const geoBuf = readFileSync(geoPath);
    const outGeoPath = resolve(outDir, 'geo.json');
    if (outGeoPath !== geoPath) writeFileSync(outGeoPath, geoBuf);
    geoMeta = {
      file: 'geo.json',
      bytes: geoBuf.length,
      sha256: createHash('sha256').update(geoBuf).digest('hex'),
    };
  }

  // Compute additive `relays` metadata when `festivals/relays.json` sits next to the catalog.
  const relaysPath = existsSync(resolve(outDir, 'relays.json'))
    ? resolve(outDir, 'relays.json')
    : existsSync(resolve(srcDir, 'relays.json'))
      ? resolve(srcDir, 'relays.json')
      : null;
  let relaysMeta;
  if (relaysPath) {
    const relaysBuf = readFileSync(relaysPath);
    validateRelaysPayloadForNormalize(relaysBuf, 'festivals/relays.json');
    const outRelaysPath = resolve(outDir, 'relays.json');
    if (outRelaysPath !== relaysPath) writeFileSync(outRelaysPath, relaysBuf);
    relaysMeta = {
      file: 'relays.json',
      bytes: relaysBuf.length,
      sha256: createHash('sha256').update(relaysBuf).digest('hex'),
    };
  }

  // Keep the catalog timestamp stable when neither the entry list, geo, nor relays metadata changed.
  let generatedAt = src.generatedAt || new Date().toISOString().slice(0, 10);
  if (existsSync(outPath)) {
    try {
      const prev = JSON.parse(readFileSync(outPath, 'utf8'));
      const unchanged =
        canon(prev.festivals) === canon(festivals) &&
        canon(prev.geo ?? null) === canon(geoMeta ?? null) &&
        canon(prev.relays ?? null) === canon(relaysMeta ?? null);
      if (unchanged && prev.generatedAt) {
        generatedAt = prev.generatedAt;
      } else if (!unchanged) {
        generatedAt = new Date().toISOString().slice(0, 10);
      }
    } catch {
      // ignore a broken previous catalog
    }
  }
  const out = {
    version: 1,
    generatedAt,
    ...(geoMeta ? { geo: geoMeta } : {}),
    ...(relaysMeta ? { relays: relaysMeta } : {}),
    festivals,
  };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  console.log(`festivals: ${festivals.length} entries written to ${basename(outPath)}`);
} else if (mode === 'regions' && paths[0]) {
  const catalogPath = resolve(paths[0]);
  const dir = dirname(catalogPath);
  const prevCat = JSON.parse(readFileSync(catalogPath, 'utf8'));
  const enRegionNames = new Intl.DisplayNames(['en'], { type: 'region' });
  const REGION_ENTRY_ORDER = [
    'iso2',
    'iso3',
    'name',
    'flag',
    'continent',
    'adm1Count',
    'adm2Count',
    'adm1Label',
    'adm2Label',
    'bytes',
    'sha256',
    'file',
  ];
  const orderRegionEntry = (entry) => {
    const out = {};
    for (const k of REGION_ENTRY_ORDER) if (k in entry && entry[k] !== undefined) out[k] = entry[k];
    for (const k of Object.keys(entry).sort()) if (!(k in out) && entry[k] !== undefined) out[k] = entry[k];
    return out;
  };
  let updated = 0;
  const countries = [];
  for (const entry of prevCat.countries ?? []) {
    const iso2 = String(entry.iso2 ?? '').toUpperCase();
    const file = entry.file ?? `${iso2.toLowerCase()}.json`;
    const filePath = resolve(dir, file);
    if (!existsSync(filePath)) {
      console.error(`missing region payload: ${file}`);
      process.exit(1);
    }
    const buf = readFileSync(filePath);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const data = JSON.parse(buf.toString('utf8'));
    const units = Array.isArray(data.units) ? data.units : [];
    const adm1Count = units.filter((u) => u && u.kind === 'adm1').length;
    const adm2Count = units.filter((u) => u && u.kind === 'adm2').length;
    let intlName = entry.name;
    try {
      const candidate = enRegionNames.of(iso2);
      if (candidate && candidate !== iso2) intlName = candidate;
    } catch {
      // keep existing fallback name
    }
    const next = orderRegionEntry({
      ...entry,
      iso2,
      name: intlName,
      adm1Count,
      adm2Count,
      adm1Label: data.adm1Label ?? entry.adm1Label,
      ...(adm2Count > 0 ? { adm2Label: data.adm2Label ?? entry.adm2Label } : { adm2Label: undefined }),
      bytes: buf.length,
      sha256,
      file,
    });
    if (canon(entry) !== canon(next)) updated++;
    countries.push(next);
  }
  countries.sort((a, b) => (a.iso2 < b.iso2 ? -1 : a.iso2 > b.iso2 ? 1 : 0));
  const unchanged = canon(prevCat.countries ?? []) === canon(countries);
  const outCat = {
    v: 1,
    generatedAt: unchanged && prevCat.generatedAt ? prevCat.generatedAt : prevCat.generatedAt ?? Date.now(),
    attribution: prevCat.attribution ?? 'geoBoundaries (CC BY 4.0 / ODbL / Public Domain)',
    countries,
  };
  writeFileSync(catalogPath, JSON.stringify(outCat, null, 2) + '\n');
  console.log(`regions: ${countries.length} countries, ${updated} entries refreshed`);
} else {
  console.error('usage: node tools/normalize.mjs tunnels <catalog.json> | rail <catalog.json> | regions <catalog.json> | festivals <in.json|dir> [out.json] [--scan]');
  process.exit(2);
}
