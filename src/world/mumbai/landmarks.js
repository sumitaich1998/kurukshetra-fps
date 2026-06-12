/**
 * landmarks.js — Mumbai hero landmarks (fully procedural, bright daytime).
 *
 *   1. TAJ MAHAL PALACE HOTEL  (ZONES.taj)     — Indo-Saracenic luxury hotel:
 *      a large bulbous RIBBED RED Florentine dome on a windowed octagonal drum,
 *      four red corner cupolas (chhatris), a symmetrical cream/terracotta storeyed
 *      facade with instanced arched windows, continuous balcony galleries, a
 *      central projecting bay + ogee pediment over the grand arched entrance,
 *      projecting end wings, and a busy roofline of small pinnacles.
 *   2. GATEWAY OF INDIA        (ZONES.gateway)  — honey-basalt triumphal arch:
 *      a big pointed central archway (walkable) with a moulded archivolt, a
 *      prominent ribbed dome, four slender corner turrets, four small corner
 *      chhatris, rows of recessed arched windows, jharokha (jali) lattice screens,
 *      a crenellated parapet, plaza steps + two waving flags.
 *
 * MATERIALS: cream stone bodies use the shared CC0 marble PBR set (MumbaiMaterials),
 * the Gateway uses the CC0 concrete PBR set tinted to weathered honey-basalt; the
 * red domes/cupolas/gold finials keep their own (marble-textured) accent material.
 * Because the library materials/textures are shared singletons, tiling is baked
 * into the body UVs (world-space projection) so grain reads consistently across
 * large walls. Weathering vertex-colour tint is preserved (MeshStandardMaterial
 * supports vertexColors + map). Detail density is gated by qualityManager.params.tier.
 * No per-frame allocation. EXPORTS exactly buildLandmarks(scene, ctx).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import * as layoutMod from './layout.js';
import { MumbaiMaterials, MumbaiPBR } from './textures.js';

// ---- reusable temporaries (never allocate per-frame / per-instance) ----------
const _P = new THREE.Vector3();
const _Q = new THREE.Quaternion();
const _S = new THREE.Vector3();
const _M = new THREE.Matrix4();
const _Y = new THREE.Vector3(0, 1, 0);
const _DIR = new THREE.Vector3();   // build-time strut/cable orientation

// ---- warm daytime palette ----------------------------------------------------
const COL = {
  cream:     0xe8d7b0,
  creamLt:   0xf3e8cc,
  creamWarm: 0xddc398,
  terracotta:0xc2693f,
  terraDk:   0x9d4f2e,
  domeRed:   0xa83b29,
  domeRedDk: 0x7f2b1d,
  gold:      0xc9a23a,
  glass:     0x10161d,
  basalt:    0xc4a35d,
  basaltLt:  0xdcc488,
  basaltDk:  0x8f7338,
  step:      0xcbbe9a,
  poleGrey:  0x8a8f96,
  saffron:   0xff9933,
  white:     0xf5f5f0,
  green:     0x138808,
  // — extended palette for the new landmarks —
  bridge:    0xc3c7ca,   // sea-link concrete
  bridgeLt:  0xd7dbde,
  bridgeDk:  0x9aa0a4,   // steel cables
  buff:      0xccb487,   // Rajabai Kurla-stone buff
  buffLt:    0xe2d4ab,
  buffDk:    0xa68f5e,
  clock:     0x20242a,
  water:     0x2f6b74,
  // — Haji Ali Dargah (offshore white-marble mosque) —
  hajiWhite:   0xeae4d6,
  hajiWhiteLt: 0xf2eee4,
  hajiGreen:   0x2f7d52, // signature green minaret bands / caps
  hajiGreenDk: 0x1f6a45,
  signGreen:   0x1f7a52, // signage board
};

const TIER_RANK = { low: 0, medium: 1, high: 2, ultra: 3 };
function tierIndex(t) { const r = TIER_RANK[t]; return r === undefined ? 1 : r; }

// Cheap deterministic hash for build-time vertex mottling.
function hash3(x, y, z) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

// Bake vertex colour with optional ground-grime gradient + subtle mottling +
// monsoon rain-STREAK darkening (vertical grime columns running down the walls,
// the signature look of weathered Mumbai stone — texture-independent so it reads
// even if a CC0 map fails to load). Geometry is made merge-compatible
// (non-indexed, position/normal/uv/color).
function applyVColor(geo, hex, dirt, mottle, dirtTopY, streak) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const base = new THREE.Color(hex);
  const pos = g.attributes.position, n = pos.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    let f = 1;
    if (dirt > 0) f -= dirt * Math.max(0, Math.min(1, (dirtTopY - y) / dirtTopY));
    if (mottle > 0) f += (hash3(x * 0.6, y * 0.6, z * 0.6) - 0.5) * mottle;
    if (streak > 0) {
      // narrow vertical grime columns keyed off the x/z position, fading with
      // height so streaks "run down" from ledges (stronger lower on the wall).
      const colId = hash3(Math.floor(x * 1.7) * 0.5, 0, Math.floor(z * 1.7) * 0.5);
      if (colId > 0.58) {
        const run = Math.max(0, Math.min(1, (dirtTopY - y) / dirtTopY));
        f -= streak * (colId - 0.58) * 2.4 * (0.35 + 0.65 * run);
      }
    }
    if (f < 0.58) f = 0.58; else if (f > 1.12) f = 1.12;
    arr[i * 3] = base.r * f; arr[i * 3 + 1] = base.g * f; arr[i * 3 + 2] = base.b * f;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}
const painted = (geo, hex) => applyVColor(geo, hex, 0, 0.03, 8, 0);                       // flat-ish (instanced units)
const tint = (geo, hex, dirt = 0.16, top = 9, streak = 0.1) => applyVColor(geo, hex, dirt, 0.055, top, streak); // weathered masses

// Set instance transforms (uniform scale + Y rotation) from a flat list.
function fillInstanced(mesh, list) {
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    _P.set(o.x, o.y, o.z);
    _Q.setFromAxisAngle(_Y, o.ry || 0);
    const s = o.s || 1;
    _S.set(s, s, s);
    _M.compose(_P, _Q, _S);
    mesh.setMatrixAt(i, _M);
  }
  mesh.instanceMatrix.needsUpdate = true;
  mesh.frustumCulled = false; // small localized clusters — skip per-mesh culling
}

// Project world/local-space UVs onto a merged body so a SHARED (singleton) stone
// texture tiles at a believable, consistent grain (~one image per `metersPerTile`
// metres) across both large walls and small trims — instead of one stretched 0..1
// image per face. `texRepeat` folds in the texture's own (global) .repeat so the
// final on-wall scale is independent of it.
function worldUV(geo, metersPerTile, texRepeat) {
  const k = 1 / (metersPerTile * (texRepeat || 1));
  const pos = geo.attributes.position, nor = geo.attributes.normal, n = pos.count;
  const uv = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const ax = Math.abs(nor.getX(i)), ay = Math.abs(nor.getY(i)), az = Math.abs(nor.getZ(i));
    let u, v;
    if (ay >= ax && ay >= az) { u = x; v = z; }       // horizontal faces -> XZ
    else if (ax >= az) { u = z; v = y; }              // X-facing -> ZY
    else { u = x; v = y; }                            // Z-facing -> XY
    uv[i * 2] = u * k; uv[i * 2 + 1] = v * k;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}
const texRepeatOf = (m) => (m && m.map && m.map.repeat ? (m.map.repeat.x || 1) : 1);
const stoneMaps = (m) => ({ map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap });

// Deepen the CC0 stone/marble carving + catch more sky IBL on capable tiers
// (HIGH/ULTRA). A pure material-property tweak — safe, and free on MEDIUM/LOW
// which keep the base relief. Returns the material for chaining.
function stoneRelief(mat, ti, base = 1.0) {
  const s = ti >= 3 ? base * 1.5 : ti >= 2 ? base * 1.25 : base;
  if (mat.normalMap) mat.normalScale = new THREE.Vector2(s, s);
  mat.envMapIntensity = ti >= 2 ? 1.12 : 1.0;
  return mat;
}

// Oriented cylinder strut between two points, baked into a merged body.
function strutGeo(ax, ay, az, bx, by, bz, r) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-3;
  const g = new THREE.CylinderGeometry(r, r, len, 6);
  _DIR.set(dx / len, dy / len, dz / len);
  _Q.setFromUnitVectors(_Y, _DIR);
  g.applyQuaternion(_Q);
  g.translate((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  return g;
}

// Orient a unit-cylinder cable instance between two points (build-time, no alloc churn).
function addCable(mesh, idx, ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-3;
  _DIR.set(dx / len, dy / len, dz / len);
  _Q.setFromUnitVectors(_Y, _DIR);
  _P.set((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
  _S.set(1, len, 1);
  _M.compose(_P, _Q, _S);
  mesh.setMatrixAt(idx, _M);
}

// Slim Victorian-Gothic corner pinnacle (base + shaft + spire).
function gothicPinnacleGeo() {
  const base = new THREE.BoxGeometry(0.8, 1.0, 0.8); base.translate(0, 0.5, 0);
  const sh = new THREE.CylinderGeometry(0.3, 0.4, 1.6, 6); sh.translate(0, 1.8, 0);
  const sp = new THREE.ConeGeometry(0.42, 2.6, 6); sp.translate(0, 3.9, 0);
  return mergeGeometries([painted(base, COL.buff), painted(sh, COL.buff), painted(sp, COL.buffDk)]);
}

// ---- bulbous, ribbed Florentine/onion dome (lathe profile + meridional ribs) -
// Base sits at local y=0 (radius ~R), apex at y=H. Returns an indexed geometry.
function ribbedDomeGeo(R, H, ribs, segs, ribAmp) {
  const cp = [
    [1.00, 0.00], [1.06, 0.05], [1.15, 0.13], [1.19, 0.23], [1.16, 0.34],
    [1.05, 0.45], [0.90, 0.55], [0.72, 0.66], [0.53, 0.76], [0.36, 0.85],
    [0.21, 0.92], [0.10, 0.97], [0.03, 1.00],
  ];
  const pts = cp.map((p) => new THREE.Vector2(p[0] * R, p[1] * H));
  const geo = new THREE.LatheGeometry(pts, segs);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 1e-4) {
      const f = 1 + ribAmp * Math.cos(ribs * Math.atan2(z, x));
      pos.setX(i, x * f); pos.setZ(i, z * f);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();
  return geo;
}

// Ornate finial: collar + rod + stacked balls + spike (indexed). Painted gold.
function finialGeo(scale) {
  const collar = new THREE.CylinderGeometry(0.45 * scale, 0.55 * scale, 0.3 * scale, 8); collar.translate(0, 0.15 * scale, 0);
  const rod = new THREE.CylinderGeometry(0.12 * scale, 0.18 * scale, 1.5 * scale, 6); rod.translate(0, 0.9 * scale, 0);
  const ball = new THREE.SphereGeometry(0.32 * scale, 8, 6); ball.translate(0, 1.8 * scale, 0);
  const ball2 = new THREE.SphereGeometry(0.2 * scale, 8, 6); ball2.translate(0, 2.25 * scale, 0);
  const tip = new THREE.ConeGeometry(0.1 * scale, 0.6 * scale, 6); tip.translate(0, 2.75 * scale, 0);
  return mergeGeometries([collar, rod, ball, ball2, tip]);
}

// Small Indo-Saracenic roofline pinnacle (base + neck + red bulb + gold spike).
function pinnacleGeo() {
  const parts = [];
  const base = new THREE.BoxGeometry(0.9, 0.6, 0.9); base.translate(0, 0.3, 0); parts.push(painted(base, COL.creamLt));
  const neck = new THREE.CylinderGeometry(0.32, 0.45, 1.4, 6); neck.translate(0, 1.3, 0); parts.push(painted(neck, COL.cream));
  const bulb = new THREE.SphereGeometry(0.42, 8, 6); bulb.scale(1, 1.25, 1); bulb.translate(0, 2.3, 0); parts.push(painted(bulb, COL.domeRed));
  const tip = new THREE.ConeGeometry(0.12, 0.8, 6); tip.translate(0, 3.1, 0); parts.push(painted(tip, COL.gold));
  return mergeGeometries(parts);
}

// ---- arched window unit (faces +Z, base at y=0, opening centred on x=0) ------
const WIN_W = 1.7;
const WIN_STRAIGHT = 2.0;
const WIN_R = WIN_W / 2;

function buildWindowFrameGeo() {
  const t = 0.16, dpt = 0.3, proud = 0.05;
  const jL = new THREE.BoxGeometry(t, WIN_STRAIGHT, dpt); jL.translate(-WIN_R, WIN_STRAIGHT / 2, proud);
  const jR = new THREE.BoxGeometry(t, WIN_STRAIGHT, dpt); jR.translate(WIN_R, WIN_STRAIGHT / 2, proud);
  const sill = new THREE.BoxGeometry(WIN_W + 0.5, 0.18, dpt + 0.12); sill.translate(0, 0, proud + 0.04);
  const arch = new THREE.TorusGeometry(WIN_R, t * 0.6, 3, 9, Math.PI); arch.translate(0, WIN_STRAIGHT, proud);
  const hood = new THREE.TorusGeometry(WIN_R + 0.16, t * 0.5, 3, 9, Math.PI); hood.translate(0, WIN_STRAIGHT, proud - 0.02); // drip hood
  const key = new THREE.BoxGeometry(0.24, 0.36, dpt + 0.06); key.translate(0, WIN_STRAIGHT + WIN_R + 0.1, proud + 0.01);
  return mergeGeometries([jL, jR, sill, arch, hood, key]);
}

function buildWindowGlassGeo() {
  const w = WIN_W - 0.18, r = w / 2, h = WIN_STRAIGHT - 0.05;
  const s = new THREE.Shape();
  s.moveTo(-r, 0.16); s.lineTo(-r, h); s.absarc(0, h, r, Math.PI, 0, true); s.lineTo(r, 0.16); s.lineTo(-r, 0.16);
  const g = new THREE.ShapeGeometry(s, 7);
  g.translate(0, 0, -0.07);
  return g;
}

// Bake a framed, recessed arched window straight into a body parts[] list
// (stone frame + dark glass), transformed to (cx,cy,cz) facing outward at ry.
function bakeWindow(parts, cx, cy, cz, ry, w, h, frameCol, glassCol) {
  const r = w / 2, t = 0.14, dpt = 0.32;
  const place = (geo, col) => { geo.rotateY(ry); geo.translate(cx, cy, cz); parts.push(painted(geo, col)); };
  const s = new THREE.Shape();
  s.moveTo(-r + 0.06, 0.06); s.lineTo(-r + 0.06, h); s.absarc(0, h, r - 0.06, Math.PI, 0, true); s.lineTo(r - 0.06, 0.06); s.lineTo(-r + 0.06, 0.06);
  const glass = new THREE.ShapeGeometry(s, 6); glass.translate(0, 0, -0.1); place(glass, glassCol);
  const jL = new THREE.BoxGeometry(t, h, dpt); jL.translate(-r, h / 2, 0.04); place(jL, frameCol);
  const jR = new THREE.BoxGeometry(t, h, dpt); jR.translate(r, h / 2, 0.04); place(jR, frameCol);
  const sill = new THREE.BoxGeometry(w + 0.4, 0.16, dpt + 0.06); sill.translate(0, 0, 0.06); place(sill, frameCol);
  const arch = new THREE.TorusGeometry(r, t * 0.6, 3, 8, Math.PI); arch.translate(0, h, 0.04); place(arch, frameCol);
}

// Projecting balcony with balustrade (faces +Z, floor line at y=0).
function buildBalconyGeo() {
  const W = WIN_W + 1.5;
  const slab = new THREE.BoxGeometry(W, 0.22, 1.15); slab.translate(0, 0, 0.5);
  const front = new THREE.BoxGeometry(W, 0.6, 0.14); front.translate(0, 0.4, 1.02);
  const sL = new THREE.BoxGeometry(0.14, 0.6, 1.0); sL.translate(-W / 2 + 0.07, 0.4, 0.55);
  const sR = new THREE.BoxGeometry(0.14, 0.6, 1.0); sR.translate(W / 2 - 0.07, 0.4, 0.55);
  const rail = new THREE.BoxGeometry(W, 0.12, 0.22); rail.translate(0, 0.74, 1.0);
  const bal = [];
  for (let i = -2; i <= 2; i++) { const b = new THREE.BoxGeometry(0.1, 0.55, 0.1); b.translate(i * (W / 5.2), 0.4, 1.02); bal.push(b); }
  return mergeGeometries([slab, front, sL, sR, rail, ...bal]);
}

// Corner cupola (chhatri): plinth + columns + small drum + red ribbed dome.
function buildChhatriGeo(seg) {
  const parts = [];
  const base = new THREE.CylinderGeometry(2.7, 3.0, 0.7, 8); base.translate(0, 0.35, 0); parts.push(painted(base, COL.creamLt));
  const plat = new THREE.CylinderGeometry(2.4, 2.4, 0.3, 8); plat.translate(0, 0.85, 0); parts.push(painted(plat, COL.cream));
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const col = new THREE.CylinderGeometry(0.17, 0.19, 2.8, 6); col.translate(Math.cos(a) * 2.0, 2.3, Math.sin(a) * 2.0);
    parts.push(painted(col, COL.cream));
  }
  const ent = new THREE.CylinderGeometry(2.5, 2.5, 0.45, 8); ent.translate(0, 3.9, 0); parts.push(painted(ent, COL.creamLt));
  const drum = new THREE.CylinderGeometry(2.0, 2.1, 1.0, 8); drum.translate(0, 4.55, 0); parts.push(painted(drum, COL.creamWarm));
  const dome = ribbedDomeGeo(2.15, 3.3, 10, seg, 0.05); dome.translate(0, 5.05, 0); parts.push(painted(dome, COL.domeRed));
  const fin = finialGeo(0.8); fin.translate(0, 8.2, 0); parts.push(painted(fin, COL.gold));
  return mergeGeometries(parts);
}

// Slender Gateway corner turret: base + shaft + bands + gallery + small dome.
function buildTurretGeo(seg) {
  const parts = [];
  const base = new THREE.CylinderGeometry(1.9, 2.1, 1.2, 8); base.translate(0, 0.6, 0); parts.push(painted(base, COL.basaltDk));
  const shaft = new THREE.CylinderGeometry(1.35, 1.6, 8.0, 8); shaft.translate(0, 5.2, 0); parts.push(painted(shaft, COL.basalt));
  for (const by of [3.2, 6.2]) { const band = new THREE.TorusGeometry(1.5, 0.16, 4, 8); band.rotateX(Math.PI / 2); band.translate(0, by, 0); parts.push(painted(band, COL.basaltLt)); }
  const gallery = new THREE.CylinderGeometry(1.85, 1.85, 0.55, 8); gallery.translate(0, 9.3, 0); parts.push(painted(gallery, COL.basaltLt));
  const drum = new THREE.CylinderGeometry(1.45, 1.55, 0.9, 8); drum.translate(0, 9.95, 0); parts.push(painted(drum, COL.basaltDk));
  const dome = ribbedDomeGeo(1.6, 2.7, 8, seg, 0.045); dome.translate(0, 10.4, 0); parts.push(painted(dome, COL.basaltLt));
  const fin = finialGeo(0.7); fin.translate(0, 13.1, 0); parts.push(painted(fin, COL.gold));
  return mergeGeometries(parts);
}

// Small honey ribbed dome on a drum (baked around the Gateway central dome).
function smallDomeGeo(seg) {
  const parts = [];
  const drum = new THREE.CylinderGeometry(1.3, 1.4, 1.0, 8); drum.translate(0, 0.5, 0); parts.push(painted(drum, COL.basaltDk));
  const dome = ribbedDomeGeo(1.45, 2.2, 8, seg, 0.045); dome.translate(0, 1.0, 0); parts.push(painted(dome, COL.basaltLt));
  const fin = finialGeo(0.5); fin.translate(0, 3.2, 0); parts.push(painted(fin, COL.gold));
  return mergeGeometries(parts);
}

// Slender white-marble MINARET (Haji Ali): base + shaft + green bands + gallery +
// green onion cap + gold finial. Vertex-coloured for an accent (white) material.
function buildMinaretGeo(seg) {
  const parts = [];
  const base = new THREE.CylinderGeometry(1.0, 1.2, 1.2, 10); base.translate(0, 0.6, 0); parts.push(painted(base, COL.hajiWhite));
  const shaft = new THREE.CylinderGeometry(0.7, 0.85, 9.0, 10); shaft.translate(0, 5.6, 0); parts.push(painted(shaft, COL.hajiWhiteLt));
  for (const by of [3.4, 6.6]) { const band = new THREE.TorusGeometry(0.8, 0.1, 4, 10); band.rotateX(Math.PI / 2); band.translate(0, by, 0); parts.push(painted(band, COL.hajiGreen)); }
  const gallery = new THREE.CylinderGeometry(1.05, 1.05, 0.5, 10); gallery.translate(0, 9.6, 0); parts.push(painted(gallery, COL.hajiWhite));
  const drum = new THREE.CylinderGeometry(0.7, 0.78, 0.8, 10); drum.translate(0, 10.2, 0); parts.push(painted(drum, COL.hajiWhiteLt));
  const dome = ribbedDomeGeo(0.85, 1.7, 8, seg, 0.04); dome.translate(0, 10.6, 0); parts.push(painted(dome, COL.hajiGreen));
  const fin = finialGeo(0.45); fin.translate(0, 12.5, 0); parts.push(painted(fin, COL.gold));
  return mergeGeometries(parts);
}

// Procedural jali (lattice) alpha texture: stone with ornate diamond perforations.
function makeJaliTexture() {
  if (typeof document === 'undefined') return null;
  const s = 256;
  const cv = document.createElement('canvas'); cv.width = cv.height = s;
  const c = cv.getContext('2d');
  c.fillStyle = '#ffffff'; c.fillRect(0, 0, s, s);
  c.fillStyle = '#000000';
  const cells = 6, step = s / cells, r = step * 0.36;
  const dia = (x, y, rr) => { c.beginPath(); c.moveTo(x, y - rr); c.lineTo(x + rr, y); c.lineTo(x, y + rr); c.lineTo(x - rr, y); c.closePath(); c.fill(); };
  for (let i = 0; i < cells; i++) for (let j = 0; j < cells; j++) {
    dia((i + 0.5) * step, (j + 0.5) * step, r);
    dia(i * step, j * step, r * 0.45);
  }
  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2.5, 3);
  tex.needsUpdate = true;
  return tex;
}

// Indian tricolour bands via vertex colours (plane height ~1.6 → y in ±0.8).
function paintTricolor(geo) {
  const pos = geo.attributes.position, n = pos.count;
  const arr = new Float32Array(n * 3);
  const sf = new THREE.Color(COL.saffron), wh = new THREE.Color(COL.white), gr = new THREE.Color(COL.green);
  for (let i = 0; i < n; i++) {
    const y = pos.getY(i);
    const c = y > 0.27 ? sf : (y < -0.27 ? gr : wh);
    arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

// =============================================================================
// SHARED LANDSCAPING — formal monument gardens (clipped hedges + terracotta
// planters with topiary) framing the Taj forecourt and the Gateway plaza, plus
// the Gateway's ceremonial bollard-and-chain barrier. Everything is instanced
// (hedge = 1 draw, planters = 2, bollards = 1, chains = 1), tier-gated (NONE on
// LOW), vegetation/clay varied via instanceColor, and pushed into the landmark's
// LOD "detail" bucket so it fades out with the rest of the fine detail. Ground
// height is sampled per item so nothing floats. Build-time only (no per-frame
// allocation). ALL placements use the module-shared _P/_Q/_S/_M scratch.
// =============================================================================
function buildLandscaping(ctx, ti, hedgeRuns, planterPts, detailArr) {
  if (ti < 1) return;                                    // none on LOW
  const group = ctx.group;
  const sample = ctx.terrainSampler || ((x, z) => layoutMod.groundY(x, z));
  const foliageMat = MumbaiPBR.hedge();                  // shared canopy (hedges + topiary)
  const potMat = MumbaiPBR.terracotta();                 // shared clay (planters)
  const col = new THREE.Color();

  // ---- clipped hedges: chop each run into slightly jittered bushes (bumpy top) ----
  const bushStep = ti >= 2 ? 1.35 : 1.75;
  const bushes = [];
  for (const run of (hedgeRuns || [])) {
    const dx = run.x1 - run.x0, dz = run.z1 - run.z0;
    const len = Math.hypot(dx, dz);
    if (len < 0.4) continue;
    const n = Math.max(1, Math.round(len / bushStep));
    const yaw = Math.atan2(dx, dz);
    const hh = run.h || 1.5, th = run.thick || 0.95;
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const x = run.x0 + dx * t, z = run.z0 + dz * t;
      const j = hash3(x * 0.7, 3.1, z * 0.7);
      bushes.push({ x, y: sample(x, z) - 0.05, z, yaw, sx: th * (0.9 + j * 0.24), sy: hh * (0.84 + j * 0.32), sz: (len / n) * 1.16, g: 0.82 + j * 0.34 });
    }
  }
  if (bushes.length) {
    const bg = new THREE.BoxGeometry(1, 1, 1); bg.translate(0, 0.5, 0);
    const bm = new THREE.InstancedMesh(bg, foliageMat, bushes.length);
    bm.name = 'landGardenHedge'; bm.castShadow = false; bm.receiveShadow = true; bm.frustumCulled = false;
    bm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < bushes.length; i++) {
      const b = bushes[i];
      _P.set(b.x, b.y, b.z); _Q.setFromAxisAngle(_Y, b.yaw); _S.set(b.sx, b.sy, b.sz);
      _M.compose(_P, _Q, _S); bm.setMatrixAt(i, _M);
      col.setRGB(0.80 * b.g, 0.92 * b.g, 0.74 * b.g); bm.setColorAt(i, col);   // near-white tint -> green variation
    }
    bm.instanceMatrix.needsUpdate = true; if (bm.instanceColor) bm.instanceColor.needsUpdate = true;
    group.add(bm); detailArr.push(bm);
  }

  // ---- terracotta planters + topiary balls ----
  if (planterPts && planterPts.length) {
    const potG = new THREE.CylinderGeometry(0.58, 0.42, 0.85, 10); potG.translate(0, 0.42, 0);
    const ballG = new THREE.IcosahedronGeometry(0.66, 1);
    const pm = new THREE.InstancedMesh(potG, potMat, planterPts.length);
    const lm = new THREE.InstancedMesh(ballG, foliageMat, planterPts.length);
    pm.name = 'landPlanters'; lm.name = 'landTopiary';
    for (const m of [pm, lm]) { m.castShadow = false; m.frustumCulled = false; m.instanceMatrix.setUsage(THREE.StaticDrawUsage); }
    pm.receiveShadow = true;
    for (let i = 0; i < planterPts.length; i++) {
      const p = planterPts[i]; const gy = sample(p.x, p.z); const j = hash3(p.x, 7.3, p.z);
      _P.set(p.x, gy, p.z); _Q.identity(); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); pm.setMatrixAt(i, _M);
      col.setRGB(0.95 + j * 0.08, 0.9, 0.86); pm.setColorAt(i, col);
      _P.set(p.x, gy + 1.0, p.z); _S.set(1, 0.92, 1); _M.compose(_P, _Q, _S); lm.setMatrixAt(i, _M);
      const g = 0.82 + j * 0.34; col.setRGB(0.80 * g, 0.92 * g, 0.74 * g); lm.setColorAt(i, col);
    }
    pm.instanceMatrix.needsUpdate = true; lm.instanceMatrix.needsUpdate = true;
    if (pm.instanceColor) pm.instanceColor.needsUpdate = true; if (lm.instanceColor) lm.instanceColor.needsUpdate = true;
    group.add(pm); group.add(lm); detailArr.push(pm, lm);
  }
}

// Gateway ceremonial barrier: short iron BOLLARDS ringing the monument plaza with
// swag CHAINS strung between them (chains HIGH/ULTRA only). One instanced bollard
// draw + one instanced chain draw; both pushed into the LOD detail bucket.
function buildGatewayBollards(ctx, ti, cx, cz, detailArr) {
  if (ti < 1) return;
  const group = ctx.group;
  const sample = ctx.terrainSampler || ((x, z) => layoutMod.groundY(x, z));
  const Wz = 24, Dx = 18;                                  // gateway footprint (matches buildGateway)
  const off = 2.2;
  const hx = Dx / 2 + off, hz = Wz / 2 + off;
  // Ring perimeter, skipping the sea (-X) front where the plaza steps descend.
  const pts = [];
  const stepZ = ti >= 2 ? 2.6 : 3.4;
  // landward (+X) face
  for (let z = -hz; z <= hz; z += stepZ) pts.push({ x: cx + hx, z: cz + z });
  // two side faces (north/south), from the +X corner toward the sea, stopping short of the front
  for (const sgnZ of [-1, 1]) for (let x = hx; x >= -hx * 0.35; x -= stepZ) pts.push({ x: cx + x, z: cz + sgnZ * hz });
  // bollard = squat tapered post + ball cap (merged, vertex-coloured dark iron)
  const post = new THREE.CylinderGeometry(0.13, 0.17, 0.85, 8); post.translate(0, 0.425, 0);
  const cap = new THREE.SphereGeometry(0.16, 8, 6); cap.translate(0, 0.9, 0);
  const bollGeo = mergeGeometries([painted(post, 0x2b2e31), painted(cap, 0x222528)]);
  const ironMat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.5, metalness: 0.62, envMapIntensity: ti >= 2 ? 1.1 : 0.9 });
  const bm = new THREE.InstancedMesh(bollGeo, ironMat, pts.length);
  bm.name = 'gatewayBollards'; bm.castShadow = false; bm.receiveShadow = false; bm.frustumCulled = false;
  bm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  for (let i = 0; i < pts.length; i++) { const p = pts[i]; _P.set(p.x, sample(p.x, p.z), p.z); _Q.identity(); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); bm.setMatrixAt(i, _M); }
  bm.instanceMatrix.needsUpdate = true;
  group.add(bm); detailArr.push(bm);

  // swag chains between consecutive posts on the SAME face (HIGH/ULTRA only).
  if (ti >= 2) {
    const links = [];
    const flush = (arr) => { for (let k = 0; k < arr.length - 1; k++) links.push([arr[k], arr[k + 1]]); };
    const land = []; for (let z = -hz; z <= hz; z += stepZ) land.push({ x: cx + hx, z: cz + z }); flush(land);
    for (const sgnZ of [-1, 1]) { const run = []; for (let x = hx; x >= -hx * 0.35; x -= stepZ) run.push({ x: cx + x, z: cz + sgnZ * hz }); flush(run); }
    if (links.length) {
      const chainGeo = new THREE.CylinderGeometry(0.035, 0.035, 1, 5);
      const chains = new THREE.InstancedMesh(chainGeo, ironMat, links.length);
      chains.name = 'gatewayChains'; chains.castShadow = false; chains.frustumCulled = false;
      chains.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const cIron = new THREE.Color(0x33363a);
      for (let i = 0; i < links.length; i++) {
        const a = links[i][0], b = links[i][1];
        const ay = sample(a.x, a.z) + 0.62, by = sample(b.x, b.z) + 0.62;
        // slight sag: drop the midpoint via a 2-bone? keep one straight link a touch low.
        addCable(chains, i, a.x, ay - 0.12, a.z, b.x, by - 0.12, b.z);
        chains.setColorAt(i, cIron);
      }
      chains.instanceMatrix.needsUpdate = true; if (chains.instanceColor) chains.instanceColor.needsUpdate = true;
      group.add(chains); detailArr.push(chains);
    }
  }
}

// =============================================================================
// PUBLIC ENTRY
// =============================================================================
export function buildLandmarks(scene, ctx) {
  const L = ctx.layout || layoutMod;
  const sample = ctx.terrainSampler || ((x, z) => L.groundY(x, z));
  const ti = tierIndex(ctx.qualityManager && ctx.qualityManager.params && ctx.qualityManager.params.tier);
  const lod = [];
  buildTaj(ctx, L, sample, ti, lod);
  buildGateway(ctx, L, sample, ti, lod);
  buildSeaLink(ctx, L, sample, ti, lod);
  buildRajabai(ctx, L, sample, ti, lod);
  buildHajiAli(ctx, L, sample, ti, lod);
  installLOD(scene, ctx, ti, lod);
}

// ---- distance LOD: throttled, hysteresis-gated visibility of fine detail -----
// Far away we keep only the big silhouettes (bodies + main domes + arch); closer
// in we restore the fine instanced detail (windows/jali/balconies/pinnacles), and
// closest the cupolas/turrets. Keep-radii grow with tier so HIGH/ULTRA hold detail
// much farther out. Cheap (throttled ~4 Hz), camera found via the scene graph,
// hysteresis avoids popping, and there is zero per-frame allocation.
function installLOD(scene, ctx, ti, lod) {
  if (!ctx || typeof ctx.addUpdater !== 'function' || !lod.length) return;
  const rDetail = [120, 190, 300, 440][ti] || 190;   // fine detail kept within this radius
  const rCupola = [220, 320, 500, 700][ti] || 320;   // cupolas/turrets kept within this radius
  const mD = 36, mC = 60;                             // hysteresis margins
  for (let i = 0; i < lod.length; i++) {
    const e = lod[i];
    e.dIn2 = rDetail * rDetail; e.dOut2 = (rDetail + mD) * (rDetail + mD);
    e.cIn2 = rCupola * rCupola; e.cOut2 = (rCupola + mC) * (rCupola + mC);
    e.sD = 1; e.sC = 1;
  }
  const setVis = (arr, v) => { for (let i = 0; i < arr.length; i++) if (arr[i]) arr[i].visible = v; };
  let cam = null, accum = 1e3;                        // large => evaluate on the first tick
  ctx.addUpdater((dt) => {
    accum += (dt > 0 && dt < 0.5) ? dt : 0.016;
    if (accum < 0.25) return;
    accum = 0;
    if (!cam) cam = scene.getObjectByProperty('isCamera', true);
    if (!cam) return;
    const cxp = cam.position.x, czp = cam.position.z;
    for (let k = 0; k < lod.length; k++) {
      const e = lod[k];
      const dx = e.cx - cxp, dz = e.cz - czp, d2 = dx * dx + dz * dz;
      if (e.sD) { if (d2 > e.dOut2) { setVis(e.detail, false); e.sD = 0; } }
      else if (d2 < e.dIn2) { setVis(e.detail, true); e.sD = 1; }
      if (e.sC) { if (d2 > e.cOut2) { setVis(e.cupola, false); e.sC = 0; } }
      else if (d2 < e.cIn2) { setVis(e.cupola, true); e.sC = 1; }
    }
  });
}

// =============================================================================
// 1) TAJ MAHAL PALACE HOTEL
// =============================================================================
function buildTaj(ctx, L, sample, ti, lod) {
  const Z = L.ZONES.taj;          // { x:70, z:-360, w:90, d:60 }
  const cx = Z.x, cz = Z.z;
  const D = Z.w - 4;              // depth along X (sea<->land)
  const W = Z.d - 2;              // facade width along Z
  const halfD = D / 2, halfW = W / 2;
  const baseY = sample(cx, cz);

  const g = new THREE.Group(); g.name = 'taj'; g.position.set(cx, baseY, cz); ctx.group.add(g);
  const detail = [], cupola = [];  // LOD buckets: fine detail vs corner cupolas

  // ---- CC0 marble PBR material for the cream stone + accent/trim variants ----
  // Body uses a DEDICATED material (reusing the shared marble maps) so we get
  // deeper carved relief on HIGH/ULTRA without mutating the shared singleton that
  // city.js also relies on.
  const creamMat = MumbaiMaterials.marble({ extra: { vertexColors: true } });
  const mMaps = { map: creamMat.map, normalMap: creamMat.normalMap, roughnessMap: creamMat.roughnessMap };
  const stoneRep = texRepeatOf(creamMat);
  const bodyMat = stoneRelief(new THREE.MeshStandardMaterial({ ...mMaps, color: 0xece7dc, vertexColors: true, roughness: 0.72, metalness: 0.0 }), ti);
  const accentMat = stoneRelief(new THREE.MeshStandardMaterial({ ...mMaps, color: 0xffffff, vertexColors: true, roughness: 0.6, metalness: 0.06 }), ti); // red domes + gold
  const frameMat = new THREE.MeshStandardMaterial({ ...mMaps, color: COL.terracotta, roughness: 0.82, metalness: 0.0 });
  const balconyMat = new THREE.MeshStandardMaterial({ ...mMaps, color: COL.creamLt, roughness: 0.8, metalness: 0.0 });
  const glassMat = new THREE.MeshStandardMaterial({ color: COL.glass, roughness: 0.12, metalness: 0.0 });

  const groundH = 6.0, floorH = 4.2, floors = 7;
  const bodyTop = groundH + floors * floorH;   // roofline (local y)
  const parapetH = 2.0;
  const proj = 2.0;              // wing/bay projection (lands on footprint edge)
  const bayHalfZ = 8;           // central bay half-width (z)

  const parts = [];   // cream stone (textured marble + weathering vertex colours)
  const accent = [];  // red dome + gold finials/rings (own accent material)
  let geo;
  // plinth + base
  geo = new THREE.BoxGeometry(D + 4, 3.2, W + 4); geo.translate(0, -1.0, 0); parts.push(tint(geo, COL.terraDk, 0.18, 4));
  geo = new THREE.BoxGeometry(D + 2, 1.0, W + 2); geo.translate(0, 0.5, 0); parts.push(tint(geo, COL.terracotta, 0.18, 4));
  // main mass + warmer rusticated ground floor
  geo = new THREE.BoxGeometry(D, bodyTop, W); geo.translate(0, bodyTop / 2, 0); parts.push(tint(geo, COL.cream));
  geo = new THREE.BoxGeometry(D + 0.3, groundH, W + 0.3); geo.translate(0, groundH / 2, 0); parts.push(tint(geo, COL.creamWarm, 0.22, groundH));

  // horizontal storey string-courses
  for (let i = 1; i <= floors; i++) {
    const b = new THREE.BoxGeometry(D + 0.5, 0.35, W + 0.5); b.translate(0, groundH + (i - 1) * floorH, 0);
    parts.push(tint(b, COL.terracotta, 0.14, 8));
  }
  geo = new THREE.BoxGeometry(D + 1.4, 0.9, W + 1.4); geo.translate(0, bodyTop, 0); parts.push(tint(geo, COL.creamLt, 0.05, 6)); // cornice

  // perimeter parapet (4 walls, open centre so the roofscape reads)
  const pw = 0.5, py = bodyTop + 0.45 + parapetH / 2;
  for (const s of [1, -1]) {
    let pp = new THREE.BoxGeometry(D + 1.4, parapetH, pw); pp.translate(0, py, s * (halfW + 0.45)); parts.push(tint(pp, COL.creamLt, 0, 6));
    pp = new THREE.BoxGeometry(pw, parapetH, W + 1.4); pp.translate(s * (halfD + 0.45), py, 0); parts.push(tint(pp, COL.creamLt, 0, 6));
  }

  // continuous balcony galleries (the harbour-facing bands)
  const galleryFloors = ti === 0 ? [2] : [2, 5];
  for (const f of galleryFloors) addGallery(parts, groundH + f * floorH, halfD, halfW, D, W, 1.0);

  // projecting end wings (toward the harbour, -X)
  const wingZc = halfW - 6, wingSZ = 12;
  for (const sgn of [-1, 1]) {
    const wb = new THREE.BoxGeometry(proj, bodyTop + 1.0, wingSZ); wb.translate(-halfD - proj / 2, (bodyTop + 1.0) / 2, sgn * wingZc); parts.push(tint(wb, COL.cream));
    const wc = new THREE.BoxGeometry(proj + 1.0, 0.8, wingSZ + 1.0); wc.translate(-halfD - proj / 2, bodyTop + 0.9, sgn * wingZc); parts.push(tint(wc, COL.terracotta, 0, 6));
  }

  // central projecting bay + ogee pediment + entrance portico
  geo = new THREE.BoxGeometry(proj, bodyTop, bayHalfZ * 2); geo.translate(-halfD - proj / 2, bodyTop / 2, 0); parts.push(tint(geo, COL.creamLt));
  for (const sgn of [-1, 1]) { const q = new THREE.BoxGeometry(proj + 0.3, bodyTop, 0.6); q.translate(-halfD - proj / 2, bodyTop / 2, sgn * bayHalfZ); parts.push(tint(q, COL.terracotta, 0.12, 8)); } // quoins
  {
    const gw = bayHalfZ * 2 + 1.5, gh = 6.0;
    const ps = new THREE.Shape();
    ps.moveTo(-gw / 2, 0);
    ps.quadraticCurveTo(-gw / 2, gh * 0.66, -gw * 0.16, gh * 0.92);
    ps.quadraticCurveTo(0, gh * 1.06, gw * 0.16, gh * 0.92);
    ps.quadraticCurveTo(gw / 2, gh * 0.66, gw / 2, 0);
    ps.lineTo(-gw / 2, 0);
    const ped = new THREE.ExtrudeGeometry(ps, { depth: proj + 0.4, bevelEnabled: false, curveSegments: 8 });
    ped.rotateY(-Math.PI / 2); ped.translate(-halfD + 0.2, bodyTop, 0); parts.push(tint(ped, COL.cream, 0, 6));
    const tw = new THREE.ExtrudeGeometry(ps, { depth: 0.4, bevelEnabled: false, curveSegments: 8 });
    tw.rotateY(-Math.PI / 2); tw.translate(-halfD - proj - 0.2, bodyTop, 0); parts.push(tint(tw, COL.terracotta, 0, 6)); // pediment rim
    const pf = finialGeo(1.0); pf.translate(-halfD - proj / 2, bodyTop + gh, 0); accent.push(painted(pf, COL.gold));
  }
  const portH = groundH + 2.0;
  geo = new THREE.BoxGeometry(proj + 1.6, 0.7, bayHalfZ * 2 + 1.2); geo.translate(-halfD - proj - 0.3, portH, 0); parts.push(tint(geo, COL.terracotta, 0, 8)); // portico cornice

  // central tower + windowed octagonal drum + ribbed RED dome + finial
  const towerS = 22;
  geo = new THREE.BoxGeometry(towerS, 5.2, towerS); geo.translate(0, bodyTop + 2.1, 0); parts.push(tint(geo, COL.cream, 0, 6));
  const drumY = bodyTop + 4.0, drumH = 6.0, drumR = 10;
  geo = new THREE.CylinderGeometry(drumR, drumR, drumH, 8); geo.translate(0, drumY + drumH / 2, 0); parts.push(tint(geo, COL.creamLt, 0, 6));
  for (let i = 0; i < 8; i++) { const a = (i / 8) * Math.PI * 2; const pil = new THREE.BoxGeometry(0.5, drumH, 0.5); pil.translate(Math.cos(a) * drumR, drumY + drumH / 2, Math.sin(a) * drumR); parts.push(tint(pil, COL.creamWarm, 0, 6)); } // drum pilasters
  geo = new THREE.TorusGeometry(drumR + 0.25, 0.45, 4, 8); geo.rotateX(Math.PI / 2); geo.translate(0, drumY, 0); parts.push(tint(geo, COL.terracotta, 0, 6));
  geo = new THREE.TorusGeometry(drumR - 0.2, 0.5, 4, 16); geo.rotateX(Math.PI / 2); geo.translate(0, drumY + drumH, 0); accent.push(painted(geo, COL.gold));
  const domeSeg = ti === 0 ? 22 : ti === 1 ? 32 : ti === 2 ? 48 : 64;
  const domeY = drumY + drumH, domeH = 14.0;
  const dome = ribbedDomeGeo(drumR + 0.6, domeH, 16, domeSeg, 0.05); dome.translate(0, domeY, 0); accent.push(applyVColor(dome, COL.domeRed, 0, 0.07, 1, 0));
  const fin = finialGeo(2.6); fin.translate(0, domeY + domeH, 0); accent.push(painted(fin, COL.gold));
  // Florentine GOLD banding hugging the bulbous dome (HIGH/ULTRA only) — gold
  // trim rings at the equator + shoulders that catch the sky, baked into accent.
  if (ti >= 2) {
    const bands = [[0.23, 1.18, 0.30], [0.45, 1.04, 0.24], [0.66, 0.70, 0.18]];
    for (const b of bands) {
      const ring = new THREE.TorusGeometry((drumR + 0.6) * b[1], b[2], 4, 22);
      ring.rotateX(Math.PI / 2); ring.translate(0, domeY + domeH * b[0], 0);
      accent.push(painted(ring, COL.gold));
    }
  }

  // ---- extra cut-stone fidelity (all baked into the shared body -> no new draw
  // calls): corner quoin pilasters, rusticated ground-floor reveals, a dentil
  // course + parapet balustrade, and an entrance porte-cochère. The dense
  // per-block detail (quoin blocks / dentils / balusters) is HIGH/ULTRA-only so
  // MEDIUM keeps a lean vertex budget. ----
  {
    const qy0 = 0.2, qy1 = bodyTop - 0.4;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const qx = sx * (halfD + 0.15), qz = sz * (halfW + 0.15);
      const pil = new THREE.BoxGeometry(1.5, qy1 - qy0, 1.5); pil.translate(qx, (qy0 + qy1) / 2, qz);
      parts.push(tint(pil, COL.creamLt, 0.1, 9));
      if (ti >= 2) {                                   // alternating rusticated quoin blocks
        const n = Math.floor((qy1 - qy0) / 1.5);
        for (let i = 0; i < n; i += 2) { const b = new THREE.BoxGeometry(1.9, 1.0, 1.9); b.translate(qx, qy0 + i * 1.5 + 0.5, qz); parts.push(tint(b, COL.creamWarm, 0.12, 9)); }
      }
    }
    // Rusticated ground-floor reveals (a couple of recessed horizontal lines).
    for (let i = 1; i <= 2; i++) { const rb = new THREE.BoxGeometry(D + 0.5, 0.12, W + 0.5); rb.translate(0, groundH * (i / 3), 0); parts.push(tint(rb, COL.terraDk, 0.2, groundH)); }
    // Dentil course beneath the main cornice (HIGH/ULTRA only).
    if (ti >= 2) {
      const dy = bodyTop - 0.6, ds = 1.4;
      for (let x = -halfD + 0.7; x <= halfD - 0.7; x += ds) for (const s of [1, -1]) { const d = new THREE.BoxGeometry(0.6, 0.5, 0.5); d.translate(x, dy, s * (halfW + 0.5)); parts.push(tint(d, COL.creamLt, 0, 6)); }
      for (let z = -halfW + 0.7; z <= halfW - 0.7; z += ds) for (const s of [1, -1]) { const d = new THREE.BoxGeometry(0.5, 0.5, 0.6); d.translate(s * (halfD + 0.5), dy, z); parts.push(tint(d, COL.creamLt, 0, 6)); }
    }
    // Parapet balustrade — slim turned posts along the roof edge (HIGH/ULTRA only).
    if (ti >= 2) {
      const balY = bodyTop + 0.45, bs = 1.7;
      for (let x = -halfD + 0.8; x <= halfD - 0.8; x += bs) for (const s of [1, -1]) { const p = new THREE.CylinderGeometry(0.15, 0.17, parapetH * 0.8, 6); p.translate(x, balY + parapetH * 0.4, s * (halfW + 0.45)); parts.push(tint(p, COL.creamLt, 0, 6)); }
    }
    // Entrance porte-cochère: a flat canopy on four columns before the harbour bay.
    if (ti >= 1) {
      const cxp = -halfD - proj - 2.6, ctop = groundH - 0.5;
      for (const sz of [-1, 1]) for (const sxo of [0, 1]) { const colx = cxp + sxo * 2.2; const c = new THREE.CylinderGeometry(0.45, 0.55, ctop, 8); c.translate(colx, ctop / 2, sz * (bayHalfZ - 1.5)); parts.push(tint(c, COL.cream, 0.15, ctop)); }
      const canopy = new THREE.BoxGeometry(4.2, 0.6, bayHalfZ * 2 + 1.0); canopy.translate(cxp + 1.1, ctop, 0); parts.push(tint(canopy, COL.terracotta, 0, 6));
    }
  }

  // illuminated hotel NAME-BOARD over the harbour entrance bay (baked into the
  // accent mesh -> 0 new draw calls): a dark sign panel in a gold frame with pale
  // "lettering" rows, facing the sea (-x). Reads as the Taj's frontage signage.
  {
    const sx2 = -halfD - proj - 0.2, sy2 = groundH + 3.0;
    const frame = new THREE.BoxGeometry(0.18, 1.8, bayHalfZ * 1.5); frame.translate(sx2 + 0.06, sy2, 0); accent.push(painted(frame, COL.gold));
    const panel = new THREE.BoxGeometry(0.16, 1.4, bayHalfZ * 1.3); panel.translate(sx2, sy2, 0); accent.push(painted(panel, COL.glass));
    for (let r = 0; r < 2; r++) { const tb = new THREE.BoxGeometry(0.12, 0.22, bayHalfZ * (0.95 - r * 0.34)); tb.translate(sx2 - 0.12, sy2 + 0.38 - r * 0.55, 0); accent.push(painted(tb, COL.gold)); }
  }

  const body = new THREE.Mesh(worldUV(mergeGeometries(parts), 6, stoneRep), bodyMat);
  body.castShadow = true; body.receiveShadow = true; g.add(body);
  const acc = new THREE.Mesh(worldUV(mergeGeometries(accent), 5, stoneRep), accentMat);
  acc.castShadow = ti >= 2; acc.receiveShadow = true; g.add(acc); // dome self-shadow HIGH/ULTRA only (MEDIUM headroom)

  // ---- instanced arched windows + glass + balconies ----
  const colS = ti === 0 ? 5.6 : ti === 1 ? 4.2 : 3.3;
  const winRows = ti === 0 ? 4 : ti === 1 ? 5 : 6;
  const rowY = [];
  for (let i = 0; i < winRows; i++) rowY.push(groundH + i * floorH + floorH * 0.55);

  const winList = [], balcList = [];
  const balcFloor = ti >= 1 ? 3 : -1;     // a row of deep balconies (distinct from galleries)
  const pushCol = (x, z, ry) => {
    for (let r = 0; r < rowY.length; r++) winList.push({ x, y: rowY[r], z, ry, s: 1 });
    if (balcFloor >= 0 && balcFloor < rowY.length) balcList.push({ x, y: rowY[balcFloor] - 0.65, z, ry, s: 1 });
  };

  // West (harbour) facade — recessed bays + wing fronts + bay fronts.
  {
    const span = W - 6, n = Math.max(2, Math.floor(span / colS));
    for (let c = 0; c <= n; c++) {
      const z = -span / 2 + span * (c / n);
      if (Math.abs(z) < bayHalfZ + 1) continue;                 // skip bay (handled separately)
      const x = Math.abs(z) > wingZc - wingSZ / 2 ? -halfD - proj - 0.05 : -halfD - 0.05;
      pushCol(x, z, -Math.PI / 2);
    }
    for (const z of [-5, 5]) for (let r = 0; r < rowY.length; r++) winList.push({ x: -halfD - proj - 0.05, y: rowY[r], z, ry: -Math.PI / 2, s: 1 }); // bay-front windows
  }
  // East facade
  {
    const span = W - 6, n = Math.max(2, Math.floor(span / colS));
    for (let c = 0; c <= n; c++) pushCol(halfD + 0.05, -span / 2 + span * (c / n), Math.PI / 2);
  }
  // North (+Z) and South (-Z) facades
  {
    const span = D - 8, n = Math.max(2, Math.floor(span / colS));
    for (let c = 0; c <= n; c++) {
      const x = -span / 2 + span * (c / n);
      pushCol(x, halfW + 0.05, 0);
      pushCol(x, -halfW - 0.05, Math.PI);
    }
  }
  // arched windows around the dome drum (octagon faces)
  if (ti >= 1) for (let i = 0; i < 8; i++) { const a = (i + 0.5) * Math.PI / 4; winList.push({ x: Math.cos(a) * drumR, y: drumY + 1.0, z: Math.sin(a) * drumR, ry: Math.PI / 2 - a, s: 1.2 }); }
  // grand dark entrance recess inside the bay
  winList.push({ x: -halfD - proj - 0.05, y: 0.6, z: 0, ry: -Math.PI / 2, s: 3.0 });

  const frames = new THREE.InstancedMesh(buildWindowFrameGeo(), frameMat, winList.length);
  const glass = new THREE.InstancedMesh(buildWindowGlassGeo(), glassMat, winList.length);
  fillInstanced(frames, winList); fillInstanced(glass, winList);
  g.add(frames); g.add(glass);
  detail.push(frames, glass);

  if (balcList.length) {
    const balc = new THREE.InstancedMesh(buildBalconyGeo(), balconyMat, balcList.length);
    fillInstanced(balc, balcList); g.add(balc); detail.push(balc);
  }

  // ---- four corner cupolas (chhatris) — red domes via accent material ----
  const chh = new THREE.InstancedMesh(buildChhatriGeo(ti === 0 ? 8 : ti === 1 ? 12 : 16), accentMat, 4);
  const chList = [];
  for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) chList.push({ x: c[0] * (halfD - 3), y: bodyTop + 0.6, z: c[1] * (halfW - 3), ry: 0, s: 1 });
  fillInstanced(chh, chList); g.add(chh); cupola.push(chh);

  // ---- roofline pinnacles along the parapet ----
  const pinList = [];
  const step = ti === 0 ? 0 : ti === 1 ? 11 : 7.5;
  if (step > 0) {
    for (let x = -halfD + step; x < halfD - 4; x += step) { pinList.push({ x, y: bodyTop + 1.0, z: halfW + 0.3, ry: 0, s: 1 }); pinList.push({ x, y: bodyTop + 1.0, z: -halfW - 0.3, ry: 0, s: 1 }); }
    for (let z = -halfW + step; z < halfW - 4; z += step) { pinList.push({ x: halfD + 0.3, y: bodyTop + 1.0, z, ry: 0, s: 1 }); pinList.push({ x: -halfD - 0.3, y: bodyTop + 1.0, z, ry: 0, s: 1 }); }
  } else {
    for (const c of [[-1, 0], [1, 0], [0, -1], [0, 1]]) pinList.push({ x: c[0] * (halfD + 0.3), y: bodyTop + 1.0, z: c[1] * (halfW + 0.3), ry: 0, s: 1.1 });
  }
  if (pinList.length) { const pin = new THREE.InstancedMesh(pinnacleGeo(), accentMat, pinList.length); fillInstanced(pin, pinList); g.add(pin); detail.push(pin); }

  // ---- rooftop tricolour flags on corner poles (instanced; flags waved in the
  // vertex shader -> updater only ticks uTime). Poles + flags = 2 draw calls,
  // faded with the fine detail. ----
  {
    const flagPts = [
      { x: halfD - 2, z: halfW - 2 }, { x: halfD - 2, z: -(halfW - 2) },
      { x: -(halfD - 2), z: halfW - 2 }, { x: -(halfD - 2), z: -(halfW - 2) },
    ];
    const poleH = 6.0, poleBaseY = bodyTop + parapetH * 0.4, flagW = 3.0, flagH = 1.9;
    const poleGeo = new THREE.CylinderGeometry(0.09, 0.11, poleH, 6); poleGeo.translate(0, poleH / 2, 0);
    const poleMat = new THREE.MeshStandardMaterial({ color: COL.poleGrey, roughness: 0.5, metalness: 0.5 });
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, flagPts.length);
    poles.name = 'tajFlagPoles'; poles.castShadow = false; poles.frustumCulled = false;
    for (let i = 0; i < flagPts.length; i++) { _P.set(flagPts[i].x, poleBaseY, flagPts[i].z); _Q.identity(); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); poles.setMatrixAt(i, _M); }
    poles.instanceMatrix.needsUpdate = true; g.add(poles);

    const fgeo = new THREE.PlaneGeometry(flagW, flagH, 10, 1); fgeo.translate(flagW / 2, 0, 0);   // pole edge at x=0
    {
      const fp = fgeo.attributes.position, fn = fp.count, fc = new Float32Array(fn * 3);
      const sf = new THREE.Color(COL.saffron), wh = new THREE.Color(COL.white), gr = new THREE.Color(COL.green);
      for (let i = 0; i < fn; i++) { const y = fp.getY(i); const c = y > flagH * 0.17 ? sf : (y < -flagH * 0.17 ? gr : wh); fc[i * 3] = c.r; fc[i * 3 + 1] = c.g; fc[i * 3 + 2] = c.b; }
      fgeo.setAttribute('aCol', new THREE.BufferAttribute(fc, 3));
    }
    const aFlag = new Float32Array(flagPts.length * 4), aPh = new Float32Array(flagPts.length);
    for (let i = 0; i < flagPts.length; i++) { aFlag[i * 4] = flagPts[i].x; aFlag[i * 4 + 1] = poleBaseY + poleH - 0.2; aFlag[i * 4 + 2] = flagPts[i].z; aFlag[i * 4 + 3] = (i % 2 ? 0.0 : Math.PI); aPh[i] = i * 0.9; }
    fgeo.setAttribute('aFlag', new THREE.InstancedBufferAttribute(aFlag, 4));
    fgeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(aPh, 1));
    const flagMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uFlagW: { value: flagW } },
      vertexShader: /* glsl */`
        attribute vec3 aCol; attribute vec4 aFlag; attribute float aPh;
        uniform float uTime, uFlagW; varying vec3 vCol; varying float vSh;
        void main(){
          float yaw = aFlag.w;
          float ph = position.x * 2.4 + uTime * 5.0 + aPh;
          float wave = sin(ph) * 0.5 * (position.x / uFlagW);
          vec3 dir = vec3(cos(yaw), 0.0, sin(yaw));
          vec3 perp = vec3(-sin(yaw), 0.0, cos(yaw));
          vec3 world = vec3(aFlag.x, aFlag.y, aFlag.z) + dir * position.x + perp * wave + vec3(0.0, position.y, 0.0);
          vCol = aCol; vSh = 0.85 + 0.15 * cos(ph);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
      side: THREE.DoubleSide, fog: false,
    });
    const flags = new THREE.InstancedMesh(fgeo, flagMat, flagPts.length);
    flags.name = 'tajFlags'; flags.frustumCulled = false; flags.castShadow = false;
    const idf = new THREE.Matrix4(); for (let i = 0; i < flagPts.length; i++) flags.setMatrixAt(i, idf);
    flags.instanceMatrix.needsUpdate = true; g.add(flags);
    if (ctx.addUpdater) ctx.addUpdater((dt, elapsed) => { flagMat.uniforms.uTime.value = elapsed; });
    detail.push(poles, flags);
  }

  // ---- footprint obstacle (whole building solid; projections land on the edge) ----
  if (ctx.registerObstacle) {
    ctx.registerObstacle({ type: 'aabb', x0: cx - Z.w / 2, x1: cx + Z.w / 2, z0: cz - Z.d / 2, z1: cz + Z.d / 2, top: baseY + bodyTop + parapetH });
  }

  // ---- formal harbour-frontage garden: clipped hedges flanking the entrance
  // portico + four terracotta planters with topiary (tier-gated; fades w/ detail) ----
  {
    const fx = cx - D / 2 - 3.5;                          // just west of the facade
    const hedgeRuns = [
      { x0: fx, z0: cz - 32, x1: fx, z1: cz - 12, h: 1.5, thick: 1.0 },
      { x0: fx, z0: cz + 12, x1: fx, z1: cz + 32, h: 1.5, thick: 1.0 },
    ];
    const planters = [
      { x: cx - D / 2 - 5.5, z: cz - 7 }, { x: cx - D / 2 - 5.5, z: cz + 7 },
      { x: fx, z: cz - 33 }, { x: fx, z: cz + 33 },
    ];
    buildLandscaping(ctx, ti, hedgeRuns, planters, detail);
  }

  lod.push({ cx, cz, detail, cupola }); // windows/glass/balconies/pinnacles fade first; cupolas last
}

// Continuous projecting balcony gallery (ledge + balustrade) around all 4 sides.
function addGallery(parts, y, halfD, halfW, D, W, proj) {
  for (const s of [1, -1]) {
    let b = new THREE.BoxGeometry(D + proj, 0.3, proj); b.translate(0, y, s * (halfW + proj / 2)); parts.push(tint(b, COL.cream, 0.1, 12));
    b = new THREE.BoxGeometry(proj, 0.3, W + proj); b.translate(s * (halfD + proj / 2), y, 0); parts.push(tint(b, COL.cream, 0.1, 12));
    let rr = new THREE.BoxGeometry(D + proj, 0.7, 0.16); rr.translate(0, y + 0.5, s * (halfW + proj - 0.1)); parts.push(tint(rr, COL.creamLt, 0, 12));
    rr = new THREE.BoxGeometry(0.16, 0.7, W + proj); rr.translate(s * (halfD + proj - 0.1), y + 0.5, 0); parts.push(tint(rr, COL.creamLt, 0, 12));
  }
}

// =============================================================================
// 2) GATEWAY OF INDIA
// =============================================================================
function buildGateway(ctx, L, sample, ti, lod) {
  const Z = L.ZONES.gateway;     // { x:4, z:-360 }
  const cx = Z.x, cz = Z.z;
  const baseY = sample(cx, cz);

  const g = new THREE.Group(); g.name = 'gateway'; g.position.set(cx, baseY, cz); ctx.group.add(g);

  // ---- CC0 concrete PBR set, tinted to weathered yellow-basalt --------------
  // vertexColors carry the per-part honey tones + dark window recesses + gold
  // finials (so all baked detail survives); the concrete maps add the aged grain.
  const concrete = MumbaiMaterials.concrete();
  const cMaps = { map: concrete.map, normalMap: concrete.normalMap, roughnessMap: concrete.roughnessMap };
  const stoneRep = texRepeatOf(concrete);
  const basaltMat = stoneRelief(new THREE.MeshStandardMaterial({ ...cMaps, color: 0xffffff, vertexColors: true, roughness: 0.95, metalness: 0.0 }), ti);
  const jaliMat = new THREE.MeshStandardMaterial({ ...cMaps, color: COL.basaltLt, roughness: 0.9, metalness: 0.0, side: THREE.DoubleSide });

  const Wz = 24, Dx = 18, Hwall = 18;   // monument width(Z) / depth(X) / wall height
  const Wo = 9, Sh = 9, Apex = 15;      // central archway: opening width / spring / apex
  const poleH = 12;

  const parts = [];
  let geo;
  // low platform
  geo = new THREE.BoxGeometry(Wz + 3, 1.6, Dx + 3); geo.translate(0, -0.6, 0); parts.push(tint(geo, COL.basaltDk, 0.2, 3));

  // main mass with a pointed through-arch (extruded shape + hole). Extrusion runs
  // along +Z then is rotated so the passage runs along X (sea<->land), grand
  // facade facing the sea (-X).
  const yb = -0.8;
  const shape = new THREE.Shape();
  shape.moveTo(-Wz / 2, yb); shape.lineTo(-Wz / 2, Hwall); shape.lineTo(Wz / 2, Hwall); shape.lineTo(Wz / 2, yb); shape.lineTo(-Wz / 2, yb);
  const hole = new THREE.Path();
  hole.moveTo(-Wo / 2, 0); hole.lineTo(-Wo / 2, Sh);
  hole.quadraticCurveTo(-Wo / 2, Sh + (Apex - Sh) * 0.6, 0, Apex);
  hole.quadraticCurveTo(Wo / 2, Sh + (Apex - Sh) * 0.6, Wo / 2, Sh);
  hole.lineTo(Wo / 2, 0); hole.lineTo(-Wo / 2, 0);
  shape.holes.push(hole);
  const arch = new THREE.ExtrudeGeometry(shape, { depth: Dx, bevelEnabled: false, curveSegments: 8 });
  arch.translate(0, 0, -Dx / 2); arch.rotateY(Math.PI / 2);
  parts.push(tint(arch, COL.basalt, 0.2, 7));

  // moulded archivolt band around the opening, on the front (-X) and back (+X)
  for (const sgn of [-1, 1]) {
    const band = buildArchivoltGeo(Wo, Sh, Apex, 0.9, 0.8);
    band.rotateY(sgn * Math.PI / 2); band.translate(sgn * (Dx / 2 + 0.05), 0, 0);
    parts.push(tint(band, COL.basaltLt, 0.12, 7));
  }

  // chajja (projecting eave) + cornice + frieze
  geo = new THREE.BoxGeometry(Wz + 2.2, 0.5, Dx + 2.2); geo.translate(0, Hwall - 0.3, 0); parts.push(tint(geo, COL.basaltLt, 0, 8));
  geo = new THREE.BoxGeometry(Wz + 1.0, 1.0, Dx + 1.0); geo.translate(0, Hwall + 0.4, 0); parts.push(tint(geo, COL.basalt, 0, 8));
  // crenellated parapet (merlons) along the top edges
  for (let x = -Wz / 2 + 1; x <= Wz / 2 - 1; x += 2.4) for (const s of [1, -1]) { const m = new THREE.BoxGeometry(1.1, 1.1, 0.6); m.translate(x, Hwall + 1.3, s * (Dx / 2 + 0.5)); parts.push(painted(m, COL.basaltLt)); }
  for (let z = -Dx / 2 + 1; z <= Dx / 2 - 1; z += 2.4) for (const s of [1, -1]) { const m = new THREE.BoxGeometry(0.6, 1.1, 1.1); m.translate(s * (Wz / 2 + 0.5), Hwall + 1.3, z); parts.push(painted(m, COL.basaltLt)); }

  // attic block that carries the dome
  const atticH = 3.5, atticY = Hwall + 0.9;
  geo = new THREE.BoxGeometry(Wz * 0.5, atticH, Dx * 0.5); geo.translate(0, atticY + atticH / 2, 0); parts.push(tint(geo, COL.basalt, 0, 9));

  // octagonal drum + prominent honey dome + finial
  const drumY = atticY + atticH, drumH = 3.0, drumR = 6.5;
  geo = new THREE.CylinderGeometry(drumR, drumR, drumH, 8); geo.translate(0, drumY + drumH / 2, 0); parts.push(tint(geo, COL.basaltLt, 0, 9));
  for (let i = 0; i < 8; i++) { const a = (i / 8) * Math.PI * 2; const pil = new THREE.BoxGeometry(0.45, drumH, 0.45); pil.translate(Math.cos(a) * drumR, drumY + drumH / 2, Math.sin(a) * drumR); parts.push(tint(pil, COL.basalt, 0, 9)); }
  geo = new THREE.TorusGeometry(drumR + 0.25, 0.35, 4, 8); geo.rotateX(Math.PI / 2); geo.translate(0, drumY, 0); parts.push(tint(geo, COL.basaltDk, 0, 9));
  const domeSeg = ti === 0 ? 20 : ti === 1 ? 30 : ti === 2 ? 44 : 60;
  const domeY = drumY + drumH, domeH = 10.0;
  const dome = ribbedDomeGeo(drumR + 0.6, domeH, 16, domeSeg, 0.045); dome.translate(0, domeY, 0); parts.push(applyVColor(dome, COL.basaltLt, 0, 0.06, 1));
  const fin = finialGeo(1.6); fin.translate(0, domeY + domeH, 0); parts.push(painted(fin, COL.gold));

  // four small corner chhatri-domes flanking the central dome (medium+)
  if (ti >= 1) for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) { const sd = smallDomeGeo(ti >= 2 ? 12 : 8); sd.translate(c[0] * (Wz * 0.25), atticY, c[1] * (Dx * 0.22)); parts.push(painted(sd, COL.basaltLt)); }

  // rows of recessed arched windows on the side walls + flanking the front arch
  const sideRows = ti === 0 ? [6.5] : [6.0, 11.5];
  for (const wy of sideRows) for (const xx of [-5, 0, 5]) {
    bakeWindow(parts, xx, wy, Wz / 2 + 0.05, 0, 2.4, 2.4, COL.basaltLt, COL.glass);
    bakeWindow(parts, xx, wy, -Wz / 2 - 0.05, Math.PI, 2.4, 2.4, COL.basaltLt, COL.glass);
  }
  for (const sgn of [-1, 1]) bakeWindow(parts, -Dx / 2 - 0.05, 11.0, sgn * (Wo / 2 + (Wz / 2 - Wo / 2) / 2), -Math.PI / 2, 2.6, 3.0, COL.basaltLt, COL.glass);

  // plaza steps descending toward the sea (-X) — broader flight on MEDIUM+
  const nSteps = ti === 0 ? 3 : 5;
  for (let s = 0; s < nSteps; s++) { const stp = new THREE.BoxGeometry(Wz + 4 - s * 1.2, 0.4, 2.0); stp.translate(-Dx / 2 - 1.0 - s * 1.9, 0.0 - s * 0.4, 0); parts.push(tint(stp, COL.step, 0.18, 2)); }

  // two flag poles flanking the plaza (merged into the body)
  for (const sgn of [-1, 1]) {
    const pole = new THREE.CylinderGeometry(0.22, 0.28, poleH, 6); pole.translate(-Dx / 2 - 3.5, poleH / 2, sgn * (Wz / 2 + 2)); parts.push(painted(pole, COL.poleGrey));
    const pbase = new THREE.CylinderGeometry(0.5, 0.6, 0.8, 8); pbase.translate(-Dx / 2 - 3.5, 0.4, sgn * (Wz / 2 + 2)); parts.push(painted(pbase, COL.basaltDk));
  }

  // ---- richer arch + facade stonework (baked; dense detail HIGH/ULTRA-only) ----
  {
    for (const sgn of [-1, 1]) {
      // Impost / springer bands on the two piers at the arch spring (front + back).
      for (const zside of [-1, 1]) { const imp = new THREE.BoxGeometry(0.6, 0.5, Wz / 2 - Wo / 2); imp.translate(sgn * (Dx / 2 + 0.06), Sh, zside * (Wo / 2 + Wz / 2) / 2); parts.push(tint(imp, COL.basaltLt, 0.1, 8)); }
      // Proud keystone boss at the arch apex.
      const key = new THREE.BoxGeometry(0.7, 1.7, 1.2); key.translate(sgn * (Dx / 2 + 0.1), Apex - 0.4, 0); parts.push(tint(key, COL.basaltLt, 0, 9));
    }
    // Corbel brackets under the projecting chajja (HIGH/ULTRA only).
    if (ti >= 2) {
      const cby = Hwall - 0.95, cs = 2.2;
      for (let x = -Wz / 2 + 1; x <= Wz / 2 - 1; x += cs) for (const s of [1, -1]) { const c = new THREE.BoxGeometry(0.7, 0.7, 0.5); c.translate(x, cby, s * (Dx / 2 + 0.45)); parts.push(tint(c, COL.basalt, 0, 8)); }
      for (let z = -Dx / 2 + 1; z <= Dx / 2 - 1; z += cs) for (const s of [1, -1]) { const c = new THREE.BoxGeometry(0.5, 0.7, 0.7); c.translate(s * (Wz / 2 + 0.45), cby, z); parts.push(tint(c, COL.basalt, 0, 8)); }
    }
    // Blind arcade (recessed pointed arches) along the lower side walls (MEDIUM+).
    if (ti >= 1) for (const s of [1, -1]) for (const xx of [-8, -2.7, 2.7, 8]) bakeWindow(parts, xx, 2.0, s * (Wz / 2 + 0.04), s > 0 ? 0 : Math.PI, 1.5, 2.2, COL.basaltLt, COL.basaltDk);
    // Radiating VOUSSOIR blocks ringing the great arch on both faces — the carved
    // wedge stones the Gateway is known for (HIGH/ULTRA only; baked into the body).
    if (ti >= 2) { bakeVoussoirs(parts, Wo, Sh, Apex, Dx, -1, COL.basaltLt, 7); bakeVoussoirs(parts, Wo, Sh, Apex, Dx, 1, COL.basaltLt, 7); }
    // Stepped, moulded plinth base running round the monument (MEDIUM+).
    if (ti >= 1) {
      for (let k = 0; k < 2; k++) {
        const g2 = new THREE.BoxGeometry(Wz + 3.4 - k * 0.9, 0.4, Dx + 3.4 - k * 0.9);
        g2.translate(0, 0.4 + k * 0.42, 0); parts.push(tint(g2, k ? COL.basalt : COL.basaltDk, 0.18, 3));
      }
    }
    // heritage NAME PLAQUE on the sea-side plaza (baked into the body -> 0 new draw
    // calls): a stone stele with a dark inscription panel in a gold frame + white
    // "text" rows + a moulded cap. Reads as monument signage. Faces the sea (-x).
    {
      const px = -Dx / 2 - 7.5, pz = 16;
      let pg = new THREE.BoxGeometry(2.6, 0.5, 1.4); pg.translate(px, 0.25, pz); parts.push(tint(pg, COL.basaltDk, 0.18, 2));   // base
      pg = new THREE.BoxGeometry(2.2, 2.6, 0.9); pg.translate(px, 1.6, pz); parts.push(tint(pg, COL.basaltLt, 0.08, 3));        // stele body
      const frame = new THREE.BoxGeometry(2.0, 2.2, 0.1); frame.rotateY(-Math.PI / 2); frame.translate(px - 0.48, 1.7, pz); parts.push(painted(frame, COL.gold));   // gold frame
      const panel = new THREE.BoxGeometry(1.7, 1.9, 0.12); panel.rotateY(-Math.PI / 2); panel.translate(px - 0.56, 1.7, pz); parts.push(painted(panel, COL.clock)); // dark inscription panel
      for (let r = 0; r < 3; r++) { const tb = new THREE.BoxGeometry(1.3 - r * 0.18, 0.16, 0.06); tb.rotateY(-Math.PI / 2); tb.translate(px - 0.64, 2.2 - r * 0.45, pz); parts.push(painted(tb, COL.basaltLt)); } // text rows
      const cap = new THREE.BoxGeometry(2.4, 0.3, 1.1); cap.translate(px, 3.05, pz); parts.push(tint(cap, COL.basalt, 0, 4));
    }
    // ornate cast-iron HERITAGE LAMP STANDARDS framing the plaza (baked into the
    // body -> 0 new draw calls; MEDIUM+). The Gateway forecourt's signature
    // twin-globe lamps: a fluted column on a stepped plinth carrying a scrolled
    // cross-arm with warm glass globes + a gold finial.
    if (ti >= 1) {
      const lampAt = (lx, lz) => {
        let q = new THREE.BoxGeometry(0.8, 0.5, 0.8); q.translate(lx, 0.25, lz); parts.push(painted(q, COL.basaltDk));
        q = new THREE.BoxGeometry(0.55, 0.35, 0.55); q.translate(lx, 0.62, lz); parts.push(painted(q, 0x33363a));
        q = new THREE.CylinderGeometry(0.16, 0.22, 3.4, 8); q.translate(lx, 2.4, lz); parts.push(painted(q, 0x2b2e31));
        q = new THREE.BoxGeometry(2.0, 0.14, 0.14); q.translate(lx, 4.1, lz); parts.push(painted(q, 0x2b2e31)); // cross-arm
        for (const s of [-1, 1]) {
          q = new THREE.CylinderGeometry(0.05, 0.05, 0.3, 5); q.translate(lx + s * 0.85, 3.95, lz); parts.push(painted(q, 0x2b2e31));
          q = new THREE.SphereGeometry(0.26, 8, 6); q.translate(lx + s * 0.85, 3.66, lz); parts.push(painted(q, 0xf3ead0)); // warm glass globe
        }
        q = new THREE.SphereGeometry(0.22, 8, 6); q.translate(lx, 4.3, lz); parts.push(painted(q, 0xf3ead0));
        q = new THREE.ConeGeometry(0.12, 0.5, 6); q.translate(lx, 4.72, lz); parts.push(painted(q, COL.gold));
      };
      for (const sgnZ of [-1, 1]) {
        lampAt(Dx / 2 + 3.0, sgnZ * (Wz / 2 + 2.0));   // landward approach
        lampAt(-Dx / 2 - 1.5, sgnZ * (Wz / 2 + 1.8));  // head of the sea-side steps
      }
    }
  }

  const body = new THREE.Mesh(worldUV(mergeGeometries(parts), 4, stoneRep), basaltMat);
  body.castShadow = true; body.receiveShadow = true; g.add(body);

  // ---- four slender corner turrets ----
  const turr = new THREE.InstancedMesh(buildTurretGeo(ti === 0 ? 8 : ti === 1 ? 12 : 16), basaltMat, 4);
  const tList = [];
  for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) tList.push({ x: c[0] * (Dx / 2 - 1.3), y: Hwall - 1.0, z: c[1] * (Wz / 2 - 1.3), ry: 0, s: 1 });
  fillInstanced(turr, tList); g.add(turr);

  // ---- jharokha lattice (jali) screens ----
  const jaliTex = makeJaliTexture();
  if (jaliTex) { jaliMat.alphaMap = jaliTex; jaliMat.alphaTest = 0.5; }
  const jList = [];
  const pierZ = Wo / 2 + (Wz / 2 - Wo / 2) / 2;
  for (const s of [1, -1]) {                                   // big screens on the side walls
    jList.push({ x: -4.2, y: 9.0, z: s * (Wz / 2 + 0.07), ry: s > 0 ? 0 : Math.PI, s: 1 });
    jList.push({ x: 4.2, y: 9.0, z: s * (Wz / 2 + 0.07), ry: s > 0 ? 0 : Math.PI, s: 1 });
  }
  if (ti >= 1) for (const sgn of [-1, 1]) {                    // front spandrel screens flanking the arch
    jList.push({ x: -Dx / 2 - 0.07, y: 4.0, z: sgn * pierZ, ry: -Math.PI / 2, s: 0.8 });
    jList.push({ x: Dx / 2 + 0.07, y: 4.0, z: sgn * pierZ, ry: Math.PI / 2, s: 0.8 });
  }
  const jali = new THREE.InstancedMesh(new THREE.PlaneGeometry(5, 6), jaliMat, jList.length);
  fillInstanced(jali, jList); g.add(jali);

  // ---- two waving tricolour flags ----
  const flagStates = [];
  const flagW = 2.6, flagH = 1.6;
  for (const sgn of [-1, 1]) {
    const fgeo = new THREE.PlaneGeometry(flagW, flagH, 10, 1);
    paintTricolor(fgeo);
    const fmesh = new THREE.Mesh(fgeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }));
    fmesh.position.set(-Dx / 2 - 3.5 + flagW / 2 + 0.25, poleH - 1.2, sgn * (Wz / 2 + 2));
    g.add(fmesh);
    const pos = fgeo.attributes.position;
    const bx = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) bx[i] = pos.getX(i);
    flagStates.push({ geo: fgeo, bx, x0: -flagW / 2, span: flagW, freq: 2.2, speed: 5.0, amp: 0.5, phase: sgn > 0 ? 0 : 1.3 });
  }
  if (ctx.addUpdater && flagStates.length) {
    ctx.addUpdater((dt, elapsed) => {
      for (let f = 0; f < flagStates.length; f++) {
        const fs = flagStates[f];
        const pos = fs.geo.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          const d = fs.bx[i] - fs.x0;
          pos.setZ(i, Math.sin(d * fs.freq + elapsed * fs.speed + fs.phase) * fs.amp * (d / fs.span));
        }
        pos.needsUpdate = true;
      }
    });
  }

  // ---- obstacles: the two piers (central archway left walkable) ----
  if (ctx.registerObstacle) {
    const top = baseY + Hwall;
    ctx.registerObstacle({ type: 'aabb', x0: cx - Dx / 2, x1: cx + Dx / 2, z0: cz - Wz / 2, z1: cz - Wo / 2, top });
    ctx.registerObstacle({ type: 'aabb', x0: cx - Dx / 2, x1: cx + Dx / 2, z0: cz + Wo / 2, z1: cz + Wz / 2, top });
  }
  // ---- heritage plaza fountain (sea-side), medium+; LOD'd with the gateway ----
  let fountain = null;
  if (ti >= 1) {
    const fx = -18, fz = 0, fp = [];
    let q = new THREE.CylinderGeometry(4.2, 4.7, 1.0, 16); q.translate(fx, 0.5, fz); fp.push(tint(q, COL.basaltLt, 0.12, 3));
    q = new THREE.TorusGeometry(4.2, 0.35, 6, 18); q.rotateX(Math.PI / 2); q.translate(fx, 1.0, fz); fp.push(tint(q, COL.basalt, 0, 3));
    q = new THREE.CylinderGeometry(3.9, 3.9, 0.2, 16); q.translate(fx, 0.86, fz); fp.push(painted(q, COL.water));
    q = new THREE.CylinderGeometry(0.8, 1.3, 2.4, 10); q.translate(fx, 1.7, fz); fp.push(tint(q, COL.basaltLt, 0, 4));
    q = new THREE.CylinderGeometry(2.1, 0.6, 0.5, 14); q.translate(fx, 3.0, fz); fp.push(tint(q, COL.basaltLt, 0, 5));
    q = new THREE.CylinderGeometry(1.1, 0.4, 0.4, 12); q.translate(fx, 3.8, fz); fp.push(tint(q, COL.basaltLt, 0, 5));
    const ftop = finialGeo(0.5); ftop.translate(fx, 4.1, fz); fp.push(painted(ftop, COL.gold));
    fountain = new THREE.Mesh(worldUV(mergeGeometries(fp), 4, stoneRep), basaltMat);
    fountain.castShadow = ti >= 2; fountain.receiveShadow = true; g.add(fountain);
    if (ctx.registerObstacle) ctx.registerObstacle({ type: 'cyl', x: cx + fx, z: cz + fz, r: 4.9, top: baseY + 1.1 });
  }

  // ---- ceremonial plaza barrier (bollards + swag chains) + planters flanking the
  // sea-side steps. Added to the gateway's LOD detail bucket so they fade together. ----
  const gDetail = fountain ? [jali, fountain] : [jali];
  buildGatewayBollards(ctx, ti, cx, cz, gDetail);
  buildLandscaping(ctx, ti, [], [
    { x: cx - Dx / 2 - 1.6, z: cz - 9 }, { x: cx - Dx / 2 - 1.6, z: cz + 9 },
  ], gDetail);

  // LOD: jali (+ fountain + barrier) fade with the fine detail; turrets persist with the cupola band.
  lod.push({ cx, cz, detail: gDetail, cupola: [turr] });
}

// Radiating voussoir wedge-stones around the pointed arch. The opening maps to
// group-space (z in [-Wo/2,Wo/2], y in [Sh,Apex]); faceSign picks the sea (-1) or
// land (+1) face. Each block is oriented radially from the spring centre (z=0,
// y=Sh) so the ring of stones reads as proper arch construction. Baked into parts.
function bakeVoussoirs(parts, Wo, Sh, Apex, Dx, faceSign, col, count) {
  const yc = Sh;
  const faceX = faceSign * (Dx / 2 + 0.22);
  for (let side = -1; side <= 1; side += 2) {
    const z0 = side * Wo / 2;                       // spring point
    const czc = side * Wo / 2, cyq = Sh + (Apex - Sh) * 0.6;  // quadratic control
    for (let k = 1; k <= count; k++) {
      const t = k / (count + 1), omt = 1 - t;
      const z = omt * omt * z0 + 2 * omt * t * czc + t * t * 0;
      const y = omt * omt * Sh + 2 * omt * t * cyq + t * t * Apex;
      const phi = Math.atan2(z - 0, y - yc);         // radial angle in the z-y plane
      const b = new THREE.BoxGeometry(0.5, 1.7, 1.05);
      b.rotateX(phi);
      b.translate(faceX, y, z);
      parts.push(tint(b, col, 0, 9, 0));
    }
  }
}

// Moulded arched frame (archivolt) around a pointed opening, faces +Z, base y=0.
function buildArchivoltGeo(Wo, Sh, Apex, band, depth) {
  const hwO = Wo / 2 + band, apO = Apex + band;
  const outer = new THREE.Shape();
  outer.moveTo(-hwO, 0); outer.lineTo(-hwO, Sh);
  outer.quadraticCurveTo(-hwO, Sh + (apO - Sh) * 0.6, 0, apO);
  outer.quadraticCurveTo(hwO, Sh + (apO - Sh) * 0.6, hwO, Sh);
  outer.lineTo(hwO, 0); outer.closePath();
  const hwI = Wo / 2;
  const inner = new THREE.Path();
  inner.moveTo(-hwI, 0.02); inner.lineTo(-hwI, Sh);
  inner.quadraticCurveTo(-hwI, Sh + (Apex - Sh) * 0.6, 0, Apex);
  inner.quadraticCurveTo(hwI, Sh + (Apex - Sh) * 0.6, hwI, Sh);
  inner.lineTo(hwI, 0.02); inner.closePath();
  outer.holes.push(inner);
  const g = new THREE.ExtrudeGeometry(outer, { depth, bevelEnabled: false, curveSegments: 8 });
  g.translate(0, 0, -depth / 2);
  return g;
}

// =============================================================================
// 3) BANDRA–WORLI SEA LINK — offshore cable-stayed bridge (distant silhouette)
// =============================================================================
function buildSeaLink(ctx, L, sample, ti, lod) {
  const bx = -210, bz = 60, zSpan = 380;            // out over the sea (west), spanning z
  const g = new THREE.Group(); g.name = 'sealink'; g.position.set(bx, 0, bz); ctx.group.add(g);
  const conc = MumbaiMaterials.concrete();
  const bridgeMat = stoneRelief(new THREE.MeshStandardMaterial({ ...stoneMaps(conc), color: 0xffffff, vertexColors: true, roughness: 0.86, metalness: 0.0 }), ti);
  const cableMat = new THREE.MeshStandardMaterial({ color: COL.bridgeDk, roughness: 0.5, metalness: 0.45 });

  const deckBaseY = 15, arc = 4.5, deckW = 8, deckTh = 1.8;
  const lp = (t) => {                                // curved deck centreline (plan + elevation)
    const z = (t - 0.5) * zSpan;
    const x = -Math.sin(t * Math.PI) * 22;          // gentle westward bow
    const y = deckBaseY + Math.sin(t * Math.PI) * arc;
    return [x, y, z];
  };

  const parts = [];
  const N = ti >= 2 ? 30 : 22;
  for (let i = 0; i < N; i++) {
    const p0 = lp(i / N), p1 = lp((i + 1) / N), pm = lp((i + 0.5) / N);
    const dx = p1[0] - p0[0], dz = p1[2] - p0[2];
    const seg = Math.hypot(dx, dz), ang = Math.atan2(dx, dz);
    const b = new THREE.BoxGeometry(deckW, deckTh, seg + 0.5);
    b.rotateY(ang); b.translate(pm[0], pm[1], pm[2]);
    parts.push(tint(b, COL.bridge, 0, 99));
    // carriageway markings baked onto the deck top (no new draw call): a dashed
    // yellow centre line + two white edge lines, following the curved span.
    const inv = 1 / (seg || 1e-3), nx = -dz * inv, nz = dx * inv;
    const my = pm[1] + deckTh / 2 + 0.03;
    const cl = new THREE.BoxGeometry(0.18, 0.05, seg * 0.6); cl.rotateY(ang); cl.translate(pm[0], my, pm[2]); parts.push(painted(cl, 0xe8d77a));
    for (const s of [-1, 1]) { const el = new THREE.BoxGeometry(0.14, 0.05, seg + 0.2); el.rotateY(ang); el.translate(pm[0] + nx * s * (deckW * 0.42), my, pm[2] + nz * s * (deckW * 0.42)); parts.push(painted(el, 0xf2eee4)); }
  }
  // support piers down to the water (+ a moulded pier cap where each meets the
  // deck, and a cross-strut on HIGH/ULTRA so the piers read as twin columns)
  const pierStep = ti === 0 ? 5 : 4;
  for (let i = pierStep; i < N; i += pierStep) {
    const pm = lp(i / N);
    parts.push(tint(strutGeo(pm[0], 0, pm[2], pm[0], pm[1] - deckTh / 2, pm[2], 1.1), COL.bridge, 0, 99));
    const cap = new THREE.BoxGeometry(deckW + 1.0, 0.7, 3.0); cap.translate(pm[0], pm[1] - deckTh / 2 - 0.2, pm[2]); parts.push(tint(cap, COL.bridgeDk, 0, 99));
    if (ti >= 2) { parts.push(tint(strutGeo(pm[0] - 1.2, pm[1] * 0.5, pm[2], pm[0] + 1.2, pm[1] * 0.5, pm[2], 0.5), COL.bridge, 0, 99)); }
  }
  // deck edge parapets on both sides (sharpens the silhouette; all tiers) + deck
  // lamp posts marching along the span (HIGH/ULTRA only).
  for (let i = 0; i < N; i++) {
    const p0 = lp(i / N), p1 = lp((i + 1) / N), pm = lp((i + 0.5) / N);
    const dx = p1[0] - p0[0], dz = p1[2] - p0[2];
    const seg = Math.hypot(dx, dz) || 1e-3;
    const nx = -dz / seg, nz = dx / seg, ang = Math.atan2(dx, dz);
    for (const s of [-1, 1]) {
      const b = new THREE.BoxGeometry(0.3, 1.1, seg + 0.4); b.rotateY(ang);
      b.translate(pm[0] + nx * s * (deckW / 2), pm[1] + deckTh / 2 + 0.4, pm[2] + nz * s * (deckW / 2));
      parts.push(tint(b, COL.bridgeLt, 0, 99));
    }
  }
  if (ti >= 2) for (let i = 2; i < N; i += 3) {
    const pm = lp(i / N);
    const post = new THREE.CylinderGeometry(0.12, 0.16, 4.5, 6); post.translate(pm[0], pm[1] + deckTh / 2 + 2.25, pm[2]); parts.push(tint(post, COL.bridgeDk, 0, 99));
  }
  // two A-frame pylons + fanned cables + twin cross-ties + apex nav-light masts
  const cableList = [];
  const navTops = [];
  const pylonH = 56, nC = ti === 0 ? 6 : ti === 1 ? 9 : ti === 2 ? 12 : 14, reach = 80;
  for (const tp of [0.3, 0.7]) {
    const pp = lp(tp), apexX = pp[0], apexY = pp[1] + pylonH, apexZ = pp[2], splay = deckW * 0.7;
    parts.push(tint(strutGeo(pp[0] - splay, pp[1], pp[2], apexX, apexY, apexZ, 1.0), COL.bridgeLt, 0, 99));
    parts.push(tint(strutGeo(pp[0] + splay, pp[1], pp[2], apexX, apexY, apexZ, 1.0), COL.bridgeLt, 0, 99));
    parts.push(tint(strutGeo(apexX, apexY, apexZ, apexX, apexY + 6, apexZ, 0.6), COL.bridgeLt, 0, 99));
    // twin horizontal cross-ties binding the splayed legs (lower + upper)
    parts.push(tint(strutGeo(pp[0] - splay * 0.62, pp[1] + pylonH * 0.40, pp[2], pp[0] + splay * 0.62, pp[1] + pylonH * 0.40, pp[2], 0.7), COL.bridgeLt, 0, 99));
    parts.push(tint(strutGeo(pp[0] - splay * 0.34, pp[1] + pylonH * 0.72, pp[2], pp[0] + splay * 0.34, pp[1] + pylonH * 0.72, pp[2], 0.6), COL.bridgeLt, 0, 99));
    navTops.push([apexX, apexY + 6.4, apexZ]);
    for (const s of [-1, 1]) for (let k = 1; k <= nC; k++) {
      const f = k / nC;
      const dp = lp(Math.max(0, Math.min(1, (apexZ + s * f * reach) / zSpan + 0.5)));
      cableList.push([apexX, apexY - (1 - f) * 16, apexZ, dp[0], dp[1] + deckTh / 2 + 0.4, dp[2]]);
    }
  }
  // overhead green SIGN GANTRIES spanning the carriageway (baked into the body ->
  // 0 new draw calls): two edge posts + a cross beam + a green board with white
  // "text" bars — recognisable motorway signage for the Sea Link.
  for (const tg of [0.44, 0.6]) {
    const pm = lp(tg), p1 = lp(tg + 0.01);
    const dx = p1[0] - pm[0], dz = p1[2] - pm[2], seg = Math.hypot(dx, dz) || 1e-3;
    const nx = -dz / seg, nz = dx / seg, ang = Math.atan2(dx, dz);
    const topY = pm[1] + deckTh / 2, gh = 5.2;
    for (const s of [-1, 1]) { const px = pm[0] + nx * s * (deckW / 2 + 0.3), pz = pm[2] + nz * s * (deckW / 2 + 0.3); parts.push(tint(strutGeo(px, topY, pz, px, topY + gh, pz, 0.18), COL.bridgeLt, 0, 99)); }
    const beam = new THREE.BoxGeometry(0.4, 0.5, deckW + 1.2); beam.rotateY(ang); beam.translate(pm[0], topY + gh, pm[2]); parts.push(tint(beam, COL.bridgeDk, 0, 99));
    const board = new THREE.BoxGeometry(0.2, 1.7, deckW * 0.74); board.rotateY(ang); board.translate(pm[0] - nx * 0.2, topY + gh - 1.2, pm[2] - nz * 0.2); parts.push(painted(board, COL.signGreen));
    for (let r = 0; r < 2; r++) { const tb = new THREE.BoxGeometry(0.12, 0.22, deckW * (0.5 - r * 0.16)); tb.rotateY(ang); tb.translate(pm[0] - nx * 0.32, topY + gh - 0.9 - r * 0.5, pm[2] - nz * 0.32); parts.push(painted(tb, 0xf2eee4)); }
  }

  const structure = new THREE.Mesh(worldUV(mergeGeometries(parts), 4.5, texRepeatOf(conc)), bridgeMat);
  structure.castShadow = ti >= 2; structure.receiveShadow = true; g.add(structure);

  const cables = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.14, 0.14, 1, 5), cableMat, cableList.length);
  for (let i = 0; i < cableList.length; i++) { const c = cableList[i]; addCable(cables, i, c[0], c[1], c[2], c[3], c[4], c[5]); }
  cables.instanceMatrix.needsUpdate = true; cables.frustumCulled = false; cables.castShadow = false; g.add(cables);

  // Aviation nav-lights atop the pylons (tiny emissive beads; one instanced draw).
  const navMat = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a20, emissiveIntensity: 1.4, roughness: 0.5 });
  const nav = new THREE.InstancedMesh(new THREE.SphereGeometry(0.5, 6, 5), navMat, navTops.length);
  nav.frustumCulled = false; nav.castShadow = false;
  for (let i = 0; i < navTops.length; i++) { _P.set(navTops[i][0], navTops[i][1], navTops[i][2]); _Q.identity(); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); nav.setMatrixAt(i, _M); }
  nav.instanceMatrix.needsUpdate = true; g.add(nav);

  // Offshore => visual only (no obstacle). Cables LOD out far; deck + pylons persist.
  lod.push({ cx: bx, cz: bz, detail: [cables], cupola: [] });
}

// =============================================================================
// 4) RAJABAI CLOCK TOWER — Victorian-Gothic skyline accent
// =============================================================================
function buildRajabai(ctx, L, sample, ti, lod) {
  const rx = 130, rz = 40;                           // skyline belt, set back from the front row
  const baseY = sample(rx, rz);
  const g = new THREE.Group(); g.name = 'rajabai'; g.position.set(rx, baseY, rz); ctx.group.add(g);
  const marble = MumbaiMaterials.marble({ extra: { vertexColors: true } });
  const towerMat = stoneRelief(new THREE.MeshStandardMaterial({ ...stoneMaps(marble), color: COL.buff, vertexColors: true, roughness: 0.8, metalness: 0.0 }), ti);
  const pinMat = stoneRelief(new THREE.MeshStandardMaterial({ ...stoneMaps(marble), color: 0xffffff, vertexColors: true, roughness: 0.78 }), ti);

  const parts = [], detail = [];
  let geo = new THREE.BoxGeometry(18, 4, 18); geo.translate(0, 2, 0); parts.push(tint(geo, COL.buffDk, 0.22, 5));

  // stacked, tapering, arch-windowed stages
  const stages = [{ w: 14, h: 16, y0: 4 }, { w: 12.5, h: 14, y0: 20 }, { w: 11, h: 13, y0: 34 }];
  let topY = 0;
  for (const st of stages) {
    geo = new THREE.BoxGeometry(st.w, st.h, st.w); geo.translate(0, st.y0 + st.h / 2, 0); parts.push(tint(geo, COL.buff, 0.12, 12));
    const sc = new THREE.BoxGeometry(st.w + 0.9, 0.7, st.w + 0.9); sc.translate(0, st.y0 + st.h, 0); parts.push(tint(sc, COL.buffDk, 0, 14));
    // engaged corner colonettes at every stage corner (Gothic verticality; all tiers)
    for (let cc = 0; cc < 4; cc++) { const a = cc * Math.PI / 2 + Math.PI / 4; const sft = new THREE.CylinderGeometry(0.35, 0.4, st.h, 6); sft.translate(Math.cos(a) * (st.w / 2 * 1.4), st.y0 + st.h / 2, Math.sin(a) * (st.w / 2 * 1.4)); parts.push(tint(sft, COL.buffLt, 0.1, 12)); }
    for (let f = 0; f < 4; f++) {
      const a = f * Math.PI / 2, ry = Math.PI / 2 - a, nx = Math.cos(a), nz = Math.sin(a);
      const fx = nx * (st.w / 2 + 0.04), fz = nz * (st.w / 2 + 0.04), cy = st.y0 + st.h * 0.32;
      bakeWindow(parts, fx, cy, fz, ry, 2.0, st.h * 0.5, COL.buffDk, COL.glass);
      if (ti >= 1) { const tx = -nz, tz = nx; for (const o of [-1, 1]) bakeWindow(parts, fx + tx * o * (st.w * 0.3), cy + st.h * 0.04, fz + tz * o * (st.w * 0.3), ry, 1.0, st.h * 0.36, COL.buffDk, COL.glass); }  // flanking lancet pair
      if (ti >= 2) {  // gabled hoodmould over the central window
        const pw = 2.8, ph = 1.5, sh = new THREE.Shape(); sh.moveTo(-pw / 2, 0); sh.lineTo(pw / 2, 0); sh.lineTo(0, ph); sh.closePath();
        const gable = new THREE.ExtrudeGeometry(sh, { depth: 0.4, bevelEnabled: false }); gable.translate(0, 0, -0.2); gable.rotateY(ry); gable.translate(fx, cy + st.h * 0.5 + 0.1, fz);
        parts.push(tint(gable, COL.buffLt, 0, 14));
      }
    }
    topY = st.y0 + st.h;
  }

  // belfry with four clock faces
  const belfryW = 10.5, belfryH = 10, belfryY = topY;
  geo = new THREE.BoxGeometry(belfryW, belfryH, belfryW); geo.translate(0, belfryY + belfryH / 2, 0); parts.push(tint(geo, COL.buff, 0.05, 14));
  const mkHand = (len, ang) => { const h = new THREE.BoxGeometry(0.16, len, 0.12); h.translate(0, len / 2, 0.06); h.rotateZ(ang); return h; };
  for (let f = 0; f < 4; f++) {
    const a = f * Math.PI / 2;
    const cxf = Math.cos(a) * (belfryW / 2 + 0.06), czf = Math.sin(a) * (belfryW / 2 + 0.06), cyf = belfryY + belfryH * 0.6;
    const place = (gg, col) => { gg.rotateY(Math.PI / 2 - a); gg.translate(cxf, cyf, czf); parts.push(tint(gg, col, 0, 99)); };
    const disc = new THREE.CircleGeometry(1.7, 18); disc.translate(0, 0, -0.03); place(disc, COL.clock);
    place(new THREE.TorusGeometry(1.75, 0.22, 6, 18), COL.buffLt);
    place(mkHand(1.3, -0.4), COL.gold); place(mkHand(0.95, 1.3), COL.gold);
  }

  // octagonal drum + gothic spire + finial
  const spireBaseY = belfryY + belfryH;
  geo = new THREE.CylinderGeometry(belfryW * 0.42, belfryW * 0.46, 3, 8); geo.translate(0, spireBaseY + 1.5, 0); parts.push(tint(geo, COL.buff, 0, 99));
  const spireH = ti >= 2 ? 26 : 22;
  const spireY0 = spireBaseY + 3;
  geo = new THREE.ConeGeometry(belfryW * 0.44, spireH, 8); geo.translate(0, spireY0 + spireH / 2, 0); parts.push(tint(geo, COL.buffDk, 0, 99));
  // Gothic CROCKETS: small leafy knobs marching up the 8 spire arrises (HIGH/ULTRA
  // only), giving the classic Victorian-Gothic broached-spire silhouette. Baked.
  if (ti >= 2) {
    const rows = 6;
    for (let e = 0; e < 8; e++) {
      const a = (e / 8) * Math.PI * 2;
      for (let r = 0; r < rows; r++) {
        const f = (r + 0.6) / rows;
        const ry = spireY0 + f * spireH * 0.92;
        const rad = belfryW * 0.44 * (1 - f) + 0.1;
        const kb = new THREE.ConeGeometry(0.34, 0.7, 4);
        kb.rotateZ(Math.PI * 0.5); kb.rotateY(-a);
        kb.translate(Math.cos(a) * rad, ry, Math.sin(a) * rad);
        parts.push(tint(kb, COL.buffLt, 0, 99, 0));
      }
    }
  }
  // Lucarne (dormer) spire windows at the four cardinal faces near the broach.
  if (ti >= 1) for (let f = 0; f < 4; f++) {
    const a = f * Math.PI / 2; const rad = belfryW * 0.36;
    const lc = new THREE.ConeGeometry(0.6, 1.6, 4); lc.rotateY(Math.PI / 4);
    lc.translate(Math.cos(a) * rad, spireY0 + spireH * 0.16, Math.sin(a) * rad);
    parts.push(tint(lc, COL.buffDk, 0, 99, 0));
  }
  const fin = finialGeo(1.2); fin.translate(0, spireY0 + spireH, 0); parts.push(painted(fin, COL.gold));

  const body = new THREE.Mesh(worldUV(mergeGeometries(parts), 4, texRepeatOf(marble)), towerMat);
  body.castShadow = ti >= 2; body.receiveShadow = true; g.add(body);

  // corner pinnacles (LOD detail)
  const pinList = [];
  const bc = belfryW / 2 - 0.4;
  for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) pinList.push({ x: c[0] * bc, y: belfryY + belfryH - 0.5, z: c[1] * bc, ry: 0, s: 1.2 });
  for (let i = 0; i < 8; i++) { const a = i / 8 * Math.PI * 2; pinList.push({ x: Math.cos(a) * (belfryW * 0.4), y: spireBaseY + 2.5, z: Math.sin(a) * (belfryW * 0.4), ry: 0, s: 0.8 }); }
  const pin = new THREE.InstancedMesh(gothicPinnacleGeo(), pinMat, pinList.length); fillInstanced(pin, pinList); g.add(pin); detail.push(pin);

  // slim obstacle (shaft footprint); the spire above is non-collidable
  if (ctx.registerObstacle) ctx.registerObstacle({ type: 'cyl', x: rx, z: rz, r: 8, top: baseY + topY });

  lod.push({ cx: rx, cz: rz, detail, cupola: [] });
}

// =============================================================================
// 5) HAJI ALI DARGAH — white-marble mosque + tomb on an offshore islet, reached
// by a long sea causeway (a Mumbai icon). Fully procedural: a rocky plinth +
// walled courtyard, a cubic prayer hall with a recessed pointed-arch arcade, a
// big white ribbed central dome (gold band + crescent finial), four corner
// white-marble MINARETS with the signature green caps/bands, four small flanking
// domes, a green name-board over the entrance, and the causeway out to sea.
// Offshore (decorative, no obstacle); detail/minarets tier-gated + distance-LOD'd.
// =============================================================================
function buildHajiAli(ctx, L, sample, ti, lod) {
  const hx = -155, hz = 140;          // out over the Arabian Sea, off the Worli shore
  const g = new THREE.Group(); g.name = 'hajiali'; g.position.set(hx, 0, hz); ctx.group.add(g);

  const marble = MumbaiMaterials.marble({ extra: { vertexColors: true } });
  const rep = texRepeatOf(marble);
  const bodyMat = stoneRelief(new THREE.MeshStandardMaterial({ ...stoneMaps(marble), color: 0xf1ece1, vertexColors: true, roughness: 0.66, metalness: 0.0 }), ti);
  const accentMat = stoneRelief(new THREE.MeshStandardMaterial({ ...stoneMaps(marble), color: 0xffffff, vertexColors: true, roughness: 0.5, metalness: 0.08 }), ti); // green/gold/white accents read true on white base
  const detail = [], cupola = [];
  const parts = [];   // white marble masses (cream body material)
  const accent = [];  // green domes + gold finials/signage (white accent material)
  let geo;

  // rocky islet plinth rising from the sea
  geo = new THREE.CylinderGeometry(21, 25, 3.2, 18); geo.translate(0, 0, 0); parts.push(tint(geo, COL.basaltDk, 0.25, 3));
  // walled courtyard platform
  const courtTop = 2.9;
  geo = new THREE.BoxGeometry(34, 1.8, 27); geo.translate(0, 2.0, 0); parts.push(tint(geo, COL.hajiWhite, 0.1, 3));
  for (const s of [1, -1]) {
    let pp = new THREE.BoxGeometry(34, 0.9, 0.5); pp.translate(0, courtTop + 0.45, s * 13.2); parts.push(tint(pp, COL.hajiWhiteLt, 0, 4));
    pp = new THREE.BoxGeometry(0.5, 0.9, 27); pp.translate(s * 16.8, courtTop + 0.45, 0); parts.push(tint(pp, COL.hajiWhiteLt, 0, 4));
  }

  // cubic prayer hall (entrance faces the causeway, +x)
  const hallW = 18, hallD = 16, hallH = 10, hallY = courtTop;
  geo = new THREE.BoxGeometry(hallW, hallH, hallD); geo.translate(0, hallY + hallH / 2, 0); parts.push(tint(geo, COL.hajiWhiteLt, 0.06, hallH));
  geo = new THREE.BoxGeometry(hallW + 1.2, 0.8, hallD + 1.2); geo.translate(0, hallY + hallH, 0); parts.push(tint(geo, COL.hajiWhite, 0, hallH)); // cornice

  // recessed pointed-arch arcade on all four faces (MEDIUM+)
  if (ti >= 1) {
    const ry90 = Math.PI / 2;
    for (const xx of [-5.5, 0, 5.5]) {
      bakeWindow(parts, xx, hallY + 1.0, hallD / 2 + 0.05, 0, 2.2, 3.0, COL.hajiWhite, COL.glass);
      bakeWindow(parts, xx, hallY + 1.0, -hallD / 2 - 0.05, Math.PI, 2.2, 3.0, COL.hajiWhite, COL.glass);
    }
    for (const zz of [-5, 0, 5]) {
      bakeWindow(parts, hallW / 2 + 0.05, hallY + 1.0, zz, ry90, 2.2, 3.0, COL.hajiWhite, COL.glass);
      bakeWindow(parts, -hallW / 2 - 0.05, hallY + 1.0, zz, -ry90, 2.2, 3.0, COL.hajiWhite, COL.glass);
    }
  }

  // central drum + big white ribbed dome + gold band + crescent finial
  const drumR = 5.6, drumH = 2.6, drumY = hallY + hallH;
  geo = new THREE.CylinderGeometry(drumR, drumR, drumH, 12); geo.translate(0, drumY + drumH / 2, 0); parts.push(tint(geo, COL.hajiWhite, 0, hallH));
  for (let i = 0; i < 12; i++) { const a = (i / 12) * Math.PI * 2; const pil = new THREE.BoxGeometry(0.35, drumH, 0.35); pil.translate(Math.cos(a) * drumR, drumY + drumH / 2, Math.sin(a) * drumR); parts.push(tint(pil, COL.hajiWhiteLt, 0, hallH)); }
  const domeSeg = ti === 0 ? 18 : ti === 1 ? 28 : ti === 2 ? 40 : 54;
  const domeY = drumY + drumH, domeH = 9.0;
  const dome = ribbedDomeGeo(drumR + 0.5, domeH, 14, domeSeg, 0.035); dome.translate(0, domeY, 0); parts.push(applyVColor(dome, 0xf4f1e8, 0, 0.05, 1, 0));
  geo = new THREE.TorusGeometry(drumR + 0.3, 0.3, 4, 18); geo.rotateX(Math.PI / 2); geo.translate(0, domeY, 0); accent.push(painted(geo, COL.gold)); // gold base ring
  const fin = finialGeo(1.6); fin.translate(0, domeY + domeH, 0); accent.push(painted(fin, COL.gold));
  const cres = new THREE.TorusGeometry(0.7, 0.12, 6, 16, Math.PI * 1.35); cres.rotateY(Math.PI / 2); cres.translate(0, domeY + domeH + 4.4, 0); accent.push(painted(cres, COL.gold)); // crescent

  // four small flanking domes on the hall roof corners (MEDIUM+)
  if (ti >= 1) for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) {
    const dx = c[0] * (hallW * 0.34), dz = c[1] * (hallD * 0.34);
    const sdr = new THREE.CylinderGeometry(1.1, 1.2, 0.8, 10); sdr.translate(dx, drumY - 0.2, dz); parts.push(tint(sdr, COL.hajiWhite, 0, hallH));
    const sdome = ribbedDomeGeo(1.25, 2.2, 10, ti >= 2 ? 16 : 10, 0.03); sdome.translate(dx, drumY + 0.6, dz); parts.push(applyVColor(sdome, COL.hajiWhiteLt, 0, 0.04, 1, 0));
    const sf = finialGeo(0.4); sf.translate(dx, drumY + 2.8, dz); accent.push(painted(sf, COL.gold));
  }

  // green name-board over the entrance (gold halo behind + white "text" bars) -> signage
  {
    const bx = hallW / 2 + 0.15, by = hallY + hallH - 1.7;
    const back = new THREE.BoxGeometry(0.2, 2.0, 6.4); back.translate(bx - 0.08, by, 0); accent.push(painted(back, COL.gold));
    const board = new THREE.BoxGeometry(0.3, 1.6, 6.0); board.translate(bx + 0.02, by, 0); accent.push(painted(board, COL.signGreen));
    for (let i = 0; i < 3; i++) { const tb = new THREE.BoxGeometry(0.12, 0.18, 4.2 - i * 0.7); tb.translate(bx + 0.2, by + 0.5 - i * 0.5, 0); accent.push(painted(tb, COL.hajiWhiteLt)); }
  }

  // long sea causeway toward the shore (+x) with a low railing
  {
    const cwY = 1.0, cwLen = 50, cwW = 4.0, cwX0 = hallW / 2 + 4;
    const cw = new THREE.BoxGeometry(cwLen, 0.6, cwW); cw.translate(cwX0 + cwLen / 2, cwY, 0); parts.push(tint(cw, COL.step, 0.18, 2));
    for (let i = 0; i <= 12; i++) { const px = cwX0 + 1 + i * (cwLen / 12); for (const s of [-1, 1]) { const po = new THREE.BoxGeometry(0.18, 0.9, 0.18); po.translate(px, cwY + 0.6, s * (cwW / 2 - 0.2)); parts.push(painted(po, COL.hajiWhite)); } }
    // festive green PILGRIM PENNANTS lining the causeway (poles baked into the
    // white body, pennants into the green accent) -> 0 new draw calls; MEDIUM+.
    if (ti >= 1) {
      for (let i = 1; i <= 5; i++) {
        const px = cwX0 + i * (cwLen / 6), s = (i % 2) ? 1 : -1;
        const mast = new THREE.CylinderGeometry(0.06, 0.07, 2.4, 5); mast.translate(px, cwY + 1.5, s * (cwW / 2 - 0.1)); parts.push(painted(mast, COL.hajiWhiteLt));
        const pen = new THREE.BoxGeometry(0.95, 0.52, 0.05); pen.translate(px + 0.5, cwY + 2.2, s * (cwW / 2 - 0.1)); accent.push(painted(pen, COL.hajiGreen));
        const tip = new THREE.ConeGeometry(0.07, 0.22, 5); tip.translate(px, cwY + 2.78, s * (cwW / 2 - 0.1)); accent.push(painted(tip, COL.gold));
      }
    }
  }

  const body = new THREE.Mesh(worldUV(mergeGeometries(parts), 6, rep), bodyMat);
  body.castShadow = ti >= 2; body.receiveShadow = true; g.add(body);
  const acc = new THREE.Mesh(worldUV(mergeGeometries(accent), 5, rep), accentMat);
  acc.castShadow = ti >= 2; acc.receiveShadow = true; g.add(acc);

  // four corner minarets (white marble + green caps) — persist with the cupola band
  const minar = new THREE.InstancedMesh(buildMinaretGeo(ti === 0 ? 8 : ti === 1 ? 12 : 16), accentMat, 4);
  minar.name = 'hajiMinarets'; minar.castShadow = ti >= 2; minar.receiveShadow = true;
  const mList = [];
  for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) mList.push({ x: c[0] * 14, y: courtTop, z: c[1] * 11.5, ry: 0, s: 1 });
  fillInstanced(minar, mList); g.add(minar); cupola.push(minar);

  lod.push({ cx: hx, cz: hz, detail, cupola });
}
