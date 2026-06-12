// =============================================================================
// Kurukshetra: Dinosaur Yuddha — Effects / Particle System  (Worker B)
// -----------------------------------------------------------------------------
// Pooled, allocation-free GPU effects for combat feedback. PHASE 2 adds:
//   * a real ALPHA-blended dark SMOKE pool (separate from the additive glow
//     pool) so explosions / muzzle smoke / dust read as opaque-ish plumes,
//   * a chunky DEBRIS pool (gibs / shrapnel / bouncing brass casings),
//   * a pooled, fading ground DECAL pool (blood splats + scorch marks),
//   * procedural detail-normal helpers for richer PBR.
//
// Pools (each = ONE InstancedMesh draw call):
//   additive glow billboards | additive velocity streaks | additive tracers |
//   ALPHA smoke billboards    | lit debris chunks          | ground decals
//
// Budget: smoke + debris + glow + sparks + tracers all count against
// qualityManager.params.maxParticles (hard cap, recycled, zero per-frame alloc).
// Ground decals have their own small cap (persistent ground marks, not transient
// particles) — mirrors how entity blob-shadows sit outside the particle budget.
// =============================================================================

import * as THREE from 'three';
import qualityManager from './quality.js';

// -----------------------------------------------------------------------------
// Module-level scratch — reused across every particle/tracer this frame.
// -----------------------------------------------------------------------------
const _vF = new THREE.Vector3();
const _vR = new THREE.Vector3();
const _vU = new THREE.Vector3();
const _vD = new THREE.Vector3();
const _vMid = new THREE.Vector3();
const _vScale = new THREE.Vector3();
const _mat4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _euler = new THREE.Euler();
const _color = new THREE.Color();
const _WUP = new THREE.Vector3(0, 1, 0);
const _WX = new THREE.Vector3(1, 0, 0);
const _vProj = new THREE.Vector3();   // scratch for enemy-projectile impacts / composite telegraphs

const rnd = (a, b) => a + Math.random() * (b - a);
const rr = () => Math.random() * 2 - 1;
const clamp01 = (x) => (x < 0 ? 0 : x > 1 ? 1 : x);

// -----------------------------------------------------------------------------
// Procedural canvas textures (no downloaded assets).
// -----------------------------------------------------------------------------
function makeRadialTexture(size, stops) {
  if (typeof document === 'undefined') {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  for (const [o, col] of stops) g.addColorStop(o, col);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export function makeGlowTexture() {
  return makeRadialTexture(64, [
    [0.0, 'rgba(255,255,255,1.0)'],
    [0.25, 'rgba(255,255,255,0.85)'],
    [0.55, 'rgba(255,255,255,0.30)'],
    [1.0, 'rgba(255,255,255,0.0)'],
  ]);
}

// Soft radial "blob" shadow texture (black core → transparent edge). Drawn once,
// shared by the entity blob-shadow InstancedMeshes (dinosaurs / aliens / robots)
// — ONE builder in the shared FX module instead of three identical copies.
// Procedural, no assets. (Exported like the other shared entity-visual helpers.)
export function makeBlobTexture() {
  if (typeof document === 'undefined') {
    const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 128]), 1, 1);
    t.needsUpdate = true;
    return t;
  }
  const s = 64;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0.0, 'rgba(0,0,0,0.42)');
  g.addColorStop(0.45, 'rgba(0,0,0,0.22)');
  g.addColorStop(0.78, 'rgba(0,0,0,0.06)');
  g.addColorStop(1.0, 'rgba(0,0,0,0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(c);
  tex.needsUpdate = true;
  return tex;
}

// Fluffy cloud puff (white RGB so instanceColor tints it; soft irregular alpha).
function makeSmokeTexture() {
  if (typeof document === 'undefined') {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 180]), 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, s, s);
  const blobs = 9;
  for (let i = 0; i < blobs; i++) {
    const ang = (i / blobs) * Math.PI * 2 + Math.random() * 0.6;
    const rad = (0.12 + Math.random() * 0.22) * s;
    const cx = s / 2 + Math.cos(ang) * s * 0.18 * Math.random();
    const cy = s / 2 + Math.sin(ang) * s * 0.18 * Math.random();
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
    g.addColorStop(0, 'rgba(255,255,255,0.42)');
    g.addColorStop(0.6, 'rgba(255,255,255,0.16)');
    g.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// Irregular splat blotch for ground decals (white RGB → tinted by instanceColor).
function makeSplatTexture() {
  if (typeof document === 'undefined') {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 200]), 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, s, s);
  // Central body.
  let g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s * 0.42);
  g.addColorStop(0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.7, 'rgba(255,255,255,0.6)');
  g.addColorStop(1, 'rgba(255,255,255,0.0)');
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(s / 2, s / 2, s * 0.42, 0, Math.PI * 2); ctx.fill();
  // Irregular lobes + droplets.
  for (let i = 0; i < 12; i++) {
    const ang = Math.random() * Math.PI * 2;
    const dist = (0.25 + Math.random() * 0.3) * s;
    const rad = (0.04 + Math.random() * 0.12) * s;
    const cx = s / 2 + Math.cos(ang) * dist;
    const cy = s / 2 + Math.sin(ang) * dist;
    g = ctx.createRadialGradient(cx, cy, 0, cx, cy, rad);
    g.addColorStop(0, 'rgba(255,255,255,0.85)');
    g.addColorStop(1, 'rgba(255,255,255,0.0)');
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, rad, 0, Math.PI * 2); ctx.fill();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// Bright, soft annulus (white on transparent) for additive shock / telegraph
// rings. The energy is concentrated in a narrow band so additive overdraw stays
// low — most of the quad is fully transparent.
function makeRingTexture() {
  if (typeof document === 'undefined') {
    const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const s = 128;
  const c = document.createElement('canvas');
  c.width = c.height = s;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, s, s);
  const cx = s / 2, cy = s / 2;
  const peakR = s * 0.40;          // ring sits at ~0.8 of the half-size
  const maxR = s * 0.5;
  const steps = 56;
  ctx.lineCap = 'round';
  for (let i = 1; i <= steps; i++) {
    const rr = (i / steps) * maxR;
    const d = Math.abs(rr - peakR) / maxR;
    let a = 1 - d * 5.0;            // narrow bright band
    if (a <= 0) continue;
    a = a * a;                      // sharpen the falloff
    // A hot near-white inner edge fading to the tint outward reads as energy.
    ctx.strokeStyle = `rgba(255,255,255,${(a * 0.95).toFixed(3)})`;
    ctx.lineWidth = maxR / steps + 1.5;
    ctx.beginPath();
    ctx.arc(cx, cy, rr, 0, Math.PI * 2);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

// Tangent-space detail normal map from value noise (for UV'd meshes, e.g. the
// weapon). Exported so the weapon can apply it directly.
export function makeDetailNormalTexture(size = 128, strength = 2.0) {
  if (typeof document === 'undefined') {
    const tex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    tex.needsUpdate = true;
    return tex;
  }
  const hash = (x, y) => {
    const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
    return n - Math.floor(n);
  };
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (t) => t * t * (3 - 2 * t);
  const noise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = smooth(xf), v = smooth(yf);
    const a = hash(xi, yi), b = hash(xi + 1, yi);
    const cc = hash(xi, yi + 1), d = hash(xi + 1, yi + 1);
    return lerp(lerp(a, b, u), lerp(cc, d, u), v);
  };
  const height = (x, y) => {
    const f = size / 16;
    // fBM (4 octaves) — broad shape down to fine grain.
    let h = noise(x / f, y / f) * 0.52
          + noise(x / (f / 2), y / (f / 2)) * 0.27
          + noise(x / (f / 4), y / (f / 4)) * 0.13
          + noise(x / (f / 8), y / (f / 8)) * 0.06;
    // Ridged octave layered on top → crisp creases / scratches / pores.
    const r = 1 - Math.abs(noise(x / (f / 2) + 3.1, y / (f / 2) + 1.7) * 2 - 1);
    return h * 0.86 + r * r * 0.14;
  };
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const hl = height((x - 1 + size) % size, y);
      const hr = height((x + 1) % size, y);
      const hd = height(x, (y - 1 + size) % size);
      const hu = height(x, (y + 1) % size);
      let nx = (hl - hr) * strength;
      let ny = (hd - hu) * strength;
      const nz = 1.0;
      const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz);
      nx *= inv; ny *= inv;
      const o = (y * size + x) * 4;
      img.data[o] = Math.floor((nx * 0.5 + 0.5) * 255);
      img.data[o + 1] = Math.floor((ny * 0.5 + 0.5) * 255);
      img.data[o + 2] = Math.floor((nz * inv * 0.5 + 0.5) * 255);
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.NoColorSpace;        // normal data is raw/linear
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  return tex;
}

// =============================================================================
// Compact, CACHED procedural surface texture set for a faction `mode`:
//   1 = scales (dino hide)  2 = chitin (alien carapace)  3 = panels (robot metal)
// Returns { map, roughnessMap, normalMap } — only the requested maps are built.
// Albedo is authored around a MID-GREY so it MODULATES (×2 ≈ neutral) the
// material / instanceColor tint instead of replacing it. roughnessMap encodes
// roughness in the GREEN channel (three.js convention); normalMap is tangent-
// space (NoColorSpace). SIZE is chosen by the CALLER (tier-scaled → A54 memory-
// safe; e.g. MEDIUM 64, HIGH 128, ULTRA 256). Cached by (mode,size,flags) so a
// faction pays the build cost ONCE. Default OFF everywhere — opt-in only, used
// either directly on UV'd meshes or via applyEntityShader's `tex` triplanar path
// (UV-less instanced entities). Zero per-frame cost. Headless-safe (1×1 fallback
// so `node --check` / workers never touch the canvas API).
// =============================================================================
const _surfTexCache = new Map();
export function makeSurfaceTextures(opts = {}) {
  const mode = (opts.mode | 0) || 1;
  const size = (opts.size | 0) || 128;
  const wantRough = opts.rough !== false;          // default true
  const wantNormal = !!opts.normal;                // default false
  const key = `surfTex_${mode}_${size}_${wantRough ? 1 : 0}_${wantNormal ? 1 : 0}`;
  const hit = _surfTexCache.get(key);
  if (hit) return hit;
  if (typeof document === 'undefined') {
    const mk = (r, g, b, cs) => { const t = new THREE.DataTexture(new Uint8Array([r, g, b, 255]), 1, 1); t.colorSpace = cs; t.needsUpdate = true; return t; };
    const out = {
      map: mk(128, 128, 128, THREE.SRGBColorSpace),
      roughnessMap: wantRough ? mk(0, 180, 0, THREE.NoColorSpace) : null,
      normalMap: wantNormal ? mk(128, 128, 255, THREE.NoColorSpace) : null,
    };
    _surfTexCache.set(key, out);
    return out;
  }
  // value-noise (same family as makeDetailNormalTexture) for grain.
  const hash = (x, y) => { const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return n - Math.floor(n); };
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (t) => t * t * (3 - 2 * t);
  const noise = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y);
    const xf = x - xi, yf = y - yi;
    const u = smooth(xf), v = smooth(yf);
    return lerp(lerp(hash(xi, yi), hash(xi + 1, yi), u), lerp(hash(xi, yi + 1), hash(xi + 1, yi + 1), u), v);
  };
  const fbm = (x, y, f) => noise(x / f, y / f) * 0.55 + noise(x / (f * 0.5), y / (f * 0.5)) * 0.28 + noise(x / (f * 0.25), y / (f * 0.25)) * 0.17;
  const cells = mode === 1 ? 7 : mode === 2 ? 5 : 4;     // scale rows / ridge bands / plate cells
  const cw = size / cells;
  const TAU = Math.PI * 2;
  // 0..1 height/pattern field per mode.
  const patt = (x, y) => {
    const n = fbm(x, y, size / 6);
    if (mode === 1) {
      const row = Math.floor(y / cw);
      const ox = (row & 1) * 0.5;                         // brick-offset scale rows
      const gx = x / cw - ox, gy = y / cw;
      const fx = gx - Math.floor(gx) - 0.5, fy = gy - Math.floor(gy) - 0.5;
      const d = Math.sqrt(fx * fx + fy * fy) / 0.5;
      return clamp01((1 - smooth(d < 1 ? d : 1)) * 0.8 + n * 0.3);
    } else if (mode === 2) {
      const band = 0.5 + 0.5 * Math.sin((y / size) * TAU * cells + n * 2.0);  // horizontal carapace ridges
      return clamp01(band * 0.7 + n * 0.35);
    }
    const gx = x / cw, gy = y / cw;                       // panel plates + brushed streaks
    const fx = Math.abs(gx - Math.floor(gx) - 0.5), fy = Math.abs(gy - Math.floor(gy) - 0.5);
    const seam = (fx > 0.42 || fy > 0.42) ? 1 : 0;
    const brushed = 0.5 + 0.5 * Math.sin(x * 0.6 + n * 4.0);
    return clamp01((1 - seam) * (0.6 + brushed * 0.25) + n * 0.15);
  };
  const mkCanvas = () => { const c = document.createElement('canvas'); c.width = c.height = size; return c; };
  const albC = mkCanvas(), aCtx = albC.getContext('2d'), aImg = aCtx.createImageData(size, size);
  let rghC = null, rCtx = null, rImg = null;
  if (wantRough) { rghC = mkCanvas(); rCtx = rghC.getContext('2d'); rImg = rCtx.createImageData(size, size); }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const h = patt(x, y);
      const o = (y * size + x) * 4;
      const shade = Math.floor(clamp01(0.5 + (h - 0.5) * 0.32) * 255);  // mid-grey biased (±~32%)
      aImg.data[o] = aImg.data[o + 1] = aImg.data[o + 2] = shade; aImg.data[o + 3] = 255;
      if (wantRough) {
        const r = mode === 3 ? clamp01(0.9 - h * 0.5) : clamp01(0.85 - h * 0.4);  // crevices rough, tops smooth
        rImg.data[o] = 0; rImg.data[o + 1] = Math.floor(r * 255); rImg.data[o + 2] = 0; rImg.data[o + 3] = 255;
      }
    }
  }
  aCtx.putImageData(aImg, 0, 0);
  const map = new THREE.CanvasTexture(albC);
  map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping; map.needsUpdate = true;
  let roughnessMap = null;
  if (wantRough) {
    rCtx.putImageData(rImg, 0, 0);
    roughnessMap = new THREE.CanvasTexture(rghC);
    roughnessMap.colorSpace = THREE.NoColorSpace; roughnessMap.wrapS = roughnessMap.wrapT = THREE.RepeatWrapping; roughnessMap.needsUpdate = true;
  }
  let normalMap = null;
  if (wantNormal) {
    const nC = mkCanvas(), nCtx = nC.getContext('2d'), nImg = nCtx.createImageData(size, size);
    const strength = 2.0;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const hl = patt((x - 1 + size) % size, y), hr = patt((x + 1) % size, y);
        const hd = patt(x, (y - 1 + size) % size), hu = patt(x, (y + 1) % size);
        let nx = (hl - hr) * strength, ny = (hd - hu) * strength; const nz = 1.0;
        const inv = 1 / Math.sqrt(nx * nx + ny * ny + nz * nz); nx *= inv; ny *= inv;
        const o = (y * size + x) * 4;
        nImg.data[o] = Math.floor((nx * 0.5 + 0.5) * 255);
        nImg.data[o + 1] = Math.floor((ny * 0.5 + 0.5) * 255);
        nImg.data[o + 2] = Math.floor((nz * inv * 0.5 + 0.5) * 255);
        nImg.data[o + 3] = 255;
      }
    }
    nCtx.putImageData(nImg, 0, 0);
    normalMap = new THREE.CanvasTexture(nC);
    normalMap.colorSpace = THREE.NoColorSpace; normalMap.wrapS = normalMap.wrapT = THREE.RepeatWrapping; normalMap.needsUpdate = true;
  }
  const out = { map, roughnessMap, normalMap };
  _surfTexCache.set(key, out);
  return out;
}

// Procedural micro-relief for UV-LESS instanced entity geometry: perturbs the
// shaded normal by cheap world-space trig (3 sins + normalize). Subtle, so PBR
// reads richer under IBL/shadows without needing UVs or tangents.
export function applyDetailNormal(material, freq = 1.7, amp = 0.10) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDetailWPos;')
      .replace('#include <project_vertex>', [
        '#include <project_vertex>',
        '#ifdef USE_INSTANCING',
        '  vDetailWPos = ( modelMatrix * instanceMatrix * vec4( transformed, 1.0 ) ).xyz;',
        '#else',
        '  vDetailWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
        '#endif',
      ].join('\n'));
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vDetailWPos;')
      .replace('#include <normal_fragment_maps>', [
        '#include <normal_fragment_maps>',
        '{',
        `  vec3 dp = vDetailWPos * ${freq.toFixed(3)};`,
        '  vec3 dn = vec3( sin(dp.y + dp.z), sin(dp.x + dp.z), sin(dp.x + dp.y) );',
        `  normal = normalize( normal + dn * ${amp.toFixed(3)} );`,
        '}',
      ].join('\n'));
  };
  material.customProgramCacheKey = () => `detailN_${freq}_${amp}`;
  material.needsUpdate = true;
  return material;
}

// =============================================================================
// Line-of-sight helper (A54-cheap). Raymarches the attacker→player segment in
// the XZ plane, sampling the world `obstacleSampler` — which returns an
// obstacle's TOP world-Y at an XZ point, or `null` when that point is clear (the
// SAME contract the FPS controller uses for collision). At each sample the
// interpolated ray height is compared against the obstacle top: an obstacle whose
// top rises above the ray (plus a small margin, so low ground / curbs never
// false-block) blocks the shot.
//
// Returns TRUE when the path is clear (fire allowed). Robust by design: a null /
// absent sampler returns TRUE (fall back to firing — never crash a map that has
// no registered obstacles). Zero allocation (pure scalar math) and the step
// count is capped, so it is cheap enough to run at fire-decision time for every
// ranged attacker. Callers MUST gate it behind their (now ~10× rarer) fire
// cadence, NOT call it per-frame for every enemy.
//   ax,ay,az  attacker muzzle (world)      bx,by,bz  player torso (world)
//   step      metres between samples (def 3.5)  maxSteps  hard cap (def 16)
//   margin    obstacle must exceed ray by this to block (def 0.4)
// =============================================================================
export function losClear(sampler, ax, ay, az, bx, by, bz, step, maxSteps, margin) {
  if (typeof sampler !== 'function') return true;        // no obstacle data → don't block
  const dx = bx - ax, dz = bz - az;
  const horiz = Math.sqrt(dx * dx + dz * dz);
  if (horiz < 1e-3) return true;                         // effectively on top of the player
  const st = step > 0 ? step : 3.5;                      // ~3–4 m between samples
  let n = Math.floor(horiz / st);
  if (n < 1) return true;                                // too close to occlude
  const cap = maxSteps > 0 ? maxSteps : 16;
  if (n > cap) n = cap;                                  // bound the work (perf)
  const dy = by - ay;
  const mg = margin != null ? margin : 0.4;
  const invDen = 1 / (n + 1);
  for (let k = 1; k <= n; k++) {
    const t = k * invDen;                                // interior points only (skip endpoints)
    const top = sampler(ax + dx * t, az + dz * t);
    if (top != null && top > ay + dy * t + mg) return false;   // obstacle pokes above the ray → blocked
  }
  return true;
}

// Combined entity body shader: per-instance damage FLASH (reads an `aFlash`
// instanced attribute, adds emissive so a hit instance glows white/red and
// decays) PLUS the optional procedural detail-normal. One onBeforeCompile so a
// material can have both. Meshes that lack the `aFlash` attribute simply read 0.
export function applyEntityShader(material, opts = {}) {
  const detail = !!opts.detail;
  const freq = (opts.detailFreq != null ? opts.detailFreq : 1.7).toFixed(3);
  const amp = (opts.detailAmp != null ? opts.detailAmp : 0.10).toFixed(3);
  const fc = opts.flashColor || { r: 1.1, g: 0.45, b: 0.4 };
  const fr = (+fc.r).toFixed(3), fg = (+fc.g).toFixed(3), fb = (+fc.b).toFixed(3);
  // Optional readability rim: warm fresnel emissive, faded out by distance so
  // it only shows on near/mid creatures (cheap; no per-instance attribute).
  const rim = opts.rim || null;
  const rs = rim ? (+(rim.strength != null ? rim.strength : 0.2)).toFixed(3) : '0.0';
  const rr = rim ? (+(rim.r != null ? rim.r : 1.0)).toFixed(3) : '0.0';
  const rg = rim ? (+(rim.g != null ? rim.g : 0.6)).toFixed(3) : '0.0';
  const rb = rim ? (+(rim.b != null ? rim.b : 0.35)).toFixed(3) : '0.0';
  const rpow = rim ? (+(rim.power != null ? rim.power : 2.5)).toFixed(3) : '2.5';
  const rnear = rim ? (+(rim.near != null ? rim.near : 60)).toFixed(1) : '60.0';
  const rfar = rim ? (+(rim.far != null ? rim.far : 150)).toFixed(1) : '150.0';
  // Optional thin-film IRIDESCENCE: a view-angle-dependent multi-hue sheen added
  // to emissive at grazing angles (oil-slick metal / bio-chitin). Distance-faded
  // like the rim so it only enriches near/mid units. Callers pass this ONLY on
  // HIGH/ULTRA (detailHi), so the MEDIUM/LOW shader is byte-for-byte unchanged.
  const irid = opts.irid || null;
  const irS    = irid ? (+(irid.strength != null ? irid.strength : 0.16)).toFixed(3) : '0.0';
  const irPow  = irid ? (+(irid.power != null ? irid.power : 2.2)).toFixed(3) : '2.0';
  const irBand = irid ? (+(irid.bands != null ? irid.bands : 4.0)).toFixed(3) : '4.0';
  const irPh   = irid ? (+(irid.phase != null ? irid.phase : 0.0)).toFixed(3) : '0.0';
  const irR    = irid ? (+(irid.r != null ? irid.r : 1.0)).toFixed(3) : '1.0';
  const irG    = irid ? (+(irid.g != null ? irid.g : 1.0)).toFixed(3) : '1.0';
  const irB    = irid ? (+(irid.b != null ? irid.b : 1.0)).toFixed(3) : '1.0';
  const irNear = irid ? (+(irid.near != null ? irid.near : 55)).toFixed(1) : '55.0';
  const irFar  = irid ? (+(irid.far != null ? irid.far : 150)).toFixed(1) : '150.0';
  // Optional micro roughness variation. It reuses the SAME detail-noise computed
  // for the normal, so it only exists when `detail` is on (MEDIUM+) and costs ~1
  // extra mad per fragment — richer specular breakup essentially for free.
  const roughVar = detail ? (opts.roughVar != null ? +opts.roughVar : 0.12) : 0;
  const rv = roughVar.toFixed(3);
  // HIGH/ULTRA: a second, finer detail octave + extra micro-roughness for a
  // richer near-LOD read. MEDIUM keeps the lean single-surface-octave shader.
  const detailHi = detail && !!opts.detailHi;
  // ULTRA: the heaviest near-LOD work — a 3rd micro octave (fine pores / grain),
  // grazing-angle deepened cavity and metal rivets. Resolved from the LIVE tier
  // at the moment of the call (exactly how the faction lanes capture `detailHi`),
  // or forced via the optional `opts.detailUltra`. Fully backward-compatible:
  // lanes that pass neither still behave correctly and the cache key folds it in.
  const _tier = (qualityManager && qualityManager.params && qualityManager.params.tier) || 'medium';
  const ultra = detailHi && (opts.detailUltra != null ? !!opts.detailUltra : (_tier === 'ultra'));
  const freq2 = (+freq * 3.1).toFixed(3);
  const amp2 = (+amp * 0.5).toFixed(3);
  const rv2 = (+rv * 0.6).toFixed(3);
  const freq3 = (+freq * 6.3).toFixed(3);   // ULTRA-only fine octave (pores / grain)
  const amp3 = (+amp * 0.28).toFixed(3);
  const rv3 = (+rv * 0.4).toFixed(3);
  // Optional FACTION SURFACE CHARACTER layered onto the detail-normal:
  //   1 = scales (leathery dino hide)  2 = chitin (alien carapace ridges)
  //   3 = panels (brushed/plated robot metal with seams + rivets)
  // Reshaped 3-sin field(s) per faction (a few ALU each) riding INSIDE the
  // `detail` block (MEDIUM+, never LOW). Finer surface octaves are added on
  // detailHi (HIGH) and again on ultra (ULTRA). When `surface` is unset the
  // surface GLSL is omitted so non-faction materials are unaffected.
  const surfId = opts.surface | 0;
  const surfOn = detail && surfId > 0;
  const organic = surfId === 1 || surfId === 2;
  const sFreq  = (+freq * (surfId === 1 ? 0.55 : surfId === 2 ? 1.35 : 0.85)).toFixed(3);
  const sAmp   = (+amp * 0.95).toFixed(3);
  const sRV    = (surfId === 3 ? 0.08 : 0.06).toFixed(3);
  const sFreq2 = (+sFreq * 2.7).toFixed(3);
  const sAmp2  = (+sAmp * 0.5).toFixed(3);
  const sFreq3 = (+sFreq * 5.3).toFixed(3);   // ULTRA finer surface octave
  const sAmp3  = (+sAmp * 0.32).toFixed(3);
  const sReshape  = surfId === 1 ? 'sfn = abs(sfn) * 1.6 - 0.8;'
                  : surfId === 2 ? 'sfn = vec3(sfn.x * 1.7, sfn.y * 0.35, sfn.z * 1.7);'
                  : 'sfn = sfn * sfn * sfn * 2.0;';
  const sReshape2 = surfId === 1 ? 'sfn2 = abs(sfn2) * 1.4 - 0.7;'
                  : surfId === 2 ? 'sfn2 = vec3(sfn2.x * 1.7, sfn2.y * 0.35, sfn2.z * 1.7);'
                  : 'sfn2 = sfn2 * sfn2 * sfn2 * 2.0;';
  const sReshape3 = surfId === 1 ? 'sfn3 = abs(sfn3) * 1.3 - 0.65;'
                  : surfId === 2 ? 'sfn3 = vec3(sfn3.x * 1.7, sfn3.y * 0.4, sfn3.z * 1.7);'
                  : 'sfn3 = sfn3 * sfn3 * sfn3 * 2.0;';
  // CAVITY (fake depth): darken micro-valleys and slightly pop peaks from a
  // pseudo-height — pores, scale grooves, panel seams. The single biggest realism
  // win for a few ALU. Organic surfaces use the noise height; metal uses the seam
  // grid. A LIGHT pass on MEDIUM; deepened (+ grazing self-shadow) on HIGH/ULTRA.
  const cavBase = opts.cavity != null ? +opts.cavity : (surfOn ? 0.2 : detail ? 0.1 : 0);
  const cavOn = detail && cavBase > 0;
  const cavAmt = (cavBase * (ultra ? 1.15 : detailHi ? 1.0 : 0.55)).toFixed(3);
  const cavPeak = (cavBase * 0.4).toFixed(3);
  // Surface-aware PBR shaping (HIGH/ULTRA, needs a `surface` mode): organics get
  // soft grooves + glossy tops; metal gets seam grime (rougher + de-metalled),
  // brushed micro-roughness, crisper faces and (ULTRA) rivets that catch light.
  const pbrOn = detailHi && surfOn && (opts.pbr !== false);
  const seamScaleN = (opts.seam != null ? +opts.seam : (+freq * 1.45));
  const seamScale = seamScaleN.toFixed(3);
  const brushF = (seamScaleN * 7).toFixed(3);
  // Subsurface warmth. Accepts the scalar `sss` (+ `sssColor`) OR a richer
  // `subsurface` object { strength, r, g, b, near, far } (a faction lane already
  // passes the latter as a forward-looking opt). Either form maps onto the same
  // broad fresnel; near/far are now configurable (defaults preserve the prior
  // 50→140 fade), all fully backward-compatible.
  const _ssObj = (opts.subsurface && typeof opts.subsurface === 'object') ? opts.subsurface : null;
  const sssAmt = opts.sss != null ? +opts.sss
               : (_ssObj && _ssObj.strength != null) ? +_ssObj.strength
               : (detailHi && organic ? 0.07 : 0);
  const sssOn = detailHi && sssAmt > 0;
  const ssA = sssAmt.toFixed(3);
  const _ssc = opts.sssColor || _ssObj || (surfId === 2 ? { r: 0.70, g: 0.95, b: 1.00 } : { r: 1.00, g: 0.60, b: 0.42 });
  const ssR = (+(_ssc.r != null ? _ssc.r : 1.0)).toFixed(3);
  const ssG = (+(_ssc.g != null ? _ssc.g : 0.6)).toFixed(3);
  const ssB = (+(_ssc.b != null ? _ssc.b : 0.42)).toFixed(3);
  const ssNear = (+((_ssObj && _ssObj.near != null) ? _ssObj.near : (opts.sssNear != null ? opts.sssNear : 50))).toFixed(1);
  const _ssFar = +((_ssObj && _ssObj.far != null) ? _ssObj.far : (opts.sssFar != null ? opts.sssFar : 140));
  const ssSpan = (Math.max(_ssFar - +ssNear, 1)).toFixed(1);
  // CLEARCOAT-ish SHEEN (opt-in, HIGH/ULTRA): a tight glossy coat for chitin /
  // metal (or anything). HIGH folds a cheap ambient fresnel sheen into emissive;
  // ULTRA ALSO adds a true directional specular lobe (the heavy part) keyed to the
  // main light. Optional `aniso` streaks it (brushed metal / chitin ridges).
  // Default OFF → existing calls unaffected.
  const sheen = opts.sheen || null;
  const shOn = detailHi && !!sheen;
  const shUltra = shOn && ultra;
  const shStr  = sheen ? (+(sheen.strength != null ? sheen.strength : 0.5)).toFixed(3) : '0.0';
  const shPow  = sheen ? (+(sheen.power != null ? sheen.power : 5.0)).toFixed(3) : '5.0';
  const shR = sheen ? (+(sheen.r != null ? sheen.r : 1.0)).toFixed(3) : '1.0';
  const shG = sheen ? (+(sheen.g != null ? sheen.g : 1.0)).toFixed(3) : '1.0';
  const shB = sheen ? (+(sheen.b != null ? sheen.b : 1.0)).toFixed(3) : '1.0';
  const shAniso = sheen ? clamp01(sheen.aniso != null ? +sheen.aniso : 0) : 0;
  const shAn = shAniso.toFixed(3);
  const shAnisoF = (+freq * 9.0).toFixed(3);
  const shNear = sheen ? (+(sheen.near != null ? sheen.near : 55)).toFixed(1) : '55.0';
  const shFar  = sheen ? (+(sheen.far != null ? sheen.far : 150)).toFixed(1) : '150.0';
  // DIRT / WEAR (opt-in): grime settles in crevices (darker + rougher); for metal
  // the exposed peaks/edges polish up (smoother + a touch brighter). Reuses the
  // SAME pseudo-height (_h) / seam (_sm) the cavity already computes, so it is only
  // a few ALU. Light on MEDIUM, a little deeper on HIGH/ULTRA. Default OFF.
  const wear = opts.wear || null;
  const wearOn = detail && !!wear;
  const _wearAmt = wear ? (+(wear.amount != null ? wear.amount : 0.25)) : 0;
  const wA = (_wearAmt * (detailHi ? 1.0 : 0.6)).toFixed(3);
  const _wc = (wear && wear.color) || { r: 0.45, g: 0.38, b: 0.30 };
  const wcR = (+(_wc.r != null ? _wc.r : 0.45)).toFixed(3);
  const wcG = (+(_wc.g != null ? _wc.g : 0.38)).toFixed(3);
  const wcB = (+(_wc.b != null ? _wc.b : 0.30)).toFixed(3);
  const wRough = wear ? (+(wear.rough != null ? wear.rough : 0.22)).toFixed(3) : '0.0';
  // PROCEDURAL TRIPLANAR TEXTURES (opt-in, ULTRA-only): sample compact cached
  // scale/chitin/metal maps by world-space triplanar projection (instanced entity
  // geometry has no UVs). Albedo always; roughness when `tex.rough` (default on).
  // 3–6 taps → ULTRA-gated; below ULTRA the request is ignored so HIGH/MEDIUM stay
  // byte-for-byte unchanged. Default OFF.
  const texReq = !!opts.tex;
  const texOn = texReq && ultra && surfId > 0;
  const _texO = (texReq && typeof opts.tex === 'object') ? opts.tex : {};
  const texRough = texOn && _texO.rough !== false;
  const texScale = (_texO.scale != null ? +_texO.scale : 0.6).toFixed(4);
  const texSharp = (_texO.sharp != null ? +_texO.sharp : 4.0).toFixed(2);
  const texSize = (_texO.size | 0) || 256;
  const brushF2 = (seamScaleN * 11).toFixed(3);
  const _texPack = texOn ? makeSurfaceTextures({ mode: surfId, size: texSize, rough: texRough }) : null;
  // Which pseudo-height inputs the detail block must compute (metal uses a seam
  // grid; everything else uses the surface/base noise height). Wear needs them too.
  const needSeam = (cavOn || pbrOn || wearOn) && surfId === 3;
  const needH = (cavOn || pbrOn || wearOn) && surfId !== 3;
  material.onBeforeCompile = (shader) => {
    if (texOn) {
      shader.uniforms.uSurfAlb = { value: _texPack.map };
      if (texRough) shader.uniforms.uSurfRgh = { value: _texPack.roughnessMap };
    }
    let v = shader.vertexShader
      .replace('#include <common>', '#include <common>\nattribute float aFlash;\nvarying float vFlash;'
        + (detail ? '\nvarying vec3 vDetailWPos;' : '')
        + (texOn ? '\nvarying vec3 vTriN;' : ''))
      .replace('#include <project_vertex>', [
        '#include <project_vertex>',
        '\tvFlash = aFlash;',
      ].concat(detail ? [
        '#ifdef USE_INSTANCING',
        '\tvDetailWPos = ( modelMatrix * instanceMatrix * vec4( transformed, 1.0 ) ).xyz;',
        '#else',
        '\tvDetailWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;',
        '#endif',
      ] : []).concat(texOn ? [
        '#ifdef USE_INSTANCING',
        '\tvTriN = normalize( mat3( modelMatrix * instanceMatrix ) * objectNormal );',
        '#else',
        '\tvTriN = normalize( mat3( modelMatrix ) * objectNormal );',
        '#endif',
      ] : []).join('\n'));
    shader.vertexShader = v;

    let f = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vFlash;'
        + (detail ? '\nvarying vec3 vDetailWPos;' : '')
        + (texOn ? '\nvarying vec3 vTriN;\nuniform sampler2D uSurfAlb;' + (texRough ? '\nuniform sampler2D uSurfRgh;' : '') : ''));
    // --- PROCEDURAL TRIPLANAR TEXTURES (ULTRA opt-in): one set of world-space
    // blend weights + UVs reused for albedo (and roughness). Modulates the base /
    // instance tint (albedo is mid-grey biased, ×2 ≈ neutral) so colours hold. ---
    if (texOn) {
      const T = ['#include <roughnessmap_fragment>', '\t{'];
      T.push('\t\tvec3 _tw = abs( normalize( vTriN ) );');
      T.push(`\t\t_tw = pow( _tw, vec3( ${texSharp} ) );`);
      T.push('\t\t_tw /= ( _tw.x + _tw.y + _tw.z + 1e-4 );');
      T.push(`\t\tvec2 _tux = vDetailWPos.zy * ${texScale};`);
      T.push(`\t\tvec2 _tuy = vDetailWPos.xz * ${texScale};`);
      T.push(`\t\tvec2 _tuz = vDetailWPos.xy * ${texScale};`);
      T.push('\t\tvec3 _talb = texture2D( uSurfAlb, _tux ).rgb * _tw.x + texture2D( uSurfAlb, _tuy ).rgb * _tw.y + texture2D( uSurfAlb, _tuz ).rgb * _tw.z;');
      T.push('\t\tdiffuseColor.rgb *= _talb * 2.0;');
      if (texRough) {
        T.push('\t\tfloat _trgh = texture2D( uSurfRgh, _tux ).g * _tw.x + texture2D( uSurfRgh, _tuy ).g * _tw.y + texture2D( uSurfRgh, _tuz ).g * _tw.z;');
        T.push('\t\troughnessFactor *= ( 0.65 + 0.7 * _trgh );');
      }
      T.push('\t}');
      f = f.replace('#include <roughnessmap_fragment>', T.join('\n'));
    }
    if (detail) {
      const D = ['#include <normal_fragment_maps>', '{'];
      // --- base micro-relief octave (MEDIUM+) ---
      D.push(`  vec3 dp = vDetailWPos * ${freq};`);
      D.push('  vec3 dn = vec3( sin(dp.y + dp.z), sin(dp.x + dp.z), sin(dp.x + dp.y) );');
      D.push(`  normal = normalize( normal + dn * ${amp} );`);
      D.push(`  roughnessFactor = clamp( roughnessFactor + dn.x * ${rv}, 0.05, 1.0 );`);
      if (needH && !surfOn) D.push('  float _h = 0.5 + ( dn.x + dn.y + dn.z ) * 0.16667;');
      // --- faction surface octave (MEDIUM+) ---
      if (surfOn) {
        D.push(`  vec3 sfp = vDetailWPos * ${sFreq};`);
        D.push('  vec3 sfn = vec3( sin(sfp.y - sfp.z), sin(sfp.z - sfp.x), sin(sfp.x - sfp.y) );');
        if (needH) D.push('  float _h = 0.5 + ( sfn.x + sfn.y + sfn.z ) * 0.16667;');
        D.push(`  ${sReshape}`);
        D.push(`  normal = normalize( normal + sfn * ${sAmp} );`);
        D.push(`  roughnessFactor = clamp( roughnessFactor + sfn.x * ${sRV}, 0.05, 1.0 );`);
      }
      // --- finer octaves: HIGH (octave 2), then ULTRA (octave 3) ---
      if (detailHi) {
        D.push(`  vec3 dp2 = vDetailWPos * ${freq2};`);
        D.push('  vec3 dn2 = vec3( sin(dp2.y + dp2.z), sin(dp2.x + dp2.z), sin(dp2.x + dp2.y) );');
        D.push(`  normal = normalize( normal + dn2 * ${amp2} );`);
        D.push(`  roughnessFactor = clamp( roughnessFactor + dn2.y * ${rv2}, 0.05, 1.0 );`);
      }
      if (surfOn && detailHi) {
        D.push(`  vec3 sfp2 = vDetailWPos * ${sFreq2};`);
        D.push('  vec3 sfn2 = vec3( sin(sfp2.y - sfp2.z), sin(sfp2.z - sfp2.x), sin(sfp2.x - sfp2.y) );');
        D.push(`  ${sReshape2}`);
        D.push(`  normal = normalize( normal + sfn2 * ${sAmp2} );`);
      }
      if (ultra) {
        D.push(`  vec3 dp3 = vDetailWPos * ${freq3};`);
        D.push('  vec3 dn3 = vec3( sin(dp3.y + dp3.z), sin(dp3.x + dp3.z), sin(dp3.x + dp3.y) );');
        D.push(`  normal = normalize( normal + dn3 * ${amp3} );`);
        D.push(`  roughnessFactor = clamp( roughnessFactor + dn3.z * ${rv3}, 0.05, 1.0 );`);
      }
      if (surfOn && ultra) {
        D.push(`  vec3 sfp3 = vDetailWPos * ${sFreq3};`);
        D.push('  vec3 sfn3 = vec3( sin(sfp3.y - sfp3.z), sin(sfp3.z - sfp3.x), sin(sfp3.x - sfp3.y) );');
        D.push(`  ${sReshape3}`);
        D.push(`  normal = normalize( normal + sfn3 * ${sAmp3} );`);
      }
      // --- panel seam grid (metal): ONE fract grid reused by cavity + PBR ---
      if (needSeam) {
        D.push(`  vec3 _sg = abs( fract( vDetailWPos * ${seamScale} + 0.5 ) - 0.5 );`);
        D.push('  float _sm = smoothstep( 0.40, 0.5, max( _sg.x, max( _sg.y, _sg.z ) ) );');
      }
      // --- CAVITY / fake-depth darkening ---
      if (cavOn && surfId === 3) {
        D.push(`  diffuseColor.rgb *= 1.0 - ${cavAmt} * _sm;`);
      } else if (cavOn) {
        D.push(`  float _occ = mix( 1.0 - ${cavAmt}, 1.0, smoothstep( 0.0, 0.5, _h ) );`);
        if (detailHi) {
          D.push('  float _gz = 1.0 - clamp( dot( normal, normalize( vViewPosition ) ), 0.0, 1.0 );');
          D.push(`  _occ *= 1.0 - ${cavAmt} * 0.5 * _gz * ( 1.0 - smoothstep( 0.0, 0.5, _h ) );`);
        }
        D.push(`  _occ *= 1.0 + ${cavPeak} * smoothstep( 0.6, 1.0, _h );`);
        D.push('  diffuseColor.rgb *= _occ;');
      }
      // --- surface-aware PBR shaping (HIGH/ULTRA) ---
      if (pbrOn && surfId === 1) {
        // scales: grooves rougher + grimy, oily scale-tops glossier; ULTRA lets the
        // domed tops catch a touch more bounce so the pebbling reads sculpted.
        D.push('  float _ht = smoothstep( 0.6, 1.0, _h );');
        D.push('  float _hv = 1.0 - smoothstep( 0.0, 0.5, _h );');
        D.push('  roughnessFactor = clamp( roughnessFactor + _hv * 0.20 - _ht * 0.12, 0.05, 1.0 );');
        D.push('  diffuseColor.rgb *= 1.0 - _hv * 0.08;');
        if (ultra) D.push('  diffuseColor.rgb *= 1.0 + _ht * 0.05;');
      } else if (pbrOn && surfId === 2) {
        // chitin: hard glossy ridge-tops, matte resin gaps; ULTRA gives the very
        // tops a faint specular-metallic lacquer (like polished carapace).
        D.push('  float _ct = smoothstep( 0.55, 1.0, _h );');
        D.push('  float _cv = 1.0 - smoothstep( 0.0, 0.5, _h );');
        D.push('  roughnessFactor = clamp( roughnessFactor - _ct * 0.20 + _cv * 0.12, 0.05, 1.0 );');
        D.push('  diffuseColor.rgb *= 1.0 - _cv * 0.06;');
        if (ultra) D.push('  metalnessFactor = clamp( metalnessFactor + _ct * 0.06, 0.0, 1.0 );');
      } else if (pbrOn && surfId === 3) {
        // metal: seam grime (rougher, de-metalled, darker), brushed micro-grain,
        // crisper faces; ULTRA adds a finer cross-brush + light-catching rivets.
        D.push('  roughnessFactor = clamp( roughnessFactor + _sm * 0.42 - ( 1.0 - _sm ) * 0.06, 0.05, 1.0 );');
        D.push('  metalnessFactor = clamp( metalnessFactor - _sm * 0.55, 0.0, 1.0 );');
        D.push(`  roughnessFactor = clamp( roughnessFactor + sin( vDetailWPos.y * ${brushF} ) * 0.04, 0.05, 1.0 );`);
        D.push('  diffuseColor.rgb *= 1.0 - _sm * 0.18;');
        if (ultra) {
          D.push(`  roughnessFactor = clamp( roughnessFactor + sin( vDetailWPos.x * ${brushF2} ) * 0.025, 0.05, 1.0 );`);
          // rivets near cell centres catch the sun / IBL.
          D.push(`  float _rvt = 1.0 - smoothstep( 0.0, 0.13, length( fract( vDetailWPos * ${seamScale} ) - 0.5 ) );`);
          D.push('  roughnessFactor = clamp( roughnessFactor - 0.18 * _rvt, 0.05, 1.0 );');
          D.push('  diffuseColor.rgb *= 1.0 + 0.15 * _rvt;');
        }
      }
      // --- DIRT / WEAR (opt-in): crevice grime everywhere; metal also polishes
      // its exposed faces. Reuses _sm (metal) / _h (organic) — a few ALU. ---
      if (wearOn && surfId === 3) {
        D.push(`  diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3(${wcR}, ${wcG}, ${wcB}), _sm * ${wA} );`);
        D.push(`  roughnessFactor = clamp( roughnessFactor + _sm * ${wRough}, 0.05, 1.0 );`);
        if (detailHi) {
          D.push(`  roughnessFactor = clamp( roughnessFactor - ( 1.0 - _sm ) * ${wA} * 0.4, 0.05, 1.0 );`);
          D.push(`  diffuseColor.rgb *= 1.0 + ( 1.0 - _sm ) * ${wA} * 0.12;`);
        }
      } else if (wearOn) {
        D.push(`  float _wv = 1.0 - smoothstep( 0.0, 0.55, _h );`);
        D.push(`  diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3(${wcR}, ${wcG}, ${wcB}), _wv * ${wA} );`);
        D.push(`  roughnessFactor = clamp( roughnessFactor + _wv * ${wRough}, 0.05, 1.0 );`);
      }
      D.push('}');
      f = f.replace('#include <normal_fragment_maps>', D.join('\n'));
    }
    // Punchier hit-flash: the tinted emissive PLUS a hot-white core that scales
    // with the SQUARE of the flash, so big hits read as a bright white pop while
    // ordinary shots stay tinted. Brief by design (driven by the aFlash decay).
    const flashLine = [
      '#include <emissivemap_fragment>',
      '\tfloat _fl = vFlash;',
      `\ttotalEmissiveRadiance += vec3(${fr}, ${fg}, ${fb}) * _fl + vec3(1.0, 0.95, 0.88) * ( _fl * _fl * 0.35 );`,
    ].join('\n');
    const rimLine = rim ? [
      '',
      '\t{',
      '\t\tvec3 _rvd = normalize( vViewPosition );',
      `\t\tfloat _rf = pow( 1.0 - clamp( dot( normal, _rvd ), 0.0, 1.0 ), ${rpow} );`,
      '\t\tfloat _rd = length( vViewPosition );',
      `\t\tfloat _rfade = 1.0 - clamp( ( _rd - ${rnear} ) / ( ${rfar} - ${rnear} ), 0.0, 1.0 );`,
      `\t\ttotalEmissiveRadiance += vec3(${rr}, ${rg}, ${rb}) * ( _rf * ${rs} * _rfade );`,
      '\t}',
    ].join('\n') : '';
    // Thin-film iridescence: hue cycles with the fresnel term so the sheen drifts
    // across the spectrum as the unit turns — concentrated at the silhouette.
    const iridLine = irid ? [
      '',
      '\t{',
      '\t\tvec3 _ivd = normalize( vViewPosition );',
      `\t\tfloat _ifr = pow( 1.0 - clamp( dot( normal, _ivd ), 0.0, 1.0 ), ${irPow} );`,
      '\t\tfloat _idd = length( vViewPosition );',
      `\t\tfloat _ifade = 1.0 - clamp( ( _idd - ${irNear} ) / ( ${irFar} - ${irNear} ), 0.0, 1.0 );`,
      `\t\tvec3 _icol = 0.5 + 0.5 * cos( 6.28318 * ( _ifr * ${irBand} + vec3(0.0, 0.3333, 0.6667) ) + ${irPh} );`,
      `\t\ttotalEmissiveRadiance += _icol * vec3(${irR}, ${irG}, ${irB}) * ( _ifr * ${irS} * _ifade );`,
      '\t}',
    ].join('\n') : '';
    // Subsurface-ish warmth (organics, HIGH/ULTRA): a broad fresnel tinted by the
    // surface albedo, distance-faded — soft, translucent flesh/hide at the rim.
    const sssLine = sssOn ? [
      '',
      '\t{',
      '\t\tvec3 _svd = normalize( vViewPosition );',
      `\t\tfloat _sb = pow( 1.0 - clamp( dot( normal, _svd ), 0.0, 1.0 ), 1.6 );`,
      '\t\tfloat _sd = length( vViewPosition );',
      `\t\tfloat _sfade = 1.0 - clamp( ( _sd - ${ssNear} ) / ${ssSpan}, 0.0, 1.0 );`,
      `\t\ttotalEmissiveRadiance += diffuseColor.rgb * vec3(${ssR}, ${ssG}, ${ssB}) * ( _sb * ${ssA} * _sfade );`,
      '\t}',
    ].join('\n') : '';
    // Clearcoat-ish AMBIENT sheen (HIGH/ULTRA): a tight fresnel coat folded into
    // emissive — cheap, view-dependent, optionally anisotropic (brushed streak).
    const sheenEmis = shOn ? [
      '',
      '\t{',
      '\t\tvec3 _hvd = normalize( vViewPosition );',
      `\t\tfloat _hf = pow( 1.0 - clamp( dot( normal, _hvd ), 0.0, 1.0 ), ${shPow} );`,
    ].concat(shAniso > 0 ? [
      `\t\t_hf *= mix( 1.0, 0.4 + 0.6 * abs( sin( vDetailWPos.y * ${shAnisoF} ) ), ${shAn} );`,
    ] : []).concat([
      '\t\tfloat _hd = length( vViewPosition );',
      `\t\tfloat _hfade = 1.0 - clamp( ( _hd - ${shNear} ) / ( ${shFar} - ${shNear} ), 0.0, 1.0 );`,
      `\t\ttotalEmissiveRadiance += vec3(${shR}, ${shG}, ${shB}) * ( _hf * ${shStr} * 0.5 * _hfade );`,
      '\t}',
    ]).join('\n') : '';
    f = f.replace('#include <emissivemap_fragment>', flashLine + rimLine + iridLine + sssLine + sheenEmis);
    // ULTRA clearcoat: a real directional specular lobe keyed to the main light
    // (the heavy half of `sheen`), injected once the lighting has accumulated.
    // Guarded by NUM_DIR_LIGHTS so a lightless scene compiles it out.
    if (shUltra) {
      const sheenLobe = [
        '#include <lights_fragment_end>',
        '#if ( NUM_DIR_LIGHTS > 0 )',
        '\t{',
        '\t\tvec3 _shLd = directionalLights[ 0 ].direction;',
        '\t\tvec3 _shH = normalize( _shLd + geometryViewDir );',
        '\t\tfloat _shNdH = max( dot( geometryNormal, _shH ), 0.0 );',
        `\t\tfloat _shPw = ${shPow} * 6.0;`,
      ].concat(shAniso > 0 ? [
        `\t\t_shPw *= mix( 1.0, 0.35 + 0.65 * abs( sin( vDetailWPos.y * ${shAnisoF} ) ), ${shAn} );`,
      ] : []).concat([
        '\t\tfloat _shSpec = pow( _shNdH, _shPw );',
        '\t\tfloat _shFr = 0.04 + 0.96 * pow( 1.0 - max( dot( geometryNormal, geometryViewDir ), 0.0 ), 5.0 );',
        '\t\tfloat _shDist = length( vViewPosition );',
        `\t\tfloat _shFade = 1.0 - clamp( ( _shDist - ${shNear} ) / ( ${shFar} - ${shNear} ), 0.0, 1.0 );`,
        `\t\treflectedLight.directSpecular += directionalLights[ 0 ].color * ( _shSpec * _shFr * ${shStr} * _shFade );`,
        '\t}',
        '#endif',
      ]).join('\n');
      f = f.replace('#include <lights_fragment_end>', sheenLobe);
    }
    shader.fragmentShader = f;
  };
  material.customProgramCacheKey = () => `entSh4_${detail ? 1 : 0}${detailHi ? 'h' : ''}${ultra ? 'u' : ''}_${freq}_${amp}_${rv}_${fr}_${fg}_${fb}_${rim ? rs + rr + rg + rb + rpow : 'n'}_${irid ? 'i' + irS + irBand + irPow + irR + irG + irB : 'n'}${surfOn ? '_sf' + surfId + (detailHi ? 'h' : '') + (ultra ? 'u' : '') : ''}${cavOn ? '_c' + cavAmt : ''}${pbrOn ? '_p' + surfId + seamScale : ''}${sssOn ? '_s' + ssA + ssR + ssG + ssB + ssNear + ssSpan : ''}${shOn ? '_h' + (shUltra ? 'u' : '') + shStr + shPow + shAn + shR + shG + shB : ''}${wearOn ? '_w' + (detailHi ? 'h' : '') + (surfId === 3 ? 'm' : '') + wA + wRough + wcR + wcG + wcB : ''}${texOn ? '_t' + surfId + (texRough ? 'r' : '') + texScale + texSharp + texSize : ''}`;
  material.needsUpdate = true;
  return material;
}

// Cheap, in-shader, time-based emissive pulse for "alive" energy parts (alien
// bio-cores, robot optics/visors, UFO rings). The clock is a single shared
// uniform the OWNING module advances ONCE per frame via
// `material.userData.pulseUniform.value = time` — so there is zero per-instance
// cost and the modulation is smooth per-fragment. Multiplies the material's
// (already intensity-folded) emissive by ( base + amp * sin(time*speed + phase) ).
export function applyEmissivePulse(material, opts = {}) {
  const speed = (opts.speed != null ? +opts.speed : 3).toFixed(3);
  const amp = (opts.amp != null ? +opts.amp : 0.3).toFixed(3);
  const base = (opts.base != null ? +opts.base : 1).toFixed(3);
  const phase = (opts.phase != null ? +opts.phase : 0).toFixed(3);
  // Create the uniform holder up-front so the owner can write `.value` every
  // frame even before the shader has lazily compiled (same object is bound).
  const u = material.userData.pulseUniform || (material.userData.pulseUniform = { value: 0 });
  const prev = material.onBeforeCompile;
  const prevKey = material.customProgramCacheKey;   // compose so entity-shader variants don't collide under one pulse key
  material.onBeforeCompile = (shader) => {
    if (prev) prev(shader);
    shader.uniforms.uPulse = u;
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uPulse;')
      .replace('#include <emissivemap_fragment>', [
        '#include <emissivemap_fragment>',
        `\ttotalEmissiveRadiance *= ( ${base} + ${amp} * sin( uPulse * ${speed} + ${phase} ) );`,
      ].join('\n'));
  };
  // NOTE: prevKey may be THREE's DEFAULT Material.prototype.customProgramCacheKey
  // (when no prior shader hook set a custom one). That default reads
  // `this.onBeforeCompile.toString()`, so it MUST be invoked bound to the
  // material — calling it unbound throws ("reading 'onBeforeCompile' of
  // undefined") at first render and blacks out the whole scene.
  material.customProgramCacheKey = () => `emPulse_${speed}_${amp}_${base}_${phase}` + (prevKey ? '_' + prevKey.call(material) : '');
  material.needsUpdate = true;
  return material;
}

// =============================================================================
// OPTIONAL shared gait / foot-plant math (pure scalar, zero allocation).
// Faction lanes MAY use these to drive convincing locomotion — feet that lift
// during swing and plant during stance, plus a body double-bounce — without each
// reinventing the cycle. NOTHING in effects.js depends on them; they are a
// convenience export and are fully optional. `phase` is a cycle position (any
// real number; only its fractional part matters, so callers can just accumulate
// speed*time). All return plain numbers — no objects, no per-frame allocation.
// =============================================================================

// Vertical foot LIFT in [0,1]: 0 while planted (stance — the first `duty` of the
// cycle) then a smooth half-sine arc through swing. `duty` (default 0.6) is the
// stance fraction; larger = a heavier, more grounded gait. Pair opposite legs by
// offsetting phase by 0.5.
export function gaitLift(phase, duty = 0.6) {
  const p = phase - Math.floor(phase);
  if (p < duty || duty >= 1) return 0;
  const s = (p - duty) / (1 - duty);          // 0..1 across the swing
  return Math.sin(s * Math.PI);               // smooth lift-and-set-down
}

// Forward/back STRIDE offset in [-1,1] (a plain sinusoid over the cycle).
export function gaitStride(phase) {
  return Math.sin((phase - Math.floor(phase)) * 6.283185307179586);
}

// Body vertical BOB in [0,1] — a DOUBLE bounce per stride (the torso settles on
// each foot-plant). Multiply by the amplitude you want.
export function gaitBob(phase) {
  return Math.abs(Math.sin((phase - Math.floor(phase)) * 6.283185307179586));
}

// --- additional OPTIONAL secondary-motion helpers (pure scalar, zero alloc) ---
// All extend the same `phase` convention as gaitLift/Stride/Bob: one cycle of
// `phase` = one full step for that limb; pair opposite limbs at phase + 0.5.
// Nothing in effects.js requires these — they are a convenience the faction
// lanes MAY adopt for richer locomotion. Backward-compatible additive exports.

const TAU = 6.283185307179586;

// Lateral body SWAY in [-1,1]: weight rolls side-to-side once per stride, a
// quarter-cycle after the stride so the torso leans over the planted foot.
export function gaitSway(phase) {
  return Math.sin((phase - Math.floor(phase)) * TAU - 1.5707963267948966);
}

// Forward foot REACH in [-1,1]: the foot tracks BACKWARD relative to the body
// through stance (planted, body moves over it) then swings FORWARD through swing
// — pair with gaitLift so a foot steps instead of sliding. `duty` = stance frac.
export function gaitReach(phase, duty = 0.6) {
  const p = phase - Math.floor(phase);
  if (duty <= 0 || duty >= 1) return 0;
  if (p < duty) return 1 - (p / duty) * 2;                 // +1 (front) → -1 (back) across stance
  return -1 + ((p - duty) / (1 - duty)) * 2;               // -1 (back) → +1 (front) across swing
}

// Foot-plant IMPACT spike in [0,1]: a brief pulse as the swing foot lands (the
// stance/swing wrap at phase≈0). Drive footstep dust / a tiny torso jolt without
// tracking state. Larger `sharp` = a tighter spike.
export function gaitLand(phase, duty = 0.6, sharp = 7) {
  const p = phase - Math.floor(phase);
  const d = p < 1 - p ? p : 1 - p;                         // distance to the plant instant
  return Math.exp(-d * sharp * 2.0);
}

// Knee/limb FLEX in [0,1]: leg draws up through swing (peaks mid-swing) with a
// small weight-acceptance flex in early stance. Drives a simple joint bend.
export function gaitFlex(phase, duty = 0.6) {
  const p = phase - Math.floor(phase);
  if (duty < 1 && p >= duty) {
    return Math.sin(((p - duty) / (1 - duty)) * Math.PI) * 0.85;
  }
  return duty > 0 ? Math.sin((p / duty) * Math.PI) * 0.18 : 0;
}

const _LP_TROT = [0, 0.5, 0.5, 0];          // quadruped diagonal pairs (FL,FR,BL,BR)
const _LP_GALLOP = [0, 0.1, 0.55, 0.65];    // quadruped gallop
// Per-LIMB phase offset to ADD to a base phase for limb `i` of `count`:
//   'biped'  → 0, 0.5            'trot'   → diagonal pairs
//   'gallop' → rotary gallop     default  → evenly spread i/count
// Module-level pattern tables → zero allocation per call.
export function limbPhase(i, count, pattern) {
  if (pattern === 'biped') return (i & 1) * 0.5;
  if (pattern === 'trot') return _LP_TROT[i & 3];
  if (pattern === 'gallop') return _LP_GALLOP[i & 3];
  return count > 0 ? (i % count) / count : 0;
}

// Slow idle BREATHING in [-1,1] (torso swell / settle). `rate` scales speed;
// pass an absolute clock for `t`. Multiply by the amplitude you want.
export function breathe(t, rate = 1) {
  return Math.sin(t * rate);
}

// Per-instance opacity for alpha-blended InstancedMesh pools (smoke + decals):
// reads an `aOpacity` instanced attribute and multiplies the final alpha.
function patchInstanceOpacity(material) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = ('attribute float aOpacity;\nvarying float vOpacity;\n' + shader.vertexShader)
      .replace('void main() {', 'void main() {\n\tvOpacity = aOpacity;');
    shader.fragmentShader = ('varying float vOpacity;\n' + shader.fragmentShader)
      .replace('#include <opaque_fragment>', '#include <opaque_fragment>\n\tgl_FragColor.a *= vOpacity;');
  };
  material.customProgramCacheKey = () => 'instOpacityB';
  return material;
}

// =============================================================================
// ParticleField — pooled billboard/streak quads.
//   opts.streak : velocity-aligned streak (additive sparks)
//   opts.alpha  : alpha-blended billboard with per-instance opacity (smoke)
//   default     : round additive billboard (flash/fire/glints)
// =============================================================================
class ParticleField {
  constructor(scene, material, capacity, opts = {}) {
    this.scene = scene;
    this.material = material;
    this.streak = !!opts.streak;
    this.alpha = !!opts.alpha;
    this.live = 0;
    this.capacity = 0;
    this.mesh = null;
    this._aOpacity = null;
    this._sizeScale = 1;     // global size multiplier (tier fill-rate trim)
    this._alloc(capacity);
  }

  setSizeScale(s) { this._sizeScale = s > 0 ? s : 1; }

  _alloc(capacity) {
    capacity = Math.max(1, capacity | 0);
    this.capacity = capacity;
    const geo = new THREE.PlaneGeometry(1, 1);
    if (this.alpha) {
      this._aOpacity = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
      this._aOpacity.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute('aOpacity', this._aOpacity);
    }
    const mesh = new THREE.InstancedMesh(geo, this.material, capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = this.alpha ? 4 : 6;   // smoke under additive glow
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(mesh);
    this.mesh = mesh;

    this.px = new Float32Array(capacity);
    this.py = new Float32Array(capacity);
    this.pz = new Float32Array(capacity);
    this.vx = new Float32Array(capacity);
    this.vy = new Float32Array(capacity);
    this.vz = new Float32Array(capacity);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.s0 = new Float32Array(capacity);
    this.s1 = new Float32Array(capacity);
    this.cr = new Float32Array(capacity);
    this.cg = new Float32Array(capacity);
    this.cb = new Float32Array(capacity);
    this.grav = new Float32Array(capacity);
    this.drag = new Float32Array(capacity);
    this.fp = new Float32Array(capacity);   // additive: fade power | alpha: peak opacity
    this.len = new Float32Array(capacity);  // streak length scale
    this.live = 0;
  }

  resize(capacity) {
    if ((capacity | 0) === this.capacity) return;
    this.dispose();
    this._alloc(capacity);
  }

  spawn(px, py, pz, vx, vy, vz, life, s0, s1, r, g, b, grav, drag, fp, len) {
    if (this.live >= this.capacity) return false;
    const i = this.live++;
    this.px[i] = px; this.py[i] = py; this.pz[i] = pz;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.life[i] = life; this.maxLife[i] = life;
    this.s0[i] = s0; this.s1[i] = s1;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.grav[i] = grav; this.drag[i] = drag;
    this.fp[i] = fp || 1; this.len[i] = len || 1;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.px[i] = this.px[j]; this.py[i] = this.py[j]; this.pz[i] = this.pz[j];
      this.vx[i] = this.vx[j]; this.vy[i] = this.vy[j]; this.vz[i] = this.vz[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.s0[i] = this.s0[j]; this.s1[i] = this.s1[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
      this.grav[i] = this.grav[j]; this.drag[i] = this.drag[j];
      this.fp[i] = this.fp[j]; this.len[i] = this.len[j];
    }
  }

  update(dt, cx, cy, cz) {
    const mesh = this.mesh;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      if (lf <= 0) { this._swapRemove(i); continue; }
      this.life[i] = lf;

      let vx = this.vx[i], vy = this.vy[i], vz = this.vz[i];
      vy -= this.grav[i] * dt;
      let dm = 1 - this.drag[i] * dt;
      if (dm < 0) dm = 0;
      vx *= dm; vy *= dm; vz *= dm;
      this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
      const px = (this.px[i] += vx * dt);
      const py = (this.py[i] += vy * dt);
      const pz = (this.pz[i] += vz * dt);

      const t = 1 - lf / this.maxLife[i];
      const size = (this.s0[i] + (this.s1[i] - this.s0[i]) * t) * this._sizeScale;

      if (this.streak) {
        _vD.set(vx, vy, vz);
        let sp = _vD.length();
        if (sp < 1e-4) { _vD.set(0, 0, 1); sp = 0; } else _vD.multiplyScalar(1 / sp);
        _vF.set(cx - px, cy - py, cz - pz);
        if (_vF.lengthSq() < 1e-8) _vF.set(0, 0, 1); else _vF.normalize();
        _vR.crossVectors(_vD, _vF);
        if (_vR.lengthSq() < 1e-8) {
          _vR.crossVectors(_vD, _WUP);
          if (_vR.lengthSq() < 1e-8) _vR.crossVectors(_vD, _WX);
        }
        _vR.normalize();
        _vU.crossVectors(_vR, _vD).normalize();
        const length = Math.min(2.2, Math.max(0.12, sp * 0.05)) * this.len[i];
        _vR.multiplyScalar(size);
        _vD.multiplyScalar(length);
        _mat4.makeBasis(_vR, _vD, _vU);
        _mat4.setPosition(px, py, pz);
      } else {
        _vF.set(cx - px, cy - py, cz - pz);
        if (_vF.lengthSq() < 1e-8) _vF.set(0, 0, 1); else _vF.normalize();
        _vR.crossVectors(_WUP, _vF);
        if (_vR.lengthSq() < 1e-8) _vR.crossVectors(_WX, _vF);
        _vR.normalize();
        _vU.crossVectors(_vF, _vR);
        _vR.multiplyScalar(size);
        _vU.multiplyScalar(size);
        _mat4.makeBasis(_vR, _vU, _vF);
        _mat4.setPosition(px, py, pz);
      }
      mesh.setMatrixAt(i, _mat4);

      if (this.alpha) {
        // Smoke: constant tint, alpha fades in fast then out slowly.
        const a = lf / this.maxLife[i];
        const op = this.fp[i] * Math.min(1, t / 0.12) * Math.min(1, a / 0.6);
        this._aOpacity.setX(i, op);
        _color.setRGB(this.cr[i], this.cg[i], this.cb[i]);
      } else {
        let f = lf / this.maxLife[i];
        f = this.streak ? f * f : Math.pow(f, this.fp[i]);
        _color.setRGB(this.cr[i] * f, this.cg[i] * f, this.cb[i] * f);
      }
      mesh.setColorAt(i, _color);
      i++;
    }

    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
      if (this.alpha) {
        this._aOpacity.clearUpdateRanges?.(); this._aOpacity.addUpdateRange?.(0, this.live); this._aOpacity.needsUpdate = true;
      }
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// TracerField — pooled additive tapered cylinders (thick muzzle → thin far).
// =============================================================================
class TracerField {
  constructor(scene, capacity, material) {
    this.scene = scene;
    this.material = material;
    this.live = 0;
    capacity = Math.max(1, capacity | 0);
    this.capacity = capacity;

    const geo = new THREE.CylinderGeometry(0.32, 1.0, 1, 6, 1, true);
    const mesh = new THREE.InstancedMesh(geo, material, capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh);
    this.mesh = mesh;

    this.fx = new Float32Array(capacity); this.fy = new Float32Array(capacity); this.fz = new Float32Array(capacity);
    this.tx = new Float32Array(capacity); this.ty = new Float32Array(capacity); this.tz = new Float32Array(capacity);
    this.life = new Float32Array(capacity); this.maxLife = new Float32Array(capacity);
    this.cr = new Float32Array(capacity); this.cg = new Float32Array(capacity); this.cb = new Float32Array(capacity);
    this.w = new Float32Array(capacity);
  }

  spawn(fx, fy, fz, tx, ty, tz, life, r, g, b, width) {
    if (this.live >= this.capacity) return false;
    const i = this.live++;
    this.fx[i] = fx; this.fy[i] = fy; this.fz[i] = fz;
    this.tx[i] = tx; this.ty[i] = ty; this.tz[i] = tz;
    this.life[i] = life; this.maxLife[i] = life;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.w[i] = width;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.fx[i] = this.fx[j]; this.fy[i] = this.fy[j]; this.fz[i] = this.fz[j];
      this.tx[i] = this.tx[j]; this.ty[i] = this.ty[j]; this.tz[i] = this.tz[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
      this.w[i] = this.w[j];
    }
  }

  update(dt) {
    const mesh = this.mesh;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      if (lf <= 0) { this._swapRemove(i); continue; }
      this.life[i] = lf;

      _vD.set(this.tx[i] - this.fx[i], this.ty[i] - this.fy[i], this.tz[i] - this.fz[i]);
      const len = _vD.length();
      if (len < 1e-4) { this._swapRemove(i); continue; }
      _vD.multiplyScalar(1 / len);
      _quat.setFromUnitVectors(_WUP, _vD);
      _vMid.set((this.fx[i] + this.tx[i]) * 0.5, (this.fy[i] + this.ty[i]) * 0.5, (this.fz[i] + this.tz[i]) * 0.5);
      const w = this.w[i];
      _vScale.set(w, len, w);
      _mat4.compose(_vMid, _quat, _vScale);
      mesh.setMatrixAt(i, _mat4);

      const f = lf / this.maxLife[i];
      _color.setRGB(this.cr[i] * f, this.cg[i] * f, this.cb[i] * f);
      mesh.setColorAt(i, _color);
      i++;
    }
    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// DebrisField — pooled lit chunks with gravity, spin, ONE ground bounce, then
// shrink-out. Used for gibs / shrapnel and bouncing brass casings.
// =============================================================================
class DebrisField {
  constructor(scene, capacity, material) {
    this.scene = scene;
    this.material = material;
    this.live = 0;
    capacity = Math.max(1, capacity | 0);
    this.capacity = capacity;

    // A small angular chunk (cheap, reads as shrapnel/gib).
    const geo = new THREE.TetrahedronGeometry(0.5, 0);
    const mesh = new THREE.InstancedMesh(geo, material, capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 3;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh);
    this.mesh = mesh;

    this.px = new Float32Array(capacity); this.py = new Float32Array(capacity); this.pz = new Float32Array(capacity);
    this.vx = new Float32Array(capacity); this.vy = new Float32Array(capacity); this.vz = new Float32Array(capacity);
    this.rx = new Float32Array(capacity); this.ry = new Float32Array(capacity); this.rz = new Float32Array(capacity);
    this.ax = new Float32Array(capacity); this.ay = new Float32Array(capacity); this.az = new Float32Array(capacity);
    this.life = new Float32Array(capacity); this.maxLife = new Float32Array(capacity);
    this.size = new Float32Array(capacity);
    this.cr = new Float32Array(capacity); this.cg = new Float32Array(capacity); this.cb = new Float32Array(capacity);
    this.gy = new Float32Array(capacity); this.bounced = new Uint8Array(capacity);
  }

  spawn(px, py, pz, vx, vy, vz, life, size, r, g, b, gy) {
    if (this.live >= this.capacity) return false;
    const i = this.live++;
    this.px[i] = px; this.py[i] = py; this.pz[i] = pz;
    this.vx[i] = vx; this.vy[i] = vy; this.vz[i] = vz;
    this.rx[i] = Math.random() * 6.28; this.ry[i] = Math.random() * 6.28; this.rz[i] = Math.random() * 6.28;
    this.ax[i] = rr() * 12; this.ay[i] = rr() * 12; this.az[i] = rr() * 12;
    this.life[i] = life; this.maxLife[i] = life;
    this.size[i] = size;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.gy[i] = gy; this.bounced[i] = 0;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.px[i] = this.px[j]; this.py[i] = this.py[j]; this.pz[i] = this.pz[j];
      this.vx[i] = this.vx[j]; this.vy[i] = this.vy[j]; this.vz[i] = this.vz[j];
      this.rx[i] = this.rx[j]; this.ry[i] = this.ry[j]; this.rz[i] = this.rz[j];
      this.ax[i] = this.ax[j]; this.ay[i] = this.ay[j]; this.az[i] = this.az[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.size[i] = this.size[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
      this.gy[i] = this.gy[j]; this.bounced[i] = this.bounced[j];
    }
  }

  update(dt) {
    const mesh = this.mesh;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      if (lf <= 0) { this._swapRemove(i); continue; }
      this.life[i] = lf;

      let vy = this.vy[i] - 22 * dt;
      let px = this.px[i] + this.vx[i] * dt;
      let py = this.py[i] + vy * dt;
      let pz = this.pz[i] + this.vz[i] * dt;

      const gy = this.gy[i];
      if (py <= gy) {
        py = gy;
        if (!this.bounced[i] && vy < 0) {
          vy = -vy * 0.42;            // single bounce
          this.vx[i] *= 0.5; this.vz[i] *= 0.5;
          this.ax[i] *= 0.4; this.ay[i] *= 0.4; this.az[i] *= 0.4;
          this.bounced[i] = 1;
        } else {
          vy = 0; this.vx[i] *= 0.7; this.vz[i] *= 0.7;  // settle
        }
      }
      this.vy[i] = vy; this.px[i] = px; this.py[i] = py; this.pz[i] = pz;
      this.rx[i] += this.ax[i] * dt; this.ry[i] += this.ay[i] * dt; this.rz[i] += this.az[i] * dt;

      const a = lf / this.maxLife[i];
      const shrink = a > 0.25 ? 1 : a / 0.25;      // shrink out in last 25%
      const sz = this.size[i] * shrink;
      _euler.set(this.rx[i], this.ry[i], this.rz[i]);
      _quat.setFromEuler(_euler);
      _vScale.set(sz, sz, sz);
      _vMid.set(px, py, pz);
      _mat4.compose(_vMid, _quat, _vScale);
      mesh.setMatrixAt(i, _mat4);
      _color.setRGB(this.cr[i], this.cg[i], this.cb[i]);
      mesh.setColorAt(i, _color);
      i++;
    }
    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// DecalField — pooled flat ground splats (blood / scorch) that fade over time.
// Ring buffer: oldest is overwritten when full. Separate from the particle cap.
// =============================================================================
class DecalField {
  constructor(scene, capacity, material) {
    this.scene = scene;
    this.capacity = Math.max(1, capacity | 0);
    this.head = 0;

    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    this._aOpacity = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1);
    this._aOpacity.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aOpacity', this._aOpacity);

    const mesh = new THREE.InstancedMesh(geo, material, this.capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.count = this.capacity;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.capacity; i++) {
      mesh.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
      this._aOpacity.setX(i, 0);
    }
    mesh.instanceMatrix.needsUpdate = true;
    scene.add(mesh);
    this.mesh = mesh;

    this.x = new Float32Array(this.capacity); this.y = new Float32Array(this.capacity); this.z = new Float32Array(this.capacity);
    this.rot = new Float32Array(this.capacity); this.radius = new Float32Array(this.capacity);
    this.life = new Float32Array(this.capacity); this.maxLife = new Float32Array(this.capacity);
    this.peak = new Float32Array(this.capacity);
    this.cr = new Float32Array(this.capacity); this.cg = new Float32Array(this.capacity); this.cb = new Float32Array(this.capacity);
    this._active = new Uint8Array(this.capacity);
  }

  spawn(x, gy, z, radius, life, r, g, b, peak) {
    const i = this.head;
    this.head = (this.head + 1) % this.capacity;
    this.x[i] = x; this.y[i] = gy + 0.04; this.z[i] = z;
    this.rot[i] = Math.random() * Math.PI * 2; this.radius[i] = radius;
    this.life[i] = life; this.maxLife[i] = life; this.peak[i] = peak;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this._active[i] = 1;
    // Write immediately so it appears this frame.
    _euler.set(0, this.rot[i], 0); _quat.setFromEuler(_euler);
    _vScale.set(radius, 1, radius); _vMid.set(this.x[i], this.y[i], this.z[i]);
    _mat4.compose(_vMid, _quat, _vScale);
    this.mesh.setMatrixAt(i, _mat4);
    _color.setRGB(r, g, b); this.mesh.setColorAt(i, _color);
    this._aOpacity.setX(i, peak);
  }

  update(dt) {
    let dirty = false;
    for (let i = 0; i < this.capacity; i++) {
      if (!this._active[i]) continue;
      const lf = this.life[i] - dt;
      if (lf <= 0) {
        this._active[i] = 0;
        this._aOpacity.setX(i, 0);
        this.mesh.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
        dirty = true;
        continue;
      }
      this.life[i] = lf;
      const a = lf / this.maxLife[i];
      this._aOpacity.setX(i, this.peak[i] * clamp01(a / 0.4));   // fade in last 40%
      dirty = true;
    }
    if (dirty) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.mesh.instanceColor.needsUpdate = true;
      this._aOpacity.needsUpdate = true;
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// ShockRingField — pooled additive expanding rings (the crisp shock edge over
// the dust on explosions / heavy deaths / shockwaves, and elite/boss attack
// TELEGRAPHS). One InstancedMesh draw. Rings live ~0.4s and there are only ever
// a handful at once, so this sits in its own tiny cap OUTSIDE the particle
// budget (like decals / elite auras) and never starves combat sparks. Each ring
// is a single mostly-transparent annulus quad, so additive overdraw is minimal.
// Supports flat (ground-aligned XZ) rings and camera-facing billboard rings.
// =============================================================================
class ShockRingField {
  constructor(scene, material, capacity) {
    this.scene = scene;
    this.material = material;
    this.capacity = Math.max(1, capacity | 0);
    this.live = 0;
    this._opaScale = 1;          // tier opacity trim (less additive overdraw on MEDIUM/LOW)

    const geo = new THREE.PlaneGeometry(1, 1);
    const mesh = new THREE.InstancedMesh(geo, material, this.capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 5;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh);
    this.mesh = mesh;

    const C = this.capacity;
    this.px = new Float32Array(C); this.py = new Float32Array(C); this.pz = new Float32Array(C);
    this.r0 = new Float32Array(C); this.r1 = new Float32Array(C);
    this.life = new Float32Array(C); this.maxLife = new Float32Array(C);
    this.cr = new Float32Array(C); this.cg = new Float32Array(C); this.cb = new Float32Array(C);
    this.peak = new Float32Array(C); this.fp = new Float32Array(C); this.flat = new Uint8Array(C);

    // Fixed orientation for ground-aligned rings (lie flat in XZ, facing +Y).
    this._flatQuat = new THREE.Quaternion().setFromAxisAngle(_WX, -Math.PI / 2);
  }

  setOpacityScale(s) { this._opaScale = s > 0 ? s : 0; }

  spawn(x, y, z, r0, r1, life, r, g, b, peak, flat, fp) {
    if (this.live >= this.capacity) return false;
    const i = this.live++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.r0[i] = r0; this.r1[i] = r1;
    this.life[i] = life; this.maxLife[i] = life;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.peak[i] = peak; this.flat[i] = flat ? 1 : 0; this.fp[i] = fp || 1.5;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.px[i] = this.px[j]; this.py[i] = this.py[j]; this.pz[i] = this.pz[j];
      this.r0[i] = this.r0[j]; this.r1[i] = this.r1[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
      this.peak[i] = this.peak[j]; this.fp[i] = this.fp[j]; this.flat[i] = this.flat[j];
    }
  }

  update(dt, cx, cy, cz) {
    const mesh = this.mesh;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      if (lf <= 0) { this._swapRemove(i); continue; }
      this.life[i] = lf;

      const t = 1 - lf / this.maxLife[i];
      const ease = 1 - (1 - t) * (1 - t);                 // ease-out expansion
      const diam = (this.r0[i] + (this.r1[i] - this.r0[i]) * ease) * 2;
      const px = this.px[i], py = this.py[i], pz = this.pz[i];

      if (this.flat[i]) {
        _vScale.set(diam, diam, diam);
        _vMid.set(px, py, pz);
        _mat4.compose(_vMid, this._flatQuat, _vScale);
      } else {
        _vF.set(cx - px, cy - py, cz - pz);
        if (_vF.lengthSq() < 1e-8) _vF.set(0, 0, 1); else _vF.normalize();
        _vR.crossVectors(_WUP, _vF);
        if (_vR.lengthSq() < 1e-8) _vR.crossVectors(_WX, _vF);
        _vR.normalize();
        _vU.crossVectors(_vF, _vR);
        _vR.multiplyScalar(diam); _vU.multiplyScalar(diam);
        _mat4.makeBasis(_vR, _vU, _vF);
        _mat4.setPosition(px, py, pz);
      }
      mesh.setMatrixAt(i, _mat4);

      const f = Math.pow(lf / this.maxLife[i], this.fp[i]) * this.peak[i] * this._opaScale;
      _color.setRGB(this.cr[i] * f, this.cg[i] * f, this.cb[i] * f);
      mesh.setColorAt(i, _color);
      i++;
    }
    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// FireField — pooled additive flame licks that flicker, rise, and burn out:
// LINGERING ground fire after big blasts / boss deaths. Camera-facing,
// vertically-stretched billboards with a two-rate per-instance flicker read as
// flame tongues; the owner only ever spawns into it on HIGH/ULTRA, so on the
// lean MEDIUM/LOW target the mesh is hidden (visible=false → not even projected)
// and stays at count 0. Own small cap, OUTSIDE the particle budget (persistent
// ground fire, like decals / auras). Zero per-frame allocation.
// =============================================================================
class FireField {
  constructor(scene, material, capacity) {
    this.scene = scene;
    this.material = material;
    this.capacity = Math.max(1, capacity | 0);
    this.live = 0;
    this._time = 0;

    const geo = new THREE.PlaneGeometry(1, 1);
    const mesh = new THREE.InstancedMesh(geo, material, this.capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;                 // with the additive glow, over smoke
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh);
    this.mesh = mesh;

    const C = this.capacity;
    this.px = new Float32Array(C); this.py = new Float32Array(C); this.pz = new Float32Array(C);
    this.size = new Float32Array(C);
    this.life = new Float32Array(C); this.maxLife = new Float32Array(C);
    this.phase = new Float32Array(C); this.flick = new Float32Array(C); this.rise = new Float32Array(C);
    this.cr = new Float32Array(C); this.cg = new Float32Array(C); this.cb = new Float32Array(C);
  }

  spawn(x, y, z, size, life, r, g, b) {
    if (this.live >= this.capacity) return false;
    const i = this.live++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.size[i] = size;
    this.life[i] = life; this.maxLife[i] = life;
    this.phase[i] = Math.random() * 6.2832;
    this.flick[i] = rnd(9, 17);
    this.rise[i] = rnd(0.5, 1.2);
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.px[i] = this.px[j]; this.py[i] = this.py[j]; this.pz[i] = this.pz[j];
      this.size[i] = this.size[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.phase[i] = this.phase[j]; this.flick[i] = this.flick[j]; this.rise[i] = this.rise[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
    }
  }

  update(dt, cx, cy, cz) {
    this._time += dt;
    const mesh = this.mesh;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      if (lf <= 0) { this._swapRemove(i); continue; }
      this.life[i] = lf;
      const py = (this.py[i] += this.rise[i] * dt);
      const px = this.px[i], pz = this.pz[i];

      const a = lf / this.maxLife[i];                          // 1 → 0
      // Two-rate flicker (slow body + fast tongue) keeps each lick lively.
      const fl = 0.62
        + 0.30 * Math.sin(this._time * this.flick[i] + this.phase[i])
        + 0.12 * Math.sin(this._time * this.flick[i] * 2.3 + this.phase[i] * 1.7);
      const grow = a > 0.85 ? (1 - a) / 0.15 : 1;              // quick grow-in
      const fade = a < 0.40 ? a / 0.40 : 1;                    // burn-down tail
      const flc = fl > 0.15 ? fl : 0.15;
      const sz = this.size[i] * flc * (0.5 + 0.5 * a);

      // Camera-facing, vertically-stretched billboard (flame tongue), base anchored.
      _vF.set(cx - px, cy - py, cz - pz);
      if (_vF.lengthSq() < 1e-8) _vF.set(0, 0, 1); else _vF.normalize();
      _vR.crossVectors(_WUP, _vF);
      if (_vR.lengthSq() < 1e-8) _vR.crossVectors(_WX, _vF);
      _vR.normalize();
      _vU.crossVectors(_vF, _vR);
      _vR.multiplyScalar(sz * 0.72);
      _vU.multiplyScalar(sz * 1.75);
      _mat4.makeBasis(_vR, _vU, _vF);
      _mat4.setPosition(px, py + sz * 0.62, pz);
      mesh.setMatrixAt(i, _mat4);

      const k = flc * grow * fade;
      _color.setRGB(this.cr[i] * k, this.cg[i] * k, this.cb[i] * k);
      mesh.setColorAt(i, _color);
      i++;
    }
    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
    }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.geometry.dispose();
    this.mesh.dispose();   // free instanceMatrix/instanceColor GPU buffers (not freed by geometry.dispose)
    this.mesh = null;
  }
}

// =============================================================================
// CorpsePool — persistent collapsed corpses for ONE body geometry. Static
// (written once at death, no per-frame recompose), recycled ring/free-list,
// sunk + darkened, fades out near end-of-life then frees its slot. Shares the
// live body geometry (no geometry duplication); never re-enters AI/targeting.
// =============================================================================
class CorpsePool {
  constructor(scene, geometry, material, capacity) {
    this.scene = scene;
    this.capacity = Math.max(1, capacity | 0);
    const mesh = new THREE.InstancedMesh(geometry, material, this.capacity);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = 1;
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < this.capacity; i++) mesh.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    mesh.instanceMatrix.needsUpdate = true;
    scene.add(mesh);
    this.mesh = mesh;

    this.active = new Uint8Array(this.capacity);
    this.life = new Float32Array(this.capacity);
    this.maxLife = new Float32Array(this.capacity);
    this.x = new Float32Array(this.capacity); this.y = new Float32Array(this.capacity); this.z = new Float32Array(this.capacity);
    this.yaw = new Float32Array(this.capacity); this.tilt = new Float32Array(this.capacity);
    this.sxz = new Float32Array(this.capacity); this.sy = new Float32Array(this.capacity);
    this.cr = new Float32Array(this.capacity); this.cg = new Float32Array(this.capacity); this.cb = new Float32Array(this.capacity);
    this._count = 0;
    this.activeCap = this.capacity;        // live cap (≤ capacity); lowered on downshift
  }

  // Live cap on simultaneously-visible corpses (memory/draw stays bounded by the
  // fixed pool capacity). Lowering it fast-fades the oldest extras.
  setActiveCap(n) {
    this.activeCap = Math.max(1, Math.min(this.capacity, n | 0));
    let active = 0;
    for (let i = 0; i < this.capacity; i++) if (this.active[i]) active++;
    let over = active - this.activeCap;
    const FADE = 3.0;
    while (over > 0) {
      let slot = -1, minL = Infinity;
      for (let i = 0; i < this.capacity; i++) {
        if (this.active[i] && this.life[i] > FADE && this.life[i] < minL) { minL = this.life[i]; slot = i; }
      }
      if (slot < 0) break;
      this.life[slot] = FADE - 0.01;       // enter the fade-out tail
      over--;
    }
  }

  add(x, y, z, yaw, sxz, sy, tilt, r, g, b, life) {
    let active = 0, free = -1;
    for (let i = 0; i < this.capacity; i++) {
      if (this.active[i]) active++; else if (free < 0) free = i;
    }
    let slot;
    if (active >= this.activeCap || free < 0) {   // at cap — recycle the oldest
      slot = 0; let minL = Infinity;
      for (let i = 0; i < this.capacity; i++) if (this.active[i] && this.life[i] < minL) { minL = this.life[i]; slot = i; }
    } else {
      slot = free;
    }
    this.active[slot] = 1;
    this.life[slot] = life; this.maxLife[slot] = life;
    this.x[slot] = x; this.y[slot] = y; this.z[slot] = z;
    this.yaw[slot] = yaw; this.tilt[slot] = tilt; this.sxz[slot] = sxz; this.sy[slot] = sy;
    this.cr[slot] = r; this.cg[slot] = g; this.cb[slot] = b;
    if (slot + 1 > this._count) this._count = slot + 1;
    this._write(slot, 1);
    this.mesh.count = this._count;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.instanceColor.needsUpdate = true;
  }

  _write(slot, fade) {
    // Clean dissolve: as `fade` 1→0 across the tail, the corpse shrinks in (XZ+Y)
    // AND sinks deeper, so by the time the slot is deactivated it is tiny + buried
    // — no visible pop when the matrix is finally zeroed. fade=1 = full (matches
    // the dying body's end pose, so the live→corpse handoff stays seamless).
    const sink = (1 - fade) * 1.1;         // sink deeper as it fades (buried before removal)
    _euler.set(this.tilt[slot], this.yaw[slot], 0, 'YXZ');
    _quat.setFromEuler(_euler);
    _vMid.set(this.x[slot], this.y[slot] - 0.08 - sink, this.z[slot]);
    const sxz = this.sxz[slot] * (0.5 + 0.5 * fade);
    _vScale.set(sxz, this.sy[slot] * (0.32 + 0.68 * fade), sxz);
    _mat4.compose(_vMid, _quat, _vScale);
    this.mesh.setMatrixAt(slot, _mat4);
    const f = 0.55 + 0.45 * fade;          // darken further as it fades
    _color.setRGB(this.cr[slot] * f, this.cg[slot] * f, this.cb[slot] * f);
    this.mesh.setColorAt(slot, _color);
  }

  update(dt) {
    let dirty = false, maxIdx = -1;
    const FADE = 3.0;
    for (let i = 0; i < this._count; i++) {
      if (!this.active[i]) continue;
      const lf = this.life[i] - dt;
      if (lf <= 0) {
        this.active[i] = 0;
        this.mesh.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
        dirty = true;
        continue;
      }
      this.life[i] = lf;
      if (i > maxIdx) maxIdx = i;
      if (lf < FADE) { this._write(i, lf / FADE); dirty = true; }   // fade-out tail
    }
    this._count = maxIdx + 1;
    this.mesh.count = this._count;
    if (dirty) { this.mesh.instanceMatrix.needsUpdate = true; this.mesh.instanceColor.needsUpdate = true; }
  }

  dispose() {
    if (!this.mesh) return;
    this.scene.remove(this.mesh);
    this.mesh.dispose();  // free instanceMatrix/instanceColor (the geometry is shared — do NOT dispose it)
    this.mesh = null;     // geometry is shared with the live body — do NOT dispose it
  }
}

export { CorpsePool };

// =============================================================================
// LightPool — at most N resident PointLights (intensity-modulated, never
// added/removed at runtime so no material recompiles).
// =============================================================================
class LightPool {
  constructor(scene, size, enabled) {
    this.enabled = !!enabled;
    this.slots = [];
    if (!this.enabled) return;
    for (let i = 0; i < size; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 12, 2);
      l.visible = false;
      l.castShadow = false;
      scene.add(l);
      this.slots.push({ light: l, life: 0, maxLife: 1, base: 0 });
    }
  }

  request(x, y, z, colorHex, intensity, life, range) {
    if (!this.enabled) return;
    let s = null;
    for (let i = 0; i < this.slots.length; i++) {
      if (this.slots[i].life <= 0) { s = this.slots[i]; break; }
    }
    if (!s) return;
    s.light.position.set(x, y, z);
    s.light.color.set(colorHex);
    s.light.distance = range;
    s.light.intensity = intensity;
    s.light.visible = true;
    s.base = intensity; s.life = life; s.maxLife = life;
  }

  update(dt) {
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      if (s.life <= 0) continue;
      s.life -= dt;
      if (s.life <= 0) { s.light.intensity = 0; s.light.visible = false; }
      else { const k = s.life / s.maxLife; s.light.intensity = s.base * k * k; }
    }
  }

  dispose() {
    for (const s of this.slots) if (s.light.parent) s.light.parent.remove(s.light);
    this.slots.length = 0;
  }
}

// Minimal position-only geometry merge (no UVs/normals needed for additive
// MeshBasic). Used to build the elite crown from a ring + a few spikes once.
function mergePositions(geos) {
  let total = 0;
  const arrs = [];
  for (const gg of geos) {
    const ng = gg.index ? gg.toNonIndexed() : gg;
    const p = ng.attributes.position.array;
    arrs.push(p);
    total += p.length;
  }
  const out = new Float32Array(total);
  let o = 0;
  for (const p of arrs) { out.set(p, o); o += p.length; }
  const bg = new THREE.BufferGeometry();
  bg.setAttribute('position', new THREE.BufferAttribute(out, 3));
  return bg;
}

// =============================================================================
// EliteAura — persistent, pooled "champion/boss" markers (NOT particles). Each
// elite/boss gets a faction-tinted ground glow patch + a hovering, slowly
// spinning, pulsing spiked CROWN so it reads as unmistakable from any range.
// Tiny fixed pool (a handful of elites at once), driven by the entity modules
// each frame (acquire → set → release). Sits OUTSIDE the particle budget, like
// the blob-shadows; cost is a couple of small InstancedMesh draws.
// =============================================================================
class EliteAura {
  constructor(scene, capacity, glowTex) {
    this.scene = scene;
    this.capacity = Math.max(1, capacity | 0);
    this._time = 0;
    this._dirty = false;
    this.used = new Uint8Array(this.capacity);

    // Ground glow patch — flat additive disc with the soft glow texture.
    const discGeo = new THREE.PlaneGeometry(1, 1);
    discGeo.rotateX(-Math.PI / 2);
    this.discMat = new THREE.MeshBasicMaterial({
      map: glowTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    });
    this.disc = new THREE.InstancedMesh(discGeo, this.discMat, this.capacity);
    this.disc.frustumCulled = false;
    this.disc.renderOrder = 2;
    this.disc.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.disc.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.disc.instanceColor.setUsage(THREE.DynamicDrawUsage);

    // Hovering spiked crown — a layered diadem (twin rings + alternating tall/short
    // spikes + downward fangs), merged ONCE (additive). Richer silhouette reads as
    // an unmistakable champion tell from any range; all extra cost is build-time.
    const ringR = 0.5;
    const crownParts = [];
    const tor = new THREE.TorusGeometry(ringR, 0.06, 6, 20);
    tor.rotateX(Math.PI / 2);
    crownParts.push(tor);
    // Inner, higher, thinner band → layered crown read.
    const tor2 = new THREE.TorusGeometry(ringR * 0.66, 0.04, 6, 16);
    tor2.rotateX(Math.PI / 2);
    tor2.translate(0, 0.12, 0);
    crownParts.push(tor2);
    // 8 upward spikes, alternating tall/short for a regal crown profile.
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const tall = (k % 2) === 0;
      const cone = new THREE.ConeGeometry(tall ? 0.085 : 0.06, tall ? 0.5 : 0.3, 5);
      cone.translate(Math.cos(a) * ringR, tall ? 0.25 : 0.15, Math.sin(a) * ringR);
      crownParts.push(cone);
    }
    // 4 short downward fangs between the spikes (menace).
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 4;
      const fang = new THREE.ConeGeometry(0.05, 0.2, 4);
      fang.rotateX(Math.PI);
      fang.translate(Math.cos(a) * ringR, -0.1, Math.sin(a) * ringR);
      crownParts.push(fang);
    }
    const crownGeo = mergePositions(crownParts);
    for (const gg of crownParts) gg.dispose();
    this.crownMat = new THREE.MeshBasicMaterial({
      transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    });
    this.crown = new THREE.InstancedMesh(crownGeo, this.crownMat, this.capacity);
    this.crown.frustumCulled = false;
    this.crown.renderOrder = 6;
    this.crown.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.crown.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.crown.instanceColor.setUsage(THREE.DynamicDrawUsage);

    // BOSS-only ground "rune circle": a flat ring + outward ticks, merged once.
    // It counter-rotates under the crown so a boss reads as an unmistakable,
    // summoning-circle-grade threat from any range. Non-boss slots keep it at
    // zero scale (one extra cheap InstancedMesh draw, almost all degenerate).
    const runeR = 0.5;
    const runeParts = [];
    const runeTor = new THREE.TorusGeometry(runeR, 0.035, 5, 28);
    runeTor.rotateX(Math.PI / 2);
    runeParts.push(runeTor);
    // Concentric inner ring for a summoning-circle read.
    const runeTor2 = new THREE.TorusGeometry(runeR * 0.62, 0.022, 5, 22);
    runeTor2.rotateX(Math.PI / 2);
    runeParts.push(runeTor2);
    for (let k = 0; k < 8; k++) {
      const a = (k / 8) * Math.PI * 2;
      const tick = new THREE.ConeGeometry(0.05, 0.22, 4);
      tick.rotateZ(Math.PI / 2);
      tick.rotateY(-a);
      tick.translate(Math.cos(a) * (runeR + 0.12), 0, Math.sin(a) * (runeR + 0.12));
      runeParts.push(tick);
    }
    // 4 glyph bars on the ring band between the ticks.
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * Math.PI * 2 + Math.PI / 8;
      const bar = new THREE.BoxGeometry(0.05, 0.02, 0.26);
      bar.rotateY(-a);
      bar.translate(Math.cos(a) * (runeR * 0.82), 0, Math.sin(a) * (runeR * 0.82));
      runeParts.push(bar);
    }
    const runeGeo = mergePositions(runeParts);
    for (const gg of runeParts) gg.dispose();
    this.runeMat = new THREE.MeshBasicMaterial({
      transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    });
    this.rune = new THREE.InstancedMesh(runeGeo, this.runeMat, this.capacity);
    this.rune.frustumCulled = false;
    this.rune.renderOrder = 3;
    this.rune.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.rune.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    this.rune.instanceColor.setUsage(THREE.DynamicDrawUsage);

    for (let i = 0; i < this.capacity; i++) {
      this.disc.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
      this.crown.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
      this.rune.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    }
    this.disc.instanceMatrix.needsUpdate = true;
    this.crown.instanceMatrix.needsUpdate = true;
    this.rune.instanceMatrix.needsUpdate = true;
    // Draw NOTHING until a marker is live: update() grows the draw count to the
    // active slot range, so the rich crown/rune geometry is never vertex-shaded
    // for empty slots (zero cost on a quiet battlefield; a handful in a fight).
    this.disc.count = this.crown.count = this.rune.count = 0;
    scene.add(this.disc);
    scene.add(this.crown);
    scene.add(this.rune);
  }

  acquire() {
    for (let i = 0; i < this.capacity; i++) if (!this.used[i]) { this.used[i] = 1; this._dirty = true; return i; }
    return -1;
  }

  release(i) {
    if (i == null || i < 0 || i >= this.capacity || !this.used[i]) return;
    this.used[i] = 0;
    this.disc.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    this.crown.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    this.rune.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    this._dirty = true;
  }

  // Position + colour a marker for this frame. glow is a pulse multiplier
  // (~0.7..1.3). rank: 0 = elite/champion, 1 = boss (gets the bigger crown +
  // the counter-rotating ground rune circle).
  set(i, x, z, groundY, topY, radius, r, g, b, glow, rank) {
    if (i == null || i < 0 || i >= this.capacity) return;
    const gl = glow > 0 ? glow : 0;
    const boss = rank >= 1;
    // Ground glow patch (subtle, additive) — wider + brighter for bosses.
    _vMid.set(x, groundY + 0.06, z);
    _quat.identity();
    const discS = radius * (boss ? 2.9 : 2.2);
    _vScale.set(discS, 1, discS);
    _mat4.compose(_vMid, _quat, _vScale);
    this.disc.setMatrixAt(i, _mat4);
    const discGl = gl * (boss ? 0.62 : 0.5);
    _color.setRGB(r * discGl, g * discGl, b * discGl);
    this.disc.setColorAt(i, _color);
    // Hovering, spinning, bobbing spiked crown (the main "elite" tell).
    const spin = this._time * (boss ? 1.05 : 0.8) + i * 1.7;
    const bob = Math.sin(this._time * 2.0 + i) * 0.05 * radius;
    _euler.set(0, spin, 0);
    _quat.setFromEuler(_euler);
    const cs = radius * (boss ? 1.7 : 1.3);
    _vScale.set(cs, cs, cs);
    _vMid.set(x, topY + bob, z);
    _mat4.compose(_vMid, _quat, _vScale);
    this.crown.setMatrixAt(i, _mat4);
    _color.setRGB(r * gl, g * gl, b * gl);
    this.crown.setColorAt(i, _color);
    // Boss-only ground rune circle: counter-rotates under the crown, pulses.
    if (boss) {
      const rspin = -this._time * 1.1 - i * 0.9;          // opposite the crown
      _euler.set(0, rspin, 0);
      _quat.setFromEuler(_euler);
      const rs = radius * 2.6;
      _vScale.set(rs, rs, rs);
      _vMid.set(x, groundY + 0.08, z);
      _mat4.compose(_vMid, _quat, _vScale);
      this.rune.setMatrixAt(i, _mat4);
      const rgl = gl * 0.85;
      _color.setRGB(r * rgl, g * rgl, b * rgl);
      this.rune.setColorAt(i, _color);
    } else {
      this.rune.setMatrixAt(i, _mat4.makeScale(0, 0, 0));
    }
    this._dirty = true;
  }

  update(dt) {
    this._time += dt;
    if (this._dirty) {
      // Draw/upload only up to the highest live slot (markers acquire low-first),
      // so empty pool slots cost no vertex work.
      let c = 0;
      for (let i = 0; i < this.capacity; i++) if (this.used[i]) c = i + 1;
      this.disc.count = this.crown.count = this.rune.count = c;
      this.disc.instanceMatrix.needsUpdate = true;
      this.disc.instanceColor.needsUpdate = true;
      this.crown.instanceMatrix.needsUpdate = true;
      this.crown.instanceColor.needsUpdate = true;
      this.rune.instanceMatrix.needsUpdate = true;
      this.rune.instanceColor.needsUpdate = true;
      this._dirty = false;
    }
  }

  dispose() {
    for (const m of [this.disc, this.crown, this.rune]) {
      if (!m) continue;
      this.scene.remove(m);
      if (m.geometry) m.geometry.dispose();
      if (m.material) m.material.dispose();
      m.dispose();   // free instanceMatrix/instanceColor GPU buffers
    }
    this.disc = this.crown = this.rune = null;
  }
}

// =============================================================================
// EnemyProjectiles — pooled, allocation-free INCOMING enemy fire (acid spit /
// plasma bolts / sonic screech / lobbed artillery shells). ONE additive,
// velocity-aligned InstancedMesh draw. Bolts fly straight (optional gravity arc
// for lobbed shells) and damage the player on proximity via the host module's
// own `onPlayerDamage` callback (a simple distance check — no real physics).
//
// Designed so NO main.js wiring is required: each faction module creates one
// instance and advances it ONCE per frame from inside its own
// `update(dt, playerPos, onPlayerDamage)` (which main.js already calls once per
// frame), passing its `onPlayerDamage` + the shared EffectsManager for impacts.
//
// Own small, tier-trimmed cap (like rings / decals / auras — OUTSIDE the
// particle budget so it never starves combat sparks). Zero per-frame allocation.
// =============================================================================
class EnemyProjectiles {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.capacity = Math.max(1, (opts.capacity || 28) | 0);
    this.activeCap = this.capacity;
    this.live = 0;
    this._sizeScale = 1;
    this._playerR = opts.playerRadius != null ? opts.playerRadius : 1.1;

    this._tex = opts.glowTex || makeGlowTexture();
    this._ownTex = !opts.glowTex;
    this.material = new THREE.MeshBasicMaterial({
      map: this._tex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    });
    const geo = new THREE.PlaneGeometry(1, 1);
    const mesh = new THREE.InstancedMesh(geo, this.material, this.capacity);
    mesh.frustumCulled = false;
    mesh.renderOrder = 6;                 // with the additive glow, over smoke
    mesh.count = 0;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    scene.add(mesh);
    this.mesh = mesh;

    const C = this.capacity;
    this.px = new Float32Array(C); this.py = new Float32Array(C); this.pz = new Float32Array(C);
    this.vx = new Float32Array(C); this.vy = new Float32Array(C); this.vz = new Float32Array(C);
    this.life = new Float32Array(C); this.maxLife = new Float32Array(C);
    this.size = new Float32Array(C);
    this.cr = new Float32Array(C); this.cg = new Float32Array(C); this.cb = new Float32Array(C);
    this.dmg = new Float32Array(C); this.hitR = new Float32Array(C);
    this.grav = new Float32Array(C); this.splash = new Float32Array(C);
    this.kind = new Uint8Array(C);        // 0 energy, 1 organic/acid, 2 sonic
  }

  get free() { return this.activeCap - this.live; }
  setSizeScale(s) { this._sizeScale = s > 0 ? s : 1; }

  // Fire a bolt toward (dirx,diry,dirz) (need NOT be normalized; `speed` scales
  // it). Returns true if the pool had room. opts: { life, grav, splash, kind }.
  spawn(x, y, z, dirx, diry, dirz, speed, size, r, g, b, dmg, hitR, opts = {}) {
    if (this.live >= this.activeCap) return false;
    let dl = Math.sqrt(dirx * dirx + diry * diry + dirz * dirz);
    if (dl < 1e-5) { dirx = 0; diry = 0; dirz = 1; dl = 1; }
    const inv = speed / dl;
    const i = this.live++;
    this.px[i] = x; this.py[i] = y; this.pz[i] = z;
    this.vx[i] = dirx * inv; this.vy[i] = diry * inv; this.vz[i] = dirz * inv;
    const life = opts.life != null ? opts.life : 3.0;
    this.life[i] = life; this.maxLife[i] = life;
    this.size[i] = size;
    this.cr[i] = r; this.cg[i] = g; this.cb[i] = b;
    this.dmg[i] = dmg; this.hitR[i] = hitR;
    this.grav[i] = opts.grav || 0; this.splash[i] = opts.splash || 0;
    this.kind[i] = opts.kind || 0;
    return true;
  }

  _swapRemove(i) {
    const j = --this.live;
    if (j !== i) {
      this.px[i] = this.px[j]; this.py[i] = this.py[j]; this.pz[i] = this.pz[j];
      this.vx[i] = this.vx[j]; this.vy[i] = this.vy[j]; this.vz[i] = this.vz[j];
      this.life[i] = this.life[j]; this.maxLife[i] = this.maxLife[j];
      this.size[i] = this.size[j];
      this.cr[i] = this.cr[j]; this.cg[i] = this.cg[j]; this.cb[i] = this.cb[j];
      this.dmg[i] = this.dmg[j]; this.hitR[i] = this.hitR[j];
      this.grav[i] = this.grav[j]; this.splash[i] = this.splash[j];
      this.kind[i] = this.kind[j];
    }
  }

  // Advance + collide against the live player position. `onPlayerDamage(amount)`
  // is invoked on a proximity hit; `fx` (the EffectsManager) draws the impact.
  update(dt, px, py, pz, onPlayerDamage, fx) {
    // Tier trim (own cap, separate from the particle budget).
    const params = qualityManager.params || {};
    const tier = params.tier || 'medium';
    this._sizeScale = tier === 'low' ? 0.78 : tier === 'medium' ? 0.9 : 1;
    const capMul = tier === 'low' ? 0.5 : tier === 'medium' ? 0.74 : 1;
    this.activeCap = Math.max(4, Math.round(this.capacity * capMul));

    const mesh = this.mesh;
    const pr = this._playerR;
    let i = 0;
    while (i < this.live) {
      const lf = this.life[i] - dt;
      const vy = (this.vy[i] -= this.grav[i] * dt);
      const x = (this.px[i] += this.vx[i] * dt);
      const y = (this.py[i] += vy * dt);
      const z = (this.pz[i] += this.vz[i] * dt);

      const ddx = x - px, ddy = y - py, ddz = z - pz;
      const hr = this.hitR[i] + pr;
      const hit = (ddx * ddx + ddy * ddy + ddz * ddz) <= hr * hr;
      if (hit || lf <= 0) {
        if (hit && typeof onPlayerDamage === 'function') {
          try { onPlayerDamage(this.dmg[i]); } catch (e) { /* host errors are not ours */ }
        }
        if (fx) {
          _vProj.set(x, y, z);
          _vD.set(px - x, py - y, pz - z);
          if (_vD.lengthSq() < 1e-6) _vD.set(0, 1, 0); else _vD.normalize();
          const kind = this.kind[i] === 1 ? 'organic' : 'energy';
          if (typeof fx.impactSpark === 'function') fx.impactSpark(_vProj, _vD, kind, hit ? 1.4 : 0.7);
          if (this.splash[i] > 0 && typeof fx.shockRing === 'function') {
            fx.shockRing(_vProj, this.splash[i], this.cr[i], this.cg[i], this.cb[i], { flat: false, life: 0.2, peak: 0.85, r0: this.splash[i] * 0.2, fp: 1.3 });
          }
        }
        this._swapRemove(i);
        continue;
      }
      this.life[i] = lf;

      // Velocity-aligned, camera-facing stretched bolt (ONE billboard each).
      _vD.set(this.vx[i], vy, this.vz[i]);
      let sp = _vD.length();
      if (sp < 1e-4) { _vD.set(0, 0, 1); sp = 0; } else _vD.multiplyScalar(1 / sp);
      _vF.set(px - x, py - y, pz - z);
      if (_vF.lengthSq() < 1e-8) _vF.set(0, 0, 1); else _vF.normalize();
      _vR.crossVectors(_vD, _vF);
      if (_vR.lengthSq() < 1e-8) { _vR.crossVectors(_vD, _WUP); if (_vR.lengthSq() < 1e-8) _vR.crossVectors(_vD, _WX); }
      _vR.normalize();
      _vU.crossVectors(_vR, _vD).normalize();
      const size = this.size[i] * this._sizeScale;
      const length = size * (1.7 + Math.min(2.4, sp * 0.03));
      _vR.multiplyScalar(size);
      _vD.multiplyScalar(length);
      _mat4.makeBasis(_vR, _vD, _vU);
      _mat4.setPosition(x, y, z);
      mesh.setMatrixAt(i, _mat4);

      // Bright core; brightens slightly as it nears the end of its flight.
      const t = lf / this.maxLife[i];
      const f = 0.75 + 0.25 * (1 - t);
      _color.setRGB(this.cr[i] * f, this.cg[i] * f, this.cb[i] * f);
      mesh.setColorAt(i, _color);
      i++;
    }
    mesh.count = this.live;
    if (this.live > 0) {
      const im = mesh.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this.live * 16); im.needsUpdate = true;
      const ic = mesh.instanceColor;
      ic.clearUpdateRanges?.(); ic.addUpdateRange?.(0, this.live * 3); ic.needsUpdate = true;
    }
  }

  dispose() {
    if (this.mesh) { this.scene.remove(this.mesh); this.mesh.geometry.dispose(); this.mesh.dispose(); this.mesh = null; }
    if (this.material) { this.material.dispose(); this.material = null; }
    if (this._ownTex && this._tex) { this._tex.dispose(); this._tex = null; }
  }
}

export { EnemyProjectiles };

// =============================================================================
// EffectsManager — public facade.
// =============================================================================
export class EffectsManager {
  constructor(scene, opts = {}) {
    if (!scene) throw new Error('EffectsManager: scene is required');
    this.scene = scene;
    this.qm = opts.qualityManager || qualityManager;
    this.audio = opts.audio || null;
    this._ground = (typeof opts.terrainSampler === 'function') ? opts.terrainSampler : null;

    const p = (this.qm && this.qm.params) || {};
    this.maxParticles = p.maxParticles || 500;
    const aniso = p.anisotropy || 4;

    this._glowTex = makeGlowTexture();
    this._smokeTex = makeSmokeTexture();
    this._splatTex = makeSplatTexture();
    this._ringTex = makeRingTexture();
    for (const t of [this._glowTex, this._smokeTex, this._splatTex, this._ringTex]) if (t) t.anisotropy = aniso;

    const addBase = {
      map: this._glowTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    };
    this._spriteMat = new THREE.MeshBasicMaterial(addBase);
    this._sparkMat = new THREE.MeshBasicMaterial({ ...addBase });
    this._tracerMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, side: THREE.DoubleSide,
    });
    this._smokeMat = patchInstanceOpacity(new THREE.MeshBasicMaterial({
      map: this._smokeTex, transparent: true, blending: THREE.NormalBlending,
      depthWrite: false, depthTest: true, color: 0xffffff,
    }));
    this._debrisMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, metalness: 0.2, roughness: 0.7,
    });
    this._decalMat = patchInstanceOpacity(new THREE.MeshBasicMaterial({
      map: this._splatTex, transparent: true, blending: THREE.NormalBlending,
      depthWrite: false, depthTest: true, color: 0xffffff,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    }));
    this._ringMat = new THREE.MeshBasicMaterial({
      map: this._ringTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
      side: THREE.DoubleSide,
    });

    this._sprites = new ParticleField(scene, this._spriteMat, this.maxParticles, { streak: false });
    this._sparks = new ParticleField(scene, this._sparkMat, this.maxParticles, { streak: true });
    this._smoke = new ParticleField(scene, this._smokeMat, this._smokeCap(this.maxParticles), { alpha: true });
    this._tracers = new TracerField(scene, this._tracerCap(this.maxParticles), this._tracerMat);
    this._debris = new DebrisField(scene, this._debrisCap(this.maxParticles), this._debrisMat);
    this._decals = new DecalField(scene, 64, this._decalMat);
    this._rings = new ShockRingField(scene, this._ringMat, 36);   // shock / telegraph / impact rings (own small cap)
    // Lingering ground fire (additive flame licks). HIGH/ULTRA-only richness:
    // the mesh is hidden + empty on MEDIUM/LOW, so it costs zero there.
    this._fireMat = new THREE.MeshBasicMaterial({
      map: this._glowTex, transparent: true, blending: THREE.AdditiveBlending,
      depthWrite: false, depthTest: true, toneMapped: false, color: 0xffffff,
    });
    this._fire = new FireField(scene, this._fireMat, 36);

    const tier = p.tier || 'medium';
    const useLights = (opts.explosionLights == null)
      ? (tier === 'high' || tier === 'ultra')
      : !!opts.explosionLights;
    this._lights = new LightPool(scene, 2, useLights);
    this._elite = new EliteAura(scene, 16, this._glowTex);   // persistent elite/boss markers

    this._cx = 0; this._cy = 0; this._cz = 0;
    this._effCap = this.maxParticles;   // live cap (tier-trimmed each frame)
    this._sizeMul = 1;
    this._tierName = tier;              // cached tier (refreshed each update) for cheap gating

    this._unsub = (this.qm && typeof this.qm.onChange === 'function')
      ? this.qm.onChange(() => this._syncQuality())
      : null;
  }

  /** Optional: terrain height fn so debris/casings bounce on the real ground. */
  setGroundSampler(fn) { this._ground = (typeof fn === 'function') ? fn : null; }

  _tracerCap(mp) { return Math.min(64, Math.max(16, (mp / 8) | 0)); }
  _smokeCap(mp) { return Math.max(48, (mp * 0.5) | 0); }
  _debrisCap(mp) { return Math.min(160, Math.max(48, (mp * 0.25) | 0)); }

  _groundAt(x, z, fallbackY) {
    if (this._ground) { const g = this._ground(x, z); if (g != null) return g; }
    return fallbackY;
  }

  /** Total live across the particle pools — clamped to the live effective cap
   *  (lowered on MEDIUM/LOW for fill-rate relief; full on HIGH/ULTRA). */
  _budget() {
    return this._effCap - (this._sprites.live + this._sparks.live + this._smoke.live + this._tracers.live + this._debris.live);
  }

  _syncQuality() {
    const p = (this.qm && this.qm.params) || {};
    const mp = p.maxParticles || this.maxParticles;
    if (mp !== this.maxParticles) {
      this.maxParticles = mp;
      this._sprites.resize(mp);
      this._sparks.resize(mp);
      this._smoke.resize(this._smokeCap(mp));
      const tc = this._tracerCap(mp);
      if (tc > this._tracers.capacity) { this._tracers.dispose(); this._tracers = new TracerField(this.scene, tc, this._tracerMat); }
      const dc = this._debrisCap(mp);
      if (dc > this._debris.capacity) { this._debris.dispose(); this._debris = new DebrisField(this.scene, dc, this._debrisMat); }
    }
    const aniso = p.anisotropy;
    if (aniso) for (const t of [this._glowTex, this._smokeTex, this._splatTex, this._ringTex]) if (t) t.anisotropy = aniso;
  }

  // ---------------------------------------------------------------------------
  update(dt, cameraPos) {
    if (!(dt > 0)) dt = 0;
    if (dt > 0.1) dt = 0.1;
    if (cameraPos) { this._cx = cameraPos.x; this._cy = cameraPos.y; this._cz = cameraPos.z; }

    const params = (this.qm && this.qm.params) || {};
    const mp = params.maxParticles;
    if (mp && mp !== this.maxParticles) this._syncQuality();

    // Tier fill-rate trim: fewer + smaller additive particles on MEDIUM/LOW;
    // HIGH/ULTRA stay full/rich. (A54 is fill-rate bound — additive overdraw hurts.)
    const tier = params.tier || 'medium';
    const capMul  = tier === 'low' ? 0.55 : tier === 'medium' ? 0.72 : 1;
    this._sizeMul = tier === 'low' ? 0.72 : tier === 'medium' ? 0.84 : 1;
    this._effCap = Math.max(40, Math.round(this.maxParticles * capMul));
    this._sprites.setSizeScale(this._sizeMul);
    this._sparks.setSizeScale(this._sizeMul);
    this._smoke.setSizeScale(tier === 'high' || tier === 'ultra' ? 1 : Math.min(1, this._sizeMul + 0.08));
    // Shock rings keep their (gameplay-defined) radius but fade their additive
    // brightness on MEDIUM/LOW to keep overdraw cheap on the A54.
    this._rings.setOpacityScale(tier === 'low' ? 0.6 : tier === 'medium' ? 0.8 : 1);
    this._tierName = tier;
    // Lingering fire is a HIGH/ULTRA richness layer: hide the mesh entirely on the
    // lean target so it is never projected/drawn (it also never gets spawned into).
    if (this._fire) this._fire.mesh.visible = (tier === 'high' || tier === 'ultra');

    this._sprites.update(dt, this._cx, this._cy, this._cz);
    this._sparks.update(dt, this._cx, this._cy, this._cz);
    this._smoke.update(dt, this._cx, this._cy, this._cz);
    this._tracers.update(dt);
    this._debris.update(dt);
    this._decals.update(dt);
    this._rings.update(dt, this._cx, this._cy, this._cz);
    this._fire.update(dt, this._cx, this._cy, this._cz);
    this._lights.update(dt);
    this._elite.update(dt);
  }

  // ---------------------------------------------------------------------------
  // Low-level smoke puff (alpha pool). r,g,b = tint, peak = max opacity.
  // ---------------------------------------------------------------------------
  _smokePuff(x, y, z, vx, vy, vz, life, s0, s1, r, g, b, peak, grav, drag) {
    return this._smoke.spawn(x, y, z, vx, vy, vz, life, s0, s1, r, g, b, grav, drag, peak, 0);
  }

  // ---------------------------------------------------------------------------
  // Emitters (all clamp against the live budget; safe to spam)
  // ---------------------------------------------------------------------------
  muzzleFlash(pos, dir) {
    let b = this._budget();
    if (b <= 0) return;
    _vD.set(dir ? dir.x : 0, dir ? dir.y : 0, dir ? dir.z : -1);
    if (_vD.lengthSq() < 1e-8) _vD.set(0, 0, -1);
    _vD.normalize();
    const dx = _vD.x, dy = _vD.y, dz = _vD.z;

    if (this._sprites.spawn(pos.x + dx * 0.15, pos.y + dy * 0.15, pos.z + dz * 0.15,
      0, 0, 0, 0.05, 0.55, 0.95, 1.0, 0.86, 0.55, 0, 0, 0.6, 0)) b--;

    const nSparks = Math.min(b, 5);
    for (let k = 0; k < nSparks; k++) {
      const spd = rnd(9, 18);
      this._sparks.spawn(pos.x + dx * 0.2, pos.y + dy * 0.2, pos.z + dz * 0.2,
        dx * spd + rr() * 3, dy * spd + rr() * 3 + 1, dz * spd + rr() * 3,
        rnd(0.05, 0.11), 0.05, 0.015, 1.0, 0.78, 0.4, 14, 2.2, 0, 1.0);
      b--;
    }
    // Lingering grey muzzle smoke (alpha, rises and drifts ~0.8s).
    if (b > 0) {
      this._smokePuff(pos.x + dx * 0.35, pos.y + dy * 0.35, pos.z + dz * 0.35,
        dx * 1.4, dy * 1.4 + 0.5, dz * 1.4, rnd(0.6, 0.9), 0.18, 0.7,
        0.30, 0.29, 0.30, 0.4, -1.2, 1.1);
    }
  }

  // power scales the burst with damage dealt (1 = normal hit).
  impactSpark(pos, dir, kind, power = 1) {
    let b = this._budget();
    if (b <= 0) return;
    const pw = Math.max(0.5, Math.min(2.5, power || 1));
    const sz = Math.sqrt(pw);           // size multiplier for the flash sprite
    const spm = 0.85 + 0.3 * pw;        // speed multiplier (bigger spray on big hits)
    _vD.set(dir ? dir.x : 0, dir ? dir.y : 1, dir ? dir.z : 0);
    if (_vD.lengthSq() < 1e-8) _vD.set(0, 1, 0);
    _vD.normalize();
    const dx = _vD.x, dy = _vD.y, dz = _vD.z;

    if (kind === 'organic') {
      // Snappy hot-white core flash (very brief) for the moment of impact.
      if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
        0.06, 0.16 * sz, 0.52 * sz, 1.0, 0.85, 0.72, 0, 0, 0.5, 0)) b--;
      // Wet red spray puff that drifts back toward the shooter.
      if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z,
        dx * 1.5, dy * 1.5 + 0.5, dz * 1.5, 0.34, 0.2 * sz, 0.7 * sz,
        0.52, 0.05, 0.05, 9, 1.0, 0.8, 0)) b--;
      const n = Math.min(b, Math.round(7 * pw));
      for (let k = 0; k < n; k++) {
        const spd = rnd(2.5, 7.5) * spm;
        this._sparks.spawn(pos.x, pos.y, pos.z,
          dx * spd + rr() * 2.5, dy * spd + rr() * 2.5 + 1, dz * spd + rr() * 2.5,
          rnd(0.18, 0.42), 0.055, 0.02, 0.55, 0.06, 0.05, 16, 0.8, 0, 0.85 * sz);
        b--;
      }
      // Big hits throw a brief dark-red blood mist (alpha; reads as a gory burst).
      if (pw > 1.3 && b > 0) {
        this._smokePuff(pos.x, pos.y, pos.z, dx * 0.8, dy * 0.8 + 0.4, dz * 0.8,
          rnd(0.35, 0.6), 0.18 * sz, 0.72 * sz, 0.22, 0.03, 0.03, 0.5, 0.4, 1.4);
        b--;
      }
    } else if (kind === 'metal') {
      // Bright hot core + a sharper, faster spark fan.
      if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
        0.05, 0.16 * sz, 0.36 * sz, 1.0, 0.95, 0.78, 0, 0, 0.55, 0)) b--;
      const n = Math.min(b, Math.round(10 * pw));
      for (let k = 0; k < n; k++) {
        const spd = rnd(6, 16) * spm;
        this._sparks.spawn(pos.x, pos.y, pos.z,
          dx * spd + rr() * 6, dy * spd + rr() * 6 + 2, dz * spd + rr() * 6,
          rnd(0.1, 0.3), 0.055, 0.012, 1.0, 0.74, 0.34, 17, 1.4, 0, 1.25 * sz);
        b--;
      }
      // HIGH/ULTRA punch: a crisp camera-facing impact ring on strong hits.
      if (pw >= 1.6 && (this._tierName === 'high' || this._tierName === 'ultra')) {
        this.shockRing(pos, 0.7 + 0.55 * pw, 1.0, 0.9, 0.72, { flat: false, life: 0.16, peak: 0.85, r0: 0.08, fp: 1.4 });
      }
    } else if (kind === 'ground') {
      const n = Math.min(b, Math.round(3 * pw));
      for (let k = 0; k < n; k++) {
        this._smokePuff(pos.x + rr() * 0.2, pos.y, pos.z + rr() * 0.2,
          dx * 1.2 + rr(), 0.7 + Math.random(), dz * 1.2 + rr(),
          rnd(0.5, 0.8), 0.22 * sz, 1.0 * sz, 0.55, 0.47, 0.34, 0.45, -0.6, 1.0);
        b--;
      }
    } else { // 'energy'
      if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
        0.12, 0.18 * sz, 0.46 * sz, 0.5, 0.9, 1.0, 0, 0, 0.7, 0)) b--;
      // Quick near-white flash core for snap.
      if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
        0.05, 0.12 * sz, 0.3 * sz, 0.85, 0.95, 1.0, 0, 0, 0.5, 0)) b--;
      const n = Math.min(b, Math.round(8 * pw));
      for (let k = 0; k < n; k++) {
        const spd = rnd(5, 13) * spm;
        const violet = Math.random() < 0.5;
        this._sparks.spawn(pos.x, pos.y, pos.z,
          dx * spd + rr() * 5, dy * spd + rr() * 5, dz * spd + rr() * 5,
          rnd(0.12, 0.32), 0.06, 0.02,
          violet ? 0.6 : 0.25, violet ? 0.25 : 0.85, 1.0, 0, 2.2, 0, 1.0);
        b--;
      }
      // HIGH/ULTRA punch: a crisp camera-facing energy ring on strong hits.
      if (pw >= 1.6 && (this._tierName === 'high' || this._tierName === 'ultra')) {
        this.shockRing(pos, 0.7 + 0.55 * pw, 0.55, 0.85, 1.0, { flat: false, life: 0.17, peak: 0.85, r0: 0.08, fp: 1.4 });
      }
    }
  }

  explosion(pos, scale = 1) {
    let b = this._budget();
    if (b <= 0) return;
    const s = Math.max(0.4, scale);

    // Punchy hot-white flash core (very brief) — the initial detonation "crack".
    if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
      0.07, 0.5 * s, 1.4 * s, 1.0, 0.98, 0.92, 0, 0, 0.7, 0)) b--;

    // Additive fireball core + fire puffs.
    if (b > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
      0.1, 0.35 * s, 1.1 * s, 1.0, 0.95, 0.75, -1.5, 0.5, 0.8, 0)) b--;
    const nFire = Math.min(b, 3);
    for (let k = 0; k < nFire; k++) {
      this._sprites.spawn(pos.x + rr() * 0.4 * s, pos.y + rr() * 0.3 * s, pos.z + rr() * 0.4 * s,
        rr() * 2, rnd(0.5, 2), rr() * 2, rnd(0.3, 0.5), 0.4 * s, 1.7 * s,
        1.0, 0.55, 0.22, -2.0, 0.6, 0.9, 0);
      b--;
    }
    // ALPHA smoke plume (rises, billows, slow fade).
    const nSmoke = Math.min(b, 5);
    for (let k = 0; k < nSmoke; k++) {
      this._smokePuff(pos.x + rr() * 0.5 * s, pos.y + rnd(0.2, 0.9) * s, pos.z + rr() * 0.5 * s,
        rr() * 1.0, rnd(1.0, 2.2), rr() * 1.0, rnd(1.4, 2.4), 0.6 * s, 3.0 * s,
        0.10, 0.095, 0.09, rnd(0.5, 0.7), -1.1, 0.6);
      b--;
    }
    // Additive debris sparks.
    const nDeb = Math.min(b, 10);
    for (let k = 0; k < nDeb; k++) {
      const spd = rnd(6, 20) * Math.sqrt(s);
      this._sparks.spawn(pos.x, pos.y, pos.z,
        rr() * spd, Math.random() * spd + 2, rr() * spd,
        rnd(0.3, 0.7), 0.06 * s, 0.015, 1.0, 0.55, 0.2, 18, 1.0, 0, 1.4);
      b--;
    }
    // Chunky shrapnel for larger blasts.
    if (s > 0.8) this.debris(pos, s, 'metal');

    // Big blasts (dreadnoughts / huge units): offset secondary fireballs for a
    // multi-point, screen-worthy explosion.
    if (s > 3) {
      for (let k = 0; k < 3 && b > 0; k++) {
        this._sprites.spawn(pos.x + rr() * 1.6 * s, pos.y + rnd(0.4, 1.6) * s, pos.z + rr() * 1.6 * s,
          rr() * 2, rnd(1, 3), rr() * 2, rnd(0.28, 0.5), 0.45 * s, 1.5 * s,
          1.0, 0.6, 0.25, -1.6, 0.6, 0.9, 0);
        b--;
      }
    }

    // Crisp shock rings + embers (own cap / budget-gated): a sharp ground edge
    // always, an air flash ring + warm embers only on HIGH/ULTRA (pure richness).
    this.shockRing(pos, 2.2 * s, 1.0, 0.86, 0.55, { life: 0.32 + 0.05 * s, peak: 0.95 });
    const rich = this._tierName === 'high' || this._tierName === 'ultra';
    if (rich) {
      this.shockRing(pos, 1.35 * s, 1.0, 0.92, 0.72, { flat: false, life: 0.18, peak: 0.9, r0: 0.2 * s });
      this._embers(pos.x, pos.y, pos.z, Math.round(2 + s), s, true);
      // Bigger blasts leave a patch of lingering, flickering ground fire.
      if (s > 1.2) this.groundFire(pos, Math.min(2.2, s), Math.min(6, Math.round(1 + s)));
    }
    if (s > 2.2) this.shockRing(pos, 3.4 * s, 1.0, 0.7, 0.4, { life: 0.52, peak: 0.78, r0: 0.6 * s });

    this._lights.request(pos.x, pos.y + 1, pos.z, 0xffa84d, 6 * s, 0.18, 9 * s);
  }

  // Ground dust shockwave ring — adds weight to large-unit deaths. Now backed by
  // a crisp additive shock RING (the sharp leading edge) over the dust volume.
  shockwave(pos, radius = 3) {
    let b = this._budget();
    if (b <= 0) { this.shockRing(pos, radius * 1.25, 0.62, 0.58, 0.5, { life: 0.42, peak: 0.65, r0: radius * 0.32 }); return; }
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    const n = Math.min(b, 8);
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2;
      const sx = Math.cos(a), sz = Math.sin(a);
      this._smokePuff(pos.x + sx * radius * 0.4, gy + 0.12, pos.z + sz * radius * 0.4,
        sx * radius * 1.3, 0.4, sz * radius * 1.3,
        rnd(0.6, 0.95), radius * 0.3, radius * 1.2, 0.55, 0.5, 0.42, 0.5, 0.2, 1.5);
      b--;
    }
    // Crisp expanding edge over the dust (own cap, doesn't touch the budget).
    this.shockRing(pos, radius * 1.25, 0.62, 0.58, 0.5, { life: 0.42, peak: 0.7, r0: radius * 0.32 });
  }

  // ---------------------------------------------------------------------------
  // Shock RINGS — crisp additive expanding rings. Pooled in ShockRingField with
  // its own small cap (outside the particle budget). Default ground-aligned.
  //   opts: { flat, life, peak, r0, fp }
  // ---------------------------------------------------------------------------
  shockRing(pos, radius = 4, r = 1.0, g = 0.85, b = 0.55, opts = {}) {
    if (!this._rings) return;
    const flat = opts.flat !== false;                // default: ground-aligned
    const y = flat ? this._groundAt(pos.x, pos.z, pos.y) + 0.06 : (pos.y != null ? pos.y : 0);
    const r0 = opts.r0 != null ? opts.r0 : Math.max(0.25, radius * 0.22);
    const life = opts.life != null ? opts.life : 0.4;
    const peak = opts.peak != null ? opts.peak : 0.9;
    const fp = opts.fp != null ? opts.fp : 1.6;
    this._rings.spawn(pos.x, y, pos.z, r0, radius, life, r, g, b, peak, flat, fp);
  }

  // Elite/boss ATTACK telegraph — a readable expanding warning ring (and, on
  // HIGH/ULTRA, a trailing inner ring) on the ground under the charging unit.
  // Callers fire this once on the wind-up frame, distance-gated + near only.
  telegraph(pos, radius = 3, r = 1.0, g = 0.45, b = 0.2, opts = {}) {
    if (!this._rings) return;
    const life = opts.life != null ? opts.life : 0.5;
    this.shockRing(pos, radius, r, g, b, { flat: true, life, peak: 1.0, r0: radius * 0.16, fp: 1.2 });
    if (this._tierName === 'high' || this._tierName === 'ultra') {
      this.shockRing(pos, radius * 0.6, r, g, b, { flat: true, life: life * 0.82, peak: 0.7, r0: radius * 0.05, fp: 1.5 });
    }
  }

  // Elite/boss attack CHARGE-UP burst at the strike point: a hot, swelling core +
  // a fan of sparks gathering INWARD, so a committed strike reads as gathering
  // power (complements the ground telegraph ring). Pooled + budget-gated; callers
  // fire it once on the wind-up frame, near + distance-gated. r,g,b are linear.
  chargeUp(pos, scale = 1, r = 1.0, g = 0.5, b = 0.2) {
    let bud = this._budget();
    if (bud <= 0) return;
    const s = Math.max(0.4, scale);
    // Swelling tinted core (grows over its short life) + a hot-white inner pop.
    if (bud > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
      0.22, 0.12 * s, 0.95 * s, r, g, b, 0, 0, 0.6, 0)) bud--;
    if (bud > 0 && this._sprites.spawn(pos.x, pos.y, pos.z, 0, 0, 0,
      0.15, 0.06 * s, 0.42 * s, 1.0, 0.96, 0.9, 0, 0, 0.7, 0)) bud--;
    // Sparks converging from a ring toward the center (drawn-in, not blown-out).
    const n = Math.min(bud, 9);
    for (let k = 0; k < n; k++) {
      const a = (k / Math.max(1, n)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      const rad = 1.5 * s;
      this._sparks.spawn(pos.x + cx * rad, pos.y + rnd(0.1, 1.2) * s, pos.z + cz * rad,
        -cx * 6 * s, rnd(-0.5, 1.5), -cz * 6 * s, rnd(0.16, 0.3), 0.055, 0.02, r, g, b, 1.5, 1.2, 0, 1.0 * s);
      bud--;
    }
    // HIGH/ULTRA: a tight contracting ring underscores the gather (own cap).
    if (this._tierName === 'high' || this._tierName === 'ultra') {
      this.shockRing(pos, 1.7 * s, r, g, b, { flat: false, life: 0.2, peak: 0.85, r0: 0.6 * s, fp: 1.3 });
    }
  }

  // A few slow, warm (or energy-tinted) glowing embers that lift + flicker out.
  // Additive sprites; budget-gated. HIGH/ULTRA only (richness, not readability).
  _embers(x, y, z, count, scale = 1, warm = true) {
    let b = this._budget();
    if (b <= 0) return;
    const n = Math.min(b, count | 0);
    for (let k = 0; k < n; k++) {
      const ang = Math.random() * Math.PI * 2;
      const sp = rnd(0.4, 1.8) * scale;
      const r = warm ? 1.0 : 0.55;
      const g = warm ? rnd(0.5, 0.78) : 0.85;
      const bl = warm ? rnd(0.16, 0.3) : 1.0;
      this._sprites.spawn(
        x + rr() * 0.4 * scale, y + rnd(0.1, 0.6) * scale, z + rr() * 0.4 * scale,
        Math.cos(ang) * sp, rnd(1.5, 3.2) * scale, Math.sin(ang) * sp,
        rnd(0.5, 0.95), 0.12 * scale, 0.02 * scale, r, g, bl, 3.0, 0.5, 2.6, 0);
      b--;
    }
  }

  // ONE rising ember/heat wisp for a LIVING boss/elite so it reads as smoldering
  // and dangerous. Budget-gated; the caller rate-limits + distance-gates it.
  emberTrail(pos, r = 1.0, g = 0.55, b = 0.22, intensity = 1) {
    if (this._budget() <= 0) return;
    const it = Math.max(0.2, intensity);
    this._sprites.spawn(
      pos.x + rr() * 0.3, pos.y + rr() * 0.3, pos.z + rr() * 0.3,
      rr() * 0.4, rnd(0.8, 1.8) * it, rr() * 0.4,
      rnd(0.5, 0.9), 0.11, 0.02, r, g, b, 2.6, 0.5, 2.4, 0);
  }

  // Chunky gibs/shrapnel that bounce once and shrink out.
  debris(pos, scale = 1, kind = 'metal') {
    let b = this._budget();
    if (b <= 0) return;
    const s = Math.max(0.4, scale);
    const n = Math.min(b, Math.round(4 + s * 4));
    const gy = this._groundAt(pos.x, pos.z, pos.y - 2.0);
    const organic = kind === 'organic';
    for (let k = 0; k < n; k++) {
      const spd = rnd(3, 9) * Math.sqrt(s);
      const r = organic ? rnd(0.32, 0.5) : rnd(0.28, 0.42);
      const g = organic ? rnd(0.03, 0.07) : rnd(0.28, 0.42);
      const bl = organic ? rnd(0.03, 0.06) : rnd(0.3, 0.46);
      this._debris.spawn(pos.x + rr() * 0.3 * s, pos.y + rnd(0, 0.5) * s, pos.z + rr() * 0.3 * s,
        rr() * spd, Math.random() * spd + 2, rr() * spd,
        rnd(1.0, 1.8), (organic ? 0.16 : 0.12) * s, r, g, bl, gy);
      b--;
    }
  }

  // Consolidated big/elite DEATH burst: a tight gib/shrapnel shower PLUS a low
  // outward dust ring kicked along the ground. Pooled + budget-gated, so it is
  // safe to fire once per big/elite/boss kill. kind: 'organic' | 'metal'.
  deathBurst(pos, scale = 1, kind = 'metal') {
    if (this._budget() <= 0) return;
    const s = Math.max(0.5, scale);
    const organic = kind === 'organic';
    // Chunky gibs reuse the pooled debris field (it re-checks the budget itself).
    this.debris(pos, s, organic ? 'organic' : 'metal');
    // Low, fast ground dust ring radiating from the impact point.
    let b = this._budget();
    if (b <= 0) return;
    const gy = this._groundAt(pos.x, pos.z, pos.y - 1.0);
    const ring = Math.min(b, organic ? 5 : 6);
    for (let k = 0; k < ring; k++) {
      const a = (k / Math.max(1, ring)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      this._smokePuff(pos.x + cx * 0.4 * s, gy + 0.1, pos.z + cz * 0.4 * s,
        cx * s * 1.6, 0.5, cz * s * 1.6, rnd(0.5, 0.85), 0.3 * s, 1.3 * s,
        organic ? 0.34 : 0.5, organic ? 0.3 : 0.46, organic ? 0.26 : 0.4, 0.5, 0.3, 1.4);
      b--;
      if (b <= 0) break;
    }
    // Crisp shock-ring edge over the dust (own cap). Warm/metal for mechs, dark
    // red for gibbed organics; energy embers up close on HIGH/ULTRA.
    this.shockRing(pos, (organic ? 1.5 : 1.9) * s, organic ? 0.6 : 0.75, organic ? 0.34 : 0.6, organic ? 0.3 : 0.5,
      { life: 0.4, peak: 0.78, r0: 0.3 * s });
    if (this._tierName === 'high' || this._tierName === 'ultra') {
      this._embers(pos.x, pos.y, pos.z, Math.round(1 + s), s, !organic ? false : true);
    }
  }

  // Lingering ground FIRE — a cluster of flickering flame licks that burn down
  // over ~1-2s where a sizeable blast / boss landed. HIGH/ULTRA only (self-gated,
  // so callers can fire it unconditionally); sits in the FireField's own small
  // cap, OUTSIDE the particle budget. r,g,b default to a warm fire tint.
  groundFire(pos, scale = 1, count = 4, r = 1.0, g = 0.55, b = 0.18) {
    if (!this._fire) return;
    if (this._tierName !== 'high' && this._tierName !== 'ultra') return;
    const s = Math.max(0.4, scale);
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    let n = (count | 0);
    const room = this._fire.capacity - this._fire.live;
    if (n > room) n = room;
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const rad = Math.random() * 0.6 * s;
      this._fire.spawn(
        pos.x + Math.cos(a) * rad, gy + 0.08, pos.z + Math.sin(a) * rad,
        rnd(0.5, 1.05) * s, rnd(1.0, 2.1),
        r, g * rnd(0.85, 1.12), b * rnd(0.7, 1.3));
    }
    // Warm hot-coal base glow flat on the ground so the flames sit in a pool of
    // light (one additive sprite, budget-gated). Sells the fire as grounded.
    let bud = this._budget();
    if (bud > 0 && n > 0 && this._sprites.spawn(
      pos.x, gy + 0.07, pos.z, 0, 0, 0, rnd(0.7, 1.1),
      0.9 * s, 1.5 * s, r, g * 0.5, b * 0.4, 0, 0, 0.9, 0)) bud--;
    // Lazy dark smoke rising off the burning patch (reuses the alpha smoke pool →
    // no new draw call). Lingering fires now breathe a slow column of soot.
    const smk = Math.min(bud, Math.max(1, n >> 1));
    for (let k = 0; k < smk; k++) {
      const a = Math.random() * Math.PI * 2;
      const rad = Math.random() * 0.5 * s;
      this._smokePuff(
        pos.x + Math.cos(a) * rad, gy + 0.5 * s, pos.z + Math.sin(a) * rad,
        rr() * 0.3, rnd(0.8, 1.6), rr() * 0.3,
        rnd(1.1, 1.9), 0.4 * s, 1.7 * s, 0.085, 0.075, 0.07, rnd(0.32, 0.52), -0.5, 0.7);
    }
  }

  // Electric EMP NOVA — a tech-death flourish: a fast bright nova ring + a flat
  // ground ring + a fan of radial lightning arcs (REUSING the tracer pool → no
  // new draw call) + a few outward energy sparks + one short blue flash light.
  // HIGH/ULTRA only (self-gated). r,g,b are linear (default electric cyan).
  empBurst(pos, scale = 1, r = 0.5, g = 0.85, b = 1.0) {
    if (this._tierName !== 'high' && this._tierName !== 'ultra') return;
    const s = Math.max(0.5, scale);
    const cy = pos.y;
    // Bright camera-facing nova ring + a flat ground discharge ring.
    this.shockRing(pos, 1.8 * s, r, g, b, { flat: false, life: 0.22, peak: 0.95, r0: 0.18 * s, fp: 1.3 });
    this.shockRing(pos, 2.5 * s, r, g, b, { life: 0.34, peak: 0.72, r0: 0.32 * s });
    // Radial lightning arms leaping outward from the core.
    const arms = 5;
    for (let k = 0; k < arms; k++) {
      const a = (k / arms) * Math.PI * 2 + Math.random() * 0.5;
      _vMid.set(pos.x, cy, pos.z);
      _vScale.set(pos.x + Math.cos(a) * 2.3 * s, cy + rnd(-0.4, 1.5) * s, pos.z + Math.sin(a) * 2.3 * s);
      this.arc(_vMid, _vScale, r, g, b, { segments: 4, width: 0.06, life: 0.1, jitter: 0.6 });
    }
    // A few outward energy sparks for grit (budget-gated).
    let bud = this._budget();
    const n = Math.min(bud, 8);
    for (let k = 0; k < n; k++) {
      const a = Math.random() * Math.PI * 2;
      const sp = rnd(5, 12) * s;
      this._sparks.spawn(pos.x, cy + 0.2, pos.z,
        Math.cos(a) * sp, rnd(1, 4), Math.sin(a) * sp,
        rnd(0.12, 0.3), 0.06, 0.02, r, g, b, 2, 1.5, 0, 1.0);
    }
    this._lights.request(pos.x, cy + 0.5, pos.z, 0x66ccff, 4 * s, 0.14, 8 * s);
  }

  // One dark, slowly-rising SMOKE wisp (alpha pool) for damaged machines /
  // smoldering wreckage. Budget-gated; callers rate-limit + distance-gate.
  // r,g,b = dark tint (default sooty grey).
  smokeWisp(pos, r = 0.17, g = 0.16, b = 0.16, scale = 1, rise = 1) {
    if (this._budget() <= 0) return;
    const s = Math.max(0.3, scale);
    this._smokePuff(
      pos.x + rr() * 0.2 * s, pos.y, pos.z + rr() * 0.2 * s,
      rr() * 0.3, rnd(0.5, 1.0) * rise, rr() * 0.3,
      rnd(0.7, 1.1), 0.2 * s, 0.9 * s, r, g, b, rnd(0.45, 0.65), -0.6, 1.0);
  }

  // Wounded-ORGANIC battle damage: a small dark droplet of blood / ichor that
  // falls (gravity) and fades — reuses the alpha smoke pool, so it adds NO new
  // draw call. The droplet barely grows (reads as fluid, not a puff). Budget-
  // gated; callers rate-limit + near/distance-gate. r,g,b = dark fluid tint
  // (default crimson). The organic counterpart to smokeWisp (machine smoke).
  bleed(pos, r = 0.30, g = 0.03, b = 0.03, scale = 1) {
    if (this._budget() <= 0) return;
    const s = Math.max(0.3, scale);
    // Small, fast-falling, near-constant-size droplet (grav pulls it down hard).
    this._smokePuff(
      pos.x + rr() * 0.2 * s, pos.y, pos.z + rr() * 0.2 * s,
      rr() * 0.5, rnd(-0.3, -1.1), rr() * 0.5,
      rnd(0.4, 0.65), 0.11 * s, 0.17 * s, r, g, b, rnd(0.55, 0.8), 2.4, 0.15);
  }

  // ---------------------------------------------------------------------------
  // Composite TELEGRAPHS / IMPACTS for the new behaviors (ranged volleys,
  // summoners, support healers, mini-boss slams). Thin wrappers over the pooled
  // rings / sparks / smoke / debris, so they stay budget-safe and self-gate the
  // HIGH/ULTRA extras. All are safe to spam (each re-checks the live budget).
  // ---------------------------------------------------------------------------

  // Summoner conjure: a ground summon-circle telegraph + a rising mote column +
  // a brief light, so an incoming reinforcement wave reads clearly. r,g,b linear.
  summonPortal(pos, scale = 1, r = 0.45, g = 1.0, b = 0.55) {
    const s = Math.max(0.5, scale);
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    _vProj.set(pos.x, gy, pos.z);
    this.shockRing(_vProj, 2.0 * s, r, g, b, { flat: true, life: 0.6, peak: 1.0, r0: 0.4 * s, fp: 1.2 });
    if (this._tierName === 'high' || this._tierName === 'ultra') {
      this.shockRing(_vProj, 1.2 * s, r, g, b, { flat: true, life: 0.5, peak: 0.7, r0: 0.15 * s, fp: 1.4 });
    }
    let bud = this._budget();
    if (bud > 0 && this._sprites.spawn(pos.x, gy + 0.6 * s, pos.z, 0, 0, 0,
      0.4, 0.3 * s, 1.4 * s, r, g, b, 0, 0, 0.7, 0)) bud--;
    const n = Math.min(bud, 8);
    for (let k = 0; k < n; k++) {
      const a = (k / Math.max(1, n)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      this._sparks.spawn(pos.x + cx * 1.2 * s, gy + rnd(0, 0.6), pos.z + cz * 1.2 * s,
        -cx * 1.5, rnd(2.5, 5), -cz * 1.5, rnd(0.35, 0.6), 0.06, 0.02, r, g, b, -2.5, 0.7, 0, 1.0);
      bud--;
    }
    this._lights.request(pos.x, gy + 1, pos.z, 0x66ff88, 3 * s, 0.25, 7 * s);
  }

  // Heavy mini-boss SLAM impact: a hard double shock ring + ground dust + a few
  // gibs, with HIGH/ULTRA embers. Reuses shockwave / shockRing / debris. r,g,b
  // linear (default warm).
  groundSlam(pos, radius = 4, r = 1.0, g = 0.7, b = 0.4) {
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    _vProj.set(pos.x, gy, pos.z);
    this.shockwave(_vProj, radius);
    this.shockRing(_vProj, radius * 1.5, r, g, b, { flat: true, life: 0.42, peak: 0.95, r0: radius * 0.25, fp: 1.4 });
    this.shockRing(_vProj, radius * 0.9, 1.0, 0.95, 0.85, { flat: false, life: 0.2, peak: 0.9, r0: radius * 0.15 });
    if (typeof this.debris === 'function') this.debris(_vProj, Math.min(2.4, radius * 0.4), 'metal');
    this._lights.request(pos.x, gy + 1, pos.z, 0xffb060, 4, 0.16, radius * 1.5);
    if (this._tierName === 'high' || this._tierName === 'ultra') this._embers(pos.x, gy, pos.z, Math.round(2 + radius * 0.4), radius * 0.4, true);
  }

  // Support HEAL pulse over an ally: a soft rising ring + gentle motes (reads as
  // restorative). Cheap + budget-gated. r,g,b linear (default warm gold-green).
  healPulse(pos, scale = 1, r = 0.5, g = 1.0, b = 0.6) {
    const s = Math.max(0.4, scale);
    this.shockRing(pos, 1.4 * s, r, g, b, { flat: false, life: 0.4, peak: 0.72, r0: 0.1 * s, fp: 1.6 });
    let bud = this._budget();
    const n = Math.min(bud, 4);
    for (let k = 0; k < n; k++) {
      this._sparks.spawn(pos.x + rr() * 0.4 * s, pos.y - 0.2, pos.z + rr() * 0.4 * s,
        rr() * 0.5, rnd(1.5, 3.0), rr() * 0.5, rnd(0.4, 0.7), 0.05, 0.02, r, g, b, -2.0, 0.6, 0, 0.9 * s);
      bud--;
    }
  }

  // ---------------------------------------------------------------------------
  // Elite/boss markers (persistent, pooled — OUTSIDE the particle budget).
  // Entities acquire a slot when they become elite/boss, position it each frame,
  // and release it on death (see EliteAura).
  // ---------------------------------------------------------------------------
  acquireElite() { return this._elite ? this._elite.acquire() : -1; }
  releaseElite(slot) { if (this._elite) this._elite.release(slot); }
  setElite(slot, x, z, groundY, topY, radius, r, g, b, glow, rank) {
    if (this._elite) this._elite.set(slot, x, z, groundY, topY, radius, r, g, b, glow, rank || 0);
  }

  // ---------------------------------------------------------------------------
  // Spawn entrances (pooled, budget-gated). Callers should distance-gate.
  // ---------------------------------------------------------------------------
  // Alien shimmer / beam-in: a bright additive column + flash core + rising sparkles.
  beamIn(pos, scale = 1, r = 0.5, g = 0.9, b = 1.0) {
    let bud = this._budget();
    if (bud <= 0) return;
    const s = Math.max(0.5, scale);
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    if (this._tracers.live < this._tracers.capacity) {
      this._tracers.spawn(pos.x, gy, pos.z, pos.x, gy + 6 * s, pos.z, 0.4, r, g, b, 0.22 * s);
    }
    if (bud > 0 && this._sprites.spawn(pos.x, gy + 1.4 * s, pos.z, 0, 0, 0,
      0.3, 0.25 * s, 1.3 * s, r, g, b, 0, 0, 0.8, 0)) bud--;
    const n = Math.min(bud, 8);
    for (let k = 0; k < n; k++) {
      this._sparks.spawn(pos.x + rr() * 0.5 * s, gy + rnd(0, 1.5) * s, pos.z + rr() * 0.5 * s,
        rr() * 1.5, rnd(3, 7), rr() * 1.5, rnd(0.3, 0.6), 0.05, 0.02, r, g, b, -2, 0.6, 0, 1.0);
      bud--;
    }
  }

  // Robot assemble-in: a power-on flash + sparks converging INWARD + a bright glint.
  assembleIn(pos, scale = 1) {
    let bud = this._budget();
    if (bud <= 0) return;
    const s = Math.max(0.5, scale);
    const cy = pos.y + 1.0 * s;
    if (bud > 0 && this._sprites.spawn(pos.x, cy, pos.z, 0, 0, 0,
      0.18, 0.25 * s, 0.95 * s, 0.65, 0.85, 1.0, 0, 0, 0.7, 0)) bud--;
    const n = Math.min(bud, 10);
    for (let k = 0; k < n; k++) {
      const a = (k / Math.max(1, n)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      const rad = 1.3 * s;
      this._sparks.spawn(pos.x + cx * rad, cy + rnd(0, 1.2) * s, pos.z + cz * rad,
        -cx * 7, rnd(-1, 2), -cz * 7, rnd(0.16, 0.3), 0.05, 0.02, 0.7, 0.9, 1.0, 3, 1.0, 0, 1.0);
      bud--;
    }
    if (bud > 0) this._sparks.spawn(pos.x, cy, pos.z, rr() * 2, rnd(1, 3), rr() * 2,
      0.2, 0.06, 0.02, 1.0, 0.95, 0.8, 6, 1.0, 0, 1.2);
  }

  // Dinosaur emerge: an upward dust column + an outward ground ring (roar puff).
  emergeDust(pos, scale = 1) {
    let bud = this._budget();
    if (bud <= 0) return;
    const s = Math.max(0.5, scale);
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    const n = Math.min(bud, 7);
    for (let k = 0; k < n; k++) {
      this._smokePuff(pos.x + rr() * 0.6 * s, gy + rnd(0, 0.4), pos.z + rr() * 0.6 * s,
        rr() * 1.5, rnd(1.5, 3.5), rr() * 1.5, rnd(0.7, 1.1), 0.4 * s, 1.9 * s,
        0.5, 0.44, 0.34, rnd(0.6, 0.85), -1.0, 0.8);
      bud--;
    }
    const ring = Math.min(bud, 6);
    for (let k = 0; k < ring; k++) {
      const a = (k / Math.max(1, ring)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      this._smokePuff(pos.x + cx * 0.5 * s, gy + 0.1, pos.z + cz * 0.5 * s,
        cx * s * 2.2, 0.4, cz * s * 2.2, rnd(0.5, 0.85), 0.3 * s, 1.5 * s,
        0.52, 0.46, 0.36, 0.55, 0.2, 1.4);
      bud--;
    }
  }

  // Heavy footfall: a low puff + a flat, fast outward ground ripple. The caller
  // passes a distance-faded `intensity` (and only fires near the player).
  groundRipple(pos, radius = 1, intensity = 1) {
    let bud = this._budget();
    if (bud <= 0) return;
    const it = Math.max(0.1, intensity);
    const r = Math.max(0.4, radius);
    const gy = this._groundAt(pos.x, pos.z, pos.y);
    if (bud > 0) {
      this._smokePuff(pos.x, gy + 0.05, pos.z, rr() * 0.4, rnd(0.2, 0.5) * it, rr() * 0.4,
        rnd(0.45, 0.7), 0.25 * r, 0.95 * r, 0.54, 0.48, 0.38, 0.42 * it, -0.3, 1.2);
      bud--;
    }
    const n = Math.min(bud, it > 0.6 ? 3 : 2);
    const base = Math.random() * Math.PI * 2;
    for (let k = 0; k < n; k++) {
      const a = base + (k / Math.max(1, n)) * Math.PI * 2;
      const cx = Math.cos(a), cz = Math.sin(a);
      this._smokePuff(pos.x + cx * 0.3 * r, gy + 0.04, pos.z + cz * 0.3 * r,
        cx * r * 2.0, 0.15, cz * r * 2.0, rnd(0.35, 0.6), 0.2 * r, 0.95 * r,
        0.55, 0.49, 0.39, 0.36 * it, 0.15, 1.6);
      bud--;
    }
  }

  dustKick(pos, intensity = 1) {
    let b = this._budget();
    if (b <= 0) return;
    const it = Math.max(0.2, intensity);
    const n = Math.min(b, 2 + (it > 0.8 ? 2 : 0));
    for (let k = 0; k < n; k++) {
      this._smokePuff(pos.x + rr() * 0.3, pos.y + 0.05, pos.z + rr() * 0.3,
        rr() * 1.2, rnd(0.3, 0.9), rr() * 1.2,
        rnd(0.6, 0.95), 0.35, 1.2 + it * 0.9, 0.54, 0.47, 0.36, rnd(0.35, 0.5), -0.5, 1.0);
      b--;
    }
  }

  // Light ground dust behind a fast mover (call rate-limited by the caller).
  dustTrail(pos, intensity = 1) {
    if (this._budget() <= 0) return;
    const it = Math.max(0.2, intensity);
    this._smokePuff(pos.x + rr() * 0.2, pos.y + 0.05, pos.z + rr() * 0.2,
      rr() * 0.5, rnd(0.2, 0.6), rr() * 0.5,
      rnd(0.5, 0.8), 0.25, 1.0 + it * 0.6, 0.55, 0.48, 0.37, rnd(0.25, 0.4), -0.4, 1.1);
  }

  tracer(from, to, color) {
    if (this._tracers.live >= this._tracers.capacity) return;
    if (this._budget() <= 0) return;
    if (color == null) { _color.setRGB(1.0, 0.95, 0.72); }
    else if (typeof color === 'number') { _color.set(color); }
    else if (color.isColor) { _color.copy(color); }
    else { _color.setRGB(color.r ?? 1, color.g ?? 0.95, color.b ?? 0.72); }
    this._tracers.spawn(from.x, from.y, from.z, to.x, to.y, to.z,
      0.08, _color.r, _color.g, _color.b, 0.06);
  }

  // Wider, slightly longer-lived additive streak for fast movers (alien ships +
  // charging elites/bosses). Shares the pooled tracer field; budget-gated. r,g,b
  // are linear 0..1. Callers should rate-limit + distance-fade.
  motionTrail(from, to, r, g, b, width = 0.18, life = 0.16) {
    if (this._tracers.live >= this._tracers.capacity) return;
    if (this._budget() <= 0) return;
    this._tracers.spawn(from.x, from.y, from.z, to.x, to.y, to.z, life, r, g, b, width);
  }

  // Pooled jagged ENERGY ARC (lightning): a bolt faked as a few jittered additive
  // segments REUSING the tracer pool, so it adds NO new draw call. HIGH/ULTRA
  // richness — callers gate by tier + distance + rate. Scratch-only (zero alloc).
  //   opts: { segments, life, width, jitter }
  arc(from, to, r = 0.6, g = 0.85, b = 1.0, opts = {}) {
    if (!this._tracers) return;
    const segs = Math.max(2, Math.min(6, opts.segments || 4));
    if (this._tracers.live + segs > this._tracers.capacity) return;   // need the whole bolt or none
    if (this._budget() <= 0) return;
    const life = opts.life != null ? opts.life : 0.09;
    const width = opts.width != null ? opts.width : 0.06;
    const jitter = opts.jitter != null ? opts.jitter : 0.5;
    _vD.set(to.x - from.x, to.y - from.y, to.z - from.z);
    const len = _vD.length();
    if (len < 1e-3) return;
    _vD.multiplyScalar(1 / len);
    _vR.crossVectors(_vD, _WUP);
    if (_vR.lengthSq() < 1e-6) _vR.crossVectors(_vD, _WX);
    _vR.normalize();
    _vU.crossVectors(_vD, _vR).normalize();
    const dxT = to.x - from.x, dyT = to.y - from.y, dzT = to.z - from.z;
    let px = from.x, py = from.y, pz = from.z;
    for (let i = 1; i <= segs; i++) {
      let nx, ny, nz;
      if (i === segs) { nx = to.x; ny = to.y; nz = to.z; }
      else {
        const t = i / segs;
        const j = (1 - Math.abs(t - 0.5) * 2) * jitter * len * 0.5;   // max lateral wander mid-span
        const a = Math.random() * Math.PI * 2;
        const ca = Math.cos(a) * j, sa = Math.sin(a) * j;
        nx = from.x + dxT * t + _vR.x * ca + _vU.x * sa;
        ny = from.y + dyT * t + _vR.y * ca + _vU.y * sa;
        nz = from.z + dzT * t + _vR.z * ca + _vU.z * sa;
      }
      this._tracers.spawn(px, py, pz, nx, ny, nz, life, r, g, b, width);
      px = nx; py = ny; pz = nz;
    }
  }

  // A single ejected brass shell casing that bounces once on the ground.
  casing(pos, dir) {
    if (this._budget() <= 0) return;
    _vD.set(dir ? dir.x : 1, dir ? dir.y : 0, dir ? dir.z : 0);
    if (_vD.lengthSq() < 1e-8) _vD.set(1, 0, 0);
    _vD.normalize();
    const spd = rnd(2.0, 3.8);
    const gy = this._groundAt(pos.x, pos.z, pos.y - 1.4);
    this._debris.spawn(pos.x, pos.y, pos.z,
      _vD.x * spd + rr() * 0.5, rnd(2.0, 2.8), _vD.z * spd + rr() * 0.5,
      rnd(0.7, 1.1), 0.06, 0.85, 0.62, 0.22, gy);
  }

  // Fading ground decal. kind: 'blood' (organic) | 'scorch' (robot/ship).
  decal(pos, radius = 1.2, kind = 'blood') {
    const gy = (pos.y != null) ? pos.y : this._groundAt(pos.x, pos.z, 0);
    radius *= this._sizeMul;   // smaller ground decals on MEDIUM/LOW (less alpha overdraw)
    if (kind === 'scorch') {
      this._decals.spawn(pos.x, gy, pos.z, radius, 11, 0.05, 0.045, 0.05, 0.7);
    } else if (kind === 'dirt') {
      this._decals.spawn(pos.x, gy, pos.z, radius, 6, 0.11, 0.085, 0.055, 0.5); // bullet scuff
    } else {
      this._decals.spawn(pos.x, gy, pos.z, radius, 8, 0.32, 0.02, 0.02, 0.7);
    }
  }

  dispose() {
    if (this._unsub) { try { this._unsub(); } catch (e) { /* ignore */ } this._unsub = null; }
    this._sprites.dispose();
    this._sparks.dispose();
    this._smoke.dispose();
    this._tracers.dispose();
    this._debris.dispose();
    this._decals.dispose();
    if (this._rings) this._rings.dispose();
    if (this._fire) this._fire.dispose();
    this._lights.dispose();
    if (this._elite) this._elite.dispose();
    this._spriteMat.dispose();
    this._sparkMat.dispose();
    this._tracerMat.dispose();
    this._smokeMat.dispose();
    this._debrisMat.dispose();
    this._decalMat.dispose();
    if (this._ringMat) this._ringMat.dispose();
    if (this._fireMat) this._fireMat.dispose();
    if (this._glowTex) this._glowTex.dispose();
    if (this._smokeTex) this._smokeTex.dispose();
    if (this._splatTex) this._splatTex.dispose();
    if (this._ringTex) this._ringTex.dispose();
  }
}

export default EffectsManager;
