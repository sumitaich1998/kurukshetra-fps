/**
 * campusIdentity.js — SVNIT campus map: ADDITIVE round-5 IDENTITY/COHESION pass.
 *
 * Builder contract (see layout.js / index.js):
 *   export function buildCampusIdentity(scene, ctx)
 *   ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *           registerObstacle(o), addUpdater(fn), signs }
 *
 * Everything here is NEW and purely additive. It only READS the deployed data
 * (layout.SURVEYED_ROADS_WGS84 + wgs84ToGame + groundY + ZONES) to keep its props
 * OFF the carriageways (so the surveyed-road NPC routing is never blocked) and
 * clear of buildings / the spawn plaza / the lake. It NEVER mutates the road
 * graph, the wgs84 transform, any building/landmark coordinate, the NPC routing,
 * the building-name signage system, or the campusCommons/campusLandmarks props,
 * and it registers NO per-frame updater (all geometry is static).
 *
 * What it owns (genuinely-missing, high-identity, low-cost):
 *   1. PERIMETER COMPOUND WALL — the defining feature of an Indian institute: a
 *      plastered masonry boundary wall with a painted terracotta dado, a coping
 *      cap and periodic piers running the campus edge (W / S / E + the N corners).
 *      Openings are AUTOMATICALLY left where any surveyed road crosses the edge
 *      and at the north gate frontage, each flanked by taller gateway piers.
 *      Built as ONE InstancedMesh of a repeating wall bay + 2 instanced pier sets
 *      → ~3 draw calls for the whole enclosure. ROUND-6: each bay/pier carries a
 *      spatially-coherent per-instance weathering tint (multiplying the baked
 *      vertex colours) so the long boundary reads as aged plaster, not one flat
 *      extrusion — same meshes, same draw calls, 0 MB texture.
 *   2. CLOCK TOWER + CIVIC PLAZA — an ornamental tiered campus clock tower (4
 *      vertex-colour clock faces, pyramidal roof + gold finial), the classic
 *      recognisable institute skyline landmark, placed on a clear core-adjacent
 *      lawn pocket. ROUND-6: it now stands on a small paved civic plaza (apron +
 *      decorative inlay band, a ring of benches facing the tower, ornamental
 *      institute-blue rim bollards) so it reads as a destination, not a tower
 *      dropped on grass — ~3 added merged/instanced draw calls, 0 MB texture.
 *   3. LAKE-GARDEN VIEWPOINT PAVILION (chhatri) — a domed octagonal garden
 *      pavilion on the Lake View Garden bank, oriented to look out over the water.
 *
 * PERF (A54 / MEDIUM @ 30fps): the wall/piers are InstancedMeshes sharing one
 * merged bay/pier geometry; the tower + pavilion are single merged static meshes.
 * Shadows are HQ-only and only on the big structures. There is NO updater → ZERO
 * per-frame work + ZERO per-frame allocation. All materials are flat vertex-colour
 * MeshStandardMaterials (same approach as the existing kiosks / landmarks) → ~0 MB
 * of NEW texture memory (procedural + sign-atlas budgets unchanged).
 *
 * MERGE SAFETY: safeMerge() forces every part non-indexed before merging so a
 * mixed indexed/non-indexed list can never make three's mergeGeometries return
 * null (which would crash the world build).
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  SVNIT, ZONES, SURVEYED_ROADS_WGS84, wgs84ToGame, groundY,
} from './layout.js';

const TAU = Math.PI * 2;
const HALF_PI = Math.PI / 2;
const TIER_INDEX = { low: 0, medium: 1, high: 2, ultra: 3 };

/** Active tier index (0..3), defaulting to MEDIUM (the A54 target). */
function tierIndex(ctx) {
  const p = ctx && ctx.qualityManager && ctx.qualityManager.params;
  const t = (p && p.tier) || 'medium';
  return TIER_INDEX[t] != null ? TIER_INDEX[t] : 1;
}

// ---------------------------------------------------------------------------
// Geometry helpers (mirror campusLandmarks/campusCommons so the additive modules
// stay consistent and equally merge-safe).
// ---------------------------------------------------------------------------

/** Translated box (sugar). */
function box(w, h, d, x, y, z) { return new THREE.BoxGeometry(w, h, d).translate(x, y, z); }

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

/** Guarded merge: normalize every part to non-indexed first (never returns null
 *  on a mixed list). Callers keep each group attribute-consistent. */
function safeMerge(parts) {
  const list = parts.filter(Boolean).map((g) => (g.index ? g.toNonIndexed() : g));
  if (!list.length) return null;
  const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
  if (merged) merged.computeVertexNormals();
  return merged;
}

/** Build an InstancedMesh from {x,z,(y),yaw,s,(c)} items (zero per-frame cost).
 *  `c` (a hex) sets a per-instance colour that MULTIPLIES the baked vertex
 *  colours — used to gently weather the long perimeter wall so it never reads as
 *  one flat extrusion. */
function addInstances(group, geom, mat, items, sampler, name, castShadow) {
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
  group.add(mesh);
  return mesh;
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

// ===========================================================================
// 1. PERIMETER COMPOUND WALL (boundary wall + piers + gateway piers)
// ===========================================================================
const WALL_H = 2.3;          // body height (above the footing)
const WALL_TOP = 0.42 + WALL_H + 0.16; // overall height incl. footing + coping

// Spatially-coherent gentle weathering tint (multiplies each bay/pier's baked
// vertex colours). Two sine octaves -> broad sun-bleached patches + finer grime,
// kept near 1.0 and slightly cool so the palette never shifts, only ages. Pure
// function of (x,z): deterministic, zero allocation beyond the shared scratch.
const _wt = new THREE.Color();
function weatheredHex(x, z, extraDark) {
  const broad = Math.sin(x * 0.055 + z * 0.041) * 0.5 + 0.5;      // 0..1 large patches
  const fine = Math.sin(x * 0.61 + z * 0.47 + 1.7) * 0.5 + 0.5;   // 0..1 fine grain
  let v = 0.88 + broad * 0.14 - fine * 0.05 - (extraDark || 0);   // ~0.83..1.02
  if (v < 0.78) v = 0.78; else if (v > 1.02) v = 1.02;
  _wt.setRGB(Math.min(1, v * 1.01), v * 0.995, v * 0.965);        // faintly cool = grimy plaster
  return _wt.getHex();
}

/** One repeating wall bay (the wall runs along local +Z so a yaw aligns it with
 *  an edge; the bay tiles seamlessly in z). Plastered masonry: grey footing,
 *  cream body, painted terracotta dado band, grey coping cap. */
function wallBayGeom(spacing) {
  const FOOT = 0x9a958a, BODY = 0xe7dec9, DADO = 0xb06a40, COPE = 0x8b8579;
  return safeMerge([
    colorize(box(0.52, 0.42, spacing, 0, 0.21, 0), FOOT),                       // footing / plinth
    colorize(box(0.34, WALL_H, spacing, 0, 0.42 + WALL_H / 2, 0), BODY),        // main wall body
    colorize(box(0.37, 0.82, spacing, 0, 0.42 + 0.41, 0), DADO),               // painted dado band (lower)
    colorize(box(0.44, 0.16, spacing, 0, 0.42 + WALL_H + 0.08, 0), COPE),       // coping cap
  ]);
}

/** A regular intermediate masonry pier with a small capstone. Base at y=0. */
function pierGeom() {
  const STONE = 0xc7bfae, CAP = 0x8b8579;
  const h = WALL_TOP + 0.25;
  return safeMerge([
    colorize(box(0.6, h, 0.6, 0, h / 2, 0), STONE),
    colorize(box(0.76, 0.18, 0.76, 0, h + 0.09, 0), CAP),
  ]);
}

/** A taller gateway / corner pier (base band + pyramidal cap + gold finial). */
function gatePierGeom() {
  const STONE = 0xccbf9f, BAND = 0xb06a40, CAP = 0x7d756a, GOLD = 0xc9a23a;
  const h = WALL_TOP + 1.2;
  return safeMerge([
    colorize(box(0.84, h, 0.84, 0, h / 2, 0), STONE),
    colorize(box(0.92, 0.5, 0.92, 0, 0.7, 0), BAND),                            // base band
    colorize(box(0.98, 0.2, 0.98, 0, h + 0.1, 0), CAP),
    colorize(new THREE.ConeGeometry(0.55, 0.7, 4).translate(0, h + 0.55, 0), CAP), // pyramidal cap
    colorize(new THREE.SphereGeometry(0.15, 8, 6).translate(0, h + 1.05, 0), GOLD),
  ]);
}

function buildPerimeterWall(ctx, ti, sampler) {
  if (ti < 1) return 0;
  const half = (ctx && ctx.worldHalfSize) || SVNIT.worldHalfSize;
  const m = 4;                                   // wall set back from the very edge
  const ci = 5;                                  // corner inset (corner piers fill it)
  const spacing = [0, 6.0, 5.4, 5.0][ti];        // wall-bay length (denser on HQ)
  const pierEvery = ti >= 2 ? 3 : 4;             // a pier every N bays
  const gapHalf = 9.5;                           // half-width of a road / gate opening
  const gateX = (ZONES.gate && ZONES.gate.x) || 66;
  const gateSpanHalf = 170;                      // keep the north gate frontage open

  const lim = half - m;
  const edges = [
    { ax: -lim, az: -lim + ci, bx: -lim, bz: lim - ci, north: false },   // West
    { ax: lim, az: -lim + ci, bx: lim, bz: lim - ci, north: false },     // East
    { ax: -lim + ci, az: -lim, bx: lim - ci, bz: -lim, north: false },   // South
    { ax: -lim + ci, az: lim, bx: lim - ci, bz: lim, north: true },      // North (corners only)
  ];

  const bays = [], piers = [], gatePiers = [];
  const obstacles = [];
  for (const ed of edges) {
    const dx = ed.bx - ed.ax, dz = ed.bz - ed.az, L = Math.hypot(dx, dz);
    if (L < spacing) continue;
    const ux = dx / L, uz = dz / L, yaw = Math.atan2(ux, uz);
    const n = Math.max(1, Math.round(L / spacing));
    const step = L / n;
    // 1st pass: which bays are solid (closed) vs open (a road / gate opening).
    const open = new Array(n);
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) * step;
      const cx = ed.ax + ux * t, cz = ed.az + uz * t;
      let isOpen = roadDist(cx, cz) < gapHalf;
      if (ed.north && Math.abs(cx - gateX) < gateSpanHalf) isOpen = true;
      open[k] = isOpen;
    }
    // bays + intermediate piers
    let runStart = -1;
    for (let k = 0; k < n; k++) {
      if (open[k]) { if (runStart >= 0) { pushRun(ed, runStart, k - 1, step, ux, uz, obstacles); runStart = -1; } continue; }
      if (runStart < 0) runStart = k;
      const t = (k + 0.5) * step;
      const bx = ed.ax + ux * t, bz = ed.az + uz * t;
      bays.push({ x: bx, z: bz, yaw, _bayStep: step, c: weatheredHex(bx, bz, 0) });
    }
    if (runStart >= 0) pushRun(ed, runStart, n - 1, step, ux, uz, obstacles);
    // junction piers (between two solid bays) + gateway piers (at any opening edge)
    for (let j = 1; j < n; j++) {
      const jt = j * step, jx = ed.ax + ux * jt, jz = ed.az + uz * jt;
      const solidL = !open[j - 1], solidR = !open[j];
      if (solidL && solidR) { if (j % pierEvery === 0) piers.push({ x: jx, z: jz, yaw, c: weatheredHex(jx, jz, 0.04) }); }
      else if (solidL !== solidR) { gatePiers.push({ x: jx, z: jz, yaw, c: weatheredHex(jx, jz, 0.02) }); }   // opening boundary
    }
  }
  // corner piers tie the edges together (4 corners)
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) gatePiers.push({ x: sx * lim, z: sz * lim, yaw: 0, c: weatheredHex(sx * lim, sz * lim, 0.02) });

  if (!bays.length && !piers.length && !gatePiers.length) return 0;

  // One bay geometry repeated for the whole wall; per-bay y from the sampler.
  const wallMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.02 });
  const pierMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.86, metalness: 0.03 });
  addInstances(ctx.group, wallBayGeom(spacing), wallMat, bays, sampler, 'svnitPerimeterWall', ti >= 3);
  if (piers.length) addInstances(ctx.group, pierGeom(), pierMat, piers, sampler, 'svnitWallPiers', ti >= 3);
  if (gatePiers.length) addInstances(ctx.group, gatePierGeom(), pierMat, gatePiers, sampler, 'svnitGatewayPiers', ti >= 2);

  // Register a FEW big AABB obstacles (one per contiguous run, capped) so the
  // boundary is solid without bloating the O(n) obstacle sampler.
  const reg = (ctx && ctx.registerObstacle) || function () {};
  for (let i = 0; i < obstacles.length && i < 24; i++) {
    const o = obstacles[i];
    reg({ type: 'aabb', x0: o.x0, x1: o.x1, z0: o.z0, z1: o.z1, top: sampler((o.x0 + o.x1) / 2, (o.z0 + o.z1) / 2) + WALL_TOP });
  }
  return bays.length;

  // Accumulate one AABB per solid run (thin across the wall normal).
  function pushRun(ed, k0, k1, step, ux, uz, out) {
    const t0 = k0 * step, t1 = (k1 + 1) * step;
    const ax = ed.ax + ux * t0, az = ed.az + uz * t0;
    const bx = ed.ax + ux * t1, bz = ed.az + uz * t1;
    const x0 = Math.min(ax, bx) - 0.4, x1 = Math.max(ax, bx) + 0.4;
    const z0 = Math.min(az, bz) - 0.4, z1 = Math.max(az, bz) + 0.4;
    out.push({ x0, x1, z0, z1 });
  }
}

// ===========================================================================
// Core / lake clearance — keep the tower + pavilion off buildings, the spawn
// plaza, the lake water, the central avenue and the surveyed carriageways.
// ===========================================================================
const SOLID_KEYS = [
  'arcBuilding', 'hydraulicsLab', 'lectureTheatre', 'administration', 'staffClub',
  'sbiBank', 'cse', 'ee', 'niet', 'canteen', 'classRooms', 'boilerLab',
  'icEngineLab', 'cryogenicsLab', 'cadLab', 'dispensary', 'deptPhysics', 'deptMath',
  'library', 'estateSection', 'adminGarden',
];

function makeClearance(ctx) {
  const rects = [];
  for (const k of SOLID_KEYS) { const z = ZONES[k]; if (z && z.w) rects.push({ x: z.x, z: z.z, hw: z.w / 2, hd: z.d / 2 }); }
  const lk = ZONES.lake;
  const half = (ctx && ctx.worldHalfSize) || SVNIT.worldHalfSize;
  return function clear(x, z, rad) {
    if (Math.hypot(x, z) < 30 + rad) return false;                            // spawn plaza
    if (Math.abs(x) > half - 30 || Math.abs(z) > half - 30) return false;     // world edge / wall belt
    if (Math.hypot(x - lk.x, z - lk.z) < lk.r + rad + 6) return false;        // lake water
    if (Math.abs(x) < 11 + rad && z > -120 && z < 460) return false;          // central avenue corridor
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (Math.abs(x - r.x) < r.hw + rad + 5 && Math.abs(z - r.z) < r.hd + rad + 5) return false;
    }
    if (roadDist(x, z) < rad + 8) return false;                               // off the carriageways
    return true;
  };
}

// ===========================================================================
// 2. CLOCK TOWER (tiered shaft + 4 clock faces + pyramidal roof + finial)
// ===========================================================================
const _CLOCK = { DIAL: 0xf3efe6, RIM: 0x2b2b2e, HAND: 0x20242a };

/** Push one vertex-colour clock face (dial + rim + ticks + 10:10 hands + hub),
 *  built facing local +Z at (0, beltY, faceOut) then rotated to a side by yaw. */
function pushClockFace(parts, yaw, beltY, faceOut) {
  const rD = 1.2, g = [];
  g.push(colorize(new THREE.CylinderGeometry(rD, rD, 0.10, 24).rotateX(HALF_PI).translate(0, beltY, faceOut), _CLOCK.DIAL));
  g.push(colorize(new THREE.TorusGeometry(rD, 0.08, 8, 28).translate(0, beltY, faceOut + 0.02), _CLOCK.RIM));
  for (let i = 0; i < 12; i++) {
    const a = i / 12 * TAU, tx = Math.sin(a) * (rD - 0.18), ty = Math.cos(a) * (rD - 0.18), big = i % 3 === 0;
    g.push(colorize(box(big ? 0.12 : 0.06, big ? 0.24 : 0.14, 0.05, tx, beltY + ty, faceOut + 0.05), _CLOCK.RIM));
  }
  // hands frozen at the classic 10:10
  let hand = new THREE.BoxGeometry(0.10, 1.12, 0.05).translate(0, 0.56, 0); hand.rotateZ(-Math.PI / 3); hand.translate(0, beltY, faceOut + 0.07);
  g.push(colorize(hand, _CLOCK.HAND));
  hand = new THREE.BoxGeometry(0.12, 0.76, 0.05).translate(0, 0.38, 0); hand.rotateZ(Math.PI / 3); hand.translate(0, beltY, faceOut + 0.07);
  g.push(colorize(hand, _CLOCK.HAND));
  g.push(colorize(new THREE.CylinderGeometry(0.1, 0.1, 0.12, 10).rotateX(HALF_PI).translate(0, beltY, faceOut + 0.08), _CLOCK.HAND));
  for (const geo of g) { geo.rotateY(yaw); parts.push(geo); }
}

function clockTowerGeom() {
  const BODY = 0xe3d8bd, TRIM = 0xece4cd, BASE = 0x9c968b, ROOF = 0x7a3b2a, BAND = 0xb06a40, GOLD = 0xc9a23a, STEEL = 0xcfd2d6;
  const parts = [];
  parts.push(colorize(box(4.6, 1.0, 4.6, 0, 0.5, 0), BASE));                    // plinth
  parts.push(colorize(box(3.6, 7.0, 3.6, 0, 4.5, 0), BODY));                    // tier 1
  parts.push(colorize(box(3.9, 0.4, 3.9, 0, 8.0, 0), TRIM));                    // string course
  parts.push(colorize(box(3.0, 5.0, 3.0, 0, 10.5, 0), BODY));                   // tier 2
  parts.push(colorize(box(3.3, 0.4, 3.3, 0, 13.0, 0), TRIM));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) parts.push(colorize(box(0.5, 7.0, 0.5, sx * 1.75, 4.5, sz * 1.75), TRIM)); // corner pilasters
  // belfry / clock stage
  const beltBase = 13.4, beltH = 3.6;
  parts.push(colorize(box(4.0, beltH, 4.0, 0, beltBase + beltH / 2, 0), BODY));
  parts.push(colorize(box(4.0, 0.5, 4.0, 0, beltBase + 0.25, 0), BAND));        // belfry base band
  const beltY = beltBase + beltH / 2 + 0.15, faceOut = 2.02;
  for (const yaw of [0, HALF_PI, Math.PI, -HALF_PI]) pushClockFace(parts, yaw, beltY, faceOut);
  // cornice + pyramidal roof + finial
  const corY = beltBase + beltH;
  parts.push(colorize(box(4.6, 0.5, 4.6, 0, corY + 0.25, 0), TRIM));
  parts.push(colorize(new THREE.ConeGeometry(3.5, 3.0, 4).translate(0, corY + 0.5 + 1.5, 0), ROOF));
  parts.push(colorize(new THREE.CylinderGeometry(0.12, 0.12, 1.6, 6).translate(0, corY + 4.3, 0), STEEL));
  parts.push(colorize(new THREE.SphereGeometry(0.28, 10, 8).translate(0, corY + 5.2, 0), GOLD));
  return safeMerge(parts);
}

// --- Clock-tower civic plaza ------------------------------------------------
// Turns the campus's signature vertical landmark into a destination instead of a
// tower dropped on a lawn: a paved apron with a decorative inlay band, a ring of
// benches facing the tower, and ornamental institute-blue bollards on the rim.
// All vertex-colour, static, merged/instanced (~3 draw calls, 0 MB texture).
const CLOCK_PLAZA_R = 6.2;

function clockApronGeom(R) {
  const PAVE = 0xcdc7b8, KERB = 0x9a958a, INLAY = 0xb06a40;
  return safeMerge([
    colorize(new THREE.CylinderGeometry(R + 0.42, R + 0.52, 0.22, 40).translate(0, 0.05, 0), KERB),         // stepped kerb ring
    colorize(new THREE.CylinderGeometry(R, R, 0.14, 40).translate(0, 0.07, 0), PAVE),                       // paved disc
    colorize(new THREE.TorusGeometry(R * 0.72, 0.07, 6, 36).rotateX(HALF_PI).translate(0, 0.15, 0), INLAY), // decorative inlay band
  ]);
}

function plazaBenchGeom() {
  const SEAT = 0x9a6536, LEG = 0x6f5436, FRAME = 0x8d9298;
  return safeMerge([
    colorize(box(1.7, 0.10, 0.46, 0, 0.46, 0.02), SEAT),        // seat slab
    colorize(box(1.7, 0.40, 0.07, 0, 0.74, -0.20), SEAT),       // backrest
    colorize(box(0.10, 0.46, 0.42, -0.75, 0.23, 0.02), LEG),    // L leg
    colorize(box(0.10, 0.46, 0.42, 0.75, 0.23, 0.02), LEG),     // R leg
    colorize(box(0.07, 0.34, 0.07, -0.75, 0.74, -0.20), FRAME), // L back post
    colorize(box(0.07, 0.34, 0.07, 0.75, 0.74, -0.20), FRAME),  // R back post
  ]);
}

function plazaBollardGeom() {
  const BASE = 0x9a958a, POST = 0xd2cdbe, BAND = 0x21539b, CAP = 0x8d9298;
  return safeMerge([
    colorize(new THREE.CylinderGeometry(0.16, 0.20, 0.10, 12).translate(0, 0.05, 0), BASE),
    colorize(new THREE.CylinderGeometry(0.10, 0.12, 0.92, 10).translate(0, 0.51, 0), POST),
    colorize(new THREE.CylinderGeometry(0.115, 0.115, 0.10, 10).translate(0, 0.80, 0), BAND), // institute-blue identity band
    colorize(new THREE.SphereGeometry(0.135, 10, 8).translate(0, 1.0, 0), CAP),
  ]);
}

/** Build the paved plaza + seating + bollards around a placed clock tower. */
function buildClockPlaza(ctx, ti, spot, baseY) {
  const R = CLOCK_PLAZA_R, top = baseY + 0.15;
  const apron = new THREE.Mesh(clockApronGeom(R), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.03 }));
  apron.name = 'svnitClockPlaza';
  apron.position.set(spot.x, baseY, spot.z);
  apron.castShadow = false; apron.receiveShadow = true; apron.frustumCulled = true;
  ctx.group.add(apron);
  // seating ring (benches face the tower; +Z is the bench front)
  const benchN = [0, 6, 8, 8][ti], benchR = 5.0, benches = [];
  for (let i = 0; i < benchN; i++) {
    const a = (i / benchN) * TAU + Math.PI / benchN;
    const bx = spot.x + Math.cos(a) * benchR, bz = spot.z + Math.sin(a) * benchR;
    benches.push({ x: bx, z: bz, y: top, yaw: Math.atan2(-Math.cos(a), -Math.sin(a)) });
  }
  if (benches.length) addInstances(ctx.group, plazaBenchGeom(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.06 }), benches, null, 'svnitClockPlazaBenches', ti >= 3);
  // ornamental bollards on the rim
  const bollN = [0, 10, 12, 16][ti], bollR = R + 0.05, bolls = [];
  for (let i = 0; i < bollN; i++) {
    const a = (i / bollN) * TAU;
    bolls.push({ x: spot.x + Math.cos(a) * bollR, z: spot.z + Math.sin(a) * bollR, y: top });
  }
  if (bolls.length) addInstances(ctx.group, plazaBollardGeom(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 }), bolls, null, 'svnitClockPlazaBollards', false);
  return benchN + bollN;
}

function buildClockTower(ctx, ti, clear, sampler, taken) {
  if (ti < 1) return 0;
  // Core-adjacent lawn pockets, biased to read from the spawn/avenue but off
  // roads/buildings. The runtime clearance check is authoritative.
  const cand = [
    { x: 150, z: 175 }, { x: -130, z: 175 }, { x: 150, z: 205 }, { x: -120, z: 150 },
    { x: 120, z: 205 }, { x: -90, z: 150 }, { x: 175, z: 150 }, { x: -160, z: 150 },
    { x: 150, z: 145 }, { x: -150, z: 205 }, { x: 100, z: 150 }, { x: -100, z: 205 },
  ];
  // Prefer a pocket roomy enough for the civic plaza; fall back to a tighter fit
  // (tower only) so placement is never worse than before.
  let spot = null, plaza = false;
  for (const need of [CLOCK_PLAZA_R + 0.8, 4]) {
    for (let i = 0; i < cand.length; i++) {
      const c = cand[i];
      let far = true;
      for (let j = 0; j < taken.length; j++) { if (Math.hypot(c.x - taken[j].x, c.z - taken[j].z) < 40) { far = false; break; } }
      if (far && clear(c.x, c.z, need)) { spot = c; plaza = need > 5; break; }
    }
    if (spot) break;
  }
  if (!spot) return 0;
  const baseY = sampler(spot.x, spot.z);
  if (plaza) { try { buildClockPlaza(ctx, ti, spot, baseY); } catch (e) { console.error('[svnit/identity] clock plaza failed', e); } }
  const mesh = new THREE.Mesh(clockTowerGeom(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.05 }));
  mesh.name = 'svnitClockTower';
  mesh.position.set(spot.x, baseY, spot.z);
  mesh.castShadow = ti >= 2; mesh.receiveShadow = false; mesh.frustumCulled = true;
  ctx.group.add(mesh);
  const reg = (ctx && ctx.registerObstacle) || function () {};
  reg({ type: 'cyl', x: spot.x, z: spot.z, r: 2.6, top: baseY + 22 });
  taken.push({ x: spot.x, z: spot.z });
  return 1;
}

// ===========================================================================
// 3. LAKE-GARDEN VIEWPOINT PAVILION (domed octagonal chhatri on the bank)
// ===========================================================================
function pavilionGeom() {
  const STONE = 0xe6ddc8, COLR = 0xded3bb, DOME = 0xbf9152, BASE = 0xb9b3a6, GOLD = 0xc9a23a, STEP = 0xc7bca2;
  const parts = [];
  const R = 3.3, nCol = 8, colH = 3.0;
  parts.push(colorize(new THREE.CylinderGeometry(R + 0.9, R + 1.1, 0.4, 8).translate(0, 0.2, 0), BASE));   // stepped platform
  parts.push(colorize(new THREE.CylinderGeometry(R + 0.4, R + 0.6, 0.35, 8).translate(0, 0.55, 0), STONE));
  for (let i = 0; i < nCol; i++) {
    const a = i / nCol * TAU + Math.PI / 8, x = Math.cos(a) * R, z = Math.sin(a) * R;
    parts.push(colorize(new THREE.CylinderGeometry(0.16, 0.18, colH, 8).translate(x, 0.7 + colH / 2, z), COLR));
    parts.push(colorize(box(0.42, 0.24, 0.42, x, 0.7 + colH + 0.12, z), STONE));    // capital
  }
  const archY = 0.7 + colH + 0.34;
  parts.push(colorize(new THREE.CylinderGeometry(R + 0.45, R + 0.5, 0.5, 8, 1, true).translate(0, archY, 0), STONE)); // architrave
  parts.push(colorize(new THREE.CylinderGeometry(R + 0.35, R + 0.45, 0.55, 8).translate(0, archY + 0.5, 0), STONE));  // drum
  parts.push(colorize(new THREE.SphereGeometry(R + 0.1, 16, 8, 0, TAU, 0, HALF_PI).translate(0, archY + 0.8, 0), DOME)); // dome
  parts.push(colorize(new THREE.CylinderGeometry(0.18, 0.32, 0.7, 10).translate(0, archY + 0.8 + R + 0.35, 0), GOLD));   // kalasha base
  parts.push(colorize(new THREE.SphereGeometry(0.32, 10, 8).translate(0, archY + 0.8 + R + 0.9, 0), GOLD));             // kalasha bulb
  parts.push(colorize(new THREE.ConeGeometry(0.16, 0.5, 8).translate(0, archY + 0.8 + R + 1.4, 0), GOLD));              // tip
  // entry steps on local +Z (oriented toward the water by the caller's yaw)
  parts.push(colorize(box(2.6, 0.2, 0.5, 0, 0.2, R + 1.25), STEP));
  parts.push(colorize(box(2.6, 0.2, 0.5, 0, 0.4, R + 0.8), STEP));
  return safeMerge(parts);
}

function buildLakePavilion(ctx, ti, sampler) {
  const lk = ZONES.lake;
  if (!lk || ti < 1) return 0;
  // On the SE bank lawn, just OUTSIDE the garden tree/bench ring (~0.8r) on flat
  // ground, facing back over the water (steps -> water). r<1 keeps it on the bank.
  const ang = -Math.PI * 0.25;                 // bearing from lake centre to the bank spot
  const r = lk.r * 0.97;
  const x = lk.x + Math.cos(ang) * r, z = lk.z + Math.sin(ang) * r;
  const yaw = Math.atan2(lk.x - x, lk.z - z);  // local +Z faces the water
  const baseY = sampler(x, z);
  const mesh = new THREE.Mesh(pavilionGeom(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.04 }));
  mesh.name = 'svnitLakePavilion';
  mesh.position.set(x, baseY, z); mesh.rotation.y = yaw;
  mesh.castShadow = ti >= 2; mesh.receiveShadow = false; mesh.frustumCulled = true;
  ctx.group.add(mesh);
  const reg = (ctx && ctx.registerObstacle) || function () {};
  reg({ type: 'cyl', x, z, r: 3.4, top: baseY + 1.2 });
  return 1;
}

// ===========================================================================
// Public entry point (additive; each pass guarded so one failure can't abort
// the others or the world build).
// ===========================================================================
export function buildCampusIdentity(scene, ctx) {
  const ti = tierIndex(ctx);
  const sampler = (ctx && ctx.terrainSampler) || ((x, z) => groundY(x, z));
  const clear = makeClearance(ctx);
  const taken = [];
  const stats = { tier: (ctx.qualityManager && ctx.qualityManager.params && ctx.qualityManager.params.tier) || 'medium' };

  try { stats.wallBays = buildPerimeterWall(ctx, ti, sampler); } catch (e) { console.error('[svnit/identity] perimeter wall failed', e); }
  try { stats.clockTower = buildClockTower(ctx, ti, clear, sampler, taken); } catch (e) { console.error('[svnit/identity] clock tower failed', e); }
  try { stats.lakePavilion = buildLakePavilion(ctx, ti, sampler); } catch (e) { console.error('[svnit/identity] lake pavilion failed', e); }

  try { console.log('[svnit/identity] built', stats); } catch (e) { /* console may be absent */ }
}

export default buildCampusIdentity;
