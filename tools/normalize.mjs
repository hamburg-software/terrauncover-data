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
    if (copyTarget !== abs) writeFileSync(copyTarget, buf);
    return {
      ...f,
      id,
      file,
      bytes: buf.length,
      sha256: createHash('sha256').update(buf).digest('hex'),
      url: `${PUBLIC_BASE}/festivals/${file}`,
    };
  });
  const out = { version: 1, generatedAt: src.generatedAt, festivals };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  console.log(`festivals: ${festivals.length} entries written to ${basename(outPath)}`);
} else {
  console.error('usage: node tools/normalize.mjs tunnels <catalog.json> | festivals <in.json> <out.json>');
  process.exit(2);
}
