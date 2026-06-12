/**
 * skyLife.js — Mumbai map: realistic bright daytime sky + midday lighting + life.
 *
 * Builder contract (see layout.js):
 *   export function buildSkyAndLife(scene, ctx) -> { sun, ambient, sky }
 *
 * What this module owns:
 *   1. A single-draw-call procedural DAYTIME sky dome: a graduated clear-day blue
 *      (deep azure zenith -> pale hazy horizon), domain-warped layered CUMULUS
 *      with fake volumetric self-shadowing + varied coverage, a bright sun disc +
 *      halo, and a humid coastal horizon band so the distant skyline/sea blend.
 *      The renderer finds it by name ('sky') and bakes a PMREM IBL env from it,
 *      so the dome colours also drive every PBR material's ambient + reflections.
 *   2. Crisp, clean midday lighting tuned for the ACES/physically-lit pipeline:
 *      a high near-white DirectionalLight key (sun + shadows, driven by the
 *      renderer), a sky/ground HemisphereLight, and a low AmbientLight floor.
 *      Fill is kept under the key so cast shadows read with real contrast.
 *   3. A gentle daytime haze fog (FogExp2) matching the sky horizon.
 *   4. Cheap, instanced, animated ambient life: seagulls in cohesive wandering
 *      FLOCKS over the bay (glide/flap, velocity-aligned), plus ferries, small
 *      fishing boats and anchored cargo ships on the Arabian Sea with simple
 *      animated wakes. All counts scale with the quality tier.
 *
 * Perf: the sky is 1 draw call; gulls/boats/wakes are InstancedMesh; the per-frame
 * updater preallocates all scratch (zero allocation per frame). Nothing here
 * casts shadows.
 */

import * as THREE from 'three';
import { mergeGeometries as mergeGeometriesRaw } from 'three/addons/utils/BufferGeometryUtils.js';
import { coastlineX, cityStartX, MUMBAI, ZONES, mulberry32, INNER, innerAvenueXs, innerStreetZs } from './layout.js';

const TAU = Math.PI * 2;

// Chowpatty giant-wheel dimensions (shared by the geometry builder + the shader
// uniforms so the vertex shader can reconstruct the hub/rim each frame).
const GW_R = 13, GW_ZHALF = 2.2, GW_HUBY = GW_R + 3.2, GW_NS = 16;

// Guarded geometry merge (mirrors battlefield.js mergeParts). THREE.mergeGeometries()
// returns null when a group mixes INDEXED + NON-INDEXED parts — e.g. the beach
// umbrella's indexed pole/finial merged with its NON-INDEXED .toNonIndexed() cone
// canopy. The null then throws in the downstream .computeVertexNormals() and aborts
// buildSkyAndLife (losing the sun/ambient/sky + the animation updater). This wrapper
// forces one consistent index state before merging and degrades gracefully. It is a
// no-op for already-consistent (all-indexed) groups, so valid merges are unchanged.
function mergeGeometries(parts, useGroups = false) {
  const group = (parts || []).filter((g) => g && g.attributes && g.attributes.position);
  if (group.length === 0) return new THREE.BufferGeometry();
  let anyIndexed = false, anyNon = false;
  for (let i = 0; i < group.length; i++) { if (group[i].index !== null) anyIndexed = true; else anyNon = true; }
  let norm = (anyIndexed && anyNon) ? group.map((g) => (g.index !== null ? g.toNonIndexed() : g)) : group;
  let merged = mergeGeometriesRaw(norm, useGroups);
  if (!merged) {
    norm = norm.map((g) => (g.index !== null ? g.toNonIndexed() : g));
    merged = mergeGeometriesRaw(norm, useGroups);
  }
  if (!merged) {
    console.warn('[mumbai/skyLife] mergeGeometries: incompatible geometry group; using first part as a fallback.');
    merged = norm[0];
  }
  return merged;
}

/** Pick a tier-scaled value: [low, medium, high, ultra]. */
function byTier(tier, low, med, high, ultra) {
  switch (tier) {
    case 'low': return low;
    case 'high': return high;
    case 'ultra': return ultra;
    default: return med; // medium / unknown -> A54 target
  }
}

// Shared wardrobe palette (varied) for walkers + standing/seated people. Expanded
// with more Indian-street tones (kurtas, saris, shirts) so the crowd reads less
// repetitive across the now-dense map — pure data, costs nothing extra.
const PED_SHIRTS = [
  0xd94f43, 0x4f86c6, 0xe6c14a, 0x4caf6e, 0xb060b0, 0xe6e6e6, 0xe08a3c, 0x2f9b9b,
  0xe85d9c, 0x3aa0d0, 0xf2a93b, 0x6b8e23, 0xb5b5be, 0x884f3a,
  // — extended tones —
  0x9c1f3a, 0x16786e, 0xd6a32e, 0x35408a, 0x556b1a, 0xc23b86, 0x6fbfe0, 0xe8704f,
  0xefe6d0, 0x3c4046, 0x9a86c8, 0xa84a2a, 0x1f7a4d, 0xf0a8c0, 0x26406e, 0x3fb5a6,
];

/**
 * One shared low-poly human figure (feet at y=0, facing +z), merged into a single
 * geometry with: position, aBaseCol (baked skin/hair/pants; torso+sleeves white),
 * and aPart (x = leg sign for swing/sit, y = shirt flag so the shader recolours
 * the shirt per instance). Used by BOTH the walking crowd and the stationary
 * (standing/seated) people so they share geometry code.
 */
function makePersonGeometry() {
  const SKIN = 0xc9a07a, HAIR = 0x241a12, PANTS = 0x39414e;
  const parts = [];
  const partGeo = (geo, hex, legSign, shirtFlag) => {
    const n = geo.attributes.position.count;
    const col = new Float32Array(n * 3); const c = new THREE.Color(hex);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
    geo.setAttribute('aBaseCol', new THREE.BufferAttribute(col, 3));
    const ap = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) { ap[i * 2] = legSign; ap[i * 2 + 1] = shirtFlag; }
    geo.setAttribute('aPart', new THREE.BufferAttribute(ap, 2));
    return geo;
  };
  parts.push(partGeo(new THREE.BoxGeometry(0.14, 0.85, 0.18).translate(-0.11, 0.425, 0), PANTS, -1, 0)); // left leg
  parts.push(partGeo(new THREE.BoxGeometry(0.14, 0.85, 0.18).translate(0.11, 0.425, 0), PANTS, 1, 0));   // right leg
  parts.push(partGeo(new THREE.BoxGeometry(0.36, 0.6, 0.22).translate(0, 1.15, 0), 0xffffff, 0, 1));     // torso (shirt)
  parts.push(partGeo(new THREE.BoxGeometry(0.12, 0.55, 0.16).translate(-0.24, 1.15, 0), 0xffffff, 0, 1)); // left sleeve
  parts.push(partGeo(new THREE.BoxGeometry(0.12, 0.55, 0.16).translate(0.24, 1.15, 0), 0xffffff, 0, 1));  // right sleeve
  parts.push(partGeo(new THREE.BoxGeometry(0.22, 0.24, 0.22).translate(0, 1.57, 0), SKIN, 0, 0));         // head
  parts.push(partGeo(new THREE.BoxGeometry(0.24, 0.1, 0.24).translate(0, 1.69, 0), HAIR, 0, 0));          // hair
  const g = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return g;
}

/**
 * Procedural distant-skyline silhouette (Nariman Point / Worli across the bay):
 * two depth layers of hazy building shapes rising from the bottom edge (which maps
 * to the band's base / horizon), with the sky showing through above. Baked once.
 */
function makeSkylineTexture(seed) {
  if (typeof document === 'undefined') return null;
  const W = 1024, H = 256;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d'); if (!g) return null;
  const rnd = mulberry32((seed >>> 0) || 1);
  g.clearRect(0, 0, W, H);
  const layer = (fill, hMin, hMax, stepBase, spireChance) => {
    let x = 0;
    while (x < W) {
      const bw = stepBase * (0.55 + rnd() * 1.0);
      const bh = H * (hMin + rnd() * (hMax - hMin));
      g.fillStyle = fill;
      g.fillRect(x, H - bh, Math.max(3, bw - 2), bh);
      if (rnd() < spireChance) g.fillRect(x + bw * 0.35, H - bh - H * (0.04 + rnd() * 0.1), Math.max(2, bw * 0.3), H * 0.12);
      x += bw;
    }
  };
  layer('rgba(150,170,188,0.5)', 0.22, 0.55, 48, 0.18);    // far, fainter
  layer('rgba(120,142,162,0.74)', 0.16, 0.42, 38, 0.22);   // near, denser
  const hz = g.createLinearGradient(0, H * 0.78, 0, H);     // base haze so feet melt into the horizon
  hz.addColorStop(0, 'rgba(196,214,228,0.0)'); hz.addColorStop(1, 'rgba(196,214,228,0.5)');
  g.fillStyle = hz; g.fillRect(0, H * 0.78, W, H * 0.22);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
  return tex;
}

/**
 * One low-poly sailboat / yacht: sleek hull + deck + waterline + mast and two
 * rectangular sails (main + jib), all vertex-coloured and merged into a single
 * geometry (sails are DoubleSide via the material). Length runs along +z.
 */
function makeSailboatGeometry() {
  const parts = [];
  const paint = (geo, hex) => {
    const n = geo.attributes.position.count; const c = new THREE.Color(hex);
    const a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; }
    geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
    return geo;
  };
  parts.push(paint(new THREE.BoxGeometry(0.9, 0.45, 3.4).translate(0, 0.22, 0), 0xf1efe7));   // hull
  parts.push(paint(new THREE.BoxGeometry(0.7, 0.16, 3.0).translate(0, 0.5, 0.1), 0xdfe4e6));  // deck
  parts.push(paint(new THREE.BoxGeometry(0.96, 0.12, 3.5).translate(0, 0.07, 0), 0x2b3a44));  // waterline / keel hint
  parts.push(paint(new THREE.CylinderGeometry(0.05, 0.06, 4.2, 6).translate(0, 2.1, 0.2), 0x6b5a40)); // mast
  const main = new THREE.PlaneGeometry(2.6, 3.2); main.rotateY(Math.PI / 2); main.translate(0, 1.9, -0.45); // mainsail (YZ plane)
  parts.push(paint(main, 0xf6f4ee));
  const jib = new THREE.PlaneGeometry(1.4, 2.4); jib.rotateY(Math.PI / 2); jib.translate(0, 1.5, 1.1);      // jib
  parts.push(paint(jib, 0xeceae2));
  const g = mergeGeometries(parts, false);
  g.computeVertexNormals();
  return g;
}

/**
 * One beach umbrella: a slim pole + an open canopy whose radial segments alternate
 * a bright tone and a darker tone of the SAME hue (baked white / grey, recoloured
 * per-instance by instanceColor) so each parasol reads as a tonal-striped beach
 * umbrella. Vertex-coloured, merged into a single geometry (one instanced draw).
 */
function makeBeachUmbrellaGeometry() {
  const paint = (geo, hex) => {
    const n = geo.attributes.position.count; const c = new THREE.Color(hex);
    const a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; }
    geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
    return geo;
  };
  const parts = [];
  let g = new THREE.CylinderGeometry(0.04, 0.05, 2.5, 6); g.translate(0, 1.25, 0); parts.push(paint(g, 0xb6b6b6));   // pole
  // canopy: open cone, per-triangle alternating white / grey segments (tonal stripes)
  const cone = new THREE.ConeGeometry(1.55, 0.72, 10, 1, true).toNonIndexed();
  cone.translate(0, 2.62, 0);
  {
    const pos = cone.attributes.position, n = pos.count, a = new Float32Array(n * 3); const c = new THREE.Color();
    for (let t = 0; t < n; t += 3) {
      const mx = pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2);
      const mz = pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2);
      const seg = Math.floor((Math.atan2(mz, mx) / (Math.PI * 2) + 0.5) * 10) % 2;
      const v = seg ? 0.6 : 1.0; c.setRGB(v, v, v);
      for (let k = 0; k < 3; k++) { a[(t + k) * 3] = c.r; a[(t + k) * 3 + 1] = c.g; a[(t + k) * 3 + 2] = c.b; }
    }
    cone.setAttribute('color', new THREE.BufferAttribute(a, 3));
  }
  parts.push(cone);
  g = new THREE.SphereGeometry(0.08, 6, 5); g.translate(0, 3.02, 0); parts.push(paint(g, 0x3a3a3a));                 // finial
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Bake a flat per-vertex colour onto a part (shared by the static ground props). */
function paintVC(geo, hex) {
  const n = geo.attributes.position.count; const c = new THREE.Color(hex);
  const a = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { a[i * 3] = c.r; a[i * 3 + 1] = c.g; a[i * 3 + 2] = c.b; }
  geo.setAttribute('color', new THREE.BufferAttribute(a, 3));
  return geo;
}

/** Bake a flat colour + a per-vertex `aPart` flag so a shared MeshStandardMaterial
 *  vertex patch (onBeforeCompile) can animate sub-parts (e.g. a dog's tail/head,
 *  a cow's head/tail) of a merged, instanced prop while keeping full PBR lighting.
 *  Every part of a merged body must carry aPart for the merge to stay consistent. */
function paintVCFlag(geo, hex, part) {
  paintVC(geo, hex);
  const n = geo.attributes.position.count; const a = new Float32Array(n); a.fill(part);
  geo.setAttribute('aPart', new THREE.BufferAttribute(a, 1));
  return geo;
}

/** Low-poly STREET DOG (the ubiquitous Mumbai pavement dog): body + chest + head
 *  + snout + ears + four legs + tail, facing +z. Vertex-coloured a neutral tan;
 *  per-instance instanceColor tints the coat (tan/brown/black/white). One draw. */
function makeDogGeometry() {
  const parts = [];
  const BODY = 0xc6a074, HEAD = 0xd6b486, DARK = 0x6f5a40;
  // aPart: 0 body/legs, 1 tail (wag), 2 head group (slow look-around / nod)
  let g = new THREE.BoxGeometry(0.3, 0.34, 0.92); g.translate(0, 0.52, 0); parts.push(paintVCFlag(g, BODY, 0));        // body
  g = new THREE.BoxGeometry(0.3, 0.3, 0.3); g.translate(0, 0.5, 0.52); parts.push(paintVCFlag(g, BODY, 0));            // chest
  g = new THREE.BoxGeometry(0.24, 0.24, 0.26); g.translate(0, 0.66, 0.68); parts.push(paintVCFlag(g, HEAD, 2));        // head
  g = new THREE.BoxGeometry(0.12, 0.12, 0.2); g.translate(0, 0.6, 0.86); parts.push(paintVCFlag(g, HEAD, 2));          // snout
  for (const sx of [-1, 1]) { g = new THREE.BoxGeometry(0.05, 0.13, 0.05); g.translate(sx * 0.09, 0.81, 0.64); parts.push(paintVCFlag(g, DARK, 2)); } // ears
  for (const sx of [-1, 1]) for (const sz of [0.32, -0.34]) { g = new THREE.BoxGeometry(0.08, 0.44, 0.1); g.translate(sx * 0.1, 0.22, sz); parts.push(paintVCFlag(g, BODY, 0)); } // legs
  g = new THREE.BoxGeometry(0.07, 0.07, 0.36); g.rotateX(-0.7); g.translate(0, 0.66, -0.58); parts.push(paintVCFlag(g, BODY, 1)); // tail
  return mergeGeometries(parts, false);
}

/** Beached KOLI fishing boat: a wooden hull with a bright painted gunwale stripe,
 *  a dark open interior, lifted bow/stern wedges, and a short mast + spar. Pulled
 *  up on the Chowpatty sand. Vertex-coloured; one instanced draw. */
function makeBeachedBoatGeometry(stripeHex) {
  const parts = [];
  const WOOD = 0x8a6a44, DARK = 0x3a2c1d, MAST = 0x6b5a40;
  let g = new THREE.BoxGeometry(1.5, 0.62, 4.0); g.translate(0, 0.5, 0); parts.push(paintVC(g, WOOD));          // hull body
  g = new THREE.BoxGeometry(1.62, 0.16, 4.1); g.translate(0, 0.82, 0); parts.push(paintVC(g, stripeHex));       // painted gunwale stripe
  g = new THREE.BoxGeometry(1.1, 0.2, 3.4); g.translate(0, 0.86, 0); parts.push(paintVC(g, DARK));              // open interior
  g = new THREE.BoxGeometry(1.5, 0.7, 1.0); g.rotateX(0.5); g.translate(0, 0.7, 2.3); parts.push(paintVC(g, WOOD));   // bow wedge
  g = new THREE.BoxGeometry(1.5, 0.6, 0.8); g.rotateX(-0.4); g.translate(0, 0.66, -2.1); parts.push(paintVC(g, WOOD)); // stern wedge
  g = new THREE.CylinderGeometry(0.05, 0.06, 2.2, 6); g.translate(0, 1.6, 0.3); parts.push(paintVC(g, MAST));   // mast
  g = new THREE.CylinderGeometry(0.03, 0.03, 1.2, 5); g.rotateZ(Math.PI / 2); g.translate(0, 2.3, 0.3); parts.push(paintVC(g, MAST)); // spar
  return mergeGeometries(parts, false);
}

/** Fishing NET DRYING RACK: two A-frames + a ridge pole + two draped net sheets
 *  (DoubleSide). Vertex-coloured; pairs with the beached boats on Chowpatty. */
function makeNetRackGeometry() {
  const parts = [];
  const POLE = 0x6b5a40, NET = 0x8f9488;
  for (const sz of [-1.3, 1.3]) for (const sx of [-1, 1]) { const g = new THREE.CylinderGeometry(0.05, 0.06, 2.2, 5); g.rotateZ(sx * 0.2); g.translate(sx * 0.55, 1.05, sz); parts.push(paintVC(g, POLE)); }
  let g = new THREE.CylinderGeometry(0.05, 0.05, 3.0, 5); g.rotateX(Math.PI / 2); g.translate(0, 2.0, 0); parts.push(paintVC(g, POLE)); // ridge
  g = new THREE.PlaneGeometry(2.6, 1.6, 1, 1); g.rotateX(-0.25); g.translate(0, 1.35, 0.55); parts.push(paintVC(g, NET));
  g = new THREE.PlaneGeometry(2.6, 1.6, 1, 1); g.rotateX(0.25); g.translate(0, 1.35, -0.55); parts.push(paintVC(g, NET));
  return mergeGeometries(parts, false);
}

/** Oriented unit-radius cylinder between two points (build-time strut for the
 *  giant-wheel rims/spokes/legs). */
function gwStrut(ax, ay, az, bx, by, bz, r) {
  const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz) || 1e-3;
  const g = new THREE.CylinderGeometry(r, r, len, 6); g.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / len, dy / len, dz / len));
  g.applyQuaternion(q); g.translate(ax, ay, az);
  return g;
}

/** Paint a giant-wheel part with a flat colour + two control attributes the shared
 *  vertex shader reads: aRole (0 static / 1 wheel-rotate / 2 gondola) and aGond
 *  (a gondola's base rim angle). Every part carries all three so the merge is
 *  attribute-consistent. */
function gwPaint(g, hex, role, gond) {
  const n = g.attributes.position.count, c = new THREE.Color(hex);
  const col = new Float32Array(n * 3), ar = new Float32Array(n), ag = new Float32Array(n);
  for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; ar[i] = role; ag[i] = gond || 0; }
  g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aRole', new THREE.BufferAttribute(ar, 1));
  g.setAttribute('aGond', new THREE.BufferAttribute(ag, 1));
  return g;
}

/**
 * Chowpatty GIANT WHEEL — the fairground ferris wheel. One merged, vertex-coloured
 * geometry built so a single shared VERTEX SHADER animates it for free:
 *   - role 1 (rims, spokes, cross-braces, hub disks) spins about the hub,
 *   - role 2 (gondolas) orbits the rim at its baked base angle but stays UPRIGHT
 *     (the cabin is translated, never rotated, so it hangs under gravity),
 *   - role 0 (axle, A-frame legs, base sills, cross-tie) stays static.
 * All parts are indexed boxes/cylinders/tori (the guarded merge is a no-op) and
 * vertex-coloured, so it adds ~0 texture memory. Hub at local (0, GW_HUBY, 0),
 * rims in the local x-y plane (the mesh is yawed 90° so the disc faces broadside).
 */
function makeGiantWheelGeometry() {
  const R = GW_R, hubY = GW_HUBY, zHalf = GW_ZHALF, NS = GW_NS;
  const parts = [];
  const RIM = 0xdfe3e6, SPOKE = 0xb5bcc2, HUB = 0x6f757b, LEG = 0x9aa0a6, AXLE = 0x55595e, HANGER = 0x33373c, CANOPY = 0xeef0ef, SILL = 0x55595e;
  const GOND = [0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b, 0xe23c3c];

  // rotating: two rims
  for (const z of [-zHalf, zHalf]) { const rim = new THREE.TorusGeometry(R, 0.28, 6, 40); rim.translate(0, hubY, z); parts.push(gwPaint(rim, RIM, 1, 0)); }
  // rotating: spokes (both planes) + cross-braces + hub disks
  for (let k = 0; k < NS; k++) {
    const a = (k / NS) * Math.PI * 2, rx = Math.cos(a) * R, ry = Math.sin(a) * R;
    for (const z of [-zHalf, zHalf]) parts.push(gwPaint(gwStrut(0, hubY, z, rx, hubY + ry, z, 0.06), SPOKE, 1, 0));
    const cb = new THREE.CylinderGeometry(0.05, 0.05, zHalf * 2, 5); cb.rotateX(Math.PI / 2); cb.translate(rx, hubY + ry, 0); parts.push(gwPaint(cb, SPOKE, 1, 0));
  }
  for (const z of [-zHalf, zHalf]) { const hd = new THREE.CylinderGeometry(0.95, 0.95, 0.25, 12); hd.rotateX(Math.PI / 2); hd.translate(0, hubY, z); parts.push(gwPaint(hd, HUB, 1, 0)); }

  // gondolas: cabin built at its own local origin (hangs in -y); shader places it
  // at the orbiting rim node (base angle a) and keeps it upright.
  for (let k = 0; k < NS; k++) {
    const a = (k / NS) * Math.PI * 2, tint = GOND[k % GOND.length];
    parts.push(gwPaint(new THREE.CylinderGeometry(0.04, 0.04, 1.0, 5).translate(0, -0.5, 0), HANGER, 2, a));   // hanger bar
    parts.push(gwPaint(new THREE.BoxGeometry(1.5, 0.5, 1.2).translate(0, -1.3, 0), tint, 2, a));               // cabin tub
    parts.push(gwPaint(new THREE.BoxGeometry(1.5, 0.55, 0.08).translate(0, -1.05, -0.56), tint, 2, a));        // cabin back
    parts.push(gwPaint(new THREE.BoxGeometry(1.62, 0.08, 1.32).translate(0, -0.95, 0), CANOPY, 2, a));         // little canopy
  }

  // static: axle + two splayed A-frame legs + base sills + a cross-tie
  const axle = new THREE.CylinderGeometry(0.22, 0.22, zHalf * 2 + 0.8, 10); axle.rotateX(Math.PI / 2); axle.translate(0, hubY, 0); parts.push(gwPaint(axle, AXLE, 0, 0));
  const spread = R * 0.95;
  for (const z of [-zHalf - 0.35, zHalf + 0.35]) {
    parts.push(gwPaint(gwStrut(-spread, 0, z, 0, hubY, z, 0.22), LEG, 0, 0));
    parts.push(gwPaint(gwStrut(spread, 0, z, 0, hubY, z, 0.22), LEG, 0, 0));
    parts.push(gwPaint(new THREE.BoxGeometry(spread * 2 + 1.0, 0.3, 0.5).translate(0, 0.15, z), SILL, 0, 0));
  }
  const tie = new THREE.CylinderGeometry(0.1, 0.1, zHalf * 2, 6); tie.rotateX(Math.PI / 2); tie.translate(0, hubY * 0.6, 0); parts.push(gwPaint(tie, LEG, 0, 0));

  return mergeGeometries(parts, false);   // guarded wrapper (all indexed -> clean)
}

// ============================================================================
// CHOWPATTY FAIRGROUND (ROUND 4) — extends the beach fair beyond the giant wheel
// with GEOMETRY + baked VERTEX COLOUR only (adds ~0 texture memory, ships from
// MEDIUM up under the texture ceiling):
//   - a CAROUSEL (merry-go-round): the floor + hobby-horses spin about the
//     vertical axis (horses also bob) entirely in ONE shared vertex shader, so
//     the updater only ticks uTime (zero per-frame alloc);
//   - striped game-stall BOOTHS dotted around the fair (one static instanced draw);
//   - BALLOON-seller bunches whose balloons sway in the breeze (vertex shader).
// All tier-gated (NONE on LOW). Every merge routes through the guarded wrapper.
// ============================================================================
const CR_R = 4.8, CR_ROOFY = 4.3, CR_FLOORY = 0.5, CR_NHORSE = 8;
const CR_HORSE_TINTS = [0xf0ede6, 0xe8b34a, 0xcf5b4a, 0x5b8fc9, 0x6bbf6e, 0xe0e0e0, 0xd98ab0, 0xb98a5a];

/** Paint a carousel part with a flat colour + the shared animation attributes the
 *  carousel vertex shader reads: aRole (0 static / 1 spin / 2 spin+bob) and aPhase
 *  (per-horse bob phase). Every part carries all three so the merge stays
 *  attribute-consistent (the guarded wrapper handles index state). */
function crPaint(g, hex, role, phase) {
  const n = g.attributes.position.count, c = new THREE.Color(hex);
  const col = new Float32Array(n * 3), ar = new Float32Array(n), ap = new Float32Array(n);
  for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; ar[i] = role; ap[i] = phase || 0; }
  g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
  g.setAttribute('aRole', new THREE.BufferAttribute(ar, 1));
  g.setAttribute('aPhase', new THREE.BufferAttribute(ap, 1));
  return g;
}

/** One merged, vertex-coloured carousel. Static parts (base + mast + striped
 *  conical canopy + rim + finial) are role 0; the floor disk + hub are role 1
 *  (spin about Y); the hobby-horses on their brass poles are role 2 (spin + bob).
 *  Hub at local origin, feet at y=0. */
function makeCarouselGeometry() {
  const R = CR_R, parts = [];
  const BASE = 0x9a7b46, MAST = 0xc9bfa6, FLOOR = 0xb6402f, HUB = 0xe8c14a, POLE = 0xe8c14a, RIM = 0xe8c14a, FIN = 0xe8c14a;
  const ROOF_A = 0xd23b2e, ROOF_B = 0xf3efe6;
  const segs = CR_NHORSE * 2;
  // static: stepped base plinth + centre mast
  let g = new THREE.CylinderGeometry(R * 0.42, R * 0.5, 0.5, 16); g.translate(0, 0.25, 0); parts.push(crPaint(g, BASE, 0, 0));
  g = new THREE.CylinderGeometry(0.3, 0.34, CR_ROOFY + 0.5, 12); g.translate(0, (CR_ROOFY + 0.5) / 2, 0); parts.push(crPaint(g, MAST, 0, 0));
  // static: striped conical canopy (per-triangle alternating stripes)
  const cone = new THREE.ConeGeometry(R * 1.06, 1.8, segs, 1, true).toNonIndexed();
  cone.translate(0, CR_ROOFY + 0.9, 0);
  {
    const pos = cone.attributes.position, n = pos.count;
    const col = new Float32Array(n * 3), ar = new Float32Array(n), ap = new Float32Array(n);
    const cA = new THREE.Color(ROOF_A), cB = new THREE.Color(ROOF_B);
    for (let t = 0; t < n; t += 3) {
      const mx = pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2);
      const mz = pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2);
      const seg = Math.floor((Math.atan2(mz, mx) / (Math.PI * 2) + 0.5) * segs) % 2;
      const c = seg ? cA : cB;
      for (let k = 0; k < 3; k++) { col[(t + k) * 3] = c.r; col[(t + k) * 3 + 1] = c.g; col[(t + k) * 3 + 2] = c.b; }
    }
    cone.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    cone.setAttribute('aRole', new THREE.BufferAttribute(ar, 1));
    cone.setAttribute('aPhase', new THREE.BufferAttribute(ap, 1));
  }
  parts.push(cone);
  g = new THREE.TorusGeometry(R * 1.04, 0.14, 6, segs * 2); g.rotateX(Math.PI / 2); g.translate(0, CR_ROOFY + 0.05, 0); parts.push(crPaint(g, RIM, 0, 0));
  g = new THREE.ConeGeometry(0.22, 0.9, 8); g.translate(0, CR_ROOFY + 2.25, 0); parts.push(crPaint(g, FIN, 0, 0));
  // rotating floor disk + skirt + hub (role 1)
  g = new THREE.CylinderGeometry(R, R, 0.26, segs); g.translate(0, CR_FLOORY, 0); parts.push(crPaint(g, FLOOR, 1, 0));
  g = new THREE.CylinderGeometry(R * 0.99, R * 0.99, 0.08, segs); g.translate(0, CR_FLOORY + 0.17, 0); parts.push(crPaint(g, RIM, 1, 0));
  g = new THREE.CylinderGeometry(0.6, 0.6, 0.75, 12); g.translate(0, CR_FLOORY + 0.55, 0); parts.push(crPaint(g, HUB, 1, 0));
  // hobby-horses on brass poles (role 2 — spin + bob), tangent to the ring
  for (let k = 0; k < CR_NHORSE; k++) {
    const a = (k / CR_NHORSE) * Math.PI * 2;
    const rr = R * 0.66, hx = Math.cos(a) * rr, hz = Math.sin(a) * rr;
    const phase = a;                       // staggered bob around the ring
    const yaw = a + Math.PI / 2;           // face tangent to the ring
    const mountY = CR_FLOORY + 1.05;
    const pole = new THREE.CylinderGeometry(0.045, 0.045, 2.0, 6); pole.translate(hx, CR_FLOORY + 1.0, hz); parts.push(crPaint(pole, POLE, 2, phase));
    const tint = CR_HORSE_TINTS[k % CR_HORSE_TINTS.length];
    const hp = [];
    hp.push([new THREE.BoxGeometry(0.26, 0.34, 0.92).translate(0, 0, 0), tint]);            // body
    hp.push([new THREE.BoxGeometry(0.26, 0.3, 0.3).translate(0, 0.12, 0.46), tint]);        // chest
    hp.push([new THREE.BoxGeometry(0.18, 0.4, 0.2).rotateX(-0.5).translate(0, 0.3, 0.5), tint]);   // neck
    hp.push([new THREE.BoxGeometry(0.16, 0.18, 0.34).translate(0, 0.52, 0.62), tint]);      // head
    hp.push([new THREE.BoxGeometry(0.06, 0.34, 0.22).rotateX(-0.5).translate(0, 0.36, 0.44), 0x3a2a18]); // mane
    hp.push([new THREE.BoxGeometry(0.06, 0.3, 0.1).rotateX(0.5).translate(0, 0.08, -0.5), 0x3a2a18]);    // tail
    for (const sx of [-1, 1]) for (const sz of [0.3, -0.3]) hp.push([new THREE.BoxGeometry(0.07, 0.5, 0.09).translate(sx * 0.09, -0.42, sz), tint]); // legs
    hp.push([new THREE.BoxGeometry(0.3, 0.1, 0.4).translate(0, 0.2, 0), 0xb0392f]);         // saddle
    for (const it of hp) { const geo = it[0]; geo.rotateY(yaw); geo.translate(hx, mountY, hz); parts.push(crPaint(geo, it[1], 2, phase)); }
  }
  return mergeGeometries(parts, false);   // guarded wrapper -> attribute/index safe
}

/** One striped fairground game-stall booth (~2.4 m): wood counter + bright goods +
 *  a sign board, four corner posts and a 4-sided striped pyramid canopy. Fully
 *  vertex-coloured (one static instanced draw). Faces +x; yawed per instance. */
function makeFairStallGeometry() {
  const parts = [];
  const WOOD = 0x8a5a2b, COUNTER = 0xb9b0a0, POST = 0x4a4036, BOARD = 0x2e6b9e;
  const ROOF = [0xd23b2e, 0xf3efe6, 0x2e9e54, 0xffd23f];
  let g = new THREE.BoxGeometry(2.2, 0.95, 1.0); g.translate(0, 0.48, 0); parts.push(paintVC(g, WOOD));            // counter body
  g = new THREE.BoxGeometry(2.35, 0.12, 1.15); g.translate(0, 1.0, 0); parts.push(paintVC(g, COUNTER));            // counter top
  const goods = [0xe0b23a, 0xc0392b, 0x2e8b57, 0xdf7a2a, 0x4f7be0];
  for (let i = 0; i < 5; i++) { const gd = new THREE.BoxGeometry(0.26, 0.2, 0.26); gd.translate(-0.85 + i * 0.42, 1.16, (i % 2 ? 0.2 : -0.2)); parts.push(paintVC(gd, goods[i])); }
  g = new THREE.BoxGeometry(2.3, 0.7, 0.08); g.translate(0, 2.35, -0.5); parts.push(paintVC(g, BOARD));            // back sign board
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) { const p = new THREE.BoxGeometry(0.08, 2.6, 0.08); p.translate(sx * 1.05, 1.3, sz * 0.55); parts.push(paintVC(p, POST)); }  // corner posts
  const canopy = new THREE.ConeGeometry(1.95, 0.85, 4, 1, false).toNonIndexed(); canopy.rotateY(Math.PI / 4); canopy.translate(0, 3.0, 0);
  {
    const pos = canopy.attributes.position, n = pos.count, col = new Float32Array(n * 3);
    for (let t = 0; t < n; t += 3) {
      const mx = pos.getX(t) + pos.getX(t + 1) + pos.getX(t + 2), mz = pos.getZ(t) + pos.getZ(t + 1) + pos.getZ(t + 2);
      const side = Math.floor((Math.atan2(mz, mx) / (Math.PI * 2) + 0.5) * 4) % 4;
      const c = new THREE.Color(ROOF[side]);
      for (let k = 0; k < 3; k++) { col[(t + k) * 3] = c.r; col[(t + k) * 3 + 1] = c.g; col[(t + k) * 3 + 2] = c.b; }
    }
    canopy.setAttribute('color', new THREE.BufferAttribute(col, 3));
  }
  parts.push(canopy);
  return mergeGeometries(parts, false);
}

const BALLOON_TINTS = [0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b, 0xe23c3c, 0x9b6cff];
/** A balloon-seller bunch: a hand stick + a fat cluster of bright balloons, each
 *  on a short string. Baked with aCol (per-balloon colour) + aSway (height above
 *  the hand) so a shared vertex shader sways only the balloons in the breeze
 *  (the stick stays rigid). Vertex-coloured (zero texture cost); one instanced draw. */
function makeBalloonBunchGeometry(rng) {
  const parts = [];
  const STICK = 0x6b5a40, STRING = 0x3a3a3a;
  const stickH = 1.7, topY = stickH;
  const paintSway = (g, hex, swayBase) => {
    const n = g.attributes.position.count, c = new THREE.Color(hex);
    const col = new Float32Array(n * 3), sw = new Float32Array(n);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; sw[i] = Math.max(0, g.attributes.position.getY(i) - swayBase); }
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aSway', new THREE.BufferAttribute(sw, 1));
    return g;
  };
  let g = new THREE.CylinderGeometry(0.03, 0.04, stickH, 5); g.translate(0, stickH / 2, 0); parts.push(paintSway(g, STICK, 1e3));  // rigid hand stick
  const N = 11;
  for (let i = 0; i < N; i++) {
    const a = (i / N) * Math.PI * 2 + rng() * 0.5, rr = 0.18 + rng() * 0.5;
    const bx = Math.cos(a) * rr, bz = Math.sin(a) * rr, by = topY + 0.55 + rng() * 0.7, bs = 0.22 + rng() * 0.08;
    const ball = new THREE.SphereGeometry(bs, 7, 6); ball.scale(1, 1.2, 1); ball.translate(bx, by, bz);
    parts.push(paintSway(ball, BALLOON_TINTS[(rng() * BALLOON_TINTS.length) | 0], topY));
    parts.push(paintSway(gwStrut(0, topY, 0, bx, by - bs * 1.1, bz, 0.012), STRING, topY));   // string up to the balloon
  }
  return mergeGeometries(parts, false);
}

// ============================================================================
// ROUND 5 — LIVING INNER CITY geometry kit (additive; vertex-coloured -> ~0
// texture memory). A street VENDOR HANDCART (thela), a park BENCH, a zebu COW,
// a tiny GROUND PIGEON (with an aHead flag so the shared shader pecks only the
// head) and a perched CROW. All are merged single geometries fed to ONE
// InstancedMesh each, tinted per-instance via instanceColor / aTint. Every merge
// routes through the guarded wrapper. faces +z unless noted.
// ============================================================================

/** Street VENDOR HANDCART (thela): wooden bed on two cart wheels, four poles +
 *  a striped awning, and a pile of colourful goods. Faces +z (display side). */
function makeVendorCartGeometry() {
  const parts = [];
  const WOOD = 0x7a5230, WOODL = 0x9a6c3c, WHEEL = 0x322a22, HUB = 0x6a5a44, POLE = 0x5a4a36;
  const AW_A = 0xd23b2e, AW_B = 0xf3efe6;                                                                       // awning stripe tones
  let g = new THREE.BoxGeometry(2.4, 0.55, 1.2); g.translate(0, 1.02, 0); parts.push(paintVC(g, WOOD));         // cart bed body
  g = new THREE.BoxGeometry(2.52, 0.1, 1.32); g.translate(0, 1.32, 0); parts.push(paintVC(g, WOODL));           // bed rim
  for (const sx of [-1, 1]) { g = new THREE.BoxGeometry(0.12, 1.0, 0.12); g.translate(sx * 1.04, 0.5, 0.46); parts.push(paintVC(g, POLE)); } // front legs
  for (const sz of [-1, 1]) {                                                                                    // two cart wheels (axle along z)
    g = new THREE.CylinderGeometry(0.56, 0.56, 0.12, 12); g.rotateZ(Math.PI / 2); g.translate(-0.4, 0.56, sz * 0.66); parts.push(paintVC(g, WHEEL));
    g = new THREE.CylinderGeometry(0.16, 0.16, 0.16, 8); g.rotateZ(Math.PI / 2); g.translate(-0.4, 0.56, sz * 0.66); parts.push(paintVC(g, HUB));
  }
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) { g = new THREE.BoxGeometry(0.06, 1.15, 0.06); g.translate(sx * 1.08, 1.95, sz * 0.5); parts.push(paintVC(g, POLE)); } // awning poles
  for (let i = 0; i < 6; i++) { g = new THREE.BoxGeometry(0.4, 0.06, 1.4); g.translate(-1.0 + i * 0.4, 2.5, 0); parts.push(paintVC(g, i % 2 ? AW_A : AW_B)); }              // striped awning slats
  const goods = [0xe0b23a, 0xc0392b, 0x2e8b57, 0xdf7a2a, 0x6a3fb0, 0x2f9b9b];
  for (let i = 0; i < 6; i++) { g = new THREE.BoxGeometry(0.3, 0.26, 0.3); g.translate(-0.95 + i * 0.38, 1.45, (i % 2 ? 0.22 : -0.22)); parts.push(paintVC(g, goods[i % goods.length])); } // goods
  return mergeGeometries(parts, false);
}

/** Park / promenade BENCH: slatted seat + backrest + four legs. Long axis = x;
 *  seat faces +z (the open side), so a sitter at yaw=0 looks the same way. */
function makeBenchGeometry() {
  const parts = [];
  const WOOD = 0x9a6a3c, WOODD = 0x7a5230, LEG = 0x44403a;
  let g = new THREE.BoxGeometry(1.8, 0.08, 0.52); g.translate(0, 0.5, 0); parts.push(paintVC(g, WOOD));         // seat slab
  g = new THREE.BoxGeometry(1.8, 0.52, 0.08); g.translate(0, 0.78, -0.22); parts.push(paintVC(g, WOOD));        // backrest top rail
  g = new THREE.BoxGeometry(1.8, 0.3, 0.06); g.translate(0, 0.52, -0.2); parts.push(paintVC(g, WOODD));         // back support
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) { g = new THREE.BoxGeometry(0.08, 0.5, 0.08); g.translate(sx * 0.8, 0.25, sz * 0.2); parts.push(paintVC(g, LEG)); }   // legs
  return mergeGeometries(parts, false);
}

/** Low-poly zebu COW (the iconic street cow): body + shoulder hump + neck/head +
 *  muzzle + ears + horns + dewlap + four legs (hooves) + tail tuft. Baked a light
 *  neutral hide so per-instance instanceColor sets the coat. Faces +z. */
function makeCowGeometry() {
  const parts = [];
  const HIDE = 0xeae3d6, MUZ = 0xc8a090, HORN = 0xd8d2c2, HOOF = 0x322f2a, DARK = 0x4a4038;
  // aPart: 0 body/legs, 1 head group (chewing nod + jaw), 2 tail (slow flick)
  let g = new THREE.BoxGeometry(0.7, 0.8, 1.7); g.translate(0, 1.0, 0); parts.push(paintVCFlag(g, HIDE, 0));           // barrel body
  g = new THREE.BoxGeometry(0.52, 0.34, 0.5); g.translate(0, 1.5, 0.45); parts.push(paintVCFlag(g, HIDE, 0));          // shoulder hump
  g = new THREE.BoxGeometry(0.4, 0.42, 0.5); g.translate(0, 1.15, 1.0); parts.push(paintVCFlag(g, HIDE, 0));           // neck
  g = new THREE.BoxGeometry(0.42, 0.46, 0.5); g.translate(0, 1.0, 1.4); parts.push(paintVCFlag(g, HIDE, 1));           // head
  g = new THREE.BoxGeometry(0.3, 0.3, 0.34); g.translate(0, 0.86, 1.72); parts.push(paintVCFlag(g, MUZ, 1));           // muzzle
  for (const sx of [-1, 1]) { g = new THREE.BoxGeometry(0.22, 0.1, 0.16); g.translate(sx * 0.32, 1.16, 1.42); parts.push(paintVCFlag(g, HIDE, 1)); } // ears
  for (const sx of [-1, 1]) { g = new THREE.ConeGeometry(0.07, 0.32, 6); g.rotateZ(sx * 0.6); g.translate(sx * 0.18, 1.42, 1.5); parts.push(paintVCFlag(g, HORN, 1)); } // horns
  g = new THREE.BoxGeometry(0.3, 0.5, 0.5); g.translate(0, 0.7, 1.05); parts.push(paintVCFlag(g, HIDE, 0));            // dewlap
  for (const sx of [-1, 1]) for (const sz of [0.6, -0.6]) {
    g = new THREE.BoxGeometry(0.18, 0.95, 0.2); g.translate(sx * 0.24, 0.48, sz); parts.push(paintVCFlag(g, HIDE, 0)); // leg
    g = new THREE.BoxGeometry(0.2, 0.12, 0.22); g.translate(sx * 0.24, 0.06, sz); parts.push(paintVCFlag(g, HOOF, 0)); // hoof
  }
  g = new THREE.BoxGeometry(0.08, 0.7, 0.08); g.rotateX(0.3); g.translate(0, 0.9, -0.85); parts.push(paintVCFlag(g, HIDE, 2)); // tail
  g = new THREE.BoxGeometry(0.12, 0.2, 0.12); g.translate(0, 0.5, -0.95); parts.push(paintVCFlag(g, DARK, 2));         // tail tuft
  return mergeGeometries(parts, false);
}

/** Tiny GROUND PIGEON (kabutar): body + neck + head + beak + tail. Carries an
 *  `aHead` per-vertex flag (1 on neck/head/beak) so the shared shader pecks ONLY
 *  the head, and `aCol` vertex colour. Faces +z, feet ~y=0. */
function makeGroundPigeonGeometry() {
  const pieces = [
    [new THREE.BoxGeometry(0.17, 0.16, 0.34).translate(0, 0.16, 0), 0x8d909a, 0],   // body
    [new THREE.BoxGeometry(0.13, 0.13, 0.13).translate(0, 0.30, 0.16), 0x7c7f89, 1], // neck
    [new THREE.BoxGeometry(0.12, 0.12, 0.13).translate(0, 0.37, 0.26), 0x9aa0aa, 1], // head
    [new THREE.ConeGeometry(0.03, 0.09, 4).rotateX(Math.PI / 2).translate(0, 0.36, 0.35), 0xd2a233, 1], // beak
    [new THREE.BoxGeometry(0.15, 0.05, 0.24).translate(0, 0.15, -0.22), 0x70737d, 0], // tail
  ];
  const parts = [];
  for (const it of pieces) {
    const g = it[0], c = new THREE.Color(it[1]), n = g.attributes.position.count;
    const col = new Float32Array(n * 3), hd = new Float32Array(n);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; hd[i] = it[2]; }
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aHead', new THREE.BufferAttribute(hd, 1));
    parts.push(g);
  }
  return mergeGeometries(parts, false);
}

/** Perched CROW: dark body + head + beak + folded wings + long tail + perch legs.
 *  Baked near-black; per-instance instanceColor adds subtle sheen variation. +z. */
function makeCrowGeometry() {
  const parts = [];
  const BLK = 0x24262b, BLK2 = 0x2e3036, BEAK = 0x5e5038, FOOT = 0x40342a;
  let g = new THREE.BoxGeometry(0.18, 0.2, 0.5); g.translate(0, 0.2, 0); parts.push(paintVC(g, BLK));           // body
  g = new THREE.BoxGeometry(0.16, 0.16, 0.16); g.translate(0, 0.34, 0.26); parts.push(paintVC(g, BLK2));        // head
  g = new THREE.ConeGeometry(0.04, 0.13, 4); g.rotateX(Math.PI / 2); g.translate(0, 0.33, 0.42); parts.push(paintVC(g, BEAK)); // beak
  for (const sx of [-1, 1]) { g = new THREE.BoxGeometry(0.06, 0.16, 0.4); g.rotateZ(sx * 0.12); g.translate(sx * 0.12, 0.2, -0.02); parts.push(paintVC(g, BLK)); } // folded wings
  g = new THREE.BoxGeometry(0.14, 0.05, 0.36); g.rotateX(0.22); g.translate(0, 0.18, -0.34); parts.push(paintVC(g, BLK)); // tail
  for (const sx of [-1, 1]) { g = new THREE.BoxGeometry(0.03, 0.16, 0.03); g.translate(sx * 0.05, 0.05, 0.04); parts.push(paintVC(g, FOOT)); } // legs
  return mergeGeometries(parts, false);
}

export function buildSkyAndLife(scene, ctx) {
  const rng = (ctx && typeof ctx.rng === 'function') ? ctx.rng : Math.random;
  const group = (ctx && ctx.group) || scene;
  const addUpdater = (ctx && typeof ctx.addUpdater === 'function') ? ctx.addUpdater : function () {};
  const params = (ctx && ctx.qualityManager && ctx.qualityManager.params) || {};
  const tier = params.tier || 'medium';
  const fogMul = (typeof params.fogDensityMul === 'number') ? params.fogDensityMul : 1.0;
  const half = (ctx && ctx.worldHalfSize) || MUMBAI.worldHalfSize;
  const seaLevel = MUMBAI.seaLevel;

  // Sun direction: high midday key, slightly toward the city (east) + south. The
  // sky disc, the IBL bake and the DirectionalLight all share this direction.
  const SUN_POS = new THREE.Vector3(130, 290, 95);
  const sunDir = SUN_POS.clone().normalize();
  const sunAz = new THREE.Vector2(sunDir.x, sunDir.z).normalize();
  const windDir = new THREE.Vector2(1.0, 0.35).normalize(); // cloud drift heading

  // ============================================================
  // 1. DAYTIME SKY DOME (one draw call)
  // ============================================================
  const skyMat = new THREE.ShaderMaterial({
    uniforms: {
      uTime:     { value: 0 },
      cZenith:   { value: new THREE.Color(0x2767cf) }, // deep clear azure (up)
      cMid:      { value: new THREE.Color(0x5e9be3) }, // mid sky blue
      cHorizon:  { value: new THREE.Color(0xcfe2ee) }, // pale sky at the horizon
      cHaze:     { value: new THREE.Color(0xbfd4e0) }, // humid coastal haze band
      cGround:   { value: new THREE.Color(0xaec6d6) }, // below-horizon sea haze
      uSunN:     { value: sunDir },                    // normalized sun direction
      uSunAz:    { value: sunAz },                     // sun azimuth (xz)
      uWind:     { value: windDir },
      uSunColor: { value: new THREE.Color(0xfff6e2) }, // near-white, faint warm
      uCloud:    { value: 0.9 },                        // cumulus coverage/opacity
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

        // --- Graduated clear-day blue: pale near the horizon (more scattering)
        // deepening to a rich azure overhead via a gamma-shaped blend. ---
        vec3 col = mix(cHorizon, cMid, smoothstep(0.0, 0.30, h));
        col = mix(col, cZenith, smoothstep(0.18, 0.92, pow(clamp(h, 0.0, 1.0), 0.7)));
        col = mix(cGround, col, smoothstep(-0.16, 0.02, h));

        // --- Humid coastal horizon: a broad pale band + slight desaturation so
        // the distant skyline/sea fade softly into the sky. ---
        float hz = smoothstep(0.26, -0.05, h);
        col = mix(col, cHaze, hz * 0.70);
        float lum = dot(col, vec3(0.299, 0.587, 0.114));
        col = mix(col, vec3(lum), hz * 0.16);

        // --- Sun disc + soft scattering halo + tight aureole (HDR -> blooms in
        // post). All ALU (no texture taps) so every tier — including the A54 —
        // gets the richer sun for free. ---
        float mu = clamp(dot(dir, uSunN), -1.0, 1.0);
        float ang = acos(mu);
        float disc = smoothstep(0.046, 0.020, ang);          // crisp solar limb
        float halo = smoothstep(0.65, 0.0, ang);             // broad scattering halo
        float aureole = smoothstep(0.17, 0.0, ang);          // tight bright ring hugging the disc
        col += uSunColor * (disc * 7.0 + halo * halo * 0.55 + aureole * aureole * 0.7);

        // --- Mie forward-scatter brightening across the whole sky toward the sun
        // (adds humid-coastal atmospheric depth; one pow, cheap). ---
        float mie = pow(max(mu, 0.0), 8.0);
        col += uSunColor * mie * 0.18;

        // --- Warm forward-scatter glow low in the sky toward the sun azimuth. ---
        float az = dot(normalize(dir.xz + vec2(1e-5)), uSunAz);
        float low = smoothstep(0.45, 0.0, h);
        col += uSunColor * pow(max(az, 0.0), 4.0) * low * 0.18;

        // --- Layered cumulus: domain-warped fbm projected onto a high ceiling.
        // Two layers (big + small) drift at different speeds; coverage varies in
        // space (varied sizes/gaps); a sun-offset density sample fakes volumetric
        // self-shadowing (sun-lit tops vs sky-lit undersides). ---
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
          float thr = mix(0.60, 0.40, covMask);     // varied coverage threshold
          float cloud = smoothstep(thr, thr + 0.16, density);

          float dSun = fbm(p1 + uSunAz * 0.16);      // density a step toward the sun
          float litv = clamp((density - dSun) * 3.5 + 0.5, 0.0, 1.0);

          float altMask = smoothstep(0.02, 0.16, h) * (1.0 - smoothstep(0.78, 1.0, h) * 0.30);
          float a = cloud * altMask * uCloud;

          vec3 lo = vec3(0.58, 0.62, 0.71);          // shadowed underside (sky-lit)
          vec3 hi = vec3(1.00, 0.99, 0.96);          // sun-lit tops
          vec3 cc = mix(lo, hi, litv);
          cc += uSunColor * pow(max(mu, 0.0), 6.0) * 0.12; // silver lining near sun
          col = mix(col, cc, a);
        }

        // --- Extra cloud layering (HIGH/ULTRA only). A mid-altitude cumulus deck
        // drifting above the main layer (parallax + depth) plus high wispy CIRRUS.
        // Gated so MEDIUM/LOW pay nothing for it on this full-screen dome. ---
        #ifdef SKY_RICH
        if (h > 0.05) {
          vec2 muv = dir.xz / (h + 0.10);
          vec2 mp = muv * 1.15 + uWind * (0.022 * uTime) + 31.0;
          float md = fbm(mp);
          float mcov = vnoise(muv * 0.30 + vec2(0.010 * uTime, 4.0));
          float mthr = mix(0.62, 0.46, mcov);
          float mcl = smoothstep(mthr, mthr + 0.14, md);
          float mlit = clamp((md - fbm(mp + uSunAz * 0.14)) * 3.0 + 0.5, 0.0, 1.0);
          float malt = smoothstep(0.05, 0.20, h) * (1.0 - smoothstep(0.80, 1.0, h) * 0.4);
          vec3 mcc = mix(vec3(0.62, 0.66, 0.74), vec3(1.00, 0.99, 0.96), mlit);
          col = mix(col, mcc, mcl * malt * 0.55 * uCloud);
        }
        if (h > 0.07) {
          vec2 cuv2 = dir.xz / (h + 0.10);
          float ci = fbm(cuv2 * 0.85 + uWind * (0.020 * uTime) + 21.0);
          ci = smoothstep(0.58, 0.95, ci);
          float fade = smoothstep(0.07, 0.32, h) * (1.0 - smoothstep(0.85, 1.0, h));
          col = mix(col, vec3(1.0, 0.99, 0.97), ci * fade * 0.22);
        }
        #endif

        gl_FragColor = vec4(col, 1.0);
      }
    `,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });
  // HIGH/ULTRA add the high cirrus layer; MEDIUM/LOW skip it for fill headroom.
  if (tier === 'high' || tier === 'ultra') skyMat.defines = { SKY_RICH: '' };

  // Radius kept comfortably inside the main camera far-plane (2500) for any
  // player position (~667m from origin at a world corner). The gradient/clouds
  // are direction-based, so radius only affects clipping, not the look.
  const sky = new THREE.Mesh(new THREE.SphereGeometry(1500, 32, 20), skyMat);
  sky.name = 'sky'; // renderer.buildEnvironment() looks this up by name
  sky.renderOrder = -1000;
  sky.frustumCulled = false;
  scene.add(sky);

  // ---- 1b. Distant hazy skyline silhouette band (Nariman Point / Worli across
  // the bay) — a far backdrop ring purely for sense of scale. One unlit, fogless,
  // transparent draw call; occluded by the real foreground, blended over the sky. ----
  {
    const skylineTex = makeSkylineTexture(0x5CA1E);
    if (skylineTex) {
      skylineTex.repeat.set(12, 1);
      const R = 1050, BH = 130;
      const bandGeo = new THREE.CylinderGeometry(R, R, BH, 96, 1, true);
      const bandMat = new THREE.MeshBasicMaterial({
        map: skylineTex, color: 0xb2c6d6, transparent: true, opacity: 0.85,
        depthWrite: false, side: THREE.BackSide, fog: false,
      });
      const band = new THREE.Mesh(bandGeo, bandMat);
      band.name = 'mumbaiDistantSkyline';
      band.position.y = BH * 0.5 - 22;   // base just under the horizon; roofs rise from the horizon line
      band.renderOrder = -990;           // in front of the sky dome (-1000), behind the world
      band.frustumCulled = false;
      scene.add(band);
    }
  }

  // ============================================================
  // 2. MIDDAY LIGHTING (tuned for the ACES / physically-lit pipeline)
  // ============================================================
  // Strong near-white KEY; the renderer enables castShadow + drives the shadow
  // camera (direction = position - target). Fill (hemi + ambient + sky IBL) is
  // deliberately kept under the key so shadows read with clean midday contrast
  // without crushing to black or washing the scene flat.
  const sun = new THREE.DirectionalLight(0xfff4e0, 3.4);
  sun.position.copy(SUN_POS);
  sun.castShadow = false; // renderer.setSun() turns this on + follows the player
  scene.add(sun);

  const hemi = new THREE.HemisphereLight(0x9fc4ff, 0x6b5a44, 0.58);
  scene.add(hemi);

  const ambient = new THREE.AmbientLight(0xfdfdff, 0.16);
  scene.add(ambient);

  // ============================================================
  // 3. ATMOSPHERE — gentle daytime haze
  // ============================================================
  // Pale blue-white matching the sky horizon. Lighter than Kurukshetra so the
  // distant skyline/sea fade softly without graying out the midground. (A shared
  // height-fog shader chunk from the renderer also reads this colour.)
  scene.fog = new THREE.FogExp2(0xc6d8e6, 0.0016 * fogMul);

  // ============================================================
  // 4. AMBIENT LIFE (instanced, animated; tier-scaled counts)
  // ============================================================

  // ---- 4a. Seagulls in cohesive wandering flocks (one draw call) ----
  // Each gull = 2 swept triangle wings. Birds sharing a flock id share a slow
  // lissajous "flock centre" so they cluster and roam together; each bird orbits
  // within its flock and alternates gliding / flapping. All motion is in the
  // vertex shader, so the updater only ticks uTime.
  const gullCount = byTier(tier, 18, 34, 52, 72);
  let gullMat = null;
  {
    const bird = new THREE.BufferGeometry();
    // x = wing span (+/-1 = wingtips), z = body axis (+ = forward); wings are
    // swept slightly back. Flap/dihedral are added along y in the shader.
    const bp = new Float32Array([
      // left wing
       0.0, 0.0,  0.50,
       0.0, 0.0, -0.30,
      -1.0, 0.0, -0.12,
      // right wing
       0.0, 0.0, -0.30,
       0.0, 0.0,  0.50,
       1.0, 0.0, -0.12,
    ]);
    bird.setAttribute('position', new THREE.BufferAttribute(bp, 3));

    // Build a few flocks scattered over the bay (west of the shoreline).
    const flockSize = 7;
    const nFlocks = Math.max(1, Math.round(gullCount / flockSize));
    const flocks = [];
    for (let f = 0; f < nFlocks; f++) {
      const fz = (rng() * 2 - 1) * half * 0.70;
      const fx = coastlineX(fz) - (20 + rng() * 120); // over the water
      flocks.push({
        x: fx, z: fz,
        h: 16 + rng() * 30,
        driftR: 45 + rng() * 85,
        driftS: 0.020 + rng() * 0.030,
        phase: rng() * TAU,
        dir: (rng() < 0.5 ? -1 : 1),
        baseAng: 0.18 + rng() * 0.20,
      });
    }

    const aSeed  = new Float32Array(gullCount * 4); // anchorX, anchorZ, height, orbitR
    const aSeed2 = new Float32Array(gullCount * 4); // phase, angSpeed, flapSpeed, size
    const aSeed3 = new Float32Array(gullCount * 4); // driftR, driftS, flockPhase, glidePhase
    for (let i = 0; i < gullCount; i++) {
      const f = flocks[i % nFlocks];
      aSeed[i * 4]     = f.x;
      aSeed[i * 4 + 1] = f.z;
      aSeed[i * 4 + 2] = f.h + (rng() * 2 - 1) * 5;        // personal cruise height
      aSeed[i * 4 + 3] = 3 + rng() * 9;                    // orbit radius in-flock
      aSeed2[i * 4]     = rng() * TAU;                     // orbit phase
      aSeed2[i * 4 + 1] = f.dir * (f.baseAng + (rng() - 0.5) * 0.06); // shared turn dir
      aSeed2[i * 4 + 2] = 3.5 + rng() * 3.0;               // flap speed
      aSeed2[i * 4 + 3] = 1.9 + rng() * 1.5;               // wingspan scale
      aSeed3[i * 4]     = f.driftR;
      aSeed3[i * 4 + 1] = f.driftS;
      aSeed3[i * 4 + 2] = f.phase;
      aSeed3[i * 4 + 3] = rng() * TAU;                     // glide phase
    }
    // A handful of gulls trail a near ferry (the iconic wheeling flock astern of
    // the boat). They reuse this same mesh + their own orbit params, but their
    // flock CENTRE is the moving boat (fed via uFollow) instead of the lissajous.
    const followGulls = Math.min(gullCount, byTier(tier, 6, 8, 10, 12));
    const aFollow = new Float32Array(gullCount);
    for (let i = gullCount - followGulls; i < gullCount; i++) aFollow[i] = 1;
    bird.setAttribute('aSeed',  new THREE.InstancedBufferAttribute(aSeed, 4));
    bird.setAttribute('aSeed2', new THREE.InstancedBufferAttribute(aSeed2, 4));
    bird.setAttribute('aSeed3', new THREE.InstancedBufferAttribute(aSeed3, 4));
    bird.setAttribute('aFollow', new THREE.InstancedBufferAttribute(aFollow, 1));

    gullMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime:  { value: 0 },
        uColor: { value: new THREE.Color(0xeef2f6) }, // gull white body
        uTip:   { value: new THREE.Color(0x5a6068) }, // dark wingtips
        uFollow:{ value: new THREE.Vector3(0, 30, -120) }, // trailed-ferry position (live)
      },
      vertexShader: /* glsl */`
        attribute vec4 aSeed;   // anchorX, anchorZ, height, orbitR
        attribute vec4 aSeed2;  // phase, angSpeed, flapSpeed, size
        attribute vec4 aSeed3;  // driftR, driftS, flockPhase, glidePhase
        attribute float aFollow; // 0 = free flock, 1 = trail the ferry (uFollow)
        uniform float uTime;
        uniform vec3 uFollow;
        varying float vShade;
        varying float vWing;
        void main() {
          float t = uTime;
          float wingT = abs(position.x);
          vWing = wingT;

          // Cohesive flock wander (slow lissajous) shared by the whole flock, OR
          // — for follower gulls — the live position of a near ferry.
          float fdr = aSeed3.x, fds = aSeed3.y, fph = aSeed3.z;
          vec2 flock = vec2(
            aSeed.x + cos(t * fds + fph) * fdr,
            aSeed.y + sin(t * fds * 0.85 + fph * 1.3) * fdr
          );
          vec2 flockVel = vec2(
            -sin(t * fds + fph) * fds * fdr,
             cos(t * fds * 0.85 + fph * 1.3) * fds * 0.85 * fdr
          );
          float baseH = aSeed.z;
          if (aFollow > 0.5) {
            flock = uFollow.xz;            // wheel around the moving boat
            flockVel = vec2(0.0);          // heading comes from the personal orbit
            baseH = uFollow.y;
          }

          // Personal orbit within the flock.
          float ang = aSeed2.x + t * aSeed2.y;
          float r = aSeed.w;
          float s = sign(aSeed2.y);
          vec2 orbit    = vec2(cos(ang), sin(ang)) * r;
          vec2 orbitVel = vec2(-sin(ang), cos(ang)) * (r * aSeed2.y);

          float yBob = sin(t * 0.5 + aSeed2.x) * 1.6;
          vec3 center = vec3(flock.x + orbit.x, baseH + yBob, flock.y + orbit.y);

          // Heading aligned to actual horizontal velocity (orbit + drift).
          vec2 vel = orbitVel + flockVel;
          vec3 fwd = normalize(vec3(vel.x, 0.0, vel.y) + vec3(1e-4, 0.0, 0.0));
          vec3 right = vec3(fwd.z, 0.0, -fwd.x);
          vec3 up = vec3(0.0, 1.0, 0.0);

          // Bank into the turn.
          float bank = -s * 0.22;
          vec3 rb = right * cos(bank) + up * sin(bank);

          // Gentle flapping with glide bursts + a slight held dihedral (V).
          float glide = sin(t * 0.35 + aSeed3.w) * 0.5 + 0.5;
          float flapAmp = mix(0.50, 0.14, glide * glide); // mostly gliding
          float flap = sin(t * aSeed2.z + aSeed2.x) * flapAmp;
          float yWing = (0.13 + flap) * wingT;

          vec3 local = rb  * position.x * aSeed2.w
                     + fwd * position.z * aSeed2.w
                     + up  * yWing      * aSeed2.w;
          vec3 world = center + local;
          vShade = 0.70 + 0.30 * (0.5 + 0.5 * flap);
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

    const gulls = new THREE.InstancedMesh(bird, gullMat, gullCount);
    gulls.name = 'mumbaiGulls';
    gulls.frustumCulled = false;
    const idm = new THREE.Matrix4();
    for (let i = 0; i < gullCount; i++) gulls.setMatrixAt(i, idm);
    gulls.instanceMatrix.needsUpdate = true;
    group.add(gulls);
  }

  // ---- 4a-2. Pigeon flock wheeling over the Gateway of India plaza (one draw
  // call). Lower / tighter / greyer than the gulls; every bird circles a fixed
  // plaza centre. Pure vertex-shader motion -> updater only ticks uTime. NONE on
  // LOW so the weakest devices skip it entirely. ----
  let pigeonMat = null;
  const pigeonCount = byTier(tier, 0, 24, 44, 72);
  if (pigeonCount > 0) {
    const bird = new THREE.BufferGeometry();
    const bp = new Float32Array([
       0.0, 0.0,  0.42,   0.0, 0.0, -0.26,  -1.0, 0.0, -0.10,
       0.0, 0.0, -0.26,   0.0, 0.0,  0.42,   1.0, 0.0, -0.10,
    ]);
    bird.setAttribute('position', new THREE.BufferAttribute(bp, 3));
    const px = ZONES.gateway.x - 8, pz = ZONES.gateway.z;   // plaza centre, sea-side of the arch
    const aP = new Float32Array(pigeonCount * 4);   // cx, cz, orbitR, height
    const aP2 = new Float32Array(pigeonCount * 4);  // phase, angSpeed, flapSpeed, size
    for (let i = 0; i < pigeonCount; i++) {
      aP[i * 4] = px; aP[i * 4 + 1] = pz;
      aP[i * 4 + 2] = 5 + rng() * 26;
      aP[i * 4 + 3] = 4 + rng() * 16;
      aP2[i * 4] = rng() * TAU;
      aP2[i * 4 + 1] = (rng() < 0.5 ? -1 : 1) * (0.25 + rng() * 0.25);
      aP2[i * 4 + 2] = 6.0 + rng() * 4.0;
      aP2[i * 4 + 3] = 0.7 + rng() * 0.5;
    }
    bird.setAttribute('aP', new THREE.InstancedBufferAttribute(aP, 4));
    bird.setAttribute('aP2', new THREE.InstancedBufferAttribute(aP2, 4));
    pigeonMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uColor: { value: new THREE.Color(0x8a8d96) }, uTip: { value: new THREE.Color(0x474a52) } },
      vertexShader: /* glsl */`
        attribute vec4 aP; attribute vec4 aP2; uniform float uTime;
        varying float vShade; varying float vWing;
        void main(){
          float t = uTime; float wingT = abs(position.x); vWing = wingT;
          float ang = aP2.x + t * aP2.y; float r = aP.z;
          vec2 orbit = vec2(cos(ang), sin(ang)) * r;
          vec2 ovel = vec2(-sin(ang), cos(ang)) * (r * aP2.y);
          float yBob = sin(t * 0.8 + aP2.x) * 1.2;
          vec3 center = vec3(aP.x + orbit.x, aP.w + yBob, aP.y + orbit.y);
          vec3 fwd = normalize(vec3(ovel.x, 0.0, ovel.y) + vec3(1e-4, 0.0, 0.0));
          vec3 right = vec3(fwd.z, 0.0, -fwd.x); vec3 up = vec3(0.0, 1.0, 0.0);
          float bank = -sign(aP2.y) * 0.25;
          vec3 rb = right * cos(bank) + up * sin(bank);
          float flap = sin(t * aP2.z + aP2.x) * 0.55;
          float yWing = (0.10 + flap) * wingT;
          vec3 local = rb * position.x * aP2.w + fwd * position.z * aP2.w + up * yWing * aP2.w;
          vec3 world = center + local;
          vShade = 0.66 + 0.34 * (0.5 + 0.5 * flap);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        uniform vec3 uColor; uniform vec3 uTip; varying float vShade; varying float vWing;
        void main(){ vec3 c = mix(uColor, uTip, smoothstep(0.5, 1.0, vWing)) * vShade; gl_FragColor = vec4(c, 1.0); }
      `,
      side: THREE.DoubleSide, fog: false,
    });
    const pigeons = new THREE.InstancedMesh(bird, pigeonMat, pigeonCount);
    pigeons.name = 'mumbaiPigeons'; pigeons.frustumCulled = false;
    const idmG = new THREE.Matrix4();
    for (let i = 0; i < pigeonCount; i++) pigeons.setMatrixAt(i, idmG);
    pigeons.instanceMatrix.needsUpdate = true;
    group.add(pigeons);
  }

  // ---- 4b. Boats: ferries + fishing boats + anchored cargo ships ----
  // One shared low-poly geometry + InstancedMesh; per-instance tint (instanceColor)
  // gives variety. The first `movingCount` entries drift (and get wakes); the rest
  // are anchored ships near the horizon. The updater moves them with preallocated
  // scratch (no per-frame allocation).
  const ferryCount   = byTier(tier, 2, 4, 5, 7);
  const fishingCount = byTier(tier, 3, 6, 8, 11);
  const shipCount    = byTier(tier, 2, 2, 3, 4);   // always "a couple" of horizon cargo ships
  const boats = []; // { x, z, heading, speed, scale, bob, rock, kind }
  let movingCount = 0;
  let boatMesh = null;
  let wakeMesh = null;
  let wakeMat = null;
  let pedMat = null;   // promenade crowd (vertex-animated; ticked in the updater)
  let innerPedMat = null;  // inner-city footpath crowd (vertex-animated; ticked in the updater)
  let sailMesh = null; // sailboats / yachts (moved by the shared updater)
  let buoyMat = null;  // bobbing navigation buoys (vertex-animated; ticks uTime)
  let jetMat = null;   // high-altitude airliner + contrail (vertex-animated; ticks uTime)
  let steamMat = null; // food-stall steam wisps (vertex-animated; HIGH/ULTRA; ticks uTime)
  let wheelMat = null; // Chowpatty giant wheel (vertex-animated spin; ticks uTime)
  let carouselMat = null; // Chowpatty carousel (vertex-animated spin/bob; ticks uTime)
  let balloonMat = null;  // balloon-seller bunches (vertex-animated sway; ticks uTime)
  // ROUND 2 behavior holders (all reuse existing meshes -> 0 new draw calls):
  let dogAnim = null;     // shared uTime uniform for the onBeforeCompile dog patch
  let cowAnim = null;     // shared uTime uniform for the onBeforeCompile cow patch
  let followBoat = -1;    // boat index the gull flock trails (set when boats are built)
  let lifeCam = null;     // cached camera (found lazily in the updater)
  const sailboats = [];

  const FISH_TINTS = [0x3a6ea5, 0x2e8b8b, 0xc46a2a, 0xb23a3a, 0x4a7a45];

  {
    // Low-poly ferry silhouette (length along +z): hull + cabin + funnel, each
    // tinted via vertex colours, merged into a single geometry.
    const paint = (geom, hex) => {
      const c = new THREE.Color(hex);
      const n = geom.attributes.position.count;
      const arr = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
      geom.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      return geom;
    };
    const hull = paint(new THREE.BoxGeometry(2.4, 1.0, 6.5).translate(0, 0.35, 0), 0xe8e4d8);
    const cabin = paint(new THREE.BoxGeometry(1.6, 1.1, 2.6).translate(0, 1.45, -0.6), 0xc7d0d8);
    const funnel = paint(new THREE.BoxGeometry(0.5, 1.0, 0.5).translate(0, 2.2, -1.2), 0xc0392b);
    const boatGeom = mergeGeometries([hull, cabin, funnel], false);
    hull.dispose(); cabin.dispose(); funnel.dispose();

    const boatMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      roughness: 0.62,
      metalness: 0.0,
      flatShading: true,
    });

    const zb = half * 0.95;
    const xb = half - 20;

    // Drifting ferries: well offshore, mostly travelling parallel to the coast.
    for (let i = 0; i < ferryCount; i++) {
      const z = (rng() * 2 - 1) * zb;
      const x = Math.max(-xb, coastlineX(z) - (60 + rng() * 340));
      boats.push({
        x, z,
        heading: (rng() < 0.5 ? -1 : 1) * (Math.PI * 0.5) + (rng() - 0.5) * 0.5,
        speed: 2.5 + rng() * 2.5,
        scale: 1.0 + rng() * 0.8,
        bob: rng() * TAU,
        rock: 1.0,
        kind: 0,
        tint: 0xf2f1ee,
      });
    }
    // Small fishing boats: nearer the shore, slower, more varied headings + hues.
    for (let i = 0; i < fishingCount; i++) {
      const z = (rng() * 2 - 1) * zb;
      const x = Math.max(-xb, coastlineX(z) - (25 + rng() * 135));
      boats.push({
        x, z,
        heading: rng() * TAU,
        speed: 1.5 + rng() * 1.8,
        scale: 0.55 + rng() * 0.40,
        bob: rng() * TAU,
        rock: 1.35,
        kind: 1,
        tint: FISH_TINTS[(rng() * FISH_TINTS.length) | 0],
      });
    }
    // A larger passenger ferry working closer in, so its soft wake reads near the
    // promenade (a moving boat -> gets a wake from the shared wake mesh below).
    // This is the boat the wheeling gull flock trails (cohesive sea life).
    {
      const z = (rng() * 2 - 1) * zb * 0.6;
      const x = Math.max(-xb, coastlineX(z) - (40 + rng() * 70));
      followBoat = boats.length;
      boats.push({ x, z, heading: (rng() < 0.5 ? -1 : 1) * (Math.PI * 0.5) + (rng() - 0.5) * 0.3, speed: 3.0 + rng() * 1.4, scale: 2.2 + rng() * 0.5, bob: rng() * TAU, rock: 0.7, kind: 0, tint: 0xeef0f2 });
    }
    // Near-shore working fishing boats in the central bay (in clear view from the
    // spawn looking west) — slow; headings now trend roughly along the coast
    // (a loose flotilla rather than a random criss-cross) so the traffic reads
    // more believable, with the odd boat cutting across.
    const nearFishCount = byTier(tier, 0, 4, 6, 8);
    for (let i = 0; i < nearFishCount; i++) {
      const z = (rng() * 2 - 1) * zb * 0.4;                          // central bay band
      const x = Math.max(-xb, coastlineX(z) - (22 + rng() * 95));
      const along = (rng() < 0.5 ? -1 : 1) * (Math.PI * 0.5) + (rng() - 0.5) * 0.7;  // ~N/S along the coast
      boats.push({
        x, z,
        heading: rng() < 0.8 ? along : rng() * TAU,                  // 80% flotilla, 20% crossing
        speed: 1.2 + rng() * 1.6,
        scale: 0.55 + rng() * 0.45,
        bob: rng() * TAU,
        rock: 1.3,
        kind: 1,
        tint: FISH_TINTS[(rng() * FISH_TINTS.length) | 0],
      });
    }
    movingCount = boats.length;
    // Anchored cargo ships: big, static, hugging the far (western) horizon.
    for (let i = 0; i < shipCount; i++) {
      const z = (rng() * 2 - 1) * zb;
      const x = -xb + rng() * 70;
      boats.push({
        x, z,
        heading: (rng() < 0.5 ? -1 : 1) * Math.PI * 0.5,
        speed: 0,
        scale: 4.5 + rng() * 2.5,
        bob: rng() * TAU,
        rock: 0.35,
        kind: 2,
        tint: 0xd3d6dc,
      });
    }
    // Moored boats / ferries clustered just off the Gateway of India ghat.
    const mooredCount = byTier(tier, 1, 3, 4, 5);
    for (let i = 0; i < mooredCount; i++) {
      const gz = ZONES.gateway.z + (rng() - 0.5) * 36;
      const gx = coastlineX(gz) - (12 + rng() * 26);   // anchored on the water, west of the ghat
      boats.push({
        x: gx, z: gz,
        heading: (rng() < 0.5 ? -1 : 1) * Math.PI * 0.5 + (rng() - 0.5) * 0.6,
        speed: 0,
        scale: 0.7 + rng() * 0.7,
        bob: rng() * TAU,
        rock: 1.1,
        kind: 1,
        tint: FISH_TINTS[(rng() * FISH_TINTS.length) | 0],
      });
    }

    if (boats.length > 0) {
      boatMesh = new THREE.InstancedMesh(boatGeom, boatMat, boats.length);
      boatMesh.name = 'mumbaiBoats';
      boatMesh.frustumCulled = false;
      boatMesh.castShadow = false;
      boatMesh.receiveShadow = false;
      const _bc = new THREE.Color();
      for (let i = 0; i < boats.length; i++) boatMesh.setColorAt(i, _bc.setHex(boats[i].tint));
      if (boatMesh.instanceColor) boatMesh.instanceColor.needsUpdate = true;
      group.add(boatMesh);
    } else {
      boatGeom.dispose();
      boatMat.dispose();
    }

    // ---- 4c. Simple wakes behind moving boats (tier-gated; skipped on LOW) ----
    if (boatMesh && movingCount > 0 && tier !== 'low') {
      // Flat quad lying on the water, spanning x[-0.5,0.5], z[-1,0] (0 at boat).
      const wakeGeom = new THREE.PlaneGeometry(1, 1, 1, 1);
      wakeGeom.rotateX(-Math.PI / 2);
      wakeGeom.translate(0, 0, -0.5);

      wakeMat = new THREE.ShaderMaterial({
        uniforms: {
          uTime:    { value: 0 },
          uOpacity: { value: 0.5 },
        },
        vertexShader: /* glsl */`
          // instanceMatrix is auto-declared by three for InstancedMesh; a raw
          // ShaderMaterial must apply it itself to place each wake.
          varying float vU; // 0..1 across width
          varying float vV; // 0..1 along length (0 at the boat)
          void main() {
            vU = position.x + 0.5;
            vV = -position.z;
            gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          }
        `,
        fragmentShader: /* glsl */`
          varying float vU;
          varying float vV;
          uniform float uTime;
          uniform float uOpacity;
          float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1,311.7)))*43758.5453123); }
          float vnoise(vec2 p){
            vec2 i=floor(p), f=fract(p);
            vec2 u=f*f*(3.0-2.0*f);
            return mix(mix(hash(i),hash(i+vec2(1,0)),u.x),
                       mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),u.x),u.y);
          }
          void main() {
            float cx = abs(vU - 0.5) * 2.0;        // 0 centre -> 1 edge
            float spread = clamp(vV * 0.9, 0.0, 1.0);
            float lines = smoothstep(0.16, 0.0, abs(cx - spread)); // the two foam V lines
            float churn = smoothstep(0.5, 0.0, vV) * smoothstep(0.7, 0.0, cx); // stern wash
            float shimmer = 0.6 + 0.4 * vnoise(vec2(vU * 10.0, vV * 16.0 - uTime * 1.5));
            float foam = max(lines * shimmer, churn * 0.8);
            foam *= smoothstep(1.0, 0.6, vV);      // fade out at the tail
            foam *= smoothstep(0.0, 0.05, vV);     // soft start at the boat
            float a = foam * uOpacity;
            if (a < 0.012) discard;
            gl_FragColor = vec4(vec3(0.96, 0.98, 1.0), a);
          }
        `,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        fog: false,
      });

      wakeMesh = new THREE.InstancedMesh(wakeGeom, wakeMat, movingCount);
      wakeMesh.name = 'mumbaiWakes';
      wakeMesh.frustumCulled = false;
      wakeMesh.renderOrder = 1;
      group.add(wakeMesh);
    }
  }

  // ---- 4c-2. Sailboats / yachts: a few sleek hulls under sail drifting on looped
  // paths over the bay (instanced; moved by the shared updater with preallocated
  // scratch -> zero per-frame alloc). NONE on LOW. ----
  const sailCount = byTier(tier, 0, 3, 5, 7);
  if (sailCount > 0) {
    const sailGeom = makeSailboatGeometry();
    const sailboatMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.0, side: THREE.DoubleSide, flatShading: true });
    const zbS = half * 0.95, xbS = half - 20;
    for (let i = 0; i < sailCount; i++) {
      const z = (rng() * 2 - 1) * zbS;
      const x = Math.max(-xbS, coastlineX(z) - (40 + rng() * 220));
      sailboats.push({
        x, z,
        heading: (rng() < 0.5 ? -1 : 1) * (Math.PI * 0.5) + (rng() - 0.5) * 0.7,
        speed: 1.8 + rng() * 1.6,
        scale: 0.9 + rng() * 0.7,
        bob: rng() * TAU,
      });
    }
    sailMesh = new THREE.InstancedMesh(sailGeom, sailboatMat, sailboats.length);
    sailMesh.name = 'mumbaiSailboats';
    sailMesh.frustumCulled = false;
    sailMesh.castShadow = false;
    sailMesh.receiveShadow = false;
    group.add(sailMesh);
  }

  // ---- 4c-3. Navigation BUOYS: red/green channel markers bobbing + heeling on
  // the bay near the shore (one instanced draw call). All motion lives in the
  // vertex shader (bob + tilt from per-instance phase), so the updater only ticks
  // uTime -> zero per-frame allocation. NONE on LOW. ----
  const buoyCount = byTier(tier, 0, 7, 11, 15);
  if (buoyCount > 0) {
    // local buoy: float body + cone shoulder + topmark (aFlag: 1=tinted body).
    const bparts = [];
    const flagFor = (geo, flag) => {
      const n = geo.attributes.position.count;
      const a = new Float32Array(n); a.fill(flag);
      geo.setAttribute('aFlag', new THREE.BufferAttribute(a, 1));
      return geo;
    };
    bparts.push(flagFor(new THREE.CylinderGeometry(0.45, 0.5, 0.8, 8).translate(0, 0.4, 0), 1));
    bparts.push(flagFor(new THREE.CylinderGeometry(0.18, 0.45, 0.5, 8).translate(0, 1.05, 0), 1));
    bparts.push(flagFor(new THREE.CylinderGeometry(0.06, 0.06, 0.7, 5).translate(0, 1.6, 0), 0));   // mast
    bparts.push(flagFor(new THREE.SphereGeometry(0.22, 6, 5).translate(0, 2.0, 0), 0));             // topmark
    const buoyGeom = mergeGeometries(bparts, false);
    for (const p of bparts) p.dispose();
    buoyGeom.computeVertexNormals();

    const aPos = new Float32Array(buoyCount * 4);   // x, y(base), z, phase
    const aTint = new Float32Array(buoyCount * 3);
    const _bc = new THREE.Color();
    const zbB = half * 0.9;
    for (let i = 0; i < buoyCount; i++) {
      const z = (rng() * 2 - 1) * zbB;
      const x = coastlineX(z) - (16 + rng() * 90);
      aPos[i * 4] = x; aPos[i * 4 + 1] = seaLevel; aPos[i * 4 + 2] = z; aPos[i * 4 + 3] = rng() * TAU;
      _bc.setHex(rng() < 0.5 ? 0xd8362b : 0x1f9d4d);   // port red / starboard green
      aTint[i * 3] = _bc.r; aTint[i * 3 + 1] = _bc.g; aTint[i * 3 + 2] = _bc.b;
    }
    buoyGeom.setAttribute('aPos', new THREE.InstancedBufferAttribute(aPos, 4));
    buoyGeom.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));

    buoyMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uTop: { value: new THREE.Color(0x2a2e25) } },
      vertexShader: /* glsl */`
        attribute float aFlag; attribute vec4 aPos; attribute vec3 aTint;
        uniform float uTime; uniform vec3 uTop; varying vec3 vCol; varying float vSh;
        void main(){
          float t = uTime + aPos.w;
          float bob = sin(t * 1.1) * 0.18;
          float tiltX = sin(t * 0.9) * 0.12, tiltZ = cos(t * 0.8) * 0.12;
          vec3 p = position;
          // heel: rotate about x then z (small angles)
          p = vec3(p.x, p.y * cos(tiltX) - p.z * sin(tiltX), p.y * sin(tiltX) + p.z * cos(tiltX));
          p = vec3(p.x * cos(tiltZ) - p.y * sin(tiltZ), p.x * sin(tiltZ) + p.y * cos(tiltZ), p.z);
          vec3 world = vec3(aPos.x, aPos.y + bob, aPos.z) + p;
          vCol = aFlag > 0.5 ? aTint : uTop;
          vSh = 0.7 + 0.3 * clamp(position.y * 0.5, 0.0, 1.0);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
      fog: false,
    });
    const buoys = new THREE.InstancedMesh(buoyGeom, buoyMat, buoyCount);
    buoys.name = 'mumbaiBuoys'; buoys.frustumCulled = false; buoys.castShadow = false;
    const idmB = new THREE.Matrix4();
    for (let i = 0; i < buoyCount; i++) buoys.setMatrixAt(i, idmB);
    buoys.instanceMatrix.needsUpdate = true;
    group.add(buoys);
  }

  // ---- 4d. Promenade crowds: instanced, vertex-shader-animated pedestrians who
  // stroll along the curved Marine Drive promenade (legs swing about the hip; the
  // figure follows the coastline curve + faces its travel direction). All motion
  // lives in the vertex shader so the updater only ticks uTime — one draw call,
  // counts scale with tier (NONE on LOW to protect the weakest devices). ----
  const pedCount = byTier(tier, 0, 30, 70, 120);
  if (pedCount > 0) {
    const pedGeom = makePersonGeometry();

    const aWalk = new Float32Array(pedCount * 4);
    const aWalk2 = new Float32Array(pedCount * 4);
    const aTint = new Float32Array(pedCount * 3);
    const zMin = -half * 0.72, zMax = half * 0.44;   // stay on the main promenade (clear of Chowpatty)
    const _tc = new THREE.Color();
    for (let i = 0; i < pedCount; i++) {
      const dir = rng() < 0.5 ? -1 : 1;
      const jog = rng() < 0.18 ? 1 : 0;                 // ~18% joggers
      aWalk[i * 4] = zMin + rng() * (zMax - zMin);       // z0
      aWalk[i * 4 + 1] = dir;                            // travel direction
      aWalk[i * 4 + 2] = jog ? (2.6 + rng() * 1.5) : (0.8 + rng() * 0.9);  // joggers move faster
      aWalk[i * 4 + 3] = 3.0 + rng() * 5.0;              // inland lane on the promenade
      aWalk2[i * 4] = rng() * TAU;                       // walk phase
      aWalk2[i * 4 + 1] = 0.9 + rng() * 0.16;            // size
      aWalk2[i * 4 + 2] = jog ? (8.0 + rng() * 2.5) : (4.5 + rng() * 2.5);  // faster cadence when jogging
      aWalk2[i * 4 + 3] = jog;                           // mode flag (0 walk / 1 jog)
      _tc.setHex(PED_SHIRTS[(rng() * PED_SHIRTS.length) | 0]);
      aTint[i * 3] = _tc.r; aTint[i * 3 + 1] = _tc.g; aTint[i * 3 + 2] = _tc.b;
    }
    pedGeom.setAttribute('aWalk', new THREE.InstancedBufferAttribute(aWalk, 4));
    pedGeom.setAttribute('aWalk2', new THREE.InstancedBufferAttribute(aWalk2, 4));
    pedGeom.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));

    pedMat = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uHalf: { value: half },
        uCoastBaseX: { value: MUMBAI.coastBaseX },
        uCoastArc: { value: MUMBAI.coastArc },
        uLandY: { value: MUMBAI.landHeight + 0.02 },
        uZmin: { value: zMin },
        uZmax: { value: zMax },
      },
      vertexShader: /* glsl */`
        attribute vec3 aBaseCol;
        attribute vec2 aPart;     // x: leg sign (-1/0/1), y: shirt flag (0/1)
        attribute vec4 aWalk;     // z0, dir, speed, inlandLane
        attribute vec4 aWalk2;    // phase, size, cadence, _
        attribute vec3 aTint;     // shirt colour
        uniform float uTime, uHalf, uCoastBaseX, uCoastArc, uLandY, uZmin, uZmax;
        varying vec3 vCol; varying float vShade;
        void main() {
          float dir = aWalk.y;
          float span = uZmax - uZmin;
          float z = mod(aWalk.x + dir * aWalk.z * uTime - uZmin, span) + uZmin; // wrap along the coast
          float zz = clamp(z / uHalf, -1.0, 1.0) * 1.5707963;
          float cx = uCoastBaseX - uCoastArc * cos(zz);
          float dcx = uCoastArc * sin(zz) * 1.5707963 / uHalf;   // d(coastlineX)/dz -> tangent
          vec3 fwd = normalize(vec3(dcx * dir, 0.0, dir));
          vec3 right = vec3(fwd.z, 0.0, -fwd.x);
          float walk = uTime * aWalk2.z + aWalk2.x;
          float jog = aWalk2.w;                                 // 0 walk / 1 jog
          vec3 lp = position;
          float legSign = aPart.x;
          if (abs(legSign) > 0.5) {                              // swing the leg about the hip
            float hipY = 0.85, yy = position.y - hipY;
            float ang = sin(walk) * legSign * mix(0.5, 0.95, jog);  // longer stride when jogging
            float c = cos(ang), s = sin(ang);
            lp.y = hipY + yy * c - position.z * s;
            lp.z = position.z * c + yy * s;
          } else if (aPart.y > 0.5 && abs(position.x) > 0.19) {   // swing the arms (sleeves) opposite the legs
            float shoulderY = 1.42, yy = position.y - shoulderY;
            float aang = -sin(walk) * sign(position.x) * mix(0.45, 0.8, jog);
            float c = cos(aang), s = sin(aang);
            lp.y = shoulderY + yy * c - position.z * s;
            lp.z = position.z * c + yy * s;
          }
          float size = aWalk2.y;
          float bob = abs(sin(walk)) * mix(0.04, 0.10, jog);
          float lean = jog * 0.18;                               // joggers lean into the run
          vec3 foot = vec3(cx + aWalk.w, uLandY + bob, z);
          vec3 world = foot + (right * lp.x + vec3(0.0, lp.y, 0.0) + fwd * lp.z) * size + fwd * (lean * lp.y * size);
          vCol = mix(aBaseCol, aTint, aPart.y);
          vShade = 0.70 + 0.16 * clamp(lp.y, 0.0, 1.8);          // cheap vertical light gradient
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        varying vec3 vCol; varying float vShade;
        void main() { gl_FragColor = vec4(vCol * vShade, 1.0); }
      `,
      side: THREE.DoubleSide,
      fog: false,
    });

    const peds = new THREE.InstancedMesh(pedGeom, pedMat, pedCount);
    peds.name = 'mumbaiCrowd';
    peds.frustumCulled = false;
    peds.castShadow = false; peds.receiveShadow = false;
    const idmP = new THREE.Matrix4();
    for (let i = 0; i < pedCount; i++) peds.setMatrixAt(i, idmP);
    peds.instanceMatrix.needsUpdate = true;
    group.add(peds);
  }

  // ---- 4d-bis. INNER-CITY FOOTPATH CROWD: pedestrians walking the footpaths of
  // the inner street grid (layout.INNER) so the playable interior reads as a busy
  // city around the player, not just the distant coastal promenade. Same vertex-
  // animated figure as the promenade crowd, but walking along straight avenue/
  // street axes (ground height reconstructed in the VS from the flat-city formula).
  // One draw call; NONE on LOW; placed nearest-origin first so the spawn-area
  // footpaths are visibly busy the instant the player looks around. ----
  const innerPedCount = byTier(tier, 0, 110, 180, 260);
  if (innerPedCount > 0) {
    const geo = makePersonGeometry();
    const N = innerPedCount;
    const aWalk = new Float32Array(N * 4);   // along0, dir, speed, axis(0 avenue / 1 street)
    const aWalk2 = new Float32Array(N * 4);  // phase, size, cadence, fixedCoord
    const aWalk3 = new Float32Array(N * 4);  // sideOffset, alongMin, alongSpan, jog
    const aTint = new Float32Array(N * 3);
    const _tc = new THREE.Color();
    const roads = [];
    const av = innerAvenueXs(); for (let i = 0; i < av.length; i++) roads.push({ axis: 0, fixed: av[i] });
    const st = innerStreetZs(); for (let i = 0; i < st.length; i++) roads.push({ axis: 1, fixed: st[i] });
    roads.sort((p, q) => Math.abs(p.fixed) - Math.abs(q.fixed));   // nearest-origin first
    for (let i = 0; i < N; i++) {
      const R = roads[i % roads.length];
      const jog = rng() < 0.12 ? 1 : 0;
      const dir = rng() < 0.5 ? -1 : 1;
      const side = (i & 1) ? 1 : -1;
      const off = side * (INNER.roadHalf + 1.2 + rng() * 2.4);   // on the footpath, just outside the kerb
      let aMin, aSpan;
      if (R.axis === 0) { aMin = -280; aSpan = 660; }            // avenue z-range (clear of the curved coast ends)
      else { const mnx = cityStartX(R.fixed) + 16; aMin = mnx; aSpan = Math.max(20, INNER.xMax - mnx); }
      let along;
      if (i < roads.length) along = (R.axis === 0) ? (rng() * 2 - 1) * 150 : (aMin + rng() * Math.min(aSpan, 170));
      else along = aMin + rng() * aSpan;
      aWalk[i * 4] = along; aWalk[i * 4 + 1] = dir;
      aWalk[i * 4 + 2] = jog ? (2.4 + rng() * 1.3) : (0.7 + rng() * 0.8); aWalk[i * 4 + 3] = R.axis;
      aWalk2[i * 4] = rng() * TAU; aWalk2[i * 4 + 1] = 0.9 + rng() * 0.16;
      aWalk2[i * 4 + 2] = jog ? (8.0 + rng() * 2.5) : (4.3 + rng() * 2.4); aWalk2[i * 4 + 3] = R.fixed;
      aWalk3[i * 4] = off; aWalk3[i * 4 + 1] = aMin; aWalk3[i * 4 + 2] = aSpan; aWalk3[i * 4 + 3] = jog;
      _tc.setHex(PED_SHIRTS[(rng() * PED_SHIRTS.length) | 0]);
      aTint[i * 3] = _tc.r; aTint[i * 3 + 1] = _tc.g; aTint[i * 3 + 2] = _tc.b;
    }
    geo.setAttribute('aWalk', new THREE.InstancedBufferAttribute(aWalk, 4));
    geo.setAttribute('aWalk2', new THREE.InstancedBufferAttribute(aWalk2, 4));
    geo.setAttribute('aWalk3', new THREE.InstancedBufferAttribute(aWalk3, 4));
    geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));
    innerPedMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uLandH: { value: MUMBAI.landHeight } },
      vertexShader: /* glsl */`
        attribute vec3 aBaseCol;
        attribute vec2 aPart;     // x: leg sign (-1/0/1), y: shirt flag (0/1)
        attribute vec4 aWalk;     // along0, dir, speed, axis
        attribute vec4 aWalk2;    // phase, size, cadence, fixedCoord
        attribute vec4 aWalk3;    // sideOffset, alongMin, alongSpan, jog
        attribute vec3 aTint;
        uniform float uTime, uLandH;
        varying vec3 vCol; varying float vShade;
        void main() {
          float axis = aWalk.w;
          float dir = aWalk.y;
          float along = mod(aWalk.x + dir * aWalk.z * uTime - aWalk3.y, aWalk3.z) + aWalk3.y;
          float fx = aWalk2.w;
          float side = aWalk3.x;
          vec3 fwd; vec2 footXZ;
          if (axis < 0.5) { fwd = vec3(0.0, 0.0, dir); footXZ = vec2(fx + side, along); }
          else            { fwd = vec3(dir, 0.0, 0.0); footXZ = vec2(along, fx + side); }
          float fy = uLandH + sin(footXZ.x * 0.013) * 0.12 + cos(footXZ.y * 0.011) * 0.12;
          vec3 right = vec3(fwd.z, 0.0, -fwd.x);
          float walk = uTime * aWalk2.z + aWalk2.x;
          float jog = aWalk3.w;
          vec3 lp = position;
          float legSign = aPart.x;
          if (abs(legSign) > 0.5) {
            float hipY = 0.85, yy = position.y - hipY;
            float ang = sin(walk) * legSign * mix(0.5, 0.95, jog);
            float c = cos(ang), s = sin(ang);
            lp.y = hipY + yy * c - position.z * s;
            lp.z = position.z * c + yy * s;
          } else if (aPart.y > 0.5 && abs(position.x) > 0.19) {   // arm swing (sleeves) opposite the legs
            float shoulderY = 1.42, yy = position.y - shoulderY;
            float aang = -sin(walk) * sign(position.x) * mix(0.45, 0.8, jog);
            float c = cos(aang), s = sin(aang);
            lp.y = shoulderY + yy * c - position.z * s;
            lp.z = position.z * c + yy * s;
          }
          float size = aWalk2.y;
          float bob = abs(sin(walk)) * mix(0.04, 0.10, jog);
          float lean = jog * 0.18;
          vec3 world = vec3(footXZ.x, fy + bob, footXZ.y)
            + (right * lp.x + vec3(0.0, lp.y, 0.0) + fwd * lp.z) * size
            + fwd * (lean * lp.y * size);
          vCol = mix(aBaseCol, aTint, aPart.y);
          vShade = 0.70 + 0.16 * clamp(lp.y, 0.0, 1.8);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        varying vec3 vCol; varying float vShade;
        void main() { gl_FragColor = vec4(vCol * vShade, 1.0); }
      `,
      side: THREE.DoubleSide,
      fog: false,
    });
    const mesh = new THREE.InstancedMesh(geo, innerPedMat, N);
    mesh.name = 'mumbaiInnerCrowd';
    mesh.frustumCulled = false;
    mesh.castShadow = false; mesh.receiveShadow = false;
    const idm = new THREE.Matrix4();
    for (let i = 0; i < N; i++) mesh.setMatrixAt(i, idm);
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }

  // ---- 4e. Stationary promenade life: couples/groups STANDING on the prom + people
  // SEATED on the sea wall (legs dangling toward the water). Same figure, posed +
  // idle-swayed in the vertex shader (one draw call; updater ticks uTime). NONE on
  // LOW. ----
  let standMat = null;
  const stationaryN = byTier(tier, 0, 16, 30, 48);
  if (stationaryN > 0) {
    const sgeo = makePersonGeometry();
    const sitN = Math.round(stationaryN * 0.4);
    const seatY = MUMBAI.landHeight + MUMBAI.seawallHeight;   // sea-wall crest (~2.8)
    const landY = MUMBAI.landHeight + 0.02;
    const zMin = -half * 0.72, zMax = half * 0.44;
    const aXform = new Float32Array(stationaryN * 4);  // x, footY, z, yaw
    const aMode = new Float32Array(stationaryN * 4);   // mode(0 stand/1 sit), phase, size, swayAmp
    const aTint = new Float32Array(stationaryN * 3);
    const _sc = new THREE.Color();
    let idx = 0;
    const putTint = (i) => { _sc.setHex(PED_SHIRTS[(rng() * PED_SHIRTS.length) | 0]); aTint[i * 3] = _sc.r; aTint[i * 3 + 1] = _sc.g; aTint[i * 3 + 2] = _sc.b; };
    // seated on the wall, facing the sea (legs dangle toward -X)
    for (let s = 0; s < sitN && idx < stationaryN; s++, idx++) {
      const z = zMin + rng() * (zMax - zMin);
      const size = 0.9 + rng() * 0.16;
      aXform[idx * 4] = coastlineX(z) + 0.2;
      aXform[idx * 4 + 1] = seatY - 0.85 * size;            // hips land on the wall crest
      aXform[idx * 4 + 2] = z;
      aXform[idx * 4 + 3] = -Math.PI * 0.5 + (rng() - 0.5) * 0.4;
      aMode[idx * 4] = 1; aMode[idx * 4 + 1] = rng() * TAU; aMode[idx * 4 + 2] = size; aMode[idx * 4 + 3] = 0.02;
      putTint(idx);
    }
    // standing couples/groups on the promenade
    const clusters = Math.max(1, Math.round((stationaryN - idx) / 2.5));
    for (let c = 0; c < clusters && idx < stationaryN; c++) {
      const cz = zMin + rng() * (zMax - zMin);
      const inland = 3 + rng() * 4;
      const groupYaw = -Math.PI * 0.5 + (rng() - 0.5) * 1.3;   // mostly toward the sea
      const n = Math.min(stationaryN - idx, 2 + (rng() < 0.5 ? 1 : 0));
      for (let k = 0; k < n; k++, idx++) {
        const z = cz + (rng() - 0.5) * 2.4;
        aXform[idx * 4] = coastlineX(z) + inland + (rng() - 0.5) * 1.6;
        aXform[idx * 4 + 1] = landY;
        aXform[idx * 4 + 2] = z;
        aXform[idx * 4 + 3] = groupYaw + (rng() - 0.5) * 0.9;
        aMode[idx * 4] = 0; aMode[idx * 4 + 1] = rng() * TAU; aMode[idx * 4 + 2] = 0.9 + rng() * 0.16; aMode[idx * 4 + 3] = 0.03 + rng() * 0.04;
        putTint(idx);
      }
    }
    const used = idx;
    sgeo.setAttribute('aXform', new THREE.InstancedBufferAttribute(aXform, 4));
    sgeo.setAttribute('aMode', new THREE.InstancedBufferAttribute(aMode, 4));
    sgeo.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));
    standMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        attribute vec3 aBaseCol; attribute vec2 aPart;
        attribute vec4 aXform; attribute vec4 aMode; attribute vec3 aTint;
        uniform float uTime; varying vec3 vCol; varying float vSh;
        void main(){
          vec3 lp = position;
          float legSign = aPart.x;
          if (aMode.x > 0.5 && abs(legSign) > 0.5) {        // SIT: dangle legs forward about the hip
            float hipY = 0.85, yy = position.y - hipY, ang = -1.15;
            float c = cos(ang), s = sin(ang);
            lp.y = hipY + yy * c - position.z * s;
            lp.z = position.z * c + yy * s;
          }
          float yaw = aXform.w;
          vec3 fwd = vec3(sin(yaw), 0.0, cos(yaw));
          vec3 right = vec3(cos(yaw), 0.0, -sin(yaw));
          float size = aMode.z;
          vec3 p = lp * size;
          float upper = smoothstep(0.6, 1.2, position.y);
          float sway = sin(uTime * 1.4 + aMode.y) * aMode.w * upper;   // gentle idle torso/head sway
          vec3 world = vec3(aXform.x, aXform.y, aXform.z) + right * (p.x + sway) + vec3(0.0, p.y, 0.0) + fwd * p.z;
          vCol = mix(aBaseCol, aTint, aPart.y);
          vSh = 0.70 + 0.16 * clamp(p.y, 0.0, 1.8);
          gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
      side: THREE.DoubleSide, fog: false,
    });
    const stand = new THREE.InstancedMesh(sgeo, standMat, used);
    stand.name = 'mumbaiStanding'; stand.frustumCulled = false; stand.castShadow = false;
    const idmS = new THREE.Matrix4(); for (let i = 0; i < used; i++) stand.setMatrixAt(i, idmS);
    stand.instanceMatrix.needsUpdate = true;
    group.add(stand);
  }

  // ---- 4f. Festival kites (patang): colourful billboarded diamonds with little
  // tails, swaying high over the promenade. View-space billboard + sway in the
  // vertex shader (one draw call; updater ticks uTime). NONE on LOW. ----
  let kiteMat = null;
  const kiteCount = byTier(tier, 0, 8, 16, 26);
  if (kiteCount > 0) {
    const verts = [], cols = [], kind = [];
    const pushTri = (ax, ay, bx, by, cx, cy, col, k) => {
      verts.push(ax, ay, 0, bx, by, 0, cx, cy, 0);
      for (let n = 0; n < 3; n++) { cols.push(col.r, col.g, col.b); kind.push(k); }
    };
    const white = new THREE.Color(0xffffff), dark = new THREE.Color(0x33373e);
    pushTri(0, 0.55, 0.4, 0, 0, -0.55, white, 0);      // diamond (right half)
    pushTri(0, 0.55, 0, -0.55, -0.4, 0, white, 0);     // diamond (left half)
    let ty = -0.55;
    for (let s = 0; s < 3; s++) { const ny = ty - 0.34, xo = (s % 2 ? 0.12 : -0.12); pushTri(xo, ty, xo + 0.1, ty, xo * 0.4, ny, dark, 1); ty = ny; }  // tail bows
    const kgeo = new THREE.BufferGeometry();
    kgeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    kgeo.setAttribute('aBaseCol', new THREE.Float32BufferAttribute(cols, 3));
    kgeo.setAttribute('aKind', new THREE.Float32BufferAttribute(kind, 1));

    const KITE_TINTS = [0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b];
    const aPos = new Float32Array(kiteCount * 3);
    const aKite = new Float32Array(kiteCount * 4);   // phase, swayAmp, size, _
    const aTint = new Float32Array(kiteCount * 3);
    const _kc = new THREE.Color();
    for (let i = 0; i < kiteCount; i++) {
      const z = (rng() * 2 - 1) * half * 0.6;
      const x = coastlineX(z) + 10 + rng() * 80;      // high over the promenade / near shore
      aPos[i * 3] = x; aPos[i * 3 + 1] = 40 + rng() * 55; aPos[i * 3 + 2] = z;
      aKite[i * 4] = rng() * TAU; aKite[i * 4 + 1] = 0.15 + rng() * 0.25; aKite[i * 4 + 2] = 2.2 + rng() * 2.2; aKite[i * 4 + 3] = 0;
      _kc.setHex(KITE_TINTS[(rng() * KITE_TINTS.length) | 0]);
      aTint[i * 3] = _kc.r; aTint[i * 3 + 1] = _kc.g; aTint[i * 3 + 2] = _kc.b;
    }
    kgeo.setAttribute('aPos', new THREE.InstancedBufferAttribute(aPos, 3));
    kgeo.setAttribute('aKite', new THREE.InstancedBufferAttribute(aKite, 4));
    kgeo.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));

    kiteMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        attribute vec3 aBaseCol; attribute float aKind;
        attribute vec3 aPos; attribute vec4 aKite; attribute vec3 aTint;
        uniform float uTime; varying vec3 vCol;
        void main(){
          float t = uTime;
          float sway = sin(t * 1.3 + aKite.x) * aKite.y;
          float ca = cos(sway), sa = sin(sway);
          vec2 lp = vec2(position.x * ca - position.y * sa, position.x * sa + position.y * ca) * aKite.z;
          vec4 mv = viewMatrix * vec4(aPos, 1.0);     // view-space billboard (always faces camera)
          mv.xy += lp;
          mv.y += sin(t * 0.9 + aKite.x) * 0.6;       // gentle bob
          vCol = mix(aTint, aBaseCol, aKind);         // body = kite hue, tail = dark
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; void main(){ gl_FragColor = vec4(vCol, 1.0); }`,
      side: THREE.DoubleSide, fog: false,
    });
    const kites = new THREE.InstancedMesh(kgeo, kiteMat, kiteCount);
    kites.name = 'mumbaiKites'; kites.frustumCulled = false; kites.castShadow = false;
    const idmK = new THREE.Matrix4();
    for (let i = 0; i < kiteCount; i++) kites.setMatrixAt(i, idmK);
    kites.instanceMatrix.needsUpdate = true;
    group.add(kites);
  }

  // ---- 4g. Chowpatty BEACH UMBRELLAS + picnic mats: colourful tonal-striped
  // parasols dotted across the dry sand, each with a bright mat beside it. Two
  // static instanced draws (no updater). Tier-gated (NONE on LOW). ----
  const umbrellaCount = byTier(tier, 0, 14, 26, 38);
  if (umbrellaCount > 0) {
    const sample = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const ch = ZONES.chowpatty;
    const UMB_TINTS = [0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b, 0xe23c3c];
    const spots = [];
    let uGuard = 0;
    while (spots.length < umbrellaCount && uGuard < umbrellaCount * 14) {
      uGuard++;
      const ang = rng() * TAU, rr = ch.r * (0.18 + rng() * 0.55);
      const x = ch.x + Math.cos(ang) * rr, z = ch.z + Math.sin(ang) * rr;
      const inl = x - coastlineX(z);
      if (inl < 6 || inl > 44) continue;                          // dry beach band only
      spots.push({ x, y: sample(x, z), z, yaw: rng() * TAU, s: 0.9 + rng() * 0.4, c: UMB_TINTS[(rng() * UMB_TINTS.length) | 0] });
    }
    if (spots.length) {
      const umbMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0.0, side: THREE.DoubleSide });
      const um = new THREE.InstancedMesh(makeBeachUmbrellaGeometry(), umbMat, spots.length);
      um.name = 'mumbaiBeachUmbrellas'; um.frustumCulled = false; um.castShadow = false; um.receiveShadow = false;
      const matMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0.0, side: THREE.DoubleSide });
      const matGeo = new THREE.PlaneGeometry(2.3, 1.7); matGeo.rotateX(-Math.PI / 2);
      const mm = new THREE.InstancedMesh(matGeo, matMat, spots.length);
      mm.name = 'mumbaiBeachMats'; mm.frustumCulled = false; mm.castShadow = false; mm.receiveShadow = false;
      const _mu = new THREE.Matrix4(), _pu = new THREE.Vector3(), _qu = new THREE.Quaternion(), _su = new THREE.Vector3(), _cu = new THREE.Color(), _eu = new THREE.Euler();
      for (let i = 0; i < spots.length; i++) {
        const p = spots[i];
        _eu.set(0, p.yaw, 0); _qu.setFromEuler(_eu);
        _pu.set(p.x, p.y, p.z); _su.set(p.s, p.s, p.s); _mu.compose(_pu, _qu, _su); um.setMatrixAt(i, _mu);
        _cu.setHex(p.c); um.setColorAt(i, _cu);
        _pu.set(p.x + Math.cos(p.yaw + 1.2) * 1.1, p.y + 0.03, p.z + Math.sin(p.yaw + 1.2) * 1.1);
        _su.set(1, 1, 1); _mu.compose(_pu, _qu, _su); mm.setMatrixAt(i, _mu);
        _cu.setHex(UMB_TINTS[(i * 3 + 1) % UMB_TINTS.length]); mm.setColorAt(i, _cu);
      }
      um.instanceMatrix.needsUpdate = true; if (um.instanceColor) um.instanceColor.needsUpdate = true;
      mm.instanceMatrix.needsUpdate = true; if (mm.instanceColor) mm.instanceColor.needsUpdate = true;
      group.add(mm); group.add(um);
    }
  }

  // ---- 4i. STREET DOGS dozing / standing along the Marine Drive promenade AND on
  // the inner-grid footpaths near the player (the ubiquitous Mumbai pavement dog).
  // One static instanced draw of a vertex-coloured low-poly dog; per-instance
  // instanceColor tints the coat. Adds ~0 texture memory. Tier-gated (NONE on LOW).
  // No updater -> zero per-frame allocation. ----
  const dogCount = byTier(tier, 0, 10, 16, 24);
  if (dogCount > 0) {
    const sample = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const DOG_TINTS = [0xffffff, 0x8a6a48, 0x4a4038, 0xe8dccb, 0xb07a45, 0x6f5a40, 0x2e2823];
    const dmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.85, metalness: 0.0 });
    // Idle behaviour patched into the PBR material (keeps lighting; zero per-frame
    // CPU): tail wag + slow head look-around + gentle breathing, all driven by a
    // shared uTime and a per-instance aAnim (phase, liveliness). aPart flags the
    // tail (1) / head group (2) baked into the geometry. Dozing dogs barely move.
    dogAnim = { uTime: { value: 0 } };
    dmat.onBeforeCompile = (shader) => {
      shader.uniforms.uTime = dogAnim.uTime;
      shader.vertexShader = 'uniform float uTime;\nattribute float aPart;\nattribute vec2 aAnim;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
        {
          float ph = aAnim.x, live = aAnim.y, t = uTime + ph;
          if (aPart > 1.5) {                     // head: look around + occasional nod
            vec3 pv = vec3(0.0, 0.6, 0.5); vec3 r = transformed - pv;
            float yaw = (sin(t * 0.6) * 0.22 + sin(t * 0.23) * 0.10) * live;
            float nod = -0.14 * smoothstep(0.65, 1.0, sin(t * 0.5) * 0.5 + 0.5) * live;
            float cyw = cos(yaw), syw = sin(yaw);
            vec3 ry = vec3(cyw * r.x + syw * r.z, r.y, -syw * r.x + cyw * r.z);
            float cn = cos(nod), sn = sin(nod);
            transformed = pv + vec3(ry.x, cn * ry.y - sn * ry.z, sn * ry.y + cn * ry.z);
          } else if (aPart > 0.5) {              // tail: happy wag (slower when dozing)
            vec3 pv = vec3(0.0, 0.66, -0.42); vec3 r = transformed - pv;
            float wag = sin(t * mix(1.4, 4.2, live)) * mix(0.25, 0.6, live);
            float cw = cos(wag), sw = sin(wag);
            transformed = pv + vec3(cw * r.x + sw * r.z, r.y, -sw * r.x + cw * r.z);
          } else if (transformed.y > 0.45) {     // upper body: subtle breathing
            transformed.y += sin(t * 1.6) * 0.012;
          }
        }
      `);
    };
    const dm = new THREE.InstancedMesh(makeDogGeometry(), dmat, dogCount);
    dm.name = 'mumbaiStreetDogs'; dm.frustumCulled = false; dm.castShadow = false; dm.receiveShadow = false;
    const dogAnimArr = new Float32Array(dogCount * 2);
    const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler(), _c = new THREE.Color();
    const zMin = -half * 0.72, zMax = half * 0.44;
    // nearest inner roads (for the ~40% of dogs that lounge on interior footpaths)
    const dogRoads = [];
    { const av = innerAvenueXs(); for (let i = 0; i < av.length; i++) dogRoads.push({ axis: 0, fixed: av[i] });
      const st = innerStreetZs(); for (let i = 0; i < st.length; i++) dogRoads.push({ axis: 1, fixed: st[i] });
      dogRoads.sort((a, b) => Math.abs(a.fixed) - Math.abs(b.fixed)); }
    const dogNear = Math.max(1, Math.min(dogRoads.length, 14));
    let placed = 0, guard = 0;
    while (placed < dogCount && guard < dogCount * 12) {
      guard++;
      let x, z;
      if (rng() < 0.4 && dogRoads.length) {                         // inner-grid footpath dog (near the player)
        const R = dogRoads[(placed + 1) % dogNear];
        const side = rng() < 0.5 ? -1 : 1;
        const off = INNER.roadHalf + 1.6 + rng() * 2.0;
        if (R.axis === 0) { x = R.fixed + side * off; z = (rng() * 2 - 1) * 150; }
        else { const mnx = Math.max(INNER.xMin + 4, cityStartX(R.fixed) + 12); x = mnx + rng() * Math.min(150, INNER.xMax - mnx); z = R.fixed + side * off; }
      } else {                                                      // promenade dog
        z = zMin + rng() * (zMax - zMin);
        x = coastlineX(z) + 2.4 + rng() * 5.6;
      }
      const y = sample(x, z);
      if (y < MUMBAI.landHeight * 0.5) continue;                   // keep off the beach/sea
      const lie = rng() < 0.4;                                     // some curled up asleep
      _e.set(0, rng() * TAU, 0); _q.setFromEuler(_e);
      _p.set(x, y, z);
      const s = 0.85 + rng() * 0.4; _s.set(s, lie ? s * 0.55 : s, s);
      _m.compose(_p, _q, _s); dm.setMatrixAt(placed, _m);
      _c.setHex(DOG_TINTS[(rng() * DOG_TINTS.length) | 0]); dm.setColorAt(placed, _c);
      dogAnimArr[placed * 2] = rng() * TAU;                                          // anim phase
      dogAnimArr[placed * 2 + 1] = lie ? 0.22 + rng() * 0.15 : 0.82 + rng() * 0.2;   // liveliness (dozing vs alert)
      placed++;
    }
    dm.count = placed;
    if (placed > 0) {
      dm.geometry.setAttribute('aAnim', new THREE.InstancedBufferAttribute(dogAnimArr, 2));
      dm.instanceMatrix.needsUpdate = true; if (dm.instanceColor) dm.instanceColor.needsUpdate = true;
      group.add(dm);
    }
  }

  // ---- 4j. CHOWPATTY FISHING: beached Koli boats + drying net racks dotted on the
  // dry sand at the north beach. Two static instanced draws, vertex-coloured (~0
  // texture memory). Tier-gated (NONE on LOW). No updater. ----
  const beachBoatN = byTier(tier, 0, 3, 5, 7);
  const netRackN = byTier(tier, 0, 4, 7, 10);
  if (beachBoatN + netRackN > 0) {
    const sample = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const ch = ZONES.chowpatty;
    const onBeach = (x, z) => { const inl = x - coastlineX(z); return inl >= 7 && inl <= 46; };
    const _m = new THREE.Matrix4(), _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _e = new THREE.Euler(), _c = new THREE.Color();
    // Separate cosmetic-tint stream so per-boat/rack weathering never perturbs the
    // seeded placement (which uses the shared `rng`). Adds ~0 cost (instanceColor).
    const tintRng = mulberry32(0x5EA17A);
    if (beachBoatN > 0) {
      const bmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.8, metalness: 0.0 });
      const bm = new THREE.InstancedMesh(makeBeachedBoatGeometry(0xd23b2e), bmat, beachBoatN);
      bm.name = 'mumbaiBeachedBoats'; bm.frustumCulled = false; bm.castShadow = false; bm.receiveShadow = false;
      let placed = 0, guard = 0;
      while (placed < beachBoatN && guard < beachBoatN * 18) {
        guard++;
        const ang = rng() * TAU, rr = ch.r * (0.2 + rng() * 0.5);
        const x = ch.x + Math.cos(ang) * rr, z = ch.z + Math.sin(ang) * rr;
        if (!onBeach(x, z)) continue;
        _e.set((rng() - 0.5) * 0.18, rng() * TAU, (rng() - 0.5) * 0.22); _q.setFromEuler(_e);
        _p.set(x, sample(x, z), z); const s = 0.9 + rng() * 0.5; _s.set(s, s, s);
        _m.compose(_p, _q, _s); bm.setMatrixAt(placed, _m);
        const v = 0.86 + tintRng() * 0.2, w = (tintRng() - 0.5) * 0.08;   // per-boat sun-bleached / weathered timber tone
        _c.setRGB(Math.min(1, v * (1 + w)), Math.min(1, v), Math.min(1, v * (1 - w))); bm.setColorAt(placed, _c);
        placed++;
      }
      bm.count = placed; if (placed > 0) { bm.instanceMatrix.needsUpdate = true; if (bm.instanceColor) bm.instanceColor.needsUpdate = true; group.add(bm); }
    }
    if (netRackN > 0) {
      const nmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.9, metalness: 0.0, side: THREE.DoubleSide });
      const nm = new THREE.InstancedMesh(makeNetRackGeometry(), nmat, netRackN);
      nm.name = 'mumbaiNetRacks'; nm.frustumCulled = false; nm.castShadow = false; nm.receiveShadow = false;
      let placed = 0, guard = 0;
      while (placed < netRackN && guard < netRackN * 18) {
        guard++;
        const ang = rng() * TAU, rr = ch.r * (0.22 + rng() * 0.52);
        const x = ch.x + Math.cos(ang) * rr, z = ch.z + Math.sin(ang) * rr;
        if (!onBeach(x, z)) continue;
        _e.set(0, rng() * TAU, 0); _q.setFromEuler(_e);
        _p.set(x, sample(x, z), z); const s = 0.9 + rng() * 0.4; _s.set(s, s, s);
        _m.compose(_p, _q, _s); nm.setMatrixAt(placed, _m);
        const v = 0.88 + tintRng() * 0.16;                                // per-rack weathered timber / net tone
        _c.setRGB(v, v * 0.99, v * 0.96); nm.setColorAt(placed, _c);
        placed++;
      }
      nm.count = placed; if (placed > 0) { nm.instanceMatrix.needsUpdate = true; if (nm.instanceColor) nm.instanceColor.needsUpdate = true; group.add(nm); }
    }
  }

  // ---- 4l. CHOWPATTY GIANT WHEEL (ROUND 3): the fairground ferris wheel that
  // crowns the Chowpatty beach skyline. ONE vertex-shader-animated draw — the wheel
  // (rims + spokes + gondolas) spins about a static axle entirely in the vertex
  // shader, and the gondolas stay UPRIGHT as they orbit, so the updater only ticks
  // uTime (zero per-frame alloc). All vertex-coloured -> adds ~0 texture memory.
  // NONE on LOW. ----
  if (byTier(tier, 0, 1, 1, 1) > 0) {
    const sampleW = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const wz = ZONES.chowpatty.z - 24;
    const wx = coastlineX(wz) + 40;                          // up on the dry beach
    const wy = sampleW(wx, wz);
    wheelMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uSpin: { value: 0.2 }, uHubY: { value: GW_HUBY }, uR: { value: GW_R } },
      vertexShader: /* glsl */`
        attribute vec3 aCol; attribute float aRole; attribute float aGond;
        uniform float uTime, uSpin, uHubY, uR;
        varying vec3 vCol; varying float vSh;
        void main(){
          vec3 p = position;
          if (aRole > 1.5) {                       // gondola: orbit the rim node, stay upright
            float a = aGond + uTime * uSpin;
            vec2 at = vec2(cos(a), sin(a)) * uR;
            p.x = at.x + position.x;
            p.y = uHubY + at.y + position.y;
          } else if (aRole > 0.5) {                // wheel: rotate about the hub
            float a = uTime * uSpin;
            float ca = cos(a), sa = sin(a);
            float qx = position.x, qy = position.y - uHubY;
            p.x = ca * qx - sa * qy;
            p.y = uHubY + sa * qx + ca * qy;
          }
          vCol = aCol;
          vSh = 0.74 + 0.26 * clamp(p.y / (uHubY + uR), 0.0, 1.0);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
      side: THREE.DoubleSide, fog: false,
    });
    const wheel = new THREE.Mesh(makeGiantWheelGeometry(), wheelMat);
    wheel.name = 'mumbaiGiantWheel';
    wheel.position.set(wx, wy, wz);
    wheel.rotation.y = Math.PI * 0.5;                        // present the disc broadside to the promenade
    wheel.frustumCulled = false; wheel.castShadow = false; wheel.receiveShadow = false;
    group.add(wheel);
  }

  // ---- 4m. CHOWPATTY FAIRGROUND (ROUND 4): a CAROUSEL beside the giant wheel,
  // striped game-stall BOOTHS dotted across the fair, and BALLOON-seller bunches.
  // All geometry + baked vertex colour (adds ~0 texture memory); the carousel +
  // balloons animate entirely in their vertex shaders (updater only ticks uTime).
  // NONE on LOW. ----
  {
    const sampleF = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const ch = ZONES.chowpatty;

    // -- carousel (one vertex-animated mesh) --
    if (byTier(tier, 0, 1, 1, 1) > 0) {
      const cz = ch.z + 8, cx = coastlineX(cz) + 34, cy = sampleF(cx, cz);
      carouselMat = new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 }, uSpin: { value: 0.5 } },
        vertexShader: /* glsl */`
          attribute vec3 aCol; attribute float aRole; attribute float aPhase;
          uniform float uTime, uSpin; varying vec3 vCol; varying float vSh;
          void main(){
            vec3 p = position;
            if (aRole > 0.5) {                              // spin about the vertical axis
              float ang = uTime * uSpin, ca = cos(ang), sa = sin(ang);
              float qx = p.x, qz = p.z;
              p.x = ca * qx - sa * qz; p.z = sa * qx + ca * qz;
              if (aRole > 1.5) p.y += sin(uTime * 2.2 + aPhase) * 0.18;   // horses bob
            }
            vCol = aCol; vSh = 0.72 + 0.28 * clamp(p.y / 6.0, 0.0, 1.0);
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }
        `,
        fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
        side: THREE.DoubleSide, fog: false,
      });
      const carousel = new THREE.Mesh(makeCarouselGeometry(), carouselMat);
      carousel.name = 'mumbaiCarousel';
      carousel.position.set(cx, cy, cz);
      carousel.frustumCulled = false; carousel.castShadow = false; carousel.receiveShadow = false;
      group.add(carousel);
    }

    // -- striped game-stall booths scattered on the dry beach (static instanced) --
    const stallN = byTier(tier, 0, 5, 9, 14);
    if (stallN > 0) {
      const spots = [];
      let sGuard = 0;
      while (spots.length < stallN && sGuard < stallN * 16) {
        sGuard++;
        const ang = rng() * TAU, rr = ch.r * (0.2 + rng() * 0.55);
        const x = ch.x + Math.cos(ang) * rr, z = ch.z + Math.sin(ang) * rr;
        const inl = x - coastlineX(z);
        if (inl < 10 || inl > 48) continue;                     // dry beach band only
        spots.push({ x, y: sampleF(x, z), z, yaw: rng() * TAU, s: 0.92 + rng() * 0.26 });
      }
      if (spots.length) {
        const stallMat = new THREE.MeshStandardMaterial({ vertexColors: true, color: 0xffffff, roughness: 0.82, metalness: 0.0, side: THREE.DoubleSide });
        const sm = new THREE.InstancedMesh(makeFairStallGeometry(), stallMat, spots.length);
        sm.name = 'mumbaiFairStalls'; sm.frustumCulled = false; sm.castShadow = false; sm.receiveShadow = false;
        sm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
        const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), s3 = new THREE.Vector3();
        for (let i = 0; i < spots.length; i++) {
          const p = spots[i]; e3.set(0, p.yaw, 0); q4.setFromEuler(e3); p3.set(p.x, p.y, p.z); s3.set(p.s, p.s, p.s);
          m4.compose(p3, q4, s3); sm.setMatrixAt(i, m4);
        }
        sm.instanceMatrix.needsUpdate = true; group.add(sm);
      }
    }

    // -- balloon-seller bunches (vertex-animated sway) at the fair + promenade --
    const balloonN = byTier(tier, 0, 4, 7, 11);
    if (balloonN > 0) {
      const spots = [];
      const beachN = Math.round(balloonN * 0.55);
      let bGuard = 0;
      while (spots.length < beachN && bGuard < beachN * 16) {
        bGuard++;
        const ang = rng() * TAU, rr = ch.r * (0.18 + rng() * 0.5);
        const x = ch.x + Math.cos(ang) * rr, z = ch.z + Math.sin(ang) * rr;
        const inl = x - coastlineX(z);
        if (inl < 8 || inl > 46) continue;
        spots.push({ x, y: sampleF(x, z), z });
      }
      for (let i = spots.length; i < balloonN; i++) {            // remainder along the promenade
        const z = (rng() * 2 - 1) * half * 0.6;
        const x = coastlineX(z) + 2.0 + rng() * 4.0, y = sampleF(x, z);
        if (y < MUMBAI.landHeight * 0.5) continue;
        spots.push({ x, y, z });
      }
      if (spots.length) {
        const bgeo = makeBalloonBunchGeometry(rng);
        const aPhase = new Float32Array(spots.length);
        for (let i = 0; i < spots.length; i++) aPhase[i] = rng() * TAU;
        bgeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
        balloonMat = new THREE.ShaderMaterial({
          uniforms: { uTime: { value: 0 } },
          vertexShader: /* glsl */`
            attribute vec3 aCol; attribute float aSway; attribute float aPhase;
            uniform float uTime; varying vec3 vCol; varying float vSh;
            void main(){
              vec3 p = position;
              p.x += sin(uTime * 1.2 + aPhase + p.y * 0.8) * 0.12 * aSway;
              p.z += cos(uTime * 1.0 + aPhase * 1.3 + p.y * 0.7) * 0.12 * aSway;
              vCol = aCol; vSh = 0.80 + 0.20 * clamp(aSway, 0.0, 1.0);
              gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(p, 1.0);
            }
          `,
          fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
          side: THREE.DoubleSide, fog: false,
        });
        const bm = new THREE.InstancedMesh(bgeo, balloonMat, spots.length);
        bm.name = 'mumbaiBalloons'; bm.frustumCulled = false; bm.castShadow = false; bm.receiveShadow = false;
        const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), s3 = new THREE.Vector3(1, 1, 1);
        for (let i = 0; i < spots.length; i++) { const p = spots[i]; p3.set(p.x, p.y, p.z); m4.compose(p3, q4, s3); bm.setMatrixAt(i, m4); }
        bm.instanceMatrix.needsUpdate = true; group.add(bm);
      }
    }
  }

  // ---- 4h. High-altitude AIRLINER + CONTRAIL crossing the sky (HIGH/ULTRA only).
  // A tiny dark delta leads a long tapering vapour trail; the whole thing slides
  // along +z each frame entirely in the vertex shader (updater only ticks uTime ->
  // zero per-frame allocation). One transparent, fogless draw. ----
  if (tier === 'high' || tier === 'ultra') {
    const verts = [], cols = [], trail = [];
    const push = (x, y, z, c, tr) => { verts.push(x, y, z); cols.push(c.r, c.g, c.b); trail.push(tr); };
    const dark = new THREE.Color(0x2b3038), white = new THREE.Color(0xeef2f6);
    push(0, 0, 4, dark, -1); push(-2.2, 0, -2, dark, -1); push(2.2, 0, -2, dark, -1);   // jet body delta (head +z)
    const L = 520, segs = 10, w0 = 0.6, w1 = 4.5;                                        // contrail ribbon to -z
    for (let i = 0; i < segs; i++) {
      const t0 = i / segs, t1 = (i + 1) / segs;
      const z0 = -t0 * L, z1 = -t1 * L;
      const wA = w0 + (w1 - w0) * t0, wB = w0 + (w1 - w0) * t1;
      push(-wA, 0, z0, white, t0); push(wA, 0, z0, white, t0); push(wB, 0, z1, white, t1);
      push(wB, 0, z1, white, t1); push(-wA, 0, z0, white, t0); push(-wB, 0, z1, white, t1);
    }
    const jgeo = new THREE.BufferGeometry();
    jgeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    jgeo.setAttribute('aCol', new THREE.Float32BufferAttribute(cols, 3));
    jgeo.setAttribute('aTrail', new THREE.Float32BufferAttribute(trail, 1));
    jetMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 }, uSpeed: { value: 26.0 }, uRange: { value: 1700.0 }, uAlt: { value: 235.0 }, uX: { value: -130.0 } },
      vertexShader: /* glsl */`
        attribute vec3 aCol; attribute float aTrail;
        uniform float uTime, uSpeed, uRange, uAlt, uX;
        varying vec3 vC; varying float vT;
        void main(){
          vC = aCol; vT = aTrail;
          float headZ = mod(uTime * uSpeed, uRange) - uRange * 0.5;
          vec3 wp = position + vec3(uX, uAlt, headZ);
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        varying vec3 vC; varying float vT;
        void main(){
          if (vT < -0.5) { gl_FragColor = vec4(vC, 1.0); return; }   // solid jet body
          float a = (1.0 - vT) * 0.5 * smoothstep(0.0, 0.05, vT);    // fade head->tail, soft start
          if (a < 0.01) discard;
          gl_FragColor = vec4(vC, a);
        }
      `,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false,
    });
    const jet = new THREE.Mesh(jgeo, jetMat);
    jet.name = 'mumbaiAirliner'; jet.frustumCulled = false;
    group.add(jet);
  }

  // ---- 4k. FOOD-STALL STEAM (HIGH/ULTRA only): soft white wisps rising + swaying
  // off the promenade vendor carts + the Chowpatty bhelpuri stalls. A single
  // transparent additive draw: per-quad billboards rise/recycle and fade entirely
  // in the vertex shader (procedural alpha — NO texture), so the updater only ticks
  // uTime (zero per-frame alloc). Gated off on MEDIUM/LOW -> they pay nothing. ----
  if (tier === 'high' || tier === 'ultra') {
    const sample = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : (() => MUMBAI.landHeight);
    const anchors = [];
    const promN = tier === 'ultra' ? 11 : 7;
    for (let k = 0; k < promN; k++) {
      const z = -half * 0.62 + rng() * half * 1.05;
      const x = coastlineX(z) + MUMBAI.promenadeWidth * (0.5 + rng() * 0.35);
      anchors.push([x, sample(x, z) + 1.15, z]);
    }
    const bhelN = tier === 'ultra' ? 4 : 2;
    for (let k = 0; k < bhelN; k++) {
      const ang = rng() * TAU, rr = ZONES.chowpatty.r * (0.2 + rng() * 0.45);
      const x = ZONES.chowpatty.x + Math.cos(ang) * rr, z = ZONES.chowpatty.z + Math.sin(ang) * rr;
      anchors.push([x, sample(x, z) + 1.0, z]);
    }
    const M = 4;                                          // puffs per stall
    const verts = [], aAnchor = [], aPhase = [];
    const quad = [[-1, 0], [1, 0], [1, 1], [-1, 0], [1, 1], [-1, 1]];
    for (let a = 0; a < anchors.length; a++) for (let m = 0; m < M; m++) {
      const ph = rng() * TAU + m * 1.55;
      for (const c of quad) { verts.push(c[0], c[1], 0); aAnchor.push(anchors[a][0], anchors[a][1], anchors[a][2]); aPhase.push(ph); }
    }
    const sgeo = new THREE.BufferGeometry();
    sgeo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3));
    sgeo.setAttribute('aAnchor', new THREE.Float32BufferAttribute(aAnchor, 3));
    sgeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(aPhase, 1));
    steamMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        attribute vec3 aAnchor; attribute float aPhase;
        uniform float uTime; varying vec2 vUv; varying float vFade;
        void main(){
          float u = position.x, v = position.y;
          float cyc = 3.2;
          float t = fract((uTime * 0.42 + aPhase) / cyc);     // 0..1 rise cycle
          float rise = t * 3.4;
          float grow = 0.45 + t * 1.25;
          float sway = sin(uTime * 1.25 + aPhase) * 0.35 * t;
          vec3 base = aAnchor + vec3(sway, rise, 0.0);
          vec4 mv = viewMatrix * vec4(base, 1.0);             // view-space billboard
          mv.xy += vec2(u * grow, v * grow * 1.5);
          vUv = vec2(u, v); vFade = 1.0 - t;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */`
        varying vec2 vUv; varying float vFade;
        void main(){
          float r = length(vec2(vUv.x, vUv.y * 0.85 - 0.42));
          float a = smoothstep(1.0, 0.0, r) * vFade * 0.16;
          if (a < 0.012) discard;
          gl_FragColor = vec4(vec3(0.95, 0.96, 0.98), a);
        }
      `,
      transparent: true, depthWrite: false, side: THREE.DoubleSide, fog: false, blending: THREE.AdditiveBlending,
    });
    const steam = new THREE.Mesh(sgeo, steamMat);
    steam.name = 'mumbaiStallSteam'; steam.frustumCulled = false; steam.renderOrder = 2; steam.castShadow = false;
    group.add(steam);
  }

  // ============================================================
  // ROUND 5. LIVING INNER CITY — street-level life around the player
  // ============================================================
  // Additive on top of the foundational footpath crowd (4d-bis): street VENDORS at
  // handcarts, chatting GROUPS, idlers, KIDS + people SITTING on benches; iconic
  // street ANIMALS (cows, ground pigeons that peck & periodically scatter, perched
  // crows); and FESTIVAL flavour (pennant buntings + festoon string lights). All
  // instanced + tier-gated (NONE on LOW), vertex-coloured (~0 texture memory), with
  // animation in shared vertex shaders so the updater only ticks uTime (zero
  // per-frame allocation). Routed along the layout.INNER grid footpaths.
  let innerStandMat = null;     // inner stationary people (stand / sit / chat sway)
  let groundPigeonMat = null;   // pecking + scattering ground pigeons
  let buntingMat = null;        // fluttering festival pennants
  let stringLightMat = null;    // twinkling festoon lights
  {
    const sampleG = (ctx && typeof ctx.terrainSampler === 'function') ? ctx.terrainSampler : ((x, z) => MUMBAI.landHeight);
    const onLand = (x, z) => sampleG(x, z) >= MUMBAI.landHeight * 0.5;
    // Inner roads sorted nearest-origin first so life concentrates where the player spawns.
    const lifeRoads = [];
    { const av = innerAvenueXs(); for (let i = 0; i < av.length; i++) lifeRoads.push({ axis: 0, fixed: av[i] });
      const st = innerStreetZs(); for (let i = 0; i < st.length; i++) lifeRoads.push({ axis: 1, fixed: st[i] });
      lifeRoads.sort((a, b) => Math.abs(a.fixed) - Math.abs(b.fixed)); }
    const nNear = Math.max(1, Math.min(lifeRoads.length, 16));
    // along-axis sampling range for a road (kept near origin + inside the grid).
    const alongRange = (R) => {
      if (R.axis === 0) return [-150, 150];                         // avenue: z near origin
      const mnx = Math.max(INNER.xMin + 4, cityStartX(R.fixed) + 12);
      return [mnx, Math.min(INNER.xMax - 6, mnx + 150)];            // street: x east of the road
    };
    const spotOf = (R, side, off, along) => (R.axis === 0)
      ? { x: R.fixed + side * off, z: along }
      : { x: along, z: R.fixed + side * off };
    const toRoadDir = (R, side) => (R.axis === 0) ? [-side, 0] : [0, -side];   // footpath -> carriageway
    const SHIRT = PED_SHIRTS;
    const _c3 = new THREE.Color();

    // ---- street furniture placements (built first so people can be attached) ----
    const cartN  = byTier(tier, 0, 12, 18, 26);
    const benchN = byTier(tier, 0, 14, 22, 32);
    const carts = [];    // { x, y, z, yaw, trd:[dx,dz] }
    const benches = [];  // { x, y, z, yaw }

    { let guard = 0;     // vendor carts on the kerb edge of inner footpaths (+ a few on the promenade)
      while (carts.length < cartN && guard < cartN * 24) {
        guard++;
        let x, z, yaw, trd;
        if (rng() < 0.28) {
          z = (-half * 0.6) + rng() * (half * 0.9);
          x = coastlineX(z) + 3.0 + rng() * 3.0;                    // on the promenade
          trd = [-1, 0]; yaw = Math.atan2(trd[0], trd[1]);          // face the sea-wall walkers
        } else {
          const R = lifeRoads[(carts.length + 1) % nNear];
          const side = rng() < 0.5 ? -1 : 1;
          const off = INNER.roadHalf + 1.7 + rng() * 1.0;
          const rng2 = alongRange(R);
          const p = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0])); x = p.x; z = p.z;
          trd = toRoadDir(R, side); yaw = Math.atan2(trd[0], trd[1]);
        }
        if (!onLand(x, z)) continue;
        carts.push({ x, y: sampleG(x, z), z, yaw, trd });
      }
    }
    { let guard = 0;     // benches: half facing the sea on the promenade, half on inner footpaths
      while (benches.length < benchN && guard < benchN * 24) {
        guard++;
        let x, z, yaw;
        if (rng() < 0.5) {
          z = (-half * 0.66) + rng() * (half * 1.0);
          x = coastlineX(z) + 3.6 + rng() * 1.2;
          yaw = -Math.PI / 2;                                       // seat opens toward the sea (-x)
        } else {
          const R = lifeRoads[(benches.length + 2) % nNear];
          const side = rng() < 0.5 ? -1 : 1;
          const off = INNER.roadHalf + 2.0 + rng() * 1.2;
          const rng2 = alongRange(R);
          const p = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0])); x = p.x; z = p.z;
          const trd = toRoadDir(R, side); yaw = Math.atan2(trd[0], trd[1]);
        }
        if (!onLand(x, z)) continue;
        benches.push({ x, y: sampleG(x, z), z, yaw });
      }
    }

    // ---- stationary people: vendors + customers + chat groups + idlers + sitters ----
    // `gesture`: 0 none, 1 photographer (both arms up to a phone), 2 hawker (one
    // arm raised, calling). Animated in the innerStandMat vertex shader -> 0 draw calls.
    const people = [];   // { x, y, z, yaw, mode(0 stand/1 sit), size, sway, gesture }
    const pushP = (x, y, z, yaw, mode, size, sway, gesture) => people.push({ x, y, z, yaw, mode, size, sway, gesture: gesture || 0 });
    const adultSize = () => 0.92 + rng() * 0.14;
    const kidSize = () => 0.6 + rng() * 0.1;

    for (let ci = 0; ci < carts.length; ci++) {                     // one vendor behind each cart, 0-2 customers in front
      const c = carts[ci];
      const dx = c.trd[0], dz = c.trd[1];
      const calling = rng() < 0.4 ? 2 : 0;                          // ~40% of vendors are hawkers calling out
      pushP(c.x - dx * 0.9, c.y, c.z - dz * 0.9, c.yaw, 0, adultSize(), 0.025, calling); // vendor faces the cart
      // VIGNETTE: a couple of carts get a proper QUEUE waiting at the counter.
      if (ci % 5 === 2) {
        const lx = -dz, lz = dx;                                    // lateral (along the counter)
        const qn = 3 + (rng() * 3 | 0);
        for (let k = 0; k < qn; k++) {
          const qx = c.x + dx * (1.1 + k * 0.85) + lx * 0.35, qz = c.z + dz * (1.1 + k * 0.85) + lz * 0.35;
          if (!onLand(qx, qz)) continue;
          pushP(qx, sampleG(qx, qz), qz, Math.atan2(-dx, -dz), 0, (rng() < 0.16 ? kidSize() : adultSize()), 0.02 + rng() * 0.03); // patiently facing the counter
        }
        continue;                                                  // queue replaces the random customers at this cart
      }
      const custN = (rng() < 0.7) ? (1 + (rng() < 0.4 ? 1 : 0)) : 0;
      for (let k = 0; k < custN; k++) {
        const j = (k - 0.5) * 1.0;
        const px = c.x + dx * 1.0 - dz * j, pz = c.z + dz * 1.0 + dx * j;
        if (!onLand(px, pz)) continue;
        pushP(px, sampleG(px, pz), pz, Math.atan2(-dx, -dz), 0, (rng() < 0.18 ? kidSize() : adultSize()), 0.03 + rng() * 0.03); // face the cart
      }
    }

    // VIGNETTE: tourists photographing the skyline/sea from the promenade edge —
    // a small cluster standing at the sea wall, phones up toward the bay (-x).
    { const shots = byTier(tier, 0, 4, 6, 9);
      for (let k = 0; k < shots; k++) {
        const z = (-half * 0.55) + rng() * (half * 0.95);
        const x = coastlineX(z) + 2.4 + rng() * 1.6;
        if (!onLand(x, z)) continue;
        pushP(x, sampleG(x, z), z, -Math.PI / 2 + (rng() - 0.5) * 0.5, 0, adultSize(), 0.012, 1); // face the sea, camera up
      }
    }
    const groupN = byTier(tier, 0, 10, 16, 24);                     // chatting groups (2-4 in a ring facing inward)
    { let guard = 0, made = 0;
      while (made < groupN && guard < groupN * 20) {
        guard++;
        const R = lifeRoads[(made + 3) % nNear];
        const side = rng() < 0.5 ? -1 : 1;
        const off = INNER.roadHalf + 2.6 + rng() * 2.2;
        const rng2 = alongRange(R);
        const ctr = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0]));
        if (!onLand(ctr.x, ctr.z)) continue;
        made++;
        const kidGroup = rng() < 0.22;
        const n = 2 + (rng() * 3 | 0);
        for (let k = 0; k < n; k++) {
          const a = (k / n) * TAU + rng() * 0.3, rr = 0.55 + rng() * 0.3;
          const px = ctr.x + Math.cos(a) * rr, pz = ctr.z + Math.sin(a) * rr;
          pushP(px, sampleG(px, pz), pz, Math.atan2(ctr.x - px, ctr.z - pz), 0, (kidGroup ? kidSize() : adultSize()), 0.03 + rng() * 0.05); // face the ring centre
        }
      }
    }
    const idlerN = byTier(tier, 0, 10, 16, 24);                     // solo idlers loitering on footpaths
    { let guard = 0, made = 0;
      while (made < idlerN && guard < idlerN * 16) {
        guard++;
        const R = lifeRoads[(made * 2 + 1) % nNear];
        const side = rng() < 0.5 ? -1 : 1;
        const off = INNER.roadHalf + 1.6 + rng() * 2.4;
        const rng2 = alongRange(R);
        const p = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0]));
        if (!onLand(p.x, p.z)) continue;
        made++;
        pushP(p.x, sampleG(p.x, p.z), p.z, rng() * TAU, 0, adultSize(), 0.02 + rng() * 0.04);
      }
    }
    for (const b of benches) {                                      // people sitting on the benches
      const seats = 1 + (rng() < 0.55 ? 1 : 0);
      const rx = Math.cos(b.yaw), rz = -Math.sin(b.yaw);            // bench long axis (right vector)
      for (let s = 0; s < seats; s++) {
        const j = (s - (seats - 1) / 2) * 0.5;
        const size = (rng() < 0.18) ? kidSize() : adultSize();
        pushP(b.x + rx * j, b.y + 0.55 - 0.85 * size, b.z + rz * j, b.yaw, 1, size, 0.02 + rng() * 0.02);
      }
    }

    // ---- build the street-furniture instanced meshes (lit; static; instanceColor variety) ----
    if (carts.length) {
      const cmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.82, metalness: 0.0, side: THREE.DoubleSide });
      const cm = new THREE.InstancedMesh(makeVendorCartGeometry(), cmat, carts.length);
      cm.name = 'mumbaiVendorCarts'; cm.frustumCulled = false; cm.castShadow = false; cm.receiveShadow = false;
      cm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), s3 = new THREE.Vector3(), cc = new THREE.Color();
      for (let i = 0; i < carts.length; i++) {
        const c = carts[i]; e3.set(0, c.yaw, 0); q4.setFromEuler(e3); p3.set(c.x, c.y, c.z); s3.set(1, 1, 1);
        m4.compose(p3, q4, s3); cm.setMatrixAt(i, m4);
        const v = 0.92 + rng() * 0.12; cc.setRGB(v, v * 0.99, v * 0.96); cm.setColorAt(i, cc);
      }
      cm.instanceMatrix.needsUpdate = true; if (cm.instanceColor) cm.instanceColor.needsUpdate = true; group.add(cm);
    }
    if (benches.length) {
      const bmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.8, metalness: 0.0 });
      const bm = new THREE.InstancedMesh(makeBenchGeometry(), bmat, benches.length);
      bm.name = 'mumbaiBenches'; bm.frustumCulled = false; bm.castShadow = false; bm.receiveShadow = true;
      bm.instanceMatrix.setUsage(THREE.StaticDrawUsage);
      const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), s3 = new THREE.Vector3(1, 1, 1), cc = new THREE.Color();
      for (let i = 0; i < benches.length; i++) {
        const b = benches[i]; e3.set(0, b.yaw, 0); q4.setFromEuler(e3); p3.set(b.x, b.y, b.z);
        m4.compose(p3, q4, s3); bm.setMatrixAt(i, m4);
        const v = 0.9 + rng() * 0.16; cc.setRGB(v, v * 0.95, v * 0.88); bm.setColorAt(i, cc);
      }
      bm.instanceMatrix.needsUpdate = true; if (bm.instanceColor) bm.instanceColor.needsUpdate = true; group.add(bm);
    }

    // ---- inner stationary CROWD (one vertex-animated draw): stand / sit + idle &
    // chat sway. Reuses the shared person figure; foot anchor baked from the ground. ----
    if (people.length) {
      const geo = makePersonGeometry();
      const M = people.length;
      const aXform = new Float32Array(M * 4), aMode = new Float32Array(M * 4), aTint = new Float32Array(M * 3);
      const aGesture = new Float32Array(M);
      for (let i = 0; i < M; i++) {
        const p = people[i];
        aXform[i * 4] = p.x; aXform[i * 4 + 1] = p.y; aXform[i * 4 + 2] = p.z; aXform[i * 4 + 3] = p.yaw;
        aMode[i * 4] = p.mode; aMode[i * 4 + 1] = rng() * TAU; aMode[i * 4 + 2] = p.size; aMode[i * 4 + 3] = p.sway;
        aGesture[i] = p.gesture;
        _c3.setHex(SHIRT[(rng() * SHIRT.length) | 0]); aTint[i * 3] = _c3.r; aTint[i * 3 + 1] = _c3.g; aTint[i * 3 + 2] = _c3.b;
      }
      geo.setAttribute('aXform', new THREE.InstancedBufferAttribute(aXform, 4));
      geo.setAttribute('aMode', new THREE.InstancedBufferAttribute(aMode, 4));
      geo.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));
      geo.setAttribute('aGesture', new THREE.InstancedBufferAttribute(aGesture, 1));
      innerStandMat = new THREE.ShaderMaterial({
        uniforms: { uTime: { value: 0 } },
        vertexShader: /* glsl */`
          attribute vec3 aBaseCol; attribute vec2 aPart;
          attribute vec4 aXform; attribute vec4 aMode; attribute vec3 aTint; attribute float aGesture;
          uniform float uTime; varying vec3 vCol; varying float vSh;
          void main(){
            vec3 lp = position;
            float legSign = aPart.x;
            float t = uTime;
            if (aMode.x > 0.5 && abs(legSign) > 0.5) {        // SIT: dangle legs forward about the hip
              float hipY = 0.85, yy = position.y - hipY, ang = -1.15;
              float c = cos(ang), s = sin(ang);
              lp.y = hipY + yy * c - position.z * s;
              lp.z = position.z * c + yy * s;
            } else if (aGesture > 0.5 && aPart.y > 0.5 && abs(position.x) > 0.19) {
              // GESTURE arms (sleeves): 1 = photographer (both forearms up to a
              // phone), 2 = hawker (right arm raised + waving while calling).
              float armSign = sign(position.x);
              float shoulderY = 1.42, yy = position.y - shoulderY;
              float a = (aGesture > 1.5)
                ? ((armSign > 0.0) ? (-2.15 + sin(t * 4.0 + aMode.y) * 0.28) : -0.22)
                : (-1.5 + sin(t * 0.8 + aMode.y) * 0.03);
              float c = cos(a), s = sin(a);
              lp.y = shoulderY + yy * c - position.z * s;
              lp.z = position.z * c + yy * s;
            }
            float yaw = aXform.w;
            vec3 fwd = vec3(sin(yaw), 0.0, cos(yaw));
            vec3 right = vec3(cos(yaw), 0.0, -sin(yaw));
            float size = aMode.z;
            vec3 p = lp * size;
            float upper = smoothstep(0.6, 1.2, position.y);
            float sway = sin(t * 1.4 + aMode.y) * aMode.w * upper;                                  // idle / talk lateral sway
            float nod = sin(t * 2.1 + aMode.y * 1.7) * 0.045 * smoothstep(1.25, 1.7, position.y);   // chat head nod
            vec3 world = vec3(aXform.x, aXform.y, aXform.z) + right * (p.x + sway) + vec3(0.0, p.y, 0.0) + fwd * (p.z + nod);
            vCol = mix(aBaseCol, aTint, aPart.y);
            vSh = 0.70 + 0.16 * clamp(p.y, 0.0, 1.8);
            gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
          }
        `,
        fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
        side: THREE.DoubleSide, fog: false,
      });
      const mesh = new THREE.InstancedMesh(geo, innerStandMat, M);
      mesh.name = 'mumbaiInnerStanding'; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
      const idm = new THREE.Matrix4(); for (let i = 0; i < M; i++) mesh.setMatrixAt(i, idm);
      mesh.instanceMatrix.needsUpdate = true; group.add(mesh);
    }

    // ---- STREET COWS resting / standing just off the inner carriageways (one
    // static instanced draw; instanceColor varies the hide). ----
    const cowN = byTier(tier, 0, 5, 8, 12);
    if (cowN > 0) {
      const COW_TINTS = [0xeae3d6, 0xcdbda0, 0xb07a45, 0x8a6a48, 0x6f5a40, 0xb9b3a6];
      const cmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.85, metalness: 0.0 });
      // Chewing the cud, patched into the PBR material (keeps lighting; zero
      // per-frame CPU): a rhythmic head/jaw nod + an occasional graze dip, plus a
      // slow fly-swat tail flick. aPart flags head group (1) / tail (2); aAnim is
      // per-instance (phase, liveliness — standing cows graze lower than resting).
      cowAnim = { uTime: { value: 0 } };
      cmat.onBeforeCompile = (shader) => {
        shader.uniforms.uTime = cowAnim.uTime;
        shader.vertexShader = 'uniform float uTime;\nattribute float aPart;\nattribute vec2 aAnim;\n' + shader.vertexShader;
        shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
          {
            float ph = aAnim.x, live = aAnim.y, t = uTime + ph;
            if (aPart > 1.5) {                   // tail: slow side fly-swat flick
              vec3 pv = vec3(0.0, 0.95, -0.82); vec3 r = transformed - pv;
              float sw = sin(t * 1.6) * 0.28 + sin(t * 0.7) * 0.12;
              float cw = cos(sw), s2 = sin(sw);
              transformed = pv + vec3(cw * r.x + s2 * r.z, r.y, -s2 * r.x + cw * r.z);
            } else if (aPart > 0.5) {            // head: chewing rhythm + occasional graze dip
              vec3 pv = vec3(0.0, 1.05, 1.0); vec3 r = transformed - pv;
              float chew = sin(t * 5.5) * 0.04;
              float graze = -0.16 * smoothstep(0.7, 1.0, sin(t * 0.25) * 0.5 + 0.5) * live;
              float ang = chew + graze, c = cos(ang), s = sin(ang);
              transformed = pv + vec3(r.x, c * r.y - s * r.z, s * r.y + c * r.z);
            }
          }
        `);
      };
      const cm = new THREE.InstancedMesh(makeCowGeometry(), cmat, cowN);
      cm.name = 'mumbaiCows'; cm.frustumCulled = false; cm.castShadow = false; cm.receiveShadow = false;
      const cowAnimArr = new Float32Array(cowN * 2);
      const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), s3 = new THREE.Vector3(), cc = new THREE.Color();
      let placed = 0, guard = 0;
      while (placed < cowN && guard < cowN * 24) {
        guard++;
        const R = lifeRoads[(placed * 3 + 1) % nNear];
        const side = rng() < 0.5 ? -1 : 1;
        const off = INNER.roadHalf + 2.4 + rng() * 2.0;
        const rng2 = alongRange(R);
        const p = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0]));
        if (!onLand(p.x, p.z)) continue;
        const y = sampleG(p.x, p.z), lie = rng() < 0.35;
        e3.set(0, rng() * TAU, 0); q4.setFromEuler(e3);
        p3.set(p.x, lie ? y - 0.18 : y, p.z);
        const s = 0.95 + rng() * 0.2; s3.set(s, lie ? s * 0.78 : s, s);
        m4.compose(p3, q4, s3); cm.setMatrixAt(placed, m4);
        cc.setHex(COW_TINTS[(rng() * COW_TINTS.length) | 0]); cm.setColorAt(placed, cc);
        cowAnimArr[placed * 2] = rng() * TAU;                              // chew phase
        cowAnimArr[placed * 2 + 1] = lie ? 0.25 + rng() * 0.2 : 0.8 + rng() * 0.2;  // liveliness
        placed++;
      }
      cm.count = placed;
      if (placed > 0) {
        cm.geometry.setAttribute('aAnim', new THREE.InstancedBufferAttribute(cowAnimArr, 2));
        cm.instanceMatrix.needsUpdate = true; if (cm.instanceColor) cm.instanceColor.needsUpdate = true; group.add(cm);
      }
    }

    // ---- perched CROWS on the sea-wall crest + a few on inner footpaths (static). ----
    const crowN = byTier(tier, 0, 10, 16, 24);
    if (crowN > 0) {
      const cmat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.6, metalness: 0.05 });
      const cm = new THREE.InstancedMesh(makeCrowGeometry(), cmat, crowN);
      cm.name = 'mumbaiCrows'; cm.frustumCulled = false; cm.castShadow = false; cm.receiveShadow = false;
      const m4 = new THREE.Matrix4(), p3 = new THREE.Vector3(), q4 = new THREE.Quaternion(), e3 = new THREE.Euler(), s3 = new THREE.Vector3(), cc = new THREE.Color();
      const crest = MUMBAI.landHeight + MUMBAI.seawallHeight, zMin = -half * 0.7, zMax = half * 0.42;
      let placed = 0, guard = 0;
      while (placed < crowN && guard < crowN * 20) {
        guard++;
        let x, z, y;
        if (rng() < 0.6) { z = zMin + rng() * (zMax - zMin); x = coastlineX(z) + 0.3; y = crest; }   // sea-wall crest
        else {
          const R = lifeRoads[(placed + 1) % nNear];
          const side = rng() < 0.5 ? -1 : 1;
          const off = INNER.roadHalf + 2.0 + rng() * 2.0;
          const rng2 = alongRange(R);
          const p = spotOf(R, side, off, rng2[0] + rng() * (rng2[1] - rng2[0])); x = p.x; z = p.z;
          if (!onLand(x, z)) continue;
          y = sampleG(x, z);
        }
        e3.set(0, rng() * TAU, 0); q4.setFromEuler(e3); p3.set(x, y, z); const s = 0.9 + rng() * 0.3; s3.set(s, s, s);
        m4.compose(p3, q4, s3); cm.setMatrixAt(placed, m4);
        const v = 0.85 + rng() * 0.25; cc.setRGB(v * 0.95, v * 0.97, v); cm.setColorAt(placed, cc);
        placed++;
      }
      cm.count = placed;
      if (placed > 0) { cm.instanceMatrix.needsUpdate = true; if (cm.instanceColor) cm.instanceColor.needsUpdate = true; group.add(cm); }
    }

    // ---- GROUND PIGEONS pecking on two feeding plazas (near spawn + the Gateway
    // forecourt). The head pecks (aHead flag) and the whole flock periodically
    // SCATTERS (lifts + disperses) on a deterministic uTime cycle — one draw call,
    // all motion in the vertex shader (zero per-frame allocation). ----
    const pgnN = byTier(tier, 0, 36, 60, 90);
    if (pgnN > 0) {
      const geo = makeGroundPigeonGeometry();
      const centers = [[18, 0, 8], [ZONES.gateway.x - 6, 0, ZONES.gateway.z + 6]];
      const aPos = new Float32Array(pgnN * 4), aBird = new Float32Array(pgnN * 4);
      let n = 0;
      for (let i = 0; i < pgnN; i++) {
        const ctr = centers[i % centers.length];
        const a = rng() * TAU, rr = 1.5 + rng() * 5.5;
        const x = ctr[0] + Math.cos(a) * rr, z = ctr[2] + Math.sin(a) * rr;
        const y = sampleG(x, z); if (y < MUMBAI.landHeight * 0.5) continue;
        aPos[n * 4] = x; aPos[n * 4 + 1] = y; aPos[n * 4 + 2] = z; aPos[n * 4 + 3] = rng() * TAU;
        aBird[n * 4] = rng() * TAU; aBird[n * 4 + 1] = Math.cos(a); aBird[n * 4 + 2] = Math.sin(a); aBird[n * 4 + 3] = 0.8 + rng() * 0.4;
        n++;
      }
      if (n > 0) {
        geo.setAttribute('aPos', new THREE.InstancedBufferAttribute(aPos, 4));
        geo.setAttribute('aBird', new THREE.InstancedBufferAttribute(aBird, 4));
        groundPigeonMat = new THREE.ShaderMaterial({
          uniforms: { uTime: { value: 0 }, uPlayer: { value: new THREE.Vector3(1e5, 0, 1e5) } },
          vertexShader: /* glsl */`
            attribute vec3 aCol; attribute float aHead;
            attribute vec4 aPos;   // x, y(ground), z, yaw
            attribute vec4 aBird;  // phase, scatterDirX, scatterDirZ, size
            uniform float uTime; uniform vec3 uPlayer; varying vec3 vCol; varying float vSh;
            void main(){
              float t = uTime + aBird.x;
              float peck = max(0.0, sin(t * 2.6));                      // head dips toward the ground
              float hop = abs(sin(t * 1.7)) * 0.025;
              float cyc = fract(uTime / 15.0 + aBird.x * 0.02);
              float scatter = smoothstep(0.0, 0.03, cyc) * (1.0 - smoothstep(0.10, 0.16, cyc));
              // Player-proximity flush: birds within ~6 m lift + flee directly away,
              // easing out to ~16 m so the flock settles again once the player passes.
              float pdx = aPos.x - uPlayer.x, pdz = aPos.z - uPlayer.z;
              float pdist = sqrt(pdx * pdx + pdz * pdz);
              float near = 1.0 - smoothstep(6.0, 16.0, pdist);
              vec2 flee = normalize(vec2(pdx, pdz) + vec2(1e-4, 0.0));
              float flush = max(scatter, near);
              float size = aBird.w;
              vec3 p = position * size;
              float peckActive = peck * (1.0 - flush);                 // stop pecking when spooked
              p.y -= aHead * peckActive * 0.10 * size;                 // peck only the head
              p.z += aHead * peckActive * 0.06 * size;
              float yaw = aPos.w, cy = cos(yaw), sy = sin(yaw);
              vec3 pr = vec3(cy * p.x + sy * p.z, p.y, -sy * p.x + cy * p.z);
              vec3 base = vec3(
                aPos.x + aBird.y * scatter * 5.0 + flee.x * near * 6.0,
                aPos.y + hop + scatter * 2.2 + near * 2.8,
                aPos.z + aBird.z * scatter * 5.0 + flee.y * near * 6.0
              );
              vCol = aCol; vSh = 0.72 + 0.22 * clamp(p.y, 0.0, 0.5);
              gl_Position = projectionMatrix * viewMatrix * vec4(base + pr, 1.0);
            }
          `,
          fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
          side: THREE.DoubleSide, fog: false,
        });
        const mesh = new THREE.InstancedMesh(geo, groundPigeonMat, pgnN);
        mesh.name = 'mumbaiGroundPigeons'; mesh.frustumCulled = false; mesh.castShadow = false;
        const idm = new THREE.Matrix4(); for (let i = 0; i < pgnN; i++) mesh.setMatrixAt(i, idm);
        mesh.instanceMatrix.needsUpdate = true; mesh.count = n; group.add(mesh);
      }
    }

    // ---- FESTIVAL buntings + festoon STRING LIGHTS strung across the nearest inner
    // streets + along the promenade (shared catenary "spans"). Pennants flutter and
    // the lights twinkle entirely in their vertex shaders. Two draw calls. ----
    const spanN = byTier(tier, 0, 9, 14, 20);
    if (spanN > 0) {
      const spans = [];                 // { ax,ay,az, bx,by,bz, sag }
      const H = 5.6;                     // cable height (player walks under)
      for (let r = 0; r < nNear && spans.length < spanN; r++) {            // across nearest avenues (cable along x)
        const R = lifeRoads[r]; if (R.axis !== 0) continue;
        const zc = (rng() * 2 - 1) * 120;
        spans.push({ ax: R.fixed - INNER.walkHalf, ay: H, az: zc, bx: R.fixed + INNER.walkHalf, by: H, bz: zc, sag: 1.1 });
      }
      for (let r = 0; r < nNear && spans.length < spanN; r++) {            // across nearest streets (cable along z)
        const R = lifeRoads[r]; if (R.axis !== 1) continue;
        const rng2 = alongRange(R); const xc = rng2[0] + rng() * (rng2[1] - rng2[0]);
        spans.push({ ax: xc, ay: H, az: R.fixed - INNER.walkHalf, bx: xc, by: H, bz: R.fixed + INNER.walkHalf, sag: 1.1 });
      }
      for (let k = 0; k < Math.min(2, spanN); k++) {                       // long festoon runs along the promenade
        const z0 = -half * 0.4 + k * 40 + rng() * 20, z1 = z0 + 26 + rng() * 10;
        spans.push({ ax: coastlineX(z0) + 1.2, ay: 3.0, az: z0, bx: coastlineX(z1) + 1.2, by: 3.0, bz: z1, sag: 0.8 });
      }

      { // -- pennant buntings --
        const PEN = [0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b, 0x9b6cff, 0xf3efe6];
        const pgeo = new THREE.BufferGeometry();
        pgeo.setAttribute('position', new THREE.Float32BufferAttribute([-0.17, 0, 0, 0.17, 0, 0, 0, -0.5, 0], 3));
        pgeo.setAttribute('aShade', new THREE.Float32BufferAttribute([1, 1, 0.7], 1));
        const list = [];
        for (const sp of spans) {
          const dx = sp.bx - sp.ax, dz = sp.bz - sp.az, len = Math.hypot(dx, dz) || 1e-3;
          const n = Math.max(2, Math.round(len / 1.8)), rx = dx / len, rz = dz / len;
          for (let i = 0; i < n; i++) { const t = (i + 0.5) / n; list.push({ px: sp.ax + dx * t, py: sp.ay - sp.sag * Math.sin(Math.PI * t), pz: sp.az + dz * t, rx, rz, tint: PEN[i % PEN.length] }); }
        }
        const C = list.length;
        const aPos = new Float32Array(C * 3), aRight = new Float32Array(C * 3), aPhase = new Float32Array(C), aTint = new Float32Array(C * 3);
        for (let i = 0; i < C; i++) { const it = list[i]; aPos[i * 3] = it.px; aPos[i * 3 + 1] = it.py; aPos[i * 3 + 2] = it.pz; aRight[i * 3] = it.rx; aRight[i * 3 + 2] = it.rz; aPhase[i] = rng() * TAU; _c3.setHex(it.tint); aTint[i * 3] = _c3.r; aTint[i * 3 + 1] = _c3.g; aTint[i * 3 + 2] = _c3.b; }
        pgeo.setAttribute('aPos', new THREE.InstancedBufferAttribute(aPos, 3));
        pgeo.setAttribute('aRight', new THREE.InstancedBufferAttribute(aRight, 3));
        pgeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
        pgeo.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));
        buntingMat = new THREE.ShaderMaterial({
          uniforms: { uTime: { value: 0 } },
          vertexShader: /* glsl */`
            attribute float aShade; attribute vec3 aPos; attribute vec3 aRight; attribute float aPhase; attribute vec3 aTint;
            uniform float uTime; varying vec3 vCol;
            void main(){
              vec3 up = vec3(0.0, 1.0, 0.0);
              vec3 fwd = normalize(cross(up, aRight) + vec3(1e-5, 0.0, 0.0));
              float tip = -position.y;                                   // 0 top -> ~0.5 at the point
              float flutter = sin(uTime * 3.0 + aPhase + position.x * 4.0) * 0.18 * tip;
              vec3 world = aPos + aRight * position.x + up * position.y + fwd * flutter;
              vCol = aTint * aShade;
              gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
            }
          `,
          fragmentShader: /* glsl */`varying vec3 vCol; void main(){ gl_FragColor = vec4(vCol, 1.0); }`,
          side: THREE.DoubleSide, fog: false,
        });
        const bmesh = new THREE.InstancedMesh(pgeo, buntingMat, C);
        bmesh.name = 'mumbaiBuntings'; bmesh.frustumCulled = false; bmesh.castShadow = false;
        const idm = new THREE.Matrix4(); for (let i = 0; i < C; i++) bmesh.setMatrixAt(i, idm);
        bmesh.instanceMatrix.needsUpdate = true; group.add(bmesh);
      }

      { // -- festoon string lights (twinkling additive beads) --
        const LIGHT = [0xffe7b0, 0xffd0a0, 0xff7a6a, 0x7ad0ff, 0x9affa0, 0xffe7b0, 0xffe7b0];
        const list = [];
        for (const sp of spans) {
          const dx = sp.bx - sp.ax, dz = sp.bz - sp.az, len = Math.hypot(dx, dz) || 1e-3;
          const n = Math.max(3, Math.round(len / 1.1));
          for (let i = 0; i <= n; i++) { const t = i / n; list.push({ px: sp.ax + dx * t, py: sp.ay - sp.sag * Math.sin(Math.PI * t) - 0.12, pz: sp.az + dz * t, tint: LIGHT[i % LIGHT.length] }); }
        }
        const C = list.length;
        const quad = new THREE.BufferGeometry();
        quad.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, -1, 0, 1, 1, 0, -1, 1, 0], 3));
        const aPos = new Float32Array(C * 3), aPhase = new Float32Array(C), aTint = new Float32Array(C * 3);
        for (let i = 0; i < C; i++) { const it = list[i]; aPos[i * 3] = it.px; aPos[i * 3 + 1] = it.py; aPos[i * 3 + 2] = it.pz; aPhase[i] = rng() * TAU; _c3.setHex(it.tint); aTint[i * 3] = _c3.r; aTint[i * 3 + 1] = _c3.g; aTint[i * 3 + 2] = _c3.b; }
        quad.setAttribute('aPos', new THREE.InstancedBufferAttribute(aPos, 3));
        quad.setAttribute('aPhase', new THREE.InstancedBufferAttribute(aPhase, 1));
        quad.setAttribute('aTint', new THREE.InstancedBufferAttribute(aTint, 3));
        stringLightMat = new THREE.ShaderMaterial({
          uniforms: { uTime: { value: 0 }, uSize: { value: 0.16 } },
          vertexShader: /* glsl */`
            attribute vec3 aPos; attribute float aPhase; attribute vec3 aTint;
            uniform float uTime, uSize; varying vec2 vUv; varying vec3 vCol; varying float vTw;
            void main(){
              vec4 mv = viewMatrix * vec4(aPos, 1.0);
              mv.xy += position.xy * uSize;
              vUv = position.xy; vCol = aTint;
              vTw = 0.55 + 0.45 * sin(uTime * 3.0 + aPhase);
              gl_Position = projectionMatrix * mv;
            }
          `,
          fragmentShader: /* glsl */`
            varying vec2 vUv; varying vec3 vCol; varying float vTw;
            void main(){
              float r = length(vUv);
              float a = smoothstep(1.0, 0.0, r);
              if (a < 0.02) discard;
              gl_FragColor = vec4(vCol * (0.6 + 0.8 * vTw), a * (0.5 + 0.5 * vTw));
            }
          `,
          transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
        });
        const lmesh = new THREE.InstancedMesh(quad, stringLightMat, C);
        lmesh.name = 'mumbaiStringLights'; lmesh.frustumCulled = false; lmesh.castShadow = false; lmesh.renderOrder = 3;
        const idm = new THREE.Matrix4(); for (let i = 0; i < C; i++) lmesh.setMatrixAt(i, idm);
        lmesh.instanceMatrix.needsUpdate = true; group.add(lmesh);
      }
    }
  }

  // ============================================================
  // 5. Per-frame updater (single registration; preallocated scratch)
  // ============================================================
  const _m = new THREE.Matrix4();
  const _p = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _e = new THREE.Euler(0, 0, 0, 'XYZ');
  const _s = new THREE.Vector3();
  const ZB = half * 0.95;
  const XB = half - 20;

  // Compose one boat's world transform into its instance matrix.
  function writeBoat(i, elapsed) {
    const b = boats[i];
    const y = seaLevel + Math.sin(elapsed * 0.6 + b.bob) * 0.12 * b.rock;
    const yaw = Math.PI * 0.5 - b.heading + Math.sin(elapsed * 0.5 + b.bob) * 0.02;
    _e.set(
      Math.sin(elapsed * 0.7 + b.bob) * 0.015 * b.rock,
      yaw,
      Math.sin(elapsed * 0.9 + b.bob) * 0.02 * b.rock,
    );
    _q.setFromEuler(_e);
    _p.set(b.x, y, b.z);
    _s.set(b.scale, b.scale, b.scale);
    _m.compose(_p, _q, _s);
    boatMesh.setMatrixAt(i, _m);
  }

  // Compose a flat wake quad trailing behind a moving boat (yaw-only).
  function writeWake(i) {
    const b = boats[i];
    const yaw = Math.PI * 0.5 - b.heading;
    _e.set(0, yaw, 0);
    _q.setFromEuler(_e);
    _p.set(b.x, seaLevel + 0.05, b.z);
    const width = 3.4 * b.scale;
    const length = (9 + b.speed * 3.5) * b.scale;
    _s.set(width, 1, length);
    _m.compose(_p, _q, _s);
    wakeMesh.setMatrixAt(i, _m);
  }

  // Compose a sailboat transform (gentle bob + a constant wind heel + roll).
  function writeSailboat(i, elapsed) {
    const b = sailboats[i];
    const y = seaLevel + Math.sin(elapsed * 0.6 + b.bob) * 0.10;
    const yaw = Math.PI * 0.5 - b.heading;
    _e.set(Math.sin(elapsed * 0.8 + b.bob) * 0.04, yaw, 0.12 + Math.sin(elapsed * 0.5 + b.bob) * 0.05);
    _q.setFromEuler(_e);
    _p.set(b.x, y, b.z);
    _s.set(b.scale, b.scale, b.scale);
    _m.compose(_p, _q, _s);
    sailMesh.setMatrixAt(i, _m);
  }

  // Place everything once so frame 0 is correct (before the first update tick).
  if (boatMesh) {
    for (let i = 0; i < boats.length; i++) writeBoat(i, 0);
    boatMesh.instanceMatrix.needsUpdate = true;
  }
  if (wakeMesh) {
    for (let i = 0; i < movingCount; i++) writeWake(i);
    wakeMesh.instanceMatrix.needsUpdate = true;
  }
  if (sailMesh) {
    for (let i = 0; i < sailboats.length; i++) writeSailboat(i, 0);
    sailMesh.instanceMatrix.needsUpdate = true;
  }

  addUpdater((dt, elapsed) => {
    // Sky, gulls, pigeons, crowd, kites and wake shimmer are pure shader time ticks.
    skyMat.uniforms.uTime.value = elapsed;
    if (gullMat) gullMat.uniforms.uTime.value = elapsed;
    if (pigeonMat) pigeonMat.uniforms.uTime.value = elapsed;
    if (pedMat) pedMat.uniforms.uTime.value = elapsed;
    if (innerPedMat) innerPedMat.uniforms.uTime.value = elapsed;
    if (standMat) standMat.uniforms.uTime.value = elapsed;
    if (kiteMat) kiteMat.uniforms.uTime.value = elapsed;
    if (buoyMat) buoyMat.uniforms.uTime.value = elapsed;
    if (wakeMat) wakeMat.uniforms.uTime.value = elapsed;
    if (jetMat) jetMat.uniforms.uTime.value = elapsed;
    if (steamMat) steamMat.uniforms.uTime.value = elapsed;
    if (wheelMat) wheelMat.uniforms.uTime.value = elapsed;
    if (carouselMat) carouselMat.uniforms.uTime.value = elapsed;
    if (balloonMat) balloonMat.uniforms.uTime.value = elapsed;
    if (innerStandMat) innerStandMat.uniforms.uTime.value = elapsed;
    if (groundPigeonMat) groundPigeonMat.uniforms.uTime.value = elapsed;
    if (buntingMat) buntingMat.uniforms.uTime.value = elapsed;
    if (stringLightMat) stringLightMat.uniforms.uTime.value = elapsed;
    if (dogAnim) dogAnim.uTime.value = elapsed;     // onBeforeCompile dog idle (tail/head/breathe)
    if (cowAnim) cowAnim.uTime.value = elapsed;     // onBeforeCompile cow chewing / tail flick

    // Cache the camera once (scene graph lookup) so ground pigeons can flush away
    // from the player. Zero allocation once found (we copy into an existing Vec3).
    if (!lifeCam) lifeCam = scene.getObjectByProperty('isCamera', true);
    if (lifeCam && groundPigeonMat) {
      groundPigeonMat.uniforms.uPlayer.value.set(lifeCam.position.x, lifeCam.position.y, lifeCam.position.z);
    }

    if (boatMesh) {
      for (let i = 0; i < boats.length; i++) {
        const b = boats[i];
        if (b.speed > 0) {
          b.x += Math.cos(b.heading) * b.speed * dt;
          b.z += Math.sin(b.heading) * b.speed * dt;
          // Wrap along the coast.
          if (b.z > ZB) b.z -= 2 * ZB;
          else if (b.z < -ZB) b.z += 2 * ZB;
          // Stay west of the shoreline (over the sea) and inside the world.
          const cx = coastlineX(b.z) - 15;
          if (b.x > cx) b.x = cx;
          if (b.x < -XB) b.x = -XB;
        }
        writeBoat(i, elapsed);
      }
      boatMesh.instanceMatrix.needsUpdate = true;

      // Feed the trailed-ferry position to the wheeling gull flock (a few gulls
      // orbit this live point — iconic gulls following the boat). Zero allocation.
      if (gullMat && followBoat >= 0) {
        const fb = boats[followBoat];
        gullMat.uniforms.uFollow.value.set(fb.x, seaLevel + 7.0, fb.z);
      }

      if (wakeMesh) {
        for (let i = 0; i < movingCount; i++) writeWake(i);
        wakeMesh.instanceMatrix.needsUpdate = true;
      }
    }

    if (sailMesh) {
      for (let i = 0; i < sailboats.length; i++) {
        const b = sailboats[i];
        b.x += Math.cos(b.heading) * b.speed * dt;
        b.z += Math.sin(b.heading) * b.speed * dt;
        if (b.z > ZB) b.z -= 2 * ZB;
        else if (b.z < -ZB) b.z += 2 * ZB;
        const cx = coastlineX(b.z) - 12;
        if (b.x > cx) b.x = cx;
        if (b.x < -XB) b.x = -XB;
        writeSailboat(i, elapsed);
      }
      sailMesh.instanceMatrix.needsUpdate = true;
    }
  });

  return { sun, ambient, sky };
}

export default buildSkyAndLife;
