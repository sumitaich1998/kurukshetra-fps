/**
 * skyLife.js — SVNIT campus map: bright daytime sky + midday lighting + life.
 *
 * Builder contract (see layout.js):
 *   export function buildSkyAndLife(scene, ctx) -> { sun, ambient, sky }
 *
 * What this module owns:
 *   1. A single-draw-call procedural clear-DAY sky dome: graduated blue (deep
 *      azure zenith -> pale hazy horizon), soft drifting cumulus, and a humid
 *      horizon haze band. The renderer finds it by name ('sky') and bakes a PMREM
 *      IBL env from it, so the dome colours also drive PBR ambient + reflections.
 *   2. Crisp midday lighting tuned for the ACES/PBR pipeline: a high near-white
 *      DirectionalLight key (sun + shadows, driven by the renderer), a sky/ground
 *      HemisphereLight, and a low AmbientLight floor. Sky colours stay below clip.
 *   3. A gentle daytime FogExp2 haze (light blue-white).
 *   4. Ambient campus life (instanced, cheap, tier-gated, animated): STUDENTS
 *      walking and CYCLISTS riding ALONG the deployed surveyed road graph
 *      (`SURVEYED_ROADS_WGS84` from layout.js), not loose approximations. Each
 *      relevant road LineString is converted ONCE at build into a game-space
 *      follow-path: open roads become a closed two-lane "racetrack" loop (out on
 *      one verge, a smooth rounded turnaround at each end, back on the other) so
 *      pedestrians/cyclists wrap seamlessly with no pops; roads that are already
 *      loops become a single offset ring. NPCs advance by arc-length along
 *      precomputed cumulative segment lengths (segment interpolation), terrain-
 *      following via layout.groundY, with shader-driven leg/arm swing (students)
 *      and spinning wheels + lean (cyclists). Routes include the Gate1->Bhabha
 *      straight avenue, the gate->admin->library->Gajjar spine, the Hostel
 *      8/9/10 spine, the Bhabha/Vivekananda internal loop and other surveyed
 *      connectors. Plus a light flock of birds over the campus.
 *
 * Perf: the sky is 1 draw call; people/cyclists/birds are InstancedMesh; limb/
 * wheel/bird motion is in-shader; road follow-paths are built once and the
 * per-frame updater preallocates all scratch (ZERO allocation per frame, no road
 * coordinates are mutated). Nothing here casts shadows.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SVNIT, ZONES, HOSTELS, SURVEYED_ROADS_WGS84, wgs84ToGame, groundY } from './layout.js';

const TAU = Math.PI * 2;

/** Pick a tier-scaled value: [low, medium, high, ultra]. */
function byTier(tier, low, med, high, ultra) {
  switch (tier) {
    case 'low': return low;
    case 'high': return high;
    case 'ultra': return ultra;
    default: return med; // medium / unknown -> A54 target
  }
}

// =============================================================================
// SURVEYED-ROAD FOLLOW-PATHS (build-time conversion of the DEPLOYED road graph)
// -----------------------------------------------------------------------------
// We read SURVEYED_ROADS_WGS84 + wgs84ToGame() (never mutate them), convert each
// relevant road LineString into a CLOSED game-space loop, and precompute
// cumulative segment lengths so NPCs can be sampled by arc-length with O(1)
// amortised cost and ZERO per-frame allocation.
//   - open roads  -> a two-lane "racetrack" loop (out at +lane, rounded far cap,
//     back at -lane, rounded near cap) so traffic runs both ways and wraps with
//     a smooth turnaround (no teleport pop at the ends).
//   - already-closed roads -> a single offset ring (one travel lane).
// Lane half-offsets are a fraction of each road's RENDERED half-width (mirrors
// terrainGreen.buildRoads) so NPCs stay on the actual paving, never in buildings.
// =============================================================================

// Rendered road half-widths (must mirror terrainGreen.buildRoads ribbon widths).
const ROAD_HALF_W = {
  road_main_gate_to_bhabha_straight: 7.0,
  road_gate_admin_library_gajjar_spine: 5.3,
  road_west_gate_academic_connector: 4.3,
  road_academic_west_service_grid: 4.0,
  road_academic_mid_cross_road: 4.0,
  road_library_maths_loop: 4.2,
  road_library_sports_connector: 4.3,
  road_sports_west_service_path: 5.5,
  road_athletics_edge_connector: 4.5,
  road_hostel_8_9_10_spine: 6.5,
  road_bhabha_vivekananda_internal_loop: 5.4,
  road_south_hostel_connector: 7.0,
  road_ne_residential_connector: 4.3,
  road_north_frontage: 9.0,
};

/** A surveyed road -> game-space {x,z} polyline (reads only; no mutation). */
function roadToGamePts(id) {
  const coords = SURVEYED_ROADS_WGS84[id] || [];
  const pts = [];
  for (let i = 0; i < coords.length; i++) {
    const g = wgs84ToGame(coords[i][1], coords[i][0]); // coords are [lng, lat]
    pts.push({ x: g.x, z: g.z });
  }
  return pts;
}

/** Is this polyline a closed loop (first ~= last)? */
function isClosedLoop(pts) {
  if (pts.length < 4) return false;
  const a = pts[0], b = pts[pts.length - 1];
  return Math.hypot(a.x - b.x, a.z - b.z) < 3.0;
}

/** Resample a polyline at ~`step` metres (smoother caps + even segment lengths). */
function densifyPts(pts, step) {
  if (pts.length < 2) return pts.slice();
  const out = [{ x: pts[0].x, z: pts[0].z }];
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    const d = Math.hypot(b.x - a.x, b.z - a.z);
    const n = Math.max(1, Math.round(d / step));
    for (let j = 1; j <= n; j++) { const t = j / n; out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t }); }
  }
  return out;
}

/** Unit tangent at vertex i (central difference) -> [tx, tz]. */
function unitTangent(pts, i) {
  const a = pts[Math.max(0, i - 1)], b = pts[Math.min(pts.length - 1, i + 1)];
  let tx = b.x - a.x, tz = b.z - a.z; const l = Math.hypot(tx, tz) || 1;
  return [tx / l, tz / l];
}

/** Build a CLOSED racetrack loop hugging an OPEN road centreline.
 *  perp = (-tz, tx); outbound is +lane, return is -lane, joined by rounded caps. */
function makeRacetrack(pts, lane, capSegs) {
  const n = pts.length;
  const loop = [];
  for (let i = 0; i < n; i++) { const t = unitTangent(pts, i); loop.push({ x: pts[i].x - t[1] * lane, z: pts[i].z + t[0] * lane }); }
  { // far cap around the last point: +perp -> -perp sweeping through +tangent
    const c = pts[n - 1], t = unitTangent(pts, n - 1), ang = Math.atan2(t[0], -t[1]);
    for (let k = 1; k < capSegs; k++) { const th = ang - Math.PI * (k / capSegs); loop.push({ x: c.x + Math.cos(th) * lane, z: c.z + Math.sin(th) * lane }); }
  }
  for (let i = n - 1; i >= 0; i--) { const t = unitTangent(pts, i); loop.push({ x: pts[i].x + t[1] * lane, z: pts[i].z - t[0] * lane }); }
  { // near cap around the first point: -perp -> +perp sweeping through -tangent
    const c = pts[0], t = unitTangent(pts, 0), ang = Math.atan2(t[0], -t[1]);
    for (let k = 1; k < capSegs; k++) { const th = ang - Math.PI - Math.PI * (k / capSegs); loop.push({ x: c.x + Math.cos(th) * lane, z: c.z + Math.sin(th) * lane }); }
  }
  return loop;
}

/** Build a single offset ring from an already-closed road loop. */
function makeOffsetRing(pts, lane) {
  let src = pts;
  if (pts.length > 2 && Math.hypot(pts[0].x - pts[pts.length - 1].x, pts[0].z - pts[pts.length - 1].z) < 1e-3) src = pts.slice(0, -1);
  const n = src.length, ring = [];
  for (let i = 0; i < n; i++) {
    const a = src[(i - 1 + n) % n], b = src[(i + 1) % n];
    let tx = b.x - a.x, tz = b.z - a.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
    ring.push({ x: src[i].x - tz * lane, z: src[i].z + tx * lane });
  }
  return ring;
}

/** Pack a CLOSED {x,z} loop into typed arrays + cumulative segment lengths. */
function makePath(loopPts) {
  const n = loopPts.length;
  const xs = new Float32Array(n), zs = new Float32Array(n);
  for (let i = 0; i < n; i++) { xs[i] = loopPts[i].x; zs[i] = loopPts[i].z; }
  const segCount = n;                                   // closed: n segments (n-1 -> 0 closes)
  const cum = new Float32Array(segCount + 1);
  let acc = 0;
  for (let i = 0; i < segCount; i++) {
    const b = (i + 1) % n;
    acc += Math.hypot(xs[b] - xs[i], zs[b] - zs[i]);
    cum[i + 1] = acc;
  }
  return { xs, zs, cum, n, segCount, total: acc || 1 };
}

/** Longest contiguous run of points within the world box. A couple of surveyed
 *  roads (the frontage) extend past the ±worldHalfSize edge; clipping keeps NPCs
 *  on the visible ground grid without distorting the in-bounds geometry. */
function clipToWorld(pts, margin) {
  const lim = SVNIT.worldHalfSize - margin;
  let bestStart = 0, bestLen = 0, curStart = -1;
  for (let i = 0; i <= pts.length; i++) {
    const ok = i < pts.length && Math.abs(pts[i].x) <= lim && Math.abs(pts[i].z) <= lim;
    if (ok) { if (curStart < 0) curStart = i; }
    else if (curStart >= 0) { const len = i - curStart; if (len > bestLen) { bestLen = len; bestStart = curStart; } curStart = -1; }
  }
  return bestLen >= 2 ? pts.slice(bestStart, bestStart + bestLen) : pts;
}

/** Convert a list of road ids into closed follow-paths (lane = fraction of the
 *  road's rendered half-width). */
function buildRoadTracks(ids, laneFrac, capSegs, step) {
  const out = [];
  for (let k = 0; k < ids.length; k++) {
    const id = ids[k];
    const raw = clipToWorld(roadToGamePts(id), 12);
    if (raw.length < 2) continue;
    const lane = (ROAD_HALF_W[id] || 5.0) * laneFrac;
    const dens = densifyPts(raw, step);
    const loop = isClosedLoop(dens) ? makeOffsetRing(dens, lane) : makeRacetrack(dens, lane, capSegs);
    if (loop.length >= 3) out.push(makePath(loop));
  }
  return out;
}

// Shared sampling scratch (mutated in place every frame -> zero allocation).
const _smp = { x: 0, z: 0, tx: 0, tz: 0, seg: 0 };
/** Sample a closed path at arc-distance `s` (0..total), caching the segment in
 *  `seg`. Writes position + unit tangent + advanced seg into the shared `_smp`. */
function samplePath(P, s, seg) {
  const cum = P.cum, segCount = P.segCount, n = P.n;
  if (seg < 0) seg = 0; else if (seg > segCount - 1) seg = segCount - 1;
  while (seg < segCount - 1 && s >= cum[seg + 1]) seg++;
  while (seg > 0 && s < cum[seg]) seg--;
  const b = (seg + 1) % n;
  const segLen = (cum[seg + 1] - cum[seg]) || 1;
  const t = (s - cum[seg]) / segLen;
  const ax = P.xs[seg], az = P.zs[seg];
  const dx = P.xs[b] - ax, dz = P.zs[b] - az;
  _smp.x = ax + dx * t; _smp.z = az + dz * t;
  const il = 1 / segLen; _smp.tx = dx * il; _smp.tz = dz * il;
  _smp.seg = seg;
}

/** Bake a flat per-geometry vertex colour (merge-compatible static props). */
function colGeom(geom, hex) {
  const c = new THREE.Color(hex);
  const n = geom.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  geom.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geom;
}

/** A parked bicycle rack: ground rail + a row of simplified, varied-colour bikes
 *  (static — one merged geometry, instanced per spot). Bikes face +x. */
function makeBicycleRackGeometry() {
  const FRAMES = [0xcf4b3a, 0x3a6ea5, 0x46c06b, 0xf2c14e, 0x8a8f98, 0xe07b39];
  const TIRE = 0x16181b, METAL = 0x9a9ea6, SEAT = 0x222428;
  const n = 5, span = 4.0;
  const parts = [colGeom(new THREE.BoxGeometry(0.1, 0.45, span + 0.5).translate(0.62, 0.22, 0), METAL)]; // stand rail
  for (let i = 0; i < n; i++) {
    const z = -span / 2 + span * (i / (n - 1));
    const col = FRAMES[i % FRAMES.length];
    for (const wx of [-0.55, 0.55]) {
      parts.push(colGeom(new THREE.CylinderGeometry(0.30, 0.30, 0.05, 10).rotateX(Math.PI / 2).translate(wx, 0.30, z), TIRE));
    }
    parts.push(colGeom(new THREE.BoxGeometry(1.02, 0.06, 0.06).translate(0, 0.5, z), col));      // top tube
    parts.push(colGeom(new THREE.BoxGeometry(0.06, 0.5, 0.06).translate(-0.42, 0.45, z), col));   // seat tube
    parts.push(colGeom(new THREE.BoxGeometry(0.06, 0.56, 0.06).translate(0.5, 0.5, z), col));      // head tube
    parts.push(colGeom(new THREE.BoxGeometry(0.24, 0.06, 0.1).translate(-0.42, 0.75, z), SEAT));   // saddle
    parts.push(colGeom(new THREE.BoxGeometry(0.06, 0.05, 0.36).translate(0.5, 0.79, z), METAL));   // handlebar
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

export function buildSkyAndLife(scene, ctx) {
  const rng = (ctx && typeof ctx.rng === 'function') ? ctx.rng : Math.random;
  const group = (ctx && ctx.group) || scene;
  const addUpdater = (ctx && typeof ctx.addUpdater === 'function') ? ctx.addUpdater : function () {};
  const terrain = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : groundY;
  const params = (ctx && ctx.qualityManager && ctx.qualityManager.params) || {};
  const tier = params.tier || 'medium';
  const fogMul = (typeof params.fogDensityMul === 'number') ? params.fogDensityMul : 1.0;
  const half = (ctx && ctx.worldHalfSize) || SVNIT.worldHalfSize;

  // Sun: a high midday key biased toward the south-east. The sky disc, the IBL
  // bake and the DirectionalLight all share this direction.
  const SUN_POS = new THREE.Vector3(140, 300, 110);
  const sunDir = SUN_POS.clone().normalize();
  const sunAz = new THREE.Vector2(sunDir.x, sunDir.z).normalize();
  const windDir = new THREE.Vector2(0.85, 0.5).normalize();

  // ============================================================
  // 1. CLEAR-DAY SKY DOME (one draw call)
  // ============================================================
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:     { value: 0 },
      cZenith:   { value: new THREE.Color(0x2767cf) }, // deep clear azure (up)
      cMid:      { value: new THREE.Color(0x5e9be3) }, // mid sky blue
      cHorizon:  { value: new THREE.Color(0xcfe2ee) }, // pale sky at the horizon
      cHaze:     { value: new THREE.Color(0xc2d4de) }, // humid horizon haze band
      cGround:   { value: new THREE.Color(0xb4c7d2) }, // below-horizon ground haze
      uSunN:     { value: sunDir },
      uSunAz:    { value: sunAz },
      uWind:     { value: windDir },
      uSunColor: { value: new THREE.Color(0xfff6e2) },
      uCloud:    { value: 0.9 },
      uCirrus:   { value: (tier === 'high' || tier === 'ultra') ? 1.0 : 0.0 }, // thin high cloud: HQ only
      uLayer2:   { value: (tier === 'high' || tier === 'ultra') ? 1.0 : 0.0 }, // 2nd cumulus deck: HQ only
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
      uniform vec3  cZenith;
      uniform vec3  cMid;
      uniform vec3  cHorizon;
      uniform vec3  cHaze;
      uniform vec3  cGround;
      uniform vec3  uSunN;
      uniform vec2  uSunAz;
      uniform vec2  uWind;
      uniform vec3  uSunColor;
      uniform float uCloud;
      uniform float uCirrus;
      uniform float uLayer2;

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
          p *= 2.03;
          a *= 0.5;
        }
        return v;
      }

      void main() {
        vec3 dir = normalize(vDir);
        float h = dir.y;

        // Graduated clear-day blue (pale horizon -> rich azure zenith).
        vec3 col = mix(cHorizon, cMid, smoothstep(0.0, 0.30, h));
        col = mix(col, cZenith, smoothstep(0.18, 0.92, pow(clamp(h, 0.0, 1.0), 0.7)));
        col = mix(cGround, col, smoothstep(-0.16, 0.02, h));

        // Humid horizon: broad pale band + slight desaturation so distant
        // buildings/trees fade softly into the sky.
        float hz = smoothstep(0.26, -0.05, h);
        col = mix(col, cHaze, hz * 0.70);
        float lum = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(col, vec3(lum), hz * 0.16);

        // Sun disc + layered scattering halo (tight inner glow + soft outer
        // aureole; HDR -> blooms in post).
        float mu = clamp(dot(dir, uSunN), -1.0, 1.0);
        float ang = acos(mu);
        float disc = smoothstep(0.045, 0.020, ang);
        float halo = smoothstep(0.55, 0.0, ang);
        float inner = smoothstep(0.16, 0.0, ang);
        col += uSunColor * (disc * 6.5 + halo * halo * 0.34 + inner * inner * 0.55);

        // Warm forward-scatter glow low toward the sun azimuth (broader, humid air).
        float az = dot(normalize(dir.xz + vec2(1e-5)), uSunAz);
        float low = smoothstep(0.5, 0.0, h);
        col += uSunColor * pow(max(az, 0.0), 3.2) * low * 0.17;

        // Soft drifting cumulus: domain-warped fbm on a high "ceiling", two
        // layers + varied coverage + a sun-offset sample for puffy volume.
        if (h > 0.02) {
          vec2 cuv = dir.xz / (h + 0.14);
          float t = uTime;
          vec2 q = vec2(
            vnoise(cuv * 0.50 + vec2(0.013 * t, 0.0)),
            vnoise(cuv * 0.50 + vec2(7.3, 0.011 * t))
          ) - 0.5;
          vec2 p1 = cuv * 0.70 + q * 0.9 + uWind * (0.010 * t);
          vec2 p2 = cuv * 1.75 + q * 0.5 + uWind * (0.017 * t) + 9.1;
          float base = fbm(p1);
          float det  = fbm(p2);
          float density = base * 0.64 + det * 0.36;

          float covMask = vnoise(cuv * 0.20 + vec2(0.008 * t, 0.0));
          float thr = mix(0.60, 0.40, covMask);
          float cloud = smoothstep(thr, thr + 0.16, density);

          float dSun = fbm(p1 + uSunAz * 0.16);
          float litv = clamp((density - dSun) * 3.5 + 0.5, 0.0, 1.0);

          float altMask = smoothstep(0.02, 0.16, h) * (1.0 - smoothstep(0.78, 1.0, h) * 0.30);
          float a = cloud * altMask * uCloud;

          vec3 lo = vec3(0.58, 0.62, 0.71);
          vec3 hi = vec3(1.00, 0.99, 0.96);
          vec3 cc = mix(lo, hi, litv);
          cc += uSunColor * pow(max(mu, 0.0), 6.0) * 0.12;
          col = mix(col, cc, a);
        }

        // Second, faster-drifting cumulus deck for parallax depth (HQ only; the
        // coherent uniform branch keeps MEDIUM/LOW at zero cost).
        if (uLayer2 > 0.5 && h > 0.05) {
          vec2 cuv2 = dir.xz / (h + 0.20);
          float t2 = uTime;
          vec2 pp = cuv2 * 1.15 + uWind * (0.022 * t2) + 21.0;
          float d2 = fbm(pp);
          float cov2 = vnoise(cuv2 * 0.16 - vec2(0.006 * t2, 0.0));
          float thr2 = mix(0.62, 0.46, cov2);
          float cl2 = smoothstep(thr2, thr2 + 0.14, d2);
          float dSun2 = fbm(pp + uSunAz * 0.2);
          float lit2 = clamp((d2 - dSun2) * 3.2 + 0.5, 0.0, 1.0);
          float alt2 = smoothstep(0.05, 0.2, h) * (1.0 - smoothstep(0.8, 1.0, h) * 0.3);
          vec3 cc2 = mix(vec3(0.5, 0.55, 0.66), vec3(1.0, 0.99, 0.95), lit2);
          col = mix(col, cc2, cl2 * alt2 * 0.5);
        }

        // Subtle aerial-perspective: lift a touch of cool blue into the low sky so
        // distant ground/buildings read as further away (cheap; all tiers).
        col = mix(col, cHaze * 1.02, smoothstep(0.22, 0.0, h) * 0.10);

        // Thin, wind-stretched high CIRRUS (HQ tiers only; coherent uniform branch
        // so MEDIUM/LOW pay nothing). Streaks aligned to the wind, upper sky only.
        if (uCirrus > 0.5 && h > 0.05) {
          vec2 cuv2 = dir.xz / (h + 0.25);
          vec2 sdir = uWind;
          vec2 perp = vec2(-sdir.y, sdir.x);
          vec2 q3 = cuv2 * 0.9 + sdir * (0.004 * uTime);
          float streak = fbm(vec2(dot(q3, sdir) * 3.2, dot(q3, perp) * 0.45) + 5.0);
          float ci = smoothstep(0.55, 0.95, streak);
          float ciMask = smoothstep(0.05, 0.42, h) * (1.0 - smoothstep(0.85, 1.0, h));
          col = mix(col, vec3(0.95, 0.97, 1.0), ci * ciMask * 0.26);
        }

        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });

  // Radius comfortably inside the main camera far-plane (2500) for any player
  // position; gradient/clouds are direction-based, so radius only affects clipping.
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 32, 20), skyMat);
  sky.name = 'sky'; // renderer.buildEnvironment() looks this up by name
  sky.renderOrder = -1000;
  sky.frustumCulled = false;
  scene.add(sky);

  // ============================================================
  // 2. MIDDAY LIGHTING (tuned for the ACES / physically-lit pipeline)
  // ============================================================
  const sun = new THREE.DirectionalLight(0xfff1d6, 3.45); // warm midday key
  sun.position.copy(SUN_POS);
  sun.castShadow = false; // renderer.setSun() turns this on + follows the player
  scene.add(sun);

  // sky-blue fill / warm bounce; lifts shaded facades without washing the grade.
  const hemi = new THREE.HemisphereLight(0xaccfff, 0x73694f, 0.62);
  scene.add(hemi);

  const ambient = new THREE.AmbientLight(0xfdfdff, 0.15);
  scene.add(ambient);

  // ============================================================
  // 3. ATMOSPHERE — gentle daytime haze (matches the sky horizon band)
  // ============================================================
  scene.fog = new THREE.FogExp2(0xccdce8, 0.00138 * fogMul);

  // ============================================================
  // 4. AMBIENT CAMPUS LIFE
  // ============================================================
  // Shared per-frame time for all limb/wheel animation (ticked once).
  const lifeTime = { value: 0 };

  // A MeshStandardMaterial that swings tagged limbs / spins tagged wheels and
  // adds a walk bob, injected into the standard vertex shader. Tagging:
  //   aLimb = (code, pivotY, pivotZ)
  //     code 0 = static, 1/2 = L/R leg, 3/4 = L/R arm (oscillate around X),
  //     code 5 = wheel (continuous spin around X at the axle).
  //   aWalk (per instance) = (phase, rate, swingAmp, bobAmp)
  const makeLifeMat = (roughness) => {
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness, metalness: 0.0, flatShading: true });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uLifeTime = lifeTime;
      shader.vertexShader = 'attribute vec3 aLimb;\nattribute vec4 aWalk;\nuniform float uLifeTime;\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          /* glsl */`#include <begin_vertex>
          {
            float code = aLimb.x;
            float t = aWalk.x + uLifeTime * aWalk.y;
            if (code > 0.5) {
              float a;
              if (code < 4.5) {
                float off = (code == 2.0 || code == 3.0) ? 3.14159265 : 0.0;
                float amp = (code < 2.5) ? aWalk.z : aWalk.z * 0.7;
                a = sin(t + off) * amp;
              } else {
                a = t; // wheel spin
              }
              float py = aLimb.y, pz = aLimb.z;
              float cy = transformed.y - py;
              float cz = transformed.z - pz;
              float ca = cos(a), sa = sin(a);
              transformed.y = py + cy * ca - cz * sa;
              transformed.z = pz + cy * sa + cz * ca;
            }
            transformed.y += abs(sin(t)) * aWalk.w;
          }`
        );
    };
    mat.customProgramCacheKey = () => 'svnitLife';
    return mat;
  };

  // Tag a sub-geometry with a flat colour + per-vertex limb code/pivot.
  const tagGeom = (geom, hex, code, py, pz) => {
    const c = new THREE.Color(hex);
    const n = geom.attributes.position.count;
    const col = new Float32Array(n * 3);
    const limb = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
      limb[i * 3] = code; limb[i * 3 + 1] = py; limb[i * 3 + 2] = pz;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geom.setAttribute('aLimb', new THREE.BufferAttribute(limb, 3));
    return geom;
  };

  const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);

  // Preallocated scratch for the updater.
  const _m = new THREE.Matrix4();
  const _p = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _e = new THREE.Euler(0, 0, 0, 'YXZ');
  const _s = new THREE.Vector3();

  // Convert the DEPLOYED surveyed roads to game-space follow-paths ONCE. Open
  // roads -> closed racetrack loops (seamless wrap + smooth rounded turnarounds);
  // already-looped roads -> a single offset ring. Pedestrians hug the verge,
  // cyclists ride nearer the centreline. No road coordinates are mutated.
  const PED_ROAD_IDS = [
    'road_main_gate_to_bhabha_straight',     // Gate 1 -> Bhabha straight avenue
    'road_gate_admin_library_gajjar_spine',  // gate -> admin -> library -> Gajjar spine
    'road_west_gate_academic_connector',
    'road_academic_mid_cross_road',
    'road_library_sports_connector',
    'road_hostel_8_9_10_spine',              // hostel spine (E)
    'road_bhabha_vivekananda_internal_loop', // hostel loop (already closed)
    'road_ne_residential_connector',
    'road_academic_west_service_grid',       // academic service loop (already closed)
    'road_library_maths_loop',               // library/maths loop (already closed)
    'road_south_hostel_connector',
    'road_north_frontage',                   // corrected SW->NE frontage
  ];
  const CYC_ROAD_IDS = [
    'road_main_gate_to_bhabha_straight',
    'road_gate_admin_library_gajjar_spine',
    'road_hostel_8_9_10_spine',
    'road_south_hostel_connector',
    'road_bhabha_vivekananda_internal_loop',
    'road_ne_residential_connector',
    'road_library_sports_connector',
    'road_sports_west_service_path',
    'road_north_frontage',
    'road_athletics_edge_connector',
  ];
  const pedTracks = buildRoadTracks(PED_ROAD_IDS, 0.58, 5, 6);   // verge lane
  const cycTracks = buildRoadTracks(CYC_ROAD_IDS, 0.34, 6, 6);   // carriageway lane
  // Defensive fallback (the surveyed graph is a frozen constant, so this is dead
  // code in practice) — keep at least one valid closed loop so routing never NaNs.
  if (!pedTracks.length) pedTracks.push(makePath(makeRacetrack(densifyPts([{ x: -44, z: -8 }, { x: -44, z: 328 }], 6), 4, 5)));
  if (!cycTracks.length) cycTracks.push(pedTracks[0]);

  // ---- 4a. Students walking the avenues / lawns ----
  const studentCount = byTier(tier, 14, 32, 52, 72);
  const students = [];
  let studentMesh = null;
  {
    const SKIN = 0xc79c74, PANTS = 0x39435a, SHIRT = 0xf2f2f2;
    const parts = [
      tagGeom(box(0.16, 0.78, 0.18, -0.11, 0.39, 0), PANTS, 1, 0.78, 0), // L leg
      tagGeom(box(0.16, 0.78, 0.18,  0.11, 0.39, 0), PANTS, 2, 0.78, 0), // R leg
      tagGeom(box(0.42, 0.62, 0.24,  0.00, 1.10, 0), SHIRT, 0, 0, 0),    // torso
      tagGeom(box(0.26, 0.28, 0.26,  0.00, 1.58, 0), SKIN,  0, 0, 0),    // head
      tagGeom(box(0.12, 0.60, 0.14, -0.30, 1.10, 0), SHIRT, 3, 1.40, 0), // L arm
      tagGeom(box(0.12, 0.60, 0.14,  0.30, 1.10, 0), SHIRT, 4, 1.40, 0), // R arm
    ];
    const geom = mergeGeometries(parts, false);
    parts.forEach((g) => g.dispose());

    // Each student walks ALONG one deployed surveyed-road follow-path (built
    // above from SURVEYED_ROADS_WGS84). They advance by arc-length and wrap
    // seamlessly; `off` is a small per-student lateral spread within the verge
    // lane so they don't single-file. No building footprints (roads avoid them).
    const SHIRTS = [0xffffff, 0xe2554b, 0x4d8bff, 0x46c06b, 0xf2c14e, 0x9b6bcf, 0xf08a3c, 0x33507a, 0xe879b6, 0xbfc4cc, 0x2bb3a3, 0xd23f6f, 0x7a5cc0, 0xf6d36b, 0xb7472f];

    const aWalk = new Float32Array(studentCount * 4);
    for (let i = 0; i < studentCount; i++) {
      const path = pedTracks[i % pedTracks.length];
      const speed = 1.0 + rng() * 0.7;            // m/s along the road
      students.push({
        path,
        s: rng() * path.total,                    // start anywhere along the loop
        seg: 0,                                    // cached segment (advanced in place)
        speed,
        off: (rng() * 2 - 1) * 0.9,                // sub-lane lateral spread (m)
        sway: rng() * TAU,
        scale: 0.92 + rng() * 0.16,
      });
      aWalk[i * 4]     = rng() * TAU;             // phase
      aWalk[i * 4 + 1] = 4.2 + speed * 3.2;       // leg cadence (scales with pace)
      aWalk[i * 4 + 2] = 0.5 + rng() * 0.25;      // swing amplitude
      aWalk[i * 4 + 3] = 0.04 + rng() * 0.03;     // walk bob
    }
    geom.setAttribute('aWalk', new THREE.InstancedBufferAttribute(aWalk, 4));

    studentMesh = new THREE.InstancedMesh(geom, makeLifeMat(0.85), studentCount);
    studentMesh.name = 'svnitStudents';
    studentMesh.frustumCulled = false;
    studentMesh.castShadow = false;
    studentMesh.receiveShadow = false;
    const _c = new THREE.Color();
    for (let i = 0; i < studentCount; i++) {
      studentMesh.setColorAt(i, _c.setHex(SHIRTS[(rng() * SHIRTS.length) | 0]));
    }
    if (studentMesh.instanceColor) studentMesh.instanceColor.needsUpdate = true;
    group.add(studentMesh);
  }

  // ---- 4b. Cyclists riding the surveyed road corridors (spinning wheels) ----
  const cyclistCount = byTier(tier, 12, 24, 36, 50);
  const cyclists = [];
  let cyclistMesh = null;
  {
    const FRAME = 0x2f3340, TIRE = 0x191a1d, SEAT = 0x222428, METAL = 0x6a6f78;
    const RSHIRT = 0x3a6ea5, RSKIN = 0xc79c74, RPANTS = 0x394a63, HELM = 0xd8d8dc;
    const WR = 0.34; // wheel radius
    const parts = [
      tagGeom(new THREE.CylinderGeometry(WR, WR, 0.08, 12).rotateZ(Math.PI / 2).translate(0, WR, 0.62), TIRE, 5, WR, 0.62),  // front wheel
      tagGeom(new THREE.CylinderGeometry(WR, WR, 0.08, 12).rotateZ(Math.PI / 2).translate(0, WR, -0.62), TIRE, 5, WR, -0.62),// rear wheel
      tagGeom(box(0.08, 0.08, 1.25, 0, 0.50, 0), FRAME, 0, 0, 0),     // main frame bar
      tagGeom(box(0.06, 0.44, 0.06, 0, 0.62, -0.28), FRAME, 0, 0, 0), // seat post
      tagGeom(box(0.24, 0.06, 0.13, 0, 0.85, -0.28), SEAT, 0, 0, 0),  // seat
      tagGeom(box(0.05, 0.52, 0.05, 0, 0.62, 0.50), FRAME, 0, 0, 0),  // head tube
      tagGeom(box(0.42, 0.05, 0.06, 0, 0.90, 0.50), METAL, 0, 0, 0),  // handlebar
      tagGeom(box(0.40, 0.50, 0.22, 0, 1.18, -0.06), RSHIRT, 0, 0, 0),// rider torso
      tagGeom(box(0.24, 0.26, 0.24, 0, 1.54, 0.02), HELM, 0, 0, 0),   // rider head/helmet
      tagGeom(box(0.13, 0.52, 0.15, -0.10, 0.62, 0.06), RPANTS, 0, 0, 0), // L leg
      tagGeom(box(0.13, 0.52, 0.15,  0.10, 0.62, 0.06), RPANTS, 0, 0, 0), // R leg
      tagGeom(box(0.10, 0.42, 0.12, -0.18, 1.05, 0.24), RSHIRT, 0, 0, 0), // L arm
      tagGeom(box(0.10, 0.42, 0.12,  0.18, 1.05, 0.24), RSHIRT, 0, 0, 0), // R arm
    ];
    const geom = mergeGeometries(parts, false);
    parts.forEach((g) => g.dispose());

    // Each cyclist rides ALONG one deployed surveyed-road follow-path (the longer
    // through-roads + hostel loops). They advance by arc-length, wrap seamlessly,
    // spin their wheels at road speed, and lean into the rounded turnarounds /
    // bends (lean derived per-frame from yaw rate). `off` rides a sub-lane spread.
    const aWalk = new Float32Array(cyclistCount * 4);
    for (let i = 0; i < cyclistCount; i++) {
      const path = cycTracks[i % cycTracks.length];
      const targetSpeed = 3.5 + rng() * 2.5;           // m/s along the road
      cyclists.push({
        path,
        s: rng() * path.total,
        seg: 0,
        speed: targetSpeed,
        off: (rng() * 2 - 1) * 0.6,
        lean: 0,                                         // smoothed bank (rad)
        prevYaw: 0,                                      // for yaw-rate -> lean
        scale: 0.95 + rng() * 0.12,
      });
      aWalk[i * 4]     = rng() * TAU;        // wheel phase
      aWalk[i * 4 + 1] = targetSpeed / WR;   // wheel spin rate (rad/s)
      aWalk[i * 4 + 2] = 0.0;                // unused for wheels
      aWalk[i * 4 + 3] = 0.012;              // tiny saddle bob
    }
    geom.setAttribute('aWalk', new THREE.InstancedBufferAttribute(aWalk, 4));

    cyclistMesh = new THREE.InstancedMesh(geom, makeLifeMat(0.7), cyclistCount);
    cyclistMesh.name = 'svnitCyclists';
    cyclistMesh.frustumCulled = false;
    cyclistMesh.castShadow = false;
    cyclistMesh.receiveShadow = false;
    // per-rider colour variety (dark tyres/frame stay dark under the multiply)
    const RCOLORS = [0xffffff, 0xe2554b, 0x4d8bff, 0x46c06b, 0xf2c14e, 0x9b6bcf, 0xf08a3c, 0x2bb3a3, 0xe879b6, 0xbfc4cc, 0xd23f6f];
    const _rc = new THREE.Color();
    for (let i = 0; i < cyclistCount; i++) cyclistMesh.setColorAt(i, _rc.setHex(RCOLORS[(rng() * RCOLORS.length) | 0]));
    if (cyclistMesh.instanceColor) cyclistMesh.instanceColor.needsUpdate = true;
    group.add(cyclistMesh);
  }

  // ---- 4c. A light flock of birds over the campus ----
  const birdCount = byTier(tier, 8, 18, 32, 46);
  let birdMat = null;
  {
    const bird = new THREE.BufferGeometry();
    const bp = new Float32Array([
       0.0, 0.0,  0.45,  0.0, 0.0, -0.28, -1.0, 0.0, -0.10,
       0.0, 0.0, -0.28,  0.0, 0.0,  0.45,  1.0, 0.0, -0.10,
    ]);
    bird.setAttribute('position', new THREE.BufferAttribute(bp, 3));

    const flockSize = 6;
    const nFlocks = Math.max(1, Math.round(birdCount / flockSize));
    const flocks = [];
    for (let f = 0; f < nFlocks; f++) {
      flocks.push({
        x: (rng() * 2 - 1) * half * 0.55,
        z: (rng() * 2 - 1) * half * 0.55,
        h: 12 + rng() * 22,
        driftR: 30 + rng() * 70,
        driftS: 0.03 + rng() * 0.04,
        phase: rng() * TAU,
        dir: rng() < 0.5 ? -1 : 1,
        baseAng: 0.22 + rng() * 0.25,
      });
    }
    const aSeed  = new Float32Array(birdCount * 4);
    const aSeed2 = new Float32Array(birdCount * 4);
    const aSeed3 = new Float32Array(birdCount * 4);
    for (let i = 0; i < birdCount; i++) {
      const f = flocks[i % nFlocks];
      aSeed[i * 4]     = f.x;
      aSeed[i * 4 + 1] = f.z;
      aSeed[i * 4 + 2] = f.h + (rng() * 2 - 1) * 4;
      aSeed[i * 4 + 3] = 2.5 + rng() * 7;
      aSeed2[i * 4]     = rng() * TAU;
      aSeed2[i * 4 + 1] = f.dir * (f.baseAng + (rng() - 0.5) * 0.08);
      aSeed2[i * 4 + 2] = 5.0 + rng() * 4.0;
      aSeed2[i * 4 + 3] = 1.1 + rng() * 1.0;
      aSeed3[i * 4]     = f.driftR;
      aSeed3[i * 4 + 1] = f.driftS;
      aSeed3[i * 4 + 2] = f.phase;
      aSeed3[i * 4 + 3] = rng() * TAU;
    }
    bird.setAttribute('aSeed',  new THREE.InstancedBufferAttribute(aSeed, 4));
    bird.setAttribute('aSeed2', new THREE.InstancedBufferAttribute(aSeed2, 4));
    bird.setAttribute('aSeed3', new THREE.InstancedBufferAttribute(aSeed3, 4));

    birdMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime:  { value: 0 },
        uColor: { value: new THREE.Color(0x8b8c92) }, // pigeon grey
        uTip:   { value: new THREE.Color(0x3f4046) }, // dark wingtips
      },
      vertexShader: /* glsl */`
        attribute vec4 aSeed;   // anchorX, anchorZ, height, orbitR
        attribute vec4 aSeed2;  // phase, angSpeed, flapSpeed, size
        attribute vec4 aSeed3;  // driftR, driftS, flockPhase, glidePhase
        uniform float uTime;
        varying float vShade;
        varying float vWing;
        void main() {
          float t = uTime;
          float wingT = abs(position.x);
          vWing = wingT;
          float fdr = aSeed3.x, fds = aSeed3.y, fph = aSeed3.z;
          vec2 flock = vec2(
            aSeed.x + cos(t * fds + fph) * fdr,
            aSeed.y + sin(t * fds * 0.85 + fph * 1.3) * fdr
          );
          vec2 flockVel = vec2(
            -sin(t * fds + fph) * fds * fdr,
             cos(t * fds * 0.85 + fph * 1.3) * fds * 0.85 * fdr
          );
          float ang = aSeed2.x + t * aSeed2.y;
          float r = aSeed.w;
          float s = sign(aSeed2.y);
          vec2 orbit    = vec2(cos(ang), sin(ang)) * r;
          vec2 orbitVel = vec2(-sin(ang), cos(ang)) * (r * aSeed2.y);
          float yBob = sin(t * 0.5 + aSeed2.x) * 1.2;
          vec3 center = vec3(flock.x + orbit.x, aSeed.z + yBob, flock.y + orbit.y);
          vec2 vel = orbitVel + flockVel;
          vec3 fwd = normalize(vec3(vel.x, 0.0, vel.y) + vec3(1e-4, 0.0, 0.0));
          vec3 right = vec3(fwd.z, 0.0, -fwd.x);
          vec3 up = vec3(0.0, 1.0, 0.0);
          float bank = -s * 0.22;
          vec3 rb = right * cos(bank) + up * sin(bank);
          float glide = sin(t * 0.4 + aSeed3.w) * 0.5 + 0.5;
          float flapAmp = mix(0.55, 0.18, glide * glide);
          float flap = sin(t * aSeed2.z + aSeed2.x) * flapAmp;
          float yWing = (0.10 + flap) * wingT;
          vec3 local = rb  * position.x * aSeed2.w
                     + fwd * position.z * aSeed2.w
                     + up  * yWing      * aSeed2.w;
          vec3 world = center + local;
          vShade = 0.68 + 0.32 * (0.5 + 0.5 * flap);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        uniform vec3 uColor;
        uniform vec3 uTip;
        varying float vShade;
        varying float vWing;
        void main() {
          vec3 c = mix(uColor, uTip, smoothstep(0.55, 1.0, vWing)) * vShade;
          gl_FragColor = vec4(c, 1.0);
        }
      `,
      side: THREE.DoubleSide,
      fog: false,
    });

    const birds = new THREE.InstancedMesh(bird, birdMat, birdCount);
    birds.name = 'svnitBirds';
    birds.frustumCulled = false;
    const idm = new THREE.Matrix4();
    for (let i = 0; i < birdCount; i++) birds.setMatrixAt(i, idm);
    birds.instanceMatrix.needsUpdate = true;
    group.add(birds);
  }

  // ---- 4d. Parked bicycle racks near hostels + academic blocks (static) ----
  {
    const spots = [];
    for (const hb of HOSTELS) spots.push({ x: hb.x - 13, z: hb.z + 9 });          // campus-facing lawn
    for (const zn of [ZONES.classRooms, ZONES.cse, ZONES.canteen, ZONES.deptPhysics, ZONES.niet, ZONES.library]) {
      if (zn && zn.w) spots.push({ x: zn.x - zn.w / 2 - 4.5, z: zn.z });
    }
    const nRacks = byTier(tier, 4, 9, spots.length, spots.length);
    if (nRacks > 0) {
      const rackMesh = new THREE.InstancedMesh(
        makeBicycleRackGeometry(),
        new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.15 }),
        nRacks,
      );
      rackMesh.name = 'svnitBikeRacks';
      rackMesh.frustumCulled = false; rackMesh.castShadow = false; rackMesh.receiveShadow = false;
      const rm = new THREE.Matrix4(), rp = new THREE.Vector3(), rs = new THREE.Vector3(1, 1, 1), rq = new THREE.Quaternion();
      for (let i = 0; i < nRacks; i++) {
        rp.set(spots[i].x, terrain(spots[i].x, spots[i].z), spots[i].z);
        rm.compose(rp, rq, rs); rackMesh.setMatrixAt(i, rm);
      }
      rackMesh.instanceMatrix.needsUpdate = true;
      group.add(rackMesh);
    }
  }

  // ---- 4e. Idle students standing & chatting in clusters (idle in-shader;
  //          placed once, animated by the shared uLifeTime -> zero per-frame JS) ----
  {
    const idleCount = byTier(tier, 6, 16, 30, 44);
    if (idleCount > 0) {
      const SKIN = 0xc79c74, PANTS = 0x39435a, SHIRT = 0xf2f2f2;
      const parts = [
        tagGeom(box(0.16, 0.78, 0.18, -0.11, 0.39, 0), PANTS, 1, 0.78, 0),
        tagGeom(box(0.16, 0.78, 0.18, 0.11, 0.39, 0), PANTS, 2, 0.78, 0),
        tagGeom(box(0.42, 0.62, 0.24, 0.00, 1.10, 0), SHIRT, 0, 0, 0),
        tagGeom(box(0.26, 0.28, 0.26, 0.00, 1.58, 0), SKIN, 0, 0, 0),
        tagGeom(box(0.12, 0.60, 0.14, -0.30, 1.10, 0), SHIRT, 3, 1.40, 0),
        tagGeom(box(0.12, 0.60, 0.14, 0.30, 1.10, 0), SHIRT, 4, 1.40, 0),
      ];
      const geom = mergeGeometries(parts, false);
      parts.forEach((p) => p.dispose());
      const spots = [
        { x: 0, z: 26 }, { x: 0, z: -26 }, { x: 20, z: 8 }, { x: -20, z: -8 },
        { x: ZONES.canteen.x - 6, z: ZONES.canteen.z + ZONES.canteen.d / 2 + 6 },
        { x: ZONES.library.x, z: ZONES.library.z + ZONES.library.d / 2 + 7 },
        { x: ZONES.administration.x, z: ZONES.administration.z + ZONES.administration.d / 2 + 7 },
        { x: ZONES.cse.x, z: ZONES.cse.z - ZONES.cse.d / 2 - 6 },
        { x: 46, z: 300 },
      ];
      const SHIRTS = [0xffffff, 0xe2554b, 0x4d8bff, 0x46c06b, 0xf2c14e, 0x9b6bcf, 0xf08a3c, 0x33507a, 0xe879b6, 0x2bb3a3];
      const aWalk = new Float32Array(idleCount * 4);
      const place = [];
      for (let i = 0; i < idleCount; i++) {
        const sp = spots[i % spots.length];
        const ang = rng() * TAU, rr = rng() * 4.2;
        const x = sp.x + Math.cos(ang) * rr, z = sp.z + Math.sin(ang) * rr;
        place.push({ x, z, yaw: Math.atan2(sp.x - x, sp.z - z) + (rng() - 0.5) * 1.4, scale: 0.92 + rng() * 0.16 });
        aWalk[i * 4] = rng() * TAU;
        aWalk[i * 4 + 1] = 1.2 + rng() * 1.0;       // slow idle cadence
        aWalk[i * 4 + 2] = 0.05 + rng() * 0.07;     // subtle gesture (not a stride)
        aWalk[i * 4 + 3] = 0.004 + rng() * 0.004;   // tiny weight shift
      }
      geom.setAttribute('aWalk', new THREE.InstancedBufferAttribute(aWalk, 4));
      const mesh = new THREE.InstancedMesh(geom, makeLifeMat(0.85), idleCount);
      mesh.name = 'svnitIdlePeople'; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
      const _im = new THREE.Matrix4(), _ip = new THREE.Vector3(), _iq = new THREE.Quaternion(), _ie = new THREE.Euler(), _isz = new THREE.Vector3(), _ic = new THREE.Color();
      for (let i = 0; i < idleCount; i++) {
        const pl = place[i];
        _ie.set(0, pl.yaw, 0); _iq.setFromEuler(_ie);
        _ip.set(pl.x, terrain(pl.x, pl.z), pl.z); _isz.set(pl.scale, pl.scale, pl.scale);
        _im.compose(_ip, _iq, _isz); mesh.setMatrixAt(i, _im);
        mesh.setColorAt(i, _ic.setHex(SHIRTS[(rng() * SHIRTS.length) | 0]));
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      group.add(mesh);
    }
  }

  // ---- 4f. Campus dogs lounging near the canteen / hostels / gate (static) ----
  {
    const dogCount = byTier(tier, 2, 4, 7, 10);
    if (dogCount > 0) {
      const BODY = 0x8a6a44, BODY2 = 0x6f5436, DARK = 0x2a2018, PALE = 0xd9c39a;
      const parts = [
        colGeom(box(0.7, 0.32, 0.28, 0, 0.5, 0), BODY),
        colGeom(box(0.3, 0.34, 0.26, 0.42, 0.56, 0), BODY),
        colGeom(box(0.26, 0.24, 0.24, 0.62, 0.72, 0), BODY2),
        colGeom(box(0.07, 0.14, 0.05, 0.66, 0.9, 0.09), DARK),
        colGeom(box(0.07, 0.14, 0.05, 0.66, 0.9, -0.09), DARK),
        colGeom(box(0.1, 0.4, 0.1, 0.3, 0.2, 0.12), BODY2),
        colGeom(box(0.1, 0.4, 0.1, 0.3, 0.2, -0.12), BODY2),
        colGeom(box(0.1, 0.4, 0.1, -0.28, 0.2, 0.12), BODY2),
        colGeom(box(0.1, 0.4, 0.1, -0.28, 0.2, -0.12), BODY2),
        colGeom(box(0.3, 0.08, 0.08, -0.62, 0.66, 0), PALE),
      ];
      const geom = mergeGeometries(parts, false);
      parts.forEach((p) => p.dispose());
      geom.computeVertexNormals();
      const spots = [
        { x: ZONES.canteen.x - 8, z: ZONES.canteen.z + 4 },
        { x: 10, z: 18 }, { x: -12, z: -14 },
        { x: HOSTELS[0].x - 14, z: HOSTELS[0].z + 6 },
        { x: HOSTELS[2].x - 14, z: HOSTELS[2].z + 6 },
        { x: 14, z: 420 }, { x: -16, z: 405 },
        { x: ZONES.library.x - 10, z: ZONES.library.z + 8 },
        { x: 90, z: 160 }, { x: -150, z: 150 },
      ];
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85, metalness: 0.0, flatShading: true });
      const mesh = new THREE.InstancedMesh(geom, mat, dogCount);
      mesh.name = 'svnitDogs'; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
      const _dm = new THREE.Matrix4(), _dp = new THREE.Vector3(), _dq = new THREE.Quaternion(), _de = new THREE.Euler(), _dsz = new THREE.Vector3();
      for (let i = 0; i < dogCount; i++) {
        const sp = spots[i % spots.length];
        const s = 0.55 + rng() * 0.18;
        _de.set(0, rng() * TAU, 0); _dq.setFromEuler(_de);
        _dp.set(sp.x, terrain(sp.x, sp.z), sp.z); _dsz.set(s, s, s);
        _dm.compose(_dp, _dq, _dsz); mesh.setMatrixAt(i, _dm);
      }
      mesh.instanceMatrix.needsUpdate = true;
      group.add(mesh);
    }
  }

  // ---- 4g. Waving campus flags (cheap vertex-wave cloth; shared shader) ----
  let flagMat = null;
  {
    const flagSpots = [{ x: 55, z: 300 }, { x: -170, z: 120 }, { x: -30, z: -110 }, { x: 120, z: -30 }];
    const poleGeo = new THREE.CylinderGeometry(0.08, 0.1, 7.0, 8).translate(0, 3.5, 0);
    colGeom(poleGeo, 0xcfd2d6);
    const poles = new THREE.InstancedMesh(poleGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.4 }), flagSpots.length);
    poles.name = 'svnitFlagPoles'; poles.frustumCulled = false; poles.castShadow = false; poles.receiveShadow = false;
    const fm = new THREE.Matrix4(), fp = new THREE.Vector3(), fq = new THREE.Quaternion(), fsz = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < flagSpots.length; i++) { fp.set(flagSpots[i].x, terrain(flagSpots[i].x, flagSpots[i].z), flagSpots[i].z); fm.compose(fp, fq, fsz); poles.setMatrixAt(i, fm); }
    poles.instanceMatrix.needsUpdate = true;
    group.add(poles);

    flagMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        varying vec2 vUv; varying float vShade;
        uniform float uTime;
        void main() {
          vUv = uv;
          float wgt = uv.x;                                   // 0 at hoist -> 1 at fly edge
          vec3 p = position;
          float t = uTime;
          float wave = sin(p.x * 3.2 + t * 3.5) * 0.16 + sin(p.y * 5.0 + t * 2.3) * 0.05;
          p.z += wave * wgt;
          vShade = 0.82 + 0.18 * cos(p.x * 3.2 + t * 3.5);
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        varying vec2 vUv; varying float vShade;
        void main() {
          vec3 blue = vec3(0.05, 0.24, 0.57);
          vec3 gold = vec3(0.96, 0.78, 0.25);
          float band = smoothstep(0.44, 0.46, vUv.y) - smoothstep(0.54, 0.56, vUv.y);
          vec3 c = mix(blue, gold, band);
          gl_FragColor = vec4(c * vShade, 1.0);
        }
      `,
      side: THREE.DoubleSide,
      fog: false,
    });
    // All cloths share the wave shader (the wave is driven by LOCAL position, so it
    // reads identically per flag) -> one InstancedMesh instead of N meshes. The
    // shader applies instanceMatrix, so this is one draw call with no visual change.
    const clothGeo = new THREE.PlaneGeometry(2.4, 1.5, 12, 2);
    const cloths = new THREE.InstancedMesh(clothGeo, flagMat, flagSpots.length);
    cloths.name = 'svnitFlagCloth'; cloths.frustumCulled = false; cloths.castShadow = false; cloths.receiveShadow = false;
    const cm = new THREE.Matrix4(), cp = new THREE.Vector3(), cq = new THREE.Quaternion(), cs = new THREE.Vector3(1, 1, 1);
    for (let i = 0; i < flagSpots.length; i++) {
      const sp = flagSpots[i];
      cp.set(sp.x + 1.2, terrain(sp.x, sp.z) + 6.0, sp.z);
      cm.compose(cp, cq, cs); cloths.setMatrixAt(i, cm);
    }
    cloths.instanceMatrix.needsUpdate = true;
    group.add(cloths);
  }

  // ============================================================
  // 5. Per-frame updater (single registration; preallocated scratch)
  // ============================================================
  // Pedestrian: sample the follow-path at arc-distance s, add a small lateral
  // sub-lane spread + gentle sway, face along the road, terrain-follow via groundY.
  function writeStudent(i, elapsed) {
    const st = students[i];
    samplePath(st.path, st.s, st.seg);
    st.seg = _smp.seg;
    const off = st.off + Math.sin(elapsed * 0.5 + st.sway) * 0.18;   // perp = (-tz, tx)
    const px = _smp.x - _smp.tz * off;
    const pz = _smp.z + _smp.tx * off;
    _e.set(0, Math.atan2(_smp.tx, _smp.tz), 0);
    _q.setFromEuler(_e);
    _p.set(px, terrain(px, pz), pz);
    _s.set(st.scale, st.scale, st.scale);
    _m.compose(_p, _q, _s);
    studentMesh.setMatrixAt(i, _m);
  }

  // Cyclist: same arc-length follow + a bank angle smoothed from the yaw rate
  // (leans through the rounded turnarounds + bends, upright on the straights).
  function writeCyclist(i, dt) {
    const c = cyclists[i];
    samplePath(c.path, c.s, c.seg);
    c.seg = _smp.seg;
    const px = _smp.x - _smp.tz * c.off;
    const pz = _smp.z + _smp.tx * c.off;
    const yaw = Math.atan2(_smp.tx, _smp.tz);
    let dy = yaw - c.prevYaw;
    if (dy > Math.PI) dy -= TAU; else if (dy < -Math.PI) dy += TAU;
    c.prevYaw = yaw;
    const target = Math.max(-0.34, Math.min(0.34, -dy / Math.max(dt, 1e-3) * 0.06));
    c.lean += (target - c.lean) * Math.min(1, dt * 6);
    _e.set(0, yaw, c.lean);
    _q.setFromEuler(_e);
    _p.set(px, terrain(px, pz), pz);
    _s.set(c.scale, c.scale, c.scale);
    _m.compose(_p, _q, _s);
    cyclistMesh.setMatrixAt(i, _m);
  }

  // Place everything once for frame 0 (seeds each cyclist's prevYaw too).
  if (studentMesh) {
    for (let i = 0; i < students.length; i++) writeStudent(i, 0);
    studentMesh.instanceMatrix.needsUpdate = true;
  }
  if (cyclistMesh) {
    for (let i = 0; i < cyclists.length; i++) writeCyclist(i, 0);
    cyclistMesh.instanceMatrix.needsUpdate = true;
  }

  addUpdater((dt, elapsed) => {
    skyMat.uniforms.uTime.value = elapsed;
    lifeTime.value = elapsed;
    if (birdMat) birdMat.uniforms.uTime.value = elapsed;
    if (flagMat) flagMat.uniforms.uTime.value = elapsed;

    if (studentMesh) {
      for (let i = 0; i < students.length; i++) {
        const st = students[i];
        st.s += st.speed * dt;
        const tot = st.path.total;
        while (st.s >= tot) st.s -= tot;                 // seamless wrap (closed loop)
        writeStudent(i, elapsed);
      }
      studentMesh.instanceMatrix.needsUpdate = true;
    }

    if (cyclistMesh) {
      for (let i = 0; i < cyclists.length; i++) {
        const c = cyclists[i];
        c.s += c.speed * dt;
        const tot = c.path.total;
        while (c.s >= tot) c.s -= tot;
        writeCyclist(i, dt);
      }
      cyclistMesh.instanceMatrix.needsUpdate = true;
    }
  });

  return { sun, ambient, sky };
}

export default buildSkyAndLife;
