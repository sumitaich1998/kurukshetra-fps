/**
 * textures.js — Shared CC0 PBR material library for the Mumbai map.
 *
 * Real photographic CC0 textures (from ambientCG, public-domain/CC0) live in
 * `public/textures/mumbai/` and ship inside the APK. This module loads them
 * once (cached) and exposes ready MeshStandardMaterials so the Mumbai builders
 * can swap their flat procedural materials for textured, realistic ones.
 *
 * USAGE (builders):
 *   import { MumbaiMaterials, loadTex } from './textures.js';
 *   const m = MumbaiMaterials.facade();      // shared singleton material
 *   mesh.material = m;
 *
 * TILING NOTES:
 *  - Each surface type is a SHARED singleton material (great for batching/perf),
 *    so its texture `.repeat` is global. For BIG single-use surfaces (ground/road/
 *    sand) you may set e.g. `m.map.repeat.set(n,n)` once.
 *  - For MANY meshes that share a material (buildings), DO NOT fight over repeat —
 *    instead bake UV tiling into the geometry UVs (scale UVs by size) so the shared
 *    facade texture tiles ~1 window row per few metres. Per-instance color via
 *    instanceColor still varies them.
 *  - Materials degrade gracefully: if a texture 404s, the base `color` still shows.
 */
import * as THREE from 'three';
import { qualityManager } from '../../engine/quality.js';
import { mulberry32 } from './layout.js';

const BASE = 'textures/mumbai/';
let _loader = null;
const _texCache = new Map();
const _matCache = new Map();

function loader() {
  if (!_loader) _loader = new THREE.TextureLoader();
  return _loader;
}

function aniso() {
  try { return Math.min(8, qualityManager?.params?.anisotropy || 4); } catch (e) { return 4; }
}

/** Load (and cache) a texture map. srgb for color maps; linear for normal/rough. */
export function loadTex(file, { srgb = false, repeatX = 1, repeatY = 1 } = {}) {
  let t = _texCache.get(file);
  if (!t) {
    t = loader().load(BASE + file, undefined, undefined, () => {
      console.warn('[mumbai/textures] failed to load', file);
    });
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = aniso();
    t.repeat.set(repeatX, repeatY);
    _texCache.set(file, t);
  }
  return t;
}

function pbr(name, {
  color = 0xffffff, roughness = 1, metalness = 0,
  repeatX = 1, repeatY = 1, normalScale = 1, extra = {},
} = {}) {
  let m = _matCache.get(name);
  if (m) return m;
  const map = loadTex(`${name}_color.jpg`, { srgb: true, repeatX, repeatY });
  const normalMap = loadTex(`${name}_normal.jpg`, { repeatX, repeatY });
  const roughnessMap = loadTex(`${name}_rough.jpg`, { repeatX, repeatY });
  m = new THREE.MeshStandardMaterial({
    color,
    map,
    normalMap,
    roughnessMap,
    roughness,
    metalness,
    normalScale: new THREE.Vector2(normalScale, normalScale),
    ...extra,
  });
  _matCache.set(name, m);
  return m;
}

/**
 * Shared singleton materials. Pass {extra:{vertexColors:true}} etc. only on the
 * FIRST call for a given type (it's cached thereafter). For independent tiling,
 * read `mat.map`/`mat.normalMap`/`mat.roughnessMap` and set `.repeat`.
 */
export const MumbaiMaterials = {
  facade:   (o) => pbr('facade',   { color: 0xc9c0b2, roughness: 0.82, ...o }),
  asphalt:  (o) => pbr('asphalt',  { color: 0x55555a, roughness: 0.95, repeatX: 60, repeatY: 60, ...o }),
  paving:   (o) => pbr('paving',   { color: 0xb6afa0, roughness: 0.9, repeatX: 80, repeatY: 80, ...o }),
  sand:     (o) => pbr('sand',     { color: 0xd9c79a, roughness: 1.0, repeatX: 40, repeatY: 40, ...o }),
  marble:   (o) => pbr('marble',   { color: 0xece7dc, roughness: 0.38, metalness: 0.0, repeatX: 3, repeatY: 3, ...o }),
  concrete: (o) => pbr('concrete', { color: 0x9b988f, roughness: 0.9, repeatX: 6, repeatY: 6, ...o }),
};

/** Refresh anisotropy on all cached textures (call on a quality change if desired). */
export function refreshAnisotropy() {
  const a = aniso();
  for (const t of _texCache.values()) { t.anisotropy = a; t.needsUpdate = true; }
}

// =============================================================================
// PROCEDURAL PBR SYSTEM  (ADDITIVE — does NOT touch MumbaiMaterials / loadTex)
// -----------------------------------------------------------------------------
// A richer, fully-procedural (canvas) PBR material library: each generator paints
// an ALBEDO + a HEIGHT + a ROUGHNESS canvas; the NORMAL map is derived from the
// height (Sobel) and ambient occlusion is baked into the albedo (concave = dark).
// A shared high-frequency DETAIL normal is blended in the shader for close-up
// crispness, and (HIGH/ULTRA) the height map drives a cheap cavity term in lieu
// of true POM (WebGL2 makes fragment UV-offset parallax awkward, so we use a
// robust height-cavity instead). Everything is generated ONCE and cached, with a
// running GPU texture-memory estimate and tier-scaled resolution/anisotropy so
// the A54 (MEDIUM) gets a memory-budgeted uplift (~512px + one detail layer).
// =============================================================================

const _pbrCache = new Map();      // key -> { map, normalMap, roughnessMap, heightTex, res }
const _pbrMatCache = new Map();   // key -> MeshStandardMaterial
const _pbrMem = { bytes: 0, count: 0 };

function pbrTierName() { try { return (qualityManager && qualityManager.params && qualityManager.params.tier) || 'medium'; } catch (e) { return 'medium'; } }
function pbrIsHi() { const t = pbrTierName(); return t === 'high' || t === 'ultra'; }
/** Height-cavity + detail blend now run on MEDIUM too (only LOW opts out) — the
 *  ~20fps A54 floor lets MEDIUM carry the big visible quality jump. */
function pbrCavity() { return pbrTierName() !== 'low'; }
/** Tier-scaled square texture resolution (POT). MEDIUM pushed to 1024 (relaxed
 *  A54 floor; user frees RAM first). LOW 256, MEDIUM/HIGH 1024, ULTRA 2048. */
function pbrRes() { const t = pbrTierName(); return t === 'low' ? 256 : t === 'ultra' ? 2048 : 1024; }
function pbrAniso() { try { return Math.min(8, (qualityManager && qualityManager.params && qualityManager.params.anisotropy) || 4); } catch (e) { return 4; } }

/** Approx GPU bytes of an RxR RGBA8 texture incl. mip chain (~+33%). */
function trackTex(res, channels) { _pbrMem.bytes += res * res * (channels || 4) * 1.3333; _pbrMem.count++; }
/** Estimated GPU memory (MB) of all procedural PBR + detail + decal textures. */
export function getTextureBudgetMB() { return +(_pbrMem.bytes / 1048576).toFixed(1); }
/** Quick report of the procedural texture system state (for logging / HUD). */
export function getTextureInfo() { return { tier: pbrTierName(), res: pbrRes(), anisotropy: pbrAniso(), textures: _pbrMem.count, memMB: getTextureBudgetMB() }; }

function hashStr(s) { let h = 2166136261 >>> 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function clamp8(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
function newCanvas(S) {
  const c = document.createElement('canvas'); c.width = c.height = S;
  // Pre-create the 2D context as read-frequent. These procedural bake canvases are
  // read back many times during the load-time bake (speckle + AO + height->normal
  // getImageData passes — ~18 readbacks across the material set). The FIRST
  // getContext fixes the attributes, so every later canvas.getContext('2d') returns
  // this same CPU-backed context, avoiding the GPU->CPU readback stalls a default
  // (GPU-backed) canvas incurs on each getImageData. Pixel output is unchanged.
  c.getContext('2d', { willReadFrequently: true });
  return c;
}

/** A CanvasTexture wired for tiling + mipmaps + tier anisotropy (memory tracked). */
function mkTex(canvas, { srgb = false, res } = {}) {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = pbrAniso();
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  trackTex(res || canvas.width, 4);
  return t;
}

/** Add per-pixel value noise to a canvas (one full-image pass). */
function speckle(ctx, S, rnd, amt) {
  const img = ctx.getImageData(0, 0, S, S); const d = img.data;
  for (let i = 0; i < d.length; i += 4) { const n = (rnd() - 0.5) * 255 * amt; d[i] = clamp8(d[i] + n); d[i + 1] = clamp8(d[i + 1] + n); d[i + 2] = clamp8(d[i + 2] + n); }
  ctx.putImageData(img, 0, 0);
}
function strokePath(ctx, pts, style, w) { ctx.strokeStyle = style; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(pts[0][0], pts[0][1]); for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i][0], pts[i][1]); ctx.stroke(); }

/** Derive a tangent-space normal map (as a CanvasTexture, flipY-consistent with
 *  the albedo) from a height canvas via a wrapped Sobel. */
function heightToNormal(hCanvas, S, strength) {
  if (typeof document === 'undefined') return null;
  const d = hCanvas.getContext('2d').getImageData(0, 0, S, S).data;
  const out = newCanvas(S); const octx = out.getContext('2d'); const img = octx.createImageData(S, S); const o = img.data;
  const at = (x, y) => { x = (x + S) % S; y = (y + S) % S; return d[(y * S + x) * 4]; };
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const nx = -(at(x + 1, y) - at(x - 1, y)) / 255 * strength;
    const ny = (at(x, y + 1) - at(x, y - 1)) / 255 * strength;     // +: matches flipY canvas albedo (OpenGL convention)
    const vz = 1.0; const il = 1 / Math.hypot(nx, ny, vz);
    const i = (y * S + x) * 4;
    o[i] = (nx * il * 0.5 + 0.5) * 255; o[i + 1] = (ny * il * 0.5 + 0.5) * 255; o[i + 2] = (vz * il * 0.5 + 0.5) * 255; o[i + 3] = 255;
  }
  octx.putImageData(img, 0, 0);
  return mkTex(out, { srgb: false, res: S });
}

/** Bake ambient occlusion (concave-darkening) from the height field INTO the
 *  albedo canvas — robust (no uv2 needed) and free at render time. */
function bakeAOinto(aCanvas, hCanvas, S, intensity) {
  if (typeof document === 'undefined') return;
  const hd = hCanvas.getContext('2d').getImageData(0, 0, S, S).data;
  const h = new Float32Array(S * S); for (let i = 0; i < S * S; i++) h[i] = hd[i * 4] / 255;
  const R = Math.max(1, Math.round(S / 96));
  const tmp = new Float32Array(S * S), bl = new Float32Array(S * S);
  const wrap = (v) => ((v % S) + S) % S;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = 0; for (let k = -R; k <= R; k++) s += h[y * S + wrap(x + k)]; tmp[y * S + x] = s / (2 * R + 1); }
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) { let s = 0; for (let k = -R; k <= R; k++) s += tmp[wrap(y + k) * S + x]; bl[y * S + x] = s / (2 * R + 1); }
  const ctx = aCanvas.getContext('2d'); const img = ctx.getImageData(0, 0, S, S); const a = img.data;
  for (let i = 0; i < S * S; i++) { const occ = Math.min(1, Math.max(0, bl[i] - h[i]) * 3.0); const f = 1 - intensity * occ; a[i * 4] *= f; a[i * 4 + 1] *= f; a[i * 4 + 2] *= f; }
  ctx.putImageData(img, 0, 0);
}

// ---- material draw functions: (albedoCtx, heightCtx, roughCtx, S, rnd) --------

/** Seamless single-bay modern facade module (window + frame/sill/lintel + spandrel
 *  + edge pilasters + floor bands), so tiling reads as a continuous window grid. */
function drawFacade(a, h, r, S, rnd) {
  a.fillStyle = '#d8d1c3'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#9a9a9a'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#c8c8c8'; r.fillRect(0, 0, S, S);             // plaster: fairly rough
  const pw = S * 0.07, bh = S * 0.06;                          // pilaster half-width, floor-band half-height (edges)
  const wx0 = pw, wy0 = bh, wW = S - 2 * pw, wH = S - 2 * bh;
  // spandrel panel (lower part of the bay)
  a.fillStyle = '#cdc6b6'; a.fillRect(wx0 + wW * 0.1, wy0 + wH * 0.6, wW * 0.8, wH * 0.34);
  h.fillStyle = '#7c7c7c'; h.fillRect(wx0 + wW * 0.1, wy0 + wH * 0.6, wW * 0.8, wH * 0.34);
  // window: a 2x2 grid of panes, each with its own interior + curtain/blind/lit
  // state behind a semi-transparent glass overlay ("lights on / curtains drawn").
  const px = wx0 + wW * 0.16, py = wy0 + wH * 0.08, pwd = wW * 0.68, phd = wH * 0.46;
  h.fillStyle = '#4a4a4a'; h.fillRect(px, py, pwd, phd);       // whole opening recessed (low)
  r.fillStyle = '#3a3a3a'; r.fillRect(px, py, pwd, phd);       // glass: smooth (low rough)
  const gap = Math.max(2, S * 0.006), cwp = pwd / 2, chp = phd / 2;
  for (let c = 0; c < 2; c++) for (let rr = 0; rr < 2; rr++) {
    const x = px + c * cwp + gap, y = py + rr * chp + gap, w = cwp - 2 * gap, hh = chp - 2 * gap;
    const lit = rnd() < 0.14, t = rnd();
    a.fillStyle = lit ? '#3c3526' : '#241f19'; a.fillRect(x, y, w, hh);                                  // interior room
    if (t < 0.4) { a.fillStyle = '#cdbfa6'; const cw2 = w * (0.25 + rnd() * 0.5), sd = rnd() < 0.5 ? x : x + w - cw2; a.fillRect(sd, y, cw2, hh); } // curtain
    else if (t < 0.72) { a.fillStyle = 'rgba(186,176,156,0.55)'; for (let s = 0; s < 5; s++) a.fillRect(x, y + hh * (s / 5), w, hh * 0.07); }        // venetian blinds
    if (lit) { a.fillStyle = 'rgba(255,206,130,0.20)'; a.fillRect(x, y + hh * 0.4, w, hh * 0.6); }                                                  // warm interior glow
    const gg = a.createLinearGradient(0, y, 0, y + hh); gg.addColorStop(0, '#b7c8d2'); gg.addColorStop(1, '#566773');
    a.globalAlpha = 0.6; a.fillStyle = gg; a.fillRect(x, y, w, hh); a.globalAlpha = 1.0;                                                            // glass sky-reflection overlay
  }
  // mullions (cross) + outer frame (proud, light)
  a.fillStyle = '#e8e2d6'; a.fillRect(px + pwd * 0.5 - 1, py, 2, phd); a.fillRect(px, py + phd * 0.5 - 1, pwd, 2);
  const fw = Math.max(3, S * 0.012);
  a.strokeStyle = '#efe9dd'; a.lineWidth = fw; a.strokeRect(px, py, pwd, phd);
  h.strokeStyle = '#c4c4c4'; h.lineWidth = fw; h.strokeRect(px, py, pwd, phd);
  r.strokeStyle = '#9a9a9a'; r.lineWidth = fw; r.strokeRect(px, py, pwd, phd);
  // sill (proud) + lintel (proud)
  a.fillStyle = '#e3ddd0'; a.fillRect(px - S * 0.02, py + phd, pwd + S * 0.04, S * 0.03);
  h.fillStyle = '#d2d2d2'; h.fillRect(px - S * 0.02, py + phd, pwd + S * 0.04, S * 0.03);
  a.fillStyle = '#e3ddd0'; a.fillRect(px - S * 0.02, py - S * 0.025, pwd + S * 0.04, S * 0.025);
  h.fillStyle = '#cccccc'; h.fillRect(px - S * 0.02, py - S * 0.025, pwd + S * 0.04, S * 0.025);
  // water stains below the sill
  for (let i = 0; i < 4; i++) { const sx = px + rnd() * pwd; a.fillStyle = 'rgba(110,104,90,0.10)'; a.fillRect(sx, py + phd + S * 0.03, 2 + rnd() * 3, S * 0.18); }
  // edge pilasters (half each -> full pilaster when tiled)
  for (const ex of [0, S - pw]) {
    a.fillStyle = '#e0d9ca'; a.fillRect(ex, 0, pw, S); h.fillStyle = '#c6c6c6'; h.fillRect(ex, 0, pw, S); r.fillStyle = '#bdbdbd'; r.fillRect(ex, 0, pw, S);
    const gx = ex === 0 ? pw - 2 : 0; a.fillStyle = 'rgba(120,112,96,0.12)'; a.fillRect(ex + gx, 0, 2, S); h.fillStyle = '#8a8a8a'; h.fillRect(ex + gx, 0, 2, S);
  }
  // floor bands (half each -> continuous storey lines)
  for (const ey of [0, S - bh]) {
    a.fillStyle = '#dad3c4'; a.fillRect(0, ey, S, bh); h.fillStyle = '#c2c2c2'; h.fillRect(0, ey, S, bh);
    const gy = ey === 0 ? bh - 2 : 0; a.fillStyle = 'rgba(120,112,96,0.14)'; a.fillRect(0, ey + gy, S, 2); h.fillStyle = '#7a7a7a'; h.fillRect(0, ey + gy, S, 2);
  }
  // weathering: long vertical grime streaks running down off the sills / cornice
  for (let i = 0; i < 6; i++) { const sx = rnd() * S; a.fillStyle = `rgba(96,90,76,${0.05 + rnd() * 0.06})`; a.fillRect(sx, rnd() * S * 0.3, 1 + rnd() * 3, S * (0.4 + rnd() * 0.5)); }
  speckle(a, S, rnd, 0.035);
}

/** Board-formed concrete: horizontal form-board seams + tie-rod holes + pour streaks. */
function drawConcrete(a, h, r, S, rnd) {
  a.fillStyle = '#bdb7aa'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#8c8c8c'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#c4c4c4'; r.fillRect(0, 0, S, S);
  const boards = 8, bH = S / boards;
  for (let i = 0; i <= boards; i++) { const y = i * bH; a.fillStyle = 'rgba(90,86,76,0.16)'; a.fillRect(0, y - 1, S, 2); h.fillStyle = '#6f6f6f'; h.fillRect(0, y - 1, S, 2); const t = 200 + (rnd() * 28 | 0); a.fillStyle = `rgba(${t},${t - 4},${t - 12},0.05)`; a.fillRect(0, y, S, bH); }
  for (let i = 0; i < boards; i++) for (let j = 0; j < 3; j++) { const x = (j + 0.5) * S / 3 + (rnd() - 0.5) * S * 0.04, y = (i + 0.5) * bH; a.fillStyle = 'rgba(70,66,58,0.5)'; a.beginPath(); a.arc(x, y, S * 0.008, 0, 7); a.fill(); h.fillStyle = '#5a5a5a'; h.beginPath(); h.arc(x, y, S * 0.008, 0, 7); h.fill(); }
  for (let i = 0; i < 10; i++) { const x = rnd() * S; a.fillStyle = 'rgba(80,76,66,0.06)'; a.fillRect(x, 0, 2 + rnd() * 3, S); }
  speckle(a, S, rnd, 0.05); speckle(h, S, rnd, 0.06);
}

/** Veined marble / polished stone (smooth, light), for clad "stone" towers. */
function drawMarble(a, h, r, S, rnd) {
  a.fillStyle = '#ece7dc'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#888888'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#5a5a5a'; r.fillRect(0, 0, S, S);            // polished (low rough)
  for (let i = 0; i < 20; i++) {
    let x = rnd() * S, y = rnd() * S; const pts = [[x, y]]; const seg = 6 + (rnd() * 6 | 0);
    for (let s = 0; s < seg; s++) { x += (rnd() - 0.5) * S * 0.25; y += (rnd() - 0.5) * S * 0.25; pts.push([x, y]); }
    const g = 110 + (rnd() * 60 | 0); strokePath(a, pts, `rgba(${g},${g - 8},${g - 14},${0.10 + rnd() * 0.16})`, 0.6 + rnd() * 1.8);
    strokePath(h, pts, 'rgba(120,120,120,0.35)', 0.8);
  }
  speckle(a, S, rnd, 0.025);
}

/** Asphalt: aggregate + cracks + oil + patches (for road surfaces — sibling use). */
function drawAsphalt(a, h, r, S, rnd) {
  a.fillStyle = '#46474b'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#8a8a8a'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#e0e0e0'; r.fillRect(0, 0, S, S);
  for (let i = 0; i < S * 3; i++) { const x = rnd() * S, y = rnd() * S, s = 0.5 + rnd() * 1.6, v = 40 + (rnd() * 80 | 0); a.fillStyle = `rgba(${v},${v},${v + 4},0.5)`; a.fillRect(x, y, s, s); }
  for (let i = 0; i < 3; i++) { const x = rnd() * S, y = rnd() * S, w = S * 0.2 + rnd() * S * 0.2, hh = S * 0.15 + rnd() * S * 0.2; a.fillStyle = 'rgba(30,30,33,0.25)'; a.fillRect(x, y, w, hh); }
  for (let i = 0; i < 6; i++) { let x = rnd() * S, y = rnd() * S; const pts = [[x, y]]; const seg = 5 + (rnd() * 6 | 0); for (let s = 0; s < seg; s++) { x += (rnd() - 0.5) * S * 0.2; y += (rnd() - 0.5) * S * 0.2; pts.push([x, y]); } strokePath(a, pts, 'rgba(20,20,22,0.6)', 1 + rnd()); strokePath(h, pts, '#5a5a5a', 1.5); }
  for (let i = 0; i < 3; i++) { const x = rnd() * S, y = rnd() * S, rad = S * 0.06 + rnd() * S * 0.08; const g = a.createRadialGradient(x, y, 0, x, y, rad); g.addColorStop(0, 'rgba(15,15,18,0.5)'); g.addColorStop(1, 'rgba(15,15,18,0)'); a.fillStyle = g; a.fillRect(x - rad, y - rad, rad * 2, rad * 2); r.fillStyle = 'rgba(120,120,120,0.3)'; r.beginPath(); r.arc(x, y, rad * 0.6, 0, 7); r.fill(); }
  speckle(h, S, rnd, 0.08);
}

/** Pavement pavers + recessed joints (for promenade — sibling use). */
function drawPavement(a, h, r, S, rnd) {
  a.fillStyle = '#b3ab9a'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#a0a0a0'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#cfcfcf'; r.fillRect(0, 0, S, S);
  const n = 4, c = S / n, j = Math.max(2, S * 0.012);
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) { const x = i * c, y = k * c, t = 180 + (rnd() * 40 | 0); a.fillStyle = `rgb(${t},${t - 8},${t - 22})`; a.fillRect(x + j, y + j, c - 2 * j, c - 2 * j); h.fillStyle = '#b4b4b4'; h.fillRect(x + j, y + j, c - 2 * j, c - 2 * j); }
  a.fillStyle = 'rgba(70,66,58,0.5)'; h.fillStyle = '#5e5e5e';
  for (let i = 0; i <= n; i++) { a.fillRect(i * c - j * 0.5, 0, j, S); a.fillRect(0, i * c - j * 0.5, S, j); h.fillRect(i * c - j * 0.5, 0, j, S); h.fillRect(0, i * c - j * 0.5, S, j); }
  speckle(a, S, rnd, 0.04);
}

/** Ground-floor SHOPFRONT module (seamless horizontally): a bright signboard band
 *  on top, large display glazing with a lit interior + goods (some bays shuttered),
 *  a dark stone base plinth and side pilasters. For an instanced ground-floor band. */
function drawShopfront(a, h, r, S, rnd) {
  a.fillStyle = '#cfc7b6'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#9a9a9a'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#c0c0c0'; r.fillRect(0, 0, S, S);
  const signH = S * 0.24, baseY = S * 0.82;                 // canvas top -> mesh top (flipY): signboard up, plinth down
  const SIGN = ['#d23b2e', '#1f7ab0', '#2e9e54', '#e0a52a', '#7a3fa0', '#138a8a'];
  a.fillStyle = SIGN[(rnd() * SIGN.length) | 0]; a.fillRect(0, 0, S, signH);
  h.fillStyle = '#b6b6b6'; h.fillRect(0, 0, S, signH);      // signboard proud
  a.fillStyle = 'rgba(245,242,232,0.92)'; for (let i = 0; i < 3; i++) a.fillRect(S * (0.08 + i * 0.3), signH * 0.34, S * (0.12 + rnd() * 0.12), signH * 0.32);
  a.fillStyle = 'rgba(20,18,16,0.5)'; a.fillRect(0, signH - 3, S, 3);
  const bays = 2, bw = S / bays, fw2 = Math.max(2, S * 0.01);
  for (let b = 0; b < bays; b++) {
    const x0 = b * bw + S * 0.02, w = bw - S * 0.04, y0 = signH + S * 0.02, y1 = baseY - S * 0.01, hgt = y1 - y0;
    if (rnd() < 0.4) {                                      // roller-shutter bay
      a.fillStyle = '#8c8f94'; a.fillRect(x0, y0, w, hgt); h.fillStyle = '#9c9c9c'; h.fillRect(x0, y0, w, hgt);
      a.strokeStyle = 'rgba(60,62,66,0.5)'; a.lineWidth = 1; for (let s = 0; s < 14; s++) { a.beginPath(); a.moveTo(x0, y0 + hgt * (s / 14)); a.lineTo(x0 + w, y0 + hgt * (s / 14)); a.stroke(); }
    } else {                                                // glazed display + lit interior + goods
      a.fillStyle = '#22201c'; a.fillRect(x0, y0, w, hgt);
      a.fillStyle = 'rgba(255,214,150,0.22)'; a.fillRect(x0, y0 + hgt * 0.2, w, hgt * 0.8);
      for (let i = 0; i < 4; i++) { a.globalAlpha = 0.5; a.fillStyle = SIGN[(rnd() * SIGN.length) | 0]; a.fillRect(x0 + rnd() * w * 0.7, y0 + hgt * (0.4 + rnd() * 0.4), w * 0.12, hgt * 0.18); a.globalAlpha = 1.0; }
      const gg = a.createLinearGradient(0, y0, 0, y1); gg.addColorStop(0, '#aebfc9'); gg.addColorStop(1, '#5b6c77');
      a.globalAlpha = 0.5; a.fillStyle = gg; a.fillRect(x0, y0, w, hgt); a.globalAlpha = 1.0;
      h.fillStyle = '#4e4e4e'; h.fillRect(x0, y0, w, hgt); r.fillStyle = '#3a3a3a'; r.fillRect(x0, y0, w, hgt);
    }
    a.strokeStyle = '#efe9dd'; a.lineWidth = fw2; a.strokeRect(x0, y0, w, hgt);
    h.strokeStyle = '#c4c4c4'; h.lineWidth = fw2; h.strokeRect(x0, y0, w, hgt);
  }
  a.fillStyle = '#6e675b'; a.fillRect(0, baseY, S, S - baseY); h.fillStyle = '#aeaeae'; h.fillRect(0, baseY, S, S - baseY);   // base plinth
  for (const ex of [0, S - S * 0.05]) { a.fillStyle = '#ded7c8'; a.fillRect(ex, 0, S * 0.05, S); h.fillStyle = '#c6c6c6'; h.fillRect(ex, 0, S * 0.05, S); }
  speckle(a, S, rnd, 0.03);
}

/** Modern BLUE-GLASS curtain wall: a mullion grid of reflective vision panels +
 *  matte spandrels, aluminium mullions (proud). Low roughness, some metalness. */
function drawGlassCurtain(a, h, r, S, rnd) {
  a.fillStyle = '#7d96ad'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#9a9a9a'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#34343a'; r.fillRect(0, 0, S, S);            // glass: smooth (low rough)
  const n = 3, c = S / n, mull = Math.max(3, S * 0.018);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    const x = i * c, y = j * c, spandrel = (j % 2 === 1) && rnd() < 0.5;
    let top, bot;
    if (spandrel) { top = '#3a4654'; bot = '#2c3742'; r.fillStyle = '#8a8a8a'; r.fillRect(x + mull, y + mull, c - 2 * mull, c - 2 * mull); }  // matte spandrel
    else { const lit = rnd() < 0.1; top = lit ? '#cfe0ea' : '#86a6c0'; bot = lit ? '#9fbcd0' : '#536d83'; }
    const g = a.createLinearGradient(0, y, 0, y + c); g.addColorStop(0, top); g.addColorStop(1, bot); a.fillStyle = g; a.fillRect(x + mull, y + mull, c - 2 * mull, c - 2 * mull);
    if (!spandrel) { a.fillStyle = 'rgba(255,255,255,0.10)'; a.fillRect(x + mull, y + mull, (c - 2 * mull) * 0.4, c - 2 * mull); }  // reflection streak
  }
  a.fillStyle = '#c4ccd2'; h.fillStyle = '#cfcfcf';            // aluminium mullions (proud grid)
  for (let i = 0; i <= n; i++) { a.fillRect(i * c - mull * 0.5, 0, mull, S); a.fillRect(0, i * c - mull * 0.5, S, mull); h.fillRect(i * c - mull * 0.5, 0, mull, S); h.fillRect(0, i * c - mull * 0.5, S, mull); }
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) { h.fillStyle = '#8a8a8a'; h.fillRect(i * c + mull, j * c + mull, c - 2 * mull, c - 2 * mull); }  // panels slightly recessed
}

/** Mid-century CONCRETE with a brise-soleil sun-shade: dark recessed glazing behind
 *  a proud lattice of horizontal louvers + vertical fins (strong relief / cavity). */
function drawBriseSoleil(a, h, r, S, rnd) {
  a.fillStyle = '#b9b3a4'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#8c8c8c'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#c4c4c4'; r.fillRect(0, 0, S, S);
  const m = S * 0.08, wx = m, wy = m, ww = S - 2 * m, wh = S - 2 * m;
  a.fillStyle = '#2b3138'; a.fillRect(wx, wy, ww, wh);        // recessed glazing
  h.fillStyle = '#4a4a4a'; h.fillRect(wx, wy, ww, wh);
  r.fillStyle = '#3a3a3a'; r.fillRect(wx, wy, ww, wh);
  const fins = 4;
  for (let i = 0; i <= fins; i++) { const y = wy + i * (wh / fins); a.fillStyle = '#cdc7b8'; a.fillRect(wx, y - S * 0.012, ww, S * 0.024); h.fillStyle = '#c8c8c8'; h.fillRect(wx, y - S * 0.012, ww, S * 0.024); }  // horizontal louvers
  for (let i = 0; i <= fins; i++) { const x = wx + i * (ww / fins); a.fillStyle = '#d2ccbd'; a.fillRect(x - S * 0.014, wy, S * 0.028, wh); h.fillStyle = '#d4d4d4'; h.fillRect(x - S * 0.014, wy, S * 0.028, wh); a.fillStyle = 'rgba(40,38,32,0.18)'; a.fillRect(x + S * 0.014, wy, S * 0.02, wh); }  // vertical fins + cast shadow
  a.fillStyle = '#c2bcad'; h.fillStyle = '#bcbcbc';           // concrete frame
  a.fillRect(0, 0, m, S); a.fillRect(S - m, 0, m, S); a.fillRect(0, 0, S, m); a.fillRect(0, S - m, S, m);
  h.fillRect(0, 0, m, S); h.fillRect(S - m, 0, m, S); h.fillRect(0, 0, S, m); h.fillRect(0, S - m, S, m);
  speckle(a, S, rnd, 0.04);
}

/** Colonial / Indo-Saracenic STONE: rusticated courses, a tall arched window with
 *  moulded archivolt + keystone + sill, and quoined edges (warm buff stone). */
function drawColonial(a, h, r, S, rnd) {
  a.fillStyle = '#cabd9c'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#9a9a9a'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#cccccc'; r.fillRect(0, 0, S, S);
  const courses = 7;
  for (let i = 1; i < courses; i++) { const y = i * S / courses; a.fillStyle = 'rgba(90,82,64,0.18)'; a.fillRect(0, y - 1, S, 2); h.fillStyle = '#7a7a7a'; h.fillRect(0, y - 1, S, 2); }  // rusticated courses
  const wx = S * 0.24, wy = S * 0.2, ww = S * 0.52, wh = S * 0.52, ar = ww * 0.5;
  const archPath = (ctx, gx, gy, gw, gh, rad) => { ctx.beginPath(); ctx.moveTo(gx, gy + gh); ctx.lineTo(gx, gy + rad); ctx.arc(gx + rad, gy + rad, rad, Math.PI, 0, false); ctx.lineTo(gx + gw, gy + gh); ctx.closePath(); };
  a.fillStyle = '#23201b'; archPath(a, wx, wy, ww, wh, ar); a.fill();          // recessed arched glazing
  h.fillStyle = '#4a4a4a'; archPath(h, wx, wy, ww, wh, ar); h.fill();
  a.strokeStyle = '#cabd9c'; a.lineWidth = Math.max(2, S * 0.01); a.beginPath(); a.moveTo(wx + ar, wy + ar); a.lineTo(wx + ar, wy + wh); a.stroke(); a.beginPath(); a.moveTo(wx, wy + wh * 0.62); a.lineTo(wx + ww, wy + wh * 0.62); a.stroke();  // glazing bars
  a.strokeStyle = '#e4d9b8'; a.lineWidth = Math.max(3, S * 0.02); a.beginPath(); a.moveTo(wx - 2, wy + wh); a.lineTo(wx - 2, wy + ar); a.arc(wx + ar, wy + ar, ar + S * 0.02, Math.PI, 0, false); a.lineTo(wx + ww + 2, wy + wh); a.stroke();  // archivolt
  h.strokeStyle = '#c8c8c8'; h.lineWidth = a.lineWidth; h.beginPath(); h.moveTo(wx - 2, wy + wh); h.lineTo(wx - 2, wy + ar); h.arc(wx + ar, wy + ar, ar + S * 0.02, Math.PI, 0, false); h.lineTo(wx + ww + 2, wy + wh); h.stroke();
  a.fillStyle = '#e8ddbc'; a.fillRect(wx + ar - S * 0.03, wy - S * 0.01, S * 0.06, S * 0.09); h.fillStyle = '#d6d6d6'; h.fillRect(wx + ar - S * 0.03, wy - S * 0.01, S * 0.06, S * 0.09);  // keystone
  a.fillStyle = '#ddd0ad'; a.fillRect(wx - S * 0.03, wy + wh, ww + S * 0.06, S * 0.04); h.fillStyle = '#d0d0d0'; h.fillRect(wx - S * 0.03, wy + wh, ww + S * 0.06, S * 0.04);  // sill
  for (const ex of [0, S - S * 0.08]) for (let i = 0; i < 8; i++) if (i % 2 === 0) { a.fillStyle = 'rgba(90,82,64,0.12)'; a.fillRect(ex, i * S / 8, S * 0.08, S / 8); h.fillStyle = '#8e8e8e'; h.fillRect(ex, i * S / 8 + S / 8 - 2, S * 0.08, 2); }  // quoined edges
  speckle(a, S, rnd, 0.04);
}

/** Clipped HEDGE / shrub canopy: a dense mottled-green leaf mass with darker
 *  interior pockets + sun-tipped highlights and a matte (high-roughness) finish.
 *  Small + tileable; consumed by the landmark formal gardens and the city median
 *  planters. Deliberately res-capped + noHeight so the A54 (MEDIUM) tracked
 *  texture budget barely moves (~0.35 MB/map). instanceColor tints the green. */
function drawFoliage(a, h, r, S, rnd) {
  a.fillStyle = '#3e6630'; a.fillRect(0, 0, S, S);          // mid leaf green
  h.fillStyle = '#808080'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#dcdcdc'; r.fillRect(0, 0, S, S);          // leaves: matte
  const blobs = (S * S) / 90 | 0;
  for (let i = 0; i < blobs; i++) {
    const x = rnd() * S, y = rnd() * S, rad = S * (0.008 + rnd() * 0.03);
    const t = rnd();
    const g = 64 + (t * 96 | 0);                            // leaf-cluster luminance
    a.fillStyle = `rgba(${(g * 0.55) | 0},${g},${(g * 0.42) | 0},0.55)`;
    a.beginPath(); a.arc(x, y, rad, 0, 7); a.fill();
    const hv = 96 + (t * 120 | 0);                          // height pocket (drives normal)
    h.fillStyle = `rgba(${hv},${hv},${hv},0.5)`;
    h.beginPath(); h.arc(x, y, rad, 0, 7); h.fill();
  }
  // a few brighter sun-tips so the canopy catches the key light at the top
  for (let i = 0; i < (blobs * 0.18 | 0); i++) { const x = rnd() * S, y = rnd() * S; a.fillStyle = 'rgba(176,206,120,0.5)'; a.beginPath(); a.arc(x, y, S * 0.01, 0, 7); a.fill(); }
  speckle(a, S, rnd, 0.06);
}

/** TERRACOTTA: thrown-clay planter / pot finish — warm orange body with the
 *  characteristic horizontal throwing rings, lighter efflorescence mottling and
 *  a soft matte sheen. Res-capped + noHeight (tiny memory). Used for the formal
 *  garden planters at the Taj/Gateway and the Marine Drive median pots. */
function drawTerracotta(a, h, r, S, rnd) {
  a.fillStyle = '#a8572f'; a.fillRect(0, 0, S, S);
  h.fillStyle = '#8e8e8e'; h.fillRect(0, 0, S, S);
  r.fillStyle = '#c2c2c2'; r.fillRect(0, 0, S, S);
  const rings = 14;
  for (let i = 0; i <= rings; i++) { const y = i * S / rings; a.fillStyle = 'rgba(70,30,16,0.16)'; a.fillRect(0, y - 1, S, 2); h.fillStyle = '#727272'; h.fillRect(0, y - 1, S, 2); }
  for (let i = 0; i < 70; i++) { const x = rnd() * S, y = rnd() * S, rad = S * (0.008 + rnd() * 0.03); a.fillStyle = `rgba(214,186,150,${0.05 + rnd() * 0.1})`; a.beginPath(); a.arc(x, y, rad, 0, 7); a.fill(); }
  for (let i = 0; i < 5; i++) { const x = rnd() * S; a.fillStyle = 'rgba(60,28,16,0.10)'; a.fillRect(x, rnd() * S * 0.4, 1 + rnd() * 2, S * 0.5); }   // weather streaks
  speckle(a, S, rnd, 0.05);
}

/** Generate (and cache) the albedo/normal/roughness/(height) map SET for a draw fn. */
function genPBR(key, draw, opts) {
  if (_pbrCache.has(key)) return _pbrCache.get(key);
  const o = opts || {};
  if (typeof document === 'undefined') { const e = { map: null, normalMap: null, roughnessMap: null, heightTex: null, res: 0 }; _pbrCache.set(key, e); return e; }
  const S = o.res || pbrRes();                  // per-material override (smaller for minor/flat surfaces)
  const ac = newCanvas(S), hc = newCanvas(S), rc = newCanvas(S);
  const rnd = mulberry32(hashStr(key) || 1);
  draw(ac.getContext('2d'), hc.getContext('2d'), rc.getContext('2d'), S, rnd);
  bakeAOinto(ac, hc, S, o.aoIntensity != null ? o.aoIntensity : 0.6);
  const map = mkTex(ac, { srgb: true, res: S });
  const normalMap = heightToNormal(hc, S, (o.normalStrength != null ? o.normalStrength : 2.2) * (S / 512));
  // Materials whose draw fn paints a SINGLE flat fill into the roughness canvas
  // (concrete/marble/colonial/hedge/terracotta) carry no spatial roughness info —
  // sampling that uniform map is identical to a scalar `roughness`. Skip the upload
  // (o.flatRough) and fold the constant into the material's roughness instead, which
  // is visually identical and frees the whole roughness texture (+mips) on every tier.
  const roughnessMap = o.flatRough ? null : mkTex(rc, { srgb: false, res: S });
  const heightTex = (pbrCavity() && !o.noHeight) ? mkTex(hc, { srgb: false, res: S }) : null;  // cavity term (skipped for flat/minor materials to save memory)
  const maps = { map, normalMap, roughnessMap, heightTex, res: S };
  _pbrCache.set(key, maps);
  return maps;
}

/** Build (and cache) a MeshStandardMaterial from a generated map set. Keep color
 *  white so per-instance instanceColor tints cleanly. */
function pbrMaterial(key, draw, o) {
  if (_pbrMatCache.has(key)) return _pbrMatCache.get(key);
  o = o || {};
  const maps = genPBR(key, draw, o);
  const m = new THREE.MeshStandardMaterial({
    color: o.color != null ? o.color : 0xffffff,
    roughness: o.roughness != null ? o.roughness : 1.0,
    metalness: o.metalness != null ? o.metalness : 0.0,
    map: maps.map || null, normalMap: maps.normalMap || null, roughnessMap: maps.roughnessMap || null,
    normalScale: new THREE.Vector2(o.normalScale || 1, o.normalScale || 1),
    ...(o.extra || {}),
  });
  m.userData.pbrMaps = maps;
  _pbrMatCache.set(key, m);
  return m;
}

/** Set a fixed per-metre-ish tiling on a material's three maps (idempotent — safe
 *  to call from the cached factory each time). Used by the small foliage/clay
 *  singletons whose instances share one geometry (so we can't bake per-instance
 *  UVs). */
function setMapRepeat(m, rx, ry) {
  for (const k of ['map', 'normalMap', 'roughnessMap']) {
    const t = m && m[k];
    if (t && t.repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(rx, ry); }
  }
  return m;
}

/** New richer procedural PBR materials (cached singletons). Tint via instanceColor. */
export const MumbaiPBR = {
  facade: (o) => pbrMaterial('pbr_facade', drawFacade, { normalStrength: 2.4, aoIntensity: 0.62, ...(o || {}) }),
  concrete: (o) => pbrMaterial('pbr_concrete', drawConcrete, { normalStrength: 1.6, aoIntensity: 0.55, noHeight: true, flatRough: true, roughness: 196 / 255, ...(o || {}) }),  // uniform rough 0xc4 -> scalar
  marble: (o) => pbrMaterial('pbr_marble', drawMarble, { normalStrength: 0.8, aoIntensity: 0.3, roughness: 0.9 * 90 / 255, res: 512, noHeight: true, flatRough: true, ...(o || {}) }),  // 0.9 x uniform 0x5a
  asphalt: (o) => pbrMaterial('pbr_asphalt', drawAsphalt, { normalStrength: 1.2, aoIntensity: 0.5, ...(o || {}) }),
  pavement: (o) => pbrMaterial('pbr_pavement', drawPavement, { normalStrength: 1.4, aoIntensity: 0.55, ...(o || {}) }),
  shopfront: (o) => pbrMaterial('pbr_shopfront', drawShopfront, { normalStrength: 1.8, aoIntensity: 0.5, ...(o || {}) }),
  // --- distinct building archetypes (so towers differ in STYLE, not just tint) ---
  glassCurtain: (o) => pbrMaterial('pbr_glasswall', drawGlassCurtain, { normalStrength: 0.7, aoIntensity: 0.22, noHeight: true, metalness: 0.4, extra: { envMapIntensity: 1.4 }, ...(o || {}) }),
  briseSoleil: (o) => pbrMaterial('pbr_brise', drawBriseSoleil, { normalStrength: 2.2, aoIntensity: 0.6, ...(o || {}) }),
  colonial: (o) => pbrMaterial('pbr_colonial', drawColonial, { normalStrength: 1.8, aoIntensity: 0.55, flatRough: true, roughness: 204 / 255, ...(o || {}) }),  // uniform rough 0xcc -> scalar
  // --- compact greenery / planter set (res-capped 256, noHeight -> tiny memory).
  // Tint with instanceColor. Tiled per-map (instances share one box/cylinder). ---
  hedge: (o) => setMapRepeat(pbrMaterial('pbr_hedge', drawFoliage, { res: 256, normalStrength: 1.5, aoIntensity: 0.42, noHeight: true, roughness: 0.95 * 220 / 255, flatRough: true, ...(o || {}) }), 2, 2),  // 0.95 x uniform 0xdc
  terracotta: (o) => setMapRepeat(pbrMaterial('pbr_terracotta', drawTerracotta, { res: 256, normalStrength: 1.1, aoIntensity: 0.4, noHeight: true, roughness: 0.88 * 194 / 255, flatRough: true, ...(o || {}) }), 1, 2),  // 0.88 x uniform 0xc2
};

// ---- shared high-frequency DETAIL normal (micro grain) -----------------------
let _detailNorm = undefined;
export function getDetailNormal() {
  if (_detailNorm !== undefined) return _detailNorm;
  if (typeof document === 'undefined') { _detailNorm = null; return null; }
  const S = Math.min(512, pbrRes());
  const hc = newCanvas(S); const ctx = hc.getContext('2d'); ctx.fillStyle = '#808080'; ctx.fillRect(0, 0, S, S);
  const rnd = mulberry32(0x9E3779B1);
  const dots = (S * S * 0.12) | 0;
  for (let i = 0; i < dots; i++) { const x = rnd() * S, y = rnd() * S, v = 128 + ((rnd() - 0.5) * 120 | 0); ctx.fillStyle = `rgb(${v},${v},${v})`; ctx.fillRect(x, y, 1, 1); }
  _detailNorm = heightToNormal(hc, S, 1.0);
  return _detailNorm;
}

// ---- decal atlas (posters / grime / stains / stencils) for instanced wall+ground
// decals. 4x4 cells on a transparent canvas; pick a cell per instance via UV. ----
let _decalAtlas = undefined;
export function makeDecalAtlas() {
  if (_decalAtlas !== undefined) return _decalAtlas;
  if (typeof document === 'undefined') { _decalAtlas = { tex: null, cols: 4, rows: 4 }; return _decalAtlas; }
  const cols = 4, rows = 4, cell = pbrTierName() === 'low' ? 128 : 256, S = cell * cols;   // MEDIUM atlas now 1024
  const cv = newCanvas(S); const g = cv.getContext('2d'); g.clearRect(0, 0, S, S);
  const rnd = mulberry32(0xDECA1);
  const POSTER = ['#ff5a3c', '#ff3d8b', '#16b6c9', '#ffd23f', '#4cc24a', '#4f7be0', '#ff8a2b', '#c44ad6'];
  for (let cy = 0; cy < rows; cy++) for (let cx = 0; cx < cols; cx++) {
    const ox = cx * cell, oy = cy * cell, m = cell * 0.1, idx = cy * cols + cx, kind = idx % 8;
    if (kind === 0) {                 // torn film/event poster
      g.fillStyle = '#efe8d8'; g.fillRect(ox + m, oy + m, cell - 2 * m, cell - 2 * m);
      for (let i = 0; i < 4; i++) { g.fillStyle = POSTER[(rnd() * POSTER.length) | 0]; g.fillRect(ox + m + rnd() * cell * 0.5, oy + m + i * cell * 0.18, cell * (0.2 + rnd() * 0.4), cell * 0.1); }
      g.fillStyle = '#23201c'; for (let i = 0; i < 3; i++) g.fillRect(ox + m * 1.4, oy + cell * (0.55 + i * 0.12), cell * (0.4 + rnd() * 0.4), cell * 0.04);
      g.strokeStyle = 'rgba(40,36,30,0.5)'; g.lineWidth = 2; g.strokeRect(ox + m, oy + m, cell - 2 * m, cell - 2 * m);
    } else if (kind === 1) {           // grime smudge
      const cxp = ox + cell * 0.5, cyp = oy + cell * 0.55, rad = cell * 0.42; const rg = g.createRadialGradient(cxp, cyp, 0, cxp, cyp, rad);
      rg.addColorStop(0, 'rgba(40,36,30,0.55)'); rg.addColorStop(0.6, 'rgba(40,36,30,0.22)'); rg.addColorStop(1, 'rgba(40,36,30,0)');
      g.fillStyle = rg; g.fillRect(ox, oy, cell, cell);
    } else if (kind === 2) {           // paan / rust stain splotches
      for (let i = 0; i < 6; i++) { const x = ox + cell * (0.3 + rnd() * 0.4), y = oy + cell * (0.3 + rnd() * 0.5), rad = cell * (0.05 + rnd() * 0.12); const rg = g.createRadialGradient(x, y, 0, x, y, rad); rg.addColorStop(0, 'rgba(120,50,30,0.5)'); rg.addColorStop(1, 'rgba(120,50,30,0)'); g.fillStyle = rg; g.fillRect(x - rad, y - rad, rad * 2, rad * 2); }
    } else if (kind === 3) {           // stencilled notice / number
      g.fillStyle = 'rgba(30,30,34,0.0)'; g.fillRect(ox, oy, cell, cell);
      g.strokeStyle = 'rgba(235,230,220,0.85)'; g.lineWidth = Math.max(2, cell * 0.03); g.strokeRect(ox + m, oy + cell * 0.3, cell - 2 * m, cell * 0.4);
      g.fillStyle = 'rgba(235,230,220,0.85)'; g.fillRect(ox + cell * 0.25, oy + cell * 0.42, cell * 0.5, cell * 0.05);
    } else if (kind === 4) {           // graffiti spray tag
      const GR = ['#ff3d8b', '#16b6c9', '#ffd23f', '#4cc24a', '#ff5a3c', '#9b6cff'];
      g.lineCap = 'round';
      for (let i = 0; i < 3; i++) { let x = ox + cell * 0.18, y = oy + cell * (0.4 + rnd() * 0.3); g.strokeStyle = GR[(rnd() * GR.length) | 0]; g.lineWidth = cell * (0.03 + rnd() * 0.035); g.beginPath(); g.moveTo(x, y); for (let s = 0; s < 6; s++) { x += cell * 0.12; y += (rnd() - 0.5) * cell * 0.28; g.lineTo(x, y); } g.stroke(); }
      g.lineCap = 'butt';
    } else if (kind === 5) {           // hung shop signboard
      g.fillStyle = ['#d23b2e', '#1f7ab0', '#2e9e54', '#e0a52a'][(rnd() * 4) | 0]; g.fillRect(ox + m, oy + cell * 0.32, cell - 2 * m, cell * 0.36);
      g.fillStyle = 'rgba(245,242,232,0.95)'; for (let i = 0; i < 3; i++) g.fillRect(ox + m * 1.6 + i * cell * 0.26, oy + cell * 0.44, cell * 0.18, cell * 0.12);
      g.strokeStyle = 'rgba(20,18,16,0.6)'; g.lineWidth = 3; g.strokeRect(ox + m, oy + cell * 0.32, cell - 2 * m, cell * 0.36);
    } else if (kind === 6) {           // water streaks running down a wall
      for (let i = 0; i < 5; i++) { const x = ox + cell * (0.15 + rnd() * 0.7); const g2 = g.createLinearGradient(x, oy, x, oy + cell); g2.addColorStop(0, 'rgba(60,66,70,0)'); g2.addColorStop(0.3, 'rgba(55,62,66,0.28)'); g2.addColorStop(1, 'rgba(45,52,56,0.07)'); g.fillStyle = g2; g.fillRect(x, oy + cell * 0.1, 2 + rnd() * 4, cell * 0.85); }
    } else {                           // rust run bleeding from a fixing/bracket
      const sx = ox + cell * (0.3 + rnd() * 0.4); g.fillStyle = 'rgba(120,60,30,0.6)'; g.beginPath(); g.arc(sx, oy + cell * 0.2, cell * 0.04, 0, 7); g.fill();
      for (let i = 0; i < 4; i++) { const x = sx + (rnd() - 0.5) * cell * 0.15; const g2 = g.createLinearGradient(x, oy + cell * 0.2, x, oy + cell); g2.addColorStop(0, 'rgba(150,80,40,0.5)'); g2.addColorStop(1, 'rgba(110,55,28,0.05)'); g.fillStyle = g2; g.fillRect(x, oy + cell * 0.2, 1.5 + rnd() * 3, cell * 0.75); }
    }
  }
  const tex = new THREE.CanvasTexture(cv); tex.colorSpace = THREE.SRGBColorSpace; tex.anisotropy = pbrAniso();
  tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter; tex.needsUpdate = true;
  trackTex(S, 4);
  _decalAtlas = { tex, cols, rows };
  return _decalAtlas;
}

/**
 * Install shader upgrades on a procedural PBR material (call ONCE per material):
 *   - per-instance UV scale via an `aUvScale` vec2 instanced attribute (guarded
 *     fallback to 1.0 when absent — safe for meshes without it),
 *   - a blended DETAIL normal (high-freq micro crispness) — all tiers,
 *   - object-space box AO + base grime (opts.boxAO) — for building bodies,
 *   - a height-map CAVITY term on HIGH/ULTRA (opts.parallax) — robust stand-in
 *     for parallax-occlusion (WebGL2-safe; no fragment UV-offset needed).
 * All injections only WRITE to local vars / diffuseColor (WebGL2 `in` varyings
 * stay read-only), so it compiles cleanly on the A54.
 */
export function installPbrUpgrades(material, opts) {
  if (!material || material.userData._pbrUpgraded) return material;
  material.userData._pbrUpgraded = true;
  opts = opts || {};
  const hi = pbrIsHi();
  const useUv = opts.uvScaleAttr !== false;
  const useAO = !!opts.boxAO;
  const useDetail = opts.detail !== false;
  const detRepeat = opts.detailRepeat || 5.0;
  const detStr = opts.detailStrength != null ? opts.detailStrength : 0.55;
  const detTex = useDetail ? getDetailNormal() : null;
  const hgt = (pbrCavity() && opts.parallax && material.userData.pbrMaps) ? material.userData.pbrMaps.heightTex : null;
  const prev = material.onBeforeCompile;
  material.onBeforeCompile = (shader) => {
    if (prev) prev(shader);
    let vpre = '';
    if (useUv) vpre += 'attribute vec2 aUvScale;\n';
    if (useAO) vpre += 'varying vec3 vObjPos;\n';
    shader.vertexShader = vpre + shader.vertexShader;
    if (useUv) shader.vertexShader = shader.vertexShader.replace('#include <uv_vertex>',
      '#include <uv_vertex>\n\tvec2 _uvScl = aUvScale.x > 0.0 ? aUvScale : vec2(1.0);\n\t#ifdef USE_MAP\n\t\tvMapUv *= _uvScl;\n\t#endif\n\t#ifdef USE_NORMALMAP\n\t\tvNormalMapUv *= _uvScl;\n\t#endif\n\t#ifdef USE_ROUGHNESSMAP\n\t\tvRoughnessMapUv *= _uvScl;\n\t#endif');
    if (useAO) shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvObjPos = position;');
    let fpre = '';
    if (useAO) fpre += 'varying vec3 vObjPos;\n';
    if (detTex) { fpre += 'uniform sampler2D uDetailNormal;\nuniform float uDetailRepeat;\nuniform float uDetailStr;\n'; shader.uniforms.uDetailNormal = { value: detTex }; shader.uniforms.uDetailRepeat = { value: detRepeat }; shader.uniforms.uDetailStr = { value: detStr }; }
    if (hgt) { fpre += 'uniform sampler2D uHeightMap;\n'; shader.uniforms.uHeightMap = { value: hgt }; }
    shader.fragmentShader = fpre + shader.fragmentShader;
    if (detTex) shader.fragmentShader = shader.fragmentShader.replace(
      'vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;',
      'vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;\n\tmapN.xy += (texture2D( uDetailNormal, vNormalMapUv * uDetailRepeat ).xy * 2.0 - 1.0) * uDetailStr;');
    let ao = '';
    if (useAO) ao += '\t{\n\t\tfloat _aoB = mix(0.66, 1.0, smoothstep(0.0, 0.16, vObjPos.y));\n\t\tfloat _e = max(abs(vObjPos.x), abs(vObjPos.z));\n\t\tdiffuseColor.rgb *= _aoB * (1.0 - 0.30 * smoothstep(0.36, 0.5, _e));\n\t}\n';
    if (hgt) ao += '\tdiffuseColor.rgb *= mix(0.74, 1.0, smoothstep(0.12, 0.6, texture2D(uHeightMap, vMapUv).r));\n';
    if (ao) shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', '#include <map_fragment>\n' + ao);
  };
  material.needsUpdate = true;
  return material;
}

export default MumbaiMaterials;
