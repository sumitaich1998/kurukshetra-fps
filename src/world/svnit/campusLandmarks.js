/**
 * campusLandmarks.js — SVNIT campus map: ADDITIVE skyline landmarks + lived-in
 * gathering spaces. Round-2 visual-identity pass.
 *
 * Builder contract (see layout.js / index.js):
 *   export function buildCampusLandmarks(scene, ctx)
 *   ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *           registerObstacle(o), addUpdater(fn) }
 *
 * What this module owns (everything here is NEW — it never touches the deployed
 * road graph, the wgs84 transform, building/landmark coords, or the surveyed-road
 * NPC routing; it only READS layout.SURVEYED_ROADS_WGS84/wgs84ToGame/groundY to
 * keep its props OFF the carriageways so pedestrians/cyclists never get blocked):
 *
 *   1. ELEVATED WATER TOWER(S) — the iconic RCC overhead tank on splayed columns
 *      with an access ladder, top railing + a painted identity band. A real campus
 *      skyline landmark, visible over the rooftops from the core. (MEDIUM: 1, HQ: 2)
 *   2. TELECOM / MICROWAVE LATTICE TOWER — a braced 4-leg steel mast with red/white
 *      banding, microwave drums + panel antennas, an apex aviation light and a base
 *      equipment shed. Second skyline landmark. (MEDIUM+; taller on HQ)
 *   3. OPEN-AIR AMPHITHEATRE (OAT) — stepped concrete seating around a central
 *      stage with a low back wall, nestled in an open lawn pocket and oriented to
 *      open toward the player's approach. Classic campus gathering space.
 *   4. OUTDOOR CAFETERIA SEATING — clusters of round tables with bright parasols +
 *      stools beside the canteen / library plaza / a hostel forecourt. Lived-in.
 *   5. GROUND-MOUNTED SOLAR FARM — neat rows of tilted PV panels on steel frames
 *      in an open peripheral field ("green campus"). Distinct from the existing
 *      rooftop solar water-heaters.
 *
 * PERF (A54 / MEDIUM @ 30fps): every landmark is a merged static mesh or an
 * InstancedMesh sharing geometry; repeats (towers / café sets / panels) are
 * instanced; shadows are HQ-only and only on the big static towers/OAT. There is
 * NO per-frame updater registered here (all geometry is static) → ZERO per-frame
 * allocation and zero per-frame cost. Materials reuse the already-loaded shared
 * jpg `SvnitMaterials.concrete` plus flat vertex-colour/solid MeshStandardMaterials
 * → ~0 MB of NEW texture memory (procedural texture budget is unchanged).
 *
 * MERGE SAFETY: `safeMerge()` forces every part to non-indexed before merging, so
 * we never feed three's mergeGeometries a mixed indexed/non-indexed list (which
 * returns null and would crash the world build).
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  SVNIT, ZONES, HOSTELS, SURVEYED_ROADS_WGS84, wgs84ToGame, groundY,
} from './layout.js';
import { SvnitMaterials } from './textures.js';

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const TIER_INDEX = { low: 0, medium: 1, high: 2, ultra: 3 };
const _UP = new THREE.Vector3(0, 1, 0);

/** Active tier index (0..3), defaulting to MEDIUM (the A54 target). */
function tierIndex(ctx) {
  const p = ctx && ctx.qualityManager && ctx.qualityManager.params;
  const t = (p && p.tier) || 'medium';
  return TIER_INDEX[t] != null ? TIER_INDEX[t] : 1;
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

/** Bake a flat per-geometry vertex colour and force non-indexed (merge-safe). */
function colorize(geo, hex) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const c = new THREE.Color(hex);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

/**
 * Guarded merge: normalize every part to non-indexed first so a mixed indexed/
 * non-indexed list can never make three's mergeGeometries return null. Callers
 * must keep each group attribute-consistent (all colorized, or all plain).
 */
function safeMerge(parts) {
  const list = parts.filter(Boolean).map((g) => (g.index ? g.toNonIndexed() : g));
  if (!list.length) return null;
  const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
  if (merged) merged.computeVertexNormals();
  return merged;
}

/** A capsule-free "strut": a cylinder from A→B (legs, braces, ring beams). */
function strutGeom(ax, ay, az, bx, by, bz, rad, segs, openEnded) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-4;
  const g = new THREE.CylinderGeometry(rad, rad, len, segs || 6, 1, !!openEnded);
  const q = new THREE.Quaternion().setFromUnitVectors(_UP, new THREE.Vector3(dx / len, dy / len, dz / len));
  g.applyQuaternion(q);
  g.translate((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  return g;
}

// ---------------------------------------------------------------------------
// Placement helpers — keep landmarks clear of buildings, the spawn plaza, the
// lake, the central avenue, the surveyed roads (so NPCs never get blocked) and
// the world edge / NE quarters precinct.
// ---------------------------------------------------------------------------

function buildBlockRects() {
  const keys = [
    'arcBuilding', 'hydraulicsLab', 'lectureTheatre', 'administration', 'adminGarden',
    'staffClub', 'sbiBank', 'cse', 'ee', 'niet', 'canteen', 'classRooms', 'boilerLab',
    'icEngineLab', 'cryogenicsLab', 'cadLab', 'dispensary', 'deptPhysics', 'deptMath',
    'library', 'estateSection', 'vivekanandaBhavan', 'bhabhaBhavan', 'mtbBhavanHostel',
    'gajjarBhavanHostel', 'gym', 'physEd', 'volleyball', 'temple', 'centralWorkshop',
    'shootingRange',
  ];
  const rects = [];
  for (const k of keys) { const z = ZONES[k]; if (z && z.w) rects.push({ x: z.x, z: z.z, hw: z.w / 2, hd: z.d / 2 }); }
  for (const h of (HOSTELS || [])) rects.push({ x: h.x, z: h.z, hw: 16, hd: 30 });
  // sports fields + the NE quarters/bungalow precinct + the busy gate forecourt.
  rects.push({ x: ZONES.athletics.x, z: ZONES.athletics.z, hw: ZONES.athletics.w / 2, hd: ZONES.athletics.d / 2 });
  rects.push({ x: ZONES.sacGround.x, z: ZONES.sacGround.z, hw: ZONES.sacGround.w / 2, hd: ZONES.sacGround.d / 2 });
  rects.push({ x: 330, z: 340, hw: 130, hd: 120 });   // NE staff quarters + Director's bungalow
  rects.push({ x: 30, z: 415, hw: 70, hd: 55 });       // north gate forecourt (statue/flags/queue)
  return rects;
}

function segDist(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const l2 = dx * dx + dz * dz || 1;
  let t = ((px - ax) * dx + (pz - az) * dz) / l2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + dx * t, cz = az + dz * t;
  return Math.hypot(px - cx, pz - cz);
}

/** Min distance from (x,z) to any surveyed-road polyline (game space, read-only). */
function roadDist(x, z) {
  let best = Infinity;
  for (const id in SURVEYED_ROADS_WGS84) {
    const c = SURVEYED_ROADS_WGS84[id];
    let prev = null;
    for (let i = 0; i < c.length; i++) {
      const g = wgs84ToGame(c[i][1], c[i][0]);
      if (prev) { const d = segDist(x, z, prev.x, prev.z, g.x, g.z); if (d < best) best = d; }
      prev = g;
    }
  }
  return best;
}

function makeClearance(ctx) {
  const rects = buildBlockRects();
  const lk = ZONES.lake;
  const half = (ctx && ctx.worldHalfSize) || SVNIT.worldHalfSize;
  return function clear(x, z, rad) {
    if (Math.hypot(x, z) < 30 + rad) return false;                              // spawn plaza
    if (Math.abs(x) > half - 50 || Math.abs(z) > half - 50) return false;       // world edge / forest belt
    if (Math.hypot(x - lk.x, z - lk.z) < lk.r + rad + 6) return false;          // lake / view garden
    if (Math.abs(x) < 11 + rad && z > -120 && z < 460) return false;            // central avenue corridor
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (Math.abs(x - r.x) < r.hw + rad + 5 && Math.abs(z - r.z) < r.hd + rad + 5) return false;
    }
    if (roadDist(x, z) < rad + 8) return false;                                 // off the carriageways (no NPC blocking)
    return true;
  };
}

/** Pick the first candidate that is clear at `rad` and not already taken. */
function pickSpot(candidates, rad, clear, taken) {
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (c._used) continue;
    let farEnough = true;
    for (let j = 0; j < taken.length; j++) {
      if (Math.hypot(c.x - taken[j].x, c.z - taken[j].z) < rad + taken[j].rad + 8) { farEnough = false; break; }
    }
    if (farEnough && clear(c.x, c.z, rad)) { c._used = true; taken.push({ x: c.x, z: c.z, rad }); return c; }
  }
  return null;
}

// Open pockets biased to be visible from the core but off roads/buildings. The
// runtime clearance check is authoritative; this is just an ordered preference.
function landmarkPool() {
  return [
    { x: -250, z: 60 }, { x: -255, z: -65 }, { x: 235, z: 130 }, { x: 165, z: -250 },
    { x: 210, z: -255 }, { x: -150, z: -150 }, { x: 120, z: -255 }, { x: -300, z: -120 },
    { x: 255, z: -285 }, { x: -250, z: -305 }, { x: -205, z: -300 }, { x: 300, z: -265 },
    { x: -60, z: 205 }, { x: 130, z: 240 }, { x: -260, z: -45 }, { x: -120, z: -250 },
  ];
}

/** Add an InstancedMesh from {x,z,(y),yaw,s,(c)} items (zero per-frame cost). */
function addInstances(geom, mat, items, sampler, name, castShadow) {
  if (!geom || !items.length) return null;
  const mesh = new THREE.InstancedMesh(geom, mat, items.length);
  mesh.name = name;
  mesh.castShadow = !!castShadow; mesh.receiveShadow = false; mesh.frustumCulled = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3();
  const col = new THREE.Color(); let hasC = false;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    e.set(0, it.yaw || 0, 0); q.setFromEuler(e);
    p.set(it.x, it.y != null ? it.y : sampler(it.x, it.z), it.z);
    const sc = it.s || 1; s.set(sc, sc, sc);
    m.compose(p, q, s); mesh.setMatrixAt(i, m);
    if (it.c != null) { col.setHex(it.c); mesh.setColorAt(i, col); hasC = true; }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (hasC && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  return mesh;
}

// ===========================================================================
// 1. ELEVATED WATER TOWER (RCC overhead tank on splayed columns)
// ===========================================================================
const WT_H = 14;          // column height (tank sits on top)
const WT_APEX = WT_H + 9; // finial top

/** Concrete body (columns + tank + bottom frustum + dome + downpipe). Plain (no
 *  vertex colour) so it carries the shared concrete jpg material. */
function waterTowerBodyGeom() {
  const parts = [];
  const ringR = 3.2;
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * TAU;
    parts.push(strutGeom(Math.cos(a) * ringR, 0, Math.sin(a) * ringR, Math.cos(a) * 1.9, WT_H, Math.sin(a) * 1.9, 0.34, 7, false));
  }
  let g = new THREE.CylinderGeometry(4.4, 1.5, 2.4, 20, 1, false); g.translate(0, WT_H + 1.2, 0); parts.push(g);       // bottom frustum
  g = new THREE.CylinderGeometry(4.5, 4.5, 4.6, 20, 1, true); g.translate(0, WT_H + 4.6, 0); parts.push(g);           // tank wall
  g = new THREE.ConeGeometry(4.6, 1.9, 20); g.translate(0, WT_H + 7.85, 0); parts.push(g);                            // domed top
  g = new THREE.CylinderGeometry(0.22, 0.22, WT_H + 1, 8); g.translate(0, (WT_H + 1) * 0.5, 0); parts.push(g);        // central downpipe
  g = new THREE.TorusGeometry(2.65, 0.18, 6, 18); g.rotateX(HALF_PI); g.translate(0, WT_H * 0.62, 0); parts.push(g);  // mid ring beam
  return safeMerge(parts);
}

/** Painted steel trim (identity band + railing + ladder + finial). Colorized. */
function waterTowerTrimGeom() {
  const STEEL = 0x8d9298, BAND = 0x16438c, CAP = 0xd6dade;
  const parts = [];
  let g = new THREE.CylinderGeometry(4.55, 4.55, 1.2, 20, 1, true); g.translate(0, WT_H + 4.1, 0); parts.push(colorize(g, BAND)); // identity band
  g = new THREE.TorusGeometry(4.55, 0.06, 5, 22); g.rotateX(HALF_PI); g.translate(0, WT_H + 6.95, 0); parts.push(colorize(g, STEEL)); // top railing
  for (let i = 0; i < 12; i++) { const a = (i / 12) * TAU; g = new THREE.CylinderGeometry(0.04, 0.04, 0.72, 5); g.translate(Math.cos(a) * 4.55, WT_H + 6.6, Math.sin(a) * 4.55); parts.push(colorize(g, STEEL)); }
  for (const off of [-0.18, 0.18]) { g = new THREE.BoxGeometry(0.05, WT_H - 0.6, 0.05); g.translate(3.0, (WT_H - 0.6) * 0.5 + 0.5, off); parts.push(colorize(g, STEEL)); } // ladder rails
  for (let y = 1.2; y < WT_H; y += 0.7) { g = new THREE.BoxGeometry(0.36, 0.04, 0.04); g.translate(3.0, y, 0); parts.push(colorize(g, STEEL)); } // rungs
  g = new THREE.CylinderGeometry(0.03, 0.03, 1.6, 5); g.translate(0, WT_H + 9.6, 0); parts.push(colorize(g, STEEL)); // lightning rod
  g = new THREE.SphereGeometry(0.13, 8, 6); g.translate(0, WT_H + 8.75, 0); parts.push(colorize(g, CAP));            // finial cap
  return safeMerge(parts);
}

function buildWaterTowers(ctx, ti, clear, taken, sampler) {
  const count = ti >= 2 ? 2 : 1;
  const cand = landmarkPool();
  const spots = [];
  for (let i = 0; i < count; i++) {
    const s = pickSpot(cand, 6, clear, taken);
    if (s) spots.push({ x: s.x, z: s.z, yaw: ctx.rng() * TAU });
  }
  if (!spots.length) return 0;
  const trimMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 });
  const shadow = ti >= 2;
  const body = addInstances(waterTowerBodyGeom(), SvnitMaterials.concrete(), spots, sampler, 'svnitWaterTowerBody', shadow);
  const trim = addInstances(waterTowerTrimGeom(), trimMat, spots, sampler, 'svnitWaterTowerTrim', false);
  if (body) ctx.group.add(body);
  if (trim) ctx.group.add(trim);
  for (const s of spots) ctx.registerObstacle({ type: 'cyl', x: s.x, z: s.z, r: 3.6, top: sampler(s.x, s.z) + WT_APEX });
  return spots.length;
}

// ===========================================================================
// 2. TELECOM / MICROWAVE LATTICE TOWER
// ===========================================================================
function telecomTowerGeom(ti) {
  const STEEL = 0x8d9298, DK = 0x55595f, WHITE = 0xeceff1, RED = 0xc0392b, CREAM = 0xd7d0c2, DRUM = 0xf2f2f2;
  const H = [22, 28, 33, 36][ti];
  const S0 = 2.6, S1 = 0.7, nSeg = 5, h = H / nSeg;
  const corners = (y) => { const s = S0 + (S1 - S0) * (y / H); return [[s, y, s], [s, y, -s], [-s, y, -s], [-s, y, s]]; };
  const parts = [];
  const cb = corners(0), ctp = corners(H);
  for (let k = 0; k < 4; k++) parts.push(colorize(strutGeom(cb[k][0], 0, cb[k][2], ctp[k][0], H, ctp[k][2], 0.13, 6, true), STEEL)); // legs
  for (let i = 0; i < nSeg; i++) {
    const y0 = i * h, y1 = (i + 1) * h, c0 = corners(y0), c1 = corners(y1);
    for (let k = 0; k < 4; k++) {
      const k2 = (k + 1) % 4;
      parts.push(colorize(strutGeom(c0[k][0], y0, c0[k][2], c1[k2][0], y1, c1[k2][2], 0.05, 5, true), DK));         // X brace
      parts.push(colorize(strutGeom(c1[k][0], y1, c1[k][2], c0[k2][0], y0, c0[k2][2], 0.05, 5, true), DK));         // X brace
      parts.push(colorize(strutGeom(c1[k][0], y1, c1[k][2], c1[k2][0], y1, c1[k2][2], 0.055, 5, true), (i % 2 ? RED : WHITE))); // banded ring beam
    }
  }
  parts.push(colorize(strutGeom(0, H, 0, 0, H + 4.2, 0, 0.08, 6, true), STEEL)); // top mast
  for (const d of [{ y: H - 1.6, a: 0.4 }, { y: H - 3.4, a: 2.2 }, { y: H + 1.4, a: 4.1 }]) {
    let g = new THREE.CylinderGeometry(0.7, 0.7, 0.5, 12); g.rotateZ(HALF_PI); g.translate(Math.cos(d.a) * S1 * 1.5, d.y, Math.sin(d.a) * S1 * 1.5); parts.push(colorize(g, DRUM)); // microwave drums
  }
  for (const pa of [{ y: H + 2.6, a: 1.0 }, { y: H + 2.6, a: 3.6 }]) {
    let g = new THREE.BoxGeometry(0.18, 1.3, 0.42); g.translate(Math.cos(pa.a) * 0.55, pa.y, Math.sin(pa.a) * 0.55); parts.push(colorize(g, WHITE)); // panel antennas
  }
  let g = new THREE.BoxGeometry(3.2, 2.6, 2.6); g.translate(S0 + 2.6, 1.3, 0); parts.push(colorize(g, CREAM));   // equipment shed
  g = new THREE.BoxGeometry(3.6, 0.22, 2.95); g.translate(S0 + 2.6, 2.72, 0); parts.push(colorize(g, DK));        // shed roof
  return safeMerge(parts);
}

function buildTelecomTower(ctx, ti, clear, taken, sampler) {
  if (ti < 1) return 0;
  const count = ti >= 3 ? 2 : 1;
  const cand = landmarkPool();
  const spots = [];
  for (let i = 0; i < count; i++) { const s = pickSpot(cand, 6, clear, taken); if (s) spots.push({ x: s.x, z: s.z, yaw: ctx.rng() * TAU }); }
  if (!spots.length) return 0;
  const H = [22, 28, 33, 36][ti];
  const steelMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.4 });
  const mast = addInstances(telecomTowerGeom(ti), steelMat, spots, sampler, 'svnitTelecomTower', ti >= 2);
  if (mast) ctx.group.add(mast);
  // apex aviation light (cheap emissive sphere; static — reads + blooms in post)
  const lightGeom = new THREE.SphereGeometry(0.2, 8, 6);
  const lightMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xff3b30, emissiveIntensity: 3.0, roughness: 1.0, metalness: 0.0 });
  const lights = addInstances(lightGeom, lightMat, spots.map((s) => ({ x: s.x, z: s.z, y: sampler(s.x, s.z) + H + 4.3 })), sampler, 'svnitTelecomLight', false);
  if (lights) { lights.frustumCulled = false; ctx.group.add(lights); }
  for (const s of spots) ctx.registerObstacle({ type: 'cyl', x: s.x, z: s.z, r: 3.2, top: sampler(s.x, s.z) + 3.0 });
  return spots.length;
}

// ===========================================================================
// 3. OPEN-AIR AMPHITHEATRE (OAT)
// ===========================================================================
function amphitheatreGeom(ti) {
  const N = [4, 6, 8, 9][ti], segs = [16, 22, 28, 32][ti];
  const rIn0 = 4.5, depth = 1.5, riser = 0.45;
  const parts = [];
  for (let i = 0; i < N; i++) {
    const rIn = rIn0 + i * depth, rOut = rIn + depth, yTop = (i + 1) * riser;
    let g = new THREE.RingGeometry(rIn, rOut, segs, 1, 0, Math.PI); g.rotateX(-HALF_PI); g.translate(0, yTop, 0); parts.push(g);                      // tread
    g = new THREE.CylinderGeometry(rIn, rIn, riser, segs, 1, true, 0, Math.PI); g.translate(0, (i + 0.5) * riser, 0); parts.push(g);                  // riser
  }
  const rMax = rIn0 + N * depth;
  let g = new THREE.CylinderGeometry(rIn0 - 0.3, rIn0 - 0.3, 0.32, segs, 1, false); g.translate(0, 0.16, 0); parts.push(g);                           // central stage
  g = new THREE.CylinderGeometry(rMax + 0.25, rMax + 0.25, 2.4, segs, 1, true, 0, Math.PI); g.translate(0, N * riser + 1.0, 0); parts.push(g);        // back wall (behind top tier)
  return { geom: safeMerge(parts), rMax };
}

function buildAmphitheatre(ctx, ti, clear, taken, sampler) {
  if (ti < 1) return 0;
  const { geom, rMax } = amphitheatreGeom(ti);
  if (!geom) return 0;
  // prefer central, visible lawn pockets; fall back to the open landmark pool.
  const cand = [{ x: -55, z: 285 }, { x: 130, z: 240 }, { x: -60, z: 200 }, { x: 150, z: -250 }].concat(landmarkPool());
  const rad = rMax + 3;
  const s = pickSpot(cand, rad, clear, taken);
  if (!s) { geom.dispose && geom.dispose(); return 0; }
  const baseY = sampler(s.x, s.z);
  // open toward the player's usual approach (the central spawn): local +Z faces spawn.
  const rot = Math.atan2(-s.x, -s.z);
  const mesh = new THREE.Mesh(geom, SvnitMaterials.concrete());
  mesh.name = 'svnitAmphitheatre';
  mesh.position.set(s.x, baseY, s.z); mesh.rotation.y = rot;
  mesh.castShadow = ti >= 2; mesh.receiveShadow = true; mesh.frustumCulled = true;
  ctx.group.add(mesh);
  // solid back wall obstacle (seating stays walkable, like terraced ground).
  const bx = s.x - Math.sin(rot) * rMax, bz = s.z - Math.cos(rot) * rMax;
  ctx.registerObstacle({ type: 'cyl', x: bx, z: bz, r: 3.2, top: baseY + 2.4 });
  // name plaque at the OAT's open (approach) side, facing the player's approach
  // (registered with the shared building-sign atlas; one merged campus draw call).
  if (ctx.signs) {
    const dl = Math.hypot(s.x, s.z) || 1, ux = -s.x / dl, uz = -s.z / dl;
    ctx.signs.add({ text: 'Open Air Theatre', x: s.x + ux * (rMax + 1.2), y: baseY + 2.6, z: s.z + uz * (rMax + 1.2), nx: ux, nz: uz, width: 6, height: 1.0 });
  }
  return 1;
}

// ===========================================================================
// 4. OUTDOOR CAFETERIA SEATING (tables + stools + parasols)
// ===========================================================================
function cafeFurnitureGeom() {
  const CREAM = 0xe9e3d6, GREY = 0x8a8f98, WOOD = 0x9a6536, DARK = 0x4a3a22;
  const parts = [];
  parts.push(colorize(new THREE.CylinderGeometry(0.55, 0.55, 0.06, 12).translate(0, 0.74, 0), CREAM)); // table top
  parts.push(colorize(new THREE.CylinderGeometry(0.05, 0.05, 0.74, 8).translate(0, 0.37, 0), GREY));    // table pole
  parts.push(colorize(new THREE.CylinderGeometry(0.28, 0.3, 0.05, 10).translate(0, 0.03, 0), GREY));    // table foot
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * TAU, sx = Math.cos(a) * 0.95, sz = Math.sin(a) * 0.95;
    parts.push(colorize(new THREE.CylinderGeometry(0.19, 0.19, 0.05, 10).translate(sx, 0.46, sz), WOOD));   // stool seat
    parts.push(colorize(new THREE.CylinderGeometry(0.04, 0.04, 0.46, 6).translate(sx, 0.23, sz), DARK));    // stool leg
  }
  parts.push(colorize(new THREE.CylinderGeometry(0.05, 0.05, 2.5, 8).translate(0, 1.25, 0), GREY));     // parasol pole
  return safeMerge(parts);
}

function cafeCanopyGeom() {
  const parts = [
    colorize(new THREE.ConeGeometry(1.5, 0.48, 8).translate(0, 2.55, 0), 0xffffff),     // umbrella (instanceColor-tinted)
    colorize(new THREE.CylinderGeometry(0.05, 0.05, 0.16, 6).translate(0, 2.86, 0), 0xffffff),
  ];
  return safeMerge(parts);
}

function buildCafeSeating(ctx, ti, sampler) {
  if (ti < 1) return 0;
  const UMB = [0xd4503e, 0x2e7d46, 0x2f6fb0, 0xe0a93b, 0xb6517f, 0xef7d3b];
  const perCluster = [0, 2, 3, 4][ti];
  // forecourt anchors near food/study hubs (campus-facing, off the avenue corridor).
  const C = ZONES.canteen, L = ZONES.library, V = ZONES.vivekanandaBhavan;
  const clusters = [
    { x: C.x, z: C.z - C.d / 2 - 7, yaw: 0 },
    { x: L.x - L.w / 2 - 8, z: L.z, yaw: HALF_PI },
    { x: V.x - V.w / 2 - 9, z: V.z, yaw: HALF_PI },
    { x: ZONES.classRooms.x + ZONES.classRooms.w / 2 + 8, z: ZONES.classRooms.z, yaw: -HALF_PI },
  ];
  const rng = ctx.rng;
  const sets = [];
  for (const cl of clusters) {
    if (roadDist(cl.x, cl.z) < 6) continue;                 // never on a carriageway
    for (let i = 0; i < perCluster; i++) {
      const gx = (i % 2) * 3.0 - 1.5, gz = Math.floor(i / 2) * 3.0 - 1.5;       // 2-wide grid
      const ca = Math.cos(cl.yaw), sa = Math.sin(cl.yaw);
      const x = cl.x + gx * ca - gz * sa, z = cl.z + gx * sa + gz * ca;
      sets.push({ x, z, yaw: rng() * TAU, c: UMB[(sets.length) % UMB.length] });
    }
  }
  if (!sets.length) return 0;
  const furnMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 });
  const canopyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0, side: THREE.DoubleSide });
  const furn = addInstances(cafeFurnitureGeom(), furnMat, sets.map((s) => ({ x: s.x, z: s.z, yaw: s.yaw })), sampler, 'svnitCafeFurniture', false);
  const canopy = addInstances(cafeCanopyGeom(), canopyMat, sets, sampler, 'svnitCafeParasols', false);
  if (furn) ctx.group.add(furn);
  if (canopy) ctx.group.add(canopy);
  return sets.length;
}

// ===========================================================================
// 5. GROUND-MOUNTED SOLAR FARM (rows of tilted PV panels on steel frames)
// ===========================================================================
const SOLAR_TILT = -0.42;
function solarPanelGeom() {
  const g = new THREE.BoxGeometry(5.6, 0.1, 2.3);
  g.rotateX(SOLAR_TILT); g.translate(0, 1.5, 0);
  return g; // solid material → no vertex colour required
}
function solarFrameGeom() {
  const parts = [];
  for (const sx of [-2.4, 0, 2.4]) {
    parts.push(new THREE.BoxGeometry(0.1, 1.0, 0.1).translate(sx, 0.5, 0.95));   // front (short) leg
    parts.push(new THREE.BoxGeometry(0.1, 2.0, 0.1).translate(sx, 1.0, -0.95));  // back (tall) leg
  }
  parts.push(new THREE.BoxGeometry(5.0, 0.12, 0.12).translate(0, 1.5, 0.0));     // torque tube
  return safeMerge(parts);
}

function buildSolarFarm(ctx, ti, clear, taken, sampler) {
  if (ti < 1) return 0;
  const nRows = [0, 3, 4, 5][ti], nCols = [0, 4, 5, 6][ti];
  const rowGap = 3.4, colGap = 6.4;
  const halfW = (nCols - 1) * colGap * 0.5, halfD = (nRows - 1) * rowGap * 0.5;
  const rad = Math.max(halfW, halfD) + 6;
  const cand = [{ x: 210, z: -255 }, { x: -250, z: -300 }, { x: 255, z: -285 }, { x: -205, z: -300 }, { x: 165, z: -250 }].concat(landmarkPool());
  const s = pickSpot(cand, rad, clear, taken);
  if (!s) return 0;
  const yaw = 0;
  const panels = [];
  for (let r = 0; r < nRows; r++) for (let c = 0; c < nCols; c++) {
    panels.push({ x: s.x - halfW + c * colGap, z: s.z - halfD + r * rowGap, yaw });
  }
  if (!panels.length) return 0;
  const panelMat = new THREE.MeshStandardMaterial({ color: 0x1b2a4a, roughness: 0.3, metalness: 0.2, envMapIntensity: 1.1 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x6a6f78, roughness: 0.6, metalness: 0.4 });
  const pm = addInstances(solarPanelGeom(), panelMat, panels, sampler, 'svnitSolarPanels', false);
  const fm = addInstances(solarFrameGeom(), frameMat, panels, sampler, 'svnitSolarFrames', false);
  if (pm) ctx.group.add(pm);
  if (fm) ctx.group.add(fm);
  return panels.length;
}

// ===========================================================================
// Public entry point (additive; each pass guarded so one failure can't abort
// the others or the world build).
// ===========================================================================
export function buildCampusLandmarks(scene, ctx) {
  const ti = tierIndex(ctx);
  const sampler = (ctx && ctx.terrainSampler) || ((x, z) => groundY(x, z));
  const clear = makeClearance(ctx);
  const taken = [];
  const stats = { tier: (ctx.qualityManager && ctx.qualityManager.params && ctx.qualityManager.params.tier) || 'medium' };

  try { stats.waterTowers = buildWaterTowers(ctx, ti, clear, taken, sampler); } catch (e) { console.error('[svnit/landmarks] waterTowers failed', e); }
  try { stats.telecom = buildTelecomTower(ctx, ti, clear, taken, sampler); } catch (e) { console.error('[svnit/landmarks] telecom failed', e); }
  try { stats.amphitheatre = buildAmphitheatre(ctx, ti, clear, taken, sampler); } catch (e) { console.error('[svnit/landmarks] amphitheatre failed', e); }
  try { stats.cafeSets = buildCafeSeating(ctx, ti, sampler); } catch (e) { console.error('[svnit/landmarks] cafe failed', e); }
  try { stats.solarPanels = buildSolarFarm(ctx, ti, clear, taken, sampler); } catch (e) { console.error('[svnit/landmarks] solar failed', e); }

  try { console.log('[svnit/landmarks] built', stats); } catch (e) { /* console may be absent */ }
}

export default buildCampusLandmarks;
