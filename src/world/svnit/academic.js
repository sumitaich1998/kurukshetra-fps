/**
 * academic.js — SVNIT academic CORE buildings (procedural, bright daytime).
 *
 * Recognizable multi-storey institute blocks placed at the real campus ZONE
 * anchors: Administration (north-center), the New Central Library (central HERO),
 * Class Room Complex, IC Engine Lab, CAD Lab, Dept of Mathematics, NIET, the
 * Canteen, and a Lecture Hall. Cream/ochre Indian-institute palette over the
 * shared CC0 PBR sets (facade / concrete / marble): UVs are baked in WORLD metres
 * so the facade grain tiles ~one row per floor. Repeated parts (windows, glass,
 * balconies, rooftop tanks) are single InstancedMeshes for a low draw-call count.
 *
 * A clear ~25 m plaza is kept around the spawn at origin (0,0): the Library mass
 * is held at z>=27 and its grand colonnade is flush (no southward projection), so
 * nothing solid enters the plaza disc.
 *
 * Contract: see layout.js. EXPORTS exactly buildAcademic(scene, ctx).
 * ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *         registerObstacle, addUpdater }.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import * as layoutMod from './layout.js';
import { SvnitMaterials, SvnitProcedural, estimateProceduralTextureMB } from './textures.js';

// ---- reusable temporaries (no per-instance allocation) ----------------------
const _P = new THREE.Vector3();
const _Q = new THREE.Quaternion();
const _S = new THREE.Vector3();
const _M = new THREE.Matrix4();
const _Y = new THREE.Vector3(0, 1, 0);

const PLAZA_R = 25;     // keep this radius clear around spawn (0,0)

// ---- cream / ochre institute palette -----------------------------------------
const COL = {
  cream:    0xddcca8,
  creamLt:  0xece1c4,
  ochre:    0xceae6e,
  ochreDk:  0xb8975a,
  trim:     0xece4cd,   // white string-courses / parapet
  base:     0x9c968b,   // concrete plinth / utilitarian blocks
  baseLt:   0xb9b3a6,
  frame:    0xcfc4ad,   // window frame (sill / lintel)
  glass:    0x26414c,   // dark teal glazing
  roofUnit: 0x8f8a80,   // rooftop housings
  tank:     0x3f6fa0,   // blue water tanks (very Indian-campus)
  step:     0xc7bca2,
  marble:   0xe8e2d4,
  red:      0xa6492f,   // canteen awning / accents
  gold:     0xc9a23a,   // finial / flagstaff accents
  water:    0x2f6b74,   // fountain water
  hedge:    0x5f7a3a,   // garden hedges / planters
};

const TIER_RANK = { low: 0, medium: 1, high: 2, ultra: 3 };
const tierIndex = (t) => { const r = TIER_RANK[t]; return r === undefined ? 1 : r; };

function hash3(x, y, z) { const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453; return s - Math.floor(s); }

// Bake vertex colour (+ optional ground grime + subtle mottle); merge-compatible.
function applyVColor(geo, hex, dirt, mottle, dirtTopY) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const base = new THREE.Color(hex);
  const pos = g.attributes.position, n = pos.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    let f = 1;
    if (dirt > 0) f -= dirt * Math.max(0, Math.min(1, (dirtTopY - y) / Math.max(0.001, dirtTopY)));
    if (mottle > 0) f += (hash3(x * 0.5, y * 0.5, z * 0.5) - 0.5) * mottle;
    if (f < 0.62) f = 0.62; else if (f > 1.12) f = 1.12;
    arr[i * 3] = base.r * f; arr[i * 3 + 1] = base.g * f; arr[i * 3 + 2] = base.b * f;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}
const painted = (geo, hex) => applyVColor(geo, hex, 0, 0.03, 8);
const tint = (geo, hex, dirt = 0.14, top = 9) => applyVColor(geo, hex, dirt, 0.05, top);

const texRepeatOf = (m) => (m && m.map && m.map.repeat ? (m.map.repeat.x || 1) : 1);
const stoneMaps = (m) => ({ map: m.map, normalMap: m.normalMap, roughnessMap: m.roughnessMap });
// Build our own vertexColors/flat materials from a shared singleton's CC0 maps
// (so we never mutate the shared material and break other campus builders).
const vcMat = (src, color, roughness, metalness = 0) => new THREE.MeshStandardMaterial({ ...stoneMaps(src), color, vertexColors: true, roughness, metalness });
const flatMat = (src, color, roughness, metalness = 0) => new THREE.MeshStandardMaterial({ ...stoneMaps(src), color, roughness, metalness });

// World-space UV projection so a shared texture tiles at ~metersPerTile across all
// faces (one row per floor), independent of the texture's global .repeat.
function worldUV(geo, metersPerTile, texRepeat) {
  const k = 1 / (metersPerTile * (texRepeat || 1));
  const pos = geo.attributes.position, nor = geo.attributes.normal, n = pos.count;
  const uv = new Float32Array(n * 2);
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    const ax = Math.abs(nor.getX(i)), ay = Math.abs(nor.getY(i)), az = Math.abs(nor.getZ(i));
    let u, v;
    if (ay >= ax && ay >= az) { u = x; v = z; } else if (ax >= az) { u = z; v = y; } else { u = x; v = y; }
    uv[i * 2] = u * k; uv[i * 2 + 1] = v * k;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}

function fillInstanced(mesh, list) {
  for (let i = 0; i < list.length; i++) {
    const o = list[i];
    _P.set(o.x, o.y, o.z); _Q.setFromAxisAngle(_Y, o.ry || 0); const s = o.s || 1; _S.set(s, s, s);
    _M.compose(_P, _Q, _S); mesh.setMatrixAt(i, _M);
  }
  mesh.instanceMatrix.needsUpdate = true;
  mesh.frustumCulled = false;
}

const boxAt = (w, h, d, x, y, z) => { const g = new THREE.BoxGeometry(w, h, d); g.translate(x, y, z); return g; };

// Push an AABB's edges outward until its closest point clears a radius-R plaza disc.
function clampOffPlaza(x0, x1, z0, z1, R) {
  for (let it = 0; it < 6; it++) {
    const cx = Math.max(x0, Math.min(0, x1)), cz = Math.max(z0, Math.min(0, z1));
    if (cx * cx + cz * cz >= R * R) break;
    const sX = x0 < 0 && x1 > 0, sZ = z0 < 0 && z1 > 0;
    if (sX && sZ) { z0 = R; }
    else if (sX) { if (z0 >= 0) z0 = R; else z1 = -R; }
    else if (sZ) { if (x0 >= 0) x0 = R; else x1 = -R; }
    else if (Math.abs(cx) <= Math.abs(cz)) { if (z0 >= 0) z0 = Math.max(z0, R); else z1 = Math.min(z1, -R); }
    else { if (x0 >= 0) x0 = Math.max(x0, R); else x1 = Math.min(x1, -R); }
  }
  return [x0, x1, z0, z1];
}

// ---- window unit (faces +Z): flush dark glazing + proud sill/lintel ----------
const WINW = 1.7, WINH = 2.0;
function windowFrameGeo() {
  const lintel = new THREE.BoxGeometry(WINW + 0.3, 0.2, 0.18); lintel.translate(0, WINH / 2 + 0.12, 0.06);
  const sill = new THREE.BoxGeometry(WINW + 0.4, 0.24, 0.24); sill.translate(0, -WINH / 2 - 0.12, 0.07);
  const mull = new THREE.BoxGeometry(0.12, WINH, 0.12); mull.translate(0, 0, 0.05);
  const jambL = new THREE.BoxGeometry(0.12, WINH, 0.16); jambL.translate(-(WINW / 2 + 0.06), 0, 0.05);
  const jambR = new THREE.BoxGeometry(0.12, WINH, 0.16); jambR.translate(WINW / 2 + 0.06, 0, 0.05);
  const chajja = new THREE.BoxGeometry(WINW + 0.6, 0.1, 0.5); chajja.translate(0, WINH / 2 + 0.32, 0.2); // sun-shade ledge
  // angled louver slats under the chajja (ventilator) — instanced with the frame
  const louvers = [];
  for (let i = 0; i < 3; i++) { const s = new THREE.BoxGeometry(WINW + 0.2, 0.06, 0.28); s.rotateX(-0.5); s.translate(0, WINH / 2 + 0.14 - i * 0.16, 0.22); louvers.push(s); }
  return mergeGeometries([lintel, sill, mull, jambL, jambR, chajja, ...louvers]);
}

// Rooftop solar water-heater array: 3 tilted dark-blue panels on grey stands.
function makeSolarArrayGeo() {
  const parts = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.BoxGeometry(2.4, 0.1, 1.6); p.rotateX(-0.5); p.translate(i * 2.6 - 2.6, 1.0, 0); parts.push(painted(p, 0x22304a));
    const st = new THREE.BoxGeometry(2.2, 0.7, 0.12); st.translate(i * 2.6 - 2.6, 0.45, 0.45); parts.push(painted(st, COL.base));
  }
  return mergeGeometries(parts);
}
function windowGlassGeo() { const p = new THREE.PlaneGeometry(WINW, WINH); p.translate(0, 0, 0.03); return p; }

function balconyGeo() {
  const slab = new THREE.BoxGeometry(3.0, 0.22, 1.2); slab.translate(0, 0, 0.6);
  const rail = new THREE.BoxGeometry(3.0, 0.6, 0.12); rail.translate(0, 0.4, 1.14);
  const sL = new THREE.BoxGeometry(0.12, 0.6, 1.1); sL.translate(-1.44, 0.4, 0.6);
  const sR = new THREE.BoxGeometry(0.12, 0.6, 1.1); sR.translate(1.44, 0.4, 0.6);
  return mergeGeometries([slab, rail, sL, sR]);
}

function rooftopUnitGeo() {
  const box = new THREE.BoxGeometry(3.6, 2.4, 3.0); box.translate(0, 1.2, 0);
  const vent = new THREE.BoxGeometry(1.2, 0.9, 1.2); vent.translate(-1.1, 2.85, 0.4);
  const legs = new THREE.BoxGeometry(2.0, 1.4, 2.0); legs.translate(3.0, 0.7, 0.6);
  const tank = new THREE.CylinderGeometry(1.15, 1.15, 1.9, 10); tank.translate(3.0, 2.35, 0.6);
  // tilted solar water-heater panel on a stand + a vent pipe (ubiquitous on Indian roofs)
  const solar = new THREE.BoxGeometry(3.4, 0.12, 1.7); solar.rotateX(-0.42); solar.translate(-2.4, 1.05, -1.8);
  const solarStand = new THREE.BoxGeometry(3.0, 0.7, 0.12); solarStand.translate(-2.4, 0.5, -1.4);
  const pipe = new THREE.CylinderGeometry(0.12, 0.12, 2.2, 6); pipe.translate(1.1, 1.1, -1.0);
  return mergeGeometries([
    painted(box, COL.roofUnit), painted(vent, COL.roofUnit), painted(legs, COL.roofUnit),
    painted(tank, COL.tank), painted(solar, 0x22304a), painted(solarStand, COL.base), painted(pipe, COL.baseLt),
  ]);
}

// Small low-rise R-block staff quarter (one instanced unit, baked dark windows).
function quarterGeo() {
  const parts = [];
  const w = 14, d = 10, H = 7;
  parts.push(painted(boxAt(w, 0.6, d, 0, 0.3, 0), COL.base));
  parts.push(painted(boxAt(w, H, d, 0, 0.3 + H / 2, 0), COL.cream));
  parts.push(painted(boxAt(w + 0.8, 0.5, d + 0.8, 0, 0.3 + H, 0), COL.trim));
  parts.push(painted(boxAt(w + 0.6, 0.7, 0.4, 0, 0.3 + H + 0.35, d / 2 + 0.3), COL.trim));
  parts.push(painted(boxAt(w + 0.6, 0.7, 0.4, 0, 0.3 + H + 0.35, -d / 2 - 0.3), COL.trim));
  for (const fz of [d / 2 + 0.05, -d / 2 - 0.05]) for (const wx of [-3.6, 3.6]) for (const wy of [2.4, 5.0]) {
    parts.push(painted(boxAt(2.0, 1.3, 0.12, wx, 0.3 + wy, fz), COL.glass));
  }
  parts.push(painted(boxAt(4, 0.3, 2, 0, 0.3 + 2.6, d / 2 + 1.0), COL.trim));
  return mergeGeometries(parts);
}

// Tile windows over the four facades at floor rows (world-space transforms).
function placeFaceWindows(winList, cx, cz, hw, hd, wallY0, floorH, floors, spacing, opts = {}) {
  const rows = [];
  for (let f = 0; f < floors; f++) rows.push(wallY0 + f * floorH + floorH * 0.5);
  const faces = [
    { ry: 0, ax: 'x', fx: 0, fz: +hd, half: hw },
    { ry: Math.PI, ax: 'x', fx: 0, fz: -hd, half: hw },
    { ry: Math.PI / 2, ax: 'z', fx: +hw, fz: 0, half: hd },
    { ry: -Math.PI / 2, ax: 'z', fx: -hw, fz: 0, half: hd },
  ];
  for (const fc of faces) {
    const span = fc.half * 2 - 3;
    if (span < spacing) continue;
    const n = Math.max(1, Math.round(span / spacing));
    for (let i = 0; i <= n; i++) {
      const off = -span / 2 + span * (i / n);
      for (let r = 0; r < rows.length; r++) {
        const wx = fc.ax === 'x' ? cx + off : cx + fc.fx;
        const wz = fc.ax === 'x' ? cz + fc.fz : cz + off;
        if (opts.plazaClear && (wx * wx + wz * wz) < (PLAZA_R + 2) * (PLAZA_R + 2)) continue;
        winList.push({ x: wx, y: rows[r], z: wz, ry: fc.ry, s: 1 });
      }
    }
  }
}

// Deeper projecting entrance portico (canopy + coffered soffit + columns w/ caps &
// bases + steps + marquee + optional pediment) on a chosen face. Tier-gated extras.
function addPorch(parts, cx, cz, hw, hd, baseY, wallY0, nx, nz, col, canopyCol, ti = 1) {
  const fxc = cx + nx * hw, fzc = cz + nz * hd, out = 5.6, ch = wallY0 + 4.4, pw = 12;
  const tdx = nx !== 0 ? 0 : 1, tdz = nx !== 0 ? 1 : 0;
  const sw = nx !== 0 ? out + 0.8 : pw, sd = nx !== 0 ? pw : out + 0.8;
  let g = new THREE.BoxGeometry(sw, 0.6, sd); g.translate(fxc + nx * out * 0.5, ch, fzc + nz * out * 0.5); parts.push(tint(g, canopyCol, 0, 99));
  // coffered soffit (recessed panels under the canopy)
  const cof = ti >= 1 ? 3 : 0;
  for (let i = 0; i < cof; i++) {
    const t = (i + 0.5) / cof - 0.5;
    const px = fxc + nx * out * 0.5 + tdx * t * (pw - 2), pz = fzc + nz * out * 0.5 + tdz * t * (pw - 2);
    g = new THREE.BoxGeometry(tdx ? (pw - 2) / cof * 0.8 : out * 0.7, 0.16, tdz ? (pw - 2) / cof * 0.8 : out * 0.7);
    g.translate(px, ch - 0.4, pz); parts.push(tint(g, col, 0.1, 99));
  }
  // columns (2 outer + 2 inner on HIGH/ULTRA) with capitals + bases
  const colS = ti >= 2 ? [-(pw / 2 - 0.7), -(pw / 2 - 3.4), pw / 2 - 3.4, pw / 2 - 0.7] : [-(pw / 2 - 0.7), pw / 2 - 0.7];
  for (const s of colS) {
    const colx = fxc + nx * out + tdx * s, colz = fzc + nz * out + tdz * s;
    const cyl = new THREE.CylinderGeometry(0.42, 0.46, ch - baseY, 10); cyl.translate(colx, baseY + (ch - baseY) / 2, colz); parts.push(tint(cyl, col, 0.2, baseY + 3));
    const cap = boxAt(1.1, 0.35, 1.1, colx, ch - 0.5, colz); parts.push(tint(cap, canopyCol, 0, 99));
    const bas = boxAt(1.25, 0.4, 1.25, colx, baseY + 0.2, colz); parts.push(tint(bas, COL.step, 0.2, baseY + 1));
  }
  // low pediment over the canopy front (HIGH/ULTRA)
  if (ti >= 2) { g = new THREE.BoxGeometry(nx !== 0 ? 1.0 : pw * 0.7, 1.0, nx !== 0 ? pw * 0.7 : 1.0); g.translate(fxc + nx * (out + 0.2), ch + 0.8, fzc + nz * (out + 0.2)); parts.push(tint(g, canopyCol, 0, 99)); }
  // broad steps
  g = new THREE.BoxGeometry(nx !== 0 ? 2.6 : pw + 1.5, 0.4, nx !== 0 ? pw + 1.5 : 2.6); g.translate(fxc + nx * (out + 1.0), baseY + 0.2, fzc + nz * (out + 1.0)); parts.push(tint(g, COL.step, 0.2, baseY + 1));
  // marquee fascia hanging from the canopy's outer edge (entrance accent band)
  const fw = nx !== 0 ? 0.3 : pw, fd = nx !== 0 ? pw : 0.3;
  const fg = new THREE.BoxGeometry(fw, 0.66, fd); fg.translate(fxc + nx * (out + 0.5), ch - 0.36, fzc + nz * (out + 0.5)); parts.push(tint(fg, canopyCol, 0, 99));
}

// ---- building signage (department name boards) -------------------------------
// Real building/department name per zone key. Boards are registered with the
// SHARED sign atlas (ctx.signs) and mounted ABOVE each building's entrance porch,
// so the whole campus resolves to ONE baked atlas texture + ONE merged draw call
// (see signs.js). Names match the layout/zone identities (no invented names).
const BLOCK_NAMES = {
  arcBuilding: 'Research Centre', hydraulicsLab: 'Hydraulics Lab', lectureTheatre: 'Lecture Theatre',
  administration: 'Administration', staffClub: 'Staff Club', cse: 'Computer Engineering', ee: 'Electrical Engineering',
  sbiBank: 'SBI / ATM', niet: 'NIET', canteen: 'SVNIT Canteen', classRooms: 'Class Room Complex', boilerLab: 'Boiler Lab', icEngineLab: 'IC Engine Lab',
  cryogenicsLab: 'Cryogenics Lab', cadLab: 'CAD Lab', dispensary: 'Dispensary', deptPhysics: 'Physics Dept',
  deptMath: 'Mathematics Dept', estateSection: 'Estate Section',
};

// Entrance-canopy projection (mirrors addPorch's `out`): the name board is hung on
// the canopy front edge, just over the entrance gate, facing the approach.
const PORCH_OUT = 5.6;

// Register a name board ABOVE a building entrance with the shared sign atlas.
// nx/nz = outward entrance normal; out>0 -> mount on the porch canopy lip, else
// flat on the wall just above the door.
function addEntranceSign(acc, cx, cz, hw, hd, signY, nx, nz, faceW, text, out) {
  if (!acc.signs || !text) return;
  const lift = out > 0 ? out + 0.72 : 0.12;
  const x = cx + nx * (hw + lift), z = cz + nz * (hd + lift);
  acc.signs.add({ text, x, y: signY, z, nx, nz, width: Math.min(Math.max(faceW * 0.55, 4.5), 9), height: 1.05 });
}

// =============================================================================
// PUBLIC ENTRY
// =============================================================================
export function buildAcademic(scene, ctx) {
  const L = ctx.layout || layoutMod;
  const Z = L.ZONES;
  const sample = ctx.terrainSampler || ((x, z) => L.groundY(x, z));
  const rng = (typeof ctx.rng === 'function') ? ctx.rng : Math.random;
  const ti = tierIndex(ctx.qualityManager && ctx.qualityManager.params && ctx.qualityManager.params.tier);
  const reg = ctx.registerObstacle || function () {};

  // High-detail PROCEDURAL PBR bodies (albedo + normal + roughness + AO + a
  // shared detail-normal layer), tinted per block via baked vertex colours. The
  // map .repeat stays (1,1) so worldUV() drives tiling in metres. Sibling jpg
  // materials are untouched; academic no longer references the marble jpg.
  const facadeMat = SvnitProcedural.facade({ vertexColors: true });
  const concreteMat = SvnitProcedural.concrete({ vertexColors: true });
  const marbleMat = SvnitProcedural.marble({ vertexColors: true });
  const brickMat = SvnitProcedural.brick({ vertexColors: true });    // per-block material variety
  const stoneMat = SvnitProcedural.stone({ vertexColors: true });
  const facadeSrc = facadeMat, concreteSrc = concreteMat, marbleSrc = marbleMat; // worldUV texRepeat source
  // small flat-painted details (window frames / balcony rails / rooftop units):
  // cheap, no maps — keeps draw calls + texture memory bounded.
  const frameMat = new THREE.MeshStandardMaterial({ color: COL.frame, roughness: 0.8, metalness: 0.0 });
  const balconyMat = new THREE.MeshStandardMaterial({ color: COL.trim, roughness: 0.8, metalness: 0.0 });
  const roofMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.9, metalness: 0.05 });
  // crisp reflective glazing; mirror-grade on HIGH/ULTRA (MEDIUM stays lean)
  const glassMat = new THREE.MeshStandardMaterial({ color: COL.glass, roughness: 0.1, metalness: 0.25, envMapIntensity: 1.5 });
  if (ti >= 2) { glassMat.roughness = 0.04; glassMat.metalness = 0.5; glassMat.envMapIntensity = 2.2; }

  const facadeParts = [], concreteParts = [], libParts = [], bedParts = [], brickParts = [], stoneParts = [], decalParts = [];
  const winList = [], balcList = [], roofList = [], quartersList = [], solarList = [];
  const acc = { facadeParts, concreteParts, libParts, bedParts, brickParts, stoneParts, decalParts, winList, balcList, roofList, quartersList, solarList, reg, ti, rng, sample, group: ctx.group, signs: ctx.signs };

  // ----- the full real academic set (cream/ochre on facade; utilitarian on concrete) -----
  const specs = [
    { key: 'arcBuilding',    tex: 'facade',   body: COL.cream,   floors: 4, floorH: 3.9, balc: [1, 2], roofN: 3 },
    { key: 'hydraulicsLab',  tex: 'concrete', body: COL.baseLt,  floors: 2, floorH: 4.6, balc: [],     roofN: 2 },
    { key: 'lectureTheatre', tex: 'concrete', body: COL.baseLt,  floors: 2, floorH: 5.0, balc: [],     roofN: 1 },
    { key: 'administration', tex: 'facade',   body: COL.cream,   floors: 4, floorH: 4.0, balc: [1, 2], roofN: 3 },
    { key: 'staffClub',      tex: 'facade',   body: COL.ochre,   floors: 2, floorH: 3.9, balc: [1],    roofN: 1, mat: 'brick' },
    { key: 'sbiBank',        tex: 'concrete', body: COL.creamLt, floors: 2, floorH: 3.7, balc: [],     roofN: 1, porchCol: COL.red },
    { key: 'cse',            tex: 'facade',   body: COL.ochre,   floors: 4, floorH: 3.8, balc: [1, 2], roofN: 3 },
    { key: 'ee',             tex: 'facade',   body: COL.cream,   floors: 4, floorH: 3.8, balc: [1, 2], roofN: 3 },
    { key: 'niet',           tex: 'facade',   body: COL.cream,   floors: 3, floorH: 3.8, balc: [1],    roofN: 2, mat: 'brick' },
    { key: 'canteen',        tex: 'concrete', body: COL.creamLt, floors: 2, floorH: 3.7, balc: [],     roofN: 1, porchCol: COL.red },
    { key: 'classRooms',     tex: 'facade',   body: COL.ochre,   floors: 4, floorH: 3.8, balc: [1, 2], roofN: 3 },
    { key: 'boilerLab',      tex: 'concrete', body: COL.baseLt,  floors: 2, floorH: 4.4, balc: [],     roofN: 2 },
    { key: 'icEngineLab',    tex: 'concrete', body: COL.baseLt,  floors: 2, floorH: 4.7, balc: [],     roofN: 2 },
    { key: 'cryogenicsLab',  tex: 'concrete', body: COL.baseLt,  floors: 2, floorH: 4.4, balc: [],     roofN: 2 },
    { key: 'cadLab',         tex: 'concrete', body: COL.creamLt, floors: 3, floorH: 3.9, balc: [],     roofN: 2 },
    { key: 'dispensary',     tex: 'facade',   body: COL.cream,   floors: 2, floorH: 3.8, balc: [1],    roofN: 1 },
    { key: 'deptPhysics',    tex: 'facade',   body: COL.ochre,   floors: 4, floorH: 3.8, balc: [2],    roofN: 2, mat: 'stone' },
    { key: 'deptMath',       tex: 'facade',   body: COL.ochre,   floors: 4, floorH: 3.8, balc: [2],    roofN: 2, mat: 'stone' },
    { key: 'estateSection',  tex: 'concrete', body: COL.creamLt, floors: 2, floorH: 3.9, balc: [],     roofN: 1 },
  ];
  for (const s of specs) buildBlock(acc, s);

  // ----- central HERO library + landscaped garden + NE quarters + west marker -----
  buildLibrary(acc);
  buildAdminGarden(acc);
  buildQuarters(acc);
  buildKargilChowk(acc);

  // ----- hedges + flower beds at the two hero forecourts + the campus flag -----
  buildGardenBeds(acc, Z.administration, { nx: 0, nz: -1 });  // skip the (south) entrance side
  buildGardenBeds(acc, Z.library, { nx: 0, nz: 1 });          // skip the (north) grand entrance
  buildGardenBeds(acc, Z.adminGarden, null);                  // full ring around the open NE garden
  buildFlag(acc, 62, 240);                                    // tricolour at the Administration forecourt (east of the entrance, off-avenue)

  // ----- assemble meshes -----
  const shadow = ti >= 2; // castShadow only on HIGH/ULTRA
  const addBody = (parts, mat, mpt, src) => {
    if (!parts.length) return;
    const m = new THREE.Mesh(worldUV(mergeGeometries(parts), mpt, texRepeatOf(src)), mat);
    m.castShadow = shadow; m.receiveShadow = true; ctx.group.add(m);
  };
  addBody(facadeParts, facadeMat, 3.6, facadeSrc);
  addBody(concreteParts, concreteMat, 3.8, concreteSrc);
  addBody(libParts, marbleMat, 4.5, marbleSrc);
  addBody(brickParts, brickMat, 3.0, brickMat);
  addBody(stoneParts, stoneMat, 3.4, stoneMat);

  // garden beds / hedges / flag — vivid baked colours (no texture), one merged mesh
  if (bedParts.length) {
    const bedMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 });
    const bm = new THREE.Mesh(mergeGeometries(bedParts), bedMat);
    bm.name = 'svnitGardenBeds'; bm.castShadow = false; bm.receiveShadow = true;
    ctx.group.add(bm);
  }

  // weathering decals — drip streaks + ground grime (one transparent merged mesh)
  if (decalParts.length) {
    const decalMat = new THREE.MeshStandardMaterial({ color: 0x1a160f, roughness: 1.0, metalness: 0.0, transparent: true, opacity: 0.22, depthWrite: false });
    const dm = new THREE.Mesh(mergeGeometries(decalParts), decalMat);
    dm.name = 'svnitWeathering'; dm.castShadow = false; dm.receiveShadow = false; dm.renderOrder = 2;
    ctx.group.add(dm);
  }

  // rooftop solar water-heater arrays (instanced; medium+)
  if (solarList.length) {
    const sa = new THREE.InstancedMesh(makeSolarArrayGeo(), roofMat, solarList.length);
    fillInstanced(sa, solarList); sa.castShadow = shadow; sa.name = 'svnitSolarArrays'; ctx.group.add(sa);
  }

  if (winList.length) {
    const frames = new THREE.InstancedMesh(windowFrameGeo(), frameMat, winList.length);
    const glass = new THREE.InstancedMesh(windowGlassGeo(), glassMat, winList.length);
    fillInstanced(frames, winList); fillInstanced(glass, winList);
    frames.castShadow = false; glass.castShadow = false;
    ctx.group.add(frames); ctx.group.add(glass);
  }
  if (balcList.length) {
    const balc = new THREE.InstancedMesh(balconyGeo(), balconyMat, balcList.length);
    fillInstanced(balc, balcList); ctx.group.add(balc);
  }
  if (roofList.length) {
    const roof = new THREE.InstancedMesh(rooftopUnitGeo(), roofMat, roofList.length);
    fillInstanced(roof, roofList); roof.castShadow = shadow; ctx.group.add(roof);
  }
  if (quartersList.length) {
    const q = new THREE.InstancedMesh(quarterGeo(), facadeMat, quartersList.length);
    fillInstanced(q, quartersList); q.castShadow = shadow; ctx.group.add(q);
  }

  try {
    console.log('[svnit/academic] built', { tier: ctx.qualityManager?.params?.tier, windows: winList.length, balconies: balcList.length, rooftop: roofList.length, quarters: quartersList.length, procTexMB: estimateProceduralTextureMB() });
  } catch (e) { /* console may be absent */ }
}

// =============================================================================
// Generic multi-storey block
// =============================================================================
function buildBlock(acc, spec) {
  const r = ZoneRect(spec.key);
  if (!r) return;
  const matKind = spec.mat || (spec.tex === 'concrete' ? 'concrete' : 'facade');
  const parts = matKind === 'concrete' ? acc.concreteParts : matKind === 'brick' ? acc.brickParts : matKind === 'stone' ? acc.stoneParts : acc.facadeParts;
  // built footprint (small inset) clamped off the spawn plaza
  const [x0, x1, z0, z1] = clampOffPlaza(r.x - r.w / 2 + 1, r.x + r.w / 2 - 1, r.z - r.d / 2 + 1, r.z + r.d / 2 - 1, PLAZA_R + 1);
  if (x1 - x0 < 6 || z1 - z0 < 6) return;
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, w = x1 - x0, d = z1 - z0;
  const hw = w / 2, hd = d / 2;
  const baseY = acc.sample(cx, cz);
  const plinthH = 1.2, floorH = spec.floorH, floors = spec.floors;
  const wallY0 = baseY + plinthH, H = floors * floorH, roofY = wallY0 + H, parapetH = 1.4;
  const body = spec.body, trim = COL.trim, base = COL.base;

  const addBox = (bw, bh, bd, x, y, z, col, dirt = 0, top = 99) => {
    const g = new THREE.BoxGeometry(bw, bh, bd); g.translate(x, y, z); parts.push(tint(g, col, dirt, top));
  };
  // plinth + main mass + warm ground-floor band
  addBox(w + 1.2, plinthH, d + 1.2, cx, baseY + plinthH / 2, cz, base, 0.3, baseY + plinthH + 1.5);
  addBox(w, H, d, cx, wallY0 + H / 2, cz, body, 0.16, baseY + 7);
  for (let f = 1; f < floors; f++) addBox(w + 0.3, 0.3, d + 0.3, cx, wallY0 + f * floorH, cz, trim);
  // roof cornice + parapet
  addBox(w + 0.9, 0.6, d + 0.9, cx, roofY + 0.3, cz, trim);
  const py = roofY + 0.6 + parapetH / 2;
  addBox(w + 0.9, parapetH, 0.5, cx, py, cz + hd + 0.2, trim);
  addBox(w + 0.9, parapetH, 0.5, cx, py, cz - hd - 0.2, trim);
  addBox(0.5, parapetH, d + 0.9, cx + hw + 0.2, py, cz, trim);
  addBox(0.5, parapetH, d + 0.9, cx - hw - 0.2, py, cz, trim);

  // ---- wall articulation: corner pilasters, per-floor sill bands, bay piers,
  //      plinth molding, frieze — all merged into the body (no extra draw calls);
  //      pier density is tier-gated so MEDIUM stays light. ----
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) addBox(0.7, H, 0.7, cx + sx * (hw - 0.05), wallY0 + H / 2, cz + sz * (hd - 0.05), trim, 0.08, baseY + 6);
  for (let f = 0; f < floors; f++) {
    const sy = wallY0 + f * floorH + floorH * 0.32;                         // spandrel / sill band per floor
    addBox(w + 0.5, 0.24, 0.3, cx, sy, cz + hd + 0.06, trim);
    addBox(w + 0.5, 0.24, 0.3, cx, sy, cz - hd - 0.06, trim);
    addBox(0.3, 0.24, d + 0.5, cx + hw + 0.06, sy, cz, trim);
    addBox(0.3, 0.24, d + 0.5, cx - hw - 0.06, sy, cz, trim);
  }
  const piers = acc.ti >= 2 ? Math.max(2, Math.round(w / 5)) : acc.ti >= 1 ? Math.max(1, Math.round(w / 9)) : 0;
  for (let i = 1; i < piers; i++) {
    const pxp = cx - hw + w * (i / piers);
    addBox(0.4, H, 0.22, pxp, wallY0 + H / 2, cz + hd + 0.05, body, 0.08, baseY + 6);
    addBox(0.4, H, 0.22, pxp, wallY0 + H / 2, cz - hd - 0.05, body, 0.08, baseY + 6);
  }
  addBox(w + 1.6, 0.4, d + 1.6, cx, baseY + plinthH + 0.18, cz, trim, 0.2, baseY + plinthH + 1); // plinth molding
  addBox(w + 0.6, 0.5, d + 0.6, cx, roofY - 0.35, cz, trim);                                      // frieze under cornice

  // ---- recessed wall panels between piers + vertical expansion-joint grooves ----
  const bays = Math.max(2, Math.round(w / (acc.ti >= 2 ? 5 : 7)));
  for (let i = 0; i < bays; i++) {
    const bx = cx - hw + w * ((i + 0.5) / bays);
    for (const sgn of [1, -1]) addBox(w / bays * 0.62, H - floorH * 0.5, 0.12, bx, wallY0 + H * 0.5, cz + sgn * (hd - 0.04), base, 0.12, baseY + 6); // recessed panel
  }
  for (let i = 1; i < bays; i++) {
    const jx = cx - hw + w * (i / bays);
    for (const sgn of [1, -1]) addBox(0.1, H, 0.16, jx, wallY0 + H / 2, cz + sgn * (hd + 0.02), base, 0.15, baseY + 6); // expansion joint
  }

  // entrance porch toward origin (skipped if it would reach into the spawn plaza)
  const porchAxisX = Math.abs(cx) >= Math.abs(cz);
  const nx = porchAxisX ? -Math.sign(cx || 1) : 0;
  const nz = porchAxisX ? 0 : -Math.sign(cz || 1);
  let px0, px1, pz0, pz1;
  if (nx !== 0) { const a = cx + nx * hw, b = cx + nx * (hw + 6.2); px0 = Math.min(a, b); px1 = Math.max(a, b); pz0 = cz - 6.5; pz1 = cz + 6.5; }
  else { const a = cz + nz * hd, b = cz + nz * (hd + 6.2); pz0 = Math.min(a, b); pz1 = Math.max(a, b); px0 = cx - 6.5; px1 = cx + 6.5; }
  const pcx = Math.max(px0, Math.min(0, px1)), pcz = Math.max(pz0, Math.min(0, pz1));
  const porchBuilt = pcx * pcx + pcz * pcz > (PLAZA_R + 1) * (PLAZA_R + 1);
  if (porchBuilt) addPorch(parts, cx, cz, hw, hd, baseY, wallY0, nx, nz, body, spec.porchCol || trim, acc.ti);

  // windows on all four faces
  const spacing = acc.ti === 0 ? 7.5 : acc.ti === 1 ? 6.0 : 4.8;
  placeFaceWindows(acc.winList, cx, cz, hw, hd, wallY0, floorH, floors, spacing, { plazaClear: true });

  // balconies along the porch face on selected floors (medium+)
  if (acc.ti >= 1) for (const bf of spec.balc) {
    if (bf >= floors) continue;
    const y = wallY0 + bf * floorH + 0.1;
    const tdx = nx !== 0 ? 0 : 1, tdz = nx !== 0 ? 1 : 0;
    const half = nx !== 0 ? hd : hw, ry = nx > 0 ? Math.PI / 2 : nx < 0 ? -Math.PI / 2 : nz > 0 ? 0 : Math.PI;
    const cnt = Math.max(1, Math.floor((half * 2 - 6) / 4));
    for (let i = 0; i <= cnt; i++) {
      const off = -(half - 3) + (2 * (half - 3)) * (i / cnt);
      const bx = cx + nx * hw + tdx * off, bz = cz + nz * hd + tdz * off;
      if (bx * bx + bz * bz < (PLAZA_R + 1) * (PLAZA_R + 1)) continue;
      acc.balcList.push({ x: bx, y, z: bz, ry, s: 1 });
    }
  }

  // rooftop units (more clutter now, incl. MEDIUM; instanced, no extra draw call)
  const rN = acc.ti === 0 ? 1 : acc.ti >= 2 ? (spec.roofN || 2) + 3 : (spec.roofN || 2) + 1;
  for (let k = 0; k < rN; k++) {
    acc.roofList.push({ x: cx + (acc.rng() - 0.5) * (w - 9), y: roofY + 0.6, z: cz + (acc.rng() - 0.5) * (d - 9), ry: acc.rng() * Math.PI, s: 0.85 });
  }
  // a rooftop solar water-heater array (medium+), tucked to a corner
  if (acc.ti >= 1) acc.solarList.push({ x: cx + (w * 0.5 - 5), y: roofY + 0.6, z: cz - (d * 0.5 - 5), ry: acc.rng() * Math.PI, s: 1 });

  // weathering decals: drip streaks under the cornice + a ground grime band (medium+)
  if (acc.ti >= 1) {
    for (const sgn of [1, -1]) {
      const dz = cz + sgn * (hd + 0.16);
      for (let i = 0; i < 4; i++) {
        const sx = cx - hw + w * ((i + 0.5) / 4) + (acc.rng() - 0.5) * 2.4;
        const q = boxAt(0.5 + acc.rng() * 0.9, H * 0.5, 0.05, sx, roofY - H * 0.25, dz); acc.decalParts.push(q);
      }
      acc.decalParts.push(boxAt(w, 1.5, 0.05, cx, baseY + plinthH + 0.7, dz)); // ground grime band
    }
  }

  // department name board MOUNTED ABOVE THE ENTRANCE (on the porch canopy lip if a
  // porch was built, else flat on the wall above the door). Registered with the
  // shared sign atlas -> one merged draw call for the whole campus, on every tier.
  const sgnName = BLOCK_NAMES[spec.key];
  if (sgnName) {
    const faceW = nx !== 0 ? d : w;
    if (porchBuilt) {
      addEntranceSign(acc, cx, cz, hw, hd, wallY0 + 4.5, nx, nz, faceW, sgnName, PORCH_OUT);
    } else {
      const sx = cx + nx * hw, sz = cz + nz * hd;
      if (sx * sx + sz * sz > (PLAZA_R + 2) * (PLAZA_R + 2)) addEntranceSign(acc, cx, cz, hw, hd, wallY0 + 5.4, nx, nz, faceW, sgnName, 0);
    }
  }

  // AABB obstacle (footprint)
  acc.reg({ type: 'aabb', x0: cx - hw, x1: cx + hw, z0: cz - hd, z1: cz + hd, top: roofY + parapetH + 0.6 });
}

function ZoneRect(key) { const z = layoutMod.ZONES[key]; return z && z.w ? z : null; }

// =============================================================================
// New Central Library — the central HERO building
// =============================================================================
function buildLibrary(acc) {
  // New Central Library (HERO) at ZONES.library — south end of the core, well clear
  // of the spawn plaza; its grand entrance faces NORTH toward the core/spawn.
  const Z = layoutMod.ZONES.library;
  const cx = Z.x, cz = Z.z, w = Z.w - 2, d = Z.d - 2;
  const hw = w / 2, hd = d / 2;
  const baseY = acc.sample(cx, cz);
  const plinthH = 1.6, floorH = 4.2, floors = 4, H = floors * floorH;
  const wallY0 = baseY + plinthH, roofY = wallY0 + H, parapetH = 1.7;
  const P = acc.libParts;
  const addBox = (bw, bh, bd, x, y, z, col, dirt = 0, top = 99) => { P.push(tint(boxAt(bw, bh, bd, x, y, z), col, dirt, top)); };

  addBox(w + 3, plinthH, d + 3, cx, baseY + plinthH / 2, cz, COL.base, 0.3, baseY + plinthH + 1.5);
  addBox(w, H, d, cx, wallY0 + H / 2, cz, COL.marble, 0.12, baseY + 7);
  for (let f = 1; f < floors; f++) addBox(w + 0.4, 0.4, d + 0.4, cx, wallY0 + f * floorH, cz, COL.trim);
  addBox(w + 1.4, 0.8, d + 1.4, cx, roofY + 0.4, cz, COL.trim);
  const py = roofY + 0.8 + parapetH / 2;
  addBox(w + 1.4, parapetH, 0.6, cx, py, cz + hd + 0.25, COL.trim);
  addBox(w + 1.4, parapetH, 0.6, cx, py, cz - hd - 0.25, COL.trim);
  addBox(0.6, parapetH, d + 1.4, cx + hw + 0.25, py, cz, COL.trim);
  addBox(0.6, parapetH, d + 1.4, cx - hw - 0.25, py, cz, COL.trim);

  // raised clerestory crown (toward the rear/south)
  const cbW = 34, cbD = 22, cbH = 9.5, cbY = roofY + parapetH;
  addBox(cbW, cbH, cbD, cx, cbY + cbH / 2, cz - 4, COL.marble, 0, 99);
  addBox(cbW + 1.4, 0.6, cbD + 1.4, cx, cbY + cbH, cz - 4, COL.trim);

  // GRAND NORTH ENTRANCE (faces the core): projecting colonnade + canopy + steps
  const nFace = cz + hd;
  const out = 6.0, colTop = wallY0 + floorH * 2 + 0.6, colN = acc.ti === 0 ? 6 : acc.ti === 1 ? 8 : 10;
  addBox(w * 0.84, 1.3, 1.8, cx, colTop + 0.65, nFace + out, COL.trim);                       // entablature
  addBox(w * 0.84, 1.1, 0.6, cx, wallY0 + floorH * 2 + 2.3, nFace + 0.05, COL.marble);        // sign band
  addBox(w * 0.84, 0.6, out + 1.6, cx, colTop + 1.3, nFace + out / 2, COL.trim);              // canopy
  for (let i = 0; i < colN; i++) {
    const t = colN === 1 ? 0.5 : i / (colN - 1);
    const cyl = new THREE.CylinderGeometry(0.7, 0.78, colTop - baseY, 12); cyl.translate(cx + (t - 0.5) * w * 0.8, baseY + (colTop - baseY) / 2, nFace + out);
    P.push(tint(cyl, COL.marble, 0.18, baseY + 4));
  }
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) {
    const fin = boxAt(0.5, H + parapetH, 1.4, cx + s * (w * 0.28 + i * 2.4), wallY0 + (H + parapetH) / 2, nFace - 0.2);
    P.push(tint(fin, COL.trim, 0, 99));
  }
  for (let s = 0; s < 4; s++) addBox(w * 0.5 - s * 1.6, 0.4, 1.4, cx, baseY + 0.2 + s * 0.4, nFace + out + 1.6 + s * 1.4, COL.step, 0.2, baseY + 1);

  // ---- hero articulation: dentil cornice, colonnade caps/bases, forecourt
  //      planters + an institute emblem (merged into libParts; tier-gated) ----
  if (acc.ti >= 2) {
    const dN = Math.max(8, Math.round(w / 1.4));
    for (let i = 0; i < dN; i++) {
      const dx = cx - w / 2 + w * ((i + 0.5) / dN);
      addBox(w / dN * 0.6, 0.4, 0.5, dx, roofY + 0.02, cz + hd + 0.35, COL.trim);
      addBox(w / dN * 0.6, 0.4, 0.5, dx, roofY + 0.02, cz - hd - 0.35, COL.trim);
    }
  } else {
    addBox(w + 0.6, 0.32, 0.42, cx, roofY + 0.02, cz + hd + 0.3, COL.trim);
    addBox(w + 0.6, 0.32, 0.42, cx, roofY + 0.02, cz - hd - 0.3, COL.trim);
  }
  for (let i = 0; i < colN; i++) {
    const t = colN === 1 ? 0.5 : i / (colN - 1), cxp = cx + (t - 0.5) * w * 0.8;
    addBox(1.5, 0.4, 1.5, cxp, colTop - 0.2, nFace + out, COL.trim);     // capital
    addBox(1.6, 0.5, 1.6, cxp, baseY + 0.25, nFace + out, COL.step);     // base
  }
  for (const s of [-1, 1]) {
    const planx = cx + s * (w * 0.42), planz = nFace + out + 3.0;
    addBox(2.4, 1.2, 2.4, planx, baseY + 0.6, planz, COL.baseLt, 0.1, baseY + 1.4);
    P.push(tint(new THREE.SphereGeometry(1.2, 10, 8).translate(planx, baseY + 1.75, planz), COL.hedge, 0.1, baseY + 3));
  }
  P.push(tint(new THREE.CylinderGeometry(1.6, 1.6, 0.3, 16).rotateX(Math.PI / 2).translate(cx, colTop + 2.4, nFace + 0.2), COL.gold, 0, 99));
  // corner urns / finials on the parapet corners
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const ux = cx + sx * (hw + 0.25), uz = cz + sz * (hd + 0.25);
    addBox(1.0, 1.2, 1.0, ux, py + parapetH * 0.5 + 0.6, uz, COL.trim);
    P.push(tint(new THREE.SphereGeometry(0.6, 10, 8).translate(ux, py + parapetH * 0.5 + 1.6, uz), COL.gold, 0, 99));
  }
  // grand stepped pediment over the entrance entablature
  addBox(w * 0.5, 1.6, 1.2, cx, colTop + 2.0, nFace + out, COL.trim);
  addBox(w * 0.34, 1.0, 1.2, cx, colTop + 3.1, nFace + out, COL.trim);
  // stepped attic crown over the entrance bay (clear of the rear clerestory)
  addBox(w * 0.62, 1.6, d * 0.5, cx, roofY + parapetH + 0.8, cz + hd * 0.25, COL.marble, 0, 99);
  addBox(w * 0.4, 1.2, d * 0.3, cx, roofY + parapetH + 2.0, cz + hd * 0.25, COL.trim, 0, 99);

  // glazing: dense north entrance bay + standard windows on the other three faces
  const rows = [];
  for (let f = 0; f < floors; f++) rows.push(wallY0 + f * floorH + floorH * 0.5);
  const bayN = colN, bayHalf = w * 0.4;
  for (let i = 0; i <= bayN; i++) { const off = -bayHalf + (2 * bayHalf) * (i / bayN); for (let r = 0; r < rows.length; r++) acc.winList.push({ x: cx + off, y: rows[r], z: nFace + 0.02, ry: 0, s: 1 }); }
  const spacing = acc.ti === 0 ? 6.0 : acc.ti === 1 ? 4.8 : 4.0;
  for (const fc of [{ ry: Math.PI, fz: -hd, ax: 'x', half: hw }, { ry: Math.PI / 2, fx: +hw, ax: 'z', half: hd }, { ry: -Math.PI / 2, fx: -hw, ax: 'z', half: hd }]) {
    const span = fc.half * 2 - 4, n = Math.max(1, Math.round(span / spacing));
    for (let i = 0; i <= n; i++) {
      const off = -span / 2 + span * (i / n);
      for (let r = 0; r < rows.length; r++) {
        const wx = fc.ax === 'x' ? cx + off : cx + fc.fx, wz = fc.ax === 'x' ? cz + fc.fz : cz + off;
        acc.winList.push({ x: wx, y: rows[r], z: wz, ry: fc.ry, s: 1 });
      }
    }
  }
  for (let i = 0; i < 8; i++) { const t = i / 8; acc.winList.push({ x: cx - cbW / 2 + cbW * t, y: cbY + cbH * 0.55, z: cz - 4 - cbD / 2 - 0.02, ry: Math.PI, s: 1 }); }

  const rN = acc.ti === 0 ? 1 : 3;
  for (let k = 0; k < rN; k++) acc.roofList.push({ x: cx + (acc.rng() - 0.5) * (w - 18), y: roofY + 0.8, z: cz + hd * 0.3 - acc.rng() * 6, ry: acc.rng() * Math.PI, s: 0.95 });

  // hero name board on the north sign band, above the grand colonnade entrance
  // (shared sign atlas; faces +Z toward the core/spawn).
  if (acc.signs) acc.signs.add({ text: 'Central Library', x: cx, y: wallY0 + floorH * 2 + 2.3, z: nFace + 0.18, nx: 0, nz: 1, width: 12, height: 1.6 });

  acc.reg({ type: 'aabb', x0: cx - hw, x1: cx + hw, z0: cz - hd, z1: cz + hd, top: cbY + cbH });
}

// ----- Main Administrative Garden (open landscaped garden; not a building) -----
function buildAdminGarden(acc) {
  const Z = layoutMod.ZONES.adminGarden; if (!Z || !Z.w) return;
  const cx = Z.x, cz = Z.z, hw = Z.w / 2, hd = Z.d / 2, baseY = acc.sample(cx, cz);
  const P = acc.concreteParts;
  const hedge = (bw, bh, bd, x, y, z) => P.push(tint(boxAt(bw, bh, bd, x, y, z), COL.hedge, 0.1, 3));
  hedge(Z.w, 0.8, 1.0, cx, baseY + 0.4, cz + hd); hedge(Z.w, 0.8, 1.0, cx, baseY + 0.4, cz - hd);
  hedge(1.0, 0.8, Z.d, cx + hw, baseY + 0.4, cz); hedge(1.0, 0.8, Z.d, cx - hw, baseY + 0.4, cz);
  for (let i = 0; i < 4; i++) hedge(6, 0.6, 3, cx + (acc.rng() - 0.5) * (Z.w - 14), baseY + 0.3, cz + (acc.rng() - 0.5) * (Z.d - 14));
  // central fountain
  let q = new THREE.CylinderGeometry(4.2, 4.6, 1.0, 16); q.translate(cx, baseY + 0.5, cz); P.push(tint(q, COL.baseLt, 0.1, 3));
  q = new THREE.CylinderGeometry(3.7, 3.7, 0.2, 16); q.translate(cx, baseY + 0.9, cz); P.push(painted(q, COL.water));
  q = new THREE.CylinderGeometry(0.8, 1.1, 2.2, 10); q.translate(cx, baseY + 1.6, cz); P.push(tint(q, COL.baseLt, 0, 4));
  q = new THREE.CylinderGeometry(1.6, 0.5, 0.4, 12); q.translate(cx, baseY + 2.9, cz); P.push(tint(q, COL.baseLt, 0, 5));
  acc.reg({ type: 'cyl', x: cx, z: cz, r: 4.8, top: baseY + 1.0 });
}

// ----- NE staff residential quarters (R-block grid) + Director's Bungalow -----
function buildQuarters(acc) {
  const cols = acc.ti === 0 ? 2 : 3, rows = acc.ti === 0 ? 3 : 4;
  const x0 = 255, z0 = 255, dx = 45, dz = 45;
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) {
    const x = x0 + c * dx, z = z0 + r * dz, baseY = acc.sample(x, z);
    const ry = (acc.rng() - 0.5) * 0.5;
    acc.quartersList.push({ x, y: baseY, z, ry, s: 1 });
    acc.reg({ type: 'aabb', x0: x - 8, x1: x + 8, z0: z - 6.5, z1: z + 6.5, top: baseY + 8 });
    // 'Staff Quarters' board over each R-block entrance (+Z face, with the block's
    // yaw), just above the entrance canopy and clear of the window rows.
    if (acc.signs) {
      const lz = 5.3;
      acc.signs.add({ text: 'Staff Quarters', x: x + lz * Math.sin(ry), y: baseY + 4.0, z: z + lz * Math.cos(ry), yaw: ry, width: 5, height: 0.9 });
    }
  }
  buildBungalow(acc, 300, 412);
}

function buildBungalow(acc, cx, cz) {
  const baseY = acc.sample(cx, cz), P = acc.facadeParts;
  const w = 24, d = 16, H = 8, hw = w / 2, hd = d / 2, wallY0 = baseY + 1.2;
  const addBox = (bw, bh, bd, x, y, z, col, dirt = 0, top = 99) => { P.push(tint(boxAt(bw, bh, bd, x, y, z), col, dirt, top)); };
  addBox(w + 1.5, 1.2, d + 1.5, cx, baseY + 0.6, cz, COL.base, 0.3, baseY + 2);
  addBox(w, H, d, cx, wallY0 + H / 2, cz, COL.creamLt, 0.16, baseY + 6);
  addBox(w + 0.8, 0.5, d + 0.8, cx, wallY0 + H, cz, COL.trim);
  addBox(w + 0.8, 1.0, 0.5, cx, wallY0 + H + 0.5, cz + hd + 0.2, COL.trim);
  addBox(w + 0.8, 1.0, 0.5, cx, wallY0 + H + 0.5, cz - hd - 0.2, COL.trim);
  addPorch(P, cx, cz, hw, hd, baseY, wallY0, 0, -1, COL.creamLt, COL.trim, acc.ti);
  // name board over the south-facing entrance porch (shared sign atlas)
  addEntranceSign(acc, cx, cz, hw, hd, wallY0 + 4.5, 0, -1, w, "Director's Bungalow", PORCH_OUT);
  placeFaceWindows(acc.winList, cx, cz, hw, hd, wallY0, 4.0, 2, acc.ti === 0 ? 6 : 5, {});
  for (const [sx, sz] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) addBox(sx ? 1 : w + 8, 0.7, sz ? 1 : d + 8, cx + sx * (hw + 5), baseY + 0.35, cz + sz * (hd + 5), COL.hedge, 0.1, 3);
  acc.reg({ type: 'aabb', x0: cx - hw, x1: cx + hw, z0: cz - hd, z1: cz + hd, top: wallY0 + H + 1.2 });
}

// ----- Kargil Chowk / Night Bazaar marker (small west-side monument) -----
function buildKargilChowk(acc) {
  const cx = -300, cz = 45, baseY = acc.sample(cx, cz), P = acc.concreteParts;
  let q = new THREE.CylinderGeometry(5, 5.5, 0.8, 16); q.translate(cx, baseY + 0.4, cz); P.push(tint(q, COL.step, 0.1, 3));
  q = new THREE.CylinderGeometry(2.2, 2.6, 0.8, 12); q.translate(cx, baseY + 1.0, cz); P.push(tint(q, COL.baseLt, 0, 4));
  q = new THREE.CylinderGeometry(0.5, 1.3, 9, 4); q.translate(cx, baseY + 5.9, cz); P.push(tint(q, COL.marble, 0, 99));
  q = new THREE.ConeGeometry(0.7, 1.6, 4); q.translate(cx, baseY + 11.2, cz); P.push(painted(q, COL.gold));
  const pole = new THREE.CylinderGeometry(0.12, 0.15, 8, 6); pole.translate(cx + 4.5, baseY + 4, cz); P.push(painted(pole, COL.frame));
  P.push(painted(boxAt(2.4, 1.4, 0.1, cx + 5.7, baseY + 7, cz), COL.red));
  acc.reg({ type: 'cyl', x: cx, z: cz, r: 5.2, top: baseY + 1.2 });
}

// ----- Hedges + flower beds ringing a forecourt (skips the entrance side and any
//       side that would cross the central avenue corridor) -----
function buildGardenBeds(acc, rect, ent) {
  if (!rect || !rect.w) return;
  const cx = rect.x, cz = rect.z, baseY = acc.sample(cx, cz), P = acc.bedParts;
  const hw = rect.w / 2 + 4.0, hd = rect.d / 2 + 4.0;
  const FLOWERS = [0xd34b4b, 0xe8b53a, 0xe879b6, 0xef7d3b, 0xf2f2f2, 0x7a5cc0];
  const aHalf = layoutMod.SVNIT.avenueHalfWidth + 3;
  const onAvenue = (x, z) => Math.abs(x) < aHalf && z > -46 && z < 456;
  const sides = [
    { nx: 0, nz: 1, x: cx, z: cz + hd, len: rect.w, horiz: true },
    { nx: 0, nz: -1, x: cx, z: cz - hd, len: rect.w, horiz: true },
    { nx: 1, nz: 0, x: cx + hw, z: cz, len: rect.d, horiz: false },
    { nx: -1, nz: 0, x: cx - hw, z: cz, len: rect.d, horiz: false },
  ];
  for (const s of sides) {
    if (ent && s.nx === ent.nx && s.nz === ent.nz) continue;          // leave the entrance clear
    const L = s.len + 2;
    // skip any bed that would overlap the avenue (sample both ends + middle)
    let crosses = false;
    for (let t = -0.5; t <= 0.5 && !crosses; t += 0.5) {
      const px = s.x + (s.horiz ? t * L : 0), pz = s.z + (s.horiz ? 0 : t * L);
      if (onAvenue(px, pz)) crosses = true;
    }
    if (crosses) continue;
    P.push(painted(boxAt(s.horiz ? L : 1.0, 0.7, s.horiz ? 1.0 : L, s.x, baseY + 0.35, s.z), COL.hedge));
    // two dense flower rows just inside the hedge (toward the building)
    const segs = 9, span = L - 1.5;
    for (const inset of [1.2, 2.1]) {
      const fx = s.x - s.nx * inset, fz = s.z - s.nz * inset;
      for (let k = 0; k < segs; k++) {
        const t = (k + 0.5) / segs - 0.5;
        const sx = fx + (s.horiz ? t * span : 0), sz = fz + (s.horiz ? 0 : t * span);
        const fwd = s.horiz ? span / segs * 0.92 : 0.7, fdp = s.horiz ? 0.7 : span / segs * 0.92;
        P.push(painted(boxAt(fwd, 0.34, fdp, sx, baseY + 0.17, sz), FLOWERS[(k + (s.horiz ? 0 : 3) + (inset > 1.5 ? 2 : 0)) % FLOWERS.length]));
      }
    }
  }
}

// ----- Indian national flag on a flagpole (static; tricolour + chakra hint) -----
function buildFlag(acc, x, z) {
  const baseY = acc.sample(x, z), P = acc.bedParts, poleH = 13;
  P.push(painted(new THREE.CylinderGeometry(0.9, 1.1, 0.5, 12).translate(x, baseY + 0.25, z), COL.baseLt));
  P.push(painted(new THREE.CylinderGeometry(0.12, 0.16, poleH, 8).translate(x, baseY + poleH / 2, z), 0xcfd2d6));
  P.push(painted(new THREE.SphereGeometry(0.22, 8, 6).translate(x, baseY + poleH + 0.18, z), COL.gold));
  const fw = 3.0, fh = 2.0, fx0 = x + 0.18, flagTop = baseY + poleH - 0.4, bandH = fh / 3;
  const bands = [0xff9933, 0xffffff, 0x138808];
  for (let i = 0; i < 3; i++) {
    const g = new THREE.BoxGeometry(fw, bandH, 0.06); g.translate(fx0 + fw / 2, flagTop - bandH * (i + 0.5), z);
    P.push(painted(g, bands[i]));
  }
  const chakra = new THREE.CylinderGeometry(0.26, 0.26, 0.02, 12).rotateX(Math.PI / 2);
  chakra.translate(fx0 + fw / 2, flagTop - bandH * 1.5, z - 0.05);
  P.push(painted(chakra, 0x0a3a8c));
  acc.reg({ type: 'cyl', x, z, r: 1.2, top: baseY + 1.0 });
}
