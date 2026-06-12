/**
 * textures.js — Fully-PROCEDURAL PBR material library for the SVNIT campus map (VR).
 *
 * VR PORT NOTE: the flat game loaded CC0 jpg/png sets from public/textures/{svnit,
 * mumbai}/. The VR build renders DIRECTLY (no EffectComposer) and ships WITHOUT
 * those texture folders, so this module is now 100% PROCEDURAL — every material's
 * albedo / normal / roughness (+ optional packed-AO / detail / parallax) is
 * generated into DataTextures at load, exactly like the VR Kurukshetra world
 * (battlefield.js). No THREE.TextureLoader, no disk/asset dependency.
 *
 *  - SvnitMaterials.*  : shared singleton MeshStandardMaterials (map/normal/rough)
 *    with per-surface metre tiling. Drop-in for the old jpg API (same keys + opts:
 *    color/roughness/metalness/repeatX/repeatY/normalScale/envMapIntensity), so
 *    terrainGreen / hostelsSports / campusLandmarks keep working unchanged. No
 *    aoMap here (mirrors the old jpg materials → no second-UV requirement on the
 *    merged road/ground ribbons), and cheaper for stereo.
 *  - SvnitProcedural.* : higher-detail variant (adds a packed AO/roughness map and
 *    a shared detail-normal + parallax layer), used by academic.js hero buildings.
 *
 * Both are lazy + cached, tier-gated (resolution + anisotropy follow quality.js),
 * and seamless (periodic noise) so repeats never seam.
 */
import * as THREE from 'three';
import { qualityManager } from '../../engine/quality.js';
import { markShared } from '../../engine/sceneOwnership.js';

// Honour the tier's anisotropy budget (MEDIUM=4, HIGH=8, ULTRA=16) so distant
// road/ground/facade grain stays crisp at grazing angles on capable devices.
function aniso() { try { return Math.min(16, qualityManager?.params?.anisotropy || 4); } catch (e) { return 4; } }

/**
 * Set per-metre tiling on a shared PBR material's three maps. UVs are expected in
 * WORLD metres (the ground/road ribbons and the SAC court bake world UVs), so a
 * 6 m tile reads true-to-life regardless of mesh size. Mipmaps stay on so distant
 * tiles don't shimmer on the A54.
 */
export function setWorldTiling(mat, metresPerTile) {
  if (!mat || !(metresPerTile > 0)) return mat;
  const r = 1 / metresPerTile;
  for (const k of ['map', 'normalMap', 'roughnessMap']) {
    const tex = mat[k];
    if (tex && tex.repeat) {
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
      tex.repeat.set(r, r);
      tex.generateMipmaps = true;
      tex.needsUpdate = true;
    }
  }
  return mat;
}

// SvnitMaterials (the jpg-era API) is redefined PROCEDURALLY at the bottom of this
// file, after the procedural field generators it now depends on.

// =============================================================================
// PROCEDURAL PBR SYSTEM (now the ONLY source — see SvnitProcedural + SvnitMaterials)
// -----------------------------------------------------------------------------
// A fully procedural (no external assets) high-detail material system that
// produces albedo + NORMAL + ROUGHNESS + AO DataTextures at a per-tier
// resolution, plus a shared DETAIL-normal layer (MEDIUM+) and a multi-scale
// "parallax-style" depth cue (HIGH/ULTRA) injected via onBeforeCompile. This is
// the VR Kurukshetra approach (battlefield.js): no disk textures at all.
//
// Design goals (MEDIUM = Quest 3 default tier @ locked 72 Hz stereo):
//  - Generators are LAZY + CACHED: a material's maps are only built when first
//    requested, so unused surfaces cost nothing. academic.js uses facade /
//    concrete / marble / brick / stone via SvnitProcedural; terrainGreen /
//    hostelsSports / campusLandmarks use the leaner SvnitMaterials variant.
//  - Tier resolution (primary/secondary): LOW 512/256, MEDIUM 1024/512, HIGH
//    2048/1024, ULTRA 2048 (+ a 256/512 detail layer). SvnitProcedural packs 3
//    textures/material: albedo + normal + ONE packed AO(R)/roughness(G) map
//    (three reads aoMap.r and roughnessMap.g, one shared texture instead of two
//    grey ones). SvnitMaterials skips the AO map entirely (see its note below).
//  - Anisotropy follows the tier (aniso()), mipmaps on, NoColorSpace for the
//    data maps and SRGB for albedo.
// =============================================================================

function _tier() { try { return (qualityManager && qualityManager.params && qualityManager.params.tier) || 'medium'; } catch (e) { return 'medium'; } }
// MEDIUM is pushed to 1024 (the visible-quality jump lives here now); the ~20fps
// A54 floor + freed RAM make this affordable. Generation is one-time at load.
function _baseRes(t) { return t === 'ultra' ? 2048 : t === 'high' ? 2048 : t === 'low' ? 512 : 1024; }
function _detailRes(t) { return t === 'low' ? 256 : 512; }
// Per-material MEDIUM resolution tiering to bound the WHOLE-MAP texture budget:
// only the most-seen surfaces (facade, grass, paving, asphalt -> cls 'primary')
// stay full-res on MEDIUM; secondary surfaces (brick/stone/marble/concrete/
// plaster/dirt/bark) drop a step. This also trims HIGH memory for secondaries.
function _resFor(t, cls) {
  const primary = cls === 'primary';
  if (t === 'ultra') return 2048;
  if (t === 'high') return primary ? 2048 : 1024;
  if (t === 'low') return primary ? 512 : 256;
  return primary ? 1024 : 512; // MEDIUM
}

let _procBytes = 0;
function _account(N, nMaps) { _procBytes += Math.round(N * N * 4 * (4 / 3) * nMaps); }
/** Estimated GPU memory (MB) of the procedural textures created so far. */
export function estimateProceduralTextureMB() { return +(_procBytes / 1048576).toFixed(1); }

// ---- scalar / noise utilities (periodic so tiles wrap seamlessly) ----
const _fract = (x) => x - Math.floor(x);
const _clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const _smooth = (a, b, x) => { const t = _clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
function _hash2(ix, iy, seed) {
  let h = Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(seed | 0, 362437);
  h = Math.imul(h ^ (h >>> 13), 1274126177); h ^= h >>> 16;
  return (h >>> 0) / 4294967295;
}
function _vnoise(x, y, P, seed) {
  const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const w = (n) => ((n % P) + P) % P;
  const x0 = w(xi), x1 = w(xi + 1), y0 = w(yi), y1 = w(yi + 1);
  const a = _hash2(x0, y0, seed), b = _hash2(x1, y0, seed), c = _hash2(x0, y1, seed), d = _hash2(x1, y1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}
function _fbm(x, y, P, seed, oct) {
  let s = 0, a = 0.5, f = 1, n = 0;
  for (let i = 0; i < oct; i++) { s += a * _vnoise(x * f, y * f, P * f, seed + i * 31); n += a; a *= 0.5; f *= 2; }
  return s / n;
}

// ---- height-field -> tangent-space normal (Sobel, wrapped) ----
function _heightToNormal(h, N, strength) {
  const out = new Uint8Array(N * N * 4);
  const at = (x, y) => h[(((y % N) + N) % N) * N + (((x % N) + N) % N)];
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const nx = (at(x - 1, y) - at(x + 1, y)) * strength;
    const ny = (at(x, y - 1) - at(x, y + 1)) * strength;
    const inv = 1 / Math.sqrt(nx * nx + ny * ny + 1);
    const i = (y * N + x) * 4;
    out[i] = _clamp((nx * inv * 0.5 + 0.5) * 255, 0, 255);
    out[i + 1] = _clamp((ny * inv * 0.5 + 0.5) * 255, 0, 255);
    out[i + 2] = _clamp((inv * 0.5 + 0.5) * 255, 0, 255);
    out[i + 3] = 255;
  }
  return out;
}
// ---- separable wrapped box blur (for cheap AO from the height field) ----
function _boxBlur(h, N, r) {
  const t = new Float32Array(N * N), o = new Float32Array(N * N), d = 2 * r + 1;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { let a = 0; for (let k = -r; k <= r; k++) a += h[y * N + ((((x + k) % N) + N) % N)]; t[y * N + x] = a / d; }
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) { let a = 0; for (let k = -r; k <= r; k++) a += t[(((((y + k) % N) + N) % N) * N) + x]; o[y * N + x] = a / d; }
  return o;
}

// ---- run a per-pixel field fn -> {albedo, normal, roughness, ao} byte maps ----
function _genField(N, fn, opt) {
  opt = opt || {};
  const alb = new Uint8Array(N * N * 4), rgh = new Uint8Array(N * N * 4), h = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const s = fn(x / N, y / N, x, y, N);
    const i = y * N + x, j = i * 4;
    h[i] = s.h;
    alb[j] = _clamp(s.r, 0, 255); alb[j + 1] = _clamp(s.g, 0, 255); alb[j + 2] = _clamp(s.b, 0, 255); alb[j + 3] = 255;
    const rr = _clamp(s.rough * 255, 0, 255); rgh[j] = rr; rgh[j + 1] = rr; rgh[j + 2] = rr; rgh[j + 3] = 255;
  }
  const nrm = _heightToNormal(h, N, opt.normalStrength || 2.0);
  const blur = _boxBlur(h, N, opt.aoRadius || 3);
  const ao = new Uint8Array(N * N * 4);
  const k = opt.aoStrength || 6;
  for (let i = 0; i < N * N; i++) { let a = _clamp(1 - Math.max(0, blur[i] - h[i]) * k, 0, 1); const v = (a * 255) | 0; ao[i * 4] = v; ao[i * 4 + 1] = v; ao[i * 4 + 2] = v; ao[i * 4 + 3] = 255; }
  return { alb, nrm, rgh, ao };
}

function _dtex(data, N, srgb) {
  const t = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter;
  t.generateMipmaps = true; t.anisotropy = aniso(); t.needsUpdate = true;
  return t;
}

// Pack AO (R) + ROUGHNESS (G) into ONE RGBA DataTexture, shared by the material's
// aoMap AND roughnessMap. three samples aoMap.r and roughnessMap.g, so this is a
// pixel-identical replacement for two separate grey textures while uploading one
// fewer texture per material (~25% less procedural texture RAM, no visual change).
function _ormTex(ao, rgh, N) {
  const orm = new Uint8Array(N * N * 4);
  for (let i = 0; i < N * N; i++) {
    const j = i * 4;
    orm[j] = ao[j];        // R -> ambient occlusion  (read as aoMap.r)
    orm[j + 1] = rgh[j];   // G -> roughness          (read as roughnessMap.g)
    orm[j + 2] = 0;        // B unused
    orm[j + 3] = 255;
  }
  const t = _dtex(orm, N, false);
  t.channel = 0;           // both ao + roughness sample uv0
  return t;
}

// ---- shared fine-grain DETAIL normal (one texture reused by all materials) ----
let _detail = null;
function _detailTex() {
  if (_detail) return _detail;
  const N = _detailRes(_tier());
  const h = new Float32Array(N * N);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) h[y * N + x] = _fbm(x / N * 24, y / N * 24, 24, 7, 4) * 0.6 + _fbm(x / N * 64, y / N * 64, 64, 9, 2) * 0.4;
  const nrm = _heightToNormal(h, N, 1.7);
  for (let i = 0; i < N * N; i++) nrm[i * 4 + 3] = _clamp(h[i] * 255, 0, 255); // pack height in ALPHA for the parallax depth cue
  _detail = _dtex(nrm, N, false);
  _account(N, 1);
  return _detail;
}

// Inject a detail-normal blend (MEDIUM+) and a 2-octave "parallax-style" depth
// cue (HIGH/ULTRA) right after three's normal map step. Contained + cached.
function _enhance(mat, scale, uniqueKey) {
  const t = _tier();
  if (t === 'low') return mat;
  const dt = _detailTex();
  const amt = t === 'ultra' ? 0.85 : t === 'high' ? 0.75 : 0.6;          // stronger detail on MEDIUM now
  const px = t === 'ultra' ? 0.020 : t === 'high' ? 0.018 : 0.014;       // parallax depth (uv units) — enabled on MEDIUM
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uDetailMap = { value: dt };
    sh.uniforms.uDetailScale = { value: scale };
    sh.uniforms.uDetailAmt = { value: amt };
    sh.uniforms.uParallax = { value: px };
    sh.fragmentShader = 'uniform sampler2D uDetailMap;\nuniform float uDetailScale;\nuniform float uDetailAmt;\nuniform float uParallax;\n' +
      sh.fragmentShader.replace(
        '#include <normal_fragment_maps>',
        '#include <normal_fragment_maps>\n{\n' +
        '  vec2 duv = vNormalMapUv * uDetailScale;\n' +
        '  vec3 vdir = normalize( vViewPosition );\n' +
        '  float dh = texture2D( uDetailMap, duv ).a - 0.5;\n' +
        '  duv += vdir.xy * dh * uParallax;\n' +                          // height/parallax UV offset (camera-facing approx)
        '  vec3 dN = texture2D( uDetailMap, duv ).xyz * 2.0 - 1.0;\n' +
        '  vec3 dN2 = texture2D( uDetailMap, duv * 0.37 + 0.27 ).xyz * 2.0 - 1.0;\n' +
        '  dN = normalize( dN + dN2 * 0.6 );\n' +
        '  normal = normalize( normal + vec3( dN.xy, 0.0 ) * uDetailAmt );\n}\n'
      );
  };
  // UNIQUE per material + tier so each compiles its own program (correct uniforms).
  mat.customProgramCacheKey = () => 'svnitProcP_' + uniqueKey + '_' + t;
  mat.needsUpdate = true;
  return mat;
}

// ---- lazy + cached material factory ----
const _procMat = new Map();
function _make(key, fieldFn, fieldOpt, matOpt) {
  if (_procMat.has(key)) return _procMat.get(key);
  const o = matOpt || {};
  const N = _resFor(_tier(), o.cls || 'secondary');  // per-material resolution tiering
  const maps = _genField(N, fieldFn, fieldOpt);
  // AO + roughness packed into one shared texture (was two grey textures).
  const ormTex = _ormTex(maps.ao, maps.rgh, N);
  const mat = new THREE.MeshStandardMaterial({
    color: o.color != null ? o.color : 0xffffff,
    map: _dtex(maps.alb, N, true),
    normalMap: _dtex(maps.nrm, N, false),
    roughnessMap: ormTex,                          // reads .g (roughness)
    aoMap: ormTex,                                 // reads .r (occlusion), reuses uv0
    roughness: o.roughness != null ? o.roughness : 1.0,
    metalness: o.metalness || 0.0,
    normalScale: new THREE.Vector2(o.normalScale || 1, o.normalScale || 1),
    envMapIntensity: o.envMapIntensity != null ? o.envMapIntensity : 1.0,
    vertexColors: !!o.vertexColors,
  });
  mat.aoMapIntensity = o.aoIntensity != null ? o.aoIntensity : 1.0;
  _account(N, 3);                                  // alb + nrm + packed AO/rough (was 4)
  if (o.detail !== false) _enhance(mat, o.detailScale || 8, key);
  // Module-cached + reused across every map (re)build (and its DataTextures are
  // shared into per-build materials, e.g. academic.js). Flag so disposeDeep on a
  // map swap never frees them (see engine/sceneOwnership).
  markShared(mat); markShared(mat.map); markShared(mat.normalMap); markShared(mat.roughnessMap);
  _procMat.set(key, mat);
  return mat;
}

// ---- per-material procedural fields (h in 0..1; r,g,b in 0..255; rough 0..1) ----
function _fFacade(u, v) {
  const m = _fbm(u * 5, v * 5, 5, 11, 4), g = _fbm(u * 48, v * 48, 48, 17, 3);
  let h = 0.46 + (m - 0.5) * 0.12 + (g - 0.5) * 0.05, rough = 0.8 + (g - 0.5) * 0.12, lum = 0.9 + (m - 0.5) * 0.1 + (g - 0.5) * 0.05;
  const band = _smooth(0.86, 0.9, v) * (1 - _smooth(0.985, 1.0, v));            // top floor string-course ledge
  h += band * 0.3; rough -= band * 0.14; lum += band * 0.05;
  const cols = 4, cx = _fract(u * cols);
  const panel = _smooth(0.14, 0.18, cx) * (1 - _smooth(0.82, 0.86, cx)) * _smooth(0.12, 0.17, v) * (1 - _smooth(0.74, 0.79, v)); // recessed bay panel
  h -= panel * 0.1; rough += panel * 0.04;
  const pier = 1 - _smooth(0.05, 0.09, Math.min(cx, 1 - cx));                    // proud pier at the column edge
  h += pier * 0.06;
  const streak = _fbm(u * 26, v * 5, 26, 23, 2);                                 // weather streaks below the ledge
  const grime = (1 - band) * _smooth(0.55, 0.85, streak) * _smooth(0.95, 0.4, v) * 0.24;
  const baseStain = _smooth(0.16, 0.0, v) * (0.5 + 0.5 * _fbm(u * 8, v * 8, 8, 27, 2)) * 0.16; // ground-up grime
  lum -= grime + baseStain; rough += grime * 0.12 + baseStain * 0.08;
  const c = _clamp(lum, 0, 1.2);
  return { h: _clamp(h, 0, 1), r: 236 * c, g: 233 * c, b: 223 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fPlaster(u, v) {
  const m = _fbm(u * 6, v * 6, 6, 31, 4), g = _fbm(u * 40, v * 40, 40, 33, 3);
  let h = 0.5 + (m - 0.5) * 0.1 + (g - 0.5) * 0.05, rough = 0.9 + (g - 0.5) * 0.08, lum = 0.92 + (m - 0.5) * 0.1;
  const crack = 1 - _smooth(0.0, 0.03, Math.abs(_fbm(u * 10, v * 10, 10, 37, 3) - 0.5));
  h -= crack * 0.05; lum -= crack * 0.12; rough += crack * 0.08;
  const damp = _smooth(0.22, 0.0, v) * _fbm(u * 4, v * 4, 4, 41, 3);
  lum -= damp * 0.12; rough += damp * 0.06;
  const c = _clamp(lum, 0, 1.1);
  return { h: _clamp(h, 0, 1), r: 232 * c, g: 228 * c, b: 216 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fConcrete(u, v) {
  const g = _fbm(u * 36, v * 36, 36, 51, 3), m = _fbm(u * 7, v * 7, 7, 53, 4);
  let h = 0.5 + (m - 0.5) * 0.08 + (g - 0.5) * 0.05, rough = 0.88 + (g - 0.5) * 0.1, lum = 0.72 + (m - 0.5) * 0.12 + (g - 0.5) * 0.05;
  const boards = 6, by = _fract(v * boards);
  const line = 1 - _smooth(0.04, 0.08, Math.min(by, 1 - by));
  h -= line * 0.05; lum -= line * 0.06;
  const hx = _fract(u * 4), hole = _smooth(0.12, 0.06, Math.hypot(hx - 0.5, by - 0.5));   // form-tie holes
  h -= hole * 0.12; lum -= hole * 0.12; rough += hole * 0.05;
  lum -= _smooth(0.62, 0.85, _fbm(u * 5, v * 8, 5, 57, 2)) * 0.1;
  const c = _clamp(lum, 0, 1.1);
  return { h: _clamp(h, 0, 1), r: 200 * c, g: 198 * c, b: 190 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fMarble(u, v) {
  const w = _fbm(u * 4, v * 4, 4, 61, 4), w2 = _fbm(u * 9, v * 9, 9, 63, 3);
  const vein = Math.abs(Math.sin((u * 3 + v * 0.6 + w * 2.4 + w2) * Math.PI * 2.2));
  const line = 1 - _smooth(0.0, 0.09, vein);
  let lum = 0.92 - line * 0.22 - (w - 0.5) * 0.05, h = 0.5 - line * 0.03, rough = 0.3 + line * 0.16 + (w2 - 0.5) * 0.04;
  const c = _clamp(lum, 0, 1.05);
  return { h: _clamp(h, 0, 1), r: 238 * c, g: 233 * c, b: 222 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fPaving(u, v) {
  const cells = 3, fx = _fract(u * cells), fy = _fract(v * cells);
  const slab = _smooth(0.0, 0.05, fx) * (1 - _smooth(0.95, 1.0, fx)) * _smooth(0.0, 0.05, fy) * (1 - _smooth(0.95, 1.0, fy));
  const tone = _hash2(Math.floor(u * cells), Math.floor(v * cells), 71), g = _fbm(u * 40, v * 40, 40, 73, 3);
  let h = 0.25 + slab * 0.5 + (g - 0.5) * 0.04, rough = 0.9 - slab * 0.08 + (g - 0.5) * 0.06;
  let lum = (0.62 + tone * 0.22) * (0.55 + slab * 0.45) + (g - 0.5) * 0.05;
  const c = _clamp(lum, 0, 1.05);
  return { h: _clamp(h, 0, 1), r: 190 * c, g: 184 * c, b: 170 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fAsphalt(u, v) {
  const g = _fbm(u * 70, v * 70, 70, 81, 3), agg = _fbm(u * 120, v * 120, 120, 83, 2);
  let h = 0.5 + (g - 0.5) * 0.12 + (agg - 0.5) * 0.08, rough = 0.9 + (g - 0.5) * 0.06, lum = 0.3 + (g - 0.5) * 0.08 + _smooth(0.7, 0.9, agg) * 0.06;
  const c = _clamp(lum, 0, 1);
  return { h: _clamp(h, 0, 1), r: 90 * c + 10, g: 90 * c + 10, b: 96 * c + 10, rough: _clamp(rough, 0.05, 1) };
}
function _fGrass(u, v) {
  const clump = _fbm(u * 8, v * 8, 8, 91, 4), blade = _fbm(u * 90, v * 90, 90, 93, 2), dry = _smooth(0.55, 0.8, clump);
  const sh = 0.8 + (blade - 0.5) * 0.3;
  return { h: _clamp(0.4 + (clump - 0.5) * 0.2 + (blade - 0.5) * 0.1, 0, 1), r: (90 + dry * 70) * sh, g: (140 + (clump - 0.5) * 60) * sh, b: (70 + dry * 20) * sh, rough: 0.95 };
}
function _fDirt(u, v) {
  const m = _fbm(u * 10, v * 10, 10, 101, 4), peb = _fbm(u * 60, v * 60, 60, 103, 2);
  let h = 0.45 + (m - 0.5) * 0.2 + _smooth(0.7, 0.85, peb) * 0.2, rough = 1 - _smooth(0.7, 0.9, peb) * 0.2;
  const c = _clamp(0.55 + (m - 0.5) * 0.2, 0, 1.1);
  return { h: _clamp(h, 0, 1), r: 150 * c, g: 120 * c, b: 90 * c, rough: _clamp(rough, 0.05, 1) };
}
function _fBark(u, v) {
  const ridg = _fbm(u * 8 + _fbm(u * 4, v * 4, 4, 111, 2) * 1.5, v * 40, 40, 113, 3), r2 = Math.abs(_fbm(u * 6, v * 30, 30, 115, 3) - 0.5);
  const c = _clamp(0.5 + (ridg - 0.5) * 0.3 - r2 * 0.2, 0, 1.1);
  return { h: _clamp(0.5 + (ridg - 0.5) * 0.4 - r2 * 0.3, 0, 1), r: 140 * c, g: 105 * c, b: 75 * c, rough: 0.92 };
}
function _fBrick(u, v) {
  const courses = 12, cy = v * courses, row = Math.floor(cy), fy = cy - row, off = (row % 2) * 0.5;
  const bpr = 6, cxb = _fract(u * bpr + off);
  const brick = _smooth(0.0, 0.06, cxb) * (1 - _smooth(0.94, 1.0, cxb)) * _smooth(0.0, 0.08, fy) * (1 - _smooth(0.92, 1.0, fy));
  const id = row * 7 + Math.floor(u * bpr + off), tone = _hash2(id, id * 3, 121), g = _fbm(u * 44, v * 44, 44, 123, 3);
  let h = 0.3 + brick * 0.45 + (g - 0.5) * 0.05, rough = 0.95 - brick * 0.08;
  const sh = 0.85 + (g - 0.5) * 0.2;
  let r = (brick * (150 + tone * 70) + (1 - brick) * 150) * sh;
  let gg = (brick * (70 + tone * 30) + (1 - brick) * 145) * sh;
  let b = (brick * (55 + tone * 20) + (1 - brick) * 135) * sh;
  return { h: _clamp(h, 0, 1), r, g: gg, b, rough: _clamp(rough, 0.05, 1) };
}
function _fStone(u, v) {
  const cols = 4, rows = 6, rx = u * cols, ry = v * rows, row = Math.floor(ry), off = (row % 2) * 0.5;
  const fx = _fract(rx + off), fy = _fract(ry);
  const block = _smooth(0.0, 0.05, fx) * (1 - _smooth(0.95, 1.0, fx)) * _smooth(0.0, 0.06, fy) * (1 - _smooth(0.94, 1.0, fy));
  const id = row * 11 + Math.floor(rx + off), tone = _hash2(id, id * 5, 131), g = _fbm(u * 30, v * 30, 30, 133, 3);
  let h = 0.28 + block * 0.5 + (g - 0.5) * 0.06, rough = 0.85 - block * 0.05 + (g - 0.5) * 0.06;
  const c = _clamp((0.62 + tone * 0.2) * (0.6 + block * 0.4) + (g - 0.5) * 0.05, 0, 1.05);
  return { h: _clamp(h, 0, 1), r: 200 * c, g: 194 * c, b: 178 * c, rough: _clamp(rough, 0.05, 1) };
}

/**
 * Procedural PBR materials (lazy, cached, tier-gated). Each returns a shared
 * MeshStandardMaterial with map/normalMap/roughnessMap/aoMap + a detail layer.
 * Pass { vertexColors:true } when the consumer bakes per-mesh tints (academic).
 * `.map.repeat` stays (1,1) so academic.js worldUV() controls tiling in metres.
 */
export const SvnitProcedural = {
  // primary (most-seen) — full-res on MEDIUM
  facade:   (o) => _make('facade',   _fFacade,   { normalStrength: 2.4, aoRadius: 4, aoStrength: 7 }, Object.assign({ cls: 'primary', roughness: 0.85, normalScale: 1.0, envMapIntensity: 1.0, detailScale: 7 }, o)),
  paving:   (o) => _make('paving',   _fPaving,   { normalStrength: 2.2, aoRadius: 3, aoStrength: 7 }, Object.assign({ cls: 'primary', roughness: 0.86, normalScale: 1.0, envMapIntensity: 0.95, detailScale: 6 }, o)),
  asphalt:  (o) => _make('asphalt',  _fAsphalt,  { normalStrength: 1.4, aoRadius: 2, aoStrength: 4 }, Object.assign({ cls: 'primary', roughness: 0.9, normalScale: 0.9, envMapIntensity: 0.7, detailScale: 10 }, o)),
  grass:    (o) => _make('grass',    _fGrass,    { normalStrength: 1.2, aoRadius: 3, aoStrength: 4 }, Object.assign({ cls: 'primary', roughness: 0.96, normalScale: 0.7, envMapIntensity: 0.9, detailScale: 12 }, o)),
  // secondary — drop a step on MEDIUM/HIGH to bound the whole-map budget
  plaster:  (o) => _make('plaster',  _fPlaster,  { normalStrength: 1.6, aoRadius: 3, aoStrength: 5 }, Object.assign({ cls: 'secondary', roughness: 0.92, normalScale: 0.8, envMapIntensity: 0.95, detailScale: 9 }, o)),
  concrete: (o) => _make('concrete', _fConcrete, { normalStrength: 2.0, aoRadius: 3, aoStrength: 6 }, Object.assign({ cls: 'secondary', roughness: 0.9, normalScale: 1.0, envMapIntensity: 0.95, detailScale: 8 }, o)),
  marble:   (o) => _make('marble',   _fMarble,   { normalStrength: 1.0, aoRadius: 4, aoStrength: 3 }, Object.assign({ cls: 'secondary', roughness: 0.34, metalness: 0.02, normalScale: 0.5, envMapIntensity: 1.12, detailScale: 6 }, o)),
  brick:    (o) => _make('brick',    _fBrick,    { normalStrength: 2.6, aoRadius: 3, aoStrength: 8 }, Object.assign({ cls: 'secondary', roughness: 0.92, normalScale: 1.1, envMapIntensity: 0.9, detailScale: 8 }, o)),
  stone:    (o) => _make('stone',    _fStone,    { normalStrength: 2.4, aoRadius: 3, aoStrength: 7 }, Object.assign({ cls: 'secondary', roughness: 0.88, normalScale: 1.0, envMapIntensity: 0.95, detailScale: 7 }, o)),
  dirt:     (o) => _make('dirt',     _fDirt,     { normalStrength: 1.6, aoRadius: 3, aoStrength: 5 }, Object.assign({ cls: 'secondary', roughness: 1.0, normalScale: 0.9, envMapIntensity: 0.85, detailScale: 10 }, o)),
  bark:     (o) => _make('bark',     _fBark,     { normalStrength: 2.4, aoRadius: 3, aoStrength: 7 }, Object.assign({ cls: 'secondary', roughness: 0.92, normalScale: 1.2, envMapIntensity: 0.8, detailScale: 5 }, o)),
};

// =============================================================================
// SvnitMaterials — PROCEDURAL drop-in for the old disk-jpg API.
// -----------------------------------------------------------------------------
// Same keys + option names the sibling builders already pass. Each returns a
// shared, cached MeshStandardMaterial with map/normalMap/roughnessMap DataTextures
// (NO aoMap → no second-UV requirement on merged road/ground ribbons, and one
// fewer sampler per fragment than SvnitProcedural — leaner for 72 Hz stereo) and
// per-surface metre tiling baked into the texture .repeat (RepeatWrapping). These
// are cached SEPARATELY from SvnitProcedural so terrainGreen's `setRepeat()` on a
// SvnitMaterials singleton never disturbs academic.js's world-UV hero surfaces.
// =============================================================================

// field generator + height->normal strength + per-material resolution class.
const _FIELD = {
  facade:   [_fFacade,   2.4, 'primary'],
  paving:   [_fPaving,   2.2, 'primary'],
  asphalt:  [_fAsphalt,  1.4, 'primary'],
  grass:    [_fGrass,    1.2, 'primary'],
  concrete: [_fConcrete, 2.0, 'secondary'],
  marble:   [_fMarble,   1.0, 'secondary'],
  dirt:     [_fDirt,     1.6, 'secondary'],
  bark:     [_fBark,     2.4, 'secondary'],
};

const _stdMatCache = new Map();
function _pbrProc(key, fieldName, {
  color = 0xffffff, roughness = 1, metalness = 0,
  repeatX = 1, repeatY = 1, normalScale = 1, envMapIntensity = 1, extra = {},
} = {}) {
  let m = _stdMatCache.get(key);
  if (m) return m;
  const [fn, nstr, cls] = _FIELD[fieldName] || _FIELD.concrete;
  const N = _resFor(_tier(), cls);
  const maps = _genField(N, fn, { normalStrength: nstr });
  m = new THREE.MeshStandardMaterial({
    color,
    map: _dtex(maps.alb, N, true),
    normalMap: _dtex(maps.nrm, N, false),
    roughnessMap: _dtex(maps.rgh, N, false),
    roughness, metalness,
    normalScale: new THREE.Vector2(normalScale, normalScale),
    envMapIntensity,
    ...extra,
  });
  // Per-surface metre tiling, baked into the texture repeat (mirrors the jpg API).
  for (const k of ['map', 'normalMap', 'roughnessMap']) {
    const t = m[k];
    if (t) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeatX, repeatY); t.needsUpdate = true; }
  }
  _account(N, 3);
  // Module-cached shared material + DataTextures (reused across map rebuilds, and
  // shared into per-build materials). Flag so a map swap never disposes them.
  markShared(m); markShared(m.map); markShared(m.normalMap); markShared(m.roughnessMap);
  _stdMatCache.set(key, m);
  return m;
}

export const SvnitMaterials = {
  grass:    (o) => _pbrProc('grass',    'grass',    { color: 0x9fbf6e, roughness: 0.97, repeatX: 60, repeatY: 60, normalScale: 0.85, envMapIntensity: 0.9, ...o }),
  dirt:     (o) => _pbrProc('dirt',     'dirt',     { color: 0xb59a72, roughness: 1.0, repeatX: 40, repeatY: 40, normalScale: 1.0, envMapIntensity: 0.85, ...o }),
  bark:     (o) => _pbrProc('bark',     'bark',     { color: 0x8a6b4a, roughness: 0.92, repeatX: 1, repeatY: 4, normalScale: 1.35, envMapIntensity: 0.8, ...o }),
  facade:   (o) => _pbrProc('facade',   'facade',   { color: 0xc9c0b2, roughness: 0.8, normalScale: 0.85, envMapIntensity: 1.0, ...o }),
  concrete: (o) => _pbrProc('concrete', 'concrete', { color: 0x9b988f, roughness: 0.88, repeatX: 6, repeatY: 6, normalScale: 1.05, envMapIntensity: 0.95, ...o }),
  marble:   (o) => _pbrProc('marble',   'marble',   { color: 0xece7dc, roughness: 0.34, metalness: 0.02, repeatX: 3, repeatY: 3, normalScale: 0.4, envMapIntensity: 1.1, ...o }),
  paving:   (o) => _pbrProc('paving',   'paving',   { color: 0xb6afa0, roughness: 0.86, repeatX: 50, repeatY: 50, normalScale: 1.1, envMapIntensity: 0.95, ...o }),
  asphalt:  (o) => _pbrProc('asphalt',  'asphalt',  { color: 0x53535a, roughness: 0.9, repeatX: 60, repeatY: 60, normalScale: 1.0, envMapIntensity: 0.7, ...o }),
};

export default SvnitMaterials;
