import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const TOURS_DIR = join(REPO_ROOT, 'tours');
const NE_DIR = process.env.NE_DATA_DIR || '/opt/data/cache/scratch/ne';

const RIVERS_SHP = join(NE_DIR, 'ne_10m_rivers_lake_centerlines.shp');
const LAND_SHP = join(NE_DIR, 'ne_10m_land.shp');

const EARTH_R_KM = 6371.0088;
const DEG2RAD = Math.PI / 180;

function haversineKm(lat1, lng1, lat2, lng2) {
  const p1 = lat1 * DEG2RAD;
  const p2 = lat2 * DEG2RAD;
  const dp = (lat2 - lat1) * DEG2RAD;
  const dl = (lng2 - lng1) * DEG2RAD;
  const s1 = Math.sin(dp * 0.5);
  const s2 = Math.sin(dl * 0.5);
  const x = Math.min(1, s1 * s1 + Math.cos(p1) * Math.cos(p2) * s2 * s2);
  return 2 * EARTH_R_KM * Math.asin(Math.sqrt(x));
}

function pointToSegmentKm(lat, lng, lat1, lng1, lat2, lng2) {
  const latMid = 0.5 * (lat1 + lat2);
  const kx = 111.32 * Math.cos(latMid * DEG2RAD);
  const ky = 110.574;
  const x1 = (lng1 - lng) * kx;
  const y1 = (lat1 - lat) * ky;
  const x2 = (lng2 - lng) * kx;
  const y2 = (lat2 - lat) * ky;
  const dx = x2 - x1;
  const dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 < 1e-12) return Math.hypot(x1, y1);
  const t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / l2));
  return Math.hypot(x1 + t * dx, y1 + t * dy);
}

/** Parse Natural Earth shapefile polylines (types 3/13/23) and build a 1-degree spatial grid index of segments. */
function loadRiverSegmentIndex(shpPath) {
  const buf = readFileSync(shpPath);
  const grid = new Map();
  let off = 100;
  let segCount = 0;

  while (off + 8 <= buf.length) {
    const contentLenBytes = buf.readUInt32BE(off + 4) * 2;
    off += 8;
    const recEnd = off + contentLenBytes;
    const stype = buf.readUInt32LE(off);
    if (stype === 3 || stype === 13 || stype === 23) {
      const numParts = buf.readUInt32LE(off + 36);
      const numPts = buf.readUInt32LE(off + 40);
      const partsOff = off + 44;
      const ptsOff = partsOff + numParts * 4;

      for (let p = 0; p < numParts; p++) {
        const startIdx = buf.readUInt32LE(partsOff + p * 4);
        const endIdx = p + 1 < numParts ? buf.readUInt32LE(partsOff + (p + 1) * 4) : numPts;
        for (let i = startIdx; i + 1 < endIdx; i++) {
          const lng1 = buf.readDoubleLE(ptsOff + i * 16);
          const lat1 = buf.readDoubleLE(ptsOff + i * 16 + 8);
          const lng2 = buf.readDoubleLE(ptsOff + (i + 1) * 16);
          const lat2 = buf.readDoubleLE(ptsOff + (i + 1) * 16 + 8);
          const seg = [lat1, lng1, lat2, lng2];
          segCount++;

          const minY = Math.floor(Math.min(lat1, lat2) - 0.05);
          const maxY = Math.floor(Math.max(lat1, lat2) + 0.05);
          const minX = Math.floor(Math.min(lng1, lng2) - 0.05);
          const maxX = Math.floor(Math.max(lng1, lng2) + 0.05);
          for (let gy = minY; gy <= maxY; gy++) {
            for (let gx = minX; gx <= maxX; gx++) {
              const key = `${gy},${gx}`;
              let bucket = grid.get(key);
              if (!bucket) {
                bucket = [];
                grid.set(key, bucket);
              }
              bucket.push(seg);
            }
          }
        }
      }
    }
    off = recEnd;
  }
  return { grid, segCount };
}

function minDistToRiverKm(lat, lng, riverIndex) {
  const gy = Math.floor(lat);
  const gx = Math.floor(lng);
  let best = Infinity;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const bucket = riverIndex.grid.get(`${gy + dy},${gx + dx}`);
      if (!bucket) continue;
      for (let i = 0; i < bucket.length; i++) {
        const s = bucket[i];
        const d = pointToSegmentKm(lat, lng, s[0], s[1], s[2], s[3]);
        if (d < best) best = d;
      }
    }
  }
  return best;
}

/** Parse Natural Earth shapefile polygons (types 5/15/25) into 2-degree spatially indexed rings with CW/CCW winding. */
function loadLandPolygonIndex(shpPath) {
  const buf = readFileSync(shpPath);
  const grid = new Map(); // 2-degree grid -> list of rings
  let ringCount = 0;
  let off = 100;

  while (off + 8 <= buf.length) {
    const contentLenBytes = buf.readUInt32BE(off + 4) * 2;
    off += 8;
    const recEnd = off + contentLenBytes;
    const stype = buf.readUInt32LE(off);
    if (stype === 5 || stype === 15 || stype === 25) {
      const numParts = buf.readUInt32LE(off + 36);
      const numPts = buf.readUInt32LE(off + 40);
      const partsOff = off + 44;
      const ptsOff = partsOff + numParts * 4;

      for (let p = 0; p < numParts; p++) {
        const startIdx = buf.readUInt32LE(partsOff + p * 4);
        const endIdx = p + 1 < numParts ? buf.readUInt32LE(partsOff + (p + 1) * 4) : numPts;
        const n = endIdx - startIdx;
        if (n < 4) continue;
        const xs = new Float64Array(n);
        const ys = new Float64Array(n);
        let rminX = Infinity;
        let rmaxX = -Infinity;
        let rminY = Infinity;
        let rmaxY = -Infinity;
        let signedArea2 = 0;

        for (let i = 0; i < n; i++) {
          const x = buf.readDoubleLE(ptsOff + (startIdx + i) * 16);
          const y = buf.readDoubleLE(ptsOff + (startIdx + i) * 16 + 8);
          xs[i] = x;
          ys[i] = y;
          if (x < rminX) rminX = x;
          if (x > rmaxX) rmaxX = x;
          if (y < rminY) rminY = y;
          if (y > rmaxY) rmaxY = y;
        }
        for (let i = 0; i + 1 < n; i++) {
          signedArea2 += xs[i] * ys[i + 1] - xs[i + 1] * ys[i];
        }
        // In ESRI Shapefile spec, CW (negative area in lon/lat) is outer shell (+1), CCW is hole (-1).
        const sign = signedArea2 < 0 ? 1 : -1;
        const ring = { xs, ys, n, minX: rminX, maxX: rmaxX, minY: rminY, maxY: rmaxY, sign };
        ringCount++;

        const gx0 = Math.floor(rminX / 2);
        const gx1 = Math.floor(rmaxX / 2);
        const gy0 = Math.floor(rminY / 2);
        const gy1 = Math.floor(rmaxY / 2);
        for (let gy = gy0; gy <= gy1; gy++) {
          for (let gx = gx0; gx <= gx1; gx++) {
            const key = `${gy},${gx}`;
            let bucket = grid.get(key);
            if (!bucket) {
              bucket = [];
              grid.set(key, bucket);
            }
            bucket.push(ring);
          }
        }
      }
    }
    off = recEnd;
  }
  return { grid, ringCount };
}

function pointInRing(x, y, ring) {
  if (x < ring.minX || x > ring.maxX || y < ring.minY || y > ring.maxY) return false;
  let inside = false;
  const { xs, ys, n } = ring;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const xi = xs[i];
    const yi = ys[i];
    const xj = xs[j];
    const yj = ys[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToRingBoundaryKm(lat, lng, ring) {
  let best = Infinity;
  const { xs, ys, n } = ring;
  for (let i = 0; i + 1 < n; i++) {
    const d = pointToSegmentKm(lat, lng, ys[i], xs[i], ys[i + 1], xs[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

/** Returns { onLand: boolean, coastDistKm: number } where coastDistKm is distance to nearest coast when onLand=true. */
function checkPointOnLand(lat, lng, landIndex) {
  const key = `${Math.floor(lat / 2)},${Math.floor(lng / 2)}`;
  const cands = landIndex.grid.get(key);
  if (!cands) return { onLand: false, coastDistKm: 0 };

  let wind = 0;
  const containingRings = [];
  for (let i = 0; i < cands.length; i++) {
    const ring = cands[i];
    if (pointInRing(lng, lat, ring)) {
      wind += ring.sign;
      containingRings.push(ring);
    }
  }
  if (wind > 0) {
    let minCoast = Infinity;
    for (let i = 0; i < containingRings.length; i++) {
      const d = distToRingBoundaryKm(lat, lng, containingRings[i]);
      if (d < minCoast) minCoast = d;
    }
    return { onLand: true, coastDistKm: minCoast };
  }
  return { onLand: false, coastDistKm: 0 };
}

function loadIndex() {
  return JSON.parse(readFileSync(join(TOURS_DIR, 'index.json'), 'utf8'));
}

test('tourPaths: Natural Earth 10m reference shapefiles are available', () => {
  assert.ok(existsSync(RIVERS_SHP), `Missing river shapefile: ${RIVERS_SHP}`);
  assert.ok(existsSync(LAND_SHP), `Missing land shapefile: ${LAND_SHP}`);
});

test('tourPaths: every tour has a valid path (2-2000 pts, valid bounds, step <= 25 km, pathNote with source & ODbL)', () => {
  const index = loadIndex();
  assert.ok(index.tours.length >= 52);

  for (const entry of index.tours) {
    const payload = JSON.parse(readFileSync(join(TOURS_DIR, entry.file), 'utf8'));
    assert.ok(Array.isArray(payload.path), `${entry.id}: missing path[]`);
    assert.ok(
      payload.path.length >= 2 && payload.path.length <= 2000,
      `${entry.id}: path length ${payload.path.length} must be in [2, 2000]`
    );
    assert.equal(typeof payload.pathNote, 'string', `${entry.id}: missing pathNote`);
    assert.match(payload.pathNote, /Natural Earth/i, `${entry.id}: pathNote must cite Natural Earth`);
    assert.match(payload.pathNote, /ODbL/i, `${entry.id}: pathNote must mention ODbL compatibility`);

    let maxStep = 0;
    let totalKm = 0;
    for (let i = 0; i < payload.path.length; i++) {
      const pt = payload.path[i];
      assert.ok(Array.isArray(pt) && pt.length === 2, `${entry.id}: path[${i}] must be [lat, lng]`);
      const [lat, lng] = pt;
      assert.ok(Number.isFinite(lat) && lat >= -85 && lat <= 85, `${entry.id}: path[${i}].lat=${lat} out of [-85,85]`);
      assert.ok(
        Number.isFinite(lng) && lng >= -180 && lng <= 180,
        `${entry.id}: path[${i}].lng=${lng} out of [-180,180]`
      );
      if (i > 0) {
        const d = haversineKm(payload.path[i - 1][0], payload.path[i - 1][1], lat, lng);
        totalKm += d;
        if (d > maxStep) maxStep = d;
      }
    }
    assert.ok(
      maxStep <= 25.0,
      `${entry.id}: max step between consecutive points is ${maxStep.toFixed(2)} km (limit 25 km)`
    );
    assert.ok(
      Math.abs(totalKm - entry.lengthKm) <= 2.0,
      `${entry.id}: index lengthKm=${entry.lengthKm} disagrees with path length ${totalKm.toFixed(1)} km`
    );
  }
});

test('tourPaths: all river tours stay within <= 1 km of Natural Earth 10m river centerlines', () => {
  const riverIndex = loadRiverSegmentIndex(RIVERS_SHP);
  assert.ok(riverIndex.segCount > 100000, 'Expected full NE 10m river network');

  const index = loadIndex();
  const riverTours = index.tours.filter((t) => t.kind === 'river');
  assert.ok(riverTours.length >= 13);

  for (const entry of riverTours) {
    const payload = JSON.parse(readFileSync(join(TOURS_DIR, entry.file), 'utf8'));
    let maxDevKm = 0;
    let worstIdx = -1;
    for (let i = 0; i < payload.path.length; i++) {
      const [lat, lng] = payload.path[i];
      const d = minDistToRiverKm(lat, lng, riverIndex);
      if (d > maxDevKm) {
        maxDevKm = d;
        worstIdx = i;
      }
    }
    assert.ok(
      maxDevKm <= 1.0,
      `${entry.id}: point[${worstIdx}] deviates ${maxDevKm.toFixed(3)} km from NE 10m river centerline (limit 1.0 km)`
    );
  }
});

test('tourPaths: all sea, ocean, and ferry tours stay on water (<= 0.5% land, 0 points > 2 km inland, midpoints clear)', () => {
  const landIndex = loadLandPolygonIndex(LAND_SHP);
  assert.ok(landIndex.ringCount > 6000, `Expected >6000 NE 10m land rings, got ${landIndex.ringCount}`);

  // Built-in self-check of the land-polygon detector
  assert.equal(checkPointOnLand(29.0, 33.8, landIndex).onLand, true, 'Sinai interior must test as land');
  assert.equal(checkPointOnLand(28.5, 33.1, landIndex).onLand, false, 'Gulf of Suez must test as water');
  assert.equal(checkPointOnLand(42.0, 51.0, landIndex).onLand, false, 'Caspian Sea (hole) must test as water');
  assert.equal(checkPointOnLand(57.5, 18.5, landIndex).onLand, true, 'Gotland must test as land');
  assert.equal(checkPointOnLand(56.0, 17.0, landIndex).onLand, false, 'Baltic Sea must test as water');

  const index = loadIndex();
  const marineTours = index.tours.filter((t) => t.kind !== 'river');
  assert.ok(marineTours.length >= 39);

  for (const entry of marineTours) {
    const payload = JSON.parse(readFileSync(join(TOURS_DIR, entry.file), 'utf8'));
    let rawLandPts = 0;
    let farLandPts = 0;
    let worstCoastKm = 0;
    let midFarLand = 0;

    for (let i = 0; i < payload.path.length; i++) {
      const [lat, lng] = payload.path[i];
      const res = checkPointOnLand(lat, lng, landIndex);
      if (res.onLand) {
        rawLandPts++;
        if (res.coastDistKm > worstCoastKm) worstCoastKm = res.coastDistKm;
        if (res.coastDistKm > 2.0) farLandPts++;
      }
      if (i > 0) {
        const midLat = 0.5 * (payload.path[i - 1][0] + lat);
        const midLng = 0.5 * (payload.path[i - 1][1] + lng);
        const mres = checkPointOnLand(midLat, midLng, landIndex);
        if (mres.onLand && mres.coastDistKm > 2.0) {
          midFarLand++;
        }
      }
    }

    const landPct = (100 * rawLandPts) / payload.path.length;
    assert.equal(
      farLandPts,
      0,
      `${entry.id}: ${farLandPts} point(s) lie > 2 km inland on land (worst ${worstCoastKm.toFixed(2)} km)`
    );
    assert.ok(
      landPct <= 0.5,
      `${entry.id}: ${rawLandPts}/${payload.path.length} (${landPct.toFixed(2)}%) points on land (limit 0.5%)`
    );
    assert.equal(
      midFarLand,
      0,
      `${entry.id}: ${midFarLand} segment midpoint(s) cut > 2 km across land`
    );
  }
});

test('tourPaths: regression checks for Nil (Luxor–Assuan), Donau (Passau–Budapest), and Rotes Meer (Suez–Aqaba)', () => {
  // 1. Nil Luxor-Assuan must pass Luxor, Esna, Edfu, Kom Ombo, Assuan in order along the Nile
  const nil = JSON.parse(readFileSync(join(TOURS_DIR, 'nil-luxor-assuan.json'), 'utf8'));
  let prevIdx = -1;
  for (const wp of nil.waypoints) {
    let bestD = Infinity;
    let bestI = -1;
    for (let i = 0; i < nil.path.length; i++) {
      const d = haversineKm(wp.lat, wp.lng, nil.path[i][0], nil.path[i][1]);
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    assert.ok(bestD <= 5.0, `nil-luxor-assuan: waypoint ${wp.name} is ${bestD.toFixed(2)} km from path (limit 5 km)`);
    assert.ok(bestI >= prevIdx, `nil-luxor-assuan: waypoint ${wp.name} out of order (idx ${bestI} < ${prevIdx})`);
    prevIdx = bestI;
  }

  // 2. Donau Passau-Budapest follows the Danube bend (length > 520 km vs straight-line 457 km)
  const donau = JSON.parse(readFileSync(join(TOURS_DIR, 'donau-passau-budapest.json'), 'utf8'));
  let donauLen = 0;
  for (let i = 1; i < donau.path.length; i++) {
    donauLen += haversineKm(donau.path[i - 1][0], donau.path[i - 1][1], donau.path[i][0], donau.path[i][1]);
  }
  assert.ok(donauLen > 520, `donau-passau-budapest: expected > 520 km following Danube, got ${donauLen.toFixed(1)} km`);

  // 3. Rotes Meer must go down Gulf of Suez, around Ras Muhammad, and up Gulf of Aqaba (NOT across Sinai)
  const redSea = JSON.parse(readFileSync(join(TOURS_DIR, 'rotes-meer-aegypten.json'), 'utf8'));
  const hasGulfOfSuez = redSea.path.some(([lat, lng]) => lat >= 28.2 && lat <= 29.5 && lng >= 32.5 && lng <= 33.5);
  const hasRasMuhammad = redSea.path.some(([lat, lng]) => lat >= 27.6 && lat <= 27.9 && lng >= 34.0 && lng <= 34.4);
  const hasGulfOfAqaba = redSea.path.some(([lat, lng]) => lat >= 28.2 && lat <= 29.4 && lng >= 34.5 && lng <= 35.0);
  const cutsSinai = redSea.path.some(([lat, lng]) => lat >= 28.4 && lat <= 29.6 && lng >= 33.6 && lng <= 34.4);
  assert.ok(hasGulfOfSuez, 'rotes-meer-aegypten: path must traverse Gulf of Suez');
  assert.ok(hasRasMuhammad, 'rotes-meer-aegypten: path must round southern Sinai / Ras Muhammad');
  assert.ok(hasGulfOfAqaba, 'rotes-meer-aegypten: path must traverse Gulf of Aqaba');
  assert.ok(!cutsSinai, 'rotes-meer-aegypten: path must NOT cross Sinai interior');
});
