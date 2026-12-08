// Normalizes freshly built payloads into the published catalog format.
//
//   node tools/normalize.mjs tunnels   <catalog.json>          (payloads sit next to the catalog)
//   node tools/normalize.mjs festivals <in-index.json> <out.json>
//
// Rewrites bytes + sha256 from the real files (and, for festivals, the canonical file name and
// public url), so a build pipeline never has to compute checksums itself.
import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve, basename } from 'node:path';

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
  console.error('usage: node tools/normalize.mjs tunnels <catalog.json> | festivals <in.json> <out.json>');
  process.exit(2);
}
