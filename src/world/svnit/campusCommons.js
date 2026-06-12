/**
 * campusCommons.js — SVNIT campus map: ADDITIVE "public-realm" detail pass
 * (ROUND 4). Ground-level, human-scale identity that the player actually walks
 * past, all STATIC, instanced/merged, tier-gated and texture-free.
 *
 * Builder contract (see layout.js / index.js):
 *   export function buildCampusCommons(scene, ctx)
 *   ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *           registerObstacle(o), addUpdater(fn), signs }
 *
 * Everything here is NEW and purely additive. It only READS the deployed data
 * (layout.SURVEYED_ROADS_WGS84 + wgs84ToGame + groundY + ZONES) to keep its props
 * OFF the carriageways (so the surveyed-road NPC routing never gets blocked) and
 * clear of buildings / the spawn plaza / the lake. It NEVER mutates the road
 * graph, the wgs84 transform, any building/landmark coordinate, the NPC routing,
 * or the building-name signage system, and it registers NO per-frame updater.
 *
 * What it owns (all currently MISSING and high-visibility on an Indian campus):
 *   1. COVERED PEDESTRIAN WALKWAYS (pergola colonnades) — short shaded corridors
 *      linking the core blocks (classrooms↔canteen, admin approach, CSE frontage).
 *      Repeating post+beam+roof "bays" as ONE InstancedMesh → 1 draw call.
 *   2. BUS SHELTERS — cantilever-roof stops with a bench + route board placed just
 *      off the central avenue spine (only the gate had one). InstancedMesh.
 *   3. ORNAMENTAL FENCED GARDEN — painted steel grill railings + masonry piers
 *      framing the Main Administrative Garden lawn, with entrance gaps. Two
 *      InstancedMeshes (rails + piers).
 *   4. DRINKING-WATER POSTS (piaos) — tiled water tanks with a tap wall + a small
 *      shade roof near the canteen / library / hostels / SAC. InstancedMesh.
 *
 * PERF (A54 / MEDIUM @ 30fps): every object is a merged static geometry shared by
 * an InstancedMesh; counts/spacing are tier-gated; nothing casts shadows at MEDIUM
 * (HQ-only on the bigger structures); there is NO updater → ZERO per-frame work
 * and ZERO per-frame allocation. All materials are flat vertex-colour
 * MeshStandardMaterials (same approach as the existing kiosks/dustbins/autos) →
 * ~0 MB of NEW texture memory (procedural + sign-atlas budgets unchanged).
 *
 * MERGE SAFETY: safeMerge() forces every part non-indexed before merging so a
 * mixed indexed/non-indexed list can never make three's mergeGeometries return
 * null (which would crash the world build).
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import {
  SVNIT, ZONES, HOSTELS, SURVEYED_ROADS_WGS84, wgs84ToGame, groundY,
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
// Geometry helpers (mirrors the conventions in campusLandmarks.js so the two
// additive modules stay consistent and equally merge-safe).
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

/** Build an InstancedMesh from {x,z,(y),yaw,s,(c)} items (zero per-frame cost). */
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

// ---------------------------------------------------------------------------
// Placement clearance — keep props off buildings, the spawn plaza, the lake, the
// central avenue corridor and the world edge. Roads are handled per-caller (some
// props want to be NEAR a road, others strictly off it) via roadDist().
// ---------------------------------------------------------------------------

// Solid structures only (NOT the open garden/lawn/green zones, so we may fence or
// furnish those lawns). Hostels add their own padded rects below.
const SOLID_KEYS = [
  'arcBuilding', 'hydraulicsLab', 'lectureTheatre', 'administration', 'staffClub',
  'sbiBank', 'cse', 'ee', 'niet', 'canteen', 'classRooms', 'boilerLab',
  'icEngineLab', 'cryogenicsLab', 'cadLab', 'dispensary', 'deptPhysics', 'deptMath',
  'library', 'estateSection', 'vivekanandaBhavan', 'bhabhaBhavan', 'mtbBhavanHostel',
  'gajjarBhavanHostel', 'gym', 'physEd', 'volleyball', 'temple', 'centralWorkshop',
  'shootingRange',
];

function buildBlockRects() {
  const rects = [];
  for (const k of SOLID_KEYS) { const z = ZONES[k]; if (z && z.w) rects.push({ x: z.x, z: z.z, hw: z.w / 2, hd: z.d / 2 }); }
  for (const h of (HOSTELS || [])) rects.push({ x: h.x, z: h.z, hw: 16, hd: 30 });
  // sports fields + the NE quarters/bungalow precinct + the busy gate forecourt.
  rects.push({ x: ZONES.athletics.x, z: ZONES.athletics.z, hw: ZONES.athletics.w / 2, hd: ZONES.athletics.d / 2 });
  rects.push({ x: ZONES.sacGround.x, z: ZONES.sacGround.z, hw: ZONES.sacGround.w / 2, hd: ZONES.sacGround.d / 2 });
  rects.push({ x: 330, z: 340, hw: 130, hd: 120 });   // NE staff quarters + Director's bungalow
  rects.push({ x: 30, z: 415, hw: 70, hd: 55 });      // north gate forecourt (statue/flags/queue/bus)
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

/** A surveyed road id -> game-space {x,z} polyline (reads only; no mutation). */
function roadGamePts(id) {
  const c = SURVEYED_ROADS_WGS84[id] || [];
  const out = [];
  for (let i = 0; i < c.length; i++) { const g = wgs84ToGame(c[i][1], c[i][0]); out.push({ x: g.x, z: g.z }); }
  return out;
}

/** clear(x,z,rad): true when a prop of footprint radius `rad` may stand here.
 *  `pad` is the extra gap kept around solid building footprints. */
function makeClearance(ctx, pad) {
  const rects = buildBlockRects();
  const lk = ZONES.lake;
  const half = (ctx && ctx.worldHalfSize) || SVNIT.worldHalfSize;
  const bp = pad != null ? pad : 1.4;
  return function clear(x, z, rad) {
    if (Math.hypot(x, z) < 28 + rad) return false;                            // spawn plaza
    if (Math.abs(x) > half - 26 || Math.abs(z) > half - 26) return false;     // world edge / forest belt
    if (Math.hypot(x - lk.x, z - lk.z) < lk.r + rad + 6) return false;        // lake / view garden
    if (Math.abs(x) < 11 + rad && z > -120 && z < 460) return false;          // central avenue corridor
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (Math.abs(x - r.x) < r.hw + rad + bp && Math.abs(z - r.z) < r.hd + rad + bp) return false;
    }
    return true;
  };
}

// ===========================================================================
// 1. COVERED PEDESTRIAN WALKWAYS (pergola colonnades)
// ===========================================================================
const PERGOLA_H = 3.0;
const PERGOLA_HW = 1.7;   // half corridor width (columns flank at ±HW)

/** One repeating walkway bay (walk runs along local +Z; columns flank at ±HW).
 *  Beams/roof span `spacing` in z so consecutive bays tile into a continuous
 *  shaded colonnade. Vertex-coloured: painted-concrete frame + terracotta shade
 *  battens. */
function pergolaBayGeom(spacing) {
  const COL = 0xc9c3b5, BEAM = 0xd9d3c6, SLAB = 0xe3ded1, BATTEN = 0xb05a36;
  const hw = PERGOLA_HW, H = PERGOLA_H, span = 2 * hw;
  const parts = [];
  for (const sx of [-hw, hw]) {
    parts.push(colorize(box(0.24, H, 0.26, sx, H * 0.5, 0), COL));            // column
    parts.push(colorize(box(0.14, 0.04, 0.34, sx, 0.02, 0), 0x9a958a));       // column base plinth
    parts.push(colorize(box(0.20, 0.24, spacing, sx, H + 0.01, 0), BEAM));    // longitudinal beam (tiles in z)
  }
  parts.push(colorize(box(span + 0.5, 0.20, 0.20, 0, H + 0.03, 0), BEAM));    // cross lintel
  parts.push(colorize(box(span + 0.45, 0.06, spacing, 0, H + 0.18, 0), SLAB)); // thin roof slab (shade)
  for (const bz of [-spacing * 0.32, 0, spacing * 0.32]) {                    // pergola shade battens
    parts.push(colorize(box(span + 0.72, 0.06, 0.13, 0, H + 0.26, bz), BATTEN));
  }
  return safeMerge(parts);
}

/** Emit clearance-filtered bays along a corridor centreline (x0,z0)->(x1,z1). */
function corridorBays(x0, z0, x1, z1, spacing, clear, out) {
  const dx = x1 - x0, dz = z1 - z0, L = Math.hypot(dx, dz);
  if (L < spacing) return;
  const dirx = dx / L, dirz = dz / L;
  const yaw = Math.atan2(dirx, dirz);            // local +Z -> corridor direction
  const n = Math.max(1, Math.round(L / spacing));
  const step = L / n;
  for (let k = 0; k < n; k++) {
    const t = (k + 0.5) * step;
    const cx = x0 + dirx * t, cz = z0 + dirz * t;
    if (!clear(cx, cz, PERGOLA_HW + 0.4)) continue;   // off buildings/plaza/edge
    if (roadDist(cx, cz) < 4.6) continue;             // never on a carriageway
    out.push({ x: cx, z: cz, yaw });
  }
}

function buildCoveredWalkways(ctx, ti, clear, sampler) {
  if (ti < 1) return 0;
  const spacing = [3.4, 3.2, 3.0, 3.0][ti];
  // Short, purposeful covered links between the core blocks (entrance-to-entrance
  // desire lines that sit in the open gaps between footprints).
  const corridors = [
    [100, 112, 100, 146],   // Class Room Complex  <->  SVNIT Canteen
    [45, 200, 45, 240],     // covered approach to the Administration entrance
    [-145, 120, -110, 120], // CSE department east frontage walk
  ];
  if (ti >= 2) {
    corridors.push([150, -36, 150, -8]);   // Dept. of Mathematics / library precinct link (HQ+)
    corridors.push([232, 60, 232, 92]);    // east academic frontage (Physics/Vivekananda) (HQ+)
  }
  const bays = [];
  for (const c of corridors) corridorBays(c[0], c[1], c[2], c[3], spacing, clear, bays);
  if (!bays.length) return 0;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.84, metalness: 0.04 });
  const mesh = addInstances(ctx.group, pergolaBayGeom(spacing), mat, bays, sampler, 'svnitCoveredWalkways', ti >= 3);
  if (mesh) mesh.receiveShadow = false;
  return bays.length;
}

// ===========================================================================
// 2. BUS SHELTERS (cantilever roof + bench + route board), avenue-adjacent
// ===========================================================================
function busShelterGeom() {
  const POST = 0x8d9298, ROOF = 0x2f6ea0, FASCIA = 0x24588a, BACK = 0xcfd3d8, BENCH = 0x9a6536, BOARD = 0x14306e;
  const W = 3.6, D = 1.8, H = 2.35;
  const parts = [];
  parts.push(colorize(box(W, 1.85, 0.10, 0, 1.02, -D / 2), BACK));                       // back glazing/panel
  for (const sx of [-(W / 2 - 0.22), (W / 2 - 0.22)]) {
    parts.push(colorize(box(0.12, H, 0.12, sx, H * 0.5, D / 2 - 0.18), POST));            // front post
    parts.push(colorize(box(0.12, H, 0.12, sx, H * 0.5, -D / 2 + 0.10), POST));           // back post
  }
  parts.push(colorize(box(W + 0.55, 0.12, D + 0.55, 0, H, 0.08), ROOF));                  // flat cantilever roof
  parts.push(colorize(box(W + 0.55, 0.18, 0.08, 0, H - 0.08, D / 2 + 0.32), FASCIA));     // front fascia band
  parts.push(colorize(box(W - 0.6, 0.10, 0.40, 0, 0.50, -D / 2 + 0.46), BENCH));          // bench seat
  parts.push(colorize(box(W - 0.6, 0.42, 0.07, 0, 0.74, -D / 2 + 0.30), BENCH));          // bench back
  for (const sx of [-(W / 2 - 0.7), 0, (W / 2 - 0.7)]) parts.push(colorize(box(0.07, 0.5, 0.36, sx, 0.25, -D / 2 + 0.46), 0x6f5436)); // bench legs
  parts.push(colorize(box(1.1, 0.6, 0.05, W / 2 - 0.72, 1.55, -D / 2 + 0.06), BOARD));    // route/info board
  return safeMerge(parts);
}

/** Perpendicular-offset candidates either side of a surveyed avenue spine. */
function spineShelterCandidates(id, offset) {
  const pts = roadGamePts(id);
  const out = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i + 1];
    let tx = b.x - a.x, tz = b.z - a.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
    const px = -tz, pz = tx;                                    // perpendicular
    for (const sgn of [1, -1]) {
      const x = pts[i].x + px * sgn * offset, z = pts[i].z + pz * sgn * offset;
      const nx = -px * sgn, nz = -pz * sgn;                    // open side faces the road
      out.push({ x, z, yaw: Math.atan2(nx, nz) });
    }
  }
  return out;
}

function buildBusShelters(ctx, ti, clear, sampler) {
  if (ti < 1) return 0;
  const want = [0, 2, 3, 3][ti];
  if (want <= 0) return 0;
  // Scan BOTH central avenue spines and keep clear, road-adjacent, well-spaced
  // pockets (open side faces the carriageway). Off-road so NPC routing is free.
  const offset = 9.5, minSep = 46;
  const cands = spineShelterCandidates('road_gate_admin_library_gajjar_spine', offset)
    .concat(spineShelterCandidates('road_main_gate_to_bhabha_straight', offset));
  const placed = [];
  for (let i = 0; i < cands.length && placed.length < want; i++) {
    const c = cands[i];
    if (!clear(c.x, c.z, 2.4)) continue;
    const rd = roadDist(c.x, c.z);
    if (rd < 5 || rd > 13) continue;                           // near the road but not on it
    let spaced = true;
    for (let j = 0; j < placed.length; j++) { if (Math.hypot(c.x - placed[j].x, c.z - placed[j].z) < minSep) { spaced = false; break; } }
    if (!spaced) continue;
    placed.push(c);
  }
  if (!placed.length) return 0;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.12 });
  addInstances(ctx.group, busShelterGeom(), mat, placed, sampler, 'svnitBusShelters', ti >= 3);
  return placed.length;
}

// ===========================================================================
// 3. ORNAMENTAL FENCED GARDEN (grill railings + masonry piers) — admin garden
// ===========================================================================
function railBayGeom(spacing) {
  const RAIL = 0x21539b, PICKET = 0x9fbce6;          // institute-blue rails, pale pickets
  const parts = [];
  parts.push(colorize(box(0.06, 0.07, spacing, 0, 0.92, 0), RAIL));   // top rail (tiles in z)
  parts.push(colorize(box(0.05, 0.05, spacing, 0, 0.55, 0), RAIL));   // mid rail
  const np = 6;
  for (let j = 0; j < np; j++) {
    const z = -spacing * 0.5 + (j + 0.5) * (spacing / np);
    parts.push(colorize(box(0.035, 0.86, 0.035, 0, 0.50, z), PICKET));
  }
  return safeMerge(parts);
}

function pierGeom() {
  const STONE = 0xb8b0a0, CAP = 0x8b95a0;
  return safeMerge([
    colorize(box(0.42, 1.30, 0.42, 0, 0.65, 0), STONE),
    colorize(box(0.54, 0.12, 0.54, 0, 1.32, 0), CAP),
    colorize(box(0.16, 0.16, 0.16, 0, 1.46, 0), CAP),   // small finial
  ]);
}

/** Lay railing bays + piers around a rect, leaving gaps at the given mid-edge
 *  openings ('s','n','e','w'). Bays/piers are clearance + road filtered. */
function fenceRect(rect, spacing, gaps, clear, railOut, pierOut) {
  const x0 = rect.x - rect.w / 2, x1 = rect.x + rect.w / 2;
  const z0 = rect.z - rect.d / 2, z1 = rect.z + rect.d / 2;
  const gap = new Set(gaps || []);
  const edges = [
    { dir: 'x', a: { x: x0, z: z0 }, b: { x: x1, z: z0 }, side: 's', yaw: HALF_PI },
    { dir: 'x', a: { x: x0, z: z1 }, b: { x: x1, z: z1 }, side: 'n', yaw: HALF_PI },
    { dir: 'z', a: { x: x0, z: z0 }, b: { x: x0, z: z1 }, side: 'w', yaw: 0 },
    { dir: 'z', a: { x: x1, z: z0 }, b: { x: x1, z: z1 }, side: 'e', yaw: 0 },
  ];
  for (const ed of edges) {
    const dx = ed.b.x - ed.a.x, dz = ed.b.z - ed.a.z, L = Math.hypot(dx, dz);
    const n = Math.max(1, Math.round(L / spacing));
    const step = L / n, ux = dx / L, uz = dz / L;
    const gapHalf = gap.has(ed.side) ? step * 1.1 : 0;     // skip ~2 bays for an opening
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) * step;
      if (gapHalf > 0 && Math.abs(t - L * 0.5) < gapHalf) continue;
      const cx = ed.a.x + ux * t, cz = ed.a.z + uz * t;
      if (!clear(cx, cz, 0.6) || roadDist(cx, cz) < 3.0) continue;
      railOut.push({ x: cx, z: cz, yaw: ed.yaw });
    }
  }
  // corner + gap-flank piers
  const corners = [{ x: x0, z: z0 }, { x: x1, z: z0 }, { x: x0, z: z1 }, { x: x1, z: z1 }];
  for (const c of corners) { if (clear(c.x, c.z, 0.7) && roadDist(c.x, c.z) > 2.5) pierOut.push({ x: c.x, z: c.z, yaw: 0 }); }
  for (const ed of edges) {
    if (!gap.has(ed.side)) continue;
    const mx = (ed.a.x + ed.b.x) * 0.5, mz = (ed.a.z + ed.b.z) * 0.5;
    const ux = (ed.b.x - ed.a.x) / Math.max(1e-3, Math.hypot(ed.b.x - ed.a.x, ed.b.z - ed.a.z));
    const uz = (ed.b.z - ed.a.z) / Math.max(1e-3, Math.hypot(ed.b.x - ed.a.x, ed.b.z - ed.a.z));
    for (const s of [-1, 1]) {
      const px = mx + ux * s * spacing * 1.1, pz = mz + uz * s * spacing * 1.1;
      if (clear(px, pz, 0.7) && roadDist(px, pz) > 2.5) pierOut.push({ x: px, z: pz, yaw: 0 });
    }
  }
}

function buildGardenRailings(ctx, ti, clear, sampler) {
  if (ti < 1) return 0;
  const spacing = [2.6, 2.4, 2.2, 2.2][ti];
  const ag = ZONES.adminGarden;
  if (!ag || !ag.w) return 0;
  const rails = [], piers = [];
  // fence the Main Administrative Garden; open the south edge toward the core.
  fenceRect({ x: ag.x, z: ag.z, w: ag.w, d: ag.d }, spacing, ['s'], clear, rails, piers);
  if (!rails.length && !piers.length) return 0;
  const railMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.45 });
  const pierMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 });
  addInstances(ctx.group, railBayGeom(spacing), railMat, rails, sampler, 'svnitGardenRailings', false);
  addInstances(ctx.group, pierGeom(), pierMat, piers, sampler, 'svnitGardenPiers', ti >= 3);
  return rails.length + piers.length;
}

// ===========================================================================
// 4. DRINKING-WATER POSTS (piaos) — tiled tank + tap wall + small shade roof
// ===========================================================================
function piaoGeom() {
  const TILE = 0x3f86b0, WALL = 0xd8d1c0, ROOF = 0x9c5733, POST = 0x8d9298, TAP = 0xb6bcc4, STEP = 0xb3ac9c;
  const parts = [];
  parts.push(colorize(box(1.9, 0.16, 1.1, 0, 0.08, 0), STEP));           // splash apron / step
  parts.push(colorize(box(1.6, 0.70, 0.8, 0, 0.51, 0.04), TILE));        // water trough/tank
  parts.push(colorize(box(1.62, 0.12, 0.82, 0, 0.90, 0.04), 0x2f6b8f));  // tank coping rim
  parts.push(colorize(box(1.6, 1.15, 0.12, 0, 0.74, -0.42), WALL));      // tap back wall
  for (const tx of [-0.5, 0, 0.5]) {
    parts.push(colorize(box(0.06, 0.06, 0.18, tx, 0.62, -0.30), TAP));   // tap spout
    parts.push(colorize(box(0.08, 0.10, 0.08, tx, 0.74, -0.40), TAP));   // tap body
  }
  for (const sx of [-0.85, 0.85]) parts.push(colorize(box(0.10, 1.75, 0.10, sx, 0.88, 0.45), POST)); // roof posts
  parts.push(colorize(box(2.05, 0.10, 1.25, 0, 1.78, 0.10), ROOF));      // shade roof
  parts.push(colorize(box(2.1, 0.10, 0.12, 0, 1.70, 0.74), 0x7d4427));   // roof front lip
  return safeMerge(parts);
}

function buildPiaos(ctx, ti, clear, sampler) {
  if (ti < 1) return 0;
  const want = [0, 4, 6, 8][ti];
  if (want <= 0) return 0;
  const C = ZONES.canteen, L = ZONES.library, S = ZONES.sacGround, G = ZONES.gym;
  const CR = ZONES.classRooms, DP = ZONES.deptPhysics;
  // campus-facing pockets near food / study / sports / hostels, offset just past
  // each footprint (+pad) so they never sit inside a building (ordered preference).
  const cand = [
    { x: C.x - C.w / 2 - 5, z: C.z + 4 },                    // canteen forecourt
    { x: L.x + L.w / 2 + 6, z: L.z + 6 },                    // central library east
    { x: S.x - S.w / 2 - 6, z: S.z },                        // SAC ground west (clear of athletics)
    { x: CR.x + CR.w / 2 + 6, z: CR.z - 6 },                 // class-room complex east
    { x: DP.x - DP.w / 2 - 6, z: DP.z + 6 },                 // Dept. of Physics west
    { x: G.x - G.w / 2 - 7, z: G.z },                        // gym west
    { x: HOSTELS[0].x - 44, z: HOSTELS[0].z },               // Vivekananda Bhavan forecourt
    { x: HOSTELS[2].x - 44, z: HOSTELS[2].z },               // Bhabha Bhavan forecourt
  ];
  const rng = (ctx && typeof ctx.rng === 'function') ? ctx.rng : Math.random;
  const placed = [];
  for (let i = 0; i < cand.length && placed.length < want; i++) {
    const c = cand[i];
    if (!clear(c.x, c.z, 2.0)) continue;
    if (roadDist(c.x, c.z) < 4.0) continue;
    placed.push({ x: c.x, z: c.z, yaw: rng() * TAU });
  }
  if (!placed.length) return 0;
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.08 });
  addInstances(ctx.group, piaoGeom(), mat, placed, sampler, 'svnitPiaos', false);
  return placed.length;
}

// ===========================================================================
// Public entry point (additive; each pass guarded so one failure can't abort the
// others or the world build).
// ===========================================================================
export function buildCampusCommons(scene, ctx) {
  const ti = tierIndex(ctx);
  const sampler = (ctx && ctx.terrainSampler) || ((x, z) => groundY(x, z));
  const clear = makeClearance(ctx, 1.4);
  const stats = { tier: (ctx.qualityManager && ctx.qualityManager.params && ctx.qualityManager.params.tier) || 'medium' };

  try { stats.walkwayBays = buildCoveredWalkways(ctx, ti, clear, sampler); } catch (e) { console.error('[svnit/commons] walkways failed', e); }
  try { stats.busShelters = buildBusShelters(ctx, ti, clear, sampler); } catch (e) { console.error('[svnit/commons] busShelters failed', e); }
  try { stats.gardenRail = buildGardenRailings(ctx, ti, clear, sampler); } catch (e) { console.error('[svnit/commons] railings failed', e); }
  try { stats.piaos = buildPiaos(ctx, ti, clear, sampler); } catch (e) { console.error('[svnit/commons] piaos failed', e); }

  try { console.log('[svnit/commons] built', stats); } catch (e) { /* console may be absent */ }
}

export default buildCampusCommons;
