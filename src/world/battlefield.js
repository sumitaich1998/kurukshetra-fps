import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import qualityManager from '../engine/quality.js';

// ============================================================
// Seeded RNG (mulberry32). Deterministic, dependency-free.
// ============================================================
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================
// Terrain math. Used by BOTH the displaced mesh AND the
// terrainSampler so they stay in lockstep.
// ============================================================
function _hash2(x, z) {
  // Cheap deterministic per-position micro-noise.
  const n = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return (n - Math.floor(n) - 0.5) * 0.18;
}

// Fixed battlefield scars (extra craters beyond the central depression).
const _CRATERS = [
  [-120,  60, 18, 1.0],
  [  80,-150, 22, 1.2],
  [ 200, 100, 14, 0.7],
  [-180, -40, 20, 0.9],
  [ -50,-120, 16, 0.8],
];

function _terrainCore(x, z) {
  // Layered low-frequency sinusoids -> gentle rolling plains.
  let h = 0;
  h += Math.sin(x * 0.013)         * Math.cos(z * 0.011)        * 1.4;
  h += Math.sin(x * 0.042 + 1.1)   * Math.cos(z * 0.038 - 0.7)  * 0.7;
  h += Math.sin((x - z) * 0.027 + 2.0)                          * 0.4;
  h += Math.cos(x * 0.07)          * Math.sin(z * 0.062)        * 0.25;

  // Central battle-scar depression (~120u across, sunk ~1.8u).
  const cd = Math.hypot(x, z);
  if (cd < 60) {
    h -= Math.cos((cd / 60) * Math.PI * 0.5) * 1.8;
  }

  // Scattered shallow craters at fixed positions.
  for (let i = 0; i < _CRATERS.length; i++) {
    const c = _CRATERS[i];
    const dd = Math.hypot(x - c[0], z - c[1]);
    if (dd < c[2]) {
      h -= Math.cos((dd / c[2]) * Math.PI * 0.5) * c[3];
    }
  }

  // Two dragline (chariot-charge) scars across the field.
  const drag1 = Math.abs(x - Math.sin(z * 0.018) * 12);
  if (drag1 < 5 && Math.abs(z) < 80) {
    h -= (1 - drag1 / 5) * 0.5;
  }
  const drag2 = Math.abs(z - Math.sin(x * 0.022) * 14 - 30);
  if (drag2 < 4 && Math.abs(x) < 70) {
    h -= (1 - drag2 / 4) * 0.4;
  }

  // Subtle extra ground undulation (low-amplitude, low-frequency) so the plains
  // read as gently rolling rather than a flat tabletop. Cheap: it is part of
  // terrainHeight() so the displaced mesh AND terrainSampler stay in lockstep.
  h += Math.sin(x * 0.021 + 4.2) * Math.cos(z * 0.019 - 1.7) * 0.45;
  h += Math.sin((x + z) * 0.0085 + 0.6) * 0.30;

  return h;
}

function terrainHeight(x, z) {
  return _terrainCore(x, z) + _hash2(x, z);
}

function terrainColor(x, z, out) {
  // Base palette: scorched dirt.
  let r = 0x6b / 255, g = 0x4a / 255, b = 0x2a / 255;

  // Dry grass patches (yellow-gold).
  const grassNoise =
    Math.sin(x * 0.05 + 1.3) * Math.cos(z * 0.045 - 0.8) +
    Math.sin(x * 0.13)       * Math.cos(z * 0.11)        * 0.5;
  if (grassNoise > 0.4) {
    const t = Math.min(1, (grassNoise - 0.4) / 0.6) * 0.7;
    r += ((0xa8 / 255) - r) * t;
    g += ((0x8a / 255) - g) * t;
    b += ((0x4a / 255) - b) * t;
  }

  // Blood-stain patches near central battle scar.
  const centerDist = Math.hypot(x, z);
  if (centerDist < 90) {
    const bloodNoise =
      Math.sin(x * 0.08) * Math.cos(z * 0.09) +
      Math.sin(x * 0.21 + 2) * 0.4;
    if (bloodNoise > 0.3) {
      const t = (1 - centerDist / 90) * 0.7;
      r += ((0x7a / 255) - r) * t;
      g += ((0x3a / 255) - g) * t;
      b += ((0x2a / 255) - b) * t;
    }
  }

  // Dark scorched ground in the central crater itself.
  if (centerDist < 60) {
    const t = (1 - centerDist / 60) * 0.55;
    r += ((0x22 / 255) - r) * t;
    g += ((0x16 / 255) - g) * t;
    b += ((0x10 / 255) - b) * t;
  }

  out[0] = r; out[1] = g; out[2] = b;
}

// ============================================================
// Procedural ground textures (albedo / normal / roughness).
// Generated once at runtime via <canvas> + tileable value noise.
// No external image assets; resolution scales with the quality tier.
// ============================================================
function _h2i(x, y, s) {
  let h = (x | 0) * 374761393 + (y | 0) * 668265263 + (s | 0) * 362437;
  h = (h ^ (h >>> 13)) * 1274126177;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}

// Tileable (periodic) value noise so the ground texture repeats seamlessly.
function _tileNoise(x, y, period, seed) {
  const fx = x * period, fy = y * period;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const x0w = ((x0 % period) + period) % period;
  const y0w = ((y0 % period) + period) % period;
  const x1w = (x0w + 1) % period;
  const y1w = (y0w + 1) % period;
  const v00 = _h2i(x0w, y0w, seed), v10 = _h2i(x1w, y0w, seed);
  const v01 = _h2i(x0w, y1w, seed), v11 = _h2i(x1w, y1w, seed);
  const sx = tx * tx * (3 - 2 * tx);
  const sy = ty * ty * (3 - 2 * ty);
  const a = v00 + (v10 - v00) * sx;
  const b = v01 + (v11 - v01) * sx;
  return a + (b - a) * sy;
}

function _fbm(x, y, seed) {
  let v = 0, amp = 0.5, period = 4;
  for (let o = 0; o < 5; o++) {
    v += amp * _tileNoise(x, y, period, seed + o * 17);
    period *= 2;
    amp *= 0.5;
  }
  return v; // ~0 .. ~0.97
}

function _smooth(a, b, t) {
  t = Math.max(0, Math.min(1, (t - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// 1 along thin "crack" filaments (ridged-noise zero crossings).
function _crackAt(u, v, seed) {
  const rn = _fbm(u, v, seed + 200);
  const ridged = Math.abs(2 * rn - 1);
  return 1 - _smooth(0.0, 0.06, ridged);
}

function makeGroundTextures(size, seed) {
  const make = () => {
    const c = document.createElement('canvas');
    c.width = c.height = size;
    return c;
  };
  const albCanvas = make(); const actx = albCanvas.getContext('2d');
  const aimg = actx.createImageData(size, size); const ad = aimg.data;
  const rCanvas = make(); const rctx = rCanvas.getContext('2d');
  const rimg = rctx.createImageData(size, size); const rd = rimg.data;
  const nCanvas = make(); const nctx = nCanvas.getContext('2d');
  const nimg = nctx.createImageData(size, size); const nd = nimg.data;

  // Phase 9 load opt: precompute the height field ONCE (temp array, freed after).
  // Deriving the normal from wrapped grid neighbours below is BYTE-IDENTICAL to
  // the old "sample H at ±1px" (the noise is tileable with period 1.0), but
  // avoids recomputing H four times per pixel -> roughly halves texture-gen cost.
  const hField = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const yr = y * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // Phase 15: + a finer micro-grain octave so the detail normal reads crisper.
      hField[yr + x] = _fbm(u, v, seed + 700) - _crackAt(u, v, seed) * 0.5
        + (_h2i(x, y, seed + 901) - 0.5) * 0.10;
    }
  }

  for (let y = 0; y < size; y++) {
    const v = y / size;
    const yr = y * size;
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const i = (yr + x) * 4;

      const n = _fbm(u, v, seed);
      const crack = _crackAt(u, v, seed);
      let val = 0.60 + n * 0.34;
      val *= (1.0 - 0.55 * crack);
      val += (_h2i(x, y, seed + 9) - 0.5) * 0.05; // fine grain
      val = Math.max(0.05, Math.min(1.0, val));

      // Warm dirt tint kept near-neutral so the terrain vertex colours
      // (grass / blood / scorch zones) still drive the macro hue.
      let r = val * 1.00, g = val * 0.91, b = val * 0.76;

      // Dry-grass flecks.
      const gf = _fbm(u * 2.0 + 11.0, v * 2.0 + 5.0, seed + 300);
      if (gf > 0.72) {
        const t = (gf - 0.72) / 0.28;
        r += (val * 0.80 - r) * t;
        g += (val * 0.98 - g) * t;
        b += (val * 0.42 - b) * t;
      }

      ad[i] = Math.max(0, Math.min(255, r * 255));
      ad[i + 1] = Math.max(0, Math.min(255, g * 255));
      ad[i + 2] = Math.max(0, Math.min(255, b * 255));
      ad[i + 3] = 255;

      // Roughness: very rough dirt, slightly tighter in packed cracks.
      let rough = 0.86 + _fbm(u * 1.3 + 2.0, v * 1.3 + 8.0, seed + 400) * 0.12;
      rough = Math.max(0.3, Math.min(1.0, rough - crack * 0.10));
      const rv = rough * 255;
      rd[i] = rv; rd[i + 1] = rv; rd[i + 2] = rv; rd[i + 3] = 255;

      // Tangent-space normal from the precomputed height field (central diff,
      // wrapped — identical to the previous ±1px epsilon derivatives).
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const hx = hField[yr + xp] - hField[yr + xm];
      const hy = hField[yp + x] - hField[ym + x];
      let nx = -hx * 2.2, ny = -hy * 2.2, nz = 1.0;
      const inv = 1.0 / Math.hypot(nx, ny, nz);
      nx *= inv; ny *= inv; nz *= inv;
      nd[i] = (nx * 0.5 + 0.5) * 255;
      nd[i + 1] = (ny * 0.5 + 0.5) * 255;
      nd[i + 2] = (nz * 0.5 + 0.5) * 255;
      // Phase 15: pack a 0..1 HEIGHT into alpha (HQ parallax samples normal.a;
      // the base normal mapping only reads .xyz, so this is free for everyone).
      nd[i + 3] = Math.max(0, Math.min(255, (hField[yr + x] * 0.5 + 0.5) * 255));
    }
  }
  actx.putImageData(aimg, 0, 0);
  rctx.putImageData(rimg, 0, 0);
  nctx.putImageData(nimg, 0, 0);

  const albedo = new THREE.CanvasTexture(albCanvas);
  const roughness = new THREE.CanvasTexture(rCanvas);
  const normal = new THREE.CanvasTexture(nCanvas);
  albedo.colorSpace = THREE.SRGBColorSpace;
  roughness.colorSpace = THREE.NoColorSpace;
  normal.colorSpace = THREE.NoColorSpace;
  for (const t of [albedo, roughness, normal]) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
  }
  return { albedo, roughness, normal };
}

// ============================================================
// Phase 15 — procedural MATERIAL detail textures (tangent-space NORMAL + optional
// detail ALBEDO) for the instanced props: wood / cloth / stone / metal, plus a
// tileable water ripple normal. Generated ONCE at init, tier-sized, and SHARED
// across every prop of a kind, so the only runtime cost is the upload + one extra
// sampler on textured props (which cover little screen -> MEDIUM/A54 stays lean).
// All patterns are tileable (unscaled fbm + integer-cycle sines) so the repeat
// has no visible seams.
// ============================================================
function _matHeight(kind, u, v, seed) {
  if (kind === 'wood') {
    const warp = (_fbm(u, v, seed + 11) - 0.5) * 0.6;
    const grain = Math.sin((u * 13.0 + warp) * Math.PI * 2.0) * 0.5 + 0.5; // grain rings
    return grain * 0.55 + _fbm(u, v, seed) * 0.45;
  }
  if (kind === 'cloth') {
    const wu = Math.sin(u * Math.PI * 2.0 * 12.0) * 0.5 + 0.5;
    const wv = Math.sin(v * Math.PI * 2.0 * 12.0) * 0.5 + 0.5; // woven crosshatch
    return Math.max(wu, wv) * 0.55 + _fbm(u, v, seed) * 0.45;
  }
  if (kind === 'metal') {
    const brush = Math.sin(v * Math.PI * 2.0 * 26.0) * 0.5 + 0.5; // fine horizontal brushing
    return 0.5 + (_fbm(u, v, seed) - 0.5) * 0.5 + (brush - 0.5) * 0.08;
  }
  if (kind === 'water') {
    return _fbm(u, v, seed) + _fbm(u, v, seed + 13) * 0.5; // multi-scale ripples
  }
  // stone: blotchy cells minus ridged cracks
  return _fbm(u, v, seed) * 0.85 - _crackAt(u, v, seed + 4) * 0.5 + 0.2;
}
function _matNormStr(kind) {
  return kind === 'stone' ? 3.4 : kind === 'wood' ? 2.6 : kind === 'cloth' ? 1.8 : kind === 'water' ? 2.0 : 1.3;
}
function _matTint(kind) {
  if (kind === 'wood') return [1.0, 0.93, 0.82];
  if (kind === 'metal') return [0.96, 0.97, 1.0];
  if (kind === 'stone') return [1.0, 0.98, 0.94];
  return [1.0, 1.0, 1.0]; // cloth
}
function makeMaterialNormalTex(size, kind, seed, wantAlbedo) {
  const hField = new Float32Array(size * size);
  for (let y = 0; y < size; y++) {
    const v = y / size, yr = y * size;
    for (let x = 0; x < size; x++) hField[yr + x] = _matHeight(kind, x / size, v, seed);
  }
  const nCanvas = document.createElement('canvas'); nCanvas.width = nCanvas.height = size;
  const nctx = nCanvas.getContext('2d'); const nimg = nctx.createImageData(size, size); const nd = nimg.data;
  const STR = _matNormStr(kind);
  let actx = null, aimg = null, ad = null, aCanvas = null, tint = null;
  if (wantAlbedo) {
    aCanvas = document.createElement('canvas'); aCanvas.width = aCanvas.height = size;
    actx = aCanvas.getContext('2d'); aimg = actx.createImageData(size, size); ad = aimg.data; tint = _matTint(kind);
  }
  for (let y = 0; y < size; y++) {
    const yr = y * size, ym = ((y - 1 + size) % size) * size, yp = ((y + 1) % size) * size;
    for (let x = 0; x < size; x++) {
      const i = (yr + x) * 4;
      const xm = (x - 1 + size) % size, xp = (x + 1) % size;
      const hx = hField[yr + xp] - hField[yr + xm];
      const hy = hField[yp + x] - hField[ym + x];
      let nx = -hx * STR, ny = -hy * STR, nz = 1.0;
      const inv = 1.0 / Math.hypot(nx, ny, nz); nx *= inv; ny *= inv; nz *= inv;
      nd[i] = (nx * 0.5 + 0.5) * 255; nd[i + 1] = (ny * 0.5 + 0.5) * 255; nd[i + 2] = (nz * 0.5 + 0.5) * 255; nd[i + 3] = 255;
      if (wantAlbedo) {
        const detail = 0.72 + Math.max(0, Math.min(1, hField[yr + x])) * 0.28; // multiplies the prop's vertex colour
        ad[i] = Math.max(0, Math.min(255, detail * tint[0] * 255));
        ad[i + 1] = Math.max(0, Math.min(255, detail * tint[1] * 255));
        ad[i + 2] = Math.max(0, Math.min(255, detail * tint[2] * 255));
        ad[i + 3] = 255;
      }
    }
  }
  nctx.putImageData(nimg, 0, 0);
  const normal = new THREE.CanvasTexture(nCanvas);
  normal.colorSpace = THREE.NoColorSpace; normal.wrapS = normal.wrapT = THREE.RepeatWrapping;
  const out = { normal, map: null };
  if (wantAlbedo) {
    actx.putImageData(aimg, 0, 0);
    const map = new THREE.CanvasTexture(aCanvas);
    map.colorSpace = THREE.SRGBColorSpace; map.wrapS = map.wrapT = THREE.RepeatWrapping;
    out.map = map;
  }
  return out;
}
function makeWaterNormalTex(size, seed) {
  return makeMaterialNormalTex(size, 'water', seed, false).normal;
}

// ============================================================
// Terrain splat GLSL injected after <map_fragment> in the terrain
// MeshStandardMaterial. Blends several procedural "materials" (dry grass,
// cracked dirt, rocky gravel, scorched ash, blood-stain) by height + slope +
// the macro vertex-colour zones, with triplanar rock on steep slopes (gated by
// USE_TRIPLANAR) and a distance fade to a cheap macro look (kills shimmer).
//
// PHASE-1 FIX: the lit base colour now comes from brightened per-layer tints;
// the tiled texture only provides relief/breakup, so the ground reads as rich
// golden-hour earth instead of multiplying dark vertex colours into mud.
// ============================================================
const TERRAIN_SPLAT_GLSL = /* glsl */`
  float terrDetailL = dot(diffuseColor.rgb, vec3(0.3333));
  float terrSlope = clamp(1.0 - vTerrNormal.y, 0.0, 1.0);
  float terrSteep = smoothstep(0.32, 0.72, terrSlope);
  float terrFade = smoothstep(uFade.x, uFade.y, vCamDistT);

  float terrVlum = dot(vMacroColor, vec3(0.299, 0.587, 0.114));
  float terrRed = clamp(vMacroColor.r - max(vMacroColor.g, vMacroColor.b), 0.0, 1.0);
  float terrGreen = clamp(vMacroColor.g - vMacroColor.b, 0.0, 1.0);
  float terrScorch = smoothstep(0.16, 0.05, terrVlum);
  float terrBlood = smoothstep(0.05, 0.16, terrRed) * (1.0 - terrSteep);
  // Trampled lanes de-vegetate the ground, so grass/sand are knocked back here.
  float terrTramp = clamp(vTerrTrample, 0.0, 1.0);
  float terrVeg = 1.0 - terrTramp * 0.85;
  float terrGrass = smoothstep(0.10, 0.24, terrGreen) * (1.0 - terrSteep) * (1.0 - terrScorch) * terrVeg;

  // Phase 4/11: brighter, more DISTINCT per-layer colours for clearer
  // dirt / grass / sand / rock / ash / blood contrast (the plains were tan).
  vec3 cDirt    = vec3(0.44, 0.295, 0.150);
  vec3 cGrass   = vec3(0.40, 0.42,  0.150);
  vec3 cRock    = vec3(0.33, 0.29,  0.245);
  vec3 cAsh     = vec3(0.055, 0.050, 0.046);
  vec3 cBlood   = vec3(0.20, 0.055, 0.040);
  vec3 cSand    = vec3(0.60, 0.49, 0.31);   // pale dry silt on raised/dry patches
  vec3 cTrample = vec3(0.30, 0.22, 0.135);  // churned, compacted, paler-cool dirt

  vec3 terrBase = cDirt;
  terrBase = mix(terrBase, cGrass, terrGrass);

  // Macro break-up: big drifting dirt/grass patches so the plains vary.
  float terrMacro = cloudNoiseT(vWorldPosT.xz * 0.013 + 31.0);
  float extraGrass = smoothstep(0.60, 0.88, terrMacro) * (1.0 - terrSteep) * (1.0 - terrScorch) * terrVeg;
  terrBase = mix(terrBase, cGrass, extraGrass * 0.5);

  // Sand / dry silt: the dry END of the SAME macro band that drives grass (so it
  // reuses terrMacro -> no extra per-fragment noise), on raised ungrassed ground.
  float terrHeightN = clamp((vWorldPosT.y + 2.0) / 6.0, 0.0, 1.0);
  float terrSand = smoothstep(0.42, 0.16, terrMacro)
                 * (1.0 - terrSteep) * (1.0 - terrScorch) * (1.0 - terrGrass)
                 * smoothstep(0.30, 0.65, terrHeightN) * terrVeg;
  terrBase = mix(terrBase, cSand, terrSand * 0.6);

  terrBase = mix(terrBase, cAsh, terrScorch);
  terrBase = mix(terrBase, cBlood, terrBlood);

  // Churned approach lanes / camp aprons: compacted, de-vegetated soil.
  terrBase = mix(terrBase, cTrample, terrTramp * 0.55);

  float terrBreak = terrDetailL;
  #ifdef USE_TRIPLANAR
    vec3 trw = abs(normalize(vTerrNormal));
    trw /= (trw.x + trw.y + trw.z + 1e-4);
    vec2 uvX = vWorldPosT.zy * uTriScale;
    vec2 uvY = vWorldPosT.xz * uTriScale;
    vec2 uvZ = vWorldPosT.xy * uTriScale;
    vec3 triCol = texture2D(map, uvX).rgb * trw.x
                + texture2D(map, uvY).rgb * trw.y
                + texture2D(map, uvZ).rgb * trw.z;
    float triL = dot(triCol, vec3(0.3333));
    vec3 rockCol = cRock * (0.7 + 0.6 * triL);
    terrBase = mix(terrBase, rockCol, terrSteep);
    terrBreak = mix(terrBreak, triL, terrSteep);
  #else
    terrBase = mix(terrBase, cRock, terrSteep * 0.85);
  #endif

  // Macro brightness variation (after layers) — kills the flat uniform look.
  terrBase *= 0.80 + 0.40 * terrMacro;

  // Wet / scorched central battle scar: clearly darker & charred vs the plains.
  float terrScarD = length(vWorldPosT.xz);
  float terrScar = smoothstep(66.0, 26.0, terrScarD);
  terrBase = mix(terrBase, vec3(0.045, 0.038, 0.034), terrScar * 0.78);

  // Phase 5 ground story: baked scorch/ash zones (fires + scar) + dried-blood
  // patches inside the scar, so the battle site reads as a real lived-in place.
  terrBase = mix(terrBase, vec3(0.040, 0.035, 0.032), vTerrScorch * 0.85);
  float terrBlood2 = smoothstep(0.58, 0.86, terrMacro) * terrScar;
  terrBase = mix(terrBase, vec3(0.17, 0.035, 0.028), terrBlood2 * 0.55);

  // Stronger detail break-up than phase 2/3 (more visible texture contrast).
  vec3 terrNear = terrBase * (0.66 + 0.64 * terrBreak);
  vec3 terrFar = terrBase * 0.95 + vec3(0.02, 0.014, 0.008);
  vec3 terrCol = mix(terrNear, terrFar, terrFade);

  // Cloud shadows: slow-drifting soft darkening. Runtime-gated on a uniform so
  // it can be toggled live per tier; when 0 the noise is skipped (no cost).
  if (uCloudStrength > 0.0) {
    float terrCloud = cloudNoiseT(vWorldPosT.xz * uCloudScale + vec2(uTime * uCloudSpeed * 0.010, uTime * uCloudSpeed * 0.013));
    terrCol *= 1.0 - uCloudStrength * smoothstep(0.42, 0.78, terrCloud);
  }

  // Contact ambient occlusion baked around big structure bases.
  terrCol *= vTerrAO;

  diffuseColor.rgb = terrCol;
`;

// Cheap value-noise used for terrain cloud shadows (matches the grass shader).
const TERRAIN_CLOUD_FUNCS = /* glsl */`
  float cnHashT(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float cnNoiseT(vec2 p) {
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(cnHashT(i), cnHashT(i + vec2(1.0, 0.0)), u.x),
               mix(cnHashT(i + vec2(0.0, 1.0)), cnHashT(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  // Single smooth octave is enough for soft drifting cloud shadows (cheap on Mali).
  float cloudNoiseT(vec2 p) { return cnNoiseT(p); }
`;

// ============================================================
// Phase 10 — sacred river (stylized water surface). GLSL consts. The reflection
// is a procedural sky-gradient (no planar mirror / no scene re-render); the
// WATER_REFLECT define (HIGH/ULTRA) just enriches it, MEDIUM/LOW are fresnel-only.
// ============================================================
const WATER_VS = /* glsl */`
  uniform float uTime;
  uniform float uWind;
  attribute float aWet;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vFog;
  varying float vWet;
  void main() {
    vUv = uv;
    vWet = aWet;
    vec3 p = position;
    p.y += sin(p.x * 0.6 + uTime * 1.4 * uWind) * 0.05 + sin(p.z * 0.5 - uTime * 1.0 * uWind) * 0.04;
    vec4 world = modelMatrix * vec4(p, 1.0);
    vWorldPos = world.xyz;
    vec4 mv = viewMatrix * world;
    vFog = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
const WATER_FS = /* glsl */`
  uniform float uTime, uWind, uFogDensity, uReflStrength;
  uniform vec3 uSkyHorizon, uSkyZenith, uSunDir, uSunColor, uWaterColor, uFoamColor, uFogColor;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vFog;
  varying float vWet;
  uniform sampler2D uRippleTex;
  uniform float uRippleAmt;
  float wHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float wNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(wHash(i), wHash(i + vec2(1.0, 0.0)), u.x),
               mix(wHash(i + vec2(0.0, 1.0)), wHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    // Two-octave scrolling ripple normal (a coarse drift + a finer cross-flow)
    // so the surface reads as braided river current rather than a single sheet.
    vec2 fuv = vWorldPos.xz * 0.25;
    float t = uTime * (0.5 + uWind * 0.4);
    vec2 fl = vec2(t * 0.6, t * 0.2);
    float n0 = wNoise(fuv + fl);
    float nx = wNoise(fuv + vec2(0.5, 0.0) + fl) - n0;
    float nz = wNoise(fuv + vec2(0.0, 0.5) + fl) - n0;
    vec2 fuv2 = vWorldPos.xz * 0.7;
    vec2 fl2 = vec2(-t * 0.35, t * 0.5);
    float m0 = wNoise(fuv2 + fl2);
    float mx = wNoise(fuv2 + vec2(0.5, 0.0) + fl2) - m0;
    float mz = wNoise(fuv2 + vec2(0.0, 0.5) + fl2) - m0;
    vec3 N = normalize(vec3(-(nx * 1.3 + mx * 0.6), 1.0, -(nz * 1.3 + mz * 0.6)));
    // Texture-based ripple detail (1 scrolling sample) blended onto the normal.
    vec3 tN = texture2D(uRippleTex, vWorldPos.xz * 0.05 + vec2(t * 0.03, t * 0.012)).xyz * 2.0 - 1.0;
    N = normalize(N + vec3(tN.x, 0.0, tN.y) * uRippleAmt);

    vec3 V = normalize(cameraPosition - vWorldPos);
    float fres = pow(clamp(1.0 - max(dot(N, V), 0.0), 0.0, 1.0), 4.0);
    fres = clamp(0.04 + fres, 0.0, 1.0);

    // Procedural sky reflection (grazing -> horizon band, steep -> zenith).
    vec3 refl = reflect(-V, N);
    vec3 skyRefl = mix(uSkyHorizon, uSkyZenith, clamp(refl.y, 0.0, 1.0));
    #ifdef WATER_REFLECT
      skyRefl = mix(skyRefl, uSkyHorizon * 1.2, wNoise(fuv * 2.0 - fl) * 0.25);
    #endif
    // Cohesion: pull the reflection toward the dusty palette so the river never
    // reads as a neon-saturated sky stripe against the muted golden-hour banks.
    skyRefl = mix(vec3(dot(skyRefl, vec3(0.299, 0.587, 0.114))), skyRefl, 0.82);

    // Depth tint: shallow silty banks lighter, deep mid-channel a darker teal.
    vec3 deep = uWaterColor * 0.7;
    vec3 shallow = mix(uWaterColor, vec3(0.34, 0.34, 0.26), 0.5);
    vec3 body = mix(shallow, deep, clamp(vWet, 0.0, 1.0));
    vec3 col = mix(body, skyRefl, fres * uReflStrength);

    // Sun specular glint (restrained so it reads as a sparkle, not a bloom-hot blob).
    vec3 Hh = normalize(V + normalize(uSunDir));
    col += uSunColor * pow(clamp(dot(N, Hh), 0.0, 1.0), 220.0) * 0.85;
    #ifdef WATER_REFLECT
      // Caustic-ish sparkle band (HIGH/ULTRA only).
      float spk = wNoise(fuv * 3.5 + fl * 1.7);
      col += uSunColor * smoothstep(0.82, 0.98, spk) * 0.25;
    #endif

    // Soft foam + edge fade at the banks (uv.v near 0/1).
    float edge = min(vUv.y, 1.0 - vUv.y);
    float foam = smoothstep(0.16, 0.0, edge) * (0.35 + 0.45 * wNoise(fuv * 3.0 + vec2(t, 0.0)));
    col = mix(col, uFoamColor, clamp(foam, 0.0, 1.0));
    float alpha = smoothstep(0.0, 0.06, edge) * (0.4 + 0.6 * vWet) * 0.92;

    // Dusty golden fog (match the scene fog).
    float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog);
    col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(col, alpha);
  }
`;
const MIST_VS = /* glsl */`
  varying vec2 vUv;
  varying vec3 vWorldPos;
  void main() {
    vUv = uv;
    vec4 world = modelMatrix * vec4(position, 1.0);
    vWorldPos = world.xyz;
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;
const MIST_FS = /* glsl */`
  uniform float uTime, uWind;
  uniform vec3 uColor;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  float mHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float mNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(mHash(i), mHash(i + vec2(1.0, 0.0)), u.x),
               mix(mHash(i + vec2(0.0, 1.0)), mHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    float t = uTime * (0.05 + uWind * 0.05);
    float m = mNoise(vWorldPos.xz * 0.08 + vec2(t, t * 0.5));
    float band = smoothstep(0.45, 0.85, m);
    float edge = min(vUv.y, 1.0 - vUv.y);
    gl_FragColor = vec4(uColor, band * smoothstep(0.0, 0.4, edge) * 0.18);
  }
`;

// Ground-hugging drifting haze patch (HIGH/ULTRA only). Shares MIST_VS (vUv +
// vWorldPos). Two-octave noise band with a soft radial fade so the patch
// dissolves at its rim. Cheap because it only exists on tiers with headroom.
const GROUND_MIST_FS = /* glsl */`
  uniform float uTime, uWind;
  uniform vec3 uColor;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  float gmHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float gmNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(gmHash(i), gmHash(i + vec2(1.0, 0.0)), u.x),
               mix(gmHash(i + vec2(0.0, 1.0)), gmHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    float t = uTime * (0.04 + uWind * 0.05);
    float m = gmNoise(vWorldPos.xz * 0.02 + vec2(t, t * 0.6));
    m += gmNoise(vWorldPos.xz * 0.05 - vec2(t * 0.7, t)) * 0.5;
    float band = smoothstep(0.5, 1.1, m);
    float rad = 1.0 - smoothstep(0.25, 0.5, length(vUv - 0.5));
    gl_FragColor = vec4(uColor, band * rad * 0.16);
  }
`;

// Phase 13 — still-water lotus pond surface (reuses WATER_VS). A circular disc
// with a scrolling ripple normal, sky-gradient reflection, sun glint and a soft
// radial bank foam. uv is centered (CircleGeometry) so the foam rings the edge.
const POND_FS = /* glsl */`
  uniform float uTime, uWind, uFogDensity, uReflStrength;
  uniform vec3 uSkyHorizon, uSkyZenith, uSunDir, uSunColor, uWaterColor, uFoamColor, uFogColor;
  varying vec2 vUv;
  varying vec3 vWorldPos;
  varying float vFog;
  varying float vWet;
  uniform sampler2D uRippleTex;
  uniform float uRippleAmt;
  float pwHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float pwNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(pwHash(i), pwHash(i + vec2(1.0, 0.0)), u.x),
               mix(pwHash(i + vec2(0.0, 1.0)), pwHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    vec2 fuv = vWorldPos.xz * 0.3;
    float t = uTime * (0.35 + uWind * 0.25);
    float n0 = pwNoise(fuv + t * 0.3);
    float nx = pwNoise(fuv + vec2(0.4, 0.0) + t * 0.3) - n0;
    float nz = pwNoise(fuv + vec2(0.0, 0.4) + t * 0.3) - n0;
    vec3 N = normalize(vec3(-nx * 1.1, 1.0, -nz * 1.1));
    vec3 tN = texture2D(uRippleTex, vWorldPos.xz * 0.06 + vec2(t * 0.02, -t * 0.015)).xyz * 2.0 - 1.0;
    N = normalize(N + vec3(tN.x, 0.0, tN.y) * uRippleAmt);
    vec3 V = normalize(cameraPosition - vWorldPos);
    float fres = clamp(0.05 + pow(1.0 - max(dot(N, V), 0.0), 4.0), 0.0, 1.0);
    vec3 refl = reflect(-V, N);
    vec3 skyRefl = mix(uSkyHorizon, uSkyZenith, clamp(refl.y, 0.0, 1.0));
    skyRefl = mix(vec3(dot(skyRefl, vec3(0.299, 0.587, 0.114))), skyRefl, 0.82);
    vec3 col = mix(uWaterColor, skyRefl, fres * uReflStrength);
    vec3 Hh = normalize(V + normalize(uSunDir));
    col += uSunColor * pow(clamp(dot(N, Hh), 0.0, 1.0), 200.0) * 0.6;
    float rad = length(vUv - 0.5) * 2.0;
    float foam = smoothstep(0.8, 1.0, rad) * (0.35 + 0.45 * pwNoise(fuv * 2.0 + t));
    col = mix(col, uFoamColor, clamp(foam, 0.0, 1.0));
    float alpha = (1.0 - smoothstep(0.97, 1.03, rad)) * 0.9;
    col = mix(col, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
    gl_FragColor = vec4(col, alpha);
  }
`;

// ============================================================
// Phase 12 — smoke columns + distant army silhouettes (cheap billboards).
// Both build the quad in the vertex shader from per-instance attributes and are
// Y-axis billboards (face the camera horizontally, stay world-up). They animate
// via the shared fxTime uniform, so there is no per-frame JS cost.
// ============================================================

// Rising camp/pyre smoke: a vertical billboard whose alpha is a scrolling
// noise plume that widens + leans downwind as it rises and fades at the top.
const SMOKE_VS = /* glsl */`
  attribute vec3 aBase;   // world base position (x, y, z)
  attribute vec3 aParam;  // height, phase, baseWidth
  uniform float uTime;
  uniform float uWind;
  uniform vec2 uWindDir;
  varying vec2 vUv;
  varying float vSeed;
  varying float vFog;
  void main() {
    vUv = uv;
    vSeed = aParam.y;
    float H = aParam.x;
    float W = aParam.z;
    float yf = uv.y;                       // 0 at base, 1 at top
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    float widen = W * (0.5 + yf * 1.7);
    float sway = sin(uTime * 0.6 + aParam.y + yf * 2.0) * (0.6 + 0.6 * uWind);
    vec3 lean = vec3(uWindDir.x, 0.0, uWindDir.y) * (yf * yf * (3.0 + 5.0 * (uWind - 1.0)));
    vec3 world = aBase
      + camRight * (position.x * widen + sway)
      + vec3(0.0, 1.0, 0.0) * (yf * H)
      + lean;
    vec4 mv = viewMatrix * vec4(world, 1.0);
    vFog = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
const SMOKE_FS = /* glsl */`
  uniform float uTime;
  uniform vec3 uColBase, uColTop, uFogColor;
  uniform float uFogDensity;
  varying vec2 vUv;
  varying float vSeed;
  varying float vFog;
  float smHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float smNoise(vec2 p){
    vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(smHash(i), smHash(i + vec2(1.0, 0.0)), u.x),
               mix(smHash(i + vec2(0.0, 1.0)), smHash(i + vec2(1.0, 1.0)), u.x), u.y);
  }
  void main() {
    float t = uTime * 0.18;
    float n = smNoise(vec2(vUv.x * 2.5 + vSeed * 13.0, vUv.y * 2.2 - t)) * 0.6
            + smNoise(vec2(vUv.x * 5.0 - vSeed, vUv.y * 4.0 - t * 1.6)) * 0.4;
    float xfall = smoothstep(0.5, 0.12, abs(vUv.x - 0.5));
    float yfall = smoothstep(0.0, 0.1, vUv.y) * (1.0 - smoothstep(0.55, 1.0, vUv.y));
    float a = smoothstep(0.18, 0.6, n * xfall * yfall) * 0.5;
    if (a < 0.02) discard;
    vec3 col = mix(uColBase, uColTop, smoothstep(0.0, 0.5, vUv.y));
    col = mix(col, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
    gl_FragColor = vec4(col, a);
  }
`;

// Distant massed-army silhouette row (tileable texture; uv offset per instance
// for variety). Heavily fogged so it reads as a dark host in the horizon haze.
const ARMY_VS = /* glsl */`
  attribute vec4 aSeed;   // x, z, width, uvOffset
  uniform float uBaseY;
  varying vec2 vUv;
  varying float vFog;
  void main() {
    vUv = vec2(uv.x + aSeed.w, uv.y);
    float W = aSeed.z;
    float H = aSeed.z * 0.34;
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 base = vec3(aSeed.x, uBaseY, aSeed.y);
    vec3 world = base + camRight * (position.x * W) + vec3(0.0, 1.0, 0.0) * (uv.y * H);
    vec4 mv = viewMatrix * vec4(world, 1.0);
    vFog = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
const ARMY_FS = /* glsl */`
  uniform sampler2D uTex;
  uniform vec3 uColor, uFogColor;
  uniform float uFogDensity;
  varying vec2 vUv;
  varying float vFog;
  void main() {
    float a = texture2D(uTex, vUv).a;
    if (a < 0.4) discard;
    vec3 col = mix(uColor, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
    gl_FragColor = vec4(col, a * 0.92);
  }
`;

// Procedural tileable silhouette of a massed army row: a bumpy crowd mass with a
// forest of spears + a few banner poles. Black alpha shapes on transparent.
function makeArmySilhouetteTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 256, 64);
  g.fillStyle = '#000';
  g.beginPath();
  g.moveTo(0, 64);
  for (let x = 0; x <= 256; x += 6) {
    const top = 40 + Math.sin(x * 0.20) * 3 + Math.sin(x * 0.071) * 4;
    g.lineTo(x, top);
  }
  g.lineTo(256, 64); g.closePath(); g.fill();
  for (let x = 4; x < 256; x += 7) {
    const hy = 40 + Math.sin(x * 0.2) * 3 + Math.sin(x * 0.071) * 4 - 2;
    g.beginPath(); g.arc(x, hy, 2.0, 0, Math.PI * 2); g.fill();
  }
  g.strokeStyle = '#000'; g.lineWidth = 1.0; g.lineCap = 'round';
  for (let i = 0; i < 72; i++) {
    const x = (i * 3.55) % 256;
    const h = 14 + ((i * 29) % 16);
    g.beginPath(); g.moveTo(x, 44); g.lineTo(x + (i % 2 ? 1.5 : -1.5), 44 - h); g.stroke();
  }
  for (let i = 0; i < 6; i++) {
    const x = 18 + i * 42;
    g.lineWidth = 1.6; g.beginPath(); g.moveTo(x, 44); g.lineTo(x, 10); g.stroke();
    g.fillRect(x, 10, 9, 6);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// One wind-animated grass tuft = a few crossed tapered blades (solid, no alpha).
function makeTuftGeometry() {
  const positions = [];
  const uvs = [];
  const indices = [];
  const BLADES = 3;
  const H = 0.7;
  let vi = 0;
  for (let b = 0; b < BLADES; b++) {
    const ang = (b / BLADES) * Math.PI * 2 + b * 0.7;
    const dx = Math.cos(ang), dz = Math.sin(ang);
    const px = -dz * 0.05, pz = dx * 0.05;   // half base width, perpendicular
    const lean = 0.14;
    positions.push(-px, 0, -pz);             uvs.push(0, 0);
    positions.push(px, 0, pz);               uvs.push(1, 0);
    positions.push(dx * lean - px * 0.25, H, dz * lean - pz * 0.25); uvs.push(0, 1);
    positions.push(dx * lean + px * 0.25, H, dz * lean + pz * 0.25); uvs.push(1, 1);
    indices.push(vi, vi + 1, vi + 2, vi + 1, vi + 3, vi + 2);
    vi += 4;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

// ============================================================
// Phase 5 — detailed instanced set-dressing geometry builders.
// Each composite is built from primitives (already positioned), painted with a
// baked vertex colour per part, and merged into ONE geometry so a whole prop is
// a single instanced draw call. (Camp palette variation is layered on top via
// per-instance instanceColor where wanted, e.g. tents.)
// ============================================================
function paintGeo(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

// Robust merge for the instanced set-dressing / flora / aftermath / hero props.
// THREE.mergeGeometries() returns null (and console.errors) when a group's parts
// disagree on their ATTRIBUTE SET *or* their INDEX STATE — e.g. an INDEXED
// CylinderGeometry trunk merged with NON-INDEXED IcosahedronGeometry foliage
// (PolyhedronGeometry is non-indexed). That null then crashes the world build
// downstream (new InstancedMesh(null,...) -> null geometry access), which on the
// DEFAULT Kurukshetra map hangs the loading screen. This wrapper normalizes the
// group first and degrades gracefully (warn + fallback) so one bad prop can never
// hard-crash the build:
//   1) guarantee a `color` vertex attribute on every part (white default),
//   2) force a single consistent index state (expand to non-indexed only when the
//      group is mixed, so all-indexed groups keep their shared verts),
//   3) merge with a guard; on failure, retry fully non-indexed, else warn + fall
//      back to the first part instead of returning null.
function mergeParts(parts) {
  const group = (parts || []).filter((g) => g && g.attributes && g.attributes.position);
  if (group.length === 0) return new THREE.BufferGeometry();

  for (let i = 0; i < group.length; i++) {
    const g = group[i];
    if (!g.attributes.color) {
      const cnt = g.attributes.position.count;
      const arr = new Float32Array(cnt * 3); arr.fill(1.0); // identity (white) vertex colour
      g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    }
  }

  let anyIndexed = false, anyNon = false;
  for (let i = 0; i < group.length; i++) { if (group[i].index !== null) anyIndexed = true; else anyNon = true; }
  let norm = group;
  if (anyIndexed && anyNon) norm = group.map((g) => (g.index !== null ? g.toNonIndexed() : g));

  let merged = mergeGeometries(norm, false);
  if (!merged) {
    norm = norm.map((g) => (g.index !== null ? g.toNonIndexed() : g));
    merged = mergeGeometries(norm, false);
  }
  if (!merged) {
    console.warn('[battlefield] mergeParts: incompatible geometry group; using first part as a fallback.');
    merged = norm[0];
  }
  return merged;
}

// Spoked cart wheel (axle along local Z, radius ~0.5).
function buildWheelGeom() {
  const parts = [];
  parts.push(paintGeo(new THREE.TorusGeometry(0.5, 0.08, 5, 12), 0x2a2018));
  const hub = new THREE.CylinderGeometry(0.11, 0.11, 0.2, 8); hub.rotateX(Math.PI / 2);
  parts.push(paintGeo(hub, 0x5a3a20));
  const sp1 = paintGeo(new THREE.BoxGeometry(0.95, 0.05, 0.05), 0x6a4a2a);
  const sp2 = paintGeo(new THREE.BoxGeometry(0.05, 0.95, 0.05), 0x6a4a2a);
  const sp3 = sp1.clone(); sp3.rotateZ(Math.PI / 4);
  const sp4 = sp2.clone(); sp4.rotateZ(Math.PI / 4);
  parts.push(sp1, sp2, sp3, sp4);
  return mergeParts(parts);
}

// War chariot (ratha) frame: floor, front panel, side rails + posts, axle,
// yoke, rear standard pole + a small saffron banner. Faces +X.
function buildRathaGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x5e4026, brass = 0x8a6a3a;
  const floor = new THREE.BoxGeometry(2.2, 0.16, 1.4); floor.translate(0, 0.95, 0); parts.push(paintGeo(floor, wood));
  const front = new THREE.BoxGeometry(0.16, 1.0, 1.4); front.translate(1.05, 1.45, 0); front.rotateZ(-0.22); parts.push(paintGeo(front, wood2));
  const rL = new THREE.BoxGeometry(2.2, 0.45, 0.1); rL.translate(0, 1.32, 0.66); parts.push(paintGeo(rL, wood2));
  const rR = new THREE.BoxGeometry(2.2, 0.45, 0.1); rR.translate(0, 1.32, -0.66); parts.push(paintGeo(rR, wood2));
  const posts = [[1.0, 0.66], [1.0, -0.66], [-1.0, 0.66], [-1.0, -0.66]];
  for (let i = 0; i < posts.length; i++) {
    const p = new THREE.CylinderGeometry(0.04, 0.04, 0.5, 4); p.translate(posts[i][0], 1.35, posts[i][1]); parts.push(paintGeo(p, brass));
  }
  const axle = new THREE.CylinderGeometry(0.06, 0.06, 1.8, 5); axle.rotateX(Math.PI / 2); axle.translate(0, 0.55, 0); parts.push(paintGeo(axle, wood));
  const yoke = new THREE.CylinderGeometry(0.06, 0.06, 2.4, 5); yoke.rotateZ(Math.PI / 2); yoke.translate(1.9, 0.95, 0); parts.push(paintGeo(yoke, wood));
  const pole = new THREE.CylinderGeometry(0.05, 0.06, 2.8, 5); pole.translate(-1.0, 2.3, 0); parts.push(paintGeo(pole, wood));
  const ban = new THREE.PlaneGeometry(0.9, 0.6); ban.translate(-1.0, 3.0, 0); parts.push(paintGeo(ban, 0xff9933));
  return mergeParts(parts);
}

// Detailed tent: walls + sloped roof + center pole + top banner + 4 guy ropes.
// Cloth + banner baked WHITE so per-instance instanceColor sets the camp palette.
function buildTentGeom() {
  const parts = [];
  const cloth = 0xffffff, wood = 0x4a3220, rope = 0xb09060;
  const wall = new THREE.CylinderGeometry(2.4, 2.7, 2.2, 12); wall.translate(0, 1.1, 0); parts.push(paintGeo(wall, cloth));
  const roof = new THREE.ConeGeometry(2.95, 3.0, 12); roof.translate(0, 3.7, 0); parts.push(paintGeo(roof, cloth));
  const pole = new THREE.CylinderGeometry(0.07, 0.07, 5.8, 5); pole.translate(0, 2.9, 0); parts.push(paintGeo(pole, wood));
  const ban = new THREE.PlaneGeometry(0.7, 0.5); ban.translate(0.35, 5.5, 0); parts.push(paintGeo(ban, cloth));
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 0.5;
    const gr = new THREE.CylinderGeometry(0.02, 0.02, 3.6, 3);
    gr.translate(0, 1.6, 0); gr.rotateZ(0.5); gr.rotateY(a);
    gr.translate(Math.cos(a) * 2.5, 0.1, Math.sin(a) * 2.5);
    parts.push(paintGeo(gr, rope));
  }
  return mergeParts(parts);
}

// Tall dhvaja war-standard pole (base + shaft + gold finial). Flag added separately.
function buildStandardGeom() {
  const parts = [];
  const base = new THREE.CylinderGeometry(0.4, 0.5, 0.5, 8); base.translate(0, 0.25, 0); parts.push(paintGeo(base, 0x6a6055));
  const pole = new THREE.CylinderGeometry(0.08, 0.1, 9.0, 6); pole.translate(0, 4.7, 0); parts.push(paintGeo(pole, 0x5a3e22));
  const fin = new THREE.ConeGeometry(0.22, 0.6, 6); fin.translate(0, 9.5, 0); parts.push(paintGeo(fin, 0x9a7a3a));
  return mergeParts(parts);
}

// Siege engine (catapult/ballista silhouette).
function buildSiegeGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x5e4026, metal = 0x555a60;
  const baseL = new THREE.BoxGeometry(3.0, 0.25, 0.25); baseL.translate(0, 0.3, 0.7); parts.push(paintGeo(baseL, wood));
  const baseR = baseL.clone(); baseR.translate(0, 0, -1.4); parts.push(baseR);
  const cross = new THREE.BoxGeometry(0.25, 0.25, 1.6); cross.translate(-1.2, 0.3, 0); parts.push(paintGeo(cross, wood));
  const up = new THREE.BoxGeometry(0.22, 1.6, 0.22); up.translate(0, 1.0, 0); parts.push(paintGeo(up, wood2));
  const arm = new THREE.BoxGeometry(3.2, 0.18, 0.18); arm.translate(1.2, 0, 0); arm.rotateZ(0.95); arm.translate(0, 1.6, 0); parts.push(paintGeo(arm, wood2));
  const cw = new THREE.BoxGeometry(0.5, 0.5, 0.5); cw.translate(-1.0, 2.7, 0); parts.push(paintGeo(cw, metal));
  const w1 = new THREE.CylinderGeometry(0.5, 0.5, 0.18, 10); w1.rotateX(Math.PI / 2); w1.translate(0.8, 0.4, 0.85); parts.push(paintGeo(w1, 0x2a2018));
  const w2 = w1.clone(); w2.translate(0, 0, -1.7); parts.push(w2);
  return mergeParts(parts);
}

// Large war-drum on an A-frame (central focal landmark).
function buildDrumGeom() {
  const parts = [];
  const wood = 0x5a3a20, hide = 0xc9a878;
  const body = new THREE.CylinderGeometry(1.1, 1.1, 1.6, 16); body.rotateX(Math.PI / 2); body.translate(0, 1.9, 0); parts.push(paintGeo(body, hide));
  const band1 = new THREE.TorusGeometry(1.12, 0.06, 4, 16); band1.translate(0, 1.9, 0.6); parts.push(paintGeo(band1, wood));
  const band2 = band1.clone(); band2.translate(0, 0, -1.2); parts.push(band2);
  const legs = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
  for (let i = 0; i < legs.length; i++) {
    const leg = new THREE.CylinderGeometry(0.09, 0.11, 2.6, 5); leg.translate(0, 1.3, 0);
    leg.rotateX(legs[i][1] * 0.32); leg.rotateZ(-legs[i][0] * 0.32);
    leg.translate(legs[i][0] * 0.95, 0, legs[i][1] * 0.75); parts.push(paintGeo(leg, wood));
  }
  return mergeParts(parts);
}

// Carved fluted stone column (grooves via radial vertex perturbation). Built at
// height 1 with base at y=0; per-instance scale sets actual height/radius.
function buildFlutedPillarGeom() {
  const g = new THREE.CylinderGeometry(0.72, 0.82, 1.0, 16, 3);
  const pos = g.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), z = pos.getZ(i);
    const r = Math.hypot(x, z);
    if (r > 0.001) {
      const theta = Math.atan2(z, x);
      const nr = r - 0.045 + Math.cos(theta * 10.0) * 0.045; // flutes
      pos.setX(i, (x / r) * nr);
      pos.setZ(i, (z / r) * nr);
    }
  }
  g.computeVertexNormals();
  paintGeo(g, 0x8a7a62);
  g.translate(0, 0.5, 0);
  return g;
}

// Broken temple plinth / steps (stacked, slightly offset blocks).
function buildPlinthGeom() {
  const parts = [];
  const s0 = new THREE.BoxGeometry(2.4, 0.3, 2.4); s0.translate(0, 0.15, 0); parts.push(paintGeo(s0, 0x9a8a70));
  const s1 = new THREE.BoxGeometry(1.9, 0.3, 1.9); s1.translate(0, 0.45, 0); parts.push(paintGeo(s1, 0x8a7a60));
  const s2 = new THREE.BoxGeometry(1.4, 0.3, 1.4); s2.translate(0.2, 0.75, -0.1); parts.push(paintGeo(s2, 0x9a8a70));
  const b = new THREE.BoxGeometry(0.8, 0.5, 0.6); b.rotateZ(0.4); b.translate(1.7, 0.25, 0.5); parts.push(paintGeo(b, 0x7a6a52));
  return mergeParts(parts);
}

// Ruined arch: two fluted columns + a CRACKED lintel (two offset/angled blocks).
function buildArchGeom() {
  const parts = [];
  const pL = buildFlutedPillarGeom(); pL.scale(1, 7.0, 1); pL.translate(-2.6, 0, 0); parts.push(pL);
  const pR = buildFlutedPillarGeom(); pR.scale(1, 7.0, 1); pR.translate(2.6, 0, 0); parts.push(pR);
  const l1 = new THREE.BoxGeometry(3.1, 0.7, 1.0); l1.translate(-1.45, 7.2, 0); l1.rotateZ(0.04); parts.push(paintGeo(l1, 0x8a7a62));
  const l2 = new THREE.BoxGeometry(3.1, 0.7, 1.0); l2.translate(1.5, 7.12, 0); l2.rotateZ(-0.05); parts.push(paintGeo(l2, 0x8a7a62));
  return mergeParts(parts);
}

// Iron brazier: a small fire bowl on three splayed legs (flame added separately
// as a reused flame mesh — NO extra point light, so the per-fragment light loop
// is unchanged on MEDIUM/A54). One merged geometry -> one instanced draw call.
function buildBrazierGeom() {
  const parts = [];
  const metal = 0x322c26, metal2 = 0x47403a;
  const bowl = new THREE.CylinderGeometry(0.62, 0.34, 0.52, 12); bowl.translate(0, 1.12, 0); parts.push(paintGeo(bowl, metal2));
  const rim = new THREE.TorusGeometry(0.62, 0.06, 4, 12); rim.rotateX(Math.PI / 2); rim.translate(0, 1.36, 0); parts.push(paintGeo(rim, metal));
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI * 2;
    const leg = new THREE.CylinderGeometry(0.05, 0.07, 1.2, 4); leg.translate(0, 0.58, 0);
    leg.rotateX(0.2 * Math.sin(a)); leg.rotateZ(0.2 * Math.cos(a));
    leg.translate(Math.cos(a) * 0.34, 0, Math.sin(a) * 0.34);
    parts.push(paintGeo(leg, metal));
  }
  return mergeParts(parts);
}

// Weapon rack: an A-frame holding a row of leaning spears (steel tips) plus a
// hung round shield. Faces +Z. One merged geometry -> one instanced draw call.
function buildWeaponRackGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x5e4026, steel = 0x9296a0, shield = 0x6b3a2a;
  const legL = new THREE.BoxGeometry(0.12, 1.8, 0.12); legL.rotateZ(0.13); legL.translate(-0.85, 0.9, 0); parts.push(paintGeo(legL, wood));
  const legR = new THREE.BoxGeometry(0.12, 1.8, 0.12); legR.rotateZ(-0.13); legR.translate(0.85, 0.9, 0); parts.push(paintGeo(legR, wood));
  const bar = new THREE.BoxGeometry(2.5, 0.12, 0.12); bar.translate(0, 1.5, 0); parts.push(paintGeo(bar, wood2));
  for (let k = 0; k < 5; k++) {
    const tx = (-1 + (k / 4) * 2) * 0.9;
    const sp = new THREE.CylinderGeometry(0.03, 0.045, 2.7, 4); sp.rotateX(0.16); sp.translate(tx, 1.35, -0.08); parts.push(paintGeo(sp, wood));
    const tip = new THREE.ConeGeometry(0.06, 0.26, 4); tip.rotateX(0.16); tip.translate(tx + 0.0, 2.62, -0.3); parts.push(paintGeo(tip, steel));
  }
  const sh = new THREE.CylinderGeometry(0.5, 0.5, 0.08, 12); sh.rotateX(Math.PI / 2); sh.translate(0.7, 1.0, 0.2); parts.push(paintGeo(sh, shield));
  return mergeParts(parts);
}

// Defensive stake barricade (chevaux de frise): a low beam with crossed angled
// sharpened stakes. One merged geometry -> one instanced draw call.
function buildBarricadeGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x36281c;
  const beam = new THREE.BoxGeometry(3.4, 0.16, 0.16); beam.translate(0, 0.92, 0); parts.push(paintGeo(beam, wood2));
  for (let k = 0; k < 4; k++) {
    const x = -1.25 + k * 0.83;
    const s1 = new THREE.CylinderGeometry(0.055, 0.08, 2.3, 5); s1.rotateZ(0.55); s1.translate(x, 0.92, 0.0); parts.push(paintGeo(s1, wood));
    const s2 = new THREE.CylinderGeometry(0.055, 0.08, 2.3, 5); s2.rotateZ(-0.55); s2.translate(x, 0.92, 0.0); parts.push(paintGeo(s2, wood));
  }
  return mergeParts(parts);
}

// Riverbank reed clump: a few tall tapered blades with a baked base->tip colour
// gradient (dark silt root -> green tip). Solid (no alpha), one instanced draw.
function buildReedGeom() {
  const positions = [], uvs = [], indices = [];
  const BLADES = 4, H = 1.8;
  let vi = 0;
  for (let b = 0; b < BLADES; b++) {
    const ang = (b / BLADES) * Math.PI * 2 + b * 0.5;
    const dx = Math.cos(ang), dz = Math.sin(ang);
    const px = -dz * 0.04, pz = dx * 0.04;
    const lean = 0.5;
    positions.push(-px, 0, -pz); uvs.push(0, 0);
    positions.push(px, 0, pz); uvs.push(1, 0);
    positions.push(dx * lean - px * 0.2, H, dz * lean - pz * 0.2); uvs.push(0, 1);
    positions.push(dx * lean + px * 0.2, H, dz * lean + pz * 0.2); uvs.push(1, 1);
    indices.push(vi, vi + 1, vi + 2, vi + 1, vi + 3, vi + 2);
    vi += 4;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  const n = positions.length / 3;
  const cols = new Float32Array(n * 3);
  const baseC = new THREE.Color(0x39431f), tipC = new THREE.Color(0x91ad57);
  const tmpC = new THREE.Color();
  for (let i = 0; i < n; i++) {
    tmpC.copy(baseC).lerp(tipC, uvs[i * 2 + 1]);
    cols[i * 3] = tmpC.r; cols[i * 3 + 1] = tmpC.g; cols[i * 3 + 2] = tmpC.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

// Grand royal pavilion: a draped canopy on corner poles with a peaked cloth roof,
// valance + gold finial. Cloth baked WHITE so per-instance instanceColor sets the
// faction palette. One merged geometry -> one instanced draw call.
function buildPavilionGeom() {
  const parts = [];
  const cloth = 0xffffff, wood = 0x4a3220, gold = 0xb8923a;
  const base = new THREE.BoxGeometry(7.0, 0.3, 5.0); base.translate(0, 0.15, 0); parts.push(paintGeo(base, 0x6a5238));
  const corners = [[3.2, 2.2], [3.2, -2.2], [-3.2, 2.2], [-3.2, -2.2]];
  for (let i = 0; i < 4; i++) {
    const p = new THREE.CylinderGeometry(0.12, 0.14, 4.0, 6); p.translate(corners[i][0], 2.0, corners[i][1]); parts.push(paintGeo(p, wood));
  }
  const roof = new THREE.ConeGeometry(5.4, 2.6, 4); roof.rotateY(Math.PI / 4); roof.translate(0, 5.3, 0); parts.push(paintGeo(roof, cloth));
  const val = new THREE.CylinderGeometry(4.7, 4.7, 0.6, 4, 1, true); val.rotateY(Math.PI / 4); val.translate(0, 3.9, 0); parts.push(paintGeo(val, cloth));
  const fin = new THREE.ConeGeometry(0.3, 1.0, 6); fin.translate(0, 6.9, 0); parts.push(paintGeo(fin, gold));
  return mergeParts(parts);
}

// Grand torana (victory-arch) gateway: two tiered stone posts spanning a ~6.8u
// gap, three stacked lintel beams, a red drape band + gold kalasha finials. You
// walk through along local Z. One merged geometry -> one instanced draw call.
function buildToranaGeom() {
  const parts = [];
  const stone = 0x9a8366, stone2 = 0x8a7358, gold = 0xb8923a, red = 0x7a2a22;
  const HW = 3.4;
  for (let s = 0; s < 2; s++) {
    const sx = s === 0 ? -HW : HW;
    const b = new THREE.BoxGeometry(1.2, 0.6, 1.2); b.translate(sx, 0.3, 0); parts.push(paintGeo(b, stone2));
    const col = new THREE.CylinderGeometry(0.45, 0.5, 6.0, 8); col.translate(sx, 3.3, 0); parts.push(paintGeo(col, stone));
    const cap = new THREE.BoxGeometry(1.1, 0.5, 1.1); cap.translate(sx, 6.4, 0); parts.push(paintGeo(cap, stone2));
  }
  const l1 = new THREE.BoxGeometry(2 * HW + 1.6, 0.6, 1.0); l1.translate(0, 6.9, 0); parts.push(paintGeo(l1, stone));
  const l2 = new THREE.BoxGeometry(2 * HW + 2.4, 0.5, 1.2); l2.translate(0, 7.5, 0); parts.push(paintGeo(l2, stone2));
  const l3 = new THREE.BoxGeometry(2 * HW + 3.0, 0.45, 1.4); l3.translate(0, 8.05, 0); parts.push(paintGeo(l3, stone));
  const drape = new THREE.BoxGeometry(2 * HW - 0.4, 0.9, 0.18); drape.translate(0, 6.15, 0.5); parts.push(paintGeo(drape, red));
  for (let k = -1; k <= 1; k++) {
    const f = new THREE.ConeGeometry(0.3, 0.9, 6); f.translate(k * (HW * 0.8), 8.6, 0); parts.push(paintGeo(f, gold));
  }
  return mergeParts(parts);
}

// Wooden watchtower: four splayed legs + cross-braces, a railed platform, and a
// small cloth canopy. One merged geometry -> one instanced draw call.
function buildWatchtowerGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x5e4026, cloth = 0x8a5a3a;
  const H = 9.0, leg = 0.95;
  const corners = [[leg, leg], [leg, -leg], [-leg, leg], [-leg, -leg]];
  for (let i = 0; i < 4; i++) {
    const cx = corners[i][0], cz = corners[i][1];
    const l = new THREE.CylinderGeometry(0.16, 0.22, H, 5); l.translate(0, H / 2, 0);
    l.rotateX(cz > 0 ? -0.06 : 0.06); l.rotateZ(cx > 0 ? 0.06 : -0.06);
    l.translate(cx, 0, cz); parts.push(paintGeo(l, wood));
  }
  const br = new THREE.BoxGeometry(2.7, 0.12, 0.12); br.rotateZ(0.7); br.translate(0, 3.2, leg); parts.push(paintGeo(br, wood2));
  const br2 = br.clone(); br2.translate(0, 0, -2 * leg); parts.push(br2);
  const plat = new THREE.BoxGeometry(3.0, 0.25, 3.0); plat.translate(0, H, 0); parts.push(paintGeo(plat, wood2));
  const rail = new THREE.BoxGeometry(3.0, 0.5, 0.1); rail.translate(0, H + 0.5, 1.4); parts.push(paintGeo(rail, wood));
  const rail2 = rail.clone(); rail2.translate(0, 0, -2.8); parts.push(rail2);
  const rail3 = new THREE.BoxGeometry(0.1, 0.5, 3.0); rail3.translate(1.4, H + 0.5, 0); parts.push(paintGeo(rail3, wood));
  const rail4 = rail3.clone(); rail4.translate(-2.8, 0, 0); parts.push(rail4);
  const roof = new THREE.ConeGeometry(2.6, 1.6, 4); roof.rotateY(Math.PI / 4); roof.translate(0, H + 1.6, 0); parts.push(paintGeo(roof, cloth));
  return mergeParts(parts);
}

// Broken-chariot wreckage: a tilted cracked floor, snapped rail + axle, a wheel
// lying half-buried, and scattered planks. One merged geometry -> one draw call.
function buildWreckGeom() {
  const parts = [];
  const wood = 0x3a2818, wood2 = 0x4a3220;
  const floor = new THREE.BoxGeometry(2.4, 0.18, 1.4); floor.rotateZ(0.5); floor.rotateX(0.12); floor.translate(0, 0.6, 0); parts.push(paintGeo(floor, wood2));
  const rail = new THREE.BoxGeometry(2.0, 0.4, 0.1); rail.rotateZ(0.5); rail.translate(0.3, 1.1, 0.6); parts.push(paintGeo(rail, wood));
  const axle = new THREE.CylinderGeometry(0.07, 0.07, 2.0, 5); axle.rotateZ(1.1); axle.translate(-0.8, 0.7, 0); parts.push(paintGeo(axle, wood));
  const wheel = new THREE.TorusGeometry(0.7, 0.12, 5, 12); wheel.rotateX(Math.PI / 2 - 0.2); wheel.translate(1.4, 0.25, 0.4); parts.push(paintGeo(wheel, 0x2a2018));
  const p1 = new THREE.BoxGeometry(1.6, 0.1, 0.2); p1.rotateY(0.6); p1.translate(-0.6, 0.06, -0.8); parts.push(paintGeo(p1, wood));
  const p2 = new THREE.BoxGeometry(1.2, 0.1, 0.18); p2.rotateY(-0.9); p2.translate(0.7, 0.06, -1.0); parts.push(paintGeo(p2, wood2));
  return mergeParts(parts);
}

// Low-poly dusty tree: tapered trunk + a couple branches + a few icosphere
// foliage clumps (golden-hour olive). One merged geometry -> one instanced draw.
function buildTreeGeom() {
  const parts = [];
  const bark = 0x4a3a26, bark2 = 0x5a4630, fol = 0x5d6b3a, fol2 = 0x6f7d44;
  const trunk = new THREE.CylinderGeometry(0.28, 0.42, 4.2, 6); trunk.translate(0, 2.1, 0); parts.push(paintGeo(trunk, bark));
  const b1 = new THREE.CylinderGeometry(0.1, 0.16, 1.8, 5); b1.rotateZ(0.8); b1.translate(0.6, 3.2, 0); parts.push(paintGeo(b1, bark2));
  const b2 = new THREE.CylinderGeometry(0.1, 0.16, 1.6, 5); b2.rotateZ(-0.7); b2.translate(-0.5, 3.4, 0.2); parts.push(paintGeo(b2, bark2));
  const f1 = new THREE.IcosahedronGeometry(2.0, 0); f1.scale(1.2, 0.9, 1.2); f1.translate(0, 5.4, 0); parts.push(paintGeo(f1, fol));
  const f2 = new THREE.IcosahedronGeometry(1.4, 0); f2.translate(1.3, 4.8, 0.3); parts.push(paintGeo(f2, fol2));
  const f3 = new THREE.IcosahedronGeometry(1.3, 0); f3.translate(-1.2, 5.0, -0.4); parts.push(paintGeo(f3, fol));
  const f4 = new THREE.IcosahedronGeometry(1.5, 0); f4.translate(0.1, 6.4, -0.2); parts.push(paintGeo(f4, fol2));
  return mergeParts(parts);
}

// Small bush/shrub: a few low icosphere clumps. Baked green; per-instance tint
// via instanceColor adds variety. One merged geometry -> one instanced draw.
function buildShrubGeom() {
  const parts = [];
  const f = 0x586a36, f2 = 0x687a44;
  const a = new THREE.IcosahedronGeometry(0.8, 0); a.scale(1.2, 0.8, 1.2); a.translate(0, 0.6, 0); parts.push(paintGeo(a, f));
  const b = new THREE.IcosahedronGeometry(0.6, 0); b.translate(0.5, 0.5, 0.2); parts.push(paintGeo(b, f2));
  const c = new THREE.IcosahedronGeometry(0.55, 0); c.translate(-0.45, 0.55, -0.2); parts.push(paintGeo(c, f));
  return mergeParts(parts);
}

// Tall dry "dharma grass" tuft (a few tapered blades, base->tip golden gradient).
// Solid (no alpha). Distinct from the short follow-grid lawn grass.
function buildDharmaGrassGeom() {
  const positions = [], uvs = [], indices = [];
  const BLADES = 6, H = 1.25;
  let vi = 0;
  for (let b = 0; b < BLADES; b++) {
    const ang = (b / BLADES) * Math.PI * 2 + b * 0.6;
    const dx = Math.cos(ang), dz = Math.sin(ang);
    const px = -dz * 0.05, pz = dx * 0.05;
    const lean = 0.32;
    positions.push(-px, 0, -pz); uvs.push(0, 0);
    positions.push(px, 0, pz); uvs.push(1, 0);
    positions.push(dx * lean - px * 0.2, H, dz * lean - pz * 0.2); uvs.push(0, 1);
    positions.push(dx * lean + px * 0.2, H, dz * lean + pz * 0.2); uvs.push(1, 1);
    indices.push(vi, vi + 1, vi + 2, vi + 1, vi + 3, vi + 2);
    vi += 4;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  const n = positions.length / 3;
  const cols = new Float32Array(n * 3);
  const baseC = new THREE.Color(0x5a4a20), tipC = new THREE.Color(0xc2a652);
  const tmpC = new THREE.Color();
  for (let i = 0; i < n; i++) {
    tmpC.copy(baseC).lerp(tipC, uvs[i * 2 + 1]);
    cols[i * 3] = tmpC.r; cols[i * 3 + 1] = tmpC.g; cols[i * 3 + 2] = tmpC.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  return g;
}

// Small lotus flower: a ring of pink petals around a gold center. One draw.
function buildLotusFlowerGeom() {
  const parts = [];
  const petal = 0xe28ab0, petal2 = 0xd06a9a, center = 0xe8c850;
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const p = new THREE.ConeGeometry(0.12, 0.4, 4); p.rotateX(0.7); p.rotateY(a);
    p.translate(Math.cos(a) * 0.12, 0.2, Math.sin(a) * 0.12);
    parts.push(paintGeo(p, k % 2 ? petal : petal2));
  }
  const c = new THREE.SphereGeometry(0.1, 6, 4); c.translate(0, 0.22, 0); parts.push(paintGeo(c, center));
  return mergeParts(parts);
}

// HERO landmark: a grand ornate war chariot (raised cab, gold posts, royal
// parasol, two big spoked wheels, tall rear standard pole + finial). Faces +X.
// One merged geometry -> one instanced draw (flag added separately at placement).
function buildHeroChariotGeom() {
  const parts = [];
  const wood = 0x5a3a20, wood2 = 0x6e4a28, gold = 0xc89a3a, deck = 0x7a5230, rail = 0x8a6a3a;
  const floor = new THREE.BoxGeometry(3.0, 0.2, 2.0); floor.translate(0, 1.15, 0); parts.push(paintGeo(floor, deck));
  const front = new THREE.BoxGeometry(0.22, 1.3, 2.0); front.translate(1.45, 1.85, 0); front.rotateZ(-0.25); parts.push(paintGeo(front, wood2));
  const rL = new THREE.BoxGeometry(3.0, 0.6, 0.14); rL.translate(0, 1.7, 0.93); parts.push(paintGeo(rL, rail));
  const rR = rL.clone(); rR.translate(0, 0, -1.86); parts.push(rR);
  const posts = [[1.4, 0.93], [1.4, -0.93], [-1.4, 0.93], [-1.4, -0.93]];
  for (let i = 0; i < 4; i++) {
    const p = new THREE.CylinderGeometry(0.06, 0.06, 1.0, 5); p.translate(posts[i][0], 1.9, posts[i][1]); parts.push(paintGeo(p, gold));
  }
  const axle = new THREE.CylinderGeometry(0.09, 0.09, 2.4, 6); axle.rotateX(Math.PI / 2); axle.translate(0, 0.95, 0); parts.push(paintGeo(axle, wood));
  const yoke = new THREE.CylinderGeometry(0.08, 0.08, 3.0, 5); yoke.rotateZ(Math.PI / 2); yoke.translate(2.4, 0.95, 0); parts.push(paintGeo(yoke, wood));
  const wheelBase = buildWheelGeom(); // axle along local Z, radius ~0.5
  const wA = wheelBase.clone(); wA.scale(1.9, 1.9, 1.0); wA.translate(0, 0.95, 1.05); parts.push(wA);
  const wB = wheelBase.clone(); wB.scale(1.9, 1.9, 1.0); wB.translate(0, 0.95, -1.05); parts.push(wB);
  const paraPole = new THREE.CylinderGeometry(0.05, 0.05, 1.9, 5); paraPole.translate(0, 2.4, 0); parts.push(paintGeo(paraPole, wood));
  const para = new THREE.ConeGeometry(1.7, 0.9, 12); para.translate(0, 3.2, 0); parts.push(paintGeo(para, 0xd8c08a));
  const pole = new THREE.CylinderGeometry(0.07, 0.09, 7.0, 6); pole.translate(-1.3, 4.5, 0); parts.push(paintGeo(pole, wood));
  const fin = new THREE.ConeGeometry(0.25, 0.8, 6); fin.translate(-1.3, 8.2, 0); parts.push(paintGeo(fin, gold));
  return mergeParts(parts);
}

// A single arrow standing on its base (y=0): shaft + steel head + crossed
// fletching. Per-instance tilt makes it read as stuck in the ground. One draw.
function buildArrowGeom() {
  const parts = [];
  const shaftC = 0x6a4a2a, headC = 0x9296a0, fletchC = 0xb8a07a;
  const shaft = new THREE.CylinderGeometry(0.018, 0.025, 1.0, 4); shaft.translate(0, 0.5, 0); parts.push(paintGeo(shaft, shaftC));
  const head = new THREE.ConeGeometry(0.05, 0.16, 4); head.translate(0, 1.06, 0); parts.push(paintGeo(head, headC));
  const f1 = new THREE.BoxGeometry(0.004, 0.16, 0.11); f1.translate(0, 0.16, 0); parts.push(paintGeo(f1, fletchC));
  const f2 = f1.clone(); f2.rotateY(Math.PI / 2); parts.push(f2);
  return mergeParts(parts);
}

// Fallen helmet: a domed bowl + rim + small crest. Metal baked WHITE so a
// per-instance instanceColor sets the steel/brass tone. One instanced draw.
function buildHelmetGeom() {
  const parts = [];
  const dome = new THREE.SphereGeometry(0.32, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.55); parts.push(paintGeo(dome, 0xffffff));
  const brim = new THREE.TorusGeometry(0.32, 0.05, 4, 10); brim.rotateX(Math.PI / 2); parts.push(paintGeo(brim, 0xffffff));
  const crest = new THREE.ConeGeometry(0.05, 0.3, 4); crest.translate(0, 0.3, 0); parts.push(paintGeo(crest, 0xffffff));
  return mergeParts(parts);
}

// ============================================================
// Phase 16 — AAA polish pass: lived-in war-camp logistics, Kurukshetra dharma
// ceremony (lamp pillars / shrines / fire-altars / diya rows), botanical colour,
// epic horizon host (war-elephants & cavalry) and smouldering-aftermath motes.
// Every composite below is built from primitives, painted with a baked vertex
// colour per part, and MERGED THROUGH mergeParts (never raw mergeGeometries) so a
// whole prop is ONE instanced draw call and the indexed/non-indexed mix can never
// reintroduce the old null-geometry world-build crash.
// ============================================================

// War-camp supply dump: stacked crates + clay storage pots + grain sacks + a
// woven basket, arranged on a ~2.5u footprint. One merged geometry -> one draw.
function buildSupplyDumpGeom() {
  const parts = [];
  const wood = 0x6a4a28, wood2 = 0x59401f, clay = 0x9a5230, clay2 = 0x7a3c20,
        sack = 0xbcae84, wick = 0x8a6a40, lid = 0x4e3a1f;
  const mkCrate = (w, h, d, x, y, z, c) => {
    const b = new THREE.BoxGeometry(w, h, d); b.translate(x, y, z); parts.push(paintGeo(b, c));
    const l = new THREE.BoxGeometry(w * 1.02, 0.05, d * 1.02); l.translate(x, y + h * 0.5, z); parts.push(paintGeo(l, lid));
  };
  mkCrate(1.0, 0.9, 1.0, -0.55, 0.45, -0.25, wood);
  mkCrate(0.8, 0.75, 0.8, -0.6, 1.27, -0.25, wood2);
  mkCrate(0.95, 0.8, 0.95, 0.55, 0.4, 0.4, wood2);
  const mkPot = (x, z, s) => {
    const body = new THREE.SphereGeometry(0.26 * s, 8, 6); body.scale(1, 1.15, 1); body.translate(x, 0.30 * s, z); parts.push(paintGeo(body, clay));
    const neck = new THREE.CylinderGeometry(0.12 * s, 0.16 * s, 0.16 * s, 8); neck.translate(x, 0.58 * s, z); parts.push(paintGeo(neck, clay2));
  };
  mkPot(0.55, -0.6, 1.0); mkPot(1.05, -0.2, 0.85);
  const s1 = new THREE.SphereGeometry(0.34, 6, 5); s1.scale(1.0, 0.85, 1.3); s1.translate(-0.1, 0.3, 0.95); parts.push(paintGeo(s1, sack));
  const s2 = new THREE.SphereGeometry(0.3, 6, 5); s2.scale(1.0, 0.85, 1.2); s2.translate(0.5, 0.28, 1.05); parts.push(paintGeo(s2, sack));
  const bk = new THREE.CylinderGeometry(0.3, 0.24, 0.5, 8); bk.translate(1.25, 0.25, -0.7); parts.push(paintGeo(bk, wick));
  return mergeParts(parts);
}

// Cross-stacked firewood pile (alternating log courses). One merged draw call.
function buildFirewoodStackGeom() {
  const parts = [];
  const cols = [0x5a4026, 0x6a4a2a, 0x4e3722];
  let ci = 0;
  const log = (len, x, y, z, alongX) => {
    const g = new THREE.CylinderGeometry(0.11, 0.12, len, 6);
    if (alongX) g.rotateZ(Math.PI / 2); else g.rotateX(Math.PI / 2);
    g.translate(x, y, z);
    parts.push(paintGeo(g, cols[ci++ % cols.length]));
  };
  for (let i = 0; i < 5; i++) log(1.7, -0.8 + i * 0.4, 0.13, 0, false);
  for (let i = 0; i < 4; i++) log(1.7, 0, 0.40, -0.6 + i * 0.4, true);
  for (let i = 0; i < 3; i++) log(1.5, -0.4 + i * 0.4, 0.66, 0, false);
  return mergeParts(parts);
}

// Bullock supply cart (distinct from the war rathas): a flat cargo bed with side
// rails, grain sacks, forward draw-shafts/yoke, and two big spoked wheels merged
// in (static). Faces +X. One merged geometry -> one instanced draw call.
function buildBullockCartGeom() {
  const parts = [];
  const wood = 0x5a3e22, wood2 = 0x6a4a28, sackC = 0xbcae84, frameC = 0x4a3220;
  const bed = new THREE.BoxGeometry(2.6, 0.16, 1.5); bed.translate(0, 0.95, 0); parts.push(paintGeo(bed, wood));
  const rL = new THREE.BoxGeometry(2.6, 0.4, 0.1); rL.translate(0, 1.2, 0.7); parts.push(paintGeo(rL, wood2));
  const rR = rL.clone(); rR.translate(0, 0, -1.4); parts.push(rR);
  const rB = new THREE.BoxGeometry(0.1, 0.4, 1.5); rB.translate(-1.3, 1.2, 0); parts.push(paintGeo(rB, wood2));
  for (let k = 0; k < 3; k++) { const s = new THREE.SphereGeometry(0.36, 6, 5); s.scale(1, 0.8, 1.1); s.translate(-0.6 + k * 0.6, 1.3, 0); parts.push(paintGeo(s, sackC)); }
  const shA = new THREE.CylinderGeometry(0.05, 0.06, 2.4, 5); shA.rotateZ(Math.PI / 2); shA.translate(2.0, 0.9, 0.5); parts.push(paintGeo(shA, frameC));
  const shB = shA.clone(); shB.translate(0, 0, -1.0); parts.push(shB);
  const yoke = new THREE.CylinderGeometry(0.05, 0.05, 1.4, 5); yoke.rotateX(Math.PI / 2); yoke.translate(3.1, 0.9, 0); parts.push(paintGeo(yoke, frameC));
  const axle = new THREE.CylinderGeometry(0.06, 0.06, 1.7, 6); axle.rotateX(Math.PI / 2); axle.translate(-0.3, 0.55, 0); parts.push(paintGeo(axle, wood));
  const wheelBase = buildWheelGeom(); // axle along local Z, radius ~0.5
  const wA = wheelBase.clone(); wA.scale(1.4, 1.4, 1.0); wA.translate(-0.3, 0.55, 0.85); parts.push(wA);
  const wB = wheelBase.clone(); wB.scale(1.4, 1.4, 1.0); wB.translate(-0.3, 0.55, -0.85); parts.push(wB);
  return mergeParts(parts);
}

// Deepa-stambha (temple lamp-pillar): a stepped base, collared shaft, a top lamp
// drum ringed with brass oil-cups, and a finial. Lit by instanced ritual flames
// placed at the cups (no point light). One merged geometry -> one instanced draw.
function buildDeepaStambhaGeom() {
  const parts = [];
  const stone = 0x9a8366, stone2 = 0x8a7358, brass = 0xb8923a, dark = 0x6a5a44;
  const b0 = new THREE.BoxGeometry(1.3, 0.3, 1.3); b0.translate(0, 0.15, 0); parts.push(paintGeo(b0, stone2));
  const b1 = new THREE.BoxGeometry(1.0, 0.28, 1.0); b1.translate(0, 0.44, 0); parts.push(paintGeo(b1, stone));
  const b2 = new THREE.BoxGeometry(0.72, 0.26, 0.72); b2.translate(0, 0.71, 0); parts.push(paintGeo(b2, stone2));
  const sh = new THREE.CylinderGeometry(0.26, 0.32, 4.0, 10); sh.translate(0, 2.84, 0); parts.push(paintGeo(sh, stone));
  const r1 = new THREE.TorusGeometry(0.3, 0.05, 4, 12); r1.rotateX(Math.PI / 2); r1.translate(0, 1.4, 0); parts.push(paintGeo(r1, dark));
  const r2 = r1.clone(); r2.translate(0, 1.2, 0); parts.push(r2);
  const drum = new THREE.CylinderGeometry(0.6, 0.5, 0.4, 12); drum.translate(0, 5.0, 0); parts.push(paintGeo(drum, stone2));
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2;
    const cup = new THREE.CylinderGeometry(0.1, 0.07, 0.12, 6);
    cup.translate(Math.cos(a) * 0.52, 5.26, Math.sin(a) * 0.52);
    parts.push(paintGeo(cup, brass));
  }
  const fin = new THREE.ConeGeometry(0.18, 0.5, 8); fin.translate(0, 5.55, 0); parts.push(paintGeo(fin, brass));
  return mergeParts(parts);
}

// Small roadside dharma shrine: a stepped plinth, three enclosing walls (open
// front) around an idol block, a tiered shikhara spire + gold kalasha finial.
// One merged geometry -> one instanced draw call.
function buildShrineGeom() {
  const parts = [];
  const stone = 0x9a8870, stone2 = 0x877a64, idol = 0x6a5a4a, gold = 0xb8923a;
  const p0 = new THREE.BoxGeometry(2.0, 0.3, 1.6); p0.translate(0, 0.15, 0); parts.push(paintGeo(p0, stone2));
  const p1 = new THREE.BoxGeometry(1.6, 0.3, 1.3); p1.translate(0, 0.45, 0); parts.push(paintGeo(p1, stone));
  const back = new THREE.BoxGeometry(1.4, 1.5, 0.16); back.translate(0, 1.35, -0.5); parts.push(paintGeo(back, stone2));
  const sL = new THREE.BoxGeometry(0.16, 1.5, 1.0); sL.translate(-0.62, 1.35, 0.0); parts.push(paintGeo(sL, stone2));
  const sR = sL.clone(); sR.translate(1.24, 0, 0); parts.push(sR);
  const id = new THREE.BoxGeometry(0.4, 0.8, 0.3); id.translate(0, 1.0, -0.3); parts.push(paintGeo(id, idol));
  const t0 = new THREE.BoxGeometry(1.5, 0.4, 1.2); t0.translate(0, 2.2, 0); parts.push(paintGeo(t0, stone));
  const t1 = new THREE.BoxGeometry(1.1, 0.4, 0.9); t1.translate(0, 2.6, 0); parts.push(paintGeo(t1, stone2));
  const t2 = new THREE.BoxGeometry(0.7, 0.4, 0.6); t2.translate(0, 3.0, 0); parts.push(paintGeo(t2, stone));
  const cap = new THREE.ConeGeometry(0.4, 0.5, 6); cap.translate(0, 3.5, 0); parts.push(paintGeo(cap, stone2));
  const kal = new THREE.SphereGeometry(0.12, 8, 6); kal.translate(0, 3.85, 0); parts.push(paintGeo(kal, gold));
  return mergeParts(parts);
}

// Havan-kund (square sacred fire-altar): a stepped stone/brick base, a hollow
// square brick rim, an ash bed and four corner kalasha. A ritual flame is placed
// at the centre separately. One merged geometry -> one instanced draw call.
function buildFireAltarGeom() {
  const parts = [];
  const brick = 0x8a4a32, brick2 = 0x6e3a26, stone = 0x9a8366, ash = 0x2a2420, gold = 0xb8923a;
  const b0 = new THREE.BoxGeometry(1.8, 0.4, 1.8); b0.translate(0, 0.2, 0); parts.push(paintGeo(b0, stone));
  const b1 = new THREE.BoxGeometry(1.4, 0.4, 1.4); b1.translate(0, 0.6, 0); parts.push(paintGeo(b1, brick2));
  const half = 0.6, rimY = 1.0;
  const wN = new THREE.BoxGeometry(1.3, 0.4, 0.18); wN.translate(0, rimY, half); parts.push(paintGeo(wN, brick));
  const wS = wN.clone(); wS.translate(0, 0, -2 * half); parts.push(wS);
  const wE = new THREE.BoxGeometry(0.18, 0.4, 1.3 - 0.36); wE.translate(half, rimY, 0); parts.push(paintGeo(wE, brick));
  const wW = wE.clone(); wW.translate(-2 * half, 0, 0); parts.push(wW);
  const bed = new THREE.BoxGeometry(1.0, 0.1, 1.0); bed.translate(0, 0.85, 0); parts.push(paintGeo(bed, ash));
  for (let k = 0; k < 4; k++) {
    const sx = (k & 1) ? half : -half, sz = (k & 2) ? half : -half;
    const kp = new THREE.SphereGeometry(0.1, 6, 5); kp.translate(sx, 1.28, sz); parts.push(paintGeo(kp, gold));
  }
  return mergeParts(parts);
}

// Tiny clay oil-lamp (diya): a shallow bowl + rim + pinched spout. Base at y=0.
// Lit by an instanced ritual flame placed at its centre. One merged draw call.
function buildDiyaGeom() {
  const parts = [];
  const clay = 0x9a5230, clay2 = 0x7a3c20;
  const bowl = new THREE.CylinderGeometry(0.16, 0.10, 0.10, 8); bowl.translate(0, 0.06, 0); parts.push(paintGeo(bowl, clay));
  const rim = new THREE.TorusGeometry(0.15, 0.02, 3, 8); rim.rotateX(Math.PI / 2); rim.translate(0, 0.11, 0); parts.push(paintGeo(rim, clay2));
  const spout = new THREE.ConeGeometry(0.05, 0.08, 4); spout.rotateZ(-0.7); spout.translate(0.16, 0.11, 0); parts.push(paintGeo(spout, clay));
  return mergeParts(parts);
}

// Small marigold / wildflower tuft: a few blooms (saffron / orange / red / white)
// on short green stems. Baked vertex colour. One merged geometry -> one draw.
function buildMarigoldTuftGeom() {
  const parts = [];
  const stem = 0x4e6b2e;
  const blooms = [0xffa726, 0xf57f17, 0xffca28, 0xe53935, 0xf5f0d8];
  for (let k = 0; k < 5; k++) {
    const a = (k / 5) * Math.PI * 2 + k * 0.6;
    const lx = Math.cos(a) * 0.12, lz = Math.sin(a) * 0.12;
    const h = 0.18 + (k % 2) * 0.08;
    const st = new THREE.CylinderGeometry(0.012, 0.018, h, 3); st.translate(lx, h * 0.5, lz); parts.push(paintGeo(st, stem));
    const bl = new THREE.IcosahedronGeometry(0.07, 0); bl.scale(1, 0.8, 1); bl.translate(lx, h + 0.03, lz); parts.push(paintGeo(bl, blooms[k % blooms.length]));
  }
  return mergeParts(parts);
}

// Hanging marigold festoon garland: a sagging strand of beads from x=0..1 (unit
// length; per-instance X-scale sets the span). Alternating bloom/leaf colours.
// One merged geometry -> one instanced draw call. (HIGH/ULTRA decorative.)
function buildGarlandGeom() {
  const parts = [];
  const N = 14, sag = 0.34;
  const marig = [0xffa726, 0xf57f17, 0xffca28], leaf = 0x4e6b2e;
  for (let i = 0; i <= N; i++) {
    const t = i / N;
    const x = t;
    const y = -sag * 4.0 * t * (1.0 - t); // parabolic droop, 0 at the two ends
    const bead = new THREE.IcosahedronGeometry(0.05, 0); bead.translate(x, y, 0);
    parts.push(paintGeo(bead, (i % 3 === 0) ? leaf : marig[i % marig.length]));
  }
  return mergeParts(parts);
}

// ============================================================
// Round 2 — deep-detail builders (cremation ground, lived-in camp craft,
// memorials, sharashayya). SAME rules as the Phase-16 builders: every composite
// is built from primitives, painted with a baked vertex colour per part, and
// MERGED THROUGH mergeParts (NEVER raw mergeGeometries) so each whole prop is ONE
// instanced draw call and the mixed indexed/non-indexed parts (cylinders/boxes/
// tori are indexed, icosahedra are not) can never reintroduce the old
// null-geometry world-build crash.
// ============================================================

// Funeral pyre (chita): an earth bier base, four cross-stacked log courses, a
// rope-bound shroud, four corner stakes and a few marigold offerings. Lit pyres
// fold a flame into the shared additive ritual-flame mesh (NO point light). Base
// at y=0. One merged geometry -> one instanced draw call.
function buildFuneralPyreGeom() {
  const parts = [];
  const earth = 0x463624, shroud = 0xd8cdb8, rope = 0x9a8255, stakeC = 0x36281a;
  const logCols = [0x5a4026, 0x6a4a2a, 0x4e3722];
  const base = new THREE.BoxGeometry(2.5, 0.2, 1.5); base.translate(0, 0.1, 0); parts.push(paintGeo(base, earth));
  let ci = 0;
  const log = (len, x, y, z, alongX) => {
    const g = new THREE.CylinderGeometry(0.1, 0.11, len, 6);
    if (alongX) g.rotateZ(Math.PI / 2); else g.rotateX(Math.PI / 2);
    g.translate(x, y, z);
    parts.push(paintGeo(g, logCols[ci++ % logCols.length]));
  };
  for (let i = 0; i < 4; i++) log(1.5, -0.75 + i * 0.5, 0.30, 0, false);   // course 1 (across Z)
  for (let i = 0; i < 5; i++) log(2.3, 0, 0.52, -0.6 + i * 0.3, true);     // course 2 (along X)
  for (let i = 0; i < 4; i++) log(1.4, -0.6 + i * 0.4, 0.74, 0, false);    // course 3 (across Z)
  for (let i = 0; i < 3; i++) log(2.1, 0, 0.95, -0.35 + i * 0.35, true);   // top bed (along X)
  const body = new THREE.CapsuleGeometry(0.26, 1.5, 3, 6);
  body.rotateZ(Math.PI / 2); body.scale(1, 0.7, 1); body.translate(0, 1.18, 0);
  parts.push(paintGeo(body, shroud));
  for (let k = 0; k < 2; k++) {
    const band = new THREE.TorusGeometry(0.27, 0.03, 3, 8);
    band.rotateY(Math.PI / 2); band.translate(-0.5 + k * 1.0, 1.18, 0);
    parts.push(paintGeo(band, rope));
  }
  const corners = [[1.15, 0.7], [1.15, -0.7], [-1.15, 0.7], [-1.15, -0.7]];
  for (let i = 0; i < corners.length; i++) {
    const st = new THREE.CylinderGeometry(0.05, 0.06, 1.4, 4); st.translate(0, 0.55, 0);
    st.rotateZ(-corners[i][0] * 0.11); st.rotateX(corners[i][1] * 0.11);
    st.translate(corners[i][0], 0, corners[i][1]);
    parts.push(paintGeo(st, stakeC));
  }
  const blooms = [0xffa726, 0xf57f17, 0xffca28];
  for (let k = 0; k < 3; k++) {
    const bl = new THREE.IcosahedronGeometry(0.07, 0); bl.scale(1, 0.7, 1);
    bl.translate(-0.5 + k * 0.5, 1.42, (k % 2 ? 0.12 : -0.12));
    parts.push(paintGeo(bl, blooms[k % blooms.length]));
  }
  return mergeParts(parts);
}

// Camp cook-station: a low stone fire-ring with an ash bed and a splayed iron
// tripod holding a round cauldron (degchi) by a bail + hook. A small cooking
// flame is folded into the shared additive flame mesh (NO point light). Base at
// y=0. One merged geometry -> one instanced draw call.
function buildCookStationGeom() {
  const parts = [];
  const stone = 0x6a6258, ash = 0x2a2420, iron = 0x2c2a2e, iron2 = 0x3c3a40,
        pot = 0x33302c, pot2 = 0x45352a;
  const ring = new THREE.TorusGeometry(0.5, 0.1, 4, 12); ring.rotateX(Math.PI / 2); ring.translate(0, 0.08, 0); parts.push(paintGeo(ring, stone));
  const bed = new THREE.CylinderGeometry(0.42, 0.42, 0.06, 10); bed.translate(0, 0.05, 0); parts.push(paintGeo(bed, ash));
  const up = new THREE.Vector3(0, 1, 0);
  const apex = new THREE.Vector3(0, 1.5, 0);
  for (let k = 0; k < 3; k++) {
    const a = (k / 3) * Math.PI * 2 + 0.4;
    const foot = new THREE.Vector3(Math.cos(a) * 0.55, 0, Math.sin(a) * 0.55);
    const len = apex.distanceTo(foot);
    const leg = new THREE.CylinderGeometry(0.025, 0.035, len, 4);
    leg.translate(0, len / 2, 0);
    leg.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(up, apex.clone().sub(foot).normalize()));
    leg.translate(foot.x, foot.y, foot.z);
    parts.push(paintGeo(leg, iron));
  }
  const potBody = new THREE.SphereGeometry(0.34, 10, 8); potBody.scale(1, 0.85, 1); potBody.translate(0, 0.82, 0); parts.push(paintGeo(potBody, pot));
  const rim = new THREE.CylinderGeometry(0.3, 0.34, 0.12, 10, 1, true); rim.translate(0, 1.04, 0); parts.push(paintGeo(rim, pot2));
  const handle = new THREE.TorusGeometry(0.3, 0.02, 3, 8, Math.PI); handle.translate(0, 1.06, 0); parts.push(paintGeo(handle, iron2));
  const hook = new THREE.CylinderGeometry(0.012, 0.012, 0.42, 3); hook.translate(0, 1.3, 0); parts.push(paintGeo(hook, iron2));
  return mergeParts(parts);
}

// Memorial hero-stone (viragal) + cairn: a stack of flat river stones beside an
// upright carved slab with a capped finial and a vermilion (sindoor) mark, and a
// flat offering stone. Lit graves fold a tiny votive flame in. Base at y=0. One
// merged geometry -> one instanced draw call.
function buildMemorialCairnGeom() {
  const parts = [];
  const stoneCols = [0x8a8276, 0x9a9082, 0x6f685c];
  const slab = 0x877c66, sindoor = 0xb5341a, offer = 0x7a7062;
  let y = 0;
  for (let i = 0; i < 6; i++) {
    const r = 0.42 - i * 0.05, h = 0.12;
    const st = new THREE.CylinderGeometry(r * 0.9, r, h, 7); st.scale(1, 1, 0.8);
    st.translate((i % 2 ? 1 : -1) * 0.04 * i, y + h / 2, (i % 3 ? -1 : 1) * 0.03 * i);
    parts.push(paintGeo(st, stoneCols[i % stoneCols.length]));
    y += h - 0.01;
  }
  const sl = new THREE.BoxGeometry(0.5, 1.1, 0.14); sl.translate(0.7, 0.55, 0); parts.push(paintGeo(sl, slab));
  const cap = new THREE.BoxGeometry(0.56, 0.14, 0.2); cap.translate(0.7, 1.16, 0); parts.push(paintGeo(cap, slab));
  const fin = new THREE.CylinderGeometry(0.1, 0.14, 0.2, 6); fin.translate(0.7, 1.32, 0); parts.push(paintGeo(fin, slab));
  const mark = new THREE.BoxGeometry(0.14, 0.22, 0.03); mark.translate(0.7, 0.7, 0.08); parts.push(paintGeo(mark, sindoor));
  const of = new THREE.BoxGeometry(0.4, 0.08, 0.3); of.translate(0.7, 0.04, 0.34); parts.push(paintGeo(of, offer));
  return mergeParts(parts);
}

// Fletched arrow stuck head-down in the ground (shaft + 3 vanes near the nock),
// for the dense "sharashayya" bed-of-arrows fields. Base at y=0; per-instance
// tilt/spin/length set in the scatter. One merged geometry -> one instanced draw.
function buildFletchedArrowGeom() {
  const parts = [];
  const shaftC = 0x4a3420, fletchA = 0xb0a890, fletchB = 0x8a3326;
  const shaft = new THREE.CylinderGeometry(0.012, 0.018, 0.9, 4); shaft.translate(0, 0.36, 0); parts.push(paintGeo(shaft, shaftC));
  for (let k = 0; k < 3; k++) {
    const van = new THREE.BoxGeometry(0.004, 0.14, 0.07); van.translate(0, 0.7, 0.045); van.rotateY((k / 3) * Math.PI * 2);
    parts.push(paintGeo(van, k === 1 ? fletchB : fletchA));
  }
  return mergeParts(parts);
}

// ============================================================
// Phase 16 GLSL — instanced ritual flame (reads instanceMatrix for per-lamp
// phase, so hundreds of diya/altar flames are ONE additive draw), drifting
// ash/cinder motes, and distant horizon pyre glow. All animate off the shared
// fxTime uniform -> zero per-frame JS / zero per-frame allocation.
// ============================================================
const RITUAL_FLAME_VS = /* glsl */`
  uniform float uTime;
  varying vec2 vUv;
  void main() {
    vUv = uv;
    vec4 wo = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
    float phase = wo.x * 0.5 + wo.z * 0.6;
    float flick = 1.0 + sin(uTime * 8.5 + phase) * 0.22 + sin(uTime * 13.7 + phase * 1.7) * 0.12;
    vec3 pos = position;
    pos.xz *= mix(1.0, flick, smoothstep(0.0, 1.0, uv.y));
    pos.y  *= flick;
    vec4 world = modelMatrix * instanceMatrix * vec4(pos, 1.0);
    gl_Position = projectionMatrix * viewMatrix * world;
  }
`;
const RITUAL_FLAME_FS = /* glsl */`
  uniform float uTime;
  varying vec2 vUv;
  void main() {
    vec3 hot = vec3(1.0, 0.86, 0.40);
    vec3 cool = vec3(0.98, 0.42, 0.12);
    vec3 col = mix(hot, cool, smoothstep(0.0, 0.85, vUv.y));
    float alpha = (1.0 - vUv.y) * 0.95;
    alpha *= 0.82 + sin(uTime * 10.0 + vUv.y * 7.0) * 0.18;
    alpha *= 1.0 - smoothstep(0.40, 0.5, abs(vUv.x - 0.5));
    if (alpha < 0.02) discard;
    gl_FragColor = vec4(col, alpha);
  }
`;
// Drifting ash/cinder motes over the charred centre (GPU points; slow rise +
// swirl recycled in-shader; a few seeds glow warm as live cinders).
const ASH_VS = /* glsl */`
  attribute float aSeed;
  uniform float uTime;
  varying float vSeed;
  varying float vFog;
  varying float vLife;
  void main() {
    vSeed = aSeed;
    vec3 p = position;
    float rise = mod(uTime * (0.5 + aSeed * 0.7) + aSeed * 40.0, 14.0);
    vLife = rise / 14.0;
    p.y += rise;
    p.x += sin(uTime * 0.25 + aSeed * 30.0) * 2.0;
    p.z += cos(uTime * 0.22 + aSeed * 22.0) * 2.0;
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    vFog = -mv.z;
    gl_PointSize = (1.6 + aSeed * 2.6) * (170.0 / max(1.0, -mv.z));
    gl_Position = projectionMatrix * mv;
  }
`;
const ASH_FS = /* glsl */`
  uniform vec3 uColor, uEmber, uFogColor;
  uniform float uFogDensity;
  varying float vSeed;
  varying float vFog;
  varying float vLife;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.0, d) * (0.32 * (1.0 - vLife));
    if (a < 0.02) discard;
    vec3 col = mix(uColor, uEmber, step(0.82, vSeed)); // ~18% live cinders
    col = mix(col, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
    gl_FragColor = vec4(col, a);
  }
`;
// Distant horizon pyre glow: camera-facing additive billboard with a soft flame
// core + flicker, sitting on the far host line (reads as burning camps at dusk).
const DFIRE_VS = /* glsl */`
  attribute vec3 aBase;
  attribute vec2 aParam;   // size, phase
  uniform float uTime;
  varying vec2 vUv;
  varying float vFlick;
  varying float vFog;
  void main() {
    vUv = uv;
    float ph = aParam.y;
    float flick = 0.8 + 0.2 * sin(uTime * 7.0 + ph) + 0.12 * sin(uTime * 11.0 + ph * 1.7);
    vFlick = flick;
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    float s = aParam.x;
    vec3 world = aBase + camRight * position.x * s + camUp * (position.y + 0.5) * s * flick;
    vec4 mv = viewMatrix * vec4(world, 1.0);
    vFog = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
const DFIRE_FS = /* glsl */`
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  varying vec2 vUv;
  varying float vFlick;
  varying float vFog;
  void main() {
    vec2 d = vUv - vec2(0.5, 0.32);
    d.x *= 1.2;
    float core = smoothstep(0.5, 0.0, length(d));
    float a = core * (0.5 + 0.5 * vFlick) * 0.7;
    if (a < 0.02) discard;
    vec3 col = mix(vec3(1.0, 0.45, 0.12), vec3(1.0, 0.8, 0.3), core);
    col = mix(col, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 0.6));
    gl_FragColor = vec4(col, a);
  }
`;

// Procedural tileable silhouette of a massed war-host: a war-elephant with a
// flagged howdah, a horse + lancer, and a chariot. Black alpha shapes used by the
// distant war-beast billboards (sits in front of the infantry silhouette row).
function makeWarBeastSilhouetteTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 96;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 256, 96);
  g.fillStyle = '#000'; g.strokeStyle = '#000'; g.lineCap = 'round'; g.lineJoin = 'round';
  // --- War-elephant with howdah ---
  g.beginPath(); g.ellipse(58, 58, 30, 20, 0, 0, Math.PI * 2); g.fill();   // body
  g.beginPath(); g.ellipse(30, 56, 12, 13, 0, 0, Math.PI * 2); g.fill();   // head
  g.lineWidth = 7; g.beginPath(); g.moveTo(22, 58); g.quadraticCurveTo(12, 70, 16, 84); g.stroke(); // trunk
  g.beginPath(); g.ellipse(35, 52, 8, 10, 0, 0, Math.PI * 2); g.fill();    // ear
  g.fillRect(40, 70, 7, 18); g.fillRect(54, 72, 7, 16); g.fillRect(68, 72, 7, 16); g.fillRect(80, 70, 7, 18); // legs
  g.lineWidth = 3; g.beginPath(); g.moveTo(24, 62); g.lineTo(14, 68); g.stroke(); // tusk
  g.fillRect(48, 30, 26, 14);                                              // howdah
  g.fillRect(50, 20, 3, 12); g.fillRect(69, 20, 3, 12);                    // canopy posts
  g.beginPath(); g.moveTo(46, 22); g.lineTo(76, 22); g.lineTo(61, 12); g.closePath(); g.fill(); // canopy roof
  g.lineWidth = 2; g.beginPath(); g.moveTo(61, 12); g.lineTo(61, 2); g.stroke(); g.fillRect(61, 2, 10, 5); // flag
  // --- Horse + lancer ---
  g.beginPath(); g.ellipse(135, 64, 20, 11, 0, 0, Math.PI * 2); g.fill();
  g.fillRect(120, 68, 4, 18); g.fillRect(130, 70, 4, 16); g.fillRect(142, 70, 4, 16); g.fillRect(150, 68, 4, 18);
  g.lineWidth = 8; g.beginPath(); g.moveTo(152, 60); g.quadraticCurveTo(160, 48, 156, 42); g.stroke();
  g.beginPath(); g.ellipse(157, 40, 5, 4, 0, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.ellipse(134, 46, 5, 8, 0, 0, Math.PI * 2); g.fill();
  g.beginPath(); g.arc(134, 36, 4, 0, Math.PI * 2); g.fill();
  g.lineWidth = 2; g.beginPath(); g.moveTo(140, 44); g.lineTo(150, 20); g.stroke(); // lance
  // --- Chariot + horse ---
  g.beginPath(); g.ellipse(196, 66, 18, 9, 0, 0, Math.PI * 2); g.fill();
  g.fillRect(184, 70, 3, 14); g.fillRect(192, 72, 3, 12); g.fillRect(200, 72, 3, 12); g.fillRect(206, 70, 3, 14);
  g.lineWidth = 7; g.beginPath(); g.moveTo(210, 62); g.quadraticCurveTo(218, 52, 214, 46); g.stroke();
  g.beginPath(); g.ellipse(215, 44, 4, 4, 0, 0, Math.PI * 2); g.fill();
  g.fillRect(222, 54, 22, 16);                                            // cab
  g.lineWidth = 3; g.beginPath(); g.arc(230, 72, 9, 0, Math.PI * 2); g.stroke(); // wheel
  g.beginPath(); g.ellipse(232, 46, 5, 8, 0, 0, Math.PI * 2); g.fill();   // driver
  g.lineWidth = 2; g.beginPath(); g.moveTo(243, 54); g.lineTo(243, 24); g.stroke(); g.fillRect(243, 24, 9, 6); // standard
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// ============================================================
// Reusable axis vectors (don't allocate per call).
// ============================================================
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

// ============================================================
// Round 3 — deep-detail builders + GLSL (charred war-dead snags, fallen iconic
// arms, ground-scavenger + distant-skyline silhouettes). SAME rules as the
// earlier builders: every composite is built from primitives, painted with a
// baked vertex colour per part, and MERGED THROUGH mergeParts (NEVER raw
// mergeGeometries) so mixed indexed/non-indexed parts (cylinders/cones/boxes/
// tori are indexed; icosahedra/spheres vary) can never reintroduce the old
// null-geometry world-build crash.
// ============================================================

// Charred war-dead tree: a blackened, LEAFLESS snapped trunk with a few bare
// broken branches + pale splintered tips. Deliberately distinct from the living
// golden perimeter groves — reads as scorched by the battle. Base at y=0. One
// merged geometry -> one instanced draw call.
function buildCharredTreeGeom() {
  const parts = [];
  const char = 0x18120f, char2 = 0x2a221c, ash = 0x3c352d;
  const trunk = new THREE.CylinderGeometry(0.16, 0.42, 4.4, 6); trunk.translate(0, 2.2, 0); parts.push(paintGeo(trunk, char));
  // Bare broken branches (no foliage).
  const b1 = new THREE.CylinderGeometry(0.04, 0.12, 1.9, 5); b1.rotateZ(0.95); b1.translate(0.78, 3.4, 0.1); parts.push(paintGeo(b1, char2));
  const b2 = new THREE.CylinderGeometry(0.035, 0.10, 1.5, 5); b2.rotateZ(-0.85); b2.rotateX(0.35); b2.translate(-0.5, 3.7, 0.25); parts.push(paintGeo(b2, char2));
  const b3 = new THREE.CylinderGeometry(0.03, 0.08, 1.1, 4); b3.rotateZ(0.5); b3.rotateX(-0.4); b3.translate(0.5, 4.2, -0.3); parts.push(paintGeo(b3, char2));
  // Secondary twigs off the main branches.
  const t1 = new THREE.CylinderGeometry(0.018, 0.045, 0.7, 4); t1.rotateZ(1.3); t1.translate(1.5, 3.95, 0.1); parts.push(paintGeo(t1, char2));
  const t2 = new THREE.CylinderGeometry(0.015, 0.04, 0.6, 4); t2.rotateZ(-1.15); t2.translate(-1.1, 4.05, 0.3); parts.push(paintGeo(t2, char2));
  // Jagged snapped-top splinters (pale fresh-broken wood under the char).
  for (let k = 0; k < 3; k++) {
    const sp = new THREE.ConeGeometry(0.05, 0.45 + k * 0.18, 4);
    sp.rotateZ((k - 1) * 0.24);
    sp.translate((k - 1) * 0.08, 4.55 + k * 0.12, (k % 2 ? 0.06 : -0.05));
    parts.push(paintGeo(sp, ash));
  }
  return mergeParts(parts);
}

// Fallen arms of the Mahabharata: a dropped GADA (knobbed war-mace), a DHANUSH
// (recurve longbow + string) and a PARASHU (battle-axe) lying together in the
// dirt — iconic weapons absent from the existing spear/sword/arrow clutter.
// Baked vertex colour; everything lies on the ground (base at y~0). One merged
// geometry -> one instanced draw call.
function buildFallenArmsGeom() {
  const parts = [];
  const wood = 0x4a3220, wood2 = 0x5a3e24, steel = 0x8a8d92, steel2 = 0x676b71,
        brass = 0x9a7a3a, bowW = 0x6a4a26, string = 0xb8ad90;

  // --- GADA (mace): haft lying along +X, heavy knobbed head at the +X end. ---
  const haft = new THREE.CylinderGeometry(0.05, 0.06, 1.5, 6); haft.rotateZ(Math.PI / 2); haft.translate(0.05, 0.08, 0.0); parts.push(paintGeo(haft, wood));
  const grip = new THREE.CylinderGeometry(0.065, 0.065, 0.34, 6); grip.rotateZ(Math.PI / 2); grip.translate(-0.5, 0.08, 0.0); parts.push(paintGeo(grip, wood2));
  const pommel = new THREE.SphereGeometry(0.075, 6, 5); pommel.translate(-0.78, 0.075, 0.0); parts.push(paintGeo(pommel, brass));
  const head = new THREE.IcosahedronGeometry(0.2, 0); head.translate(0.92, 0.18, 0.0); parts.push(paintGeo(head, steel));
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2;
    const kb = new THREE.IcosahedronGeometry(0.06, 0);
    kb.translate(0.92 + Math.cos(a) * 0.18, 0.18 + Math.sin(a) * 0.18, 0.0);
    parts.push(paintGeo(kb, steel2));
  }
  const kbz1 = new THREE.IcosahedronGeometry(0.06, 0); kbz1.translate(0.92, 0.18, 0.2); parts.push(paintGeo(kbz1, steel2));
  const kbz2 = new THREE.IcosahedronGeometry(0.06, 0); kbz2.translate(0.92, 0.18, -0.2); parts.push(paintGeo(kbz2, steel2));

  // --- DHANUSH (recurve bow): a flat arc on the ground (+Z side) + a string. ---
  const bowR = 0.62, bcx = 0.0, bcz = 0.95, bArc = Math.PI * 1.2;
  const bow = new THREE.TorusGeometry(bowR, 0.03, 4, 14, bArc);
  bow.rotateX(Math.PI / 2);            // lay flat in the XZ plane
  bow.translate(bcx, 0.045, bcz);
  parts.push(paintGeo(bow, bowW));
  {
    const sx = bcx + Math.cos(0) * bowR, sz = bcz + Math.sin(0) * bowR;
    const ex = bcx + Math.cos(bArc) * bowR, ez = bcz + Math.sin(bArc) * bowR;
    const dx = ex - sx, dz = ez - sz, len = Math.hypot(dx, dz);
    const str = new THREE.CylinderGeometry(0.008, 0.008, len, 3);
    str.rotateZ(Math.PI / 2);          // along +X
    str.rotateY(-Math.atan2(dz, dx));  // turn to the chord direction in XZ
    str.translate((sx + ex) / 2, 0.05, (sz + ez) / 2);
    parts.push(paintGeo(str, string));
  }

  // --- PARASHU (battle-axe): haft lying diagonally (−Z side) + a flat blade. ---
  const adir = 0.7;
  const axeHaft = new THREE.CylinderGeometry(0.04, 0.05, 1.25, 5);
  axeHaft.rotateZ(Math.PI / 2); axeHaft.rotateY(adir); axeHaft.translate(-0.05, 0.05, -0.9);
  parts.push(paintGeo(axeHaft, wood));
  const hx = -0.05 + Math.cos(adir) * 0.6, hz = -0.9 - Math.sin(adir) * 0.6;
  const blade = new THREE.BoxGeometry(0.36, 0.05, 0.46); blade.rotateY(adir); blade.translate(hx, 0.06, hz); parts.push(paintGeo(blade, steel));
  const socket = new THREE.CylinderGeometry(0.06, 0.06, 0.16, 6); socket.rotateZ(Math.PI / 2); socket.rotateY(adir); socket.translate(hx, 0.06, hz); parts.push(paintGeo(socket, steel2));

  return mergeParts(parts);
}

// Procedural silhouette of a feeding crow (hunched, head down pecking the
// ground). Black alpha shape on transparent; sampled by the ground-scavenger
// billboards. Feet sit at the bottom edge (uv.y = 0).
function makeGroundBirdSilhouetteTexture() {
  const c = document.createElement('canvas');
  c.width = 64; c.height = 64;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 64, 64);
  g.fillStyle = '#000'; g.strokeStyle = '#000'; g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.ellipse(36, 38, 18, 12, -0.2, 0, Math.PI * 2); g.fill();   // body
  g.beginPath(); g.ellipse(52, 24, 8, 11, 0.5, 0, Math.PI * 2); g.fill();     // upswept tail
  g.lineWidth = 8; g.beginPath(); g.moveTo(22, 36); g.quadraticCurveTo(14, 48, 11, 58); g.stroke(); // neck down
  g.beginPath(); g.arc(10, 58, 5, 0, Math.PI * 2); g.fill();                  // head
  g.beginPath(); g.moveTo(6, 58); g.lineTo(0, 60); g.lineTo(6, 62); g.closePath(); g.fill(); // beak to the ground
  g.lineWidth = 2.5; g.beginPath(); g.moveTo(34, 49); g.lineTo(32, 62); g.moveTo(42, 49); g.lineTo(44, 62); g.stroke(); // legs
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Procedural town/fort skyline silhouette: a crenellated fort wall with bastion
// towers + a gate, behind a cluster of temple shikhara spires + a domed shrine.
// Black alpha on transparent; drawn so the wall base sits at the bottom edge.
function makeDistantSkylineTexture() {
  const c = document.createElement('canvas');
  c.width = 256; c.height = 96;
  const g = c.getContext('2d');
  g.clearRect(0, 0, 256, 96);
  g.fillStyle = '#000'; g.strokeStyle = '#000'; g.lineJoin = 'round'; g.lineCap = 'round';
  // Temple shikhara spires (curvilinear towers) + a domed shrine, rising first
  // so the wall overlaps their feet.
  const shikhara = (cx, baseY, w, h) => {
    g.beginPath(); g.moveTo(cx - w, baseY); g.quadraticCurveTo(cx - w * 0.5, baseY - h * 0.6, cx, baseY - h);
    g.quadraticCurveTo(cx + w * 0.5, baseY - h * 0.6, cx + w, baseY); g.closePath(); g.fill();
    g.fillRect(cx - w, baseY - 5, 2 * w, 8);                          // base block
    g.beginPath(); g.arc(cx, baseY - h - 4, 3.2, 0, Math.PI * 2); g.fill(); // kalasha finial
  };
  shikhara(32, 72, 8, 28);
  shikhara(60, 72, 14, 50);
  shikhara(92, 72, 9, 32);
  shikhara(182, 72, 16, 56);
  shikhara(212, 72, 10, 36);
  // Domed shrine (filled oval + a stub finial) — robust vs canvas arc direction.
  g.beginPath(); g.ellipse(135, 64, 15, 13, 0, 0, Math.PI * 2); g.fill(); g.fillRect(120, 62, 30, 10);
  g.lineWidth = 2; g.beginPath(); g.moveTo(135, 51); g.lineTo(135, 44); g.stroke();
  g.beginPath(); g.arc(135, 42, 2.5, 0, Math.PI * 2); g.fill();
  // Crenellated fort wall along the base + bastion towers + a gate notch.
  g.fillRect(0, 74, 256, 22);
  for (let x = 0; x < 256; x += 16) g.fillRect(x, 68, 9, 8);
  for (const bx of [8, 118, 228]) { g.fillRect(bx, 54, 22, 42); for (let x = bx; x < bx + 22; x += 8) g.fillRect(x, 48, 5, 8); }
  g.clearRect(150, 80, 16, 16);                                       // gate opening
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

// Ground-scavenger billboard: an upright (cylindrical) camera-facing quad whose
// feet stay grounded (uv.y * size rises from aBase). A gentle peck dip + rare
// hop ride the shared uTime (fxTime) -> zero per-frame JS / allocation.
const BIRD_VS = /* glsl */`
  attribute vec3 aBase;   // world feet position (x, y, z)
  attribute vec2 aMisc;   // size, phase
  uniform float uTime;
  varying vec2 vUv;
  varying float vFog;
  void main() {
    vUv = uv;
    float size = aMisc.x;
    float ph = aMisc.y;
    float peck = sin(uTime * (2.2 + ph * 0.4) + ph);
    float dip = -0.045 * size * max(0.0, peck);
    float hop = max(0.0, sin(uTime * 0.8 + ph * 1.7) - 0.93) * 0.9 * size;
    vec3 base = aBase + vec3(0.0, dip + hop, 0.0);
    vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 world = base + camRight * (position.x * size) + vec3(0.0, 1.0, 0.0) * (uv.y * size);
    vec4 mv = viewMatrix * vec4(world, 1.0);
    vFog = -mv.z;
    gl_Position = projectionMatrix * mv;
  }
`;
const BIRD_FS = /* glsl */`
  uniform sampler2D uTex;
  uniform vec3 uColor, uFogColor;
  uniform float uFogDensity;
  varying vec2 vUv;
  varying float vFog;
  void main() {
    float a = texture2D(uTex, vUv).a;
    if (a < 0.4) discard;
    vec3 col = mix(uColor, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
    gl_FragColor = vec4(col, a);
  }
`;

// ============================================================
// Round 4 — deep-detail builders: a LIVING WAR-CAMP (picketed war-horses,
// drinking wells) and a heavier PICKED-OVER FIELD (large skeletal remains, dry
// thorn scrub reclaiming the plains). SAME hard rules as every builder above:
// composite from primitives, bake a per-part vertex colour, and MERGE THROUGH
// mergeParts (NEVER raw mergeGeometries) so each whole prop is ONE instanced
// draw and the mixed indexed/non-indexed parts (cylinders/boxes/tori/capsules
// are indexed, icosahedra are not) can never reintroduce the old null-geometry
// world-build crash.
// ============================================================

// Low-poly war-horse, standing, FACING +X, hooves at y=0. A bay coat is baked in
// with its own mane/hoof/caparison colours; a SUBTLE per-instance grayscale
// instanceColor tones the whole prop for coat variety (kept near 1.0 so the
// saffron caparison stays warm). One merged geometry -> one instanced draw call.
function buildPicketHorseGeom() {
  const parts = [];
  const coat = 0x6b4a2c, coat2 = 0x5a3d24, mane = 0x241712, hoof = 0x1c1712,
        blanket = 0xb5471f, trim = 0xd9a531, muzzle = 0x3a281a;
  // Barrel (body): a stretched capsule along +X at withers height.
  const body = new THREE.CapsuleGeometry(0.42, 1.15, 4, 8);
  body.rotateZ(Math.PI / 2); body.scale(1.0, 0.92, 0.78); body.translate(0.0, 1.18, 0.0);
  parts.push(paintGeo(body, coat));
  // Chest + haunch swells.
  const chest = new THREE.SphereGeometry(0.46, 8, 6); chest.scale(0.8, 0.95, 0.8); chest.translate(0.62, 1.12, 0.0); parts.push(paintGeo(chest, coat));
  const haunch = new THREE.SphereGeometry(0.5, 8, 6); haunch.scale(0.85, 1.0, 0.85); haunch.translate(-0.66, 1.16, 0.0); parts.push(paintGeo(haunch, coat2));
  // Neck (angled up-forward) + head + muzzle.
  const neck = new THREE.CylinderGeometry(0.2, 0.3, 1.0, 7); neck.rotateZ(-0.85); neck.translate(0.98, 1.62, 0.0); parts.push(paintGeo(neck, coat));
  const head = new THREE.BoxGeometry(0.5, 0.28, 0.24); head.rotateZ(-0.35); head.translate(1.42, 2.0, 0.0); parts.push(paintGeo(head, coat));
  const snout = new THREE.BoxGeometry(0.26, 0.18, 0.18); snout.rotateZ(-0.2); snout.translate(1.66, 1.85, 0.0); parts.push(paintGeo(snout, muzzle));
  for (let s = -1; s <= 1; s += 2) {
    const ear = new THREE.ConeGeometry(0.05, 0.16, 4); ear.translate(1.32, 2.2, s * 0.09); parts.push(paintGeo(ear, coat));
  }
  // Mane crest down the neck.
  const crest = new THREE.BoxGeometry(0.7, 0.16, 0.06); crest.rotateZ(-0.85); crest.translate(1.0, 1.8, 0.0); parts.push(paintGeo(crest, mane));
  // Legs (2 front, 2 rear) + hooves.
  const legAt = (x, z, splay) => {
    const up = new THREE.CylinderGeometry(0.075, 0.06, 0.78, 5); up.translate(0, 0.39, 0);
    up.rotateX(splay * 0.06); up.translate(x, 0, z); parts.push(paintGeo(up, coat2));
    const ho = new THREE.CylinderGeometry(0.08, 0.09, 0.12, 6); ho.translate(x, 0.06, z); parts.push(paintGeo(ho, hoof));
  };
  legAt(0.62, 0.26, 1); legAt(0.62, -0.26, -1);
  legAt(-0.6, 0.27, 1); legAt(-0.6, -0.27, -1);
  // Tail falling from the haunch.
  const tail = new THREE.CylinderGeometry(0.07, 0.03, 0.95, 5); tail.rotateZ(0.5); tail.translate(-1.02, 0.78, 0.0); parts.push(paintGeo(tail, mane));
  // Caparison blanket + side trim (war-horse).
  const blk = new THREE.BoxGeometry(1.0, 0.1, 0.92); blk.translate(-0.05, 1.5, 0.0); parts.push(paintGeo(blk, blanket));
  const trimL = new THREE.BoxGeometry(1.02, 0.06, 0.08); trimL.translate(-0.05, 1.44, 0.46); parts.push(paintGeo(trimL, trim));
  const trimR = trimL.clone(); trimR.translate(0, 0, -0.92); parts.push(trimR);
  return mergeParts(parts);
}

// Picket line: two end posts (with rounded caps) + a sagging tie-rope spanning
// local +X over `span` metres, centred on the origin. Base at y=0. Thin -> not
// registered as an obstacle. One merged geometry -> one instanced draw call.
function buildPicketLineGeom(span) {
  const parts = [];
  const wood = 0x4a3220, rope = 0x9a8255;
  const hx = (span || 5.0) * 0.5;
  for (let s = -1; s <= 1; s += 2) {
    const post = new THREE.CylinderGeometry(0.06, 0.08, 1.3, 5); post.translate(s * hx, 0.65, 0); parts.push(paintGeo(post, wood));
    const cap = new THREE.SphereGeometry(0.08, 5, 4); cap.translate(s * hx, 1.3, 0); parts.push(paintGeo(cap, wood));
  }
  // Sagging rope between the post tops (parabolic droop in XY).
  const N = 8, sag = 0.18, top = 1.18;
  for (let i = 0; i < N; i++) {
    const t0 = i / N, t1 = (i + 1) / N;
    const x0 = -hx + t0 * span, x1 = -hx + t1 * span;
    const y0 = top - sag * 4 * t0 * (1 - t0), y1 = top - sag * 4 * t1 * (1 - t1);
    const dx = x1 - x0, dy = y1 - y0, len = Math.hypot(dx, dy);
    const seg = new THREE.CylinderGeometry(0.012, 0.012, len, 3);
    seg.rotateZ(Math.atan2(dy, dx) - Math.PI / 2); // align the +Y cylinder to the chord
    seg.translate((x0 + x1) / 2, (y0 + y1) / 2, 0);
    parts.push(paintGeo(seg, rope));
  }
  return mergeParts(parts);
}

// Camp drinking-well (kuan): a low circular stone curb with a dark water disc, a
// stone apron, a forked-post + lintel pulley frame with a hanging rope & bucket,
// and a few clay matka pots at the base. Base at y=0. SOLID (obstacle). One
// merged geometry -> one instanced draw call.
function buildWellGeom() {
  const parts = [];
  const stone = 0x8a8270, stone2 = 0x756d5c, water = 0x10202a, wood = 0x5a3e22,
        rope = 0x9a8255, metal = 0x3a342f, clay = 0x9a5230, clay2 = 0x7a3c20;
  const apron = new THREE.CylinderGeometry(1.35, 1.45, 0.18, 16); apron.translate(0, 0.09, 0); parts.push(paintGeo(apron, stone2));
  const curb = new THREE.CylinderGeometry(1.0, 1.05, 0.85, 16, 1, true); curb.translate(0, 0.6, 0); parts.push(paintGeo(curb, stone));
  const rim = new THREE.TorusGeometry(1.0, 0.12, 5, 16); rim.rotateX(Math.PI / 2); rim.translate(0, 1.0, 0); parts.push(paintGeo(rim, stone2));
  const wat = new THREE.CylinderGeometry(0.92, 0.92, 0.04, 14); wat.translate(0, 0.5, 0); parts.push(paintGeo(wat, water));
  for (let s = -1; s <= 1; s += 2) {
    const up = new THREE.CylinderGeometry(0.08, 0.1, 2.6, 6); up.translate(s * 1.05, 1.3, 0); parts.push(paintGeo(up, wood));
  }
  const beam = new THREE.CylinderGeometry(0.08, 0.08, 2.5, 6); beam.rotateZ(Math.PI / 2); beam.translate(0, 2.55, 0); parts.push(paintGeo(beam, wood));
  const pulley = new THREE.TorusGeometry(0.12, 0.04, 4, 8); pulley.translate(0, 2.4, 0); parts.push(paintGeo(pulley, metal));
  const hang = new THREE.CylinderGeometry(0.012, 0.012, 1.5, 3); hang.translate(0, 1.65, 0); parts.push(paintGeo(hang, rope));
  const bucket = new THREE.CylinderGeometry(0.16, 0.13, 0.26, 8); bucket.translate(0, 0.95, 0); parts.push(paintGeo(bucket, wood));
  const bhandle = new THREE.TorusGeometry(0.15, 0.015, 3, 8, Math.PI); bhandle.translate(0, 1.08, 0); parts.push(paintGeo(bhandle, metal));
  const potAt = (a, r, s) => {
    const px = Math.cos(a) * r, pz = Math.sin(a) * r;
    const pb = new THREE.SphereGeometry(0.22 * s, 8, 6); pb.scale(1, 1.15, 1); pb.translate(px, 0.26 * s, pz); parts.push(paintGeo(pb, clay));
    const pn = new THREE.CylinderGeometry(0.1 * s, 0.14 * s, 0.12 * s, 7); pn.translate(px, 0.5 * s, pz); parts.push(paintGeo(pn, clay2));
  };
  potAt(0.6, 1.55, 1.0); potAt(1.4, 1.5, 0.85); potAt(2.5, 1.6, 0.9);
  return mergeParts(parts);
}

// Large bleached skeletal remains lying on the field: a long ribcage of open
// arches over a spine, a tusked skull, and a stray long-bone — the big bones the
// fine clutter lacks. Lies flat (base ~y=0); thin/open -> no obstacle. One
// merged geometry -> one instanced draw call.
function buildElephantRemainsGeom() {
  const parts = [];
  const bone = 0xcfc6b0, bone2 = 0xbdb39a, tusk = 0xe6ddc8;
  const spine = new THREE.CylinderGeometry(0.07, 0.06, 2.4, 6); spine.rotateZ(Math.PI / 2); spine.translate(0, 0.18, 0); parts.push(paintGeo(spine, bone2));
  for (let i = 0; i < 6; i++) {
    const x = 0.85 - i * 0.34;
    const rr = 0.62 - i * 0.05;
    const rib = new THREE.TorusGeometry(rr, 0.035, 4, 9, Math.PI);
    rib.rotateY(Math.PI / 2);              // arch across Z, apex up
    rib.rotateX((i % 2 ? 1 : -1) * 0.12);  // slight collapse
    rib.translate(x, 0.04, 0);
    parts.push(paintGeo(rib, i % 2 ? bone : bone2));
  }
  const skull = new THREE.SphereGeometry(0.34, 8, 6); skull.scale(1.2, 0.9, 0.95); skull.translate(1.55, 0.3, 0); parts.push(paintGeo(skull, bone));
  const jaw = new THREE.BoxGeometry(0.5, 0.14, 0.4); jaw.translate(1.75, 0.12, 0); parts.push(paintGeo(jaw, bone2));
  for (let s = -1; s <= 1; s += 2) {
    const t = new THREE.CylinderGeometry(0.02, 0.07, 1.1, 6); t.rotateZ(-1.15); t.rotateY(s * 0.3); t.translate(1.95, 0.22, s * 0.18); parts.push(paintGeo(t, tusk));
  }
  const lb = new THREE.CylinderGeometry(0.05, 0.05, 0.9, 5); lb.rotateZ(Math.PI / 2); lb.rotateY(0.6); lb.translate(-0.4, 0.06, 0.95); parts.push(paintGeo(lb, bone));
  const lbk1 = new THREE.SphereGeometry(0.08, 5, 4); lbk1.translate(-0.02, 0.07, 0.67); parts.push(paintGeo(lbk1, bone2));
  const lbk2 = new THREE.SphereGeometry(0.08, 5, 4); lbk2.translate(-0.78, 0.07, 1.23); parts.push(paintGeo(lbk2, bone2));
  return mergeParts(parts);
}

// Dry thorn scrub bush reclaiming the plains: a low tangle of bare angled
// branches with a few sparse dried-leaf clusters. Base at y=0, ~0.6m. Baked
// vertex colour; small + walkable -> no obstacle. One merged draw call.
function buildScrubBushGeom() {
  const parts = [];
  const branch = 0x6e5a3a, branch2 = 0x5a4830, dry = 0x8f8a55, dry2 = 0x77703f;
  const NB = 9;
  for (let i = 0; i < NB; i++) {
    const a = (i / NB) * Math.PI * 2 + i * 0.7;
    const lean = 0.5 + (i % 3) * 0.18;
    const len = 0.45 + (i % 4) * 0.12;
    const br = new THREE.CylinderGeometry(0.012, 0.03, len, 4); br.translate(0, len * 0.5, 0);
    br.rotateZ(Math.cos(a) * lean); br.rotateX(Math.sin(a) * lean);
    br.translate(Math.cos(a) * 0.05, 0.02, Math.sin(a) * 0.05);
    parts.push(paintGeo(br, i % 2 ? branch : branch2));
  }
  for (let k = 0; k < 4; k++) {
    const a = (k / 4) * Math.PI * 2 + 1.1;
    const cl = new THREE.IcosahedronGeometry(0.12, 0); cl.scale(1.1, 0.6, 1.1);
    cl.translate(Math.cos(a) * 0.26, 0.4 + (k % 2) * 0.12, Math.sin(a) * 0.26);
    parts.push(paintGeo(cl, k % 2 ? dry : dry2));
  }
  return mergeParts(parts);
}

// ============================================================
// Public factory
// ============================================================
function createBattlefield(scene, opts = {}) {
  const HALF = opts.worldHalfSize ?? 480;
  const SEED = opts.seed ?? 1337;
  const rng = mulberry32(SEED);

  // ----- Quality contract (read-only; do not mutate) -----
  const Q = (qualityManager && qualityManager.params) || {};
  const terrainDetail = Q.terrainDetail || { tiling: 28, normalStrength: 0.8, splat: true };
  const anisotropy = Q.anisotropy || 4;
  const fogMul = (typeof Q.fogDensityMul === 'number') ? Q.fogDensityMul : 1.0;
  const terrainAdv = Q.terrainAdv || { triplanar: false, rockNormal: false, detailFadeStart: 90, detailFadeEnd: 320 };
  const vultureCount = (typeof Q.vultures === 'number') ? Q.vultures : 0;
  const groundCover = Q.groundCover || { grassDensity: 0, grassRadius: 0, grassCell: 2.0, clutterDensity: 1.0, clutterRadius: 200 };
  const cloudShadows = Q.cloudShadows || { enabled: false, strength: 0.2, scale: 0.004, speed: 1.0 };
  // Shared time uniform: drives grass wind sway + cloud-shadow drift on both the
  // terrain material and the grass. Ticked once per frame in update().
  const fxTime = { value: 0 };
  // Shared cloud-shadow strength (live-toggled per tier). The shaders branch on
  // `uCloudStrength > 0.0`, so a value of 0 skips the noise entirely — no
  // recompile, ~zero cost on LOW. (Replaces the old USE_CLOUD_SHADOW define.)
  const cloudStrengthRef = { value: cloudShadows.enabled ? (cloudShadows.strength || 0.2) : 0.0 };
  // Phase 8 shared weather uniforms: wind strength (1 = calm, ramps up during a
  // dust storm; scales grass/flag sway + sky cloud drift) and a sky lightning
  // flash level. Both driven from updateWeather() in the per-frame update().
  const windRef = { value: 1.0 };
  const skyFlashRef = { value: 0.0 };
  const WIND_DIR = { x: 0.86, z: 0.51 }; // storm sweep direction (world XZ)
  const DUST_PUSH = 4.0;                  // m/s dust sweep at peak storm
  // Phase 10 sacred-river refs (assigned when the river is built below; toggled
  // live by applyWorldQuality so the auto-downshift path sheds reflections/mist).
  let waterMat = null;
  let waterMistMesh = null;
  const texHQ = (Q.tier === 'high' || Q.tier === 'ultra'); // headroom tiers: bigger maps, detail albedo, parallax
  const texSize =
    Q.tier === 'low' ? 512 :
    texHQ ? 2048 :
    1024; // medium / unknown -> A54 target
  // Per-tier prop/water detail-texture budget. MEDIUM = compact normal-only maps
  // (256, no detail-albedo) so the extra VRAM stays a few MB; HQ = 512 + albedo.
  const propTexSize = Q.tier === 'low' ? 128 : texHQ ? 512 : 256;
  const waterTexSize = Q.tier === 'low' ? 128 : texHQ ? 512 : 256;
  const propAlbedo = texHQ; // detail albedo (multiplies vertex colour) only where there's headroom

  const decorations = new THREE.Group();
  decorations.name = 'battlefieldDecorations';
  scene.add(decorations);

  // Player/AI collision data populated below.
  const obstacles = []; // { x, z, r, top }
  // Materials whose `uTime` uniform must tick every frame.
  const animatedMaterials = [];

  // ----- Fog (dusty Kurukshetra haze) -----
  const FOG_COLOR = 0xc9a17a;
  const FOG_DENSITY = 0.0035;
  const FOG_DENSITY_EFF = FOG_DENSITY * fogMul;
  scene.fog = new THREE.FogExp2(FOG_COLOR, FOG_DENSITY_EFF);

  // ----- Lights -----
  // Ambient is now mostly supplied by the IBL env map (set by the render
  // pipeline's buildEnvironment()). These remain as a warm floor + a sky/ground
  // tint. The sun is a strong golden-hour KEY light; its shadows are enabled and
  // driven by the renderer via the returned `sun` (renderer.setSun()).
  // Intensities are tuned UP for the ACES-tonemapped, physically-lit pipeline.
  // Phase 4: cut the flat fill (ambient + hemi) and push the sun KEY so the
  // directional shadows read with real contrast instead of a washed, flat image.
  // The IBL env map (from the sky) still supplies warm, directional-ish ambient.
  const ambient = new THREE.AmbientLight(0xffe2b3, 0.12);
  scene.add(ambient);

  const hemi = new THREE.HemisphereLight(0xffc27a, 0x33240f, 0.38);
  scene.add(hemi);

  const sun = new THREE.DirectionalLight(0xffe1b0, 3.7);
  // Final golden-hour tune (~15° above horizon): low + grazing so the directional
  // shadows rake long across the field and the low sun sits right in the horizon
  // haze. The sky sun-disc, water/pond reflections, the god-ray/light-scatter pass
  // and the lens flare ALL derive their screen anchor from this one vector, so the
  // disc, the rays and the warm key light stay perfectly co-located.
  sun.position.set(330, 100, 178);
  sun.castShadow = false; // enabled + shadow-cam driven by renderer.setSun()
  scene.add(sun);

  // ============================================================
  // Sky dome (apocalyptic dawn gradient)
  // ============================================================
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:     { value: 0 },
      cHorizon:  { value: new THREE.Color(0x9a3416) }, // blood / saffron horizon
      cMid:      { value: new THREE.Color(0xd4791f) }, // ochre / saffron band
      cTop:      { value: new THREE.Color(0x2e2746) }, // dusty mauve overhead
      cGround:   { value: new THREE.Color(0x4a2a1a) }, // below-horizon haze
      uSunDir:   { value: sun.position.clone().normalize() },
      uSunColor: { value: new THREE.Color(0xffd28a) },
      uWind:     windRef,
      uFlash:    skyFlashRef,
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      varying vec3 vDir;
      uniform float uTime;
      uniform vec3 cHorizon;
      uniform vec3 cMid;
      uniform vec3 cTop;
      uniform vec3 cGround;
      uniform vec3 uSunDir;
      uniform vec3 uSunColor;
      uniform float uWind;
      uniform float uFlash;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }
      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        float a = hash(i);
        float b = hash(i + vec2(1.0, 0.0));
        float c = hash(i + vec2(0.0, 1.0));
        float d = hash(i + vec2(1.0, 1.0));
        return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
      }
      float fbm(vec2 p) {
        float v = 0.0;
        float a = 0.5;
        for (int i = 0; i < 3; i++) {
          v += a * vnoise(p);
          p *= 2.02;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 dir = normalize(vDir);
        float h = dir.y;

        // Vertical gradient: horizon -> saffron band -> mauve top.
        vec3 col = mix(cHorizon, cMid, smoothstep(-0.02, 0.28, h));
        col = mix(col, cTop, smoothstep(0.18, 0.72, h));
        // Below the horizon, fade into dusty ground haze.
        col = mix(cGround, col, smoothstep(-0.28, 0.015, h));

        // Sun disc + halo aligned to the world sun direction (HDR -> blooms).
        float mu = clamp(dot(dir, normalize(uSunDir)), -1.0, 1.0);
        float ang = acos(mu);
        float disc = smoothstep(0.05, 0.028, ang);
        float halo = smoothstep(0.6, 0.0, ang);
        col += uSunColor * (disc * 1.8 + halo * halo * 0.5);

        // Drifting haze / cloud bands, strongest near the horizon. Drift speeds
        // up with the wind (uWind) during dust storms.
        float az = atan(dir.z, dir.x);
        float band = fbm(vec2(az * 1.6 + uTime * 0.012 * uWind, h * 3.5 - uTime * 0.006 * uWind));
        float horizonMask = smoothstep(0.7, 0.04, h) * smoothstep(-0.02, 0.12, h);
        float cloud = smoothstep(0.52, 0.95, band) * horizonMask;
        col = mix(col, mix(col, cMid * 1.2 + 0.04, 0.65), cloud * 0.7);

        // Richer overhead cloud DECK: reuses the horizon band fbm + one cheap
        // octave so soft clouds roll across the upper sky (not just the horizon).
        float deckMask = smoothstep(0.06, 0.5, h);
        float deckN = band * 0.6 + vnoise(vec2(az * 0.9 - uTime * 0.005 * uWind, h * 1.3 + 4.0)) * 0.4;
        float deck = smoothstep(0.50, 0.86, deckN) * deckMask;
        vec3 cloudCol = mix(cTop * 1.1 + cMid * 0.12, cMid * 1.15 + 0.05, smoothstep(0.0, 0.4, h));
        col = mix(col, cloudCol, deck * 0.45);

        // Subtle scattering dust right at the horizon line.
        float dust = smoothstep(0.16, 0.0, abs(h));
        col += (cHorizon * 0.25 + vec3(0.02, 0.012, 0.0)) * dust * 0.5;

        // Slow drifting dust-storm band hugging the horizon (faster in wind).
        float storm = fbm(vec2(az * 0.7 - uTime * 0.004 * uWind, 1.7));
        float stormBand = smoothstep(0.14, 0.0, abs(h - 0.04)) * smoothstep(0.42, 0.82, storm);
        col = mix(col, cGround * 0.85 + cHorizon * 0.30, stormBand * 0.55);

        // Distant-lightning sky flash (cool veiling tint), strongest near horizon.
        col += uFlash * (vec3(0.55, 0.60, 0.80) * (0.5 + horizonMask));

        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });
  animatedMaterials.push(skyMat);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 32, 20), skyMat);
  sky.name = 'sky';
  sky.renderOrder = -1000;
  sky.frustumCulled = false;
  scene.add(sky);

  // ============================================================
  // Circling vulture silhouettes high above the field (ONE draw call).
  // Instanced billboards; all motion + flap is in the vertex shader, so there
  // is zero per-frame JS cost beyond the shared uTime tick.
  // ============================================================
  if (vultureCount > 0) {
    // Procedural silhouette alpha (no external assets).
    const vCanvas = document.createElement('canvas');
    vCanvas.width = 64; vCanvas.height = 32;
    const vg2d = vCanvas.getContext('2d');
    vg2d.clearRect(0, 0, 64, 32);
    vg2d.fillStyle = '#000';
    vg2d.beginPath();
    vg2d.ellipse(32, 16, 5, 2.4, 0, 0, Math.PI * 2); // body
    vg2d.fill();
    vg2d.lineWidth = 3.4;
    vg2d.strokeStyle = '#000';
    vg2d.lineCap = 'round';
    vg2d.beginPath();
    vg2d.moveTo(32, 16);
    vg2d.quadraticCurveTo(18, 5, 4, 13);   // left wing
    vg2d.moveTo(32, 16);
    vg2d.quadraticCurveTo(46, 5, 60, 13);  // right wing
    vg2d.stroke();
    const vTex = new THREE.CanvasTexture(vCanvas);
    vTex.colorSpace = THREE.SRGBColorSpace;

    const vGeom = new THREE.PlaneGeometry(1, 1);
    const seeds = new Float32Array(vultureCount * 4);
    for (let i = 0; i < vultureCount; i++) {
      seeds[i * 4]     = 70 + rng() * 170;                          // radius
      seeds[i * 4 + 1] = 110 + rng() * 85;                          // height
      seeds[i * 4 + 2] = rng() * Math.PI * 2;                       // phase
      seeds[i * 4 + 3] = (rng() < 0.5 ? -1 : 1) * (0.03 + rng() * 0.05); // ang speed
    }
    vGeom.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));

    const vultureMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime:  { value: 0 },
        uTex:   { value: vTex },
        uColor: { value: new THREE.Color(0x0a0806) },
        uSize:  { value: 9.0 },
      },
      vertexShader: /* glsl */`
        attribute vec4 aSeed;
        uniform float uTime;
        uniform float uSize;
        varying vec2 vUv;
        void main() {
          vUv = uv;
          float ang = aSeed.z + uTime * aSeed.w;
          vec3 center = vec3(
            cos(ang) * aSeed.x,
            aSeed.y + sin(uTime * 0.5 + aSeed.z) * 2.5,
            sin(ang) * aSeed.x
          );
          vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
          vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
          float flap = 1.0 + sin(uTime * 6.0 + aSeed.z) * 0.35;
          vec3 world = center
            + camRight * position.x * uSize
            + camUp    * position.y * uSize * flap;
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        uniform sampler2D uTex;
        uniform vec3 uColor;
        varying vec2 vUv;
        void main() {
          float a = texture2D(uTex, vUv).a;
          if (a < 0.35) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    animatedMaterials.push(vultureMat);

    const vultures = new THREE.InstancedMesh(vGeom, vultureMat, vultureCount);
    vultures.name = 'vultures';
    vultures.frustumCulled = false;
    const _idm = new THREE.Matrix4();
    for (let i = 0; i < vultureCount; i++) vultures.setMatrixAt(i, _idm);
    vultures.instanceMatrix.needsUpdate = true;
    decorations.add(vultures);
  }

  // ============================================================
  // Phase 13 — lower crow/raven flock circling the aftermath (ONE draw call,
  // vertex-animated; faster flap + lower/tighter orbits than the vultures so the
  // scene feels eerily alive). Own RNG -> the seeded layout stream is untouched.
  // ============================================================
  {
    const crowCount = (Q.tier === 'low') ? 0 : (Q.tier === 'medium') ? 5 : (Q.tier === 'ultra') ? 16 : 11;
    if (crowCount > 0) {
      const cCanvas = document.createElement('canvas');
      cCanvas.width = 64; cCanvas.height = 32;
      const cg = cCanvas.getContext('2d');
      cg.clearRect(0, 0, 64, 32);
      cg.fillStyle = '#000';
      cg.beginPath(); cg.ellipse(32, 16, 3.2, 1.6, 0, 0, Math.PI * 2); cg.fill();
      cg.lineWidth = 2.4; cg.strokeStyle = '#000'; cg.lineCap = 'round';
      cg.beginPath(); cg.moveTo(32, 16); cg.quadraticCurveTo(20, 8, 8, 15);
      cg.moveTo(32, 16); cg.quadraticCurveTo(44, 8, 56, 15); cg.stroke();
      const cTex = new THREE.CanvasTexture(cCanvas);
      cTex.colorSpace = THREE.SRGBColorSpace;

      const cGeom = new THREE.PlaneGeometry(1, 1);
      const crng = mulberry32((SEED ^ 0xC0FFEE) >>> 0);
      const cseeds = new Float32Array(crowCount * 4);
      for (let i = 0; i < crowCount; i++) {
        cseeds[i * 4]     = 28 + crng() * 70;                          // orbit radius (over the staging ring)
        cseeds[i * 4 + 1] = 22 + crng() * 22;                          // height (well below the vultures)
        cseeds[i * 4 + 2] = crng() * Math.PI * 2;                      // phase
        cseeds[i * 4 + 3] = (crng() < 0.5 ? -1 : 1) * (0.05 + crng() * 0.08); // ang speed
      }
      cGeom.setAttribute('aSeed', new THREE.InstancedBufferAttribute(cseeds, 4));

      const crowMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime:  { value: 0 },
          uTex:   { value: cTex },
          uColor: { value: new THREE.Color(0x0a0a0c) },
          uSize:  { value: 3.4 },
        },
        vertexShader: /* glsl */`
          attribute vec4 aSeed;
          uniform float uTime;
          uniform float uSize;
          varying vec2 vUv;
          void main() {
            vUv = uv;
            float ang = aSeed.z + uTime * aSeed.w;
            vec3 center = vec3(
              cos(ang) * aSeed.x,
              aSeed.y + sin(uTime * 0.7 + aSeed.z) * 1.6,
              sin(ang) * aSeed.x
            );
            vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
            vec3 camUp    = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
            float flap = 1.0 + sin(uTime * 9.0 + aSeed.z) * 0.5;
            vec3 world = center
              + camRight * position.x * uSize
              + camUp    * position.y * uSize * flap;
            gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
          }
        `,
        fragmentShader: /* glsl */`
          uniform sampler2D uTex;
          uniform vec3 uColor;
          varying vec2 vUv;
          void main() {
            float a = texture2D(uTex, vUv).a;
            if (a < 0.35) discard;
            gl_FragColor = vec4(uColor, a);
          }
        `,
        transparent: true,
        depthWrite: false,
        fog: false,
      });
      animatedMaterials.push(crowMat);

      const crows = new THREE.InstancedMesh(cGeom, crowMat, crowCount);
      crows.name = 'crows';
      crows.frustumCulled = false;
      const _cidm = new THREE.Matrix4();
      for (let i = 0; i < crowCount; i++) crows.setMatrixAt(i, _cidm);
      crows.instanceMatrix.needsUpdate = true;
      decorations.add(crows);
    }
  }

  // ============================================================
  // Terrain (1000x1000 plane, displaced + vertex-coloured)
  // ============================================================
  const terrainGeom = new THREE.PlaneGeometry(1000, 1000, 200, 200);
  terrainGeom.rotateX(-Math.PI / 2);
  {
    const pos = terrainGeom.attributes.position;
    const colorArr = new Float32Array(pos.count * 3);
    const tmp = [0, 0, 0];
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const z = pos.getZ(i);
      const y = terrainHeight(x, z);
      pos.setY(i, y);
      terrainColor(x, z, tmp);
      colorArr[i * 3]     = tmp[0];
      colorArr[i * 3 + 1] = tmp[1];
      colorArr[i * 3 + 2] = tmp[2];
    }
    terrainGeom.setAttribute('color', new THREE.BufferAttribute(colorArr, 3));
    // Contact-AO attribute: defaults to 1.0 now, populated once structures exist.
    const aoArr = new Float32Array(pos.count);
    aoArr.fill(1.0);
    terrainGeom.setAttribute('aTerrAO', new THREE.BufferAttribute(aoArr, 1));
    // Phase 5 ground-story scorch/ash attribute (0 = none); baked after fire pits.
    terrainGeom.setAttribute('aTerrScorch', new THREE.BufferAttribute(new Float32Array(pos.count), 1));
    // Trampled-battlefield attribute (0 = pristine, 1 = churned/compacted): baked
    // along the army approach lanes + camp aprons + the central staging ring. Read
    // in the splat shader to de-vegetate + pale the soil. Per-fragment cost is one
    // extra varying -> free on every tier (the look is not gated, the detail is).
    terrainGeom.setAttribute('aTerrTrample', new THREE.BufferAttribute(new Float32Array(pos.count), 1));
    terrainGeom.computeVertexNormals();
  }
  const groundTex = makeGroundTextures(texSize, (SEED ^ 0x51a3) >>> 0);
  for (const t of [groundTex.albedo, groundTex.roughness, groundTex.normal]) {
    t.repeat.set(terrainDetail.tiling, terrainDetail.tiling);
    t.anisotropy = anisotropy;
  }

  // ----- Shared procedural prop material textures (wood / cloth / stone / metal) -----
  // One normal map per family (+ a detail albedo on HQ), shared across every prop
  // of that kind and applied by name at the end of the build (applyPropTextures).
  const famTex = {};
  {
    const FAM = [
      ['wood',  0x9170, 3, 0.85],
      ['cloth', 0x9171, 4, 0.65],
      ['stone', 0x9172, 2, 1.05],
      ['metal', 0x9173, 3, 0.45],
    ];
    for (let i = 0; i < FAM.length; i++) {
      const [fam, salt, rep, ns] = FAM[i];
      const t = makeMaterialNormalTex(propTexSize, fam, (SEED ^ salt) >>> 0, propAlbedo);
      t.normal.repeat.set(rep, rep); t.normal.anisotropy = anisotropy;
      if (t.map) { t.map.repeat.set(rep, rep); t.map.anisotropy = anisotropy; }
      famTex[fam] = { normal: t.normal, map: t.map, ns };
    }
  }
  // Shared scrolling water ripple normal (river + ponds sample it in their shaders).
  const waterRippleTex = makeWaterNormalTex(waterTexSize, (SEED ^ 0xA9A9) >>> 0);
  waterRippleTex.anisotropy = anisotropy;
  const terrainMat = new THREE.MeshStandardMaterial({
    // vertexColors are read MANUALLY in the injected shader (as macro splat
    // weights) rather than multiplying the albedo (phase-1 muddy-ground fix).
    vertexColors: false,
    color: 0xffffff,
    map: groundTex.albedo,       // tiled dirt / cracked-earth detail (relief)
    normalMap: groundTex.normal,
    // Phase 4: stronger surface relief so the ground catches the low sun.
    normalScale: new THREE.Vector2(terrainDetail.normalStrength * 1.4, terrainDetail.normalStrength * 1.4),
    roughnessMap: groundTex.roughness,
    roughness: 1.0,
    metalness: 0.0,
    envMapIntensity: 1.05,
  });
  const _terrDefines = {};
  if (terrainAdv.triplanar) _terrDefines.USE_TRIPLANAR = '';
  if (texHQ) _terrDefines.USE_TERRAIN_HQ = ''; // close-up detail-normal + 1-step parallax (HIGH/ULTRA)
  if (Object.keys(_terrDefines).length) terrainMat.defines = _terrDefines;
  terrainMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTriScale = { value: terrainDetail.tiling / 1000 };
    shader.uniforms.uFade = {
      value: new THREE.Vector2(terrainAdv.detailFadeStart || 90, terrainAdv.detailFadeEnd || 320),
    };
    shader.uniforms.uTime = fxTime; // shared time uniform (ticked in update())
    shader.uniforms.uCloudScale = { value: cloudShadows.scale || 0.004 };
    shader.uniforms.uCloudSpeed = { value: cloudShadows.speed || 1.0 };
    shader.uniforms.uCloudStrength = cloudStrengthRef; // shared, live-toggled
    // HQ close-up detail (reuses the ground normal at a finer tiling; height in .a).
    shader.uniforms.uDetailNormal = { value: groundTex.normal };
    shader.uniforms.uDetailScale = { value: (terrainDetail.tiling * 3.0) / 1000 };
    shader.uniforms.uParallax = { value: 0.05 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec3 color;
        attribute float aTerrAO;
        attribute float aTerrScorch;
        attribute float aTerrTrample;
        varying vec3 vMacroColor;
        varying vec3 vWorldPosT;
        varying vec3 vTerrNormal;
        varying float vCamDistT;
        varying float vTerrAO;
        varying float vTerrScorch;
        varying float vTerrTrample;`)
      .replace('#include <beginnormal_vertex>', `#include <beginnormal_vertex>
        vTerrNormal = normalize(mat3(modelMatrix) * objectNormal);`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vMacroColor = color;
        vTerrAO = aTerrAO;
        vTerrScorch = aTerrScorch;
        vTerrTrample = aTerrTrample;
        vWorldPosT = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vCamDistT = distance(cameraPosition, vWorldPosT);`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
        varying vec3 vMacroColor;
        varying vec3 vWorldPosT;
        varying vec3 vTerrNormal;
        varying float vCamDistT;
        varying float vTerrAO;
        varying float vTerrScorch;
        varying float vTerrTrample;
        uniform float uTriScale;
        uniform vec2 uFade;
        uniform float uTime;
        uniform float uCloudScale;
        uniform float uCloudSpeed;
        uniform float uCloudStrength;
        uniform sampler2D uDetailNormal;
        uniform float uDetailScale;
        uniform float uParallax;
        ${TERRAIN_CLOUD_FUNCS}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
${TERRAIN_SPLAT_GLSL}`)
      // Per-layer PBR: vary roughness by splat layer (grass rough, rock a touch
      // tighter for sheen, ash matte, blood faint-wet, sand soft). Pure ALU — no
      // extra texture samples — so it is free on MEDIUM. The terr* weights come
      // from the splat block injected at <map_fragment> above (same main() scope).
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.97, terrGrass * 0.5);
        roughnessFactor = mix(roughnessFactor, 0.74, terrSteep * 0.45);
        roughnessFactor = mix(roughnessFactor, 0.99, terrScorch * 0.6);
        roughnessFactor = mix(roughnessFactor, 0.58, terrBlood * 0.45);
        roughnessFactor = mix(roughnessFactor, 0.90, terrSand * 0.4);
        roughnessFactor = clamp(roughnessFactor, 0.30, 1.0);`)
      // HQ close-up detail: a finer-tiled normal sample (with a cheap 1-step
      // parallax offset using the packed height) blended into the shading normal,
      // faded out with distance. HIGH/ULTRA only -> never compiled on MEDIUM.
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        #ifdef USE_TERRAIN_HQ
          float terrHQFade = 1.0 - smoothstep(28.0, 90.0, vCamDistT);
          if (terrHQFade > 0.001) {
            vec2 dUv = vWorldPosT.xz * uDetailScale;
            vec3 Vw = normalize(cameraPosition - vWorldPosT);
            float h0 = texture2D(uDetailNormal, dUv).a;
            dUv += (-Vw.xz / max(Vw.y, 0.35)) * (h0 - 0.5) * uParallax * terrHQFade;
            vec3 dN = texture2D(uDetailNormal, dUv).xyz * 2.0 - 1.0;
            normal = normalize(normal + vec3(dN.x, dN.y, 0.0) * terrHQFade * 0.6);
          }
        #endif`);
  };
  const terrain = new THREE.Mesh(terrainGeom, terrainMat);
  terrain.name = 'terrain';
  terrain.receiveShadow = true;
  decorations.add(terrain);

  // ----- Reusable scratch transforms -----
  const _M = new THREE.Matrix4();
  const _Q = new THREE.Quaternion();
  const _P = new THREE.Vector3();
  const _S = new THREE.Vector3(1, 1, 1);
  const _COL = new THREE.Color();

  // ============================================================
  // Fallen-warrior markers around the central scar
  // ============================================================
  const N_SPEARS = 40, N_SHIELDS = 25, N_HELMS = 15;

  // Broken spears (cylinders, slightly tilted, stuck upright in the dirt)
  const spearGeom = new THREE.CylinderGeometry(0.07, 0.11, 2.4, 5);
  spearGeom.translate(0, 1.2, 0);
  const fallenSpears = new THREE.InstancedMesh(
    spearGeom,
    new THREE.MeshStandardMaterial({ color: 0x6a4a2a, roughness: 0.9 }),
    N_SPEARS
  );
  fallenSpears.frustumCulled = false;
  decorations.add(fallenSpears);
  for (let i = 0; i < N_SPEARS; i++) {
    const ang = rng() * Math.PI * 2;
    const r   = 8 + rng() * 72;
    const x   = Math.cos(ang) * r;
    const z   = Math.sin(ang) * r;
    const y   = terrainHeight(x, z);
    const tiltDir = rng() * Math.PI * 2;
    const tiltAng = (rng() - 0.5) * 0.8;
    _Q.setFromAxisAngle(
      new THREE.Vector3(Math.cos(tiltDir), 0, Math.sin(tiltDir)).normalize(),
      tiltAng
    );
    _P.set(x, y, z);
    _S.set(0.7 + rng() * 0.5, 0.7 + rng() * 0.5, 0.7 + rng() * 0.5);
    _M.compose(_P, _Q, _S);
    fallenSpears.setMatrixAt(i, _M);
    // Round 6 cohesion: weathered-shaft tonal break-up so these (the earliest
    // aftermath markers) match the later debris instead of reading as clones.
    // Deterministic _h2i (no RNG draw) -> the seeded layout is byte-for-byte unchanged.
    const tone = 0.72 + _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0x59EA) * 0.46;
    _COL.setRGB(tone, tone, tone); fallenSpears.setColorAt(i, _COL);
  }
  fallenSpears.instanceMatrix.needsUpdate = true;
  if (fallenSpears.instanceColor) fallenSpears.instanceColor.needsUpdate = true;

  // Fallen shields (flat discs, lying on the ground)
  const shieldGeom = new THREE.CylinderGeometry(1.05, 1.05, 0.18, 12);
  const fallenShields = new THREE.InstancedMesh(
    shieldGeom,
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85 }),
    N_SHIELDS
  );
  fallenShields.frustumCulled = false;
  decorations.add(fallenShields);
  const SHIELD_PAL = [0x6b3a2a, 0x4a2418, 0x7a4530, 0x3a2418, 0x885a32, 0x553828];
  for (let i = 0; i < N_SHIELDS; i++) {
    const ang = rng() * Math.PI * 2;
    const r   = 5 + rng() * 78;
    const x   = Math.cos(ang) * r;
    const z   = Math.sin(ang) * r;
    const y   = terrainHeight(x, z);
    _Q.setFromEuler(new THREE.Euler(
      (rng() - 0.5) * 0.6,
      rng() * Math.PI * 2,
      (rng() - 0.5) * 0.6
    ));
    _P.set(x, y + 0.08, z);
    const sc = 0.7 + rng() * 0.6;
    _S.set(sc, 1, sc);
    _M.compose(_P, _Q, _S);
    fallenShields.setMatrixAt(i, _M);
    _COL.setHex(SHIELD_PAL[Math.floor(rng() * SHIELD_PAL.length)]);
    fallenShields.setColorAt(i, _COL);
  }
  fallenShields.instanceMatrix.needsUpdate = true;
  if (fallenShields.instanceColor) fallenShields.instanceColor.needsUpdate = true;

  // Horned helms: a half-sphere bowl + two cone horns each
  const helmGeom = new THREE.SphereGeometry(0.55, 8, 5, 0, Math.PI * 2, 0, Math.PI * 0.55);
  const fallenHelms = new THREE.InstancedMesh(
    helmGeom,
    new THREE.MeshStandardMaterial({ color: 0x3a3530, roughness: 0.4, metalness: 0.6 }),
    N_HELMS
  );
  fallenHelms.frustumCulled = false;
  decorations.add(fallenHelms);

  const hornGeom = new THREE.ConeGeometry(0.13, 0.55, 5);
  const fallenHorns = new THREE.InstancedMesh(
    hornGeom,
    new THREE.MeshStandardMaterial({ color: 0x2a2018, roughness: 0.7 }),
    N_HELMS * 2
  );
  fallenHorns.frustumCulled = false;
  decorations.add(fallenHorns);

  for (let i = 0; i < N_HELMS; i++) {
    const ang = rng() * Math.PI * 2;
    const r   = 4 + rng() * 75;
    const hx  = Math.cos(ang) * r;
    const hz  = Math.sin(ang) * r;
    const hy  = terrainHeight(hx, hz);
    const rotY = rng() * Math.PI * 2;
    const sc   = 0.85 + rng() * 0.4;
    _P.set(hx, hy + 0.05, hz);
    _Q.setFromEuler(new THREE.Euler(0.05 + rng() * 0.15, rotY, (rng() - 0.5) * 0.2));
    _S.set(sc, sc, sc);
    _M.compose(_P, _Q, _S);
    fallenHelms.setMatrixAt(i, _M);

    for (let k = 0; k < 2; k++) {
      const localOff = (k === 0 ? -0.35 : 0.35) * sc;
      const offX = Math.cos(rotY) * localOff;
      const offZ = -Math.sin(rotY) * localOff;
      _P.set(hx + offX, hy + 0.45 * sc, hz + offZ);
      _Q.setFromEuler(new THREE.Euler(0.3, rotY, (k === 0 ? -0.55 : 0.55)));
      _S.set(sc, sc, sc);
      _M.compose(_P, _Q, _S);
      fallenHorns.setMatrixAt(i * 2 + k, _M);
    }
    // Round 6 cohesion: one weathered tone per helm shared with its two horns so
    // each reads as a single dented, dirt-dulled piece (and the set stops looking
    // cloned). Deterministic _h2i (no RNG draw) -> seeded layout unchanged.
    const htone = 0.82 + _h2i(Math.floor(hx) | 0, Math.floor(hz) | 0, 0x3A53) * 0.30;
    _COL.setRGB(htone, htone, htone);
    fallenHelms.setColorAt(i, _COL);
    fallenHorns.setColorAt(i * 2, _COL);
    fallenHorns.setColorAt(i * 2 + 1, _COL);
  }
  fallenHelms.instanceMatrix.needsUpdate = true;
  fallenHorns.instanceMatrix.needsUpdate = true;
  if (fallenHelms.instanceColor) fallenHelms.instanceColor.needsUpdate = true;
  if (fallenHorns.instanceColor) fallenHorns.instanceColor.needsUpdate = true;

  // ============================================================
  // Camps: Pandava (+Z) and Kaurava (-Z). Geometries shared
  // across both via per-instance colour.
  // ============================================================
  const TENT_PER_CAMP = 12;
  const TENT_TOTAL = TENT_PER_CAMP * 2;
  const POLES_PER_CAMP = 3;
  const POLE_TOTAL = POLES_PER_CAMP * 2;
  const CHARIOTS_PER_CAMP = 4;
  const CHARIOT_TOTAL = CHARIOTS_PER_CAMP * 2;
  const RACKS_PER_CAMP = 4;
  const RACK_TOTAL = RACKS_PER_CAMP * 2;
  const RACK_SPEARS_PER = 5;

  // -- Tents: cylindrical base + conical top --
  const tentBaseGeom = new THREE.CylinderGeometry(2.5, 2.9, 2.5, 10);
  tentBaseGeom.translate(0, 1.25, 0);
  const tentBases = new THREE.InstancedMesh(
    tentBaseGeom,
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 }),
    TENT_TOTAL
  );
  decorations.add(tentBases);

  const tentTopGeom = new THREE.ConeGeometry(2.95, 3.6, 10);
  tentTopGeom.translate(0, 4.3, 0);
  const tentTops = new THREE.InstancedMesh(
    tentTopGeom,
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0.0 }),
    TENT_TOTAL
  );
  decorations.add(tentTops);

  // -- Banner pole (tall wooden cylinder) --
  const poleGeom = new THREE.CylinderGeometry(0.18, 0.18, 9, 6);
  poleGeom.translate(0, 4.5, 0);
  const banners = new THREE.InstancedMesh(
    poleGeom,
    new THREE.MeshStandardMaterial({ color: 0x4a2e18, roughness: 0.9 }),
    POLE_TOTAL
  );
  decorations.add(banners);

  // -- Chariot body (box) --
  const chariotBodyGeom = new THREE.BoxGeometry(2.6, 1.5, 1.7);
  chariotBodyGeom.translate(0, 1.4, 0);
  const chariotBodies = new THREE.InstancedMesh(
    chariotBodyGeom,
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.7 }),
    CHARIOT_TOTAL
  );
  decorations.add(chariotBodies);

  // -- Wheels (torus rotated so the axle is along local X) --
  const wheelGeom = new THREE.TorusGeometry(0.85, 0.18, 5, 14);
  wheelGeom.rotateY(Math.PI / 2);
  wheelGeom.translate(0, 1.0, 0);
  const wheels = new THREE.InstancedMesh(
    wheelGeom,
    new THREE.MeshStandardMaterial({ color: 0x382418, roughness: 0.85 }),
    CHARIOT_TOTAL * 2
  );
  decorations.add(wheels);

  // -- Yoke pole (forward cylinder) --
  const yokeGeom = new THREE.CylinderGeometry(0.12, 0.12, 3.6, 5);
  yokeGeom.rotateX(Math.PI / 2);
  const yokes = new THREE.InstancedMesh(
    yokeGeom,
    new THREE.MeshStandardMaterial({ color: 0x4a3018, roughness: 0.9 }),
    CHARIOT_TOTAL
  );
  decorations.add(yokes);

  // -- Spear racks: horizontal bar + leaning spears --
  const rackBaseGeom = new THREE.CylinderGeometry(0.12, 0.12, 2.4, 5);
  rackBaseGeom.rotateZ(Math.PI / 2);
  rackBaseGeom.translate(0, 1.4, 0);
  const rackBases = new THREE.InstancedMesh(
    rackBaseGeom,
    new THREE.MeshStandardMaterial({ color: 0x4a3018, roughness: 0.9 }),
    RACK_TOTAL
  );
  decorations.add(rackBases);

  const rackSpearGeom = new THREE.CylinderGeometry(0.05, 0.08, 3.5, 5);
  rackSpearGeom.translate(0, 1.75, 0);
  const rackSpears = new THREE.InstancedMesh(
    rackSpearGeom,
    new THREE.MeshStandardMaterial({ color: 0x6a4a2a, roughness: 0.9 }),
    RACK_TOTAL * RACK_SPEARS_PER
  );
  decorations.add(rackSpears);

  let tentIdx = 0, poleIdx = 0, chariotIdx = 0, wheelIdx = 0, yokeIdx = 0;
  let rackIdx = 0, rackSpearIdx = 0;

  const firePits = [];               // { x, z }
  const bannerFlagPositions = [];    // big banner flags
  const chariotFlagPositions = [];   // small chariot flags

  function buildCamp(isPandava) {
    const centerZ      = isPandava ?  220 : -220;
    const baseColor    = isPandava ? 0xf0e8d8 : 0x2a2218; // white | dark
    const topColor     = isPandava ? 0xff9933 : 0x5a1818; // saffron | maroon
    const flagColor    = isPandava ? 0xff9933 : 0x6a1818;
    const accentColor  = isPandava ? 0xd4af37 : 0xb5894a; // gold | brass
    const chariotColor = isPandava ? 0xe8d8b8 : 0x3a2a1a;

    // Tents arranged in two rows (front + back).
    for (let i = 0; i < TENT_PER_CAMP; i++) {
      const x = -160 + (i / (TENT_PER_CAMP - 1)) * 320 + (rng() - 0.5) * 12;
      const zRow = (i % 2 === 0 ? -14 : 14);
      const z = centerZ + (isPandava ? zRow : -zRow) + (rng() - 0.5) * 14;
      const scale = 0.85 + rng() * 0.5;
      const y = terrainHeight(x, z);
      _P.set(x, y, z);
      _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
      _S.set(scale, scale, scale);
      _M.compose(_P, _Q, _S);
      tentBases.setMatrixAt(tentIdx, _M);
      tentTops.setMatrixAt(tentIdx, _M);
      _COL.setHex(baseColor); tentBases.setColorAt(tentIdx, _COL);
      _COL.setHex(topColor);  tentTops.setColorAt(tentIdx, _COL);
      obstacles.push({ x, z, r: 2.9 * scale, top: y + 6.1 * scale });
      tentIdx++;
    }

    // Banner poles at the camp's front edge, with big flags.
    const frontZ = centerZ + (isPandava ? -35 : 35);
    for (let i = 0; i < POLES_PER_CAMP; i++) {
      const x = -100 + i * 100 + (rng() - 0.5) * 15;
      const z = frontZ + (rng() - 0.5) * 10;
      const y = terrainHeight(x, z);
      const rotY = rng() * Math.PI * 2;
      _P.set(x, y, z);
      _Q.setFromAxisAngle(Y_AXIS, rotY);
      _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      banners.setMatrixAt(poleIdx, _M);
      poleIdx++;
      bannerFlagPositions.push({
        x, y: y + 7.5, z, rotY,
        color: flagColor, accentColor,
        width: 3.5, height: 2.2,
      });
      obstacles.push({ x, z, r: 0.4, top: y + 9 });
    }

    // Chariots in a line at the very front, facing the battle center.
    const chariotZ = centerZ + (isPandava ? -55 : 55);
    for (let i = 0; i < CHARIOTS_PER_CAMP; i++) {
      const x = -90 + i * 60 + (rng() - 0.5) * 10;
      const z = chariotZ + (rng() - 0.5) * 10;
      const y = terrainHeight(x, z);
      const baseFacing = isPandava ? Math.PI : 0;
      const facing = baseFacing + (rng() - 0.5) * 0.5;

      _P.set(x, y, z);
      _Q.setFromAxisAngle(Y_AXIS, facing);
      _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      chariotBodies.setMatrixAt(chariotIdx, _M);
      _COL.setHex(chariotColor); chariotBodies.setColorAt(chariotIdx, _COL);

      // Yoke extends forward from body front.
      _P.set(
        x + Math.sin(facing) * 2.65,
        y + 1.0,
        z + Math.cos(facing) * 2.65
      );
      _M.compose(_P, _Q, _S);
      yokes.setMatrixAt(yokeIdx, _M);
      yokeIdx++;

      // Two wheels on the chariot's sides.
      for (let w = 0; w < 2; w++) {
        const side = w === 0 ? -1 : 1;
        const lat = side * 1.1;
        const wx = x + lat * Math.cos(facing);
        const wz = z - lat * Math.sin(facing);
        _P.set(wx, y, wz);
        _M.compose(_P, _Q, _S);
        wheels.setMatrixAt(wheelIdx, _M);
        wheelIdx++;
      }

      // Small flag attached at the back-top.
      chariotFlagPositions.push({
        x: x - Math.sin(facing) * 0.6,
        y: y + 2.5,
        z: z - Math.cos(facing) * 0.6,
        rotY: facing,
        color: flagColor, accentColor,
        width: 1.6, height: 1.0,
      });

      obstacles.push({ x, z, r: 1.5, top: y + 2.2 });
      chariotIdx++;
    }

    // Spear racks scattered between the tents and the front line.
    for (let i = 0; i < RACKS_PER_CAMP; i++) {
      const x = -130 + i * 90 + (rng() - 0.5) * 20;
      const z = centerZ + (isPandava ? -18 : 18) + (rng() - 0.5) * 25;
      const y = terrainHeight(x, z);
      const rotY = rng() * Math.PI * 2;
      _P.set(x, y, z);
      _Q.setFromAxisAngle(Y_AXIS, rotY);
      _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      rackBases.setMatrixAt(rackIdx, _M);
      rackIdx++;

      for (let s = 0; s < RACK_SPEARS_PER; s++) {
        const t = -1 + (s / (RACK_SPEARS_PER - 1)) * 2;
        const localX = t * 1.0;
        const sx = x + Math.cos(rotY) * localX;
        const sz = z - Math.sin(rotY) * localX;
        _P.set(sx, y, sz);
        _Q.setFromEuler(new THREE.Euler((rng() - 0.5) * 0.4, rotY, (rng() - 0.5) * 0.2));
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        rackSpears.setMatrixAt(rackSpearIdx, _M);
        rackSpearIdx++;
      }
    }

    // Three fire pits per camp -> 6 total (well under the 8 cap).
    for (let i = 0; i < 3; i++) {
      const x = -100 + i * 100 + (rng() - 0.5) * 30;
      const z = centerZ + (rng() - 0.5) * 30;
      firePits.push({ x, z });
    }
  }

  buildCamp(true);   // Pandava +Z
  buildCamp(false);  // Kaurava -Z

  tentBases.instanceMatrix.needsUpdate = true;
  tentTops.instanceMatrix.needsUpdate = true;
  if (tentBases.instanceColor) tentBases.instanceColor.needsUpdate = true;
  if (tentTops.instanceColor)  tentTops.instanceColor.needsUpdate = true;
  banners.instanceMatrix.needsUpdate = true;
  chariotBodies.instanceMatrix.needsUpdate = true;
  if (chariotBodies.instanceColor) chariotBodies.instanceColor.needsUpdate = true;
  wheels.instanceMatrix.needsUpdate = true;
  yokes.instanceMatrix.needsUpdate = true;
  rackBases.instanceMatrix.needsUpdate = true;
  rackSpears.instanceMatrix.needsUpdate = true;

  // Big static structures cast/receive the sun's follow-cascade shadows.
  // Tiny scattered props (spears, shields, helms, stones, racks) are left out
  // for performance. These flags are harmless when shadows are disabled.
  for (const m of [tentBases, tentTops, banners, chariotBodies, wheels, yokes]) {
    m.castShadow = true;
    m.receiveShadow = true;
  }

  // ============================================================
  // Flags - shared ShaderMaterial waves the verts via uTime.
  // ============================================================
  const flagVS = /* glsl */`
    uniform float uTime;
    uniform float uWind;
    attribute vec3 color;
    varying vec3 vColor;
    varying float vFogDepth;
    void main() {
      vColor = color;
      vec3 pos = position;
      float u = clamp(uv.x, 0.0, 1.0);
      float t = uTime;
      float wamp = 1.0 + (uWind - 1.0) * 0.45; // flap harder in wind (storms)
      pos.z += (sin(u * 6.0 + t * 4.0) * 0.4 + sin(u * 3.0 - t * 2.5) * 0.2) * u * wamp;
      pos.y += sin(u * 5.0 + t * 3.0) * 0.18 * u * wamp;
      vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
      vFogDepth = -mvPosition.z;
      gl_Position = projectionMatrix * mvPosition;
    }
  `;
  const flagFS = /* glsl */`
    uniform vec3 uFogColor;
    uniform float uFogDensity;
    varying vec3 vColor;
    varying float vFogDepth;
    void main() {
      vec3 col = vColor;
      float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFogDepth * vFogDepth);
      col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));
      gl_FragColor = vec4(col, 1.0);
    }
  `;
  const flagMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:       { value: 0 },
      uWind:       windRef,
      uFogColor:   { value: new THREE.Color(FOG_COLOR) },
      uFogDensity: { value: FOG_DENSITY_EFF },
    },
    vertexShader: flagVS,
    fragmentShader: flagFS,
    side: THREE.DoubleSide,
  });
  animatedMaterials.push(flagMat);

  function makeFlagGeom(width, height, color, accentColor) {
    const segs = Math.max(6, Math.floor(width * 3));
    const geom = new THREE.PlaneGeometry(width, height, segs, 4);
    geom.translate(width / 2, 0, 0); // anchor left edge at x=0 (= pole)
    const pos = geom.attributes.position;
    const uv  = geom.attributes.uv;
    const cols = new Float32Array(pos.count * 3);
    const baseC = new THREE.Color(color);
    const accC  = new THREE.Color(accentColor);
    for (let i = 0; i < pos.count; i++) {
      const u = uv.getX(i);
      const v = uv.getY(i);
      const stripe = Math.sin(v * Math.PI * 3.0) > 0.55 || u > 0.86;
      const emblem = (v > 0.4 && v < 0.6 && u > 0.35 && u < 0.55);
      const c = (emblem || stripe) ? accC : baseC;
      cols[i * 3]     = c.r;
      cols[i * 3 + 1] = c.g;
      cols[i * 3 + 2] = c.b;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    return geom;
  }

  const flagGroup = new THREE.Group();
  flagGroup.name = 'flags';
  decorations.add(flagGroup);

  for (const f of bannerFlagPositions) {
    const g = makeFlagGeom(f.width, f.height, f.color, f.accentColor);
    const m = new THREE.Mesh(g, flagMat);
    m.position.set(f.x, f.y, f.z);
    m.rotation.y = f.rotY;
    m.frustumCulled = false;
    flagGroup.add(m);
  }
  for (const f of chariotFlagPositions) {
    const g = makeFlagGeom(f.width, f.height, f.color, f.accentColor);
    const m = new THREE.Mesh(g, flagMat);
    m.position.set(f.x, f.y, f.z);
    m.rotation.y = f.rotY;
    m.frustumCulled = false;
    flagGroup.add(m);
  }

  // ============================================================
  // Fire pits: ring of stones + animated flame + point light
  // ============================================================
  const STONES_PER_PIT = 7;
  const fireStones = new THREE.InstancedMesh(
    new THREE.SphereGeometry(0.55, 6, 4),
    new THREE.MeshStandardMaterial({ color: 0x3a3530, roughness: 0.95 }),
    firePits.length * STONES_PER_PIT
  );
  decorations.add(fireStones);

  const flameVS = /* glsl */`
    uniform float uTime;
    varying vec2 vUv;
    void main() {
      vUv = uv;
      // Per-flame phase derived from its world position so each flame flickers on
      // its own rhythm without per-mesh uniforms. The fire-pit and brazier flames
      // are each consolidated into ONE InstancedMesh draw call, so fold in the
      // per-instance transform here (identity fallback when rendered un-instanced).
      #ifdef USE_INSTANCING
        mat4 iMat = instanceMatrix;
      #else
        mat4 iMat = mat4(1.0);
      #endif
      vec3 worldOrigin = (modelMatrix * iMat * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
      float phase = worldOrigin.x * 0.31 + worldOrigin.z * 0.47;
      float flicker = 1.0
        + sin(uTime * 7.0  + phase)        * 0.18
        + sin(uTime * 11.3 + phase * 1.7)  * 0.12;
      vec3 pos = position;
      pos.xz *= mix(1.0, flicker, smoothstep(0.0, 1.0, uv.y));
      pos.y  *= flicker;
      vec4 mvPosition = modelViewMatrix * iMat * vec4(pos, 1.0);
      gl_Position = projectionMatrix * mvPosition;
    }
  `;
  const flameFS = /* glsl */`
    uniform float uTime;
    varying vec2 vUv;
    void main() {
      vec3 hot  = vec3(1.0, 0.85, 0.35);
      vec3 cool = vec3(0.98, 0.40, 0.10);
      vec3 col  = mix(hot, cool, smoothstep(0.0, 0.85, vUv.y));
      float alpha = (1.0 - vUv.y) * 0.95;
      alpha *= 0.85 + sin(uTime * 9.0 + vUv.y * 6.0) * 0.15;
      float edge = 1.0 - smoothstep(0.42, 0.5, abs(vUv.x - 0.5));
      alpha *= edge;
      gl_FragColor = vec4(col, alpha);
    }
  `;
  const flameMat = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 } },
    vertexShader: flameVS,
    fragmentShader: flameFS,
    side: THREE.DoubleSide,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  animatedMaterials.push(flameMat);

  const flameGeom = new THREE.ConeGeometry(1.0, 2.8, 7, 4, true);
  flameGeom.translate(0, 1.4, 0);

  // Flames consolidated into ONE InstancedMesh (was a Mesh per pit). Additive +
  // depthWrite:false, so instance draw order is irrelevant -> visually identical.
  const pitFlames = new THREE.InstancedMesh(flameGeom, flameMat, firePits.length);
  pitFlames.frustumCulled = false;
  pitFlames.name = 'firePitFlames';
  decorations.add(pitFlames);

  for (let fi = 0; fi < firePits.length; fi++) {
    const { x, z } = firePits[fi];
    const y = terrainHeight(x, z);
    for (let i = 0; i < STONES_PER_PIT; i++) {
      const ang = (i / STONES_PER_PIT) * Math.PI * 2 + rng() * 0.25;
      const sx  = x + Math.cos(ang) * 1.8;
      const sz  = z + Math.sin(ang) * 1.8;
      const sy  = terrainHeight(sx, sz) + 0.1 + rng() * 0.1;
      _P.set(sx, sy, sz);
      _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
      const sc = 0.6 + rng() * 0.5;
      _S.set(sc, sc * (0.7 + rng() * 0.4), sc);
      _M.compose(_P, _Q, _S);
      fireStones.setMatrixAt(fi * STONES_PER_PIT + i, _M);
    }

    _M.makeTranslation(x, y + 0.3, z);
    pitFlames.setMatrixAt(fi, _M);

    const pl = new THREE.PointLight(0xffa040, 1.2, 25, 2);
    pl.position.set(x, y + 1.5, z);
    scene.add(pl);
  }
  fireStones.instanceMatrix.needsUpdate = true;
  pitFlames.instanceMatrix.needsUpdate = true;

  // Expose fire-pit world positions for the renderer's heat-shimmer post FX
  // (read via scene.userData; no main.js wiring required).
  scene.userData.heatSources = firePits.map(
    (p) => new THREE.Vector3(p.x, terrainHeight(p.x, p.z) + 1.4, p.z)
  );

  // ============================================================
  // Stone pillars (standing + toppled) + ruined arches
  // ============================================================
  const N_STANDING = 12;
  const N_TOPPLED  = 4;
  const N_ARCHES   = 4;
  const N_ARCH_PILLARS = N_ARCHES * 2;
  const PILLAR_TOTAL = N_STANDING + N_TOPPLED + N_ARCH_PILLARS;

  // Centered cylinder so a Z-axis rotation lays it flat about its center.
  const pillarGeom = new THREE.CylinderGeometry(0.9, 1.1, 1, 8, 4);
  {
    const jr = mulberry32(SEED + 9001);
    const pp = pillarGeom.attributes.position;
    for (let i = 0; i < pp.count; i++) {
      pp.setXYZ(i,
        pp.getX(i) + (jr() - 0.5) * 0.09,
        pp.getY(i),
        pp.getZ(i) + (jr() - 0.5) * 0.09
      );
    }
    pillarGeom.computeVertexNormals();
  }

  const pillars = new THREE.InstancedMesh(
    pillarGeom,
    new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.85, metalness: 0.0 }),
    PILLAR_TOTAL
  );
  decorations.add(pillars);

  let pillarIdx = 0;

  // Standing pillars scattered around but kept out of the camp footprints.
  for (let i = 0; i < N_STANDING; i++) {
    let x = 0, z = 0, valid = false, tries = 0;
    while (!valid && tries < 25) {
      const ang = rng() * Math.PI * 2;
      const r = 90 + rng() * 270;
      x = Math.cos(ang) * r;
      z = Math.sin(ang) * r;
      valid = Math.abs(z - 220) > 60 && Math.abs(z + 220) > 60;
      tries++;
    }
    const y = terrainHeight(x, z);
    const height = 8 + rng() * 10;
    const radius = 0.7 + rng() * 0.4;
    _P.set(x, y + height / 2, z);
    _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
    _S.set(radius, height, radius);
    _M.compose(_P, _Q, _S);
    pillars.setMatrixAt(pillarIdx, _M);
    const tone = 0.85 + rng() * 0.3;
    _COL.setRGB(0.54 * tone, 0.46 * tone, 0.38 * tone);
    pillars.setColorAt(pillarIdx, _COL);
    pillarIdx++;
    obstacles.push({ x, z, r: radius * 1.1, top: y + height });
  }

  // Toppled pillars lying on their sides.
  const qZ_lay = new THREE.Quaternion().setFromAxisAngle(Z_AXIS, Math.PI / 2);
  const qY_tmp = new THREE.Quaternion();
  for (let i = 0; i < N_TOPPLED; i++) {
    const ang = rng() * Math.PI * 2;
    const r   = 80 + rng() * 240;
    const x   = Math.cos(ang) * r;
    const z   = Math.sin(ang) * r;
    const y   = terrainHeight(x, z);
    const height = 9 + rng() * 6;
    const radius = 0.85;
    qY_tmp.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
    _Q.multiplyQuaternions(qY_tmp, qZ_lay);
    _P.set(x, y + radius, z);
    _S.set(radius, height, radius);
    _M.compose(_P, _Q, _S);
    pillars.setMatrixAt(pillarIdx, _M);
    const tone = 0.7 + rng() * 0.25;
    _COL.setRGB(0.5 * tone, 0.42 * tone, 0.36 * tone);
    pillars.setColorAt(pillarIdx, _COL);
    pillarIdx++;
  }

  // Ruined arches: 2 pillars + lintel.
  const archLintels = new THREE.InstancedMesh(
    new THREE.BoxGeometry(6.5, 0.9, 1.2),
    new THREE.MeshStandardMaterial({ color: 0x7a6550, roughness: 0.95 }),
    N_ARCHES
  );
  decorations.add(archLintels);

  for (let i = 0; i < N_ARCHES; i++) {
    const ang  = (i / N_ARCHES) * Math.PI * 2 + 0.4;
    const r    = 380;
    const cx   = Math.cos(ang) * r;
    const cz   = Math.sin(ang) * r;
    const rotY = ang + Math.PI / 2;
    const archHeight = 9;
    const tangentX = -Math.sin(ang);
    const tangentZ =  Math.cos(ang);
    const halfWidth = 2.7;

    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -1 : 1;
      const px = cx + tangentX * halfWidth * side;
      const pz = cz + tangentZ * halfWidth * side;
      const py = terrainHeight(px, pz);
      const radius = 0.6;
      _P.set(px, py + archHeight / 2, pz);
      _Q.setFromAxisAngle(Y_AXIS, rotY);
      _S.set(radius, archHeight, radius);
      _M.compose(_P, _Q, _S);
      pillars.setMatrixAt(pillarIdx, _M);
      _COL.setRGB(0.48, 0.4, 0.32);
      pillars.setColorAt(pillarIdx, _COL);
      pillarIdx++;
      obstacles.push({ x: px, z: pz, r: radius * 1.1, top: py + archHeight });
    }

    const ly = terrainHeight(cx, cz) + archHeight + 0.45;
    _P.set(cx, ly, cz);
    _Q.setFromAxisAngle(Y_AXIS, rotY);
    _S.set(1, 1, 1);
    _M.compose(_P, _Q, _S);
    archLintels.setMatrixAt(i, _M);
  }

  pillars.instanceMatrix.needsUpdate = true;
  if (pillars.instanceColor) pillars.instanceColor.needsUpdate = true;
  archLintels.instanceMatrix.needsUpdate = true;

  pillars.castShadow = true;
  pillars.receiveShadow = true;
  archLintels.castShadow = true;
  archLintels.receiveShadow = true;

  // ============================================================
  // Perimeter mountains - low-poly silhouette ring beyond play area.
  // ============================================================
  {
    const RING_R = 600;
    const N_MTNS = 56;
    const positions = [];
    const colors = [];
    for (let i = 0; i < N_MTNS; i++) {
      const theta = (i / N_MTNS) * Math.PI * 2;
      const dtheta = (Math.PI * 2) / N_MTNS;
      const baseWidth = RING_R * dtheta * 1.4;
      const cx = Math.cos(theta) * RING_R;
      const cz = Math.sin(theta) * RING_R;
      const tx = -Math.sin(theta);
      const tz =  Math.cos(theta);
      const height = 28 + Math.sin(i * 1.7 + 3) * 15 + Math.cos(i * 0.9 + 1) * 10 + rng() * 8;
      const baseY = -3;
      const x1 = cx - tx * baseWidth * 0.5;
      const z1 = cz - tz * baseWidth * 0.5;
      const x2 = cx + tx * baseWidth * 0.5;
      const z2 = cz + tz * baseWidth * 0.5;
      const px = cx + (rng() - 0.5) * 12;
      const py = baseY + height;
      const pz = cz + (rng() - 0.5) * 12;
      positions.push(x1, baseY, z1, x2, baseY, z2, px, py, pz);
      const dark = 0.12 + rng() * 0.06;
      const tint = 0.95 + rng() * 0.1;
      for (let j = 0; j < 3; j++) {
        colors.push(dark * tint, dark * 0.85, dark * 1.05);
      }
    }
    const mtnGeom = new THREE.BufferGeometry();
    mtnGeom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
    mtnGeom.setAttribute('color',    new THREE.BufferAttribute(new Float32Array(colors),    3));
    mtnGeom.computeVertexNormals();
    const mtns = new THREE.Mesh(
      mtnGeom,
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        fog: true,
        side: THREE.DoubleSide,
      })
    );
    mtns.name = 'perimeterMountains';
    mtns.frustumCulled = false;
    decorations.add(mtns);
  }

  // ============================================================
  // Drifting dust motes
  // ============================================================
  let dust, dustVel;
  {
    const N_DUST = 600;
    const positions = new Float32Array(N_DUST * 3);
    dustVel = new Float32Array(N_DUST * 3);
    for (let i = 0; i < N_DUST; i++) {
      const r = Math.sqrt(rng()) * 200;
      const theta = rng() * Math.PI * 2;
      positions[i * 3]     = Math.cos(theta) * r;
      positions[i * 3 + 1] = 2 + rng() * 32;
      positions[i * 3 + 2] = Math.sin(theta) * r;
      dustVel[i * 3]     = (rng() - 0.5) * 0.7;
      dustVel[i * 3 + 1] = (rng() - 0.5) * 0.1;
      dustVel[i * 3 + 2] = (rng() - 0.5) * 0.7;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const m = new THREE.PointsMaterial({
      color: 0xd4ae7e,
      size: 1.2,
      sizeAttenuation: true,
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: true,
    });
    dust = new THREE.Points(g, m);
    dust.name = 'dust';
    dust.frustumCulled = false;
    decorations.add(dust);
  }

  // ============================================================
  // Phase 3 — ground cover, battlefield clutter, contact AO.
  // (Appended AFTER all existing seeded scatter so the prior layout RNG stream
  //  is unchanged. Grass uses its own hash, so it consumes no RNG.)
  // ============================================================

  // ---- Contact AO: bake a darkening around big static structure bases into
  //      the terrain's aTerrAO attribute (no extra pass; multiplied in-shader).
  {
    const aoAttr = terrainGeom.attributes.aTerrAO;
    const posAttr = terrainGeom.attributes.position;
    const aoArr = aoAttr.array;
    const AO_RADIUS = 3.5;
    const AO_DARK = 0.55;
    const bigObs = obstacles.filter((o) => o.r >= 1.0);
    for (let i = 0; i < posAttr.count; i++) {
      const x = posAttr.getX(i);
      const z = posAttr.getZ(i);
      // Phase 4 — curvature/cavity AO: darken creases & valleys (a vertex sitting
      // lower than its neighbours) so drag-scars, craters and the central scar
      // read with real depth instead of flat tan.
      const hC = terrainHeight(x, z);
      const hAvg = 0.25 * (terrainHeight(x + 5, z) + terrainHeight(x - 5, z) +
                           terrainHeight(x, z + 5) + terrainHeight(x, z - 5));
      const dip = Math.max(0, hAvg - hC);
      let ao = 1.0 - Math.min(0.45, dip * 0.55);
      // Contact AO around big structure bases (stronger than phase 3).
      for (let k = 0; k < bigObs.length; k++) {
        const o = bigObs[k];
        const dx = x - o.x, dz = z - o.z;
        const edge = Math.sqrt(dx * dx + dz * dz) - o.r;
        if (edge < AO_RADIUS) {
          const t = 1.0 - Math.max(0, edge) / AO_RADIUS;
          ao *= 1.0 - AO_DARK * Math.max(0, Math.min(1, t));
        }
      }
      aoArr[i] = ao;
    }
    aoAttr.needsUpdate = true;
  }

  // ---- Battlefield clutter (instanced per type, distance-faded in-shader). ----
  const clutterFadeR = { value: groundCover.clutterRadius || 200 };
  function makeFadeMaterial(opts, fadeRef) {
    const m = new THREE.MeshStandardMaterial(opts);
    const ref = fadeRef || clutterFadeR;
    m.onBeforeCompile = (shader) => {
      shader.uniforms.uFadeR = ref;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\n        uniform float uFadeR;')
        .replace('#include <begin_vertex>', `#include <begin_vertex>
        #ifdef USE_INSTANCING
          vec3 _icB = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          float _fadeB = 1.0 - smoothstep(uFadeR * 0.82, uFadeR, distance(_icB, cameraPosition));
          transformed *= _fadeB;
        #endif`);
    };
    return m;
  }

  const CLUT = groundCover.clutterDensity || 1.0;
  const clutterScatterR = Math.min(HALF - 20, 430);
  function scatterDisc(n, place) {
    for (let i = 0; i < n; i++) {
      const a = rng() * Math.PI * 2;
      const r = Math.sqrt(rng()) * clutterScatterR;
      place(Math.cos(a) * r, Math.sin(a) * r, i);
    }
  }

  // rocks / pebbles
  {
    const n = Math.max(1, Math.round(220 * CLUT));
    const mesh = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(0.32, 0),
      makeFadeMaterial({ color: 0x6b6358, roughness: 0.95, metalness: 0.0 }),
      n
    );
    mesh.frustumCulled = false; mesh.name = 'clutterRocks';
    decorations.add(mesh);
    let idx = 0;
    scatterDisc(n, (x, z) => {
      _P.set(x, terrainHeight(x, z) + 0.04, z);
      _Q.setFromEuler(new THREE.Euler(rng() * Math.PI, rng() * Math.PI, rng() * Math.PI));
      const sc = 0.45 + rng() * 1.5;
      _S.set(sc, sc * (0.55 + rng() * 0.5), sc);
      _M.compose(_P, _Q, _S);
      mesh.setMatrixAt(idx, _M);
      const tone = 0.7 + rng() * 0.5;
      _COL.setRGB(0.42 * tone, 0.39 * tone, 0.34 * tone);
      mesh.setColorAt(idx, _COL);
      idx++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // broken arrows stuck at angles
  {
    const n = Math.max(1, Math.round(120 * CLUT));
    const g = new THREE.CylinderGeometry(0.012, 0.02, 0.8, 4);
    g.translate(0, 0.28, 0);
    const mesh = new THREE.InstancedMesh(g, makeFadeMaterial({ color: 0x3a2a18, roughness: 0.85 }), n);
    mesh.frustumCulled = false; mesh.name = 'clutterArrows';
    decorations.add(mesh);
    let idx = 0;
    scatterDisc(n, (x, z) => {
      const tiltDir = rng() * Math.PI * 2;
      const tilt = 0.45 + rng() * 0.7;
      _P.set(x, terrainHeight(x, z), z);
      _Q.setFromEuler(new THREE.Euler(Math.cos(tiltDir) * tilt, rng() * Math.PI * 2, Math.sin(tiltDir) * tilt));
      _S.set(1, 0.8 + rng() * 0.7, 1);
      _M.compose(_P, _Q, _S);
      mesh.setMatrixAt(idx, _M);
      const tone = 0.78 + _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0xA771) * 0.42; // weathered-shaft tonal variety (deterministic, no RNG)
      _COL.setRGB(tone, tone, tone); mesh.setColorAt(idx, _COL);
      idx++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // scattered bones
  {
    const n = Math.max(1, Math.round(90 * CLUT));
    const g = new THREE.CapsuleGeometry(0.045, 0.4, 3, 6);
    g.rotateZ(Math.PI / 2);
    const mesh = new THREE.InstancedMesh(g, makeFadeMaterial({ color: 0xc9bfa8, roughness: 0.8 }), n);
    mesh.frustumCulled = false; mesh.name = 'clutterBones';
    decorations.add(mesh);
    let idx = 0;
    scatterDisc(n, (x, z) => {
      _P.set(x, terrainHeight(x, z) + 0.05, z);
      _Q.setFromEuler(new THREE.Euler((rng() - 0.5) * 0.3, rng() * Math.PI * 2, (rng() - 0.5) * 0.3));
      const sc = 0.7 + rng() * 0.9;
      _S.set(sc, sc, sc);
      _M.compose(_P, _Q, _S);
      mesh.setMatrixAt(idx, _M);
      const tone = 0.68 + _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0xB04E5) * 0.5; // sun-bleached..mud-stained bone
      _COL.setRGB(tone, tone * 0.99, tone * 0.96); mesh.setColorAt(idx, _COL);
      idx++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // broken sword / spear shards (some upright, some lying)
  {
    const n = Math.max(1, Math.round(140 * CLUT));
    const g = new THREE.BoxGeometry(0.05, 0.52, 0.012);
    g.translate(0, 0.22, 0);
    const mesh = new THREE.InstancedMesh(g, makeFadeMaterial({ color: 0x8a8d92, roughness: 0.5, metalness: 0.5 }), n);
    mesh.frustumCulled = false; mesh.name = 'clutterShards';
    decorations.add(mesh);
    let idx = 0;
    scatterDisc(n, (x, z) => {
      const lying = rng() < 0.5;
      _P.set(x, terrainHeight(x, z) + (lying ? 0.02 : 0.0), z);
      if (lying) {
        _Q.setFromEuler(new THREE.Euler(Math.PI / 2 + (rng() - 0.5) * 0.4, rng() * Math.PI * 2, (rng() - 0.5) * 0.4));
      } else {
        const tiltDir = rng() * Math.PI * 2;
        const tilt = 0.3 + rng() * 0.6;
        _Q.setFromEuler(new THREE.Euler(Math.cos(tiltDir) * tilt, rng() * Math.PI * 2, Math.sin(tiltDir) * tilt));
      }
      _S.set(1, 0.8 + rng() * 0.7, 1);
      _M.compose(_P, _Q, _S);
      mesh.setMatrixAt(idx, _M);
      const h = _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0x5A4D);
      const tone = 0.66 + h * 0.5;                       // dark-rusted..bright-steel
      _COL.setRGB(tone, tone * (0.9 + h * 0.1), tone * (0.86 + h * 0.1)); // duller + rustier as it darkens
      mesh.setColorAt(idx, _COL);
      idx++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // dented shields lying flat
  {
    const n = Math.max(1, Math.round(50 * CLUT));
    const g = new THREE.CylinderGeometry(0.8, 0.82, 0.1, 12);
    {
      const jr = mulberry32(SEED + 7321);
      const pp = g.attributes.position;
      for (let i = 0; i < pp.count; i++) {
        const yy = pp.getY(i);
        if (yy > 0) pp.setY(i, yy + (jr() - 0.5) * 0.06); // dent the face
      }
      g.computeVertexNormals();
    }
    const mesh = new THREE.InstancedMesh(g, makeFadeMaterial({ color: 0xffffff, roughness: 0.7, metalness: 0.25 }), n);
    mesh.frustumCulled = false; mesh.name = 'clutterShields';
    decorations.add(mesh);
    const PAL = [0x6b3a2a, 0x4a2418, 0x7a4530, 0x3a2418, 0x885a32, 0x55708a];
    let idx = 0;
    scatterDisc(n, (x, z) => {
      _P.set(x, terrainHeight(x, z) + 0.06, z);
      _Q.setFromEuler(new THREE.Euler((rng() - 0.5) * 0.5, rng() * Math.PI * 2, (rng() - 0.5) * 0.5));
      const sc = 0.7 + rng() * 0.6;
      _S.set(sc, 1, sc);
      _M.compose(_P, _Q, _S);
      mesh.setMatrixAt(idx, _M);
      _COL.setHex(PAL[Math.floor(rng() * PAL.length)]);
      mesh.setColorAt(idx, _COL);
      idx++;
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }

  // ============================================================
  // Phase 5 — richer instanced war-camp set dressing (tier-gated, distance-faded;
  // solid props added to obstacleSampler). Appended after phase-3 clutter so the
  // earlier seeded layout is unchanged.
  // ============================================================
  const SD = (typeof Q.setDressing === 'object' && Q.setDressing) ? Q.setDressing : { density: 1.0, fadeRadius: 280 };
  const SDD = SD.density;
  const structFadeR = { value: SD.fadeRadius || 280 };
  const obsStart = obstacles.length; // contact-AO for new solids is baked below
  const sdCount = (base) => Math.max(0, Math.round(base * SDD));
  function sdPos(rMin, rMax) {
    const a = rng() * Math.PI * 2;
    const r = rMin + Math.sqrt(rng()) * (rMax - rMin);
    return [Math.cos(a) * r, Math.sin(a) * r];
  }

  // HQ = the headroom tiers (HIGH/ULTRA) where the richer/fill-heavier detail is
  // unlocked. MEDIUM/A54 stays lean; the cheap baked story carries it instead.
  const HQ = (Q.tier === 'high' || Q.tier === 'ultra');
  // Phase-11 set dressing uses its OWN RNG so the existing seeded layout (and its
  // RNG stream) is byte-for-byte unchanged. sdPos2 matches sdPos's disc sampling.
  const sdRng = mulberry32((SEED ^ 0x5D2E55) >>> 0);
  function sdPos2(rMin, rMax) {
    const a = sdRng() * Math.PI * 2;
    const r = rMin + Math.sqrt(sdRng()) * (rMax - rMin);
    return [Math.cos(a) * r, Math.sin(a) * r];
  }
  // Brazier centres — folded into the ember Points + the scorch bake below.
  const extraFirePits = [];

  // -- War chariots (rathas): frame + spoked wheels; some toppled. --
  {
    const n = sdCount(5);
    if (n > 0) {
      const frames = new THREE.InstancedMesh(buildRathaGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.08 }, structFadeR), n);
      const wheels = new THREE.InstancedMesh(buildWheelGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.1 }, structFadeR), n * 2);
      frames.frustumCulled = false; wheels.frustumCulled = false;
      frames.castShadow = true; frames.receiveShadow = true; wheels.castShadow = true;
      frames.name = 'rathaFrames'; wheels.name = 'rathaWheels';
      decorations.add(frames); decorations.add(wheels);
      let wi = 0;
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(60, 380);
        const y = terrainHeight(x, z);
        const facing = rng() * Math.PI * 2;
        const toppled = rng() < 0.3;
        if (toppled) {
          _Q.setFromEuler(new THREE.Euler(0, facing, Math.PI / 2 + (rng() - 0.5) * 0.3));
          _P.set(x, y + 1.0, z);
        } else {
          _Q.setFromAxisAngle(Y_AXIS, facing);
          _P.set(x, y, z);
          obstacles.push({ x, z, r: 1.5, top: y + 2.4 });
        }
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        frames.setMatrixAt(i, _M);
        for (let w = 0; w < 2; w++) {
          const side = w === 0 ? 1 : -1;
          if (toppled) {
            _P.set(x + Math.cos(facing) * side * 0.9, y + 0.1, z - Math.sin(facing) * side * 0.9);
            _Q.setFromEuler(new THREE.Euler(Math.PI / 2, rng() * Math.PI, 0));
          } else {
            const lat = side * 0.95;
            _P.set(x + lat * Math.sin(facing), y + 0.5, z + lat * Math.cos(facing));
            _Q.setFromAxisAngle(Y_AXIS, facing);
          }
          _S.set(1, 1, 1);
          _M.compose(_P, _Q, _S);
          wheels.setMatrixAt(wi++, _M);
        }
      }
      frames.instanceMatrix.needsUpdate = true;
      wheels.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Detailed tents (Pandava +Z light, Kaurava -Z dark via instanceColor) +
  //    the command-pavilion focal landmark, merged into ONE instanced draw
  //    (identical geom+material). The pavilion uses NO rng (fixed placement), so
  //    the seeded tent layout / rng stream is byte-for-byte unchanged. --
  {
    const n = sdCount(10);
    const wantCmd = SDD > 0; // focal command pavilion appears whenever set-dressing is on
    if (n > 0 || wantCmd) {
      const tents = new THREE.InstancedMesh(buildTentGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), n + (wantCmd ? 1 : 0));
      tents.frustumCulled = false; tents.castShadow = true; tents.receiveShadow = true;
      tents.name = 'campTents';
      decorations.add(tents);
      const pandava = new THREE.Color(0xe8dcc0);
      const kaurava = new THREE.Color(0x7a3030);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(80, 400);
        const y = terrainHeight(x, z);
        const sc = 0.8 + rng() * 0.7;
        _P.set(x, y, z);
        _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
        _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        tents.setMatrixAt(i, _M);
        _COL.copy(z >= 0 ? pandava : kaurava).multiplyScalar(0.85 + rng() * 0.3);
        tents.setColorAt(i, _COL);
        obstacles.push({ x, z, r: 2.6 * sc, top: y + 5.0 * sc });
      }
      if (wantCmd) {
        // Command pavilion: a larger cream focal tent near the central scar.
        const x = Math.cos(2.4) * 52, z = Math.sin(2.4) * 52, y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, 2.4); _S.set(1.8, 1.7, 1.8);
        _M.compose(_P, _Q, _S);
        tents.setMatrixAt(n, _M);
        _COL.setHex(0xf0e0c0); tents.setColorAt(n, _COL);
        obstacles.push({ x, z, r: 4.5, top: y + 8.5 });
      }
      tents.instanceMatrix.needsUpdate = true;
      if (tents.instanceColor) tents.instanceColor.needsUpdate = true;
    }
  }

  // -- Tall war standards (dhvaja) + large waving flags (reuse flag shader). --
  {
    const n = sdCount(4);
    if (n > 0) {
      const stds = new THREE.InstancedMesh(buildStandardGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.1 }, structFadeR), n);
      stds.frustumCulled = false; stds.castShadow = true;
      stds.name = 'warStandards';
      decorations.add(stds);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(50, 380);
        const y = terrainHeight(x, z);
        const rotY = rng() * Math.PI * 2;
        _P.set(x, y, z);
        _Q.setFromAxisAngle(Y_AXIS, rotY);
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        stds.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 0.5, top: y + 9.5 });
        const pand = z >= 0;
        const g = makeFlagGeom(3.6, 2.4, pand ? 0xff9933 : 0x6a1818, pand ? 0xd4af37 : 0xb5894a);
        const fm = new THREE.Mesh(g, flagMat);
        fm.position.set(x, y + 6.8, z);
        fm.rotation.y = rotY;
        fm.frustumCulled = false;
        flagGroup.add(fm);
      }
      stds.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Siege engines (catapult/ballista silhouettes). --
  {
    const n = sdCount(3);
    if (n > 0) {
      const siege = new THREE.InstancedMesh(buildSiegeGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.8, metalness: 0.15 }, structFadeR), n);
      siege.frustumCulled = false; siege.castShadow = true; siege.receiveShadow = true;
      siege.name = 'siegeEngines';
      decorations.add(siege);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(120, 380);
        const y = terrainHeight(x, z);
        _P.set(x, y, z);
        _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        siege.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.8, top: y + 1.6 });
      }
      siege.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Carved fluted stone columns (ruins): standing + collapsed. --
  {
    const n = sdCount(10);
    if (n > 0) {
      const pil = new THREE.InstancedMesh(buildFlutedPillarGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), n);
      pil.frustumCulled = false; pil.castShadow = true; pil.receiveShadow = true;
      pil.name = 'ruinPillars';
      decorations.add(pil);
      const qLay = new THREE.Quaternion().setFromAxisAngle(Z_AXIS, Math.PI / 2);
      const qY = new THREE.Quaternion();
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(90, 420);
        const y = terrainHeight(x, z);
        const h = 4 + rng() * 6;
        const rad = 0.5 + rng() * 0.3;
        if (rng() < 0.4) {
          qY.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
          _Q.multiplyQuaternions(qY, qLay);
          _P.set(x, y + rad, z);
        } else {
          _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
          _P.set(x, y, z);
          obstacles.push({ x, z, r: rad * 1.2, top: y + h });
        }
        _S.set(rad, h, rad);
        _M.compose(_P, _Q, _S);
        pil.setMatrixAt(i, _M);
      }
      pil.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Broken temple steps / plinths (low, decorative; not collidable). --
  {
    const n = sdCount(8);
    if (n > 0) {
      const steps = new THREE.InstancedMesh(buildPlinthGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 }, structFadeR), n);
      steps.frustumCulled = false; steps.castShadow = true; steps.receiveShadow = true;
      steps.name = 'ruinSteps';
      decorations.add(steps);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(90, 420);
        const y = terrainHeight(x, z);
        const sc = 0.8 + rng() * 0.8;
        _P.set(x, y, z);
        _Q.setFromAxisAngle(Y_AXIS, rng() * Math.PI * 2);
        _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        steps.setMatrixAt(i, _M);
      }
      steps.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Ruined arches with cracked lintels. --
  {
    const n = sdCount(3);
    if (n > 0) {
      const arches = new THREE.InstancedMesh(buildArchGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), n);
      arches.frustumCulled = false; arches.castShadow = true; arches.receiveShadow = true;
      arches.name = 'ruinArches';
      decorations.add(arches);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos(110, 420);
        const y = terrainHeight(x, z);
        const rotY = rng() * Math.PI * 2;
        _P.set(x, y, z);
        _Q.setFromAxisAngle(Y_AXIS, rotY);
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        arches.setMatrixAt(i, _M);
        const ox = Math.cos(rotY) * 2.6, oz = -Math.sin(rotY) * 2.6;
        obstacles.push({ x: x + ox, z: z + oz, r: 0.9, top: y + 7.0 });
        obstacles.push({ x: x - ox, z: z - oz, r: 0.9, top: y + 7.0 });
      }
      arches.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Focal landmarks (great war-drum + command pavilion) near the central scar
  //    are folded into the merged 'warDrumsExtra' / 'campTents' instanced draws
  //    above (same geom+material), saving two draw calls with no visual change. --

  // -- Weapon racks: A-frame + leaning spears + hung shield (solid; collidable). --
  {
    const n = sdCount(5);
    if (n > 0) {
      const racks = new THREE.InstancedMesh(buildWeaponRackGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.18 }, structFadeR), n);
      racks.frustumCulled = false; racks.castShadow = true; racks.receiveShadow = true;
      racks.name = 'weaponRacks';
      decorations.add(racks);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(60, 380);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        racks.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.1, top: y + 1.6 });
      }
      racks.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Stake barricades (chevaux de frise) at mid-field defensive lines. --
  {
    const n = sdCount(6);
    if (n > 0) {
      const bar = new THREE.InstancedMesh(buildBarricadeGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 }, structFadeR), n);
      bar.frustumCulled = false; bar.castShadow = true; bar.receiveShadow = true;
      bar.name = 'barricades';
      decorations.add(bar);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(70, 300);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        bar.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.6, top: y + 1.3 });
      }
      bar.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Extra iron braziers: bowls (one instanced draw) + reused flame meshes.
  //    Deliberately NO new point lights so the MEDIUM/A54 forward light loop is
  //    unchanged; the additive flames + bloom carry the glow. Centres feed the
  //    ember Points + the scorch bake below. --
  {
    const n = sdCount(3);
    if (n > 0) {
      const bowls = new THREE.InstancedMesh(buildBrazierGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.35 }, structFadeR), n);
      bowls.frustumCulled = false; bowls.castShadow = true; bowls.receiveShadow = true;
      bowls.name = 'braziers';
      decorations.add(bowls);
      // Brazier flames -> ONE InstancedMesh (was a Mesh each), same flameGeom/Mat.
      const brazierFlames = new THREE.InstancedMesh(flameGeom, flameMat, n);
      brazierFlames.frustumCulled = false;
      brazierFlames.name = 'brazierFlames';
      decorations.add(brazierFlames);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(70, 340);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        bowls.setMatrixAt(i, _M);
        _P.set(x, y + 1.15, z); _Q.identity(); _S.set(0.65, 0.65, 0.65);
        _M.compose(_P, _Q, _S);
        brazierFlames.setMatrixAt(i, _M);
        extraFirePits.push({ x, z });
        obstacles.push({ x, z, r: 0.8, top: y + 1.4 });
      }
      bowls.instanceMatrix.needsUpdate = true;
      brazierFlames.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Scorch + ash/trample DECALS: flat instanced discs lying just above the
  //    terrain (procedural radial alpha, NO texture). Distance-faded via the
  //    shared, live-tunable set-dressing radius, fogged, and count tier-scaled so
  //    MEDIUM stays light. They add crisp close-up ground story on top of the
  //    (free) baked scorch/trample attributes. Spawn disc (<22u) is kept clear. --
  {
    const n = sdCount(20);
    if (n > 0) {
      const dgeo = new THREE.CircleGeometry(1, 16);
      dgeo.rotateX(-Math.PI / 2); // lie flat in XZ (normal +Y)
      const aDecal = new Float32Array(n * 2);
      const decalMat = new THREE.ShaderMaterial({
        uniforms: {
          uFadeR: structFadeR,
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
        },
        vertexShader: /* glsl */`
          attribute vec2 aDecal;
          uniform float uFadeR;
          varying vec2 vUv;
          varying float vFog;
          varying float vType;
          varying float vSeed;
          varying float vFade;
          void main() {
            vUv = uv; vType = aDecal.x; vSeed = aDecal.y;
            vec3 base = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
            vFade = 1.0 - smoothstep(uFadeR * 0.8, uFadeR, distance(base, cameraPosition));
            vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
            vec4 mv = viewMatrix * world;
            vFog = -mv.z;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 uFogColor;
          uniform float uFogDensity;
          varying vec2 vUv;
          varying float vFog;
          varying float vType;
          varying float vSeed;
          varying float vFade;
          float dHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          void main() {
            float r = length(vUv - 0.5) * 2.0;
            float n = dHash(floor((vUv + vSeed) * 13.0));
            float edge = smoothstep(1.0, 0.4, r) * (0.65 + 0.35 * n);
            float a = edge * vFade;
            if (a < 0.02) discard;
            vec3 scorch = vec3(0.028, 0.024, 0.020);
            vec3 ash = vec3(0.32, 0.27, 0.20);
            vec3 col = mix(scorch, ash, vType);
            float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog);
            col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));
            gl_FragColor = vec4(col, a * 0.9);
          }
        `,
        transparent: true,
        depthWrite: false,
      });
      const decals = new THREE.InstancedMesh(dgeo, decalMat, n);
      decals.frustumCulled = false;
      decals.name = 'groundDecals';
      decals.renderOrder = 1;
      decorations.add(decals);
      for (let i = 0; i < n; i++) {
        const nearScar = sdRng() < 0.5; // burns near the scar, ash/trample further out
        const [x, z] = nearScar ? sdPos2(22, 95) : sdPos2(95, 400);
        const y = terrainHeight(x, z);
        _P.set(x, y + 0.06, z);
        _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2);
        const sc = (nearScar ? 2.0 : 1.4) + sdRng() * 2.6;
        _S.set(sc, 1, sc);
        _M.compose(_P, _Q, _S);
        decals.setMatrixAt(i, _M);
        aDecal[i * 2] = nearScar ? (sdRng() < 0.7 ? 0.0 : 1.0) : (sdRng() < 0.4 ? 0.0 : 1.0);
        aDecal[i * 2 + 1] = sdRng();
      }
      dgeo.setAttribute('aDecal', new THREE.InstancedBufferAttribute(aDecal, 2));
      decals.instanceMatrix.needsUpdate = true;
    }
  }

  // ============================================================
  // Phase 12 — scale, camps & ceremony + battlefield aftermath. New instanced,
  // tier-gated set dressing (own sdRng/sdPos2 -> existing seeded layout untouched).
  // Solids register obstacles BEFORE the contact-AO bake; nothing adds a point
  // light, so the MEDIUM/A54 forward light loop is unchanged.
  // ============================================================

  // -- Grand royal pavilions (faction-coloured via instanceColor). --
  {
    const n = sdCount(3);
    if (n > 0) {
      const pav = new THREE.InstancedMesh(buildPavilionGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.05 }, structFadeR), n);
      pav.frustumCulled = false; pav.castShadow = true; pav.receiveShadow = true;
      pav.name = 'royalPavilions';
      decorations.add(pav);
      const pandava = new THREE.Color(0xe8dcc0), kaurava = new THREE.Color(0x9a4a3a);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(95, 360);
        const y = terrainHeight(x, z);
        const sc = 0.9 + sdRng() * 0.5;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        pav.setMatrixAt(i, _M);
        _COL.copy(z >= 0 ? pandava : kaurava).multiplyScalar(0.85 + sdRng() * 0.3);
        pav.setColorAt(i, _COL);
        obstacles.push({ x, z, r: 3.6 * sc, top: y + 7.0 * sc });
      }
      pav.instanceMatrix.needsUpdate = true;
      if (pav.instanceColor) pav.instanceColor.needsUpdate = true;
    }
  }

  // -- War drums: the great focal war-drum near the central scar + extras
  //    scattered through the camps, merged into ONE instanced draw (identical
  //    geom+material). The focal drum uses NO rng (fixed placement), so the
  //    seeded layout / sdRng stream of the scattered extras is unchanged. --
  {
    const n = sdCount(4);
    const wantFocal = SDD > 0; // great focal drum appears whenever set-dressing is on
    if (n > 0 || wantFocal) {
      const drums = new THREE.InstancedMesh(buildDrumGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.1 }, structFadeR), n + (wantFocal ? 1 : 0));
      drums.frustumCulled = false; drums.castShadow = true; drums.receiveShadow = true;
      drums.name = 'warDrumsExtra';
      decorations.add(drums);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(70, 360);
        const y = terrainHeight(x, z);
        const sc = 0.9 + sdRng() * 0.5;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        drums.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.6 * sc, top: y + 3.4 * sc });
      }
      if (wantFocal) {
        // Great focal war-drum (1.3x landmark) anchoring the central scar.
        const x = Math.cos(0.6) * 44, z = Math.sin(0.6) * 44, y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, 0.6 + Math.PI); _S.set(1.3, 1.3, 1.3);
        _M.compose(_P, _Q, _S);
        drums.setMatrixAt(n, _M);
        obstacles.push({ x, z, r: 2.0, top: y + 3.6 });
      }
      drums.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Faction banner ROWS: lines of poles with waving flags (saffron camp +Z,
  //    maroon camp -Z). Poles instanced (1 draw); flags reuse the flag shader. --
  {
    const rows = Math.max(1, sdCount(2)); // each pole adds 1 waving-flag draw -> keep lean on MEDIUM
    if (rows > 0) {
      const perRow = 5;
      const poleGeo = new THREE.CylinderGeometry(0.1, 0.13, 6.5, 6); poleGeo.translate(0, 3.25, 0);
      const poles = new THREE.InstancedMesh(poleGeo,
        makeFadeMaterial({ color: 0x4a2e18, roughness: 0.9 }, structFadeR), rows * perRow);
      poles.frustumCulled = false; poles.castShadow = true;
      poles.name = 'bannerRowPoles';
      decorations.add(poles);
      let pi = 0;
      for (let r = 0; r < rows; r++) {
        const [cx, cz] = sdPos2(80, 320);
        const dir = sdRng() * Math.PI * 2;
        const dx = Math.cos(dir), dz = Math.sin(dir);
        const pand = cz >= 0;
        const flagC = pand ? 0xff9933 : 0x6a1818, accC = pand ? 0xd4af37 : 0xb5894a;
        for (let k = 0; k < perRow; k++) {
          const off = (k - (perRow - 1) / 2) * 3.2;
          const x = cx + dx * off, z = cz + dz * off;
          const y = terrainHeight(x, z);
          _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, dir); _S.set(1, 1, 1);
          _M.compose(_P, _Q, _S);
          poles.setMatrixAt(pi++, _M);
          obstacles.push({ x, z, r: 0.4, top: y + 6.5 });
          const g = makeFlagGeom(2.2, 1.5, flagC, accC);
          const fm = new THREE.Mesh(g, flagMat);
          fm.position.set(x, y + 4.6, z);
          fm.rotation.y = dir + Math.PI / 2;
          fm.frustumCulled = false;
          flagGroup.add(fm);
        }
      }
      poles.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Grand torana (victory-arch) gateways on the camp approaches (always >=1). --
  {
    const n = Math.max(1, sdCount(2));
    const tor = new THREE.InstancedMesh(buildToranaGeom(),
      makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.05 }, structFadeR), n);
    tor.frustumCulled = false; tor.castShadow = true; tor.receiveShadow = true;
    tor.name = 'toranaGateways';
    decorations.add(tor);
    const HWp = 3.4;
    for (let i = 0; i < n; i++) {
      let x, z, rotY;
      if (i === 0) { x = 0; z = 150; rotY = 0; }       // Pandava approach (+Z)
      else if (i === 1) { x = 0; z = -150; rotY = 0; }  // Kaurava approach (-Z)
      else { const p = sdPos2(120, 360); x = p[0]; z = p[1]; rotY = sdRng() * Math.PI * 2; }
      const y = terrainHeight(x, z);
      _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, rotY); _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      tor.setMatrixAt(i, _M);
      const ox = Math.cos(rotY) * HWp, oz = -Math.sin(rotY) * HWp;
      obstacles.push({ x: x + ox, z: z + oz, r: 0.7, top: y + 6.4 });
      obstacles.push({ x: x - ox, z: z - oz, r: 0.7, top: y + 6.4 });
    }
    tor.instanceMatrix.needsUpdate = true;
  }

  // -- Watchtowers overlooking the field (always >=1). --
  {
    const n = Math.max(1, sdCount(2));
    const tw = new THREE.InstancedMesh(buildWatchtowerGeom(),
      makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), n);
    tw.frustumCulled = false; tw.castShadow = true; tw.receiveShadow = true;
    tw.name = 'watchtowers';
    decorations.add(tw);
    for (let i = 0; i < n; i++) {
      const [x, z] = sdPos2(110, 380);
      const y = terrainHeight(x, z);
      _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      tw.setMatrixAt(i, _M);
      obstacles.push({ x, z, r: 1.5, top: y + 10.5 });
    }
    tw.instanceMatrix.needsUpdate = true;
  }

  // -- Battlefield aftermath near the staging ring: broken-chariot wreckage
  //    (collidable) + dense fallen shields & spears (walkable clutter). --
  {
    const n = sdCount(4);
    if (n > 0) {
      const wreck = new THREE.InstancedMesh(buildWreckGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.1 }, structFadeR), n);
      wreck.frustumCulled = false; wreck.castShadow = true; wreck.receiveShadow = true;
      wreck.name = 'chariotWreck';
      decorations.add(wreck);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(58, 180);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        wreck.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.3, top: y + 1.2 });
      }
      wreck.instanceMatrix.needsUpdate = true;
    }
  }
  {
    const n = sdCount(22);
    if (n > 0) {
      const shGeo = new THREE.CylinderGeometry(0.75, 0.78, 0.12, 10);
      const shields = new THREE.InstancedMesh(shGeo,
        makeFadeMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.2 }, clutterFadeR), n);
      shields.frustumCulled = false; shields.name = 'aftermathShields';
      decorations.add(shields);
      const PAL = [0x6b3a2a, 0x4a2418, 0x7a4530, 0x3a2418, 0x885a32, 0x55708a];
      const spGeo = new THREE.CylinderGeometry(0.05, 0.08, 2.2, 5); spGeo.translate(0, 1.1, 0);
      const spears = new THREE.InstancedMesh(spGeo,
        makeFadeMaterial({ color: 0x6a4a2a, roughness: 0.9 }, clutterFadeR), n);
      spears.frustumCulled = false; spears.name = 'aftermathSpears';
      decorations.add(spears);
      for (let i = 0; i < n; i++) {
        let p = sdPos2(55, 108);
        let y = terrainHeight(p[0], p[1]);
        _P.set(p[0], y + 0.06, p[1]);
        _Q.setFromEuler(new THREE.Euler((sdRng() - 0.5) * 0.6, sdRng() * Math.PI * 2, (sdRng() - 0.5) * 0.6));
        const ss = 0.7 + sdRng() * 0.6; _S.set(ss, 1, ss);
        _M.compose(_P, _Q, _S); shields.setMatrixAt(i, _M);
        _COL.setHex(PAL[Math.floor(sdRng() * PAL.length)]); shields.setColorAt(i, _COL);
        p = sdPos2(55, 110); y = terrainHeight(p[0], p[1]);
        const tiltDir = sdRng() * Math.PI * 2, tilt = (sdRng() - 0.5) * 1.0;
        _P.set(p[0], y, p[1]);
        _Q.setFromAxisAngle(new THREE.Vector3(Math.cos(tiltDir), 0, Math.sin(tiltDir)).normalize(), tilt);
        const sps = 0.7 + sdRng() * 0.6; _S.set(sps, sps, sps);
        _M.compose(_P, _Q, _S); spears.setMatrixAt(i, _M);
      }
      shields.instanceMatrix.needsUpdate = true;
      if (shields.instanceColor) shields.instanceColor.needsUpdate = true;
      spears.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Blood / churned-mud POOLS near the staging ring: flat distance-faded decals
  //    (own palette + a faint wet sheen). Spawn disc (<48u) kept clear. --
  {
    const n = sdCount(16);
    if (n > 0) {
      const pgeo = new THREE.CircleGeometry(1, 14);
      pgeo.rotateX(-Math.PI / 2);
      const aPool = new Float32Array(n * 2);
      const poolMat = new THREE.ShaderMaterial({
        uniforms: {
          uFadeR: structFadeR,
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
        },
        vertexShader: /* glsl */`
          attribute vec2 aPool;
          uniform float uFadeR;
          varying vec2 vUv;
          varying float vFog;
          varying float vType;
          varying float vSeed;
          varying float vFade;
          void main() {
            vUv = uv; vType = aPool.x; vSeed = aPool.y;
            vec3 base = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
            vFade = 1.0 - smoothstep(uFadeR * 0.8, uFadeR, distance(base, cameraPosition));
            vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
            vec4 mv = viewMatrix * world;
            vFog = -mv.z;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 uFogColor;
          uniform float uFogDensity;
          varying vec2 vUv;
          varying float vFog;
          varying float vType;
          varying float vSeed;
          varying float vFade;
          float pHash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          void main() {
            float r = length(vUv - 0.5) * 2.0;
            float n = pHash(floor((vUv + vSeed) * 11.0));
            float edge = smoothstep(1.0, 0.45, r) * (0.7 + 0.3 * n);
            float a = edge * vFade;
            if (a < 0.02) discard;
            vec3 blood = vec3(0.105, 0.020, 0.016);
            vec3 mud = vec3(0.125, 0.092, 0.060);
            vec3 col = mix(blood, mud, vType);
            col += vec3(0.05, 0.04, 0.03) * (1.0 - r) * 0.6; // faint wet sheen
            float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog);
            col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));
            gl_FragColor = vec4(col, a * 0.95);
          }
        `,
        transparent: true,
        depthWrite: false,
      });
      const pools = new THREE.InstancedMesh(pgeo, poolMat, n);
      pools.frustumCulled = false;
      pools.name = 'bloodMudPools';
      pools.renderOrder = 1;
      decorations.add(pools);
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(48, 110);
        const y = terrainHeight(x, z);
        _P.set(x, y + 0.05, z);
        _Q.setFromAxisAngle(Y_AXIS, sdRng() * Math.PI * 2);
        const sc = 1.6 + sdRng() * 2.4;
        _S.set(sc, 1, sc * (0.7 + sdRng() * 0.5));
        _M.compose(_P, _Q, _S);
        pools.setMatrixAt(i, _M);
        aPool[i * 2] = sdRng() < 0.6 ? 0.0 : 1.0; // mostly blood, some mud
        aPool[i * 2 + 1] = sdRng();
      }
      pgeo.setAttribute('aPool', new THREE.InstancedBufferAttribute(aPool, 2));
      pools.instanceMatrix.needsUpdate = true;
    }
  }

  // ============================================================
  // Phase 14 — final aftermath dressing near the staging ring: arrow volleys,
  // fallen helmets, torn/leaning banners. ALL instanced WALKABLE clutter (no
  // obstacles, per request), distance-faded. Reuses sdRng/sdPos2 — nothing later
  // in the build depends on that stream, so the seeded layout is unchanged.
  // ============================================================

  // Torn-banner cloth: a normal flag whose trailing half is shortened per row to
  // read as battle-tattered. (Local helper -> needs makeFlagGeom in scope.)
  const makeTornFlag = (w, h, color, accent, seed) => {
    const g = makeFlagGeom(w, h, color, accent);
    const pos = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < pos.count; i++) {
      const u = uv.getX(i), v = uv.getY(i);
      if (u > 0.5) {
        const row = Math.round(v * 4);
        const f = 0.45 + (Math.sin((row + seed) * 12.9898) * 0.5 + 0.5) * 0.55; // 0.45..1.0
        pos.setX(i, 0.5 * w + (u - 0.5) * w * f);
      }
    }
    pos.needsUpdate = true;
    g.computeVertexNormals();
    return g;
  };

  // -- Arrows stuck in the ground at steep angles, loosely grouped into volleys. --
  {
    const n = sdCount(28);
    if (n > 0) {
      const arrows = new THREE.InstancedMesh(buildArrowGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85 }, clutterFadeR), n);
      arrows.frustumCulled = false; arrows.name = 'aftermathArrows';
      decorations.add(arrows);
      let ax = 0, az = 0, left = 0;
      for (let i = 0; i < n; i++) {
        if (left <= 0) { const p = sdPos2(50, 130); ax = p[0]; az = p[1]; left = 2 + Math.floor(sdRng() * 5); }
        const x = ax + (sdRng() - 0.5) * 6, z = az + (sdRng() - 0.5) * 6;
        left--;
        const y = terrainHeight(x, z);
        const tiltDir = sdRng() * Math.PI * 2;
        const tilt = 0.5 + sdRng() * 0.8;
        _P.set(x, y, z);
        _Q.setFromAxisAngle(new THREE.Vector3(Math.cos(tiltDir), 0, Math.sin(tiltDir)).normalize(), tilt);
        const sc = 0.85 + sdRng() * 0.5; _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        arrows.setMatrixAt(i, _M);
      }
      arrows.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Fallen helmets lying tilted in the dirt (steel + occasional brass). --
  {
    const n = sdCount(14);
    if (n > 0) {
      const helms = new THREE.InstancedMesh(buildHelmetGeom(),
        makeFadeMaterial({ color: 0xffffff, roughness: 0.45, metalness: 0.55 }, clutterFadeR), n);
      helms.frustumCulled = false; helms.name = 'aftermathHelmets';
      decorations.add(helms);
      const STEEL = [0x8a8f98, 0x9a9aa2, 0x76797f, 0xb5894a, 0x8a6a3a];
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(50, 120);
        const y = terrainHeight(x, z);
        _P.set(x, y + 0.04, z);
        _Q.setFromEuler(new THREE.Euler(Math.PI * 0.5 + (sdRng() - 0.5) * 0.8, sdRng() * Math.PI * 2, (sdRng() - 0.5) * 0.8));
        const sc = 0.8 + sdRng() * 0.5; _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        helms.setMatrixAt(i, _M);
        _COL.setHex(STEEL[Math.floor(sdRng() * STEEL.length)]);
        helms.setColorAt(i, _COL);
      }
      helms.instanceMatrix.needsUpdate = true;
      if (helms.instanceColor) helms.instanceColor.needsUpdate = true;
    }
  }

  // -- Torn, leaning banners: instanced leaning poles + per-banner tattered flags
  //    (reuse the waving flag shader). Faction colours by camp side. --
  {
    const n = sdCount(4);
    if (n > 0) {
      const poleGeo = new THREE.CylinderGeometry(0.07, 0.09, 5.0, 6); poleGeo.translate(0, 2.5, 0);
      const poles = new THREE.InstancedMesh(poleGeo,
        makeFadeMaterial({ color: 0x46301c, roughness: 0.9 }, clutterFadeR), n);
      poles.frustumCulled = false; poles.name = 'tornBannerPoles';
      decorations.add(poles);
      const _top = new THREE.Vector3();
      for (let i = 0; i < n; i++) {
        const [x, z] = sdPos2(55, 130);
        const y = terrainHeight(x, z);
        const dir = sdRng() * Math.PI * 2;
        const lean = 0.18 + sdRng() * 0.45;
        _P.set(x, y, z);
        _Q.setFromEuler(new THREE.Euler(Math.cos(dir) * lean, sdRng() * Math.PI * 2, Math.sin(dir) * lean));
        _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S);
        poles.setMatrixAt(i, _M);
        _top.set(0, 4.6, 0).applyMatrix4(_M);
        const pand = z >= 0;
        const g = makeTornFlag(1.8, 1.15, pand ? 0xff9933 : 0x6a1818, pand ? 0xd4af37 : 0xb5894a, i + 1);
        const fm = new THREE.Mesh(g, flagMat);
        fm.position.copy(_top);
        fm.rotation.y = dir + Math.PI / 2;
        fm.frustumCulled = false;
        flagGroup.add(fm);
      }
      poles.instanceMatrix.needsUpdate = true;
    }
  }

  // ============================================================
  // Phase 16 — AAA deep-detail polish. Own RNG streams (existing seeded layout
  // byte-for-byte unchanged). Coherent passes: (A) lived-in war-camp logistics,
  // (B) Kurukshetra dharma ceremony (lamp pillars / shrines / havan-kund / diya
  // corridors), (C) botanical colour, (D) epic horizon host, (E) smouldering
  // aftermath. Every merge goes through mergeParts; every solid registers an
  // obstacle BEFORE the contact-AO bake below; nothing adds a point light; all
  // animation rides the shared fxTime/windRef uniforms (no per-frame JS/alloc).
  // ============================================================
  const pxRng  = mulberry32((SEED ^ 0x9A11AB) >>> 0); // logistics scatter
  const cerRng = mulberry32((SEED ^ 0x0DEEDA) >>> 0); // ceremony scatter / jitter
  const horRng = mulberry32((SEED ^ 0x40B5E7) >>> 0); // horizon host
  const botRng = mulberry32((SEED ^ 0x3A1601) >>> 0); // botanical
  const ashRng = mulberry32((SEED ^ 0x5A11E5) >>> 0); // ash / smoulder
  const pPick = (lo, med, hi, ul) => Q.tier === 'low' ? lo : Q.tier === 'medium' ? med : Q.tier === 'ultra' ? ul : hi;
  const pPos = (rng, rMin, rMax) => { const a = rng() * Math.PI * 2; const r = rMin + Math.sqrt(rng()) * (rMax - rMin); return [Math.cos(a) * r, Math.sin(a) * r]; };
  // War-camp band sampler (Pandava +Z / Kaurava -Z aprons, clear of the centre).
  const campSpot = (rng) => { const side = rng() < 0.5 ? 1 : -1; const x = (rng() * 2 - 1) * 150; const z = side * (175 + rng() * 95); return [x, z]; };
  // Collected ritual-flame instances [x,y,z,scale] -> ONE additive instanced mesh
  // built at the very end of this phase (diyas + altars + deepa cups + smoulder).
  const flameInst = [];
  const diyaInst = [];
  const addDiya = (x, z, fscale) => { const y = terrainHeight(x, z); diyaInst.push(x, y, z); flameInst.push([x, y + 0.085, z, fscale]); };

  // ---- Pass A: lived-in war-camp logistics (supply dumps, firewood, carts). ----
  {
    const dumpN = pPick(2, 5, 10, 14);
    if (dumpN > 0) {
      const dumps = new THREE.InstancedMesh(buildSupplyDumpGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.05 }, structFadeR), dumpN);
      dumps.frustumCulled = false; dumps.castShadow = true; dumps.receiveShadow = true; dumps.name = 'supplyDumps';
      decorations.add(dumps);
      for (let i = 0; i < dumpN; i++) {
        const [x, z] = campSpot(pxRng);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, pxRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); dumps.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.7, top: y + 1.8 });
      }
      dumps.instanceMatrix.needsUpdate = true;
    }
    const woodN = pPick(2, 5, 10, 14);
    if (woodN > 0) {
      const firewood = new THREE.InstancedMesh(buildFirewoodStackGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.95, metalness: 0.0 }, structFadeR), woodN);
      firewood.frustumCulled = false; firewood.castShadow = true; firewood.receiveShadow = true; firewood.name = 'firewoodStacks';
      decorations.add(firewood);
      for (let i = 0; i < woodN; i++) {
        const [x, z] = campSpot(pxRng);
        const y = terrainHeight(x, z);
        const sc = 0.85 + pxRng() * 0.5;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, pxRng() * Math.PI * 2); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); firewood.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.0 * sc, top: y + 0.9 * sc });
      }
      firewood.instanceMatrix.needsUpdate = true;
    }
    const cartN = pPick(1, 3, 7, 10);
    if (cartN > 0) {
      const carts = new THREE.InstancedMesh(buildBullockCartGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.08 }, structFadeR), cartN);
      carts.frustumCulled = false; carts.castShadow = true; carts.receiveShadow = true; carts.name = 'bullockCarts';
      decorations.add(carts);
      for (let i = 0; i < cartN; i++) {
        const [x, z] = campSpot(pxRng);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, pxRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); carts.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.5, top: y + 1.5 });
      }
      carts.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Pass B: Kurukshetra dharma ceremony. Deepa-stambha lamp pillars flank
  //      each torana approach (brass cups lit by instanced ritual flames),
  //      roadside shrines line the approaches, havan-kund fire-altars ring the
  //      scar, and diya corridors lead from the spawn plaza to both toranas. ----
  {
    const deepaN = pPick(2, 4, 8, 12);
    if (deepaN > 0) {
      const deepa = new THREE.InstancedMesh(buildDeepaStambhaGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.1 }, structFadeR), deepaN);
      deepa.frustumCulled = false; deepa.castShadow = true; deepa.receiveShadow = true; deepa.name = 'deepaStambha';
      decorations.add(deepa);
      const flank = [[-9, 150], [9, 150], [-9, -150], [9, -150]];
      for (let i = 0; i < deepaN; i++) {
        let x, z;
        if (i < flank.length) { x = flank[i][0]; z = flank[i][1]; }
        else { const p = pPos(cerRng, 120, 360); x = p[0]; z = p[1]; }
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, cerRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); deepa.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 0.55, top: y + 5.6 });
        for (let k = 0; k < 4; k++) {
          const a = (k / 4) * Math.PI * 2 + 0.4;
          flameInst.push([x + Math.cos(a) * 0.52, y + 5.32, z + Math.sin(a) * 0.52, 0.085]);
        }
      }
      deepa.instanceMatrix.needsUpdate = true;
    }
    const shrineN = pPick(1, 3, 7, 10);
    if (shrineN > 0) {
      const shr = new THREE.InstancedMesh(buildShrineGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 }, structFadeR), shrineN);
      shr.frustumCulled = false; shr.castShadow = true; shr.receiveShadow = true; shr.name = 'roadsideShrines';
      decorations.add(shr);
      for (let i = 0; i < shrineN; i++) {
        const [x, z] = pPos(cerRng, 110, 380);
        const y = terrainHeight(x, z);
        const rotY = cerRng() * Math.PI * 2;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, rotY); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); shr.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.1, top: y + 4.0 });
        flameInst.push([x + Math.sin(rotY) * 0.9, y + 0.6, z + Math.cos(rotY) * 0.9, 0.12]);
      }
      shr.instanceMatrix.needsUpdate = true;
    }
    const altarN = pPick(1, 3, 5, 7);
    if (altarN > 0) {
      const alt = new THREE.InstancedMesh(buildFireAltarGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.05 }, structFadeR), altarN);
      alt.frustumCulled = false; alt.castShadow = true; alt.receiveShadow = true; alt.name = 'fireAltars';
      decorations.add(alt);
      for (let i = 0; i < altarN; i++) {
        const a = (i / altarN) * Math.PI * 2 + 0.5;
        const r = 66 + cerRng() * 16;
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, cerRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); alt.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 1.0, top: y + 1.4 });
        flameInst.push([x, y + 0.85, z, 0.42 + cerRng() * 0.12]); // sacred fire
        for (let k = 0; k < 6; k++) { const da = (k / 6) * Math.PI * 2; addDiya(x + Math.cos(da) * 1.5, z + Math.sin(da) * 1.5, 0.07); }
      }
      alt.instanceMatrix.needsUpdate = true;
    }
    {
      const spacing = pPick(16, 9, 7, 5);
      for (const s of [1, -1]) {
        for (let zz = 55; zz <= 142; zz += spacing) {
          addDiya(-5.5, s * zz, 0.07 + cerRng() * 0.02);
          addDiya(5.5, s * zz, 0.07 + cerRng() * 0.02);
        }
      }
    }
    if (diyaInst.length) {
      const nD = diyaInst.length / 3;
      const bowls = new THREE.InstancedMesh(buildDiyaGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 }, clutterFadeR), nD);
      bowls.frustumCulled = false; bowls.name = 'diyaLamps';
      decorations.add(bowls);
      for (let i = 0; i < nD; i++) {
        _P.set(diyaInst[i * 3], diyaInst[i * 3 + 1], diyaInst[i * 3 + 2]);
        _Q.setFromAxisAngle(Y_AXIS, (i * 1.31) % 6.283);
        const sc = 0.9 + (i % 5) * 0.05; _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); bowls.setMatrixAt(i, _M);
      }
      bowls.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Pass C: botanical colour (marigold clusters + HQ festoon garlands). ----
  {
    const marN = pPick(0, 60, 180, 300);
    if (marN > 0) {
      const mar = new THREE.InstancedMesh(buildMarigoldTuftGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }, clutterFadeR), marN);
      mar.frustumCulled = false; mar.name = 'marigoldClusters';
      decorations.add(mar);
      let idx = 0, guard = 0, cx = 0, cz = 0, left = 0;
      while (idx < marN && guard < marN * 6) {
        guard++;
        if (left <= 0) { const p = pPos(botRng, 120, HALF - 20); cx = p[0]; cz = p[1]; left = 4 + Math.floor(botRng() * 6); }
        const x = cx + (botRng() - 0.5) * 7, z = cz + (botRng() - 0.5) * 7; left--;
        if (Math.hypot(x, z) < 60) continue;
        const y = terrainHeight(x, z);
        const sc = 0.8 + botRng() * 0.9;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, botRng() * Math.PI * 2); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); mar.setMatrixAt(idx++, _M);
      }
      mar.count = idx; mar.instanceMatrix.needsUpdate = true;
    }
    if (HQ) {
      // Festoon garlands strung across the two main toranas (two heights each) +
      // a couple extra on ULTRA. Unit geom spans +X; instance X-scale = span.
      const spans = [[-3.2, 150, 6.4, 6.2], [-3.2, 150, 6.4, 5.2],
                     [-3.2, -150, 6.4, 6.2], [-3.2, -150, 6.4, 5.2]];
      if (Q.tier === 'ultra') { spans.push([-4.0, 150, 8.0, 4.0], [-4.0, -150, 8.0, 4.0]); }
      const gar = new THREE.InstancedMesh(buildGarlandGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.8, side: THREE.DoubleSide }, structFadeR), spans.length);
      gar.frustumCulled = false; gar.name = 'toranaGarlands';
      decorations.add(gar);
      for (let i = 0; i < spans.length; i++) {
        const lx = spans[i][0], lz = spans[i][1], span = spans[i][2], hy = spans[i][3];
        const y = terrainHeight(lx, lz) + hy;
        _P.set(lx, y, lz); _Q.setFromAxisAngle(Y_AXIS, 0); _S.set(span, 1, 1);
        _M.compose(_P, _Q, _S); gar.setMatrixAt(i, _M);
      }
      gar.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Pass D: epic horizon host (war-elephants & cavalry + distant pyre glow).
  //      Camera-facing billboards just OUTSIDE the play area, in front of the
  //      infantry silhouette row + perimeter ridges, heavily fogged. One draw each.
  {
    const beastN = pPick(8, 18, 50, 80);
    const bGeo = new THREE.PlaneGeometry(1, 1);
    const bseed = new Float32Array(beastN * 4);
    for (let i = 0; i < beastN; i++) {
      const ang = horRng() * Math.PI * 2;
      const R = 492 + horRng() * 96;
      bseed[i * 4] = Math.cos(ang) * R;
      bseed[i * 4 + 1] = Math.sin(ang) * R;
      bseed[i * 4 + 2] = 34 + horRng() * 30; // width (height = 0.34x in ARMY_VS)
      bseed[i * 4 + 3] = horRng();           // uv offset -> silhouette variety
    }
    bGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(bseed, 4));
    const beastMat = new THREE.ShaderMaterial({
      uniforms: {
        uTex: { value: makeWarBeastSilhouetteTexture() },
        uColor: { value: new THREE.Color(0x241c26) },
        uBaseY: { value: 0.5 },
        uFogColor: { value: new THREE.Color(FOG_COLOR) },
        uFogDensity: { value: FOG_DENSITY_EFF * 0.8 },
      },
      vertexShader: ARMY_VS, fragmentShader: ARMY_FS,
      transparent: true, depthWrite: false, fog: false,
    });
    const beasts = new THREE.InstancedMesh(bGeo, beastMat, beastN);
    beasts.frustumCulled = false; beasts.name = 'warBeastSilhouettes';
    const idmB = new THREE.Matrix4();
    for (let i = 0; i < beastN; i++) beasts.setMatrixAt(i, idmB);
    beasts.instanceMatrix.needsUpdate = true;
    decorations.add(beasts);

    const pyreN = pPick(0, 6, 14, 20);
    if (pyreN > 0) {
      const fGeo = new THREE.PlaneGeometry(1, 1);
      const aBase = new Float32Array(pyreN * 3);
      const aParam = new Float32Array(pyreN * 2);
      for (let i = 0; i < pyreN; i++) {
        const ang = horRng() * Math.PI * 2;
        const R = 470 + horRng() * 116;
        const x = Math.cos(ang) * R, z = Math.sin(ang) * R;
        const cxh = x < -HALF ? -HALF : (x > HALF ? HALF : x);
        const czh = z < -HALF ? -HALF : (z > HALF ? HALF : z);
        aBase[i * 3] = x; aBase[i * 3 + 1] = terrainHeight(cxh, czh) + 0.5; aBase[i * 3 + 2] = z;
        aParam[i * 2] = 14 + horRng() * 16; aParam[i * 2 + 1] = horRng() * 6.283;
      }
      fGeo.setAttribute('aBase', new THREE.InstancedBufferAttribute(aBase, 3));
      fGeo.setAttribute('aParam', new THREE.InstancedBufferAttribute(aParam, 2));
      const pyreMat = new THREE.ShaderMaterial({
        uniforms: { uTime: fxTime, uFogColor: { value: new THREE.Color(FOG_COLOR) }, uFogDensity: { value: FOG_DENSITY_EFF } },
        vertexShader: DFIRE_VS, fragmentShader: DFIRE_FS,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
      });
      const pyres = new THREE.InstancedMesh(fGeo, pyreMat, pyreN);
      pyres.frustumCulled = false; pyres.name = 'distantPyres';
      const idmP = new THREE.Matrix4();
      for (let i = 0; i < pyreN; i++) pyres.setMatrixAt(i, idmP);
      pyres.instanceMatrix.needsUpdate = true;
      decorations.add(pyres);
    }
  }

  // ---- Pass E: smouldering aftermath (smoulder flames + drifting ash motes). ----
  {
    const smN = pPick(0, 12, 28, 40);
    for (let i = 0; i < smN; i++) {
      const [x, z] = pPos(ashRng, 30, 88); // keep the spawn disc clear
      const y = terrainHeight(x, z);
      flameInst.push([x, y, z, 0.12 + ashRng() * 0.1]);
    }
    const ashN = pPick(0, 120, 300, 460);
    if (ashN > 0) {
      const apos = new Float32Array(ashN * 3);
      const aseed = new Float32Array(ashN);
      for (let i = 0; i < ashN; i++) {
        const a = ashRng() * Math.PI * 2, r = Math.sqrt(ashRng()) * 92;
        apos[i * 3] = Math.cos(a) * r;
        apos[i * 3 + 1] = 0.6 + ashRng() * 2.4;
        apos[i * 3 + 2] = Math.sin(a) * r;
        aseed[i] = ashRng();
      }
      const ag = new THREE.BufferGeometry();
      ag.setAttribute('position', new THREE.BufferAttribute(apos, 3));
      ag.setAttribute('aSeed', new THREE.BufferAttribute(aseed, 1));
      const ashMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: fxTime,
          uColor: { value: new THREE.Color(0x8a7d68) },
          uEmber: { value: new THREE.Color(0xff7a2a) },
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
        },
        vertexShader: ASH_VS, fragmentShader: ASH_FS,
        transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      });
      const ashPts = new THREE.Points(ag, ashMat);
      ashPts.frustumCulled = false; ashPts.name = 'ashMotes';
      decorations.add(ashPts);
    }
  }

  // ============================================================
  // Round 2 — deep-detail realism: a CREMATION GROUND (funeral pyres + memorial
  // hero-stones), lived-in CAMP CRAFT (cook-stations), and the iconic
  // "SHARASHAYYA" bed-of-arrows fields. Each uses its OWN dedicated RNG stream
  // (unique salt) so the existing seeded layout is byte-for-byte unchanged. Every
  // composite merges through mergeParts; every SOLID registers an obstacle BEFORE
  // the contact-AO bake below; every fire is FOLDED into the shared additive
  // ritual-flame mesh (NO new point lights); all placement keeps the spawn disc
  // clear. MEDIUM stays lean (4 instanced draws, fires add 0); HQ unlocks more.
  // ============================================================
  const pyreRng  = mulberry32((SEED ^ 0x9F12E0) >>> 0); // funeral pyres / cremation ground
  const cookRng  = mulberry32((SEED ^ 0xC00C17) >>> 0); // camp cook-stations
  const cairnRng = mulberry32((SEED ^ 0xCA1205) >>> 0); // memorial hero-stones / cairns
  const arrowRng = mulberry32((SEED ^ 0x5A4A77) >>> 0); // sharashayya arrow-fields
  // Resample a spot until it is clear of already-placed solids. Uses ONLY the
  // given stream (so every other stream stays deterministic) and the obstacle
  // list built so far; falls back to the last sample after `tries` misses.
  const clearSpot = (rng, posFn, tries) => {
    let p = posFn(rng);
    for (let t = 0; t < (tries || 6); t++) {
      if (obstacleSampler(p[0], p[1]) === null) return p;
      p = posFn(rng);
    }
    return p;
  };

  // ---- Funeral pyres (chita): a cremation-ground cluster on open ground near a
  //      field edge + a few scattered; a fraction are lit (folded flame). ----
  {
    const clusterN = pPick(0, 3, 5, 7);
    const scatterN = pPick(2, 4, 7, 10);
    const totalN = clusterN + scatterN;
    if (totalN > 0) {
      const pyres = new THREE.InstancedMesh(buildFuneralPyreGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.03 }, structFadeR), totalN);
      pyres.frustumCulled = false; pyres.castShadow = true; pyres.receiveShadow = true; pyres.name = 'funeralPyres';
      decorations.add(pyres);
      const GX = -205, GZ = 150; // cremation-ground centre (open quadrant, clear of spawn + central scar)
      let idx = 0;
      const place = (x, z, lit) => {
        const y = terrainHeight(x, z);
        const sc = 0.85 + pyreRng() * 0.45;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, pyreRng() * Math.PI * 2); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); pyres.setMatrixAt(idx++, _M);
        obstacles.push({ x, z, r: 1.5 * sc, top: y + 1.4 * sc });
        if (lit) flameInst.push([x, y + 0.95 * sc, z, (0.4 + pyreRng() * 0.22) * sc]);
      };
      for (let i = 0; i < clusterN; i++) {
        const a = pyreRng() * Math.PI * 2, r = Math.sqrt(pyreRng()) * 22;
        const x = Math.max(-HALF + 8, Math.min(HALF - 8, GX + Math.cos(a) * r));
        const z = Math.max(-HALF + 8, Math.min(HALF - 8, GZ + Math.sin(a) * r));
        place(x, z, pyreRng() < (HQ ? 0.6 : 0.45));
      }
      for (let i = 0; i < scatterN; i++) {
        const [x, z] = clearSpot(pyreRng, (rg) => pPos(rg, 70, 360), 6);
        place(x, z, pyreRng() < (HQ ? 0.5 : 0.35));
      }
      pyres.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Camp cook-stations: tripod + cauldron over a stone fire-ring, in the
  //      Pandava (+Z) / Kaurava (-Z) camp bands. Each carries a cooking fire. ----
  {
    const cookN = pPick(2, 5, 9, 12);
    if (cookN > 0) {
      const cooks = new THREE.InstancedMesh(buildCookStationGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.65, metalness: 0.4 }, structFadeR), cookN);
      cooks.frustumCulled = false; cooks.castShadow = true; cooks.receiveShadow = true; cooks.name = 'cookStations';
      decorations.add(cooks);
      for (let i = 0; i < cookN; i++) {
        const [x, z] = clearSpot(cookRng, (rg) => campSpot(rg), 6);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, cookRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); cooks.setMatrixAt(i, _M);
        obstacles.push({ x, z, r: 0.7, top: y + 1.6 });
        flameInst.push([x, y + 0.16, z, 0.15 + cookRng() * 0.06]);
      }
      cooks.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Memorial hero-stones / cairns (viragal): a cluster by the cremation
  //      ground + a few scattered; a fraction carry a tiny votive flame. ----
  {
    const clusterN = pPick(2, 4, 7, 9);
    const scatterN = pPick(2, 4, 7, 9);
    const totalN = clusterN + scatterN;
    if (totalN > 0) {
      const cairns = new THREE.InstancedMesh(buildMemorialCairnGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.95, metalness: 0.0 }, structFadeR), totalN);
      cairns.frustumCulled = false; cairns.castShadow = true; cairns.receiveShadow = true; cairns.name = 'memorialCairns';
      decorations.add(cairns);
      const GX = -178, GZ = 178; // memorial row just inside the cremation ground
      let idx = 0;
      const place = (x, z, lit) => {
        const y = terrainHeight(x, z);
        const rotY = cairnRng() * Math.PI * 2;
        const sc = 0.85 + cairnRng() * 0.4;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, rotY); _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); cairns.setMatrixAt(idx++, _M);
        obstacles.push({ x, z, r: 0.6 * sc, top: y + 1.3 * sc });
        if (lit) {
          const lx = 0.7 * sc, lz = 0.34 * sc;
          const fx = x + lx * Math.cos(rotY) + lz * Math.sin(rotY);
          const fz = z - lx * Math.sin(rotY) + lz * Math.cos(rotY);
          flameInst.push([fx, y + 0.16, fz, 0.09]);
        }
      };
      for (let i = 0; i < clusterN; i++) {
        const a = cairnRng() * Math.PI * 2, r = Math.sqrt(cairnRng()) * 16;
        const x = Math.max(-HALF + 8, Math.min(HALF - 8, GX + Math.cos(a) * r));
        const z = Math.max(-HALF + 8, Math.min(HALF - 8, GZ + Math.sin(a) * r));
        place(x, z, cairnRng() < 0.5);
      }
      for (let i = 0; i < scatterN; i++) {
        const [x, z] = clearSpot(cairnRng, (rg) => pPos(rg, 45, 330), 6);
        place(x, z, cairnRng() < 0.4);
      }
      cairns.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- "Sharashayya" arrow-fields: dense clustered patches of arrows fallen /
  //      stuck in the ground near the central scar (distinct from the sparse
  //      clutter arrows). One instanced draw; thin -> no obstacle; spawn clear. ----
  {
    const clusterN = pPick(2, 4, 7, 10);
    const perCluster = pPick(8, 14, 24, 34);
    const totalN = clusterN * perCluster;
    if (clusterN > 0 && perCluster > 0) {
      const arrows = new THREE.InstancedMesh(buildFletchedArrowGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.05 }, clutterFadeR), totalN);
      arrows.frustumCulled = false; arrows.name = 'sharashayyaArrows';
      decorations.add(arrows);
      const _zeroM = new THREE.Matrix4().makeScale(0, 0, 0);
      let idx = 0;
      for (let c = 0; c < clusterN; c++) {
        const a0 = arrowRng() * Math.PI * 2;
        const r0 = 28 + Math.sqrt(arrowRng()) * 78;     // annulus near the scar, clear of spawn
        const cx = Math.cos(a0) * r0, cz = Math.sin(a0) * r0;
        const spread = 3.0 + arrowRng() * 4.0;
        const volley = arrowRng() * Math.PI * 2;        // shared incoming direction per cluster
        for (let k = 0; k < perCluster; k++) {
          const px = cx + (arrowRng() * 2 - 1) * spread;
          const pz = cz + (arrowRng() * 2 - 1) * spread;
          if (px * px + pz * pz < 22 * 22) { arrows.setMatrixAt(idx++, _zeroM); continue; }
          const tilt = 0.18 + arrowRng() * 0.5;
          const dir = volley + (arrowRng() - 0.5) * 1.2;
          _P.set(px, terrainHeight(px, pz), pz);
          _Q.setFromEuler(new THREE.Euler(Math.cos(dir) * tilt, arrowRng() * Math.PI * 2, Math.sin(dir) * tilt));
          const sc = 0.8 + arrowRng() * 0.7;
          _S.set(1, sc, 1);
          _M.compose(_P, _Q, _S);
          arrows.setMatrixAt(idx++, _M);
        }
      }
      arrows.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Build all collected ritual flames as ONE additive instanced draw call. ----
  if (flameInst.length) {
    const rfMat = new THREE.ShaderMaterial({
      uniforms: { uTime: fxTime },
      vertexShader: RITUAL_FLAME_VS, fragmentShader: RITUAL_FLAME_FS,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending, fog: false,
    });
    const rf = new THREE.InstancedMesh(flameGeom, rfMat, flameInst.length);
    rf.frustumCulled = false; rf.name = 'ritualFlames';
    for (let i = 0; i < flameInst.length; i++) {
      const f = flameInst[i];
      _P.set(f[0], f[1], f[2]); _Q.setFromAxisAngle(Y_AXIS, (i * 1.7) % 6.283);
      _S.set(f[3], f[3], f[3]); _M.compose(_P, _Q, _S);
      rf.setMatrixAt(i, _M);
    }
    rf.instanceMatrix.needsUpdate = true;
    decorations.add(rf);
  }

  // ============================================================
  // Phase 13 — flora, lotus ponds, boulders, dried earth + the HERO chariot.
  // All scatter uses dedicated RNGs (existing seeded layout untouched). Solids
  // register obstacles BEFORE the contact-AO bake below; no new point lights.
  // ============================================================
  const floraRng = mulberry32((SEED ^ 0x1EAF13) >>> 0);
  function floraPos(rMin, rMax) {
    const a = floraRng() * Math.PI * 2;
    const r = rMin + Math.sqrt(floraRng()) * (rMax - rMin);
    return [Math.cos(a) * r, Math.sin(a) * r];
  }

  // -- HERO set-piece: a grand central war chariot + tall standard, near (but
  //    clear of) the spawn plaza, facing the field centre to anchor the scene. --
  {
    const hero = new THREE.InstancedMesh(buildHeroChariotGeom(),
      makeFadeMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.2 }, structFadeR), 1);
    hero.frustumCulled = false; hero.castShadow = true; hero.receiveShadow = true;
    hero.name = 'heroChariot';
    decorations.add(hero);
    const hx = 0, hz = 40, hy = terrainHeight(hx, hz);
    const facing = Math.atan2(hz, -hx); // local +X (chariot front) points at the origin
    _P.set(hx, hy, hz); _Q.setFromAxisAngle(Y_AXIS, facing); _S.set(1.25, 1.25, 1.25);
    _M.compose(_P, _Q, _S);
    hero.setMatrixAt(0, _M);
    hero.instanceMatrix.needsUpdate = true;
    obstacles.push({ x: hx, z: hz, r: 2.6, top: hy + 3.2 });
    // Tall standard flag (saffron hero colours) at the rear of the cab.
    const flagPos = new THREE.Vector3(-1.3, 6.6, 0).applyMatrix4(_M);
    const hg = makeFlagGeom(2.6, 1.7, 0xff9933, 0xd4af37);
    const hfm = new THREE.Mesh(hg, flagMat);
    hfm.position.copy(flagPos);
    hfm.rotation.y = facing + Math.PI / 2;
    hfm.frustumCulled = false;
    flagGroup.add(hfm);
  }

  // -- Perimeter tree-lines + groves (instanced; trunks are obstacles). Clustered
  //    around grove centres near the field edge, kept clear of the camps + centre. --
  {
    const treeN = (Q.tier === 'low') ? 40 : (Q.tier === 'medium') ? 80 : (Q.tier === 'ultra') ? 200 : 140;
    if (treeN > 0) {
      const trees = new THREE.InstancedMesh(buildTreeGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), treeN);
      trees.frustumCulled = false; trees.castShadow = true; trees.receiveShadow = true;
      trees.name = 'perimeterTrees';
      decorations.add(trees);
      const groveCount = HQ ? 10 : 6;
      const groves = [];
      for (let i = 0; i < groveCount; i++) {
        let gx = 0, gz = 0, ok = false, tries = 0;
        while (!ok && tries < 20) {
          tries++;
          const a = floraRng() * Math.PI * 2;
          const r = 360 + floraRng() * 110;
          gx = Math.cos(a) * r; gz = Math.sin(a) * r;
          ok = Math.abs(gz - 220) > 70 && Math.abs(gz + 220) > 70; // keep clear of the camps
        }
        groves.push([gx, gz]);
      }
      let idx = 0, guard = 0;
      while (idx < treeN && guard < treeN * 8) {
        guard++;
        const g = groves[idx % groves.length];
        const x = g[0] + (floraRng() - 0.5) * 60;
        const z = g[1] + (floraRng() - 0.5) * 60;
        const d = Math.hypot(x, z);
        if (d > HALF - 12 || d < 130) continue;
        const y = terrainHeight(x, z);
        const sc = 0.8 + floraRng() * 0.8;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, floraRng() * Math.PI * 2);
        _S.set(sc, sc * (0.9 + floraRng() * 0.3), sc);
        _M.compose(_P, _Q, _S);
        trees.setMatrixAt(idx, _M);
        obstacles.push({ x, z, r: 0.6 * sc, top: y + 6.5 * sc });
        idx++;
      }
      trees.count = idx;
      trees.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Shrubs / bushes scattered near the groves + perimeter (walkable clutter). --
  {
    const shrubN = (Q.tier === 'low') ? 30 : (Q.tier === 'medium') ? 70 : (Q.tier === 'ultra') ? 180 : 120;
    if (shrubN > 0) {
      const shrubs = new THREE.InstancedMesh(buildShrubGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9 }, clutterFadeR), shrubN);
      shrubs.frustumCulled = false; shrubs.name = 'shrubs';
      decorations.add(shrubs);
      let idx = 0, guard = 0;
      while (idx < shrubN && guard < shrubN * 6) {
        guard++;
        const [x, z] = floraPos(150, HALF - 16);
        if (Math.hypot(x, z) < 120) continue;
        const y = terrainHeight(x, z);
        const sc = 0.7 + floraRng() * 1.1;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, floraRng() * Math.PI * 2);
        _S.set(sc, sc * (0.8 + floraRng() * 0.5), sc);
        _M.compose(_P, _Q, _S);
        shrubs.setMatrixAt(idx, _M);
        const tone = 0.85 + floraRng() * 0.3;
        _COL.setRGB(0.32 * tone, 0.38 * tone, 0.20 * tone);
        shrubs.setColorAt(idx, _COL);
        idx++;
      }
      shrubs.count = idx;
      shrubs.instanceMatrix.needsUpdate = true;
      if (shrubs.instanceColor) shrubs.instanceColor.needsUpdate = true;
    }
  }

  // -- Larger boulders / rock variety (the big ones are collidable). --
  {
    const boulderN = (Q.tier === 'low') ? 18 : (Q.tier === 'medium') ? 36 : (Q.tier === 'ultra') ? 90 : 60;
    if (boulderN > 0) {
      const bgeo = new THREE.IcosahedronGeometry(1.0, 0);
      {
        const jr = mulberry32((SEED ^ 0xB0017) >>> 0);
        const pp = bgeo.attributes.position;
        for (let i = 0; i < pp.count; i++) {
          pp.setXYZ(i, pp.getX(i) * (0.7 + jr() * 0.6), pp.getY(i) * (0.6 + jr() * 0.5), pp.getZ(i) * (0.7 + jr() * 0.6));
        }
        bgeo.computeVertexNormals();
      }
      const boulders = new THREE.InstancedMesh(bgeo,
        makeFadeMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0.0 }, structFadeR), boulderN);
      boulders.frustumCulled = false; boulders.castShadow = true; boulders.receiveShadow = true;
      boulders.name = 'boulders';
      decorations.add(boulders);
      let idx = 0, guard = 0;
      while (idx < boulderN && guard < boulderN * 6) {
        guard++;
        const [x, z] = floraPos(70, HALF - 20);
        if (Math.hypot(x, z) < 55) continue; // keep spawn + immediate ring clear
        const y = terrainHeight(x, z);
        const sc = 0.8 + floraRng() * 2.4;
        _P.set(x, y + sc * 0.2, z);
        _Q.setFromEuler(new THREE.Euler(floraRng() * Math.PI, floraRng() * Math.PI, floraRng() * Math.PI));
        _S.set(sc, sc * (0.7 + floraRng() * 0.5), sc);
        _M.compose(_P, _Q, _S);
        boulders.setMatrixAt(idx, _M);
        const tone = 0.6 + floraRng() * 0.5;
        if (floraRng() < 0.3) _COL.setRGB(0.30 * tone, 0.34 * tone, 0.24 * tone); // mossy
        else _COL.setRGB(0.40 * tone, 0.37 * tone, 0.33 * tone);
        boulders.setColorAt(idx, _COL);
        if (sc > 1.4) obstacles.push({ x, z, r: sc * 0.7, top: y + sc * 0.9 });
        idx++;
      }
      boulders.count = idx;
      boulders.instanceMatrix.needsUpdate = true;
      if (boulders.instanceColor) boulders.instanceColor.needsUpdate = true;
    }
  }

  // -- Varied "dharma grass": taller dry golden tufts across the open field
  //    (static instanced; distinct from the follow-grid lawn grass). --
  {
    const dgN = (Q.tier === 'low') ? 0 : (Q.tier === 'medium') ? 120 : (Q.tier === 'ultra') ? 420 : 260;
    if (dgN > 0) {
      const dgrass = new THREE.InstancedMesh(buildDharmaGrassGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, side: THREE.DoubleSide }, clutterFadeR), dgN);
      dgrass.frustumCulled = false; dgrass.name = 'dharmaGrass';
      decorations.add(dgrass);
      let idx = 0, guard = 0;
      while (idx < dgN && guard < dgN * 6) {
        guard++;
        const [x, z] = floraPos(60, HALF - 16);
        const cd = Math.hypot(x, z);
        if (cd < 50) continue;                          // keep spawn clear
        if (cd < 90 && floraRng() < 0.6) continue;      // thin out in the charred centre
        const y = terrainHeight(x, z);
        const sc = 0.7 + floraRng() * 0.9;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, floraRng() * Math.PI * 2);
        _S.set(sc, sc * (0.8 + floraRng() * 0.7), sc);
        _M.compose(_P, _Q, _S);
        dgrass.setMatrixAt(idx++, _M);
      }
      dgrass.count = idx;
      dgrass.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Dried cracked-earth patches: flat instanced decals with ridged-noise crack
  //    filaments. Distance-faded, fogged; drier open ground, spawn disc clear. --
  {
    const ceN = (Q.tier === 'low') ? 8 : (Q.tier === 'medium') ? 18 : (Q.tier === 'ultra') ? 44 : 30;
    if (ceN > 0) {
      const cgeo = new THREE.CircleGeometry(1, 16);
      cgeo.rotateX(-Math.PI / 2);
      const aCrack = new Float32Array(ceN);
      const ceMat = new THREE.ShaderMaterial({
        uniforms: {
          uFadeR: structFadeR,
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
        },
        vertexShader: /* glsl */`
          attribute float aCrack;
          uniform float uFadeR;
          varying vec2 vUv;
          varying float vFog;
          varying float vSeed;
          varying float vFade;
          void main() {
            vUv = uv; vSeed = aCrack;
            vec3 base = (modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
            vFade = 1.0 - smoothstep(uFadeR * 0.8, uFadeR, distance(base, cameraPosition));
            vec4 world = modelMatrix * instanceMatrix * vec4(position, 1.0);
            vec4 mv = viewMatrix * world;
            vFog = -mv.z;
            gl_Position = projectionMatrix * mv;
          }
        `,
        fragmentShader: /* glsl */`
          uniform vec3 uFogColor;
          uniform float uFogDensity;
          varying vec2 vUv;
          varying float vFog;
          varying float vSeed;
          varying float vFade;
          float ceH(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
          float ceNz(vec2 p){
            vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(mix(ceH(i), ceH(i + vec2(1.0, 0.0)), u.x),
                       mix(ceH(i + vec2(0.0, 1.0)), ceH(i + vec2(1.0, 1.0)), u.x), u.y);
          }
          void main() {
            float r = length(vUv - 0.5) * 2.0;
            // Phase 15: sharper, multi-scale crack filaments (tighter ridges + a
            // 3rd fine octave) for crisper dried-earth fissures.
            vec2 p = vUv * 9.0 + vSeed * 19.0;
            float ridg = abs(2.0 * ceNz(p) - 1.0);
            float crack = 1.0 - smoothstep(0.0, 0.06, ridg);
            float ridg2 = abs(2.0 * ceNz(p * 2.3 + 5.0) - 1.0);
            crack = max(crack, (1.0 - smoothstep(0.0, 0.045, ridg2)) * 0.8);
            float ridg3 = abs(2.0 * ceNz(p * 4.7 + 11.0) - 1.0);
            crack = max(crack, (1.0 - smoothstep(0.0, 0.03, ridg3)) * 0.5);
            vec3 dry = vec3(0.46, 0.37, 0.24);
            vec3 deep = vec3(0.14, 0.10, 0.07);
            vec3 col = mix(dry, deep, crack);
            float edge = smoothstep(1.0, 0.5, r) * (0.7 + 0.3 * ceH(floor(p)));
            float a = edge * vFade;
            if (a < 0.03) discard;
            col = mix(col, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
            gl_FragColor = vec4(col, a * 0.85);
          }
        `,
        transparent: true,
        depthWrite: false,
      });
      const cracks = new THREE.InstancedMesh(cgeo, ceMat, ceN);
      cracks.frustumCulled = false; cracks.name = 'crackedEarth'; cracks.renderOrder = 1;
      decorations.add(cracks);
      let idx = 0, guard = 0;
      while (idx < ceN && guard < ceN * 6) {
        guard++;
        const [x, z] = floraPos(60, 420);
        const cd = Math.hypot(x, z);
        if (cd < 45) continue;
        if (cd < 90 && floraRng() < 0.7) continue; // fewer in the wet/charred centre
        const y = terrainHeight(x, z);
        _P.set(x, y + 0.05, z);
        _Q.setFromAxisAngle(Y_AXIS, floraRng() * Math.PI * 2);
        const sc = 2.5 + floraRng() * 3.5;
        _S.set(sc, 1, sc * (0.8 + floraRng() * 0.4));
        _M.compose(_P, _Q, _S);
        cracks.setMatrixAt(idx, _M);
        aCrack[idx] = floraRng();
        idx++;
      }
      cgeo.setAttribute('aCrack', new THREE.InstancedBufferAttribute(aCrack, 1));
      cracks.count = idx;
      cracks.instanceMatrix.needsUpdate = true;
    }
  }

  // -- Lotus ponds: stylized water discs sunk into existing craters, with floating
  //    pads + lotus flowers + a rim of reeds. Read-only (never collidable). One
  //    extra water draw per pond; pads/flowers/reeds share one instanced mesh. --
  {
    const pondSpots = HQ ? [[-120, 60], [80, -150]] : [[-120, 60]];
    const water = Q.water || {};
    const padsPerPond = HQ ? 26 : 14;
    const flowersPerPond = HQ ? 10 : 5;
    const reedsPerPond = HQ ? 40 : 22;
    const padGeo = new THREE.CircleGeometry(0.7, 8); padGeo.rotateX(-Math.PI / 2);
    const pads = new THREE.InstancedMesh(padGeo,
      makeFadeMaterial({ color: 0xffffff, roughness: 0.6 }, clutterFadeR), pondSpots.length * padsPerPond);
    pads.frustumCulled = false; pads.name = 'lotusPads'; decorations.add(pads);
    const flowers = new THREE.InstancedMesh(buildLotusFlowerGeom(),
      makeFadeMaterial({ vertexColors: true, roughness: 0.7 }, clutterFadeR), pondSpots.length * flowersPerPond);
    flowers.frustumCulled = false; flowers.name = 'lotusFlowers'; decorations.add(flowers);
    const lreeds = new THREE.InstancedMesh(buildReedGeom(),
      makeFadeMaterial({ vertexColors: true, roughness: 0.85, side: THREE.DoubleSide }, clutterFadeR), pondSpots.length * reedsPerPond);
    lreeds.frustumCulled = false; lreeds.name = 'lotusReeds'; decorations.add(lreeds);
    const prng = mulberry32((SEED ^ 0x10145) >>> 0);
    let padI = 0, flI = 0, reI = 0;
    for (let s = 0; s < pondSpots.length; s++) {
      const cx = pondSpots[s][0], cz = pondSpots[s][1];
      const R = 9 + prng() * 3;
      let minY = terrainHeight(cx, cz);
      for (let k = 0; k < 8; k++) {
        const a = (k / 8) * Math.PI * 2;
        minY = Math.min(minY, terrainHeight(cx + Math.cos(a) * R * 0.8, cz + Math.sin(a) * R * 0.8));
      }
      const wy = minY + 0.4;
      const wgeo = new THREE.CircleGeometry(R, 28); wgeo.rotateX(-Math.PI / 2);
      const wet = new Float32Array(wgeo.attributes.position.count); wet.fill(1.0);
      wgeo.setAttribute('aWet', new THREE.BufferAttribute(wet, 1));
      const pmat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: fxTime, uWind: windRef,
          uRippleTex: { value: waterRippleTex }, uRippleAmt: { value: texHQ ? 0.7 : 0.45 },
          uSkyHorizon: { value: skyMat.uniforms.cMid.value },
          uSkyZenith: { value: skyMat.uniforms.cTop.value },
          uSunDir: { value: skyMat.uniforms.uSunDir.value },
          uSunColor: { value: skyMat.uniforms.uSunColor.value },
          uWaterColor: { value: new THREE.Color(0x1f2a24) }, // pull toward the river's dusty teal (cohesion)
          uFoamColor: { value: new THREE.Color(0xb8b09c) },  // same warm foam as the river
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
          uReflStrength: { value: water.reflections ? 0.9 : 0.5 },
        },
        vertexShader: WATER_VS, fragmentShader: POND_FS,
        transparent: true, depthWrite: false,
      });
      const wmesh = new THREE.Mesh(wgeo, pmat);
      wmesh.position.set(cx, wy, cz); wmesh.renderOrder = 1; wmesh.frustumCulled = false;
      wmesh.name = 'lotusPond' + s;
      decorations.add(wmesh);
      for (let k = 0; k < padsPerPond; k++) {
        const a = prng() * Math.PI * 2, rr = prng() * R * 0.85;
        _P.set(cx + Math.cos(a) * rr, wy + 0.04, cz + Math.sin(a) * rr);
        _Q.setFromAxisAngle(Y_AXIS, prng() * Math.PI * 2);
        const sc = 0.7 + prng() * 0.9; _S.set(sc, 1, sc);
        _M.compose(_P, _Q, _S); pads.setMatrixAt(padI, _M);
        const tone = 0.8 + prng() * 0.4; _COL.setRGB(0.20 * tone, 0.34 * tone, 0.16 * tone);
        pads.setColorAt(padI, _COL); padI++;
      }
      for (let k = 0; k < flowersPerPond; k++) {
        const a = prng() * Math.PI * 2, rr = prng() * R * 0.8;
        _P.set(cx + Math.cos(a) * rr, wy + 0.06, cz + Math.sin(a) * rr);
        _Q.setFromAxisAngle(Y_AXIS, prng() * Math.PI * 2);
        const sc = 0.7 + prng() * 0.6; _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); flowers.setMatrixAt(flI++, _M);
      }
      for (let k = 0; k < reedsPerPond; k++) {
        const a = prng() * Math.PI * 2, rr = R * (0.95 + prng() * 0.35);
        const px = cx + Math.cos(a) * rr, pz = cz + Math.sin(a) * rr;
        _P.set(px, terrainHeight(px, pz), pz);
        _Q.setFromAxisAngle(Y_AXIS, prng() * Math.PI * 2);
        const sc = 0.8 + prng() * 0.7; _S.set(sc, sc * (0.8 + prng() * 0.6), sc);
        _M.compose(_P, _Q, _S); lreeds.setMatrixAt(reI++, _M);
      }
    }
    pads.instanceMatrix.needsUpdate = true; if (pads.instanceColor) pads.instanceColor.needsUpdate = true;
    flowers.instanceMatrix.needsUpdate = true;
    lreeds.instanceMatrix.needsUpdate = true;
  }

  // -- Ground story: bake scorch/ash (fire pits + braziers + scattered burns +
  //    central scar) AND the trampled-lane attribute in a single vertex pass. --
  {
    const scArr = terrainGeom.attributes.aTerrScorch.array;
    const trArr = terrainGeom.attributes.aTerrTrample.array;
    const posAttr = terrainGeom.attributes.position;
    const fires = firePits.concat(extraFirePits);
    // Scattered extra scorch blotches (own RNG; purely cosmetic).
    const brng = mulberry32((SEED ^ 0x70A5) >>> 0);
    const NB = 16;
    const blot = new Float32Array(NB * 3);
    for (let b = 0; b < NB; b++) {
      const a = brng() * Math.PI * 2;
      const rr = 30 + Math.sqrt(brng()) * 360;
      blot[b * 3] = Math.cos(a) * rr;
      blot[b * 3 + 1] = Math.sin(a) * rr;
      blot[b * 3 + 2] = 3 + brng() * 4; // radius
    }
    // Trampled army approach corridors (point->point segments in XZ; [ax,az,bx,bz,halfWidth]).
    const distSeg = (px, pz, ax, az, bx, bz) => {
      const dx = bx - ax, dz = bz - az;
      const L2 = dx * dx + dz * dz || 1;
      let t = ((px - ax) * dx + (pz - az) * dz) / L2;
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
    };
    const lanes = [
      [0, 200, 0, 78, 24], [0, -200, 0, -78, 24],
      [-120, 205, -34, 86, 18], [120, -205, 34, -86, 18],
      [150, 200, 40, 90, 16], [-150, -200, -40, -90, 16],
    ];
    for (let i = 0; i < posAttr.count; i++) {
      const x = posAttr.getX(i), z = posAttr.getZ(i);
      let sc = 0;
      for (let f = 0; f < fires.length; f++) {
        const d = Math.hypot(x - fires[f].x, z - fires[f].z);
        if (d < 7) sc = Math.max(sc, 1 - d / 7);
      }
      for (let b = 0; b < NB; b++) {
        const d = Math.hypot(x - blot[b * 3], z - blot[b * 3 + 1]);
        const rb = blot[b * 3 + 2];
        if (d < rb) sc = Math.max(sc, (1 - d / rb) * 0.7);
      }
      const cd = Math.hypot(x, z);
      sc = Math.max(sc, Math.max(0, 1 - cd / 75) * 0.75);
      scArr[i] = sc;

      let tr = 0;
      for (let L = 0; L < lanes.length; L++) {
        const ln = lanes[L];
        const d = distSeg(x, z, ln[0], ln[1], ln[2], ln[3]);
        if (d < ln[4]) tr = Math.max(tr, 1 - d / ln[4]);
      }
      // Broad camp aprons (bands at z ~ ±215, |x| < 175).
      if (Math.abs(x) < 175) {
        tr = Math.max(tr, Math.max(0, 1 - Math.abs(Math.abs(z) - 215) / 28) * 0.9);
      }
      // Churned staging ring just outside the scar (~78u).
      tr = Math.max(tr, Math.max(0, 1 - Math.abs(cd - 78) / 18) * 0.55);
      // Trample reads under scorch but yields to it where the ground is charred.
      trArr[i] = Math.max(0, tr * (1 - sc * 0.5));
    }
    terrainGeom.attributes.aTerrScorch.needsUpdate = true;
    terrainGeom.attributes.aTerrTrample.needsUpdate = true;
  }

  // -- Campfire ember wisps rising over every campfire AND brazier (one Points
  //    draw call, animated in-shader; reuses the fire-pit lights — no new lights). --
  const emberPits = firePits.concat(extraFirePits);
  if (emberPits.length > 0) {
    const perPit = 18;
    const total = emberPits.length * perPit;
    const epos = new Float32Array(total * 3);
    const eseed = new Float32Array(total * 2);
    let ep = 0;
    for (let f = 0; f < emberPits.length; f++) {
      const fx = emberPits[f].x, fz = emberPits[f].z, fy = terrainHeight(fx, fz);
      for (let k = 0; k < perPit; k++) {
        epos[ep * 3] = fx + (rng() - 0.5) * 1.2;
        epos[ep * 3 + 1] = fy + 0.6;
        epos[ep * 3 + 2] = fz + (rng() - 0.5) * 1.2;
        eseed[ep * 2] = rng();
        eseed[ep * 2 + 1] = 0.6 + rng() * 0.8;
        ep++;
      }
    }
    const eg = new THREE.BufferGeometry();
    eg.setAttribute('position', new THREE.BufferAttribute(epos, 3));
    eg.setAttribute('aEmber', new THREE.BufferAttribute(eseed, 2));
    const emberMat = new THREE.ShaderMaterial({
      uniforms: { uTime: fxTime },
      vertexShader: /* glsl */`
        attribute vec2 aEmber;
        uniform float uTime;
        varying float vLife;
        void main() {
          float t = fract(uTime * aEmber.y * 0.18 + aEmber.x);
          vLife = t;
          vec3 pos = position;
          pos.y += t * 3.2;
          pos.x += sin(uTime * 1.5 + aEmber.x * 30.0) * 0.4 * t;
          pos.z += cos(uTime * 1.2 + aEmber.x * 22.0) * 0.4 * t;
          vec4 mv = modelViewMatrix * vec4(pos, 1.0);
          gl_PointSize = (1.0 - t) * 6.0 * (300.0 / -mv.z);
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        varying float vLife;
        void main() {
          vec2 d = gl_PointCoord - 0.5;
          float a = smoothstep(0.5, 0.0, length(d)) * (1.0 - vLife);
          vec3 col = mix(vec3(1.0, 0.6, 0.18), vec3(0.9, 0.25, 0.06), vLife);
          gl_FragColor = vec4(col * (1.0 - vLife * 0.4), a);
        }
      `,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const embers = new THREE.Points(eg, emberMat);
    embers.frustumCulled = false;
    embers.name = 'campEmbers';
    decorations.add(embers);
  }

  // -- Distant depth: 2 extra haze-separated mountain ridges behind the existing
  //    ring (own RNG so the main seeded layout is untouched). --
  {
    const mrng = mulberry32((SEED ^ 0xBEEF) >>> 0);
    const layers = [
      { R: 760, n: 48, h: 34, base: -4, col: [0.16, 0.15, 0.19] },
      { R: 920, n: 40, h: 40, base: -6, col: [0.23, 0.22, 0.27] },
      // Farthest, lightest ridgeline -> stronger aerial-perspective depth (cheap).
      { R: 1120, n: 34, h: 52, base: -8, col: [0.34, 0.31, 0.34] },
    ];
    for (let L = 0; L < layers.length; L++) {
      const ly = layers[L];
      const positions = [], colors = [];
      for (let i = 0; i < ly.n; i++) {
        const theta = (i / ly.n) * Math.PI * 2;
        const dtheta = (Math.PI * 2) / ly.n;
        const baseWidth = ly.R * dtheta * 1.5;
        const cx = Math.cos(theta) * ly.R, cz = Math.sin(theta) * ly.R;
        const tx = -Math.sin(theta), tz = Math.cos(theta);
        const height = ly.h + Math.sin(i * 1.7 + L) * 16 + mrng() * 10;
        const x1 = cx - tx * baseWidth * 0.5, z1 = cz - tz * baseWidth * 0.5;
        const x2 = cx + tx * baseWidth * 0.5, z2 = cz + tz * baseWidth * 0.5;
        const px = cx + (mrng() - 0.5) * 14, py = ly.base + height, pz = cz + (mrng() - 0.5) * 14;
        positions.push(x1, ly.base, z1, x2, ly.base, z2, px, py, pz);
        for (let j = 0; j < 3; j++) colors.push(ly.col[0], ly.col[1], ly.col[2]);
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(positions), 3));
      geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(colors), 3));
      geo.computeVertexNormals();
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, fog: true, side: THREE.DoubleSide }));
      m.name = 'perimeterRidge' + L;
      m.frustumCulled = false;
      m.renderOrder = -900 + L;
      decorations.add(m);
    }
  }

  // -- Atmospheric horizon haze band (MEDIUM+): a thin dusty ring sitting above
  //    the far ridges. Depth-tested (ridges/terrain occlude its base), so only
  //    the band above the skyline shows -> reads as distance haze and gives the
  //    low sun something to glow through. One cylinder, ~thin screen strip. --
  if (Q.tier !== 'low') {
    const hgeo = new THREE.CylinderGeometry(1180, 1180, 150, 40, 1, true);
    hgeo.translate(0, 36, 0);
    const hmat = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0xc9a684) },
        uTop: { value: 70.0 },
        uBot: { value: -18.0 },
      },
      vertexShader: /* glsl */`
        varying float vY;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vY = w.y;
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: /* glsl */`
        uniform vec3 uColor;
        uniform float uTop, uBot;
        varying float vY;
        void main() {
          float a = smoothstep(uTop, uBot, vY); // densest low, fading up
          gl_FragColor = vec4(uColor, a * 0.30);
        }
      `,
      side: THREE.BackSide,    // viewed from inside the ring
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    const haze = new THREE.Mesh(hgeo, hmat);
    haze.name = 'horizonHaze';
    haze.frustumCulled = false;
    decorations.add(haze);
  }

  // -- Layered mid dust haze: a second, closer + lower warm band so the distance
  //    reads in depth (the far army silhouettes sit in it). MEDIUM+; thin ring =
  //    cheap. Depth-tested so the perimeter mountains occlude its base. --
  if (Q.tier !== 'low') {
    const hgeo2 = new THREE.CylinderGeometry(660, 660, 90, 36, 1, true);
    hgeo2.translate(0, 18, 0);
    const hmat2 = new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: new THREE.Color(0xccab82) }, // warmer tan -> same family as fog/horizon haze
        uTop: { value: 42.0 },
        uBot: { value: -10.0 },
      },
      vertexShader: /* glsl */`
        varying float vY;
        void main() {
          vec4 w = modelMatrix * vec4(position, 1.0);
          vY = w.y;
          gl_Position = projectionMatrix * viewMatrix * w;
        }
      `,
      fragmentShader: /* glsl */`
        uniform vec3 uColor;
        uniform float uTop, uBot;
        varying float vY;
        void main() {
          float a = smoothstep(uTop, uBot, vY);
          gl_FragColor = vec4(uColor, a * 0.22);
        }
      `,
      side: THREE.BackSide,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    const haze2 = new THREE.Mesh(hgeo2, hmat2);
    haze2.name = 'midHaze';
    haze2.frustumCulled = false;
    decorations.add(haze2);
  }

  // -- Drifting low ground mist over the central scar (HIGH/ULTRA only — these
  //    tiers have the fill headroom). Soft additive radial patch, wind-driven. --
  if (HQ) {
    const gmGeo = new THREE.PlaneGeometry(440, 440, 1, 1);
    gmGeo.rotateX(-Math.PI / 2);
    gmGeo.translate(0, 1.8, 0);
    const gmMat = new THREE.ShaderMaterial({
      uniforms: { uTime: fxTime, uWind: windRef, uColor: { value: new THREE.Color(0xcbb089) } },
      vertexShader: MIST_VS,
      fragmentShader: GROUND_MIST_FS,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    const groundMist = new THREE.Mesh(gmGeo, gmMat);
    groundMist.name = 'groundMist';
    groundMist.renderOrder = 2;
    groundMist.frustumCulled = false;
    decorations.add(groundMist);
  }

  // ============================================================
  // Phase 12 — epic-scale horizon + camp atmosphere. Cheap billboards (one draw
  // each), denser on HIGH/ULTRA. Smoke + dust animate via the shared fxTime (no
  // per-frame JS). No new lights.
  // ============================================================

  // -- Distant massed-army silhouettes ringing the field edge (one draw call).
  //    Placed just beyond the play area, in front of the perimeter ridges, and
  //    heavily fogged so the horizon reads as a vast host in the haze. --
  {
    const armyN = (Q.tier === 'low') ? 28 : (Q.tier === 'medium') ? 64 : (Q.tier === 'ultra') ? 180 : 120;
    const aGeo = new THREE.PlaneGeometry(1, 1);
    const seeds = new Float32Array(armyN * 4);
    const arng = mulberry32((SEED ^ 0xA53F1) >>> 0);
    for (let i = 0; i < armyN; i++) {
      const ang = arng() * Math.PI * 2;
      // Just beyond the play area (~472) but IN FRONT of the perimeter mountains
      // (R~600) so they read as a dark host massed against the hills, not hidden.
      const R = 488 + arng() * 105;
      seeds[i * 4] = Math.cos(ang) * R;
      seeds[i * 4 + 1] = Math.sin(ang) * R;
      seeds[i * 4 + 2] = 30 + arng() * 22;  // billboard width (height = 0.34x)
      seeds[i * 4 + 3] = arng();            // uv offset -> silhouette variety
    }
    aGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 4));
    const armyMat = new THREE.ShaderMaterial({
      uniforms: {
        uTex: { value: makeArmySilhouetteTexture() },
        uColor: { value: new THREE.Color(0x2a2230) },
        uBaseY: { value: 0.5 },
        uFogColor: { value: new THREE.Color(FOG_COLOR) },
        uFogDensity: { value: FOG_DENSITY_EFF * 0.8 },
      },
      vertexShader: ARMY_VS,
      fragmentShader: ARMY_FS,
      transparent: true,
      depthWrite: false,
      fog: false,
    });
    const army = new THREE.InstancedMesh(aGeo, armyMat, armyN);
    army.frustumCulled = false;
    army.name = 'armySilhouettes';
    const idm = new THREE.Matrix4();
    for (let i = 0; i < armyN; i++) army.setMatrixAt(i, idm);
    army.instanceMatrix.needsUpdate = true;
    decorations.add(army);
  }

  // -- Smoke columns rising from the camp fires + braziers (+ a few far pyres).
  //    Capped on MEDIUM to keep the tall transparent fill modest. --
  {
    const srng = mulberry32((SEED ^ 0x5A0CE) >>> 0);
    const cols = [];
    const fireSrc = firePits.concat(extraFirePits);
    for (let i = 0; i < fireSrc.length; i++) cols.push([fireSrc[i].x, fireSrc[i].z]);
    const extra = HQ ? 8 : 3;
    for (let i = 0; i < extra; i++) {
      const a = srng() * Math.PI * 2, r = 150 + srng() * 260;
      cols.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    const smokeN = HQ ? cols.length : Math.min(cols.length, 7);
    if (smokeN > 0) {
      const sGeo = new THREE.PlaneGeometry(1, 1);
      const aBase = new Float32Array(smokeN * 3);
      const aParam = new Float32Array(smokeN * 3);
      for (let i = 0; i < smokeN; i++) {
        const x = cols[i][0], z = cols[i][1], y = terrainHeight(x, z);
        aBase[i * 3] = x; aBase[i * 3 + 1] = y + 1.0; aBase[i * 3 + 2] = z;
        aParam[i * 3] = 30 + srng() * 26;     // height
        aParam[i * 3 + 1] = srng() * 6.283;   // phase
        aParam[i * 3 + 2] = 3.5 + srng() * 2.5; // base width
      }
      sGeo.setAttribute('aBase', new THREE.InstancedBufferAttribute(aBase, 3));
      sGeo.setAttribute('aParam', new THREE.InstancedBufferAttribute(aParam, 3));
      const smokeMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: fxTime, uWind: windRef, uWindDir: { value: new THREE.Vector2(WIND_DIR.x, WIND_DIR.z) },
          uColBase: { value: new THREE.Color(0x3a3330) }, uColTop: { value: new THREE.Color(0x6b6258) },
          uFogColor: { value: new THREE.Color(FOG_COLOR) }, uFogDensity: { value: FOG_DENSITY_EFF },
        },
        vertexShader: SMOKE_VS, fragmentShader: SMOKE_FS,
        transparent: true, depthWrite: false, side: THREE.DoubleSide,
      });
      const smoke = new THREE.InstancedMesh(sGeo, smokeMat, smokeN);
      smoke.frustumCulled = false; smoke.name = 'smokeColumns';
      const idm = new THREE.Matrix4();
      for (let i = 0; i < smokeN; i++) smoke.setMatrixAt(i, idm);
      smoke.instanceMatrix.needsUpdate = true;
      decorations.add(smoke);
    }
  }

  // -- Occasional drifting low dust sheets (GPU-animated soft points; cheap). --
  {
    const dN = HQ ? 360 : 200;
    const dpos = new Float32Array(dN * 3);
    const dseed = new Float32Array(dN);
    const drng = mulberry32((SEED ^ 0xD057E) >>> 0);
    const RANGE = 360;
    for (let i = 0; i < dN; i++) {
      dpos[i * 3] = (drng() * 2 - 1) * RANGE;
      dpos[i * 3 + 1] = 1.0 + drng() * 4.0;
      dpos[i * 3 + 2] = (drng() * 2 - 1) * RANGE;
      dseed[i] = drng();
    }
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(dpos, 3));
    dg.setAttribute('aSeed', new THREE.BufferAttribute(dseed, 1));
    const dmat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: fxTime, uWind: windRef, uWindDir: { value: new THREE.Vector2(WIND_DIR.x, WIND_DIR.z) },
        uRange: { value: RANGE }, uColor: { value: new THREE.Color(0xcaa978) },
        uFogColor: { value: new THREE.Color(FOG_COLOR) }, uFogDensity: { value: FOG_DENSITY_EFF },
      },
      vertexShader: /* glsl */`
        attribute float aSeed;
        uniform float uTime, uWind, uRange;
        uniform vec2 uWindDir;
        varying float vSeed; varying float vFog;
        void main() {
          vSeed = aSeed;
          vec3 p = position;
          float spd = (8.0 + aSeed * 10.0) * (0.4 + 0.6 * uWind);
          p.x += uWindDir.x * uTime * spd;
          p.z += uWindDir.y * uTime * spd;
          p.x = mod(p.x + uRange, 2.0 * uRange) - uRange;
          p.z = mod(p.z + uRange, 2.0 * uRange) - uRange;
          p.y += sin(uTime * 0.3 + aSeed * 30.0) * 0.5;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vFog = -mv.z;
          gl_PointSize = min(80.0, (10.0 + aSeed * 16.0) * (120.0 / max(1.0, -mv.z)));
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        uniform float uTime; uniform vec3 uColor, uFogColor; uniform float uFogDensity;
        varying float vSeed; varying float vFog;
        void main() {
          float a = smoothstep(0.5, 0.0, length(gl_PointCoord - 0.5));
          a *= 0.08 + 0.12 * (0.5 + 0.5 * sin(uTime * 0.25 + vSeed * 20.0)); // occasional pulse
          if (a < 0.01) discard;
          vec3 col = mix(uColor, uFogColor, clamp(1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog), 0.0, 1.0));
          gl_FragColor = vec4(col, a);
        }
      `,
      transparent: true,
      depthWrite: false,
    });
    const driftDust = new THREE.Points(dg, dmat);
    driftDust.frustumCulled = false;
    driftDust.name = 'driftDust';
    decorations.add(driftDust);
  }

  // ============================================================
  // Round 3 — deep-detail realism: the picked-over heart of Kurukshetra and the
  // kingdoms watching from afar. A CHARRED WAR-DEAD GROVE rings the central
  // scar; iconic FALLEN ARMS (gada / dhanush / parashu) litter the killing
  // ground; GROUND SCAVENGERS (feeding crows) hop among the dead; and a fogged
  // DISTANT TEMPLE-TOWN & FORT SKYLINE sits on the horizon. Each pass uses its
  // OWN dedicated RNG stream (unique salt) so the existing seeded layout is
  // byte-for-byte unchanged; every composite merges through mergeParts; every
  // SOLID registers an obstacle BEFORE the contact-AO bake below; NO new point
  // lights; billboards animate off the shared fxTime uniform (no per-frame JS /
  // allocation). MEDIUM stays lean (4 added instanced draws); HQ/ULTRA add more.
  // ============================================================
  const charRng = mulberry32((SEED ^ 0x6C8A12) >>> 0); // charred war-dead grove
  const armsRng = mulberry32((SEED ^ 0xA4D5E7) >>> 0); // fallen iconic weapons
  const birdRng = mulberry32((SEED ^ 0xCA4710) >>> 0); // ground scavenger birds
  const silRng  = mulberry32((SEED ^ 0x7E3401) >>> 0); // distant temple-town skyline

  // ---- Pass A: charred war-dead grove. Blackened leafless snags ring the
  //      central battle scar (annulus clear of the spawn disc + the camp bands);
  //      trunks register obstacles BEFORE the contact-AO bake. --
  {
    const treeN = pPick(0, 12, 24, 34);
    if (treeN > 0) {
      const ctrees = new THREE.InstancedMesh(buildCharredTreeGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.0 }, structFadeR), treeN);
      ctrees.frustumCulled = false; ctrees.castShadow = true; ctrees.receiveShadow = true;
      ctrees.name = 'charredTrees';
      decorations.add(ctrees);
      let idx = 0, guard = 0;
      while (idx < treeN && guard < treeN * 8) {
        guard++;
        const a = charRng() * Math.PI * 2;
        const r = 34 + Math.sqrt(charRng()) * 124;        // 34..158: spawn disc clear
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (Math.abs(z) > 150) continue;                  // keep out of the camp bands
        if (obstacleSampler(x, z) !== null) continue;     // never stack on existing solids
        const y = terrainHeight(x, z);
        const sc = 0.7 + charRng() * 0.7;
        const lean = (charRng() - 0.5) * 0.34;            // dead snags lean / broken
        _P.set(x, y, z);
        _Q.setFromEuler(new THREE.Euler(Math.sin(a) * lean, charRng() * Math.PI * 2, -Math.cos(a) * lean));
        _S.set(sc, sc * (0.8 + charRng() * 0.5), sc);
        _M.compose(_P, _Q, _S);
        ctrees.setMatrixAt(idx, _M);
        const tone = 0.74 + _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0x6C8A) * 0.5; // ash-grey..charcoal break-up (deterministic)
        _COL.setRGB(tone, tone, tone); ctrees.setColorAt(idx, _COL);
        obstacles.push({ x, z, r: 0.5 * sc, top: y + 4.6 * sc });
        idx++;
      }
      ctrees.count = idx;
      ctrees.instanceMatrix.needsUpdate = true;
      if (ctrees.instanceColor) ctrees.instanceColor.needsUpdate = true;
    }
  }

  // ---- Pass B: fallen arms. Dropped gada / dhanush / parashu litter the
  //      killing ground near the scar. Thin & lying -> no obstacle (walkable,
  //      like the spear/sword shards); distance-faded via clutterFadeR. --
  {
    const armN = pPick(0, 14, 30, 44);
    if (armN > 0) {
      const arms = new THREE.InstancedMesh(buildFallenArmsGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.35 }, clutterFadeR), armN);
      arms.frustumCulled = false; arms.name = 'fallenArms';
      decorations.add(arms);
      let idx = 0, guard = 0;
      while (idx < armN && guard < armN * 8) {
        guard++;
        const a = armsRng() * Math.PI * 2;
        const r = 32 + Math.sqrt(armsRng()) * 128;        // 32..160: spawn disc clear
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (obstacleSampler(x, z) !== null) continue;     // don't clip into solids
        const y = terrainHeight(x, z);
        const sc = 0.85 + armsRng() * 0.5;
        _P.set(x, y + 0.02, z);
        _Q.setFromAxisAngle(Y_AXIS, armsRng() * Math.PI * 2);
        _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        arms.setMatrixAt(idx++, _M);
      }
      arms.count = idx;
      arms.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Pass C: ground scavengers. Feeding crows that peck/hop among the dead
  //      (upright camera-facing billboards; peck dip + rare hop ride fxTime ->
  //      zero per-frame JS). Annulus near the scar, spawn disc clear; no obstacle. --
  {
    const birdN = pPick(0, 10, 22, 34);
    if (birdN > 0) {
      const bGeo = new THREE.PlaneGeometry(1, 1);
      const aBase = new Float32Array(birdN * 3);
      const aMisc = new Float32Array(birdN * 2);
      let made = 0, guard = 0;
      while (made < birdN && guard < birdN * 8) {
        guard++;
        const a = birdRng() * Math.PI * 2;
        const r = 32 + Math.sqrt(birdRng()) * 92;         // 32..124: spawn disc clear
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (obstacleSampler(x, z) !== null) continue;     // don't perch inside solids
        aBase[made * 3] = x; aBase[made * 3 + 1] = terrainHeight(x, z); aBase[made * 3 + 2] = z;
        aMisc[made * 2] = 0.5 + birdRng() * 0.35;         // size (~0.5..0.85m crow)
        aMisc[made * 2 + 1] = birdRng() * 6.2831;         // phase
        made++;
      }
      if (made > 0) {
        bGeo.setAttribute('aBase', new THREE.InstancedBufferAttribute(aBase, 3));
        bGeo.setAttribute('aMisc', new THREE.InstancedBufferAttribute(aMisc, 2));
        const birdMat = new THREE.ShaderMaterial({
          uniforms: {
            uTime: fxTime,
            uTex: { value: makeGroundBirdSilhouetteTexture() },
            uColor: { value: new THREE.Color(0x0c0b0e) },
            uFogColor: { value: new THREE.Color(FOG_COLOR) },
            uFogDensity: { value: FOG_DENSITY_EFF },
          },
          vertexShader: BIRD_VS, fragmentShader: BIRD_FS,
          transparent: true, depthWrite: false, fog: false,
        });
        const birds = new THREE.InstancedMesh(bGeo, birdMat, birdN);
        birds.frustumCulled = false; birds.name = 'groundScavengers';
        const idmB = new THREE.Matrix4();
        for (let i = 0; i < birdN; i++) birds.setMatrixAt(i, idmB);
        birds.instanceMatrix.needsUpdate = true;
        birds.count = made;
        decorations.add(birds);
      }
    }
  }

  // ---- Pass D: distant temple-town & fort skyline. Fogged camera-facing
  //      billboards well beyond the play area + the army ring (reuses ARMY_VS/FS);
  //      far + heavily fogged -> no obstacle, negligible fill. --
  {
    const silN = pPick(0, 3, 6, 8);
    if (silN > 0) {
      const sGeo = new THREE.PlaneGeometry(1, 1);
      const sseed = new Float32Array(silN * 4);
      for (let i = 0; i < silN; i++) {
        const ang = (i / silN) * Math.PI * 2 + silRng() * 0.7;
        const R = 540 + silRng() * 130;                   // beyond HALF + the army silhouettes
        sseed[i * 4] = Math.cos(ang) * R;
        sseed[i * 4 + 1] = Math.sin(ang) * R;
        sseed[i * 4 + 2] = 150 + silRng() * 90;           // width (height = 0.34x in ARMY_VS)
        sseed[i * 4 + 3] = 0.0;                            // full town per billboard (no uv offset)
      }
      sGeo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(sseed, 4));
      const silMat = new THREE.ShaderMaterial({
        uniforms: {
          uTex: { value: makeDistantSkylineTexture() },
          uColor: { value: new THREE.Color(0x2a2230) },
          uBaseY: { value: 0.5 },
          uFogColor: { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF * 0.7 }, // let the spires read through the haze
        },
        vertexShader: ARMY_VS, fragmentShader: ARMY_FS,
        transparent: true, depthWrite: false, fog: false,
      });
      const skyline = new THREE.InstancedMesh(sGeo, silMat, silN);
      skyline.frustumCulled = false; skyline.name = 'distantSkyline';
      const idmS = new THREE.Matrix4();
      for (let i = 0; i < silN; i++) skyline.setMatrixAt(i, idmS);
      skyline.instanceMatrix.needsUpdate = true;
      decorations.add(skyline);
    }
  }

  // ============================================================
  // Round 4 — deep-detail realism: the war-camp comes ALIVE (picketed war-horses
  // at the camp lines, drinking wells) and the field shows it has been picked
  // over (large skeletal remains, dry thorn scrub creeping back over the plains).
  // Each pass uses its OWN dedicated RNG stream (unique salt) so the existing
  // seeded layout is byte-for-byte unchanged; every composite merges through
  // mergeParts; every SOLID registers an obstacle BEFORE the contact-AO bake
  // below; NO new point lights; the spawn disc stays clear; billboard-free, so
  // there is zero per-frame JS / allocation. MEDIUM stays lean (5 added instanced
  // draws); HQ/ULTRA add more.
  // ============================================================
  const pickRng  = mulberry32((SEED ^ 0x7A6C12) >>> 0); // picketed war-horses
  const wellRng  = mulberry32((SEED ^ 0x3E11C0) >>> 0); // camp drinking-wells
  const remRng   = mulberry32((SEED ^ 0xB04E55) >>> 0); // large skeletal remains
  const scrubRng = mulberry32((SEED ^ 0x5C2B17) >>> 0); // dry thorn scrub

  // ---- Pass A: picketed war-horses. Rows of horses tied to a picket rope in
  //      the Pandava (+Z) / Kaurava (-Z) camp bands — horses + picket frames are
  //      two instanced draws; each horse registers a small obstacle. --
  {
    const linesPerSide = pPick(0, 1, 2, 3);
    const perLine = pPick(0, 4, 5, 6);
    const totalLines = linesPerSide * 2;
    const totalHorses = totalLines * perLine;
    if (totalLines > 0 && perLine > 0) {
      const SPACING = 1.7, span = (perLine - 1) * SPACING + 1.2;
      const horses = new THREE.InstancedMesh(buildPicketHorseGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0 }, structFadeR), totalHorses);
      horses.frustumCulled = false; horses.castShadow = true; horses.receiveShadow = true; horses.name = 'picketHorses';
      decorations.add(horses);
      const frames = new THREE.InstancedMesh(buildPicketLineGeom(span),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.0 }, structFadeR), totalLines);
      frames.frustumCulled = false; frames.castShadow = true; frames.receiveShadow = true; frames.name = 'picketLines';
      decorations.add(frames);
      const COATS = [0.82, 0.95, 1.05, 1.18, 0.7]; // grayscale coat tones (hue preserved)
      let hIdx = 0, fIdx = 0;
      for (let side = -1; side <= 1; side += 2) {
        for (let l = 0; l < linesPerSide; l++) {
          const [cx, cz] = clearSpot(pickRng, (rg) => campSpot(rg), 8);
          const cy = terrainHeight(cx, cz);
          const dir = pickRng() * Math.PI * 2;            // picket-line orientation in XZ
          const cd = Math.cos(dir), sd = Math.sin(dir);
          _P.set(cx, cy, cz); _Q.setFromAxisAngle(Y_AXIS, dir); _S.set(1, 1, 1);
          _M.compose(_P, _Q, _S); frames.setMatrixAt(fIdx++, _M);
          // Horses stand on the band-facing side of the rope, facing outward.
          const fwx = side > 0 ? sd : -sd, fwz = side > 0 ? cd : -cd;
          const faceOut = Math.atan2(-fwz, fwx);
          const perp = (side > 0 ? 1 : -1) * 0.95;
          for (let h = 0; h < perLine; h++) {
            const along = -span / 2 + 0.6 + h * SPACING;
            const hx = cx + along * cd + perp * sd;
            const hz = cz - along * sd + perp * cd;
            const hy = terrainHeight(hx, hz);
            const sc = 0.92 + pickRng() * 0.16;
            _P.set(hx, hy, hz);
            _Q.setFromAxisAngle(Y_AXIS, faceOut + (pickRng() - 0.5) * 0.28);
            _S.set(sc, sc, sc);
            _M.compose(_P, _Q, _S); horses.setMatrixAt(hIdx, _M);
            const tone = COATS[Math.floor(pickRng() * COATS.length)];
            _COL.setRGB(tone, tone, tone); horses.setColorAt(hIdx, _COL);
            obstacles.push({ x: hx, z: hz, r: 0.9, top: hy + 1.75 });
            hIdx++;
          }
        }
      }
      horses.count = hIdx; frames.count = fIdx;
      horses.instanceMatrix.needsUpdate = true; frames.instanceMatrix.needsUpdate = true;
      if (horses.instanceColor) horses.instanceColor.needsUpdate = true;
    }
  }

  // ---- Pass B: camp drinking-wells (kuan) scattered through the camp bands.
  //      SOLID -> obstacle (registered before the AO bake). --
  {
    const wellN = pPick(0, 2, 3, 4);
    if (wellN > 0) {
      const wells = new THREE.InstancedMesh(buildWellGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.9, metalness: 0.05 }, structFadeR), wellN);
      wells.frustumCulled = false; wells.castShadow = true; wells.receiveShadow = true; wells.name = 'campWells';
      decorations.add(wells);
      let idx = 0;
      for (let i = 0; i < wellN; i++) {
        const [x, z] = clearSpot(wellRng, (rg) => campSpot(rg), 8);
        const y = terrainHeight(x, z);
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, wellRng() * Math.PI * 2); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); wells.setMatrixAt(idx++, _M);
        obstacles.push({ x, z, r: 1.6, top: y + 2.7 });
      }
      wells.count = idx; wells.instanceMatrix.needsUpdate = true;
    }
  }

  // ---- Pass C: large skeletal remains near the central scar (annulus clear of
  //      the spawn disc). Thin/open -> no obstacle; distance-faded as clutter. --
  {
    const remN = pPick(0, 5, 9, 13);
    if (remN > 0) {
      const remains = new THREE.InstancedMesh(buildElephantRemainsGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 }, clutterFadeR), remN);
      remains.frustumCulled = false; remains.castShadow = true; remains.receiveShadow = true; remains.name = 'largeRemains';
      decorations.add(remains);
      let idx = 0, guard = 0;
      while (idx < remN && guard < remN * 8) {
        guard++;
        const a = remRng() * Math.PI * 2;
        const r = 30 + Math.sqrt(remRng()) * 130;         // 30..160: spawn disc clear
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (obstacleSampler(x, z) !== null) continue;     // don't clip into solids
        const y = terrainHeight(x, z);
        const sc = 0.9 + remRng() * 0.7;
        _P.set(x, y + 0.02, z);
        _Q.setFromEuler(new THREE.Euler((remRng() - 0.5) * 0.12, remRng() * Math.PI * 2, (remRng() - 0.5) * 0.12));
        _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S); remains.setMatrixAt(idx, _M);
        const tone = 0.8 + _h2i(Math.floor(x) | 0, Math.floor(z) | 0, 0xB04E) * 0.34; // bleached-bone tonal variety
        _COL.setRGB(tone, tone, tone); remains.setColorAt(idx, _COL);
        idx++;
      }
      remains.count = idx; remains.instanceMatrix.needsUpdate = true;
      if (remains.instanceColor) remains.instanceColor.needsUpdate = true;
    }
  }

  // ---- Pass D: dry thorn scrub creeping back over the open plains. Small +
  //      walkable -> no obstacle; distance-faded as clutter; spawn disc clear. --
  {
    const scrubN = pPick(0, 70, 140, 210);
    if (scrubN > 0) {
      const scrub = new THREE.InstancedMesh(buildScrubBushGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.96, metalness: 0.0 }, clutterFadeR), scrubN);
      scrub.frustumCulled = false; scrub.castShadow = false; scrub.receiveShadow = true; scrub.name = 'dryScrub';
      decorations.add(scrub);
      const RMAX = Math.min(HALF - 20, 380);
      let idx = 0, guard = 0;
      while (idx < scrubN && guard < scrubN * 6) {
        guard++;
        const a = scrubRng() * Math.PI * 2;
        const r = 26 + Math.sqrt(scrubRng()) * (RMAX - 26); // 26..RMAX: spawn disc clear
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (obstacleSampler(x, z) !== null) continue;       // don't sprout inside solids
        const y = terrainHeight(x, z);
        const sc = 0.7 + scrubRng() * 0.9;
        _P.set(x, y, z); _Q.setFromAxisAngle(Y_AXIS, scrubRng() * Math.PI * 2);
        _S.set(sc, sc * (0.8 + scrubRng() * 0.5), sc);
        _M.compose(_P, _Q, _S); scrub.setMatrixAt(idx, _M);
        const tone = 0.8 + scrubRng() * 0.4;
        _COL.setRGB(tone, tone * 0.98, tone * 0.9);          // dusty warm tonal variance
        scrub.setColorAt(idx, _COL);
        idx++;
      }
      scrub.count = idx; scrub.instanceMatrix.needsUpdate = true;
      if (scrub.instanceColor) scrub.instanceColor.needsUpdate = true;
    }
  }

  // ---- Round 5: detached chariot wheels — Kurukshetra's most iconic relic
  //      (Karna's sunken wheel). Broken wheels lie half-sunk flat OR tilted-upright
  //      sunk into the churned mud across the killing ground near the central scar.
  //      OWN RNG (unique salt) so the seeded layout is byte-for-byte unchanged;
  //      REUSES the mergeParts-built wheel geom; thin ground litter -> WALKABLE (no
  //      obstacle), distance-faded as clutter; spawn disc kept clear; NO new lights;
  //      per-instance tonal variety. MEDIUM adds 1 instanced draw call. --
  {
    const wheelRng = mulberry32((SEED ^ 0x3EE71E) >>> 0);
    const wheelN = pPick(0, 14, 26, 38);
    if (wheelN > 0) {
      const wheels = new THREE.InstancedMesh(buildWheelGeom(),
        makeFadeMaterial({ vertexColors: true, roughness: 0.88, metalness: 0.12 }, clutterFadeR), wheelN);
      wheels.frustumCulled = false; wheels.castShadow = false; wheels.receiveShadow = true; wheels.name = 'brokenWheels';
      decorations.add(wheels);
      let idx = 0, guard = 0;
      while (idx < wheelN && guard < wheelN * 8) {
        guard++;
        const a = wheelRng() * Math.PI * 2;
        const r = 28 + Math.sqrt(wheelRng()) * 142;          // 28..170: spawn disc clear, inside the camp ring
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (obstacleSampler(x, z) !== null) continue;        // never clip into existing solids
        const y = terrainHeight(x, z);
        const sc = 0.8 + wheelRng() * 0.9;
        if (wheelRng() < 0.6) {
          // Fallen flat + half-sunk (local axle -> world up).
          _Q.setFromEuler(new THREE.Euler(Math.PI / 2 + (wheelRng() - 0.5) * 0.5, wheelRng() * Math.PI * 2, (wheelRng() - 0.5) * 0.5));
          _P.set(x, y - 0.12 * sc, z);
        } else {
          // Upright but tilted + sunk (Karna's wheel motif); axle stays ~horizontal.
          _Q.setFromEuler(new THREE.Euler((wheelRng() - 0.5) * 0.9, wheelRng() * Math.PI * 2, (wheelRng() - 0.5) * 0.6));
          _P.set(x, y + 0.22 * sc, z);
        }
        _S.set(sc, sc, sc);
        _M.compose(_P, _Q, _S);
        wheels.setMatrixAt(idx, _M);
        const tone = 0.74 + wheelRng() * 0.42;               // weathered wood/iron tonal variety
        _COL.setRGB(tone, tone, tone); wheels.setColorAt(idx, _COL);
        idx++;
      }
      wheels.count = idx;
      wheels.instanceMatrix.needsUpdate = true;
      if (wheels.instanceColor) wheels.instanceColor.needsUpdate = true;
    }
  }

  // -- Ground-contact AO for the NEW solid props (multiplied onto the existing
  //    baked terrain AO so tents/chariots/ruins/etc. ground convincingly). --
  {
    const aoArr = terrainGeom.attributes.aTerrAO.array;
    const posAttr = terrainGeom.attributes.position;
    const AO_RADIUS = 3.5, AO_DARK = 0.5;
    for (let k = obsStart; k < obstacles.length; k++) {
      const o = obstacles[k];
      if (o.r < 1.0) continue; // skip thin poles
      const r2 = o.r + AO_RADIUS;
      for (let i = 0; i < posAttr.count; i++) {
        const dx = posAttr.getX(i) - o.x, dz = posAttr.getZ(i) - o.z;
        if (dx * dx + dz * dz > r2 * r2) continue;
        const edge = Math.sqrt(dx * dx + dz * dz) - o.r;
        if (edge < AO_RADIUS) {
          const t = 1.0 - Math.max(0, edge) / AO_RADIUS;
          aoArr[i] *= 1.0 - AO_DARK * Math.max(0, Math.min(1, t));
        }
      }
    }
    terrainGeom.attributes.aTerrAO.needsUpdate = true;
  }

  // ---- Wind-animated instanced grass (one draw call; follow-player grid). ----
  let grass = null;
  let grassRebuild = null;
  let configureGrass = null;
  let grassCellSize = 1.9;
  let grassGridHalf = 0;
  let grassDensityCur = 0;
  let grassAlloc = 0;
  let grassActive = false;
  let grassViewer = null;
  let grassLastCX = NaN;
  let grassLastCZ = NaN;
  {
    const grassMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime:        fxTime,
        uGrassRadius: { value: groundCover.grassRadius || 0 },
        uBaseColor:   { value: new THREE.Color(0x4a4420) },
        uTipColor:    { value: new THREE.Color(0x9c8c44) },
        uFogColor:    { value: new THREE.Color(FOG_COLOR) },
        uFogDensity:  { value: FOG_DENSITY_EFF },
        uCloudScale:  { value: cloudShadows.scale || 0.004 },
        uCloudSpeed:  { value: cloudShadows.speed || 1.0 },
        uCloudStrength: cloudStrengthRef,
        uWind:        windRef,
        uWindDir:     { value: new THREE.Vector2(WIND_DIR.x, WIND_DIR.z) },
      },
      vertexShader: /* glsl */`
        uniform float uTime;
        uniform float uGrassRadius;
        uniform float uWind;
        uniform vec2  uWindDir;
        varying vec2 vUv;
        varying float vFog;
        varying vec2 vWorldXZ;
        void main() {
          vUv = uv;
          vec4 worldBase = modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);
          float camDist = distance(worldBase.xyz, cameraPosition);
          float fade = 1.0 - smoothstep(uGrassRadius * 0.78, uGrassRadius, camDist);
          vec3 pos = position * fade;
          float hf = uv.y;
          float phase = worldBase.x * 0.35 + worldBase.z * 0.45;
          float sway = sin(uTime * 1.6 + phase) * 0.6 + sin(uTime * 3.4 + phase * 1.7) * 0.25;
          // Flutter scales with wind; lean is added in WORLD space below so all
          // tufts bend the same direction regardless of per-instance rotation.
          pos.x += 0.80 * sway * uWind * hf * hf * 0.22 * fade;
          pos.z += 0.55 * sway * uWind * hf * hf * 0.22 * fade;
          vec4 world = modelMatrix * instanceMatrix * vec4(pos, 1.0);
          float lean = (uWind - 1.0) * 0.5 * hf * hf * fade;
          world.x += uWindDir.x * lean;
          world.z += uWindDir.y * lean;
          vWorldXZ = world.xz;
          vec4 mv = viewMatrix * world;
          vFog = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        uniform vec3 uBaseColor;
        uniform vec3 uTipColor;
        uniform vec3 uFogColor;
        uniform float uFogDensity;
        uniform float uTime;
        uniform float uCloudScale;
        uniform float uCloudSpeed;
        uniform float uCloudStrength;
        varying vec2 vUv;
        varying float vFog;
        varying vec2 vWorldXZ;
        float gHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
        float gNoise(vec2 p) {
          vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(mix(gHash(i), gHash(i + vec2(1.0, 0.0)), u.x),
                     mix(gHash(i + vec2(0.0, 1.0)), gHash(i + vec2(1.0, 1.0)), u.x), u.y);
        }
        void main() {
          vec3 col = mix(uBaseColor, uTipColor, vUv.y);
          // Per-tuft brightness break-up (existing) + a hue shift so some clumps
          // read greener and others drier-gold -> a less uniform meadow.
          float tuft = gHash(floor(vWorldXZ * 0.7));
          col *= mix(0.8, 1.18, tuft);
          float green = step(0.62, gHash(floor(vWorldXZ * 0.33) + 7.0));
          col = mix(col, col * vec3(0.82, 1.08, 0.62), green * 0.5);
          // Root-to-tip shading: darker, cooler at the base (self-shadow), warm tip.
          col *= mix(0.62, 1.0, vUv.y);
          col += uTipColor * 0.10 * smoothstep(0.6, 1.0, vUv.y);
          if (uCloudStrength > 0.0) {
            float cl = gNoise(vWorldXZ * uCloudScale + vec2(uTime * uCloudSpeed * 0.010, uTime * uCloudSpeed * 0.013));
            col *= 1.0 - uCloudStrength * smoothstep(0.42, 0.78, cl);
          }
          float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * vFog * vFog);
          col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      side: THREE.DoubleSide,
    });

    const tuftGeom = makeTuftGeometry();
    const _gm = new THREE.Matrix4();
    const _gp = new THREE.Vector3();
    const _gq = new THREE.Quaternion();
    const _gs = new THREE.Vector3();
    const _gzero = new THREE.Matrix4().makeScale(0, 0, 0);
    grassRebuild = (cX, cZ) => {
      if (!grass) return;
      let idx = 0;
      for (let dz = -grassGridHalf; dz <= grassGridHalf; dz++) {
        for (let dx = -grassGridHalf; dx <= grassGridHalf; dx++) {
          const cxi = cX + dx;
          const czi = cZ + dz;
          const h1 = _h2i(cxi, czi, (SEED ^ 0x111) >>> 0);
          const h2 = _h2i(cxi, czi, (SEED ^ 0x222) >>> 0);
          const h3 = _h2i(cxi, czi, (SEED ^ 0x333) >>> 0);
          const wx = (cxi + 0.5) * grassCellSize + (h1 - 0.5) * grassCellSize * 0.9;
          const wz = (czi + 0.5) * grassCellSize + (h2 - 0.5) * grassCellSize * 0.9;
          let place = false;
          if (Math.abs(wx) < HALF && Math.abs(wz) < HALF) {
            const grassNoise = Math.sin(wx * 0.05 + 1.3) * Math.cos(wz * 0.045 - 0.8) +
              Math.sin(wx * 0.13) * Math.cos(wz * 0.11) * 0.5;
            let zone = 0.3 + Math.max(0, grassNoise) * 0.95;
            const centerDist = Math.hypot(wx, wz);
            if (centerDist < 70) zone *= 0.1 + (centerDist / 70) * 0.6;
            const prob = grassDensityCur * Math.min(1, zone);
            if (h3 < prob && obstacleSampler(wx, wz) === null) place = true;
          }
          if (place) {
            _gp.set(wx, terrainHeight(wx, wz), wz);
            _gq.setFromAxisAngle(Y_AXIS, h1 * Math.PI * 2);
            const sc = 0.7 + h2 * 0.7;
            _gs.set(sc, sc * (0.8 + h3 * 0.6), sc);
            _gm.compose(_gp, _gq, _gs);
            grass.setMatrixAt(idx, _gm);
          } else {
            grass.setMatrixAt(idx, _gzero);
          }
          idx++;
        }
      }
      grass.instanceMatrix.needsUpdate = true;
    };

    // (Re)create / resize / hide the grass patch for the CURRENT tier's
    // groundCover. The buffer is reused on a downshift (count just shrinks); a
    // denser upshift grows it once. Called at init and on each tier change.
    configureGrass = () => {
      const gc = qualityManager.params.groundCover || {};
      const radius = gc.grassRadius || 0;
      const density = gc.grassDensity || 0;
      if (radius <= 0 || density <= 0) {        // LOW / off -> shed all grass cost
        if (grass) grass.visible = false;
        grassActive = false;
        return;
      }
      const cell = gc.grassCell || 1.9;
      const gh = Math.ceil(radius / cell) + 1;
      const count = (gh * 2 + 1) * (gh * 2 + 1);
      if (!grass || count > grassAlloc) {       // create, or grow for a denser tier
        if (grass) { decorations.remove(grass); grass.dispose(); }
        grass = new THREE.InstancedMesh(tuftGeom, grassMat, count);
        grass.frustumCulled = false;
        grass.name = 'grassCover';
        grass.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        decorations.add(grass);
        grassAlloc = count;
      }
      grass.count = count;                      // draw only what this tier needs
      grass.visible = true;
      grassActive = true;
      grassCellSize = cell;
      grassGridHalf = gh;
      grassDensityCur = density;
      grassMat.uniforms.uGrassRadius.value = radius;
      grassLastCX = NaN; grassLastCZ = NaN;     // force a rebuild next frame
    };
    configureGrass();
  }

  // ============================================================
  // Live adaptive-quality response (Phase 6). The auto-tuner emits onChange; we
  // DEBOUNCE and re-apply only the WORLD load we own: grass density/radius,
  // clutter + set-dressing fade radius, cloud-shadow strength, and fog density.
  // Sun shadows + the post-FX composer are owned by renderer.js applyQuality(),
  // which reacts to the same event — we deliberately do NOT touch those here.
  // ============================================================
  let _worldDirty = false;
  let _worldDebounce = 0;
  let _lastWorldSig = '';
  function worldSig() {
    const p = qualityManager.params || {};
    const gc = p.groundCover || {}, cs = p.cloudShadows || {}, sd = p.setDressing || {};
    const wq = p.water || {};
    return [gc.grassRadius, gc.grassCell, gc.grassDensity, gc.clutterRadius,
      cs.enabled ? (cs.strength || 0) : 0, sd.fadeRadius, p.fogDensityMul,
      !!wq.reflections, !!wq.mist].join('|');
  }
  function applyWorldQuality() {
    const sig = worldSig();
    if (sig === _lastWorldSig) return;          // only pixel ratio changed -> skip
    _lastWorldSig = sig;
    const p = qualityManager.params || {};
    const gc = p.groundCover || {}, cs = p.cloudShadows || {}, sd = p.setDressing || {};
    if (typeof gc.clutterRadius === 'number') clutterFadeR.value = gc.clutterRadius;
    if (typeof sd.fadeRadius === 'number') structFadeR.value = sd.fadeRadius;
    cloudStrengthRef.value = cs.enabled ? (cs.strength || 0.2) : 0.0;
    const fm = (typeof p.fogDensityMul === 'number') ? p.fogDensityMul : 1.0;
    if (scene.fog) scene.fog.density = FOG_DENSITY * fm; // heavier fog on cheaper tiers
    // Phase 10: shed river reflections (strength) + mist (draw call) live on the
    // auto-downshift path; restore on upshift. Hidden mist submits no fragments.
    const wq = p.water || {};
    if (waterMat) waterMat.uniforms.uReflStrength.value = wq.reflections ? 0.9 : 0.5;
    if (waterMistMesh) waterMistMesh.visible = !!wq.mist;
    if (configureGrass) configureGrass();
  }
  _lastWorldSig = worldSig();                    // baseline (init already applied)
  qualityManager.onChange(() => { _worldDirty = true; _worldDebounce = 0.4; });

  // ============================================================
  // Phase 10 — Sacred river: a stylized water SURFACE only. It NEVER touches
  // terrainSampler/obstacleSampler (read-only routing) and is not collidable.
  // A winding ribbon laid just above the EXISTING terrain along low contours
  // (routed through the central scar), alpha/width-trimmed over high ground so
  // it reads as sitting in low ground. One draw call (+1 mist on HIGH/ULTRA).
  // ============================================================
  {
    const water = Q.water || { enabled: true, reflections: false, segments: 96, mist: false };
    if (water.enabled !== false) {
      const segs = Math.max(24, water.segments || 96);
      const RISE = 0.2;       // sit just above the terrain (no z-fighting)
      const BASE_HW = 7.0;    // half-width
      // Winding centerline across the field, crossing the central scar.
      const cl = [];
      for (let i = 0; i <= segs; i++) {
        const t = i / segs;
        const x = -340 + t * 680;
        const z = Math.sin(t * Math.PI * 2.2 + 0.4) * 70 + Math.sin(t * Math.PI * 5.3) * 22;
        const h = terrainSampler(x, z); // READ-ONLY (never modifies the sampler)
        const wet = Math.max(0, Math.min(1, (0.6 - h) / 2.6 + 0.4)); // more water in low ground
        cl.push({ x, z, h, wet });
      }
      const vcount = (segs + 1) * 2;
      const positions = new Float32Array(vcount * 3);
      const uvs = new Float32Array(vcount * 2);
      const wets = new Float32Array(vcount);
      const indices = [];
      let len = 0;
      for (let i = 0; i <= segs; i++) {
        const p = cl[i];
        const a = cl[Math.max(0, i - 1)], b = cl[Math.min(segs, i + 1)];
        let tx = b.x - a.x, tz = b.z - a.z;
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        const px = -tz, pz = tx; // perpendicular in XZ
        if (i > 0) len += Math.hypot(p.x - cl[i - 1].x, p.z - cl[i - 1].z);
        const hw = BASE_HW * (0.55 + 0.45 * p.wet);
        const y = p.h + RISE;
        const li = i * 2, ri = i * 2 + 1;
        positions[li * 3] = p.x + px * hw; positions[li * 3 + 1] = y; positions[li * 3 + 2] = p.z + pz * hw;
        positions[ri * 3] = p.x - px * hw; positions[ri * 3 + 1] = y; positions[ri * 3 + 2] = p.z - pz * hw;
        const u = len * 0.04;
        uvs[li * 2] = u; uvs[li * 2 + 1] = 0.0;
        uvs[ri * 2] = u; uvs[ri * 2 + 1] = 1.0;
        wets[li] = p.wet; wets[ri] = p.wet;
        if (i < segs) {
          const a0 = i * 2, a1 = i * 2 + 1, a2 = (i + 1) * 2, a3 = (i + 1) * 2 + 1;
          indices.push(a0, a1, a2, a1, a3, a2);
        }
      }
      const wgeo = new THREE.BufferGeometry();
      wgeo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      wgeo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      wgeo.setAttribute('aWet', new THREE.Float32BufferAttribute(wets, 1));
      wgeo.setIndex(indices);
      wgeo.computeVertexNormals();

      waterMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime: fxTime,
          uWind: windRef,
          uRippleTex: { value: waterRippleTex },
          uRippleAmt: { value: texHQ ? 0.8 : 0.5 },
          // Shared with the sky shader (these Colors are lerped in place by the
          // weather system) so the reflection drifts with the living sky.
          uSkyHorizon: { value: skyMat.uniforms.cMid.value },
          uSkyZenith:  { value: skyMat.uniforms.cTop.value },
          uSunDir:     { value: skyMat.uniforms.uSunDir.value },
          uSunColor:   { value: skyMat.uniforms.uSunColor.value },
          uWaterColor: { value: new THREE.Color(0x1c2c26) }, // desaturated dusty teal (sits with banks)
          uFoamColor:  { value: new THREE.Color(0xb8b09c) }, // warm dusty foam (was too bright/cool)
          uFogColor:   { value: new THREE.Color(FOG_COLOR) },
          uFogDensity: { value: FOG_DENSITY_EFF },
          uReflStrength: { value: water.reflections ? 0.9 : 0.5 },
        },
        vertexShader: WATER_VS,
        fragmentShader: WATER_FS,
        transparent: true,
        depthWrite: false,
      });
      if (water.reflections) waterMat.defines = { WATER_REFLECT: '' };
      const waterMesh = new THREE.Mesh(wgeo, waterMat);
      waterMesh.name = 'sacredRiver';
      waterMesh.renderOrder = 1;
      decorations.add(waterMesh);

      // Drifting mist ribbon — built always (cheap), but shown only when the tier
      // enables it, so the auto-tuner can toggle it live (hidden = no draw cost).
      const mgeo = wgeo.clone();
      const mp = mgeo.attributes.position;
      for (let i = 0; i < mp.count; i++) mp.setY(i, mp.getY(i) + 1.1);
      mp.needsUpdate = true;
      const mistMat = new THREE.ShaderMaterial({
        uniforms: { uTime: fxTime, uWind: windRef, uColor: { value: new THREE.Color(0xd8c39a) } },
        vertexShader: MIST_VS,
        fragmentShader: MIST_FS,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
      });
      waterMistMesh = new THREE.Mesh(mgeo, mistMat);
      waterMistMesh.name = 'riverMist';
      waterMistMesh.renderOrder = 2;
      waterMistMesh.visible = !!water.mist;
      decorations.add(waterMistMesh);

      // -- Riverbank dressing: reed clumps (wind-free, solid) + wet stones lining
      //    the banks. Instanced (1 draw each), distance-faded via clutterFadeR,
      //    tier-scaled counts (LOW gets a token few). Placed just at/outside the
      //    wet edge along the centerline; spawn disc kept clear. --
      const wRng = mulberry32((SEED ^ 0x3A1B7) >>> 0);
      const bankPos = (extra) => {
        const fi = Math.min(segs, Math.floor(wRng() * segs));
        const p = cl[fi];
        if (p.wet < 0.5) return null;
        const a = cl[Math.max(0, fi - 1)], b = cl[Math.min(segs, fi + 1)];
        let tx = b.x - a.x, tz = b.z - a.z;
        const tl = Math.hypot(tx, tz) || 1; tx /= tl; tz /= tl;
        const px = -tz, pz = tx;
        const hw = BASE_HW * (0.55 + 0.45 * p.wet);
        const side = wRng() < 0.5 ? -1 : 1;
        const off = hw * (0.92 + wRng() * 0.5) + extra;
        return [p.x + px * off * side + (wRng() - 0.5) * 1.2, p.z + pz * off * side + (wRng() - 0.5) * 1.2];
      };

      const reedN = (Q.tier === 'low') ? 0 : (Q.tier === 'medium') ? 46 : (Q.tier === 'ultra') ? 130 : 90;
      if (reedN > 0) {
        const reeds = new THREE.InstancedMesh(buildReedGeom(),
          makeFadeMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0, side: THREE.DoubleSide }, clutterFadeR), reedN);
        reeds.frustumCulled = false; reeds.name = 'riverReeds';
        decorations.add(reeds);
        let idx = 0, tries = 0;
        while (idx < reedN && tries < reedN * 6) {
          tries++;
          const bp = bankPos(0.2);
          if (!bp) continue;
          const [x, z] = bp;
          if (x * x + z * z < 18 * 18) continue; // keep spawn clear
          const y = terrainHeight(x, z);
          _P.set(x, y, z);
          _Q.setFromAxisAngle(Y_AXIS, wRng() * Math.PI * 2);
          const sc = 0.8 + wRng() * 0.8;
          _S.set(sc, sc * (0.8 + wRng() * 0.7), sc);
          _M.compose(_P, _Q, _S);
          reeds.setMatrixAt(idx++, _M);
        }
        reeds.count = idx;
        reeds.instanceMatrix.needsUpdate = true;
      }

      const stoneN = (Q.tier === 'low') ? 8 : (Q.tier === 'medium') ? 20 : (Q.tier === 'ultra') ? 56 : 38;
      if (stoneN > 0) {
        const stones = new THREE.InstancedMesh(new THREE.DodecahedronGeometry(0.4, 0),
          makeFadeMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.05 }, clutterFadeR), stoneN);
        stones.frustumCulled = false; stones.name = 'riverStones';
        decorations.add(stones);
        let idx = 0, tries = 0;
        while (idx < stoneN && tries < stoneN * 6) {
          tries++;
          const bp = bankPos(-0.2);
          if (!bp) continue;
          const [x, z] = bp;
          const y = terrainHeight(x, z);
          _P.set(x, y + 0.02, z);
          _Q.setFromEuler(new THREE.Euler(wRng() * Math.PI, wRng() * Math.PI, wRng() * Math.PI));
          const sc = 0.5 + wRng() * 1.2;
          _S.set(sc, sc * (0.5 + wRng() * 0.4), sc);
          _M.compose(_P, _Q, _S);
          stones.setMatrixAt(idx, _M);
          const tone = 0.5 + wRng() * 0.4; // wet stones read darker than dry clutter
          _COL.setRGB(0.30 * tone, 0.29 * tone, 0.27 * tone);
          stones.setColorAt(idx, _COL);
          idx++;
        }
        stones.count = idx;
        stones.instanceMatrix.needsUpdate = true;
        if (stones.instanceColor) stones.instanceColor.needsUpdate = true;
      }
    }
  }

  // ============================================================
  // Phase 8 — dynamic weather & living sky (runtime-only; uses Math.random so
  // it never perturbs the seeded layout RNG). All cheap: it animates existing
  // fog / light / sky-shader / dust uniforms — no new draw calls.
  // ============================================================
  const ambientBase = ambient.intensity;
  const hemiBase    = hemi.intensity;
  const SUN_BASE    = sun.intensity;

  // Rolling dust-storm cycle + distant-lightning state.
  const storm = { phase: 'clear', timer: 25 + Math.random() * 40, intensity: 0 };
  const flash = { phase: 'idle', t: 0, dur: 0.1, boost: 0, double: false, cd: 8 + Math.random() * 10 };

  // Precomputed palettes (lerped in place each frame -> allocation-free).
  const _sunColA = new THREE.Color(0xffe1b0); // golden key (sun base colour)
  const _sunColB = new THREE.Color(0xffc486); // deeper amber
  const _sunStorm = new THREE.Color(0xd49a55); // dusty / overcast sun
  const _sunDiscA = new THREE.Color(0xffd28a); // sky sun-disc base
  const _sunDiscB = new THREE.Color(0xffbf70);
  const _sunDiscStorm = new THREE.Color(0xc98f4a);
  const _cMidA = new THREE.Color(0xd4791f);
  const _cMidB = new THREE.Color(0xc56a22);
  const _cHorA = new THREE.Color(0x9a3416);
  const _cHorB = new THREE.Color(0x8e3a20);
  const _skyOchre = new THREE.Color(0xbf8038);  // sky mid during storm
  const _skyOchreH = new THREE.Color(0xa86a34); // sky horizon during storm
  const _fogBase = new THREE.Color(FOG_COLOR);
  const _fogOchre = new THREE.Color(0xc28b48);  // storm fog (dustier ochre)

  function updateWeather(dt, elapsed) {
    const wInt = (qualityManager.params.weather && typeof qualityManager.params.weather.intensity === 'number')
      ? qualityManager.params.weather.intensity : 1.0;

    // ---- Rolling dust-storm cycle: clear -> in -> peak -> out ----
    if (storm.phase === 'in') {
      storm.intensity = Math.min(1, storm.intensity + dt / 6.0);
      storm.timer -= dt;
      if (storm.timer <= 0) { storm.phase = 'peak'; storm.timer = 14 + Math.random() * 18; }
    } else if (storm.phase === 'peak') {
      storm.intensity = Math.min(1, storm.intensity + dt / 6.0);
      storm.timer -= dt;
      if (storm.timer <= 0) storm.phase = 'out';
    } else if (storm.phase === 'out') {
      storm.intensity = Math.max(0, storm.intensity - dt / 10.0);
      if (storm.intensity <= 0.001) { storm.phase = 'clear'; storm.timer = 55 + Math.random() * 70; }
    } else { // clear
      storm.timer -= dt;
      if (storm.timer <= 0) { storm.phase = 'in'; storm.timer = 6 + Math.random() * 4; }
    }
    const S = storm.intensity * wInt; // effective storm 0..~1

    // ---- Wind (shared; also pushes dust in the dust loop) ----
    windRef.value = 1.0 + S * 1.8;

    // ---- Fog: density ramp + ochre colour shift (mask the shorter sightline) ----
    const fogMul = (typeof qualityManager.params.fogDensityMul === 'number') ? qualityManager.params.fogDensityMul : 1.0;
    if (scene.fog) {
      scene.fog.density = FOG_DENSITY * fogMul * (1.0 + S * 0.9);
      scene.fog.color.copy(_fogBase).lerp(_fogOchre, S * 0.7);
      flagMat.uniforms.uFogDensity.value = scene.fog.density;
      flagMat.uniforms.uFogColor.value.copy(scene.fog.color);
      if (waterMat) {
        waterMat.uniforms.uFogDensity.value = scene.fog.density;
        waterMat.uniforms.uFogColor.value.copy(scene.fog.color);
      }
    }

    // ---- Living sky: gentle golden<->amber breath (fixed dramatic dusk; the
    //      sun DIRECTION never moves, so shadows + flare stay consistent) ----
    const breath = 0.5 + 0.5 * Math.sin(elapsed * 0.045); // ~140s period
    skyMat.uniforms.cMid.value.copy(_cMidA).lerp(_cMidB, breath).lerp(_skyOchre, S * 0.55);
    skyMat.uniforms.cHorizon.value.copy(_cHorA).lerp(_cHorB, breath).lerp(_skyOchreH, S * 0.6);
    skyMat.uniforms.uSunColor.value.copy(_sunDiscA).lerp(_sunDiscB, breath).lerp(_sunDiscStorm, S * 0.6);
    sun.color.copy(_sunColA).lerp(_sunColB, breath).lerp(_sunStorm, S * 0.6);
    sun.intensity = (SUN_BASE - breath * 0.5) * (1.0 - S * 0.35);

    // ---- Distant lightning: double-flash, more frequent during storms ----
    if (flash.phase === 'strike1' || flash.phase === 'strike2') {
      flash.t -= dt;
      const b = flash.boost * Math.max(0, flash.t / flash.dur);
      ambient.intensity = ambientBase + b;
      hemi.intensity = hemiBase + b * 0.6;
      skyFlashRef.value = b * 0.5;
      if (flash.t <= 0) {
        if (flash.phase === 'strike1' && flash.double) { flash.phase = 'gap'; flash.t = 0.05 + Math.random() * 0.06; }
        else flash.phase = 'idle';
      }
    } else if (flash.phase === 'gap') {
      ambient.intensity = ambientBase; hemi.intensity = hemiBase; skyFlashRef.value = 0;
      flash.t -= dt;
      if (flash.t <= 0) {
        flash.phase = 'strike2';
        flash.dur = 0.08 + Math.random() * 0.06; flash.t = flash.dur;
        flash.boost = (0.35 + Math.random() * 0.4) * (0.7 + S * 0.8);
      }
    } else { // idle
      ambient.intensity = ambientBase; hemi.intensity = hemiBase; skyFlashRef.value = 0;
      flash.cd -= dt;
      if (flash.cd <= 0) {
        flash.phase = 'strike1';
        flash.dur = 0.09 + Math.random() * 0.07; flash.t = flash.dur;
        flash.boost = (0.45 + Math.random() * 0.5) * (0.7 + S * 0.8);
        flash.double = Math.random() < 0.7;
        flash.cd = (9 + Math.random() * 14) * (1.0 - Math.min(0.6, S * 0.6));
      }
    }

    // ---- Dust haze intensity (drift speed/sweep handled in the dust loop) ----
    if (dust && dust.material) dust.material.opacity = 0.45 + S * 0.4;
  }

  // ============================================================
  // Per-frame update
  // ============================================================
  function update(dt, elapsed) {
    // 0) Shared time uniform (grass wind + cloud-shadow drift).
    fxTime.value = elapsed;

    // 0a) Dynamic weather & living sky (storms / wind / fog / lightning / sun
    //     drift). Sets windRef used by the dust loop below.
    updateWeather(dt, elapsed);

    // 0b) Live tier-response, DEBOUNCED so a burst of quality changes doesn't
    //     thrash. The onChange callback only flags; the work runs here once the
    //     debounce settles (and is skipped entirely if params are unchanged).
    if (_worldDirty) {
      _worldDebounce -= dt;
      if (_worldDebounce <= 0) { _worldDirty = false; applyWorldQuality(); }
    }

    // 1) Drive shader uniforms.
    for (let i = 0; i < animatedMaterials.length; i++) {
      const m = animatedMaterials[i];
      if (m.uniforms && m.uniforms.uTime) m.uniforms.uTime.value = elapsed;
    }

    // 1b) Grass follows the player in discrete grid steps (world-anchored, so
    //     tufts never swim). Rebuild only when the player crosses a cell.
    //     The camera is located lazily from the scene (no main.js wiring).
    if (grassActive && grass && grassRebuild) {
      if (!grassViewer) grassViewer = scene.getObjectByProperty('isCamera', true);
      if (grassViewer) {
        const cx = Math.floor(grassViewer.position.x / grassCellSize);
        const cz = Math.floor(grassViewer.position.z / grassCellSize);
        if (cx !== grassLastCX || cz !== grassLastCZ) {
          grassLastCX = cx;
          grassLastCZ = cz;
          grassRebuild(cx, cz);
        }
      }
    }

    // 2) Drift + wrap dust. During storms the wind speeds the drift up and
    //    sweeps it along WIND_DIR (windRef > 1 only during a storm).
    const posArr = dust.geometry.attributes.position.array;
    const N = posArr.length / 3;
    const wMul = windRef.value;
    const pushX = WIND_DIR.x * (wMul - 1.0) * DUST_PUSH;
    const pushZ = WIND_DIR.z * (wMul - 1.0) * DUST_PUSH;
    for (let i = 0; i < N; i++) {
      const ix = i * 3;
      posArr[ix]     += (dustVel[ix]     * wMul + pushX) * dt;
      posArr[ix + 1] += dustVel[ix + 1] * dt;
      posArr[ix + 2] += (dustVel[ix + 2] * wMul + pushZ) * dt;
      const px = posArr[ix], py = posArr[ix + 1], pz = posArr[ix + 2];
      if (px * px + pz * pz > 40000 || py < 0.5 || py > 38) {
        const r = Math.sqrt(Math.random()) * 200;
        const theta = Math.random() * Math.PI * 2;
        posArr[ix]     = Math.cos(theta) * r;
        posArr[ix + 1] = 2 + Math.random() * 32;
        posArr[ix + 2] = Math.sin(theta) * r;
      }
    }
    dust.geometry.attributes.position.needsUpdate = true;
    // (Distant lightning + storm/sky drift are handled in updateWeather above.)
  }

  // ============================================================
  // Phase 15 — apply the shared procedural material textures to the instanced
  // props BY NAME (one traversal, zero per-frame cost). MEDIUM gets NORMAL maps
  // only (relief detail, no colour shift); HQ also gets the detail albedo. Tiny
  // clutter (rocks/bones/arrows/grass/decals) is intentionally left untextured.
  // ============================================================
  const PROP_TEX = {
    campTents: 'cloth', royalPavilions: 'cloth', // command pavilion is now part of campTents
    rathaFrames: 'wood', rathaWheels: 'wood', warStandards: 'wood', siegeEngines: 'wood',
    weaponRacks: 'wood', barricades: 'wood', warDrumsExtra: 'wood', // focal war-drum is now part of warDrumsExtra
    chariotWreck: 'wood', heroChariot: 'wood', bannerRowPoles: 'wood', tornBannerPoles: 'wood',
    watchtowers: 'wood',
    // Phase 16 polish solids.
    supplyDumps: 'wood', firewoodStacks: 'wood', bullockCarts: 'wood',
    ruinPillars: 'stone', ruinSteps: 'stone', ruinArches: 'stone', toranaGateways: 'stone', boulders: 'stone',
    deepaStambha: 'stone', roadsideShrines: 'stone', fireAltars: 'stone',
    braziers: 'metal', aftermathHelmets: 'metal',
    // Round 2 deep-detail solids.
    funeralPyres: 'wood', memorialCairns: 'stone', cookStations: 'metal',
  };
  decorations.traverse((o) => {
    if (!o || (!o.isMesh && !o.isInstancedMesh)) return;
    const fam = PROP_TEX[o.name];
    if (!fam) return;
    const m = o.material;
    if (!m || !m.isMeshStandardMaterial) return;
    const ft = famTex[fam];
    if (!ft) return;
    m.normalMap = ft.normal;
    m.normalScale = new THREE.Vector2(ft.ns, ft.ns);
    if (propAlbedo && ft.map) m.map = ft.map; // HQ: detail albedo multiplies the baked vertex colour
    m.needsUpdate = true;
  });

  // ============================================================
  // Public samplers
  // ============================================================
  function terrainSampler(x, z) {
    const cx = x < -HALF ? -HALF : (x > HALF ? HALF : x);
    const cz = z < -HALF ? -HALF : (z > HALF ? HALF : z);
    return terrainHeight(cx, cz);
  }

  function obstacleSampler(x, z) {
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      const dx = x - o.x;
      const dz = z - o.z;
      if (dx * dx + dz * dz < o.r * o.r) {
        return o.top;
      }
    }
    return null;
  }

  return {
    terrainSampler,
    obstacleSampler,
    sun,
    ambient,
    sky,
    decorations,
    update,
  };
}

export { createBattlefield };
export default createBattlefield;
