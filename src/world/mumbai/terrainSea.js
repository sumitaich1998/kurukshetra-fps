/**
 * terrainSea.js — Mumbai map: land ground, Marine Drive, sea wall + tetrapods,
 * the Arabian Sea, and Chowpatty beach. Bright daytime.
 *
 * SOLID surfaces now use the REAL CC0 PBR materials from the shared library
 * (`./textures.js`) — photographic color+normal+roughness maps — instead of the
 * old flat/procedural fills. Only the ANIMATED WATER keeps its custom shader
 * (textures don't help moving water). Textured surfaces:
 *   - Base ground / promenade -> MumbaiMaterials.paving()   (~2.5 m tiles)
 *   - Marine Drive road        -> MumbaiMaterials.asphalt()  (~5 m tiles)
 *   - Chowpatty beach          -> MumbaiMaterials.sand()     (~6 m tiles)
 *   - Sea wall + tetrapods     -> MumbaiMaterials.concrete() (~3 m tiles)
 * Lane markings / kerbs / centre divider / zebra crossings are kept as a thin
 * LIT transparent overlay mesh layered on top of the textured asphalt.
 *
 * Builder contract (see layout.js):
 *   export function buildTerrainAndSea(scene, ctx)
 *   ctx = { layout, rng, qualityManager, worldHalfSize, group, terrainSampler,
 *           registerObstacle, addUpdater }
 *
 * Tiling: solid meshes carry UVs authored in WORLD METRES (uv = world x/z, or
 * z/y for the wall). Each shared material's map+normalMap+roughnessMap .repeat
 * is set to 1/tileMetres, so textures tile per-metre regardless of mesh size
 * (no single image stretched across the whole map). Tetrapods can't use world
 * UVs (instanced), so their geometry UVs are pre-scaled to match the shared
 * concrete repeat.
 *
 * Notes / assumptions:
 *   - skyLife.js builds the real sun/sky AFTER us, so the sea uses its own
 *     bright-daytime sky/sun constants. All solid materials pick up
 *     scene.environment IBL + receiveShadow as before.
 *   - The textured singletons are treated as owned by the ground surfaces here
 *     (we set their .repeat for per-metre tiling, as instructed).
 *   - We do NOT register heavy obstacles (the ground is walkable).
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { Reflector } from 'three/addons/objects/Reflector.js';
import { MumbaiMaterials } from './textures.js';

const HALF_PI = Math.PI * 0.5;
const TIER_INDEX = { low: 0, medium: 1, high: 2, ultra: 3 };

// Deterministic 0..1 hash for build-time per-instance VARIETY tints. Uses its own
// math (NOT ctx.rng) so adding variety never perturbs the seeded placement of the
// tetrapods / beach boulders / other props drawn from the shared rng stream.
function vHash(n) { const s = Math.sin(n * 12.9898 + 4.1337) * 43758.5453; return s - Math.floor(s); }

// Tiny deterministic build-time helpers (no per-frame use).
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function smoothstep01(a, b, x) { const t = clamp01((x - a) / ((b - a) || 1e-6)); return t * t * (3 - 2 * t); }

// Private mulberry32 RNG factory for ROUND-2 additive props. Seeded with fixed
// constants so the new placements NEVER draw from (and therefore never perturb)
// ctx.rng — every prior seeded placement (tetrapods, rubble, dolphins, beach
// boulders, umbrellas, stalls, boats) stays byte-identical.
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Baked promenade WEAR/variety colour multiplier for the land ground mesh. Returns
// neutral (1,1,1) inland so the city ground reads UNCHANGED (cohesion with city.js);
// only the waterfront promenade band picks up sea-spray staining at the parapet, a
// foot-polished walking lane and broad mottle. Deterministic (vHash, no ctx.rng).
const PROM_NEUTRAL = [1, 1, 1];
function promenadeWear(x, z, inland) {
  if (inland > 16) return PROM_NEUTRAL;
  const fade = 1 - smoothstep01(10, 16, inland);                 // wear fades toward the road / inland
  const mott = (vHash(x * 0.7 + z * 1.3) + vHash(x * 2.1 - z * 0.9)) * 0.5;   // fine paving mottle
  const broad = vHash(x * 0.09 + z * 0.08 + 4.2);                // large sun-baked tonal patches
  const spray = (1 - smoothstep01(0.0, 3.0, inland)) * fade;     // sea-spray damp/stain hugging the parapet
  const lane = smoothstep01(2.0, 4.5, inland) * (1 - smoothstep01(7.0, 10.0, inland)) * fade; // polished walking lane
  let b = 1 + ((mott - 0.5) * 0.09 + (broad - 0.5) * 0.06) * fade;
  b *= 1 - 0.10 * spray;                                         // darker damp band at the wall
  b += 0.035 * lane;                                            // lighter foot-polished lane
  return [b, b * (1 - 0.012 * spray), b * (1 - 0.035 * spray)]; // cooler tint where damp
}

// ============================================================
// Procedural CC0-style helper textures (built once, cached). These are baked on
// the CPU at first use so they cost nothing per-frame and need no external asset
// — used to give the sea crisp, tileable foam/whitecap breakup and the marble/
// concrete trims fine micro-relief that survives even if a CC0 map fails to load.
// ============================================================
let _foamTex = null;
/**
 * Tileable greyscale FBM "foam" map: soft turbulent cells used to break up the
 * whitecaps and shoreline lather so foam reads as torn lather instead of a flat
 * band. Only sampled by the RICH (HIGH/ULTRA) sea path.
 */
function makeFoamTexture() {
  if (_foamTex) return _foamTex;
  if (typeof document === 'undefined') return null;
  const S = 256;
  const cv = document.createElement('canvas'); cv.width = cv.height = S;
  const g = cv.getContext('2d'); if (!g) return null;
  const img = g.createImageData(S, S);
  const hash = (x, y) => { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); };
  const lerp = (a, b, t) => a + (b - a) * t;
  const sm = (t) => t * t * (3 - 2 * t);
  const wrap = (a, p) => ((a % p) + p) % p;
  const vnoise = (x, y, p) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi;
    const h00 = hash(wrap(xi, p), wrap(yi, p)), h10 = hash(wrap(xi + 1, p), wrap(yi, p));
    const h01 = hash(wrap(xi, p), wrap(yi + 1, p)), h11 = hash(wrap(xi + 1, p), wrap(yi + 1, p));
    const u = sm(xf), v = sm(yf);
    return lerp(lerp(h00, h10, u), lerp(h01, h11, u), v);
  };
  const fbm = (x, y, p) => { let v = 0, a = 0.5, f = 1; for (let o = 0; o < 4; o++) { v += a * vnoise(x * f, y * f, p * f); f *= 2; a *= 0.5; } return v; };
  const period = 8;
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const n = fbm((x / S) * period, (y / S) * period, period);
    const v = Math.min(1, Math.pow(Math.max(0, n * 1.25 - 0.12), 1.35));
    const c = (v * 255) | 0;
    const i = (y * S + x) * 4; img.data[i] = c; img.data[i + 1] = c; img.data[i + 2] = c; img.data[i + 3] = 255;
  }
  g.putImageData(img, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.needsUpdate = true;
  _foamTex = tex;
  return tex;
}
// Gateway of India waterfront half-width along z. The sea wall + tetrapods skip
// this stretch so the formal stone ghat/jetty shows instead.
const GATEWAY_HALFW = 30;

// Shared value-noise GLSL (used by the marking overlay and the sea shader).
// sin-free hash (Dave Hoskins style): on Mali-G68 this is ~3-4x cheaper per tap
// than a sin()-based hash — and the sea evaluates many taps per full-screen pixel.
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

// Screen-space anti-aliased line helper (keeps markings crisp along the curve).
const GROUND_HELPERS_GLSL = /* glsl */`
  float gAA(float d){ return max(fwidth(d), 1e-4); }
  float gLineAA(float coord, float target, float halfw){
    float d = abs(coord - target);
    float aa = gAA(d);
    return smoothstep(halfw + aa, halfw - aa, d);
  }
`;

// ============================================================
// Marine Drive markings overlay — injected into a (lit, transparent)
// MeshStandardMaterial after <map_fragment>. Draws lane stripes, double-yellow,
// the concrete centre divider, kerbs and zebra crossings ON TOP of the textured
// asphalt; everything else is discarded so the asphalt shows through. Derived
// per-fragment from the curved coastline so it follows the road arc. m_* locals.
// ============================================================
const MARK_SPLAT_GLSL = /* glsl */`
  float m_cx = uCoastBaseX - uCoastArc * cos(clamp(vWorldPos.z / uHalf, -1.0, 1.0) * 1.5707963);
  float m_inland = vWorldPos.x - m_cx;
  float m_lt = m_inland - uPromW;                 // 0..roadW across the road
  float m_nF = gNoise(vWorldPos.xz * 0.7);
  float m_C = uRoadW * 0.5;
  float m_kerbW = 0.55;
  float m_medHW = 0.85;
  float m_caW = m_C - m_medHW - m_kerbW;          // one carriageway width

  float m_dash = step(0.5, fract(vWorldPos.z / 6.0));
  float m_zc = abs(fract(vWorldPos.z / 150.0 + 0.5) - 0.5) * 150.0;
  float m_inCross = smoothstep(3.4, 2.9, m_zc);   // zebra crossing zones (~every 150 m)
  float m_onCarriage = step(m_kerbW, m_lt) * step(m_lt, uRoadW - m_kerbW)
    * (1.0 - step(m_C - m_medHW, m_lt) * step(m_lt, m_C + m_medHW));
  float m_zebra = step(0.5, fract(vWorldPos.z)) * m_inCross * m_onCarriage;
  float m_mk = 1.0 - m_inCross;

  float m_paint = 0.0;
  m_paint = max(m_paint, gLineAA(m_lt, m_kerbW + 0.2, 0.13));                 // sea-side edge line
  m_paint = max(m_paint, gLineAA(m_lt, uRoadW - m_kerbW - 0.2, 0.13));        // city-side edge line
  m_paint = max(m_paint, m_mk * m_dash * gLineAA(m_lt, m_kerbW + m_caW * 0.333, 0.11));
  m_paint = max(m_paint, m_mk * m_dash * gLineAA(m_lt, m_kerbW + m_caW * 0.667, 0.11));
  m_paint = max(m_paint, m_mk * m_dash * gLineAA(m_lt, uRoadW - m_kerbW - m_caW * 0.333, 0.11));
  m_paint = max(m_paint, m_mk * m_dash * gLineAA(m_lt, uRoadW - m_kerbW - m_caW * 0.667, 0.11));
  m_paint = max(m_paint, m_zebra);

  float m_yellow = 0.0;
  m_yellow = max(m_yellow, gLineAA(m_lt, m_C - m_medHW, 0.11));
  m_yellow = max(m_yellow, gLineAA(m_lt, m_C + m_medHW, 0.11));

  float m_medMask = step(m_C - m_medHW, m_lt) * step(m_lt, m_C + m_medHW);
  float m_kerb = clamp(gLineAA(m_lt, m_kerbW * 0.5, m_kerbW * 0.5)
    + gLineAA(m_lt, uRoadW - m_kerbW * 0.5, m_kerbW * 0.5), 0.0, 1.0);

  vec3 m_cPaint = vec3(0.82, 0.80, 0.74);
  vec3 m_cY = vec3(0.68, 0.43, 0.06);
  vec3 m_cMed = vec3(0.34, 0.33, 0.31);
  vec3 m_cKerb = vec3(0.55, 0.54, 0.50);

  vec3 m_col = vec3(0.0);
  float m_a = 0.0;
  m_col = mix(m_col, m_cMed * (0.92 + 0.12 * m_nF), m_medMask);  m_a = max(m_a, m_medMask * 0.96);
  m_col = mix(m_col, m_cKerb * (0.92 + 0.12 * m_nF), m_kerb);    m_a = max(m_a, m_kerb * 0.92);
  m_col = mix(m_col, m_cY, clamp(m_yellow, 0.0, 1.0));           m_a = max(m_a, clamp(m_yellow, 0.0, 1.0));
  m_col = mix(m_col, m_cPaint, clamp(m_paint, 0.0, 1.0));        m_a = max(m_a, clamp(m_paint, 0.0, 1.0));

  if (m_a < 0.004) discard;
  diffuseColor.rgb = m_col;
  diffuseColor.a = m_a;
`;

// ============================================================
// Arabian Sea — one stylized daytime water surface. Cost is heavily tier-gated for
// the A54 (MEDIUM is the perf target). Compile-time switches:
//   WAVE_OCT   1/2/3  — wave-chop octave count (LOW 1, MEDIUM 2, HIGH/ULTRA 3).
//   WATER_RICH (HIGH/ULTRA) — fine ripple normal detail, sun glitter + broad
//              sheen, textured whitecaps + shoreline lather, near-shore caustics,
//              and a noisy sky term.
//   WATER_PLANAR (HIGH/ULTRA, when the Reflector path is active) — a TRUE planar
//              reflection sampled from a mirrored scene render (tDiffuse), wave-
//              distorted by the surface normal. MEDIUM/LOW keep the cheap
//              fresnel sky-gradient reflection (no extra samples).
// The same VS/FS strings serve both the plain ShaderMaterial (MEDIUM/LOW + the
// rich fallback) and the Reflector material — WATER_PLANAR bits compile out when
// the define is absent, so MEDIUM pays nothing for the reflection path.
// ============================================================
const SEA_VS = /* glsl */`
  varying vec3 vWorldPos;
  #ifdef WATER_PLANAR
    uniform mat4 textureMatrix;   // set by Reflector each frame
    varying vec4 vReflUv;
  #endif
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    #ifdef WATER_PLANAR
      vReflUv = textureMatrix * vec4(position, 1.0);
    #endif
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;
const SEA_FS = /* glsl */`
  uniform float uTime, uReflStrength, uCoastBaseX, uCoastArc, uHalf;
  uniform vec3 uWaterDeep, uWaterMid, uWaterShallow, uSkyHorizon, uSkyZenith, uSunDir, uSunColor, uFoamColor;
  varying vec3 vWorldPos;
  #ifdef WATER_PLANAR
    uniform sampler2D tDiffuse;    // mirrored scene render from the Reflector
    uniform vec3 color;            // Reflector tint (API compatibility; unused here)
    varying vec4 vReflUv;
  #endif
  #ifdef WATER_RICH
    uniform sampler2D uFoamTex;    // tileable foam breakup (whitecaps + lather)
  #endif
  ${NOISE_GLSL}
  // Long, directional ocean SWELL (analytic sine trains; no texture taps, so it is
  // cheap enough to run on every tier — this is the headline "animated swell").
  // Crossed long waves roll across the bay and feed the surface normal so the sky
  // reflection heaves with the swell even though the water mesh stays perfectly
  // flat. The 2nd train is gated with the chop octaves (LOW gets one, MEDIUM+ two).
  float seaSwell(vec2 p, float t){
    float s = sin(dot(p, vec2(0.92, 0.39)) * 0.050 + t * 0.55) * 0.50;
    #if WAVE_OCT >= 2
      s += sin(dot(p, vec2(-0.26, 0.97)) * 0.085 - t * 0.42) * 0.28;
    #endif
    #if WAVE_OCT >= 3
      s += sin(dot(p, vec2(0.61, -0.79)) * 0.140 + t * 0.33) * 0.13;   // 3rd cross train (rich)
    #endif
    return s;
  }
  // Layered, scrolling wave CHOP. Octave count is tier-gated (WAVE_OCT):
  // 1 on LOW, 2 on MEDIUM, 3 on HIGH/ULTRA -> the A54 (MEDIUM) pays for far fewer
  // noise taps on this full-screen surface (each octave costs 3 taps via the normal).
  float seaChop(vec2 p, float t){
    float h = 0.55 * gNoise(p * 0.035 + vec2(t * 0.050, t * 0.030));   // broad swell-noise
    #if WAVE_OCT >= 2
      h += 0.30 * gNoise(p * 0.095 - vec2(t * 0.075, t * 0.050));      // chop
    #endif
    #if WAVE_OCT >= 3
      h += 0.16 * gNoise(p * 0.230 + vec2(t * 0.130, -t * 0.100));     // ripples
    #endif
    return h;
  }
  void main() {
    vec2 P = vWorldPos.xz;
    float t = uTime;

    vec3 Vd = cameraPosition - vWorldPos;
    float dist = length(Vd.xz);
    vec3 V = normalize(Vd);

    // ---- combined wave normal: chop + analytic swell (forward differences) ----
    float e = 0.85;
    float chop0 = seaChop(P, t);                         // chop only (drives foam/crests)
    float h0 = chop0 + seaSwell(P, t);                   // full surface height
    float hX = seaChop(P + vec2(e, 0.0), t) + seaSwell(P + vec2(e, 0.0), t);
    float hZ = seaChop(P + vec2(0.0, e), t) + seaSwell(P + vec2(0.0, e), t);
    float bump = 2.3;
    vec3 N = normalize(vec3((h0 - hX) * bump, 1.0, (h0 - hZ) * bump));
    // flatten the chop with distance (kills shimmer / aliasing far out)
    float waveDamp = 1.0 - smoothstep(140.0, 850.0, dist);
    N = normalize(mix(vec3(0.0, 1.0, 0.0), N, 0.30 + 0.70 * waveDamp));
    #ifdef WATER_RICH
      // Fine, fast cross-hatched RIPPLE normal layered on near the camera only
      // (faded out by 320 m so it never aliases on the horizon). Three extra taps,
      // rich tiers only -> higher-frequency surface detail / "animated normal map".
      float rNear = 1.0 - smoothstep(40.0, 320.0, dist);
      if (rNear > 0.001) {
        vec2 rp = P * 1.35 + vec2(t * 0.9, -t * 0.6);
        float r0 = gNoise(rp);
        float rx = gNoise(rp + vec2(0.6, 0.0));
        float rz = gNoise(rp + vec2(0.0, 0.6));
        vec3 Nr = normalize(vec3((r0 - rx) * 1.7, 1.0, (r0 - rz) * 1.7));
        N = normalize(mix(N, Nr, 0.30 * rNear));
      }
    #endif

    // ---- Fresnel (Schlick, water F0 ~0.02) with a gentle grazing boost ----
    float ndv = max(dot(N, V), 0.0);
    float fres = pow(clamp(1.0 - ndv, 0.0, 1.0), 5.0);
    fres = clamp(0.02 + 0.98 * fres, 0.0, 1.0);

    // ---- reflection: planar (rich) or procedural sky gradient ----
    vec3 R = reflect(-V, N);
    vec3 sky = mix(uSkyHorizon, uSkyZenith, clamp(R.y, 0.0, 1.0));
    #ifdef WATER_RICH
      sky = mix(sky, uSkyHorizon * 1.15, gNoise(P * 0.05 - vec2(t * 0.05)) * 0.30);
    #endif
    vec3 reflCol = sky;
    #ifdef WATER_PLANAR
      // TRUE planar reflection: sample the mirrored scene render, wave-distorted by
      // the surface normal (xz). Blend toward the sky a touch for stability at the
      // grazing edges / outside the mirrored frustum.
      vec2 ruv = vReflUv.xy / max(vReflUv.w, 1e-4);
      float distort = (0.012 + 0.05 * waveDamp);
      ruv += N.xz * distort;
      vec3 planar = texture2D(tDiffuse, clamp(ruv, 0.001, 0.999)).rgb * color;
      reflCol = mix(sky, planar, 0.86);
    #endif

    // ---- depth colour: turquoise shore -> teal mid -> deep blue-green offshore ----
    float cx = uCoastBaseX - uCoastArc * cos(clamp(vWorldPos.z / uHalf, -1.0, 1.0) * 1.5707963);
    float dShore = vWorldPos.x - cx;          // < 0 in the open sea
    float shallow = smoothstep(-95.0, -3.0, dShore);
    float midBand = smoothstep(-620.0, -90.0, dShore);
    vec3 water = mix(uWaterDeep, uWaterMid, midBand);
    water = mix(water, uWaterShallow, shallow);
    float crestShade = smoothstep(-0.30, 0.85, h0);
    water *= 0.83 + 0.26 * crestShade;                    // crests lighter, troughs darker
    water *= 0.80 + 0.20 * shallow;                        // deepen the open sea
    // cheap translucency: thin sun-lit crests glow toward the turquoise shallow hue
    water = mix(water, uWaterShallow * 1.18, smoothstep(0.55, 0.95, chop0) * 0.18);
    // subtle sunlit turquoise shelf right at the shore — deepens the depth read
    // with no extra taps (reuses the shallow band) so MEDIUM/LOW pay nothing.
    water = mix(water, uWaterShallow * 1.08, shallow * 0.12);

    // ---- near-shore caustics: bright sun-lit ripples dancing in the shallows
    // (rich only, shallow band only -> a small slice of the screen). 2 taps. ----
    #ifdef WATER_RICH
    if (shallow > 0.02) {
      vec2 cuv = P * 0.55;
      float c1 = gNoise(cuv + vec2(t * 0.30, t * 0.22));
      float c2 = gNoise(cuv * 1.7 - vec2(t * 0.26, t * 0.15));
      float caus = pow(1.0 - abs(c1 - c2), 6.0);
      water += uSunColor * caus * shallow * 0.22;
    }
    #endif

    vec3 col = mix(water, reflCol, fres * uReflStrength);

    // ---- sun: tight glint + a soft sun column (+ glitter/sheen on rich) ----
    vec3 L = normalize(uSunDir);
    vec3 Hh = normalize(V + L);
    float ndh = clamp(dot(N, Hh), 0.0, 1.0);
    col += uSunColor * pow(ndh, 420.0) * 2.0;             // sharp sparkle (all tiers)
    col += uSunColor * pow(ndh, 70.0) * 0.16;             // soft specular column (all tiers)
    col += uSunColor * pow(ndh, 26.0) * 0.06;             // broad sun-glint sheen / glare (all tiers, pure ALU)
    #ifdef WATER_RICH
      col += uSunColor * pow(ndh, 16.0) * 0.05;           // broad sheen (rich only)
      float glit = smoothstep(0.55, 1.0, gNoise(P * 0.9 + vec2(t * 0.7, -t * 0.5)));
      col += uSunColor * glit * pow(ndh, 60.0) * 1.1;
      // textured offshore whitecaps riding the crests (foam map breakup)
      float crest = smoothstep(0.60, 0.92, chop0) * (1.0 - smoothstep(50.0, 300.0, dist));
      float capTex = texture2D(uFoamTex, P * 0.05 + vec2(t * 0.012, -t * 0.009)).r;
      col = mix(col, uFoamColor, crest * (0.30 + 0.55 * capTex));
    #endif

    // ---- animated shoreline interaction: run-up swash + wet line + foam ----
    float shoreDist = clamp(-dShore, 0.0, 12.0);          // 0 at shore, grows seaward
    // run-up edge: two incommensurate harmonics so the swash advances/retreats
    // UNEVENLY along the shore (less of a single repeating sine) — pure ALU, all tiers.
    float swash = sin(t * 0.9 + vWorldPos.z * 0.06)
                + 0.4 * sin(t * 1.43 - vWorldPos.z * 0.021 + 1.3);
    float front = 3.0 + 1.7 * swash;                      // oscillating run-up edge
    float foamBand = smoothstep(front, max(0.0, front - 3.0), shoreDist);
    #ifdef WATER_RICH
      // torn lather: two foam-map taps at different scales/scroll
      float fn = texture2D(uFoamTex, P * 0.10 + vec2(t * 0.05, -t * 0.04)).r
               * (0.6 + 0.6 * texture2D(uFoamTex, P * 0.30 - vec2(t * 0.04, t * 0.03)).r);
    #else
      float fn = gNoise(P * 0.8 + vec2(t * 0.55, -t * 0.4));   // single tap on MEDIUM/LOW
    #endif
    // a thin darker WET band just seaward of the swash (sand showing through)
    col *= 1.0 - 0.16 * smoothstep(front + 4.0, front, shoreDist) * (1.0 - foamBand);
    float foam = clamp(foamBand * (0.55 + 0.75 * fn), 0.0, 1.0);
    foam = max(foam, smoothstep(1.15, 0.0, shoreDist) * (0.64 + 0.4 * fn)); // brighter packed lip at the wall/shore
    // secondary lacy high-water foam LINE trailing a few m seaward of the swash —
    // the thin retreating foam line marking the previous run-up. Reuses fn +
    // shoreDist (no extra texture taps) so it is free on MEDIUM/LOW.
    float front2 = front + 4.5 + 1.2 * sin(t * 0.7 - vWorldPos.z * 0.05);
    float line2 = smoothstep(1.15, 0.0, abs(shoreDist - front2));
    foam = max(foam, line2 * (0.40 + 0.45 * fn));
    col = mix(col, uFoamColor, foam);
    // aerated INNER-SURF tint: a subtle turquoise lift over the shallow shelf where
    // there's no foam, tying the foam/depth read together. Reuses shallow + foam
    // (no extra texture taps) so it's free on every tier.
    col = mix(col, uWaterShallow * 1.12, shallow * (1.0 - foam) * 0.06);

    // ---- bright daytime horizon haze so the sea melts into the sky ----
    float haze = 1.0 - exp(-dist * dist * 1.3e-6);
    col = mix(col, uSkyHorizon, clamp(haze, 0.0, 1.0) * 0.92);

    gl_FragColor = vec4(col, 1.0);
  }
`;

/** Read the active tier index (0..3), defaulting to MEDIUM. */
function tierIndex(ctx) {
  const p = ctx.qualityManager && ctx.qualityManager.params;
  const t = (p && p.tier) || 'medium';
  return TIER_INDEX[t] != null ? TIER_INDEX[t] : 1;
}

/**
 * Set per-metre tiling on a shared PBR material's three maps. Repeat applies via
 * the texture matrix (no re-upload / needsUpdate needed), and mipmaps are kept ON
 * so minification is a cheap trilinear fetch with no shimmer on the A54.
 */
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

/** Scale a geometry's UVs (bakes per-mesh tiling for shared, repeat-locked maps). */
function scaleUV(geom, s) {
  const uv = geom.attributes.uv;
  if (!uv) return;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * s, uv.getY(i) * s);
  uv.needsUpdate = true;
}

/**
 * Build a curved strip that hugs the coast over the inland range [inA,inB],
 * following layout.groundY (+yLift). UVs are world metres (x,z) for per-metre
 * texturing. `includeFn(z,cx)` selects which z bands to emit (so the road can
 * skip Chowpatty and the sand patch can be only Chowpatty). Returns geometry.
 */
function buildCoastRibbon(ctx, { inA, inB, inSteps, yLift, zSteps, includeFn, colorFn }) {
  const { layout } = ctx;
  const half = layout.MUMBAI.worldHalfSize;
  const positions = [];
  const uvs = [];
  const colors = colorFn ? [] : null;   // optional baked vertex colour (e.g. sand variation)
  const indices = [];
  let run = [];

  const pushSection = (z) => {
    const cx = layout.coastlineX(z);
    const base = positions.length / 3;
    for (let j = 0; j <= inSteps; j++) {
      const t = j / inSteps;
      const inland = inA + (inB - inA) * t;
      const x = cx + inland;
      positions.push(x, layout.groundY(x, z) + yLift, z);
      uvs.push(x, z);
      if (colors) { const c = colorFn(x, z, t); colors.push(c[0], c[1], c[2]); }
    }
    run.push(base);
  };
  const flushRun = () => {
    for (let k = 0; k < run.length - 1; k++) {
      const a = run[k];
      const b = run[k + 1];
      for (let j = 0; j < inSteps; j++) {
        const a0 = a + j, a1 = a + j + 1, b0 = b + j, b1 = b + j + 1;
        indices.push(a0, b0, a1, a1, b0, b1);
      }
    }
    run = [];
  };

  for (let i = 0; i <= zSteps; i++) {
    const z = -half + (i / zSteps) * 2 * half;
    const cx = layout.coastlineX(z);
    if (includeFn(z, cx)) pushSection(z);
    else flushRun();
  }
  flushRun();

  if (indices.length === 0) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  if (colors) geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();
  return geom;
}

// ============================================================
// 1. LAND GROUND — the curved substrate (promenade + city), textured paving.
// ============================================================
function buildGround(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const xMax = ctx.worldHalfSize || half;
  const ti = tierIndex(ctx);

  const NX = [96, 140, 190, 240][ti];
  const NZ = [150, 210, 280, 360][ti];

  // Concentrate columns near the shore (curve detail), coarse far inland.
  const nearFrac = 0.5;
  const inlandAt = (t, width) => {
    const near = Math.min(width * 0.5, 60);
    if (t <= nearFrac) return near * (t / nearFrac);
    return near + (width - near) * ((t - nearFrac) / (1 - nearFrac));
  };

  const cols = NX + 1;
  const rows = NZ + 1;
  const positions = new Float32Array(cols * rows * 3);
  const uvs = new Float32Array(cols * rows * 2);   // world-metre UVs for tiling
  const colors = new Float32Array(cols * rows * 3); // baked promenade wear (neutral inland)
  let w = 0;
  let u = 0;
  let cw = 0;
  for (let i = 0; i < rows; i++) {
    const z = -half + (i / NZ) * 2 * half;
    const cx = layout.coastlineX(z);
    const width = xMax - cx;
    for (let j = 0; j < cols; j++) {
      const inland = inlandAt(j / NX, width);
      const x = cx + inland;
      positions[w++] = x;
      positions[w++] = layout.groundY(x, z);   // authoritative height
      positions[w++] = z;
      uvs[u++] = x;
      uvs[u++] = z;
      const wc = promenadeWear(x, z, inland);
      colors[cw++] = wc[0]; colors[cw++] = wc[1]; colors[cw++] = wc[2];
    }
  }

  const indices = [];
  for (let i = 0; i < NZ; i++) {
    for (let j = 0; j < NX; j++) {
      const a = i * cols + j;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  const shared = MumbaiMaterials.paving();   // shared CC0 paving slabs
  setRepeat(shared, 2.5);                     // tile ~ every 2.5 m

  // A DEDICATED ground material (we never mutate the shared singleton city.js also
  // relies on): it reuses the shared CC0 paving maps and adds the baked
  // promenade-wear vertex colours on EVERY tier (sea-spray staining + a
  // foot-polished lane near the shore, neutral inland). HIGH/ULTRA additionally
  // get the per-fragment paving-detail pass (AA'd expansion-joint grid + broad
  // staining + rain puddles). One mesh -> one draw call, unchanged.
  const mat = new THREE.MeshStandardMaterial({
    map: shared.map, normalMap: shared.normalMap, roughnessMap: shared.roughnessMap,
    color: shared.color, roughness: shared.roughness, metalness: 0.0, vertexColors: true,
  });
  if (ti >= 2) {
    mat.onBeforeCompile = (shader) => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\n  varying vec3 vGndPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vGndPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>\n  varying vec3 vGndPos;\n${NOISE_GLSL}`)
        .replace('#include <map_fragment>', `#include <map_fragment>
        float gPud = 0.0;
        {
          vec2 gp = vGndPos.xz;
          float gx = abs(fract(gp.x / 2.5 + 0.5) - 0.5) * 2.5;   // dist to nearest slab joint (m)
          float gz = abs(fract(gp.y / 2.5 + 0.5) - 0.5) * 2.5;
          float aaw = fwidth(gp.x) + fwidth(gp.y) + 1e-4;
          float joint = max(1.0 - smoothstep(0.0, 0.05 + aaw, gx), 1.0 - smoothstep(0.0, 0.05 + aaw, gz));
          float stain = gNoise(gp * 0.08) * 0.6 + gNoise(gp * 0.31) * 0.4;
          diffuseColor.rgb *= (0.88 + 0.2 * stain);             // broad sun-baked mottling
          diffuseColor.rgb *= mix(1.0, 0.58, joint * 0.6);      // darker recessed joints
          // shallow rain puddles pooling in the low slabs: darker + cooler, and
          // (below) glassy so they mirror the sky/IBL. Raised joints stay dry.
          float pud = smoothstep(0.58, 0.82, gNoise(gp * 0.045 + 11.3)) * smoothstep(0.62, 0.30, gNoise(gp * 0.2 + 3.0));
          pud *= 1.0 - joint;
          gPud = pud;
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.62, 0.68, 0.80), pud);
        }`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        roughnessFactor = mix(roughnessFactor, 0.08, gPud);     // puddles -> near-mirror sky reflection`);
    };
  }

  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'mumbaiGround';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  ctx.group.add(mesh);
  return mesh;
}

// ============================================================
// 2. MARINE DRIVE — textured asphalt road ribbon + lit marking overlay.
// ============================================================
function buildMarineDrive(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const zSteps = [150, 240, 340, 440][ti];
  const ch = layout.ZONES.chowpatty;
  const notChow = (z, cx) => Math.hypot(cx - ch.x, z - ch.z) >= ch.r;

  const geom = buildCoastRibbon(ctx, {
    inA: M.promenadeWidth,
    inB: M.promenadeWidth + M.roadWidth,
    inSteps: 8,
    yLift: 0.04,                 // sits just above the paving (reads as a kerb lip)
    zSteps,
    includeFn: notChow,
  });
  if (!geom) return;

  // Textured asphalt carriageway.
  const asph = MumbaiMaterials.asphalt();
  setRepeat(asph, 5.0);          // grain tiles ~ every 5 m
  asph.polygonOffset = true;
  asph.polygonOffsetFactor = -1.0;
  asph.polygonOffsetUnits = -1.0;
  const road = new THREE.Mesh(geom, asph);
  road.name = 'marineDriveRoad';
  road.receiveShadow = true;
  road.castShadow = false;
  ctx.group.add(road);

  // Lit, transparent marking overlay (shares the road geometry).
  const markMat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.6, metalness: 0.0,
    transparent: true, depthWrite: false,
  });
  markMat.polygonOffset = true;
  markMat.polygonOffsetFactor = -2.0;
  markMat.polygonOffsetUnits = -2.0;
  markMat.onBeforeCompile = (shader) => {
    shader.uniforms.uCoastBaseX = { value: M.coastBaseX };
    shader.uniforms.uCoastArc = { value: M.coastArc };
    shader.uniforms.uHalf = { value: half };
    shader.uniforms.uPromW = { value: M.promenadeWidth };
    shader.uniforms.uRoadW = { value: M.roadWidth };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\n  varying vec3 vWorldPos;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n  vWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
  varying vec3 vWorldPos;
  uniform float uCoastBaseX, uCoastArc, uHalf, uPromW, uRoadW;
${NOISE_GLSL}
${GROUND_HELPERS_GLSL}`)
      .replace('#include <map_fragment>', `#include <map_fragment>
${MARK_SPLAT_GLSL}`);
  };
  const marks = new THREE.Mesh(geom, markMat);
  marks.name = 'marineDriveMarkings';
  marks.receiveShadow = true;
  marks.castShadow = false;
  marks.renderOrder = 2;
  ctx.group.add(marks);
}

// ============================================================
// 3. SEA WALL — the iconic Marine Drive parapet along coastlineX(z) (skips
// Chowpatty + the Gateway front). A richer NINE-point cross-section bakes a
// proud, rounded sit-on COPING with an overhang on both faces (the wall people
// perch on watching the sunset), plus the weathered uneven crest. The sea face is
// SUBDIVIDED (two extra points at the water/high-tide line) so the refined
// tide/algae weathering bakes a crisp scum line + along-coast variation into the
// vertex colour instead of one linearly-smeared gradient. Still ONE merged,
// textured mesh (no extra draw call). HIGH/ULTRA add periodic pilaster buttresses
// + lamp footings as a single extra instanced mesh.
// ============================================================
function buildSeaWall(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const ZSEG = [150, 240, 340, 440][ti];
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;

  const topY = M.landHeight + M.seawallHeight;  // 2.8 (matches groundY berm crest)
  const seaOff = -0.2;
  const landOff = 0.6;
  const seaBottom = -0.8;
  const VPS = 9;                                 // vertices per cross-section (sea face subdivided for a crisp tide line)

  const positions = [];
  const uvs = [];          // (alongCoast z, height y) in metres -> per-metre concrete
  const colors = [];       // baked tide-line darkening + algae-green near the waterline
  const indices = [];

  // Tide/algae weathering: lower (sea-washed) courses read darker + greener; the dry
  // coping stays clean. Stronger on HIGH/ULTRA. Baked into vertex colour -> 0 cost.
  // REFINED: a crisp high-tide scum line (Gaussian band) + slow ALONG-COAST (z)
  // variation so the band is no longer a perfectly uniform horizontal stripe, plus a
  // faint dry-stone panel variation so the dry concrete isn't flat either. Still
  // deterministic (no ctx.rng) so the seeded tetrapod placement is unaffected.
  const LH = M.landHeight;
  const wetStrength = ti >= 2 ? 1.0 : 0.72;
  const pushTide = (y, z) => {
    const along = 0.5 + 0.5 * Math.sin(z * 0.07 + Math.sin(z * 0.019 + 0.6) * 1.6);  // 0..1 slow stretch variation
    const wet = clamp01((0.6 - y) / 1.5);                                            // strongest at/below the waterline
    const dy = y - (LH - 0.05);
    const mark = Math.exp(-(dy * dy) / 0.10);                                        // crisp high-tide scum/algae line
    const k = clamp01(wet * (0.6 + 0.7 * along) + 0.28 * mark * (0.5 + 0.6 * along)) * wetStrength;
    const grn = 0.20 + 0.14 * along;                                                 // greener where the algae stretch is heavier
    const dryVar = (y > LH + 0.4) ? (vHash(z * 0.7 + 3.1) - 0.5) * 0.05 : 0;         // faint dry-coping panel variation
    const base = 1 + dryVar;
    colors.push(base * (1 - 0.5 * k), base * (1 - grn * k), base * (1 - 0.6 * k));
  };

  const pushSection = (run, z) => {
    const cx = layout.coastlineX(z);
    // weathered, slightly uneven parapet crest (deterministic; no rng so the
    // seeded tetrapod placement downstream is unaffected).
    const ty = topY + Math.sin(z * 0.6) * 0.10 + Math.sin(z * 0.17 + 1.3) * 0.06;
    const xS = cx + seaOff;
    const xL = cx + landOff;
    const yL = Math.min(ty - 0.1, layout.groundY(xL, z));
    const wm0 = M.seaLevel + 0.18;          // low wet/algae band just above the waterline
    const wm1 = M.landHeight - 0.05;         // high-tide scum mark, mid sea-face
    const base = positions.length / 3;
    // 9-pt profile (sea->land): footing, TWO extra sea-face points (so the tide line
    // is baked crisply instead of linearly smeared across one tall quad), sea face
    // top, proud coping overhang + rounded crest (sea lip -> land lip), land
    // overhang, land foot.
    positions.push(
      xS, seaBottom, z,            // 0 footing (underwater)
      xS, wm0, z,                  // 1 low wet band (at the waterline)
      xS, wm1, z,                  // 2 high-tide mark
      xS, ty - 0.55, z,            // 3 sea face top
      xS - 0.16, ty - 0.12, z,     // 4 coping overhang (sea side)
      xS - 0.08, ty + 0.12, z,     // 5 coping crest (sea lip)
      xL + 0.08, ty + 0.12, z,     // 6 coping crest (land lip)
      xL + 0.16, ty - 0.12, z,     // 7 coping overhang (land side)
      xL, yL, z,                    // 8 land foot
    );
    uvs.push(z, seaBottom, z, wm0, z, wm1, z, ty - 0.55, z, ty - 0.12, z, ty + 0.12, z, ty + 0.12, z, ty - 0.12, z, yL);
    pushTide(seaBottom, z); pushTide(wm0, z); pushTide(wm1, z); pushTide(ty - 0.55, z); pushTide(ty - 0.12, z); pushTide(ty + 0.12, z); pushTide(ty + 0.12, z); pushTide(ty - 0.12, z); pushTide(yL, z);
    run.push(base);
  };
  const flushRun = (run) => {
    for (let k = 0; k < run.length - 1; k++) {
      const a = run[k];
      const b = run[k + 1];
      for (let i = 0; i < VPS - 1; i++) {
        indices.push(a + i, b + i, a + i + 1, a + i + 1, b + i, b + i + 1);
      }
    }
  };

  // pilaster buttresses (HIGH/ULTRA): collect crest anchor points to instance on.
  const pilaster = [];
  const wantPilaster = ti >= 2;
  // storm scuppers (HIGH/ULTRA): periodic drain spouts poking out the sea face.
  const scupperPts = [];
  const wantScupper = ti >= 2;
  let scCounter = 0;

  let run = [];
  let zCounter = 0;
  for (let i = 0; i <= ZSEG; i++) {
    const z = -half + (i / ZSEG) * 2 * half;
    const cx = layout.coastlineX(z);
    if (Math.hypot(cx - ch.x, z - ch.z) < ch.r || Math.abs(z - gz) < GATEWAY_HALFW) {
      if (run.length >= 2) flushRun(run); run = []; continue;
    }
    pushSection(run, z);
    if (wantPilaster && (zCounter++ % 6 === 0)) {
      const ty = topY + Math.sin(z * 0.6) * 0.10 + Math.sin(z * 0.17 + 1.3) * 0.06;
      pilaster.push({ x: cx + landOff + 0.1, y: ty, z });
    }
    if (wantScupper && (scCounter++ % 9 === 4)) {
      const ty = topY + Math.sin(z * 0.6) * 0.10 + Math.sin(z * 0.17 + 1.3) * 0.06;
      scupperPts.push({ x: cx + seaOff, y: ty - 0.78, z });
    }
  }
  if (run.length >= 2) flushRun(run);
  if (indices.length === 0) return null;

  const geom = new THREE.BufferGeometry();
  geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geom.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geom.setIndex(indices);
  geom.computeVertexNormals();

  // Shared concrete (tetrapods/pilasters reuse the singleton) + a DEDICATED wall
  // material that adds the baked tide-line vertex colour without mutating the
  // singleton (which has no vertexColors). Same maps -> same batch-friendly texture.
  const sharedConc = MumbaiMaterials.concrete();
  setRepeat(sharedConc, 3.0);     // concrete tiles ~ every 3 m
  const wallMat = new THREE.MeshStandardMaterial({
    map: sharedConc.map, normalMap: sharedConc.normalMap, roughnessMap: sharedConc.roughnessMap,
    color: sharedConc.color, roughness: sharedConc.roughness, metalness: 0.0, vertexColors: true,
    envMapIntensity: ti >= 2 ? 1.05 : 0.95,
  });
  const mesh = new THREE.Mesh(geom, wallMat);
  mesh.name = 'mumbaiSeaWall';
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  ctx.group.add(mesh);

  // ---- pilaster buttresses (one instanced box; HIGH/ULTRA only) ----
  if (pilaster.length) {
    const pg = new THREE.BoxGeometry(0.7, 1.1, 0.5);
    scaleUV(pg, 3.0);
    const pm = new THREE.InstancedMesh(pg, sharedConc, pilaster.length);
    pm.name = 'mumbaiSeaWallPilasters';
    pm.castShadow = false; pm.receiveShadow = true;
    pm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const mtx = new THREE.Matrix4(); const pos = new THREE.Vector3();
    const ident = new THREE.Quaternion(); const scl = new THREE.Vector3(1, 1, 1);
    const col = new THREE.Color();
    for (let i = 0; i < pilaster.length; i++) {
      const p = pilaster[i];
      pos.set(p.x, p.y - 0.2, p.z);
      mtx.compose(pos, ident, scl);
      pm.setMatrixAt(i, mtx);
      const v = 0.84 + (rng ? rng() : 0.5) * 0.2;
      col.setRGB(v, v, v * 0.97);
      pm.setColorAt(i, col);
    }
    pm.instanceMatrix.needsUpdate = true;
    if (pm.instanceColor) pm.instanceColor.needsUpdate = true;
    ctx.group.add(pm);
  }

  // ---- weathered storm scuppers (HIGH/ULTRA): a short rusty pipe + mouth ring
  // protruding from the sea face, draining toward the water. One instanced draw. ----
  if (scupperPts.length) {
    const pipe = new THREE.CylinderGeometry(0.11, 0.11, 0.7, 8); pipe.rotateZ(HALF_PI); pipe.translate(-0.3, 0, 0);
    const mouth = new THREE.CylinderGeometry(0.16, 0.13, 0.13, 8); mouth.rotateZ(HALF_PI); mouth.translate(-0.66, 0, 0);
    const scGeo = mergeGeometries([pipe, mouth], false);
    const scMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: false, roughness: 0.78, metalness: 0.35 });
    const scm = new THREE.InstancedMesh(scGeo, scMat, scupperPts.length);
    scm.name = 'mumbaiSeaWallScuppers'; scm.castShadow = false; scm.receiveShadow = false;
    scm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    const m4 = new THREE.Matrix4(); const p3 = new THREE.Vector3(); const idq = new THREE.Quaternion(); const s3 = new THREE.Vector3(1, 1, 1);
    const cc = new THREE.Color();
    for (let i = 0; i < scupperPts.length; i++) {
      const p = scupperPts[i];
      p3.set(p.x, p.y, p.z); m4.compose(p3, idq, s3); scm.setMatrixAt(i, m4);
      const v = 0.8 + (rng ? rng() : 0.5) * 0.45;            // rust / oxidised metal variation
      cc.setRGB(0.46 * v, 0.36 * v, 0.24 * v); scm.setColorAt(i, cc);
    }
    scm.instanceMatrix.needsUpdate = true; if (scm.instanceColor) scm.instanceColor.needsUpdate = true;
    ctx.group.add(scm);
  }

  return mesh;
}

// ============================================================
// 4. TETRAPODS — concrete armour units (textured concrete), instanced and piled
// on the sea side of the wall (skips Chowpatty). TWO cast variants for variety:
//   0 = classic 4-legged tetrapod (diagonal legs).
//   1 = chunky 6-armed "jack/akmon" block (axial arms + a fatter core).
// Placements are collected once, then split into two InstancedMeshes (2 draw
// calls). Weathering via instanceColor (algae/wet lower in the pile, barnacle
// speckle). No shadows; build-time only (zero per-frame alloc).
// ============================================================
function makeTetrapodGeometry(variant) {
  const parts = [];
  const up = new THREE.Vector3(0, 1, 0);
  const q = new THREE.Quaternion();
  const m = new THREE.Matrix4();

  if (variant === 1) {
    // Chunky 6-armed jack: fat tapered arms along ±x/±y/±z + a big core.
    const armSrc = new THREE.CylinderGeometry(0.20, 0.34, 0.95, 6, 1);
    armSrc.translate(0, 0.475, 0);
    const arm = armSrc.toNonIndexed();
    armSrc.dispose();
    const dirs = [
      new THREE.Vector3(1, 0, 0), new THREE.Vector3(-1, 0, 0),
      new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, -1, 0),
      new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 0, -1),
    ];
    for (const d of dirs) {
      q.setFromUnitVectors(up, d);
      m.makeRotationFromQuaternion(q);
      parts.push(arm.clone().applyMatrix4(m));
    }
    arm.dispose();
    parts.push(new THREE.IcosahedronGeometry(0.42, 0));
  } else {
    // Classic tetrapod: four diagonal legs + a small core.
    const legSrc = new THREE.CylinderGeometry(0.13, 0.30, 1.05, 6, 1);
    legSrc.translate(0, 0.525, 0);
    const leg = legSrc.toNonIndexed();
    legSrc.dispose();
    const dirs = [
      new THREE.Vector3(1, 1, 1),
      new THREE.Vector3(-1, -1, 1),
      new THREE.Vector3(-1, 1, -1),
      new THREE.Vector3(1, -1, -1),
    ];
    for (const d of dirs) {
      q.setFromUnitVectors(up, d.clone().normalize());
      m.makeRotationFromQuaternion(q);
      parts.push(leg.clone().applyMatrix4(m));
    }
    leg.dispose();
    parts.push(new THREE.IcosahedronGeometry(0.30, 0));
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  // Pre-scale UVs so the shared concrete repeat (1/3) tiles ~2x per block.
  const uv = merged.attributes.uv;
  if (uv) {
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * 6.0, uv.getY(i) * 6.0);
    uv.needsUpdate = true;
  }
  return merged;
}

function buildTetrapods(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const count = [400, 1000, 2000, 3200][ti];
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;

  const mat = MumbaiMaterials.concrete();   // shared with the sea wall
  setRepeat(mat, 3.0);

  // ---- collect placements (build-time) then split by variant ----
  const A = [];   // classic 4-leg
  const B = [];   // chunky 6-arm jack
  let guard = 0;
  while (A.length + B.length < count && guard < count * 4) {
    guard++;
    const z = (rng() * 2 - 1) * half;
    const cx = layout.coastlineX(z);
    if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;   // no tetrapods on the beach
    if (Math.abs(z - gz) < GATEWAY_HALFW + 3) continue;      // keep the Gateway front clear
    const x = cx - (0.4 + rng() * 4.6);                      // wide apron, sea side
    const y = -0.5 + Math.pow(rng(), 1.6) * 1.7;            // low-biased stacking
    const rx = rng() * Math.PI, ry = rng() * Math.PI * 2, rz = rng() * Math.PI;
    let s = 0.6 + rng() * 1.35;                              // wider base size range
    if (rng() < 0.16) s *= 1.5;                              // occasional much larger blocks
    const sx = s * (0.82 + rng() * 0.4), sy = s * (0.7 + rng() * 0.62), sz = s * (0.82 + rng() * 0.4);
    const wet = Math.max(0, Math.min(1, (0.5 - y) / 1.3));
    const v = 0.78 + rng() * 0.42;
    const speck = rng() < 0.22 ? 0.82 : 1.0;                 // occasional barnacle/lichen speckle
    (rng() < 0.62 ? A : B).push({ x, y, z, rx, ry, rz, sx, sy, sz, wet, v: v * speck });
  }

  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const scl = new THREE.Vector3();
  const col = new THREE.Color();

  const buildVariant = (list, variant, name) => {
    if (!list.length) return;
    const mesh = new THREE.InstancedMesh(makeTetrapodGeometry(variant), mat, list.length);
    mesh.name = name;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      pos.set(o.x, o.y, o.z);
      eul.set(o.rx, o.ry, o.rz);
      quat.setFromEuler(eul);
      scl.set(o.sx, o.sy, o.sz);
      mtx.compose(pos, quat, scl);
      mesh.setMatrixAt(i, mtx);
      // weathering: lower blocks darker + greener (algae/wet); all vary slightly.
      const wet = o.wet, vv = o.v;
      col.setRGB(vv * (1.0 - 0.45 * wet), vv * (1.0 - 0.22 * wet), vv * 0.95 * (1.0 - 0.45 * wet));
      mesh.setColorAt(i, col);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    ctx.group.add(mesh);
  };

  buildVariant(A, 0, 'mumbaiTetrapods');
  buildVariant(B, 1, 'mumbaiTetrapodsJacks');
}

// ============================================================
// 4b. SEA-WALL TOE RIP-RAP (ROUND 4) — a graded layer of small angular rubble
// boulders nestled at the foot of the sea wall (sea side), among/below the big
// tetrapod armour. A breakwater's real bedding/filter layer; it breaks the
// uniform tetrapod field with finer-scale stone at the waterline. ONE instanced
// draw, flat-shaded, tide-darkened via instanceColor (adds ~0 texture memory).
// Skips Chowpatty + the Gateway front. MEDIUM+ (none on LOW). Build-time only.
// ============================================================
function buildSeaWallRubble(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const count = [0, 150, 260, 380][ti];
  if (count <= 0) return;
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;

  const rock = new THREE.IcosahedronGeometry(1, 0);
  rock.scale(1, 0.72, 1);
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.98, metalness: 0.0, flatShading: true, envMapIntensity: 0.7 });
  const mesh = new THREE.InstancedMesh(rock, mat, count);
  mesh.name = 'mumbaiSeaWallRubble';
  mesh.castShadow = false; mesh.receiveShadow = false; mesh.frustumCulled = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 6) {
    guard++;
    const z = (rng() * 2 - 1) * half;
    const cx = layout.coastlineX(z);
    if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;        // beach handled elsewhere
    if (Math.abs(z - gz) < GATEWAY_HALFW + 3) continue;          // keep the Gateway ghat clear
    const x = cx - (0.1 + rng() * 2.0);                          // hugging the wall toe (sea side)
    const y = -0.35 + rng() * 0.75;                              // around the waterline
    pos.set(x, y, z);
    eul.set(rng() * 0.5, rng() * Math.PI * 2, rng() * 0.5); quat.setFromEuler(eul);
    const s = 0.26 + Math.pow(rng(), 1.4) * 0.7;
    scl.set(s * (0.8 + rng() * 0.5), s * (0.6 + rng() * 0.5), s * (0.8 + rng() * 0.5));
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const wet = Math.max(0, Math.min(1, (0.35 - y) / 1.0));      // lower stones wetter/greener
    const v = 0.5 + rng() * 0.3;
    col.setRGB(v * (1 - 0.42 * wet), v * (1 - 0.24 * wet) + 0.05 * wet, v * (1 - 0.48 * wet));
    mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { rock.dispose(); mat.dispose(); return; }
  mesh.count = placed;
  mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// ============================================================
// 5. ARABIAN SEA — one animated water surface. MEDIUM/LOW: a single ShaderMaterial
// plane (fresnel sky reflection). HIGH/ULTRA: a TRUE planar reflection via the
// Reflector addon (mirrored scene render fed into the same water shader), with a
// safe fallback to the plain rich material if anything goes wrong (so MEDIUM and
// the build are never at risk). Waves are entirely per-fragment, so tessellation
// stays minimal on every tier.
// ============================================================
function seaUniforms(half, M, sunDir, planar) {
  return {
    uTime: { value: 0 },
    uReflStrength: { value: planar ? 0.92 : 0.5 },
    uCoastBaseX: { value: M.coastBaseX },
    uCoastArc: { value: M.coastArc },
    uHalf: { value: half },
    uWaterDeep: { value: new THREE.Color(0x07303d) },
    uWaterMid: { value: new THREE.Color(0x0d5566) },
    uWaterShallow: { value: new THREE.Color(0x2f9c8c) },
    uSkyHorizon: { value: new THREE.Color(0xcfe6f2) },
    uSkyZenith: { value: new THREE.Color(0x5396cf) },
    uSunDir: { value: sunDir },
    uSunColor: { value: new THREE.Color(0xfff6e2) },
    uFoamColor: { value: new THREE.Color(0xf4fbff) },
  };
}

function buildSea(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const rich = ti >= 2;                    // HIGH/ULTRA: 3 octaves + glitter + whitecaps + caustics
  const oct = [1, 2, 3, 3][ti];            // wave octaves: LOW 1, MEDIUM 2, HIGH/ULTRA 3

  const westEdge = -(half + 2000);
  const eastEdge = M.coastBaseX + 10;     // ~-30, east of every coastlineX
  const widthX = eastEdge - westEdge;
  const depthZ = (half + 2000) * 2;
  const centerX = (westEdge + eastEdge) * 0.5;
  const sunDir = new THREE.Vector3(-0.4, 0.72, 0.18).normalize();

  let mesh = null;
  let seaMat = null;

  // ---- HIGH/ULTRA: real planar reflection via Reflector (mirrored scene pass) ----
  if (rich) {
    try {
      const reflRes = ti >= 3 ? 1024 : 512;        // ULTRA sharper, HIGH leaner
      const reflMs = ti >= 3 ? 4 : 0;
      const foamTex = makeFoamTexture();
      const uniforms = Object.assign(seaUniforms(half, M, sunDir, true), {
        color: { value: null }, tDiffuse: { value: null }, textureMatrix: { value: null },
        uFoamTex: { value: foamTex },
      });
      const defs = '#define WATER_PLANAR 1\n#define WATER_RICH 1\n#define WAVE_OCT 3\n';
      // Plane stays in its native XY orientation (normal +Z) and is rotated via the
      // MESH transform so Reflector derives the +Y reflection plane correctly.
      const geom = new THREE.PlaneGeometry(widthX, depthZ, 1, 1);
      const reflector = new Reflector(geom, {
        textureWidth: reflRes,
        textureHeight: reflRes,
        clipBias: 0.0028,
        multisample: reflMs,
        color: 0xffffff,
        shader: { name: 'MumbaiSea', uniforms, vertexShader: defs + SEA_VS, fragmentShader: defs + SEA_FS },
      });
      reflector.rotation.x = -HALF_PI;
      reflector.position.set(centerX, 0, 0);
      reflector.material.fog = false;
      reflector.material.polygonOffset = true;
      reflector.material.polygonOffsetFactor = 1.0;
      reflector.material.polygonOffsetUnits = 1.0;
      mesh = reflector;
      seaMat = reflector.material;
    } catch (e) {
      console.warn('[mumbai] planar sea reflector unavailable, using plain water', e);
      mesh = null;
    }
  }

  // ---- MEDIUM/LOW (and the rich fallback): plain shader-plane water ----
  if (!mesh) {
    const segX = [4, 8, 36, 56][ti];
    const segZ = [6, 12, 52, 80][ti];
    const geom = new THREE.PlaneGeometry(widthX, depthZ, segX, segZ);
    geom.rotateX(-HALF_PI);
    geom.translate(centerX, 0, 0);

    const uniforms = seaUniforms(half, M, sunDir, false);
    uniforms.uReflStrength.value = rich ? 0.85 : 0.5;
    if (rich) uniforms.uFoamTex = { value: makeFoamTexture() };
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: SEA_VS, fragmentShader: SEA_FS, fog: false,
    });
    mat.defines = { WAVE_OCT: String(oct) };
    if (rich) mat.defines.WATER_RICH = '';   // glitter, whitecaps, caustics, ripple normal
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = 1.0;
    mat.polygonOffsetUnits = 1.0;
    mesh = new THREE.Mesh(geom, mat);
    seaMat = mat;
  }

  mesh.name = 'arabianSea';
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;            // huge surface + drives the Reflector update
  ctx.group.add(mesh);

  const uTime = seaMat.uniforms.uTime;
  ctx.addUpdater((dt, elapsed) => { uTime.value = elapsed; });

  return mesh;
}

// ============================================================
// 6. CHOWPATTY — sand beach patch (textured sand) + a few instanced boulders.
// ============================================================
function buildBeach(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const ch = layout.ZONES.chowpatty;
  const ti = tierIndex(ctx);
  const zSteps = [150, 240, 340, 440][ti];
  const inChow = (z, cx) => Math.hypot(cx - ch.x, z - ch.z) < ch.r;

  // Sand surface over the beach band (textured sand), laid on top of the paving.
  // Baked per-vertex colour gives the beach a lived-in read — a sea-washed dark
  // band at the waterline, a damp tide band above it, sun-bleached dune mottle
  // inland, and occasional trampled footpath scuffs — at ~0 texture-memory cost
  // (it rides the shared sand PBR maps via a dedicated vertexColors material; the
  // shared singleton has no vertex colours so we never mutate it).
  const ss = (a, b, x) => { const u = Math.max(0, Math.min(1, (x - a) / (b - a))); return u * u * (3 - 2 * u); };
  const sandColor = (x, z, t) => {
    const mott = (vHash(x * 0.9 + z * 1.7) + vHash(x * 2.7 - z * 1.1)) * 0.5;            // 0..1 fine dune mottle
    const broad = vHash(x * 0.11 + z * 0.09 + 2.3);                                       // large sun-bleached vs damp patches
    const wet = 1 - ss(0.0, 0.16, t);                                                     // sea-washed (dark) band
    const damp = (1 - ss(0.16, 0.32, t)) * (1 - wet);                                     // damp tide band above it
    const path = ss(0.62, 0.92, vHash(x * 0.33 + z * 0.27 + 5.1)) * ss(0.18, 0.85, t);    // trampled scuffs
    // high-tide WRACK line: a soft seaweed/debris strip at the damp/dry boundary
    // (broad enough to survive the ~4 m vertex spacing without aliasing).
    const wrackPos = 0.30 + (vHash(x * 0.5 + z * 0.4) - 0.5) * 0.05;
    const wd0 = t - wrackPos;
    const wrack = Math.exp(-(wd0 * wd0) / 0.008) * (0.45 + 0.55 * vHash(x * 1.7 + z * 2.3 + 9.0));
    let b = 1.0 + (mott - 0.5) * 0.14 + (broad - 0.5) * 0.10;                             // fine mottle + broad tonal patches
    b *= 1 - 0.12 * path;
    b *= 1 - 0.10 * wrack;                                                                // wrack line darkening
    const wd = wet * 0.42 + damp * 0.16;                                                  // wet darkening + cool tint
    const r = b * (1 - wd) * (1 - 0.02 * wrack);
    const g = b * (1 - wd * 0.92) * 0.99 * (1 + 0.03 * wrack);                            // wrack tints slightly green/brown
    const bl = b * (1 - wd * 0.78) * 0.95 * (1 - 0.05 * wrack);
    return [r, g, bl];
  };
  const geom = buildCoastRibbon(ctx, {
    inA: 0, inB: 50, inSteps: 12, yLift: 0.04, zSteps, includeFn: inChow, colorFn: sandColor,
  });
  if (geom) {
    const sandShared = MumbaiMaterials.sand();
    setRepeat(sandShared, 6.0);   // sand grain tiles ~ every 6 m (shared maps)
    const mat = new THREE.MeshStandardMaterial({
      map: sandShared.map, normalMap: sandShared.normalMap, roughnessMap: sandShared.roughnessMap,
      color: sandShared.color, roughness: sandShared.roughness, metalness: 0.0, vertexColors: true,
    });
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = -1.0;
    mat.polygonOffsetUnits = -1.0;
    const sand = new THREE.Mesh(geom, mat);
    sand.name = 'chowpattySand';
    sand.receiveShadow = true;
    sand.castShadow = false;
    ctx.group.add(sand);
  }

  // Wet-sand sheen strip at the waterline: reuses the shared sand maps but with a
  // darker, glossier (low-roughness) material so the sun + sky read as a wet tidal
  // zone. Thin ribbon, one extra draw — no full-screen cost.
  const wetGeo = buildCoastRibbon(ctx, { inA: 0, inB: 6.5, inSteps: 3, yLift: 0.06, zSteps, includeFn: inChow });
  if (wetGeo) {
    const sandMat = MumbaiMaterials.sand();
    const wetMat = new THREE.MeshStandardMaterial({
      map: sandMat.map, normalMap: sandMat.normalMap, roughnessMap: sandMat.roughnessMap,
      color: 0x7a6a4c, roughness: 0.42, metalness: 0.0,
    });
    wetMat.polygonOffset = true;
    wetMat.polygonOffsetFactor = -1.5;
    wetMat.polygonOffsetUnits = -1.5;
    const wet = new THREE.Mesh(wetGeo, wetMat);
    wet.name = 'chowpattyWetSand';
    wet.receiveShadow = true;
    wet.castShadow = false;
    ctx.group.add(wet);
  }

  // A few cheap instanced beach boulders (tier-gated; none on LOW).
  const count = [0, 22, 34, 46][ti];
  if (count <= 0) return;

  const rock = new THREE.IcosahedronGeometry(1, 0);
  rock.scale(1, 0.6, 1);
  const rmat = new THREE.MeshStandardMaterial({
    color: 0xffffff, roughness: 0.98, metalness: 0.0, flatShading: true, envMapIntensity: 0.6,
  });
  const mesh = new THREE.InstancedMesh(rock, rmat, count);
  mesh.name = 'chowpattyRocks';
  mesh.castShadow = false;
  mesh.receiveShadow = false;

  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const scl = new THREE.Vector3();
  const col = new THREE.Color();

  let placed = 0;
  let guard = 0;
  while (placed < count && guard < count * 8) {
    guard++;
    const ang = rng() * Math.PI * 2;
    const r = ch.r * (0.25 + rng() * 0.6);
    const x = ch.x + Math.cos(ang) * r;
    const z = ch.z + Math.sin(ang) * r;
    const cx = layout.coastlineX(z);
    const inl = x - cx;
    if (inl < 2 || inl > 50) continue;
    pos.set(x, layout.groundY(x, z) + 0.1, z);
    eul.set(rng() * 0.4, rng() * Math.PI * 2, rng() * 0.4);
    quat.setFromEuler(eul);
    const s = 0.6 + rng() * 1.3;
    scl.set(s, s * (0.7 + rng() * 0.4), s);
    mtx.compose(pos, quat, scl);
    mesh.setMatrixAt(placed, mtx);
    const wetRock = inl < 12 ? 0.62 : 1.0;
    const base = (0.30 + rng() * 0.22) * wetRock;
    col.setRGB(base * 1.05, base * 0.97, base * 0.82);
    mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { rock.dispose(); rmat.dispose(); return; }
  mesh.count = placed;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// ============================================================
// 7. GATEWAY OF INDIA WATERFRONT — broad stone ghat steps descending into the
// bay, a stone jetty/pier, mooring bollards + railings. Localized at
// ZONES.gateway; the sea wall + tetrapods skip this stretch. Instanced repeats;
// the (flat, walkable) jetty is registered as an obstacle so the player can
// stand on it out over the water.
// ============================================================
function buildGatewayWaterfront(ctx) {
  const { layout } = ctx;
  const ti = tierIndex(ctx);
  const gz = layout.ZONES.gateway.z;
  const HW = GATEWAY_HALFW;
  const paving = MumbaiMaterials.paving(); setRepeat(paving, 2.5);
  const concrete = MumbaiMaterials.concrete(); setRepeat(concrete, 3.0);
  const cxC = layout.coastlineX(gz);

  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const scl = new THREE.Vector3();
  const ident = new THREE.Quaternion();

  // ---- Ghat: broad stone steps descending into the bay (curve-following) ----
  const N = [8, 12, 16, 20][ti];          // steps down
  const S = [6, 10, 14, 18][ti];          // segments along the coast (follow the curve)
  const tread = 0.85, riser = 0.22, stepThk = 0.55, topY = 1.45;
  const segLen = (2 * HW) / S;
  const stepGeo = new THREE.BoxGeometry(tread, stepThk, segLen * 1.06);
  scaleUV(stepGeo, 3.0);
  const steps = new THREE.InstancedMesh(stepGeo, paving, N * S);
  steps.name = 'gatewaySteps';
  steps.receiveShadow = true;
  steps.castShadow = false;
  steps.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  scl.set(1, 1, 1);
  let si = 0;
  for (let i = 0; i < N; i++) {
    const y = topY - i * riser;
    for (let j = 0; j < S; j++) {
      const z = gz - HW + (j + 0.5) * segLen;
      const x = layout.coastlineX(z) - i * tread;   // descend WEST into the bay
      pos.set(x, y - stepThk * 0.5, z);
      mtx.compose(pos, ident, scl);
      steps.setMatrixAt(si++, mtx);
    }
  }
  steps.instanceMatrix.needsUpdate = true;
  ctx.group.add(steps);

  // ---- Stone jetty / pier extending into the bay (one box) ----
  const jettyLen = 26, jettyW = 8, jettyTop = 1.3, jettyBot = -0.6;
  const jx1 = cxC + 2;                     // east end overlaps the shore
  const jx0 = jx1 - jettyLen;              // west end out in the bay
  const deckGeo = new THREE.BoxGeometry(jettyLen, jettyTop - jettyBot, jettyW);
  scaleUV(deckGeo, 6.0);
  const deck = new THREE.Mesh(deckGeo, concrete);
  deck.name = 'gatewayJetty';
  deck.position.set((jx0 + jx1) / 2, (jettyTop + jettyBot) / 2, gz);
  deck.receiveShadow = true;
  deck.castShadow = false;
  ctx.group.add(deck);
  // Walkable pier -> register so the player can stand on it over the water.
  ctx.registerObstacle({
    type: 'aabb', x0: jx0 - 0.5, x1: jx1 + 0.5,
    z0: gz - jettyW / 2 - 0.5, z1: gz + jettyW / 2 + 0.5, top: jettyTop,
  });

  // ---- Bollards + railing posts (one instanced cylinder) + rails (instanced box) ----
  const postR = 0.09, postH = 1.05, bollR = 0.24, bollH = 0.85;
  const cylGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1);
  scaleUV(cylGeo, 2.0);
  const railGeo = new THREE.BoxGeometry(0.06, 0.06, 1);
  scaleUV(railGeo, 2.0);
  const doRails = ti >= 1;                 // skip rails on LOW (one fewer draw)

  const posts = [];
  const rails = [];
  const addRun = (pts, baseY) => {
    for (let k = 0; k < pts.length; k++) posts.push({ x: pts[k].x, y: baseY, z: pts[k].z, r: postR, h: postH });
    if (!doRails) return;
    for (let k = 0; k < pts.length - 1; k++) {
      const a = pts[k], b = pts[k + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const len = Math.hypot(dx, dz);
      if (len > 0.01) rails.push({ x: (a.x + b.x) / 2, y: baseY + postH * 0.82, z: (a.z + b.z) / 2, len, ang: Math.atan2(dx, dz) });
    }
  };

  // Plaza-front railing (follows the curve, just inland of the top step).
  const FN = [6, 9, 12, 14][ti];
  const frontPts = [];
  for (let k = 0; k <= FN; k++) {
    const z = gz - HW + (2 * HW) * (k / FN);
    frontPts.push({ x: layout.coastlineX(z) + 1.2, z });
  }
  addRun(frontPts, topY + 0.05);

  // Jetty side railings (straight).
  const JN = [3, 5, 7, 9][ti];
  const leftPts = [], rightPts = [];
  for (let k = 0; k <= JN; k++) {
    const x = jx0 + (jx1 - jx0) * (k / JN);
    leftPts.push({ x, z: gz - jettyW / 2 });
    rightPts.push({ x, z: gz + jettyW / 2 });
  }
  addRun(leftPts, jettyTop);
  addRun(rightPts, jettyTop);

  // Mooring bollards along the water edge + jetty end (fat/short; same cylinder).
  const BN = [4, 6, 8, 10][ti];
  for (let k = 0; k <= BN; k++) {
    const z = gz - HW + (2 * HW) * (k / BN);
    posts.push({ x: layout.coastlineX(z) - 0.4, y: topY, z, r: bollR, h: bollH });
  }
  posts.push({ x: jx0 + 0.7, y: jettyTop, z: gz - jettyW / 2 + 0.7, r: bollR, h: bollH });
  posts.push({ x: jx0 + 0.7, y: jettyTop, z: gz + jettyW / 2 - 0.7, r: bollR, h: bollH });

  const cyl = new THREE.InstancedMesh(cylGeo, concrete, posts.length);
  cyl.name = 'gatewayPosts';
  cyl.receiveShadow = true;
  cyl.castShadow = false;
  for (let k = 0; k < posts.length; k++) {
    const p = posts[k];
    pos.set(p.x, p.y + p.h * 0.5, p.z);
    scl.set(p.r, p.h, p.r);
    mtx.compose(pos, ident, scl);
    cyl.setMatrixAt(k, mtx);
  }
  cyl.instanceMatrix.needsUpdate = true;
  ctx.group.add(cyl);

  if (doRails && rails.length) {
    const railMesh = new THREE.InstancedMesh(railGeo, concrete, rails.length);
    railMesh.name = 'gatewayRails';
    railMesh.receiveShadow = true;
    railMesh.castShadow = false;
    for (let k = 0; k < rails.length; k++) {
      const r = rails[k];
      pos.set(r.x, r.y, r.z);
      eul.set(0, r.ang, 0); quat.setFromEuler(eul);
      scl.set(1, 1, r.len);
      mtx.compose(pos, quat, scl);
      railMesh.setMatrixAt(k, mtx);
    }
    railMesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(railMesh);
  }

  // ---- ceremonial mooring CHAINS swagged between the water-edge bollards along
  // the ghat (HIGH/ULTRA only; one instanced draw). Two segments per gap give a
  // shallow catenary droop. Dark-iron vertex-light material -> ~0 texture memory. ----
  if (ti >= 2) {
    const linkPts = [];
    for (let k = 0; k <= BN; k++) {
      const z = gz - HW + (2 * HW) * (k / BN);
      linkPts.push({ x: layout.coastlineX(z) - 0.4, y: topY + bollH - 0.16, z });
    }
    if (linkPts.length >= 2) {
      const links = [];
      const sag = 0.5;
      for (let k = 0; k < linkPts.length - 1; k++) {
        const a = linkPts[k], b = linkPts[k + 1];
        const mx = (a.x + b.x) * 0.5, mz = (a.z + b.z) * 0.5, my = (a.y + b.y) * 0.5 - sag;
        links.push([a.x, a.y, a.z, mx, my, mz]);
        links.push([mx, my, mz, b.x, b.y, b.z]);
      }
      const chainGeo = new THREE.CylinderGeometry(0.03, 0.03, 1, 5);
      const chainMat = new THREE.MeshStandardMaterial({ color: 0x33363a, roughness: 0.6, metalness: 0.5 });
      const chains = new THREE.InstancedMesh(chainGeo, chainMat, links.length);
      chains.name = 'gatewayMooringChains'; chains.castShadow = false; chains.receiveShadow = false; chains.frustumCulled = false;
      chains.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const yUp = new THREE.Vector3(0, 1, 0), dir = new THREE.Vector3();
      for (let k = 0; k < links.length; k++) {
        const L = links[k];
        dir.set(L[3] - L[0], L[4] - L[1], L[5] - L[2]); const len = dir.length() || 1e-3; dir.multiplyScalar(1 / len);
        quat.setFromUnitVectors(yUp, dir);
        pos.set((L[0] + L[3]) * 0.5, (L[1] + L[4]) * 0.5, (L[2] + L[5]) * 0.5); scl.set(1, len, 1);
        mtx.compose(pos, quat, scl); chains.setMatrixAt(k, mtx);
      }
      chains.instanceMatrix.needsUpdate = true;
      ctx.group.add(chains);
    }
  }
}

// ============================================================
// 7b. PROMENADE FURNITURE — the Marine Drive cast-iron twin lamp standards + the
// sea-facing benches that line the promenade. Each is ONE merged, vertex-coloured
// geometry instanced along the curved coast (2 draw calls total), skipping
// Chowpatty + the Gateway front. NONE on LOW; tasteful density on MEDIUM, denser
// on HIGH/ULTRA. Visual only (thin posts -> not registered as obstacles so the
// O(n) obstacle sampler stays cheap). Build-time only — zero per-frame alloc.
// ============================================================
function paintGeo(geo, hex) {
  const g = geo.index ? geo.toNonIndexed() : geo;
  const c = new THREE.Color(hex);
  const n = g.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

// Twin-lantern Art Deco lamp post (~4.5 m), feet at y=0, arms along x.
function makeLampGeometry() {
  const DK = 0x223229, BASE = 0x1a261f, GLASS = 0xeaeccf, CAP = 0x161d18;
  const parts = [];
  let g;
  g = new THREE.CylinderGeometry(0.30, 0.38, 0.55, 8); g.translate(0, 0.27, 0); parts.push(paintGeo(g, BASE));
  g = new THREE.CylinderGeometry(0.20, 0.28, 0.5, 8); g.translate(0, 0.7, 0); parts.push(paintGeo(g, DK));
  g = new THREE.CylinderGeometry(0.11, 0.15, 3.1, 8); g.translate(0, 2.45, 0); parts.push(paintGeo(g, DK));
  g = new THREE.CylinderGeometry(0.17, 0.17, 0.22, 8); g.translate(0, 3.95, 0); parts.push(paintGeo(g, DK));
  g = new THREE.BoxGeometry(1.7, 0.09, 0.09); g.translate(0, 4.05, 0); parts.push(paintGeo(g, DK));
  for (const sx of [-1, 1]) {
    const ax = sx * 0.72;
    g = new THREE.CylinderGeometry(0.02, 0.02, 0.3, 4); g.translate(ax, 4.2, 0); parts.push(paintGeo(g, DK));
    g = new THREE.BoxGeometry(0.26, 0.42, 0.26); g.translate(ax, 4.0, 0); parts.push(paintGeo(g, GLASS));
    g = new THREE.ConeGeometry(0.22, 0.24, 4); g.translate(ax, 4.33, 0); parts.push(paintGeo(g, CAP));
    g = new THREE.BoxGeometry(0.28, 0.06, 0.28); g.translate(ax, 3.78, 0); parts.push(paintGeo(g, CAP));
  }
  g = new THREE.ConeGeometry(0.1, 0.4, 6); g.translate(0, 4.3, 0); parts.push(paintGeo(g, DK));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// Promenade bench (~1.8 m wide), facing +z (rotated to face the sea per-instance).
function makeBenchGeometry() {
  const WOOD = 0x6b4a2b, WOOD2 = 0x7a572f, IRON = 0x20251f;
  const parts = [];
  let g;
  for (let s = 0; s < 3; s++) { g = new THREE.BoxGeometry(1.8, 0.06, 0.12); g.translate(0, 0.45, 0.16 - s * 0.15); parts.push(paintGeo(g, s % 2 ? WOOD2 : WOOD)); }
  for (let s = 0; s < 3; s++) { g = new THREE.BoxGeometry(1.8, 0.12, 0.05); g.translate(0, 0.62 + s * 0.16, -0.2); parts.push(paintGeo(g, s % 2 ? WOOD2 : WOOD)); }
  for (const sx of [-1, 1]) {
    g = new THREE.BoxGeometry(0.08, 0.45, 0.5); g.translate(sx * 0.8, 0.22, 0.0); parts.push(paintGeo(g, IRON));
    g = new THREE.BoxGeometry(0.08, 0.55, 0.05); g.translate(sx * 0.8, 0.72, -0.2); parts.push(paintGeo(g, IRON));
    // cast-iron armrest: a top bar (front->back) on a short front post — fills the
    // bench's end profile so it reads as a real promenade seat, not a slab.
    g = new THREE.BoxGeometry(0.07, 0.06, 0.6); g.translate(sx * 0.86, 0.72, -0.02); parts.push(paintGeo(g, IRON));
    g = new THREE.BoxGeometry(0.06, 0.3, 0.06); g.translate(sx * 0.86, 0.57, 0.17); parts.push(paintGeo(g, IRON));
  }
  const merged = mergeGuarded(parts);   // guarded merge (parts are index-consistent)
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// Municipal litter bin on a short stem (~1.3 m): dark-green drum + rim hood.
function makeLitterBinGeometry() {
  const BODY = 0x2f6b53, RIM = 0x18201b, FOOT = 0x33373a;
  const parts = []; let g;
  g = new THREE.CylinderGeometry(0.06, 0.06, 0.55, 6); g.translate(0, 0.28, 0); parts.push(paintGeo(g, FOOT));      // post
  g = new THREE.CylinderGeometry(0.27, 0.23, 0.62, 10); g.translate(0, 0.86, 0); parts.push(paintGeo(g, BODY));     // drum
  g = new THREE.TorusGeometry(0.28, 0.035, 6, 12); g.rotateX(HALF_PI); g.translate(0, 1.18, 0); parts.push(paintGeo(g, RIM)); // rim
  g = new THREE.CylinderGeometry(0.2, 0.27, 0.18, 10); g.translate(0, 1.28, 0); parts.push(paintGeo(g, RIM));       // hood
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// Coin-operated seaside TELESCOPE / tower viewer (~1.6 m), barrel angled up toward
// the sea (-x). The classic Marine Drive sunset prop. Vertex-coloured blue.
function makeTelescopeGeometry() {
  const BODY = 0x2a5fa0, DK = 0x14171c, MET = 0x9aa0a6;
  const parts = []; let g;
  g = new THREE.CylinderGeometry(0.12, 0.19, 1.2, 8); g.translate(0, 0.6, 0); parts.push(paintGeo(g, BODY));        // pedestal
  g = new THREE.BoxGeometry(0.34, 0.32, 0.32); g.translate(0, 1.26, 0); parts.push(paintGeo(g, BODY));              // yoke head
  g = new THREE.CylinderGeometry(0.1, 0.13, 0.85, 8); g.rotateZ(HALF_PI * 0.72); g.translate(-0.3, 1.44, 0); parts.push(paintGeo(g, BODY)); // barrel (tilted toward sea)
  g = new THREE.CylinderGeometry(0.14, 0.12, 0.08, 8); g.rotateZ(HALF_PI * 0.72); g.translate(-0.62, 1.58, 0); parts.push(paintGeo(g, DK)); // objective hood
  g = new THREE.CylinderGeometry(0.07, 0.07, 0.14, 8); g.rotateZ(HALF_PI * 0.72); g.translate(0.16, 1.12, 0); parts.push(paintGeo(g, DK)); // eyepiece
  g = new THREE.BoxGeometry(0.08, 0.46, 0.08); g.translate(0.2, 1.0, 0); parts.push(paintGeo(g, MET));              // handle
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

function buildPromenadeFurniture(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                   // none on LOW
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;
  const skip = (z, cx) => (Math.hypot(cx - ch.x, z - ch.z) < ch.r) || (Math.abs(z - gz) < GATEWAY_HALFW + 4);

  const lampStep = [0, 15, 11, 8.5][ti];                // metres between lamp posts
  const lamps = [];
  const benches = [];
  const bins = [];                                      // municipal litter bins (MEDIUM+)
  const scopes = [];                                    // coin telescopes (HIGH/ULTRA)
  let idx = 0;
  for (let z = -half + 6; z <= half - 6; z += lampStep) {
    const cx = layout.coastlineX(z);
    if (skip(z, cx)) { idx++; continue; }
    lamps.push({ x: cx + 1.5, z });                     // just inland of the coping
    if (idx % 2 === 0) benches.push({ x: cx + 4.2, z }); // a bench every other lamp gap
    if (idx % 4 === 1) bins.push({ x: cx + 2.7, z: z + 1.0 }); // a bin every ~4th gap
    if (ti >= 2 && idx % 6 === 3) scopes.push({ x: cx + 0.7, z }); // telescopes at the coping (HIGH+)
    idx++;
  }

  const mtx = new THREE.Matrix4();
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const eul = new THREE.Euler();
  const one = new THREE.Vector3(1, 1, 1);
  const ident = new THREE.Quaternion();
  const col = new THREE.Color();

  if (lamps.length) {
    const lampMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.55, envMapIntensity: 1.0 });
    const lm = new THREE.InstancedMesh(makeLampGeometry(), lampMat, lamps.length);
    lm.name = 'marineDriveLamps';
    lm.castShadow = false; lm.receiveShadow = false;
    lm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < lamps.length; i++) {
      const p = lamps[i];
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, ident, one);
      lm.setMatrixAt(i, mtx);
      const lv = 0.9 + vHash(i * 1.93 + 0.11) * 0.16;   // subtle weathered cast-iron value variation
      col.setRGB(lv, lv, lv * 0.99); lm.setColorAt(i, col);
    }
    lm.instanceMatrix.needsUpdate = true;
    if (lm.instanceColor) lm.instanceColor.needsUpdate = true;
    ctx.group.add(lm);
  }

  if (benches.length) {
    const benchMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, metalness: 0.1 });
    const bm = new THREE.InstancedMesh(makeBenchGeometry(), benchMat, benches.length);
    bm.name = 'marineDriveBenches';
    bm.castShadow = false; bm.receiveShadow = false;
    bm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < benches.length; i++) {
      const p = benches[i];
      // Face the sea (seaward ~ -x), tilted to follow the coastline tangent so
      // benches sit square to the curved promenade edge.
      const zz = Math.max(-1, Math.min(1, p.z / half)) * HALF_PI;
      const tangent = M.coastArc * Math.sin(zz) * HALF_PI / half;   // d(coastlineX)/dz
      const yaw = -HALF_PI + Math.atan(tangent);
      eul.set(0, yaw, 0); quat.setFromEuler(eul);
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, quat, one);
      bm.setMatrixAt(i, mtx);
      const h = vHash(i * 1.7 + 0.37);                  // warm wood-tone + light/shade variety
      const v = 0.9 + h * 0.18;
      col.setRGB(v * (1.0 + 0.06 * (h - 0.5)), v * (0.99 - 0.04 * h), v * (0.94 - 0.06 * h));
      bm.setColorAt(i, col);
    }
    bm.instanceMatrix.needsUpdate = true;
    if (bm.instanceColor) bm.instanceColor.needsUpdate = true;
    ctx.group.add(bm);
  }

  // ---- municipal litter bins (MEDIUM+; one instanced draw) ----
  if (bins.length) {
    const binMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.35 });
    const km = new THREE.InstancedMesh(makeLitterBinGeometry(), binMat, bins.length);
    km.name = 'marineDriveBins'; km.castShadow = false; km.receiveShadow = false;
    km.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < bins.length; i++) {
      const p = bins[i];
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, ident, one);
      km.setMatrixAt(i, mtx);
      const v = 0.9 + vHash(i * 2.11 + 1.7) * 0.16;     // subtle municipal-green wear variation
      col.setRGB(v * 0.97, v, v * 0.96); km.setColorAt(i, col);
    }
    km.instanceMatrix.needsUpdate = true;
    if (km.instanceColor) km.instanceColor.needsUpdate = true;
    ctx.group.add(km);
  }

  // ---- coin-operated telescopes facing the sea (HIGH/ULTRA; one instanced draw) ----
  if (scopes.length) {
    const scopeMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.5, envMapIntensity: 1.1 });
    const sm = new THREE.InstancedMesh(makeTelescopeGeometry(), scopeMat, scopes.length);
    sm.name = 'marineDriveTelescopes'; sm.castShadow = false; sm.receiveShadow = false;
    sm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < scopes.length; i++) {
      const p = scopes[i];
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, ident, one);
      sm.setMatrixAt(i, mtx);
      const h = vHash(i * 2.57 + 4.2);                  // blue / teal / steel coin-scope variety
      col.setRGB(0.82 + 0.5 * h, 0.96 + 0.1 * h, 1.04 - 0.2 * h); sm.setColorAt(i, col);
    }
    sm.instanceMatrix.needsUpdate = true;
    if (sm.instanceColor) sm.instanceColor.needsUpdate = true;
    ctx.group.add(sm);
  }
}

// ============================================================
// 7c. WATERFRONT REALISM (ROUND 3) — GEOMETRY + BAKED VERTEX COLOUR ONLY, so it
// adds ~0 procedural-texture memory and ships from MEDIUM up under the texture
// ceiling. Three instanced, build-time-only passes (no updaters -> zero per-frame
// alloc):
//   - mooring DOLPHINS: weathered timber pile clusters rising from the bay (the
//     iconic harbour mooring posts), with a tide/algae gradient baked per vertex.
//   - promenade LIFE-BUOY posts: the orange ring-on-a-board safety stands that
//     punctuate Marine Drive (a recognisable splash of safety orange) — MEDIUM+.
//   - heritage DRINKING FOUNTAINS (piao): HIGH/ULTRA-only (sparser + richer).
// All merges route through mergeGuarded (one normalised index state) so a mixed
// indexed/non-indexed group can never return null and crash the build.
// ============================================================

// Guarded merge for THIS module's round-3 props. terrainSea's other merges pass
// index-consistent groups; this normalises index state first so new mixed groups
// can never return null -> downstream crash. (Named distinctly from the imported
// `mergeGeometries` to avoid shadowing it.)
function mergeGuarded(parts) {
  const group = (parts || []).filter((g) => g && g.attributes && g.attributes.position);
  if (group.length === 0) return new THREE.BufferGeometry();
  let anyIndexed = false, anyNon = false;
  for (let i = 0; i < group.length; i++) { if (group[i].index !== null) anyIndexed = true; else anyNon = true; }
  let norm = (anyIndexed && anyNon) ? group.map((g) => (g.index !== null ? g.toNonIndexed() : g)) : group;
  let merged = mergeGeometries(norm, false);
  if (!merged) { norm = norm.map((g) => (g.index !== null ? g.toNonIndexed() : g)); merged = mergeGeometries(norm, false); }
  if (!merged) { console.warn('[mumbai/terrainSea] mergeGuarded: incompatible group; using first part.'); merged = norm[0]; }
  return merged;
}

// Oriented cylinder between two points (build-time; for splayed mooring piles).
function pileBetween(ax, ay, az, bx, by, bz, r0, r1) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-3;
  const g = new THREE.CylinderGeometry(r1, r0, len, 6);
  g.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / len, dy / len, dz / len));
  g.applyQuaternion(q); g.translate(ax, ay, az);
  return g;
}

// A mooring dolphin: 4-5 timber piles splayed at the seabed, converging + lashed
// near the top, with a tide-line/algae gradient baked into the vertex colour
// (dark, green, wet low; bleached timber up). Local y=0 ~ sea level.
function makeMooringDolphinGeometry(rng) {
  const parts = [];
  const N = 4 + (rng() < 0.5 ? 1 : 0);
  const top = 2.7, bottom = -1.6, splay = 0.7, topR = 0.16;
  const tidePaint = (g) => {
    const pos = g.attributes.position, n = pos.count, arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const y = pos.getY(i);
      const wet = Math.max(0, Math.min(1, (0.5 - y) / 1.8));        // 1 low (sea-washed) -> 0 up top
      const r = 0.46 * (1 - 0.5 * wet);
      const gg = 0.37 * (1 - 0.12 * wet) + 0.06 * wet;             // algae green tint when wet
      const b = 0.26 * (1 - 0.55 * wet);
      arr[i * 3] = r; arr[i * 3 + 1] = gg; arr[i * 3 + 2] = b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
    return g;
  };
  for (let k = 0; k < N; k++) {
    const a = (k / N) * Math.PI * 2 + rng() * 0.4;
    const bx = Math.cos(a) * splay, bz = Math.sin(a) * splay;
    const tx = Math.cos(a) * topR * 1.2, tz = Math.sin(a) * topR * 1.2;
    parts.push(tidePaint(pileBetween(bx, bottom, bz, tx, top, tz, 0.17, 0.12)));
  }
  const band = new THREE.TorusGeometry(0.3, 0.05, 5, 10); band.rotateX(HALF_PI); band.translate(0, top - 0.45, 0); parts.push(tidePaint(band));
  const cap = new THREE.CylinderGeometry(0.34, 0.3, 0.16, 8); cap.translate(0, top + 0.05, 0); parts.push(tidePaint(cap));
  return mergeGuarded(parts);
}

function buildMooringDolphins(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  const count = [0, 9, 15, 22][ti];
  if (count <= 0) return;
  const ch = layout.ZONES.chowpatty;

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.85 });
  const mesh = new THREE.InstancedMesh(makeMooringDolphinGeometry(rng), mat, count);
  mesh.name = 'mumbaiMooringDolphins';
  mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 10) {
    guard++;
    const z = (rng() * 2 - 1) * half * 0.92;
    const cx = layout.coastlineX(z);
    if (Math.hypot(cx - ch.x, z - ch.z) < ch.r * 0.7) continue;     // not out on the beach
    const x = cx - (5 + rng() * 26);                                // out in the bay, sea side
    pos.set(x, 0, z);                                               // local y=0 == sea level
    eul.set(0, rng() * Math.PI * 2, 0); quat.setFromEuler(eul);
    const s = 0.85 + rng() * 0.7; scl.set(s, 0.9 + rng() * 0.5, s);
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const v = 0.82 + rng() * 0.3; col.setRGB(v, v, v * 0.97); mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { mesh.geometry.dispose(); mat.dispose(); return; }
  mesh.count = placed;
  mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// Promenade life-buoy safety post: white/red post + backing board + orange ring.
function makeLifebuoyGeometry() {
  const WHITE = 0xedeeec, RED = 0xd5392b, ORANGE = 0xff6a1a, DK = 0x2a2d31;
  const parts = [];
  parts.push(paintGeo(new THREE.CylinderGeometry(0.06, 0.08, 1.4, 8).translate(0, 0.7, 0), WHITE));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.065, 0.065, 0.16, 8).translate(0, 1.02, 0), RED));
  parts.push(paintGeo(new THREE.BoxGeometry(0.82, 0.82, 0.05).translate(0, 1.4, -0.06), WHITE));
  parts.push(paintGeo(new THREE.BoxGeometry(0.86, 0.1, 0.06).translate(0, 1.78, -0.06), RED));
  parts.push(paintGeo(new THREE.TorusGeometry(0.32, 0.1, 6, 16).translate(0, 1.4, 0.02), ORANGE));
  parts.push(paintGeo(new THREE.BoxGeometry(0.1, 0.1, 0.18).translate(0, 1.4, -0.03), DK));
  return mergeGuarded(parts);
}

// Heritage drinking fountain (piao): octagonal base + pedestal + basin + a small
// domed canopy on four posts + gold finial. Vertex-coloured buff stone.
function makeDrinkingFountainGeometry() {
  const STONE = 0xd8cdb0, STONE2 = 0xc6b994, WATER = 0x9fb8c8, GOLD = 0xc9a23a;
  const parts = [];
  parts.push(paintGeo(new THREE.CylinderGeometry(0.85, 1.0, 0.4, 8).translate(0, 0.2, 0), STONE2));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.46, 0.58, 1.0, 8).translate(0, 0.9, 0), STONE));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.72, 0.5, 0.34, 8).translate(0, 1.5, 0), STONE2));
  parts.push(paintGeo(new THREE.CylinderGeometry(0.55, 0.55, 0.1, 8).translate(0, 1.55, 0), WATER));
  for (let k = 0; k < 4; k++) { const a = k * HALF_PI + HALF_PI * 0.5; parts.push(paintGeo(new THREE.CylinderGeometry(0.07, 0.07, 1.7, 6).translate(Math.cos(a) * 0.64, 2.45, Math.sin(a) * 0.64), STONE)); }
  parts.push(paintGeo(new THREE.CylinderGeometry(0.86, 0.92, 0.2, 8).translate(0, 3.35, 0), STONE2));
  parts.push(paintGeo(new THREE.SphereGeometry(0.7, 10, 6, 0, Math.PI * 2, 0, Math.PI * 0.5).translate(0, 3.45, 0), STONE));
  parts.push(paintGeo(new THREE.ConeGeometry(0.12, 0.5, 8).translate(0, 4.3, 0), GOLD));
  return mergeGuarded(parts);
}

function buildPromenadeSafety(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                              // none on LOW
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;
  const skip = (z, cx) => (Math.hypot(cx - ch.x, z - ch.z) < ch.r) || (Math.abs(z - gz) < GATEWAY_HALFW + 4);

  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), one = new THREE.Vector3(1, 1, 1), col = new THREE.Color();

  // --- life-buoy posts spaced along the sea edge of the promenade (MEDIUM+) ---
  const buoyStep = [0, 110, 85, 70][ti];
  const buoys = [];
  for (let z = -half + 20; z <= half - 20; z += buoyStep) {
    const cx = layout.coastlineX(z);
    if (skip(z, cx)) continue;
    buoys.push({ x: cx + 1.1, z });
  }
  if (buoys.length) {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.62, metalness: 0.08 });
    const mesh = new THREE.InstancedMesh(makeLifebuoyGeometry(), mat, buoys.length);
    mesh.name = 'mumbaiLifebuoys'; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < buoys.length; i++) {
      const p = buoys[i];
      eul.set(0, -HALF_PI, 0); quat.setFromEuler(eul);             // ring faces the sea (-x)
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, quat, one); mesh.setMatrixAt(i, mtx);
    }
    mesh.instanceMatrix.needsUpdate = true;
    ctx.group.add(mesh);
  }

  // --- heritage drinking fountains (piao) — HIGH/ULTRA only (sparser, richer) ---
  if (ti < 2) return;
  const fStep = ti >= 3 ? 150 : 230;
  const founts = [];
  for (let z = -half + 60; z <= half - 60; z += fStep) {
    const cx = layout.coastlineX(z);
    if (skip(z, cx)) continue;
    founts.push({ x: cx + 5.5, z });
  }
  if (founts.length) {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.6, metalness: 0.04, envMapIntensity: 1.05 });
    const mesh = new THREE.InstancedMesh(makeDrinkingFountainGeometry(), mat, founts.length);
    mesh.name = 'mumbaiDrinkingFountains'; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    for (let i = 0; i < founts.length; i++) {
      const p = founts[i];
      eul.set(0, rng() * Math.PI * 2, 0); quat.setFromEuler(eul);
      pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
      mtx.compose(pos, quat, one); mesh.setMatrixAt(i, mtx);
      const v = 0.92 + vHash(i * 1.61 + 2.3) * 0.14;    // subtle weathered buff-stone tone variation
      col.setRGB(v * 1.02, v, v * 0.95); mesh.setColorAt(i, col);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    ctx.group.add(mesh);
  }
}

// ============================================================
// 7d. MARINE DRIVE SEA-RAILING — the iconic slim tubular railing running along the
// sea-facing parapet coping (the rail people lean on at sunset; the "Queen's
// Necklace" promenade edge). TWO instanced draws: posts (one instanced cylinder,
// +ball finial on HIGH/ULTRA) and a two-bar rail unit stretched along each post
// gap and oriented to the coastline tangent. It rides the EXACT coping-crest
// curve that buildSeaWall bakes, and skips Chowpatty + the Gateway front exactly
// like the wall. Dark cast-iron MeshStandardMaterial (NO maps -> 0 texture mem).
// NONE on LOW. Build-time only; thin -> not registered as obstacles. Runs break
// cleanly across the skipped zones (no rail bridges the beach/ghat).
// ============================================================
function makeRailPostGeometry(withFinial) {
  const parts = [];
  const shaft = new THREE.CylinderGeometry(0.045, 0.052, 0.92, 7, 1); shaft.translate(0, 0.46, 0);
  parts.push(shaft);
  const collar = new THREE.CylinderGeometry(0.062, 0.062, 0.05, 7, 1); collar.translate(0, 0.5, 0);   // mid collar
  parts.push(collar);
  if (withFinial) { const f = new THREE.SphereGeometry(0.07, 8, 6); f.translate(0, 0.95, 0); parts.push(f); }
  return mergeGuarded(parts);
}
function makeRailUnitGeometry() {
  // two horizontal bars spanning unit length along +z (scaled per gap downstream).
  const top = new THREE.CylinderGeometry(0.034, 0.034, 1, 6, 1); top.rotateX(HALF_PI); top.translate(0, 0.86, 0.5);
  const mid = new THREE.CylinderGeometry(0.026, 0.026, 1, 6, 1); mid.rotateX(HALF_PI); mid.translate(0, 0.5, 0.5);
  return mergeGuarded([top, mid]);
}
function buildPromenadeRailing(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                          // none on LOW
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;
  const step = [0, 3.6, 2.9, 2.4][ti];
  const skip = (z, cx) => (Math.hypot(cx - ch.x, z - ch.z) < ch.r) || (Math.abs(z - gz) < GATEWAY_HALFW);
  // EXACT coping crest curve from buildSeaWall: topY + weathered wobble + 0.12.
  const copingY = (z) => (M.landHeight + M.seawallHeight) + Math.sin(z * 0.6) * 0.10 + Math.sin(z * 0.17 + 1.3) * 0.06 + 0.12;

  const pts = [];
  for (let z = -half + 4; z <= half - 4; z += step) {
    const cx = layout.coastlineX(z);
    if (skip(z, cx)) { pts.push(null); continue; }             // null = a break in the run
    pts.push({ x: cx + 0.2, y: copingY(z), z });               // sit on the coping centre
  }
  const solid = pts.filter((p) => p);
  if (solid.length < 2) return;

  const ironMat = new THREE.MeshStandardMaterial({ color: 0x2b302c, roughness: 0.5, metalness: 0.55, envMapIntensity: 1.0 });
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), ident = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);

  // ---- posts (one instanced cylinder) ----
  const postMesh = new THREE.InstancedMesh(makeRailPostGeometry(ti >= 2), ironMat, solid.length);
  postMesh.name = 'marineDriveRailingPosts'; postMesh.castShadow = false; postMesh.receiveShadow = false;
  postMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  for (let i = 0; i < solid.length; i++) { const p = solid[i]; pos.set(p.x, p.y, p.z); mtx.compose(pos, ident, one); postMesh.setMatrixAt(i, mtx); }
  postMesh.instanceMatrix.needsUpdate = true;
  ctx.group.add(postMesh);

  // ---- rails (one stretched two-bar unit per adjacent in-run gap) ----
  const railUnit = makeRailUnitGeometry();
  const railMesh = new THREE.InstancedMesh(railUnit, ironMat, pts.length);
  railMesh.name = 'marineDriveRailingRails'; railMesh.castShadow = false; railMesh.receiveShadow = false;
  railMesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const zAxis = new THREE.Vector3(0, 0, 1), dir = new THREE.Vector3(), sc = new THREE.Vector3();
  let rc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    if (!a || !b) continue;                                    // don't bridge a skipped zone
    const dxz = Math.hypot(b.x - a.x, b.z - a.z);
    dir.set(b.x - a.x, 0, b.z - a.z).normalize();
    quat.setFromUnitVectors(zAxis, dir);
    pos.set(a.x, a.y, a.z); sc.set(1, 1, dxz);
    mtx.compose(pos, quat, sc); railMesh.setMatrixAt(rc++, mtx);
  }
  if (rc === 0) { railUnit.dispose(); return; }
  railMesh.count = rc;
  railMesh.instanceMatrix.needsUpdate = true;
  ctx.group.add(railMesh);
}

// ============================================================
// 7e. CHOWPATTY STRUCTURES — static seaside set-dressing that makes the beach read
// as a living shore: colourful beach UMBRELLAS, empty food-STALL shamianas, and
// beached fishing BOATS hauled up on the dry sand. (Moving people / animals /
// boats-as-life are skyLife.js's lane; these are deliberately STATIC structures.)
// Each is ONE merged, vertex-coloured geometry instanced across the Chowpatty disc;
// instanceColor paints every unit (bright canopy/hull over neutral wood) so the
// set adds ~0 texture memory. Tier-gated counts (NONE on LOW), build-time only ->
// zero per-frame alloc. Soft/thin -> not registered as obstacles. All merges route
// through mergeGuarded so a mixed index group can never crash the build.
// ============================================================

// Beach parasol: dark pole + a wide low canopy cone (white -> instanceColor tint).
function makeBeachUmbrellaGeometry() {
  const POLE = 0x6a5436, CANOPY = 0xffffff, TIP = 0xd8d2c4;
  const parts = [];
  parts.push(paintGeo(new THREE.CylinderGeometry(0.045, 0.06, 2.3, 6).translate(0, 1.15, 0), POLE));
  parts.push(paintGeo(new THREE.ConeGeometry(1.5, 0.62, 12, 1).translate(0, 2.55, 0), CANOPY));        // canopy
  parts.push(paintGeo(new THREE.CylinderGeometry(1.5, 1.42, 0.05, 12).translate(0, 2.26, 0), CANOPY)); // under-rim
  parts.push(paintGeo(new THREE.ConeGeometry(0.06, 0.18, 6).translate(0, 2.96, 0), TIP));              // finial
  return mergeGuarded(parts);
}
function buildBeachUmbrellas(ctx) {
  const { layout, rng } = ctx;
  const ch = layout.ZONES.chowpatty;
  const ti = tierIndex(ctx);
  const count = [0, 16, 26, 38][ti];
  if (count <= 0) return;
  const PAL = [0xff5a3c, 0xff3d8b, 0x16b6c9, 0xffd23f, 0x4cc24a, 0x4f7be0, 0xff8a2b, 0xe23b5a].map((h) => new THREE.Color(h));
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.85, metalness: 0.0, side: THREE.DoubleSide });
  const mesh = new THREE.InstancedMesh(makeBeachUmbrellaGeometry(), mat, count);
  mesh.name = 'chowpattyUmbrellas'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 12) {
    guard++;
    const ang = rng() * Math.PI * 2, r = ch.r * (0.18 + rng() * 0.62);
    const x = ch.x + Math.cos(ang) * r, z = ch.z + Math.sin(ang) * r;
    const inl = x - layout.coastlineX(z);
    if (inl < 8 || inl > 46) continue;                         // dry upper beach only
    eul.set(0, rng() * Math.PI * 2, (rng() - 0.5) * 0.12); quat.setFromEuler(eul);   // slight tilt for character
    pos.set(x, layout.groundY(x, z) + 0.02, z);
    const s = 0.82 + rng() * 0.5; scl.set(s, s * (0.9 + rng() * 0.22), s);
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const base = PAL[(rng() * PAL.length) | 0], v = 0.85 + rng() * 0.3;
    col.setRGB(base.r * v, base.g * v, base.b * v); mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { mesh.geometry.dispose(); mat.dispose(); return; }
  mesh.count = placed; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// Empty food stall: wood counter + 4 posts + a shallow gable canopy + signboard
// (canopy/sign white -> instanceColor = awning colour; wood/posts stay neutral).
function makeBeachStallGeometry() {
  const WOOD = 0x7a5630, POST = 0x33271a, SHELF = 0x8a6a3e, LIGHT = 0xffffff;
  const parts = [];
  parts.push(paintGeo(new THREE.BoxGeometry(2.0, 0.92, 0.9).translate(0, 0.46, 0), WOOD));              // counter body
  parts.push(paintGeo(new THREE.BoxGeometry(2.16, 0.08, 1.04).translate(0, 0.94, 0), SHELF));           // counter top
  parts.push(paintGeo(new THREE.BoxGeometry(2.0, 0.05, 0.18).translate(0, 1.7, 0.42), SHELF));          // back shelf
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) parts.push(paintGeo(new THREE.BoxGeometry(0.07, 2.3, 0.07).translate(sx * 0.95, 1.15, sz * 0.45), POST));
  parts.push(paintGeo(new THREE.BoxGeometry(2.0, 0.34, 0.05).translate(0, 1.52, -0.46), LIGHT));        // front signboard
  let g = new THREE.BoxGeometry(2.42, 0.06, 0.78); g.rotateX(0.2); g.translate(0, 2.36, 0.32); parts.push(paintGeo(g, LIGHT));    // canopy back slope
  g = new THREE.BoxGeometry(2.42, 0.06, 0.78); g.rotateX(-0.2); g.translate(0, 2.36, -0.32); parts.push(paintGeo(g, LIGHT));      // canopy front slope
  return mergeGuarded(parts);
}
function buildBeachStalls(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ch = layout.ZONES.chowpatty;
  const ti = tierIndex(ctx);
  const count = [0, 6, 10, 14][ti];
  if (count <= 0) return;
  const PAL = [0xd23b2e, 0x1f7ab0, 0x2e9e54, 0xe0a52a, 0xff6a1a, 0x138a8a, 0xc44ad6].map((h) => new THREE.Color(h));
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.8, metalness: 0.05 });
  const mesh = new THREE.InstancedMesh(makeBeachStallGeometry(), mat, count);
  mesh.name = 'chowpattyStalls'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 14) {
    guard++;
    const ang = rng() * Math.PI * 2, r = ch.r * (0.4 + rng() * 0.48);
    const x = ch.x + Math.cos(ang) * r, z = ch.z + Math.sin(ang) * r;
    const inl = x - layout.coastlineX(z);
    if (inl < 22 || inl > 48) continue;                        // back of the beach, near the promenade
    const zz = Math.max(-1, Math.min(1, z / half)) * HALF_PI;
    const tangent = M.coastArc * Math.sin(zz) * HALF_PI / half;
    const yaw = HALF_PI + Math.atan(tangent) + (rng() - 0.5) * 0.3;  // counter front faces the sea
    eul.set(0, yaw, 0); quat.setFromEuler(eul);
    pos.set(x, layout.groundY(x, z) + 0.02, z);
    const s = 0.95 + rng() * 0.22; scl.set(s, s, s);
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const base = PAL[(rng() * PAL.length) | 0], v = 0.8 + rng() * 0.3;
    col.setRGB(Math.min(1, base.r * v + 0.06), Math.min(1, base.g * v + 0.06), Math.min(1, base.b * v + 0.06));
    mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { mesh.geometry.dispose(); mat.dispose(); return; }
  mesh.count = placed; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// Beached fishing boat: a lower half-ellipsoid hull (white -> instanceColor paint)
// with a dark gunwale rim, raised bow stem, cross thwarts and a leaning mast/oar.
function makeBeachedBoatGeometry() {
  const HULL = 0xffffff, TRIM = 0x2c2118, WOOD = 0x6e4a28;
  const parts = [];
  const hull = new THREE.SphereGeometry(1, 12, 6, 0, Math.PI * 2, Math.PI * 0.5, Math.PI * 0.5);   // lower hemisphere
  hull.scale(3.2, 0.95, 1.05); hull.translate(0, 0.55, 0); parts.push(paintGeo(hull, HULL));
  const rim = new THREE.TorusGeometry(1, 0.07, 6, 20); rim.rotateX(HALF_PI); rim.scale(3.05, 1.0, 1.02); rim.translate(0, 0.55, 0); parts.push(paintGeo(rim, TRIM));
  const bow = new THREE.ConeGeometry(0.18, 0.72, 6); bow.rotateZ(-HALF_PI); bow.translate(3.05, 0.78, 0); parts.push(paintGeo(bow, TRIM));
  for (const px of [-1.4, 0.0, 1.4]) parts.push(paintGeo(new THREE.BoxGeometry(0.32, 0.05, 1.7).translate(px, 0.62, 0), WOOD));   // thwarts
  const mast = new THREE.CylinderGeometry(0.04, 0.05, 2.0, 6); mast.rotateZ(0.22); mast.translate(-0.4, 1.4, 0.0); parts.push(paintGeo(mast, WOOD));
  return mergeGuarded(parts);
}
function buildBeachedBoats(ctx) {
  const { layout, rng } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ch = layout.ZONES.chowpatty;
  const ti = tierIndex(ctx);
  const count = [0, 4, 7, 10][ti];
  if (count <= 0) return;
  const PAL = [0x2a6fb0, 0xcf4436, 0x2e9e6a, 0xe0b23a, 0x178a86, 0xe0683a].map((h) => new THREE.Color(h));
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.7, metalness: 0.05, side: THREE.DoubleSide });
  const mesh = new THREE.InstancedMesh(makeBeachedBoatGeometry(), mat, count);
  mesh.name = 'chowpattyBoats'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 16) {
    guard++;
    const ang = rng() * Math.PI * 2, r = ch.r * (0.25 + rng() * 0.5);
    const x = ch.x + Math.cos(ang) * r, z = ch.z + Math.sin(ang) * r;
    const inl = x - layout.coastlineX(z);
    if (inl < 10 || inl > 34) continue;                        // hauled up on the mid/upper sand
    // mostly broadside to the shore (dragged up the beach) with a jittered list.
    const zz = Math.max(-1, Math.min(1, z / half)) * HALF_PI;
    const tangent = M.coastArc * Math.sin(zz) * HALF_PI / half;
    const yaw = Math.atan(tangent) + (rng() - 0.5) * 1.2;
    eul.set((rng() - 0.5) * 0.08, yaw, (rng() - 0.5) * 0.1); quat.setFromEuler(eul);
    pos.set(x, layout.groundY(x, z) + 0.18, z);
    const s = 0.85 + rng() * 0.5; scl.set(s, s * (0.85 + rng() * 0.3), s * (0.9 + rng() * 0.2));
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const base = PAL[(rng() * PAL.length) | 0], v = 0.8 + rng() * 0.35;
    col.setRGB(base.r * v, base.g * v, base.b * v); mesh.setColorAt(placed, col);
    placed++;
  }
  if (placed === 0) { mesh.geometry.dispose(); mat.dispose(); return; }
  mesh.count = placed; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// ============================================================
// 7f. WATERFRONT VARIETY (ROUND 2) — three more STATIC, instanced, vertex-coloured
// touches that add waterfront variety/cohesion for a MODEST draw-call delta (3
// instanced meshes total, MEDIUM+; none on LOW). Each uses a PRIVATE seeded RNG
// (makeRng) so it NEVER perturbs ctx.rng -> every prior seeded placement stays
// byte-identical. No maps (vertex-colour / instanceColor only) -> ~0 texture
// memory. Build-time only -> zero per-frame allocation. Thin/scattered -> not
// registered as obstacles. All merges route through mergeGuarded so a mixed index
// group can never return null and crash the build.
//   - promenade GAZEBOS / seaside pavilions (the bandstand-style pavilion the
//     Marine Drive promenade was missing) — a recognisable landmark touch,
//   - beach DRIFTWOOD logs scattered on the dry/mid sand (finer-scale variety than
//     the existing boulders),
//   - promenade HAWKER CARTS (wheeled thela with an awning) lining the walk.
// ============================================================

// Seaside pavilion / gazebo (~4.8 m): octagonal stone plinth + 8 columns + ring
// beam + a low parapet/handrail + a conical teal roof with a gold finial. Base at
// y=0. DoubleSide so the roof underside + parapet read from inside. Vertex-coloured.
function makeGazeboGeometry() {
  const STEP = 0xb6a982, STONE = 0xcabf9f, COL = 0xeae6da, BEAM = 0xddd6c6,
        ROOF = 0x1f6f63, ROOF2 = 0x18564d, GOLD = 0xc9a23a, IRON = 0x2c322d;
  const R = 1.7;                                            // column ring radius
  const parts = [];
  parts.push(paintGeo(new THREE.CylinderGeometry(2.15, 2.3, 0.12, 8).translate(0, 0.06, 0), STEP));   // base step
  parts.push(paintGeo(new THREE.CylinderGeometry(1.95, 2.05, 0.14, 8).translate(0, 0.19, 0), STONE)); // plinth
  parts.push(paintGeo(new THREE.CylinderGeometry(R, R + 0.04, 0.5, 16, 1, true).translate(0, 0.3, 0), STONE)); // low parapet wall (open tube)
  parts.push(paintGeo(new THREE.TorusGeometry(R + 0.02, 0.045, 6, 20).rotateX(HALF_PI).translate(0, 0.92, 0), IRON)); // handrail ring
  for (let k = 0; k < 8; k++) {
    const a = (k / 8) * Math.PI * 2 + Math.PI / 8;
    const cxp = Math.cos(a) * R, czp = Math.sin(a) * R;
    parts.push(paintGeo(new THREE.CylinderGeometry(0.1, 0.12, 2.4, 8).translate(cxp, 1.4, czp), COL));   // column
    parts.push(paintGeo(new THREE.BoxGeometry(0.28, 0.12, 0.28).translate(cxp, 2.66, czp), BEAM));       // capital
  }
  parts.push(paintGeo(new THREE.CylinderGeometry(R + 0.2, R + 0.2, 0.16, 8).translate(0, 2.74, 0), BEAM)); // ring beam / architrave
  parts.push(paintGeo(new THREE.CylinderGeometry(R + 0.3, R + 0.4, 0.12, 8).translate(0, 2.9, 0), ROOF2)); // roof eave
  parts.push(paintGeo(new THREE.ConeGeometry(R + 0.3, 1.3, 8).translate(0, 3.55, 0), ROOF));               // conical roof
  parts.push(paintGeo(new THREE.SphereGeometry(0.14, 8, 6).translate(0, 4.28, 0), GOLD));                  // finial ball
  parts.push(paintGeo(new THREE.ConeGeometry(0.12, 0.5, 8).translate(0, 4.55, 0), GOLD));                  // finial spike
  return mergeGuarded(parts);
}
function buildPromenadeGazebos(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                       // none on LOW
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;
  const skip = (z, cx) => (Math.hypot(cx - ch.x, z - ch.z) < ch.r + 8) || (Math.abs(z - gz) < GATEWAY_HALFW + 8);
  const rng = makeRng(0x6A2E11);

  const want = [0, 3, 4, 5][ti];
  const spots = [];
  for (let k = 0; k < want; k++) {
    const z = -half + 60 + (k + 0.5) * ((2 * half - 120) / want) + (rng() - 0.5) * 50;
    const cx = layout.coastlineX(z);
    if (skip(z, cx)) continue;
    spots.push({ x: cx + 4.6, z });                         // mid-promenade, inland of the railing
  }
  if (!spots.length) return;

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.7, metalness: 0.08, side: THREE.DoubleSide, envMapIntensity: 1.0 });
  const mesh = new THREE.InstancedMesh(makeGazeboGeometry(), mat, spots.length);
  mesh.name = 'marineDriveGazebos'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  for (let i = 0; i < spots.length; i++) {
    const p = spots[i];
    eul.set(0, rng() * Math.PI * 2, 0); quat.setFromEuler(eul);
    pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
    const s = 0.92 + rng() * 0.16; scl.set(s, s, s);
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(i, mtx);
    const v = 0.94 + vHash(i * 1.7 + 0.3) * 0.12; col.setRGB(v, v, v * 0.99); mesh.setColorAt(i, col);
  }
  mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// Beached driftwood: one slightly bent, tapered bleached log + a couple of broken
// branch stubs (built once with the private rng; per-log variety comes from
// instanceColor + rotation/scale). Roughly centred on its length so it lies flat.
function makeDriftwoodGeometry(rng) {
  const W1 = 0xb9ab8e, W2 = 0xa89a7d, DK = 0x6f6149;
  const parts = [];
  const len1 = 1.1 + rng() * 0.8, len2 = 0.8 + rng() * 0.7, r0 = 0.1 + rng() * 0.06;
  const s1 = new THREE.CylinderGeometry(r0 * 0.85, r0, len1, 6); s1.rotateZ(HALF_PI); s1.translate(len1 * 0.5, 0, 0);
  parts.push(paintGeo(s1, W1));
  const bend = (rng() - 0.5) * 0.5;
  const s2 = new THREE.CylinderGeometry(r0 * 0.6, r0 * 0.85, len2, 6); s2.rotateZ(HALF_PI); s2.rotateY(bend);
  s2.translate(len1 + Math.cos(bend) * len2 * 0.5, 0, Math.sin(bend) * len2 * 0.5);
  parts.push(paintGeo(s2, W2));
  for (let k = 0; k < 2; k++) {
    const at = len1 * (0.3 + rng() * 0.5);
    const br = new THREE.CylinderGeometry(0.03, 0.05, 0.3 + rng() * 0.3, 5);
    br.rotateZ(rng() < 0.5 ? 0.8 : -0.8); br.rotateY(rng() * Math.PI); br.translate(at, 0.08, 0);
    parts.push(paintGeo(br, DK));
  }
  const g = mergeGuarded(parts);
  g.translate(-(len1 * 0.5), 0, 0);                         // roughly centre on length
  return g;
}
function buildBeachDriftwood(ctx) {
  const { layout } = ctx;
  const ch = layout.ZONES.chowpatty;
  const ti = tierIndex(ctx);
  const count = [0, 10, 16, 22][ti];
  if (count <= 0) return;
  const rng = makeRng(0x1D817F);
  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.95, metalness: 0.0, envMapIntensity: 0.7 });
  const mesh = new THREE.InstancedMesh(makeDriftwoodGeometry(rng), mat, count);
  mesh.name = 'chowpattyDriftwood'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), scl = new THREE.Vector3(), col = new THREE.Color();
  let placed = 0, guard = 0;
  while (placed < count && guard < count * 14) {
    guard++;
    const ang = rng() * Math.PI * 2, r = ch.r * (0.2 + rng() * 0.6);
    const x = ch.x + Math.cos(ang) * r, z = ch.z + Math.sin(ang) * r;
    const inl = x - layout.coastlineX(z);
    if (inl < 6 || inl > 44) continue;                       // dry / mid beach
    eul.set((rng() - 0.5) * 0.1, rng() * Math.PI * 2, (rng() - 0.5) * 0.12); quat.setFromEuler(eul);
    pos.set(x, layout.groundY(x, z) + 0.06, z);
    const s = 0.8 + rng() * 0.8; scl.set(s, s * (0.8 + rng() * 0.4), s);
    mtx.compose(pos, quat, scl); mesh.setMatrixAt(placed, mtx);
    const v = 0.7 + rng() * 0.45; col.setRGB(v, v * 0.97, v * 0.88); mesh.setColorAt(placed, col);  // bleached -> weathered tone
    placed++;
  }
  if (placed === 0) { mesh.geometry.dispose(); mat.dispose(); return; }
  mesh.count = placed; mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// Promenade hawker cart (thela, ~2.2 m): wood body + counter tray with colourful
// baked goods crates, two big wheels + a front castor, a pull handle, and a cream
// awning on posts with a signboard. instanceColor varies value only (wood/awning
// stay neutral). Faces roughly along the promenade.
function makeHawkerCartGeometry() {
  const WOOD = 0x7a5630, TRAY = 0x8a6a3e, WHEEL = 0x24201a, AWN = 0xe8e2d2, POST = 0x4a3a26, SIGN = 0xf2ede0;
  const GOOD = [0xd23b2e, 0xe0a52a, 0x2e9e54];
  const parts = [];
  parts.push(paintGeo(new THREE.BoxGeometry(1.7, 0.62, 0.92).translate(0, 0.78, 0), WOOD));        // cart body
  parts.push(paintGeo(new THREE.BoxGeometry(1.82, 0.07, 1.02).translate(0, 1.12, 0), TRAY));       // counter tray
  for (let k = 0; k < 3; k++) parts.push(paintGeo(new THREE.BoxGeometry(0.34, 0.22, 0.5).translate(-0.5 + k * 0.5, 1.27, 0.12), GOOD[k])); // goods crates
  for (const sz of [-1, 1]) { const wgeo = new THREE.CylinderGeometry(0.34, 0.34, 0.08, 12); wgeo.rotateX(HALF_PI); wgeo.translate(-0.2, 0.34, sz * 0.52); parts.push(paintGeo(wgeo, WHEEL)); } // wheels
  const cst = new THREE.CylinderGeometry(0.16, 0.16, 0.07, 10); cst.rotateX(HALF_PI); cst.translate(0.78, 0.16, 0); parts.push(paintGeo(cst, WHEEL)); // front castor
  for (const sz of [-1, 1]) { const hg = new THREE.BoxGeometry(0.9, 0.05, 0.05); hg.rotateZ(0.32); hg.translate(-1.15, 0.72, sz * 0.36); parts.push(paintGeo(hg, WOOD)); } // pull handle
  for (const px of [-0.55, 0.6]) for (const sz of [-1, 1]) parts.push(paintGeo(new THREE.BoxGeometry(0.05, 1.0, 0.05).translate(px, 1.62, sz * 0.42), POST)); // awning posts
  const aw = new THREE.BoxGeometry(1.9, 0.05, 1.2); aw.rotateX(0.12); aw.translate(0, 2.14, 0); parts.push(paintGeo(aw, AWN)); // awning sheet
  parts.push(paintGeo(new THREE.BoxGeometry(1.7, 0.26, 0.04).translate(0, 1.96, -0.58), SIGN)); // signboard
  return mergeGuarded(parts);
}
function buildPromenadeCarts(ctx) {
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const half = M.worldHalfSize;
  const ti = tierIndex(ctx);
  if (ti < 1) return;                                       // none on LOW
  const ch = layout.ZONES.chowpatty;
  const gz = layout.ZONES.gateway.z;
  const skip = (z, cx) => (Math.hypot(cx - ch.x, z - ch.z) < ch.r) || (Math.abs(z - gz) < GATEWAY_HALFW + 4);
  const rng = makeRng(0x39C0A7);
  const step = [0, 150, 110, 85][ti];
  const carts = [];
  for (let z = -half + 30; z <= half - 30; z += step) {
    const zz = z + (rng() - 0.5) * step * 0.5;
    const cx = layout.coastlineX(zz);
    if (skip(zz, cx)) continue;
    carts.push({ x: cx + 6.0 + rng() * 1.0, z: zz });        // near the road edge of the promenade
  }
  if (!carts.length) return;

  const mat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.8, metalness: 0.05 });
  const mesh = new THREE.InstancedMesh(makeHawkerCartGeometry(), mat, carts.length);
  mesh.name = 'marineDriveCarts'; mesh.castShadow = false; mesh.receiveShadow = false;
  mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
  const mtx = new THREE.Matrix4(), pos = new THREE.Vector3(), quat = new THREE.Quaternion(), eul = new THREE.Euler(), one = new THREE.Vector3(1, 1, 1), col = new THREE.Color();
  for (let i = 0; i < carts.length; i++) {
    const p = carts[i];
    const zz = Math.max(-1, Math.min(1, p.z / half)) * HALF_PI;
    const tangent = M.coastArc * Math.sin(zz) * HALF_PI / half;   // d(coastlineX)/dz
    const yaw = Math.atan(tangent) + (rng() - 0.5) * 0.4;         // line up roughly along the promenade
    eul.set(0, yaw, 0); quat.setFromEuler(eul);
    pos.set(p.x, layout.groundY(p.x, p.z) + 0.02, p.z);
    mtx.compose(pos, quat, one); mesh.setMatrixAt(i, mtx);
    const v = 0.9 + vHash(i * 2.3 + 0.6) * 0.2; col.setRGB(v, v, v * 0.98); mesh.setColorAt(i, col);
  }
  mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  ctx.group.add(mesh);
}

// ============================================================
// 8. HEAT SHIMMER — a faint additive haze ribbon hovering over the hot asphalt.
// HIGH/ULTRA only (and only when qualityManager exposes heatShimmer > 0). It is
// view-dependent (only reads at near-grazing angles, like real road heat-haze)
// and distance-windowed, so it costs nothing on MEDIUM/LOW and stays subtle.
// ============================================================
function buildHeatHaze(ctx) {
  const p = ctx.qualityManager && ctx.qualityManager.params;
  const ti = tierIndex(ctx);
  const strength = (p && typeof p.heatShimmer === 'number') ? p.heatShimmer : 0;
  if (ti < 2 || strength <= 0) return;
  const { layout } = ctx;
  const M = layout.MUMBAI;
  const ch = layout.ZONES.chowpatty;
  const notChow = (z, cx) => Math.hypot(cx - ch.x, z - ch.z) >= ch.r;

  const geom = buildCoastRibbon(ctx, {
    inA: M.promenadeWidth + 1, inB: M.promenadeWidth + M.roadWidth - 1,
    inSteps: 4, yLift: 1.2, zSteps: [0, 0, 300, 360][ti], includeFn: notChow,
  });
  if (!geom) return;

  const mat = new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uStrength: { value: strength } },
    vertexShader: /* glsl */`
      varying vec3 vWorldPos;
      void main() { vec4 wp = modelMatrix * vec4(position, 1.0); vWorldPos = wp.xyz; gl_Position = projectionMatrix * viewMatrix * wp; }
    `,
    fragmentShader: /* glsl */`
      uniform float uTime, uStrength; varying vec3 vWorldPos;
      ${NOISE_GLSL}
      void main() {
        vec3 V = normalize(cameraPosition - vWorldPos);
        float graze = pow(1.0 - clamp(abs(V.y), 0.0, 1.0), 3.0);      // only near-horizontal views
        float dist = length(cameraPosition.xz - vWorldPos.xz);
        float distFade = (1.0 - smoothstep(25.0, 160.0, dist)) * smoothstep(2.0, 14.0, dist);
        vec2 P = vWorldPos.xz;
        float n = gNoise(vec2(P.x * 0.7, P.y * 0.7 - uTime * 1.6));
        n *= gNoise(vec2(P.x * 1.7 + 5.0, P.y * 1.3 - uTime * 2.3));   // rising shimmer cells
        float band = smoothstep(0.42, 0.9, n);
        float a = band * graze * distFade * uStrength * 0.14;
        if (a < 0.01) discard;
        gl_FragColor = vec4(vec3(1.0, 0.99, 0.96), a);
      }
    `,
    transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false, blending: THREE.AdditiveBlending,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'marineDriveHeatHaze';
  mesh.renderOrder = 3;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  ctx.group.add(mesh);
  ctx.addUpdater((dt, elapsed) => { mat.uniforms.uTime.value = elapsed; });
}

// ============================================================
// Public entry point.
// ============================================================
export function buildTerrainAndSea(scene, ctx) {
  buildGround(ctx);
  buildMarineDrive(ctx);
  buildSeaWall(ctx);
  buildTetrapods(ctx);
  buildSeaWallRubble(ctx);
  buildMooringDolphins(ctx);
  buildGatewayWaterfront(ctx);
  buildPromenadeFurniture(ctx);
  buildPromenadeSafety(ctx);
  buildPromenadeRailing(ctx);
  buildSea(ctx);
  buildBeach(ctx);
  buildBeachUmbrellas(ctx);
  buildBeachStalls(ctx);
  buildBeachedBoats(ctx);
  buildBeachDriftwood(ctx);
  buildPromenadeGazebos(ctx);
  buildPromenadeCarts(ctx);
  buildHeatHaze(ctx);
}

export default buildTerrainAndSea;
