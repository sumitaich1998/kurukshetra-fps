/**
 * mumbai.js — Mumbai (Marine Drive / Gateway of India / Taj Mahal Palace Hotel /
 * Arabian Sea / Art Deco skyline / Chowpatty) world, VR port.
 *
 * Ported FROM the flat game's multi-file generator
 *   androidx/mahabharat-fps/src/world/mumbai/{index,layout,terrainSea,landmarks,
 *   city,skyLife,textures}.js
 * INTO a single self-contained VR module, mirroring src/world/battlefield.js
 * (the VR Kurukshetra). It is adapted to the VR pipeline:
 *   - DIRECT render (NO EffectComposer / post-processing — see engine/renderer.js).
 *     The flat sea's THREE Reflector (an extra mirrored render pass) is dropped in
 *     favour of a self-contained animated shader water surface.
 *   - HARD TRUE-3D rule (engine/guard3d.js): NO THREE.Sprite / THREE.Points. The
 *     flat skyLife's view-space *billboards* (festival kites + drifting motes) are
 *     reborn here as real, instanced 3D geometry (oriented diamonds / specks),
 *     animated entirely in the vertex shader (zero per-frame JS for them).
 *   - Lighting is purely analytic (AmbientLight + HemisphereLight + DirectionalLight
 *     sun) exactly like battlefield.js — the VR renderer builds no IBL env map.
 *   - Fully procedural: geometry + DOM-guarded canvas textures only (no external
 *     asset files), so it builds headless (node smoke harness) AND in the browser.
 *   - Heavy instancing + per-tier population caps (read-only qualityManager.params)
 *     to hold LOCKED 72 Hz in stereo. Distant instances fade by camera distance.
 *
 * PUBLIC INTERFACE — identical to createBattlefield(scene, opts), so a future
 * uniform map-switcher consumes it the same way:
 *   const world = createMumbai(scene, { worldHalfSize: 480, seed: 7777 });
 *   -> { terrainSampler(x,z)->y, obstacleSampler(x,z)->top|null,
 *        sun, ambient, sky, decorations, update(dt, elapsed) }
 *   The world sets scene.fog (main.js mirrors its colour to scene.background).
 *
 * ============================ INTEGRATION (main.js) ============================
 * main.js is owned by another worker — DO NOT edit it here. To wire Mumbai in,
 * make exactly these changes (a 1-line import swap + same call shape):
 *
 *   1) import:   import { createMumbai } from './world/mumbai.js';
 *      (alongside / instead of `import { createBattlefield } from './world/battlefield.js';`)
 *
 *   2) build:    const world = createMumbai(scene, { worldHalfSize: WORLD_HALF, seed: 7777 });
 *      (drop-in replacement for `createBattlefield(scene, { worldHalfSize: WORLD_HALF, seed: 1337 })`)
 *
 *   Everything else is UNCHANGED and already compatible:
 *      setSun(world.sun);
 *      if (scene.fog && scene.fog.color) scene.background = scene.fog.color.clone();
 *      stripNonStereo(scene, { label: 'mumbai' });   // no-op here (already TRUE-3D)
 *      ... world.terrainSampler / world.obstacleSampler / world.update(simDt, elapsed)
 *      player spawn: player.position.set(0, world.terrainSampler(0, 14), 14);
 *
 *   For a map switcher, treat each world module as: default export = (scene, opts)
 *   returning the contract above. mumbai.js exports `createMumbai` (named) + default.
 *
 * New npm deps: NONE (three + three/addons only, already in package.json).
 * ============================================================================
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import qualityManager from '../engine/quality.js';

// ============================================================
// Seeded RNG (mulberry32) + tiny deterministic helpers.
// ============================================================
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
function smoothstep01(a, b, x) { const t = clamp01((x - a) / ((b - a) || 1e-6)); return t * t * (3 - 2 * t); }
function lerp(a, b, t) { return a + (b - a) * t; }
// Deterministic 0..1 hash for build-time variety tints (independent of the
// placement RNG so adding variety never perturbs seeded placement).
function vHash(n) { const s = Math.sin(n * 12.9898 + 4.1337) * 43758.5453; return s - Math.floor(s); }

// ============================================================
// LAYOUT CONTRACT — ported verbatim from the flat Mumbai layout.js so the map is
// geometrically identical (coastline, ground height, landmark/zone anchors, inner
// street grid) and entity spawns / locomotion work unchanged.
//   - World x,z in [-worldHalfSize, +worldHalfSize] (480), matching Kurukshetra.
//   - y = 0 is SEA LEVEL; land/promenade ~ +1.2. Arabian Sea is WEST (x<shore),
//     land is EAST. Marine Drive runs N<->S following coastlineX(z).
//   - South (z very negative) = Gateway + Taj precinct. North (z+) = Chowpatty.
// ============================================================
const MUMBAI = Object.freeze({
  worldHalfSize: 480,
  seaLevel: 0,
  landHeight: 1.2,
  seaFloor: -7,
  coastBaseX: -40,
  coastArc: 55,
  promenadeWidth: 9,
  roadWidth: 24,
  seawallHeight: 1.6,
});

/** x-coordinate of the shoreline at depth z. Sea is where x < coastlineX(z). */
function coastlineX(z) {
  const t = z / MUMBAI.worldHalfSize;
  return MUMBAI.coastBaseX - MUMBAI.coastArc * Math.cos(t * Math.PI * 0.5);
}
function isSea(x, z) { return x < coastlineX(z); }
function distFromShore(x, z) { return x - coastlineX(z); }

/** Landmark / zone anchors. */
const ZONES = Object.freeze({
  gateway:   { x: 4, z: -360 },
  taj:       { x: 70, z: -360, w: 90, d: 60 },
  skyline:   { xMin: 60, xMax: 460, zMin: -300, zMax: 430 },
  chowpatty: { x: -10, z: 360, r: 130 },
  spawn:     { x: 0, z: 0 },
});

function landFlat(x, z) {
  return MUMBAI.landHeight + Math.sin(x * 0.013) * 0.12 + Math.cos(z * 0.011) * 0.12;
}

/** Authoritative ground height. Builders MUST visually match this. */
function groundY(x, z) {
  const cx = coastlineX(z);
  if (x < cx) return MUMBAI.seaLevel;
  const inland = x - cx;
  const ch = ZONES.chowpatty;
  const dch = Math.hypot(x - ch.x, z - ch.z);
  if (dch < ch.r) {
    const beach = Math.min(1, inland / 40);
    const blend = Math.min(1, dch / ch.r);
    const beachY = beach * MUMBAI.landHeight;
    return beachY * (1 - blend) + landFlat(x, z) * blend;
  }
  if (inland < 2) return MUMBAI.landHeight + MUMBAI.seawallHeight * (inland / 2);
  return landFlat(x, z);
}

function cityStartX(z) { return coastlineX(z) + MUMBAI.promenadeWidth + MUMBAI.roadWidth; }

// Inner-city street grid (avenues N–S, cross-streets E–W) threading the playable
// belt around the origin so the city reads as alive near spawn.
const INNER = Object.freeze({
  step: 46, avenue0: -27, street0: -1,
  xMin: -34, xMax: 300, zMin: -300, zMax: 430,
  roadHalf: 6.0, laneOff: 2.7, walkHalf: 9.0,
});
let _avenueXs = null, _streetZs = null;
function innerAvenueXs() {
  if (_avenueXs) return _avenueXs;
  const a = [];
  for (let x = INNER.avenue0; x <= INNER.xMax; x += INNER.step) a.push(x);
  for (let x = INNER.avenue0 - INNER.step; x >= INNER.xMin; x -= INNER.step) a.push(x);
  a.sort((p, q) => p - q); _avenueXs = a; return a;
}
function innerStreetZs() {
  if (_streetZs) return _streetZs;
  const a = [];
  for (let z = INNER.street0; z <= INNER.zMax; z += INNER.step) a.push(z);
  for (let z = INNER.street0 - INNER.step; z >= INNER.zMin; z -= INNER.step) a.push(z);
  a.sort((p, q) => p - q); _streetZs = a; return a;
}
function innerRoadDist(x, z) {
  let d = Infinity;
  if (z >= INNER.zMin - INNER.step && z <= INNER.zMax + INNER.step) {
    const av = innerAvenueXs();
    for (let i = 0; i < av.length; i++) { const dd = Math.abs(x - av[i]); if (dd < d) d = dd; }
  }
  if (x >= INNER.xMin - INNER.step && x <= INNER.xMax + INNER.step) {
    const st = innerStreetZs();
    for (let i = 0; i < st.length; i++) { const dd = Math.abs(z - st[i]); if (dd < d) d = dd; }
  }
  return d;
}
function pushOffInnerRoad(x, z, clearance) {
  let nx = x, nz = z;
  if (z >= INNER.zMin - INNER.step && z <= INNER.zMax + INNER.step) {
    const av = innerAvenueXs(); let bi = 0, bd = Infinity;
    for (let i = 0; i < av.length; i++) { const dd = Math.abs(x - av[i]); if (dd < bd) { bd = dd; bi = i; } }
    if (bd < clearance) { const s = (x >= av[bi]) ? 1 : -1; nx = av[bi] + s * clearance; }
  }
  if (x >= INNER.xMin - INNER.step && x <= INNER.xMax + INNER.step) {
    const st = innerStreetZs(); let bi = 0, bd = Infinity;
    for (let i = 0; i < st.length; i++) { const dd = Math.abs(z - st[i]); if (dd < bd) { bd = dd; bi = i; } }
    if (bd < clearance) { const s = (z >= st[bi]) ? 1 : -1; nz = st[bi] + s * clearance; }
  }
  return [nx, nz];
}

// ============================================================
// Mumbai colour palette (daytime).
// ============================================================
const COL = {
  cream: 0xe9e2d2, creamWarm: 0xe0d6c0, creamLt: 0xf3ede1,
  terracotta: 0xb0613a, terraDk: 0x7d4428, domeRed: 0x9e3b2e,
  gold: 0xd8b65a, glass: 0x9fb8c8, glassDk: 0x5f7d8e,
  basalt: 0xbda06a, basaltDk: 0x8a7440, basaltLt: 0xd2bb82,
  step: 0xb8a880, poleGrey: 0x70707a, dark: 0x2a2a30,
  sand: 0xd9c79a, sandDk: 0xc3ad7c, paving: 0xb7af9f, pavingDk: 0x9a9486,
  asphalt: 0x44454b, kerb: 0xcabfae, leaf: 0x3f6a34, leafDk: 0x2c4d26,
  trunk: 0x6b513a, hull: 0xb8c4cc, sail: 0xf2efe6, wheel: 0x1b1b1f,
};

// ============================================================
// Procedural canvas textures (DOM-guarded — return null in headless node so the
// world still BUILDS; materials fall back to their base colour).
// ============================================================
function makeFacadeTexture(kind, seed) {
  if (typeof document === 'undefined') return null;
  const S = 256;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d');
  const rnd = mulberry32(seed >>> 0 || 1);
  // base wall
  let base = '#cfc7b4', grid = 'rgba(40,38,34,0.55)', glass = '#34465a', lit = '#ffe6a8';
  if (kind === 'glass') { base = '#7d96ad'; grid = 'rgba(210,220,228,0.65)'; glass = '#5b768c'; lit = '#cfe2ee'; }
  else if (kind === 'colonial') { base = '#cbbd9c'; grid = 'rgba(70,58,40,0.5)'; glass = '#241f19'; lit = '#e7d9b0'; }
  else if (kind === 'deco') { base = '#d8cdb6'; grid = 'rgba(60,50,38,0.5)'; glass = '#2b2a26'; lit = '#ffe6a8'; }
  g.fillStyle = base; g.fillRect(0, 0, S, S);
  const cols = kind === 'glass' ? 6 : 5, rows = kind === 'glass' ? 6 : 5;
  const cw = S / cols, rh = S / rows, pad = cw * 0.16;
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
    const x = i * cw + pad, y = j * rh + pad, w = cw - 2 * pad, h = rh - 2 * pad;
    const r = rnd();
    g.fillStyle = r < 0.12 ? lit : glass;
    g.fillRect(x, y, w, h);
    // glass sky gradient
    const gg = g.createLinearGradient(0, y, 0, y + h);
    gg.addColorStop(0, 'rgba(180,200,212,0.35)'); gg.addColorStop(1, 'rgba(60,76,88,0.30)');
    g.fillStyle = gg; g.fillRect(x, y, w, h);
  }
  // mullion grid
  g.strokeStyle = grid; g.lineWidth = Math.max(1.5, S * 0.012);
  for (let i = 0; i <= cols; i++) { g.beginPath(); g.moveTo(i * cw, 0); g.lineTo(i * cw, S); g.stroke(); }
  for (let j = 0; j <= rows; j++) { g.beginPath(); g.moveTo(0, j * rh); g.lineTo(S, j * rh); g.stroke(); }
  // grime speckle
  const img = g.getImageData(0, 0, S, S), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const n = (rnd() - 0.5) * 22; d[i] += n; d[i + 1] += n; d[i + 2] += n; }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

function makePavingTexture() {
  if (typeof document === 'undefined') return null;
  const S = 256;
  const c = document.createElement('canvas'); c.width = c.height = S;
  const g = c.getContext('2d'); const rnd = mulberry32(0x9A1);
  g.fillStyle = '#b7af9f'; g.fillRect(0, 0, S, S);
  const n = 4, cell = S / n, j = 3;
  for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) {
    const t = 176 + (rnd() * 36 | 0);
    g.fillStyle = `rgb(${t},${t - 8},${t - 22})`;
    g.fillRect(i * cell + j, k * cell + j, cell - 2 * j, cell - 2 * j);
  }
  g.fillStyle = 'rgba(70,66,58,0.5)';
  for (let i = 0; i <= n; i++) { g.fillRect(i * cell - j * 0.5, 0, j, S); g.fillRect(0, i * cell - j * 0.5, S, j); }
  const img = g.getImageData(0, 0, S, S), d = img.data;
  for (let i = 0; i < d.length; i += 4) { const v = (rnd() - 0.5) * 18; d[i] += v; d[i + 1] += v; d[i + 2] += v; }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

// ============================================================
// Shared GLSL.
// ============================================================
const NOISE_GLSL = /* glsl */`
  float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453123); }
  float vnoise(vec2 p){
    vec2 i=floor(p), f=fract(p);
    vec2 u=f*f*(3.0-2.0*f);
    float a=hash(i), b=hash(i+vec2(1.0,0.0)), c=hash(i+vec2(0.0,1.0)), d=hash(i+vec2(1.0,1.0));
    return mix(mix(a,b,u.x),mix(c,d,u.x),u.y);
  }
  float fbm(vec2 p){ float v=0.0,a=0.5; for(int i=0;i<4;i++){ v+=a*vnoise(p); p*=2.02; a*=0.5; } return v; }
`;

// Sun direction shared by the sky disc + the DirectionalLight (high midday key,
// toward the city/east + a little south).
const SUN_POS = new THREE.Vector3(130, 290, 95);

// ============================================================
// Daytime sky dome (one draw call). Bright clear azure + sun disc/halo +
// drifting cumulus, all in-shader (no post). `uTime` ticked in update().
// ============================================================
function buildSkyMaterial(tier) {
  const sunDir = SUN_POS.clone().normalize();
  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      cZenith: { value: new THREE.Color(0x2767cf) },
      cMid: { value: new THREE.Color(0x5e9be3) },
      cHorizon: { value: new THREE.Color(0xcfe2ee) },
      cHaze: { value: new THREE.Color(0xbfd4e0) },
      cGround: { value: new THREE.Color(0xaec6d6) },
      uSunN: { value: sunDir },
      uSunAz: { value: new THREE.Vector2(sunDir.x, sunDir.z).normalize() },
      uWind: { value: new THREE.Vector2(1.0, 0.35).normalize() },
      uSunColor: { value: new THREE.Color(0xfff6e2) },
      uCloud: { value: 0.9 },
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }
    `,
    fragmentShader: /* glsl */`
      varying vec3 vDir;
      uniform float uTime, uCloud;
      uniform vec3 cZenith, cMid, cHorizon, cHaze, cGround, uSunN, uSunColor;
      uniform vec2 uSunAz, uWind;
      ${NOISE_GLSL}
      void main(){
        vec3 dir = normalize(vDir);
        float h = dir.y;
        vec3 col = mix(cHorizon, cMid, smoothstep(0.0, 0.30, h));
        col = mix(col, cZenith, smoothstep(0.18, 0.92, pow(clamp(h,0.0,1.0), 0.7)));
        col = mix(cGround, col, smoothstep(-0.16, 0.02, h));
        float hz = smoothstep(0.26, -0.05, h);
        col = mix(col, cHaze, hz * 0.70);
        float lum = dot(col, vec3(0.299,0.587,0.114));
        col = mix(col, vec3(lum), hz * 0.16);
        float mu = clamp(dot(dir, uSunN), -1.0, 1.0);
        float ang = acos(mu);
        float disc = smoothstep(0.046, 0.020, ang);
        float halo = smoothstep(0.65, 0.0, ang);
        float aureole = smoothstep(0.17, 0.0, ang);
        col += uSunColor * (disc * 7.0 + halo*halo*0.55 + aureole*aureole*0.7);
        col += uSunColor * pow(max(mu,0.0), 8.0) * 0.18;
        float az = dot(normalize(dir.xz + vec2(1e-5)), uSunAz);
        col += uSunColor * pow(max(az,0.0), 4.0) * smoothstep(0.45,0.0,h) * 0.18;
        if (h > 0.02) {
          vec2 cuv = dir.xz / (h + 0.14);
          float t = uTime;
          vec2 q = vec2(vnoise(cuv*0.50 + vec2(0.013*t,0.0)), vnoise(cuv*0.50 + vec2(7.3,0.011*t))) - 0.5;
          vec2 p1 = cuv*0.70 + q*0.9 + uWind*(0.010*t);
          vec2 p2 = cuv*1.75 + q*0.5 + uWind*(0.017*t) + 9.1;
          float density = fbm(p1)*0.64 + fbm(p2)*0.36;
          float covMask = vnoise(cuv*0.20 + vec2(0.008*t,0.0));
          float thr = mix(0.60, 0.40, covMask);
          float cloud = smoothstep(thr, thr+0.16, density);
          float litv = clamp((density - fbm(p1 + uSunAz*0.16))*3.5 + 0.5, 0.0, 1.0);
          float altMask = smoothstep(0.02,0.16,h) * (1.0 - smoothstep(0.78,1.0,h)*0.30);
          float a = cloud * altMask * uCloud;
          vec3 cc = mix(vec3(0.58,0.62,0.71), vec3(1.0,0.99,0.96), litv);
          cc += uSunColor * pow(max(mu,0.0),6.0) * 0.12;
          col = mix(col, cc, a);
        }
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide, depthWrite: false, depthTest: false, fog: false,
  });
  return mat;
}

// ============================================================
// Arabian Sea — animated shader water plane (NO Reflector / extra pass; VR-safe).
// ============================================================
function buildWaterMaterial() {
  const sunDir = SUN_POS.clone().normalize();
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uSunN: { value: sunDir },
      uSunColor: { value: new THREE.Color(0xfff3da) },
      cDeep: { value: new THREE.Color(0x12455f) },
      cShallow: { value: new THREE.Color(0x2f86ad) },
      cSky: { value: new THREE.Color(0xbfd6e3) },
      uShore: { value: -40.0 },
    },
    vertexShader: /* glsl */`
      varying vec3 vWorld;
      varying vec3 vNrm;
      uniform float uTime;
      ${NOISE_GLSL}
      void main(){
        vec3 p = position;
        vec4 wp = modelMatrix * vec4(p, 1.0);
        // gentle directional swell + cross chop (cheap; 2 sines + fbm ripple)
        float w = sin(wp.x*0.06 + uTime*0.9)*0.18 + sin(wp.z*0.045 - uTime*0.7)*0.15;
        w += (fbm(wp.xz*0.08 + uTime*0.15) - 0.5)*0.25;
        wp.y += w;
        vWorld = wp.xyz;
        // analytic-ish normal from the swell gradient
        float dx = cos(wp.x*0.06 + uTime*0.9)*0.06*0.18;
        float dz = cos(wp.z*0.045 - uTime*0.7)*0.045*0.15;
        vNrm = normalize(vec3(-dx, 1.0, -dz));
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */`
      varying vec3 vWorld;
      varying vec3 vNrm;
      uniform float uTime, uShore;
      uniform vec3 uSunN, uSunColor, cDeep, cShallow, cSky;
      ${NOISE_GLSL}
      void main(){
        vec3 N = normalize(vNrm);
        vec3 V = normalize(cameraPosition - vWorld);
        float fres = pow(1.0 - clamp(dot(N,V),0.0,1.0), 4.0);
        // depth tint: shallower (less deep) approaching the shore (x -> uShore)
        float depth = clamp((uShore - vWorld.x) / 240.0, 0.0, 1.0);
        vec3 base = mix(cShallow, cDeep, depth);
        base = mix(base, cSky, fres*0.6);
        // sun glint
        vec3 H = normalize(uSunN + V);
        float spec = pow(max(dot(N,H),0.0), 90.0);
        base += uSunColor * spec * 1.4;
        // sparkle + foam band near the shore
        float spark = smoothstep(0.72, 0.95, fbm(vWorld.xz*0.6 + uTime*0.6));
        base += spark * 0.10;
        float shoreD = vWorld.x - uShore;
        float foam = smoothstep(8.0, 0.0, abs(shoreD)) * smoothstep(0.4, 0.8, fbm(vWorld.xz*0.5 + uTime*1.2));
        base = mix(base, vec3(0.92,0.96,0.97), foam*0.5);
        gl_FragColor = vec4(base, 1.0);
      }
    `,
    side: THREE.DoubleSide, transparent: false, fog: false,
  });
}

// ============================================================
// Geometry helpers.
// ============================================================
function paint(geo, hex) {
  const c = new THREE.Color(hex);
  const n = geo.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  geo.setAttribute('color', new THREE.Float32BufferAttribute(arr, 3));
  return geo;
}
/** Merge mixed (indexed/extruded) parts safely by normalising to non-indexed. */
function mergeParts(parts) {
  const np = [];
  for (let i = 0; i < parts.length; i++) { const p = parts[i]; np.push(p.index ? p.toNonIndexed() : p); }
  const m = mergeGeometries(np, false);
  for (let i = 0; i < np.length; i++) np[i].dispose();
  return m;
}

const _m4 = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _sc = new THREE.Vector3(), _col = new THREE.Color();
function instMesh(geo, mat, items, name) {
  const m = new THREE.InstancedMesh(geo, mat, items.length);
  m.name = name; m.castShadow = false; m.receiveShadow = false;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    _e.set(it.rx || 0, it.ry || 0, it.rz || 0); _q.setFromEuler(_e);
    _p.set(it.x || 0, it.y || 0, it.z || 0);
    _sc.set(it.sx == null ? 1 : it.sx, it.sy == null ? 1 : it.sy, it.sz == null ? 1 : it.sz);
    _m4.compose(_p, _q, _sc); m.setMatrixAt(i, _m4);
    if (it.color != null) { _col.set(it.color); m.setColorAt(i, _col); }
  }
  m.instanceMatrix.needsUpdate = true;
  if (m.instanceColor) m.instanceColor.needsUpdate = true;
  return m;
}

// ---- prop geometry builders (base sits at local y=0; instance transform places) ----
function tetrapodGeo() {
  const dirs = [[1, 1, 1], [1, -1, -1], [-1, 1, -1], [-1, -1, 1]];
  const up = new THREE.Vector3(0, 1, 0), parts = [];
  for (const d of dirs) {
    const v = new THREE.Vector3(d[0], d[1], d[2]).normalize();
    const leg = new THREE.CylinderGeometry(0.22, 0.42, 1.5, 6);
    leg.translate(0, 0.75, 0);
    const qq = new THREE.Quaternion().setFromUnitVectors(up, v);
    leg.applyQuaternion(qq);
    parts.push(leg);
  }
  const hub = new THREE.IcosahedronGeometry(0.5, 0);
  parts.push(hub);
  const g = mergeParts(parts);
  return paint(g, COL.pavingDk);
}

function palmGeo(seed) {
  const rnd = mulberry32((seed >>> 0) || 7);
  const parts = [], crown = [];
  const H = 5.0 + rnd() * 2.0;
  const seg = 5;
  for (let i = 0; i < seg; i++) {
    const y0 = (i / seg) * H, y1 = ((i + 1) / seg) * H;
    const r0 = lerp(0.28, 0.14, i / seg), r1 = lerp(0.28, 0.14, (i + 1) / seg);
    const t = new THREE.CylinderGeometry(r1, r0, y1 - y0, 6);
    const lean = Math.sin(i / seg * 1.3) * 0.25;
    t.translate(lean, (y0 + y1) / 2, lean * 0.4);
    parts.push(t);
  }
  const topX = Math.sin(1.3) * 0.25;
  const fronds = 8;
  for (let i = 0; i < fronds; i++) {
    const a = (i / fronds) * Math.PI * 2;
    const fr = new THREE.ConeGeometry(0.28, 3.0, 4);
    fr.translate(0, 1.5, 0);
    fr.rotateZ(Math.PI * 0.5 - 0.5);
    fr.rotateY(a);
    fr.translate(topX, H - 0.2, 0);
    crown.push(fr);
  }
  const cocs = new THREE.IcosahedronGeometry(0.22, 0);
  cocs.translate(topX, H - 0.4, 0);
  crown.push(cocs);
  const trunkGeo = paint(mergeParts(parts), COL.trunk);
  const crownGeo = paint(mergeParts(crown), rnd() < 0.5 ? COL.leaf : COL.leafDk);
  // merge preserves each part's own baked vertex colour (mergeParts never repaints)
  return mergeParts([trunkGeo, crownGeo]);
}

function lampGeo() {
  const parts = [];
  const pole = new THREE.CylinderGeometry(0.1, 0.14, 5.0, 6); pole.translate(0, 2.5, 0);
  const arm = new THREE.CylinderGeometry(0.07, 0.07, 1.2, 5); arm.rotateZ(Math.PI / 2); arm.translate(0.5, 5.0, 0);
  const base = new THREE.CylinderGeometry(0.22, 0.28, 0.5, 6); base.translate(0, 0.25, 0);
  const dark = paint(mergeParts([pole, arm, base]), COL.poleGrey);
  const head = new THREE.BoxGeometry(0.5, 0.3, 0.4); head.translate(1.0, 4.85, 0);
  const lit = paint(head, 0xfff0c2);
  return mergeParts([dark, lit]);
}

function benchGeo() {
  const parts = [];
  const seat = new THREE.BoxGeometry(2.0, 0.12, 0.5); seat.translate(0, 0.5, 0);
  const back = new THREE.BoxGeometry(2.0, 0.5, 0.1); back.translate(0, 0.78, -0.2);
  parts.push(paint(seat, COL.trunk), paint(back, COL.trunk));
  for (const sx of [-1, 1]) { const leg = new THREE.BoxGeometry(0.12, 0.5, 0.45); leg.translate(sx * 0.85, 0.25, 0); parts.push(paint(leg, COL.poleGrey)); }
  return mergeParts(parts);
}

function railingSegGeo(len) {
  // centred, long axis along local +Z (so instances yaw with atan2(dx,1) like the
  // sea wall + lane dashes). Posts at z=±len/2; two horizontal rails span z.
  const parts = [];
  for (const z of [-len / 2, len / 2]) { const post = new THREE.CylinderGeometry(0.06, 0.07, 1.1, 6); post.translate(0, 0.55, z); parts.push(paint(post, COL.poleGrey)); }
  for (const yy of [1.0, 0.62]) { const rail = new THREE.CylinderGeometry(0.04, 0.04, len, 5); rail.rotateX(Math.PI / 2); rail.translate(0, yy, 0); parts.push(paint(rail, COL.poleGrey)); }
  return mergeParts(parts);
}

function carGeo(kind) {
  const parts = [];
  let bw = 1.9, bl = 4.3, bh = 0.7, cabH = 0.7, cabZ = 0.0;
  if (kind === 'bus') { bw = 2.5; bl = 9.0; bh = 1.4; cabH = 1.4; }
  else if (kind === 'rick') { bw = 1.3; bl = 2.4; bh = 0.7; cabH = 0.9; }
  const body = new THREE.BoxGeometry(bw, bh, bl); body.translate(0, 0.5 + bh / 2, 0);
  parts.push(paint(body, 0xffffff)); // tinted per-instance
  const cab = new THREE.BoxGeometry(bw * 0.92, cabH, bl * (kind === 'bus' ? 0.92 : 0.5));
  cab.translate(0, 0.5 + bh + cabH / 2, cabZ);
  parts.push(paint(cab, kind === 'rick' ? 0xffd23f : COL.glass));
  // wheels
  const wpos = kind === 'bus' ? [[-1, -3], [1, -3], [-1, 3], [1, 3]] : (kind === 'rick' ? [[0, -0.9], [-1, 0.9], [1, 0.9]] : [[-1, -1.4], [1, -1.4], [-1, 1.4], [1, 1.4]]);
  for (const w of wpos) {
    const wh = new THREE.CylinderGeometry(0.4, 0.4, 0.28, 8); wh.rotateZ(Math.PI / 2);
    wh.translate(w[0] * (bw / 2 - 0.1), 0.4, w[1]); parts.push(paint(wh, COL.wheel));
  }
  return mergeParts(parts);
}

function boatGeo(seed) {
  const rnd = mulberry32((seed >>> 0) || 3);
  const parts = [];
  const hull = new THREE.CylinderGeometry(0.9, 0.5, 6.5, 7, 1, false, 0, Math.PI);
  hull.rotateZ(Math.PI / 2); hull.rotateY(Math.PI / 2); hull.scale(1, 0.6, 1); hull.translate(0, 0.4, 0);
  parts.push(paint(hull, COL.hull));
  const deck = new THREE.BoxGeometry(1.4, 0.12, 5.0); deck.translate(0, 0.65, 0); parts.push(paint(deck, COL.trunk));
  const cabin = new THREE.BoxGeometry(1.1, 0.8, 1.6); cabin.translate(0, 1.05, -0.6); parts.push(paint(cabin, 0xeaddc0));
  const mast = new THREE.CylinderGeometry(0.06, 0.06, 4.0, 5); mast.translate(0, 2.6, 0.6); parts.push(paint(mast, COL.trunk));
  const sail = new THREE.ConeGeometry(1.1, 3.2, 3); sail.scale(0.15, 1, 1); sail.translate(0.25, 2.4, 0.6); parts.push(paint(sail, rnd() < 0.5 ? COL.sail : 0xe7c9a0));
  return mergeParts(parts);
}

function personGeo() {
  // torso baked WHITE so the per-instance clothing colour (instanceColor) reads
  // cleanly; legs dark + head a neutral skin tone (lightly tinted per instance).
  const parts = [];
  const legs = new THREE.CylinderGeometry(0.13, 0.11, 0.9, 6); legs.translate(0, 0.45, 0); parts.push(paint(legs, 0x33384a));
  const torso = new THREE.CylinderGeometry(0.18, 0.16, 0.7, 6); torso.translate(0, 1.15, 0); parts.push(paint(torso, 0xffffff));
  const head = new THREE.SphereGeometry(0.15, 7, 6); head.translate(0, 1.62, 0); parts.push(paint(head, 0xc7a07a));
  return mergeParts(parts);
}

// ---- "flying things" (birds + kites): TRUE-3D instanced, animated in-shader so
// they cost ~zero per frame. NOT camera-facing (real stereo depth). ----
function birdGeo() {
  // shallow gull: tiny body + two swept wings in the local XZ plane (flap in Y).
  const parts = [];
  const body = new THREE.ConeGeometry(0.18, 1.2, 4); body.rotateX(Math.PI / 2); parts.push(body);
  for (const s of [-1, 1]) {
    const wing = new THREE.BoxGeometry(1.6, 0.04, 0.5);
    wing.translate(s * 0.9, 0, -0.05);
    parts.push(wing);
  }
  return mergeParts(parts);
}
function kiteGeo() {
  const parts = [];
  // diamond from 4 triangles (a real, slightly-dihedral 3D sheet)
  const diam = new THREE.OctahedronGeometry(0.6, 0); diam.scale(1, 1.3, 0.08);
  parts.push(diam);
  const tail = new THREE.CylinderGeometry(0.02, 0.02, 1.6, 4); tail.translate(0, -1.1, 0); parts.push(tail);
  return mergeParts(parts);
}

function flyingMaterial(kind) {
  // Lambert-ish lit, animated. aSeed = (radius/anchorX, height/anchorY, phase, speed)
  const sunDir = SUN_POS.clone().normalize();
  const isBird = kind === 'bird';
  return new THREE.ShaderMaterial({
    uniforms: { uTime: { value: 0 }, uSunN: { value: sunDir }, uSunColor: { value: new THREE.Color(0xfff3da) } },
    vertexShader: /* glsl */`
      attribute vec4 aSeed;
      attribute vec3 aColor;
      attribute vec3 aAnchor;
      varying vec3 vCol; varying vec3 vN;
      uniform float uTime;
      void main(){
        vec3 p = position;
        float ph = aSeed.z;
        float sp = aSeed.w;
        ${isBird ? `
          // flap the wings (verts with |x|>0.3) up/down
          float flap = sin(uTime*8.0*sp + ph) * 0.5;
          if (abs(p.x) > 0.3) { p.y += (abs(p.x)-0.3) * flap; }
          // circle around the anchor
          float ang = uTime*sp*0.25 + ph;
          float R = aSeed.x;
          vec3 c = aAnchor + vec3(cos(ang)*R, sin(uTime*sp*0.5+ph)*2.0, sin(ang)*R);
          // face travel direction (tangent)
          float ca = cos(ang+1.5708), sa = sin(ang+1.5708);
          vec3 wp = c + vec3(p.x*ca - p.z*sa, p.y, p.x*sa + p.z*ca);
        ` : `
          // kite: sway + bob around a fixed high anchor (oriented, not billboard)
          float sway = sin(uTime*1.2*sp + ph);
          mat3 tilt = mat3(1.0,0.0,0.0, 0.0,0.9,-0.45, 0.0,0.45,0.9);
          vec3 rp = tilt * p;
          rp.x += sway*0.6; rp.z += cos(uTime*0.9*sp+ph)*0.4;
          vec3 wp = aAnchor + rp + vec3(0.0, sin(uTime*0.7*sp+ph)*0.8, 0.0);
        `}
        vCol = aColor;
        vN = normalize(vec3(0.2, 1.0, 0.2));
        gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      varying vec3 vCol; varying vec3 vN;
      uniform vec3 uSunN, uSunColor;
      void main(){
        float d = max(dot(normalize(vN), uSunN), 0.0)*0.6 + 0.5;
        gl_FragColor = vec4(vCol * d, 1.0);
      }
    `,
    side: THREE.DoubleSide, transparent: false, fog: false,
  });
}

/** Build an InstancedBufferGeometry mesh whose motion is entirely in `mat`'s
 *  vertex shader (birds/kites). items: {x,y,z,r,phase,speed,color}. */
function makeFlyer(baseGeo, mat, items, name) {
  const ig = new THREE.InstancedBufferGeometry();
  if (baseGeo.index) ig.setIndex(baseGeo.index);
  ig.setAttribute('position', baseGeo.getAttribute('position'));
  const n = items.length;
  const seed = new Float32Array(n * 4), color = new Float32Array(n * 3), anchor = new Float32Array(n * 3);
  const c = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const it = items[i];
    seed[i * 4] = it.r || 0; seed[i * 4 + 1] = 0; seed[i * 4 + 2] = it.phase || 0; seed[i * 4 + 3] = it.speed || 1;
    c.set(it.color == null ? 0xffffff : it.color); color[i * 3] = c.r; color[i * 3 + 1] = c.g; color[i * 3 + 2] = c.b;
    anchor[i * 3] = it.x || 0; anchor[i * 3 + 1] = it.y || 0; anchor[i * 3 + 2] = it.z || 0;
  }
  ig.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
  ig.setAttribute('aColor', new THREE.InstancedBufferAttribute(color, 3));
  ig.setAttribute('aAnchor', new THREE.InstancedBufferAttribute(anchor, 3));
  ig.instanceCount = n;
  const mesh = new THREE.Mesh(ig, mat);
  mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
  return mesh;
}

// ============================================================
// Per-tier population / detail config (trimmed port of the flat cityConfig,
// keyed to the SAME tier names so qualityManager drives it). Caps chosen to hold
// 72 Hz in stereo on the MEDIUM (XR2) default.
// ============================================================
function mumbaiConfig(tier) {
  const C = {
    low: {
      towerStep: 64, towerMaxX: 150, towerHeightMax: 50, frontStepZ: 30,
      lampStep: 54, palmStep: 26, benchStep: 0, railStep: 6.0,
      movingCars: 5, parkStep: 40, movingBuses: 1, movingRick: 1,
      tetraStep: 7, boats: 6, birds: 10, kites: 0, people: 18,
      umbrellas: 8, fadeRadius: 320, groundNX: 110, groundNZ: 170, giantWheel: false,
    },
    medium: {
      towerStep: 46, towerMaxX: 280, towerHeightMax: 70, frontStepZ: 22,
      lampStep: 42, palmStep: 18, benchStep: 64, railStep: 5.0,
      movingCars: 9, parkStep: 28, movingBuses: 2, movingRick: 2,
      tetraStep: 5.5, boats: 12, birds: 22, kites: 8, people: 40,
      umbrellas: 16, fadeRadius: 440, groundNX: 150, groundNZ: 220, giantWheel: true,
    },
    high: {
      towerStep: 36, towerMaxX: 420, towerHeightMax: 84, frontStepZ: 18,
      lampStep: 34, palmStep: 14, benchStep: 48, railStep: 4.0,
      movingCars: 14, parkStep: 20, movingBuses: 3, movingRick: 4,
      tetraStep: 4.2, boats: 20, birds: 36, kites: 14, people: 80,
      umbrellas: 26, fadeRadius: 700, groundNX: 200, groundNZ: 300, giantWheel: true,
    },
    ultra: {
      towerStep: 30, towerMaxX: 460, towerHeightMax: 92, frontStepZ: 16,
      lampStep: 30, palmStep: 11, benchStep: 40, railStep: 3.6,
      movingCars: 18, parkStep: 16, movingBuses: 4, movingRick: 6,
      tetraStep: 3.4, boats: 28, birds: 48, kites: 20, people: 120,
      umbrellas: 34, fadeRadius: 900, groundNX: 240, groundNZ: 360, giantWheel: true,
    },
  };
  return C[tier] || C.medium;
}

// ============================================================
// MAIN ENTRY — createMumbai(scene, opts) -> world contract.
// ============================================================
function createMumbai(scene, opts = {}) {
  const HALF = opts.worldHalfSize ?? MUMBAI.worldHalfSize;
  const SEED = opts.seed ?? 7777;
  const rng = mulberry32(SEED);
  const varRng = mulberry32(0x7A1B3D);

  const Q = (qualityManager && qualityManager.params) || {};
  const tier = Q.tier || 'medium';
  const fogMul = (typeof Q.fogDensityMul === 'number') ? Q.fogDensityMul : 1.0;
  const anisotropy = Q.anisotropy || 4;
  const cfg = mumbaiConfig(tier);

  const decorations = new THREE.Group();
  decorations.name = 'mumbai';
  scene.add(decorations);

  // Collision data. Supports cylinders + axis-aligned boxes (superset of the
  // flat Mumbai obstacleSampler). Populated by the builders below.
  const obstacles = []; // {type:'cyl',x,z,r,top} | {type:'aabb',x0,x1,z0,z1,top}
  const registerObstacle = (o) => { if (o) obstacles.push(o); };

  // Per-frame hooks (kept tiny + guarded). Shader-driven motion (sky/water/birds/
  // kites) is ticked via the shared-uTime material list -> near-zero JS cost.
  const updaters = [];
  const animMats = [];
  const addUpdater = (fn) => { if (typeof fn === 'function') updaters.push(fn); };

  // Authoritative ground height (shared by every builder + entities + locomotion).
  const terrainSampler = (x, z) => {
    const cx = x < -HALF ? -HALF : (x > HALF ? HALF : x);
    const cz = z < -HALF ? -HALF : (z > HALF ? HALF : z);
    return groundY(cx, cz);
  };

  // ----- Fog (humid coastal haze; main.js mirrors this colour to the background) -----
  const FOG_COLOR = 0xbcd2dd;
  scene.fog = new THREE.FogExp2(FOG_COLOR, 0.0016 * fogMul);

  // ----- Lights (analytic only; VR renderer builds no IBL) -----
  const ambient = new THREE.AmbientLight(0xdfeaf2, 0.55);
  scene.add(ambient);
  const hemi = new THREE.HemisphereLight(0xbfe0f2, 0x6b6354, 0.55);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xfff4dc, 2.9);
  sun.position.copy(SUN_POS);
  sun.castShadow = false; // the renderer (setSun) owns shadow enable/params per tier
  scene.add(sun);

  // ----- Sky dome -----
  const skyMat = buildSkyMaterial(tier);
  animMats.push(skyMat);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 32, 20), skyMat);
  sky.name = 'sky'; sky.renderOrder = -1000; sky.frustumCulled = false;
  scene.add(sky);

  const ti = { low: 0, medium: 1, high: 2, ultra: 3 }[tier] ?? 1;
  const _wc = new THREE.Color();
  const weather = (spread = 0.14) => { const v = 1 - spread * 0.5 + varRng() * spread; _wc.setRGB(Math.min(1, v), Math.min(1, v), Math.min(1, v)); return _wc.getHex(); };
  const tintHex = (hex, spread = 0.14) => { _wc.set(hex); const v = 1 - spread * 0.5 + varRng() * spread; _wc.setRGB(Math.min(1, _wc.r * v), Math.min(1, _wc.g * v), Math.min(1, _wc.b * v)); return _wc.getHex(); };

  // ----- Ground: curved grid following groundY(), vertex-coloured by zone -----
  {
    const NX = cfg.groundNX, NZ = cfg.groundNZ;
    const cols = NX + 1, rows = NZ + 1;
    const pos = new Float32Array(cols * rows * 3);
    const colArr = new Float32Array(cols * rows * 3);
    const uv = new Float32Array(cols * rows * 2);
    const nearFrac = 0.5;
    const cPav = new THREE.Color(COL.paving), cPavDk = new THREE.Color(COL.pavingDk), cSand = new THREE.Color(COL.sand);
    const ch = ZONES.chowpatty;
    let w = 0, cw = 0, uu = 0;
    for (let i = 0; i < rows; i++) {
      const z = -HALF + (i / NZ) * 2 * HALF;
      const cx = coastlineX(z);
      const width = HALF - cx;
      const near = Math.min(width * 0.5, 60);
      for (let j = 0; j < cols; j++) {
        const t = j / NX;
        const inland = t <= nearFrac ? near * (t / nearFrac) : near + (width - near) * ((t - nearFrac) / (1 - nearFrac));
        const x = cx + inland;
        pos[w] = x; pos[w + 1] = groundY(x, z); pos[w + 2] = z; w += 3;
        uv[uu] = x; uv[uu + 1] = z; uu += 2;
        const n = (vHash(i * 131 + j * 17) - 0.5) * 0.06;
        const dch = Math.hypot(x - ch.x, z - ch.z);
        let r, g, b;
        if (dch < ch.r) {
          const blend = clamp01(dch / ch.r);
          r = lerp(cSand.r, cPav.r, blend) + n; g = lerp(cSand.g, cPav.g, blend) + n; b = lerp(cSand.b, cPav.b, blend) + n;
        } else {
          const m = vHash(Math.floor(x / 2.5) * 7 + Math.floor(z / 2.5) * 13);
          const base = m < 0.5 ? cPav : cPavDk;
          r = base.r + n; g = base.g + n; b = base.b + n;
        }
        colArr[cw] = clamp01(r); colArr[cw + 1] = clamp01(g); colArr[cw + 2] = clamp01(b); cw += 3;
      }
    }
    const idx = [];
    for (let i = 0; i < NZ; i++) for (let j = 0; j < NX; j++) { const a = i * cols + j, b = a + 1, c = a + cols, d = c + 1; idx.push(a, c, b, b, c, d); }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(colArr, 3));
    geo.setIndex(idx); geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95, metalness: 0.0 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'mumbaiGround'; mesh.receiveShadow = true; mesh.castShadow = false;
    decorations.add(mesh);
  }

  // ----- Arabian Sea (animated shader water; NO Reflector pass) -----
  let waterMat = null;
  {
    const xEast = 30, xWest = -HALF - 120;
    const wWidth = xEast - xWest, wDepth = (HALF + 120) * 2;
    const segX = Math.min(160, Math.max(40, Math.round(wWidth / 9)));
    const segZ = Math.min(220, Math.max(50, Math.round(wDepth / 9)));
    const g = new THREE.PlaneGeometry(wWidth, wDepth, segX, segZ);
    g.rotateX(-Math.PI / 2); g.translate((xEast + xWest) / 2, MUMBAI.seaLevel, 0);
    waterMat = buildWaterMaterial();
    animMats.push(waterMat);
    const mesh = new THREE.Mesh(g, waterMat);
    mesh.name = 'arabianSea'; mesh.renderOrder = -5; mesh.frustumCulled = false;
    decorations.add(mesh);
  }

  // ----- Marine Drive: asphalt carriageway ribbon + dashed centre line -----
  {
    const M = MUMBAI, ch = ZONES.chowpatty;
    const notChow = (z, cx) => Math.hypot(cx - ch.x, z - ch.z) >= ch.r;
    const zSteps = [150, 240, 340, 440][ti];
    const geo = coastRibbon(M.promenadeWidth, M.promenadeWidth + M.roadWidth, zSteps, 0.06, notChow, HALF);
    if (geo) {
      const mat = new THREE.MeshStandardMaterial({ color: COL.asphalt, roughness: 0.92, metalness: 0.0 });
      const road = new THREE.Mesh(geo, mat); road.name = 'marineDriveRoad'; road.receiveShadow = true; decorations.add(road);
    }
    const dashItems = [];
    const cxMid = (z) => coastlineX(z) + M.promenadeWidth + M.roadWidth * 0.5;
    for (let z = -HALF + 4; z <= HALF - 4; z += 8) {
      const x = cxMid(z);
      if (Math.hypot(x - ch.x, z - ch.z) < ch.r) continue;
      const dx = cxMid(z + 1) - x;
      dashItems.push({ x, y: groundY(x, z) + 0.09, z, ry: Math.atan2(dx, 1), color: 0xeae0c0 });
    }
    if (dashItems.length) {
      const dash = paint(new THREE.BoxGeometry(0.2, 0.04, 2.4), 0xffffff);
      decorations.add(instMesh(dash, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6 }), dashItems, 'marineDriveDashes'));
    }
  }

  // ----- Sea wall (the iconic parapet) + tetrapod armour at its base -----
  {
    const ch = ZONES.chowpatty, gz = ZONES.gateway.z;
    const wallItems = [], step = 6;
    for (let z = -HALF; z <= HALF; z += step) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
      if (Math.abs(z - gz) < 26) continue; // Gateway waterfront steps
      const dx = coastlineX(z + 1) - cx;
      wallItems.push({ x: cx, y: 1.0, z, ry: Math.atan2(dx, 1), color: weather(0.12) });
      registerObstacle({ type: 'aabb', x0: cx - 1.1, x1: cx + 1.1, z0: z - step * 0.6, z1: z + step * 0.6, top: 2.5 });
    }
    if (wallItems.length) {
      const body = paint(new THREE.BoxGeometry(0.9, 2.0, step * 1.15), COL.pavingDk);
      const cap = paint((() => { const c = new THREE.BoxGeometry(1.3, 0.26, step * 1.15); c.translate(0, 1.12, 0); return c; })(), COL.kerb);
      const wallGeo = mergeParts([body, cap]);
      const m = instMesh(wallGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9 }), wallItems, 'seaWall');
      m.castShadow = true; decorations.add(m);
    }
    // tetrapods
    const tItems = [];
    for (let z = -HALF + 6; z <= HALF - 6; z += cfg.tetraStep) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
      const count = 1 + (rng() < 0.5 ? 1 : 0);
      for (let k = 0; k < count; k++) {
        tItems.push({ x: cx - 1.6 - rng() * 4.5, y: 0.2 + rng() * 0.25, z: z + (rng() - 0.5) * cfg.tetraStep, rx: rng() * 0.6, ry: rng() * Math.PI * 2, rz: rng() * 0.6, sx: 0.9 + rng() * 0.5, sy: 0.9 + rng() * 0.5, sz: 0.9 + rng() * 0.5, color: weather(0.18) });
      }
    }
    if (tItems.length) decorations.add(instMesh(tetrapodGeo(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.95 }), tItems, 'tetrapods'));
  }

  // ----- Promenade railing (sea-facing) -----
  if (cfg.railStep) {
    const ch = ZONES.chowpatty, items = [], step = cfg.railStep;
    for (let z = -HALF + 4; z <= HALF - 4; z += step) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
      const x = cx + 1.5, dx = coastlineX(z + 1) - cx;
      items.push({ x, y: groundY(x, z), z, ry: Math.atan2(dx, 1) });
    }
    if (items.length) decorations.add(instMesh(railingSegGeo(step), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.3 }), items, 'promenadeRailing'));
  }

  // ----- Landmarks: Gateway of India + Taj Mahal Palace Hotel (south precinct) -----
  {
    const gz = ZONES.gateway, gBase = terrainSampler(gz.x, gz.z);
    const gw = buildGatewayGeo(ti);
    const gStone = new THREE.Mesh(gw.stone, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92, metalness: 0.0 }));
    gStone.position.set(gz.x, gBase, gz.z); gStone.name = 'gateway'; gStone.castShadow = true; gStone.receiveShadow = true;
    decorations.add(gStone);
    if (gw.accent) { const a = new THREE.Mesh(gw.accent, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.35 })); a.position.copy(gStone.position); a.name = 'gatewayAccent'; decorations.add(a); }
    registerObstacle({ type: 'aabb', x0: gz.x - 11, x1: gz.x + 11, z0: gz.z - 14, z1: gz.z + 14, top: gBase + 4 });

    const tz = ZONES.taj, tBase = terrainSampler(tz.x, tz.z);
    const tw = buildTajGeo(ti);
    const tStone = new THREE.Mesh(tw.stone, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72, metalness: 0.0 }));
    tStone.position.set(tz.x, tBase, tz.z); tStone.name = 'taj'; tStone.castShadow = true; tStone.receiveShadow = true;
    decorations.add(tStone);
    if (tw.accent) { const a = new THREE.Mesh(tw.accent, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.4 })); a.position.copy(tStone.position); a.name = 'tajAccent'; decorations.add(a); }
    const halfD = (tz.w - 4) / 2, halfW = (tz.d - 2) / 2;
    registerObstacle({ type: 'aabb', x0: tz.x - halfD - 1, x1: tz.x + halfD + 1, z0: tz.z - halfW - 1, z1: tz.z + halfW + 1, top: tBase + 6 });
  }

  // ----- City: Art Deco front row + skyline tower grid (instanced by archetype) -----
  {
    const glassRich = (tier === 'high' || tier === 'ultra');
    const STONE_PAL = [0xe7ddc8, 0xd9cdb2, 0xeae6da, 0xd2c6ac, 0xe0d4bc, 0xcfc3a6];
    const ch = ZONES.chowpatty;
    const towerItems = { glass: [], deco: [], masonry: [], colonial: [] };
    const placeTower = (x, z, hMax, wMin) => {
      if (isSea(x, z)) return;
      if (Math.hypot(x - ZONES.spawn.x, z - ZONES.spawn.z) < 30) return; // keep a clear spawn plaza
      const by = terrainSampler(x, z);
      if (by < MUMBAI.landHeight * 0.7) return;
      if (Math.hypot(x - ch.x, z - ch.z) < ch.r * 0.72) return;
      const w = (wMin || 10) + rng() * 8, d = (wMin || 10) + rng() * 8;
      const h = 14 + rng() * (hMax - 14);
      const a = rng();
      let arch, tint;
      if (a < 0.30) { arch = 'glass'; tint = tintHex(0xc6dbe6, 0.12); }
      else if (a < 0.58) { arch = 'deco'; tint = tintHex(STONE_PAL[(rng() * STONE_PAL.length) | 0], 0.1); }
      else if (a < 0.82) { arch = 'masonry'; tint = tintHex(STONE_PAL[(rng() * STONE_PAL.length) | 0], 0.12); }
      else { arch = 'colonial'; tint = tintHex(0xcbbd9c, 0.1); }
      towerItems[arch].push({ x, y: by, z, w, h, d, ry: (rng() - 0.5) * 0.12, color: tint });
      registerObstacle({ type: 'cyl', x, z, r: Math.max(w, d) * 0.6, top: by + h });
    };
    for (let z = ZONES.skyline.zMin; z <= ZONES.skyline.zMax; z += cfg.towerStep) {
      for (let x = cityStartX(z) + 8; x <= cfg.towerMaxX; x += cfg.towerStep) {
        if (rng() < 0.12) continue;
        let [nx, nz] = pushOffInnerRoad(x, z, INNER.walkHalf + 3);
        nx += (rng() - 0.5) * 6; nz += (rng() - 0.5) * 6;
        placeTower(nx, nz, cfg.towerHeightMax, 10);
      }
    }
    for (let z = ZONES.skyline.zMin; z <= ZONES.skyline.zMax; z += cfg.frontStepZ) {
      const x = cityStartX(z) + 5 + rng() * 3;
      if (Math.hypot(x - ch.x, z - ch.z) < ch.r) continue;
      const by = terrainSampler(x, z);
      if (by < MUMBAI.landHeight * 0.7) continue;
      const w = 8 + rng() * 5, d = 10 + rng() * 6, h = 14 + rng() * 22;
      towerItems.deco.push({ x, y: by, z, w, h, d, ry: 0, color: tintHex(0xe0d6c0, 0.1) });
      registerObstacle({ type: 'cyl', x, z, r: Math.max(w, d) * 0.55, top: by + h });
    }
    const mats = {
      glass: makeFacadeMat('glass', 0x51b3, { roughness: glassRich ? 0.14 : 0.2, metalness: 0.5 }),
      deco: makeFacadeMat('deco', 0x9f44, { roughness: 0.82, metalness: 0.0 }),
      masonry: makeFacadeMat('deco', 0x1234, { roughness: 0.86, metalness: 0.0 }),
      colonial: makeFacadeMat('colonial', 0x77aa, { roughness: 0.84, metalness: 0.0 }),
    };
    for (const k of Object.keys(towerItems)) {
      const mesh = buildTowerMesh(towerItems[k], mats[k], 'towers_' + k);
      if (mesh) decorations.add(mesh);
    }

    // Light rooftop water-tanks (medium+) on a subset of towers.
    if (ti >= 1) {
      const tankItems = [];
      const all = towerItems.deco.concat(towerItems.masonry, towerItems.colonial);
      for (let i = 0; i < all.length; i++) { const t = all[i]; if (rng() < 0.4) tankItems.push({ x: t.x + (rng() - 0.5) * t.w * 0.4, y: t.y + t.h + 0.9, z: t.z + (rng() - 0.5) * t.d * 0.4, color: weather(0.2) }); }
      if (tankItems.length) {
        const tank = (() => { const a = new THREE.CylinderGeometry(0.9, 0.9, 1.6, 8); a.translate(0, 0.8, 0); const legs = []; for (const s of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) { const l = new THREE.BoxGeometry(0.12, 0.9, 0.12); l.translate(s[0] * 0.6, 0.0, s[1] * 0.6); legs.push(l); } return paint(mergeParts([a, ...legs]), 0x8a8f96); })();
        decorations.add(instMesh(tank, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), tankItems, 'roofTanks'));
      }
    }
  }

  // ----- Inner-city streets: flat asphalt tiles following the ground -----
  {
    const items = [], hw = INNER.roadHalf, S = hw * 2;
    const av = innerAvenueXs(), st = innerStreetZs();
    for (let i = 0; i < av.length; i++) { const x = av[i]; for (let z = INNER.zMin; z <= INNER.zMax; z += S) { if (isSea(x, z)) continue; items.push({ x, y: groundY(x, z) + 0.05, z, sx: S, sy: 0.04, sz: S * 1.02, color: tintHex(COL.asphalt, 0.08) }); } }
    for (let j = 0; j < st.length; j++) { const z = st[j]; for (let x = INNER.xMin; x <= INNER.xMax; x += S) { if (isSea(x, z)) continue; items.push({ x, y: groundY(x, z) + 0.05, z, sx: S * 1.02, sy: 0.04, sz: S, color: tintHex(COL.asphalt, 0.08) }); } }
    if (items.length) { const tile = paint(new THREE.BoxGeometry(1, 1, 1), 0xffffff); decorations.add(instMesh(tile, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92 }), items, 'innerStreets')); }
  }

  // ----- Street furniture: promenade lamps + palms + benches + avenue lamps -----
  {
    const ch = ZONES.chowpatty;
    const lampItems = [], palmItems = [], benchItems = [];
    for (let z = -HALF + 8; z <= HALF - 8; z += cfg.lampStep) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
      const x = cx + 3.0; lampItems.push({ x, y: groundY(x, z), z, ry: Math.PI, color: weather(0.08) });
    }
    const av = innerAvenueXs();
    for (let i = 0; i < av.length; i++) { const x = av[i] + INNER.roadHalf + 1.2; for (let z = INNER.zMin; z <= INNER.zMax; z += cfg.lampStep) { if (isSea(x, z)) continue; lampItems.push({ x, y: groundY(x, z), z, ry: 0, color: weather(0.08) }); } }
    if (lampItems.length) decorations.add(instMesh(lampGeo(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.2 }), lampItems, 'lamps'));

    for (let z = -HALF + 6; z <= HALF - 6; z += cfg.palmStep) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r * 0.9) continue;
      const x = cx + 5.5; palmItems.push({ x, y: groundY(x, z), z, ry: rng() * Math.PI * 2, sy: 0.9 + rng() * 0.35, color: weather(0.12) });
    }
    if (palmItems.length) decorations.add(instMesh(palmGeo(SEED ^ 0x55), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 }), palmItems, 'palms'));

    if (cfg.benchStep) {
      for (let z = -HALF + 10; z <= HALF - 10; z += cfg.benchStep) {
        const cx = coastlineX(z);
        if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
        const x = cx + 4.2; benchItems.push({ x, y: groundY(x, z), z, ry: Math.atan2(coastlineX(z + 1) - cx, 1), color: weather(0.1) });
      }
      if (benchItems.length) decorations.add(instMesh(benchGeo(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }), benchItems, 'benches'));
    }
  }

  // ----- Traffic (instanced fleets; moving units advanced in update) -----
  const fleets = [];
  const _fm = new THREE.Matrix4(), _fq = new THREE.Quaternion(), _fe = new THREE.Euler(), _fp = new THREE.Vector3(), _fs = new THREE.Vector3(1, 1, 1);
  {
    const M = MUMBAI, ch = ZONES.chowpatty;
    const vehMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.2 });
    const carPal = [0xd23b2e, 0x2b6cb0, 0xe0c040, 0xe8e8ec, 0x2e7d46, 0x404652, 0xffd23f];
    const vColor = () => carPal[(rng() * carPal.length) | 0];
    const fleetPose = (s) => {
      let x, z, ry;
      if (s.kind === 'marine') { z = s.a; x = coastlineX(z) + M.promenadeWidth + M.roadWidth * 0.5 + s.laneOff; ry = s.dir > 0 ? 0 : Math.PI; }
      else if (s.kind === 'avenue') { z = s.a; x = s.fixed + s.laneOff; ry = s.dir > 0 ? 0 : Math.PI; }
      else { x = s.a; z = s.fixed + s.laneOff; ry = s.dir > 0 ? Math.PI / 2 : -Math.PI / 2; }
      return { x, y: groundY(x, z), z, ry };
    };
    const buildFleet = (geo, states, name) => {
      if (!states.length) return;
      for (const s of states) { const p = fleetPose(s); s.x = p.x; s.y = p.y; s.z = p.z; s.ry = p.ry; }
      const m = instMesh(geo, vehMat, states.map(s => ({ x: s.x, y: s.y, z: s.z, ry: s.ry, color: s.color })), name);
      decorations.add(m); fleets.push({ m, states, fleetPose });
    };
    const carStates = [], busStates = [], rickStates = [];
    for (let i = 0; i < cfg.movingCars; i++) { const dir = i % 2 === 0 ? 1 : -1; carStates.push({ kind: 'marine', dir, speed: 7 + rng() * 6, a: -HALF + rng() * 2 * HALF, laneOff: dir > 0 ? INNER.laneOff : -INNER.laneOff, color: vColor() }); }
    for (let i = 0; i < cfg.movingBuses; i++) { const dir = i % 2 === 0 ? 1 : -1; busStates.push({ kind: 'marine', dir, speed: 6 + rng() * 3, a: -HALF + rng() * 2 * HALF, laneOff: dir > 0 ? INNER.laneOff * 1.7 : -INNER.laneOff * 1.7, color: 0xc0392b }); }
    const av = innerAvenueXs(), st = innerStreetZs();
    for (let i = 0; i < cfg.movingCars; i++) { const ax = av[(rng() * av.length) | 0]; const dir = rng() < 0.5 ? 1 : -1; carStates.push({ kind: 'avenue', fixed: ax, dir, speed: 5 + rng() * 5, a: INNER.zMin + rng() * (INNER.zMax - INNER.zMin), laneOff: dir > 0 ? INNER.laneOff : -INNER.laneOff, color: vColor() }); }
    for (let i = 0; i < cfg.movingRick; i++) { const ax = av[(rng() * av.length) | 0]; const dir = rng() < 0.5 ? 1 : -1; rickStates.push({ kind: 'avenue', fixed: ax, dir, speed: 4 + rng() * 3, a: INNER.zMin + rng() * (INNER.zMax - INNER.zMin), laneOff: dir > 0 ? INNER.laneOff : -INNER.laneOff, color: 0x2e9e54 }); }
    for (let i = 0; i < Math.ceil(cfg.movingCars * 0.5); i++) { const sz = st[(rng() * st.length) | 0]; const dir = rng() < 0.5 ? 1 : -1; carStates.push({ kind: 'street', fixed: sz, dir, speed: 5 + rng() * 4, a: INNER.xMin + rng() * (INNER.xMax - INNER.xMin), laneOff: dir > 0 ? INNER.laneOff : -INNER.laneOff, color: vColor() }); }
    buildFleet(carGeo('car'), carStates, 'cars');
    buildFleet(carGeo('bus'), busStates, 'buses');
    buildFleet(carGeo('rick'), rickStates, 'rickshaws');

    // parked cars along the Marine Drive kerb
    const parkItems = [];
    for (let z = -HALF + 10; z <= HALF - 10; z += cfg.parkStep) {
      const cx = coastlineX(z);
      if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
      const x = cx + M.promenadeWidth + 1.7;
      parkItems.push({ x, y: groundY(x, z), z, ry: Math.atan2(coastlineX(z + 1) - cx, 1), color: vColor() });
    }
    if (parkItems.length) decorations.add(instMesh(carGeo('car'), vehMat, parkItems, 'parkedCars'));
  }

  // ----- Boats on the Arabian Sea (instanced; bob in update) -----
  if (cfg.boats) {
    const boatStates = [];
    for (let i = 0; i < cfg.boats; i++) {
      const z = -HALF + rng() * 2 * HALF, cx = coastlineX(z);
      boatStates.push({ x: cx - 22 - rng() * 230, z, phase: rng() * Math.PI * 2, ry: rng() * Math.PI * 2 });
    }
    const boatMesh = instMesh(boatGeo(SEED ^ 0x77), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.72 }), boatStates.map(s => ({ x: s.x, y: 0, z: s.z, ry: s.ry })), 'boats');
    decorations.add(boatMesh);
    addUpdater((dt, elapsed) => {
      for (let j = 0; j < boatStates.length; j++) {
        const s = boatStates[j];
        const y = MUMBAI.seaLevel + Math.sin(elapsed * 0.6 + s.phase) * 0.32;
        _fe.set(Math.sin(elapsed * 0.5 + s.phase) * 0.05, s.ry + Math.sin(elapsed * 0.18 + s.phase) * 0.12, Math.cos(elapsed * 0.42 + s.phase) * 0.05);
        _fq.setFromEuler(_fe); _fp.set(s.x, y, s.z); _fm.compose(_fp, _fq, _fs); boatMesh.setMatrixAt(j, _fm);
      }
      boatMesh.instanceMatrix.needsUpdate = true;
    });
  }

  // ----- Birds (TRUE-3D, shader-animated circling/flap) -----
  if (cfg.birds) {
    const items = [], pal = [0x2b2b2b, 0x3a3a3a, 0x4a4a4a, 0xeae6da];
    for (let i = 0; i < cfg.birds; i++) {
      items.push({ x: (rng() - 0.5) * HALF * 1.2, y: 55 + rng() * 120, z: (rng() - 0.5) * HALF * 1.2, r: 28 + rng() * 130, phase: rng() * Math.PI * 2, speed: 0.6 + rng() * 0.9, color: pal[(rng() * pal.length) | 0] });
    }
    const mat = flyingMaterial('bird'); animMats.push(mat);
    decorations.add(makeFlyer(birdGeo(), mat, items, 'birds'));
  }

  // ----- Festival kites (were view-space billboards in the flat game; now real
  //       oriented 3D diamonds that sway in-shader) -----
  if (cfg.kites) {
    const items = [], pal = [0xe23b3b, 0x2b7ad0, 0x2eaf54, 0xf0b000, 0x8a3fd0, 0xff7a2b];
    for (let i = 0; i < cfg.kites; i++) {
      const z = -HALF * 0.3 + rng() * HALF * 0.85, cx = coastlineX(z);
      items.push({ x: cx + 8 + rng() * 45, y: 28 + rng() * 42, z, r: 0, phase: rng() * Math.PI * 2, speed: 0.6 + rng() * 0.7, color: pal[(rng() * pal.length) | 0] });
    }
    const mat = flyingMaterial('kite'); animMats.push(mat);
    decorations.add(makeFlyer(kiteGeo(), mat, items, 'kites'));
  }

  // ----- Promenade / beach crowd (instanced figures; clothing via instanceColor) -----
  if (cfg.people) {
    const items = [], pal = [0xd23b2e, 0x1f7ab0, 0x2e9e54, 0xe0a52a, 0x7a3fa0, 0xe8e8e8, 0xff7a2b, 0x2bb0c0];
    const ch = ZONES.chowpatty;
    for (let i = 0; i < cfg.people; i++) {
      let x, z;
      if (rng() < 0.32) { // Chowpatty beach
        const a = rng() * Math.PI * 2, rr = rng() * ch.r * 0.7;
        x = ch.x + Math.cos(a) * rr; z = ch.z + Math.sin(a) * rr;
        if (isSea(x, z)) continue;
      } else { // promenade
        z = -HALF + rng() * 2 * HALF; const cx = coastlineX(z);
        if (Math.hypot(cx - ch.x, z - ch.z) < ch.r) continue;
        x = cx + 2.5 + rng() * 5.5;
      }
      items.push({ x, y: groundY(x, z), z, ry: rng() * Math.PI * 2, color: pal[(rng() * pal.length) | 0] });
    }
    if (items.length) decorations.add(instMesh(personGeo(), new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }), items, 'people'));
  }

  // ----- Chowpatty giant wheel (rotating spinner; static support) -----
  if (cfg.giantWheel) {
    const ch = ZONES.chowpatty;
    const wx = ch.x + ch.r * 0.5, wz = ch.z + ch.r * 0.2;
    const wy = terrainSampler(wx, wz);
    const gw = giantWheelGeo();
    const hubY = 18;
    const support = new THREE.Mesh(gw.support, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.3 }));
    support.position.set(wx, wy + hubY, wz); support.name = 'giantWheelSupport'; decorations.add(support);
    const spinner = new THREE.Mesh(gw.spinner, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.3 }));
    spinner.position.set(wx, wy + hubY, wz); spinner.name = 'giantWheel'; decorations.add(spinner);
    addUpdater((dt, elapsed) => { spinner.rotation.z = elapsed * 0.18; });
    registerObstacle({ type: 'cyl', x: wx, z: wz, r: 6, top: wy + 2 });
  }

  // ============================================================
  // Public samplers + per-frame update.
  // ============================================================
  const obstacleSampler = (x, z) => {
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      if (o.type === 'cyl') { const dx = x - o.x, dz = z - o.z; if (dx * dx + dz * dz < o.r * o.r) return o.top; }
      else if (o.type === 'aabb') { if (x > o.x0 && x < o.x1 && z > o.z0 && z < o.z1) return o.top; }
    }
    return null;
  };

  function update(dt, elapsed) {
    // shader-driven motion (sky / water / birds / kites): one uniform tick each.
    for (let i = 0; i < animMats.length; i++) { const m = animMats[i]; if (m.uniforms && m.uniforms.uTime) m.uniforms.uTime.value = elapsed; }
    // traffic fleets.
    for (let f = 0; f < fleets.length; f++) {
      const fl = fleets[f], states = fl.states, mm = fl.m;
      for (let j = 0; j < states.length; j++) {
        const s = states[j];
        s.a += s.dir * s.speed * dt;
        if (s.kind === 'street') { if (s.a > INNER.xMax + 8) s.a = INNER.xMin - 8; else if (s.a < INNER.xMin - 8) s.a = INNER.xMax + 8; }
        else { if (s.a > HALF) s.a = -HALF; else if (s.a < -HALF) s.a = HALF; }
        const p = fl.fleetPose(s);
        _fe.set(0, p.ry, 0); _fq.setFromEuler(_fe); _fp.set(p.x, p.y, p.z); _fm.compose(_fp, _fq, _fs); mm.setMatrixAt(j, _fm);
      }
      mm.instanceMatrix.needsUpdate = true;
    }
    // boats / wheel / misc.
    for (let i = 0; i < updaters.length; i++) { try { updaters[i](dt, elapsed); } catch (e) { /* keep others alive */ } }
  }

  console.log('[mumbai] ready', { tier, obstacles: obstacles.length, fleets: fleets.length, updaters: updaters.length });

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

// ============================================================
// Module-level builders used by createMumbai.
// ============================================================

/** A strip mesh hugging the curved coastline between inland offsets inA..inB. */
function coastRibbon(inA, inB, zSteps, yLift, skipFn, HALF) {
  const rows = [];
  for (let s = 0; s <= zSteps; s++) {
    const z = -HALF + (s / zSteps) * 2 * HALF;
    const cx = coastlineX(z);
    rows.push({ z, xa: cx + inA, xb: cx + inB, skip: skipFn ? skipFn(z, cx) : false });
  }
  const pos = [], uv = [], idx = [];
  for (let s = 0; s < rows.length; s++) {
    const r = rows[s];
    pos.push(r.xa, groundY(r.xa, r.z) + yLift, r.z);
    pos.push(r.xb, groundY(r.xb, r.z) + yLift, r.z);
    uv.push(0, r.z * 0.2); uv.push(1, r.z * 0.2);
  }
  for (let s = 1; s < rows.length; s++) {
    if (rows[s].skip || rows[s - 1].skip) continue;
    const a = (s - 1) * 2, b = (s - 1) * 2 + 1, c = s * 2, d = s * 2 + 1;
    idx.push(a, c, b, b, c, d);
  }
  if (!idx.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx); g.computeVertexNormals();
  return g;
}

/** MeshStandardMaterial with a procedural facade texture, tiled per-instance via
 *  an `aUvScale` instanced attribute (so tall/short towers tile at a consistent
 *  storey size). instanceColor tints each building; safe headless (map null). */
function makeFacadeMat(kind, seed, opts = {}) {
  const tex = makeFacadeTexture(kind, seed);
  const m = new THREE.MeshStandardMaterial({
    color: 0xffffff, map: tex || null,
    roughness: opts.roughness != null ? opts.roughness : 0.82,
    metalness: opts.metalness != null ? opts.metalness : 0.0,
  });
  m.onBeforeCompile = (shader) => {
    shader.vertexShader = 'attribute vec2 aUvScale;\n' + shader.vertexShader.replace(
      '#include <uv_vertex>',
      '#include <uv_vertex>\n#ifdef USE_MAP\n\tvMapUv *= (aUvScale.x > 0.0 ? aUvScale : vec2(1.0));\n#endif'
    );
  };
  return m;
}

/** Instanced tower mesh. items: {x,y,z,w,h,d,ry,color}. Base sits at instance y. */
function buildTowerMesh(items, mat, name) {
  if (!items.length) return null;
  const geo = new THREE.BoxGeometry(1, 1, 1); geo.translate(0, 0.5, 0);
  const n = items.length;
  const uvs = new Float32Array(n * 2);
  const m = new THREE.InstancedMesh(geo, mat, n);
  m.name = name; m.castShadow = true; m.receiveShadow = true;
  const mm = new THREE.Matrix4(), qq = new THREE.Quaternion(), ee = new THREE.Euler(), pp = new THREE.Vector3(), ss = new THREE.Vector3(), cc = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const it = items[i];
    ee.set(0, it.ry || 0, 0); qq.setFromEuler(ee);
    pp.set(it.x, it.y, it.z); ss.set(it.w, it.h, it.d);
    mm.compose(pp, qq, ss); m.setMatrixAt(i, mm);
    cc.set(it.color == null ? 0xffffff : it.color); m.setColorAt(i, cc);
    uvs[i * 2] = Math.max(1, Math.round(it.w / 4)); uvs[i * 2 + 1] = Math.max(1, Math.round(it.h / 3));
  }
  geo.setAttribute('aUvScale', new THREE.InstancedBufferAttribute(uvs, 2));
  m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true;
  return m;
}

/** Thin cylinder strut from (a) to (b), vertex-coloured `hex`. */
function strut(ax, ay, az, bx, by, bz, r, hex) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-3;
  const geo = new THREE.CylinderGeometry(r, r, len, 6); geo.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx, dy, dz).normalize());
  geo.applyQuaternion(q); geo.translate(ax, ay, az);
  return paint(geo, hex);
}

/** Gateway of India — basalt arch monument + honey dome. Local: base y=0, the
 *  grand facade + plaza steps face the sea (-X). Returns {stone, accent}. */
function buildGatewayGeo(ti) {
  const Wz = 24, Dx = 18, Hwall = 18, Wo = 9, Sh = 9, yb = 1.2;
  const pierW = (Wz - Wo) / 2;
  const parts = [], accent = [];
  let g = new THREE.BoxGeometry(Dx + 4, 1.4, Wz + 4); g.translate(0, 0.5, 0); parts.push(paint(g, COL.basaltDk));
  for (const sgn of [-1, 1]) { const pg = new THREE.BoxGeometry(Dx, Hwall, pierW); pg.translate(0, yb + Hwall / 2, sgn * (Wo / 2 + pierW / 2)); parts.push(paint(pg, COL.basalt)); }
  g = new THREE.BoxGeometry(Dx, Hwall - Sh, Wo); g.translate(0, yb + (Sh + Hwall) / 2, 0); parts.push(paint(g, COL.basalt));
  g = new THREE.BoxGeometry(Dx + 0.3, 1.9, 1.9); g.rotateX(Math.PI / 4); g.translate(0, yb + Sh + 0.4, 0); parts.push(paint(g, COL.basaltLt));
  g = new THREE.BoxGeometry(Dx + 2.2, 0.6, Wz + 2.2); g.translate(0, yb + Hwall - 0.3, 0); parts.push(paint(g, COL.basaltLt));
  g = new THREE.BoxGeometry(Dx + 1.0, 1.0, Wz + 1.0); g.translate(0, yb + Hwall + 0.4, 0); parts.push(paint(g, COL.basalt));
  for (let z = -Wz / 2 + 1; z <= Wz / 2 - 1; z += 2.4) for (const s of [1, -1]) { const m = new THREE.BoxGeometry(0.6, 1.1, 1.1); m.translate(s * (Dx / 2 + 0.2), yb + Hwall + 1.3, z); parts.push(paint(m, COL.basaltLt)); }
  g = new THREE.BoxGeometry(Dx * 0.5, 3.5, Wz * 0.5); g.translate(0, yb + Hwall + 0.9 + 1.75, 0); parts.push(paint(g, COL.basalt));
  const drumY = yb + Hwall + 0.9 + 3.5, drumH = 3.0, drumR = 6.5;
  g = new THREE.CylinderGeometry(drumR, drumR, drumH, 8); g.translate(0, drumY + drumH / 2, 0); parts.push(paint(g, COL.basaltLt));
  const domeY = drumY + drumH, domeH = 10;
  g = new THREE.SphereGeometry(drumR + 0.6, 24, 12, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, domeH / (drumR + 0.6), 1); g.translate(0, domeY, 0); parts.push(paint(g, COL.basaltLt));
  g = new THREE.CylinderGeometry(0.1, 0.4, 2.0, 8); g.translate(0, domeY + domeH + 0.6, 0); accent.push(paint(g, COL.gold));
  g = new THREE.SphereGeometry(0.5, 8, 6); g.translate(0, domeY + domeH + 0.3, 0); accent.push(paint(g, COL.gold));
  if (ti >= 1) for (const c of [[-1, -1], [-1, 1], [1, -1], [1, 1]]) { const cd = new THREE.SphereGeometry(1.4, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2); cd.scale(1, 1.3, 1); cd.translate(c[0] * (Dx * 0.22), yb + Hwall + 1.2, c[1] * (Wz * 0.25)); parts.push(paint(cd, COL.basaltLt)); }
  const nSteps = ti === 0 ? 3 : 5;
  for (let s = 0; s < nSteps; s++) { const stp = new THREE.BoxGeometry(2.0, 0.4, Wz + 4 - s * 1.2); stp.translate(-Dx / 2 - 1.0 - s * 1.9, yb - 0.4 - s * 0.4, 0); parts.push(paint(stp, COL.step)); }
  for (const sgn of [-1, 1]) { const pole = new THREE.CylinderGeometry(0.18, 0.24, 12, 6); pole.translate(-Dx / 2 - 3.5, yb + 6, sgn * (Wz / 2 + 2)); parts.push(paint(pole, COL.poleGrey)); }
  return { stone: mergeParts(parts), accent: accent.length ? mergeParts(accent) : null };
}

/** Taj Mahal Palace Hotel — cream colonial block + central RED ribbed dome +
 *  corner cupolas. Local: base y=0, harbour face -X. Returns {stone, accent}. */
function buildTajGeo(ti) {
  const D = 86, W = 58, halfD = 43, halfW = 29;
  const groundH = 6, floorH = 4.2, floors = 7, bodyTop = groundH + floors * floorH;
  const parts = [], accent = [];
  let g = new THREE.BoxGeometry(D + 4, 1.6, W + 4); g.translate(0, 0.8, 0); parts.push(paint(g, COL.terraDk));
  g = new THREE.BoxGeometry(D, bodyTop, W); g.translate(0, 1.6 + bodyTop / 2, 0); parts.push(paint(g, COL.cream));
  g = new THREE.BoxGeometry(D + 0.3, groundH, W + 0.3); g.translate(0, 1.6 + groundH / 2, 0); parts.push(paint(g, COL.creamWarm));
  for (let i = 1; i <= floors; i++) { const b = new THREE.BoxGeometry(D + 0.5, 0.35, W + 0.5); b.translate(0, 1.6 + groundH + (i - 1) * floorH, 0); parts.push(paint(b, COL.terracotta)); }
  g = new THREE.BoxGeometry(D + 1.4, 0.9, W + 1.4); g.translate(0, 1.6 + bodyTop, 0); parts.push(paint(g, COL.creamLt));
  const py = 1.6 + bodyTop + 0.45 + 1.0;
  for (const s of [1, -1]) { let pp = new THREE.BoxGeometry(D + 1.4, 2.0, 0.5); pp.translate(0, py, s * (halfW + 0.45)); parts.push(paint(pp, COL.creamLt)); pp = new THREE.BoxGeometry(0.5, 2.0, W + 1.4); pp.translate(s * (halfD + 0.45), py, 0); parts.push(paint(pp, COL.creamLt)); }
  const towerS = 22, towerY = 1.6 + bodyTop;
  g = new THREE.BoxGeometry(towerS, 5.2, towerS); g.translate(0, towerY + 2.6, 0); parts.push(paint(g, COL.cream));
  const drumY = towerY + 4.0, drumH = 6.0, drumR = 10;
  g = new THREE.CylinderGeometry(drumR, drumR, drumH, 8); g.translate(0, drumY + drumH / 2, 0); parts.push(paint(g, COL.creamLt));
  g = new THREE.TorusGeometry(drumR - 0.2, 0.5, 4, 16); g.rotateX(Math.PI / 2); g.translate(0, drumY + drumH, 0); accent.push(paint(g, COL.gold));
  const domeY = drumY + drumH, domeH = 14;
  g = new THREE.SphereGeometry(drumR + 0.6, 28, 14, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, domeH / (drumR + 0.6), 1); g.translate(0, domeY, 0); accent.push(paint(g, COL.domeRed));
  g = new THREE.CylinderGeometry(0.12, 0.5, 3.0, 8); g.translate(0, domeY + domeH + 1.0, 0); accent.push(paint(g, COL.gold));
  g = new THREE.SphereGeometry(0.7, 8, 6); g.translate(0, domeY + domeH + 0.4, 0); accent.push(paint(g, COL.gold));
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const cy = 1.6 + bodyTop + 1.0;
    const drum = new THREE.CylinderGeometry(2.0, 2.0, 2.4, 8); drum.translate(sx * (halfD - 4), cy + 1.2, sz * (halfW - 4)); parts.push(paint(drum, COL.creamLt));
    const cd = new THREE.SphereGeometry(2.2, 12, 8, 0, Math.PI * 2, 0, Math.PI / 2); cd.scale(1, 1.4, 1); cd.translate(sx * (halfD - 4), cy + 2.4, sz * (halfW - 4)); accent.push(paint(cd, COL.domeRed));
  }
  if (ti >= 1) for (let f = 0; f < floors; f++) { const wy = 1.6 + groundH + f * floorH + 1.0; for (let z = -halfW + 4; z <= halfW - 4; z += 5) { const wgeo = new THREE.BoxGeometry(0.4, 2.2, 2.0); wgeo.translate(-halfD - 0.05, wy, z); parts.push(paint(wgeo, COL.glassDk)); } }
  return { stone: mergeParts(parts), accent: accent.length ? mergeParts(accent) : null };
}

/** Chowpatty giant (Ferris) wheel. Local: hub at origin, wheel in XY plane, axle
 *  along Z. Returns {support (static), spinner (rotated about Z in update)}. */
function giantWheelGeo() {
  const R = 15, spokeN = 16, hubY = 18;
  const spin = [];
  for (const zo of [-1.2, 1.2]) { const rim = new THREE.TorusGeometry(R, 0.35, 6, 40); rim.translate(0, 0, zo); spin.push(paint(rim, COL.poleGrey)); }
  for (let i = 0; i < spokeN; i++) { const a = (i / spokeN) * Math.PI * 2; const sp = new THREE.BoxGeometry(R, 0.12, 0.12); sp.translate(R / 2, 0, 0); sp.rotateZ(a); spin.push(paint(sp, COL.poleGrey)); }
  const hub = new THREE.CylinderGeometry(1.2, 1.2, 3.2, 12); hub.rotateX(Math.PI / 2); spin.push(paint(hub, COL.gold));
  const gPal = [0xd23b2e, 0x2b7ad0, 0x2eaf54, 0xf0b000, 0x8a3fd0, 0xff7a2b, 0xe8e8e8];
  for (let i = 0; i < spokeN; i++) { const a = (i / spokeN) * Math.PI * 2; const cab = new THREE.BoxGeometry(1.8, 1.6, 2.0); cab.translate(Math.cos(a) * R, Math.sin(a) * R, 0); spin.push(paint(cab, gPal[i % gPal.length])); }
  const sup = [];
  for (const z of [-3, 3]) {
    sup.push(strut(-R * 0.6, -hubY, z, 0, 0, z, 0.4, COL.poleGrey));
    sup.push(strut(R * 0.6, -hubY, z, 0, 0, z, 0.4, COL.poleGrey));
  }
  sup.push(strut(0, 0, -3, 0, 0, 3, 0.35, COL.gold));
  for (const z of [-3, 3]) for (const sx of [-1, 1]) { const foot = new THREE.BoxGeometry(2.2, 0.7, 1.6); foot.translate(sx * R * 0.6, -hubY + 0.35, z); sup.push(paint(foot, COL.dark)); }
  return { support: mergeParts(sup), spinner: mergeParts(spin) };
}

export { createMumbai };
export default createMumbai;

