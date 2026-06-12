/**
 * city.js — Mumbai "Marine Drive" city builder (realism pass).
 *
 * The famous Art Deco waterfront row (cream/ochre/pastel apartment blocks with
 * rounded corners, vertical fins and curved "eyebrow" balcony bands facing the
 * Arabian Sea) plus a deeper modern skyline of glass + concrete towers and a
 * few recognizable landmark towers. Roofs carry water tanks, AC/utility boxes
 * and antennae so nothing reads as a bare box. The drive is dressed with the
 * iconic balustrade railing, Art Deco twin-globe lamps, curved coconut palms,
 * benches, traffic signals and a living stream of varied cars + red BEST buses.
 *
 * PERFORMANCE CONTRACT (A54 / MEDIUM target):
 *  - ONE InstancedMesh per repeated type (a fixed, low draw-call count for the
 *    whole city regardless of size).
 *  - Counts + city depth gated by qualityManager.params.tier.
 *  - A cheap throttled, state-cached camera-distance fade hides the far skyline
 *    (towers / landmarks / rooftop clutter) beyond a per-tier radius.
 *  - Zero per-frame allocation in the traffic + fade updaters.
 *
 * Procedural canvas textures only — no external assets.
 * Contract (see layout.js): export function buildCity(scene, ctx).
 */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries as mergeGeometriesRaw } from 'three/addons/utils/BufferGeometryUtils.js';
import { MUMBAI, ZONES, coastlineX, cityStartX, groundY, mulberry32, INNER, innerAvenueXs, innerStreetZs, pushOffInnerRoad } from './layout.js';
import { MumbaiMaterials, MumbaiPBR, installPbrUpgrades, makeDecalAtlas, getTextureBudgetMB } from './textures.js';

// Guarded geometry merge (mirrors battlefield.js mergeParts). THREE.mergeGeometries()
// returns null — and console.errors — when a group's parts disagree on their INDEX
// STATE: e.g. an INDEXED CylinderGeometry trunk merged with NON-INDEXED
// IcosahedronGeometry foliage (PolyhedronGeometry is non-indexed) in the gulmohar
// tree. That null then hard-crashes the build downstream via new InstancedMesh(null,…)
// (null geometry access -> "Cannot read properties of null (reading 'id')"), hanging
// the loading screen. This wrapper forces one consistent index state before merging
// and degrades gracefully so one bad prop can never crash the Mumbai build. It is a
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
    console.warn('[mumbai/city] mergeGeometries: incompatible geometry group; using first part as a fallback.');
    merged = norm[0];
  }
  return merged;
}

// ---- Palettes (instanceColor MULTIPLIES the light facade textures) ---------
const DECO_PAL = [
  0xfff3d6, 0xffe2dd, 0xdcf2e0, 0xe7f0fb, 0xffe8cf, 0xfdf6e3,
  0xf3d9a6, 0xe9c79a, 0xf6e7d2, 0xe7d8c0, // ochre / sand additions
  0xf7ead0, 0xe8eef2, 0xf0e6d8, 0xeae0ee, // pale-blue / lilac / buff additions (more variety)
  0xfdeede, 0xe6efe6, 0xf2e2e8, 0xdfeaf2, 0xf5ecd6, // Round 2: peach / mint / rose / sky / butter pastels
];
const GLASS_PAL = [0xcdd9e0, 0xb9c9d6, 0xc6d3cf, 0xd2cdc6, 0xaebfce, 0xc2cdd6, 0xbfd0cf,
  0xb0c4d0, 0xcad6da, 0xc0c9c2, 0xd6cfc4, 0xaec0c2, 0xcabfa8]; // Round 2: more blue/green/bronze glass tints
const CONC_PAL = [0xd8d2c6, 0xcfc9bd, 0xe0dccf, 0xc8c2b4, 0xd2ccc0, 0xc7c0ad, 0xbfc7c2, 0xd9d0c2,
  0xcdc6b6, 0xe3ddce, 0xbfb9ab, 0xd6cdbd, 0xcac3b0, 0xb9c0bb]; // Round 2: warmer/cooler concrete tones
const LAND_PAL = [0xbcd2e2, 0xd2e2ec, 0xa9c4d6, 0xc4d8e6, 0x9fc6d2];
const CAR_PAL = [
  0xb23b3b, 0x2f5fa6, 0xe9e9e9, 0x202227, 0x9aa0a6, 0xf2c14e,
  0x2f7d4f, 0x7b3f9e, 0xd17a2a, 0xc9d3da, 0xf4d03f, 0x141414,
  0x355e3b, 0x8c1d1d, 0xf0f0f0,
  0x4a4f57, 0x6b2e2e, 0xcfa15a, 0x1d3a5f, 0xb0b6bd, // Round 2: gunmetal / maroon / gold / navy / silver
];
const TAXI_YELLOW = 0xf6c21f;   // kaali-peeli body tint (the baked-dark cabin reads as the black roof)
const SIGN_PAL = [               // bright hoarding / shop-sign / awning tints (instanceColor)
  0xff5a3c, 0xff3d8b, 0x16b6c9, 0xffd23f, 0x4cc24a, 0x4f7be0, 0xff8a2b, 0xc44ad6, 0xe23c3c, 0x12a89a,
];

const DEG = Math.PI / 180;

// ---- Per-tier knobs -------------------------------------------------------
function cityConfig(tier) {
  const C = {
    low: {
      // Sparse + shallow + near-only. No rooftop clutter, no front 3D detail.
      frontStepZ: 30, frontRows: 1, frontDecoShadow: false, frontDetail: false,
      towerStep: 66, towerMaxX: 140, towerHeightMax: 52,
      landmarks: 2, roofTank: 0.0, roofAC: 0.0, roofAnt: 0.0,
      railStep: 5.5, lampStep: 54, palmStep: 23, benchStep: 0, signalStep: 0,
      movingCars: 4, parkStep: 34, parkBothSides: false, movingBuses: 1, parkBuses: 1,
      taxiFrac: 0.30, movingRick: 1, parkRick: 1, hoardingStep: 175, shopFrac: 0.0,
      movingTempo: 0, parkTempo: 0,
      fadeRadius: 320,
    },
    medium: {
      // A54 target — but the ~20fps floor lets MEDIUM carry the big detail jump:
      // rooftop clutter ON, deeper/denser skyline, more shopfronts, and the new
      // shopfront/quoin/string-course/balcony-railing geometry + 1024 PBR + cavity.
      frontStepZ: 22, frontRows: 1, frontDecoShadow: false, frontDetail: true,
      towerStep: 46, towerMaxX: 300, towerHeightMax: 70,
      landmarks: 4, roofTank: 0.4, roofAC: 0.35, roofAnt: 0.12,
      railStep: 4.5, lampStep: 42, palmStep: 17, benchStep: 64, signalStep: 240,
      movingCars: 7, parkStep: 26, parkBothSides: false, movingBuses: 2, parkBuses: 2,
      taxiFrac: 0.35, movingRick: 2, parkRick: 2, hoardingStep: 100, shopFrac: 0.7,
      movingTempo: 2, parkTempo: 1,
      fadeRadius: 440,
    },
    high: {
      frontStepZ: 18, frontRows: 2, frontDecoShadow: true, frontDetail: true,
      towerStep: 36, towerMaxX: 430, towerHeightMax: 84,
      landmarks: 6, roofTank: 0.5, roofAC: 0.45, roofAnt: 0.2,
      railStep: 4.0, lampStep: 34, palmStep: 13, benchStep: 48, signalStep: 180,
      movingCars: 12, parkStep: 18, parkBothSides: true, movingBuses: 3, parkBuses: 3,
      taxiFrac: 0.40, movingRick: 4, parkRick: 3, hoardingStep: 95, shopFrac: 0.75,
      movingTempo: 3, parkTempo: 2,
      fadeRadius: 700,
    },
    ultra: {
      frontStepZ: 16, frontRows: 2, frontDecoShadow: true, frontDetail: true,
      towerStep: 30, towerMaxX: 460, towerHeightMax: 92,
      landmarks: 8, roofTank: 0.6, roofAC: 0.55, roofAnt: 0.28,
      railStep: 3.5, lampStep: 30, palmStep: 11, benchStep: 40, signalStep: 150,
      movingCars: 16, parkStep: 15, parkBothSides: true, movingBuses: 4, parkBuses: 4,
      taxiFrac: 0.42, movingRick: 6, parkRick: 4, hoardingStep: 75, shopFrac: 0.90,
      movingTempo: 4, parkTempo: 3,
      fadeRadius: 900,
    },
  };
  return C[tier] || C.medium;
}

// ---- Geometry helpers -----------------------------------------------------

/** Bake a flat per-vertex color so one material can show multi-tone parts. */
function addColor(geom, hex) {
  const c = new THREE.Color(hex);
  const n = geom.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  geom.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geom;
}

/** Pin every UV of a geometry to one (u,v) — used to map a part to a flat
 *  (e.g. dark-frame) region of a shared texture without giving it a tint. */
function setUvConst(geom, u, v) {
  const uv = geom.attributes && geom.attributes.uv;
  if (!uv) return geom;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, u, v);
  uv.needsUpdate = true;
  return geom;
}

/** Bend a y-up geometry sideways as a function of height (for curved trunks). */
function bendUp(geom, height, bendX, power) {
  const pos = geom.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, Math.min(1, pos.getY(i) / height));
    pos.setX(i, pos.getX(i) + bendX * Math.pow(t, power));
  }
  pos.needsUpdate = true;
  geom.computeVertexNormals();
  return geom;
}

/**
 * Procedural facade textures. The full grid is baked into one tile so each
 * building shows the whole pattern; facades are light so instanceColor tints.
 */
function makeWindowTexture(kind, seed) {
  if (typeof document === 'undefined') return null;
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const g = c.getContext('2d');
  if (!g) return null;
  const rnd = mulberry32(seed >>> 0);

  if (kind === 'deco') {
    const bg = g.createLinearGradient(0, 0, 0, S);
    bg.addColorStop(0, '#efe9dd'); bg.addColorStop(1, '#e4dccd');
    g.fillStyle = bg; g.fillRect(0, 0, S, S);
    const cols = 5, rows = 6, cw = S / cols, rh = S / rows;
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const x = col * cw, y = r * rh;
        // Curved eyebrow balcony slab with underside shadow.
        g.fillStyle = '#f6f1e7'; g.fillRect(x + 3, y + rh * 0.10, cw - 6, rh * 0.15);
        g.fillStyle = 'rgba(120,108,88,0.5)'; g.fillRect(x + 3, y + rh * 0.25, cw - 6, 2);
        // Recessed glazing with sky reflection.
        const wx = x + cw * 0.2, wy = y + rh * 0.30, ww = cw * 0.6, wh = rh * 0.44;
        const grd = g.createLinearGradient(0, wy, 0, wy + wh);
        grd.addColorStop(0, '#566872'); grd.addColorStop(1, '#2c373f');
        g.fillStyle = grd; g.fillRect(wx, wy, ww, wh);
        g.fillStyle = 'rgba(222,214,198,0.85)';
        g.fillRect(wx - 1.5, wy - 1.5, ww + 3, 2); g.fillRect(wx - 1.5, wy + wh, ww + 3, 2);
        g.fillRect(wx - 1.5, wy, 2, wh); g.fillRect(wx + ww - 0.5, wy, 2, wh);
        g.fillRect(wx + ww * 0.5 - 0.75, wy, 1.5, wh);
        // Balcony railing bars under the window.
        g.strokeStyle = 'rgba(150,138,118,0.7)'; g.lineWidth = 1;
        g.strokeRect(wx, y + rh * 0.80, ww, rh * 0.15);
        for (let b = 0; b < 5; b++) {
          const bxp = wx + (b + 0.5) * (ww / 5);
          g.beginPath(); g.moveTo(bxp, y + rh * 0.80); g.lineTo(bxp, y + rh * 0.95); g.stroke();
        }
      }
    }
    for (let i = 0; i <= cols; i++) {
      const x = i * cw;
      g.fillStyle = '#f7f2e9'; g.fillRect(x - 2.5, 0, 5, S);
      g.fillStyle = 'rgba(120,108,88,0.45)'; g.fillRect(x + 2.5, 0, 1.5, S);
    }
  } else if (kind === 'glass') {
    const bg = g.createLinearGradient(0, 0, 0, S);
    bg.addColorStop(0, '#cdd9e2'); bg.addColorStop(0.55, '#aebcc7'); bg.addColorStop(1, '#9fb0bd');
    g.fillStyle = bg; g.fillRect(0, 0, S, S);
    const cols = 8, rows = 18, cw = S / cols, rh = S / rows;
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const x = col * cw, y = r * rh, rv = rnd();
        let top, bot;
        if (rv < 0.06) { top = '#d2e2ea'; bot = '#aec3ce'; }       // blinds / lit
        else if (rv < 0.12) { top = '#37494f'; bot = '#212d34'; }  // dark glass
        else { top = '#465a66'; bot = '#28353d'; }
        const grd = g.createLinearGradient(0, y, 0, y + rh);
        grd.addColorStop(0, top); grd.addColorStop(1, bot);
        g.fillStyle = grd; g.fillRect(x + 1.2, y + 1.2, cw - 2.4, rh - 2.4);
        g.fillStyle = 'rgba(16,22,26,0.30)'; g.fillRect(x + 1.2, y + 1.2, cw - 2.4, rh * 0.16); // recessed reveal shadow (AO under the head)
      }
    }
    g.fillStyle = 'rgba(208,218,224,0.9)';
    for (let i = 0; i <= cols; i++) g.fillRect(i * cw - 1, 0, 2, S);
    for (let i = 0; i <= rows; i++) g.fillRect(0, i * rh - 0.75, S, 1.5);
    // baked street-grime at the tower foot (canvas bottom -> building base via flipY)
    const gb = g.createLinearGradient(0, S * 0.82, 0, S);
    gb.addColorStop(0, 'rgba(34,40,46,0.0)'); gb.addColorStop(1, 'rgba(28,34,40,0.5)');
    g.fillStyle = gb; g.fillRect(0, S * 0.82, S, S * 0.18);
    for (let i = 0; i < 5; i++) { const sx = rnd() * S; g.fillStyle = 'rgba(26,32,38,0.10)'; g.fillRect(sx, S * 0.08, 1.5 + rnd() * 2.5, S * 0.92); } // weather streaks
  } else if (kind === 'concrete') {
    g.fillStyle = '#d7d0c3'; g.fillRect(0, 0, S, S);
    for (let s = 0; s < 12; s++) { // faint water-stain streaks
      const x = rnd() * S; g.fillStyle = 'rgba(120,114,98,0.06)'; g.fillRect(x, 0, 2 + rnd() * 3, S);
    }
    const cols = 6, rows = 12, cw = S / cols, rh = S / rows;
    for (let r = 0; r < rows; r++) {
      g.fillStyle = 'rgba(150,142,124,0.22)'; g.fillRect(0, r * rh + rh * 0.64, S, rh * 0.36);
      for (let col = 0; col < cols; col++) {
        const x = col * cw, y = r * rh;
        const wx = x + cw * 0.15, wy = y + rh * 0.14, ww = cw * 0.7, wh = rh * 0.44;
        const grd = g.createLinearGradient(0, wy, 0, wy + wh);
        grd.addColorStop(0, '#46505a'); grd.addColorStop(1, '#2f373f');
        g.fillStyle = grd; g.fillRect(wx, wy, ww, wh);
        g.strokeStyle = '#c2bba9'; g.lineWidth = 1.5; g.strokeRect(wx, wy, ww, wh);
        if (rnd() < 0.25) { g.fillStyle = '#9a9488'; g.fillRect(wx + ww * 0.25, wy + wh + 2, ww * 0.5, rh * 0.12); }
      }
    }
  } else { // landmark — sleek dark glass with strong verticals
    const bg = g.createLinearGradient(0, 0, 0, S);
    bg.addColorStop(0, '#2c3b48'); bg.addColorStop(1, '#16212a');
    g.fillStyle = bg; g.fillRect(0, 0, S, S);
    const cols = 10, rows = 22, cw = S / cols, rh = S / rows;
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const x = col * cw, y = r * rh, lit = rnd() < 0.08;
        g.fillStyle = lit ? '#8fb0c2' : (rnd() < 0.5 ? '#33454f' : '#28373f');
        g.fillRect(x + 1, y + 1, cw - 2, rh - 2);
      }
    }
    g.fillStyle = 'rgba(150,170,182,0.5)';
    for (let i = 0; i <= cols; i++) g.fillRect(i * cw - 0.75, 0, 1.5, S);
    const lb = g.createLinearGradient(0, S * 0.85, 0, S);   // base grime
    lb.addColorStop(0, 'rgba(8,11,14,0.0)'); lb.addColorStop(1, 'rgba(6,9,12,0.6)');
    g.fillStyle = lb; g.fillRect(0, S * 0.85, S, S * 0.15);
    for (let i = 0; i < 4; i++) { const sx = rnd() * S; g.fillStyle = 'rgba(8,11,14,0.12)'; g.fillRect(sx, 0, 1 + rnd() * 2, S); } // weather streaks
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 1);
  return tex;
}

/**
 * Bright procedural sign/poster texture for hoardings + shop signs. White-ish
 * base (so instanceColor sets the dominant hue) with bold colour blocks, dark
 * "text" bars, and a dark frame border (the frame doubles as the dark sample
 * region for hoarding posts via setUvConst).
 */
function makeSignTexture(seed) {
  if (typeof document === 'undefined') return null;
  const S = 256;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const g = c.getContext('2d');
  if (!g) return null;
  const rnd = mulberry32(seed >>> 0);
  // Bollywood film-poster / ad: bright ground, hero faces, bold title bar, credits.
  const hue = ['#ffd23f', '#ff6a3c', '#16b6c9', '#ff3d8b', '#4cc24a'][(rnd() * 5) | 0];
  const bg = g.createLinearGradient(0, 0, 0, S); bg.addColorStop(0, hue); bg.addColorStop(1, '#f3eee2'); g.fillStyle = bg; g.fillRect(0, 0, S, S);
  const fx = S * (0.12 + rnd() * 0.18), fy = S * 0.12, fw = S * 0.4, fh = S * 0.42;
  g.fillStyle = '#caa07a'; g.fillRect(fx, fy, fw, fh);                                  // hero face panel
  g.fillStyle = '#2a211a'; g.fillRect(fx, fy, fw, fh * 0.28);                           // hair
  g.fillStyle = 'rgba(255,255,255,0.18)'; g.fillRect(fx + fw * 0.5, fy + fh * 0.3, fw * 0.45, fh * 0.6);
  g.fillStyle = '#1a1410'; g.fillRect(fx + fw * 0.18, fy + fh * 0.45, fw * 0.14, fh * 0.06); g.fillRect(fx + fw * 0.55, fy + fh * 0.45, fw * 0.14, fh * 0.06);
  g.fillStyle = '#b98a64'; g.fillRect(S * 0.58, fy + fh * 0.1, fw * 0.7, fh * 0.85);     // co-star
  g.fillStyle = '#241c14'; g.fillRect(S * 0.58, fy + fh * 0.1, fw * 0.7, fh * 0.22);
  g.fillStyle = '#c0211a'; g.fillRect(S * 0.06, S * 0.62, S * 0.88, S * 0.16);           // bold title bar
  g.fillStyle = '#ffe14a'; for (let i = 0; i < 4; i++) g.fillRect(S * (0.1 + i * 0.2), S * 0.66, S * 0.13, S * 0.08);
  g.fillStyle = '#23201c'; for (let i = 0; i < 3; i++) g.fillRect(S * 0.1, S * (0.82 + i * 0.05), S * (0.4 + rnd() * 0.4), S * 0.025);  // credits
  for (let i = 0; i < 3; i++) { g.fillStyle = ['#ff5a3c', '#16b6c9', '#4cc24a', '#4f7be0'][(rnd() * 4) | 0]; g.fillRect(rnd() * S * 0.8, S * (0.55 + rnd() * 0.4), S * 0.1, S * 0.04); }
  g.strokeStyle = '#1a1714'; g.lineWidth = 22; g.strokeRect(0, 0, S, S);                 // dark frame (hoarding posts sample this corner via setUvConst)
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Low-poly car (body + dark cabin glass + bumpers + wheels), vertex-colored. */
function makeCarGeometry() {
  const parts = [];
  const body = new THREE.BoxGeometry(1.8, 0.85, 4.0); body.translate(0, 0.58, 0); addColor(body, 0xffffff); parts.push(body);
  const cabin = new THREE.BoxGeometry(1.62, 0.66, 2.05); cabin.translate(0, 1.2, -0.05); addColor(cabin, 0x222e36); parts.push(cabin);
  const bumpF = new THREE.BoxGeometry(1.7, 0.28, 0.3); bumpF.translate(0, 0.42, 2.0); addColor(bumpF, 0x15171a); parts.push(bumpF);
  const bumpB = new THREE.BoxGeometry(1.7, 0.28, 0.3); bumpB.translate(0, 0.42, -2.0); addColor(bumpB, 0x15171a); parts.push(bumpB);
  const wpos = [[-0.95, 0.34, 1.25], [0.95, 0.34, 1.25], [-0.95, 0.34, -1.25], [0.95, 0.34, -1.25]];
  for (let i = 0; i < wpos.length; i++) {
    const w = new THREE.CylinderGeometry(0.34, 0.34, 0.32, 8);
    w.rotateZ(Math.PI / 2); w.translate(wpos[i][0], wpos[i][1], wpos[i][2]);
    addColor(w, 0x0b0b0b); parts.push(w);
  }
  return mergeGeometries(parts, false);
}

/** Red BEST double-decker bus (vertex-colored; no instanceColor tint). */
function makeBusGeometry() {
  const parts = [];
  const RED = 0xb5331f;
  const body = new THREE.BoxGeometry(2.5, 3.4, 11); body.translate(0, 1.95, 0); addColor(body, RED); parts.push(body);
  const roof = new THREE.BoxGeometry(2.46, 0.22, 11); roof.translate(0, 3.75, 0); addColor(roof, 0xd9d4cc); parts.push(roof);
  const skirt = new THREE.BoxGeometry(2.54, 0.5, 11.04); skirt.translate(0, 0.5, 0); addColor(skirt, 0x2a2a2a); parts.push(skirt);
  for (let s = -1; s <= 1; s += 2) {
    const upper = new THREE.BoxGeometry(0.06, 0.7, 9.6); upper.translate(s * 1.26, 2.75, 0); addColor(upper, 0x1d2630); parts.push(upper);
    const lower = new THREE.BoxGeometry(0.06, 0.7, 9.6); lower.translate(s * 1.26, 1.75, 0); addColor(lower, 0x1d2630); parts.push(lower);
  }
  const fw = new THREE.BoxGeometry(2.1, 0.8, 0.06); fw.translate(0, 2.7, 5.53); addColor(fw, 0x1d2630); parts.push(fw);
  const bw = new THREE.BoxGeometry(2.1, 0.8, 0.06); bw.translate(0, 2.7, -5.53); addColor(bw, 0x1d2630); parts.push(bw);
  const wpos = [[-1.05, 0.5, 3.3], [1.05, 0.5, 3.3], [-1.05, 0.5, -3.3], [1.05, 0.5, -3.3]];
  for (let i = 0; i < wpos.length; i++) {
    const w = new THREE.CylinderGeometry(0.5, 0.5, 0.34, 8);
    w.rotateZ(Math.PI / 2); w.translate(wpos[i][0], wpos[i][1], wpos[i][2]);
    addColor(w, 0x0b0b0b); parts.push(w);
  }
  return mergeGeometries(parts, false);
}

/** Auto-rickshaw: 3 wheels, yellow body + black canopy (vertex-colored, no tint). */
function makeRickshawGeometry() {
  const parts = [];
  const Y = 0xf3bf1e, K = 0x161616;
  const body = new THREE.BoxGeometry(1.25, 0.85, 2.1); body.translate(0, 0.62, -0.1); addColor(body, Y); parts.push(body);
  const hood = new THREE.BoxGeometry(1.2, 0.72, 1.5); hood.translate(0, 1.42, -0.25); addColor(hood, K); parts.push(hood);
  const cowl = new THREE.BoxGeometry(0.95, 0.95, 0.7); cowl.translate(0, 0.72, 1.0); addColor(cowl, Y); parts.push(cowl);
  const wsh = new THREE.BoxGeometry(1.0, 0.5, 0.05); wsh.translate(0, 1.18, 0.74); addColor(wsh, 0x20242a); parts.push(wsh);
  const fw = new THREE.CylinderGeometry(0.26, 0.26, 0.16, 8); fw.rotateZ(Math.PI / 2); fw.translate(0, 0.26, 1.02); addColor(fw, K); parts.push(fw);
  for (const sx of [-0.62, 0.62]) {
    const w = new THREE.CylinderGeometry(0.3, 0.3, 0.16, 8); w.rotateZ(Math.PI / 2); w.translate(sx, 0.3, -0.7); addColor(w, K); parts.push(w);
  }
  return mergeGeometries(parts, false);
}

/** Delivery TEMPO (Tata-Ace "chhota hathi" mini-truck): a small blue cab + a
 *  boxy cargo body + chassis/bumper + 4 wheels, vertex-coloured (baked, no tint).
 *  Length runs along +z to match the car/bus/rickshaw convention. */
function makeTempoGeometry() {
  const parts = [];
  const CAB = 0x2f6fb0, CARGO = 0xe6e2d8, LIP = 0xb9b3a6, DK = 0x20242a, BUMP = 0x15171a, K = 0x0b0b0b;
  let g = new THREE.BoxGeometry(1.5, 1.2, 1.4); g.translate(0, 1.0, 1.4); addColor(g, CAB); parts.push(g);        // cab
  g = new THREE.BoxGeometry(1.42, 0.5, 0.06); g.translate(0, 1.35, 2.07); addColor(g, DK); parts.push(g);        // windscreen
  g = new THREE.BoxGeometry(1.7, 1.45, 2.6); g.translate(0, 1.12, -0.5); addColor(g, CARGO); parts.push(g);      // cargo box
  g = new THREE.BoxGeometry(1.74, 0.12, 2.64); g.translate(0, 1.86, -0.5); addColor(g, LIP); parts.push(g);      // cargo lip
  g = new THREE.BoxGeometry(1.5, 0.32, 4.2); g.translate(0, 0.4, 0.1); addColor(g, DK); parts.push(g);           // chassis
  g = new THREE.BoxGeometry(1.5, 0.22, 0.28); g.translate(0, 0.5, 2.22); addColor(g, BUMP); parts.push(g);       // bumper
  const wpos = [[-0.78, 0.32, 1.4], [0.78, 0.32, 1.4], [-0.78, 0.32, -1.2], [0.78, 0.32, -1.2]];
  for (let i = 0; i < wpos.length; i++) { const w = new THREE.CylinderGeometry(0.34, 0.34, 0.28, 8); w.rotateZ(Math.PI / 2); w.translate(wpos[i][0], wpos[i][1], wpos[i][2]); addColor(w, K); parts.push(w); }
  return mergeGeometries(parts, false);
}

/** Roadside hoarding/billboard: textured board (front +Z) on two dark posts
 *  (posts pinned to the texture's dark frame so they don't show sign colour). */
function makeHoardingGeometry() {
  const parts = [];
  const board = new THREE.BoxGeometry(7.0, 3.2, 0.22); board.translate(0, 5.0, 0); parts.push(board); // keeps 0..1 UVs => full sign
  const postL = new THREE.BoxGeometry(0.28, 5.0, 0.28); postL.translate(-2.6, 2.5, -0.12); setUvConst(postL, 0.03, 0.03); parts.push(postL);
  const postR = new THREE.BoxGeometry(0.28, 5.0, 0.28); postR.translate(2.6, 2.5, -0.12); setUvConst(postR, 0.03, 0.03); parts.push(postR);
  return mergeGeometries(parts, false);
}

/** Vendor cart/thela body: wood cart + metal counter + bright goods + canopy
 *  poles + a couple of wheels (vertex-colored; the canopy is a separate mesh). */
function makeStallCartGeometry() {
  const parts = [];
  const cart = new THREE.BoxGeometry(1.8, 0.85, 1.05); cart.translate(0, 0.55, 0); addColor(cart, 0x7a4f2a); parts.push(cart);
  const top = new THREE.BoxGeometry(1.95, 0.12, 1.2); top.translate(0, 1.03, 0); addColor(top, 0x9a948a); parts.push(top);
  const goods = [0xe0b23a, 0xc0392b, 0x2e8b57, 0xdf7a2a];
  for (let i = 0; i < 4; i++) { const gd = new THREE.BoxGeometry(0.3, 0.22, 0.3); gd.translate(-0.6 + i * 0.4, 1.2, (i % 2 ? 0.2 : -0.2)); addColor(gd, goods[i]); parts.push(gd); }
  for (const sx of [-0.85, 0.85]) for (const sz of [-0.5, 0.5]) { const p = new THREE.BoxGeometry(0.06, 1.3, 0.06); p.translate(sx, 1.72, sz); addColor(p, 0x3a342c); parts.push(p); }
  for (const sz of [-0.4, 0.4]) { const w = new THREE.CylinderGeometry(0.28, 0.28, 0.12, 10); w.rotateZ(Math.PI / 2); w.translate(-0.95, 0.28, sz); addColor(w, 0x1a1a1a); parts.push(w); }
  return mergeGeometries(parts, false);
}

/** Vendor stall canopy (slab + front valance) — kept white so instanceColor sets
 *  the bright awning hue. Separate mesh so the cart keeps its baked colours. */
function makeStallCanopyGeometry() {
  const parts = [];
  const top = new THREE.BoxGeometry(2.2, 0.08, 1.45); top.translate(0, 2.38, 0); parts.push(top);
  const frill = new THREE.BoxGeometry(2.25, 0.24, 0.05); frill.translate(0, 2.24, 0.72); parts.push(frill);
  return mergeGeometries(parts, false);
}

/** Tiny perched pigeon (body + neck + head + beak + tail), vertex-colored grey.
 *  Static prop placed on rooftop parapet ledges; feet at y=0, facing +z. */
function makePerchedPigeonGeometry() {
  const parts = [];
  const body = new THREE.SphereGeometry(0.12, 6, 5); body.scale(1, 0.85, 1.5); body.translate(0, 0.12, 0); addColor(body, 0x8a8d96); parts.push(body);
  const neck = new THREE.SphereGeometry(0.06, 5, 4); neck.translate(0, 0.2, 0.1); addColor(neck, 0x9aa0a8); parts.push(neck);
  const head = new THREE.SphereGeometry(0.06, 5, 4); head.translate(0, 0.26, 0.14); addColor(head, 0x7e828b); parts.push(head);
  const beak = new THREE.ConeGeometry(0.02, 0.06, 4); beak.rotateX(Math.PI / 2); beak.translate(0, 0.25, 0.2); addColor(beak, 0xd9a23a); parts.push(beak);
  const tail = new THREE.BoxGeometry(0.1, 0.03, 0.18); tail.translate(0, 0.12, -0.18); addColor(tail, 0x6f737c); parts.push(tail);
  return mergeGeometries(parts, false);
}

/** Promenade bench (slatted wood seat/back + dark legs). */
function makeBenchGeometry() {
  const parts = [];
  for (let s = 0; s < 4; s++) { const slat = new THREE.BoxGeometry(1.6, 0.07, 0.1); slat.translate(0, 0.5, -0.18 + s * 0.12); addColor(slat, 0x8a5a2b); parts.push(slat); }
  for (let s = 0; s < 3; s++) { const slat = new THREE.BoxGeometry(1.6, 0.1, 0.06); slat.translate(0, 0.68 + s * 0.13, -0.24); addColor(slat, 0x8a5a2b); parts.push(slat); }
  const legL = new THREE.BoxGeometry(0.1, 0.5, 0.5); legL.translate(-0.7, 0.25, -0.05); addColor(legL, 0x2c2c2c); parts.push(legL);
  const legR = new THREE.BoxGeometry(0.1, 0.5, 0.5); legR.translate(0.7, 0.25, -0.05); addColor(legR, 0x2c2c2c); parts.push(legR);
  return mergeGeometries(parts, false);
}

/** Traffic signal (pole + head + R/A/G lamps via vertex color). */
function makeSignalGeometry() {
  const pole = new THREE.CylinderGeometry(0.08, 0.08, 4.2, 6); pole.translate(0, 2.1, 0); addColor(pole, 0x2b2e31);
  const head = new THREE.BoxGeometry(0.34, 1.0, 0.26); head.translate(0, 3.95, 0); addColor(head, 0x202327);
  const red = new THREE.BoxGeometry(0.16, 0.16, 0.06); red.translate(0, 4.23, 0.14); addColor(red, 0xff4133);
  const amb = new THREE.BoxGeometry(0.16, 0.16, 0.06); amb.translate(0, 3.95, 0.14); addColor(amb, 0xffc23b);
  const grn = new THREE.BoxGeometry(0.16, 0.16, 0.06); grn.translate(0, 3.67, 0.14); addColor(grn, 0x40d860);
  return mergeGeometries([pole, head, red, amb, grn], false);
}

/** Art Deco lamp: fluted tapered pole + base + twin cross-arm (dark metal). */
function makeLampGeometry() {
  const parts = [];
  const base = new THREE.CylinderGeometry(0.26, 0.34, 0.6, 8); base.translate(0, 0.3, 0); addColor(base, 0x26282c); parts.push(base);
  const pole = new THREE.CylinderGeometry(0.08, 0.16, 5.0, 8); pole.translate(0, 2.9, 0); addColor(pole, 0x2e3034); parts.push(pole);
  const arm = new THREE.BoxGeometry(2.0, 0.1, 0.1); arm.translate(0, 5.2, 0); addColor(arm, 0x2e3034); parts.push(arm);
  return mergeGeometries(parts, false);
}

/** Coconut-palm crown: two tiers of fronds + a coconut cluster (vertex-colored). */
function makePalmCrownGeometry() {
  const parts = [];
  // Four tiers (was two): a short upright inner whorl fills the crown centre and a
  // long steeply-drooping outer tier gives the classic coconut-palm "fountain"
  // silhouette instead of a flat two-tier disc. Still one merged geometry.
  const tiers = [
    { n: 6, ang: 86, len: 2.6, w: 0.44, col: 0x4a9a40 },   // short upright inner fronds
    { n: 6, ang: 96, len: 3.2, w: 0.5, col: 0x3a8f3c },
    { n: 7, ang: 122, len: 3.8, w: 0.56, col: 0x2c7a30 },
    { n: 7, ang: 150, len: 4.4, w: 0.5, col: 0x1f5a24 },   // long drooping outer fronds
  ];
  for (let ti = 0; ti < tiers.length; ti++) {
    const T = tiers[ti];
    for (let k = 0; k < T.n; k++) {
      const p = new THREE.PlaneGeometry(T.w, T.len, 1, 1);
      p.translate(0, T.len * 0.5, 0);
      p.rotateX(T.ang * DEG);
      p.rotateY(k * (Math.PI * 2 / T.n) + (ti % 2 ? Math.PI / T.n : 0));   // stagger alternating tiers
      addColor(p, T.col);
      parts.push(p);
    }
  }
  for (let k = 0; k < 5; k++) {
    const cc = new THREE.SphereGeometry(0.16, 6, 5);
    const a = k * (Math.PI * 2 / 5);
    cc.translate(Math.cos(a) * 0.26, 0.05, Math.sin(a) * 0.26);
    addColor(cc, 0x5a3a1e);
    parts.push(cc);
  }
  return mergeGeometries(parts, false);
}

/** Rooftop water tank: cylinder on a short leg frame (vertex-colored). */
function makeWaterTankGeometry() {
  const parts = [];
  const tank = new THREE.CylinderGeometry(0.95, 0.95, 1.7, 10); tank.translate(0, 1.55, 0); addColor(tank, 0x9fb0b8); parts.push(tank);
  const lid = new THREE.CylinderGeometry(1.02, 1.02, 0.16, 10); lid.translate(0, 2.45, 0); addColor(lid, 0x7d8e96); parts.push(lid);
  for (let s = 0; s < 4; s++) {
    const a = s * Math.PI * 0.5 + Math.PI * 0.25;
    const leg = new THREE.BoxGeometry(0.12, 0.7, 0.12); leg.translate(Math.cos(a) * 0.7, 0.35, Math.sin(a) * 0.7); addColor(leg, 0x4a4a4a); parts.push(leg);
  }
  return mergeGeometries(parts, false);
}

/** Rooftop AC / utility box cluster (vertex-colored). */
function makeACGeometry() {
  const parts = [];
  const b1 = new THREE.BoxGeometry(1.3, 0.7, 0.9); b1.translate(-0.4, 0.35, 0); addColor(b1, 0x9a958a); parts.push(b1);
  const v1 = new THREE.BoxGeometry(1.0, 0.08, 0.6); v1.translate(-0.4, 0.72, 0); addColor(v1, 0x55524c); parts.push(v1);
  const b2 = new THREE.BoxGeometry(0.7, 1.0, 0.7); b2.translate(0.7, 0.5, 0.2); addColor(b2, 0x8c8780); parts.push(b2);
  const b3 = new THREE.BoxGeometry(0.5, 0.5, 0.5); b3.translate(0.5, 0.25, -0.6); addColor(b3, 0xa6a096); parts.push(b3);
  return mergeGeometries(parts, false);
}

/** Rooftop antenna / mast with cross spars (vertex-colored). */
function makeAntennaGeometry() {
  const parts = [];
  const mast = new THREE.CylinderGeometry(0.05, 0.08, 6.0, 5); mast.translate(0, 3.0, 0); addColor(mast, 0x3a3a3e); parts.push(mast);
  for (let s = 0; s < 3; s++) {
    const bar = new THREE.BoxGeometry(1.4 - s * 0.3, 0.06, 0.06); bar.translate(0, 2.0 + s * 1.3, 0); addColor(bar, 0x46464a); parts.push(bar);
  }
  const tip = new THREE.SphereGeometry(0.12, 6, 5); tip.translate(0, 6.0, 0); addColor(tip, 0xd24a3a); parts.push(tip);
  return mergeGeometries(parts, false);
}

/** Parked two-wheeler (scooter): floorboard + leg-shield + seat + cowl + bars +
 *  two wheels + mirror. Body panels kept WHITE so instanceColor sets the scooter
 *  hue; wheels/seat baked dark. Length runs along +z. */
function makeScooterGeometry() {
  const parts = [];
  const W = 0xffffff, DK = 0x17181b, SEAT = 0x202227, MET = 0x9aa0a6;
  let g = new THREE.BoxGeometry(0.32, 0.16, 1.45); g.translate(0, 0.46, 0); addColor(g, W); parts.push(g);            // body/floorboard
  g = new THREE.BoxGeometry(0.3, 0.62, 0.16); g.translate(0, 0.74, 0.6); addColor(g, W); parts.push(g);               // front leg-shield
  g = new THREE.BoxGeometry(0.3, 0.12, 0.62); g.translate(0, 0.8, -0.32); addColor(g, SEAT); parts.push(g);           // seat
  g = new THREE.BoxGeometry(0.34, 0.36, 0.55); g.translate(0, 0.56, -0.5); addColor(g, W); parts.push(g);             // rear cowl
  g = new THREE.CylinderGeometry(0.03, 0.03, 0.5, 6); g.translate(0, 1.02, 0.58); addColor(g, MET); parts.push(g);    // bar post
  g = new THREE.BoxGeometry(0.44, 0.05, 0.05); g.translate(0, 1.24, 0.58); addColor(g, DK); parts.push(g);            // handlebar
  for (const z of [0.62, -0.6]) { const w = new THREE.CylinderGeometry(0.26, 0.26, 0.12, 10); w.rotateZ(Math.PI / 2); w.translate(0, 0.26, z); addColor(w, DK); parts.push(w); }
  g = new THREE.CylinderGeometry(0.015, 0.015, 0.18, 4); g.translate(0.19, 1.34, 0.58); addColor(g, MET); parts.push(g); // mirror stalk
  return mergeGeometries(parts, false);
}

/** Bus shelter (~4.3 m): four posts, a sloped roof, glazed back/side panels, a
 *  slatted bench and an end ad-lightbox. Open side faces +x (yawed per instance). */
function makeBusShelterGeometry() {
  const parts = [];
  const POST = 0x3a3f45, ROOF = 0xccd1d5, GLASS = 0x2a3640, BENCH = 0x5a544c, AD = 0xffffff;
  for (const x of [-1.95, 1.95]) for (const z of [-0.7, 0.7]) { const p = new THREE.BoxGeometry(0.1, 2.4, 0.1); p.translate(x, 1.2, z); addColor(p, POST); parts.push(p); }
  let g = new THREE.BoxGeometry(4.3, 0.12, 1.85); g.translate(0, 2.46, 0); addColor(g, ROOF); parts.push(g);          // roof
  g = new THREE.BoxGeometry(4.0, 1.6, 0.06); g.translate(0, 1.25, -0.8); addColor(g, GLASS); parts.push(g);           // back glass
  for (const x of [-2.02, 2.02]) { g = new THREE.BoxGeometry(0.06, 1.6, 1.5); g.translate(x, 1.25, 0); addColor(g, GLASS); parts.push(g); }  // side glass
  g = new THREE.BoxGeometry(3.4, 0.1, 0.42); g.translate(0, 0.52, -0.42); addColor(g, BENCH); parts.push(g);          // bench seat
  for (const x of [-1.4, 0, 1.4]) { const l = new THREE.BoxGeometry(0.1, 0.5, 0.42); l.translate(x, 0.27, -0.42); addColor(l, POST); parts.push(l); }
  g = new THREE.BoxGeometry(0.12, 1.7, 1.2); g.translate(2.16, 1.25, 0); addColor(g, AD); parts.push(g);              // end ad lightbox
  return mergeGeometries(parts, false);
}

/** Twin segregated dustbins (wet/dry) on a frame — green + blue municipal bins. */
function makeDustbinGeometry() {
  const parts = [];
  const FRAME = 0x3a3f45, GREEN = 0x2f6b53, BLUE = 0x2a5fa0;
  let g = new THREE.BoxGeometry(1.3, 0.08, 0.5); g.translate(0, 1.02, 0); addColor(g, FRAME); parts.push(g);
  for (const x of [-0.62, 0.62]) { g = new THREE.CylinderGeometry(0.04, 0.04, 1.0, 6); g.translate(x, 0.5, 0); addColor(g, FRAME); parts.push(g); }
  const bin = (cx, col) => { let b = new THREE.CylinderGeometry(0.24, 0.2, 0.62, 8); b.translate(cx, 0.66, 0); addColor(b, col); parts.push(b); b = new THREE.CylinderGeometry(0.26, 0.26, 0.07, 8); b.translate(cx, 0.99, 0); addColor(b, col); parts.push(b); };
  bin(-0.34, GREEN); bin(0.34, BLUE);
  return mergeGeometries(parts, false);
}

/** Roadside electrical feeder pillar (junction box) + louvers + top meter cabinet. */
function makeJunctionBoxGeometry() {
  const parts = [];
  const BODY = 0x6b7d6a, DK = 0x2b2e2a, MET = 0x9aa0a6;
  let g = new THREE.BoxGeometry(0.9, 1.5, 0.6); g.translate(0, 0.81, 0); addColor(g, BODY); parts.push(g);
  for (let i = 0; i < 4; i++) { g = new THREE.BoxGeometry(0.7, 0.04, 0.02); g.translate(0, 0.55 + i * 0.22, 0.31); addColor(g, DK); parts.push(g); }
  g = new THREE.BoxGeometry(0.52, 0.4, 0.42); g.translate(0.12, 1.76, 0); addColor(g, MET); parts.push(g);
  g = new THREE.BoxGeometry(1.0, 0.12, 0.7); g.translate(0, 0.06, 0); addColor(g, DK); parts.push(g);
  return mergeGeometries(parts, false);
}

/** Flowering GULMOHAR shade tree: tapered trunk + a broad umbrella canopy of
 *  squashed leaf clumps capped with bright orange-red flower clusters. Merged into
 *  one vertex-coloured geometry (1 instanced draw); variety via per-instance xform. */
function makeFloweringTreeGeometry() {
  const parts = [];
  const BARK = 0x5b4632, LEAF = 0x2f6e2c, LEAF2 = 0x3c8233, FLOWER = 0xe4562c;
  const th = 5.4;
  let t = new THREE.CylinderGeometry(0.14, 0.34, th, 6); t.translate(0, th / 2, 0); addColor(t, BARK); parts.push(t);
  // a couple of low forking branches
  for (const a of [0.7, 2.4, 4.3]) { const br = new THREE.CylinderGeometry(0.06, 0.12, 1.6, 5); br.rotateZ(0.7); br.rotateY(a); br.translate(Math.cos(a) * 0.5, th - 0.8, Math.sin(a) * 0.5); addColor(br, BARK); parts.push(br); }
  // umbrella canopy (flat-topped, wide — the gulmohar silhouette)
  const crown = [[0, th + 0.5, 0, 2.7], [-1.6, th + 0.05, 0.7, 1.8], [1.5, th + 0.15, -0.6, 1.7], [0.3, th + 0.25, 1.5, 1.6], [-0.7, th + 0.2, -1.4, 1.5]];
  for (let i = 0; i < crown.length; i++) { const c = crown[i]; const ic = new THREE.IcosahedronGeometry(c[3], 0); ic.scale(1.25, 0.62, 1.25); ic.translate(c[0], c[1], c[2]); addColor(ic, i % 2 ? LEAF2 : LEAF); parts.push(ic); }
  // bright flower caps riding the canopy top
  for (const c of [[0, th + 1.4, 0, 0.7], [-1.3, th + 0.9, 0.5, 0.5], [1.2, th + 1.0, -0.4, 0.5], [0.2, th + 1.0, 1.2, 0.45]]) { const fl = new THREE.IcosahedronGeometry(c[3], 0); fl.scale(1.2, 0.5, 1.2); fl.translate(c[0], c[1], c[2]); addColor(fl, FLOWER); parts.push(fl); }
  return mergeGeometries(parts, false);
}

/** Landmark crown: stepped setback caps + a spire (vertex-colored glass/metal). */
function makeLandmarkCrownGeometry() {
  const parts = [];
  const s1 = new THREE.BoxGeometry(0.74, 3.0, 0.74); s1.translate(0, 1.5, 0); addColor(s1, 0x33454f); parts.push(s1);
  const s2 = new THREE.BoxGeometry(0.5, 2.4, 0.5); s2.translate(0, 4.2, 0); addColor(s2, 0x3c5663); parts.push(s2);
  const spire = new THREE.CylinderGeometry(0.03, 0.16, 4.0, 6); spire.translate(0, 7.4, 0); addColor(spire, 0x6b7c86); parts.push(spire);
  const beacon = new THREE.SphereGeometry(0.16, 6, 5); beacon.translate(0, 9.5, 0); addColor(beacon, 0xff5a3a); parts.push(beacon);
  return mergeGeometries(parts, false);
}

/** Stepped ART DECO roof crown — a central ziggurat (3 diminishing tiers) capped
 *  by a vertical fin + two flanking step blocks: the quintessential "Queen's
 *  Necklace" Marine Drive rooftop. UNIT x/z footprint (scaled to a fraction of the
 *  building per instance); base at y=0 (the parapet line). Baked near-WHITE so the
 *  per-instance instanceColor (the building's own cream/pastel) sets the hue, with
 *  subtle step shading for readability. All boxes -> guarded merge is a no-op. */
function makeArtDecoCrownGeometry() {
  const parts = [];
  let g = new THREE.BoxGeometry(1.0, 0.5, 1.0); g.translate(0, 0.25, 0); parts.push(addColor(g, 0xf0f0f0));   // base tier
  g = new THREE.BoxGeometry(0.66, 0.5, 0.66); g.translate(0, 0.72, 0); parts.push(addColor(g, 0xffffff));      // mid tier
  g = new THREE.BoxGeometry(0.4, 0.46, 0.4); g.translate(0, 1.16, 0); parts.push(addColor(g, 0xe4e4e4));       // top tier
  g = new THREE.BoxGeometry(0.14, 1.0, 0.5); g.translate(0, 1.7, 0); parts.push(addColor(g, 0xd6d6d6));        // central Art-Deco fin
  for (const sz of [-1, 1]) { g = new THREE.BoxGeometry(0.28, 0.36, 0.2); g.translate(0, 0.68, sz * 0.34); parts.push(addColor(g, 0xfafafa)); } // flanking step blocks
  return mergeGeometries(parts, false);
}

/** Oriented, vertex-coloured strut (cylinder) between two points. Build-time only
 *  (allocates its own scratch — never called per frame). */
function makeStrut(ax, ay, az, bx, by, bz, r, hex) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-3;
  const g = new THREE.CylinderGeometry(r, r, len, 5); g.translate(0, len / 2, 0);
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / len, dy / len, dz / len));
  g.applyQuaternion(q); g.translate(ax, ay, az);
  return addColor(g, hex);
}

/** Rooftop SATELLITE DISH on a short mount (bowl + LNB arm + pole), vertex-colored.
 *  Tiny prop scattered on rooftops (the ubiquitous Mumbai dish forest). */
function makeSatelliteDishGeometry() {
  const parts = [];
  const MNT = 0x6f7378, DISH = 0xeae6dc, ARM = 0x55585c;
  let g = new THREE.BoxGeometry(0.32, 0.16, 0.32); g.translate(0, 0.08, 0); addColor(g, MNT); parts.push(g);
  g = new THREE.CylinderGeometry(0.045, 0.055, 0.5, 6); g.translate(0, 0.4, 0); addColor(g, MNT); parts.push(g);
  // dish bowl: an open truncated cone tilted up toward the sky
  const dish = new THREE.CylinderGeometry(0.46, 0.08, 0.18, 14, 1, true); dish.rotateX(-0.85); dish.translate(0, 0.66, 0.05); addColor(dish, DISH); parts.push(dish);
  // LNB feed arm + head reaching into the bowl focus
  g = new THREE.CylinderGeometry(0.016, 0.016, 0.44, 4); g.rotateX(-0.85); g.translate(0, 0.74, 0.32); addColor(g, ARM); parts.push(g);
  g = new THREE.BoxGeometry(0.08, 0.08, 0.12); g.translate(0, 0.86, 0.45); addColor(g, ARM); parts.push(g);
  return mergeGeometries(parts, false);
}

/** Rooftop MUMTY (stair/lift head hut) with a slab roof, parapet lip + door —
 *  the little roof-access box that breaks up an otherwise bare roofline. */
function makeMumtyGeometry() {
  const parts = [];
  const WALL = 0xcfc7b6, ROOF = 0x9a958a, DOOR = 0x382f26;
  let g = new THREE.BoxGeometry(2.2, 2.4, 2.0); g.translate(0, 1.2, 0); addColor(g, WALL); parts.push(g);
  g = new THREE.BoxGeometry(2.5, 0.18, 2.3); g.translate(0, 2.45, 0); addColor(g, ROOF); parts.push(g);
  g = new THREE.BoxGeometry(2.36, 0.22, 2.16); g.translate(0, 2.6, 0); addColor(g, WALL); parts.push(g);      // parapet lip
  g = new THREE.BoxGeometry(0.8, 1.5, 0.08); g.translate(0, 0.75, 1.02); addColor(g, DOOR); parts.push(g);    // door
  g = new THREE.BoxGeometry(1.4, 0.5, 0.06); g.translate(0, 1.9, 1.02); addColor(g, 0x4a5258); parts.push(g); // vent louver
  return mergeGeometries(parts, false);
}

/** CONSTRUCTION TOWER CRANE (mast + cab + jib + counter-jib + counterweight +
 *  pendant tie-bars + hoist cable + hook + jib-tip light), vertex-colored
 *  construction-yellow. Tall + far; one instanced draw, distance-faded. */
function makeTowerCraneGeometry() {
  const parts = [];
  const Y = 0xf2b21e, GR = 0x474b51, RED = 0xd23b2e, CW = 0x3a3e44, DK = 0x222528;
  const H = 44;                                   // mast height (m)
  let g = new THREE.BoxGeometry(1.3, H, 1.3); g.translate(0, H / 2, 0); addColor(g, Y); parts.push(g);
  for (let k = 1; k <= 6; k++) {                  // lattice bands + alternating diagonal braces
    const by = H * (k / 7);
    const band = new THREE.BoxGeometry(1.5, 0.16, 1.5); band.translate(0, by, 0); addColor(band, GR); parts.push(band);
    const di = new THREE.BoxGeometry(0.14, 1.9, 0.14); di.rotateX((k % 2 ? 1 : -1) * 0.62); di.translate(0, by - H / 14, 0.66); addColor(di, GR); parts.push(di);
  }
  g = new THREE.BoxGeometry(1.7, 1.0, 1.7); g.translate(0, H + 0.5, 0); addColor(g, GR); parts.push(g);        // slewing platform
  g = new THREE.BoxGeometry(1.7, 1.7, 1.9); g.translate(0, H + 1.7, 1.0); addColor(g, Y); parts.push(g);       // operator cab
  const apexY = H + 9;
  parts.push(makeStrut(0, H + 1, 0, 0, apexY, 0, 0.22, Y));                                                    // apex tower
  const JL = 34, jy = H + 1.4;                                                                                 // working jib (+x)
  g = new THREE.BoxGeometry(JL, 0.7, 0.7); g.translate(JL / 2, jy, 0); addColor(g, Y); parts.push(g);
  g = new THREE.BoxGeometry(JL, 0.12, 0.12); g.translate(JL / 2, jy + 0.7, 0); addColor(g, GR); parts.push(g);
  for (let k = 1; k <= 7; k++) { const dx = JL * (k / 8); parts.push(makeStrut(dx, jy + 0.6, 0, dx - JL / 8, jy, 0, 0.05, GR)); }
  const CL = 12, cy = H + 1.4;                                                                                 // counter-jib (-x)
  g = new THREE.BoxGeometry(CL, 0.8, 1.1); g.translate(-CL / 2, cy, 0); addColor(g, Y); parts.push(g);
  g = new THREE.BoxGeometry(2.4, 2.0, 2.2); g.translate(-CL + 0.8, cy - 0.4, 0); addColor(g, CW); parts.push(g); // counterweight
  parts.push(makeStrut(0, apexY, 0, JL * 0.66, jy + 0.35, 0, 0.06, GR));                                        // pendant tie-bars
  parts.push(makeStrut(0, apexY, 0, JL, jy + 0.35, 0, 0.06, GR));
  parts.push(makeStrut(0, apexY, 0, -CL + 1.2, cy + 0.4, 0, 0.06, GR));
  const hx = JL * 0.62;                                                                                         // trolley + hoist + hook
  g = new THREE.BoxGeometry(0.6, 0.4, 0.8); g.translate(hx, jy - 0.4, 0); addColor(g, GR); parts.push(g);
  parts.push(makeStrut(hx, jy - 0.5, 0, hx, jy - 13, 0, 0.05, DK));
  g = new THREE.BoxGeometry(0.5, 0.6, 0.5); g.translate(hx, jy - 13.4, 0); addColor(g, DK); parts.push(g);
  g = new THREE.SphereGeometry(0.35, 6, 5); g.translate(JL, jy + 0.3, 0); addColor(g, RED); parts.push(g);      // jib-tip aviation light
  return mergeGeometries(parts, false);
}

// Bright sari/clothing palette for the strung balcony laundry (baked per garment).
const LAUNDRY_PAL = [
  0xff5a3c, 0xffd23f, 0x16b6c9, 0x4cc24a, 0xff3d8b, 0x4f7be0, 0xff8a2b,
  0xe23c3c, 0xf0f0f0, 0x9b6cff, 0x2e9e54, 0xe0a52a, 0xcfd3da, 0x37c0a8,
];
/** A LAUNDRY LINE: a thin cord with a row of hanging garments, baked with two
 *  custom attributes — aCol (per-garment colour) and aSway (0 at the cord, →1 at
 *  the hem) — so a shared vertex shader can flutter only the hems in the breeze.
 *  Everything is vertex-coloured (zero texture cost); one instanced draw. */
function makeLaundryStrandGeometry(seed) {
  const rnd = mulberry32((seed >>> 0) || 7);
  const parts = [];
  const L = 5.2, dropMax = 1.15;
  const paint = (g, hex) => {
    const n = g.attributes.position.count; const c = new THREE.Color(hex);
    const col = new Float32Array(n * 3), sw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b;
      sw[i] = Math.max(0, Math.min(1, -g.attributes.position.getY(i) / dropMax));
    }
    g.setAttribute('aCol', new THREE.BufferAttribute(col, 3));
    g.setAttribute('aSway', new THREE.BufferAttribute(sw, 1));
    return g;
  };
  let g = new THREE.BoxGeometry(0.035, 0.035, L); g.translate(0, 0, 0); parts.push(paint(g, 0x4a4a44)); // cord
  const n = 6;
  for (let i = 0; i < n; i++) {
    const z = -L * 0.5 + (i + 0.7) * (L / (n + 0.4));
    const gw = 0.46 + rnd() * 0.38, gh = 0.5 + rnd() * 0.6;
    const pg = new THREE.PlaneGeometry(gw, gh); pg.rotateY(Math.PI / 2);   // face ±x, width along z
    pg.translate(0, -gh * 0.5 - 0.04, z);
    parts.push(paint(pg, LAUNDRY_PAL[(rnd() * LAUNDRY_PAL.length) | 0]));
  }
  return mergeGeometries(parts, false);
}

/** Rooftop SOLAR WATER HEATER — a tilted evacuated-tube panel + a horizontal
 *  storage tank on a short frame: the ubiquitous Indian terrace fixture. Merged
 *  vertex-coloured geometry (all indexed boxes/cylinders -> guarded no-op). */
function makeSolarHeaterGeometry() {
  const parts = [];
  const FRAME = 0x6f7378, TANK = 0xdfe3e6, TUBE = 0x1b3a6b, DK = 0x2b2f34;
  const panel = new THREE.BoxGeometry(2.3, 0.1, 1.5); panel.rotateX(-0.5); panel.translate(0, 0.74, 0.06); addColor(panel, TUBE); parts.push(panel);
  for (let i = 0; i < 6; i++) { const t = new THREE.BoxGeometry(2.3, 0.05, 0.07); t.rotateX(-0.5); t.translate(0, 0.82, -0.5 + i * 0.2); addColor(t, DK); parts.push(t); }  // tube ridges
  const tank = new THREE.CylinderGeometry(0.34, 0.34, 2.4, 10); tank.rotateZ(Math.PI / 2); tank.translate(0, 1.22, -0.52); addColor(tank, TANK); parts.push(tank);
  for (const sx of [-1, 1]) { const cap = new THREE.CylinderGeometry(0.35, 0.35, 0.08, 10); cap.rotateZ(Math.PI / 2); cap.translate(sx * 1.18, 1.22, -0.52); addColor(cap, FRAME); parts.push(cap); }
  for (const sx of [-1, 1]) for (const sz of [-0.5, 0.62]) { const l = new THREE.BoxGeometry(0.08, 0.74, 0.08); l.translate(sx * 1.05, 0.37, sz); addColor(l, FRAME); parts.push(l); }
  return mergeGeometries(parts, false);
}

/** Rooftop / terrace POTTED PLANT (clay pot + soil + leafy clumps) baked into one
 *  vertex-coloured geometry. Cylinder pot + icosahedron foliage => the guarded
 *  merge normalises the mixed index state (it exists for exactly this case). */
function makeRoofPlantGeometry() {
  const parts = [];
  const CLAY = 0xb1794c, SOIL = 0x3a2a1c, LEAF = 0x3c7a34, LEAF2 = 0x539a4a;
  const pot = new THREE.CylinderGeometry(0.26, 0.2, 0.42, 8); pot.translate(0, 0.21, 0); addColor(pot, CLAY); parts.push(pot);
  const rim = new THREE.CylinderGeometry(0.28, 0.26, 0.08, 8); rim.translate(0, 0.42, 0); addColor(rim, CLAY); parts.push(rim);
  const soil = new THREE.CylinderGeometry(0.23, 0.23, 0.05, 8); soil.translate(0, 0.44, 0); addColor(soil, SOIL); parts.push(soil);
  const clumps = [[0, 0.74, 0, 0.34], [-0.2, 0.62, 0.12, 0.22], [0.18, 0.64, -0.12, 0.2], [0.05, 0.86, 0.02, 0.18]];
  for (let i = 0; i < clumps.length; i++) { const c = clumps[i]; const ic = new THREE.IcosahedronGeometry(c[3], 0); ic.scale(1.05, 0.92, 1.05); ic.translate(c[0], c[1], c[2]); addColor(ic, i % 2 ? LEAF2 : LEAF); parts.push(ic); }
  return mergeGeometries(parts, false);
}

/** Pedestrian FOOT-OVER-BRIDGE (skywalk) spanning Marine Drive: a covered deck +
 *  side parapets + a roof canopy on posts + support columns + a flight of steps at
 *  each end. Local x runs promenade(0) -> city(L). Vertex-coloured; one instanced
 *  draw covers all spans. */
function makeFootbridgeGeometry(L) {
  const parts = [];
  const DECK = 0xc4bfb4, RAIL = 0x9aa0a6, STEP = 0xb8b2a6, COLU = 0xcac4b8, ROOF = 0x93a3ba, PICK = 0x6f767e;
  const deckY = 6.2, deckTh = 0.4, deckW = 2.6;
  parts.push(addColor(new THREE.BoxGeometry(L, deckTh, deckW).translate(L / 2, deckY, 0), DECK));
  for (const sz of [-1, 1]) parts.push(addColor(new THREE.BoxGeometry(L, 1.0, 0.12).translate(L / 2, deckY + 0.6, sz * (deckW / 2 - 0.06)), RAIL));
  parts.push(addColor(new THREE.BoxGeometry(L + 0.4, 0.14, deckW + 0.6).translate(L / 2, deckY + 2.5, 0), ROOF));
  for (let x = 1.2; x <= L - 1; x += 3.2) for (const sz of [-1, 1]) parts.push(addColor(new THREE.BoxGeometry(0.1, 2.4, 0.1).translate(x, deckY + 1.3, sz * (deckW / 2 - 0.08)), PICK));
  for (const x of [0.7, L * 0.5, L - 0.7]) parts.push(addColor(new THREE.BoxGeometry(0.5, deckY, 0.5).translate(x, deckY / 2, 0), COLU));
  const stN = 11;
  for (const end of [0, 1]) {
    const dir = end === 0 ? -1 : 1, x0 = end === 0 ? 0 : L;
    for (let s = 0; s < stN; s++) {
      const sy = deckY - (s + 1) * (deckY / stN);
      const sx = x0 + dir * (0.55 + s * 0.6);
      parts.push(addColor(new THREE.BoxGeometry(0.72, 0.16, deckW).translate(sx, sy, 0), STEP));
    }
  }
  return mergeGeometries(parts, false);
}

/** City-side PEDESTRIAN GUARDRAIL segment (painted steel) — two posts + two rails
 *  + pickets over `len` along z. Vertex-coloured; instanced along the road's city
 *  edge to channel pedestrians (the Marine Drive look). */
function makeGuardrailGeometry(len) {
  const parts = [];
  const RAIL = 0x2f6ea0, CAP = 0xedeeec, PICK = 0x356f9f;
  for (const z of [-len / 2, len / 2]) {
    parts.push(addColor(new THREE.BoxGeometry(0.08, 1.0, 0.08).translate(0, 0.5, z), RAIL));
    parts.push(addColor(new THREE.BoxGeometry(0.13, 0.1, 0.13).translate(0, 1.02, z), CAP));
  }
  for (const y of [0.45, 0.85]) parts.push(addColor(new THREE.BoxGeometry(0.05, 0.07, len).translate(0, y, 0), RAIL));
  for (let z = -len / 2 + 0.45; z < len / 2; z += 0.5) parts.push(addColor(new THREE.BoxGeometry(0.04, 0.42, 0.04).translate(0, 0.66, z), PICK));
  return mergeGeometries(parts, false);
}

// ---- inner-grid vehicle variety (forward = +z to match the fleet convention) ----

/** CYCLE-RICKSHAW (pedal trishaw): a front bicycle (single wheel + handlebar +
 *  saddle) towing a rear two-wheel passenger bench under a folded hood. Forward
 *  = +z. Vertex-coloured (baked, no tint); one merged geometry -> one instanced draw. */
function makeCycleRickshawGeometry() {
  const parts = [];
  const FR = 0x394049, SEAT = 0x7a1f1f, HOOD = 0x16181c, K = 0x0b0b0b, MET = 0x9aa0a6, BODY = 0x2f6b53;
  let g = new THREE.BoxGeometry(1.1, 0.5, 1.2); g.translate(0, 0.95, -0.45); addColor(g, BODY); parts.push(g);   // passenger cabin (rear)
  g = new THREE.BoxGeometry(1.06, 0.5, 0.16); g.translate(0, 1.12, -1.02); addColor(g, SEAT); parts.push(g);     // backrest
  g = new THREE.BoxGeometry(1.1, 0.12, 1.2); g.translate(0, 0.7, -0.45); addColor(g, SEAT); parts.push(g);       // seat base
  g = new THREE.BoxGeometry(1.16, 0.5, 0.9); g.translate(0, 1.55, -0.6); addColor(g, HOOD); parts.push(g);       // folded hood
  g = new THREE.BoxGeometry(0.9, 0.12, 2.4); g.translate(0, 0.5, 0.0); addColor(g, FR); parts.push(g);           // chassis
  g = new THREE.CylinderGeometry(0.04, 0.04, 0.7, 6); g.rotateX(0.3); g.translate(0, 0.98, 0.7); addColor(g, FR); parts.push(g);   // seat post
  g = new THREE.BoxGeometry(0.32, 0.1, 0.4); g.translate(0, 1.22, 0.62); addColor(g, K); parts.push(g);          // saddle
  g = new THREE.CylinderGeometry(0.03, 0.03, 0.78, 5); g.rotateZ(Math.PI / 2); g.translate(0, 1.35, 1.18); addColor(g, MET); parts.push(g);  // handlebar
  g = new THREE.CylinderGeometry(0.03, 0.03, 0.6, 5); g.rotateX(0.5); g.translate(0, 1.08, 1.05); addColor(g, FR); parts.push(g);            // steering column
  let w = new THREE.CylinderGeometry(0.4, 0.4, 0.1, 12); w.rotateZ(Math.PI / 2); w.translate(0, 0.4, 1.15); addColor(w, K); parts.push(w);   // front wheel
  for (const sx of [-0.5, 0.5]) { w = new THREE.CylinderGeometry(0.42, 0.42, 0.1, 12); w.rotateZ(Math.PI / 2); w.translate(sx, 0.42, -0.6); addColor(w, K); parts.push(w); }  // rear wheels
  return mergeGeometries(parts, false);
}

/** WATER TANKER truck: a stub cab (+z) towing a horizontal cylindrical tank on a
 *  chassis with six wheels. Forward = +z. Vertex-coloured (baked). */
function makeWaterTankerGeometry() {
  const parts = [];
  const CAB = 0x2f6fb0, TANK = 0xcfd6da, BAND = 0x8a9096, CH = 0x20242a, BUMP = 0x15171a, K = 0x0b0b0b;
  let g = new THREE.BoxGeometry(2.2, 2.0, 1.8); g.translate(0, 1.5, 2.6); addColor(g, CAB); parts.push(g);       // cab
  g = new THREE.BoxGeometry(2.0, 0.7, 0.06); g.translate(0, 2.0, 3.52); addColor(g, 0x20242a); parts.push(g);    // windscreen
  const tank = new THREE.CylinderGeometry(1.25, 1.25, 5.2, 14); tank.rotateX(Math.PI / 2); tank.translate(0, 1.7, -1.2); addColor(tank, TANK); parts.push(tank);
  for (const z of [0.4, -1.2, -2.8]) { const b = new THREE.CylinderGeometry(1.28, 1.28, 0.12, 14); b.rotateX(Math.PI / 2); b.translate(0, 1.7, z); addColor(b, BAND); parts.push(b); }  // tank bands
  g = new THREE.BoxGeometry(2.0, 0.4, 8.4); g.translate(0, 0.6, 0); addColor(g, CH); parts.push(g);              // chassis
  g = new THREE.BoxGeometry(2.1, 0.3, 0.3); g.translate(0, 0.7, 4.0); addColor(g, BUMP); parts.push(g);          // bumper
  for (const z of [3.0, -0.6, -2.2]) for (const sx of [-1.0, 1.0]) { const w = new THREE.CylinderGeometry(0.5, 0.5, 0.34, 10); w.rotateZ(Math.PI / 2); w.translate(sx, 0.5, z); addColor(w, K); parts.push(w); }
  return mergeGeometries(parts, false);
}

/** AMBULANCE / emergency van: white box body (+z cab), red side stripe + cross,
 *  a roof light bar (red/blue), bumper + four wheels. Forward = +z. Vertex-coloured. */
function makeAmbulanceGeometry() {
  const parts = [];
  const BODY = 0xf2f2f0, CAB = 0xe9e9e9, GLASS = 0x222e36, RED = 0xd23b2e, BLUE = 0x2f6fb0, BUMP = 0x15171a, K = 0x0b0b0b;
  let g = new THREE.BoxGeometry(2.1, 2.1, 3.4); g.translate(0, 1.5, -0.7); addColor(g, BODY); parts.push(g);     // box body (rear)
  g = new THREE.BoxGeometry(2.0, 1.5, 1.7); g.translate(0, 1.2, 1.9); addColor(g, CAB); parts.push(g);           // cab (front +z)
  g = new THREE.BoxGeometry(1.9, 0.7, 0.06); g.translate(0, 1.6, 2.76); addColor(g, GLASS); parts.push(g);       // windscreen
  for (const sx of [-1.06, 1.06]) { g = new THREE.BoxGeometry(0.05, 0.8, 1.4); g.translate(sx, 1.2, 1.9); addColor(g, GLASS); parts.push(g); }  // cab side windows
  for (const sx of [-1.07, 1.07]) {
    g = new THREE.BoxGeometry(0.04, 0.34, 3.2); g.translate(sx, 1.32, -0.7); addColor(g, RED); parts.push(g);    // side stripe
    g = new THREE.BoxGeometry(0.03, 0.5, 0.16); g.translate(sx, 1.78, -0.7); addColor(g, RED); parts.push(g);    // cross vertical
    g = new THREE.BoxGeometry(0.03, 0.16, 0.5); g.translate(sx, 1.78, -0.7); addColor(g, RED); parts.push(g);    // cross horizontal
  }
  g = new THREE.BoxGeometry(1.1, 0.18, 0.4); g.translate(0, 2.65, 0.5); addColor(g, 0x202327); parts.push(g);    // roof light bar
  g = new THREE.BoxGeometry(0.5, 0.16, 0.36); g.translate(-0.28, 2.66, 0.5); addColor(g, RED); parts.push(g);
  g = new THREE.BoxGeometry(0.5, 0.16, 0.36); g.translate(0.28, 2.66, 0.5); addColor(g, BLUE); parts.push(g);
  g = new THREE.BoxGeometry(2.0, 0.3, 0.3); g.translate(0, 0.6, 2.78); addColor(g, BUMP); parts.push(g);         // front bumper
  for (const p of [[-0.95, 0.42, 1.5], [0.95, 0.42, 1.5], [-0.95, 0.42, -1.5], [0.95, 0.42, -1.5]]) { const w = new THREE.CylinderGeometry(0.42, 0.42, 0.32, 10); w.rotateZ(Math.PI / 2); w.translate(p[0], p[1], p[2]); addColor(w, K); parts.push(w); }
  return mergeGeometries(parts, false);
}

/** HANDCART / thela (hand-pulled cart): a wooden flatbed of stacked goods on two
 *  large wheels with a pull handle reaching +z (forward). Vertex-coloured. */
function makeThelaGeometry() {
  const parts = [];
  const WOOD = 0x7a4f2a, RAIL = 0x5b3a1e, K = 0x1a1a1a, MET = 0x6a6a6a;
  const goods = [0xe0b23a, 0xc0392b, 0x2e8b57, 0xdf7a2a, 0x4f7be0];
  let g = new THREE.BoxGeometry(1.3, 0.16, 2.0); g.translate(0, 0.7, -0.2); addColor(g, WOOD); parts.push(g);    // bed
  for (const sx of [-0.62, 0.62]) { g = new THREE.BoxGeometry(0.06, 0.22, 2.0); g.translate(sx, 0.85, -0.2); addColor(g, RAIL); parts.push(g); }
  g = new THREE.BoxGeometry(1.2, 0.22, 0.06); g.translate(0, 0.85, -1.16); addColor(g, RAIL); parts.push(g);
  for (let i = 0; i < 5; i++) { g = new THREE.BoxGeometry(0.3, 0.34, 0.34); g.translate(-0.5 + (i % 3) * 0.5, 1.0, -0.8 + Math.floor(i / 3) * 0.6); addColor(g, goods[i]); parts.push(g); }
  for (const sx of [-0.45, 0.45]) { g = new THREE.CylinderGeometry(0.04, 0.04, 1.5, 5); g.rotateX(Math.PI / 2); g.translate(sx, 0.78, 1.4); addColor(g, MET); parts.push(g); }  // handle arms
  g = new THREE.CylinderGeometry(0.04, 0.04, 0.9, 5); g.rotateZ(Math.PI / 2); g.translate(0, 0.78, 2.1); addColor(g, MET); parts.push(g);  // grip bar
  for (const sx of [-0.66, 0.66]) { const w = new THREE.CylinderGeometry(0.45, 0.45, 0.1, 12); w.rotateZ(Math.PI / 2); w.translate(sx, 0.45, -0.2); addColor(w, K); parts.push(w); }
  return mergeGeometries(parts, false);
}

// ---- inner-grid street infrastructure (vertex-coloured; one instanced draw each) ----

/** Modern cobra-head STREET LIGHT: a tapered pole + an arm arcing over the road
 *  (+x) carrying a lamp housing. Vertex-coloured (no light/emissive -> daytime).
 *  Base at y=0; per-instance yaw points the arm over the carriageway. */
function makeStreetLightGeometry() {
  const parts = [];
  const POLE = 0x4a4f55, ARM = 0x40454b, HEAD = 0x2b2e31, LENS = 0xdfe6ea;
  const H = 7.2;
  let g = new THREE.CylinderGeometry(0.12, 0.2, H, 8); g.translate(0, H / 2, 0); addColor(g, POLE); parts.push(g);
  g = new THREE.CylinderGeometry(0.28, 0.34, 0.4, 8); g.translate(0, 0.2, 0); addColor(g, HEAD); parts.push(g);          // base
  g = new THREE.BoxGeometry(0.95, 0.1, 0.1); g.translate(0.45, H - 0.08, 0); addColor(g, ARM); parts.push(g);            // arm seg 1
  g = new THREE.BoxGeometry(0.95, 0.1, 0.1); g.rotateZ(-0.32); g.translate(1.28, H + 0.06, 0); addColor(g, ARM); parts.push(g);  // arm seg 2
  g = new THREE.BoxGeometry(0.72, 0.18, 0.32); g.translate(1.95, H - 0.04, 0); addColor(g, HEAD); parts.push(g);         // lamp housing
  g = new THREE.BoxGeometry(0.5, 0.06, 0.24); g.translate(1.95, H - 0.16, 0); addColor(g, LENS); parts.push(g);          // lens
  return mergeGeometries(parts, false);
}

/** Road DIVIDER / median curb segment (1 unit long along local z, scale to length):
 *  a low kerb with a soil bed on top — planters ride above it. Vertex-coloured. */
function makeMedianCurbGeometry() {
  const parts = [];
  const KERB = 0xb8b2a6, SOIL = 0x4a3a28;
  let g = new THREE.BoxGeometry(0.6, 0.3, 1.0); g.translate(0, 0.15, 0); addColor(g, KERB); parts.push(g);
  g = new THREE.BoxGeometry(0.44, 0.1, 1.0); g.translate(0, 0.33, 0); addColor(g, SOIL); parts.push(g);
  return mergeGeometries(parts, false);
}

/** Ground-floor SHOP unit body (frontage runs along local z; faces +x toward the
 *  street): a dark stone plinth, recessed display glazing, two light side piers, a
 *  counter with goods. Vertex-coloured neutral (subtle instanceColor weathering ok).
 *  Scale local z by the bay frontage. */
function makeShopBodyGeometry() {
  const parts = [];
  const PLINTH = 0x4a443c, WALL = 0xcfc7b6, GLASS = 0x20242a, PIER = 0xded7c8, GOODS = 0xe0b23a;
  const H = 3.0;
  let g = new THREE.BoxGeometry(0.5, 0.5, 1.0); g.translate(0.05, 0.25, 0); addColor(g, PLINTH); parts.push(g);          // base plinth
  g = new THREE.BoxGeometry(0.3, H, 1.0); g.translate(-0.16, H / 2, 0); addColor(g, WALL); parts.push(g);                // back wall
  g = new THREE.BoxGeometry(0.16, H - 0.9, 0.86); g.translate(0.12, (H - 0.9) / 2 + 0.55, 0); addColor(g, GLASS); parts.push(g);  // display glazing
  for (const sz of [-0.5, 0.5]) { g = new THREE.BoxGeometry(0.34, H, 0.12); g.translate(0.04, H / 2, sz); addColor(g, PIER); parts.push(g); }  // side piers
  g = new THREE.BoxGeometry(0.22, 0.12, 0.9); g.translate(0.1, 0.62, 0); addColor(g, 0x9a948a); parts.push(g);           // counter slab
  for (let i = 0; i < 3; i++) { g = new THREE.BoxGeometry(0.18, 0.2, 0.18); g.translate(0.12, 0.78, -0.3 + i * 0.3); addColor(g, GOODS); parts.push(g); }  // goods
  return mergeGeometries(parts, false);
}

/** Ground-floor SHOP signboard + sloped awning (frontage along local z; protrudes
 *  +x over the street). Kept WHITE so instanceColor sets the bright hue (reuses the
 *  shop awning material). Scale local z by the bay frontage. */
function makeShopSignAwningGeometry() {
  const parts = [];
  const H = 3.0;
  let g = new THREE.BoxGeometry(0.14, 0.62, 1.0); g.translate(0.18, H - 0.3, 0); parts.push(g);            // signboard band
  g = new THREE.BoxGeometry(0.95, 0.07, 1.04); g.rotateZ(-0.32); g.translate(0.55, H - 0.98, 0); parts.push(g);   // sloped awning
  g = new THREE.BoxGeometry(0.16, 0.2, 1.04); g.translate(0.96, H - 1.22, 0); parts.push(g);              // awning front valance
  return mergeGeometries(parts, false);
}

// ---------------------------------------------------------------------------
export function buildCity(scene, ctx) {
  const root = (ctx && ctx.group) || scene;
  const rng = (ctx && ctx.rng) || Math.random;
  const sample = (ctx && ctx.terrainSampler) || groundY;
  const QM = (ctx && ctx.qualityManager) || {};
  const params = QM.params || {};
  const tier = params.tier || 'medium';
  const aniso = Math.max(1, params.anisotropy || 4);
  const cfg = cityConfig(tier);
  const registerObstacle = (ctx && ctx.registerObstacle) || function () {};
  const addUpdater = (ctx && typeof ctx.addUpdater === 'function') ? ctx.addUpdater : null;

  const promW = MUMBAI.promenadeWidth;
  const roadW = MUMBAI.roadWidth;
  const landH = MUMBAI.landHeight;
  const ch = ZONES.chowpatty;
  const skyZ0 = ZONES.skyline.zMin;   // -300
  const skyZ1 = ZONES.skyline.zMax;   // 430
  const HALF = (ctx && ctx.worldHalfSize) || MUMBAI.worldHalfSize;
  const roadCenterX = (z) => coastlineX(z) + promW + roadW * 0.5;

  // ----- Reusable build-time scratch -----
  const _M = new THREE.Matrix4();
  const _Q = new THREE.Quaternion();
  const _P = new THREE.Vector3();
  const _S = new THREE.Vector3(1, 1, 1);
  const _COL = new THREE.Color();
  const _UP = new THREE.Vector3(0, 1, 0);
  const WHITE = new THREE.Color(0xffffff);

  // Independent deterministic stream for per-instance VARIETY tints (palms, trees).
  // Kept separate from `rng` so adding variety never perturbs the seeded placement
  // of every building / prop / vehicle drawn downstream from the shared stream.
  const varRng = mulberry32(0x7A1B3D);

  // Subtle per-instance WEATHERING hex (multiplies the baked vertex colours via
  // instanceColor) so otherwise-identical instanced clutter reads as individually
  // weathered units rather than clones. Drawn from varRng -> never perturbs the
  // seeded placement stream; adds ~0 cost (instanceColor) + 0 texture memory.
  const _wc = new THREE.Color();
  const weatherHex = (spread = 0.14, warm = 0) => {
    const v = 1 - spread * 0.5 + varRng() * spread;
    const w = warm * (varRng() - 0.5);
    _wc.setRGB(Math.min(1, v * (1 + w)), Math.min(1, v), Math.min(1, v * (1 - w)));
    return _wc.getHex();
  };

  // ---- ROUND 2 URBAN-FABRIC VARIETY ----------------------------------------
  // A dedicated cosmetic RNG stream so this round's per-instance variety (building
  // + vehicle weathering tints) never perturbs EITHER the seeded placement stream
  // `rng` OR the earlier variety stream `varRng` — all prior placement is preserved
  // bit-for-bit; these add only instanceColor variety (0 new draw calls, 0 texture
  // memory) so otherwise clone-y instances read as individually weathered units.
  const r2 = mulberry32(0x5EED2A);
  const _r2c = new THREE.Color();
  // Per-instance weathering hex that MULTIPLIES a baked/palette colour (keeps hue,
  // varies brightness + a touch of warmth) — for building bodies + vehicle bodies.
  const r2tint = (hex, spread = 0.14, warm = 0) => {
    _r2c.setHex(hex);
    const v = 1 - spread * 0.5 + r2() * spread;
    const w = warm * (r2() - 0.5);
    _r2c.setRGB(Math.min(1, _r2c.r * v * (1 + w)), Math.min(1, _r2c.g * v), Math.min(1, _r2c.b * v * (1 - w)));
    return _r2c.getHex();
  };
  // Near-white grime hex (multiplies a vertex-coloured vehicle so its baked livery
  // survives but each unit looks individually dusty/sun-faded).
  const r2weather = (spread = 0.1, warm = 0.03) => r2tint(0xffffff, spread, warm);

  // Vertex-shader-animated materials (laundry sway, …) ticked once per frame by a
  // single shared-uTime updater (zero per-frame allocation).
  const myTimeMats = [];

  // Fade registry: meshes whose far instances are culled by camera distance.
  const faders = [];
  const registerFader = (mesh, n) => {
    const baseMat = new Float32Array(n * 16);
    const bx = new Float32Array(n), bz = new Float32Array(n);
    const vis = new Uint8Array(n); vis.fill(1);
    const m = new THREE.Matrix4();
    for (let i = 0; i < n; i++) {
      mesh.getMatrixAt(i, m);
      baseMat.set(m.elements, i * 16);
      bx[i] = m.elements[12]; bz[i] = m.elements[14];
    }
    faders.push({ mesh, n, baseMat, bx, bz, vis });
  };

  // =========================================================================
  // TEXTURES + SHARED MATERIALS + BASE GEOMETRIES
  //  - MASONRY bodies (Art Deco row + concrete towers) use the shared CC0
  //    photographic FACADE material (one singleton); a PER-INSTANCE aUvScale
  //    attribute (injected via onBeforeCompile) tiles it ~1 floor / 3 m so the
  //    photo reads at a consistent size on tall AND short buildings.
  //  - GLASS towers + landmarks keep a reflective curtain-wall look that catches
  //    scene.environment (low roughness + metalness) — NO masonry photo on them.
  //  - 3D trim (fins/eyebrows/parapets) + concrete rooftop tanks use the shared
  //    CC0 CONCRETE material; instanceColor tints keep the Art Deco palette.
  // =========================================================================
  const FLOOR_M = 3.0;
  // RICH procedural PBR (albedo + derived normal + roughness + baked AO, generated
  // once, tier-scaled res, memory-budgeted). instanceColor tints each building.
  const facadeMat = MumbaiPBR.facade();     // detailed window-grid masonry facade
  const concreteMat = MumbaiPBR.concrete(); // board-formed concrete (trim + tanks + towers)
  const marbleMat = MumbaiPBR.marble();     // polished stone cladding (a 3rd tower flavour)
  const decoMat = facadeMat;                 // Art Deco bodies
  const towerMatB = facadeMat;               // masonry towers
  const towerMatC = marbleMat;               // stone-clad towers
  const trimMat = concreteMat;               // fins / eyebrows / parapets / cornices (instanceColor-tinted)

  // Shader upgrades (per-instance UV tiling + detail-normal + box-AO/grime + a
  // HIGH/ULTRA height-cavity). Installed once per material; meshes lacking an
  // aUvScale attribute fall back to 1x tiling safely.
  installPbrUpgrades(facadeMat, { uvScaleAttr: true, boxAO: true, detail: true, parallax: true });
  installPbrUpgrades(concreteMat, { uvScaleAttr: true, boxAO: false, detail: true, parallax: true });
  installPbrUpgrades(marbleMat, { uvScaleAttr: true, boxAO: false, detail: true, detailStrength: 0.3, parallax: true });
  // Distinct building ARCHETYPES so towers differ in style, not just tint:
  // modern blue-glass curtain wall, mid-century brise-soleil concrete, colonial stone.
  const glassCurtainMat = MumbaiPBR.glassCurtain();
  const briseMat = MumbaiPBR.briseSoleil();
  const colonialMat = MumbaiPBR.colonial();
  installPbrUpgrades(glassCurtainMat, { uvScaleAttr: true, boxAO: false, detail: true, parallax: false });
  installPbrUpgrades(briseMat, { uvScaleAttr: true, boxAO: true, detail: true, parallax: true });
  installPbrUpgrades(colonialMat, { uvScaleAttr: true, boxAO: true, detail: true, parallax: true });
  // Tiles (whole numbers) for an instance of world width w / height h. An optional
  // per-building floor height `fm` jitters the vertical tile count so neighbours
  // read as different storey heights (cheap facade variety; no extra textures/draws).
  const tilesFor = (w, h, fm) => { const F = fm || FLOOR_M; return [Math.max(1, Math.round(w / F)), Math.max(1, Math.round(h / F))]; };

  // Glass towers + landmark towers stay procedural + reflective (no masonry).
  const glassTex = makeWindowTexture('glass', 0x51B3);
  const landTex = makeWindowTexture('landmark', 0x9F44);
  for (const t of [glassTex, landTex]) { if (t) t.anisotropy = aniso; }
  // HIGH/ULTRA: slicker, more reflective curtain walls that catch the sky/sun IBL.
  const glassRich = (tier === 'high' || tier === 'ultra');
  const towerMatA = new THREE.MeshStandardMaterial({ color: 0xffffff, map: glassTex || null, roughness: glassRich ? 0.12 : 0.18, metalness: glassRich ? 0.6 : 0.5, envMapIntensity: glassRich ? 1.6 : 1.15 });
  const landMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: landTex || null, roughness: glassRich ? 0.1 : 0.13, metalness: glassRich ? 0.7 : 0.62, envMapIntensity: glassRich ? 1.75 : 1.2 });
  const vcMat = (rough, metal) => new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: rough, metalness: metal });

  // Masonry bodies keep natural 0..1 UVs; tiling is per-instance via aUvScale.
  const decoGeom = new RoundedBoxGeometry(1, 1, 1, 3, 0.085); decoGeom.translate(0, 0.5, 0);
  const towerGeom = new THREE.BoxGeometry(1, 1, 1); towerGeom.translate(0, 0.5, 0);                 // glass towers + landmarks (unit UV)
  const towerGeomMasonry = new THREE.BoxGeometry(1, 1, 1); towerGeomMasonry.translate(0, 0.5, 0);   // masonry towers (per-instance UV)
  const towerGeomStone = new THREE.BoxGeometry(1, 1, 1); towerGeomStone.translate(0, 0.5, 0);        // brise-soleil towers (own per-instance UV)
  const towerGeomGlass2 = new THREE.BoxGeometry(1, 1, 1); towerGeomGlass2.translate(0, 0.5, 0);      // blue-glass curtain wall (own per-instance UV)
  const towerGeomColonial = new THREE.BoxGeometry(1, 1, 1); towerGeomColonial.translate(0, 0.5, 0);  // colonial stone (own per-instance UV)
  const boxCentered = new THREE.BoxGeometry(1, 1, 1);   // fins + balcony slabs + base bands + shop signs (centered)
  const crownGeom = (() => {
    const a = new THREE.BoxGeometry(1, 0.5, 1); a.translate(0, 0.25, 0);     // wide parapet
    const b = new THREE.BoxGeometry(0.7, 0.5, 0.7); b.translate(0, 0.7, 0);  // stepped cap
    return mergeGeometries([a, b], false);
  })();

  // Street-dressing shared materials + geometries (light; one InstancedMesh per type).
  const signTex = makeSignTexture(0x5161); if (signTex) signTex.anisotropy = aniso;
  const signMat = new THREE.MeshStandardMaterial({ color: 0xffffff, map: signTex || null, roughness: 0.55, metalness: 0.05 }); // hoardings + shop signs
  const shopMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.58, metalness: 0.04 });                        // awnings + shop base bands (instanceColor)
  const awningGeom = new THREE.BoxGeometry(1.5, 0.09, 1); awningGeom.rotateZ(14 * DEG);  // x=protrusion (slopes down to street), z=frontage (scaled per shop)
  const hoardingGeom = makeHoardingGeometry();

  // =========================================================================
  // 1 + 2. BUILDINGS — Art Deco front row + skyline towers + landmarks
  // =========================================================================
  const deco = [], towersA = [], towersB = [], towersC = [], towersD = [], landmarks = [];
  const STONE_PAL = [0xe7ddc8, 0xd9cdb2, 0xeae6da, 0xd2c6ac, 0xe0d4bc, 0xcfc3a6, 0xe4dcc6, 0xd8cdb6, 0xece4d2];   // stone-clad tower tints (Round 2: +3)
  const MAX_BLD = 760;

  const onBeachOrSea = (x, z, by) => (by < landH * 0.62) || (Math.hypot(x - ch.x, z - ch.z) < ch.r * 0.55);

  for (let row = 0; row < cfg.frontRows; row++) {
    for (let z = skyZ0; z <= skyZ1; z += cfg.frontStepZ) {
      const cz = z + (rng() - 0.5) * cfg.frontStepZ * 0.3;
      const depth = 14 + rng() * 7;
      const wz = cfg.frontStepZ * 0.82;
      const westFace = cityStartX(cz) + 2 + row * (depth + 6);
      const cx = westFace + depth * 0.5;
      const by = sample(cx, cz);
      if (onBeachOrSea(cx, cz, by)) continue;
      const h = (15 + rng() * 12) * (row === 0 ? 1.0 : 1.18);
      deco.push({ cx, cz, by, depth, wz, h, fm: 2.7 + rng() * 0.8, crownH: 0.7 + rng() * 1.3, color: DECO_PAL[Math.floor(rng() * DECO_PAL.length)] });
      if (deco.length >= MAX_BLD) break;
    }
  }

  for (let z = skyZ0; z <= skyZ1; z += cfg.towerStep) {
    for (let x = -50; x <= cfg.towerMaxX; x += cfg.towerStep) {
      let cz = z + (rng() - 0.5) * cfg.towerStep * 0.5;
      let cx = x + (rng() - 0.5) * cfg.towerStep * 0.5;
      // Nudge towers out of the inner-street corridors so they line the kerb
      // instead of blocking the carriageway (clearance covers the widest footprint).
      { const nud = pushOffInnerRoad(cx, cz, INNER.roadHalf + 13.5); cx = nud[0]; cz = nud[1]; }
      if (cx < cityStartX(cz) + 26) continue;
      const by = sample(cx, cz);
      if (by < landH * 0.55) continue;
      const depth = 14 + rng() * 12, wz = 14 + rng() * 12;
      const h = 24 + Math.pow(rng(), 1.6) * (cfg.towerHeightMax - 24);
      const pick = rng();
      if (pick < 0.3) towersA.push({ cx, cz, by, depth, wz, h, fm: 3.5 + rng() * 1.0, color: GLASS_PAL[Math.floor(rng() * GLASS_PAL.length)] });        // blue-glass curtain wall
      else if (pick < 0.55) towersB.push({ cx, cz, by, depth, wz, h, fm: 2.7 + rng() * 0.8, color: CONC_PAL[Math.floor(rng() * CONC_PAL.length)] });    // masonry facade
      else if (pick < 0.8) towersC.push({ cx, cz, by, depth, wz, h, fm: 3.4 + rng() * 0.8, color: CONC_PAL[Math.floor(rng() * CONC_PAL.length)] });     // mid-century brise-soleil
      else towersD.push({ cx, cz, by, depth, wz, h, fm: 3.2 + rng() * 0.9, color: STONE_PAL[Math.floor(rng() * STONE_PAL.length)] });                   // colonial stone
      if (towersA.length + towersB.length + towersC.length + towersD.length >= MAX_BLD) break;
    }
    if (towersA.length + towersB.length + towersC.length + towersD.length >= MAX_BLD) break;
  }

  // A few recognizable landmark towers spread through the deeper skyline.
  for (let i = 0; i < cfg.landmarks; i++) {
    const cz = skyZ0 + (i + 0.5) / cfg.landmarks * (skyZ1 - skyZ0) + (rng() - 0.5) * 40;
    const cx = 120 + rng() * Math.min(180, Math.max(40, cfg.towerMaxX - 130));
    const by = sample(cx, cz);
    const depth = 20 + rng() * 8, wz = 20 + rng() * 8;
    const h = 78 + rng() * (cfg.towerHeightMax * 0.5 + 20);
    landmarks.push({ cx, cz, by, depth, wz, h, color: LAND_PAL[Math.floor(rng() * LAND_PAL.length)] });
  }

  // --- Art Deco front row: bodies + stepped parapets + (MEDIUM+) fins/balconies ---
  const decoMesh = new THREE.InstancedMesh(decoGeom, decoMat, Math.max(1, deco.length));
  const parapetMesh = new THREE.InstancedMesh(crownGeom, trimMat, Math.max(1, deco.length));
  decoMesh.name = 'mumbai-deco'; parapetMesh.name = 'mumbai-deco-parapet';
  decoMesh.frustumCulled = false; parapetMesh.frustumCulled = false;
  decoMesh.castShadow = cfg.frontDecoShadow; decoMesh.receiveShadow = false;
  parapetMesh.castShadow = false; parapetMesh.receiveShadow = false;
  const decoUv = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, deco.length) * 2), 2);
  decoGeom.setAttribute('aUvScale', decoUv);  // per-instance facade tiling (~1 floor)

  const fins = [], balconies = [], shopBases = [], awnings = [], shopSigns = [], acUnits = [], roofCrowns = [];
  const acOn = (tier !== 'low');   // window AC boxes: MEDIUM+ now (relaxed A54 floor)
  for (let i = 0; i < deco.length; i++) {
    const b = deco[i];
    _P.set(b.cx, b.by - 0.3, b.cz); _Q.identity(); _S.set(b.depth, b.h + 0.3, b.wz);
    _M.compose(_P, _Q, _S); decoMesh.setMatrixAt(i, _M);
    _COL.setHex(r2tint(b.color, 0.13, 0.05)); decoMesh.setColorAt(i, _COL);  // per-building weathering (instanceColor; 0 draws)
    { const t = tilesFor(b.wz, b.h, b.fm); decoUv.setXY(i, t[0], t[1]); }
    _P.set(b.cx, b.by + b.h, b.cz); _S.set(b.depth + 0.8, b.crownH || 1.0, b.wz + 0.8);  // varied roofline crown height
    _M.compose(_P, _Q, _S); parapetMesh.setMatrixAt(i, _M);
    _COL.setHex(b.color); _COL.lerp(WHITE, 0.5); parapetMesh.setColorAt(i, _COL);  // lighter: tints the concrete base toward Art Deco cream
    registerObstacle({ type: 'aabb', x0: b.cx - b.depth / 2, x1: b.cx + b.depth / 2, z0: b.cz - b.wz / 2, z1: b.cz + b.wz / 2, top: b.by + b.h });

    if (cfg.frontDetail) {
      const westX = b.cx - b.depth / 2;
      const finCol = new THREE.Color(b.color).lerp(WHITE, 0.35).getHex();
      const balCol = new THREE.Color(b.color).lerp(WHITE, 0.55).getHex();
      for (const oz of [-b.wz * 0.34, 0, b.wz * 0.34]) {
        fins.push({ x: westX - 0.25, y: b.by + b.h * 0.5, z: b.cz + oz, sx: 0.5, sy: b.h, sz: 0.3, color: finCol });
      }
      for (const fr of [0.34, 0.6, 0.84]) {
        balconies.push({ x: westX - 0.3, y: b.by + b.h * fr, z: b.cz, sx: 0.7, sy: 0.22, sz: b.wz * 0.92, color: balCol });
      }
      // Art Deco roof mast/fin on roughly half the buildings (skyline variety).
      // (rng consumption is identical to the original so downstream placement is unchanged.)
      const hasMast = rng() < 0.5;
      if (hasMast) { const my = 3.0 + rng() * 3.5; fins.push({ x: westX + 0.3, y: b.by + b.h + my * 0.5, z: b.cz, sx: 0.6, sy: my, sz: 0.6, color: new THREE.Color(b.color).lerp(WHITE, 0.3).getHex() }); }
      // Stepped Art-Deco roof crown on a varied subset of the mast-FREE buildings,
      // so each roofline reads distinctly (flat parapet / fin mast / stepped ziggurat)
      // instead of one uniform cap — the iconic varied "Queen's Necklace" skyline.
      // Decided on the separate varRng stream so it never perturbs seeded placement.
      else if (varRng() < 0.6) {
        const ch2 = b.crownH || 1.0;
        roofCrowns.push({ x: b.cx, y: b.by + b.h + ch2 * 0.85, z: b.cz, sx: b.depth * 0.42, sy: 1.0 + varRng() * 0.85, sz: b.wz * 0.42, yaw: 0, color: new THREE.Color(b.color).lerp(WHITE, 0.42 + varRng() * 0.12).getHex() });
      }
      // Window AC units protruding from the sea facade (HIGH/ULTRA only).
      if (acOn) for (const fr of [0.45, 0.62, 0.78]) if (rng() < 0.6) acUnits.push({ x: westX - 0.35, y: b.by + b.h * fr, z: b.cz + (rng() - 0.5) * b.wz * 0.55, sx: 0.7, sy: 0.5, sz: 0.7, color: 0xbab7ae });
      // Lively commercial ground floor: coloured base band (every shop) + awning + sign (some).
      shopBases.push({ x: westX - 0.16, y: b.by + 1.5, z: b.cz, sx: 0.32, sy: 2.8, sz: b.wz * 0.96, yaw: 0, color: new THREE.Color(SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)]).lerp(WHITE, 0.22).getHex() });
      if (rng() < cfg.shopFrac) {
        awnings.push({ x: westX - 0.7, y: b.by + 3.0, z: b.cz, sx: 1, sy: 1, sz: b.wz * 0.78, yaw: 0, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
        shopSigns.push({ x: westX - 0.1, y: b.by + 3.65, z: b.cz, sx: 0.12, sy: 0.8, sz: b.wz * 0.5, yaw: 0, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
      }
    }
  }
  decoMesh.instanceMatrix.needsUpdate = true; if (decoMesh.instanceColor) decoMesh.instanceColor.needsUpdate = true;
  decoUv.needsUpdate = true;
  parapetMesh.instanceMatrix.needsUpdate = true; if (parapetMesh.instanceColor) parapetMesh.instanceColor.needsUpdate = true;
  root.add(decoMesh); root.add(parapetMesh);

  const buildProps = (list, geom, mat, name, faded) => {
    if (!list.length) return;
    const mesh = new THREE.InstancedMesh(geom, mat, list.length);
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      _Q.setFromAxisAngle(_UP, it.yaw || 0);
      _P.set(it.x, it.y, it.z); _S.set(it.sx, it.sy, it.sz);
      _M.compose(_P, _Q, _S); mesh.setMatrixAt(i, _M);
      if (it.color != null) { _COL.setHex(it.color); mesh.setColorAt(i, _COL); }
    }
    mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    root.add(mesh);
    if (faded) registerFader(mesh, list.length);
    return mesh;
  };
  buildProps(fins, boxCentered, trimMat, 'mumbai-deco-fins', false);
  buildProps(balconies, boxCentered, trimMat, 'mumbai-deco-balconies', false);
  buildProps(shopBases, boxCentered, shopMat, 'mumbai-shop-base', true);     // coloured shopfront base bands
  buildProps(awnings, awningGeom, shopMat, 'mumbai-awnings', true);          // bright sloped awnings
  buildProps(shopSigns, boxCentered, signMat, 'mumbai-shop-signs', true);    // small bright shop signboards
  const acMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, metalness: 0.12 });
  buildProps(acUnits, boxCentered, acMat, 'mumbai-window-ac', true);         // window AC boxes (MEDIUM+)
  // Stepped Art-Deco roof crowns on the varied front-row subset (one instanced
  // draw, vertex-coloured + per-instance building tint, distance-faded). Breaks
  // the uniform parapet roofline -> richer skyline silhouette; ~0 texture memory.
  // (Empty on LOW -> guard avoids allocating an unused geometry/material.)
  if (roofCrowns.length) buildProps(roofCrowns, makeArtDecoCrownGeometry(), vcMat(0.74, 0.04), 'mumbai-deco-roofcrowns', true);

  // =========================================================================
  // 1b. FRONT-ROW FINE DETAIL (MEDIUM+) — textured ground-floor SHOPFRONTS,
  // corner QUOINS, projecting STRING COURSES and balcony RAILINGS. All instanced
  // (one draw call each), distance-faded with the rest of the city.
  // =========================================================================
  if (tier !== 'low' && deco.length) {
    // ground-floor shopfront band: a sea-facing plane, tiled ~1 shop / 4.5 m
    const shopfrontMat = MumbaiPBR.shopfront();
    installPbrUpgrades(shopfrontMat, { uvScaleAttr: true, boxAO: false, detail: true, parallax: true });
    shopfrontMat.polygonOffset = true; shopfrontMat.polygonOffsetFactor = -1.0; shopfrontMat.polygonOffsetUnits = -1.0;
    const sfGeom = new THREE.PlaneGeometry(1, 1); sfGeom.rotateY(-Math.PI / 2);
    const sfUv = new THREE.InstancedBufferAttribute(new Float32Array(deco.length * 2), 2); sfGeom.setAttribute('aUvScale', sfUv);
    const sfMesh = new THREE.InstancedMesh(sfGeom, shopfrontMat, deco.length);
    sfMesh.name = 'mumbai-shopfronts'; sfMesh.frustumCulled = false; sfMesh.castShadow = false;

    const quoins = [], courses = [];
    for (let i = 0; i < deco.length; i++) {
      const b = deco[i]; const westX = b.cx - b.depth / 2;
      _Q.identity(); _P.set(westX - 0.05, b.by + 1.75, b.cz); _S.set(1, 3.5, b.wz * 0.98); _M.compose(_P, _Q, _S); sfMesh.setMatrixAt(i, _M);
      sfUv.setXY(i, Math.max(1, Math.round(b.wz / 4.5)), 1);
      for (const sz of [-1, 1]) quoins.push({ x: westX, y: b.by + (b.h + 0.4) * 0.5, z: b.cz + sz * (b.wz / 2 - 0.3), sx: 0.55, sy: b.h + 0.4, sz: 0.55, color: new THREE.Color(b.color).lerp(WHITE, 0.5).getHex() });
      for (const fr of [0.34, 0.67]) courses.push({ x: westX + 0.05, y: b.by + b.h * fr, z: b.cz, sx: 0.5, sy: 0.32, sz: b.wz + 0.5, color: new THREE.Color(b.color).lerp(WHITE, 0.3).getHex() });
    }
    sfMesh.instanceMatrix.needsUpdate = true; sfUv.needsUpdate = true;
    root.add(sfMesh); registerFader(sfMesh, deco.length);
    buildProps(quoins, boxCentered, marbleMat, 'mumbai-quoins', true);           // light stone corner quoins
    buildProps(courses, boxCentered, trimMat, 'mumbai-string-courses', true);    // projecting floor mouldings

    if (balconies.length) {
      const rp = [];
      const top = new THREE.BoxGeometry(0.06, 0.06, 1); top.translate(0, 0.52, 0); addColor(top, 0x33363c); rp.push(top);
      const mid = new THREE.BoxGeometry(0.05, 0.05, 1); mid.translate(0, 0.28, 0); addColor(mid, 0x44474d); rp.push(mid);
      for (let i = -2; i <= 2; i++) { const p = new THREE.BoxGeometry(0.05, 0.55, 0.05); p.translate(0, 0.28, i * 0.22); addColor(p, 0x33363c); rp.push(p); }
      const railGeo = mergeGeometries(rp, false);
      const brMesh = new THREE.InstancedMesh(railGeo, vcMat(0.55, 0.4), balconies.length);
      brMesh.name = 'mumbai-balcony-rails'; brMesh.frustumCulled = false; brMesh.castShadow = false;
      for (let i = 0; i < balconies.length; i++) { const b = balconies[i]; _Q.identity(); _P.set(b.x - 0.32, b.y + 0.11, b.z); _S.set(1, 1, b.sz); _M.compose(_P, _Q, _S); brMesh.setMatrixAt(i, _M); }
      brMesh.instanceMatrix.needsUpdate = true;
      root.add(brMesh); registerFader(brMesh, balconies.length);
    }
  }

  // =========================================================================
  // 1c. HANGING LAUNDRY — strung balcony washing lines on the sea-facing Art-Deco
  // walls (the quintessential Mumbai sight). ONE instanced draw of a merged
  // multi-coloured strand; a shared vertex shader flutters only the hems (aSway)
  // off a single uTime uniform (zero per-frame alloc). All vertex-coloured — adds
  // ~0 texture memory — so it ships from MEDIUM up; distance-faded with the city.
  // =========================================================================
  if (tier !== 'low' && deco.length) {
    const laundryMat = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */`
        attribute vec3 aCol; attribute float aSway; attribute float aPhase;
        uniform float uTime; varying vec3 vCol; varying float vSh;
        void main() {
          vec3 p = position;
          float w = sin(uTime * 2.3 + aPhase + p.z * 1.4) * 0.15 * aSway;   // breeze billow
          p.x += w;
          p.y -= abs(w) * 0.18 * aSway;                                     // hem lifts as it swings
          vCol = aCol; vSh = 0.80 + 0.20 * (1.0 - aSway);
          gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(p, 1.0);
        }
      `,
      fragmentShader: /* glsl */`varying vec3 vCol; varying float vSh; void main(){ gl_FragColor = vec4(vCol * vSh, 1.0); }`,
      side: THREE.DoubleSide, fog: false,
    });
    const strands = [];
    const lFrac = tier === 'medium' ? 0.42 : tier === 'high' ? 0.6 : 0.72;
    for (let i = 0; i < deco.length; i++) {
      if (rng() > lFrac) continue;
      const b = deco[i]; const westX = b.cx - b.depth / 2;
      const n = 1 + (rng() < 0.5 ? 1 : 0);
      for (let k = 0; k < n; k++) {
        const fr = 0.3 + rng() * 0.5;
        strands.push({ x: westX - 0.55 - rng() * 0.45, y: b.by + b.h * fr, z: b.cz + (rng() - 0.5) * b.wz * 0.5, yaw: (rng() - 0.5) * 0.3, s: 0.9 + rng() * 0.4, phase: rng() * 6.28318 });
      }
    }
    if (strands.length) {
      const lgeo = makeLaundryStrandGeometry(0x1A77 + deco.length);
      const aPhase = new THREE.InstancedBufferAttribute(new Float32Array(strands.length), 1);
      lgeo.setAttribute('aPhase', aPhase);
      const lmesh = new THREE.InstancedMesh(lgeo, laundryMat, strands.length);
      lmesh.name = 'mumbai-laundry'; lmesh.frustumCulled = false; lmesh.castShadow = false;
      for (let i = 0; i < strands.length; i++) {
        const s = strands[i];
        _Q.setFromAxisAngle(_UP, s.yaw); _P.set(s.x, s.y, s.z); _S.set(s.s, s.s, s.s);
        _M.compose(_P, _Q, _S); lmesh.setMatrixAt(i, _M); aPhase.setX(i, s.phase);
      }
      lmesh.instanceMatrix.needsUpdate = true; aPhase.needsUpdate = true;
      root.add(lmesh); registerFader(lmesh, strands.length);
      myTimeMats.push(laundryMat);
    }
  }

  // --- Towers + landmarks (faded by distance) ---
  const buildBldgMesh = (list, geom, mat, name, opts) => {
    const mesh = new THREE.InstancedMesh(geom, mat, Math.max(1, list.length));
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false;
    let uvAttr = null;
    if (opts && opts.uvScale) {  // per-instance facade tiling for masonry towers
      uvAttr = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(1, list.length) * 2), 2);
      geom.setAttribute('aUvScale', uvAttr);
    }
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      _P.set(b.cx, b.by - 0.4, b.cz); _Q.identity(); _S.set(b.depth, b.h + 0.4, b.wz);
      _M.compose(_P, _Q, _S); mesh.setMatrixAt(i, _M);
      _COL.setHex(r2tint(b.color, 0.15, 0.05)); mesh.setColorAt(i, _COL);  // per-tower weathering (instanceColor; 0 draws)
      if (uvAttr) { const t = tilesFor((b.depth + b.wz) * 0.5, b.h, b.fm); uvAttr.setXY(i, t[0], t[1]); }
      registerObstacle({ type: 'aabb', x0: b.cx - b.depth / 2, x1: b.cx + b.depth / 2, z0: b.cz - b.wz / 2, z1: b.cz + b.wz / 2, top: b.by + b.h });
    }
    mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    if (uvAttr) uvAttr.needsUpdate = true;
    root.add(mesh);
    if (opts && opts.fade && list.length) registerFader(mesh, list.length);
    return mesh;
  };
  buildBldgMesh(towersA, towerGeomGlass2, glassCurtainMat, 'mumbai-towers-glasswall', { fade: true, uvScale: true }); // BLUE-GLASS curtain wall
  buildBldgMesh(towersB, towerGeomMasonry, facadeMat, 'mumbai-towers-masonry', { fade: true, uvScale: true });        // MASONRY facade
  buildBldgMesh(towersC, towerGeomStone, briseMat, 'mumbai-towers-brise', { fade: true, uvScale: true });             // BRISE-SOLEIL concrete
  buildBldgMesh(towersD, towerGeomColonial, colonialMat, 'mumbai-towers-colonial', { fade: true, uvScale: true });    // COLONIAL stone
  buildBldgMesh(landmarks, towerGeom, landMat, 'mumbai-landmarks', { fade: true });                                   // GLASS landmark towers

  // Landmark crowns/spires (sit on landmark tops; fade with them).
  if (landmarks.length) {
    const crownLM = new THREE.InstancedMesh(makeLandmarkCrownGeometry(), vcMat(0.4, 0.4), landmarks.length);
    crownLM.name = 'mumbai-landmark-crowns'; crownLM.frustumCulled = false; crownLM.castShadow = false;
    for (let i = 0; i < landmarks.length; i++) {
      const b = landmarks[i];
      const s = Math.min(b.depth, b.wz);
      _P.set(b.cx, b.by + b.h, b.cz); _Q.identity(); _S.set(s, 1, s);
      _M.compose(_P, _Q, _S); crownLM.setMatrixAt(i, _M);
    }
    crownLM.instanceMatrix.needsUpdate = true;
    root.add(crownLM);
    registerFader(crownLM, landmarks.length);
  }

  // =========================================================================
  // ROOFTOP DETAILS — water tanks, AC/utility boxes, antennae (faded)
  // =========================================================================
  const allBldgs = deco.concat(towersA, towersB, towersC, towersD, landmarks);
  const tanks = [], acs = [], ants = [], signsRoof = [], vents = [];
  // Rooftop billboards (iconic Mumbai brand signage) — MEDIUM+ only, sparse.
  const roofSignFrac = tier === 'low' ? 0 : tier === 'medium' ? 0.10 : tier === 'high' ? 0.16 : 0.2;
  const ventFrac = tier === 'low' ? 0 : tier === 'medium' ? 0.3 : 0.45;   // duct/vent units (MEDIUM+)
  for (let i = 0; i < allBldgs.length; i++) {
    const b = allBldgs[i];
    const roofY = b.by + b.h;
    const ox = (rng() - 0.5) * b.depth * 0.4;
    const oz = (rng() - 0.5) * b.wz * 0.4;
    if (rng() < cfg.roofTank) tanks.push({ x: b.cx + ox, y: roofY, z: b.cz + oz, s: 0.8 + rng() * 0.5, yaw: rng() * Math.PI });
    if (rng() < cfg.roofAC) acs.push({ x: b.cx - ox, y: roofY, z: b.cz - oz, s: 0.8 + rng() * 0.5, yaw: rng() * Math.PI * 2 });
    if (b.h > 46 && rng() < cfg.roofAnt) ants.push({ x: b.cx + oz * 0.5, y: roofY, z: b.cz - ox * 0.5, s: 0.8 + rng() * 0.7, yaw: rng() * Math.PI });
    if (b.h > 18 && rng() < ventFrac) vents.push({ x: b.cx + oz * 0.7, y: roofY, z: b.cz + ox * 0.6, s: 0.7 + rng() * 0.4, yaw: rng() * Math.PI });
    if (roofSignFrac > 0 && b.h > 40 && rng() < roofSignFrac) {
      const sh = 2.6 + rng() * 2.2;
      signsRoof.push({ x: b.cx - b.depth * 0.5 + 0.4, y: roofY + sh * 0.5 + 0.8, z: b.cz, sx: 0.4, sy: sh, sz: Math.min(b.wz * 0.7, 9), yaw: (rng() - 0.5) * 0.5, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
    }
  }
  const buildRoof = (list, geomFn, name, mat, colorFn) => {
    if (!list.length) return;
    const mesh = new THREE.InstancedMesh(geomFn(), mat, list.length);
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false;
    for (let i = 0; i < list.length; i++) {
      const it = list[i];
      _P.set(it.x, it.y, it.z); _Q.setFromAxisAngle(_UP, it.yaw); _S.set(it.s, it.s, it.s);
      _M.compose(_P, _Q, _S); mesh.setMatrixAt(i, _M);
      if (colorFn) { _COL.setHex(colorFn()); mesh.setColorAt(i, _COL); }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (colorFn && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    root.add(mesh);
    registerFader(mesh, list.length);
  };
  const TANK_TINTS = [0xd2d2cc, 0x6f7a80, 0x9fb8c8, 0x3f4750];   // grey / black / blue Sintex-style variety
  buildRoof(tanks, makeWaterTankGeometry, 'mumbai-roof-tanks', concreteMat, () => TANK_TINTS[Math.floor(rng() * TANK_TINTS.length)]);
  buildRoof(acs, makeACGeometry, 'mumbai-roof-ac', vcMat(0.7, 0.18), () => weatherHex(0.17, 0.05));   // metal AC/utility (vertex-colored, per-unit weathering)
  buildRoof(ants, makeAntennaGeometry, 'mumbai-roof-antennae', vcMat(0.5, 0.5)); // metal masts (vertex-colored)
  buildRoof(vents, () => {                                                        // roof duct / vent units
    const parts = [];
    const box = new THREE.BoxGeometry(1.0, 0.6, 0.8); box.translate(0, 0.3, 0); addColor(box, 0x9a958a); parts.push(box);
    const duct = new THREE.CylinderGeometry(0.22, 0.22, 0.9, 8); duct.translate(0.3, 0.9, 0); addColor(duct, 0x8c8780); parts.push(duct);
    const cap = new THREE.CylinderGeometry(0.3, 0.28, 0.2, 8); cap.translate(0.3, 1.4, 0); addColor(cap, 0x55524c); parts.push(cap);
    return mergeGeometries(parts, false);
  }, 'mumbai-roof-vents', vcMat(0.7, 0.2), () => weatherHex(0.17, 0.04));
  buildProps(signsRoof, boxCentered, signMat, 'mumbai-roof-signs', true);        // rooftop hoardings (faded)

  // =========================================================================
  // ROOFTOP DISH FOREST + MUMTIES (MEDIUM+, instanced + faded). Cheap vertex-
  // coloured geometry (no textures): satellite dishes scattered across roofs and
  // a stair/lift-head hut (mumty) on taller buildings, so roofs read as lived-in.
  // =========================================================================
  const dishes = [], mumties = [];
  if (tier !== 'low') {
    const dishFrac = tier === 'medium' ? 0.5 : tier === 'high' ? 0.7 : 0.85;
    const mumtyFrac = tier === 'medium' ? 0.22 : tier === 'high' ? 0.38 : 0.5;
    for (let i = 0; i < allBldgs.length; i++) {
      const b = allBldgs[i]; const roofY = b.by + b.h;
      if (b.h > 10 && rng() < dishFrac) {
        const nd = 1 + (rng() < 0.4 ? 1 : 0);
        for (let k = 0; k < nd; k++) dishes.push({ x: b.cx + (rng() - 0.5) * b.depth * 0.55, y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.55, s: 1.0 + rng() * 0.6, yaw: rng() * Math.PI * 2 });
      }
      if (b.h > 16 && rng() < mumtyFrac) mumties.push({ x: b.cx + (rng() - 0.5) * b.depth * 0.3, y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.3, s: 0.9 + rng() * 0.35, yaw: rng() * Math.PI * 0.5 });
    }
    buildRoof(dishes, makeSatelliteDishGeometry, 'mumbai-roof-dishes', vcMat(0.55, 0.06), () => weatherHex(0.12, 0.03));   // metal/plastic dishes (vertex-colored, per-dish weathering)
    buildRoof(mumties, makeMumtyGeometry, 'mumbai-roof-mumty', vcMat(0.85, 0.0), () => weatherHex(0.14, 0.04));            // concrete stair/lift heads (per-hut weathering)
  }

  // =========================================================================
  // 2g. ROOFTOP SOLAR HEATERS + TERRACE POTTED PLANTS (ROUND 3, MEDIUM+, instanced
  // + faded). Vertex-coloured geometry only (adds ~0 texture memory): a solar
  // water heater on residential mid-rise roofs, and clusters of potted plants
  // along the sea-facing terrace parapets + scattered on tower roofs — the lived-in
  // Mumbai roofscape. Skipped on LOW.
  // =========================================================================
  if (tier !== 'low') {
    const solarFrac = tier === 'medium' ? 0.28 : tier === 'high' ? 0.42 : 0.55;
    const solars = [];
    for (let i = 0; i < allBldgs.length; i++) {
      const b = allBldgs[i];
      if (b.h < 14 || b.h > 60) continue;                          // residential mid-rise roofs
      if (rng() > solarFrac) continue;
      const roofY = b.by + b.h;
      solars.push({ x: b.cx + (rng() - 0.5) * b.depth * 0.4, y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.4, s: 0.9 + rng() * 0.4, yaw: rng() * Math.PI * 2 });
    }
    if (solars.length) {
      const sm = new THREE.InstancedMesh(makeSolarHeaterGeometry(), vcMat(0.6, 0.18), solars.length);
      sm.name = 'mumbai-roof-solar'; sm.frustumCulled = false; sm.castShadow = false;
      for (let i = 0; i < solars.length; i++) { const p = solars[i]; _Q.setFromAxisAngle(_UP, p.yaw); _P.set(p.x, p.y, p.z); _S.set(p.s, p.s, p.s); _M.compose(_P, _Q, _S); sm.setMatrixAt(i, _M); }
      sm.instanceMatrix.needsUpdate = true; root.add(sm); registerFader(sm, solars.length);
    }

    const plants = [];
    for (let i = 0; i < deco.length; i++) {                        // terrace gardens on the front row
      if (rng() > (tier === 'medium' ? 0.5 : 0.8)) continue;
      const b = deco[i]; const westX = b.cx - b.depth / 2; const roofY = b.by + b.h + 0.12;
      const n = 2 + Math.floor(rng() * 3);
      for (let k = 0; k < n; k++) plants.push({ x: westX + 0.2 + rng() * (b.depth * 0.3), y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.82, s: 0.8 + rng() * 0.6 });
    }
    for (let i = 0; i < allBldgs.length; i++) {                    // a few on deeper-tower roofs
      if (rng() > (tier === 'medium' ? 0.12 : 0.25)) continue;
      const b = allBldgs[i]; if (b.h < 16) continue; const roofY = b.by + b.h + 0.1;
      plants.push({ x: b.cx + (rng() - 0.5) * b.depth * 0.5, y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.5, s: 0.85 + rng() * 0.6 });
    }
    if (plants.length) {
      const pm = new THREE.InstancedMesh(makeRoofPlantGeometry(), vcMat(0.85, 0.0), plants.length);
      pm.name = 'mumbai-roof-plants'; pm.frustumCulled = false; pm.castShadow = false;
      for (let i = 0; i < plants.length; i++) { const p = plants[i]; _Q.setFromAxisAngle(_UP, rng() * Math.PI * 2); _P.set(p.x, p.y, p.z); _S.set(p.s, p.s, p.s); _M.compose(_P, _Q, _S); pm.setMatrixAt(i, _M); }
      pm.instanceMatrix.needsUpdate = true; root.add(pm); registerFader(pm, plants.length);
    }
  }

  // =========================================================================
  // 2f. CONSTRUCTION TOWER CRANES (MEDIUM+, instanced + faded). A few yellow
  // tower cranes rising over the deep skyline — the perpetual-construction look of
  // Mumbai. Tall but far, vertex-coloured (no textures), one draw call.
  // =========================================================================
  if (tier !== 'low') {
    const craneN = tier === 'medium' ? 2 : tier === 'high' ? 4 : 6;
    const cranes = [];
    let cguard = 0;
    while (cranes.length < craneN && cguard < craneN * 14) {
      cguard++;
      const z = skyZ0 + rng() * (skyZ1 - skyZ0);
      const x = 90 + rng() * Math.min(260, Math.max(60, cfg.towerMaxX - 80));
      const y = sample(x, z);
      if (y < landH * 0.55) continue;
      cranes.push({ x, y, z, s: 0.85 + rng() * 0.5, yaw: rng() * Math.PI * 2 });
    }
    if (cranes.length) {
      const cmesh = new THREE.InstancedMesh(makeTowerCraneGeometry(), vcMat(0.62, 0.3), cranes.length);
      cmesh.name = 'mumbai-cranes'; cmesh.frustumCulled = false; cmesh.castShadow = false;
      for (let i = 0; i < cranes.length; i++) {
        const c = cranes[i];
        _Q.setFromAxisAngle(_UP, c.yaw); _P.set(c.x, c.y, c.z); _S.set(c.s, c.s, c.s);
        _M.compose(_P, _Q, _S); cmesh.setMatrixAt(i, _M);
      }
      cmesh.instanceMatrix.needsUpdate = true;
      root.add(cmesh); registerFader(cmesh, cranes.length);
    }
  }

  // --- Perched pigeons along the sea-facing rooftop parapets of the front Art-Deco
  // row (near the promenade). Static instanced prop (one draw call, no updater ->
  // zero per-frame alloc), tier-gated, distance-faded with the rest of the city. ---
  const pigeonMax = tier === 'low' ? 0 : tier === 'medium' ? 1 : tier === 'high' ? 2 : 3;
  if (pigeonMax > 0 && deco.length) {
    const perch = [];
    for (let i = 0; i < deco.length; i++) {
      if (rng() > 0.6) continue;                       // ~60% of front buildings get a few
      const b = deco[i];
      const westX = b.cx - b.depth / 2;                // sea-facing parapet edge
      const roofY = b.by + b.h + 0.12;                 // sitting on the parapet lip
      const n = 1 + Math.floor(rng() * pigeonMax);
      for (let k = 0; k < n; k++) perch.push({ x: westX - 0.05, y: roofY, z: b.cz + (rng() - 0.5) * b.wz * 0.8, yaw: -Math.PI / 2 + (rng() - 0.5) * 1.2, s: 0.85 + rng() * 0.4 });
    }
    if (perch.length) {
      const pmesh = new THREE.InstancedMesh(makePerchedPigeonGeometry(), vcMat(0.85, 0.0), perch.length);
      pmesh.name = 'mumbai-perched-pigeons'; pmesh.frustumCulled = false; pmesh.castShadow = false;
      for (let i = 0; i < perch.length; i++) {
        const p = perch[i];
        _Q.setFromAxisAngle(_UP, p.yaw); _P.set(p.x, p.y, p.z); _S.set(p.s, p.s, p.s);
        _M.compose(_P, _Q, _S); pmesh.setMatrixAt(i, _M);
      }
      pmesh.instanceMatrix.needsUpdate = true;
      root.add(pmesh);
      registerFader(pmesh, perch.length);
    }
  }

  // =========================================================================
  // 2b. CORNICE BANDS — a projecting concrete cornice under every tower/landmark
  // roofline (Art-Deco row already has parapets). One instanced mesh, faded,
  // MEDIUM+ (skipped on LOW). instanceColor tints toward the building hue.
  // =========================================================================
  if (tier !== 'low') {
    const cList = towersA.concat(towersB, towersC, towersD, landmarks);
    if (cList.length) {
      const corMesh = new THREE.InstancedMesh(boxCentered, trimMat, cList.length);
      corMesh.name = 'mumbai-cornices'; corMesh.frustumCulled = false; corMesh.castShadow = false; corMesh.receiveShadow = false;
      for (let i = 0; i < cList.length; i++) {
        const b = cList[i];
        _P.set(b.cx, b.by + b.h - 0.35, b.cz); _Q.identity(); _S.set(b.depth + 0.9, 0.7, b.wz + 0.9);
        _M.compose(_P, _Q, _S); corMesh.setMatrixAt(i, _M);
        _COL.setHex(b.color); _COL.lerp(WHITE, 0.45); corMesh.setColorAt(i, _COL);
      }
      corMesh.instanceMatrix.needsUpdate = true; if (corMesh.instanceColor) corMesh.instanceColor.needsUpdate = true;
      root.add(corMesh); registerFader(corMesh, cList.length);
    }
  }

  // =========================================================================
  // 2c. WALL DECALS — posters / grime / stains on the sea-facing ground floor of
  // the front Art-Deco row (decal atlas, per-instance cell via aDecalUv). One
  // instanced + transparent draw call, faded, MEDIUM+ (skipped on LOW).
  // =========================================================================
  if (tier !== 'low' && deco.length) {
    const atlas = makeDecalAtlas();
    if (atlas && atlas.tex) {
      const decalFrac = tier === 'medium' ? 0.9 : tier === 'high' ? 1.1 : 1.4;
      const decals = [];
      for (let i = 0; i < deco.length; i++) {
        if (rng() > decalFrac) continue;
        const b = deco[i];
        const westX = b.cx - b.depth / 2;
        const n = 1 + (rng() < (tier === 'medium' ? 0.4 : 0.7) ? 1 : 0);
        for (let k = 0; k < n; k++) decals.push({ x: westX - 0.06, y: b.by + 1.7 + rng() * 2.6, z: b.cz + (rng() - 0.5) * b.wz * 0.7, s: 1.5 + rng() * 1.5, cx: Math.floor(rng() * atlas.cols), cy: Math.floor(rng() * atlas.rows) });
      }
      if (decals.length) {
        const decalMat = new THREE.MeshStandardMaterial({ map: atlas.tex, transparent: true, depthWrite: false, roughness: 0.92, metalness: 0.0 });
        decalMat.polygonOffset = true; decalMat.polygonOffsetFactor = -2.0; decalMat.polygonOffsetUnits = -2.0;
        decalMat.onBeforeCompile = (shader) => {
          shader.uniforms.uCols = { value: atlas.cols }; shader.uniforms.uRows = { value: atlas.rows };
          shader.vertexShader = 'attribute vec2 aDecalUv;\nuniform float uCols, uRows;\n' + shader.vertexShader
            .replace('#include <uv_vertex>', '#include <uv_vertex>\n\t#ifdef USE_MAP\n\t\tvMapUv = vMapUv / vec2(uCols, uRows) + aDecalUv;\n\t#endif');
        };
        const dgeom = new THREE.PlaneGeometry(1, 1); dgeom.rotateY(-Math.PI / 2);   // face -X (toward the promenade)
        const aDecal = new THREE.InstancedBufferAttribute(new Float32Array(decals.length * 2), 2);
        dgeom.setAttribute('aDecalUv', aDecal);
        const dmesh = new THREE.InstancedMesh(dgeom, decalMat, decals.length);
        dmesh.name = 'mumbai-wall-decals'; dmesh.frustumCulled = false; dmesh.castShadow = false; dmesh.renderOrder = 1;
        for (let i = 0; i < decals.length; i++) {
          const d = decals[i];
          _Q.identity(); _P.set(d.x, d.y, d.z); _S.set(d.s, d.s, d.s); _M.compose(_P, _Q, _S); dmesh.setMatrixAt(i, _M);
          aDecal.setXY(i, d.cx / atlas.cols, d.cy / atlas.rows);
        }
        dmesh.instanceMatrix.needsUpdate = true; aDecal.needsUpdate = true;
        root.add(dmesh); registerFader(dmesh, decals.length);
      }
    }
  }

  // =========================================================================
  // 2d. STREET-LEVEL UTILITIES & LIFE (MEDIUM+, instanced + distance-faded):
  // hanging power/telecom cable bundles strung between buildings, wall-mounted AC
  // condensers, exterior drainpipes and footpath kiosks. Bounded draw calls.
  // =========================================================================
  if (tier !== 'low' && deco.length > 1) {
    const order = deco.map((b, i) => i).sort((p, q) => deco[p].cz - deco[q].cz);
    // --- sagging cable bundles between neighbouring front buildings ---
    const segs = [];
    for (let k = 0; k < order.length - 1; k++) {
      const A = deco[order[k]], B = deco[order[k + 1]];
      if (Math.abs(A.cz - B.cz) > 60) continue;
      const ax = A.cx - A.depth / 2 - 0.4, bx = B.cx - B.depth / 2 - 0.4, ay = A.by + A.h * 0.55, byy = B.by + B.h * 0.55;
      for (const off of [-0.5, 0.5]) {
        const az = A.cz + off, bz = B.cz + off, sag = 1.6 + Math.abs(A.cz - B.cz) * 0.04;
        let prevx = ax, prevy = ay, prevz = az;
        for (let s = 1; s <= 3; s++) { const t = s / 3, mx = ax + (bx - ax) * t, mz = az + (bz - az) * t, my = ay + (byy - ay) * t - sag * Math.sin(Math.PI * t); segs.push([prevx, prevy, prevz, mx, my, mz]); prevx = mx; prevy = my; prevz = mz; }
      }
    }
    if (segs.length) {
      const cg = new THREE.CylinderGeometry(0.04, 0.04, 1, 5); cg.translate(0, 0.5, 0);
      const cableMesh = new THREE.InstancedMesh(cg, new THREE.MeshStandardMaterial({ color: 0x1c1c1f, roughness: 0.8, metalness: 0.0 }), segs.length);
      cableMesh.name = 'mumbai-cables'; cableMesh.frustumCulled = false; cableMesh.castShadow = false;
      const _dir = new THREE.Vector3();
      for (let i = 0; i < segs.length; i++) { const s = segs[i]; _dir.set(s[3] - s[0], s[4] - s[1], s[5] - s[2]); const len = _dir.length() || 1e-3; _dir.multiplyScalar(1 / len); _Q.setFromUnitVectors(_UP, _dir); _P.set(s[0], s[1], s[2]); _S.set(1, len, 1); _M.compose(_P, _Q, _S); cableMesh.setMatrixAt(i, _M); }
      cableMesh.instanceMatrix.needsUpdate = true; root.add(cableMesh); registerFader(cableMesh, segs.length);
    }
    // --- wall AC condensers + exterior drainpipes on sea-facing walls ---
    const acC = [], pipes = [];
    for (let i = 0; i < deco.length; i++) {
      const b = deco[i], westX = b.cx - b.depth / 2;
      for (let k = 0, nac = 1 + (rng() < 0.5 ? 1 : 0); k < nac; k++) acC.push({ x: westX - 0.25, y: b.by + b.h * (0.35 + rng() * 0.5), z: b.cz + (rng() - 0.5) * b.wz * 0.7 });
      for (let k = 0, np = 1 + (rng() < 0.4 ? 1 : 0); k < np; k++) pipes.push({ x: westX - 0.12, y: b.by, z: b.cz + (rng() - 0.5) * b.wz * 0.8, h: b.h });
    }
    const acGeo = (() => { const p = []; const box = new THREE.BoxGeometry(0.9, 0.6, 0.5); box.translate(0, 0, 0.25); addColor(box, 0xc9c4ba); p.push(box); const gr = new THREE.BoxGeometry(0.7, 0.45, 0.04); gr.translate(0, 0, 0.52); addColor(gr, 0x6a6a6a); p.push(gr); const br = new THREE.BoxGeometry(0.95, 0.08, 0.4); br.translate(0, -0.34, 0.2); addColor(br, 0x4a4a4a); p.push(br); return mergeGeometries(p, false); })();
    if (acC.length) { const m = new THREE.InstancedMesh(acGeo, vcMat(0.8, 0.1), acC.length); m.name = 'mumbai-wall-ac'; m.frustumCulled = false; m.castShadow = false; for (let i = 0; i < acC.length; i++) { const p = acC[i]; _Q.identity(); _P.set(p.x, p.y, p.z); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); m.setMatrixAt(i, _M); _COL.setHex(weatherHex(0.16, 0.03)); m.setColorAt(i, _COL); } m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; root.add(m); registerFader(m, acC.length); }
    if (pipes.length) { const pg = new THREE.CylinderGeometry(0.08, 0.08, 1, 6); pg.translate(0, 0.5, 0); addColor(pg, 0x5a564e); const m = new THREE.InstancedMesh(pg, vcMat(0.85, 0.05), pipes.length); m.name = 'mumbai-drainpipes'; m.frustumCulled = false; m.castShadow = false; for (let i = 0; i < pipes.length; i++) { const p = pipes[i]; _Q.identity(); _P.set(p.x, p.y, p.z); _S.set(1, p.h, 1); _M.compose(_P, _Q, _S); m.setMatrixAt(i, _M); _COL.setHex(weatherHex(0.18, 0.06)); m.setColorAt(i, _COL); } m.instanceMatrix.needsUpdate = true; if (m.instanceColor) m.instanceColor.needsUpdate = true; root.add(m); registerFader(m, pipes.length); }
    // --- footpath kiosks (small booths on the city-side curb) ---
    const kioskFrac = tier === 'medium' ? 0.3 : 0.5, kiosks = [];
    for (let i = 0; i < deco.length; i++) { if (rng() > kioskFrac) continue; const b = deco[i], z = b.cz + (rng() - 0.5) * b.wz * 0.6, x = coastlineX(z) + promW + roadW + 1.5 + rng() * 2; const y = sample(x, z); if (y < landH * 0.5) continue; kiosks.push({ x, y, z, yaw: -Math.PI / 2 + (rng() - 0.5) * 0.5 }); }
    if (kiosks.length) {
      const kGeo = (() => { const p = []; const body = new THREE.BoxGeometry(1.4, 2.0, 1.2); body.translate(0, 1.0, 0); addColor(body, 0xbfb39a); p.push(body); const sh = new THREE.BoxGeometry(1.3, 0.7, 1.15); sh.translate(0, 1.25, 0.06); addColor(sh, 0x7a4f2a); p.push(sh); const sign = new THREE.BoxGeometry(1.45, 0.4, 0.08); sign.translate(0, 2.05, 0.6); addColor(sign, 0xe23c3c); p.push(sign); const can = new THREE.BoxGeometry(1.7, 0.08, 0.7); can.translate(0, 1.7, 0.85); addColor(can, 0xeae6da); p.push(can); return mergeGeometries(p, false); })();
      const m = new THREE.InstancedMesh(kGeo, vcMat(0.7, 0.05), kiosks.length); m.name = 'mumbai-kiosks'; m.frustumCulled = false; m.castShadow = false;
      for (let i = 0; i < kiosks.length; i++) { const p = kiosks[i]; _Q.setFromAxisAngle(_UP, p.yaw); _P.set(p.x, p.y, p.z); _S.set(1, 1, 1); _M.compose(_P, _Q, _S); m.setMatrixAt(i, _M); }
      m.instanceMatrix.needsUpdate = true; root.add(m); registerFader(m, kiosks.length);
    }
  }

  // =========================================================================
  // 3. STREET PROPS — railing, lamps, palms, benches, signals
  // =========================================================================
  const railZ0 = -HALF + 24, railZ1 = HALF - 24;
  const railMat = new THREE.MeshStandardMaterial({ color: 0xe3ddcf, roughness: 0.68, metalness: 0.08 });
  const wallGeom = new THREE.BoxGeometry(0.5, 0.7, 1.0); wallGeom.translate(0, 0.35, 0);   // low parapet
  // turned baluster (shaft + belly bulb + cap) — richer than a plain box, still 1 draw call
  const postGeom = (() => {
    const a = new THREE.CylinderGeometry(0.05, 0.06, 0.72, 6); a.translate(0, 1.06, 0);
    const b = new THREE.SphereGeometry(0.1, 8, 6); b.scale(1, 0.7, 1); b.translate(0, 1.0, 0);
    const cap = new THREE.BoxGeometry(0.16, 0.08, 0.16); cap.translate(0, 1.42, 0);
    return mergeGeometries([a, b, cap], false);
  })();
  const railGeom = new THREE.BoxGeometry(0.1, 0.12, 1.0); railGeom.translate(0, 1.7, 0);    // tubular top rail

  const railList = [];
  for (let z = railZ0; z <= railZ1; z += cfg.railStep) {
    const x = coastlineX(z) + 0.6;
    railList.push({ x, z, y: sample(x, z) });
  }
  const wallMesh = new THREE.InstancedMesh(wallGeom, railMat, Math.max(1, railList.length));
  const postMesh = new THREE.InstancedMesh(postGeom, railMat, Math.max(1, railList.length));
  const railMesh = new THREE.InstancedMesh(railGeom, railMat, Math.max(1, railList.length));
  for (const m of [wallMesh, postMesh, railMesh]) { m.frustumCulled = false; m.castShadow = false; }
  wallMesh.name = 'mumbai-rail-wall'; postMesh.name = 'mumbai-rail-posts'; railMesh.name = 'mumbai-rail-top';
  for (let i = 0; i < railList.length; i++) {
    const p = railList[i];
    const zf = p.z + cfg.railStep;
    const dx = (coastlineX(zf) + 0.6) - p.x;
    const yaw = Math.atan2(dx, cfg.railStep);
    _Q.setFromAxisAngle(_UP, yaw);
    _P.set(p.x + dx * 0.5, p.y, p.z + cfg.railStep * 0.5); _S.set(1, 1, cfg.railStep * 1.06);
    _M.compose(_P, _Q, _S); wallMesh.setMatrixAt(i, _M); railMesh.setMatrixAt(i, _M);
    _Q.identity(); _P.set(p.x, p.y, p.z); _S.set(1, 1, 1);
    _M.compose(_P, _Q, _S); postMesh.setMatrixAt(i, _M);
  }
  wallMesh.instanceMatrix.needsUpdate = true; postMesh.instanceMatrix.needsUpdate = true; railMesh.instanceMatrix.needsUpdate = true;
  root.add(wallMesh); root.add(postMesh); root.add(railMesh);

  // --- Art Deco lamps (pole/arm + twin emissive globes) ---
  const lampMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.5, metalness: 0.55 });
  const globeMat = new THREE.MeshStandardMaterial({ color: 0xfff2c8, emissive: 0xffd98a, emissiveIntensity: 0.65, roughness: 0.35 });
  const lampGeom = makeLampGeometry();
  const globeGeom = new THREE.SphereGeometry(0.26, 8, 6);

  const lampList = [];
  for (let z = skyZ0; z <= skyZ1; z += cfg.lampStep) {
    const x = coastlineX(z) + promW + 1.0;
    lampList.push({ x, z, y: sample(x, z) });
  }
  const lampMesh = new THREE.InstancedMesh(lampGeom, lampMat, Math.max(1, lampList.length));
  const globeMesh = new THREE.InstancedMesh(globeGeom, globeMat, Math.max(1, lampList.length * 2));
  lampMesh.name = 'mumbai-lamps'; globeMesh.name = 'mumbai-lamp-globes';
  lampMesh.frustumCulled = false; globeMesh.frustumCulled = false;
  lampMesh.castShadow = false; globeMesh.castShadow = false;
  for (let i = 0; i < lampList.length; i++) {
    const p = lampList[i];
    _Q.identity(); _S.set(1, 1, 1);
    _P.set(p.x, p.y, p.z); _M.compose(_P, _Q, _S); lampMesh.setMatrixAt(i, _M);
    _P.set(p.x - 0.95, p.y + 5.2, p.z); _M.compose(_P, _Q, _S); globeMesh.setMatrixAt(i * 2, _M);
    _P.set(p.x + 0.95, p.y + 5.2, p.z); _M.compose(_P, _Q, _S); globeMesh.setMatrixAt(i * 2 + 1, _M);
  }
  lampMesh.instanceMatrix.needsUpdate = true; globeMesh.instanceMatrix.needsUpdate = true;
  root.add(lampMesh); root.add(globeMesh);

  // --- Curved coconut palms (curved trunk + frond cluster) ---
  const TRUNK_H = 8.0, TRUNK_BEND = 1.35;
  const trunkGeom = new THREE.CylinderGeometry(0.13, 0.3, TRUNK_H, 6, 10); trunkGeom.translate(0, TRUNK_H / 2, 0);
  bendUp(trunkGeom, TRUNK_H, TRUNK_BEND, 1.6);
  const trunkMat = new THREE.MeshStandardMaterial({ color: 0x806043, roughness: 0.9, metalness: 0.0 });
  const palmCrownGeom = makePalmCrownGeometry();
  const palmCrownMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.8, metalness: 0.0, side: THREE.DoubleSide });

  const palmList = [];
  for (let z = skyZ0; z <= skyZ1; z += cfg.palmStep) {
    const x = coastlineX(z) + promW * 0.5;
    const y = sample(x, z);
    if (y < landH * 0.3) continue;
    palmList.push({ x, y, z, s: 0.85 + rng() * 0.4, yaw: rng() * Math.PI * 2, spin: rng() * Math.PI * 2 });
  }
  const groveN = tier === 'low' ? 8 : tier === 'medium' ? 16 : tier === 'high' ? 26 : 34;
  for (let i = 0; i < groveN; i++) {
    const z = ch.z + (rng() - 0.5) * ch.r * 1.1;
    const x = coastlineX(z) + 6 + rng() * 26;
    const y = sample(x, z);
    if (y < 0.2) continue;
    palmList.push({ x, y, z, s: 0.9 + rng() * 0.5, yaw: rng() * Math.PI * 2, spin: rng() * Math.PI * 2 });
  }
  const trunkMesh = new THREE.InstancedMesh(trunkGeom, trunkMat, Math.max(1, palmList.length));
  const palmCrownMesh = new THREE.InstancedMesh(palmCrownGeom, palmCrownMat, Math.max(1, palmList.length));
  trunkMesh.name = 'mumbai-palm-trunks'; palmCrownMesh.name = 'mumbai-palm-crowns';
  trunkMesh.frustumCulled = false; palmCrownMesh.frustumCulled = false;
  trunkMesh.castShadow = false; palmCrownMesh.castShadow = false;
  for (let i = 0; i < palmList.length; i++) {
    const p = palmList[i];
    _Q.setFromAxisAngle(_UP, p.yaw);
    _P.set(p.x, p.y, p.z); _S.set(p.s, p.s, p.s);
    _M.compose(_P, _Q, _S); trunkMesh.setMatrixAt(i, _M);
    // Crown rides the curved trunk tip.
    const tipX = TRUNK_BEND * p.s, tipY = TRUNK_H * p.s;
    _Q.setFromAxisAngle(_UP, p.yaw + p.spin);
    _P.set(p.x + Math.cos(p.yaw) * tipX, p.y + tipY, p.z - Math.sin(p.yaw) * tipX);
    _M.compose(_P, _Q, _S); palmCrownMesh.setMatrixAt(i, _M);
    // Per-tree light/shade + foliage hue variety (instanceColor multiplies; 0 new
    // draw calls): some crowns lean yellow-green, some deep blue-green; trunk tracks.
    const lv = 0.88 + varRng() * 0.2;
    const warm = (varRng() - 0.5) * 0.16;
    _COL.setRGB(lv * (1 + warm), lv, lv * (1 - warm * 0.5)); palmCrownMesh.setColorAt(i, _COL);
    _COL.setRGB(lv * 1.03, lv * 0.98, lv * 0.93); trunkMesh.setColorAt(i, _COL);
  }
  trunkMesh.instanceMatrix.needsUpdate = true; palmCrownMesh.instanceMatrix.needsUpdate = true;
  if (trunkMesh.instanceColor) trunkMesh.instanceColor.needsUpdate = true;
  if (palmCrownMesh.instanceColor) palmCrownMesh.instanceColor.needsUpdate = true;
  root.add(trunkMesh); root.add(palmCrownMesh);

  // --- Benches (MEDIUM+) ---
  if (cfg.benchStep > 0) {
    const benchMat = vcMat(0.75, 0.05);
    const benchGeom = makeBenchGeometry();
    const benchList = [];
    for (let z = skyZ0; z <= skyZ1; z += cfg.benchStep) {
      const x = coastlineX(z) + promW * 0.45;
      const y = sample(x, z);
      if (y < landH * 0.4) continue;
      benchList.push({ x, z, y });
    }
    const benchMesh = new THREE.InstancedMesh(benchGeom, benchMat, Math.max(1, benchList.length));
    benchMesh.name = 'mumbai-benches'; benchMesh.frustumCulled = false; benchMesh.castShadow = false;
    for (let i = 0; i < benchList.length; i++) {
      const p = benchList[i];
      _Q.setFromAxisAngle(_UP, Math.PI * 0.5);
      _P.set(p.x, p.y, p.z); _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S); benchMesh.setMatrixAt(i, _M);
      _COL.setHSL(0.09, 0.32, 0.5 + (rng() - 0.5) * 0.12); benchMesh.setColorAt(i, _COL);
    }
    benchMesh.instanceMatrix.needsUpdate = true; if (benchMesh.instanceColor) benchMesh.instanceColor.needsUpdate = true;
    root.add(benchMesh);
  }

  // --- Vendor stalls / thelas along the promenade (MEDIUM+) ---
  // Two InstancedMeshes: a vertex-coloured cart + a bright instanceColor canopy.
  const vendorN = tier === 'low' ? 0 : tier === 'medium' ? 8 : tier === 'high' ? 16 : 24;
  if (vendorN > 0) {
    const cartMesh = new THREE.InstancedMesh(makeStallCartGeometry(), vcMat(0.7, 0.05), vendorN);
    const canopyMesh = new THREE.InstancedMesh(makeStallCanopyGeometry(), shopMat, vendorN);
    cartMesh.name = 'mumbai-vendor-carts'; canopyMesh.name = 'mumbai-vendor-canopies';
    for (const m of [cartMesh, canopyMesh]) { m.frustumCulled = false; m.castShadow = false; }
    let vplaced = 0, vguard = 0;
    while (vplaced < vendorN && vguard < vendorN * 8) {
      vguard++;
      const z = skyZ0 + rng() * (skyZ1 - skyZ0);
      const x = coastlineX(z) + promW * (0.55 + rng() * 0.25);
      const y = sample(x, z);
      if (y < landH * 0.5) continue;                                  // keep off the beach/sea
      if (Math.hypot(x - ch.x, z - ch.z) < ch.r * 0.6) continue;
      _Q.setFromAxisAngle(_UP, (rng() - 0.5) * 1.2 + Math.PI * 0.5);  // roughly facing the drive
      _P.set(x, y, z); _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S);
      cartMesh.setMatrixAt(vplaced, _M); canopyMesh.setMatrixAt(vplaced, _M);
      _COL.setHex(SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)]); canopyMesh.setColorAt(vplaced, _COL);
      _COL.setHex(weatherHex(0.13, 0.07)); cartMesh.setColorAt(vplaced, _COL);   // per-cart weathered-wood variety
      vplaced++;
    }
    cartMesh.count = vplaced; canopyMesh.count = vplaced;
    cartMesh.instanceMatrix.needsUpdate = true; canopyMesh.instanceMatrix.needsUpdate = true;
    if (canopyMesh.instanceColor) canopyMesh.instanceColor.needsUpdate = true;
    if (cartMesh.instanceColor) cartMesh.instanceColor.needsUpdate = true;
    root.add(cartMesh); root.add(canopyMesh);
  }

  // --- Traffic signals (MEDIUM+) ---
  if (cfg.signalStep > 0) {
    const sigMatM = vcMat(0.6, 0.2);
    const sigGeom = makeSignalGeometry();
    const sigList = [];
    for (let z = skyZ0; z <= skyZ1; z += cfg.signalStep) {
      const x = coastlineX(z) + promW + roadW - 1.0;
      sigList.push({ x, z, y: sample(x, z) });
    }
    const sigMesh = new THREE.InstancedMesh(sigGeom, sigMatM, Math.max(1, sigList.length));
    sigMesh.name = 'mumbai-signals'; sigMesh.frustumCulled = false; sigMesh.castShadow = false;
    for (let i = 0; i < sigList.length; i++) {
      const p = sigList[i];
      _Q.setFromAxisAngle(_UP, -Math.PI * 0.5); _P.set(p.x, p.y, p.z); _S.set(1, 1, 1);
      _M.compose(_P, _Q, _S); sigMesh.setMatrixAt(i, _M);
    }
    sigMesh.instanceMatrix.needsUpdate = true;
    root.add(sigMesh);
  }

  // --- Roadside hoardings / billboards (bright signs, distance-faded) ---
  if (cfg.hoardingStep > 0) {
    const hoardings = [];
    for (let z = skyZ0; z <= skyZ1; z += cfg.hoardingStep) {
      const jz = z + (rng() - 0.5) * cfg.hoardingStep * 0.3;
      const x = coastlineX(jz) + promW + roadW - 1.0;   // east (city-side) road curb, facing the drive
      const s = 0.85 + rng() * 0.4;
      hoardings.push({ x, y: sample(x, jz), z: jz, sx: s, sy: s, sz: s, yaw: -Math.PI / 2, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
    }
    buildProps(hoardings, hoardingGeom, signMat, 'mumbai-hoardings', true);
  }

  // =========================================================================
  // 3b. MARINE DRIVE FOOT-OVER-BRIDGES + city-side PEDESTRIAN GUARDRAIL (ROUND 3,
  // MEDIUM+). Vertex-coloured geometry only. A covered skywalk crosses the
  // carriageway (1 span on MEDIUM, 2/3 on HIGH/ULTRA — instanced into ONE draw, so
  // it is left always-on rather than popping); a painted-steel pedestrian railing
  // lines the city edge of the road (one continuous instanced draw). Skipped on LOW.
  // =========================================================================
  if (tier !== 'low') {
    const spanL = promW + roadW + 4;
    const fobN = tier === 'medium' ? 1 : tier === 'high' ? 2 : 3;
    const fobs = [];
    for (let i = 0; i < fobN; i++) {
      let z = skyZ0 + (i + 0.7) / fobN * (skyZ1 - skyZ0);
      if (Math.hypot(coastlineX(z) - ch.x, z - ch.z) < ch.r) z += ch.r;   // step clear of Chowpatty
      const x = coastlineX(z) + promW * 0.4;
      const y = sample(x, z);
      if (y < landH * 0.5) continue;
      fobs.push({ x, y, z });
    }
    if (fobs.length) {
      const fmesh = new THREE.InstancedMesh(makeFootbridgeGeometry(spanL), vcMat(0.72, 0.06), fobs.length);
      fmesh.name = 'mumbai-footbridges'; fmesh.frustumCulled = false; fmesh.castShadow = false;
      for (let i = 0; i < fobs.length; i++) {
        const p = fobs[i];
        const zf = p.z + 4, tx = (coastlineX(zf) + promW * 0.4) - p.x;
        _Q.setFromAxisAngle(_UP, Math.atan2(tx, 4));               // follow the coastline tangent
        _P.set(p.x, p.y, p.z); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); fmesh.setMatrixAt(i, _M);
      }
      fmesh.instanceMatrix.needsUpdate = true; root.add(fmesh);    // 1-3 spans -> always on (no pop)
    }

    const grStep = 4.0;
    const grList = [];
    for (let z = skyZ0; z <= skyZ1; z += grStep) {
      const x = coastlineX(z) + promW + roadW - 0.4;
      const y = sample(x, z);
      if (y < landH * 0.5) continue;
      if (Math.hypot(x - ch.x, z - ch.z) < ch.r) continue;
      grList.push({ x, y, z });
    }
    if (grList.length) {
      const grMesh = new THREE.InstancedMesh(makeGuardrailGeometry(grStep * 1.04), vcMat(0.5, 0.3), grList.length);
      grMesh.name = 'mumbai-ped-guardrail'; grMesh.frustumCulled = false; grMesh.castShadow = false;
      for (let i = 0; i < grList.length; i++) {
        const p = grList[i];
        const zf = p.z + grStep, tx = (coastlineX(zf) + promW + roadW - 0.4) - p.x;
        _Q.setFromAxisAngle(_UP, Math.atan2(tx, grStep));
        _P.set(p.x, p.y, p.z); _S.set(1, 1, 1);
        _M.compose(_P, _Q, _S); grMesh.setMatrixAt(i, _M);
      }
      grMesh.instanceMatrix.needsUpdate = true; root.add(grMesh);
    }
  }

  // =========================================================================
  // 2e. EXTRA STREET LIFE (MEDIUM+, instanced + distance-faded): parked
  // two-wheelers herringboned on the footpath, bus shelters, segregated dustbins,
  // electrical feeder pillars, flowering gulmohar shade trees and Marine Drive
  // median planters. Each is ONE InstancedMesh (planters = pot + greenery = 2),
  // bounded counts, all faded with the rest of the city. Skipped on LOW.
  // =========================================================================
  if (tier !== 'low') {
    const footX = (z) => coastlineX(z) + promW + roadW;          // east road edge -> footpath
    const onLand = (x, z) => sample(x, z) >= landH * 0.5 && Math.hypot(x - ch.x, z - ch.z) >= ch.r * 0.55;
    const MED_GREEN = [0xbfe0a0, 0xcfe6b0, 0xb6d99a, 0xc8e2a8];  // instanceColor greenery tints
    const CLAY = [0xf2e6dc, 0xeaddcf, 0xf0e2d2];                 // instanceColor clay tints

    // -- parked scooters herringboned along the city-side footpath --
    const scooters = [];
    const scDens = tier === 'medium' ? 0.42 : tier === 'high' ? 0.6 : 0.75;
    for (let z = skyZ0; z <= skyZ1; z += 2.2) {
      if (rng() > scDens) continue;
      const x = footX(z) + 1.0 + rng() * 0.6;
      if (!onLand(x, z)) continue;
      scooters.push({ x, y: sample(x, z), z, sx: 1, sy: 1, sz: 1, yaw: -Math.PI * 0.5 + 0.45 + (rng() - 0.5) * 0.5, color: CAR_PAL[Math.floor(rng() * CAR_PAL.length)] });
    }
    buildProps(scooters, makeScooterGeometry(), vcMat(0.5, 0.42), 'mumbai-scooters', true);

    // -- bus shelters on the city-side curb --
    const shelters = [];
    const shStep = tier === 'medium' ? 175 : tier === 'high' ? 140 : 120;
    for (let z = skyZ0 + 40; z <= skyZ1; z += shStep) {
      const x = footX(z) + 1.8; if (!onLand(x, z)) continue;
      shelters.push({ x, y: sample(x, z), z, sx: 1, sy: 1, sz: 1, yaw: -Math.PI * 0.5 });
    }
    buildProps(shelters, makeBusShelterGeometry(), vcMat(0.62, 0.12), 'mumbai-bus-shelters', true);

    // -- segregated twin dustbins --
    const cbins = [];
    const binStep = tier === 'medium' ? 70 : tier === 'high' ? 52 : 44;
    for (let z = skyZ0 + 20; z <= skyZ1; z += binStep) {
      const x = footX(z) + 1.2; if (!onLand(x, z)) continue;
      cbins.push({ x, y: sample(x, z), z, sx: 1, sy: 1, sz: 1, yaw: -Math.PI * 0.5 + (rng() - 0.5) * 0.4 });
    }
    buildProps(cbins, makeDustbinGeometry(), vcMat(0.6, 0.32), 'mumbai-dustbins', true);

    // -- electrical feeder pillars (sparser) --
    const jboxes = [];
    const jbStep = tier === 'medium' ? 120 : tier === 'high' ? 95 : 80;
    for (let z = skyZ0 + 60; z <= skyZ1; z += jbStep) {
      const x = footX(z) + 2.0; if (!onLand(x, z)) continue;
      jboxes.push({ x, y: sample(x, z), z, sx: 1, sy: 1, sz: 1, yaw: -Math.PI * 0.5 + (rng() - 0.5) * 0.6 });
    }
    buildProps(jboxes, makeJunctionBoxGeometry(), vcMat(0.7, 0.18), 'mumbai-junction-boxes', true);

    // -- flowering gulmohar shade trees interspersed along the footpath --
    const trees = [];
    const treeStep = tier === 'medium' ? 30 : tier === 'high' ? 22 : 18;
    for (let z = skyZ0 + 12; z <= skyZ1; z += treeStep) {
      const x = footX(z) + 2.0 + rng() * 1.4; if (!onLand(x, z)) continue;
      const s = 0.85 + rng() * 0.4;
      // per-tree canopy light/shade variety (instanceColor multiplies the baked
      // leaf/flower colours; keeps the orange blossoms readable). 0 new draw calls.
      const lv = 0.9 + varRng() * 0.16, warm = (varRng() - 0.5) * 0.12;
      _COL.setRGB(lv * (1 + warm), lv, lv * (1 - warm * 0.5));
      trees.push({ x, y: sample(x, z), z, sx: s, sy: s * (0.92 + rng() * 0.22), sz: s, yaw: rng() * Math.PI * 2, color: _COL.getHex() });
    }
    const treeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.9, metalness: 0.0, flatShading: true });
    buildProps(trees, makeFloweringTreeGeometry(), treeMat, 'mumbai-flowering-trees', true);

    // -- Marine Drive median planters: terracotta pot + clipped greenery ball --
    const potList = [], plantList = [];
    const medStep = tier === 'medium' ? 24 : tier === 'high' ? 18 : 15;
    for (let z = skyZ0; z <= skyZ1; z += medStep) {
      const x = roadCenterX(z), y = sample(x, z);
      if (y < landH * 0.5 || Math.hypot(x - ch.x, z - ch.z) < ch.r) continue;
      potList.push({ x, y, z, sx: 1, sy: 1, sz: 1, yaw: 0, color: CLAY[Math.floor(rng() * CLAY.length)] });
      plantList.push({ x, y: y + 0.82, z, sx: 1, sy: 0.85, sz: 1, yaw: 0, color: MED_GREEN[Math.floor(rng() * MED_GREEN.length)] });
    }
    const potGeo = new THREE.CylinderGeometry(0.42, 0.32, 0.72, 9); potGeo.translate(0, 0.36, 0);
    const ballGeo = new THREE.IcosahedronGeometry(0.5, 1);
    buildProps(potList, potGeo, MumbaiPBR.terracotta(), 'mumbai-median-pots', true);
    buildProps(plantList, ballGeo, MumbaiPBR.hedge(), 'mumbai-median-greenery', true);
  }

  // =========================================================================
  // 4. TRAFFIC — cars (incl. kaali-peeli taxis), buses + auto-rickshaws
  // =========================================================================
  const carZ0 = -290, carZ1 = 420, carSpan = carZ1 - carZ0;
  const laneHalf = roadW * 0.5 - 2.2;

  // Per-frame vehicle scratch (zero alloc in updater).
  const _vm = new THREE.Matrix4();
  const _vq = new THREE.Quaternion();
  const _vp = new THREE.Vector3();
  const _vs = new THREE.Vector3(1, 1, 1);

  const fleets = [];
  function placeVehicle(mesh, idx, z, lane, dir, sx, sy, sz, lift) {
    const cx = roadCenterX(z) + lane;
    const y = sample(cx, z) + lift;
    const zf = z + dir;
    const cxf = roadCenterX(zf) + lane;
    const yaw = Math.atan2(cxf - cx, zf - z);
    _vq.setFromAxisAngle(_UP, yaw);
    _vp.set(cx, y, z); _vs.set(sx, sy, sz);
    _vm.compose(_vp, _vq, _vs); mesh.setMatrixAt(idx, _vm);
  }

  /**
   * Build one vehicle fleet (a single InstancedMesh) with `moving` animated
   * units followed by `parked` static ones. Returns nothing; registers an
   * updater entry for the moving slice.
   */
  function buildFleet(name, geom, mat, moving, parkSpec, speedMin, speedMax, lift, scaleFn, colorFn) {
    const parked = [];
    for (let pi = 0; pi < parkSpec.length; pi++) parked.push(parkSpec[pi]);
    const total = moving + parked.length;
    const mesh = new THREE.InstancedMesh(geom, mat, Math.max(1, total));
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false;
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);

    const z = new Float32Array(moving), dir = new Float32Array(moving), spd = new Float32Array(moving);
    const lane = new Float32Array(moving), sX = new Float32Array(moving), sY = new Float32Array(moving), sZ = new Float32Array(moving);
    for (let i = 0; i < moving; i++) {
      const d = (i % 2 === 0) ? 1 : -1;
      dir[i] = d; lane[i] = d > 0 ? laneHalf * 0.45 : -laneHalf * 0.45;
      spd[i] = speedMin + rng() * (speedMax - speedMin);
      const s = scaleFn(); sX[i] = s[0]; sY[i] = s[1]; sZ[i] = s[2];
      z[i] = carZ0 + ((i + 0.5) / moving) * carSpan;
      if (colorFn) { const hx = colorFn(); if (hx != null) { _COL.setHex(hx); mesh.setColorAt(i, _COL); } }
      placeVehicle(mesh, i, z[i], lane[i], dir[i], sX[i], sY[i], sZ[i], lift);
    }
    for (let p = 0; p < parked.length; p++) {
      const idx = moving + p; const pk = parked[p];
      const s = scaleFn();
      if (colorFn) { const hx = colorFn(); if (hx != null) { _COL.setHex(hx); mesh.setColorAt(idx, _COL); } }
      placeVehicle(mesh, idx, pk.z, pk.lane, pk.dir, s[0], s[1], s[2], lift);
    }
    mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    root.add(mesh);
    if (moving > 0) fleets.push({ mesh, moving, z, dir, spd, lane, sX, sY, sZ, lift });
  }

  // Parked car curb slots.
  const carPark = [];
  for (let z = carZ0; z <= carZ1; z += cfg.parkStep) {
    carPark.push({ z: z + (rng() - 0.5) * 2, lane: laneHalf, dir: 1 });
    if (cfg.parkBothSides) carPark.push({ z: z + cfg.parkStep * 0.5, lane: -laneHalf, dir: -1 });
  }
  buildFleet('mumbai-cars', makeCarGeometry(), vcMat(0.45, 0.35), cfg.movingCars, carPark, 9, 17, 0.05,
    () => [0.95 + rng() * 0.12, 0.9 + rng() * 0.4, 0.92 + rng() * 0.22],
    () => (rng() < cfg.taxiFrac ? TAXI_YELLOW : CAR_PAL[Math.floor(rng() * CAR_PAL.length)]));  // kaali-peeli taxis mixed in

  // Parked bus bays (fewer, near the city-side curb).
  const busPark = [];
  for (let i = 0; i < cfg.parkBuses; i++) {
    busPark.push({ z: carZ0 + (i + 0.5) / cfg.parkBuses * carSpan, lane: laneHalf - 1.2, dir: (i % 2 ? -1 : 1) });
  }
  buildFleet('mumbai-bus', makeBusGeometry(), vcMat(0.55, 0.1), cfg.movingBuses, busPark, 6, 10, 0.06,
    () => [1, 1, 1], () => r2weather(0.10, 0.03));   // baked red + per-bus grime (instanceColor; 0 draws)

  // Auto-rickshaws mixed into traffic (smaller + slower; baked black/yellow).
  const rickPark = [];
  for (let i = 0; i < cfg.parkRick; i++) {
    rickPark.push({ z: carZ0 + (i + 0.5) / cfg.parkRick * carSpan + 9, lane: -laneHalf * 0.85, dir: (i % 2 ? 1 : -1) });
  }
  buildFleet('mumbai-rickshaw', makeRickshawGeometry(), vcMat(0.6, 0.04), cfg.movingRick, rickPark, 5, 9, 0.03,
    () => [1, 1, 1], () => r2weather(0.12, 0.05));   // baked yellow/black + per-auto grime (instanceColor; 0 draws)

  // Delivery TEMPOS (chhota hathi mini-trucks) mixed into traffic (MEDIUM+; baked
  // colours, slightly slower than cars). One InstancedMesh + one updater entry.
  const tempoPark = [];
  for (let i = 0; i < cfg.parkTempo; i++) {
    tempoPark.push({ z: carZ0 + (i + 0.5) / Math.max(1, cfg.parkTempo) * carSpan + 14, lane: laneHalf - 0.6, dir: (i % 2 ? 1 : -1) });
  }
  if (cfg.movingTempo > 0 || tempoPark.length) {
    buildFleet('mumbai-tempo', makeTempoGeometry(), vcMat(0.6, 0.12), cfg.movingTempo, tempoPark, 7, 12, 0.04,
      () => [1, 1, 1], () => r2weather(0.12, 0.04));   // baked blue cab + cream cargo + per-tempo grime (instanceColor)
  }

  // =========================================================================
  // 4b. INNER-CITY STREET GRID — the playable interior (where the player spawns
  // at the origin and roams) gets a real road network with MOVING traffic, so it
  // reads as a living city instead of just the distant coastal Marine Drive. The
  // grid (layout.INNER) threads streets BETWEEN the building rows (towers were
  // already nudged off the corridors above). Roads = 2 merged meshes — asphalt
  // (the SAME shared singleton Marine Drive uses, so ~0 extra texture memory) +
  // vertex-coloured lane markings. Traffic = a few instanced fleets on a dedicated
  // grid updater, distance-culled for the A54 MEDIUM budget. Roads are built on
  // every tier (cheap, and they fill the nudged-building gaps); traffic is MEDIUM+.
  // =========================================================================
  {
    const innerOnLand = (x, z) => sample(x, z) >= landH * 0.5
      && x >= cityStartX(z) + 14
      && Math.hypot(x - ch.x, z - ch.z) > ch.r * 0.6;
    const avs = innerAvenueXs();
    const sts = innerStreetZs();
    const RH = INNER.roadHalf;
    const SEG = 12;                          // ribbon tessellation along each road (m)
    const ROAD_Y = 0.05, MARK_Y = 0.085;
    const LW = 0.16;                         // half-width of a painted lane line
    const Y0 = 0.71, Y1 = 0.43, Y2 = 0.10;  // muted centre double-yellow
    const W0 = 0.82, W1 = 0.80, W2 = 0.74;  // weathered white kerb line

    // Flat-quad emitters: forced +Y normals + DoubleSide materials so winding
    // never matters (roads sit dead flat on the ground).
    const rPos = [], rUv = [], rIdx = [];
    const mPos = [], mCol = [], mIdx = [];
    const quad = (x0, z0, x1, z1, x2, z2, x3, z3, yc) => {
      const b = rPos.length / 3;
      rPos.push(x0, yc, z0, x1, yc, z1, x2, yc, z2, x3, yc, z3);
      rUv.push(x0, z0, x1, z1, x2, z2, x3, z3);
      rIdx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    };
    const quadC = (x0, z0, x1, z1, x2, z2, x3, z3, yc, r, g, bl) => {
      const b = mPos.length / 3;
      mPos.push(x0, yc, z0, x1, yc, z1, x2, yc, z2, x3, yc, z3);
      for (let k = 0; k < 4; k++) mCol.push(r, g, bl);
      mIdx.push(b, b + 1, b + 2, b, b + 2, b + 3);
    };
    // avenues (N–S; constant x, tessellated along z)
    for (let a = 0; a < avs.length; a++) {
      const ax = avs[a];
      for (let z = INNER.zMin; z < INNER.zMax; z += SEG) {
        const z1 = Math.min(z + SEG, INNER.zMax);
        const mz = (z + z1) * 0.5;
        if (!innerOnLand(ax, mz)) continue;
        const y = sample(ax, mz);
        quad(ax - RH, z, ax + RH, z, ax + RH, z1, ax - RH, z1, y + ROAD_Y);
        quadC(ax - LW, z, ax + LW, z, ax + LW, z1, ax - LW, z1, y + MARK_Y, Y0, Y1, Y2);
        quadC(ax - RH + 0.3 - LW, z, ax - RH + 0.3 + LW, z, ax - RH + 0.3 + LW, z1, ax - RH + 0.3 - LW, z1, y + MARK_Y, W0, W1, W2);
        quadC(ax + RH - 0.3 - LW, z, ax + RH - 0.3 + LW, z, ax + RH - 0.3 + LW, z1, ax + RH - 0.3 - LW, z1, y + MARK_Y, W0, W1, W2);
      }
    }
    // cross-streets (E–W; constant z, tessellated along x)
    for (let s = 0; s < sts.length; s++) {
      const sz = sts[s];
      for (let x = INNER.xMin; x < INNER.xMax; x += SEG) {
        const x1 = Math.min(x + SEG, INNER.xMax);
        const mx = (x + x1) * 0.5;
        if (!innerOnLand(mx, sz)) continue;
        const y = sample(mx, sz);
        quad(x, sz - RH, x, sz + RH, x1, sz + RH, x1, sz - RH, y + ROAD_Y);
        quadC(x, sz - LW, x, sz + LW, x1, sz + LW, x1, sz - LW, y + MARK_Y, Y0, Y1, Y2);
        quadC(x, sz - RH + 0.3 - LW, x, sz - RH + 0.3 + LW, x1, sz - RH + 0.3 + LW, x1, sz - RH + 0.3 - LW, y + MARK_Y, W0, W1, W2);
        quadC(x, sz + RH - 0.3 - LW, x, sz + RH - 0.3 + LW, x1, sz + RH - 0.3 + LW, x1, sz + RH - 0.3 - LW, y + MARK_Y, W0, W1, W2);
      }
    }
    const setRep = (mat, m) => { const r = 1 / m; for (const k of ['map', 'normalMap', 'roughnessMap']) { const t = mat[k]; if (t && t.repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(r, r); } } };
    if (rIdx.length) {
      const rgeo = new THREE.BufferGeometry();
      rgeo.setAttribute('position', new THREE.Float32BufferAttribute(rPos, 3));
      rgeo.setAttribute('uv', new THREE.Float32BufferAttribute(rUv, 2));
      const rn = new Float32Array(rPos.length); for (let i = 1; i < rn.length; i += 3) rn[i] = 1;
      rgeo.setAttribute('normal', new THREE.Float32BufferAttribute(rn, 3));
      rgeo.setIndex(rIdx);
      const innerAsph = MumbaiMaterials.asphalt().clone();   // shares textures (no extra texture memory)
      setRep(innerAsph, 5.0);
      innerAsph.side = THREE.DoubleSide;
      innerAsph.polygonOffset = true; innerAsph.polygonOffsetFactor = -1.0; innerAsph.polygonOffsetUnits = -1.0;
      const rmesh = new THREE.Mesh(rgeo, innerAsph);
      rmesh.name = 'mumbai-inner-roads'; rmesh.receiveShadow = true; rmesh.castShadow = false; rmesh.frustumCulled = false;
      root.add(rmesh);
    }
    if (mIdx.length) {
      const mgeo = new THREE.BufferGeometry();
      mgeo.setAttribute('position', new THREE.Float32BufferAttribute(mPos, 3));
      mgeo.setAttribute('color', new THREE.Float32BufferAttribute(mCol, 3));
      const mn = new Float32Array(mPos.length); for (let i = 1; i < mn.length; i += 3) mn[i] = 1;
      mgeo.setAttribute('normal', new THREE.Float32BufferAttribute(mn, 3));
      mgeo.setIndex(mIdx);
      const markMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.6, metalness: 0.0, side: THREE.DoubleSide });
      markMat.polygonOffset = true; markMat.polygonOffsetFactor = -2.0; markMat.polygonOffsetUnits = -2.0;
      const mmesh = new THREE.Mesh(mgeo, markMat);
      mmesh.name = 'mumbai-inner-markings'; mmesh.castShadow = false; mmesh.receiveShadow = false; mmesh.frustumCulled = false; mmesh.renderOrder = 2;
      root.add(mmesh);
    }

    // ---- inner traffic (MEDIUM+): instanced fleets on a dedicated grid updater ----
    const itCfg = {
      low: null,
      medium: { cars: 30, rick: 10, bus: 4, cyc: 6, tanker: 1, amb: 1, thela: 4, fade: 180 },
      high: { cars: 54, rick: 18, bus: 7, cyc: 12, tanker: 2, amb: 2, thela: 8, fade: 280 },
      ultra: { cars: 76, rick: 26, bus: 10, cyc: 18, tanker: 3, amb: 3, thela: 12, fade: 360 },
    }[tier];
    if (itCfg && addUpdater) {
      // 2 lanes per road (one each direction), sorted nearest-origin first so the
      // vehicle budget is spent where the player actually spawns and roams.
      const lanes = [];
      for (let a = 0; a < avs.length; a++) { lanes.push({ axis: 0, fixed: avs[a], dir: 1 }); lanes.push({ axis: 0, fixed: avs[a], dir: -1 }); }
      for (let s = 0; s < sts.length; s++) { lanes.push({ axis: 1, fixed: sts[s], dir: 1 }); lanes.push({ axis: 1, fixed: sts[s], dir: -1 }); }
      lanes.sort((p, q) => Math.abs(p.fixed) - Math.abs(q.fixed));

      const innerFleets = [];
      const placeInner = (mesh, idx, axis, fixed, dir, pos, sx, sy, sz, lift) => {
        const off = dir > 0 ? INNER.laneOff : -INNER.laneOff;
        let wx, wz, yaw;
        if (axis === 0) { wx = fixed + off; wz = pos; yaw = dir > 0 ? 0 : Math.PI; }
        else { wz = fixed + off; wx = pos; yaw = dir > 0 ? Math.PI * 0.5 : -Math.PI * 0.5; }
        const y = sample(wx, wz) + lift;
        _vq.setFromAxisAngle(_UP, yaw); _vp.set(wx, y, wz); _vs.set(sx, sy, sz);
        _vm.compose(_vp, _vq, _vs); mesh.setMatrixAt(idx, _vm);
      };
      const buildInnerFleet = (name, geom, mat, count, speedMin, speedMax, lift, scaleFn, colorFn) => {
        if (count <= 0) return;
        const mesh = new THREE.InstancedMesh(geom, mat, count);
        mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        const axis = new Float32Array(count), fixed = new Float32Array(count), dir = new Float32Array(count);
        const spd = new Float32Array(count), pos = new Float32Array(count);
        const sX = new Float32Array(count), sY = new Float32Array(count), sZ = new Float32Array(count);
        for (let i = 0; i < count; i++) {
          const L = lanes[i % lanes.length];
          axis[i] = L.axis; fixed[i] = L.fixed; dir[i] = L.dir;
          spd[i] = speedMin + rng() * (speedMax - speedMin);
          const s = scaleFn(); sX[i] = s[0]; sY[i] = s[1]; sZ[i] = s[2];
          let p;
          if (i < lanes.length) {
            // first pass: cluster near the spawn so spawn-area roads are busy, but
            // never IN the player's face. Avenues are offset in x so any z is fine;
            // streets pass through the spawn column, so keep them >= 22 m away.
            if (L.axis === 0) p = (rng() * 2 - 1) * 150;
            else { const s = rng() < 0.5 ? -1 : 1; p = s * (22 + rng() * 130); }
          } else {
            p = (L.axis === 0) ? (INNER.zMin + rng() * (INNER.zMax - INNER.zMin)) : (INNER.xMin + rng() * (INNER.xMax - INNER.xMin));
          }
          if (L.axis === 1) { const mnx = cityStartX(L.fixed) + 16; if (p < mnx) p = mnx; }   // keep east of the coast
          pos[i] = p;
          if (colorFn) { const hx = colorFn(); if (hx != null) { _COL.setHex(hx); mesh.setColorAt(i, _COL); } }
          placeInner(mesh, i, L.axis, L.fixed, L.dir, p, sX[i], sY[i], sZ[i], lift);
        }
        mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
        root.add(mesh);
        innerFleets.push({ mesh, n: count, axis, fixed, dir, spd, pos, sX, sY, sZ, lift });
      };
      buildInnerFleet('mumbai-inner-cars', makeCarGeometry(), vcMat(0.45, 0.35), itCfg.cars, 8, 15, 0.05,
        () => [0.95 + rng() * 0.12, 0.9 + rng() * 0.4, 0.92 + rng() * 0.22],
        () => (rng() < cfg.taxiFrac ? TAXI_YELLOW : CAR_PAL[Math.floor(rng() * CAR_PAL.length)]));
      buildInnerFleet('mumbai-inner-rick', makeRickshawGeometry(), vcMat(0.6, 0.04), itCfg.rick, 5, 9, 0.03, () => [1, 1, 1], () => r2weather(0.12, 0.05));
      buildInnerFleet('mumbai-inner-bus', makeBusGeometry(), vcMat(0.55, 0.1), itCfg.bus, 6, 10, 0.06, () => [1, 1, 1], () => r2weather(0.10, 0.03));
      // Vehicle VARIETY on the same allocation-free grid updater (each = 1 instanced
      // draw + 1 innerFleets entry): slow pedal cycle-rickshaws + hand-pulled thelas,
      // a lumbering water tanker and a quicker emergency ambulance. All baked colours.
      buildInnerFleet('mumbai-inner-cycrick', makeCycleRickshawGeometry(), vcMat(0.62, 0.04), itCfg.cyc || 0, 3, 6, 0.02, () => [1, 1, 1], () => r2weather(0.13, 0.05));
      buildInnerFleet('mumbai-inner-thela', makeThelaGeometry(), vcMat(0.7, 0.04), itCfg.thela || 0, 2, 4, 0.0, () => [1, 1, 1], () => r2weather(0.13, 0.06));
      buildInnerFleet('mumbai-inner-tanker', makeWaterTankerGeometry(), vcMat(0.55, 0.14), itCfg.tanker || 0, 6, 11, 0.04, () => [1, 1, 1], () => r2weather(0.10, 0.02));
      buildInnerFleet('mumbai-inner-amb', makeAmbulanceGeometry(), vcMat(0.5, 0.12), itCfg.amb || 0, 10, 16, 0.04, () => [1, 1, 1], () => r2weather(0.06, 0.0));

      if (innerFleets.length) {
        const _zeroI = new THREE.Matrix4().makeScale(0, 0, 0);
        const cull2 = (itCfg.fade + 50) * (itCfg.fade + 50);
        const zSpan = INNER.zMax - INNER.zMin, xSpan = INNER.xMax - INNER.xMin;
        let icam = null;
        addUpdater((dt) => {
          const step = (dt > 0 && dt < 0.25) ? dt : 0.016;
          if (!icam) icam = scene.getObjectByProperty('isCamera', true);
          const camX = icam ? icam.position.x : 0, camZ = icam ? icam.position.z : 0;
          for (let f = 0; f < innerFleets.length; f++) {
            const fl = innerFleets[f];
            for (let i = 0; i < fl.n; i++) {
              const ax = fl.axis[i];
              let pos = fl.pos[i] + fl.dir[i] * fl.spd[i] * step;
              if (ax === 0) { if (pos > INNER.zMax) pos -= zSpan; else if (pos < INNER.zMin) pos += zSpan; }
              else { if (pos > INNER.xMax) pos -= xSpan; else if (pos < INNER.xMin) pos += xSpan; }
              fl.pos[i] = pos;
              const off = fl.dir[i] > 0 ? INNER.laneOff : -INNER.laneOff;
              let wx, wz;
              if (ax === 0) { wx = fl.fixed[i] + off; wz = pos; } else { wz = fl.fixed[i] + off; wx = pos; }
              const dx = wx - camX, dz = wz - camZ;
              if (dx * dx + dz * dz > cull2 || !innerOnLand(wx, wz)) { fl.mesh.setMatrixAt(i, _zeroI); }
              else { placeInner(fl.mesh, i, ax, fl.fixed[i], fl.dir[i], pos, fl.sX[i], fl.sY[i], fl.sZ[i], fl.lift); }
            }
            fl.mesh.instanceMatrix.needsUpdate = true;
          }
        });
      }
    }
  }

  // =========================================================================
  // 4c. INNER-GRID STREET INFRASTRUCTURE (MEDIUM+, instanced + distance-faded):
  // the playable interior (around the spawn) gets real junction + roadside
  // furniture — traffic signals + zebra crossings at the avenue×street junctions,
  // cobra-head street lights lining the carriageways, planted central medians,
  // bus-stop shelters, roadside hoardings and a foot-over-bridge. Everything is
  // concentrated NEAR SPAWN (the budget is spent where the player roams), reuses
  // existing materials/geometry (~0 new texture memory) and the shared
  // matrix-zeroing fader (zero per-frame allocation). Skipped on LOW.
  // =========================================================================
  if (tier !== 'low') {
    const avsI = innerAvenueXs();
    const stsI = innerStreetZs();
    const RH = INNER.roadHalf;            // carriageway half-width (6)
    const FOOT = INNER.walkHalf;          // footpath outer edge (9)
    const onLandIn = (x, z) => sample(x, z) >= landH * 0.5
      && x >= cityStartX(z) + 12
      && Math.hypot(x - ch.x, z - ch.z) > ch.r * 0.6;
    const d2o = (x, z) => x * x + z * z;  // squared distance to spawn/origin
    const P1 = (x, y, z, yaw, color) => ({ x, y, z, yaw, sx: 1, sy: 1, sz: 1, color });

    // junctions sorted nearest-spawn-first; decorate a per-tier budget of them.
    const junc = [];
    for (let a = 0; a < avsI.length; a++) for (let s = 0; s < stsI.length; s++) {
      const jx = avsI[a], jz = stsI[s];
      if (!onLandIn(jx, jz)) continue;
      junc.push({ x: jx, z: jz, d: d2o(jx, jz) });
    }
    junc.sort((p, q) => p.d - q.d);
    const nJunc = Math.min(junc.length, tier === 'medium' ? 10 : tier === 'high' ? 20 : 30);

    // -- traffic signals: a head on each of the four corners of each junction,
    //    set back to the kerb and facing the incoming lane --
    const sigList = [];
    const c = RH + 0.8;
    for (let j = 0; j < nJunc; j++) {
      const J = junc[j];
      sigList.push(P1(J.x + c, sample(J.x + c, J.z - c), J.z - c, Math.PI));
      sigList.push(P1(J.x - c, sample(J.x - c, J.z + c), J.z + c, 0));
      sigList.push(P1(J.x + c, sample(J.x + c, J.z + c), J.z + c, -Math.PI * 0.5));
      sigList.push(P1(J.x - c, sample(J.x - c, J.z - c), J.z - c, Math.PI * 0.5));
    }
    buildProps(sigList, makeSignalGeometry(), vcMat(0.6, 0.2), 'mumbai-inner-signals', true);

    // -- zebra crossings on each junction arm (one merged flat-quad mesh; stripes
    //    run parallel to the vehicle flow, repeated across the carriageway) --
    {
      const zN = Math.min(nJunc, tier === 'medium' ? 6 : tier === 'high' ? 12 : 18);
      const zPos = [], zCol = [], zIdx = [];
      const ZC = [0.84, 0.83, 0.78];
      const zquad = (x0, z0, x1, z1, x2, z2, x3, z3, y) => {
        const b = zPos.length / 3;
        zPos.push(x0, y, z0, x1, y, z1, x2, y, z2, x3, y, z3);
        for (let k = 0; k < 4; k++) zCol.push(ZC[0], ZC[1], ZC[2]);
        zIdx.push(b, b + 1, b + 2, b, b + 2, b + 3);
      };
      const acrossAvenue = (jx, bz, y) => { for (let xx = jx - RH + 0.3; xx < jx + RH - 0.5; xx += 1.0) zquad(xx, bz - 1.5, xx + 0.5, bz - 1.5, xx + 0.5, bz + 1.5, xx, bz + 1.5, y); };
      const acrossStreet = (jz, bx, y) => { for (let zz = jz - RH + 0.3; zz < jz + RH - 0.5; zz += 1.0) zquad(bx - 1.5, zz, bx - 1.5, zz + 0.5, bx + 1.5, zz + 0.5, bx + 1.5, zz, y); };
      for (let j = 0; j < zN; j++) {
        const J = junc[j], y0 = sample(J.x, J.z) + 0.11;
        acrossAvenue(J.x, J.z - (RH + 1.6), y0); acrossAvenue(J.x, J.z + (RH + 1.6), y0);
        acrossStreet(J.z, J.x - (RH + 1.6), y0); acrossStreet(J.z, J.x + (RH + 1.6), y0);
      }
      // Round 2 polish: a solid STOP LINE just outside each crossing arm — reads as a
      // real signalised junction + breaks up the plain double-yellow/kerb markings.
      // Merged into the SAME zebra mesh (0 new draw calls).
      const SL = [0.90, 0.89, 0.83];
      const slquad = (x0, z0, x1, z1, x2, z2, x3, z3, y) => {
        const b = zPos.length / 3;
        zPos.push(x0, y, z0, x1, y, z1, x2, y, z2, x3, y, z3);
        for (let k = 0; k < 4; k++) zCol.push(SL[0], SL[1], SL[2]);
        zIdx.push(b, b + 1, b + 2, b, b + 2, b + 3);
      };
      const so = RH + 3.3, st = 0.28;                 // bar offset past the zebra + half-thickness
      for (let j = 0; j < zN; j++) {
        const J = junc[j], y0 = sample(J.x, J.z) + 0.12;
        const xa = J.x - RH + 0.3, xb = J.x + RH - 0.3, za = J.z - RH + 0.3, zb = J.z + RH - 0.3;
        slquad(xa, J.z - so - st, xb, J.z - so - st, xb, J.z - so + st, xa, J.z - so + st, y0);   // S arm
        slquad(xa, J.z + so - st, xb, J.z + so - st, xb, J.z + so + st, xa, J.z + so + st, y0);   // N arm
        slquad(J.x - so - st, za, J.x - so + st, za, J.x - so + st, zb, J.x - so - st, zb, y0);   // W arm
        slquad(J.x + so - st, za, J.x + so + st, za, J.x + so + st, zb, J.x + so - st, zb, y0);   // E arm
      }
      if (zIdx.length) {
        const zg = new THREE.BufferGeometry();
        zg.setAttribute('position', new THREE.Float32BufferAttribute(zPos, 3));
        zg.setAttribute('color', new THREE.Float32BufferAttribute(zCol, 3));
        const zn = new Float32Array(zPos.length); for (let i = 1; i < zn.length; i += 3) zn[i] = 1;
        zg.setAttribute('normal', new THREE.Float32BufferAttribute(zn, 3));
        zg.setIndex(zIdx);
        const zmat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, metalness: 0.0, side: THREE.DoubleSide });
        zmat.polygonOffset = true; zmat.polygonOffsetFactor = -3.0; zmat.polygonOffsetUnits = -3.0;
        const zmesh = new THREE.Mesh(zg, zmat);
        zmesh.name = 'mumbai-inner-zebra'; zmesh.castShadow = false; zmesh.receiveShadow = false; zmesh.frustumCulled = false; zmesh.renderOrder = 3;
        root.add(zmesh);
      }
    }

    // -- cobra-head street lights lining the carriageways near spawn (arm over the
    //    road), alternating kerb sides; one instanced draw, faded --
    {
      const lightStep = tier === 'medium' ? 46 : tier === 'high' ? 38 : 32;
      const lr = tier === 'medium' ? 170 : tier === 'high' ? 240 : 320; const lr2 = lr * lr;
      const lights = [];
      for (let a = 0; a < avsI.length; a++) {
        const ax = avsI[a]; let k = 0;
        for (let z = INNER.zMin; z <= INNER.zMax; z += lightStep, k++) {
          if (d2o(ax, z) > lr2) continue;
          const side = (k % 2 === 0) ? 1 : -1;
          const x = ax + side * (RH + 1.2);
          if (!onLandIn(x, z)) continue;
          lights.push(P1(x, sample(x, z), z, side > 0 ? Math.PI : 0));
        }
      }
      for (let s = 0; s < stsI.length; s++) {
        const sz = stsI[s]; let k = 0;
        for (let x = INNER.xMin; x <= INNER.xMax; x += lightStep, k++) {
          if (d2o(x, sz) > lr2) continue;
          const side = (k % 2 === 0) ? 1 : -1;
          const z = sz + side * (RH + 1.2);
          if (!onLandIn(x, z)) continue;
          lights.push(P1(x, sample(x, z), z, side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5));
        }
      }
      buildProps(lights, makeStreetLightGeometry(), vcMat(0.55, 0.4), 'mumbai-inner-streetlights', true);
    }

    // -- planted central medians on the spawn-adjacent avenues (low kerb + soil bed
    //    with terracotta planters), with gaps left at the junctions for turns --
    {
      const medR = tier === 'medium' ? 80 : tier === 'high' ? 130 : 180; const medR2 = medR * medR;
      const medSeg = 4.0;
      const curbs = [], pots = [], balls = [];
      const CLAY = [0xf2e6dc, 0xeaddcf, 0xf0e2d2];
      const GREEN = [0xbfe0a0, 0xcfe6b0, 0xb6d99a, 0xc8e2a8];
      for (let a = 0; a < avsI.length; a++) {
        const ax = avsI[a]; let seg = 0;
        for (let z = INNER.zMin; z <= INNER.zMax; z += medSeg, seg++) {
          const zc = z + medSeg * 0.5;
          if (d2o(ax, zc) > medR2 || !onLandIn(ax, zc)) continue;
          let nearJ = false; for (let s = 0; s < stsI.length; s++) { if (Math.abs(zc - stsI[s]) < RH + 4) { nearJ = true; break; } }
          if (nearJ) continue;
          const y = sample(ax, zc);
          curbs.push({ x: ax, y, z: zc, sx: 1, sy: 1, sz: medSeg * 0.96, yaw: 0, color: 0xc7c0b2 });
          if (seg % 3 === 0) {
            pots.push({ x: ax, y: y + 0.28, z: zc, sx: 1, sy: 1, sz: 1, yaw: 0, color: CLAY[Math.floor(rng() * CLAY.length)] });
            balls.push({ x: ax, y: y + 1.02, z: zc, sx: 1, sy: 0.85, sz: 1, yaw: 0, color: GREEN[Math.floor(rng() * GREEN.length)] });
          }
        }
      }
      buildProps(curbs, makeMedianCurbGeometry(), vcMat(0.8, 0.04), 'mumbai-inner-medians', true);
      const potGeo2 = new THREE.CylinderGeometry(0.4, 0.3, 0.66, 9); potGeo2.translate(0, 0.33, 0);
      const ballGeo2 = new THREE.IcosahedronGeometry(0.46, 1);
      buildProps(pots, potGeo2, MumbaiPBR.terracotta(), 'mumbai-inner-median-pots', true);
      buildProps(balls, ballGeo2, MumbaiPBR.hedge(), 'mumbai-inner-median-greenery', true);
    }

    // -- bus-stop shelters on the footpath beside spawn-adjacent junctions --
    {
      const shel = [];
      const shelN = tier === 'medium' ? 3 : tier === 'high' ? 6 : 9;
      for (let j = 0; j < Math.min(nJunc, shelN); j++) {
        const J = junc[j];
        const x = J.x + RH + 2.6, z = J.z + 15;
        if (!onLandIn(x, z)) continue;
        shel.push(P1(x, sample(x, z), z, Math.PI));   // open side faces the road (-x)
      }
      buildProps(shel, makeBusShelterGeometry(), vcMat(0.62, 0.12), 'mumbai-inner-bus-shelters', true);
    }

    // -- roadside hoardings / billboards facing the inner carriageways near spawn --
    {
      const hoard = [];
      const hr = tier === 'medium' ? 150 : tier === 'high' ? 220 : 300; const hr2 = hr * hr;
      const hStep = tier === 'medium' ? 92 : tier === 'high' ? 72 : 58;
      for (let a = 0; a < avsI.length; a++) {
        const ax = avsI[a]; let k = 0;
        for (let z = INNER.zMin; z <= INNER.zMax; z += hStep, k++) {
          if (d2o(ax, z) > hr2) continue;
          const side = (k % 2 === 0) ? 1 : -1;
          const x = ax + side * (FOOT + 0.5);
          if (!onLandIn(x, z)) continue;
          // board front faces +z by default; rotate so it faces the road (∓x).
          hoard.push(P1(x, sample(x, z), z, side > 0 ? -Math.PI * 0.5 : Math.PI * 0.5, SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)]));
        }
      }
      buildProps(hoard, hoardingGeom, signMat, 'mumbai-inner-hoardings', true);
    }

    // -- a foot-over-bridge (skywalk) spanning a spawn-adjacent avenue --
    {
      const fobN = tier === 'medium' ? 1 : tier === 'high' ? 2 : 3;
      const L = 2 * FOOT + 2;                    // span the carriageway + both footpaths
      const fobs = [];
      // pick the avenues nearest spawn, place the bridge at a clear z near the player
      const aSorted = avsI.slice().sort((p, q) => Math.abs(p) - Math.abs(q));
      for (let i = 0; i < fobN && i < aSorted.length; i++) {
        const ax = aSorted[i];
        const z = (i % 2 === 0 ? 1 : -1) * (28 + i * 26);
        const cxm = ax;
        if (!onLandIn(cxm, z)) continue;
        fobs.push({ x: cxm - L / 2, y: sample(cxm, z), z, sx: 1, sy: 1, sz: 1, yaw: 0 });
      }
      buildProps(fobs, makeFootbridgeGeometry(L), vcMat(0.72, 0.06), 'mumbai-inner-footbridges', true);
    }
  }

  // =========================================================================
  // 4d. INNER-GRID KERB LIFE + MIXED-USE FRONTS (MEDIUM+, instanced + faded):
  // parked + red-light-queued vehicles along the inner kerbs, parked two-wheelers
  // on the footpaths, roadside MARKET stall clusters, ground-floor SHOPFRONTS
  // lining the street-facing tower faces (mixed-use), and small LOW-RISE corner
  // shop blocks for genuine building variety — all near the spawn, reusing
  // existing materials/geometry (~0 new texture memory) + the shared fader.
  // =========================================================================
  if (tier !== 'low') {
    const avsI = innerAvenueXs(); const stsI = innerStreetZs();
    const RH = INNER.roadHalf, FOOT = INNER.walkHalf, LO = INNER.laneOff;
    const onLandIn = (x, z) => sample(x, z) >= landH * 0.5
      && x >= cityStartX(z) + 12
      && Math.hypot(x - ch.x, z - ch.z) > ch.r * 0.6;
    const d2o = (x, z) => x * x + z * z;
    const nearStreet = (z) => { for (let s = 0; s < stsI.length; s++) if (Math.abs(z - stsI[s]) < RH + 5) return true; return false; };
    const junc = [];
    for (let a = 0; a < avsI.length; a++) for (let s = 0; s < stsI.length; s++) { const jx = avsI[a], jz = stsI[s]; if (onLandIn(jx, jz)) junc.push({ x: jx, z: jz, d: d2o(jx, jz) }); }
    junc.sort((p, q) => p.d - q.d);

    // ---- parked + red-light-queued CARS along the kerbs (one instanced draw) ----
    const cars = [];
    const parkR2 = (tier === 'medium' ? 165 : tier === 'high' ? 235 : 320) ** 2;
    const parkStepZ = tier === 'medium' ? 15 : tier === 'high' ? 11 : 9;
    const parkFrac = tier === 'medium' ? 0.5 : tier === 'high' ? 0.65 : 0.8;
    const carCol = () => (rng() < cfg.taxiFrac ? TAXI_YELLOW : CAR_PAL[Math.floor(rng() * CAR_PAL.length)]);
    for (let a = 0; a < avsI.length; a++) {
      const ax = avsI[a]; let k = 0;
      for (let z = INNER.zMin; z <= INNER.zMax; z += parkStepZ, k++) {
        if (d2o(ax, z) > parkR2 || nearStreet(z)) continue;
        const side = (k % 2 === 0) ? 1 : -1; const x = ax + side * (RH + 1.1);
        if (!onLandIn(x, z) || rng() > parkFrac) continue;
        cars.push({ x, y: sample(x, z) + 0.05, z, yaw: side > 0 ? 0 : Math.PI, sx: 0.97, sy: 0.95, sz: 0.97, color: carCol() });
      }
    }
    const qJ = Math.min(junc.length, tier === 'medium' ? 4 : tier === 'high' ? 8 : 12);
    for (let j = 0; j < qJ; j++) {
      const J = junc[j];
      for (let n = 0; n < 3; n++) {
        const z = J.z - (RH + 3) - n * 5.0, x = J.x + LO;
        if (!onLandIn(x, z)) continue;
        cars.push({ x, y: sample(x, z) + 0.05, z, yaw: 0, sx: 0.97, sy: 0.95, sz: 0.97, color: carCol() });
      }
    }
    buildProps(cars, makeCarGeometry(), vcMat(0.45, 0.35), 'mumbai-inner-parked-cars', true);

    // ---- parked two-wheelers herringboned on the inner footpaths ----
    const scoots = [];
    const scR2 = (tier === 'medium' ? 150 : tier === 'high' ? 220 : 300) ** 2;
    const scStep = tier === 'medium' ? 3.4 : tier === 'high' ? 2.8 : 2.4;
    const scFrac = tier === 'medium' ? 0.4 : tier === 'high' ? 0.6 : 0.75;
    for (let a = 0; a < avsI.length; a++) {
      const ax = avsI[a]; let k = 0;
      for (let z = INNER.zMin; z <= INNER.zMax; z += scStep, k++) {
        if (d2o(ax, z) > scR2 || nearStreet(z) || rng() > scFrac) continue;
        const side = (k % 2 === 0) ? 1 : -1; const x = ax + side * (FOOT - 0.6);
        if (!onLandIn(x, z)) continue;
        scoots.push({ x, y: sample(x, z), z, yaw: (side > 0 ? 0.5 : Math.PI - 0.5), sx: 1, sy: 1, sz: 1, color: CAR_PAL[Math.floor(rng() * CAR_PAL.length)] });
      }
    }
    buildProps(scoots, makeScooterGeometry(), vcMat(0.5, 0.42), 'mumbai-inner-scooters', true);

    // ---- roadside MARKET stall clusters near the spawn ----
    const carts = [], canopies = [], mthelas = [];
    const mkN = Math.min(junc.length, tier === 'medium' ? 2 : tier === 'high' ? 4 : 6);
    for (let m = 0; m < mkN; m++) {
      const J = junc[m];
      const side = (m % 2 === 0) ? 1 : -1;
      const baseX = J.x + side * (RH + 2.4);
      const startZ = J.z + 16 + m * 1.5;
      if (!onLandIn(baseX, startZ)) continue;
      const yaw = side > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
      const nCarts = 3 + (tier === 'ultra' ? 1 : 0);
      for (let c = 0; c < nCarts; c++) {
        const z = startZ + c * 2.4;
        if (!onLandIn(baseX, z)) continue;
        carts.push({ x: baseX, y: sample(baseX, z), z, yaw, sx: 1, sy: 1, sz: 1, color: weatherHex(0.13, 0.07) });
        canopies.push({ x: baseX, y: sample(baseX, z), z, yaw, sx: 1, sy: 1, sz: 1, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
      }
      const tz = startZ - 2.4;
      if (onLandIn(baseX + side * 1.4, tz)) mthelas.push({ x: baseX + side * 1.4, y: sample(baseX + side * 1.4, tz), z: tz, yaw: side > 0 ? 0 : Math.PI, sx: 1, sy: 1, sz: 1, color: weatherHex(0.12, 0.06) });
    }
    buildProps(carts, makeStallCartGeometry(), vcMat(0.7, 0.05), 'mumbai-inner-market-carts', true);
    buildProps(canopies, makeStallCanopyGeometry(), shopMat, 'mumbai-inner-market-canopies', true);
    buildProps(mthelas, makeThelaGeometry(), vcMat(0.7, 0.04), 'mumbai-inner-market-thelas', true);

    // ---- ground-floor SHOPFRONTS lining the street-facing tower faces (mixed-use)
    //      + small LOW-RISE corner shop blocks (added building variety) ----
    const bodies = [], signs = [];
    const towersInner = towersA.concat(towersB, towersC, towersD);
    const shR2 = (tier === 'medium' ? 200 : tier === 'high' ? 300 : 430) ** 2;
    const shFrac = tier === 'medium' ? 0.6 : tier === 'high' ? 0.78 : 0.92;
    const pushBays = (fx, fz, alongZ, frontage, yaw, by) => {
      const nBays = Math.max(1, Math.round(frontage / 5.0)), realBay = frontage / nBays;
      for (let kb = 0; kb < nBays; kb++) {
        const t = (kb + 0.5) / nBays - 0.5;
        const bx = alongZ ? fx : fx + t * frontage;
        const bz = alongZ ? fz + t * frontage : fz;
        bodies.push({ x: bx, y: by, z: bz, yaw, sx: 1, sy: 1, sz: realBay * 0.94, color: weatherHex(0.13, 0.04) });
        if (rng() < 0.72) signs.push({ x: bx, y: by, z: bz, yaw, sx: 1, sy: 1, sz: realBay * 0.94, color: SIGN_PAL[Math.floor(rng() * SIGN_PAL.length)] });
      }
    };
    for (let i = 0; i < towersInner.length; i++) {
      const b = towersInner[i];
      if (d2o(b.cx, b.cz) > shR2 || rng() > shFrac) continue;
      let dav = Infinity, ax = 0; for (let a = 0; a < avsI.length; a++) { const dd = Math.abs(b.cx - avsI[a]); if (dd < dav) { dav = dd; ax = avsI[a]; } }
      let dst = Infinity, sz = 0; for (let s = 0; s < stsI.length; s++) { const dd = Math.abs(b.cz - stsI[s]); if (dd < dst) { dst = dd; sz = stsI[s]; } }
      const useAve = dav <= dst, faceHalf = useAve ? b.depth / 2 : b.wz / 2;
      const minD = useAve ? dav : dst, faceToRoad = minD - faceHalf;
      if (faceToRoad < 1.0 || faceToRoad > 16) continue;
      if (useAve) { const sgn = ax >= b.cx ? 1 : -1; pushBays(b.cx + sgn * (faceHalf + 0.12), b.cz, true, b.wz * 0.9, sgn > 0 ? 0 : Math.PI, b.by); }
      else { const sgn = sz >= b.cz ? 1 : -1; pushBays(b.cx, b.cz + sgn * (faceHalf + 0.12), false, b.depth * 0.9, sgn > 0 ? -Math.PI * 0.5 : Math.PI * 0.5, b.by); }
    }

    // low-rise corner blocks: small 2–4 storey shop buildings tucked on clear
    // junction corners (kept off the carriageways + clear of the towers).
    const blocks = [], blkN = tier === 'medium' ? 6 : tier === 'high' ? 12 : 18;
    let placed = 0;
    for (let j = 0; j < junc.length && placed < blkN; j++) {
      const J = junc[j];
      for (const sgx of [1, -1]) for (const sgz of [1, -1]) {
        if (placed >= blkN) break;
        const w = 5 + rng() * 4, d = 5 + rng() * 3, h = 6 + rng() * 8;
        const cx = J.x + sgx * (RH + 3 + d / 2), cz = J.z + sgz * (RH + 3 + w / 2);
        const by = sample(cx, cz);
        if (by < landH * 0.5 || Math.hypot(cx - ch.x, cz - ch.z) < ch.r) continue;
        let clash = false;
        for (let i = 0; i < towersInner.length; i++) { const b = towersInner[i]; if (Math.abs(b.cx - cx) < (b.depth + d) / 2 + 1 && Math.abs(b.cz - cz) < (b.wz + w) / 2 + 1) { clash = true; break; } }
        if (clash) continue;
        blocks.push({ cx, cz, by, depth: d, wz: w, h, fm: 2.8 + rng() * 0.8, color: CONC_PAL[Math.floor(rng() * CONC_PAL.length)] });
        // shopfront on the side facing the junction's avenue
        pushBays(cx - sgx * (d / 2 + 0.12), cz, true, w * 0.92, sgx > 0 ? Math.PI : 0, by);
        placed++;
      }
    }
    if (blocks.length) {
      const lowriseGeom = new THREE.BoxGeometry(1, 1, 1); lowriseGeom.translate(0, 0.5, 0);
      buildBldgMesh(blocks, lowriseGeom, facadeMat, 'mumbai-inner-lowrise', { fade: true, uvScale: true });
    }
    buildProps(bodies, makeShopBodyGeometry(), vcMat(0.62, 0.05), 'mumbai-inner-shopfronts', true);
    buildProps(signs, makeShopSignAwningGeometry(), shopMat, 'mumbai-inner-shop-signs', true);
  }

  // =========================================================================
  // UPDATERS — traffic motion + throttled distance fade (zero alloc)
  // =========================================================================
  if (addUpdater && fleets.length) {
    // Moving vehicles can't use the matrix-zeroing fader (their matrices are
    // rewritten each frame), so they self-cull here: far ones collapse to a
    // zero-scale (degenerate) matrix so distant traffic costs no fragments.
    const _zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    const trafCull2 = (cfg.fadeRadius + 40) * (cfg.fadeRadius + 40);
    let trafCam = null;
    addUpdater((dt) => {
      const step = (dt > 0 && dt < 0.25) ? dt : 0.016;
      if (!trafCam) trafCam = scene.getObjectByProperty('isCamera', true);
      const camX = trafCam ? trafCam.position.x : 0, camZ = trafCam ? trafCam.position.z : 0;
      for (let f = 0; f < fleets.length; f++) {
        const fl = fleets[f];
        for (let i = 0; i < fl.moving; i++) {
          let z = fl.z[i] + fl.dir[i] * fl.spd[i] * step;
          if (z > carZ1) z -= carSpan; else if (z < carZ0) z += carSpan;
          fl.z[i] = z;
          const vx = roadCenterX(z) + fl.lane[i];
          if (trafCam && ((vx - camX) * (vx - camX) + (z - camZ) * (z - camZ)) > trafCull2) {
            fl.mesh.setMatrixAt(i, _zeroMat);
          } else {
            placeVehicle(fl.mesh, i, z, fl.lane[i], fl.dir[i], fl.sX[i], fl.sY[i], fl.sZ[i], fl.lift);
          }
        }
        fl.mesh.instanceMatrix.needsUpdate = true;
      }
    });
  }

  if (addUpdater && faders.length) {
    const FADE_MARGIN = 60;
    const fin2 = cfg.fadeRadius * cfg.fadeRadius;
    const fout2 = (cfg.fadeRadius + FADE_MARGIN) * (cfg.fadeRadius + FADE_MARGIN);
    const _fm = new THREE.Matrix4();
    const _zero = new THREE.Matrix4().makeScale(0, 0, 0);
    let cam = null, accum = 0;
    addUpdater((dt) => {
      accum += dt;
      if (accum < 0.22) return;
      accum = 0;
      if (!cam) cam = scene.getObjectByProperty('isCamera', true);
      if (!cam) return;
      const camX = cam.position.x, camZ = cam.position.z;
      for (let k = 0; k < faders.length; k++) {
        const f = faders[k];
        let dirty = false;
        for (let i = 0; i < f.n; i++) {
          const dx = f.bx[i] - camX, dz = f.bz[i] - camZ;
          const d2 = dx * dx + dz * dz;
          if (f.vis[i]) {
            if (d2 > fout2) { f.mesh.setMatrixAt(i, _zero); f.vis[i] = 0; dirty = true; }
          } else if (d2 < fin2) {
            _fm.fromArray(f.baseMat, i * 16); f.mesh.setMatrixAt(i, _fm); f.vis[i] = 1; dirty = true;
          }
        }
        if (dirty) f.mesh.instanceMatrix.needsUpdate = true;
      }
    });
  }

  // Shared-uTime tick for the vertex-animated materials (laundry sway). Uses the
  // updater's elapsed clock, with a dt fallback — zero per-frame allocation.
  if (addUpdater && myTimeMats.length) {
    let lacc = 0;
    addUpdater((dt, elapsed) => {
      lacc = (typeof elapsed === 'number' && elapsed > 0) ? elapsed : (lacc + ((dt > 0 && dt < 0.5) ? dt : 0.016));
      for (let i = 0; i < myTimeMats.length; i++) myTimeMats[i].uniforms.uTime.value = lacc;
    });
  }

  // ----- Summary -----
  try {
    console.log('[mumbai/city] built', {
      tier,
      deco: deco.length, fins: fins.length, balconies: balconies.length,
      shopfronts: { base: shopBases.length, awnings: awnings.length, signs: shopSigns.length },
      taxiFrac: cfg.taxiFrac, movingRick: cfg.movingRick, hoardingStep: cfg.hoardingStep,
      towerArchetypes: { glassCurtain: towersA.length, masonry: towersB.length, briseSoleil: towersC.length, colonial: towersD.length, landmarks: landmarks.length },
      textured: 'procedural PBR @1024 MEDIUM (albedo+normal+rough+bakedAO+detail+cavity); 7 archetypes: facade(2x2 lit windows)/concrete/marble/shopfront/glass-curtain/brise-soleil/colonial',
      detail: 'shopfronts + quoins + string courses + balcony railings + roof tanks/AC/antennae/vents + cables + wall-AC + drainpipes + kiosks; 8-kind decal atlas (posters/graffiti/grime/water/rust)',
      streetLife: 'MEDIUM+: parked scooters + bus shelters + twin dustbins + feeder pillars + flowering gulmohar trees + median planters (all instanced + faded)',
      pbrTextureMemMB: getTextureBudgetMB(),
      roof: { tanks: tanks.length, ac: acs.length, antennae: ants.length, signs: signsRoof.length, dishes: dishes.length, mumties: mumties.length, note: 'tanks/AC/antennae = HIGH/ULTRA; rooftop signs/dishes/mumties = MEDIUM+' },
      windowAC: acUnits.length,
      vertexDetailR2: 'MEDIUM+ vertex-color geometry (0 new texture mem): hanging laundry (hem-flutter VS) + rooftop satellite dishes + mumties + construction tower cranes; all instanced + distance-faded',
      vertexDetailR3: 'MEDIUM+ vertex-color geometry (0 new texture mem): rooftop solar heaters + terrace potted plants (faded) + Marine Drive foot-over-bridges (1/2/3 per tier, always-on) + city-side pedestrian guardrail (continuous, 1 draw)',
      vertexDetailR4: 'MEDIUM+ vertex-color geometry (0 new texture mem): delivery tempos (chhota hathi) added to the moving+parked traffic fleet (1 instanced draw + 1 updater entry)',
      vertexDetailR6: 'REFINEMENT (0 new texture mem): stepped Art-Deco roof crowns on a varied front-row subset (1 faded instanced draw) for a non-uniform "Queen\'s Necklace" skyline + per-instance weathering tints on rooftop AC/vents/dishes/mumties, vendor carts, wall-AC + drainpipes (instanceColor only, 0 new draws)',
      urbanFabricR7: 'URBAN FABRIC (MEDIUM+, ~0 new texture mem, all near-spawn/instanced/faded): inner-grid traffic VARIETY on the existing allocation-free updater (cycle-rickshaws + hand-pulled thelas + water tanker + ambulance); inner-grid INFRASTRUCTURE = junction traffic signals + zebra crossings + cobra-head street lights + planted central medians + bus-stop shelters + roadside hoardings + a skywalk; KERB LIFE = parked + red-light-queued cars, footpath two-wheelers, market stall clusters; MIXED-USE = ground-floor shopfronts (body + signboard/awning bays) lining the street-facing tower faces + low-rise corner shop blocks (obstacles). Reuses asphalt/sign/shop/facade/terracotta/hedge materials + vertex-color/instanceColor only.',
      urbanFabricR8: 'ROUND 2 VARIETY/COHESION (≈0 new draw calls, 0 new texture mem; dedicated r2 stream leaves rng + varRng bit-for-bit intact): per-instance WEATHERING tints (instanceColor) on Art-Deco bodies + all 4 tower archetypes + landmarks + low-rise AND on the baked vehicle fleets (buses/auto-rickshaws/tempos/cycle-rickshaws/thelas/water-tanker/ambulance, coastal + inner) so clone-y instances read as individually sun-faded/dusty units; enriched DECO/GLASS/CONC/CAR/STONE palettes for more base-hue variety; junction STOP LINES merged into the existing inner zebra mesh (0 new draws) for a real signalised-junction read.',
      roofCrowns: roofCrowns.length,
      railing: railList.length, lamps: lampList.length, palms: palmList.length,
      carsMoving: cfg.movingCars, busesMoving: cfg.movingBuses, temposMoving: cfg.movingTempo,
      towerStep: cfg.towerStep, towerMaxX: cfg.towerMaxX, towerHeightMax: cfg.towerHeightMax,
      fadedMeshes: faders.length, fadeRadius: cfg.fadeRadius,
    });
  } catch (e) { /* console may be absent */ }
}

export default buildCity;
