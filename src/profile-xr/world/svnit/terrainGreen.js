/**
 * terrainGreen.js — SVNIT (Surat) campus: GROUND, GREENERY, WATER and ROADS.
 *
 * Builder contract (see layout.js):
 *   export function buildTerrainGreen(scene, ctx)
 *   ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler
 *           (= layout.groundY — matched visually, never redefined), registerObstacle,
 *           addUpdater }
 *
 * Produces (few big/instanced meshes; A54/MEDIUM-friendly):
 *   1. GRASS GROUND  — one grid covering the campus, vertices sampled from
 *      layout.groundY (flat ~0.5, lake dips), textured SvnitMaterials.grass.
 *   2. ROADS         — Piplod Main Rd (W edge, asphalt) + Surat–Dumas Rd (N edge,
 *      asphalt) + a ring road (asphalt), the gate→core main AVENUE + spawn plaza
 *      (paving), and dirt cycle paths. Built as ground-hugging ribbons and MERGED
 *      per material so the whole network is ~3 draw calls.
 *   3. LAKE / VIEW GARDEN (NW) — one animated water surface + a dirt garden-ring
 *      path and a hedge of instanced shrubs. Water animates via ctx.addUpdater.
 *   4. TREES         — lots of instanced trees (bark trunk + foliage canopy)
 *      lining the avenue/ring/Piplod Rd, ringing the lake, and dotting the lawns;
 *      tier-gated density.
 *   5. PROPS         — instanced lamp posts + benches.
 *   A clear ~25 m plaza is kept at the origin (player spawn).
 *
 * Notes / assumptions:
 *  - skyLife.js builds the real sun/sky AFTER us, so the lake uses its own bright
 *    daytime sky/sun constants; all solid materials still pick up scene.environment.
 *  - Trees/lamps/benches are kept WALKABLE (no obstacle registration): they number
 *    in the hundreds and the shared obstacleSampler is an O(n) linear scan, so
 *    registering them would hurt the A54. Buildings (other modules) provide the
 *    real collision; the spawn plaza is kept clear by exclusion.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SvnitMaterials } from './textures.js';
import { markShared } from '../../engine/sceneOwnership.js';

const HALF_PI = Math.PI * 0.5;
const TWO_PI = Math.PI * 2;
const TIER_INDEX = { low: 0, medium: 1, high: 2, ultra: 3 };

// Shared build-time cache for procedural canvas textures so repeated detail
// (manhole covers, road arrows, paver emblem, flower beds...) costs one canvas
// each and one GL upload — never per-instance. Returns null when there is no DOM
// (callers fall back to flat-colour materials), matching the rest of the module.
const _canvasTexCache = new Map();
function cachedCanvasTexture(key, w, h, draw) {
  if (_canvasTexCache.has(key)) return _canvasTexCache.get(key);
  let tex = null;
  if (typeof document !== 'undefined') {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d');
    if (g) {
      draw(g, w, h);
      tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 4;            // MEDIUM budget; HQ tiers still read crisp at range
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    }
  }
  // Module-cached canvas texture, reused by per-build detail materials across every
  // map rebuild → flag so disposeDeep on a map swap never frees it.
  markShared(tex);
  _canvasTexCache.set(key, tex);
  return tex;
}

// Shared sin-free value noise (cheap on Mali) for the lake ripples.
const NOISE_GLSL = /* glsl */`
  float gHash(vec2 p){
    vec3 p3 = fract(vec3(p.xyx) * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
  }
  float gNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), u.x),
               mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
`;

// ============================================================
// Lake / View-Garden water — small animated surface (cheap: 2 ripple octaves,
// fresnel sky reflection, a sun glint, and a reedy foam ring at the bank).
// ============================================================
const LAKE_VS = /* glsl */`
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;
const LAKE_FS = /* glsl */`
  uniform float uTime, uLakeR;
  uniform vec2 uLakeC;
  uniform vec3 uWaterDeep, uWaterShallow, uSkyHorizon, uSkyZenith, uSunDir, uSunColor, uFoamColor;
  varying vec3 vWorldPos;
  ${NOISE_GLSL}
  float lwave(vec2 p, float t){
    float h = 0.6 * gNoise(p * 0.12 + vec2(t * 0.06, t * 0.04));
    h += 0.4 * gNoise(p * 0.28 - vec2(t * 0.05, t * 0.08));
    return h;
  }
  void main() {
    vec2 P = vWorldPos.xz;
    float t = uTime;
    vec3 V = normalize(cameraPosition - vWorldPos);

    float e = 0.5;
    float h0 = lwave(P, t);
    float hX = lwave(P + vec2(e, 0.0), t);
    float hZ = lwave(P + vec2(0.0, e), t);
    vec3 N = normalize(vec3((h0 - hX) * 1.6, 1.0, (h0 - hZ) * 1.6));

    float fres = pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 5.0);
    fres = clamp(0.03 + 0.97 * fres, 0.0, 1.0);

    vec3 R = reflect(-V, N);
    vec3 sky = mix(uSkyHorizon, uSkyZenith, clamp(R.y, 0.0, 1.0));

    float dC = distance(P, uLakeC);
    float deep = smoothstep(uLakeR, uLakeR * 0.35, dC);   // 1 centre -> 0 rim
    vec3 water = mix(uWaterShallow, uWaterDeep, deep);

    vec3 col = mix(water, sky, fres * 0.6);
    vec3 H = normalize(V + normalize(uSunDir));
    col += uSunColor * pow(clamp(dot(N, H), 0.0, 1.0), 200.0) * 1.2;

    // reedy foam ring near the visible bank
    float bank = smoothstep(uLakeR * 0.74, uLakeR * 1.0, dC);
    float fn = gNoise(P * 0.5 + vec2(t * 0.3, -t * 0.2));
    col = mix(col, uFoamColor, clamp(bank * (0.22 + 0.45 * fn), 0.0, 1.0));

    gl_FragColor = vec4(col, 1.0);
  }
`;

/** Active tier index (0..3), defaulting to MEDIUM. */
function tierIndex(ctx) {
  const p = ctx.qualityManager && ctx.qualityManager.params;
  const t = (p && p.tier) || 'medium';
  return TIER_INDEX[t] != null ? TIER_INDEX[t] : 1;
}

/** Per-metre tiling on a shared PBR material's three maps (mipmaps kept on). */
function setRepeat(mat, tileMetres) {
  const r = 1 / tileMetres;
  for (const k of ['map', 'normalMap', 'roughnessMap']) {
    const tex = mat[k];
    if (tex && tex.repeat) {
      tex.wrapS = THREE.RepeatWrapping;
      tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(r, r);
      tex.generateMipmaps = true;
    }
  }
}

/** Scale a geometry's UVs (bakes per-mesh tiling for shared repeat-locked maps). */
function scaleUV(geom, s) {
  const uv = geom.attributes.uv;
  if (!uv) return;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * s, uv.getY(i) * s);
  uv.needsUpdate = true;
}

// --- cheap deterministic value-noise (JS twin of the GLSL noise above): used at
//     BUILD TIME only to bake large-scale lawn tinting, so there is zero per-frame
//     cost on the A54. ---
function jHash(x, y) { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); }
function jNoise(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = jHash(xi, yi), b = jHash(xi + 1, yi), c = jHash(xi, yi + 1), d = jHash(xi + 1, yi + 1);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}
function jFbm(x, y) { let s = 0, a = 0.5; for (let i = 0; i < 3; i++) { s += a * jNoise(x, y); x *= 2.03; y *= 2.03; a *= 0.5; } return s; }
const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);

// Worn-earth weight where lawns abut the gate->core avenue + the plaza skirt, so
// the lawn tints toward bare ground for a natural road/grass transition.
function lawnWear(x, z) {
  let w = 0;
  if (z > -52 && z < 460) {
    const d = Math.abs(x);
    if (d > 6.5 && d < 12.5) w = Math.max(w, 1 - Math.abs(d - 9.2) / 3.0);
  }
  const pr = Math.hypot(x, z);
  if (pr > 12 && pr < 20) w = Math.max(w, 1 - Math.abs(pr - 16) / 4.0);
  return clamp01(w);
}

// Bake a flat per-geometry vertex colour (merge-compatible; used for bench slats).
function bakeColor(geom, hex) {
  const g = geom.index ? geom.toNonIndexed() : geom;
  const c = new THREE.Color(hex);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

// Ground-hugging extruded strip (kerbs). `profile` = [{o,y}...] across the path;
// `o` is the perpendicular offset (metres), `y` the height above sampled ground.
function buildExtrudedStrip(ctx, pts, profile, closed = false) {
  const { layout } = ctx;
  const n = pts.length; if (n < 2) return null;
  const m = profile.length;
  const positions = [], uvs = [], indices = [];
  let run = 0;
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const a = pts[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const b = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;
    if (i > 0) run += Math.hypot(p.x - pts[i - 1].x, p.z - pts[i - 1].z);
    const gB = layout.groundY(p.x, p.z);
    for (let k = 0; k < m; k++) {
      positions.push(p.x + px * profile[k].o, gB + profile[k].y, p.z + pz * profile[k].o);
      uvs.push(run * 0.5, k);
    }
  }
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const i1 = (i + 1) % n;
    for (let k = 0; k < m - 1; k++) {
      const a0 = i * m + k, a1 = i * m + k + 1, b0 = i1 * m + k, b1 = i1 * m + k + 1;
      indices.push(a0, b0, a1, a1, b0, b1);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices); g.computeVertexNormals();
  return g;
}

// One flat ground-hugging marking quad (paint), centred at (cx,cz), size sx*sz,
// sitting `lift` above the sampled ground; optional yaw for tangential dashes.
function flatQuad(ctx, cx, cz, sx, sz, lift, rotY = 0) {
  const g = new THREE.PlaneGeometry(sx, sz);
  g.rotateX(-HALF_PI);
  if (rotY) g.rotateY(rotY);
  g.translate(cx, ctx.layout.groundY(cx, cz) + lift, cz);
  return g;
}

function inRectPad(r, x, z, pad) {
  return x >= r.x - r.w / 2 - pad && x <= r.x + r.w / 2 + pad &&
         z >= r.z - r.d / 2 - pad && z <= r.z + r.d / 2 + pad;
}

function linePts(x0, z0, x1, z1, step) {
  const n = Math.max(1, Math.round(Math.hypot(x1 - x0, z1 - z0) / step));
  const pts = [];
  for (let i = 0; i <= n; i++) { const t = i / n; pts.push({ x: x0 + (x1 - x0) * t, z: z0 + (z1 - z0) * t }); }
  return pts;
}

function ringPts(cx, cz, r, segs) {
  const pts = [];
  for (let i = 0; i < segs; i++) { const a = (i / segs) * Math.PI * 2; pts.push({ x: cx + Math.cos(a) * r, z: cz + Math.sin(a) * r }); }
  return pts;
}

function samplePolyline(anchors, step) {
  const pts = [];
  for (let i = 0; i < anchors.length - 1; i++) {
    const a = anchors[i], b = anchors[i + 1];
    const n = Math.max(1, Math.round(Math.hypot(b.x - a.x, b.z - a.z) / step));
    for (let j = 0; j <= n; j++) {
      if (i > 0 && j === 0) continue;
      const t = j / n;
      pts.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return pts;
}

function surveyedRoadPts(layout, id, step) {
  const coords = layout.SURVEYED_ROADS_WGS84?.[id] || [];
  const anchors = coords.map(([lng, lat]) => layout.wgs84ToGame(lat, lng));
  return samplePolyline(anchors, step);
}

function offsetPolyline(pts, offset) {
  return pts.map((p, i) => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
    let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    return { x: p.x - tz * offset, z: p.z + tx * offset };
  });
}

function forEachPolylineSample(pts, spacing, cb) {
  const samples = samplePolyline(pts, spacing);
  for (let i = 0; i < samples.length; i++) {
    const a = samples[Math.max(0, i - 1)], b = samples[Math.min(samples.length - 1, i + 1)];
    let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    cb(samples[i], tx, tz, i);
  }
}

function distanceToPolyline(x, z, pts) {
  let best = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const dx = b.x - a.x, dz = b.z - a.z;
    const len2 = dx * dx + dz * dz || 1;
    const t = clamp01(((x - a.x) * dx + (z - a.z) * dz) / len2);
    const px = a.x + dx * t, pz = a.z + dz * t;
    best = Math.min(best, Math.hypot(x - px, z - pz));
  }
  return best;
}

/** A ground-hugging ribbon (world-metre UVs) along a centreline. */
function buildRibbon(ctx, pts, halfW, yLift, closed = false) {
  const { layout } = ctx;
  const n = pts.length;
  if (n < 2) return null;
  const positions = [], uvs = [], indices = [];
  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const a = pts[closed ? (i - 1 + n) % n : Math.max(0, i - 1)];
    const b = pts[closed ? (i + 1) % n : Math.min(n - 1, i + 1)];
    let tx = b.x - a.x, tz = b.z - a.z;
    const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const px = -tz, pz = tx;
    const lx = p.x + px * halfW, lz = p.z + pz * halfW;
    const rx = p.x - px * halfW, rz = p.z - pz * halfW;
    positions.push(lx, layout.groundY(lx, lz) + yLift, lz, rx, layout.groundY(rx, rz) + yLift, rz);
    uvs.push(lx, lz, rx, rz);
  }
  const segCount = closed ? n : n - 1;
  for (let i = 0; i < segCount; i++) {
    const i1 = (i + 1) % n;
    const a0 = i * 2, a1 = i * 2 + 1, b0 = i1 * 2, b1 = i1 * 2 + 1;
    indices.push(a0, b0, a1, a1, b0, b1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

/** A ground-hugging filled disc (world-metre UVs) — used for the spawn plaza. */
function buildDisc(ctx, cx, cz, radius, segs, yLift) {
  const { layout } = ctx;
  const positions = [cx, layout.groundY(cx, cz) + yLift, cz];
  const uvs = [cx, cz];
  for (let i = 0; i <= segs; i++) {
    const a = (i / segs) * Math.PI * 2;
    const x = cx + Math.cos(a) * radius, z = cz + Math.sin(a) * radius;
    positions.push(x, layout.groundY(x, z) + yLift, z);
    uvs.push(x, z);
  }
  const indices = [];
  for (let i = 0; i < segs; i++) indices.push(0, i + 2, i + 1);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

/** Merge same-material ground geometries into one mesh (fewer draw calls). */
function mergeAndAdd(ctx, geoms, material, tileMetres, name) {
  const list = geoms.filter(Boolean);
  if (!list.length) return;
  const merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
  if (!merged) return;
  for (const g of list) if (g !== merged) g.dispose();
  setRepeat(material, tileMetres);
  const mesh = new THREE.Mesh(merged, material);
  mesh.name = name;
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  ctx.group.add(mesh);
}

// ============================================================
// 1. GRASS GROUND
// ============================================================
function buildGround(ctx) {
  const { layout } = ctx;
  const half = layout.SVNIT.worldHalfSize;
  const ti = tierIndex(ctx);
  const N = [80, 120, 170, 220][ti];

  const cols = N + 1;
  const positions = new Float32Array(cols * cols * 3);
  const uvs = new Float32Array(cols * cols * 2);
  const colors = new Float32Array(cols * cols * 3);
  const splat = new Float32Array(cols * cols);     // per-vertex bare-earth (dirt) weight

  // Near-neutral vertex-colour multipliers that nudge the tiled grass photo into
  // believable patchiness: shaded/lush, sun-bleached dry, and worn earth where
  // lawns meet the avenue/plaza. Kept close to white so the texture still leads.
  // The real grass<->dirt material BLEND (below) now carries the bare-earth grain,
  // so the worn tint here is gentler (it only colours, the splat does the texture).
  const cDeep = new THREE.Color(0.80, 0.92, 0.78);  // shaded / well-watered green
  const cDry = new THREE.Color(1.10, 1.04, 0.82);   // sun-bleached dry patch
  const cWorn = new THREE.Color(1.12, 1.00, 0.78);  // soft tint at worn edges
  const tmp = new THREE.Color();

  let w = 0, u = 0, c = 0, si = 0;
  for (let i = 0; i < cols; i++) {
    const z = -half + (i / N) * 2 * half;
    for (let j = 0; j < cols; j++) {
      const x = -half + (j / N) * 2 * half;
      positions[w++] = x;
      positions[w++] = layout.groundY(x, z);   // authoritative height
      positions[w++] = z;
      uvs[u++] = x; uvs[u++] = z;

      const blotch = jFbm(x * 0.013, z * 0.013);                                   // broad lush/shade
      const dry = clamp01((jFbm(x * 0.0052 + 11.3, z * 0.0052 - 7.1) - 0.42) * 2.0); // larger dry zones
      tmp.set(1, 1, 1).lerp(cDeep, clamp01((blotch - 0.4) * 1.4) * 0.7);
      tmp.lerp(cDry, dry * 0.55);
      const wear = lawnWear(x, z);
      if (wear > 0) tmp.lerp(cWorn, wear * 0.5);
      const sp = 0.94 + jHash(x * 0.7, z * 0.7) * 0.12;                            // fine speckle
      colors[c++] = tmp.r * sp; colors[c++] = tmp.g * sp; colors[c++] = tmp.b * sp;

      // Bare-earth splat weight: worn road/plaza skirts + dry zones + broad,
      // low-frequency clearings so the lawn breaks into believable dirt patches.
      const patch = clamp01((jFbm(x * 0.0041 - 5.0, z * 0.0041 + 2.0) - 0.55) * 2.6);
      splat[si++] = clamp01(wear * 0.95 + dry * 0.22 + patch * 0.7);
    }
  }
  const indices = [];
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const a = i * cols + j, b = a + 1, c2 = a + cols, d = c2 + 1;
      indices.push(a, c2, b, b, c2, d);
    }
  }
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geom.setAttribute('aGround', new THREE.Float32BufferAttribute(splat, 1));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  // Clone the shared grass singleton so enabling vertexColors / the splat patch
  // doesn't leak to any future grass user; textures stay shared.
  const mat = SvnitMaterials.grass().clone();
  mat.vertexColors = true;
  setRepeat(mat, 3.0);                         // lush lawn tiles ~ every 3 m
  installGroundSplat(mat, ti);                 // grass<->dirt multi-layer blend (tier-gated)

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'svnitGround';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  ctx.group.add(mesh);
}

// Multi-layer ground: blend the lawn (grass) photo with the dirt photo by the
// baked per-vertex `aGround` weight. The grass material keeps ALL of its PBR /
// IBL / fog response; we only swap the albedo where earth shows through. MEDIUM
// pays exactly one extra texture tap; HIGH/ULTRA add a second, finer dirt sample
// (compile-time #define, so MEDIUM's shader never contains it — zero runtime cost).
function installGroundSplat(mat, ti) {
  const dirt = SvnitMaterials.dirt();           // existing shared material — read its maps only
  const dirtMap = dirt && dirt.map;
  if (!dirtMap) return mat;
  mat.defines = Object.assign({}, mat.defines, { SVNIT_SPLAT: '' });
  if (ti >= 2) mat.defines.SVNIT_GND_HQ = '';
  const hq = ti >= 2;
  mat.customProgramCacheKey = () => 'svnitGround' + (hq ? 'HQ' : '');
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uDirtMap = { value: dirtMap };
    shader.uniforms.uDirtScale = { value: 1 / 4.5 };   // dirt tiles ~4.5 m (world UVs)
    shader.vertexShader = 'attribute float aGround;\nvarying float vGroundW;\nvarying vec2 vGroundXZ;\n' +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n\tvGroundW = aGround;\n\tvGroundXZ = position.xz;'
      );
    shader.fragmentShader = 'uniform sampler2D uDirtMap;\nuniform float uDirtScale;\nvarying float vGroundW;\nvarying vec2 vGroundXZ;\n' +
      shader.fragmentShader.replace(
        '#include <map_fragment>',
        /* glsl */`#include <map_fragment>
        #ifdef SVNIT_SPLAT
        {
          vec3 dCol = texture2D( uDirtMap, vGroundXZ * uDirtScale ).rgb;
          dCol *= dCol;                                  // cheap sRGB->linear approx
          #ifdef SVNIT_GND_HQ
          vec3 dCol2 = texture2D( uDirtMap, vGroundXZ * uDirtScale * 0.34 + 4.7 ).rgb;
          dCol = mix( dCol, dCol2 * dCol2, 0.5 );        // break tiling on capable GPUs
          #endif
          diffuseColor.rgb = mix( diffuseColor.rgb, dCol, clamp( vGroundW, 0.0, 1.0 ) );
        }
        #endif`
      );
  };
  return mat;
}

// ============================================================
// 2. ROADS (merged per material) + spawn plaza
// ============================================================
function buildRoads(ctx) {
  const { layout } = ctx;
  const Z = layout.ZONES;
  const half = layout.SVNIT.worldHalfSize;
  const ti = tierIndex(ctx);
  const step = [26, 18, 13, 10][ti];          // ribbon sampling step (ground following)
  const lk = Z.lake;
  const ringR = lk.r * 0.82;                   // View-Garden ring-walk radius
  const road = (id) => surveyedRoadPts(layout, id, step);
  const mainSpine = road('road_main_gate_to_bhabha_straight');
  const adminLibrarySpine = road('road_gate_admin_library_gajjar_spine');

  // --- asphalt: exterior frontage + standard-map campus service roads. ---
  const asphalt = [
    buildRibbon(ctx, linePts(Z.piplodRoadX, -half, Z.piplodRoadX, half, step), 8.0, 0.05),
    buildRibbon(ctx, road('road_north_frontage'), 9.0, 0.05),
    buildRibbon(ctx, road('road_south_hostel_connector'), 7.0, 0.05),
    buildRibbon(ctx, road('road_hostel_8_9_10_spine'), 6.5, 0.05),
    buildRibbon(ctx, road('road_bhabha_vivekananda_internal_loop'), 5.4, 0.05),
    buildRibbon(ctx, road('road_sports_west_service_path'), 5.5, 0.05),
    buildRibbon(ctx, road('road_athletics_edge_connector'), 4.5, 0.05),
  ];
  mergeAndAdd(ctx, asphalt, SvnitMaterials.asphalt(), 6.0, 'svnitRoadsAsphalt');

  // --- paving: corrected interior academic roads from the standard basemap. ---
  const paving = [
    buildRibbon(ctx, mainSpine, layout.SVNIT.avenueHalfWidth, 0.07),
    buildRibbon(ctx, adminLibrarySpine, 5.3, 0.07),
    buildRibbon(ctx, road('road_west_gate_academic_connector'), 4.3, 0.07),
    buildRibbon(ctx, road('road_academic_west_service_grid'), 4.0, 0.07),
    buildRibbon(ctx, road('road_academic_mid_cross_road'), 4.0, 0.07),
    buildRibbon(ctx, road('road_library_maths_loop'), 4.2, 0.07),
    buildRibbon(ctx, road('road_library_sports_connector'), 4.3, 0.07),
    buildRibbon(ctx, road('road_ne_residential_connector'), 4.3, 0.07),
    buildRibbon(ctx, road('road_west_edge_kargil_lake'), 3.6, 0.07),
    buildRibbon(ctx, road('road_gate1_east_sbi_atm_spur'), 3.4, 0.07),
    buildDisc(ctx, 0, 0, 13, 28, 0.085),      // clear paved spawn plaza
  ];
  mergeAndAdd(ctx, paving, SvnitMaterials.paving(), 2.5, 'svnitPavingAvenue');

  // --- dirt: cycle paths + the View-Garden ring walk + soft road verges that
  //     sit just BELOW the tarmac so a thin worn-earth shoulder peeks out and
  //     blends lawn into road (no hard cut). ---
  const dirt = [
    buildRibbon(ctx, linePts(0, 16, -170, 140, step), 1.6, 0.06),          // plaza -> lake
    buildRibbon(ctx, linePts(-170, 140, lk.x + ringR, lk.z, step), 1.6, 0.06),
    buildRibbon(ctx, linePts(0, -16, -20, -150, step), 1.6, 0.06),         // plaza -> south
    buildRibbon(ctx, linePts(-150, 200, 145, 200, step), 1.5, 0.06),       // E–W lawn path
    buildRibbon(ctx, ringPts(lk.x, lk.z, ringR, 44), 1.8, 0.06, true),     // View-Garden ring walk
    buildRibbon(ctx, mainSpine, layout.SVNIT.avenueHalfWidth + 1.7, 0.045), // avenue shoulder
    buildRibbon(ctx, adminLibrarySpine, 6.6, 0.045),                        // admin/library spine shoulder
    buildRibbon(ctx, linePts(Z.piplodRoadX, -half, Z.piplodRoadX, half, step), 9.7, 0.04),     // Piplod shoulder
  ];
  mergeAndAdd(ctx, dirt, SvnitMaterials.dirt(), 3.0, 'svnitDirtPaths');

  // raised kerbs + painted lane/zebra markings (avenue + plaza)
  buildKerbs(ctx);
  buildRoadMarkings(ctx);
}

// ============================================================
// 2b. KERBS + ROAD MARKINGS (avenue spine + spawn plaza)
// ============================================================
function buildKerbs(ctx) {
  const { layout } = ctx;
  const aHalf = layout.SVNIT.avenueHalfWidth;
  const avenue = surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 10);
  // centred kerb cross-section: outer wall -> top -> inner wall (open bottom).
  const prof = [{ o: -0.14, y: 0.02 }, { o: -0.14, y: 0.2 }, { o: 0.14, y: 0.2 }, { o: 0.14, y: 0.02 }];
  const strips = [
    buildExtrudedStrip(ctx, offsetPolyline(avenue, aHalf + 0.16), prof),
    buildExtrudedStrip(ctx, offsetPolyline(avenue, -aHalf - 0.16), prof),
    buildExtrudedStrip(ctx, ringPts(0, 0, 13.2, 44), prof, true),          // plaza rim
  ].filter(Boolean);
  if (!strips.length) return;
  const merged = strips.length === 1 ? strips[0] : mergeGeometries(strips, false);
  for (const g of strips) if (g !== merged) g.dispose();
  const mat = new THREE.MeshStandardMaterial({ color: 0xcac5b9, roughness: 0.85, metalness: 0.0 });
  const mesh = new THREE.Mesh(merged, mat);
  mesh.name = 'svnitKerbs'; mesh.receiveShadow = true; mesh.castShadow = false;
  ctx.group.add(mesh);
}

function buildRoadMarkings(ctx) {
  const { layout } = ctx;
  const quads = [];
  const lift = 0.12;                          // above paving (0.07) & plaza disc (0.085)
  const avenue = surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 8);
  // dashed centre line and edge strokes follow the corrected basemap spine.
  forEachPolylineSample(avenue, 7, (p, tx, tz, i) => {
    if (i % 2 === 0) quads.push(flatQuad(ctx, p.x, p.z, 0.26, 3.2, lift, Math.atan2(tx, tz)));
  });
  forEachPolylineSample(avenue, 12, (p, tx, tz) => {
    const px = -tz, pz = tx, yaw = Math.atan2(tx, tz);
    quads.push(flatQuad(ctx, p.x + px * 5.8, p.z + pz * 5.8, 0.2, 10, lift, yaw));
    quads.push(flatQuad(ctx, p.x - px * 5.8, p.z - pz * 5.8, 0.2, 10, lift, yaw));
  });
  // zebra crossings (continental bars across the carriageway) at key corrected
  // spine junctions; local +Z follows the road tangent.
  const zebra = (p, tx, tz) => {
    const yaw = Math.atan2(tx, tz);
    for (let b = 0; b < 6; b++) {
      const d = (b - 2.5) * 0.95;
      quads.push(flatQuad(ctx, p.x + tx * d, p.z + tz * d, 11.6, 0.55, lift + 0.004, yaw));
    }
    quads.push(flatQuad(ctx, p.x - tx * 4.6, p.z - tz * 4.6, 5.4, 0.42, lift, yaw));
    quads.push(flatQuad(ctx, p.x + tx * 4.6, p.z + tz * 4.6, 5.4, 0.42, lift, yaw));
  };
  forEachPolylineSample(avenue, 135, (p, tx, tz) => zebra(p, tx, tz));
  // dashed delineation ring around the spawn plaza (roundabout read)
  const segs = 48, rr = 11.2;
  for (let i = 0; i < segs; i += 2) {
    const a = (i / segs) * Math.PI * 2;
    quads.push(flatQuad(ctx, Math.cos(a) * rr, Math.sin(a) * rr, 1.1, 0.26, lift, a + HALF_PI));
  }
  const merged = mergeGeometries(quads, false);
  for (const q of quads) q.dispose();
  if (!merged) return;
  const mat = new THREE.MeshStandardMaterial({
    color: 0xeae6da, roughness: 0.72, metalness: 0.0,
    emissive: 0x141312, emissiveIntensity: 0.25,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(merged, mat);
  mesh.name = 'svnitRoadMarkings'; mesh.receiveShadow = false; mesh.castShadow = false;
  ctx.group.add(mesh);
}

// ============================================================
// 3. LAKE / VIEW GARDEN water
// ============================================================
function buildLake(ctx) {
  const { layout } = ctx;
  const lk = layout.ZONES.lake;
  const ti = tierIndex(ctx);
  const segs = [24, 32, 48, 64][ti];
  const waterY = 0.2;
  const discR = lk.r * 0.6;                    // tucks under the rising bank (scales with the lake)
  const lakeR = lk.r * 0.42;                   // visible waterline radius (shader)

  const geom = new THREE.CircleGeometry(discR, segs);
  geom.rotateX(-HALF_PI);
  geom.translate(lk.x, waterY, lk.z);

  const sunDir = new THREE.Vector3(-0.35, 0.8, 0.25).normalize();
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uLakeR: { value: lakeR },
      uLakeC: { value: new THREE.Vector2(lk.x, lk.z) },
      uWaterDeep: { value: new THREE.Color(0x21506a) },
      uWaterShallow: { value: new THREE.Color(0x4f8a86) },
      uSkyHorizon: { value: new THREE.Color(0xcfe6f2) },
      uSkyZenith: { value: new THREE.Color(0x5a9bd0) },
      uSunDir: { value: sunDir },
      uSunColor: { value: new THREE.Color(0xfff6e2) },
      uFoamColor: { value: new THREE.Color(0xdcdcc8) },
    },
    vertexShader: LAKE_VS,
    fragmentShader: LAKE_FS,
    fog: false,
  });
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = 1.0;
  mat.polygonOffsetUnits = 1.0;

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'svnitLake';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  ctx.group.add(mesh);

  const uTime = mat.uniforms.uTime;
  ctx.addUpdater((dt, elapsed) => { uTime.value = elapsed; });
}

// ============================================================
// 3b. LAKE GARDEN detail — lotus pads + stone ghat steps + a small fountain
// (all static; tier-gated; sits on the View-Garden water at the NW lake)
// ============================================================
function buildLakeGarden(ctx) {
  const { layout, rng } = ctx;
  const lk = layout.ZONES.lake;
  const ti = tierIndex(ctx);
  const waterY = 0.2;
  const lakeR = lk.r * 0.42;                  // matches buildLake's visible water radius

  // --- lotus pads floating on the water (instanced) ---
  const padN = [0, 12, 22, 34][ti];
  if (padN > 0) {
    const mesh = new THREE.InstancedMesh(makeLotusGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.0 }), padN);
    mesh.name = 'svnitLotus'; mesh.castShadow = false; mesh.receiveShadow = false;
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3();
    for (let i = 0; i < padN; i++) {
      const a = rng() * Math.PI * 2, rr = Math.sqrt(rng()) * lakeR * 0.9;
      const x = lk.x + Math.cos(a) * rr, z = lk.z + Math.sin(a) * rr, sc = 0.7 + rng() * 0.9;
      e.set(0, rng() * Math.PI * 2, 0); q.setFromEuler(e);
      p.set(x, waterY + 0.05, z); s.set(sc, sc, sc);
      m.compose(p, q, s); mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }

  // --- ghat: 3 full-ring stone steps lining the water edge (kund look) ---
  {
    const steps = [];
    const stone = [0xcdbfa0, 0xbcab86];
    for (let k = 0; k < 3; k++) {
      const ri = lakeR + 0.2 + k * 1.1, ro = ri + 1.1, yy = waterY + 0.06 + k * 0.16;
      const tread = new THREE.RingGeometry(ri, ro, 40, 1); tread.rotateX(-HALF_PI); tread.translate(lk.x, yy, lk.z);
      steps.push(bakeColor(tread, stone[k % 2]));
      const riser = new THREE.CylinderGeometry(ri, ri, 0.2, 40, 1, true); riser.translate(lk.x, yy - 0.1, lk.z);
      steps.push(bakeColor(riser, 0x9c8e6e));
    }
    const merged = mergeGeometries(steps, false);
    for (const g of steps) g.dispose();
    if (merged) {
      const ghat = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }));
      ghat.name = 'svnitGhat'; ghat.receiveShadow = true; ghat.castShadow = false;
      ctx.group.add(ghat);
    }
  }

  // --- small ornamental fountain near the centre (stone basin + translucent jet) ---
  {
    const baseParts = [
      bakeColor(new THREE.CylinderGeometry(2.4, 2.7, 0.7, 16).translate(0, 0.35, 0), 0xcabfa6),
      bakeColor(new THREE.CylinderGeometry(1.9, 1.9, 0.18, 16).translate(0, 0.62, 0), 0x2f6b74),
      bakeColor(new THREE.CylinderGeometry(0.3, 0.5, 1.6, 10).translate(0, 1.2, 0), 0xcabfa6),
      bakeColor(new THREE.CylinderGeometry(1.1, 0.4, 0.3, 12).translate(0, 2.0, 0), 0xcabfa6),
    ];
    const basin = mergeGeometries(baseParts, false);
    for (const g of baseParts) g.dispose();
    const baseMesh = new THREE.Mesh(basin, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.05 }));
    baseMesh.position.set(lk.x, waterY + 0.02, lk.z); baseMesh.name = 'svnitFountainBase';
    baseMesh.castShadow = false; baseMesh.receiveShadow = false;
    ctx.group.add(baseMesh);

    const jet = new THREE.CylinderGeometry(0.06, 0.32, 3.4, 8, 1, true); jet.translate(0, 3.8, 0);
    const spray = new THREE.SphereGeometry(0.5, 8, 6); spray.translate(0, 5.6, 0);
    const jetGeo = mergeGeometries([jet, spray], false); jet.dispose(); spray.dispose();
    const jetMesh = new THREE.Mesh(jetGeo, new THREE.MeshStandardMaterial({
      color: 0xcfeaf6, transparent: true, opacity: 0.5, roughness: 0.25, metalness: 0.0,
      emissive: 0x2a4a5a, emissiveIntensity: 0.25, depthWrite: false,
    }));
    jetMesh.position.set(lk.x, waterY + 0.02, lk.z); jetMesh.name = 'svnitFountainJet';
    jetMesh.castShadow = false; jetMesh.receiveShadow = false;
    ctx.group.add(jetMesh);
  }
}

// ============================================================
// Geometry for instanced props
// ============================================================
// Luminaire local position (the arm reaches out +x); the glow lens instance is
// placed here so it lines up with the lamp head on every instance/yaw.
const LAMP_LENS = { x: 0.86, y: 4.62, z: 0 };

function makeLampGeometry() {
  const parts = [];
  const foot = new THREE.CylinderGeometry(0.22, 0.30, 0.5, 8, 1); foot.translate(0, 0.25, 0);       // base flare
  const post = new THREE.CylinderGeometry(0.085, 0.15, 4.5, 8, 1); post.translate(0, 2.55, 0);      // tapered pole
  const collar = new THREE.CylinderGeometry(0.13, 0.13, 0.16, 8, 1); collar.translate(0, 4.82, 0);  // top collar
  const arm = new THREE.BoxGeometry(0.95, 0.1, 0.12); arm.translate(0.42, 4.78, 0);                  // cantilever arm
  const housing = new THREE.BoxGeometry(0.52, 0.24, 0.34); housing.translate(LAMP_LENS.x, 4.7, 0);   // lantern housing
  for (const g of [foot, post, collar, arm, housing]) { parts.push(g.toNonIndexed()); g.dispose(); }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  scaleUV(merged, 1.5);
  return merged;
}

/** Emissive lens that sits under the lantern housing (reads as a lit lamp + blooms). */
function makeLampGlowGeometry() {
  const g = new THREE.BoxGeometry(0.36, 0.14, 0.28);
  g.translate(LAMP_LENS.x, LAMP_LENS.y - 0.1, LAMP_LENS.z);
  return g;
}

/** Bushy tree canopy as ONE merged cluster (still one instance per tree). Lobe
 *  count + subdivision scale with tier so MEDIUM stays cheap. */
function makeCanopyGeometry(ti) {
  const detail = ti >= 2 ? 1 : 0;                       // smoother blobs on HIGH/ULTRA
  // Fuller multi-lobe crowns: more, better-spread lobes at higher tiers so the
  // silhouette reads as a real layered canopy rather than a few blobs. One
  // instance per tree regardless of lobe count (it's all merged here).
  const sets = [
    // low
    [{ x: 0, y: 0, z: 0, r: 1.0 }, { x: 0.46, y: 0.16, z: 0.02, r: 0.6 }, { x: -0.44, y: 0.06, z: 0.18, r: 0.58 }, { x: 0.05, y: 0.36, z: -0.1, r: 0.55 }],
    // medium — tasteful uplift: 6 lobes for a rounded, layered crown
    [{ x: 0, y: 0, z: 0, r: 1.0 }, { x: 0.5, y: 0.14, z: 0.05, r: 0.66 }, { x: -0.48, y: 0.05, z: 0.2, r: 0.64 },
     { x: 0.08, y: 0.46, z: -0.12, r: 0.66 }, { x: -0.16, y: 0.2, z: -0.46, r: 0.58 }, { x: 0.28, y: -0.06, z: 0.4, r: 0.54 }],
    // high+ — denser, with crown-top + skirt lobes for volume
    [{ x: 0, y: 0, z: 0, r: 1.0 }, { x: 0.52, y: 0.16, z: 0.08, r: 0.68 }, { x: -0.5, y: 0.06, z: 0.22, r: 0.66 },
     { x: 0.1, y: 0.5, z: -0.14, r: 0.7 }, { x: -0.18, y: 0.24, z: -0.5, r: 0.62 }, { x: 0.34, y: -0.04, z: 0.44, r: 0.58 },
     { x: -0.4, y: -0.1, z: -0.2, r: 0.56 }, { x: 0.02, y: 0.7, z: 0.04, r: 0.5 }],
  ];
  const lobes = sets[Math.min(2, ti)];
  const parts = [];
  for (const l of lobes) {
    const g = new THREE.IcosahedronGeometry(l.r, detail);
    g.translate(l.x, l.y, l.z);
    parts.push(g.toNonIndexed());
    g.dispose();
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();

  // Bake a vertical brightness gradient (darker underside -> brighter crown) plus
  // a touch of per-vertex speckle as vertex colours. The instanced per-tree tint
  // multiplies this, so every canopy gets free fake-AO / sky-lit depth at no
  // draw-call or per-frame cost.
  const pos = merged.attributes.position;
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) { const y = pos.getY(i); if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const span = Math.max(0.001, maxY - minY);
  const cArr = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = (pos.getY(i) - minY) / span;
    const b = 0.62 + 0.46 * t;                                   // underside .62 -> crown 1.08
    const sp = 0.93 + jHash(pos.getX(i) * 3.7, pos.getZ(i) * 3.7) * 0.14;
    const v = b * sp;
    cArr[i * 3] = v; cArr[i * 3 + 1] = v; cArr[i * 3 + 2] = v;
  }
  merged.setAttribute('color', new THREE.BufferAttribute(cArr, 3));
  return merged;
}

function makeBenchGeometry() {
  const WOOD = 0x9a6536, WOOD2 = 0x86552c, METAL = 0x3a3d42;
  const parts = [];
  // slatted seat (3 boards with gaps) + slatted backrest (2 boards)
  for (const sz of [-0.18, 0.0, 0.18]) parts.push(bakeColor(new THREE.BoxGeometry(1.7, 0.07, 0.14).translate(0, 0.5, sz), WOOD));
  for (const sy of [0.74, 0.95]) parts.push(bakeColor(new THREE.BoxGeometry(1.7, 0.1, 0.06).translate(0, sy, -0.22), WOOD2));
  // dark metal end frames + front rail + back stiles
  for (const sx of [-0.76, 0.76]) {
    parts.push(bakeColor(new THREE.BoxGeometry(0.07, 0.5, 0.5).translate(sx, 0.25, 0), METAL));
    parts.push(bakeColor(new THREE.BoxGeometry(0.07, 0.66, 0.06).translate(sx, 0.66, -0.22), METAL));
  }
  parts.push(bakeColor(new THREE.BoxGeometry(1.62, 0.05, 0.05).translate(0, 0.12, 0.2), METAL));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Columnar Ashoka tree: thin trunk + 3 stacked tapering dark-green cones (base
 *  at y=0, ~7.5 m at unit scale). Baked vertex colours so one instanced mesh. */
function makeAshokaGeometry() {
  const parts = [bakeColor(new THREE.CylinderGeometry(0.10, 0.17, 1.5, 6, 1).translate(0, 0.75, 0), 0x6b513a)];
  for (const c of [{ yb: 1.0, h: 3.6, r: 1.05 }, { yb: 2.9, h: 3.3, r: 0.82 }, { yb: 4.7, h: 3.0, r: 0.52 }]) {
    parts.push(bakeColor(new THREE.ConeGeometry(c.r, c.h, 8).translate(0, c.yb + c.h * 0.5, 0), 0x356b30));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Lotus cluster: two flat green pads + a pink bud, for the lake garden. */
function makeLotusGeometry() {
  const pad = new THREE.CircleGeometry(0.62, 8); pad.rotateX(-HALF_PI);
  const pad2 = new THREE.CircleGeometry(0.4, 7); pad2.rotateX(-HALF_PI); pad2.translate(0.55, 0.01, 0.22);
  const bud = new THREE.ConeGeometry(0.13, 0.34, 6); bud.translate(-0.16, 0.18, -0.12);
  const parts = [bakeColor(pad, 0x3f7d3a), bakeColor(pad2, 0x4f8a45), bakeColor(bud, 0xe87bb0)];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// ---- furniture / parking / festoon geometries (baked colour; body=white so the
//      per-instance instanceColor tints just the bodywork). Vehicles face +x. ----
function makeCarGeometry() {
  const BODY = 0xffffff, GLASS = 0x1f2c34, TIRE = 0x161719, LIGHT = 0xf6e8b8;
  const parts = [
    bakeColor(new THREE.BoxGeometry(4.0, 0.7, 1.82).translate(0, 0.62, 0), BODY),
    bakeColor(new THREE.BoxGeometry(2.2, 0.62, 1.6).translate(-0.15, 1.2, 0), BODY),
    bakeColor(new THREE.BoxGeometry(2.05, 0.5, 1.66).translate(-0.15, 1.2, 0), GLASS),
  ];
  for (const wx of [-1.25, 1.25]) for (const wz of [-0.92, 0.92]) {
    parts.push(bakeColor(new THREE.CylinderGeometry(0.36, 0.36, 0.24, 10).rotateX(Math.PI / 2).translate(wx, 0.36, wz), TIRE));
  }
  for (const wz of [-0.62, 0.62]) parts.push(bakeColor(new THREE.BoxGeometry(0.12, 0.22, 0.32).translate(2.0, 0.62, wz), LIGHT));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function makeTwoWheelerGeometry() {
  const BODY = 0xffffff, TIRE = 0x161719, METAL = 0x9a9ea6, SEAT = 0x202227;
  const parts = [];
  for (const wx of [-0.62, 0.62]) parts.push(bakeColor(new THREE.CylinderGeometry(0.28, 0.28, 0.12, 10).rotateX(Math.PI / 2).translate(wx, 0.28, 0), TIRE));
  parts.push(bakeColor(new THREE.BoxGeometry(1.05, 0.34, 0.32).translate(0, 0.62, 0), BODY));
  parts.push(bakeColor(new THREE.BoxGeometry(0.34, 0.42, 0.32).translate(0.58, 0.56, 0), BODY));
  parts.push(bakeColor(new THREE.BoxGeometry(0.55, 0.12, 0.32).translate(-0.28, 0.82, 0), SEAT));
  parts.push(bakeColor(new THREE.BoxGeometry(0.06, 0.06, 0.5).translate(0.62, 1.02, 0), METAL));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function makeDustbinGeometry() {
  const parts = [
    bakeColor(new THREE.CylinderGeometry(0.32, 0.28, 0.9, 10).translate(0, 0.45, 0), 0xffffff),  // body (tinted)
    bakeColor(new THREE.CylinderGeometry(0.35, 0.33, 0.12, 10).translate(0, 0.96, 0), 0x26282c), // lid
  ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function makeBollardGeometry() {
  const parts = [
    bakeColor(new THREE.CylinderGeometry(0.13, 0.15, 0.85, 8).translate(0, 0.42, 0), 0x5b5f66),
    bakeColor(new THREE.CylinderGeometry(0.155, 0.155, 0.12, 8).translate(0, 0.62, 0), 0xe6e2d6), // hi-vis band
    bakeColor(new THREE.SphereGeometry(0.14, 8, 6).translate(0, 0.86, 0), 0x5b5f66),
  ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function makeSignpostGeometry() {
  const parts = [bakeColor(new THREE.CylinderGeometry(0.1, 0.12, 3.2, 8).translate(0, 1.6, 0), 0x6a6f78)];
  for (const a of [{ y: 2.9, d: 1, c: 0x2f6ea0 }, { y: 2.45, d: -1, c: 0x2f7d4f }, { y: 2.0, d: 1, c: 0xb5532f }]) {
    parts.push(bakeColor(new THREE.BoxGeometry(1.8, 0.34, 0.08).translate(a.d * 1.0, a.y, 0), a.c));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** A cross-avenue bunting span (cord + downward triangle flags), centred at x=0. */
function makeFestoonGeometry() {
  const W = 16, parts = [bakeColor(new THREE.BoxGeometry(W, 0.05, 0.05).translate(0, 0, 0), 0x33363b)];
  const cols = [0xe2554b, 0xf2c14e, 0x46c06b, 0x4d8bff, 0x9b6bcf, 0xef7d3b];
  const n = 11;
  for (let i = 0; i < n; i++) {
    const x = -W / 2 + W * (i / (n - 1));
    const tri = new THREE.ConeGeometry(0.26, 0.55, 3); tri.rotateX(Math.PI); tri.translate(x, -0.32, 0);
    parts.push(bakeColor(tri, cols[i % cols.length]));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Festive techfest banner texture (one canvas, shared by the avenue banners). */
function makeBannerTexture(text) {
  if (typeof document === 'undefined') return null;
  const W = 256, H = 120;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  const grad = g.createLinearGradient(0, 0, W, 0); grad.addColorStop(0, '#7a1fa2'); grad.addColorStop(1, '#15639c');
  g.fillStyle = grad; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#ffd24a'; g.lineWidth = 8; g.strokeRect(6, 6, W - 12, H - 12);
  g.fillStyle = '#ffffff'; g.font = 'bold 34px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, W / 2, H / 2, W - 28);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; return t;
}

// ============================================================
// 4 + 5. TREES (instanced) + lamps + benches + lake hedge
// ============================================================
function buildVegetationAndProps(ctx) {
  const { layout, rng } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);
  const lk = Z.lake;
  const roadClearance = [
    surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 18),
    surveyedRoadPts(layout, 'road_south_hostel_connector', 18),
    surveyedRoadPts(layout, 'road_hostel_8_9_10_spine', 18),
    surveyedRoadPts(layout, 'road_west_gate_academic_connector', 18),
    surveyedRoadPts(layout, 'road_academic_mid_cross_road', 18),
  ];

  // Real surveyed buildings + sports fields to keep props clear of (open gardens ok).
  const BUILDINGS = [
    Z.arcBuilding, Z.hydraulicsLab, Z.lectureTheatre, Z.administration, Z.staffClub,
    Z.cse, Z.ee, Z.niet, Z.canteen, Z.classRooms, Z.boilerLab, Z.icEngineLab,
    Z.cryogenicsLab, Z.cadLab, Z.dispensary, Z.deptPhysics, Z.deptMath, Z.library,
    Z.estateSection, Z.vivekanandaBhavan, Z.bhabhaBhavan, Z.gym, Z.physEd,
    Z.temple, Z.shootingRange,
  ];
  const FIELDS = [Z.athletics, Z.sacGround, Z.volleyball];
  const blocked = (x, z, skipRoads) => {
    if (x * x + z * z < 16 * 16) return true;                         // spawn plaza
    if ((x - lk.x) * (x - lk.x) + (z - lk.z) * (z - lk.z) < 30 * 30) return true; // lake water
    for (let i = 0; i < FIELDS.length; i++) if (inRectPad(FIELDS[i], x, z, 6)) return true;
    for (let i = 0; i < BUILDINGS.length; i++) if (inRectPad(BUILDINGS[i], x, z, 4)) return true;
    if (!skipRoads) {
      for (let i = 0; i < roadClearance.length; i++) if (distanceToPolyline(x, z, roadClearance[i]) < 9) return true;
      if (Math.abs(x - Z.piplodRoadX) < 12) return true;             // Piplod Rd
      if (z > 452) return true;                                      // Surat–Dumas frontage
    }
    return false;
  };

  // ---- collect tree positions ----
  const treeCap = [260, 640, 1200, 1800][ti];
  const trees = [];
  const pushTree = (x, z, skipRoads, bloomP = 0.08) => {
    if (trees.length >= treeCap) return;
    if (blocked(x, z, skipRoads)) return;
    trees.push({
      x, z,
      h: 4.2 + rng() * 4.0,            // trunk height
      r: 0.8 + rng() * 0.6,            // trunk radius scale
      c: 2.3 + rng() * 1.7,            // canopy radius
      g: 0.82 + rng() * 0.32,          // green tint variation
      bloom: rng() < bloomP,           // flowering (gulmohar/laburnum) canopy
    });
  };

  // Tree-lined roads: rows along both sides of each surveyed road. The avenue gets
  // plenty of flowering gulmohar; other roads a lighter sprinkle.
  const aSpace = [26, 18, 14, 11][ti];
  const rowTreesAlong = (x0, z0, x1, z1, offset, spacing, bloomP = 0.08) => {
    const pts = linePts(x0, z0, x1, z1, spacing);
    rowTreesAlongPts(pts, offset, spacing, bloomP);
  };
  const rowTreesAlongPts = (srcPts, offset, spacing, bloomP = 0.08) => {
    const pts = samplePolyline(srcPts, spacing);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const px = -tz, pz = tx;
      pushTree(pts[i].x + px * offset, pts[i].z + pz * offset, true, bloomP);
      pushTree(pts[i].x - px * offset, pts[i].z - pz * offset, true, bloomP);
    }
  };
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', aSpace), 9.5, aSpace, 0.45);
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_south_hostel_connector', aSpace), 9, aSpace * 1.3, 0.22);
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_hostel_8_9_10_spine', aSpace), 9, aSpace * 1.3, 0.2);
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_west_edge_kargil_lake', aSpace), 7, aSpace * 1.3, 0.3);
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_west_gate_academic_connector', aSpace), 8, aSpace * 1.4, 0.2);
  rowTreesAlong(Z.piplodRoadX, -460, Z.piplodRoadX, 460, 14, aSpace * 1.4, 0.14);// Piplod Rd
  rowTreesAlongPts(surveyedRoadPts(layout, 'road_north_frontage', aSpace), 11, aSpace * 1.5, 0.14);
  // Lake View-Garden ring of trees.
  const gRingR = lk.r * 0.78;
  for (let i = 0; i < 20; i++) { const a = (i / 20) * Math.PI * 2; pushTree(lk.x + Math.cos(a) * gRingR, lk.z + Math.sin(a) * gRingR, true, 0.18); }

  // Scatter across the central lawns / academic belt until we hit the tier cap.
  let guard = 0;
  while (trees.length < treeCap && guard < treeCap * 14) {
    guard++;
    const x = -270 + rng() * 500;          // [-270, 230]
    const z = -100 + rng() * 495;          // [-100, 395]
    pushTree(x, z, false, 0.1);
  }

  // ---- build trunk + canopy instanced meshes ----
  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const scl = new THREE.Vector3();
  const ident = new THREE.Quaternion();
  const col = new THREE.Color();

  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.42, 1, 7, 1);
  trunkGeo.translate(0, 0.5, 0);            // base at y=0 (flared root for a fuller bole)
  const trunkMesh = new THREE.InstancedMesh(trunkGeo, SvnitMaterials.bark(), trees.length);
  trunkMesh.name = 'svnitTreeTrunks';
  trunkMesh.castShadow = false; trunkMesh.receiveShadow = false;
  trunkMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  const canopyGeo = makeCanopyGeometry(ti);   // bushy multi-lobe cluster (one instance/tree)
  // vertexColors picks up the baked crown gradient; instanceColor still tints per tree.
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0x567f37, roughness: 0.93, metalness: 0.0, flatShading: true, vertexColors: true });
  // flowering canopies use a WHITE base so the warm per-instance colour reads true
  // (gulmohar red-orange / laburnum yellow) instead of multiplying the green.
  const bloomMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0, flatShading: true, vertexColors: true });

  let greenN = 0, bloomN = 0;
  for (let i = 0; i < trees.length; i++) (trees[i].bloom ? bloomN++ : greenN++);

  const canopyMesh = new THREE.InstancedMesh(canopyGeo, canopyMat, Math.max(1, greenN));
  canopyMesh.name = 'svnitTreeCanopies';
  canopyMesh.castShadow = false; canopyMesh.receiveShadow = false;
  canopyMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  canopyMesh.count = greenN;

  const bloomMesh = new THREE.InstancedMesh(canopyGeo, bloomMat, Math.max(1, bloomN));
  bloomMesh.name = 'svnitTreeBlossoms';
  bloomMesh.castShadow = false; bloomMesh.receiveShadow = false;
  bloomMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  bloomMesh.count = bloomN;

  let gi = 0, bi = 0;
  for (let i = 0; i < trees.length; i++) {
    const tr = trees[i];
    const y = layout.groundY(tr.x, tr.z);
    pos.set(tr.x, y, tr.z);
    scl.set(tr.r, tr.h, tr.r);
    mtx.compose(pos, ident, scl);
    trunkMesh.setMatrixAt(i, mtx);

    pos.set(tr.x, y + tr.h * 0.92, tr.z);
    if (tr.bloom) {
      scl.set(tr.c * 1.04, tr.c * 0.82, tr.c * 1.04);   // gulmohar: a bit wider/flatter
      mtx.compose(pos, ident, scl);
      bloomMesh.setMatrixAt(bi, mtx);
      if (rng() < 0.72) col.setRGB(0.85 + rng() * 0.15, 0.26 + rng() * 0.16, 0.12 + rng() * 0.08); // gulmohar red-orange
      else col.setRGB(0.93, 0.82 + rng() * 0.12, 0.22 + rng() * 0.12);                              // laburnum yellow
      bloomMesh.setColorAt(bi, col);
      bi++;
    } else {
      scl.set(tr.c, tr.c * 0.92, tr.c);
      mtx.compose(pos, ident, scl);
      canopyMesh.setMatrixAt(gi, mtx);
      col.setRGB(tr.g * (0.9 + rng() * 0.18), tr.g, tr.g * (0.68 + rng() * 0.3));
      canopyMesh.setColorAt(gi, col);
      gi++;
    }
  }
  trunkMesh.instanceMatrix.needsUpdate = true;
  canopyMesh.instanceMatrix.needsUpdate = true;
  if (canopyMesh.instanceColor) canopyMesh.instanceColor.needsUpdate = true;
  bloomMesh.instanceMatrix.needsUpdate = true;
  if (bloomMesh.instanceColor) bloomMesh.instanceColor.needsUpdate = true;
  ctx.group.add(trunkMesh);
  ctx.group.add(canopyMesh);
  if (bloomN > 0) ctx.group.add(bloomMesh);

  // ---- lake hedge: ring of instanced shrubs (reuse the canopy material) ----
  const shrubN = [0, 26, 40, 56][ti];
  if (shrubN > 0) {
    const shrubMesh = new THREE.InstancedMesh(canopyGeo, canopyMat, shrubN);
    shrubMesh.name = 'svnitLakeHedge';
    shrubMesh.castShadow = false; shrubMesh.receiveShadow = false;
    for (let i = 0; i < shrubN; i++) {
      const a = (i / shrubN) * Math.PI * 2 + rng() * 0.15;
      const rr = lk.r * 0.7 + rng() * 5;
      const x = lk.x + Math.cos(a) * rr, z = lk.z + Math.sin(a) * rr;
      const s = 0.9 + rng() * 0.7;
      pos.set(x, layout.groundY(x, z) + s * 0.5, z);
      scl.set(s, s * 0.8, s);
      mtx.compose(pos, ident, scl);
      shrubMesh.setMatrixAt(i, mtx);
      col.setRGB(0.7 + rng() * 0.2, 0.85, 0.55 + rng() * 0.2);
      shrubMesh.setColorAt(i, col);
    }
    shrubMesh.instanceMatrix.needsUpdate = true;
    if (shrubMesh.instanceColor) shrubMesh.instanceColor.needsUpdate = true;
    ctx.group.add(shrubMesh);
  }

  // ---- lamp posts along the main roads (alternating sides) ----
  const lamps = [];
  const lSpace = [44, 32, 25, 20][ti];
  const rowLampsAlong = (x0, z0, x1, z1, offset, spacing) => {
    const pts = linePts(x0, z0, x1, z1, spacing);
    rowLampsAlongPts(pts, offset, spacing);
  };
  const rowLampsAlongPts = (srcPts, offset, spacing) => {
    const pts = samplePolyline(srcPts, spacing);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
      let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
      const px = -tz, pz = tx, side = (i % 2) ? 1 : -1;
      const x = pts[i].x + px * offset * side, z = pts[i].z + pz * offset * side;
      const ix = -px * side, iz = -pz * side;     // inward (toward the carriageway)
      const yaw = Math.atan2(-iz, ix);            // rotate the +x arm to face inward
      if (!blocked(x, z, true)) lamps.push({ x, z, a: yaw });
    }
  };
  rowLampsAlongPts(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', lSpace), 8.5, lSpace);
  rowLampsAlong(Z.piplodRoadX, -440, Z.piplodRoadX, 440, 12, lSpace * 1.3);// Piplod Rd
  rowLampsAlongPts(surveyedRoadPts(layout, 'road_south_hostel_connector', lSpace), 8, lSpace * 1.3);
  rowLampsAlongPts(surveyedRoadPts(layout, 'road_west_edge_kargil_lake', lSpace), 6, lSpace * 1.4);
  rowLampsAlongPts(surveyedRoadPts(layout, 'road_hostel_8_9_10_spine', lSpace), 8, lSpace * 1.4);

  if (lamps.length) {
    const lampMesh = new THREE.InstancedMesh(makeLampGeometry(), SvnitMaterials.concrete(), lamps.length);
    lampMesh.name = 'svnitLamps';
    lampMesh.castShadow = false; lampMesh.receiveShadow = false;
    setRepeat(SvnitMaterials.concrete(), 3.0);
    // warm emissive lens under each lantern (reads as lit + blooms on MEDIUM+)
    const glowMat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffd79a, emissiveIntensity: 3.0, roughness: 1.0, metalness: 0.0 });
    const glowMesh = new THREE.InstancedMesh(makeLampGlowGeometry(), glowMat, lamps.length);
    glowMesh.name = 'svnitLampGlow';
    glowMesh.castShadow = false; glowMesh.receiveShadow = false;
    const lq = new THREE.Quaternion(), le = new THREE.Euler();
    for (let i = 0; i < lamps.length; i++) {
      const lx = lamps[i].x, lz = lamps[i].z;
      le.set(0, lamps[i].a || 0, 0); lq.setFromEuler(le);
      pos.set(lx, layout.groundY(lx, lz), lz);
      scl.set(1, 1, 1);
      mtx.compose(pos, lq, scl);
      lampMesh.setMatrixAt(i, mtx);
      glowMesh.setMatrixAt(i, mtx);
    }
    lampMesh.instanceMatrix.needsUpdate = true;
    glowMesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(lampMesh);
    ctx.group.add(glowMesh);
  }

  // ---- benches: ring the plaza, line the avenue, face the lake ----
  const quat = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const benches = [];
  const addBench = (x, z, faceAng) => { if (!blocked(x, z, true)) benches.push({ x, z, a: faceAng }); };
  for (let i = 0; i < 8; i++) {                    // plaza ring (face inward)
    const a = (i / 8) * Math.PI * 2;
    addBench(Math.cos(a) * 17, Math.sin(a) * 17, Math.atan2(-Math.cos(a), -Math.sin(a)));
  }
  const bSpace = [70, 48, 38, 30][ti];
  forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 24), bSpace, (p, tx, tz) => {
    const px = -tz, pz = tx;
    addBench(p.x + px * 9, p.z + pz * 9, Math.atan2(-pz, -px));
    addBench(p.x - px * 9, p.z - pz * 9, Math.atan2(pz, px));
  });
  for (let i = 0; i < [0, 6, 9, 12][ti]; i++) {    // around the lake (face the water)
    const a = (i / Math.max(1, [1, 6, 9, 12][ti])) * Math.PI * 2;
    const rr = lk.r * 0.8;
    addBench(lk.x + Math.cos(a) * rr, lk.z + Math.sin(a) * rr, Math.atan2(-Math.cos(a), -Math.sin(a)));
  }

  if (benches.length) {
    const benchMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.08 });
    const benchMesh = new THREE.InstancedMesh(makeBenchGeometry(), benchMat, benches.length);
    benchMesh.name = 'svnitBenches';
    benchMesh.castShadow = false; benchMesh.receiveShadow = false;
    for (let i = 0; i < benches.length; i++) {
      const b = benches[i];
      pos.set(b.x, layout.groundY(b.x, b.z), b.z);
      eul.set(0, b.a, 0); quat.setFromEuler(eul);
      scl.set(1, 1, 1);
      mtx.compose(pos, quat, scl);
      benchMesh.setMatrixAt(i, mtx);
    }
    benchMesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(benchMesh);
  }

  // ---- columnar Ashoka accent trees as an outer row along the avenue ----
  const ashCap = [0, 20, 38, 54][ti];
  if (ashCap > 0) {
    const aSp = [0, 26, 18, 14][ti];
    const aPos = [];
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', aSp), aSp, (p, tx, tz) => {
      if (aPos.length >= ashCap) return;
      const px = -tz, pz = tx;
      for (const sx of [-1, 1]) {
        const x = p.x + px * sx * (layout.SVNIT.avenueHalfWidth + 11.5);
        const z = p.z + pz * sx * (layout.SVNIT.avenueHalfWidth + 11.5);
        if (!blocked(x, z, true)) aPos.push({ x, z });
      }
    });
    if (aPos.length) {
      const ashMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0, flatShading: true });
      const ashMesh = new THREE.InstancedMesh(makeAshokaGeometry(), ashMat, aPos.length);
      ashMesh.name = 'svnitAshoka'; ashMesh.castShadow = false; ashMesh.receiveShadow = false;
      ashMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      for (let i = 0; i < aPos.length; i++) {
        const x = aPos[i].x, z = aPos[i].z, s = 0.85 + rng() * 0.5;
        pos.set(x, layout.groundY(x, z), z); scl.set(s * 0.92, s, s * 0.92);
        mtx.compose(pos, ident, scl); ashMesh.setMatrixAt(i, mtx);
        col.setRGB(0.82 + rng() * 0.22, 1.0, 0.78 + rng() * 0.22); ashMesh.setColorAt(i, col);
      }
      ashMesh.instanceMatrix.needsUpdate = true;
      if (ashMesh.instanceColor) ashMesh.instanceColor.needsUpdate = true;
      ctx.group.add(ashMesh);
    }
  }
}

// ============================================================
// 6. PARKING LOTS + STREET FURNITURE (instanced, tier-gated)
// ============================================================
function buildFurnitureParking(ctx) {
  const { layout, rng } = ctx;
  const Z = layout.ZONES;
  const HOSTELS = layout.HOSTELS || [];
  const ti = tierIndex(ctx);
  const lk = Z.lake;

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), scl = new THREE.Vector3(1, 1, 1);
  const quat = new THREE.Quaternion(), eul = new THREE.Euler(), col = new THREE.Color();
  const addInstanced = (geo, mat, items, name) => {
    if (!items.length) return;
    const m = new THREE.InstancedMesh(geo, mat, items.length);
    m.name = name; m.castShadow = false; m.receiveShadow = false; m.frustumCulled = false;
    m.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    let hasC = false;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      eul.set(0, it.a || 0, 0); quat.setFromEuler(eul);
      pos.set(it.x, it.y != null ? it.y : layout.groundY(it.x, it.z), it.z);
      scl.set(it.s || 1, it.s || 1, it.s || 1);
      mtx.compose(pos, quat, scl); m.setMatrixAt(i, mtx);
      if (it.c != null) { col.setHex(it.c); m.setColorAt(i, col); hasC = true; }
    }
    m.instanceMatrix.needsUpdate = true;
    if (hasC && m.instanceColor) m.instanceColor.needsUpdate = true;
    ctx.group.add(m);
  };

  // clear-area guard: keep lots off buildings (padded), spawn plaza, lake, avenue.
  const BLD = [
    Z.arcBuilding, Z.hydraulicsLab, Z.lectureTheatre, Z.administration, Z.staffClub,
    Z.cse, Z.ee, Z.niet, Z.canteen, Z.classRooms, Z.boilerLab, Z.icEngineLab,
    Z.cryogenicsLab, Z.cadLab, Z.dispensary, Z.deptPhysics, Z.deptMath, Z.library,
    Z.estateSection, Z.vivekanandaBhavan, Z.bhabhaBhavan, Z.gym, Z.physEd, Z.temple, Z.shootingRange,
  ];
  const all = BLD.concat(HOSTELS.map((h) => ({ x: h.x, z: h.z, w: 24, d: 56 })), [Z.athletics, Z.sacGround, Z.volleyball]);
  const rectClear = (cx, cz, hw, hd) => {
    if (Math.hypot(cx, cz) < 30) return false;
    if (Math.hypot(cx - lk.x, cz - lk.z) < lk.r + 6) return false;
    if (Math.abs(cx) < 10 && cz > -120 && cz < 460) return false;
    for (const r of all) {
      const RX = (r.w ? r.w / 2 : 12) + hw + 3, RZ = (r.d ? r.d / 2 : 12) + hd + 3;
      if (Math.abs(cx - r.x) < RX && Math.abs(cz - r.z) < RZ) return false;
    }
    return true;
  };

  // ---- parking lots (academic + hostel precincts) ----
  const candidates = [
    { cx: 178, cz: 30, w: 30, d: 34, kind: 'car' },
    { cx: 120, cz: 200, w: 28, d: 30, kind: 'car' },
    { cx: 232, cz: 45, w: 26, d: 34, kind: 'car' },
    { cx: 232, cz: -120, w: 26, d: 30, kind: 'car' },
    { cx: -170, cz: 40, w: 28, d: 30, kind: 'bike' },
    { cx: 150, cz: -40, w: 26, d: 28, kind: 'bike' },
    { cx: -150, cz: 178, w: 26, d: 28, kind: 'bike' },
    { cx: 300, cz: -60, w: 26, d: 30, kind: 'bike' },
  ];
  const lots = candidates.filter((c) => rectClear(c.cx, c.cz, c.w / 2, c.d / 2));

  const cars = [], bikes = [], pads = [], marks = [];
  const carCap = [0, 18, 38, 58][ti], bikeCap = [0, 34, 64, 96][ti];
  const CARCOL = [0xffffff, 0xb0b6be, 0x2c3138, 0x9c2b2b, 0x274b86, 0x2f6b40, 0xcdb24a, 0x8a8f98];
  const BIKECOL = [0x2c3138, 0x9c2b2b, 0x274b86, 0x2f6b40, 0xcdb24a, 0xc7c7c7];

  for (const lot of lots) {
    const g = new THREE.PlaneGeometry(lot.w, lot.d); g.rotateX(-HALF_PI);
    const uv = g.attributes.uv; for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * lot.w, uv.getY(i) * lot.d);
    g.translate(lot.cx, layout.groundY(lot.cx, lot.cz) + 0.05, lot.cz);
    pads.push(g);

    if (lot.kind === 'car') {
      const nc = Math.max(1, Math.floor(lot.w / 2.5));
      for (let k = 0; k <= nc; k++) marks.push(flatQuad(ctx, lot.cx - lot.w / 2 + k * (lot.w / nc), lot.cz, 0.12, lot.d * 0.92, 0.11));
      for (let r = 0; r < 2 && cars.length < carCap; r++) {
        for (let cI = 0; cI < nc && cars.length < carCap; cI++) {
          cars.push({ x: lot.cx - lot.w / 2 + 1.25 + cI * (lot.w / nc), z: lot.cz + (r ? 1 : -1) * (lot.d / 4), a: r ? Math.PI / 2 : -Math.PI / 2, c: CARCOL[cars.length % CARCOL.length] });
        }
      }
    } else {
      const nb = Math.max(1, Math.floor(lot.w / 1.05));
      for (let r = 0; r < 3 && bikes.length < bikeCap; r++) {
        for (let cI = 0; cI < nb && bikes.length < bikeCap; cI++) {
          bikes.push({ x: lot.cx - lot.w / 2 + 0.6 + cI * 1.05, z: lot.cz - lot.d / 3 + r * (lot.d / 3), a: -Math.PI / 2, c: BIKECOL[bikes.length % BIKECOL.length] });
        }
      }
    }
  }
  if (pads.length) {
    const padMesh = new THREE.Mesh(mergeGeometries(pads, false), SvnitMaterials.asphalt());
    padMesh.name = 'svnitParkingPads'; padMesh.receiveShadow = true; padMesh.castShadow = false;
    ctx.group.add(padMesh);
  }
  if (marks.length) {
    const mMat = new THREE.MeshStandardMaterial({ color: 0xe6e2d6, roughness: 0.72, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    const mMesh = new THREE.Mesh(mergeGeometries(marks, false), mMat);
    mMesh.name = 'svnitParkingMarks'; mMesh.receiveShadow = false; mMesh.castShadow = false;
    ctx.group.add(mMesh);
  }
  addInstanced(makeCarGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.35 }), cars, 'svnitCars');
  addInstanced(makeTwoWheelerGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.3 }), bikes, 'svnitTwoWheelers');

  // ---- dustbins (plaza ring + avenue), bollards (plaza rim + avenue), signposts ----
  if (ti >= 1) {
    const binCol = [0x2f7d4f, 0x2f5a86, 0x9c6b2f];
    const bins = [];
    const ringBins = [0, 6, 10, 14][ti];
    for (let i = 0; i < ringBins; i++) { const a = (i / ringBins) * Math.PI * 2; bins.push({ x: Math.cos(a) * 15.5, z: Math.sin(a) * 15.5, c: binCol[i % 3] }); }
    const binStep = [0, 110, 85, 65][ti];
    if (binStep > 0) for (let z = -90; z <= 420; z += binStep) { bins.push({ x: -10.5, z, c: binCol[(z & 3) % 3] }); bins.push({ x: 10.5, z, c: binCol[(z & 1) % 3] }); }
    addInstanced(makeDustbinGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 }), bins, 'svnitDustbins');

    const bollards = [];
    const ringN = [0, 24, 32, 40][ti];
    for (let i = 0; i < ringN; i++) { const a = (i / ringN) * Math.PI * 2; bollards.push({ x: Math.cos(a) * 13.6, z: Math.sin(a) * 13.6 }); }
    const bStep = [0, 14, 10, 8][ti];
    if (bStep > 0) for (let z = 16; z <= 130; z += bStep) { bollards.push({ x: 7.7, z }); bollards.push({ x: -7.7, z }); }
    addInstanced(makeBollardGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 }), bollards, 'svnitBollards');

    const signs = [];
    const signSpots = [{ x: 16, z: 16 }, { x: -16, z: 16 }, { x: 16, z: -16 }, { x: -16, z: -16 }];
    for (let i = 0; i < [0, 3, 4, 4][ti] && i < signSpots.length; i++) {
      const sp = signSpots[i]; signs.push({ x: sp.x, z: sp.z, a: Math.atan2(-sp.x, -sp.z) });
    }
    addInstanced(makeSignpostGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.0 }), signs, 'svnitSignposts');
  }
}

// ============================================================
// 7. FESTIVE TECHFEST FESTOONS + BANNERS over the main avenue
// ============================================================
function buildFestoons(ctx) {
  const { layout } = ctx;
  const ti = tierIndex(ctx);

  const spans = [];
  const step = [0, 70, 55, 45][ti];
  if (step > 0) {
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 24), step, (p, tx, tz) => {
      const px = -tz, pz = tx;
      spans.push({ x: p.x, z: p.z, a: Math.atan2(-pz, px) });
    });
  }
  if (spans.length) {
    const mesh = new THREE.InstancedMesh(makeFestoonGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.0, side: THREE.DoubleSide }), spans.length);
    mesh.name = 'svnitFestoons'; mesh.castShadow = false; mesh.receiveShadow = false; mesh.frustumCulled = false;
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1);
    const e = new THREE.Euler();
    for (let i = 0; i < spans.length; i++) {
      e.set(0, spans[i].a, 0); q.setFromEuler(e);
      p.set(spans[i].x, layout.groundY(spans[i].x, spans[i].z) + 5.6, spans[i].z);
      m.compose(p, q, s); mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }

  // a pair of cross-avenue techfest banners (one shared canvas texture)
  const bTex = makeBannerTexture('SVNIT TECHFEST');
  if (bTex) {
    const bMat = new THREE.MeshStandardMaterial({ map: bTex, color: 0xffffff, roughness: 0.6, metalness: 0.0, side: THREE.DoubleSide, emissiveMap: bTex, emissive: 0x141018, emissiveIntensity: 0.3 });
    const bannerSpots = [];
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 80), 180, (p, tx, tz) => {
      const px = -tz, pz = tx;
      if (bannerSpots.length < 2) bannerSpots.push({ x: p.x, z: p.z, a: Math.atan2(-pz, px) });
    });
    for (const spot of bannerSpots) {
      const b = new THREE.Mesh(new THREE.BoxGeometry(15, 2.4, 0.14), bMat);
      b.position.set(spot.x, layout.groundY(spot.x, spot.z) + 6.6, spot.z);
      b.rotation.y = spot.a;
      b.name = 'svnitBanner'; b.castShadow = false; b.receiveShadow = false;
      ctx.group.add(b);
    }
  }
}

// ============================================================
// 8. PROCEDURAL ROAD/GROUND DETAIL TEXTURES (cached canvases; build-time only)
// ============================================================
function makeManholeTexture() {
  return cachedCanvasTexture('svnit_manhole', 128, 128, (g, w) => {
    const cx = w / 2, cy = w / 2, R = w * 0.47;
    g.fillStyle = '#34343a'; g.fillRect(0, 0, w, w);
    g.fillStyle = '#46464d'; g.beginPath(); g.arc(cx, cy, R, 0, TWO_PI); g.fill();           // frame
    g.fillStyle = '#2c2c31'; g.beginPath(); g.arc(cx, cy, R * 0.88, 0, TWO_PI); g.fill();    // lid
    g.strokeStyle = '#55555d'; g.lineWidth = 2;
    for (let i = 0; i < 28; i++) {
      const a = i / 28 * TWO_PI;
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * R * 0.2, cy + Math.sin(a) * R * 0.2);
      g.lineTo(cx + Math.cos(a) * R * 0.8, cy + Math.sin(a) * R * 0.8);
      g.stroke();
    }
    g.fillStyle = '#1b1b1f';
    for (let i = 0; i < 8; i++) { const a = i / 8 * TWO_PI + 0.2; g.beginPath(); g.arc(cx + Math.cos(a) * R * 0.74, cy + Math.sin(a) * R * 0.74, 3.2, 0, TWO_PI); g.fill(); }
    g.fillStyle = '#62626b'; g.font = 'bold 20px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('SMC', cx, cy);
  });
}

function makeArrowTexture() {
  return cachedCanvasTexture('svnit_arrow', 64, 128, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.fillStyle = '#eef0ea';
    g.fillRect(w * 0.42, h * 0.34, w * 0.16, h * 0.5);                                        // shaft
    g.beginPath(); g.moveTo(w * 0.5, h * 0.08); g.lineTo(w * 0.8, h * 0.42); g.lineTo(w * 0.2, h * 0.42); g.closePath(); g.fill(); // head
  });
}

function makeGratingTexture() {
  return cachedCanvasTexture('svnit_grate', 64, 96, (g, w, h) => {
    g.fillStyle = '#3a3a40'; g.fillRect(0, 0, w, h);
    g.fillStyle = '#1d1d21';
    for (let i = 0; i < 7; i++) g.fillRect(w * 0.14, h * (0.12 + i * 0.11), w * 0.72, h * 0.05);
    g.strokeStyle = '#4a4a52'; g.lineWidth = 4; g.strokeRect(4, 4, w - 8, h - 8);
  });
}

function makePlazaEmblemTexture() {
  return cachedCanvasTexture('svnit_emblem', 512, 512, (g, w) => {
    const cx = w / 2, cy = w / 2, R = w * 0.49;
    g.fillStyle = '#bcb39f'; g.beginPath(); g.arc(cx, cy, R, 0, TWO_PI); g.fill();            // paver field
    g.strokeStyle = '#8f8675'; g.lineWidth = 3;
    for (let k = 1; k <= 6; k++) { g.beginPath(); g.arc(cx, cy, R * k / 6, 0, TWO_PI); g.stroke(); }
    for (let i = 0; i < 48; i++) { const a = i / 48 * TWO_PI; g.beginPath(); g.moveTo(cx + Math.cos(a) * R * 0.34, cy + Math.sin(a) * R * 0.34); g.lineTo(cx + Math.cos(a) * R, cy + Math.sin(a) * R); g.stroke(); }
    g.fillStyle = '#9c8f6e'; g.beginPath(); g.arc(cx, cy, R * 0.34, 0, TWO_PI); g.fill();
    g.fillStyle = '#dccfa9'; g.beginPath(); g.arc(cx, cy, R * 0.27, 0, TWO_PI); g.fill();
    g.fillStyle = '#7a1f1f';                                                                  // compass star
    g.beginPath();
    for (let i = 0; i < 16; i++) { const a = i / 16 * TWO_PI - HALF_PI; const r = (i % 2 ? R * 0.1 : R * 0.25); g.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r); }
    g.closePath(); g.fill();
    g.fillStyle = '#efe6cf'; g.beginPath(); g.arc(cx, cy, R * 0.11, 0, TWO_PI); g.fill();
    g.fillStyle = '#3a2e1a'; g.font = 'bold 40px serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('SVNIT', cx, cy - 4);
    g.font = 'bold 20px serif'; g.fillText('EST. 1961', cx, cy + R * 0.17);
  });
}

function makeFlowerbedTexture() {
  return cachedCanvasTexture('svnit_flowerbed', 128, 128, (g, w, h) => {
    g.fillStyle = '#5a4631'; g.fillRect(0, 0, w, h);                                          // mulch
    for (let i = 0; i < 70; i++) { const x = jHash(i * 1.3, 7.7) * w, y = jHash(i * 2.1, 3.3) * h; g.fillStyle = `hsl(${95 + jHash(i, 9) * 34 | 0},45%,${28 + jHash(i, 4) * 16 | 0}%)`; g.beginPath(); g.arc(x, y, 3 + jHash(i, 1) * 4, 0, TWO_PI); g.fill(); }
    const cols = ['#e25563', '#f2c14e', '#ef7d3b', '#9b6bcf', '#ffffff', '#e879b6'];
    for (let i = 0; i < 80; i++) { const x = jHash(i * 3.7, 1.1) * w, y = jHash(i * 0.9, 5.5) * h; g.fillStyle = cols[(jHash(i, 8) * cols.length) | 0]; g.beginPath(); g.arc(x, y, 2 + jHash(i, 2) * 2.6, 0, TWO_PI); g.fill(); }
  });
}

// ============================================================
// 9. NEW INSTANCED GEOMETRY — palms, planters, hedges, tree guards
// ============================================================
/** Coconut/areca palm: segmented leaning trunk + radial frond crown (+coconuts on
 *  HQ). Baked vertex colours -> one instanced mesh, no per-instance colour. */
function makePalmGeometry(ti) {
  const TRUNK = 0x9a7b4f, TRUNK2 = 0x836a45, FROND = 0x3f7d34, FROND2 = 0x4f9a40, COCO = 0x6b4f2a;
  const parts = [];
  const segs = ti >= 2 ? 7 : 5;
  let y = 0, r = 0.34;
  for (let i = 0; i < segs; i++) {
    const hSeg = 1.05;
    parts.push(bakeColor(new THREE.CylinderGeometry(r * 0.86, r, hSeg, 7, 1).translate(0, y + hSeg * 0.5, 0), i % 2 ? TRUNK : TRUNK2));
    y += hSeg * 0.95; r *= 0.9;
  }
  const topY = y;
  parts.push(bakeColor(new THREE.SphereGeometry(0.32, 8, 6).translate(0, topY + 0.08, 0), TRUNK));
  const nf = ti >= 2 ? 11 : 8;
  for (let i = 0; i < nf; i++) {
    const a = i / nf * TWO_PI;
    const len = 2.7;
    const frond = new THREE.ConeGeometry(0.24, len, 4);
    frond.rotateZ(HALF_PI * 0.78);                 // splay outward + slightly up
    frond.translate(len * 0.42, topY + 0.18, 0);
    frond.rotateY(a);
    parts.push(bakeColor(frond, i % 2 ? FROND : FROND2));
  }
  if (ti >= 2) for (let i = 0; i < 5; i++) { const a = i / 5 * TWO_PI; parts.push(bakeColor(new THREE.SphereGeometry(0.12, 6, 5).translate(Math.cos(a) * 0.3, topY - 0.04, Math.sin(a) * 0.3), COCO)); }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/** Ornamental planter: stone pot + rim + soil + shrub cluster + a few blossoms
 *  (mixed warm colours baked in so every planter looks flowering). Base at y=0. */
function makePlanterGeometry() {
  const POT = 0xb9b3a6, RIM = 0xcabfa6, SOIL = 0x3a2c1c, SHRUB = 0x3f7d3a, SHRUB2 = 0x4f9a40;
  const BLOOM = [0xe25563, 0xf2c14e, 0xffffff, 0x9b6bcf];
  const parts = [
    bakeColor(new THREE.CylinderGeometry(0.62, 0.5, 0.72, 12).translate(0, 0.36, 0), POT),
    bakeColor(new THREE.CylinderGeometry(0.66, 0.66, 0.12, 12).translate(0, 0.68, 0), RIM),
    bakeColor(new THREE.CylinderGeometry(0.5, 0.5, 0.06, 10).translate(0, 0.72, 0), SOIL),
  ];
  for (const s of [{ x: 0, z: 0, r: 0.5, y: 1.04 }, { x: 0.28, z: 0.14, r: 0.34, y: 0.96 }, { x: -0.24, z: -0.18, r: 0.32, y: 0.94 }]) {
    parts.push(bakeColor(new THREE.IcosahedronGeometry(s.r, 0).translate(s.x, s.y, s.z), (s.r > 0.4 ? SHRUB : SHRUB2)));
  }
  for (let i = 0; i < 7; i++) { const a = i / 7 * TWO_PI; parts.push(bakeColor(new THREE.SphereGeometry(0.09, 5, 4).translate(Math.cos(a) * 0.32, 1.18, Math.sin(a) * 0.32), BLOOM[i % BLOOM.length])); }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/** Trimmed hedge segment (~4 m) with a jittered top + baked green gradient. */
function makeHedgeGeometry() {
  const g = new THREE.BoxGeometry(4.0, 0.85, 0.7, 6, 1, 1);
  g.translate(0, 0.425, 0);
  const pos = g.attributes.position, n = pos.count, col = new Float32Array(n * 3);
  const base = new THREE.Color(0x3f6f2e);
  for (let i = 0; i < n; i++) {
    let y = pos.getY(i);
    if (y > 0.62) { y += (jHash(pos.getX(i) * 5.0, pos.getZ(i) * 7.0) - 0.5) * 0.14; pos.setY(i, y); }
    const t = clamp01(y / 0.92);
    const b = (0.58 + 0.5 * t) * (0.92 + jHash(pos.getX(i) * 9.0, pos.getZ(i) * 9.0) * 0.16);
    col[i * 3] = base.r * b; col[i * 3 + 1] = base.g * b; col[i * 3 + 2] = base.b * b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.computeVertexNormals();
  return g;
}

/** Cast-iron tree guard: 4 posts + 2 rings (campus avenue young-tree protectors). */
function makeTreeGuardGeometry() {
  const M = 0x3a3d42, parts = [];
  const R = 0.72, H = 1.2;
  for (let i = 0; i < 4; i++) { const a = i / 4 * TWO_PI + Math.PI / 4; parts.push(bakeColor(new THREE.CylinderGeometry(0.04, 0.04, H, 6).translate(Math.cos(a) * R, H / 2, Math.sin(a) * R), M)); }
  for (const y of [0.45, 1.06]) parts.push(bakeColor(new THREE.TorusGeometry(R, 0.035, 6, 16).rotateX(HALF_PI).translate(0, y, 0), M));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

// ============================================================
// 9b. UTILITY / KIOSK / VEHICLE GEOMETRY (baked colour -> few draw calls)
// ============================================================
/** Concrete power pole: tapered pole + 2 timber cross-arms + insulators + cap. */
function makeUtilityPoleGeometry() {
  const POLE = 0xb8b3a8, ARM = 0x7d6043, INS = 0x2e2e32, CAP = 0x6a6f78;
  const H = 8.5, parts = [
    bakeColor(new THREE.CylinderGeometry(0.16, 0.24, H, 7).translate(0, H / 2, 0), POLE),
    bakeColor(new THREE.BoxGeometry(2.0, 0.16, 0.16).translate(0, H - 0.8, 0), ARM),     // upper cross-arm
    bakeColor(new THREE.BoxGeometry(1.4, 0.16, 0.16).translate(0, H - 1.7, 0), ARM),     // lower cross-arm
  ];
  for (const ax of [-0.8, 0, 0.8]) parts.push(bakeColor(new THREE.CylinderGeometry(0.07, 0.07, 0.24, 6).translate(ax, H - 0.6, 0), INS));
  for (const ax of [-0.55, 0.55]) parts.push(bakeColor(new THREE.CylinderGeometry(0.07, 0.07, 0.24, 6).translate(ax, H - 1.5, 0), INS));
  parts.push(bakeColor(new THREE.ConeGeometry(0.2, 0.32, 7).translate(0, H + 0.16, 0), CAP));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Pole-mounted distribution transformer: platform + finned drum + bushings. */
function makeTransformerGeometry() {
  const DRUM = 0x6a6f78, FIN = 0x565b5f, BASE = 0x8a8f98, BUSH = 0x232529;
  const parts = [
    bakeColor(new THREE.BoxGeometry(1.6, 0.4, 1.2).translate(0, 0.2, 0), BASE),
    bakeColor(new THREE.CylinderGeometry(0.5, 0.5, 1.4, 12).translate(0, 1.1, 0), DRUM),
  ];
  for (let i = 0; i < 8; i++) { const a = i / 8 * TWO_PI; parts.push(bakeColor(new THREE.BoxGeometry(0.1, 1.2, 0.34).translate(Math.cos(a) * 0.55, 1.1, Math.sin(a) * 0.55), FIN)); }
  for (const bx of [-0.2, 0, 0.2]) parts.push(bakeColor(new THREE.CylinderGeometry(0.06, 0.06, 0.4, 6).translate(bx, 1.95, 0), BUSH));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Chai tapri (tea stall): stall box + front counter + striped sloped awning on
 *  posts + a kettle and a few glass jars. Faces +z. Base at y=0. */
function makeKioskGeometry() {
  const BODY = 0xd9c39a, COUNTER = 0x8a5a32, AWNING = 0xb5402f, AWN2 = 0xe9e2cf, POLE = 0x6a6f78, ITEM = 0x9a9ea6, JAR = 0xcfe0ea;
  const parts = [
    bakeColor(new THREE.BoxGeometry(3.0, 2.4, 2.0).translate(0, 1.2, -0.4), BODY),
    bakeColor(new THREE.BoxGeometry(3.2, 0.25, 0.9).translate(0, 1.05, 0.9), COUNTER),    // counter top
    bakeColor(new THREE.BoxGeometry(3.0, 1.0, 0.12).translate(0, 0.5, 1.3), COUNTER),     // counter front
  ];
  const aw = new THREE.BoxGeometry(3.4, 0.08, 1.8); aw.rotateX(0.32); aw.translate(0, 2.5, 1.0); parts.push(bakeColor(aw, AWNING));
  const aw2 = new THREE.BoxGeometry(3.4, 0.06, 0.55); aw2.rotateX(0.32); aw2.translate(0, 2.63, 0.18); parts.push(bakeColor(aw2, AWN2));
  for (const px of [-1.5, 1.5]) parts.push(bakeColor(new THREE.CylinderGeometry(0.06, 0.06, 2.3, 6).translate(px, 1.15, 1.6), POLE));
  parts.push(bakeColor(new THREE.CylinderGeometry(0.22, 0.26, 0.34, 10).translate(-0.9, 1.36, 0.9), ITEM));            // kettle
  parts.push(bakeColor(new THREE.CylinderGeometry(0.05, 0.05, 0.3, 6).rotateZ(0.8).translate(-0.6, 1.46, 0.9), ITEM)); // spout
  for (const jx of [0.2, 0.7, 1.2]) parts.push(bakeColor(new THREE.CylinderGeometry(0.14, 0.14, 0.34, 8).translate(jx, 1.36, 0.95), JAR));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Campus minibus: body + window band + livery stripe + roof + wheels + lights.
 *  Long axis along x (faces +x). Base at y=0. */
function makeBusGeometry() {
  const BODY = 0xf2f2ef, ROOF = 0xe6e0d2, GLASS = 0x293942, TIRE = 0x161719, STRIPE = 0x123a73, LIGHT = 0xf6e8b8, BUMPER = 0x8a8f98;
  const L = 9.0, W = 2.5, parts = [];
  parts.push(bakeColor(new THREE.BoxGeometry(L, 2.7, W).translate(0, 1.4, 0), BODY));
  parts.push(bakeColor(new THREE.BoxGeometry(L - 0.3, 0.3, W + 0.06).translate(0, 2.78, 0), ROOF));
  parts.push(bakeColor(new THREE.BoxGeometry(L * 0.9, 0.85, W + 0.06).translate(-0.2, 1.98, 0), GLASS));
  parts.push(bakeColor(new THREE.BoxGeometry(L, 0.4, W + 0.06).translate(0, 1.12, 0), STRIPE));
  parts.push(bakeColor(new THREE.BoxGeometry(0.12, 1.0, W * 0.92).translate(L / 2 + 0.02, 1.95, 0), GLASS));      // windscreen
  for (const wx of [-L / 2 + 1.7, L / 2 - 1.9]) for (const wz of [-W / 2 + 0.18, W / 2 - 0.18]) {
    parts.push(bakeColor(new THREE.CylinderGeometry(0.55, 0.55, 0.3, 12).rotateX(Math.PI / 2).translate(wx, 0.55, wz), TIRE));
  }
  parts.push(bakeColor(new THREE.BoxGeometry(0.3, 0.5, W).translate(L / 2 + 0.13, 0.7, 0), BUMPER));
  for (const wz of [-0.8, 0.8]) parts.push(bakeColor(new THREE.BoxGeometry(0.12, 0.25, 0.3).translate(L / 2 + 0.17, 1.0, wz), LIGHT));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Auto-rickshaw (green/yellow 3-wheeler): body + canopy + windscreen + seat +
 *  1 front / 2 rear wheels + headlamp. Faces +x. Base at y=0. */
function makeAutoGeometry() {
  const BODY = 0xf2c14e, CANOPY = 0x2f7d4f, GLASS = 0x2a3b44, TIRE = 0x161719, METAL = 0x9a9ea6, SEAT = 0x20242a, LAMP = 0xf2f2f2;
  const parts = [
    bakeColor(new THREE.BoxGeometry(2.4, 0.7, 1.4).translate(0, 0.55, 0), BODY),
    bakeColor(new THREE.BoxGeometry(1.7, 0.95, 1.36).translate(-0.2, 1.35, 0), CANOPY),
    bakeColor(new THREE.BoxGeometry(0.06, 0.7, 1.2).translate(0.62, 1.3, 0), GLASS),
    bakeColor(new THREE.BoxGeometry(1.0, 0.5, 1.22).translate(-0.5, 0.95, 0), SEAT),
    bakeColor(new THREE.CylinderGeometry(0.34, 0.34, 0.18, 10).rotateX(Math.PI / 2).translate(1.05, 0.34, 0), TIRE),
  ];
  for (const wz of [-0.6, 0.6]) parts.push(bakeColor(new THREE.CylinderGeometry(0.38, 0.38, 0.18, 10).rotateX(Math.PI / 2).translate(-0.8, 0.38, wz), TIRE));
  parts.push(bakeColor(new THREE.CylinderGeometry(0.05, 0.05, 0.7, 6).rotateZ(0.5).translate(0.7, 1.0, 0), METAL));
  parts.push(bakeColor(new THREE.SphereGeometry(0.15, 8, 6).translate(1.08, 1.05, 0), LAMP));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// ============================================================
// 10. ROAD DETAIL BUILDERS — arrows, manholes + drains, paver-plaza emblem
// ============================================================
function buildRoadArrows(ctx) {
  const { layout } = ctx;
  const ti = tierIndex(ctx);
  const tex = makeArrowTexture();
  const items = [];                                  // { x, z, a }
  const step = [0, 96, 72, 56][ti];
  if (step > 0) {
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 24), step, (p, tx, tz) => {
      const px = -tz, pz = tx, yaw = Math.atan2(tx, tz);
      items.push({ x: p.x + px * 3.4, z: p.z + pz * 3.4, a: yaw });
      items.push({ x: p.x - px * 3.4, z: p.z - pz * 3.4, a: yaw + Math.PI });
    });
  }
  if (!items.length) return;
  const geo = new THREE.PlaneGeometry(1.5, 3.0); geo.rotateX(-HALF_PI);
  const mat = new THREE.MeshStandardMaterial({
    map: tex || null, color: tex ? 0xffffff : 0xeef0ea, transparent: !!tex, alphaTest: tex ? 0.5 : 0,
    roughness: 0.7, metalness: 0.0, depthWrite: false,
    polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3,
  });
  const mesh = new THREE.InstancedMesh(geo, mat, items.length);
  mesh.name = 'svnitRoadArrows'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(1, 1, 1);
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    e.set(0, it.a, 0); q.setFromEuler(e);
    p.set(it.x, layout.groundY(it.x, it.z) + 0.13, it.z);
    m.compose(p, q, s); mesh.setMatrixAt(i, m);
  }
  mesh.instanceMatrix.needsUpdate = true;
  ctx.group.add(mesh);
}

function buildManholesDrains(ctx) {
  const { layout } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);

  // --- manholes along the main road network (instanced disc + cast-iron cover) ---
  const mh = [];
  forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 18), 55, (p, tx, tz, i) => {
    const px = -tz, pz = tx, side = (i % 2) ? 1 : -1;
    mh.push({ x: p.x + px * 2.2 * side, z: p.z + pz * 2.2 * side });
  });
  for (let z = -300; z <= 440; z += 70) mh.push({ x: Z.piplodRoadX + 4, z });               // Piplod Rd
  forEachPolylineSample(surveyedRoadPts(layout, 'road_south_hostel_connector', 18), 80, (p, tx, tz) => {
    const px = -tz, pz = tx;
    mh.push({ x: p.x + px * 4, z: p.z + pz * 4 });
  });
  const mhTex = makeManholeTexture();
  if (mh.length) {
    const geo = new THREE.CircleGeometry(0.56, 18); geo.rotateX(-HALF_PI);
    const mat = new THREE.MeshStandardMaterial({
      map: mhTex || null, color: mhTex ? 0xffffff : 0x33333a, roughness: 0.62, metalness: 0.45,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, mh.length);
    mesh.name = 'svnitManholes'; mesh.castShadow = false; mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < mh.length; i++) {
      e.set(0, jHash(mh[i].x, mh[i].z) * TWO_PI, 0); q.setFromEuler(e);
      p.set(mh[i].x, layout.groundY(mh[i].x, mh[i].z) + 0.11, mh[i].z);
      m.compose(p, q, s); mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }

  // --- kerbside storm gullies along the avenue (instanced grating) ---
  const gr = [];
  const gstep = [0, 60, 44, 34][ti];
  if (gstep > 0) {
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 14), gstep, (p, tx, tz) => {
      const px = -tz, pz = tx;
      gr.push({ x: p.x + px * 6.6, z: p.z + pz * 6.6 });
      gr.push({ x: p.x - px * 6.6, z: p.z - pz * 6.6 });
    });
  }
  const grTex = makeGratingTexture();
  if (gr.length) {
    const geo = new THREE.PlaneGeometry(0.55, 0.9); geo.rotateX(-HALF_PI);
    const mat = new THREE.MeshStandardMaterial({
      map: grTex || null, color: grTex ? 0xffffff : 0x33333a, roughness: 0.7, metalness: 0.35,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, gr.length);
    mesh.name = 'svnitStormDrains'; mesh.castShadow = false; mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < gr.length; i++) { p.set(gr[i].x, layout.groundY(gr[i].x, gr[i].z) + 0.11, gr[i].z); m.compose(p, q, s); mesh.setMatrixAt(i, m); }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }
}

function buildPlazaEmblem(ctx) {
  const { layout } = ctx;
  const tex = makePlazaEmblemTexture();
  const geo = new THREE.CircleGeometry(9.5, 56); geo.rotateX(-HALF_PI);
  const mat = new THREE.MeshStandardMaterial({
    map: tex || null, color: tex ? 0xffffff : 0xbcb39f, roughness: 0.85, metalness: 0.0,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(0, layout.groundY(0, 0) + 0.1, 0);
  mesh.name = 'svnitPlazaEmblem'; mesh.castShadow = false; mesh.receiveShadow = true;
  ctx.group.add(mesh);
}

// ============================================================
// 11. GREEN EXTRAS — palms, planters, hedges, flower beds, tree guards
// ============================================================
function buildGreenExtras(ctx) {
  const { layout, rng } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);
  const aHalf = layout.SVNIT.avenueHalfWidth;

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), scl = new THREE.Vector3(1, 1, 1);
  const quat = new THREE.Quaternion(), eul = new THREE.Euler();
  const addInstanced = (geo, mat, items, name) => {
    if (!items.length) return;
    const mesh = new THREE.InstancedMesh(geo, mat, items.length);
    mesh.name = name; mesh.castShadow = false; mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      eul.set(0, it.a || 0, 0); quat.setFromEuler(eul);
      const sc = it.s || 1;
      pos.set(it.x, it.y != null ? it.y : layout.groundY(it.x, it.z), it.z);
      scl.set(it.sx || sc, it.sy || sc, it.sz || sc);
      mtx.compose(pos, quat, scl); mesh.setMatrixAt(i, mtx);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  };

  // ---- palms: avenue outer rows + plaza ring + Surat–Dumas frontage ----
  const palms = [];
  const palmCap = [0, 18, 30, 44][ti];
  if (palmCap > 0) {
    const pSp = [0, 34, 26, 20][ti];
    forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', pSp), pSp, (p, tx, tz) => {
      if (palms.length >= palmCap) return;
      const px = -tz, pz = tx;
      for (const sx of [-1, 1]) palms.push({ x: p.x + px * sx * (aHalf + 13.5), z: p.z + pz * sx * (aHalf + 13.5), s: 0.92 + rng() * 0.5 });
    });
    for (let i = 0; i < 8 && palms.length < palmCap; i++) { const a = i / 8 * TWO_PI; palms.push({ x: Math.cos(a) * 22, z: Math.sin(a) * 22, s: 1.0 + rng() * 0.4 }); }
    for (let x = -120; x <= 240 && palms.length < palmCap; x += 60) palms.push({ x, z: 452, s: 0.95 + rng() * 0.4 });
  }
  if (palms.length) addInstanced(makePalmGeometry(ti), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0, flatShading: true }), palms, 'svnitPalms');

  // ---- planters: plaza ring + along the avenue beside the kerb ----
  const planters = [];
  for (let i = 0; i < 8; i++) { const a = i / 8 * TWO_PI + 0.39; planters.push({ x: Math.cos(a) * 14.5, z: Math.sin(a) * 14.5, a: rng() * TWO_PI, s: 1.0 + rng() * 0.3 }); }
  const plStep = [0, 60, 44, 34][ti];
  if (plStep > 0) forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 24), plStep, (p, tx, tz) => {
    const px = -tz, pz = tx;
    planters.push({ x: p.x + px * (aHalf + 1.6), z: p.z + pz * (aHalf + 1.6), a: rng() * TWO_PI, s: 0.95 + rng() * 0.3 });
    planters.push({ x: p.x - px * (aHalf + 1.6), z: p.z - pz * (aHalf + 1.6), a: rng() * TWO_PI, s: 0.95 + rng() * 0.3 });
  });
  if (planters.length) addInstanced(makePlanterGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 }), planters, 'svnitPlanters');

  // ---- hedges: manicured runs flanking the avenue (4 m segments) ----
  const hedges = [];
  const hStep = 4.2;
  const hEndZ = [0, 230, 360, 430][ti];
  if (hEndZ > 0) forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', hStep), hStep, (p, tx, tz, i) => {
    if (i * hStep > hEndZ) return;
    const px = -tz, pz = tx, yaw = Math.atan2(tx, tz);
    hedges.push({ x: p.x + px * (aHalf + 2.6), z: p.z + pz * (aHalf + 2.6), a: yaw });
    hedges.push({ x: p.x - px * (aHalf + 2.6), z: p.z - pz * (aHalf + 2.6), a: yaw });
  });
  if (hedges.length) addInstanced(makeHedgeGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0.0, flatShading: true }), hedges, 'svnitHedges');

  // ---- flower beds: ground decals at plaza quadrants + avenue verge ----
  const beds = [];
  for (let i = 0; i < [0, 4, 6, 8][ti]; i++) { const a = i / Math.max(1, [1, 4, 6, 8][ti]) * TWO_PI + 0.2; beds.push({ x: Math.cos(a) * 19, z: Math.sin(a) * 19, a: rng() * TWO_PI, sx: 2.6, sz: 1.6 }); }
  const bStep = [0, 0, 90, 70][ti];
  if (bStep > 0) forEachPolylineSample(surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 24), bStep, (p, tx, tz) => {
    const px = -tz, pz = tx, yaw = Math.atan2(tx, tz);
    beds.push({ x: p.x + px * (aHalf + 4.5), z: p.z + pz * (aHalf + 4.5), a: yaw, sx: 3.2, sz: 1.8 });
    beds.push({ x: p.x - px * (aHalf + 4.5), z: p.z - pz * (aHalf + 4.5), a: yaw, sx: 3.2, sz: 1.8 });
  });
  if (beds.length) {
    const tex = makeFlowerbedTexture();
    const geo = new THREE.PlaneGeometry(1, 1); geo.rotateX(-HALF_PI);
    const mat = new THREE.MeshStandardMaterial({ map: tex || null, color: tex ? 0xffffff : 0x4a6b34, roughness: 0.92, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1 });
    const mesh = new THREE.InstancedMesh(geo, mat, beds.length);
    mesh.name = 'svnitFlowerBeds'; mesh.castShadow = false; mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < beds.length; i++) {
      const b = beds[i]; eul.set(0, b.a || 0, 0); quat.setFromEuler(eul);
      pos.set(b.x, layout.groundY(b.x, b.z) + 0.09, b.z); scl.set(b.sx, 1, b.sz);
      mtx.compose(pos, quat, scl); mesh.setMatrixAt(i, mtx);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }

  // ---- tree guards (HQ only): cast-iron protectors on the avenue tree rows ----
  if (ti >= 2) {
    const guards = [];
    const gSp = ti >= 3 ? 22 : 30;
    for (let z = 30; z <= 430; z += gSp) { for (const sx of [-1, 1]) guards.push({ x: sx * (aHalf + 9.5), z, s: 1.0 }); }
    if (guards.length) addInstanced(makeTreeGuardGeometry(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.4 }), guards, 'svnitTreeGuards');
  }
}

// ============================================================
// 12. UTILITY LINES — power poles + catenary wires + transformers (Piplod Rd)
// ============================================================
function buildUtilityLines(ctx) {
  const { layout } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                  // off on LOW
  const px = Z.piplodRoadX + 5;                          // just inside the W boundary road
  const spacing = [0, 46, 40, 34][ti];
  const poles = [];
  for (let z = -440; z <= 440; z += spacing) poles.push({ x: px, z, y: layout.groundY(px, z) });
  if (poles.length < 2) return;

  const poleMesh = new THREE.InstancedMesh(makeUtilityPoleGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 }), poles.length);
  poleMesh.name = 'svnitUtilityPoles'; poleMesh.castShadow = false; poleMesh.receiveShadow = false; poleMesh.frustumCulled = false;
  poleMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(1, 1, 1);
  for (let i = 0; i < poles.length; i++) { p.set(poles[i].x, poles[i].y, poles[i].z); m.compose(p, q, s); poleMesh.setMatrixAt(i, m); }
  poleMesh.instanceMatrix.needsUpdate = true;
  ctx.group.add(poleMesh);

  // sagging catenary wires between consecutive poles (merged into one mesh).
  const H = 8.5;
  const offs = ti >= 2 ? [-0.8, 0, 0.8, -0.55, 0.55] : [-0.8, 0, 0.8];
  const ys = ti >= 2 ? [H - 0.6, H - 0.6, H - 0.6, H - 1.5, H - 1.5] : [H - 0.6, H - 0.6, H - 0.6];
  const segN = ti >= 2 ? 5 : 3, sag = 0.7, wireParts = [];
  for (let i = 0; i + 1 < poles.length; i++) {
    const a = poles[i], b = poles[i + 1];
    for (let w = 0; w < offs.length; w++) {
      const ox = offs[w], y0 = a.y + ys[w], y1 = b.y + ys[w];
      let prevX = a.x + ox, prevY = y0, prevZ = a.z;
      for (let k = 1; k <= segN; k++) {
        const t = k / segN;
        const cx = a.x + ox, cz = a.z + (b.z - a.z) * t;
        const cy = y0 + (y1 - y0) * t - sag * Math.sin(Math.PI * t);
        const dx = cx - prevX, dy = cy - prevY, dz = cz - prevZ, len = Math.hypot(dx, dy, dz) || 1;
        const seg = new THREE.BoxGeometry(0.05, 0.05, len);
        seg.rotateX(-Math.asin(dy / len)); seg.rotateY(Math.atan2(dx, dz));
        seg.translate((prevX + cx) / 2, (prevY + cy) / 2, (prevZ + cz) / 2);
        wireParts.push(bakeColor(seg, 0x1b1b1d));
        prevX = cx; prevY = cy; prevZ = cz;
      }
    }
  }
  if (wireParts.length) {
    const wires = new THREE.Mesh(mergeGeometries(wireParts, false),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.1 }));
    for (const g of wireParts) g.dispose();
    wires.name = 'svnitUtilityWires'; wires.castShadow = false; wires.receiveShadow = false; wires.frustumCulled = false;
    ctx.group.add(wires);
  }

  // a few pole-mounted transformers.
  const trafo = [];
  for (let i = 3; i < poles.length; i += 6) trafo.push({ x: poles[i].x + 1.8, z: poles[i].z, y: poles[i].y });
  if (trafo.length) {
    const tMesh = new THREE.InstancedMesh(makeTransformerGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 }), trafo.length);
    tMesh.name = 'svnitTransformers'; tMesh.castShadow = false; tMesh.receiveShadow = false; tMesh.frustumCulled = false;
    for (let i = 0; i < trafo.length; i++) { p.set(trafo[i].x, trafo[i].y, trafo[i].z); m.compose(p, q, s); tMesh.setMatrixAt(i, m); }
    tMesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(tMesh);
  }
}

// ============================================================
// 13. SPEED BREAKERS — rounded ridges + hazard stripes across the avenue
// ============================================================
function buildSpeedBreakers(ctx) {
  const { layout } = ctx;
  const ti = tierIndex(ctx);
  if (ti < 1) return;
  const aHalf = layout.SVNIT.avenueHalfWidth;
  const W = aHalf * 2 + 0.6;
  const pts = surveyedRoadPts(layout, 'road_main_gate_to_bhabha_straight', 8);
  if (pts.length < 3) return;
  const fracs = ti >= 2 ? [0.05, 0.16, 0.3, 0.46, 0.64, 0.82] : [0.07, 0.28, 0.55];
  const bumps = [], stripes = [];
  for (const fr of fracs) {
    const idx = Math.min(pts.length - 2, Math.max(1, Math.round(fr * (pts.length - 1))));
    const a = pts[idx - 1], b = pts[idx + 1], p = pts[idx];
    let tx = b.x - a.x, tz = b.z - a.z; const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
    const yaw = Math.atan2(tx, tz);
    const cy = layout.groundY(p.x, p.z) + 0.07;
    const ridge = new THREE.CylinderGeometry(0.13, 0.13, W, 12).rotateZ(HALF_PI).rotateY(yaw).translate(p.x, cy, p.z);
    bumps.push(bakeColor(ridge, 0x2b2b2e));
    for (let sx = -W / 2 + 0.7; sx <= W / 2 - 0.7; sx += 1.25) {
      const st = new THREE.BoxGeometry(0.55, 0.05, 0.7).translate(sx, 0.135, 0).rotateY(yaw).translate(p.x, cy, p.z);
      stripes.push(bakeColor(st, 0xf2c14e));
    }
  }
  if (bumps.length) {
    const bMesh = new THREE.Mesh(mergeGeometries(bumps, false),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }));
    for (const g of bumps) g.dispose();
    bMesh.name = 'svnitSpeedBreakers'; bMesh.receiveShadow = false; bMesh.castShadow = false;
    ctx.group.add(bMesh);
  }
  if (stripes.length) {
    const sMesh = new THREE.Mesh(mergeGeometries(stripes, false),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.0, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 }));
    for (const g of stripes) g.dispose();
    sMesh.name = 'svnitSpeedBreakerStripes'; sMesh.receiveShadow = false; sMesh.castShadow = false;
    ctx.group.add(sMesh);
  }
}

// ============================================================
// 14. CHAI TAPRIS (tea stalls) at canteen / gate / SAC / lawn (instanced)
// ============================================================
function buildKiosks(ctx) {
  const { layout } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);
  const n = [0, 2, 3, 4][ti];
  if (n <= 0) return;
  const spots = [
    { x: 70, z: 150, a: HALF_PI },                                   // beside the canteen (west wall)
    { x: 40, z: 398, a: Math.PI },                                   // gate forecourt (faces in)
    { x: Z.sacGround.x + Z.sacGround.w / 2 + 12, z: Z.sacGround.z + 30, a: -HALF_PI }, // SAC edge
    { x: -40, z: -150, a: 0 },                                       // west lawn (near practice nets)
  ].slice(0, n);
  const mesh = new THREE.InstancedMesh(makeKioskGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 }), spots.length);
  mesh.name = 'svnitKiosks'; mesh.castShadow = false; mesh.receiveShadow = false; mesh.frustumCulled = false;
  const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(1, 1, 1);
  for (let i = 0; i < spots.length; i++) {
    e.set(0, spots[i].a, 0); q.setFromEuler(e);
    p.set(spots[i].x, layout.groundY(spots[i].x, spots[i].z), spots[i].z);
    m.compose(p, q, s); mesh.setMatrixAt(i, m);
  }
  mesh.instanceMatrix.needsUpdate = true;
  ctx.group.add(mesh);
}

// ============================================================
// 15. GATE VEHICLES — a parked campus bus + a queue of auto-rickshaws
// ============================================================
function buildGateVehicles(ctx) {
  const { layout } = ctx;
  const ti = tierIndex(ctx);
  if (ti < 1) return;
  const bx = -40, bz = 420;
  const bus = new THREE.Mesh(makeBusGeometry(),
    new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.3 }));
  bus.position.set(bx, layout.groundY(bx, bz), bz);
  bus.name = 'svnitCampusBus'; bus.castShadow = false; bus.receiveShadow = false; bus.frustumCulled = false;
  ctx.group.add(bus);

  const autoN = [0, 3, 5, 6][ti];
  const autos = [];
  for (let i = 0; i < autoN; i++) autos.push({ x: 42, z: 404 - i * 3.6, a: HALF_PI });
  if (autos.length) {
    const mesh = new THREE.InstancedMesh(makeAutoGeometry(),
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.25 }), autos.length);
    mesh.name = 'svnitAutos'; mesh.castShadow = false; mesh.receiveShadow = false; mesh.frustumCulled = false;
    const m = new THREE.Matrix4(), p = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), s = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < autos.length; i++) {
      e.set(0, autos[i].a, 0); q.setFromEuler(e);
      p.set(autos[i].x, layout.groundY(autos[i].x, autos[i].z), autos[i].z);
      m.compose(p, q, s); mesh.setMatrixAt(i, m);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }
}

// ============================================================
// 16. RESERVE-FOREST PERIMETER BELT — distant edge greenbelt (horizon fill)
// ============================================================
function buildPerimeterForest(ctx) {
  const { layout, rng } = ctx;
  const Z = layout.ZONES;
  const ti = tierIndex(ctx);
  const count = [0, 70, 180, 280][ti];
  if (count <= 0) return;
  const half = layout.SVNIT.worldHalfSize, lk = Z.lake;
  const HB = layout.HOSTELS || [];
  const nearHostel = (x, z) => { for (let i = 0; i < HB.length; i++) { if (Math.abs(x - HB[i].x) < 42 && Math.abs(z - HB[i].z) < 42) return true; } return false; };
  const positions = [];
  let guard = 0;
  while (positions.length < count && guard < count * 24) {
    guard++;
    const band = 18 + rng() * 45;                      // belt depth from the edge
    const side = (rng() * 4) | 0;
    let x, z;
    if (side === 0) { x = -half + band; z = -half + rng() * 2 * half; }
    else if (side === 1) { x = half - band; z = -half + rng() * 2 * half; }
    else if (side === 2) { z = -half + band; x = -half + rng() * 2 * half; }
    else { z = half - band; x = -half + rng() * 2 * half; }
    if (z > 448) continue;                             // leave the Surat–Dumas frontage open
    if (Math.hypot(x, z) < 250) continue;             // keep the campus core readable
    if (Math.abs(x - lk.x) < lk.r + 16 && Math.abs(z - lk.z) < lk.r + 16) continue; // lake garden
    if (Math.abs(x - Z.piplodRoadX) < 14) continue;   // off the Piplod carriageway
    if (x > half - 5 || x < -half + 5 || z > half - 5 || z < -half + 5) continue;
    if (nearHostel(x, z)) continue;                    // clear of NE/SE hostels
    if (x > 225 && x < 465 && z > 215 && z < 445) continue; // clear of NE quarters precinct
    positions.push({ x, z });
  }
  if (!positions.length) return;

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), scl = new THREE.Vector3(), ident = new THREE.Quaternion(), col = new THREE.Color();
  const trunkGeo = new THREE.CylinderGeometry(0.16, 0.42, 1, 6, 1); trunkGeo.translate(0, 0.5, 0);
  const trunkMesh = new THREE.InstancedMesh(trunkGeo, SvnitMaterials.bark(), positions.length);
  trunkMesh.name = 'svnitForestTrunks'; trunkMesh.castShadow = false; trunkMesh.receiveShadow = false;
  trunkMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  const canopyGeo = makeCanopyGeometry(ti);
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0x4c7233, roughness: 0.95, metalness: 0.0, flatShading: true, vertexColors: true });
  const canopyMesh = new THREE.InstancedMesh(canopyGeo, canopyMat, positions.length);
  canopyMesh.name = 'svnitForestCanopies'; canopyMesh.castShadow = false; canopyMesh.receiveShadow = false;
  canopyMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  for (let i = 0; i < positions.length; i++) {
    const x = positions[i].x, z = positions[i].z, y = layout.groundY(x, z);
    const h = 5.0 + rng() * 4.5, r = 0.9 + rng() * 0.7, c = 2.6 + rng() * 2.0, g = 0.7 + rng() * 0.3;
    pos.set(x, y, z); scl.set(r, h, r); mtx.compose(pos, ident, scl); trunkMesh.setMatrixAt(i, mtx);
    pos.set(x, y + h * 0.92, z); scl.set(c, c * 0.95, c); mtx.compose(pos, ident, scl); canopyMesh.setMatrixAt(i, mtx);
    col.setRGB(g * (0.85 + rng() * 0.2), g, g * (0.6 + rng() * 0.25)); canopyMesh.setColorAt(i, col);
  }
  trunkMesh.instanceMatrix.needsUpdate = true;
  canopyMesh.instanceMatrix.needsUpdate = true;
  if (canopyMesh.instanceColor) canopyMesh.instanceColor.needsUpdate = true;
  ctx.group.add(trunkMesh);
  ctx.group.add(canopyMesh);
}

// ============================================================
// Public entry point.
// ============================================================
export function buildTerrainGreen(scene, ctx) {
  buildGround(ctx);
  buildRoads(ctx);
  buildRoadArrows(ctx);
  buildManholesDrains(ctx);
  buildPlazaEmblem(ctx);
  buildLake(ctx);
  buildLakeGarden(ctx);
  buildVegetationAndProps(ctx);
  buildGreenExtras(ctx);
  buildFurnitureParking(ctx);
  buildFestoons(ctx);
  buildUtilityLines(ctx);     // power poles + catenary wires + transformers (Piplod Rd)
  buildSpeedBreakers(ctx);    // rounded hazard-striped ridges across the avenue
  buildKiosks(ctx);           // chai tapris at canteen / gate / SAC / lawn
  buildGateVehicles(ctx);     // parked campus bus + auto-rickshaw queue at the gate
  buildPerimeterForest(ctx);  // distant reserve-forest greenbelt (horizon fill)
}

export default buildTerrainGreen;
