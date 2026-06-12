/**
 * hostelsSports.js — SVNIT campus: named hostel ("Bhavan") blocks, the sports +
 * SW precinct, and the north main gate. Fully procedural, instanced, tier-gated.
 *
 *  1. HOSTELS: a named multi-storey block at EACH entry in `layout.HOSTELS`
 *     (boys center-east + Gajjar Bhavan Hostel south-west, girls' Bhavans NE
 *     including MTB Bhavan Hostel, the SVP guest house
 *     north). ONE instanced building template with per-instance height/colour and
 *     a PER-INSTANCE facade UV scale (window grids tile ~1 floor / 3 m on every
 *     block). Concrete balconies + a name signboard per hostel. AABB obstacles.
 *  2. SPORTS + SW precinct (updated ZONES): 400 m maroon athletics track around a
 *     green football infield, paved SAC ground, Volleyball ground + net, the
 *     Dept. of Physical Education + SVNIT Gym + SK Shooting Academy buildings,
 *     the Chandramauleshwar Temple (shikhara spire), instanced floodlights/goals.
 *  3. NORTH MAIN GATE (ZONES.gate, x=0): pillared arch + 'SVNIT' sign + a
 *     boundary-wall stretch.
 *
 * Tracks/courts/fields stay walkable; buildings + temple + gate get obstacles.
 * Shadows: only the big buildings/temple cast, and only on HIGH/ULTRA.
 *
 * Contract (see layout.js): export function buildHostelsSports(scene, ctx).
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SVNIT, ZONES, HOSTELS, groundY } from './layout.js';
import { SvnitMaterials } from './textures.js';

// instanceColor MULTIPLIES the warm CC0 facade base (~0xc9c0b2) -> cream/ochre.
const BOYS_PAL = [0xeee6d5, 0xe2d6bd, 0xeaddc2, 0xd9cfb8, 0xe7dcc6, 0xddd0b6];
const GIRLS_PAL = [0xf3e7d3, 0xf4ead6, 0xefe2d8, 0xf1e8da, 0xf2e0cf];
const GUEST_COL = 0xeae0cf;
// roof-tank tints (instanceColor multiplies the near-white baked tank body)
const TANK_PAL = [0x2b2d31, 0x3f7d52, 0x6a6f78, 0xe8e8e8, 0x2f5a86];
const GRASS_HEX = '#9bbd6a';
const INFIELD_HEX = '#6fae57';
const TRACK_HEX = '#933a3a';
const TWO_PI = Math.PI * 2;

// ---------------------------------------------------------------------------
// Geometry / texture helpers (module scope; no per-frame work)
// ---------------------------------------------------------------------------

function addColor(geom, hex) {
  const c = new THREE.Color(hex);
  const n = geom.attributes.position.count;
  const arr = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b; }
  geom.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geom;
}

/** Inject a per-instance `aUvScale` so the shared facade photo tiles ~1 floor
 *  per few metres on every instance, independent of its matrix scale. */
function patchFacadeUv(mat) {
  if (!mat || mat.userData._uvScalePatched) return mat;
  mat.userData._uvScalePatched = true;
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader = 'attribute vec2 aUvScale;\n' + shader.vertexShader.replace(
      '#include <uv_vertex>',
      '#include <uv_vertex>\n' +
      '\tvec2 _uvScl = aUvScale.x > 0.0 ? aUvScale : vec2( 1.0 );\n' +
      '\t#ifdef USE_MAP\n\t\tvMapUv *= _uvScl;\n\t#endif\n' +
      '\t#ifdef USE_NORMALMAP\n\t\tvNormalMapUv *= _uvScl;\n\t#endif\n' +
      '\t#ifdef USE_ROUGHNESSMAP\n\t\tvRoughnessMapUv *= _uvScl;\n\t#endif'
    );
  };
  mat.needsUpdate = true;
  return mat;
}

/** Text signboard texture (SVNIT gate + each Bhavan name). */
function makeLabelTexture(text, opts = {}) {
  if (typeof document === 'undefined') return null;
  const W = 256, H = 96;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  g.fillStyle = opts.bg || '#0b3d91'; g.fillRect(0, 0, W, H);
  g.strokeStyle = opts.border || '#ffffff'; g.lineWidth = 6; g.strokeRect(5, 5, W - 10, H - 10);
  g.fillStyle = opts.fg || '#ffffff';
  g.font = `bold ${opts.size || 34}px sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, W / 2, H / 2 + 2, W - 26);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Stadium (rounded-rect with full semicircle ends) sub-path. */
function stadiumPath(g, x, y, w, h) {
  const r = h / 2;
  g.beginPath();
  g.moveTo(x + r, y); g.lineTo(x + w - r, y);
  g.arc(x + w - r, y + r, r, -Math.PI / 2, Math.PI / 2);
  g.lineTo(x + r, y + h);
  g.arc(x + r, y + r, r, Math.PI / 2, -Math.PI / 2);
  g.closePath();
}

/** 400 m athletics track: maroon oval + 8 white lanes (with a start/finish line)
 *  around a marked-out green football infield (centre circle, penalty boxes, goal
 *  areas, penalty spots/arcs). Higher-res canvas so lane edges read at range. */
function makeTrackTexture() {
  if (typeof document === 'undefined') return null;
  const W = 1024, H = 640;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  g.fillStyle = GRASS_HEX; g.fillRect(0, 0, W, H);
  const m = 52;
  stadiumPath(g, m, m, W - 2 * m, H - 2 * m); g.fillStyle = TRACK_HEX; g.fill();
  // fine tartan speckle on the track surface
  for (let i = 0; i < 1400; i++) {
    const x = Math.random() * W, y = Math.random() * H;
    g.fillStyle = `rgba(${120 + (Math.random() * 40) | 0},${50 + (Math.random() * 24) | 0},${50 + (Math.random() * 24) | 0},0.18)`;
    g.fillRect(x, y, 2, 2);
  }
  const lanes = 8, trackW = 80, laneSp = trackW / lanes;
  g.strokeStyle = '#f3f1ec'; g.lineWidth = 3;
  for (let i = 0; i <= lanes; i++) { const d = m + laneSp * i; stadiumPath(g, d, d, W - 2 * d, H - 2 * d); g.stroke(); }
  // start/finish line across the lanes on the home straight (bottom)
  g.lineWidth = 4;
  g.beginPath(); g.moveTo(W * 0.62, H - m); g.lineTo(W * 0.62, H - m - trackW); g.stroke();
  const inset = m + trackW;
  stadiumPath(g, inset, inset, W - 2 * inset, H - 2 * inset); g.fillStyle = INFIELD_HEX; g.fill();
  // football pitch markings on the infield
  const ix = inset + 30, iy = inset + 22, iw = W - 2 * ix, ih = H - 2 * iy, cx = W / 2, cy = H / 2;
  g.strokeStyle = 'rgba(255,255,255,0.9)'; g.lineWidth = 3;
  g.strokeRect(ix, iy, iw, ih);
  g.beginPath(); g.moveTo(cx, iy); g.lineTo(cx, iy + ih); g.stroke();
  g.beginPath(); g.arc(cx, cy, 46, 0, TWO_PI); g.stroke();
  g.beginPath(); g.arc(cx, cy, 3, 0, TWO_PI); g.fillStyle = '#ffffff'; g.fill();
  const pbW = 78, pbH = 200, gaW = 30, gaH = 110;
  for (const side of [0, 1]) {
    const ex = side ? ix + iw : ix, dir = side ? -1 : 1;
    g.strokeRect(ex - (side ? pbW : 0), cy - pbH / 2, pbW, pbH);             // penalty box
    g.strokeRect(ex - (side ? gaW : 0), cy - gaH / 2, gaW, gaH);            // goal area
    g.beginPath(); g.arc(ex + dir * 54, cy, 4, 0, TWO_PI); g.fill();        // penalty spot
    g.beginPath(); g.arc(ex + dir * 54, cy, 40, side ? Math.PI * 0.62 : -Math.PI * 0.38, side ? Math.PI * 1.38 : Math.PI * 0.38); g.stroke(); // penalty arc
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Clay practice courts: kabaddi (mid + baulk + lobby lines) or kho-kho (central
 *  lane + cross-lane ticks + end poles). One small canvas, shared per kind. */
function makeClayCourtTexture(kind) {
  if (typeof document === 'undefined') return null;
  const W = 320, H = 200;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  g.fillStyle = kind === 'khokho' ? '#c08a4a' : '#b5673a'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#f4f4f4'; g.lineWidth = 4; g.strokeRect(16, 16, W - 32, H - 32);
  if (kind === 'kabaddi') {
    g.beginPath(); g.moveTo(W / 2, 16); g.lineTo(W / 2, H - 16); g.stroke();
    g.lineWidth = 2.5;
    for (const fx of [W / 2 - 44, W / 2 + 44]) { g.beginPath(); g.moveTo(fx, 16); g.lineTo(fx, H - 16); g.stroke(); }
    for (const lx of [40, W - 40]) { g.beginPath(); g.moveTo(lx, 16); g.lineTo(lx, H - 16); g.stroke(); }
  } else {
    g.beginPath(); g.moveTo(40, H / 2); g.lineTo(W - 40, H / 2); g.stroke();
    g.lineWidth = 2.5;
    for (let i = 1; i < 8; i++) { const x = 40 + (W - 80) * i / 8; g.beginPath(); g.moveTo(x, H / 2 - 10); g.lineTo(x, H / 2 + 10); g.stroke(); }
    g.fillStyle = '#6a4a2a'; for (const lx of [40, W - 40]) { g.beginPath(); g.arc(lx, H / 2, 6, 0, TWO_PI); g.fill(); }
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Bright emissive lamp faces for the floodlight pylons (separate so they bloom
 *  without lighting the matte pole). Matches makeFloodlightGeometry head layout. */
function makeFloodlightGlowGeometry() {
  const parts = [];
  for (let lx = -1; lx <= 1; lx++) for (let ly = -1; ly <= 1; ly += 2) {
    parts.push(new THREE.BoxGeometry(0.8, 0.62, 0.1).translate(lx * 1.05, 20.4 + ly * 0.42, 0.78));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  return merged;
}

/** Cricket practice nets: a 3-bay cage (back + top + divider nets) on a pole
 *  frame, mouth facing +x. Base at y=0. */
function makePracticeNetsGeometry() {
  const NET = 0x23272d, POLE = 0x8a9097, parts = [];
  const bays = 3, bw = 3.6, L = bays * bw, H = 3.2, D = 6.0;
  parts.push(addColor(new THREE.BoxGeometry(0.08, H, L).translate(-D / 2, H / 2, 0), NET));   // back net
  parts.push(addColor(new THREE.BoxGeometry(D, 0.06, L).translate(0, H, 0), NET));            // top net
  for (let i = 0; i <= bays; i++) { const z = -L / 2 + i * bw; parts.push(addColor(new THREE.BoxGeometry(D, H, 0.06).translate(0, H / 2, z), NET)); } // dividers
  for (const z of [-L / 2, L / 2]) for (const x of [-D / 2, D / 2]) parts.push(addColor(new THREE.CylinderGeometry(0.08, 0.08, H + 0.2, 6).translate(x, (H + 0.2) / 2, z), POLE));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Volleyball court: clay surface + white boundary / centre / attack lines. */
function makeVolleyTexture() {
  if (typeof document === 'undefined') return null;
  const W = 320, H = 200;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  g.fillStyle = '#bf8a5a'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#f4f4f4'; g.lineWidth = 4;
  g.strokeRect(20, 24, W - 40, H - 48);
  g.beginPath(); g.moveTo(W / 2, 24); g.lineTo(W / 2, H - 24); g.stroke();
  g.lineWidth = 2.5;
  for (const fx of [W / 2 - 56, W / 2 + 56]) { g.beginPath(); g.moveTo(fx, 24); g.lineTo(fx, H - 24); g.stroke(); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Tall floodlight pylon: pole + tilted lamp head with bright lamp faces. */
function makeFloodlightGeometry() {
  const parts = [];
  const pole = new THREE.CylinderGeometry(0.22, 0.4, 20, 6); pole.translate(0, 10, 0); addColor(pole, 0x565b5f); parts.push(pole);
  const head = new THREE.BoxGeometry(3.4, 1.8, 0.5); head.translate(0, 20.4, 0.45); addColor(head, 0x33373a); parts.push(head);
  for (let lx = -1; lx <= 1; lx++) {
    for (let ly = -1; ly <= 1; ly += 2) {
      const lamp = new THREE.BoxGeometry(0.78, 0.6, 0.16); lamp.translate(lx * 1.05, 20.4 + ly * 0.42, 0.7); addColor(lamp, 0xfff6d6); parts.push(lamp);
    }
  }
  return mergeGeometries(parts, false);
}

/** Football goal: two posts + crossbar (mouth faces +Z). */
function makeGoalGeometry() {
  const parts = [];
  const W = 7.3, Hh = 2.44;
  const pL = new THREE.BoxGeometry(0.13, Hh, 0.13); pL.translate(-W / 2, Hh / 2, 0); addColor(pL, 0xffffff); parts.push(pL);
  const pR = new THREE.BoxGeometry(0.13, Hh, 0.13); pR.translate(W / 2, Hh / 2, 0); addColor(pR, 0xffffff); parts.push(pR);
  const bar = new THREE.BoxGeometry(W, 0.13, 0.13); bar.translate(0, Hh, 0); addColor(bar, 0xffffff); parts.push(bar);
  return mergeGeometries(parts, false);
}

/** Volleyball net: two posts + net + white tape (net spans Z). */
function makeNetGeometry() {
  const parts = [];
  const span = 9;
  for (const pz of [-span / 2, span / 2]) { const p = new THREE.CylinderGeometry(0.08, 0.1, 2.6, 6); p.translate(0, 1.3, pz); addColor(p, 0x444a4d); parts.push(p); }
  const net = new THREE.BoxGeometry(0.06, 1.0, span); net.translate(0, 1.9, 0); addColor(net, 0x23272d); parts.push(net);
  const tape = new THREE.BoxGeometry(0.09, 0.09, span); tape.translate(0, 2.4, 0); addColor(tape, 0xf2f2f2); parts.push(tape);
  return mergeGeometries(parts, false);
}

/** Chandramauleshwar Temple — Nagara-style: moulded jagati (plinth) + entrance
 *  steps, garbhagriha with corner pilasters + gavaksha band, a tapering shikhara
 *  with vertical lata ribs (+ corner urushringa mini-spires on HQ), amalaka /
 *  kalasha finial, and a pillared mandapa porch with a samvarana roof, hanging
 *  bell + dhvaja staff. All baked-colour -> still ONE merged mesh. `hq` adds the
 *  finer carving (mini-spires) only; everything else is shared across tiers. */
function makeTempleGeometry(hq) {
  const parts = [];
  const STONE = 0xe8dcc2, STONE2 = 0xd6c6a4, SAFFRON = 0xe8852a, GOLD = 0xf4c542, MAROON = 0x7a1f1f, BRASS = 0xb5892f, DARK = 0x3a3a3a;
  const P = (g, c) => parts.push(addColor(g, c));

  // jagati (moulded plinth) + cornice + entrance steps (+Z)
  P(new THREE.BoxGeometry(14, 1.4, 14).translate(0, 0.7, 0), STONE2);
  P(new THREE.BoxGeometry(14.6, 0.3, 14.6).translate(0, 1.45, 0), STONE);
  for (let i = 0; i < 3; i++) P(new THREE.BoxGeometry(6, 0.32, 1.2).translate(0, 0.32 + i * 0.32, 7.0 + i * 0.7), STONE);

  // garbhagriha (sanctum) + corner pilasters + carved bands
  P(new THREE.BoxGeometry(8, 5, 8).translate(0, 3.9, 0), STONE);
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) P(new THREE.BoxGeometry(0.7, 5.0, 0.7).translate(sx * 3.62, 3.9, sz * 3.62), STONE2);
  P(new THREE.BoxGeometry(8.3, 0.5, 8.3).translate(0, 6.1, 0), SAFFRON);
  P(new THREE.BoxGeometry(8.6, 0.26, 8.6).translate(0, 6.42, 0), STONE2);

  // shikhara: tapering tiers + a central lata rib on each face
  let y = 6.55, s = 7;
  for (let i = 0; i < 7; i++) {
    P(new THREE.BoxGeometry(s, 1.0, s).translate(0, y + 0.5, 0), i % 2 ? STONE2 : STONE);
    if (i < 6) for (let f = 0; f < 4; f++) {
      const rib = new THREE.BoxGeometry(0.5, 1.04, 0.18).translate(0, y + 0.5, s * 0.5 + 0.02);
      rib.rotateY(f / 4 * TWO_PI); P(rib, SAFFRON);
    }
    y += 1.0; s *= 0.82;
  }
  // urushringa (corner mini-spires) on HQ for a fuller Nagara silhouette
  if (hq) for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    let yy = 7.0, ss = 1.9;
    for (let k = 0; k < 3; k++) { P(new THREE.BoxGeometry(ss, 0.8, ss).translate(sx * 2.6, yy + 0.4, sz * 2.6), k % 2 ? STONE : STONE2); yy += 0.78; ss *= 0.76; }
  }
  // amalaka + kalasha + tip
  P(new THREE.CylinderGeometry(1.4, 1.7, 0.8, 12).translate(0, y + 0.4, 0), STONE);
  P(new THREE.SphereGeometry(0.7, 10, 8).translate(0, y + 1.25, 0), GOLD);
  P(new THREE.ConeGeometry(0.22, 0.9, 8).translate(0, y + 2.1, 0), GOLD);

  // mandapa porch (+Z): platform, 4 pillars, architrave, pyramidal samvarana roof
  P(new THREE.BoxGeometry(9, 0.6, 5).translate(0, 4.4, 7.0), STONE2);
  for (const px of [-3.2, -1.1, 1.1, 3.2]) P(new THREE.CylinderGeometry(0.4, 0.46, 3.2, 10).translate(px, 2.9, 8.6), STONE);
  P(new THREE.BoxGeometry(9, 0.5, 0.7).translate(0, 4.62, 8.95), STONE);
  let ry = 4.9, rs = 9.0;
  for (let i = 0; i < 4; i++) { P(new THREE.BoxGeometry(rs, 0.5, 5.0 - i * 0.7).translate(0, ry + 0.25, 7.2), i % 2 ? SAFFRON : STONE2); ry += 0.5; rs *= 0.8; }
  P(new THREE.SphereGeometry(0.45, 8, 7).translate(0, ry + 0.3, 7.2), GOLD);

  // brass bell in the porch + dhvaja (flag staff with pennant)
  P(new THREE.BoxGeometry(0.06, 0.5, 0.06).translate(0, 4.3, 8.6), DARK);
  P(new THREE.CylinderGeometry(0.22, 0.3, 0.5, 10).translate(0, 3.98, 8.6), BRASS);
  P(new THREE.CylinderGeometry(0.08, 0.1, 5.0, 8).translate(4.7, 3.95, 7.0), 0xcfd2d6);
  P(new THREE.BoxGeometry(1.2, 0.8, 0.05).translate(5.35, 5.6, 7.0), MAROON);

  return mergeGeometries(parts, false);
}

/** Sawtooth (north-light) industrial roof, centred at origin with base y=0. */
function makeWorkshopRoofGeometry(w, d, riseH) {
  const parts = [];
  const teeth = 4, tw = w / teeth;
  const ang = Math.atan2(riseH, tw), slopeLen = Math.sqrt(tw * tw + riseH * riseH);
  for (let i = 0; i < teeth; i++) {
    const x0 = -w / 2 + i * tw;
    const panel = new THREE.BoxGeometry(slopeLen, 0.16, d); panel.rotateZ(ang); panel.translate(x0 + tw / 2, riseH / 2, 0); addColor(panel, 0x9aa0a3); parts.push(panel);
    const strip = new THREE.BoxGeometry(0.18, riseH, d); strip.translate(x0 + tw, riseH / 2, 0); addColor(strip, 0x3a4750); parts.push(strip);  // glazed north light
  }
  return mergeGeometries(parts, false);
}

/** Rooftop water tank (dark steel stand + legs + pale poly tank). Baked colours:
 *  the tank body is near-white so a per-instance instanceColor tints just the tank
 *  while the dark stand stays dark. Base at y=0. */
function makeWaterTankGeometry() {
  const parts = [];
  for (const sx of [-0.6, 0.6]) for (const sz of [-0.6, 0.6]) {
    const leg = new THREE.BoxGeometry(0.12, 1.05, 0.12); leg.translate(sx, 0.525, sz); addColor(leg, 0x202225); parts.push(leg);
  }
  const frame = new THREE.BoxGeometry(1.5, 0.16, 1.5); frame.translate(0, 1.05, 0); addColor(frame, 0x2c2e33); parts.push(frame);
  const tank = new THREE.CylinderGeometry(0.92, 0.98, 1.5, 12); tank.translate(0, 1.9, 0); addColor(tank, 0xf4f4f4); parts.push(tank);
  const lid = new THREE.CylinderGeometry(0.64, 0.92, 0.34, 12); lid.translate(0, 2.82, 0); addColor(lid, 0xe2e2e2); parts.push(lid);
  return mergeGeometries(parts, false);
}

/** Hostel entrance porch: cantilever slab + maroon fascia + 2 posts + step.
 *  Local geometry projects toward -x (the campus-facing wall). Base at y=0. */
function makeHostelCanopyGeometry() {
  const parts = [];
  const step = new THREE.BoxGeometry(3.4, 0.2, 6.6); step.translate(-1.6, 0.1, 0); addColor(step, 0xb9b3a6); parts.push(step);
  const slab = new THREE.BoxGeometry(2.8, 0.24, 6.0); slab.translate(-1.4, 3.1, 0); addColor(slab, 0xe7ddc6); parts.push(slab);
  const fascia = new THREE.BoxGeometry(0.18, 0.5, 6.0); fascia.translate(-2.74, 2.96, 0); addColor(fascia, 0x7a1f1f); parts.push(fascia);
  for (const pz of [-2.5, 2.5]) { const post = new THREE.CylinderGeometry(0.12, 0.14, 3.1, 8); post.translate(-2.6, 1.55, pz); addColor(post, 0x6a6f78); parts.push(post); }
  return mergeGeometries(parts, false);
}

/** Roadside bus-stop shelter: roof + posts + back glass + bench + route sign.
 *  Long axis along z; OPEN side faces +x (toward the road). Base at y=0. */
function makeBusStopGeometry() {
  const STEEL = 0x8a9097, ROOF = 0x2f6ea0, GLASS = 0x9fb6c2, BENCH = 0x8a5a32, SIGN = 0x0b3d91;
  const L = 6.0, D = 2.8, postH = 2.8, parts = [];
  parts.push(addColor(new THREE.BoxGeometry(D + 0.6, 0.22, L + 0.6).translate(0, postH + 0.1, 0), ROOF));
  for (const sx of [-D / 2 + 0.15, D / 2 - 0.15]) for (const sz of [-L / 2 + 0.15, L / 2 - 0.15]) {
    parts.push(addColor(new THREE.BoxGeometry(0.12, postH, 0.12).translate(sx, postH / 2, sz), STEEL));
  }
  parts.push(addColor(new THREE.BoxGeometry(0.08, 2.1, L).translate(-D / 2, 1.15, 0), GLASS));            // back glass screen
  parts.push(addColor(new THREE.BoxGeometry(0.5, 0.1, L - 0.6).translate(-D / 2 + 0.55, 0.5, 0), BENCH)); // bench seat
  parts.push(addColor(new THREE.BoxGeometry(0.4, 0.5, L - 0.6).translate(-D / 2 + 0.55, 0.25, 0), STEEL));// bench support
  parts.push(addColor(new THREE.BoxGeometry(0.12, 0.9, 1.8).translate(D / 2, 2.05, L / 2 - 0.2), SIGN));  // route sign
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Notice board: two posts + framed board + a few colour notice papers (face +z). */
function makeNoticeBoardGeometry() {
  const POST = 0x6a6f78, BOARD = 0x394a3a, FRAME = 0xddd0b6;
  const NOTES = [0xf2f2f2, 0xf2c14e, 0xe2554b, 0x9fc3e8, 0xbfe0c0];
  const parts = [];
  for (const sx of [-0.72, 0.72]) parts.push(addColor(new THREE.BoxGeometry(0.1, 2.2, 0.1).translate(sx, 1.1, 0), POST));
  parts.push(addColor(new THREE.BoxGeometry(2.12, 1.42, 0.06).translate(0, 1.7, -0.04), FRAME));
  parts.push(addColor(new THREE.BoxGeometry(2.0, 1.3, 0.06).translate(0, 1.7, 0.0), BOARD));
  let k = 0;
  for (const ox of [-0.62, 0.0, 0.62]) for (const oy of [1.96, 1.46]) {
    parts.push(addColor(new THREE.BoxGeometry(0.5, 0.36, 0.02).translate(ox, oy, 0.05), NOTES[k++ % NOTES.length]));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Basketball / tennis court line-markings on a clay/green base (decal plane). */
function makeCourtTexture(kind) {
  if (typeof document === 'undefined') return null;
  const W = 320, H = 200;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d'); if (!g) return null;
  g.fillStyle = kind === 'tennis' ? '#2f6b46' : '#b5673a'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#f4f4f4'; g.lineWidth = 4; g.strokeRect(18, 18, W - 36, H - 36);
  g.beginPath(); g.moveTo(W / 2, 18); g.lineTo(W / 2, H - 18); g.stroke();
  g.beginPath(); g.arc(W / 2, H / 2, 26, 0, Math.PI * 2); g.stroke();
  if (kind === 'tennis') {
    g.lineWidth = 2.5;
    for (const sx of [70, W - 70]) { g.beginPath(); g.moveTo(sx, 18); g.lineTo(sx, H - 18); g.stroke(); }
    g.beginPath(); g.moveTo(70, H / 2); g.lineTo(W - 70, H / 2); g.stroke();
    for (const sy of [40, H - 40]) { g.beginPath(); g.moveTo(18, sy); g.lineTo(W - 18, sy); g.stroke(); }
  } else {
    g.lineWidth = 3;
    g.strokeRect(18, H / 2 - 30, 46, 60); g.strokeRect(W - 64, H / 2 - 30, 46, 60);
    g.beginPath(); g.arc(64, H / 2, 22, -Math.PI / 2, Math.PI / 2); g.stroke();
    g.beginPath(); g.arc(W - 64, H / 2, 22, Math.PI / 2, Math.PI * 1.5); g.stroke();
  }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; return t;
}

/** Cricket sightscreen: tall white panel on legs (faces ±z). Base at y=0. */
function makeSightscreenGeometry() {
  const parts = [addColor(new THREE.BoxGeometry(8, 5, 0.2).translate(0, 3.0, 0), 0xf2f2ee)];
  for (const sx of [-3, 3]) parts.push(addColor(new THREE.BoxGeometry(0.3, 3, 0.3).translate(sx, 1.5, -0.25), 0x9a9ea6));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Flagpole flying a baked tricolour (the entrance flag row). Base at y=0. */
function makeFlagpoleGeometry() {
  const poleH = 8.5, parts = [
    addColor(new THREE.CylinderGeometry(0.5, 0.6, 0.4, 10).translate(0, 0.2, 0), 0xb9b3a6),
    addColor(new THREE.CylinderGeometry(0.09, 0.12, poleH, 8).translate(0, poleH / 2, 0), 0xcfd2d6),
    addColor(new THREE.SphereGeometry(0.16, 8, 6).translate(0, poleH + 0.12, 0), 0xf4c542),
  ];
  const top = poleH - 0.3, fw = 2.2, fh = 1.5, bandH = fh / 3, fx0 = 0.14, bands = [0xff9933, 0xffffff, 0x138808];
  for (let i = 0; i < 3; i++) parts.push(addColor(new THREE.BoxGeometry(fw, bandH, 0.05).translate(fx0 + fw / 2, top - bandH * (i + 0.5), 0), bands[i]));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Rooftop DTH satellite dish: foot plate + short mast + tilted parabolic dish +
 *  LNB arm/feed. Baked colours -> one instanced mesh. Base at y=0. */
function makeSatelliteDishGeometry() {
  const MAST = 0x9a9ea6, FOOT = 0x6a6f78, DISH = 0xeae6dc, ARM = 0x5b5f66, LNB = 0x2a2c30;
  const parts = [
    addColor(new THREE.BoxGeometry(0.5, 0.07, 0.5).translate(0, 0.035, 0), FOOT),
    addColor(new THREE.CylinderGeometry(0.06, 0.07, 0.9, 6).translate(0, 0.48, 0), MAST),
  ];
  const dish = new THREE.CylinderGeometry(0.0, 0.42, 0.17, 14, 1, true); // shallow open cone -> dish
  dish.rotateX(-0.95); dish.translate(0, 0.96, 0.16);
  parts.push(addColor(dish, DISH));
  parts.push(addColor(new THREE.CylinderGeometry(0.03, 0.03, 0.52, 5).rotateX(0.72).translate(0, 0.98, 0.5), ARM));
  parts.push(addColor(new THREE.BoxGeometry(0.1, 0.1, 0.14).translate(0, 1.14, 0.62), LNB));
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** A hostel clothesline: two short posts + a cord with several hanging garments
 *  (baked bright colours, slight size variety). Spans ~6 m along local z; the
 *  laundry faces ±x (campus-facing balcony wall). Base at y=0. */
function makeClotheslineGeometry() {
  const POST = 0x9a9ea6, CORD = 0x33363b;
  const CLOTH = [0xe25563, 0xf2c14e, 0x4d8bff, 0x46c06b, 0xf2f2f2, 0x9b6bcf, 0xef7d3b, 0x2bb3a3];
  const span = 6.0, postH = 1.55, parts = [];
  for (const pz of [-span / 2, span / 2]) parts.push(addColor(new THREE.CylinderGeometry(0.05, 0.06, postH, 6).translate(0, postH / 2, pz), POST));
  parts.push(addColor(new THREE.BoxGeometry(0.04, 0.04, span).translate(0, postH - 0.05, 0), CORD)); // cord
  for (let i = 0; i < 6; i++) {
    const z = -span / 2 + span * ((i + 0.5) / 6);
    const h = 0.5 + (i % 3) * 0.13;
    parts.push(addColor(new THREE.BoxGeometry(0.05, h, 0.42).translate(0, postH - 0.05 - h / 2, z), CLOTH[(i * 3) % CLOTH.length]));
  }
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Founder statue on a stone pedestal with a plaque (bronze figure). Base at y=0. */
function makeStatueGeometry() {
  const STONE = 0xd9d2c2, DK = 0xb7ad97, BRONZE = 0x6e5a3a, PLATE = 0x4a3a22;
  const parts = [
    addColor(new THREE.CylinderGeometry(2.4, 2.8, 0.6, 16).translate(0, 0.3, 0), DK),
    addColor(new THREE.BoxGeometry(2.2, 3.0, 2.2).translate(0, 2.1, 0), STONE),
    addColor(new THREE.BoxGeometry(2.4, 0.3, 2.4).translate(0, 3.7, 0), DK),
    addColor(new THREE.BoxGeometry(1.2, 0.7, 0.1).translate(0, 2.0, 1.11), PLATE),
    addColor(new THREE.BoxGeometry(0.9, 1.7, 0.6).translate(0, 4.75, 0), BRONZE),
    addColor(new THREE.BoxGeometry(1.4, 0.5, 0.5).translate(0, 5.4, 0), BRONZE),
    addColor(new THREE.SphereGeometry(0.34, 10, 8).translate(0, 6.0, 0), BRONZE),
  ];
  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeVertexNormals();
  return merged;
}

// ---- Per-tier knobs -------------------------------------------------------
function tierCfg(tier) {
  // chajja (window sun-hoods) + plinth/string-course/pilaster detail are cheap
  // instanced boxes, so MEDIUM gets a tasteful set; drainpipes / AC boxes / roof
  // solar kits + window-grille detail are gated to HIGH/ULTRA. Shadows stay HQ-only.
  switch (tier) {
    case 'low':   return { balconies: false, floodCount: 4, wallStep: 18, shadow: false, chajja: false, drain: false, ac: 0, hq: false, dishes: 0, laundry: 0 };
    case 'high':  return { balconies: true,  floodCount: 9, wallStep: 10, shadow: true,  chajja: true,  drain: true,  ac: 6, hq: true,  dishes: 2, laundry: 4 };
    case 'ultra': return { balconies: true,  floodCount: 9, wallStep: 9,  shadow: true,  chajja: true,  drain: true,  ac: 9, hq: true,  dishes: 3, laundry: 6 };
    default:      return { balconies: true,  floodCount: 6, wallStep: 12, shadow: false, chajja: true,  drain: false, ac: 0, hq: false, dishes: 1, laundry: 2 };
  }
}

function groupColor(group, rng) {
  if (group === 'girls') return GIRLS_PAL[Math.floor(rng() * GIRLS_PAL.length)];
  if (group === 'guest') return GUEST_COL;
  return BOYS_PAL[Math.floor(rng() * BOYS_PAL.length)];
}

// ---------------------------------------------------------------------------
export function buildHostelsSports(scene, ctx) {
  const root = (ctx && ctx.group) || scene;
  const rng = (ctx && ctx.rng) || Math.random;
  const sample = (ctx && ctx.terrainSampler) || groundY;
  const QM = (ctx && ctx.qualityManager) || {};
  const tier = (QM.params && QM.params.tier) || 'medium';
  const aniso = Math.max(1, (QM.params && QM.params.anisotropy) || 4);
  const cfg = tierCfg(tier);
  const registerObstacle = (ctx && ctx.registerObstacle) || function () {};
  const G = SVNIT.groundLevel;
  // Shared building name-sign atlas (committed once by index.js after all builders).
  const signs = (ctx && ctx.signs) || null;
  const addSign = (text, x, y, z, nx, nz, width, height) => {
    if (signs && text) signs.add({ text, x, y, z, nx, nz, width, height: height || 1.05 });
  };

  // ----- Build-time scratch -----
  const _M = new THREE.Matrix4();
  const _Q = new THREE.Quaternion();
  const _P = new THREE.Vector3();
  const _S = new THREE.Vector3(1, 1, 1);
  const _COL = new THREE.Color();
  const _UP = new THREE.Vector3(0, 1, 0);

  // ----- Shared materials -----
  const facadeMat = patchFacadeUv(SvnitMaterials.facade().clone());  // cloned so the per-instance UV patch is isolated
  const concreteMat = SvnitMaterials.concrete();                      // balconies, gate pillars, wall
  const pavingMat = SvnitMaterials.paving();                          // SAC multipurpose ground
  const vcMat = (rough, metal) => new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: rough, metalness: metal });

  // Generic instanced-prop builder (pos / scale / yaw / optional instanceColor).
  const addProps = (geom, mat, items, name, castShadow) => {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(geom, mat, items.length);
    mesh.name = name; mesh.frustumCulled = false; mesh.castShadow = !!castShadow; mesh.receiveShadow = false;
    let hasColor = false;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      _Q.setFromAxisAngle(_UP, it.yaw || 0);
      _P.set(it.x, it.y, it.z); _S.set(it.sx || 1, it.sy || 1, it.sz || 1);
      _M.compose(_P, _Q, _S); mesh.setMatrixAt(i, _M);
      if (it.color != null) { _COL.setHex(it.color); mesh.setColorAt(i, _COL); hasColor = true; }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (hasColor && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    root.add(mesh);
    return mesh;
  };

  // Flat ground decal (walkable: track / court).
  const addGroundPlane = (tex, cx, cz, w, d, name, fallback) => {
    const geo = new THREE.PlaneGeometry(w, d); geo.rotateX(-Math.PI / 2);
    if (tex) tex.anisotropy = aniso;
    const mat = new THREE.MeshStandardMaterial({ map: tex || null, color: tex ? 0xffffff : (fallback || 0x9bbd6a), roughness: 0.96, metalness: 0 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(cx, sample(cx, cz) + 0.08, cz);
    mesh.name = name; mesh.castShadow = false; mesh.receiveShadow = false;
    root.add(mesh);
    return mesh;
  };

  // =========================================================================
  // 1. HOSTELS — one named block per layout.HOSTELS entry (+ sports buildings)
  // =========================================================================
  const buildings = [];   // { cx, cz, by, depth(x), length(z), h, color, name, isHostel }
  for (let i = 0; i < HOSTELS.length; i++) {
    const e = HOSTELS[i];
    const guest = e.group === 'guest';
    const depth = 18 + rng() * 5;                                  // x extent
    const length = (guest ? 40 : 50) + rng() * 18;                 // z extent (long axis)
    const floors = guest ? 3 + Math.floor(rng() * 2) : 4 + Math.floor(rng() * 4);
    buildings.push({ cx: e.x, cz: e.z, by: sample(e.x, e.z), depth, length, h: floors * 3.2, color: groupColor(e.group, rng), name: e.name, isHostel: true });
  }
  const nHostels = buildings.length;
  // Sports-precinct buildings (same instanced template).
  const addBldg = (zone, h, color, name) => buildings.push({ cx: zone.x, cz: zone.z, by: sample(zone.x, zone.z), depth: zone.w, length: zone.d, h, color, name, isHostel: false });
  addBldg(ZONES.physEd, 11, 0xdad7ce, 'Dept. of Physical Education');
  addBldg(ZONES.gym, 14, 0xd6d4cc, 'SVNIT Gym');
  addBldg(ZONES.shootingRange, 8, 0xcfccc2, 'SK Shooting Academy');

  const bldGeom = new THREE.BoxGeometry(1, 1, 1); bldGeom.translate(0, 0.5, 0);
  const bldMesh = new THREE.InstancedMesh(bldGeom, facadeMat, buildings.length);
  bldMesh.name = 'svnit-buildings';
  bldMesh.frustumCulled = false; bldMesh.castShadow = cfg.shadow; bldMesh.receiveShadow = false;
  const bldUv = new THREE.InstancedBufferAttribute(new Float32Array(buildings.length * 2), 2);
  bldGeom.setAttribute('aUvScale', bldUv);

  const balconies = [];
  const parapets = [];   // light coping cap on every block (crisp cornice line)
  const tanks = [];      // iconic rooftop water tanks (hostels)
  const canopies = [];   // hostel entrance porches (campus-facing -x wall)
  const plinths = [];    // darker ground-floor base band (every block)
  const courses = [];    // per-floor RCC string courses (slab lines) wrapping blocks
  const pilasters = [];  // vertical corner pilasters (structure)
  const chajjas = [];    // window sun-hoods on the long faces (MEDIUM+)
  const mumties = [];     // rooftop stairwell heads (hostels)
  const doors = [];       // recessed entrance doorway (hostels)
  const drains = [];      // facade downpipes (HQ)
  const acs = [];         // window AC boxes (HQ)
  const aprons = [];      // paved apron skirt around each block (merged decal)
  const dishes = [];      // rooftop DTH satellite dishes (hostels; MEDIUM+)
  const clotheslines = [];// hostel balcony laundry lines (MEDIUM+)
  const FLOOR_H = 3.2;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    _P.set(b.cx, b.by - 0.3, b.cz); _Q.identity(); _S.set(b.depth, b.h + 0.3, b.length);
    _M.compose(_P, _Q, _S); bldMesh.setMatrixAt(i, _M);
    _COL.setHex(b.color); bldMesh.setColorAt(i, _COL);
    const uTiles = Math.max(1, Math.round(Math.max(b.depth, b.length) / 3.2));
    bldUv.setXY(i, uTiles, Math.max(1, Math.round(b.h / 3.2)));
    registerObstacle({ type: 'aabb', x0: b.cx - b.depth / 2, x1: b.cx + b.depth / 2, z0: b.cz - b.length / 2, z1: b.cz + b.length / 2, top: b.by + b.h });

    const hx = b.depth / 2, hz = b.length / 2;
    const floors = Math.max(1, Math.round(b.h / FLOOR_H));

    parapets.push({ x: b.cx, y: b.by + b.h + 0.16, z: b.cz, sx: b.depth + 0.8, sy: 0.46, sz: b.length + 0.8 });
    // darker plinth band grounds every block; corner pilasters add structure; RCC
    // string courses mark each floor slab.
    plinths.push({ x: b.cx, y: b.by + 0.6, z: b.cz, sx: b.depth + 0.7, sy: 1.2, sz: b.length + 0.7 });
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) pilasters.push({ x: b.cx + sx * hx, y: b.by + b.h / 2, z: b.cz + sz * hz, sx: 0.55, sy: b.h, sz: 0.55 });
    for (let f = 1; f < floors; f++) courses.push({ x: b.cx, y: b.by + f * FLOOR_H, z: b.cz, sx: b.depth + 0.5, sy: 0.22, sz: b.length + 0.5 });
    // window sun-hoods (chajja) along both long faces, just under each floor slab
    if (cfg.chajja) for (let f = 1; f < floors; f++) {
      const yy = b.by + f * FLOOR_H - 0.55;
      chajjas.push({ x: b.cx, y: yy, z: b.cz + hz + 0.35, sx: b.depth + 0.3, sy: 0.16, sz: 0.7 });
      chajjas.push({ x: b.cx, y: yy, z: b.cz - hz - 0.35, sx: b.depth + 0.3, sy: 0.16, sz: 0.7 });
    }
    aprons.push({ x: b.cx, z: b.cz, w: b.depth + 5, d: b.length + 5, y: b.by + 0.05 });

    if (cfg.balconies && b.isHostel) {
      const westX = b.cx - b.depth / 2;
      for (let f = 1; f < floors; f++) balconies.push({ x: westX - 0.18, y: b.by + f * FLOOR_H, z: b.cz, sx: 0.42, sy: 0.18, sz: b.length * 0.96 });
    }
    if (b.isHostel) {
      tanks.push({ x: b.cx + b.depth * 0.22, y: b.by + b.h + 0.46, z: b.cz - b.length * 0.32, color: TANK_PAL[i % TANK_PAL.length] });
      if (b.h > 14) tanks.push({ x: b.cx - b.depth * 0.18, y: b.by + b.h + 0.46, z: b.cz + b.length * 0.30, color: TANK_PAL[(i + 2) % TANK_PAL.length] });
      if (tier !== 'low') canopies.push({ x: b.cx - b.depth / 2, y: b.by, z: b.cz });
      mumties.push({ x: b.cx - b.depth * 0.18, y: b.by + b.h + 1.25, z: b.cz + b.length * 0.26, sx: 3.0, sy: 2.5, sz: 3.0 });
      doors.push({ x: b.cx - hx - 0.04, y: b.by + 1.35, z: b.cz, sx: 0.3, sy: 2.7, sz: 2.6 });
      if (cfg.drain) for (const sz of [-1, 1]) drains.push({ x: b.cx - hx - 0.12, y: b.by + b.h / 2, z: b.cz + sz * (hz - 0.6) });
      if (cfg.ac > 0) {
        let placed = 0;
        for (let f = 1; f < floors && placed < cfg.ac; f++) {
          for (const zf of [-0.3, 0.0, 0.3]) {
            if (placed >= cfg.ac) break;
            acs.push({ x: b.cx + hx + 0.18, y: b.by + f * FLOOR_H - 1.4, z: b.cz + zf * b.length, sx: 0.36, sy: 0.5, sz: 0.7 });
            placed++;
          }
        }
      }
      // rooftop DTH dishes (scattered on the slab) + balcony clotheslines.
      for (let k = 0; k < cfg.dishes; k++) {
        dishes.push({ x: b.cx + (rng() - 0.5) * (b.depth - 1.6), y: b.by + b.h + 0.18, z: b.cz + (rng() - 0.5) * (b.length - 1.6), yaw: rng() * TWO_PI });
      }
      const lf = Math.min(cfg.laundry, floors - 1);
      if (lf > 0) {
        const span = b.length * 0.8, nSeg = Math.max(1, Math.floor(span / 6.0));
        for (let f = 1; f <= lf; f++) {
          for (let sIdx = 0; sIdx < nSeg; sIdx++) {
            const z = b.cz - span / 2 + (sIdx + 0.5) * (span / nSeg);
            clotheslines.push({ x: b.cx - hx - 0.55, y: b.by + f * FLOOR_H + 1.05, z, yaw: 0 });
          }
        }
      }
    }
  }
  bldMesh.instanceMatrix.needsUpdate = true;
  if (bldMesh.instanceColor) bldMesh.instanceColor.needsUpdate = true;
  bldUv.needsUpdate = true;
  root.add(bldMesh);

  // Shared light-plaster cap material for cornices/courses/hoods (one definition,
  // good batching). Plinth/pilasters/mumty reuse the textured concrete.
  const plasterMat = new THREE.MeshStandardMaterial({ color: 0xe6ddc8, roughness: 0.88, metalness: 0.0 });
  addProps(new THREE.BoxGeometry(1, 1, 1), concreteMat, balconies, 'svnit-hostel-balconies', false);
  addProps(new THREE.BoxGeometry(1, 1, 1), plasterMat, parapets, 'svnit-parapets', cfg.shadow);
  // plinths + corner pilasters + rooftop mumties all share concreteMat, the unit
  // box AND castShadow=cfg.shadow at every tier -> one InstancedMesh (was 3 draw
  // calls). Per-instance transforms make this pixel-identical to the split meshes.
  addProps(new THREE.BoxGeometry(1, 1, 1), concreteMat, plinths.concat(pilasters, mumties), 'svnit-block-structure', cfg.shadow);
  // string courses + window chajjas share plasterMat, the unit box and never cast
  // shadows -> one InstancedMesh (was 2 draw calls). Same visuals at every tier.
  addProps(new THREE.BoxGeometry(1, 1, 1), plasterMat, courses.concat(chajjas), 'svnit-floor-bands', false);
  addProps(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x20262b, roughness: 0.4, metalness: 0.2 }), doors, 'svnit-hostel-doors', false);
  addProps(new THREE.CylinderGeometry(0.09, 0.09, 1, 8), new THREE.MeshStandardMaterial({ color: 0x6a6f78, roughness: 0.7, metalness: 0.2 }), drains, 'svnit-drainpipes', false);
  addProps(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xdfe0dc, roughness: 0.6, metalness: 0.12 }), acs, 'svnit-ac-units', false);
  addProps(makeWaterTankGeometry(), vcMat(0.78, 0.05), tanks, 'svnit-roof-tanks', false);
  addProps(makeHostelCanopyGeometry(), vcMat(0.82, 0.0), canopies, 'svnit-hostel-canopies', cfg.shadow);
  // iconic Indian-hostel detail: rooftop DTH dishes + balcony laundry (MEDIUM+).
  addProps(makeSatelliteDishGeometry(), vcMat(0.7, 0.1), dishes, 'svnit-dth-dishes', false);
  addProps(makeClotheslineGeometry(), vcMat(0.92, 0.0), clotheslines, 'svnit-clotheslines', false);

  // Paved apron skirt around every block (default UVs -> concrete tiles a few
  // times across each apron; merged to a single draw call).
  if (aprons.length) {
    const apGeos = [];
    for (const ap of aprons) {
      const g = new THREE.PlaneGeometry(ap.w, ap.d); g.rotateX(-Math.PI / 2); g.translate(ap.x, ap.y, ap.z);
      apGeos.push(g);
    }
    const apMerged = mergeGeometries(apGeos, false);
    for (const g of apGeos) g.dispose();
    if (apMerged) {
      const apMesh = new THREE.Mesh(apMerged, concreteMat);
      apMesh.name = 'svnit-hostel-aprons'; apMesh.receiveShadow = true; apMesh.castShadow = false;
      root.add(apMesh);
    }
  }

  // A name board ABOVE the entrance of EVERY building, via the shared sign atlas
  // (one merged draw call campus-wide). Hostels: over the campus-facing (-x) wall
  // entrance porch. Sports blocks (Dept. of Physical Education / SVNIT Gym / SK
  // Shooting Academy): over the north (+z), campus-facing wall. Names from
  // layout.HOSTELS + the sports-zone identities (real names, not invented).
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i];
    if (b.isHostel) {
      addSign(b.name, b.cx - b.depth / 2 - 0.15, b.by + 4.0, b.cz, -1, 0, Math.min(11, b.length * 0.6));
    } else {
      addSign(b.name, b.cx, b.by + Math.min(b.h - 1.6, 4.8), b.cz + b.length / 2 + 0.15, 0, 1, Math.min(Math.max(b.depth * 0.5, 4.5), 9));
    }
  }

  // =========================================================================
  // 2. SPORTS + SW precinct
  // =========================================================================
  const ath = ZONES.athletics;     // { x:-20, z:-185, w:220, d:140 }
  addGroundPlane(makeTrackTexture(), ath.x, ath.z, 210, 132, 'svnit-athletics-track');

  // SAC multipurpose ground (paved). Bake world-metre UVs so the shared paving
  // tiles true-to-scale (~2.5 m) instead of stretching one photo over the court.
  const sac = ZONES.sacGround;     // { x:-95, z:-240, w:110, d:90 }
  const sacGeo = new THREE.PlaneGeometry(sac.w, sac.d); sacGeo.rotateX(-Math.PI / 2);
  {
    const uv = sacGeo.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * sac.w, uv.getY(i) * sac.d);
    uv.needsUpdate = true;
  }
  const sacMesh = new THREE.Mesh(sacGeo, pavingMat);
  sacMesh.position.set(sac.x, sample(sac.x, sac.z) + 0.06, sac.z);
  sacMesh.name = 'svnit-sac-ground'; sacMesh.castShadow = false; sacMesh.receiveShadow = true;
  root.add(sacMesh);

  // Volleyball ground + net.
  const vb = ZONES.volleyball;     // { x:72, z:-350, w:60, d:42 }
  addGroundPlane(makeVolleyTexture(), vb.x, vb.z, 28, 16, 'svnit-volleyball');
  const net = new THREE.Mesh(makeNetGeometry(), vcMat(0.7, 0.05));
  net.position.set(vb.x, sample(vb.x, vb.z) + 0.05, vb.z);
  net.name = 'svnit-volleyball-net'; net.castShadow = false;
  root.add(net);

  // Chandramauleshwar Temple (SW) with shikhara spire.
  const tmp = ZONES.temple;        // { x:-150, z:-290, w:30, d:30 }
  const temple = new THREE.Mesh(makeTempleGeometry(cfg.hq), vcMat(0.7, 0.05));
  temple.position.set(tmp.x, sample(tmp.x, tmp.z), tmp.z);
  temple.name = 'svnit-temple'; temple.castShadow = cfg.shadow; temple.receiveShadow = false;
  root.add(temple);
  registerObstacle({ type: 'aabb', x0: tmp.x - 7, x1: tmp.x + 7, z0: tmp.z - 7, z1: tmp.z + 9, top: temple.position.y + 8 });
  // name plaque over the mandapa (north) entrance, on the sanctum/shikhara front
  addSign('Chandramauleshwar Temple', tmp.x, sample(tmp.x, tmp.z) + 7.2, tmp.z + 4.4, 0, 1, 6.5, 1.2);

  // Central Workshop / Stores (SW, beside Gajjar Bhavan Hostel) — a LOW industrial shed:
  // single-storey, wide concrete body, sawtooth north-light roof, roller shutters.
  const cw = ZONES.centralWorkshop;
  if (cw) {
    const wBy = sample(cw.x, cw.z), bodyH = 7, roofRise = 2.2;
    const body = new THREE.Mesh(new THREE.BoxGeometry(cw.w, bodyH, cw.d), concreteMat);
    body.position.set(cw.x, wBy + bodyH / 2, cw.z);
    body.name = 'svnit-central-workshop'; body.castShadow = cfg.shadow; body.receiveShadow = false;
    root.add(body);
    const roof = new THREE.Mesh(makeWorkshopRoofGeometry(cw.w, cw.d, roofRise), vcMat(0.7, 0.25));
    roof.position.set(cw.x, wBy + bodyH, cw.z);
    roof.name = 'svnit-workshop-roof'; roof.castShadow = cfg.shadow; roof.receiveShadow = false;
    root.add(roof);
    // Roller-shutter doors along the campus-facing (+Z) long side (instanced).
    const nSh = 5, span = cw.w - 8, step = span / nSh;
    const shutters = [];
    for (let i = 0; i < nSh; i++) shutters.push({ x: cw.x - span / 2 + step * (i + 0.5), y: wBy + 2.4, z: cw.z + cw.d / 2 + 0.06, color: 0x8b9296 });
    addProps(new THREE.BoxGeometry(step * 0.72, 4.6, 0.14),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5, metalness: 0.5 }), shutters, 'svnit-workshop-shutters', false);
    registerObstacle({ type: 'aabb', x0: cw.x - cw.w / 2, x1: cw.x + cw.w / 2, z0: cw.z - cw.d / 2, z1: cw.z + cw.d / 2, top: wBy + bodyH + roofRise });
    // name board over the campus-facing (+z) roller-shutter entrance
    addSign('Central Workshop', cw.x, wBy + 5.8, cw.z + cw.d / 2 + 0.15, 0, 1, Math.min(Math.max(cw.w * 0.4, 4.5), 9));
  }

  // Floodlight pylons around athletics + SAC + volleyball (tier-gated count).
  const floodAll = [
    { x: ath.x - 100, z: ath.z - 64, tx: ath.x, tz: ath.z }, { x: ath.x + 100, z: ath.z - 64, tx: ath.x, tz: ath.z },
    { x: ath.x - 100, z: ath.z + 64, tx: ath.x, tz: ath.z }, { x: ath.x + 100, z: ath.z + 64, tx: ath.x, tz: ath.z },
    { x: sac.x - 48, z: sac.z - 40, tx: sac.x, tz: sac.z }, { x: sac.x + 48, z: sac.z + 40, tx: sac.x, tz: sac.z },
    { x: vb.x - 22, z: vb.z - 16, tx: vb.x, tz: vb.z }, { x: vb.x + 22, z: vb.z + 16, tx: vb.x, tz: vb.z },
    { x: ath.x, z: ath.z + 64, tx: ath.x, tz: ath.z },
  ];
  const floods = [];
  for (let i = 0; i < Math.min(cfg.floodCount, floodAll.length); i++) {
    const f = floodAll[i];
    floods.push({ x: f.x, y: sample(f.x, f.z), z: f.z, yaw: Math.atan2(f.tx - f.x, f.tz - f.z) });
  }
  addProps(makeFloodlightGeometry(), vcMat(0.5, 0.2), floods, 'svnit-floodlights', false);
  // emissive lamp banks (bloom on MEDIUM+) reusing the same pylon transforms
  addProps(makeFloodlightGlowGeometry(), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xfff3cf, emissiveIntensity: 3.0, roughness: 1.0, metalness: 0.0 }), floods, 'svnit-floodlight-glow', false);

  // Football goals on the athletics infield.
  const goals = [
    { x: ath.x - 56, y: sample(ath.x - 56, ath.z) + 0.05, z: ath.z, yaw: Math.PI / 2 },
    { x: ath.x + 56, y: sample(ath.x + 56, ath.z) + 0.05, z: ath.z, yaw: -Math.PI / 2 },
  ];
  addProps(makeGoalGeometry(), vcMat(0.6, 0.05), goals, 'svnit-goals', false);

  // Cricket pitch strip + sightscreens at the centre of the athletics infield.
  addGroundPlane(null, ath.x, ath.z, 3.0, 20.0, 'svnit-cricket-pitch', 0xcdb78a);
  addProps(makeSightscreenGeometry(), vcMat(0.85, 0.0), [
    { x: ath.x, y: sample(ath.x, ath.z + 13), z: ath.z + 13, yaw: 0 },
    { x: ath.x, y: sample(ath.x, ath.z - 13), z: ath.z - 13, yaw: Math.PI },
  ], 'svnit-sightscreens', false);

  // Cricket practice nets on the open lawn just west of the athletics ground.
  {
    const pnX = -150, pnZ = -150, pnY = sample(pnX, pnZ);
    const nets = new THREE.Mesh(makePracticeNetsGeometry(), vcMat(0.9, 0.0));
    nets.position.set(pnX, pnY, pnZ); nets.name = 'svnit-practice-nets';
    nets.castShadow = cfg.shadow; nets.receiveShadow = false;
    root.add(nets);
  }

  // Line-marked basketball + tennis courts on the SAC ground.
  addGroundPlane(makeCourtTexture('basketball'), sac.x - 26, sac.z - 8, 28, 16, 'svnit-basketball', 0xb5673a);
  addGroundPlane(makeCourtTexture('tennis'), sac.x + 28, sac.z + 10, 24, 11, 'svnit-tennis', 0x2f6b46);
  // Clay kabaddi + kho-kho practice courts on the SAC ground (traditional games).
  addGroundPlane(makeClayCourtTexture('kabaddi'), sac.x - 30, sac.z + 24, 14, 11, 'svnit-kabaddi', 0xb5673a);
  addGroundPlane(makeClayCourtTexture('khokho'), sac.x + 22, sac.z - 26, 19, 10, 'svnit-khokho', 0xc08a4a);

  // Small scoreboard at the south edge of the athletics ground (faces the field).
  {
    const sbX = ath.x, sbZ = ath.z - 78, sbY = sample(sbX, sbZ);
    const sbTex = makeLabelTexture('SVNIT  182/4', { bg: '#10231a', size: 30 });
    if (sbTex) sbTex.anisotropy = aniso;
    const board = new THREE.Mesh(new THREE.BoxGeometry(7, 3, 0.4),
      new THREE.MeshStandardMaterial({ map: sbTex || null, color: sbTex ? 0xffffff : 0x10231a, roughness: 0.6, emissiveMap: sbTex || null, emissive: 0x0a1a12, emissiveIntensity: 0.4 }));
    board.position.set(sbX, sbY + 4.2, sbZ); board.name = 'svnit-scoreboard'; board.castShadow = cfg.shadow;
    root.add(board);
    addProps(new THREE.BoxGeometry(0.3, 4.2, 0.3), concreteMat,
      [{ x: sbX - 3, y: sbY + 2.1, z: sbZ }, { x: sbX + 3, y: sbY + 2.1, z: sbZ }], 'svnit-scoreboard-posts', false);
  }

  // =========================================================================
  // 3. NORTH MAIN GATE (ZONES.gate, x=0) — arch + 'SVNIT' sign + boundary wall
  // =========================================================================
  const gate = ZONES.gate;         // { x:0, z:446 }
  const gz = gate.z, openHalf = 9, pillarH = 7;

  const pillarGeom = new THREE.BoxGeometry(2.2, pillarH, 2.2); pillarGeom.translate(0, pillarH / 2, 0);
  const pillars = [
    { x: gate.x - openHalf, y: sample(gate.x - openHalf, gz), z: gz },
    { x: gate.x + openHalf, y: sample(gate.x + openHalf, gz), z: gz },
  ];
  addProps(pillarGeom, concreteMat, pillars, 'svnit-gate-pillars', cfg.shadow);
  for (const p of pillars) registerObstacle({ type: 'aabb', x0: p.x - 1.3, x1: p.x + 1.3, z0: gz - 1.3, z1: gz + 1.3, top: (p.y || G) + pillarH });

  const beamTex = makeLabelTexture('SVNIT', { bg: '#0b3d91', size: 64 });
  if (beamTex) beamTex.anisotropy = aniso;
  const beam = new THREE.Mesh(new THREE.BoxGeometry(openHalf * 2 + 2.4, 1.7, 1.3),
    new THREE.MeshStandardMaterial({ map: beamTex || null, color: beamTex ? 0xffffff : 0x0b3d91, roughness: 0.6 }));
  beam.position.set(gate.x, sample(gate.x, gz) + pillarH + 0.85, gz);
  beam.name = 'svnit-gate-sign'; beam.castShadow = cfg.shadow;
  root.add(beam);

  const wallGeom = new THREE.BoxGeometry(1, 2.6, 0.6); wallGeom.translate(0, 1.3, 0);
  const wallX0 = gate.x - 220, wallX1 = gate.x + 220, gap0 = gate.x - openHalf - 3, gap1 = gate.x + openHalf + 3;
  const wallSegs = [];
  for (let x = wallX0; x <= wallX1; x += cfg.wallStep) {
    if (x > gap0 - cfg.wallStep && x < gap1 + cfg.wallStep) continue;
    wallSegs.push({ x, y: sample(x, gz), z: gz, sx: cfg.wallStep * 0.98, sy: 1, sz: 1 });
  }
  addProps(wallGeom, concreteMat, wallSegs, 'svnit-boundary-wall', cfg.shadow);
  registerObstacle({ type: 'aabb', x0: wallX0 - 1, x1: gap0, z0: gz - 0.5, z1: gz + 0.5, top: G + 2.6 });
  registerObstacle({ type: 'aabb', x0: gap1, x1: wallX1 + 1, z0: gz - 0.5, z1: gz + 0.5, top: G + 2.6 });

  // ----- Bus stop (west of the avenue) + notice boards (east), just inside the gate -----
  const busX = -18, busZ = 438, busY = sample(busX, busZ);
  const busStop = new THREE.Mesh(makeBusStopGeometry(), vcMat(0.7, 0.1));
  busStop.position.set(busX, busY, busZ);
  busStop.name = 'svnit-bus-stop'; busStop.castShadow = cfg.shadow; busStop.receiveShadow = false;
  root.add(busStop);
  registerObstacle({ type: 'aabb', x0: busX - 1.6, x1: busX + 1.6, z0: busZ - 3.4, z1: busZ + 3.4, top: busY + 3.0 });

  const noticeBoards = [
    { x: 12, y: sample(12, 440), z: 440, yaw: Math.PI },
    { x: 16, y: sample(16, 440), z: 440, yaw: Math.PI },
    { x: 20, y: sample(20, 441), z: 441, yaw: Math.PI },
  ];
  addProps(makeNoticeBoardGeometry(), vcMat(0.72, 0.0), noticeBoards, 'svnit-notice-boards', false);

  // ----- Gate forecourt grandeur: founder statue on a pedestal + a flag row -----
  const stX = 0, stZ = 425, stY = sample(stX, stZ);
  const statue = new THREE.Mesh(makeStatueGeometry(), vcMat(0.8, 0.05));
  statue.position.set(stX, stY, stZ);
  statue.name = 'svnit-gate-statue'; statue.castShadow = cfg.shadow; statue.receiveShadow = false;
  root.add(statue);
  registerObstacle({ type: 'cyl', x: stX, z: stZ, r: 3.0, top: stY + 4.0 });

  const flagRow = [];
  for (const sx of [-22, 22]) for (const z of [432, 414, 396]) flagRow.push({ x: sx, y: sample(sx, z), z, yaw: sx < 0 ? Math.PI : 0 });
  addProps(makeFlagpoleGeometry(), vcMat(0.7, 0.1), flagRow, 'svnit-flag-row', cfg.shadow);

  // ----- Summary -----
  try {
    console.log('[svnit/hostelsSports] built', {
      tier,
      hostels: nHostels, sportsBuildings: ['physEd', 'gym', 'shootingRange'], balconies: balconies.length, signs: buildings.length + 2,
      dishes: dishes.length, clotheslines: clotheslines.length,
      sports: { track: '400m + football infield', sacGround: 'paved', volleyball: 1, temple: 'Chandramauleshwar (shikhara)', floodlights: floods.length, goals: goals.length },
      centralWorkshop: !!cw,
      gate: { x: gate.x, pillars: 2, wallSegments: wallSegs.length },
      obstacles: `${buildings.length} buildings + temple${cw ? ' + central workshop' : ''} + 2 gate pillars + 2 wall stretches (tracks/courts walkable)`,
    });
  } catch (e) { /* console may be absent */ }
}

export default buildHostelsSports;
