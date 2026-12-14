// Normalizes freshly built payloads into the published catalog format.
//
//   node tools/normalize.mjs tunnels   <catalog.json>          (payloads sit next to the catalog)
//   node tools/normalize.mjs rail      <catalog.json>          (payloads sit next to the catalog)
//   node tools/normalize.mjs festivals <in-index.json> <out.json>
//
// Rewrites bytes + sha256 from the real files (and, for festivals, the canonical file name and
// public url), so a build pipeline never has to compute checksums itself.
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, basename } from 'node:path';
import { gzipSync } from 'node:zlib';

const [mode, ...paths] = process.argv.slice(2);

// Stable key order + canonical comparison, so a rebuild of unchanged data is byte-identical.
const FIELD_ORDER = ['id', 'name', 'shortName', 'city', 'region', 'center', 'typicalMonth',
  'zoneCount', 'stageCount', 'updatedAt', 'file', 'bytes', 'sha256', 'url'];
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
    bundled: Array.isArray(prevCat.bundled) ? prevCat.bundled : ['DE'],
    regions,
  });
  writeFileSync(catalogPath, JSON.stringify(outCat, null, 1) + '\n');
  console.log(`rail: ${regions.length} regions, ${updated} entries refreshed`);
} else if (mode === 'festivals' && paths[0] && paths[1]) {
  const src = JSON.parse(readFileSync(resolve(paths[0]), 'utf8'));
  const srcDir = dirname(resolve(paths[0]));
  const outPath = resolve(paths[1]);
  const outDir = dirname(outPath);
  const festivals = (src.festivals ?? []).map((f) => {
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
    const outBuf = Buffer.from(JSON.stringify(payload));
    if (copyTarget !== abs) writeFileSync(copyTarget, outBuf);
    return orderedEntry({
      ...f,
      id,
      file,
      updatedAt: payload.updatedAt ?? f.updatedAt,
      bytes: outBuf.length,
      sha256: createHash('sha256').update(outBuf).digest('hex'),
      url: `${PUBLIC_BASE}/festivals/${file}`,
    });
  });
  // Keep the catalog timestamp stable when the entry list itself did not change.
  let generatedAt = src.generatedAt;
  if (existsSync(outPath)) {
    try {
      const prev = JSON.parse(readFileSync(outPath, 'utf8'));
      if (canon(prev.festivals) === canon(festivals) && prev.generatedAt) generatedAt = prev.generatedAt;
    } catch {
      // ignore a broken previous catalog
    }
  }
  const out = { version: 1, generatedAt, festivals };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  console.log(`festivals: ${festivals.length} entries written to ${basename(outPath)}`);
} else {
  console.error('usage: node tools/normalize.mjs tunnels <catalog.json> | rail <catalog.json> | festivals <in.json> <out.json>');
  process.exit(2);
}
