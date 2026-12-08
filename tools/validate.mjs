// Validates the catalogs and every payload they reference. Zero dependencies.
// Usage: node tools/validate.mjs        (exit code 1 on any problem)
import { readFileSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const errors = [];
const fail = (m) => errors.push(m);
const abs = (p) => resolve(root, p);

// Tolerated drift between a regenerated payload and its catalog entry: bytes are exact,
// sha256 is exact; tunnelCount only has to be plausible.
const MAX_PAYLOAD_BYTES = 35 * 1024 * 1024; // matches the client-side download guard
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const FESTIVAL_URL_PREFIX = 'https://cdn.jsdelivr.net/gh/hamburg-software/terrauncover-data@main/festivals/';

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
    if (!/^[A-Z]{2}$/.test(r.id ?? '')) fail(`${tunRel}: bad region id ${r.id}`);
    if (ids.has(r.id)) fail(`${tunRel}: duplicate region ${r.id}`);
    ids.add(r.id);
    if (!/^[a-z]{2}\.json$/.test(r.file ?? '')) {
      fail(`${tunRel}: region ${r.id} has unsafe file "${r.file}"`);
      continue;
    }
    if (files.has(r.file)) fail(`${tunRel}: duplicate file ${r.file}`);
    files.add(r.file);
    if (r.file.slice(0, 2) !== r.id.toLowerCase()) fail(`${tunRel}: ${r.id} -> ${r.file} name mismatch`);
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

if (errors.length) {
  console.error(`✗ ${errors.length} problem(s):`);
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}
console.log(`✓ catalogs valid: ${tun?.regions.length ?? 0} tunnel regions, ${fest?.festivals.length ?? 0} festivals`);
