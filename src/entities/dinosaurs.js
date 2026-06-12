// =============================================================================
// Kurukshetra: Dinosaur Yuddha — Dinosaur Horde
// -----------------------------------------------------------------------------
// Procedural, instanced dinosaur swarm. Six species, hundreds of actors, no
// external assets. Each species uses ONE InstancedMesh for the rigid body
// (merged primitives, vertex-colored) and a small number of additional
// InstancedMeshes for animated limbs (legs / wings). Per-frame matrix
// composition is allocation-free.
// =============================================================================

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as skeletonClone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import qualityManager from '../engine/quality.js';
import { applyEntityShader, CorpsePool, makeBlobTexture, EnemyProjectiles, losClear } from '../engine/effects.js';

const FLASH_TIME = 0.15;     // damage emissive flash duration (s)
const FLINCH_TIME = 0.18;    // stagger duration (s)
const CORPSE_CAP = 4;        // persistent corpses per species (~24 total)
const CORPSE_LIFE = 18;      // seconds before a corpse fades out + frees its slot

// Per-instance color morphs (instanceColor multipliers over the baked species
// hue) — give the horde several skins at a glance. Weighted; picked at spawn.
const DINO_MORPHS = [
  { r: 1.18, g: 1.08, b: 0.88, w: 3 },  // warm / tan
  { r: 0.74, g: 0.80, b: 0.84, w: 3 },  // dark slate / cool
  { r: 1.06, g: 0.92, b: 0.66, w: 2 },  // olive
  { r: 0.80, g: 1.06, b: 0.88, w: 2 },  // verdant
  { r: 1.30, g: 0.78, b: 0.58, w: 1 },  // rusty / red morph
  { r: 0.66, g: 0.82, b: 1.06, w: 1 },  // cold blue-grey
  { r: 1.12, g: 0.84, b: 0.96, w: 1 },  // dusky violet
  { r: 0.98, g: 0.97, b: 1.00, w: 3 },  // plain
  { r: 1.24, g: 1.18, b: 1.02, w: 1 },  // pale juvenile (washed-out)
  { r: 0.50, g: 0.54, b: 0.58, w: 1 },  // melanistic near-black
  { r: 1.26, g: 1.00, b: 0.70, w: 1 },  // sandy / desert
];

// Elite "Alpha Titan" champions — a couple of oversized, war-painted, glowing
// T-Rex apexes carved out of the normal population (NO extra spawn count, so no
// main.js change). They flow through the same AI / target / damage / kill paths.
const TITAN_SPECIES = 'trex';
const TITAN_COUNT   = 2;
const TITAN_HP_MUL  = 5;
const TITAN_DMG_MUL = 2;

// Escalating wave bosses — promoted from a spawned unit on a wave cadence.
// A "Colossus" T-Rex: towering, glowing, vastly tankier. The population is now
// ~5× larger: MULTIPLE Colossi coexist (tracked in an array) and promotion is
// attempted ~5× more often. Promotions are still CARVED from the existing dead
// population (a dead unit is revived as a boss) → no extra spawn count / no
// main.js change.
const BOSS_EVERY      = 1;   // attempt boss promotions EVERY wave (~5× more often than the old every-5th-wave)
const BOSS_CONCURRENT = 5;   // up to 5 live Colossus bosses at once (was effectively 1)
const BOSS_PER_WAVE   = 2;   // fill at most this many open boss slots per wave (gentle ramp; avoids a 5-model spike in one frame)
const BOSS_HP_MUL   = 5.5;  // halved (was 11): boss takes ~½ the bullets to kill, GLOBAL across all maps/waves (HP is fixed, not wave-scaled, so this holds at every level)
const BOSS_DMG_MUL  = 3;
const BOSS_SCALE    = 2.8;
// Gentle, capped per-wave ramp applied to normal revives.
const WAVE_HP_PER    = 0.06, WAVE_HP_CAP    = 0.6;   // +6%/wave, cap +60%
const WAVE_AGGRO_PER = 0.04, WAVE_AGGRO_CAP = 0.4;   // +4%/wave, cap +40%

// Combat-DEPTH roles, carved from the existing horde by instance index (NO extra
// spawn count → no main.js change): airborne sonic SCREECHERS (ranged) and pack
// FLANKERS that spiral in from the side instead of beelining.
const D_ROLE_NONE = 0, D_ROLE_SCREECHER = 1, D_ROLE_FLANKER = 2;

// Wave MINI-BOSS — an "Apex Ravager" promoted from a Raptor. Like the Colossus
// the population is ~5× larger: MULTIPLE Apex Ravagers coexist (tracked in an
// array) and promotion is attempted ~5× more often. Multi-phase telegraphed
// specials: screech volley → charge → ground slam → call the pack (summon).
// Promotions are carved from the existing dead population → no main.js change.
const MINIBOSS_EVERY      = 1;   // attempt mini-boss promotions EVERY wave (was every 3rd non-boss wave)
const MINIBOSS_CONCURRENT = 5;   // up to 5 live Apex Ravagers at once (was effectively 1)
const MINIBOSS_PER_WAVE   = 2;   // fill at most this many open mini-boss slots per wave (gentle ramp)
const MINIBOSS_HP_MUL  = 4.5;  // halved (was 9): mini-boss takes ~½ the bullets to kill, GLOBAL across all maps/waves
const MINIBOSS_DMG_MUL = 2.2;
const MINIBOSS_SCALE   = 2.4;

// --- HYBRID boss VISUAL: a real rigged/animated glTF for the Colossus boss +
// Apex Ravager mini-boss ONLY (grunts + Alpha-Titan elites stay 100% procedural).
// The model is loaded ONCE; every live boss-rank unit gets its own SkeletonUtils
// clone (independent skeleton) + AnimationMixer with cached clip actions. It is
// purely VISUAL — all gameplay (hit-sphere/HP/damage/targeting/aura/telegraph FX)
// stays on the existing procedural actor, whose body geometry is hidden while the
// model shows. Until the async load finishes (or if it fails) we fall back to the
// procedural boss.
// A54 NOTE: with the ~5× boss population there can now be up to ~10 rigged units
// (5 Colossi + 5 Apex Ravagers) plus handoff headroom, so the pool cap is raised.
// Animating ~10 skinned meshes every frame is the dominant CPU cost, so the LOD
// below (distance-cull FREEZE + throttled far mixers) bounds it — see
// _updateBossModels.
const BOSS_MODEL_URL = '/models/boss-dino.glb';   // Quaternius T-Rex (CC0), ~1.8k tris, skinned
const BOSS_MODEL_CAP = 12;    // pooled clone cap: covers 5 bosses + 5 mini-bosses live + headroom for overlapping deaths
// Hard ceiling on live skinned glTF boss clones AFTER the map boss-scale is applied
// (Kurukshetra runs a 10× boss population). Beyond this, extra boss-rank actors
// still spawn + fight but render PROCEDURALLY, keeping A54 GPU memory bounded.
const BOSS_MODEL_CEIL = 32;
// --- Boss-model A54 LOD (5× skinned models is heavy) ---------------------------
// Skinned-mesh animation (mixer.update → CPU skinning) is the real cost, so we
// drive it by distance: nearest few at full rate, mid-band throttled, far FROZEN.
const BOSS_ANIM_FULL_DIST = 80;    // within this radius a boss model animates at full frame rate
const BOSS_ANIM_FULL_MAX  = 4;     // hard cap on full-rate (per-frame) mixer updates; extra near ones fall back to throttled
const BOSS_FAR_ANIM_EVERY = 3;     // mid-band (full..cull) mixers update every Nth frame, staggered by slot (catch-up dt accumulated)
const BOSS_ANIM_ACC_CAP   = 0.34;  // cap accumulated dt so a throttled/un-frozen mixer never fast-forwards a huge step
// Clip suffixes (matched via name.endsWith — clips are 'Armature|TRex_*').
const BOSS_CLIP_IDLE   = 'TRex_Idle';
const BOSS_CLIP_WALK   = 'TRex_Walk';
const BOSS_CLIP_RUN    = 'TRex_Run';
const BOSS_CLIP_ATTACK = 'TRex_Attack';
const BOSS_CLIP_DEATH  = 'TRex_Death';
// Model faces +Z natively (verified from the rig's head↔tail bones) — identical to
// the procedural body's forward — so no yaw offset is needed.
const BOSS_MODEL_YAW   = 0;
const BOSS_RUN_FRAC    = 0.55; // horizontal speed (fraction of spec.speed) above which → run clip
const BOSS_MOVE_EPS    = 0.4;  // world units/s below which → idle clip
const BOSS_XFADE       = 0.18; // locomotion crossfade (s)
const BOSS_XFADE_FAST  = 0.1;  // attack/death crossfade (s)

// --- Ranged-fire tuning (see aliens.js for the full rationale) ----------------
// Multiply every ranged fire INTERVAL by this so sonic screeches / mini-boss
// volleys fire ~10× LESS often. Melee/contact damage + movement are untouched.
const RANGED_FIRE_MUL = 10;
// Short recheck delay when a screecher has no line of sight (player behind cover).
const LOS_RETRY = 0.5;
// Mini-boss "Apex Ravager" ranged-volley cooldown (≈10× its natural re-volley
// gap); melee specials (charge/slam) keep their cadence.
const MINIBOSS_VOLLEY_CD = 5.5 * RANGED_FIRE_MUL;

// --- Pterosaur swoop dive-bomb tuning (see _updateAI flyer branch) ------------
// Flyers line up at a mid APPROACH altitude, DIVE to bite altitude and fly
// straight THROUGH (no U-turn → no overhead orbit), then CLIMB/peel away before
// re-approaching. flyPhase: 0=approach, 1=dive, 2=climb. All scalars (A54-safe).
const FLY_APPROACH_ALT = 7.0;   // height held above the player while lining up / peeling away
const FLY_DIVE_RANGE   = 18;    // horizontal range that commits a flyer to a dive
const FLY_DIVE_TIME    = 1.5;   // max seconds of a dive before forcing the climb (covers the fly-through)
const FLY_CLIMB_TIME   = 1.0;   // seconds spent climbing/peeling away before re-approaching
const FLY_BITE_REACH   = 2.6;   // how far a flyer may sit above the player and still land a swoop bite

// The soft radial "blob" shadow texture builder is shared from the FX module
// (one copy for all factions): see makeBlobTexture in engine/effects.js.

// -----------------------------------------------------------------------------
// Seeded RNG (mulberry32). ~5 lines, deterministic, fast.
// -----------------------------------------------------------------------------
function makeRng(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// -----------------------------------------------------------------------------
// Geometry helpers
// -----------------------------------------------------------------------------
function tintGeometry(geo, color, variance, rand) {
  const pos = geo.attributes.position;
  if (!pos) return;
  const n = pos.count;
  const arr = new Float32Array(n * 3);
  const r = color.r, g = color.g, b = color.b;
  for (let i = 0; i < n; i++) {
    const v = (rand() - 0.5) * variance;
    arr[i * 3]     = Math.max(0, Math.min(1, r + v));
    arr[i * 3 + 1] = Math.max(0, Math.min(1, g + v * 1.1));
    arr[i * 3 + 2] = Math.max(0, Math.min(1, b + v * 0.9));
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

function mergeAll(geometries) {
  const flat = [];
  let totalVerts = 0;
  for (const g of geometries) {
    const f = g.index ? g.toNonIndexed() : g;
    if (!f.attributes.normal) f.computeVertexNormals();
    flat.push(f);
    totalVerts += f.attributes.position.count;
  }
  const posArr = new Float32Array(totalVerts * 3);
  const norArr = new Float32Array(totalVerts * 3);
  const colArr = new Float32Array(totalVerts * 3);
  let off = 0;
  for (const f of flat) {
    posArr.set(f.attributes.position.array, off * 3);
    norArr.set(f.attributes.normal.array, off * 3);
    if (f.attributes.color) colArr.set(f.attributes.color.array, off * 3);
    off += f.attributes.position.count;
  }
  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(posArr, 3));
  merged.setAttribute('normal',   new THREE.BufferAttribute(norArr, 3));
  merged.setAttribute('color',    new THREE.BufferAttribute(colArr, 3));
  return merged;
}

function makeTri(a, b, c, color, rand, variance) {
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    a[0], a[1], a[2],
    b[0], b[1], b[2],
    c[0], c[1], c[2],
  ]), 3));
  geo.computeVertexNormals();
  tintGeometry(geo, color, variance, rand);
  return geo;
}

// Anatomical COUNTERSHADING + pattern tint, baked per-vertex (free at runtime).
// Real animals are dark along the spine and pale on the belly; we blend `belly`→
// `top` by each vertex's height inside [yLo,yHi]. Optional dorsal stripes (banded
// along the body's length, +Z) and dappled spots add per-species pattern. This is
// what gives every species a believable, non-flat-colored hide before the shader
// ever runs. `variance` keeps a little per-vertex grain so the skin isn't banded.
function paintGeometry(geo, top, belly, variance, rand, opts = {}) {
  const pos = geo.attributes.position;
  if (!pos) return;
  const n = pos.count;
  const arr = new Float32Array(n * 3);
  const yLo = opts.yLo != null ? opts.yLo : 0;
  const yHi = opts.yHi != null ? opts.yHi : 1;
  const invY = 1 / Math.max(1e-3, yHi - yLo);
  const stripe = opts.stripe || 0;
  const sFreq  = opts.stripeFreq != null ? opts.stripeFreq : 1.4;
  const spot   = opts.spot || 0;
  for (let i = 0; i < n; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    let t = (y - yLo) * invY;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    t = t * t * (3 - 2 * t);                              // smooth belly→back blend
    let r = belly.r + (top.r - belly.r) * t;
    let g = belly.g + (top.g - belly.g) * t;
    let b = belly.b + (top.b - belly.b) * t;
    if (stripe) {                                          // dorsal banding (strongest on the back)
      const s = Math.abs(Math.sin(z * sFreq + x * 0.6));
      const k = 1 - stripe * s * s * (0.35 + 0.65 * t);
      r *= k; g *= k; b *= k;
    }
    if (spot) {                                            // dappled mottling
      const s = Math.sin(x * 6.7) * Math.sin(z * 5.1) * Math.sin(y * 7.3);
      const k = 1 - spot * Math.max(0, s);
      r *= k; g *= k; b *= k;
    }
    const v = (rand() - 0.5) * variance;
    arr[i * 3]     = Math.max(0, Math.min(1, r + v));
    arr[i * 3 + 1] = Math.max(0, Math.min(1, g + v * 1.05));
    arr[i * 3 + 2] = Math.max(0, Math.min(1, b + v * 0.92));
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
}

// Lighten a base hue toward a warm cream for the belly (countershading partner).
function bellyOf(color, amt) {
  return color.clone().lerp(new THREE.Color(0xdfd2b0), amt != null ? amt : 0.42);
}

// A single curved claw/talon (cone) aimed along +Z, tinted keratin-dark.
function pushClaw(parts, x, y, z, radius, length, pitch, yaw, color, rand) {
  const claw = new THREE.ConeGeometry(radius, length, 5);
  claw.rotateX(Math.PI / 2 + (pitch || 0));               // point forward, droop by pitch
  if (yaw) claw.rotateY(yaw);
  claw.translate(x, y, z);
  tintGeometry(claw, color, 0.03, rand);
  parts.push(claw);
}

// A tapering keratin tooth pointing down (-Y) by default.
function pushTooth(parts, x, y, z, radius, length, color, rand) {
  const t = new THREE.ConeGeometry(radius, length, 4);
  t.rotateX(Math.PI);
  t.translate(x, y, z);
  tintGeometry(t, color, 0.03, rand);
  parts.push(t);
}

// -----------------------------------------------------------------------------
// Species rigid-body builders.
//
// Coordinate convention (actor-local space):
//   origin   = where the feet meet the ground (for ground species)
//   origin   = body center (for flying species — position.y IS the altitude)
//   +Y up, +Z forward (snout direction), +X right.
// -----------------------------------------------------------------------------

function buildRaptorStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.5);
  const paint = (g) => paintGeometry(g, color, belly, 0.06, rand, { yLo: 0.78, yHi: 1.62, stripe: 0.5, stripeFreq: 3.0 });

  // Lean, deep-chested ribcage tapering to a narrow waist.
  const chest = new THREE.CapsuleGeometry(0.30, 0.40, 5, 10);
  chest.rotateX(Math.PI / 2);
  chest.scale(0.92, 0.96, 1.0);
  chest.translate(0, 1.16, 0.22);
  paint(chest); parts.push(chest);
  const bellyG = new THREE.CapsuleGeometry(0.245, 0.50, 4, 9);
  bellyG.rotateX(Math.PI / 2);
  bellyG.scale(0.96, 0.86, 1.0);
  bellyG.translate(0, 1.08, -0.12);
  paint(bellyG); parts.push(bellyG);

  // Muscular pelvic haunch over the legs (drives the strong stride read).
  const hip = new THREE.SphereGeometry(0.28, 9, 7);
  hip.scale(1.05, 1.0, 1.2);
  hip.translate(0, 1.12, -0.34);
  paint(hip); parts.push(hip);
  // Shoulder girdle.
  const shoulder = new THREE.SphereGeometry(0.20, 8, 6);
  shoulder.scale(1.2, 0.9, 1.0);
  shoulder.translate(0, 1.26, 0.40);
  paint(shoulder); parts.push(shoulder);

  // S-curved neck in two tapering segments for a real ophidian curve.
  const neck1 = new THREE.CylinderGeometry(0.135, 0.17, 0.30, 8);
  neck1.rotateX(-Math.PI / 2.4);
  neck1.translate(0, 1.34, 0.50);
  paint(neck1); parts.push(neck1);
  const neck2 = new THREE.CylinderGeometry(0.10, 0.135, 0.26, 8);
  neck2.rotateX(-Math.PI / 4.5);
  neck2.translate(0, 1.50, 0.66);
  paint(neck2); parts.push(neck2);

  // Defined wedge skull, long snout, lower jaw, brow ridges + eyes.
  const head = new THREE.SphereGeometry(0.145, 12, 9);
  head.scale(1.12, 0.94, 1.45);
  head.translate(0, 1.58, 0.86);
  paint(head); parts.push(head);
  const snout = new THREE.ConeGeometry(0.095, 0.40, 7);
  snout.rotateX(Math.PI / 2);
  snout.scale(1.0, 0.82, 1.0);
  snout.translate(0, 1.55, 1.12);
  paintGeometry(snout, accent, bellyOf(accent, 0.3), 0.04, rand, { yLo: 1.45, yHi: 1.65 });
  parts.push(snout);
  const jaw = new THREE.BoxGeometry(0.12, 0.055, 0.34);
  jaw.translate(0, 1.475, 1.00);
  tintGeometry(jaw, accent, 0.05, rand); parts.push(jaw);
  for (const sx of [-1, 1]) {
    const brow = new THREE.BoxGeometry(0.05, 0.05, 0.14);
    brow.translate(sx * 0.085, 1.66, 0.94);
    tintGeometry(brow, accent, 0.04, rand); parts.push(brow);
    const eye = new THREE.SphereGeometry(0.032, 6, 5);
    eye.translate(sx * 0.105, 1.62, 0.98);
    tintGeometry(eye, new THREE.Color(0x161008), 0.02, rand); parts.push(eye);
  }

  // Short tail base stub (the long, swishing tail is its own animated mesh).
  const tailBase = new THREE.ConeGeometry(0.23, 0.42, 8);
  tailBase.rotateX(-Math.PI / 2);
  tailBase.translate(0, 1.10, -0.58);
  paint(tailBase); parts.push(tailBase);

  // Slender clawed forearms held close to the chest (raptor "praying" pose).
  for (const sx of [-1, 1]) {
    const upper = new THREE.CylinderGeometry(0.04, 0.032, 0.24, 6);
    upper.rotateX(0.7); upper.rotateZ(sx * 0.25);
    upper.translate(sx * 0.20, 1.10, 0.34);
    tintGeometry(upper, color, 0.05, rand); parts.push(upper);
    const fore = new THREE.CylinderGeometry(0.03, 0.024, 0.22, 5);
    fore.rotateX(1.3); fore.rotateZ(sx * 0.2);
    fore.translate(sx * 0.235, 0.98, 0.46);
    tintGeometry(fore, color, 0.05, rand); parts.push(fore);
  }

  return mergeAll(parts);
}

// Raptor finest detail (HIGH/ULTRA addon): teeth rows, a quill/feather crest down
// the neck & spine, hand talons, and ear/horn nubs — heavier greebles kept off the
// always-drawn base so MEDIUM stays lean.
function buildRaptorDetail(color, accent, rand) {
  const parts = [];
  const ivory = new THREE.Color(0xe6dcc2);
  // Two interlocking tooth rows in the snout.
  for (let i = 0; i < 7; i++) {
    const tz = 0.86 + i * 0.05;
    for (const sx of [-1, 1]) {
      pushTooth(parts, sx * 0.07, 1.50, tz, 0.016, 0.07, ivory, rand);
      pushTooth(parts, sx * 0.06, 1.47, tz + 0.02, 0.013, 0.05, ivory, rand);
    }
  }
  // Filament quill crest from skull down the spine.
  const quill = new THREE.Color().copy(accent).lerp(new THREE.Color(0x141008), 0.3);
  for (let i = 0; i < 10; i++) {
    const t = i / 9;
    const z = 0.7 - t * 1.25;
    const h = 0.10 + Math.sin(t * Math.PI) * 0.14;
    const q = new THREE.ConeGeometry(0.012, h, 4);
    q.rotateX(-0.5 - t * 0.3);
    q.translate((rand() - 0.5) * 0.02, 1.34 + Math.sin(t * Math.PI) * 0.12, z);
    tintGeometry(q, quill, 0.05, rand); parts.push(q);
  }
  // Sickle hand talons.
  for (const sx of [-1, 1]) {
    pushClaw(parts, sx * 0.25, 0.90, 0.55, 0.02, 0.13, 0.5, sx * 0.2, new THREE.Color(0x1c160f), rand);
  }
  // Pebbled brow ridge + cheek scale clusters and a few throat scutes — close-up
  // facial relief so the skull reads as a real reptile head at near LOD.
  const hide = new THREE.Color().copy(accent).lerp(new THREE.Color(0x141008), 0.25);
  for (const sx of [-1, 1]) {
    const brow = new THREE.SphereGeometry(0.028, 5, 4);
    brow.scale(1.5, 0.7, 1.05); brow.translate(sx * 0.10, 1.665, 0.96);
    tintGeometry(brow, hide, 0.04, rand); parts.push(brow);
    const cheek = new THREE.SphereGeometry(0.03, 5, 4);
    cheek.scale(1.0, 0.8, 1.35); cheek.translate(sx * 0.135, 1.55, 0.92);
    tintGeometry(cheek, hide, 0.05, rand); parts.push(cheek);
  }
  for (let i = 0; i < 3; i++) {                              // throat wattle folds under the jaw
    const w = new THREE.SphereGeometry(0.05 - i * 0.008, 5, 4);
    w.scale(1.5, 0.45, 1.0); w.translate(0, 1.42 - i * 0.045, 0.80 - i * 0.06);
    tintGeometry(w, hide, 0.05, rand); parts.push(w);
  }
  return mergeAll(parts);
}

function buildTrexStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.4);
  const paint = (g) => paintGeometry(g, color, belly, 0.05, rand, { yLo: 2.6, yHi: 5.2, stripe: 0.42, stripeFreq: 1.4 });

  // Bulky, hunched ribcage + a deeper hanging belly + sacral hump.
  const ribs = new THREE.CapsuleGeometry(1.06, 1.5, 5, 12);
  ribs.rotateX(Math.PI / 2);
  ribs.scale(1.0, 1.08, 1.0);
  ribs.translate(0, 4.0, 0.55);
  paint(ribs); parts.push(ribs);
  const gut = new THREE.CapsuleGeometry(0.98, 1.3, 4, 10);
  gut.rotateX(Math.PI / 2);
  gut.scale(1.04, 0.94, 1.0);
  gut.translate(0, 3.72, -0.55);
  paint(gut); parts.push(gut);
  const sacrum = new THREE.SphereGeometry(0.86, 9, 7);
  sacrum.scale(1.0, 1.05, 1.1);
  sacrum.translate(0, 4.15, -1.0);
  paint(sacrum); parts.push(sacrum);

  // Thick thigh haunches over the legs.
  for (const sx of [-1, 1]) {
    const thigh = new THREE.SphereGeometry(0.74, 8, 6);
    thigh.scale(0.9, 1.15, 0.9);
    thigh.translate(sx * 0.68, 3.35, -0.35);
    paint(thigh); parts.push(thigh);
  }

  // Short, powerful neck.
  const neck = new THREE.CylinderGeometry(0.56, 0.82, 1.0, 10);
  neck.rotateX(-Math.PI / 4.2);
  neck.translate(0, 4.5, 1.6);
  paint(neck); parts.push(neck);

  // Massive head: cranium, deep snout, heavy lower jaw, brows + eyes.
  const head = new THREE.BoxGeometry(0.96, 0.96, 1.5);
  head.translate(0, 4.82, 2.7);
  paint(head); parts.push(head);
  const cheek = new THREE.SphereGeometry(0.5, 8, 6);
  cheek.scale(1.0, 0.85, 1.1);
  cheek.translate(0, 4.74, 2.55);
  paint(cheek); parts.push(cheek);
  const snout = new THREE.BoxGeometry(0.72, 0.64, 0.84);
  snout.translate(0, 4.78, 3.55);
  paint(snout); parts.push(snout);
  const nostril = new THREE.BoxGeometry(0.5, 0.34, 0.36);
  nostril.translate(0, 4.92, 3.92);
  paint(nostril); parts.push(nostril);
  const jaw = new THREE.BoxGeometry(0.74, 0.34, 1.55);
  jaw.translate(0, 4.32, 2.95);
  tintGeometry(jaw, accent, 0.05, rand); parts.push(jaw);
  for (const sx of [-1, 1]) {
    const brow = new THREE.BoxGeometry(0.26, 0.2, 0.56);
    brow.translate(sx * 0.34, 5.22, 2.78);
    paint(brow); parts.push(brow);
    const eye = new THREE.SphereGeometry(0.1, 7, 6);
    eye.translate(sx * 0.42, 5.04, 3.18);
    tintGeometry(eye, new THREE.Color(0x2a1207), 0.03, rand); parts.push(eye);
  }

  // Short tail base (long heavy tail is its own animated mesh).
  const tailBase = new THREE.ConeGeometry(0.74, 0.9, 9);
  tailBase.rotateX(-Math.PI / 2);
  tailBase.translate(0, 3.95, -1.6);
  paint(tailBase); parts.push(tailBase);

  // Iconic tiny two-fingered arms.
  for (const sx of [-1, 1]) {
    const arm = new THREE.CylinderGeometry(0.1, 0.075, 0.5, 6);
    arm.rotateX(0.9); arm.rotateZ(sx * 0.15);
    arm.translate(sx * 0.86, 4.05, 0.85);
    tintGeometry(arm, color, 0.05, rand); parts.push(arm);
    const fore = new THREE.CylinderGeometry(0.07, 0.05, 0.34, 5);
    fore.rotateX(1.5);
    fore.translate(sx * 0.92, 3.78, 1.05);
    tintGeometry(fore, color, 0.05, rand); parts.push(fore);
  }

  return mergeAll(parts);
}

// T-Rex finest detail (HIGH/ULTRA addon): full upper/lower banana-tooth rows,
// nostril ridges, dorsal osteoderm bumps, and finger claws.
function buildTrexDetail(color, accent, rand) {
  const parts = [];
  const ivory = new THREE.Color(0xe8dcc0);
  for (let i = 0; i < 7; i++) {
    const tz = 2.95 + i * 0.32;
    for (const sx of [-1, 1]) {
      pushTooth(parts, sx * 0.30, 4.5, tz, 0.055, 0.26, ivory, rand);     // upper fangs
      const lo = new THREE.ConeGeometry(0.045, 0.2, 4);
      lo.translate(sx * 0.28, 4.36, tz + 0.02);
      tintGeometry(lo, ivory, 0.03, rand); parts.push(lo);                // lower fangs
    }
  }
  // Dorsal osteoderm bumps along the back ridge.
  for (let i = 0; i < 8; i++) {
    const t = i / 7;
    const bump = new THREE.SphereGeometry(0.1 - t * 0.03, 6, 5);
    bump.translate((rand() - 0.5) * 0.05, 4.7 - t * 0.55, 1.9 - t * 2.6);
    tintGeometry(bump, accent, 0.05, rand); parts.push(bump);
  }
  for (const sx of [-1, 1]) {
    pushClaw(parts, sx * 0.95, 3.62, 1.22, 0.03, 0.16, 0.4, 0, new THREE.Color(0x201810), rand);
  }
  // Heavy lip scale row along the upper jaw + postorbital horn nubs + a throat
  // wattle — gives the apex skull believable bony relief at near LOD.
  const hide = new THREE.Color().copy(accent).lerp(new THREE.Color(0x171008), 0.25);
  for (let i = 0; i < 6; i++) {
    const lz = 3.0 + i * 0.16;
    for (const sx of [-1, 1]) {
      const lip = new THREE.SphereGeometry(0.05, 5, 4);
      lip.scale(1.0, 0.7, 1.25); lip.translate(sx * 0.36, 4.6, lz);
      tintGeometry(lip, hide, 0.05, rand); parts.push(lip);
    }
  }
  for (const sx of [-1, 1]) {                                // postorbital boss above the eye
    const horn = new THREE.SphereGeometry(0.09, 5, 4);
    horn.scale(1.0, 0.85, 1.25); horn.translate(sx * 0.4, 5.28, 2.9);
    tintGeometry(horn, hide, 0.05, rand); parts.push(horn);
  }
  for (let i = 0; i < 3; i++) {                              // dewlap / throat wattle folds
    const w = new THREE.SphereGeometry(0.18 - i * 0.03, 6, 5);
    w.scale(1.3, 0.5, 1.0); w.translate(0, 4.0 - i * 0.12, 2.0 - i * 0.1);
    tintGeometry(w, hide, 0.05, rand); parts.push(w);
  }
  return mergeAll(parts);
}

function buildTriceratopsStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.4);
  const paint = (g) => paintGeometry(g, color, belly, 0.05, rand, { yLo: 1.3, yHi: 2.7, spot: 0.16 });

  // Barrel ribcage + deep belly + powerful shoulder hump.
  const body = new THREE.CapsuleGeometry(0.84, 1.35, 5, 12);
  body.rotateX(Math.PI / 2);
  body.scale(1.08, 1.0, 1.0);
  body.translate(0, 2.05, -0.12);
  paint(body); parts.push(body);
  const hump = new THREE.SphereGeometry(0.64, 9, 7);
  hump.scale(1.12, 0.82, 1.0);
  hump.translate(0, 2.42, 0.5);
  paint(hump); parts.push(hump);

  // Heavy skull base + cheeks.
  const head = new THREE.BoxGeometry(0.8, 0.72, 1.04);
  head.translate(0, 1.98, 1.5);
  paint(head); parts.push(head);
  for (const sx of [-1, 1]) {
    const cheek = new THREE.SphereGeometry(0.26, 7, 6);
    cheek.scale(1.0, 0.9, 1.2);
    cheek.translate(sx * 0.34, 1.9, 1.62);
    paint(cheek); parts.push(cheek);
    const eye = new THREE.SphereGeometry(0.06, 6, 5);
    eye.translate(sx * 0.42, 2.02, 1.78);
    tintGeometry(eye, new THREE.Color(0x1a1206), 0.02, rand); parts.push(eye);
  }

  // Hooked parrot beak (upper + lower).
  const beak = new THREE.ConeGeometry(0.2, 0.5, 6);
  beak.rotateX(Math.PI / 2);
  beak.scale(1.0, 0.82, 1.0);
  beak.translate(0, 1.9, 2.12);
  tintGeometry(beak, accent, 0.04, rand); parts.push(beak);
  const lowerBeak = new THREE.ConeGeometry(0.13, 0.3, 5);
  lowerBeak.rotateX(Math.PI / 2);
  lowerBeak.translate(0, 1.78, 2.0);
  tintGeometry(lowerBeak, accent, 0.04, rand); parts.push(lowerBeak);

  // Domed, scalloped frill (two-sided fan with a thick rim roll).
  const frillColor = new THREE.Color().copy(color).lerp(accent, 0.35);
  const frillSegs = 11;
  const frillCenter = [0, 2.36, 1.02];
  for (let i = 0; i < frillSegs; i++) {
    const a0 = (i / frillSegs - 0.5) * Math.PI * 1.1;
    const a1 = ((i + 1) / frillSegs - 0.5) * Math.PI * 1.1;
    const r = 1.22 - Math.abs(i - (frillSegs - 1) / 2) * 0.045;
    const rimY = 2.42, sprd = 0.92;
    const t0 = makeTri(frillCenter, [Math.sin(a0) * r, rimY + Math.cos(a0) * sprd, 0.95], [Math.sin(a1) * r, rimY + Math.cos(a1) * sprd, 0.95], frillColor, rand, 0.04);
    parts.push(t0);
    // backing tri (gives the frill thickness so it reads from behind)
    const t1 = makeTri(frillCenter, [Math.sin(a1) * r, rimY + Math.cos(a1) * sprd, 0.78], [Math.sin(a0) * r, rimY + Math.cos(a0) * sprd, 0.78], frillColor, rand, 0.04);
    parts.push(t1);
  }
  const rimRoll = new THREE.TorusGeometry(1.0, 0.08, 6, 16, Math.PI * 1.1);
  rimRoll.rotateZ(-Math.PI / 2 - Math.PI * 0.55);
  rimRoll.rotateX(0.1);
  rimRoll.translate(0, 2.42, 0.92);
  paint(rimRoll); parts.push(rimRoll);

  // Two long brow horns + nose horn (keratin).
  const ivory = new THREE.Color(0xddc7a1);
  for (const sx of [-1, 1]) {
    const h = new THREE.ConeGeometry(0.095, 0.82, 6);
    h.rotateX(Math.PI / 2.5); h.rotateZ(sx * 0.12);
    h.translate(sx * 0.26, 2.36, 1.84);
    tintGeometry(h, ivory, 0.04, rand); parts.push(h);
  }
  const noseHorn = new THREE.ConeGeometry(0.11, 0.5, 6);
  noseHorn.rotateX(Math.PI / 3.0);
  noseHorn.translate(0, 2.02, 2.0);
  tintGeometry(noseHorn, ivory, 0.04, rand); parts.push(noseHorn);

  // Tail base stub.
  const tailBase = new THREE.ConeGeometry(0.3, 0.5, 7);
  tailBase.rotateX(-Math.PI / 2);
  tailBase.translate(0, 1.98, -1.0);
  paint(tailBase); parts.push(tailBase);

  return mergeAll(parts);
}

// Triceratops finest detail (HIGH/ULTRA): epoccipital frill spikes + horn rings.
function buildTriceratopsDetail(color, accent, rand) {
  const parts = [];
  const ivory = new THREE.Color(0xd8c096);
  for (let i = 0; i < 7; i++) {
    const ang = (i / 6 - 0.5) * Math.PI * 1.0;
    const spike = new THREE.ConeGeometry(0.06, 0.24, 5);
    spike.rotateX(-Math.PI / 2.2);
    spike.rotateZ(Math.sin(ang) * -0.5);
    spike.translate(Math.sin(ang) * 1.02, 2.42 + Math.cos(ang) * 0.9, 0.95);
    tintGeometry(spike, ivory, 0.04, rand); parts.push(spike);
  }
  // Growth rings near the horn bases.
  for (const sx of [-1, 1]) {
    const ring = new THREE.TorusGeometry(0.1, 0.018, 5, 10);
    ring.rotateX(Math.PI / 2.5);
    ring.translate(sx * 0.245, 2.3, 1.7);
    tintGeometry(ring, ivory, 0.03, rand); parts.push(ring);
  }
  return mergeAll(parts);
}

function buildStegoStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.38);
  const paint = (g) => paintGeometry(g, color, belly, 0.05, rand, { yLo: 1.2, yHi: 2.4 });

  // Strongly arched back (the stegosaur's signature dome over the hips).
  const body = new THREE.CapsuleGeometry(0.7, 1.4, 5, 11);
  body.rotateX(Math.PI / 2);
  body.scale(1.0, 1.16, 1.0);
  body.translate(0, 1.98, -0.05);
  paint(body); parts.push(body);
  const hipDome = new THREE.SphereGeometry(0.72, 9, 7);
  hipDome.scale(1.0, 0.95, 1.0);
  hipDome.translate(0, 2.18, -0.55);
  paint(hipDome); parts.push(hipDome);

  // Low-slung neck and tiny head.
  const neck = new THREE.CylinderGeometry(0.2, 0.3, 0.6, 8);
  neck.rotateX(-Math.PI / 3.0);
  neck.translate(0, 1.78, 1.0);
  paint(neck); parts.push(neck);
  const head = new THREE.BoxGeometry(0.34, 0.32, 0.6);
  head.scale(1.0, 1.0, 1.1);
  head.translate(0, 1.5, 1.4);
  paint(head); parts.push(head);
  const beak = new THREE.ConeGeometry(0.12, 0.22, 5);
  beak.rotateX(Math.PI / 2);
  beak.translate(0, 1.46, 1.66);
  tintGeometry(beak, accent, 0.04, rand); parts.push(beak);
  for (const sx of [-1, 1]) {
    const eye = new THREE.SphereGeometry(0.035, 5, 4);
    eye.translate(sx * 0.13, 1.55, 1.5);
    tintGeometry(eye, new THREE.Color(0x130d05), 0.02, rand); parts.push(eye);
  }

  // Tail base stub (the swinging tail + thagomizer is its own mesh).
  const tailBase = new THREE.ConeGeometry(0.32, 0.55, 8);
  tailBase.rotateX(-Math.PI / 2);
  tailBase.translate(0, 2.02, -1.0);
  paint(tailBase); parts.push(tailBase);

  // Alternating, graded dorsal plates (biggest over the hips/mid-back).
  const plateColor = new THREE.Color().copy(color).lerp(new THREE.Color(0x7a3324), 0.5);
  const plateEdge  = new THREE.Color().copy(plateColor).lerp(new THREE.Color(0xc97a4a), 0.5);
  for (let i = 0; i < 9; i++) {
    const t = i / 8;
    const z = 1.0 - t * 2.7;
    const h = 0.38 + Math.sin(t * Math.PI) * 0.5;
    const sx = (i % 2 === 0) ? 0.1 : -0.1;
    const plate = new THREE.ConeGeometry(0.05 + h * 0.18, h, 4);
    plate.scale(1.0, 1.0, 0.32);
    plate.translate(sx, 2.66 + Math.sin(t * Math.PI) * 0.2, z);
    paintGeometry(plate, plateColor, plateEdge, 0.05, rand, { yLo: 2.5, yHi: 3.2 });
    parts.push(plate);
  }

  return mergeAll(parts);
}

// Stegosaurus finest detail (HIGH/ULTRA): bony dorsal scutes flanking the plates
// and small throat ossicles.
function buildStegoDetail(color, accent, rand) {
  const parts = [];
  const scute = new THREE.Color().copy(accent).lerp(new THREE.Color(0x2a2410), 0.3);
  for (let i = 0; i < 10; i++) {
    const t = i / 9;
    const z = 0.9 - t * 2.4;
    for (const sx of [-1, 1]) {
      const s = new THREE.SphereGeometry(0.05, 5, 4);
      s.scale(1.0, 0.5, 1.3);
      s.translate(sx * (0.42 - t * 0.12), 2.18 + Math.sin(t * Math.PI) * 0.1, z);
      tintGeometry(s, scute, 0.05, rand); parts.push(s);
    }
  }
  return mergeAll(parts);
}

function buildBrontoStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.34);
  const paint = (g) => paintGeometry(g, color, belly, 0.045, rand, { yLo: 3.0, yHi: 7.6 });

  // Colossal barrel body + shoulder + sacral rise.
  const body = new THREE.CapsuleGeometry(1.46, 2.7, 5, 14);
  body.rotateX(Math.PI / 2);
  body.scale(1.0, 1.04, 1.0);
  body.translate(0, 4.4, 0);
  paint(body); parts.push(body);
  const shoulders = new THREE.SphereGeometry(1.3, 10, 8);
  shoulders.scale(1.0, 1.0, 0.9);
  shoulders.translate(0, 4.7, 1.5);
  paint(shoulders); parts.push(shoulders);

  // Smoothly tapering 5-segment neck along a graceful upward curve.
  const neckSegs = [
    { r0: 0.62, r1: 0.54, len: 1.3, rx: -Math.PI / 3.6, y: 5.15, z: 1.85 },
    { r0: 0.54, r1: 0.46, len: 1.3, rx: -Math.PI / 3.0, y: 5.95, z: 2.5 },
    { r0: 0.46, r1: 0.38, len: 1.3, rx: -Math.PI / 2.6, y: 6.7,  z: 3.05 },
    { r0: 0.38, r1: 0.3,  len: 1.3, rx: -Math.PI / 2.35, y: 7.35, z: 3.45 },
    { r0: 0.3,  r1: 0.24, len: 1.2, rx: -Math.PI / 2.2,  y: 7.9,  z: 3.75 },
  ];
  for (const s of neckSegs) {
    const seg = new THREE.CylinderGeometry(s.r1, s.r0, s.len, 9);
    seg.rotateX(s.rx);
    seg.translate(0, s.y, s.z);
    paint(seg); parts.push(seg);
  }
  // Small horse-like head.
  const head = new THREE.SphereGeometry(0.36, 9, 7);
  head.scale(0.86, 0.82, 1.5);
  head.translate(0, 8.3, 4.05);
  paint(head); parts.push(head);
  const snout = new THREE.SphereGeometry(0.24, 7, 6);
  snout.scale(0.8, 0.8, 1.2);
  snout.translate(0, 8.24, 4.4);
  paint(snout); parts.push(snout);
  for (const sx of [-1, 1]) {
    const eye = new THREE.SphereGeometry(0.05, 5, 4);
    eye.translate(sx * 0.18, 8.42, 4.18);
    tintGeometry(eye, new THREE.Color(0x120c05), 0.02, rand); parts.push(eye);
  }

  // Tail base stub (the long whip tail is its own animated mesh).
  const tailBase = new THREE.ConeGeometry(0.66, 1.0, 9);
  tailBase.rotateX(-Math.PI / 2);
  tailBase.translate(0, 4.3, -2.0);
  paint(tailBase); parts.push(tailBase);

  return mergeAll(parts);
}

// Brontosaurus finest detail (HIGH/ULTRA): a soft dorsal spine ridge along the
// back & neck (modern sauropod reconstructions show a low skin frill).
function buildBrontoDetail(color, accent, rand) {
  const parts = [];
  const ridge = new THREE.Color().copy(accent).lerp(color, 0.4);
  for (let i = 0; i < 14; i++) {
    const t = i / 13;
    // run from mid-back up the neck base
    const z = -1.6 + t * 4.4;
    const y = 5.0 + Math.max(0, t - 0.55) * 4.4 + (t < 0.55 ? Math.sin(t * 2.0) * 0.2 : 0);
    const h = 0.14 * (1 - t * 0.5);
    const sp = new THREE.ConeGeometry(0.03, h, 4);
    sp.translate((rand() - 0.5) * 0.03, Math.min(y, 7.9), z);
    tintGeometry(sp, ridge, 0.05, rand); parts.push(sp);
  }
  return mergeAll(parts);
}

function buildPterodactylStatic(color, accent, rand) {
  const parts = [];
  const belly = bellyOf(color, 0.45);
  const paint = (g) => paintGeometry(g, color, belly, 0.05, rand, { yLo: -0.18, yHi: 0.22 });

  // Compact furred torso + keeled breast.
  const body = new THREE.CapsuleGeometry(0.16, 0.5, 5, 9);
  body.rotateX(Math.PI / 2);
  body.scale(1.0, 1.08, 1.0);
  paint(body); parts.push(body);
  const keel = new THREE.SphereGeometry(0.13, 7, 6);
  keel.scale(0.9, 1.1, 1.2);
  keel.translate(0, -0.07, 0.16);
  paint(keel); parts.push(keel);

  // Long neck + elongated head.
  const neck = new THREE.CylinderGeometry(0.075, 0.11, 0.26, 7);
  neck.rotateX(-Math.PI / 3);
  neck.translate(0, 0.08, 0.32);
  paint(neck); parts.push(neck);
  const head = new THREE.SphereGeometry(0.12, 9, 7);
  head.scale(1.0, 1.0, 1.45);
  head.translate(0, 0.14, 0.46);
  paint(head); parts.push(head);

  // Long tapered piscivore beak (upper + lower).
  const beak = new THREE.ConeGeometry(0.05, 0.5, 6);
  beak.rotateX(Math.PI / 2);
  beak.scale(1.0, 0.7, 1.0);
  beak.translate(0, 0.13, 0.76);
  tintGeometry(beak, accent, 0.04, rand); parts.push(beak);
  const lower = new THREE.ConeGeometry(0.034, 0.4, 5);
  lower.rotateX(Math.PI / 2);
  lower.translate(0, 0.08, 0.7);
  tintGeometry(lower, accent, 0.04, rand); parts.push(lower);
  for (const sx of [-1, 1]) {
    const eye = new THREE.SphereGeometry(0.028, 5, 4);
    eye.translate(sx * 0.075, 0.17, 0.5);
    tintGeometry(eye, new THREE.Color(0x100a04), 0.02, rand); parts.push(eye);
  }

  // Big swept-back Pteranodon crest (two-sided).
  const crestColor = new THREE.Color().copy(accent).lerp(color, 0.25);
  parts.push(makeTri([0.0, 0.2, 0.42], [0.0, 0.56, 0.06], [0.0, 0.22, 0.04], crestColor, rand, 0.04));
  parts.push(makeTri([0.02, 0.2, 0.42], [0.02, 0.22, 0.04], [0.02, 0.56, 0.06], crestColor, rand, 0.04));

  // Short rudder tail.
  const tail = new THREE.ConeGeometry(0.055, 0.46, 5);
  tail.rotateX(-Math.PI / 2);
  tail.translate(0, 0.0, -0.5);
  paint(tail); parts.push(tail);

  // Tucked clawed feet under the body.
  for (const sx of [-1, 1]) {
    const leg = new THREE.CylinderGeometry(0.022, 0.018, 0.16, 4);
    leg.rotateX(0.9);
    leg.translate(sx * 0.06, -0.12, -0.16);
    tintGeometry(leg, color, 0.05, rand); parts.push(leg);
  }

  return mergeAll(parts);
}

// Pterodactyl finest detail (HIGH/ULTRA): needle teeth, crest edge ridge, and
// the long wing-finger bones along the leading edge.
function buildPterodactylDetail(color, accent, rand) {
  const parts = [];
  const ivory = new THREE.Color(0xded2bb);
  for (let i = 0; i < 5; i++) {
    const tz = 0.62 + i * 0.06;
    pushTooth(parts, 0.018, 0.11, tz, 0.008, 0.04, ivory, rand);
    pushTooth(parts, -0.018, 0.11, tz, 0.008, 0.04, ivory, rand);
  }
  const crestEdge = new THREE.Color().copy(accent).lerp(new THREE.Color(0xc56a4a), 0.5);
  const edge = new THREE.CylinderGeometry(0.012, 0.006, 0.4, 4);
  edge.rotateX(-0.9);
  edge.translate(0, 0.4, 0.18);
  tintGeometry(edge, crestEdge, 0.04, rand); parts.push(edge);
  return mergeAll(parts);
}

// -----------------------------------------------------------------------------
// Limb builders
//   Articulated legs are TWO bones: a thigh (pivot at the hip, y=0, extends down
//   to -a) and a shin+foot (pivot at the knee, y=0, extends down to -b). The
//   compose path solves 2-bone IK so the foot can be planted while the body moves.
//   Wing pivot is at the body-side root; tail pivot is at the hip-side base.
// -----------------------------------------------------------------------------

function buildThighGeom(radius, a, color, rand) {
  const parts = [];
  const muscle = new THREE.CylinderGeometry(radius * 1.18, radius * 0.82, a, 7);
  muscle.translate(0, -a * 0.5, 0);
  tintGeometry(muscle, color, 0.05, rand); parts.push(muscle);
  const bulge = new THREE.SphereGeometry(radius * 1.3, 7, 6);
  bulge.scale(1.0, 1.2, 1.0);
  bulge.translate(0, -a * 0.30, -radius * 0.16);   // gastrocnemius bulge to the rear (fuller)
  tintGeometry(bulge, color, 0.05, rand); parts.push(bulge);
  // Slightly larger knee ball so the thigh→shin joint reads as a continuous limb
  // through the full IK bend instead of two cylinders meeting at a seam (free —
  // a scale tweak on an existing primitive, no new draw call or instance).
  const knee = new THREE.SphereGeometry(radius * 0.9, 6, 5);
  knee.scale(1.0, 0.95, 1.05);
  knee.translate(0, -a, 0);
  tintGeometry(knee, color, 0.04, rand); parts.push(knee);
  return mergeAll(parts);
}

function buildShinGeom(radius, b, color, rand, footScale, clawColor) {
  const parts = [];
  const fs = footScale || 1;
  const shin = new THREE.CylinderGeometry(radius * 0.72, radius * 0.5, b, 6);
  shin.translate(0, -b * 0.5, 0);
  tintGeometry(shin, color, 0.05, rand); parts.push(shin);
  const ankle = new THREE.SphereGeometry(radius * 0.55, 6, 5);
  ankle.translate(0, -b, 0);
  tintGeometry(ankle, color, 0.04, rand); parts.push(ankle);
  // Splayed, clawed foot at the bottom of the shin.
  const foot = new THREE.SphereGeometry(radius * 1.05 * fs, 6, 4);
  foot.scale(1.0, 0.55, 1.5);
  foot.translate(0, -b - radius * 0.28 * fs, radius * 0.5 * fs);
  tintGeometry(foot, color, 0.05, rand); parts.push(foot);
  const cc = clawColor || new THREE.Color(0x241c12);
  for (let i = -1; i <= 1; i++) {
    const claw = new THREE.ConeGeometry(radius * 0.2 * fs, radius * 1.25 * fs, 4);
    claw.rotateX(Math.PI / 2);
    claw.translate(i * radius * 0.5 * fs, -b - radius * 0.2 * fs, radius * 1.45 * fs);
    tintGeometry(claw, cc, 0.03, rand); parts.push(claw);
  }
  return mergeAll(parts);
}

// Tapering tail that pivots at the hip-side base (local origin) and extends along
// -Z. Swaying the whole mesh about Y gives a believable counter-balancing swish.
function buildTailGeom(opts) {
  const segs = opts.segs || 5;
  const baseR = opts.baseR || 0.3;
  const len = opts.len || 2.0;
  const color = opts.color;
  const rand = opts.rand;
  const droopY = opts.droopY || 0;
  const parts = [];
  const segLen = len / segs;
  for (let i = 0; i < segs; i++) {
    const t = i / segs, t1 = (i + 1) / segs;
    const r0 = Math.max(0.03, baseR * (1 - t * 0.92));
    const r1 = Math.max(0.02, baseR * (1 - t1 * 0.92));
    const seg = new THREE.CylinderGeometry(r0, r1, segLen * 1.04, 7);  // +Z end fatter, -Z tip thinner
    seg.rotateX(Math.PI / 2);
    const z = -(i + 0.5) * segLen;
    const y = droopY * t * t;
    seg.translate(0, y, z);
    tintGeometry(seg, color, 0.05, rand); parts.push(seg);
  }
  const tip = new THREE.ConeGeometry(Math.max(0.02, baseR * 0.1), segLen * 1.3, 6);
  tip.rotateX(-Math.PI / 2);
  tip.translate(0, droopY, -len - segLen * 0.1);
  tintGeometry(tip, color, 0.05, rand); parts.push(tip);
  if (opts.thagomizer) {
    const spikeColor = opts.accent || new THREE.Color(0xa48a5d);
    for (let i = 0; i < 4; i++) {
      const sgn = i < 2 ? -1 : 1;
      const up = (i % 2) ? 0.2 : -0.05;
      const spike = new THREE.ConeGeometry(0.07, 0.62, 5);
      spike.rotateZ(sgn * 0.5);
      spike.rotateX(-Math.PI / 2.4);
      spike.translate(sgn * 0.22, droopY + up, -len * 0.9);
      tintGeometry(spike, spikeColor, 0.04, rand); parts.push(spike);
    }
  }
  return mergeAll(parts);
}

function buildWingGeom(span, chord, mirrorX, color, rand) {
  const sx = mirrorX ? -1 : 1;
  const parts = [];
  // Membrane: a fan with a curved trailing edge + a swept wingtip, so it reads as
  // a stretched patagium rather than a flat triangle.
  const membrane = new THREE.Color().copy(color).lerp(new THREE.Color(0x6b5547), 0.22);
  const root = [0, 0, 0];
  const pts = [
    [sx * span * 0.34, 0,  0.04],
    [sx * span * 0.72, 0, -chord * 0.18],
    [sx * span,        0, -chord * 0.45],
    [sx * span * 0.78, 0, -chord * 0.85],
    [sx * span * 0.45, 0, -chord * 1.05],
    [sx * span * 0.16, 0, -chord * 0.85],
    [0,                0, -chord * 0.45],
  ];
  for (let i = 0; i < pts.length - 1; i++) {
    if (mirrorX) parts.push(makeTri(root, pts[i + 1], pts[i], membrane, rand, 0.04));
    else parts.push(makeTri(root, pts[i], pts[i + 1], membrane, rand, 0.04));
  }
  // Humerus stub near the root.
  const hum = new THREE.CylinderGeometry(chord * 0.05, chord * 0.035, span * 0.34, 5);
  hum.rotateZ(Math.PI / 2);
  hum.translate(sx * span * 0.17, 0.01, 0.02);
  tintGeometry(hum, color, 0.05, rand); parts.push(hum);
  // The signature long wing-finger strut along the leading edge.
  const finger = new THREE.CylinderGeometry(chord * 0.032, chord * 0.01, span * 0.72, 4);
  finger.rotateZ(Math.PI / 2);
  finger.rotateY(sx * 0.16);
  finger.translate(sx * span * 0.64, 0.012, -chord * 0.06);
  tintGeometry(finger, color, 0.05, rand); parts.push(finger);
  return mergeAll(parts);
}

// -----------------------------------------------------------------------------
// Species definitions
// -----------------------------------------------------------------------------

const SPECIES_DEFS = {
  raptor: {
    ratio: 0.40,
    color: 0x4a6b2a,
    accent: 0x32401a,
    hp: 60, damage: 6, speed: 10,
    aggroRadius: 40, attackRadius: 1.6,
    hitRadius: 0.8, hitYOffset: 1.15,
    turnRate: 5.0,
    phaseRate: 2.6,           // brisk cadence so the planted stride fits the leg reach
    flying: false,
    blobMul: 1.45,            // bipedal — narrowish contact patch
    biped: true,
    bobAmt: 1.0, swayAmt: 1.0, leanAmt: 1.0,   // springy biped gait
    buildStatic: buildRaptorStatic,
    detailBuild: buildRaptorDetail,
    legs: {
      radius: 0.078, a: 0.52, b: 0.44, hipY: 0.86, kneeDir: -1,   // theropod backward-bending knee
      duty: 0.6, stride: 0.36, lift: 0.26, footScale: 1.0, swing: 0.5,
      slots: [
        { offset: [ 0.14, 0.86, -0.02], phase: 0 },
        { offset: [-0.14, 0.86, -0.02], phase: Math.PI },
      ],
    },
    limbGroups: [{
      kind: 'tail', axis: 'y', swayAmp: 0.5,
      tail: { segs: 6, baseR: 0.21, len: 1.7, droopY: -0.04 },
      slots: [{ offset: [0, 1.10, -0.62], phase: 0, sign: 1 }],
    }],
  },
  trex: {
    ratio: 0.10,
    color: 0x5a2e21,
    accent: 0x3a1814,
    heavy: true,
    hp: 320, damage: 22, speed: 6.5,
    aggroRadius: 40, attackRadius: 4.0,
    hitRadius: 2.4, hitYOffset: 4.0,
    turnRate: 2.5,
    phaseRate: 1.6,           // weighty but enough cadence to keep the feet planted
    flying: false,
    blobMul: 1.7,             // heavy biped — broad planted stance
    biped: true,
    bobAmt: 0.75, swayAmt: 0.7, leanAmt: 0.8,   // ponderous, weighty stride
    buildStatic: buildTrexStatic,
    detailBuild: buildTrexDetail,
    legs: {
      radius: 0.36, a: 1.78, b: 1.58, hipY: 3.0, kneeDir: -1,   // theropod backward-bending knee
      duty: 0.66, stride: 0.95, lift: 0.55, footScale: 1.45, swing: 0.4,
      slots: [
        { offset: [ 0.56, 3.0, -0.05], phase: 0 },
        { offset: [-0.56, 3.0, -0.05], phase: Math.PI },
      ],
    },
    limbGroups: [{
      kind: 'tail', axis: 'y', swayAmp: 0.32,
      tail: { segs: 7, baseR: 0.66, len: 3.8, droopY: -0.1 },
      slots: [{ offset: [0, 3.95, -1.62], phase: 0, sign: 1 }],
    }],
  },
  triceratops: {
    ratio: 0.15,
    color: 0xc4a26b,
    accent: 0x8d6f3d,
    hp: 180, damage: 14, speed: 5,
    aggroRadius: 40, attackRadius: 2.8,
    hitRadius: 1.5, hitYOffset: 2.10,
    turnRate: 2.5,
    phaseRate: 2.0,
    flying: false,
    blobMul: 2.0,             // quadruped — wide ground footprint
    biped: false,
    bobAmt: 0.4, swayAmt: 0.5, leanAmt: 0.6,
    buildStatic: buildTriceratopsStatic,
    detailBuild: buildTriceratopsDetail,
    legs: {
      radius: 0.21, a: 0.82, b: 0.75, hipY: 1.40, kneeDir: 1,
      duty: 0.65, stride: 0.3, lift: 0.16, footScale: 1.2, swing: 0.32,
      slots: [
        { offset: [ 0.46, 1.40,  0.72], phase: 0,       kneeDir: -1 },   // forelimb elbow points back
        { offset: [-0.46, 1.40,  0.72], phase: Math.PI, kneeDir: -1 },
        { offset: [ 0.5,  1.40, -0.62], phase: Math.PI, kneeDir:  1 },   // hindlimb knee points forward
        { offset: [-0.5,  1.40, -0.62], phase: 0,       kneeDir:  1 },
      ],
    },
    limbGroups: [{
      kind: 'tail', axis: 'y', swayAmp: 0.28,
      tail: { segs: 5, baseR: 0.28, len: 1.3, droopY: -0.06 },
      slots: [{ offset: [0, 1.98, -1.0], phase: 0, sign: 1 }],
    }],
  },
  stegosaurus: {
    ratio: 0.12,
    color: 0x6b6b3a,
    accent: 0x44441f,
    hp: 200, damage: 12, speed: 4,
    aggroRadius: 40, attackRadius: 2.8,
    hitRadius: 1.5, hitYOffset: 2.05,
    turnRate: 2.0,
    phaseRate: 1.8,
    flying: false,
    blobMul: 2.0,             // quadruped — wide ground footprint
    biped: false,
    bobAmt: 0.35, swayAmt: 0.45, leanAmt: 0.5,
    buildStatic: buildStegoStatic,
    detailBuild: buildStegoDetail,
    legs: {
      radius: 0.21, a: 0.82, b: 0.75, hipY: 1.40, kneeDir: 1,
      duty: 0.66, stride: 0.26, lift: 0.14, footScale: 1.2, swing: 0.28,
      slots: [
        { offset: [ 0.46, 1.40,  0.72], phase: 0,       kneeDir: -1 },
        { offset: [-0.46, 1.40,  0.72], phase: Math.PI, kneeDir: -1 },
        { offset: [ 0.5,  1.40, -0.62], phase: Math.PI, kneeDir:  1 },
        { offset: [-0.5,  1.40, -0.62], phase: 0,       kneeDir:  1 },
      ],
    },
    limbGroups: [{
      kind: 'tail', axis: 'y', swayAmp: 0.3,
      tail: { segs: 6, baseR: 0.3, len: 2.4, droopY: -0.05, thagomizer: true, accent: new THREE.Color(0xa48a5d) },
      slots: [{ offset: [0, 2.02, -1.0], phase: 0, sign: 1 }],
    }],
  },
  brontosaurus: {
    ratio: 0.08,
    color: 0x3a5a3a,
    accent: 0x223822,
    heavy: true,
    hp: 500, damage: 10, speed: 3,
    aggroRadius: 25, attackRadius: 5.0,
    hitRadius: 3.0, hitYOffset: 4.40,
    turnRate: 1.2,
    phaseRate: 1.1,
    flying: false,
    blobMul: 2.3,             // colossal quadruped — huge contact patch
    biped: false,
    bobAmt: 0.25, swayAmt: 0.35, leanAmt: 0.4,   // slow, near-columnar gait
    buildStatic: buildBrontoStatic,
    detailBuild: buildBrontoDetail,
    legs: {
      radius: 0.46, a: 1.74, b: 1.62, hipY: 3.0, kneeDir: 1,
      duty: 0.72, stride: 0.5, lift: 0.3, footScale: 1.55, swing: 0.22,
      slots: [
        { offset: [ 0.92, 3.0,  1.10], phase: 0,       kneeDir: -1 },
        { offset: [-0.92, 3.0,  1.10], phase: Math.PI, kneeDir: -1 },
        { offset: [ 0.96, 3.0, -1.10], phase: Math.PI, kneeDir:  1 },
        { offset: [-0.96, 3.0, -1.10], phase: 0,       kneeDir:  1 },
      ],
    },
    limbGroups: [{
      kind: 'tail', axis: 'y', swayAmp: 0.26,
      tail: { segs: 8, baseR: 0.6, len: 5.2, droopY: -0.18 },
      slots: [{ offset: [0, 4.3, -2.0], phase: 0, sign: 1 }],
    }],
  },
  pterodactyl: {
    ratio: 0.15,
    color: 0x3a3f48,
    accent: 0x6b6055,
    hp: 50, damage: 5, speed: 12,
    aggroRadius: 40, attackRadius: 1.6,
    hitRadius: 0.6, hitYOffset: 0,
    turnRate: 4.0,
    phaseRate: 14.0,        // wing flap rate (Hz-ish; fixed, not speed-coupled)
    flying: true,
    blobMul: 1.1,             // airborne — small contact, fades with altitude
    flyCruiseAlt: 14,
    flyDiveAlt: 1.0,          // dive bottoms out ~1u above the player so a swoop can reach the 1.6u melee bite
    buildStatic: buildPterodactylStatic,
    detailBuild: buildPterodactylDetail,
    legs: null,
    limbGroups: [
      {
        kind: 'wing',
        span: 0.84, chord: 0.58, mirrorX: false,
        axis: 'z', amp: 0.6,
        slots: [{ offset: [ 0.1, 0.05, 0], phase: 0, sign:  1 }],
      },
      {
        kind: 'wing',
        span: 0.84, chord: 0.58, mirrorX: true,
        axis: 'z', amp: 0.6,
        slots: [{ offset: [-0.1, 0.05, 0], phase: 0, sign: -1 }],
      },
    ],
  },
};

const SPECIES_ORDER = ['raptor', 'trex', 'triceratops', 'stegosaurus', 'brontosaurus', 'pterodactyl'];

// Shared axis constants (do NOT mutate; setFromAxisAngle only reads).
const _Y_AXIS = new THREE.Vector3(0, 1, 0);
const _X_AXIS = new THREE.Vector3(1, 0, 0);
const _Z_AXIS = new THREE.Vector3(0, 0, 1);
const _ONE_SCALE = new THREE.Vector3(1, 1, 1);
const _IDENT_QUAT = new THREE.Quaternion();
const INV_TWO_PI = 1 / (Math.PI * 2);   // gait-phase → cycle fraction

// =============================================================================
// DinosaurHorde
// =============================================================================
export class DinosaurHorde {
  constructor(scene, opts = {}) {
    if (!scene) throw new Error('DinosaurHorde: scene is required');
    if (!opts.terrainSampler || typeof opts.terrainSampler !== 'function') {
      throw new Error('DinosaurHorde: opts.terrainSampler is required');
    }

    this.scene = scene;
    this.terrainSampler  = opts.terrainSampler;
    this.obstacleSampler = (typeof opts.obstacleSampler === 'function') ? opts.obstacleSampler : null;
    this.worldHalfSize   = (opts.worldHalfSize ?? 480);
    this.count           = Math.max(1, (opts.count | 0) || 320);
    this.audio           = opts.audio || null;
    this.seed            = (opts.seed | 0) || 4242;
    this._rand           = makeRng(this.seed);

    // HYBRID-BOSS POPULATION SCALE — map-gated by main.js (10× on Kurukshetra, 1×
    // elsewhere). Scales the concurrent Colossus boss + Apex-Ravager mini-boss
    // caps, the per-wave promotion ramp (so the bigger cap fills over the waves)
    // and the glTF model pool (clamped to BOSS_MODEL_CEIL so a huge arena degrades
    // gracefully — surplus boss-rank actors render procedurally).
    const bossScale = Math.max(1, Math.round(opts.bossScale || 1));
    this._bossScale       = bossScale;
    this._bossConcurrent  = BOSS_CONCURRENT * bossScale;
    this._miniBossConcurrent = MINIBOSS_CONCURRENT * bossScale;
    this._bossPerWave     = BOSS_PER_WAVE * bossScale;
    this._miniBossPerWave = MINIBOSS_PER_WAVE * bossScale;
    this._bossModelCap    = Math.min(BOSS_MODEL_CAP * bossScale, BOSS_MODEL_CEIL);

    this._killed = 0;
    this._bossKilled = 0;    // boss-rank deaths (Colossus boss + Apex Ravager mini-boss)
    this._eliteKilled = 0;   // elite (Alpha Titan) deaths
    this.actors  = [];

    // Internal wave progression (driven by spawnWave calls; no main.js needed).
    this._waveCount = 0;
    this._waveHpMul = 1;
    this._waveAggroMul = 1;
    this._bosses = [];          // live Colossus bosses (up to BOSS_CONCURRENT)
    this._miniBosses = [];      // live Apex Ravager mini-bosses (up to MINIBOSS_CONCURRENT)
    this._rs = 0; this._ry = 0; // scratch: mini-boss desired speed / heading

    // Pre-allocated scratch — reused every frame to avoid GC churn.
    this._mActor  = new THREE.Matrix4();
    this._mLimb   = new THREE.Matrix4();
    this._mFinal  = new THREE.Matrix4();
    this._qActor  = new THREE.Quaternion();
    this._qYaw    = new THREE.Quaternion();
    this._qPitch  = new THREE.Quaternion();
    this._qLimb   = new THREE.Quaternion();
    this._vPos    = new THREE.Vector3();
    this._vScale  = new THREE.Vector3();
    this._vOffset = new THREE.Vector3();
    this._vBlob   = new THREE.Vector3();
    this._vDir    = new THREE.Vector3();
    this._lastPlayerPos = new THREE.Vector3();
    this._zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);

    // Dedicated scratch for the articulated 2-bone leg IK + detail addon (reused
    // every frame — ZERO per-frame allocation, same contract as the other scratch).
    this._mLegA = new THREE.Matrix4();    // thigh local
    this._mLegB = new THREE.Matrix4();    // knee/shin local chain
    this._mLegW = new THREE.Matrix4();    // bone world
    this._qLeg  = new THREE.Quaternion();
    this._vLeg  = new THREE.Vector3();

    // Combat-feedback effects sink (optional; set via setEffects()).
    this._fx = null;
    this._time = 0;          // wall clock for idle secondary motion
    this._frame = 0;         // frame counter for far-entity update throttle
    this._rich = false;      // HIGH/ULTRA gate (detail addon + denser FX); refreshed each frame
    this._corpseFactor = -1; // last-applied corpse cap factor (forces first sync)
    // Detail-normal micro-relief is skipped on LOW tier to protect fill rate.
    const _tierNow = (qualityManager.params && qualityManager.params.tier) || 'medium';
    this._detailOn = _tierNow !== 'low';
    this._detailHi = _tierNow === 'high' || _tierNow === 'ultra';   // richer near-LOD detail (HIGH/ULTRA only)

    // Shared PBR materials. MeshStandard + vertex colors gives an organic look
    // that also catches the scene environment (set by the renderer worker).
    // A subtle procedural detail-normal adds skin micro-relief under IBL.
    // Hide reads best with a faint waxy sheen (small metalness) + a touch lower
    // roughness so IBL plays across the back/flanks; the shader adds micro
    // roughness breakup on top (MEDIUM+) so the skin isn't a flat matte slab.
    this._matSolid = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.84, metalness: 0.04, envMapIntensity: 0.95,
    });
    // Pterosaur membranes catch the sky — glossier + brighter env response.
    this._matWing  = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.68, metalness: 0.04, envMapIntensity: 1.05, side: THREE.DoubleSide,
    });
    // Body material: per-instance damage flash (always) + detail-normal scaly hide
    // + micro-roughness breakup (gated to MEDIUM+) + a warm readability rim + a
    // subtle subsurface warmth on the flesh. The HIGH/ULTRA budget now carries a
    // deeper relief (detailHi → second octave) so the skin reads as real scales up
    // close. `subsurface` is a FORWARD-COMPATIBLE opt: Lane 4 may consume it for a
    // real SSS term; today's shader ignores unknown keys, and _safeEntityShader
    // try/guards the whole call so any Lane-4 API drift can't break this lane.
    this._safeEntityShader(this._matSolid, {
      detail: this._detailOn, detailHi: this._detailHi,
      detailFreq: 1.95, detailAmp: this._detailHi ? 0.2 : 0.15,
      roughVar: this._detailHi ? 0.26 : 0.2,
      surface: 1,                                  // pebbled scaly/leathery hide cells (MEDIUM+; finer octave on HIGH/ULTRA)
      // Deeper pebbled-scale CAVITY (fake-depth groove darkening) on HIGH/ULTRA so
      // the hide reads as real overlapping scales up close; MEDIUM keeps the lean
      // default light pass (0.2 → identical to before) so it stays cheap.
      cavity: this._detailHi ? 0.3 : 0.2,
      flashColor: { r: 1.35, g: 0.42, b: 0.32 },   // organic hit = hot red-white
      rim: { strength: 0.3, r: 1.0, g: 0.6, b: 0.32, power: 2.5, near: 70, far: 165 }, // warm readability rim
      // REAL subsurface warmth: `sss`/`sssColor` are the keys the SHIPPING shader
      // consumes (sssOn ⇐ detailHi, distance-faded), so this only ever turns on at
      // HIGH/ULTRA and MEDIUM/LOW stay byte-for-byte unchanged. `subsurface` is
      // kept as a forward-compatible alias in case effects.js renames the term; the
      // whole call is try/guarded so any Lane-4 API drift degrades to plain PBR.
      sss: this._detailHi ? 0.2 : 0.0,
      sssColor: { r: 1.0, g: 0.46, b: 0.34 },      // warm flesh/hide translucency
      subsurface: { strength: this._detailHi ? 0.2 : 0.1, r: 1.0, g: 0.46, b: 0.34, near: 55, far: 140 },
    });
    // Pterosaur membranes catch the low sun: a warm backlit rim + a faint
    // oil-on-water iridescence so the leathery wings shimmer as they bank —
    // HIGH/ULTRA only (MEDIUM/LOW keep the plain, cheaper membrane material).
    if (this._detailHi) {
      this._safeEntityShader(this._matWing, {
        detail: false,
        flashColor: { r: 1.35, g: 0.42, b: 0.32 },
        rim: { strength: 0.42, r: 1.0, g: 0.66, b: 0.4, power: 2.0, near: 60, far: 165 },   // backlit membrane warmth
        irid: { strength: 0.22, bands: 5.0, power: 2.0, r: 0.95, g: 0.85, b: 1.05, near: 60, far: 165 },
        subsurface: { strength: 0.22, r: 1.0, g: 0.5, b: 0.36, near: 55, far: 150 },   // sun glowing through the membrane
      });
    }
    // Detail-addon material: a sibling of the body material so the HIGH/ULTRA
    // greebles (teeth, scutes, quills, finger bones) share the exact scaly-hide
    // shading + flash. Its own instance so a future per-mat tweak stays isolated.
    this._matDetail = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.8, metalness: 0.05, envMapIntensity: 0.95,
    });
    if (this._detailHi) {
      this._safeEntityShader(this._matDetail, {
        detail: this._detailOn, detailHi: this._detailHi,
        detailFreq: 1.95, detailAmp: 0.18, roughVar: 0.24, surface: 1,
        cavity: 0.3,                                 // match the body's deeper HIGH/ULTRA grooves
        flashColor: { r: 1.35, g: 0.42, b: 0.32 },
        rim: { strength: 0.3, r: 1.0, g: 0.6, b: 0.32, power: 2.5, near: 70, far: 165 },
        sss: 0.18, sssColor: { r: 1.0, g: 0.46, b: 0.34 },   // teeth/scutes share the hide's warm translucency
        subsurface: { strength: 0.18, r: 1.0, g: 0.46, b: 0.34, near: 55, far: 140 },
      });
    }

    // Darkened corpse material (keeps the per-vertex species hue, tinted dark).
    this._corpseMat = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 0.96, metalness: 0.0,
    });

    // Per-species runtime data: { def, count, staticMesh, limbMeshes[], axisVecs[] }
    this._species = {};

    // Decide how many of each species to spawn.
    this._countsBySpecies = this._computeSpeciesCounts(this.count);

    // Build geometry templates and InstancedMeshes (one rigid + N limbs per species).
    this._buildSpeciesAssets();

    // Spawn actors into the world.
    this._spawnInitialActors();

    // Build the externally-iterable target list for the weapon module.
    this._buildTargetList();

    // One shared blob-shadow InstancedMesh under every actor (cheap grounding).
    this._buildBlobShadows();

    // Per-instance tint + battle-damage variation (seeded; one-time, no per-frame cost).
    this._applyVariation();

    // Pooled INCOMING fire (pterosaur sonic screech / mini-boss volleys). ONE
    // additive draw, own tier-trimmed cap, advanced once per frame from update()
    // with this faction's onPlayerDamage — so no main.js wiring needed.
    this._projectiles = new EnemyProjectiles(this.scene, { capacity: 18 });

    // --- HYBRID boss VISUAL state. The glTF loads ASYNCHRONOUSLY; until it is
    // ready (or if it fails) every boss-rank unit renders with the procedural
    // body (the fallback). Once loaded, each live boss/mini-boss gets a pooled
    // SkeletonUtils clone + AnimationMixer. All guarded so a failed/slow load
    // can never hide the boss or crash the hot loop. ---
    this._bossModelReady  = false;
    this._bossModelFailed = false;
    this._bossProto       = null;   // gltf.scene template to clone from
    this._bossClips       = null;   // resolved AnimationClips by logical name
    this._bossSrcH        = 0;      // native model height (world units, bind pose)
    this._bossSrcMinY     = 0;      // native model min-Y (feet offset)
    this._bossModelPool   = [];     // reusable { root, mixer, actions, ... } slots
    this._bossModelActive = 0;      // live (in-use) slot count — capped by BOSS_MODEL_CAP
    this._bossCull2       = 240 * 240;  // squared cull distance (refreshed each frame from update())
    this._bossAnimFull2   = BOSS_ANIM_FULL_DIST * BOSS_ANIM_FULL_DIST;  // squared full-rate-animation radius (refreshed each frame)
    this._loadBossModel();

    // Initial pose so meshes appear correctly on frame 1.
    for (const a of this.actors) this._composeActor(a, true);
    this._markAllDirty();
  }

  // Defensive wrapper around the shared entity shader. Lane 4 is enriching
  // applyEntityShader's surface modes / opts concurrently; passing forward-looking
  // keys (e.g. `subsurface`) is harmless to the current build (unknown opts are
  // ignored) and activates automatically once Lane 4 lands. The try/guard means
  // any API drift degrades to the plain vertex-colored PBR material instead of
  // throwing — so this lane keeps working no matter what Lane 4 ships.
  _safeEntityShader(material, opts) {
    try { applyEntityShader(material, opts); }
    catch (e) { /* shader API drift — keep the plain MeshStandard material */ }
    return material;
  }

  // Carve a special role out of the existing horde by instance index, so the
  // headcount (and main.js) is untouched — the same trick the Alpha Titans use.
  _assignRole(species, idx, elite) {
    if (elite) return D_ROLE_NONE;
    if (species === 'pterodactyl') return D_ROLE_SCREECHER;                 // flyers loose sonic screeches
    if (species === 'raptor') return (idx % 2 === 0) ? D_ROLE_FLANKER : D_ROLE_NONE;   // half the raptors flank
    return D_ROLE_NONE;
  }

  // Seeded per-instance tint via instanceColor: subtle variation + a weathered
  // (mud/blood) subset so the horde isn't uniform. Written once at spawn.
  _pickDinoMorph() {
    let total = 0;
    for (const m of DINO_MORPHS) total += m.w;
    let r = this._rand() * total;
    for (const m of DINO_MORPHS) { r -= m.w; if (r <= 0) return m; }
    return DINO_MORPHS[0];
  }

  // Write one actor's per-instance tint across EVERY mesh that represents it:
  // body, HIGH/ULTRA detail addon, both leg bones, and tail/wing limbs.
  _setInstanceColor(s, idx, c) {
    s.staticMesh.setColorAt(idx, c);
    if (s.detailMesh) s.detailMesh.setColorAt(idx, c);
    if (s.legs) {
      const ns = s.legs.ns;
      for (let i = 0; i < ns; i++) {
        s.legs.thighMesh.setColorAt(idx * ns + i, c);
        s.legs.shinMesh.setColorAt(idx * ns + i, c);
      }
    }
    for (let g = 0; g < s.limbMeshes.length; g++) {
      const ns = s.limbSlots[g];
      for (let i = 0; i < ns; i++) s.limbMeshes[g].setColorAt(idx * ns + i, c);
    }
  }

  _flushInstanceColors(s) {
    if (s.staticMesh.instanceColor) s.staticMesh.instanceColor.needsUpdate = true;
    if (s.detailMesh && s.detailMesh.instanceColor) s.detailMesh.instanceColor.needsUpdate = true;
    if (s.legs) {
      if (s.legs.thighMesh.instanceColor) s.legs.thighMesh.instanceColor.needsUpdate = true;
      if (s.legs.shinMesh.instanceColor) s.legs.shinMesh.instanceColor.needsUpdate = true;
    }
    for (const m of s.limbMeshes) if (m.instanceColor) m.instanceColor.needsUpdate = true;
  }

  _applyVariation() {
    const c = new THREE.Color();
    for (const a of this.actors) {
      const s = this._species[a.species];
      if (!s) continue;
      const m = this._pickDinoMorph();
      let tr = m.r * (1 + (this._rand() - 0.5) * 0.10);
      let tg = m.g * (1 + (this._rand() - 0.5) * 0.10);
      let tb = m.b * (1 + (this._rand() - 0.5) * 0.10);
      const roll = this._rand();
      if (roll < 0.18) {                       // scarred veteran: darker + desaturated
        const k = 0.55 + this._rand() * 0.15;
        const lum = (tr + tg + tb) / 3;
        tr = (tr * 0.4 + lum * 0.6) * k; tg = (tg * 0.4 + lum * 0.6) * k; tb = (tb * 0.4 + lum * 0.6) * k;
      } else if (roll < 0.36) {                // war-painted: vivid / higher contrast
        const lum = (tr + tg + tb) / 3;
        tr = lum + (tr - lum) * 1.5; tg = lum + (tg - lum) * 1.5; tb = lum + (tb - lum) * 1.5;
      }
      if (a.elite) {                          // Alpha Titan: dark blood-red war-paint
        tr = 1.05; tg = 0.34; tb = 0.30;
      }
      tr = Math.max(0, tr); tg = Math.max(0, tg); tb = Math.max(0, tb);
      a.tintR = tr; a.tintG = tg; a.tintB = tb;
      c.setRGB(tr, tg, tb);
      this._setInstanceColor(s, a.instanceIndex, c);
    }
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (!s) continue;
      this._flushInstanceColors(s);
    }
  }

  // ---------------------------------------------------------------------------
  // Combat-feedback effects (optional). Pass an EffectsManager-like object with
  // impactSpark(pos,dir,kind) and explosion(pos,scale).
  // ---------------------------------------------------------------------------
  setEffects(fx) { this._fx = fx || null; }

  // Elite/boss aura marker (pooled in effects.js): acquire lazily, position each
  // frame (hot blood-red for bosses, deep red for Alpha Titans). Released on death/cull.
  _eliteMarker(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.setElite !== 'function') return;
    if (actor._eliteSlot < 0) {
      if (typeof fx.acquireElite !== 'function') return;
      actor._eliteSlot = fx.acquireElite();
      if (actor._eliteSlot < 0) return;
    }
    const spec = actor.spec;
    const gy = spec.flying ? this.terrainSampler(actor.position.x, actor.position.z) : actor.position.y;
    const topY = actor.position.y + spec.hitYOffset * actor.scale * 1.35;
    const radius = spec.hitRadius * actor.scale * 0.5;
    const t = this._time;
    // ENRAGE tell: as a champion/boss nears death its aura flares hotter and the
    // pulse races, so a near-kill reads unmistakably from any range (all tiers;
    // it just modulates the existing per-frame glow — no extra cost).
    const hpMax = actor._hpMax || actor.hp;
    const enr = hpMax > 0 ? Math.max(0, 1 - (actor.hp / hpMax) / 0.4) : 0;   // 0..1 under 40% HP
    let gr, gg, gb, glow;
    const boss = actor.boss || actor.miniBoss;   // Apex Ravager gets the boss-rank crown + rune circle
    if (boss) {
      glow = 0.95 + 0.3 * Math.sin(t * (4 + enr * 7) + actor.swayPhase) + enr * 0.45;
      if (actor.miniBoss) { gr = 0.4 + enr * 0.3; gg = 1.0; gb = 0.45 + enr * 0.2; }   // venomous apex green
      else { gr = 1.0; gg = 0.45 + enr * 0.22; gb = 0.18 + enr * 0.12; }                // molten Colossus
    } else {
      glow = 0.7 + 0.25 * Math.sin(t * (3 + enr * 6) + actor.swayPhase) + enr * 0.35;
      gr = 1.0; gg = 0.34 + enr * 0.2; gb = 0.2 + enr * 0.1;
    }
    fx.setElite(actor._eliteSlot, actor.position.x, actor.position.z, gy, topY, radius, gr, gg, gb, glow, boss ? 1 : 0);
  }

  // Living-boss menace: a rate-limited rising ember/heat wisp off a Colossus so
  // it reads as smoldering. Near-LOD only; budget-gated inside effects.js.
  _bossSmolder(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.emberTrail !== 'function') return;
    const f = this._frame + actor.instanceIndex;
    if ((f & 3) !== 0) return;   // ~1/4 frames
    const spec = actor.spec;
    const hr = spec.hitRadius * actor.scale;
    const cy = actor.position.y + spec.hitYOffset * actor.scale * (0.55 + Math.random() * 0.5);
    this._vBlob.set(
      actor.position.x + (Math.random() - 0.5) * hr,
      cy,
      actor.position.z + (Math.random() - 0.5) * hr,
    );
    fx.emberTrail(this._vBlob, 1.0, 0.46, 0.18, 1.0);
    // HIGH/ULTRA: a second, hotter ember rising off the maw → a smoldering apex.
    if (this._rich && (f & 7) === 0) {
      this._vBlob.set(
        actor.position.x + (Math.random() - 0.5) * hr * 0.6,
        actor.position.y + spec.hitYOffset * actor.scale * (0.9 + Math.random() * 0.4),
        actor.position.z + (Math.random() - 0.5) * hr * 0.6,
      );
      fx.emberTrail(this._vBlob, 1.0, 0.62, 0.28, 1.3);
    }
  }

  _releaseElite(actor) {
    if (actor._eliteSlot >= 0 && this._fx && typeof this._fx.releaseElite === 'function') this._fx.releaseElite(actor._eliteSlot);
    actor._eliteSlot = -1;
  }

  // Charging elite/boss motion trail (pooled additive streak; near-LOD only,
  // frame rate-limited, fires only while moving fast). Scratch vectors are free
  // here (limb loop / blob compose rewrite them afterwards).
  _eliteTrail(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + actor.instanceIndex) % 3) !== 0) return;
    const vx = actor.velocity.x, vz = actor.velocity.z;
    const sp2 = vx * vx + vz * vz;
    if (sp2 < 16) return;                                  // only while charging (>4 u/s)
    const inv = 1 / Math.sqrt(sp2);
    const cy = actor.position.y + actor.spec.hitYOffset * actor.scale * 0.7;
    const len = 1.5 * actor.scale;
    this._vDir.set(actor.position.x - vx * inv * len, cy, actor.position.z - vz * inv * len);
    this._vBlob.set(actor.position.x, cy, actor.position.z);
    const w = 0.22 * Math.min(2.2, actor.scale);
    if (actor.boss) fx.motionTrail(this._vDir, this._vBlob, 1.0, 0.5, 0.2, w, 0.2);
    else fx.motionTrail(this._vDir, this._vBlob, 1.0, 0.35, 0.22, w, 0.18);
  }

  // Pterosaur dive/cruise VAPOUR CONTRAIL: a faint pale streak off a banking,
  // fast-moving flyer so the sky reads as alive. Pooled additive streak (tracer
  // pool → no new draw call); HIGH/ULTRA + near only, frame rate-limited, fires
  // only above a real airspeed. Scratch vectors are free here (limb/blob compose
  // rewrite them right after).
  _flyerTrail(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + actor.instanceIndex) & 1) !== 0) return;   // ~1/2 frames
    const vx = actor.velocity.x, vz = actor.velocity.z;
    const sp2 = vx * vx + vz * vz;
    if (sp2 < 36) return;                                          // only when really moving (>6 u/s)
    const inv = 1 / Math.sqrt(sp2);
    const len = 1.25 * actor.scale;
    const cy = actor.position.y;
    this._vDir.set(actor.position.x - vx * inv * len, cy, actor.position.z - vz * inv * len);
    this._vBlob.set(actor.position.x, cy, actor.position.z);
    // Pale, low-saturation vapour; slightly warmer when diving on the player.
    const w = 0.12 * Math.max(0.7, actor.scale);
    if (actor.state === 'attack' || actor.state === 'chase') fx.motionTrail(this._vDir, this._vBlob, 0.82, 0.8, 0.82, w, 0.18);
    else fx.motionTrail(this._vDir, this._vBlob, 0.72, 0.78, 0.86, w, 0.16);
  }

  // Wounded battle-damage: a badly-hurt dinosaur seeps blood (organic counterpart
  // to the robots' damage-smoke). Pooled alpha droplet → no new draw call; near +
  // HIGH/ULTRA, rate-limited + budget-gated. Keyed off the lazily-captured peak HP
  // so it only kicks in once a beast drops below ~⅓ HP. Scratch (_vBlob) is free
  // here (the limb/blob compose right after rewrites it).
  _woundBleed(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.bleed !== 'function') return;
    const hpMax = actor._hpMax || actor.spec.hp;
    if (actor.hp > hpMax * 0.34) return;                  // only the badly-wounded bleed
    const f = this._frame + actor.instanceIndex;
    if ((f % 7) !== 0) return;
    const spec = actor.spec;
    const hr = spec.hitRadius * actor.scale;
    this._vBlob.set(
      actor.position.x + (Math.random() - 0.5) * hr,
      actor.position.y + spec.hitYOffset * actor.scale * (0.45 + Math.random() * 0.5),
      actor.position.z + (Math.random() - 0.5) * hr,
    );
    fx.bleed(this._vBlob, 0.34, 0.03, 0.03, 0.6 + 0.5 * Math.min(2, actor.scale));
  }

  // Plummeting flyer death wake: a dark blood/dust streak trailing the falling
  // body so a downed pterosaur reads dramatically (rich + near; reuses pooled
  // bleed + smoke; rate-limited). Scratch (_vBlob) is free here — the dying
  // compose right after rewrites it.
  _flyerDeathTrail(actor) {
    const fx = this._fx;
    if (!fx) return;
    const f = this._frame + actor.instanceIndex;
    if ((f & 1) !== 0) return;                            // ~1/2 frames
    this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
    if (typeof fx.bleed === 'function') fx.bleed(this._vBlob, 0.30, 0.03, 0.03, 1.0);
    if (typeof fx.smokeWisp === 'function' && (f & 3) === 0) fx.smokeWisp(this._vBlob, 0.2, 0.16, 0.14, 0.7, 0.4);
  }

  // Spawn entrance: a roar dust-puff as a (re)spawned unit emerges. Distance-gated
  // so off-screen perimeter spawns don't waste the particle budget.
  _spawnEntrance(actor, isBoss) {
    const fx = this._fx;
    if (!fx || typeof fx.emergeDust !== 'function') return;
    const dx = actor.position.x - this._lastPlayerPos.x;
    const dz = actor.position.z - this._lastPlayerPos.z;
    if (dx * dx + dz * dz > 260 * 260) return;
    const spec = actor.spec;
    const s = isBoss ? 3.0 : (spec.heavy ? 2.0 : (spec.hitRadius > 1.5 ? 1.5 : 1.1));
    this._vDir.set(actor.position.x, actor.position.y, actor.position.z);
    fx.emergeDust(this._vDir, s);
  }

  _buildBlobShadows() {
    const n = this.actors.length;
    if (n <= 0) { this._blobMesh = null; return; }
    this._blobTex = makeBlobTexture();
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);            // lie flat in the XZ plane, facing +Y
    const mat = new THREE.MeshBasicMaterial({
      map: this._blobTex, color: 0x000000,
      transparent: true, depthWrite: false, opacity: 1,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'dino_blobs';
    for (let i = 0; i < n; i++) {
      this.actors[i]._blobIndex = i;
      mesh.setMatrixAt(i, this._zeroMat);
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this._blobMesh = mesh;
  }

  // ---------------------------------------------------------------------------
  // Construction helpers
  // ---------------------------------------------------------------------------

  _computeSpeciesCounts(total) {
    const counts = {};
    let assigned = 0;
    for (const id of SPECIES_ORDER) {
      const c = Math.floor(total * SPECIES_DEFS[id].ratio);
      counts[id] = c;
      assigned += c;
    }
    // Distribute the rounding remainder round-robin so the total matches `count`.
    let rem = total - assigned;
    let i = 0;
    while (rem > 0) {
      counts[SPECIES_ORDER[i % SPECIES_ORDER.length]] += 1;
      rem -= 1;
      i += 1;
    }
    return counts;
  }

  _buildSpeciesAssets() {
    for (const id of SPECIES_ORDER) {
      const def   = SPECIES_DEFS[id];
      const count = this._countsBySpecies[id];
      if (count <= 0) continue;

      const color  = new THREE.Color(def.color);
      const accent = new THREE.Color(def.accent);

      // Rigid (merged) body — one InstancedMesh of `count` instances.
      const staticGeo  = def.buildStatic(color, accent, this._rand);
      const staticMesh = new THREE.InstancedMesh(staticGeo, this._matSolid, count);
      staticMesh.frustumCulled  = false;
      staticMesh.castShadow     = false;
      staticMesh.receiveShadow  = false;
      staticMesh.name           = `dino_${id}_body`;
      // Per-instance damage flash (aFlash) + tint (instanceColor) on the body.
      const flashAttr = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
      flashAttr.setUsage(THREE.DynamicDrawUsage);
      staticGeo.setAttribute('aFlash', flashAttr);
      staticMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3).fill(1), 3);
      staticMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
      this.scene.add(staticMesh);

      // HIGH/ULTRA finest-detail addon: a body-aligned merged greeble mesh (teeth,
      // scutes, quills, finger bones). Built once but only DRAWN at HIGH/ULTRA via
      // `.visible` (toggled live in update()), so MEDIUM/LOW stay lean and a
      // runtime tier up-shift still reveals it. Carries its own flash attribute so
      // it pulses red with the body when hit.
      let detailMesh = null, detailFlash = null, detailGeo = null;
      if (typeof def.detailBuild === 'function') {
        detailGeo  = def.detailBuild(color, accent, this._rand);
        detailMesh = new THREE.InstancedMesh(detailGeo, this._matDetail, count);
        detailMesh.frustumCulled = false;
        detailMesh.castShadow = false;
        detailMesh.receiveShadow = false;
        detailMesh.name = `dino_${id}_detail`;
        detailMesh.visible = this._detailHi;
        detailFlash = new THREE.InstancedBufferAttribute(new Float32Array(count), 1);
        detailFlash.setUsage(THREE.DynamicDrawUsage);
        detailGeo.setAttribute('aFlash', detailFlash);
        detailMesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * 3).fill(1), 3);
        detailMesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        this.scene.add(detailMesh);
      }

      // Articulated 2-bone legs (thigh + shin/foot InstancedMeshes), driven by IK
      // in the compose path. Each bone mesh holds count * nslots instances.
      let legs = null;
      if (def.legs) {
        const p  = def.legs;
        const ns = p.slots.length;
        const thighGeo = buildThighGeom(p.radius, p.a, color, this._rand);
        const shinGeo  = buildShinGeom(p.radius, p.b, color, this._rand, p.footScale, new THREE.Color(0x231b12));
        const thighMesh = new THREE.InstancedMesh(thighGeo, this._matSolid, count * ns);
        const shinMesh  = new THREE.InstancedMesh(shinGeo,  this._matSolid, count * ns);
        for (const m of [thighMesh, shinMesh]) {
          m.frustumCulled = false; m.castShadow = false; m.receiveShadow = false;
          m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * ns * 3).fill(1), 3);
          m.instanceColor.setUsage(THREE.DynamicDrawUsage);
          this.scene.add(m);
        }
        thighMesh.name = `dino_${id}_thigh`;
        shinMesh.name  = `dino_${id}_shin`;
        // Resolve per-slot knee direction (front vs hind limbs may differ).
        const slots = p.slots.map(sl => ({
          x: sl.offset[0], y: sl.offset[1], z: sl.offset[2],
          phase: sl.phase || 0,
          kneeDir: (sl.kneeDir != null ? sl.kneeDir : p.kneeDir) || 1,
        }));
        legs = { thighMesh, shinMesh, slots, ns, p };
      }

      // Generic single-rotation limb groups (tails, wings). Parallel arrays keep
      // the per-mesh state self-contained so compose never indexes back into the
      // def (no mixed-index null crash if the group list ever changes shape).
      const limbMeshes   = [];
      const limbSlots    = [];
      const limbKinds    = [];
      const limbSway     = [];
      const limbSlotDefs = [];
      const axisVecs     = [];
      for (const group of (def.limbGroups || [])) {
        let geo, mat;
        if (group.kind === 'wing') {
          geo = buildWingGeom(group.span, group.chord, group.mirrorX, color, this._rand);
          mat = this._matWing;
        } else if (group.kind === 'tail') {
          geo = buildTailGeom({ ...group.tail, color, accent, rand: this._rand });
          mat = this._matSolid;
        } else {
          continue;
        }
        const slots = group.slots.length;
        const mesh  = new THREE.InstancedMesh(geo, mat, count * slots);
        mesh.frustumCulled  = false;
        mesh.castShadow     = false;
        mesh.receiveShadow  = false;
        mesh.name           = `dino_${id}_${group.kind}${group.mirrorX ? '_L' : ''}`;
        mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(count * slots * 3).fill(1), 3);
        mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
        this.scene.add(mesh);

        limbMeshes.push(mesh);
        limbSlots.push(slots);
        limbKinds.push(group.kind);
        limbSway.push(group.swayAmp != null ? group.swayAmp : (group.amp != null ? group.amp : 0));
        limbSlotDefs.push(group.slots);
        axisVecs.push(group.axis === 'x' ? _X_AXIS : group.axis === 'z' ? _Z_AXIS : _Y_AXIS);
      }

      this._species[id] = {
        def, count, staticMesh, flashAttr,
        limbMeshes, limbSlots, limbKinds, limbSway, limbSlotDefs, axisVecs,
        legs, detailMesh, detailFlash,
        corpses: new CorpsePool(this.scene, staticGeo, this._corpseMat, CORPSE_CAP),
      };
    }
  }

  _spawnInitialActors() {
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (!s) continue;
      for (let i = 0; i < s.count; i++) {
        const actor = this._createActor(s.def, id, i);
        this._placeInWorld(actor, /*atPerimeter=*/ false);
        this.actors.push(actor);
      }
    }
  }

  _createActor(def, speciesId, instanceIndex) {
    const elite = (speciesId === TITAN_SPECIES && instanceIndex < TITAN_COUNT);
    const role = this._assignRole(speciesId, instanceIndex, elite);
    // Per-instance proportions (stocky↔lanky) so the herd never looks cloned.
    // Applied as a non-uniform body scale about the feet, so contact stays solid.
    const propH = 0.9 + this._rand() * 0.22;                                // 0.90 .. 1.12 height
    let propW = 1.0 - (propH - 1.0) * 0.55 + (this._rand() - 0.5) * 0.08;   // taller → leaner
    if (propW < 0.86) propW = 0.86; else if (propW > 1.12) propW = 1.12;
    return {
      species: speciesId,
      spec: def,
      position: new THREE.Vector3(),
      velocity: new THREE.Vector3(),
      yaw: this._rand() * Math.PI * 2,
      hp: def.hp * (elite ? TITAN_HP_MUL : 1),
      elite,
      eliteHpMul: elite ? TITAN_HP_MUL : 1,
      eliteDmgMul: elite ? TITAN_DMG_MUL : 1,
      state: 'wander',
      phase: this._rand() * Math.PI * 2,
      attackCooldown: this._rand() * 1.5,
      attackTimer: 0,
      dyingTimer: 0,
      instanceIndex,
      wanderTarget: new THREE.Vector3(),
      wanderTimer: this._rand() * 4,
      scale: elite ? (1.85 + this._rand() * 0.35)   // towering apex
                   : (0.82 + this._rand() * 0.36),  // 0.82 .. 1.18 — wider size variety
      _deadComposed: false,
      bank: 0,                              // flyer roll-into-turn
      turnLean: 0,                          // ground-dino smoothed lean-into-turn (roll)
      _yawLag: 0,                           // lagged heading (drives tail/neck follow-through)
      _follow: 0,                           // body-leads-lag angle = the secondary follow-through amount
      swayPhase: this._rand() * Math.PI * 2, // per-actor secondary-motion offset
      fxTimer: 0,                           // rate-limit for dust trails
      prevPhase: 0,                         // gait-phase footplant detection
      flashTimer: 0,                        // damage emissive flash countdown
      flashMag: 1,                          // flash brightness (scales with hit damage)
      flinch: 0,                            // stagger amount (decays)
      flinchX: 0, flinchZ: 0,               // stagger direction (unit, horizontal)
      tintR: 1, tintG: 1, tintB: 1,         // per-instance tint / battle-damage
      propW, propH,                         // per-instance body proportions
      _eliteSlot: -1,                       // pooled elite-aura marker slot (or -1)
      _acc: 0,                              // accumulated dt for far-LOD throttle
      // --- combat-depth role state (see _assignRole / _updateAI) ---
      role,                                 // D_ROLE_* (screecher / flanker)
      abilityCd: this._rand() * 2,          // ranged screech cooldown
      windup: 0,                            // >0 while telegraphing a screech
      flankSign: this._rand() < 0.5 ? -1 : 1, // pack-flank spiral direction
      flyPhase: 0,                          // flyer swoop sub-state: 0=approach, 1=dive, 2=climb/peel
      flyPhaseT: 0,                         // countdown within the current dive/climb phase
      // --- mini-boss (Apex Ravager) multi-phase state ---
      miniBoss: false,
      mbPhase: 0, mbState: 0, mbTimer: 0, mbKind: 0, mbShots: 0, mbVolleyCd: 0,
      // --- hybrid boss VISUAL: the attached glTF model slot (or null = procedural) ---
      bossModel: null,
    };
  }

  _placeInWorld(actor, atPerimeter) {
    const spec = actor.spec;
    let x = 0, z = 0;

    if (atPerimeter) {
      const ang = this._rand() * Math.PI * 2;
      const r   = this.worldHalfSize * 0.85;
      x = Math.cos(ang) * r;
      z = Math.sin(ang) * r;
      actor.yaw = ang + Math.PI; // face toward map center
    } else {
      let placed = false;
      for (let tries = 0; tries < 40; tries++) {
        x = (this._rand() * 2 - 1) * (this.worldHalfSize - 6);
        z = (this._rand() * 2 - 1) * (this.worldHalfSize - 6);
        // Keep clear of the central player spawn. 64u radius keeps the horde OUTSIDE
        // its aggro range at spawn (was 30u, which let dinos spawn point-blank).
        if (x * x + z * z < 64 * 64) continue;
        // For ground species, avoid spawning inside tall obstacles.
        if (!spec.flying && this.obstacleSampler) {
          const g = this.terrainSampler(x, z);
          const o = this.obstacleSampler(x, z);
          if (o != null && o > g + 4) continue;
        }
        placed = true;
        break;
      }
      if (!placed) {
        const ang = this._rand() * Math.PI * 2;
        const r   = this.worldHalfSize * 0.7;
        x = Math.cos(ang) * r;
        z = Math.sin(ang) * r;
      }
      actor.yaw = this._rand() * Math.PI * 2;
    }

    actor.position.x = x;
    actor.position.z = z;
    if (spec.flying) {
      actor.position.y = spec.flyCruiseAlt + (this._rand() - 0.5) * 4;
      actor.wanderTarget.set(x + (this._rand() - 0.5) * 80, 0, z + (this._rand() - 0.5) * 80);
    } else {
      actor.position.y = this.terrainSampler(x, z);
      actor.wanderTarget.set(x + (this._rand() - 0.5) * 30, 0, z + (this._rand() - 0.5) * 30);
    }
    actor.velocity.set(0, 0, 0);
    actor.hp             = spec.hp * (actor.elite ? actor.eliteHpMul : 1) * (this._waveHpMul || 1);
    actor.state          = 'wander';
    actor.phase          = this._rand() * Math.PI * 2;
    actor.attackCooldown = this._rand() * 1.5;
    actor.attackTimer    = 0;
    actor.dyingTimer     = 0;
    actor.wanderTimer    = this._rand() * 4;
    actor._deadComposed  = false;
    actor.windup         = 0;
    actor.abilityCd      = this._rand() * 1.5;   // reset role timer so revived units behave correctly
    actor.flyPhase       = 0;                    // restart the swoop cycle at approach
    actor.flyPhaseT      = 0;
    actor.turnLean       = 0;                    // clear residual lean/follow-through so it doesn't pop on respawn
    actor._yawLag        = actor.yaw;            // seed the follow-through lag at the new heading (no first-frame whip)
    actor._follow        = 0;
  }

  _buildTargetList() {
    const self = this;
    this._targets = this.actors.map(a => {
      // The hit sphere must sit at the BODY CENTER (feet + hitYOffset), NOT at
      // actor.position (the feet). The weapon resolves hits against this getter's
      // position, so a foot-level sphere makes shots aimed at the visible torso
      // fly over it. This matches damageNearest + the alien/robot factions, which
      // all lift their target centers. Own Vector3 per target → zero per-frame alloc.
      const center = new THREE.Vector3();
      return {
        _actor: a,
        get position() {
          center.set(a.position.x, a.position.y + a.spec.hitYOffset * a.scale, a.position.z);
          return center;
        },
        get radius()   { return a.spec.hitRadius * a.scale; },
        get alive()    { return a.state !== 'dead' && a.state !== 'dying'; },
        onHit(damage, hitPoint) { self._damageActor(a, damage, hitPoint); },
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  update(dt, playerPos, onPlayerDamage) {
    if (!playerPos) return;
    if (dt > 0.1) dt = 0.1;     // clamp big frame steps (tab focus, etc.)
    this._lastPlayerPos.copy(playerPos);
    this._time += dt;

    // Live LOD thresholds from the shared quality contract (cheap to re-read).
    const params = qualityManager.params;
    const ent = params.entity || {};
    const tier = params.tier || 'medium';
    // A54 relief: pull LOD in modestly on MEDIUM/LOW (HIGH/ULTRA unchanged).
    const lodMul  = tier === 'low' ? 0.8 : tier === 'medium' ? 0.86 : 1;
    const fullMul = tier === 'low' ? 0.85 : tier === 'medium' ? 0.92 : 1;
    const cullD = (ent.cullDist || 240) * lodMul;
    const midD  = (ent.midDetailDist || 120) * lodMul;
    const fullD = (ent.fullDetailDist || 55) * fullMul;
    const cull2 = cullD * cullD;
    this._bossCull2 = cull2;     // share the live cull radius with the boss-model sync
    // Full-rate boss-animation band (≤ cull): nearest bosses animate every frame,
    // the mid-band throttles, beyond cull freezes. Scaled by the same tier LOD mul.
    const bossFullD = Math.min(cullD, BOSS_ANIM_FULL_DIST * lodMul);
    this._bossAnimFull2 = bossFullD * bossFullD;
    const mid2  = midD * midD;
    const full2 = fullD * fullD;
    const aiCull2 = Math.min(cull2, 200 * 200);
    const blobOn = !!params.blobShadows;
    if (this._blobMesh) this._blobMesh.visible = blobOn;
    // Blob shadows are alpha overdraw — only draw them up close on MEDIUM/LOW.
    const blobD = (tier === 'high' || tier === 'ultra') ? cullD : midD;
    const blob2 = blobD * blobD;

    // Adaptive: far entities (beyond mid) update at 1/throttleN with staggered
    // phase; secondary motion only within fullDetailDist; corpse caps by tier.
    this._frame++;
    this._rich = (tier === 'high' || tier === 'ultra');   // gate denser FX (extra smolder embers) to HIGH/ULTRA
    const throttleN = tier === 'low' ? 6 : tier === 'medium' ? 4 : tier === 'high' ? 2 : 1;
    const cf = tier === 'low' ? 0.5 : tier === 'medium' ? 0.8 : 1.0;
    if (cf !== this._corpseFactor) {
      this._corpseFactor = cf;
      for (const id of SPECIES_ORDER) {
        const s = this._species[id];
        if (s && s.corpses) s.corpses.setActiveCap(Math.max(1, Math.round(s.corpses.capacity * cf)));
      }
    }
    const frame = this._frame;

    // Per-frame upload gating: clear dirty flags; only meshes that actually get
    // written this frame are flushed to the GPU (fully-culled species cost zero).
    // Also toggle the finest-detail addon's visibility to the live tier so it only
    // DRAWS on HIGH/ULTRA (MEDIUM/LOW stay lean); its matrices stay current always.
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (!s) continue;
      s._dirty = false;
      if (s.detailMesh) s.detailMesh.visible = this._rich;
    }
    this._blobDirty = false;

    const actors = this.actors;
    for (let i = 0, n = actors.length; i < n; i++) {
      const actor = actors[i];

      if (actor.state === 'dead') {
        // Once hidden, no further work needed.
        if (!actor._deadComposed) {
          this._composeActor(actor, false);
          this._zeroBlob(actor);
          actor._deadComposed = true;
        }
        continue;
      }

      // Decay combat reactions (cheap; also runs for soon-to-be-culled actors).
      if (actor.flashTimer > 0) actor.flashTimer -= dt;
      if (actor.flinch > 0) { actor.flinch -= dt / FLINCH_TIME; if (actor.flinch < 0) actor.flinch = 0; }

      if (actor.state === 'dying') {
        actor.dyingTimer -= dt;
        if (actor.spec.flying) {
          // Plummet toward the ground.
          const groundY = this.terrainSampler(actor.position.x, actor.position.z);
          actor.position.y += (groundY - actor.position.y) * Math.min(1, dt * 4);
        }
        if (actor.dyingTimer <= 0) {
          actor.state = 'dead';
          actor.dyingTimer = 0;
          actor._deadComposed = false;
          this._spawnCorpse(actor);       // leave a collapsed corpse behind (still boss-scaled)
          // Now revert any Colossus husk to baseline so a later normal revive can't
          // resurrect it as an untracked stealth boss (mini-bosses already cleaned).
          if (actor.boss) this._dePromoteBossHusk(actor);
        }
        // Plummeting flyer death wake (HIGH/ULTRA, near): a dark blood/dust streak
        // trailing the falling body so a downed flyer reads dramatically.
        if (this._rich && actor.spec.flying) {
          const ddx = actor.position.x - playerPos.x, ddz = actor.position.z - playerPos.z;
          if (ddx * ddx + ddz * ddz < mid2) this._flyerDeathTrail(actor);
        }
        this._composeActor(actor, true);
        if (blobOn) this._composeBlob(actor);
        actor._lod = 0;
        continue;
      }

      const dx = playerPos.x - actor.position.x;
      const dz = playerPos.z - actor.position.z;
      const d2 = dx * dx + dz * dz;

      // Beyond cullDist: hide (zero-scale) once, then skip all work.
      if (d2 > cull2) {
        if (actor._lod !== 2) {
          this._composeActor(actor, false, true);
          this._zeroBlob(actor);
          actor._lod = 2;
        }
        continue;
      }

      // Far-entity throttle: beyond mid, update only on this actor's staggered
      // frame, integrating the accumulated dt so movement stays correct.
      let useDt;
      if (d2 > mid2) {
        actor._acc += dt;
        // Skip non-turn frames — but always update the frame an actor un-hides
        // (lod 2 = was culled) so it never pops in late.
        if (throttleN > 1 && actor._lod !== 2
            && ((frame + actor.instanceIndex) % throttleN) !== 0) continue;
        useDt = actor._acc; actor._acc = 0;
      } else {
        useDt = dt + actor._acc; actor._acc = 0;
      }

      if (d2 <= aiCull2) {
        this._updateAI(actor, useDt, playerPos, onPlayerDamage, d2, dx, dz);
      }
      const detail = d2 <= mid2;       // animate limbs only within mid band
      const near   = d2 <= full2;      // secondary motion only when close
      this._composeActor(actor, detail, false, near);
      if (blobOn) { if (d2 <= blob2) this._composeBlob(actor); else this._zeroBlob(actor); }
      actor._lod = detail ? 0 : 1;
    }

    this._markAllDirty();
    if (blobOn && this._blobMesh && this._blobDirty) this._blobMesh.instanceMatrix.needsUpdate = true;

    // Drive the rigged boss/mini-boss glTF models ONCE per frame: sync each live
    // model to its actor's transform, pick its animation by state, advance its
    // mixer, and run the spawn/cull/death lifecycle. No-op until the model loads.
    this._updateBossModels(dt);

    // Advance INCOMING enemy fire ONCE per frame with this faction's
    // onPlayerDamage (proximity → damage) + the shared FX for impacts.
    if (this._projectiles) this._projectiles.update(dt, playerPos.x, playerPos.y, playerPos.z, onPlayerDamage, this._fx);

    // Advance persistent corpses (static; only fading ones touch the GPU).
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (s && s.corpses) s.corpses.update(dt);
    }
  }

  // Drop a collapsed, darkened corpse where the actor finished dissolving.
  _spawnCorpse(actor) {
    const s = this._species[actor.species];
    if (!s || !s.corpses) return;
    const x = actor.position.x, z = actor.position.z;
    const gy = actor.spec.flying ? this.terrainSampler(x, z) : actor.position.y;
    const tilt = (actor.spec.flying ? 1.4 : 1.15) + (this._rand() - 0.5) * 0.3;  // match the topple end pose
    // Carry the dying body's own tint into the corpse (darkened) so the live→corpse
    // handoff has NO colour pop and the species/morph/elite/boss identity persists in
    // the husk — matching how the alien/robot wrecks are tinted. (The species hue is
    // already baked into the shared corpse geometry; instanceColor just shades it, as
    // it did on the live body.)
    const k = 0.5;
    s.corpses.add(x, gy, z, actor.yaw, actor.scale, actor.scale * 0.5, tilt,
      actor.tintR * k, actor.tintG * k, actor.tintB * k, CORPSE_LIFE);
  }

  _composeBlob(actor) {
    const idx = actor._blobIndex;
    if (idx == null || !this._blobMesh) return;
    const spec = actor.spec;
    const fly = spec.flying;
    const x = actor.position.x, z = actor.position.z;
    const groundY = fly ? this.terrainSampler(x, z) : actor.position.y;
    let foot = spec.hitRadius * actor.scale * (spec.blobMul || (fly ? 1.0 : 1.7));
    if (fly) {                              // higher flyers cast a smaller, fainter contact
      const alt = actor.position.y - groundY;
      if (alt > 0) foot /= (1 + alt * 0.06);
    }
    this._vPos.set(x, groundY + 0.05, z);
    this._vBlob.set(foot, 1, foot);
    this._mLimb.compose(this._vPos, _IDENT_QUAT, this._vBlob);
    this._blobMesh.setMatrixAt(idx, this._mLimb);
    this._blobDirty = true;
  }

  _zeroBlob(actor) {
    const idx = actor._blobIndex;
    if (idx == null || !this._blobMesh) return;
    this._blobMesh.setMatrixAt(idx, this._zeroMat);
    this._blobDirty = true;
  }

  damageNearest(origin, direction, damage, maxDist = 220) {
    let bestT = maxDist;
    let bestActor = null;
    const actors = this.actors;
    for (let i = 0, n = actors.length; i < n; i++) {
      const actor = actors[i];
      if (actor.state === 'dead' || actor.state === 'dying') continue;
      const spec = actor.spec;
      const cx = actor.position.x;
      const cy = actor.position.y + spec.hitYOffset * actor.scale;
      const cz = actor.position.z;
      const ox = origin.x - cx;
      const oy = origin.y - cy;
      const oz = origin.z - cz;
      const b  = ox * direction.x + oy * direction.y + oz * direction.z;
      const r  = spec.hitRadius * actor.scale;
      const c  = ox * ox + oy * oy + oz * oz - r * r;
      const disc = b * b - c;
      if (disc < 0) continue;
      const sq = Math.sqrt(disc);
      let t = -b - sq;
      if (t < 0) t = -b + sq;
      if (t < 0 || t > bestT) continue;
      bestT = t;
      bestActor = actor;
    }

    if (!bestActor) return { hit: false };

    const hitPoint = new THREE.Vector3(
      origin.x + direction.x * bestT,
      origin.y + direction.y * bestT,
      origin.z + direction.z * bestT,
    );

    bestActor.hp -= damage;
    this._safePlay('playHit');
    const power = Math.max(0.7, Math.min(2.2, (damage || 0) / 35));   // 1.0 = baseline shot
    this._emitHitFx(bestActor, hitPoint, power);
    this._triggerHit(bestActor, power);

    let killed = false;
    if (bestActor.hp <= 0) {
      this._killActor(bestActor);
      killed = true;
    }
    return { hit: true, dino: bestActor, killed, hitPoint };
  }

  getTargets() {
    return this._targets;
  }

  spawnWave(extra = 80) {
    this._waveCount++;
    this._waveHpMul = 1 + Math.min(WAVE_HP_CAP, this._waveCount * WAVE_HP_PER);
    this._waveAggroMul = 1 + Math.min(WAVE_AGGRO_CAP, this._waveCount * WAVE_AGGRO_PER);
    this._maybeSpawnBoss();        // top up the live Colossus bosses (up to BOSS_CONCURRENT)
    this._maybeSpawnMiniBoss();    // top up the live Apex Ravager mini-bosses (up to MINIBOSS_CONCURRENT)

    let respawned = 0;
    const actors = this.actors;
    for (let i = 0, n = actors.length; i < n && respawned < extra; i++) {
      const actor = actors[i];
      if (actor.state !== 'dead') continue;
      this._placeInWorld(actor, /*atPerimeter=*/ true);
      actor._lod = 0;
      this._composeActor(actor, true, false);
      this._spawnEntrance(actor, false);
      respawned++;
    }
    if (respawned > 0 || this._bosses.length || this._miniBosses.length) this._markAllDirty();
    return respawned;
  }

  // Top up the live Colossus boss population toward BOSS_CONCURRENT. Each open
  // slot is filled by reviving a dead unit (prefer a T-Rex, then any heavy, then
  // any) → no extra spawn count. At most BOSS_PER_WAVE are promoted per wave so a
  // single wave never spikes the frame with 5 model attaches + entrances at once.
  _maybeSpawnBoss() {
    if (this._waveCount % BOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._bosses.length < this._bossConcurrent && promoted < this._bossPerWave) {
      // Prefer a dead T-Rex; fall back to any dead heavy, then any dead unit.
      let any = null, heavy = null, trex = null;
      for (const a of this.actors) {
        if (a.state !== 'dead' || a.boss || a.miniBoss) continue;
        if (!any) any = a;
        if (a.spec.heavy && !heavy) heavy = a;
        if (a.species === TITAN_SPECIES) { trex = a; break; }
      }
      const cand = trex || heavy || any;
      if (!cand) break;                       // no dead unit available to carve a boss from
      this._placeInWorld(cand, /*atPerimeter=*/ true);
      cand._lod = 0;
      this._promoteBoss(cand);
      this._composeActor(cand, true, false);
      this._spawnEntrance(cand, true);
      promoted++;
    }
  }

  _promoteBoss(actor) {
    actor.boss = true;
    actor.elite = true;                       // also flow through elite death/FX paths
    actor.eliteHpMul = BOSS_HP_MUL;
    actor.eliteDmgMul = BOSS_DMG_MUL;
    actor.scale = BOSS_SCALE;                  // dino hit-sphere is a live getter → auto-resizes
    actor.hp = actor.spec.hp * BOSS_HP_MUL;    // fixed boss HP (not wave-scaled → never spongy)
    if (this._bosses.indexOf(actor) < 0) this._bosses.push(actor);   // track this live boss
    this._setBossColor(actor);
    this._attachBossModel(actor);              // swap in the rigged glTF (no-op until loaded → procedural fallback)
    this._safePlay('playRoar');                // telegraphed arrival (polyphony-capped)
  }

  _setBossColor(actor) {
    const s = this._species[actor.species];
    if (!s) return;
    const c = new THREE.Color(0.66, 0.5, 0.34);   // dark molten bronze; glow adds the heat
    actor.tintR = 0.66; actor.tintG = 0.5; actor.tintB = 0.34;   // keep the corpse tint in sync with the boss paint
    this._setInstanceColor(s, actor.instanceIndex, c);
    this._flushInstanceColors(s);
  }

  // Top up the live "Apex Ravager" mini-boss population toward MINIBOSS_CONCURRENT.
  // Each open slot is filled by reviving a dead GROUND unit (prefer a Raptor) → no
  // extra spawn count. With the ~5× population the boss + mini-boss ranks now
  // intentionally coexist, so the old "skip boss waves" anti-collision guard is
  // dropped. At most MINIBOSS_PER_WAVE are promoted per wave (gentle ramp).
  _maybeSpawnMiniBoss() {
    if (this._waveCount % MINIBOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._miniBosses.length < this._miniBossConcurrent && promoted < this._miniBossPerWave) {
      let any = null, raptor = null;
      for (const a of this.actors) {
        if (a.state !== 'dead' || a.boss || a.miniBoss || a.spec.flying) continue;   // ground apex
        if (!any) any = a;
        if (a.species === 'raptor') { raptor = a; break; }
      }
      const cand = raptor || any;
      if (!cand) break;                        // no dead ground unit available
      this._placeInWorld(cand, /*atPerimeter=*/ true);
      cand._lod = 0;
      this._promoteMiniBoss(cand);
      this._composeActor(cand, true, false);
      this._spawnEntrance(cand, true);
      promoted++;
    }
  }

  _promoteMiniBoss(actor) {
    actor.miniBoss = true;
    actor.elite = true;                          // flow through elite death / aura / FX paths
    actor.role = D_ROLE_NONE;
    actor.eliteHpMul = MINIBOSS_HP_MUL;
    actor.eliteDmgMul = MINIBOSS_DMG_MUL;
    actor.scale = MINIBOSS_SCALE;                // dino hit-sphere is a live getter → auto-resizes
    actor.hp = actor.spec.hp * MINIBOSS_HP_MUL;  // fixed (not wave-scaled → never spongy)
    actor._hpMax = actor.hp;
    actor.mbPhase = 1; actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0; actor.mbTimer = 1.5; actor.mbVolleyCd = 0;
    if (this._miniBosses.indexOf(actor) < 0) this._miniBosses.push(actor);   // track this live mini-boss
    this._setMiniBossColor(actor);
    this._attachBossModel(actor);                // swap in the rigged glTF (no-op until loaded → procedural fallback)
    this._safePlay('playRoar');
  }

  _setMiniBossColor(actor) {
    const s = this._species[actor.species];
    if (!s) return;
    const c = new THREE.Color(0.4, 0.95, 0.45);   // venomous apex green
    actor.tintR = 0.4; actor.tintG = 0.95; actor.tintB = 0.45;
    this._setInstanceColor(s, actor.instanceIndex, c);
    this._flushInstanceColors(s);
  }

  get aliveCount() {
    let n = 0;
    for (let i = 0, len = this.actors.length; i < len; i++) {
      const s = this.actors[i].state;
      if (s !== 'dead' && s !== 'dying') n++;
    }
    return n;
  }
  get killedCount() { return this._killed; }
  get bossKilledCount()  { return this._bossKilled; }
  get eliteKilledCount() { return this._eliteKilled; }
  get totalCount()  { return this.actors.length; }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  _safePlay(method) {
    if (!this.audio) return;
    const fn = this.audio[method];
    if (typeof fn !== 'function') return;
    try { fn.call(this.audio); } catch (e) { /* swallow audio errors */ }
  }

  _damageActor(actor, damage, hitPoint) {
    if (actor.state === 'dead' || actor.state === 'dying') return;
    actor.hp -= damage;
    this._safePlay('playHit');
    const power = Math.max(0.7, Math.min(2.2, (damage || 0) / 35));   // 1.0 = baseline shot
    this._emitHitFx(actor, hitPoint, power);
    this._triggerHit(actor, power);
    if (actor.hp <= 0) this._killActor(actor);
  }

  // Brief hit reaction: emissive flash (brighter on big hits) + stagger.
  _triggerHit(actor, power) {
    actor.flashTimer = FLASH_TIME;
    actor.flashMag = Math.max(0.9, Math.min(2.0, power || 1));
    actor.flinch = 1;
    let dxh = actor.position.x - this._lastPlayerPos.x;
    let dzh = actor.position.z - this._lastPlayerPos.z;
    const l = Math.hypot(dxh, dzh) || 1;
    actor.flinchX = dxh / l; actor.flinchZ = dzh / l;
  }

  _killActor(actor) {
    if (actor.state === 'dying' || actor.state === 'dead') return;
    actor.state = 'dying';
    actor.dyingTimer = 1.2;
    this._killed += 1;
    // Per-rank tally for progression XP bonuses (boss 6× / elite 2.5×). The Apex
    // Ravager mini-boss is boss-rank everywhere (crown/aura/death FX key off
    // boss||miniBoss), so credit it as a boss; Alpha Titan champions are elites.
    // Flags are intact here — the mini-boss de-promotion happens further below.
    if (actor.boss || actor.miniBoss) this._bossKilled += 1;
    else if (actor.elite) this._eliteKilled += 1;
    this._safePlay('playRoar');
    // Alpha Titan / heavy apex deaths get a concussive boom (capped in audio).
    if (actor.elite || actor.spec.heavy) this._safePlay('playExplosion');
    // Free a boss concurrency slot. The husk KEEPS its boss flags/scale/aura
    // through the death throes (big boss corpse + aura that tracks the fall); it is
    // reverted to baseline at the dying→dead handoff (see _dePromoteBossHusk) so a
    // later NORMAL revive can't resurrect it as an untracked "stealth" boss.
    if (actor.boss) { this._untrackBossRank(this._bosses, actor); this._safePlay('playExplosion'); }
    const wasMiniBoss = !!actor.miniBoss;
    if (wasMiniBoss) this._safePlay('playExplosion');
    this._emitDeathFx(actor);                       // reads boss/elite/miniBoss (still intact)
    if (wasMiniBoss) {                              // free a mini-boss slot + de-promote the husk (no double-spawn)
      this._untrackBossRank(this._miniBosses, actor);
      actor.miniBoss = false; actor.elite = false; actor.role = D_ROLE_NONE;
      actor.eliteHpMul = 1; actor.eliteDmgMul = 1;
      actor.scale = 0.82 + this._rand() * 0.36;
    }
  }

  // Swap-pop removal from a boss-rank tracking array (order-independent → no array
  // shifting, zero allocation). Safe if the actor isn't present.
  _untrackBossRank(arr, actor) {
    const i = arr.indexOf(actor);
    if (i >= 0) { arr[i] = arr[arr.length - 1]; arr.pop(); }
  }

  // Revert a fully-dead Colossus husk to its ORIGINAL spawn baseline so a later
  // NORMAL revive can't resurrect it as an untracked "stealth" boss (which would
  // balloon the boss-rank count past BOSS_CONCURRENT). Runs at the dying→dead
  // handoff — AFTER the (boss-scaled) corpse is spawned, so the corpse stays big.
  // Titan-aware: a unit that was a permanent Alpha-Titan elite keeps its elite
  // stats (mini-boss husks are already de-promoted inline in _killActor).
  _dePromoteBossHusk(actor) {
    const titan = (actor.species === TITAN_SPECIES && actor.instanceIndex < TITAN_COUNT);
    actor.boss = false;
    actor.role = D_ROLE_NONE;
    actor.elite = titan;
    actor.eliteHpMul = titan ? TITAN_HP_MUL : 1;
    actor.eliteDmgMul = titan ? TITAN_DMG_MUL : 1;
    actor.scale = titan ? (1.85 + this._rand() * 0.35) : (0.82 + this._rand() * 0.36);
  }

  // Organic combat feedback (guards on null fx). dir sprays back toward player.
  _emitHitFx(actor, hitPoint, power) {
    if (!this._fx || !hitPoint) return;
    this._vDir.set(
      this._lastPlayerPos.x - hitPoint.x,
      this._lastPlayerPos.y - hitPoint.y,
      this._lastPlayerPos.z - hitPoint.z,
    );
    if (this._vDir.lengthSq() < 1e-6) this._vDir.set(0, 1, 0);
    this._vDir.normalize();
    this._fx.impactSpark(hitPoint, this._vDir, 'organic', power || 1);
  }

  _emitDeathFx(actor) {
    if (!this._fx) return;
    const spec = actor.spec;
    const elite = actor.elite;
    const cx = actor.position.x;
    const cy = actor.position.y + spec.hitYOffset * actor.scale;
    const cz = actor.position.z;
    const large = spec.heavy || spec.hitRadius > 1.5 || elite;
    const gy = spec.flying ? this.terrainSampler(cx, cz) : actor.position.y;

    // Gore burst — gorier for big units, cataclysmic for an Alpha Titan.
    this._vOffset.set(cx, cy, cz);
    this._vDir.set(0, 1, 0);
    this._fx.impactSpark(this._vOffset, this._vDir, 'organic', elite ? 3.0 : (large ? 2.2 : 1.2));
    if (large) {
      // Pooled gib + dust burst (chunky gibs + a low ground ring) for the weighty kill.
      if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vOffset, Math.min(2.6, spec.hitRadius * (elite ? 1.5 : 1.05) * actor.scale), 'organic');
      else if (typeof this._fx.debris === 'function') this._fx.debris(this._vOffset, Math.min(2.2, spec.hitRadius * (elite ? 1.4 : 1)), 'organic');
      if (typeof this._fx.shockwave === 'function') {
        this._vBlob.set(cx, gy, cz);
        this._fx.shockwave(this._vBlob, spec.hitRadius * 1.4 * actor.scale);   // weighty thud
      }
    }
    if (elite) {
      // Multi-stage viscera + a second concussive ground ring (within caps).
      this._vBlob.set(cx + 1.2 * actor.scale, cy, cz);
      this._fx.impactSpark(this._vBlob, this._vDir, 'organic', 2.4);
      this._vBlob.set(cx - 1.2 * actor.scale, cy, cz);
      this._fx.impactSpark(this._vBlob, this._vDir, 'organic', 2.4);
      if (typeof this._fx.debris === 'function') this._fx.debris(this._vOffset, 2.2, 'organic');
      if (typeof this._fx.shockwave === 'function') {
        this._vBlob.set(cx, gy, cz);
        this._fx.shockwave(this._vBlob, spec.hitRadius * 2.2 * actor.scale);
      }
    }
    if (actor.boss || actor.miniBoss) {
      // Colossus / Apex Ravager death: one big secondary blast + a huge ground ring.
      // Kept to a single blast (not a screen-filling cluster of stacked explosions)
      // so the on-death frame stays cheap on mobile — the gore burst above plus the
      // shockwave/debris/decal below keep the kill weighty.
      this._vBlob.set(cx + (this._rand() - 0.5) * 4 * actor.scale, cy + this._rand() * 2.5, cz + (this._rand() - 0.5) * 4 * actor.scale);
      if (typeof this._fx.explosion === 'function') this._fx.explosion(this._vBlob, 4 + this._rand() * 2);
      if (typeof this._fx.shockwave === 'function') { this._vBlob.set(cx, gy, cz); this._fx.shockwave(this._vBlob, spec.hitRadius * 3.4 * actor.scale); }
      if (typeof this._fx.debris === 'function') this._fx.debris(this._vOffset, 2.8, 'organic');
    }
    // Blood splat decal on the ground beneath the kill.
    if (typeof this._fx.decal === 'function') {
      this._vBlob.set(cx, gy, cz);
      this._fx.decal(this._vBlob, Math.max(0.9, spec.hitRadius * (actor.boss ? 3.6 : elite ? 2.6 : (large ? 1.8 : 1.3)) * actor.scale), 'blood');
    }
  }

  _sampleSurface(x, z) {
    const g = this.terrainSampler(x, z);
    if (this.obstacleSampler) {
      const o = this.obstacleSampler(x, z);
      if (o != null && o > g) return o;
    }
    return g;
  }

  _updateAI(actor, dt, playerPos, onPlayerDamage, d2, dx, dz) {
    const spec = actor.spec;
    if (actor.attackCooldown > 0) actor.attackCooldown -= dt;

    const dist  = Math.sqrt(d2);
    const dy    = playerPos.y - actor.position.y;
    const dist3 = Math.sqrt(d2 + dy * dy);

    let desiredSpeed = 0;
    let desiredYaw   = actor.yaw;
    let triggerAttack = false;

    // Pterosaurs are the only flyers and they DIVE-BOMB the player: they line up
    // at a mid approach altitude, swoop down through the player (biting at the low
    // point of the pass), then climb and peel away before re-approaching. See the
    // flyer swoop cycle in the chase branch and the phase-aware altitude block
    // below. The dive now bottoms out within melee reach (flyDiveAlt) and the bite
    // is gated on HORIZONTAL range during a dive, so they actually connect instead
    // of wheeling overhead forever. Ground-dino and mini-boss AI are untouched.

    // Airborne sonic screechers also loose a telegraphed ranged screech (overlay;
    // it does NOT change the flyer's movement and still respects LOS + the ~10×
    // rarer fire rate).
    if (actor.role === D_ROLE_SCREECHER) this._screechOverlay(actor, dt, playerPos, dist, dx, dz);

    // The mini-boss owns its movement/attacks via a dedicated multi-phase
    // controller (reports desired speed/heading through _rs/_ry).
    let handled = false;
    if (actor.miniBoss) handled = this._miniBossControl(actor, dt, playerPos, onPlayerDamage, dist, dist3, dx, dz, spec);

    if (handled) {
      actor.state = 'chase';
      desiredSpeed = this._rs;
      desiredYaw   = this._ry;
    } else if (actor.state === 'attack') {
      actor.attackTimer -= dt;
      // Ground dinos plant and bite; flyers carry their dive momentum straight
      // through the strike (hold heading) so the swoop never stalls into a hover.
      desiredSpeed = spec.flying ? spec.speed : spec.speed * 0.15;
      desiredYaw   = spec.flying ? actor.yaw : Math.atan2(dx, dz);
      if (actor.attackTimer <= 0) {
        actor.state = (dist < spec.aggroRadius) ? 'chase' : 'wander';
      }
    } else if (
      (spec.flying
        ? (actor.flyPhase === 1 && dist < spec.attackRadius && -dy < FLY_BITE_REACH)
        : (dist3 < spec.attackRadius))
      && actor.attackCooldown <= 0) {
      // Flyers connect on the low point of a dive (horizontal range + a vertical
      // reach window); ground dinos use true 3D range exactly as before.
      actor.state          = 'attack';
      actor.attackTimer    = spec.flying ? 0.18 : 0.4;   // flyers snap-bite mid-swoop
      actor.attackCooldown = 1.5;
      triggerAttack        = true;
      desiredSpeed = spec.flying ? spec.speed : 0;
      desiredYaw   = spec.flying ? actor.yaw : Math.atan2(dx, dz);
      // After a swoop bite, peel away/climb before lining up the next pass.
      if (spec.flying) { actor.flyPhase = 2; actor.flyPhaseT = FLY_CLIMB_TIME; }
      // Elite/boss wind-up TELEGRAPH: a readable ground warning ring at the
      // moment the apex commits to a strike (near only; one-shot per attack).
      if ((actor.elite || actor.boss) && this._fx && typeof this._fx.telegraph === 'function' && d2 < 85 * 85) {
        const gy = spec.flying ? this.terrainSampler(actor.position.x, actor.position.z) : actor.position.y;
        this._vDir.set(actor.position.x, gy, actor.position.z);
        const tr = spec.hitRadius * actor.scale * (actor.boss ? 2.5 : 1.7);
        if (actor.boss) this._fx.telegraph(this._vDir, tr, 1.0, 0.4, 0.16);
        else this._fx.telegraph(this._vDir, tr, 1.0, 0.34, 0.2);
        // Gathering-fury CHARGE-UP at the apex's maw (molten gore-orange).
        if (typeof this._fx.chargeUp === 'function') {
          this._vDir.set(actor.position.x, actor.position.y + spec.hitYOffset * actor.scale, actor.position.z);
          if (actor.boss) this._fx.chargeUp(this._vDir, 1.5 * actor.scale, 1.0, 0.5, 0.2);
          else this._fx.chargeUp(this._vDir, 1.0 * actor.scale, 1.0, 0.45, 0.25);
        }
      }
    } else if (dist < spec.aggroRadius) {
      if (actor.state !== 'chase') actor.state = 'chase';
      desiredSpeed = spec.speed;
      desiredYaw   = Math.atan2(dx, dz);
      if (spec.flying) {
        // Pterosaur dive-bomb swoop cycle: approach (line up) → dive (drop &
        // fly through) → climb (peel away) → repeat. Once a dive is committed and
        // close, the heading is LOCKED so they pass straight through the player
        // instead of wheeling overhead in a perpetual orbit.
        if (actor.flyPhase === 1) {                 // DIVE
          actor.flyPhaseT -= dt;
          desiredSpeed = spec.speed * 1.2;          // commit & accelerate down the line
          if (dist <= 5) desiredYaw = actor.yaw;    // close-in: hold the line, fly through
          if (actor.flyPhaseT <= 0) { actor.flyPhase = 2; actor.flyPhaseT = FLY_CLIMB_TIME; }
        } else if (actor.flyPhase === 2) {          // CLIMB / peel away
          actor.flyPhaseT -= dt;
          desiredYaw = actor.yaw;                   // hold heading to open distance before re-approach
          if (actor.flyPhaseT <= 0) actor.flyPhase = 0;
        } else if (dist < FLY_DIVE_RANGE && actor.attackCooldown <= 0) {
          actor.flyPhase = 1; actor.flyPhaseT = FLY_DIVE_TIME;   // in range → commit to a dive
        }
      } else if (actor.role === D_ROLE_FLANKER) {
        // pack flankers spiral in from the side rather than beelining (the bias
        // tightens as they close, so they still converge for the kill).
        desiredYaw += actor.flankSign * Math.min(0.9, dist / 30) * 0.8;
      }
    } else {
      if (actor.state !== 'wander') actor.state = 'wander';
      if (spec.flying) actor.flyPhase = 0;          // disengaged → restart the swoop at approach
      actor.wanderTimer -= dt;
      if (actor.wanderTimer <= 0) {
        const wr = spec.flying ? 90 : 30;
        actor.wanderTarget.x = actor.position.x + (this._rand() - 0.5) * wr;
        actor.wanderTarget.z = actor.position.z + (this._rand() - 0.5) * wr;
        actor.wanderTimer = 3 + this._rand() * 5;
      }
      const wx = actor.wanderTarget.x - actor.position.x;
      const wz = actor.wanderTarget.z - actor.position.z;
      if (Math.abs(wx) + Math.abs(wz) > 0.5) desiredYaw = Math.atan2(wx, wz);
      desiredSpeed = spec.speed * 0.3;
    }

    // Smoothly rotate toward the desired heading.
    let yawDiff = desiredYaw - actor.yaw;
    while (yawDiff >  Math.PI) yawDiff -= Math.PI * 2;
    while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
    const maxTurn = spec.turnRate * dt;
    if (yawDiff >  maxTurn) yawDiff =  maxTurn;
    else if (yawDiff < -maxTurn) yawDiff = -maxTurn;
    actor.yaw += yawDiff;

    // Flyers bank (roll) into turns proportional to turn rate; ground dinos lean
    // into the turn more subtly (a smoothed roll the compose path applies).
    if (spec.flying) {
      let bankTarget = -(yawDiff / Math.max(dt, 1e-3)) * 0.18;
      if (bankTarget > 0.85) bankTarget = 0.85; else if (bankTarget < -0.85) bankTarget = -0.85;
      actor.bank += (bankTarget - actor.bank) * Math.min(1, dt * 4);
    } else {
      let leanTarget = -(yawDiff / Math.max(dt, 1e-3)) * 0.08;
      if (leanTarget > 0.3) leanTarget = 0.3; else if (leanTarget < -0.3) leanTarget = -0.3;
      actor.turnLean += (leanTarget - actor.turnLean) * Math.min(1, dt * 4);
    }

    // Secondary FOLLOW-THROUGH: the spine/tail/neck lag the body's heading and
    // then whip to catch up. _yawLag trails the heading on a slower exponential;
    // _follow (how far the body currently leads the lag) is the trailing angle the
    // compose path feeds the tail/neck. Pure scalar smoothing — zero allocation.
    let _ld = actor.yaw - actor._yawLag;
    while (_ld >  Math.PI) _ld -= Math.PI * 2;
    while (_ld < -Math.PI) _ld += Math.PI * 2;
    actor._yawLag += _ld * Math.min(1, dt * 7);
    actor._follow = _ld;

    // Translate (per-wave aggression ramp scales movement; capped).
    desiredSpeed *= this._waveAggroMul;
    const fx = Math.sin(actor.yaw);
    const fz = Math.cos(actor.yaw);
    let nx = actor.position.x + fx * desiredSpeed * dt;
    let nz = actor.position.z + fz * desiredSpeed * dt;

    const lim = this.worldHalfSize - 5;
    let clamped = false;
    if (nx >  lim) { nx =  lim; clamped = true; }
    if (nx < -lim) { nx = -lim; clamped = true; }
    if (nz >  lim) { nz =  lim; clamped = true; }
    if (nz < -lim) { nz = -lim; clamped = true; }
    if (clamped) actor.wanderTimer = 0;

    actor.position.x = nx;
    actor.position.z = nz;
    actor.velocity.set(fx * desiredSpeed, 0, fz * desiredSpeed);

    // Vertical placement.
    if (spec.flying) {
      let targetAlt = spec.flyCruiseAlt;
      let vLerp = dt * 2;
      if (actor.state === 'chase' || actor.state === 'attack') {
        const ground = this.terrainSampler(actor.position.x, actor.position.z);
        // DIVE drops to bite altitude; approach/climb hold a readable mid height
        // above the player so the engagement reads as a dive-bomb, not an orbit.
        const aim = (actor.flyPhase === 1)
          ? playerPos.y + spec.flyDiveAlt
          : playerPos.y + FLY_APPROACH_ALT;
        targetAlt = Math.max(aim, ground + 2);
        if (actor.flyPhase === 1) vLerp = dt * 5;   // snappy descent so the dive is crisp
      }
      actor.position.y += (targetAlt - actor.position.y) * Math.min(1, vLerp);
    } else {
      const surf = this._sampleSurface(actor.position.x, actor.position.z);
      // Treat sudden vertical jumps as walls — push back and yaw aside.
      if (surf - actor.position.y > 3.5) {
        actor.position.x -= fx * desiredSpeed * dt * 1.5;
        actor.position.z -= fz * desiredSpeed * dt * 1.5;
        actor.yaw += (this._rand() < 0.5 ? -1 : 1) * 1.5 * dt;
      } else {
        actor.position.y = surf;
      }
    }

    // Gait/flap phase advance.
    if (spec.flying) {
      actor.phase += spec.phaseRate * dt;
    } else {
      const eff = Math.max(desiredSpeed, 0.6);
      actor.phase += eff * spec.phaseRate * dt;
    }

    // Movement FX (dust trails for fast runners, footstep puffs for heavies).
    if (this._fx) this._movementFx(actor, desiredSpeed, d2, dt);

    if (triggerAttack && typeof onPlayerDamage === 'function') {
      const dmg = spec.damage * (actor.elite ? actor.eliteDmgMul : 1);
      try { onPlayerDamage(dmg); } catch (e) { /* host errors are not ours */ }
    }
  }

  // ----------------------------------------------------------
  // Sonic screech (ranged) — overlay on the flyer AI (no movement override).
  // ----------------------------------------------------------
  _screechOverlay(actor, dt, playerPos, dist, dx, dz) {
    if (actor.abilityCd > 0) actor.abilityCd -= dt;
    if (actor.windup > 0) {
      actor.windup -= dt;
      if (actor.windup <= 0) this._fireScreech(actor, playerPos);
      return;
    }
    if (actor.abilityCd <= 0 && dist > 8 && dist < 70) {
      // Only commit to a (now ~10× rarer) screech with line of sight to the player.
      const spec = actor.spec;
      const oy = actor.position.y + spec.hitYOffset * actor.scale * 0.5;
      if (this._losToPlayer(actor.position.x, oy, actor.position.z, playerPos)) {
        actor.windup = 0.36;                                  // brief telegraph
        actor.abilityCd = (1.8 + this._rand() * 1.0) * RANGED_FIRE_MUL;   // ~10× rarer
        this._screechTelegraph(actor);
      } else {
        actor.abilityCd = LOS_RETRY;                          // blocked by cover; recheck soon
      }
    }
  }

  // Line-of-sight gate to the player torso via the world obstacleSampler. Called
  // only at fire-decision time (now ~10× rarer) so sonic screeches / volleys never
  // pass through buildings. Returns true (fire allowed) when clear OR when this
  // map exposes no obstacleSampler (graceful fallback).
  _losToPlayer(ax, ay, az, playerPos) {
    return losClear(this.obstacleSampler, ax, ay, az, playerPos.x, playerPos.y + 1.0, playerPos.z, 3.5, 16, 0.4);
  }

  _screechTelegraph(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.chargeUp !== 'function') return;
    const spec = actor.spec;
    this._vDir.set(actor.position.x, actor.position.y + spec.hitYOffset * actor.scale * 0.5, actor.position.z);
    fx.chargeUp(this._vDir, 0.7 * actor.scale, 1.0, 0.85, 0.3);   // amber sonic gather
  }

  _fireScreech(actor, playerPos) {
    if (!this._projectiles) return;
    const spec = actor.spec;
    const ox = actor.position.x, oy = actor.position.y + spec.hitYOffset * actor.scale * 0.5, oz = actor.position.z;
    const tx = playerPos.x, ty = playerPos.y + 1.0, tz = playerPos.z;
    this._projectiles.spawn(ox, oy, oz, tx - ox, ty - oy, tz - oz, 40,
      0.55 * actor.scale, 1.0, 0.85, 0.3, spec.damage * 1.2, 0.8, { life: 2.4, kind: 2 });
    this._safePlay('playRoar');
  }

  // ----------------------------------------------------------
  // Mini-boss "Apex Ravager" — multi-phase, fully telegraphed specials. Always
  // returns true (it owns its movement via _rs/_ry). Phases escalate by HP.
  // ----------------------------------------------------------
  _miniBossControl(actor, dt, playerPos, onPlayerDamage, dist, dist3, dx, dz, spec) {
    const hpMax = actor._hpMax || actor.hp;
    const frac = hpMax > 0 ? actor.hp / hpMax : 1;
    const phase = frac > 0.66 ? 1 : frac > 0.33 ? 2 : 3;
    actor.mbPhase = phase;
    this._ry = Math.atan2(dx, dz);
    let mv = dist > 20 ? 1.0 : (dist < 10 ? -0.2 : 0.2);
    if (actor.mbState === 2 && actor.mbKind !== 'charge') mv *= 0.2;   // mostly hold while a special resolves
    this._rs = spec.speed * 0.9 * mv;
    if (phase === 3 && actor.mbState === 0) this._rs = spec.speed * 1.1;

    if (actor.mbTimer > 0) actor.mbTimer -= dt;
    if (actor.mbVolleyCd > 0) actor.mbVolleyCd -= dt;   // throttles the ranged volley ~10×
    if (actor.mbState === 0) {
      if (actor.mbTimer <= 0 && dist < 80) {
        const roll = this._rand();
        let kind;
        if (phase === 1) kind = roll < 0.65 ? 'volley' : 'charge';
        else if (phase === 2) kind = roll < 0.4 ? 'volley' : (roll < 0.75 ? 'slam' : 'pack');
        else kind = roll < 0.35 ? 'volley' : (roll < 0.65 ? 'slam' : (roll < 0.85 ? 'charge' : 'pack'));
        // Throttle + LOS-gate the ranged volley; a cooling/blocked volley idles the
        // cast cycle without becoming an extra melee (melee cadence unchanged).
        if (kind === 'volley' &&
            (actor.mbVolleyCd > 0 ||
             !this._losToPlayer(actor.position.x, actor.position.y + spec.hitYOffset * actor.scale * 0.7, actor.position.z, playerPos))) {
          this._endMiniBossAbility(actor, phase);
          return true;
        }
        if (kind === 'volley') actor.mbVolleyCd = MINIBOSS_VOLLEY_CD;
        actor.mbKind = kind; actor.mbState = 1;
        actor.mbTimer = (kind === 'slam' || kind === 'charge') ? 0.7 : 0.55;
        this._miniBossTelegraph(actor, kind, spec);
      }
    } else if (actor.mbState === 1) {
      if (actor.mbTimer <= 0) { actor.mbState = 2; this._miniBossExecuteBegin(actor, phase); }
    } else {
      this._miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase, spec);
    }
    return true;
  }

  _miniBossTelegraph(actor, kind, spec) {
    const fx = this._fx;
    if (!fx) return;
    if ((kind === 'slam' || kind === 'charge') && typeof fx.telegraph === 'function') {
      this._vDir.set(actor.position.x, actor.position.y, actor.position.z);
      fx.telegraph(this._vDir, spec.hitRadius * actor.scale * 2.2, 0.5, 1.0, 0.4);
    }
    if (typeof fx.chargeUp === 'function') {
      this._vDir.set(actor.position.x, actor.position.y + spec.hitYOffset * actor.scale, actor.position.z);
      fx.chargeUp(this._vDir, 1.5 * actor.scale, 0.55, 1.0, 0.45);
    }
    this._safePlay('playRoar');
  }

  _miniBossExecuteBegin(actor, phase) {
    const kind = actor.mbKind;
    if (kind === 'volley') { actor.mbShots = phase === 3 ? 5 : 3; actor.mbTimer = 0; }
    else if (kind === 'pack') { this._callPack(actor); this._endMiniBossAbility(actor, phase); }
    else if (kind === 'slam') { actor.mbTimer = 0; actor.mbShots = 1; }
    else if (kind === 'charge') { actor.mbShots = 1; actor.mbTimer = 0.55; }
  }

  _miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase, spec) {
    const kind = actor.mbKind;
    if (kind === 'volley') {
      if (actor.mbTimer <= 0 && actor.mbShots > 0) {
        this._miniBossVolley(actor, playerPos, phase, spec);
        actor.mbShots--;
        actor.mbTimer = 0.16;
        if (actor.mbShots <= 0) this._endMiniBossAbility(actor, phase);
      }
    } else if (kind === 'charge') {
      const ddx = playerPos.x - actor.position.x, ddz = playerPos.z - actor.position.z;
      const d = Math.hypot(ddx, ddz) || 1, inv = 1 / d;
      this._rs = spec.speed * 2.2; this._ry = Math.atan2(ddx, ddz);
      if (d < spec.attackRadius + 1.5) {
        if (typeof onPlayerDamage === 'function') { try { onPlayerDamage(spec.damage * 1.8); } catch (e) { /* host */ } }
        if (this._fx && typeof this._fx.impactSpark === 'function') { this._vOffset.set(playerPos.x, playerPos.y, playerPos.z); this._vDir.set(0, 1, 0); this._fx.impactSpark(this._vOffset, this._vDir, 'organic', 1.8); }
        this._endMiniBossAbility(actor, phase);
      } else if (actor.mbTimer <= 0) this._endMiniBossAbility(actor, phase);
    } else if (kind === 'slam') {
      const ex = actor.position.x, ez = actor.position.z;
      if (this._fx && typeof this._fx.groundSlam === 'function') {
        this._vDir.set(ex, this.terrainSampler(ex, ez), ez);
        this._fx.groundSlam(this._vDir, spec.hitRadius * actor.scale * 1.6 + 3, 0.6, 1.0, 0.5);
      }
      const ddx = playerPos.x - ex, ddz = playerPos.z - ez;
      const slamR = spec.hitRadius * actor.scale + 5;
      if (ddx * ddx + ddz * ddz < slamR * slamR && typeof onPlayerDamage === 'function') {
        try { onPlayerDamage(spec.damage * 2.0); } catch (e) { /* host */ }
      }
      this._safePlay('playExplosion');
      this._endMiniBossAbility(actor, phase);
    } else {
      this._endMiniBossAbility(actor, phase);
    }
  }

  _miniBossVolley(actor, playerPos, phase, spec) {
    if (!this._projectiles) return;
    const ox = actor.position.x, oy = actor.position.y + spec.hitYOffset * actor.scale * 0.7, oz = actor.position.z;
    const baseYaw = Math.atan2(playerPos.x - ox, playerPos.z - oz);
    const spread = phase === 3 ? 5 : 3;
    const arc = 0.5;
    for (let k = 0; k < spread; k++) {
      const a = baseYaw + (k - (spread - 1) / 2) * (arc / Math.max(1, spread - 1));
      const diry = ((playerPos.y + 1) - oy) * 0.04;
      this._projectiles.spawn(ox, oy, oz, Math.sin(a), diry, Math.cos(a), 40,
        0.7 * actor.scale, 1.0, 0.85, 0.3, spec.damage * 1.0, 0.9, { life: 2.6, kind: 2, splash: 1.2 });
    }
    this._safePlay('playRoar');
  }

  // "Call the pack": revive a few dead ground dinos in a ring around the Ravager
  // (reuses the fixed actor pool → totalCount/main.js untouched).
  _callPack(actor) {
    this._safePlay('playRoar');
    let summoned = 0; const maxSummon = 3;
    for (let i = 0; i < this.actors.length && summoned < maxSummon; i++) {
      const m = this.actors[i];
      if (m === actor || m.state !== 'dead' || m.elite || m.boss || m.miniBoss || m.spec.flying) continue;
      const a = this._rand() * Math.PI * 2;
      const r = 4 + this._rand() * 4;
      let x = actor.position.x + Math.cos(a) * r;
      let z = actor.position.z + Math.sin(a) * r;
      const lim = this.worldHalfSize - 5;
      if (x > lim) x = lim; else if (x < -lim) x = -lim;
      if (z > lim) z = lim; else if (z < -lim) z = -lim;
      this._reviveDinoAt(m, x, z);
      if (this._fx && typeof this._fx.summonPortal === 'function') { this._vDir.set(x, this.terrainSampler(x, z), z); this._fx.summonPortal(this._vDir, 0.9, 0.5, 1.0, 0.45); }
      summoned++;
    }
  }

  _reviveDinoAt(a, x, z) {
    a.position.x = x; a.position.z = z; a.position.y = this.terrainSampler(x, z);
    a.velocity.set(0, 0, 0);
    a.yaw = this._rand() * Math.PI * 2;
    a.hp = a.spec.hp * (a.elite ? a.eliteHpMul : 1) * (this._waveHpMul || 1);
    a.state = 'wander';
    a.phase = this._rand() * Math.PI * 2;
    a.attackCooldown = this._rand() * 1.5;
    a.attackTimer = 0; a.dyingTimer = 0;
    a.wanderTimer = this._rand() * 4;
    a._deadComposed = false; a._lod = 0;
    a.windup = 0; a.abilityCd = this._rand() * 1.5;
    a.turnLean = 0; a._yawLag = a.yaw; a._follow = 0;   // seed follow-through so the summoned husk doesn't whip
    this._composeActor(a, true, false);
    this._spawnEntrance(a, false);
  }

  _endMiniBossAbility(actor, phase) {
    actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0;
    actor.mbTimer = (phase === 3 ? 1.2 : phase === 2 ? 1.8 : 2.4) + this._rand() * 0.8;
  }

  // Capped, rate-limited ground dust. Only near the player; flyers excluded.
  _movementFx(actor, desiredSpeed, d2, dt) {
    const spec = actor.spec;
    if (spec.flying) { actor.prevPhase = actor.phase; return; }
    const near = d2 < 70 * 70;                 // only bother near the player
    if (!near) { actor.prevPhase = actor.phase; return; }

    // Heavy units: footstep puff on each gait half-cycle (foot plant).
    if (spec.heavy && desiredSpeed > 1) {
      const p0 = Math.floor(actor.prevPhase / Math.PI);
      const p1 = Math.floor(actor.phase / Math.PI);
      if (p1 !== p0) {
        this._vDir.set(actor.position.x, actor.position.y + 0.05, actor.position.z);
        const it = 1 - Math.sqrt(d2) / 70;   // distance-fade within the near band
        if (typeof this._fx.groundRipple === 'function') this._fx.groundRipple(this._vDir, 1.0 * actor.scale, it);
        else this._fx.dustKick(this._vDir, 0.9 * actor.scale);
        // A Colossus boss adds a crisp stomp shock-ring on each footplant.
        if (actor.boss && typeof this._fx.shockRing === 'function') {
          this._fx.shockRing(this._vDir, 1.7 * actor.scale, 0.62, 0.52, 0.42, { life: 0.3, peak: 0.5 * it, r0: 0.4 });
        }
      }
    }

    // Fast runners: a light dust trail behind the feet (rate-limited).
    actor.fxTimer -= dt;
    if (!spec.heavy && desiredSpeed > spec.speed * 0.7 && actor.fxTimer <= 0) {
      actor.fxTimer = 0.09;
      const bx = actor.position.x - Math.sin(actor.yaw) * 0.5;
      const bz = actor.position.z - Math.cos(actor.yaw) * 0.5;
      this._vDir.set(bx, actor.position.y + 0.05, bz);
      this._fx.dustTrail(this._vDir, 0.6 * actor.scale);
    }
    actor.prevPhase = actor.phase;
  }

  _composeActor(actor, animateLimbs, hidden, near) {
    const spec = actor.spec;
    const s    = this._species[actor.species];
    if (!s) return;
    s._dirty = true;                  // this species changed → flush its buffers
    const dying = actor.state === 'dying';
    const dead  = actor.state === 'dead';
    // Capture peak HP at full health (spawn/revive/promote all compose at full HP)
    // so the wounded-bleed + boss "enrage" tell can key off an HP fraction later.
    if (!dead && !dying && actor.hp > (actor._hpMax || 0)) actor._hpMax = actor.hp;

    // Dead OR distance-culled actors collapse to a point (scale=0) and hide.
    if (dead || hidden) {
      const idx = actor.instanceIndex;
      this._vPos.set(actor.position.x, actor.position.y, actor.position.z);
      this._vScale.set(0, 0, 0);
      this._mActor.compose(this._vPos, _IDENT_QUAT, this._vScale);
      s.staticMesh.setMatrixAt(idx, this._mActor);
      if (s.detailMesh) s.detailMesh.setMatrixAt(idx, this._mActor);
      if (s.legs) {
        const ns = s.legs.ns;
        for (let i = 0; i < ns; i++) {
          s.legs.thighMesh.setMatrixAt(idx * ns + i, this._mActor);
          s.legs.shinMesh.setMatrixAt(idx * ns + i, this._mActor);
        }
      }
      for (let g = 0; g < s.limbMeshes.length; g++) {
        const ns = s.limbSlots[g];
        for (let i = 0; i < ns; i++) s.limbMeshes[g].setMatrixAt(idx * ns + i, this._mActor);
      }
      if (actor._eliteSlot >= 0) this._releaseElite(actor);
      return;
    }

    // Dying = sink-and-fade dissolve: tilt forward, sink into the ground, and
    // shrink (reads as disintegration on opaque instanced bodies).
    // Dying ends in (approximately) the resting corpse pose so the handoff to
    // the persistent corpse is seamless: topple forward, flatten, settle.
    const dyingFrac = dying ? (1 - actor.dyingTimer / 1.2) : 0;
    // Dramatic collapse: the topple ACCELERATES (ease-in) while the knees buckle
    // early (ease-out sink) and the body lurches sideways then settles flat — yet
    // it still ENDS at the resting corpse pose so the corpse handoff stays seamless.
    const fall       = dyingFrac * dyingFrac;                 // ease-in topple
    const buckle     = dyingFrac * (2 - dyingFrac);           // ease-out sink/flatten
    const pitch      = dying ? fall * (spec.flying ? 1.4 : 1.15) : 0;
    const sink       = dying ? buckle * 0.13 : 0;             // gentle settle (corpse rests here)
    const deathRoll  = dying ? Math.sin(dyingFrac * Math.PI) * 0.18 * ((actor.instanceIndex & 1) ? 1 : -1) : 0;
    const dieScaleXZ = 1;                                     // keep footprint
    const dieScaleY  = dying ? (1 - dyingFrac * 0.5) : 1;     // flatten down to the corpse's height

    // Per-species secondary-motion gains (biped springiness vs heavy plod).
    const bobAmt  = spec.bobAmt  != null ? spec.bobAmt  : 0.5;
    const swayAmt = spec.swayAmt != null ? spec.swayAmt : 0.6;
    const leanAmt = spec.leanAmt != null ? spec.leanAmt : 0.6;
    const speedH = Math.sqrt(actor.velocity.x * actor.velocity.x + actor.velocity.z * actor.velocity.z);
    const speedFrac = Math.min(1, speedH / Math.max(0.001, spec.speed));

    // Secondary motion (gated to the NEAR band only — fullDetailDist; alive).
    let exYaw = 0, exPitch = 0, exRoll = spec.flying ? actor.bank : 0;
    let breathe = 0, idleShift = 0, breatheScl = 0, gaitBob = 0;
    if (near && !dying) {
      const ph = actor.phase, sw = actor.swayPhase, t = this._time;
      // Continuous locomotion WEIGHT (0=standing, 1=running), species-normalized so
      // it replaces the old hard speed threshold: gait fades in/out smoothly with no
      // pop, and idle ↔ move secondary motion cross-blend by locw / idle.
      const locw = speedFrac < 0.06 ? 0 : speedFrac > 0.34 ? 1 : (speedFrac - 0.06) * (1 / 0.28);
      const idle = 1 - locw;

      // --- LOCOMOTION secondary motion (weight-scaled) ---
      if (locw > 0) {
        exYaw   += Math.sin(ph) * 0.05 * swayAmt * locw;             // spine yaw sway
        exRoll  += Math.sin(ph * 0.5 + sw) * 0.06 * swayAmt * locw;  // shoulder/hip roll
        exPitch += Math.sin(ph + 0.6) * 0.025 * bobAmt * locw;       // head/neck bob
        // Footfall WEIGHT/IMPACT: a sharper, flatter-bottomed dip at each foot-plant
        // (reads as the mass landing rather than a floaty sine), plus a small flesh
        // settle on heavies right after the plant.
        const fall = Math.abs(Math.sin(ph));
        gaitBob  = -(fall * 0.55 + fall * fall * 0.45) * 0.06 * bobAmt * actor.scale * locw;
        if (spec.heavy) gaitBob += Math.sin(ph * 2.0 + 0.8) * 0.012 * actor.scale * locw;   // jiggling mass
      }

      // --- IDLE behaviours (a sum of always-on micro-motions + SPARSE smooth events,
      // so a standing beast never freezes and the variety reads as "alive": gentle
      // breathing, lazy weight-shift, slow look-around, the occasional graze/sniff
      // head-dip and a periodic alert head-swivel). Every term is continuous, so
      // there are no behaviour-switch pops. All weighted by `idle`. ---
      if (idle > 0) {
        breathe    += Math.sin(t * 1.5 + sw) * 0.03 * actor.scale * idle;   // breathing bob
        breatheScl += Math.sin(t * 1.5 + sw) * 0.014 * idle;                // breathing chest swell
        idleShift  += Math.sin(t * 0.7 + sw) * 0.05 * actor.scale * idle;   // lateral weight-shift
        exRoll     += Math.sin(t * 0.8 + sw) * 0.04 * idle;                 // weight-shift roll
        exYaw      += Math.sin(t * 0.5 + sw) * 0.08 * swayAmt * idle;       // lazy look-around
        // sparse GRAZE / SNIFF: a smooth, occasional head-and-shoulders dip forward.
        const graze = Math.max(0, Math.sin(t * 0.21 + sw * 1.7));
        const grazeP = graze * graze * graze * graze;                       // mostly 0, rare smooth bump
        exPitch   += grazeP * 0.10 * idle;                                  // nose down to the ground
        breathe   -= grazeP * 0.06 * actor.scale * idle;                    // head lowers as it dips
        // sparse ALERT SCAN: a quicker head-swivel + a slight chin-up, on its own cadence.
        const alert = Math.max(0, Math.sin(t * 0.17 + sw * 2.9 + 1.3));
        const alertP = alert * alert * alert * alert;
        exYaw     += Math.sin(t * 2.3 + sw) * 0.16 * alertP * idle;
        exPitch   -= alertP * 0.04 * idle;                                  // head comes up, alert
      }

      // Lean INTO turns (ground dinos bank like the flyers): turnLean is the
      // smoothed signed turn rate maintained by the AI. Charging dips the nose.
      if (!spec.flying) exRoll += actor.turnLean * leanAmt;
      exPitch += -speedFrac * 0.06 * leanAmt;

      // Live muscle MICRO-JITTER: a tiny high-frequency tremor so the silhouette
      // never reads as a static prop. Stronger when agitated (mid-attack or just
      // hit), gentler on the heavies. A couple of cheap sines, near-band only.
      const agit = Math.min(1, 0.3 + (actor.flinch || 0) * 0.8 + (actor.state === 'attack' ? 0.5 : 0));
      const jit = (spec.heavy ? 0.004 : 0.008) * agit;
      exPitch += Math.sin(t * 23.0 + sw * 5.0) * jit;
      exRoll  += Math.sin(t * 19.0 + sw * 7.0) * jit;
    }
    exRoll += deathRoll;   // sideways buckle during the collapse (0 when alive)

    const bob = dying ? 0 : (Math.sin(actor.phase * 2.0) * 0.02 * bobAmt * actor.scale + breathe + gaitBob);

    // Hit-flinch stagger + attack wind-up/lunge/recover (telegraph). lungeY lifts/
    // crouches the body (applied to _vPos.y below); recoil pitch/roll feed the body
    // rotation so a hit visibly jerks the beast away from the impact.
    let offX = 0, offZ = 0, lungePitch = 0, lungeY = 0;
    if (!dying) {
      if (idleShift !== 0) {
        offX += Math.cos(actor.yaw) * idleShift;        // lateral weight shift
        offZ += -Math.sin(actor.yaw) * idleShift;
      }
      if (actor.flinch > 0) {
        // Believable HURT/STAGGER: knock back along the hit direction PLUS a
        // rotational recoil (rear/roll away from the impact), a brief crouch, and a
        // fast shudder that decays with the flinch — so a hit reads as real impact.
        const fl = actor.flinch;
        const f = fl * 0.35;                            // stagger back along hit dir
        offX += actor.flinchX * f; offZ += actor.flinchZ * f;
        // hit direction resolved into body space: forward=(sinYaw,cosYaw), right=(cosYaw,-sinYaw)
        const fwd = actor.flinchX * Math.sin(actor.yaw) + actor.flinchZ * Math.cos(actor.yaw);
        const rgt = actor.flinchX * Math.cos(actor.yaw) - actor.flinchZ * Math.sin(actor.yaw);
        exPitch += fwd * fl * 0.16;                     // shot from the front → rears back (and vice-versa)
        exRoll  += -rgt * fl * 0.18;                    // rolls away from the struck side
        lungeY  += -fl * fl * 0.06 * actor.scale;       // momentary crouch under the blow
        const shud = Math.sin(this._time * 40.0 + actor.swayPhase * 6.0) * fl * fl;
        exRoll  += shud * 0.03; exPitch += shud * 0.02; // quick pain shudder
      }
      if (actor.state === 'attack') {
        const cc = Math.max(0, Math.min(1, 1 - actor.attackTimer / 0.4));
        let la;
        if (cc < 0.35) la = -Math.sin(cc / 0.35 * Math.PI) * 0.4;   // wind up (rear back)
        else la = Math.sin((cc - 0.35) / 0.65 * Math.PI);           // strike + recover
        const ld = (spec.heavy ? 1.1 : 0.7) * la;
        offX += Math.sin(actor.yaw) * ld;
        offZ += Math.cos(actor.yaw) * ld;
        lungePitch = la * 0.2;                            // rear up on wind-up, dip on strike
        // ANTICIPATION → EXPLOSION: coil DOWN while winding up (la<0), then surge UP
        // and snap the head down into the bite on the strike (la>0, squared for punch).
        if (la < 0) { lungeY += la * 0.05 * actor.scale; }                       // crouch & coil
        else { lungeY += la * 0.04 * actor.scale; lungePitch += la * la * 0.12; } // rise + bite-down
      }
    }

    // Actor world matrix = T(pos) * R(yaw+sway) * R(pitch) * R(roll) * S(scale)
    this._vPos.set(actor.position.x + offX, actor.position.y + bob - sink + lungeY, actor.position.z + offZ);
    this._qYaw.setFromAxisAngle(_Y_AXIS, actor.yaw + exYaw);
    this._qActor.copy(this._qYaw);
    const totalPitch = pitch + exPitch + lungePitch;
    if (totalPitch !== 0) {
      this._qPitch.setFromAxisAngle(_X_AXIS, totalPitch);
      this._qActor.multiply(this._qPitch);
    }
    if (exRoll !== 0) {
      this._qLimb.setFromAxisAngle(_Z_AXIS, exRoll);   // reuse _qLimb (limbs recompute below)
      this._qActor.multiply(this._qLimb);
    }
    const scXZ = actor.scale * dieScaleXZ * actor.propW * (1 + breatheScl * 0.5);
    const scY  = actor.scale * dieScaleY * actor.propH * (1 + breatheScl);
    this._vScale.set(scXZ, scY, scXZ);
    this._mActor.compose(this._vPos, this._qActor, this._vScale);
    s.staticMesh.setMatrixAt(actor.instanceIndex, this._mActor);

    // Per-instance damage flash (decays to 0; brighter for bigger hits). Elites
    // also carry a faint pulsing emissive (glowing battle markings).
    let fv = actor.flashTimer > 0 ? (actor.flashTimer / FLASH_TIME) * actor.flashMag : 0;
    if (actor.boss || actor.elite) {
      // Pulsing battle-marking glow; ENRAGES (hotter + faster) as HP drains.
      const hpMax = actor._hpMax || actor.hp;
      const enr = hpMax > 0 ? Math.max(0, 1 - (actor.hp / hpMax) / 0.4) : 0;
      const base = actor.boss ? 0.52 : 0.3;
      const amp  = actor.boss ? 0.18 : 0.14;
      const spd  = (actor.boss ? 4 : 3) + enr * 6;
      const glow = base + amp * Math.sin(this._time * spd + actor.swayPhase) + enr * 0.5;
      if (glow > fv) fv = glow;
    }
    if (s.flashAttr) s.flashAttr.setX(actor.instanceIndex, fv);

    // Finest-detail addon rides the EXACT body transform (rigid relative to the
    // body), so it always lines up including secondary motion. The matrix is kept
    // current on every tier (cheap with this headcount) so a runtime tier change
    // never reveals a stale pose; only DRAWING is gated to HIGH/ULTRA via
    // detailMesh.visible (toggled live in update()). It shares the body's flash so
    // teeth/scutes/quills pulse red on a hit too.
    if (s.detailMesh) {
      s.detailMesh.setMatrixAt(actor.instanceIndex, this._mActor);
      if (s.detailFlash) s.detailFlash.setX(actor.instanceIndex, fv);
    }

    if (actor.elite || actor.boss || actor.miniBoss) {
      this._eliteMarker(actor);
      if (near) { this._eliteTrail(actor); if (actor.boss || actor.miniBoss) this._bossSmolder(actor); }
    } else if (this._rich && near && spec.flying && !dying) {
      this._flyerTrail(actor);                  // pterosaur vapour contrail (HIGH/ULTRA)
    }
    // Wounded battle-damage: badly-hurt beasts seep blood up close (HIGH/ULTRA,
    // rate-limited + budget-gated; reuses the pooled smoke → no new draw call).
    if (this._rich && near && !dying) this._woundBleed(actor);

    // Articulated 2-bone legs with foot-plant IK (own scratch; zero per-frame
    // allocation). Foot stays planted through stance & lifts during swing. The full
    // vertical body offset (bob + crouch/lunge/flinch) is passed so the IK keeps the
    // stance feet on the ground while the body dips and rises — knees absorb it.
    if (s.legs) this._composeLegs(actor, s, animateLimbs, dying, bob - sink + lungeY, scY);

    // Generic single-rotation limbs: TAILS counter-sway (oppose the body), WINGS
    // flap / glide. Reuses _mLimb/_mFinal (free now that the legs are written).
    for (let g = 0; g < s.limbMeshes.length; g++) {
      const mesh     = s.limbMeshes[g];
      const kind     = s.limbKinds[g];
      const axisVec  = s.axisVecs[g];
      const amp      = s.limbSway[g];
      const ns       = s.limbSlots[g];
      const slotDefs = s.limbSlotDefs[g];
      for (let i = 0; i < ns; i++) {
        const slot = slotDefs[i];
        let angle;
        if (dying) {
          angle = kind === 'wing' ? 0.35 * (slot.sign || 1) : 0;   // wings droop, tail slack
        } else if (kind === 'tail') {
          // Counter-balancing swish (opposes the stride, grows with speed) + a slow
          // idle sway + a SPARSE flick (so a standing beast snaps its tail now and
          // then) + secondary FOLLOW-THROUGH: the heavy tail trails the body's recent
          // turn (actor._follow) and reinforces the turn-lean trail, whipping to
          // catch up. All cheap sines; same single Y-axis rotation as before.
          const tph = actor.phase;
          const flick = Math.max(0, Math.sin(this._time * 0.33 + actor.swayPhase * 2.1));
          const flickP = flick * flick * flick * flick;            // mostly 0, occasional smooth snap
          angle = -Math.sin(tph * 0.5) * amp * (0.4 + 0.6 * Math.min(1, speedH * 0.3))
                  + Math.sin(this._time * 0.6 + actor.swayPhase) * amp * 0.22
                  + Math.sin(this._time * 5.0 + actor.swayPhase) * amp * 0.5 * flickP
                  + actor._follow * 1.6                            // tail lags/whips with the turn
                  - actor.turnLean * 1.2;                          // tail trails the turn
        } else if (kind === 'wing') {
          angle = this._wingAngle(actor, slot, amp);
        } else {
          angle = animateLimbs ? amp * Math.sin(actor.phase + slot.phase) * (slot.sign || 1) : 0;
        }
        this._vOffset.set(slot.offset[0], slot.offset[1], slot.offset[2]);
        this._qLimb.setFromAxisAngle(axisVec, angle);
        this._mLimb.compose(this._vOffset, this._qLimb, _ONE_SCALE);
        this._mFinal.multiplyMatrices(this._mActor, this._mLimb);
        mesh.setMatrixAt(actor.instanceIndex * ns + i, this._mFinal);
      }
    }

    // HYBRID boss: when a rigged glTF model is attached to this boss-rank actor,
    // the procedural body above is purely a fallback — collapse its instanced
    // geometry to zero-scale so ONLY the model shows. The aura / smolder / trail
    // FX and the blob shadow were already emitted above (model-independent), and
    // the hit-sphere / HP / targeting all stay on this actor — the model is
    // visual-only. (Until the glTF loads, actor.bossModel is null → body shows.)
    if (actor.bossModel) this._hideActorInstances(actor, s);
  }

  // Collapse one actor's instanced body/legs/limbs to a zero-scale (invisible)
  // matrix — used to hide the procedural boss body while its glTF model is shown.
  // Mirrors the dead/culled hide path; reuses the shared zero matrix (no alloc).
  _hideActorInstances(actor, s) {
    const idx = actor.instanceIndex;
    const z = this._zeroMat;
    s.staticMesh.setMatrixAt(idx, z);
    if (s.detailMesh) s.detailMesh.setMatrixAt(idx, z);
    if (s.legs) {
      const ns = s.legs.ns;
      for (let i = 0; i < ns; i++) {
        s.legs.thighMesh.setMatrixAt(idx * ns + i, z);
        s.legs.shinMesh.setMatrixAt(idx * ns + i, z);
      }
    }
    for (let g = 0; g < s.limbMeshes.length; g++) {
      const ns = s.limbSlots[g];
      for (let i = 0; i < ns; i++) s.limbMeshes[g].setMatrixAt(idx * ns + i, z);
    }
  }

  // ---------------------------------------------------------------------------
  // Articulated 2-bone leg IK (thigh + shin). Solves the sagittal-plane angles so
  // the foot tracks a procedural gait curve: PLANTED (linear back-sweep at ground
  // level) through the stance phase, then LIFTED and returned to the front during
  // the swing phase. Stride amplitude auto-fits the leg's reach so the foot never
  // over-extends (no clamp pop), and the stance foot is bob-compensated so it
  // stays on the ground while the body bobs. ZERO per-frame allocation: only the
  // dedicated _mLeg*/_qLeg/_vLeg scratch (and _mLimb, free at this point) are used.
  // ---------------------------------------------------------------------------
  _composeLegs(actor, s, animate, dying, vShift, scaleY) {
    const legs = s.legs;
    const p = legs.p, ns = legs.ns;
    const idx = actor.instanceIndex;
    const a = p.a, b = p.b, hipY = p.hipY;
    const maxR = (a + b) * 0.985;
    const minR = Math.abs(a - b) + (a + b) * 0.03;
    const groundReach = Math.sqrt(Math.max(0.0004, maxR * maxR - hipY * hipY));
    const spd = Math.sqrt(actor.velocity.x * actor.velocity.x + actor.velocity.z * actor.velocity.z);
    const move = (dying || !animate) ? 0 : Math.min(1, spd / (actor.spec.speed * 0.35 + 0.01));
    const strideAmp = Math.min(p.stride * move, groundReach * 0.92);
    const liftH = p.lift * move;
    const duty = p.duty;
    const bobComp = scaleY > 1e-3 ? (-vShift / scaleY) : 0;   // keep the stance foot on the ground

    for (let i = 0; i < ns; i++) {
      const slot = legs.slots[i];
      let fz, fy;
      if (dying) {
        fz = -0.12 * (a + b); fy = bobComp + (a + b) * 0.28;    // legs fold under as it drops
      } else if (move < 0.02) {
        fz = 0; fy = bobComp;                                   // idle: planted under the hip
      } else {
        const ph = actor.phase + slot.phase;
        let u = (ph * INV_TWO_PI) % 1; if (u < 0) u += 1;
        if (u < duty) {                                         // STANCE — planted, linear ground sweep
          const sp = u / duty;
          fz = strideAmp * (1 - 2 * sp);
          // Toe-off: a small heel lift through the very end of stance so the foot
          // pushes off rather than sliding flat off the ground (kept tiny so the
          // contact still reads as planted, no skating).
          fy = bobComp + liftH * 0.12 * Math.max(0, (sp - 0.78) / 0.22);
        } else {                                                // SWING — lift & EASED return to front
          const su = (u - duty) / (1 - duty);
          const se = su * su * (3 - 2 * su);                    // smoothstep: foot snaps forward then sets down softly
          fz = strideAmp * (-1 + 2 * se);
          fy = bobComp + liftH * Math.sin(Math.PI * su);
        }
      }
      // 2-bone IK in the sagittal plane (forward = +Z, down = -Y).
      const D = hipY - fy;
      let r = Math.sqrt(fz * fz + D * D);
      if (r > maxR) r = maxR; else if (r < minR) r = minR;
      const lineAng = Math.atan2(fz, D);
      let cA = (r * r + a * a - b * b) / (2 * r * a); cA = cA < -1 ? -1 : cA > 1 ? 1 : cA;
      let cK = (a * a + b * b - r * r) / (2 * a * b); cK = cK < -1 ? -1 : cK > 1 ? 1 : cK;
      const kd = slot.kneeDir;
      const thighForward = lineAng + kd * Math.acos(cA);
      const rxThigh = -thighForward;
      const rxKnee  = kd * (Math.PI - Math.acos(cK));
      // Thigh world = body * T(hip) * Rx(thigh).
      this._vLeg.set(slot.x, slot.y, slot.z);
      this._qLeg.setFromAxisAngle(_X_AXIS, rxThigh);
      this._mLegA.compose(this._vLeg, this._qLeg, _ONE_SCALE);
      this._mLegW.multiplyMatrices(this._mActor, this._mLegA);
      legs.thighMesh.setMatrixAt(idx * ns + i, this._mLegW);
      // Shin world = body * (thighLocal * (T(0,-a,0) * Rx(knee))).
      this._vLeg.set(0, -a, 0);
      this._qLeg.setFromAxisAngle(_X_AXIS, rxKnee);
      this._mLegB.compose(this._vLeg, this._qLeg, _ONE_SCALE);
      this._mLimb.multiplyMatrices(this._mLegA, this._mLegB);
      this._mLegW.multiplyMatrices(this._mActor, this._mLimb);
      legs.shinMesh.setMatrixAt(idx * ns + i, this._mLegW);
    }
  }

  // Pterosaur wing angle: a GLIDE hold (wings out, slight dihedral) during a
  // committed dive, otherwise an asymmetric FLAP (deep powered downstroke, lighter
  // recovery upstroke). Rotation is about Z; slot.sign mirrors the two wings.
  _wingAngle(actor, slot, amp) {
    const sign = slot.sign || 1;
    if (actor.flyPhase === 1) {                                  // diving → taut glide hold
      // Held wing with a faint slow adjust + a tiny high-freq gust flutter so the
      // membrane reads as catching the rushing air rather than locked rigid.
      return sign * (0.12 + 0.04 * Math.sin(this._time * 2.0)
                     + 0.02 * Math.sin(this._time * 11.0 + actor.swayPhase));
    }
    const s = Math.sin(actor.phase + slot.phase);
    const flap = s >= 0 ? s : s * 0.6;                           // downstroke deeper than upstroke
    // Wingtip flutter, strongest through the upstroke recovery (loose membrane).
    const flutter = 0.015 * Math.sin(actor.phase * 2.0 + slot.phase) * (s < 0 ? 1 : 0.3);
    return sign * (0.1 + flap * amp + flutter);
  }

  // ===========================================================================
  // HYBRID boss VISUAL — rigged/animated glTF for the Colossus boss + Apex
  // Ravager mini-boss. Loaded ONCE; each live boss-rank unit gets its own
  // SkeletonUtils clone + AnimationMixer (independent skeleton). Visual-only.
  // ===========================================================================

  // Kick off the ASYNC glTF load. Every failure path flips _bossModelFailed and
  // leaves the procedural boss in place (the fallback) — it can never throw into
  // construction or hide a boss.
  _loadBossModel() {
    let loader;
    try { loader = new GLTFLoader(); }
    catch (e) { this._bossModelFailed = true; return; }
    try {
      loader.load(
        BOSS_MODEL_URL,
        (gltf) => { try { this._onBossModelLoaded(gltf); } catch (e) { this._bossModelFailed = true; } },
        undefined,
        () => { this._bossModelFailed = true; },   // network / decode failure → stay procedural
      );
    } catch (e) { this._bossModelFailed = true; }
  }

  // Loaded: measure the native bind-pose extents (drives per-boss scale), resolve
  // the clips by suffix, then attach to any boss-rank unit that was promoted while
  // the load was still in flight (graceful procedural→model upgrade mid-fight).
  _onBossModelLoaded(gltf) {
    if (!gltf || !gltf.scene) { this._bossModelFailed = true; return; }
    const proto = gltf.scene;
    proto.traverse((o) => {
      if (o.isMesh || o.isSkinnedMesh) {
        o.castShadow = false; o.receiveShadow = false;   // A54: no shadow casters; blob shadow grounds it
        o.frustumCulled = false;                          // skinned bounds drift while animating → never pop out
      }
    });
    proto.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(proto);
    const h = box.max.y - box.min.y;
    this._bossSrcH    = (isFinite(h) && h > 1e-3) ? h : 14.7;     // measured ≈14.68; guarded
    this._bossSrcMinY = isFinite(box.min.y) ? box.min.y : 0;
    const clips = Array.isArray(gltf.animations) ? gltf.animations : [];
    const find = (sfx) => clips.find((c) => c && typeof c.name === 'string' && c.name.endsWith(sfx)) || null;
    this._bossClips = {
      idle:   find(BOSS_CLIP_IDLE),
      walk:   find(BOSS_CLIP_WALK),
      run:    find(BOSS_CLIP_RUN),
      attack: find(BOSS_CLIP_ATTACK),
      death:  find(BOSS_CLIP_DEATH),
    };
    this._bossProto = proto;
    this._bossModelReady = true;
    // Attach to any boss-rank unit already alive when the model finished loading.
    for (let i = 0; i < this.actors.length; i++) {
      const a = this.actors[i];
      if ((a.boss || a.miniBoss) && a.state !== 'dead' && a.state !== 'dying' && !a.bossModel) this._attachBossModel(a);
    }
  }

  // Native top (scale 1, feet≈0) of a species' procedural body — cached. Used to
  // size the glTF so it matches the boss's intended on-screen height.
  _speciesBodyTopY(s) {
    if (s._bodyTopY == null) {
      let top = 0;
      try {
        const g = s.staticMesh && s.staticMesh.geometry;
        if (g) { if (!g.boundingBox) g.computeBoundingBox(); if (g.boundingBox) top = g.boundingBox.max.y; }
      } catch (e) { /* fall through to the spec-based fallback */ }
      if (!(top > 0.2)) top = (s.def && s.def.hitYOffset ? s.def.hitYOffset * 1.3 : 4);
      s._bodyTopY = top;
    }
    return s._bodyTopY;
  }

  // Acquire a pooled model slot (reuse a free one; else clone a fresh skeleton up
  // to the cap). Returns null if the cap is hit (boss then stays procedural).
  _acquireBossSlot() {
    const pool = this._bossModelPool;
    for (let i = 0; i < pool.length; i++) { if (!pool[i].inUse) { pool[i].inUse = true; return pool[i]; } }
    if (pool.length >= this._bossModelCap) return null;
    let root;
    try { root = skeletonClone(this._bossProto); }
    catch (e) { return null; }
    root.traverse((o) => {
      if (o.isMesh || o.isSkinnedMesh) { o.castShadow = false; o.receiveShadow = false; o.frustumCulled = false; }
    });
    root.visible = false;
    const mixer = new THREE.AnimationMixer(root);
    const slot = {
      root, mixer,
      actions: this._buildSlotActions(mixer),
      current: null, actor: null, inUse: true, modelScale: 1,
      animAcc: 0,           // accumulated dt for throttled/frozen mixer catch-up (LOD)
    };
    this.scene.add(root);
    pool.push(slot);
    return slot;
  }

  // Build (once per slot) the cached clip actions. Locomotion clips loop; attack
  // and death play once and clamp on the final frame.
  _buildSlotActions(mixer) {
    const c = this._bossClips || {};
    const make = (clip, once) => {
      if (!clip) return null;
      const act = mixer.clipAction(clip);
      if (once) { act.setLoop(THREE.LoopOnce, 1); act.clampWhenFinished = true; }
      else      { act.setLoop(THREE.LoopRepeat, Infinity); }
      return act;
    };
    return {
      idle:   make(c.idle,   false),
      walk:   make(c.walk,   false),
      run:    make(c.run,    false),
      attack: make(c.attack, true),
      death:  make(c.death,  true),
    };
  }

  // Attach the rigged model to a boss-rank actor. No-op (procedural fallback) if
  // the model isn't loaded yet, it's already attached, or the pool cap is hit.
  _attachBossModel(actor) {
    if (!this._bossModelReady || !actor || actor.bossModel) return false;
    const s = this._species[actor.species];
    if (!s) return false;
    const slot = this._acquireBossSlot();
    if (!slot) return false;
    slot.actor = actor;
    slot.current = null;
    slot.animAcc = 0;
    slot.mixer.stopAllAction();
    // Boss/mini-boss scale is FIXED (not wave-scaled), so size the model ONCE.
    const targetH = Math.max(0.5, this._speciesBodyTopY(s) * actor.scale);
    slot.modelScale = targetH / (this._bossSrcH || 14.7);
    slot.root.scale.setScalar(slot.modelScale);
    slot.root.visible = false;   // shown + positioned by _updateBossModels once in range
    this._bossModelActive++;
    actor.bossModel = slot;
    return true;
  }

  // Return a slot to the pool (kept in-scene but hidden for cheap reuse). Clears
  // the actor's back-reference so its procedural body renders again if revived.
  _releaseBossSlot(slot) {
    if (!slot) return;
    const actor = slot.actor;
    if (actor && actor.bossModel === slot) actor.bossModel = null;
    slot.actor = null;
    slot.current = null;
    try { slot.mixer.stopAllAction(); } catch (e) { /* mixer torn down */ }
    if (slot.root) slot.root.visible = false;
    if (slot.inUse) { slot.inUse = false; this._bossModelActive = Math.max(0, this._bossModelActive - 1); }
  }

  // Per-frame (once): keep each live boss model glued to its actor, drive its
  // animation by state, advance its mixer, and run the spawn/cull/death lifecycle.
  // Allocation-free; iterates only the few pooled slots.
  //
  // A54 LOD (the ~5× boss population can mean ~10 rigged skinned units): the real
  // cost is CPU skinning driven by mixer.update, so we tier it by distance —
  //   • FAR (beyond cull): hidden AND mixer.update SKIPPED (frozen). Dominant win.
  //   • MID (full..cull):  visible, mixer throttled to every Nth frame (staggered).
  //   • NEAR (≤ full):     visible, mixer at FULL frame rate (the nearest few).
  // A hard cap (BOSS_ANIM_FULL_MAX) bounds the per-frame full-rate updates even if
  // the player is swarmed; extra near bosses fall back to the throttled path so the
  // worst case stays bounded. Dying bosses always animate full-rate while visible
  // so the death clip resolves crisply. Accumulated dt (capped) keeps throttled /
  // un-frozen mixers playing at the correct speed without fast-forwarding.
  _updateBossModels(dt) {
    if (!this._bossModelReady && this._bossModelPool.length === 0) return;
    // Lazy attach: covers a unit promoted on the exact frame the load completed,
    // or any tracked boss-rank unit still missing its model (pool had no free slot
    // earlier). Iterates the (small) live boss + mini-boss arrays.
    if (this._bossModelReady) {
      const bosses = this._bosses;
      for (let i = 0; i < bosses.length; i++) {
        const b = bosses[i];
        if (b && !b.bossModel && b.state !== 'dead' && b.state !== 'dying') this._attachBossModel(b);
      }
      const minis = this._miniBosses;
      for (let i = 0; i < minis.length; i++) {
        const m = minis[i];
        if (m && !m.bossModel && m.state !== 'dead' && m.state !== 'dying') this._attachBossModel(m);
      }
    }
    const pool = this._bossModelPool;
    const px = this._lastPlayerPos.x, pz = this._lastPlayerPos.z;
    const cull2 = this._bossCull2;
    const full2 = this._bossAnimFull2;
    const frame = this._frame;
    let fullBudget = BOSS_ANIM_FULL_MAX;   // remaining full-rate mixer updates this frame
    for (let i = 0; i < pool.length; i++) {
      const slot = pool[i];
      if (!slot.inUse) continue;
      const actor = slot.actor;
      // Stale slot (actor cleared / re-pointed) or corpse handoff reached → release.
      if (!actor || actor.bossModel !== slot || actor.state === 'dead') { this._releaseBossSlot(slot); continue; }
      const dx = actor.position.x - px, dz = actor.position.z - pz;
      const d2 = dx * dx + dz * dz;
      // Accumulate elapsed time so a throttled / just-un-frozen mixer plays at the
      // right speed; cap it so a long off-screen spell can't fast-forward a big step.
      slot.animAcc += dt;
      if (slot.animAcc > BOSS_ANIM_ACC_CAP) slot.animAcc = BOSS_ANIM_ACC_CAP;

      // FAR → FREEZE: hide + skip mixer.update entirely (the dominant CPU saving).
      // The model stays attached so it resumes instantly when the player nears.
      if (d2 > cull2) {
        if (slot.root.visible) slot.root.visible = false;
        continue;
      }

      // Visible: glue the model to its actor's transform.
      slot.root.visible = true;
      const gy = actor.spec.flying ? this.terrainSampler(actor.position.x, actor.position.z) : actor.position.y;
      slot.root.position.set(actor.position.x, gy - this._bossSrcMinY * slot.modelScale, actor.position.z);
      slot.root.rotation.y = actor.yaw + BOSS_MODEL_YAW;
      this._driveBossAnim(slot, actor);

      // NEAR (or dying) → full rate, bounded by the per-frame budget; otherwise
      // throttle to every Nth frame, staggered by slot index so the far herd's
      // mixers don't all tick on the same frame.
      const dying = actor.state === 'dying';
      if ((dying || d2 <= full2) && fullBudget > 0) {
        fullBudget--;
        slot.mixer.update(slot.animAcc); slot.animAcc = 0;
      } else if (((frame + i) % BOSS_FAR_ANIM_EVERY) === 0) {
        slot.mixer.update(slot.animAcc); slot.animAcc = 0;
      }
    }
  }

  // State → clip selection for one boss model. Priorities: dying→death (once),
  // attacking→attack (retriggers per swing via crossfade reset), else run/walk/idle
  // by horizontal speed. Smooth crossfades; no per-frame allocation.
  _driveBossAnim(slot, actor) {
    const A = slot.actions;
    if (actor.state === 'dying') {
      if (A.death && slot.current !== A.death) this._bossCrossfade(slot, A.death, BOSS_XFADE_FAST);
      return;
    }
    // Boss bites in the 'attack' state; the mini-boss bites/charges in its melee
    // execute phase (mbState 2, charge/slam) — both read as an attack swing.
    const attacking = (actor.state === 'attack') ||
      (actor.miniBoss && actor.mbState === 2 && (actor.mbKind === 'charge' || actor.mbKind === 'slam'));
    if (attacking && A.attack) {
      if (slot.current !== A.attack) this._bossCrossfade(slot, A.attack, BOSS_XFADE_FAST);   // (re)start the swing
      return;
    }
    const sp = Math.sqrt(actor.velocity.x * actor.velocity.x + actor.velocity.z * actor.velocity.z);
    const maxSp = actor.spec.speed || 6;
    let want;
    if (sp > maxSp * BOSS_RUN_FRAC && A.run) want = A.run;
    else if (sp > BOSS_MOVE_EPS && A.walk) want = A.walk;
    else want = A.idle || A.walk || A.run || A.attack;
    if (want && slot.current !== want) this._bossCrossfade(slot, want, BOSS_XFADE);
  }

  // Crossfade slot.current → `to`. `to` is reset to frame 0 so one-shot clips
  // (attack/death) replay cleanly; the standard mixer crossFade smooths the blend.
  _bossCrossfade(slot, to, dur) {
    if (!to) return;
    const from = slot.current;
    if (from === to) return;
    to.enabled = true;
    to.setEffectiveTimeScale(1);
    to.setEffectiveWeight(1);
    to.reset();
    to.play();
    if (from) from.crossFadeTo(to, dur, false);
    else to.fadeIn(dur);
    slot.current = to;
  }

  // Tear down everything this faction owns: rigged boss models + mixers, then the
  // procedural instanced meshes, corpses, projectiles, shared materials/textures.
  // Safe to call once; all steps guarded. (Clones SHARE the proto's geometry +
  // materials via SkeletonUtils.clone, so those are disposed ONCE off the proto.)
  dispose() {
    const pool = this._bossModelPool || [];
    for (let i = 0; i < pool.length; i++) {
      const slot = pool[i];
      if (!slot) continue;
      try { slot.mixer.stopAllAction(); } catch (e) { /* ignore */ }
      try { if (slot.root) slot.mixer.uncacheRoot(slot.root); } catch (e) { /* ignore */ }
      if (slot.root && slot.root.parent) slot.root.parent.remove(slot.root);
      slot.root = null; slot.actor = null; slot.current = null; slot.inUse = false;
    }
    this._bossModelPool = [];
    this._bossModelActive = 0;
    // Dispose the shared template's GPU resources ONCE (clones reference these).
    if (this._bossProto) {
      this._bossProto.traverse((o) => {
        if (o.geometry && typeof o.geometry.dispose === 'function') o.geometry.dispose();
        const m = o.material;
        if (Array.isArray(m)) m.forEach((mm) => this._disposeMaterial(mm));
        else if (m) this._disposeMaterial(m);
      });
      if (this._bossProto.parent) this._bossProto.parent.remove(this._bossProto);
      this._bossProto = null;
    }
    this._bossClips = null;
    this._bossModelReady = false;
    this._bosses = [];
    this._miniBosses = [];
    for (const a of this.actors) a.bossModel = null;
    // Procedural assets.
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (!s) continue;
      const meshes = [s.staticMesh, s.detailMesh];
      if (s.legs) { meshes.push(s.legs.thighMesh, s.legs.shinMesh); }
      for (const m of s.limbMeshes || []) meshes.push(m);
      for (const m of meshes) {
        if (!m) continue;
        if (m.parent) m.parent.remove(m);
        if (m.geometry && typeof m.geometry.dispose === 'function') m.geometry.dispose();
      }
      if (s.corpses && typeof s.corpses.dispose === 'function') { try { s.corpses.dispose(); } catch (e) { /* ignore */ } }
    }
    this._species = {};
    if (this._blobMesh) {
      if (this._blobMesh.parent) this._blobMesh.parent.remove(this._blobMesh);
      if (this._blobMesh.geometry) this._blobMesh.geometry.dispose();
      if (this._blobMesh.material) this._disposeMaterial(this._blobMesh.material);
      this._blobMesh = null;
    }
    if (this._blobTex && typeof this._blobTex.dispose === 'function') this._blobTex.dispose();
    if (this._projectiles && typeof this._projectiles.dispose === 'function') { try { this._projectiles.dispose(); } catch (e) { /* ignore */ } }
    for (const mat of [this._matSolid, this._matWing, this._matDetail, this._corpseMat]) this._disposeMaterial(mat);
  }

  _disposeMaterial(m) {
    if (!m || typeof m.dispose !== 'function') return;
    for (const k in m) { const v = m[k]; if (v && v.isTexture && typeof v.dispose === 'function') v.dispose(); }
    m.dispose();
  }

  _markAllDirty() {
    for (const id of SPECIES_ORDER) {
      const s = this._species[id];
      if (!s || !s._dirty) continue;     // skip species with no writes this frame
      s.staticMesh.instanceMatrix.needsUpdate = true;
      if (s.flashAttr) s.flashAttr.needsUpdate = true;
      if (s.detailMesh) {
        s.detailMesh.instanceMatrix.needsUpdate = true;
        if (s.detailFlash) s.detailFlash.needsUpdate = true;
      }
      if (s.legs) {
        s.legs.thighMesh.instanceMatrix.needsUpdate = true;
        s.legs.shinMesh.instanceMatrix.needsUpdate = true;
      }
      const limbs = s.limbMeshes;
      for (let i = 0, n = limbs.length; i < n; i++) {
        limbs[i].instanceMatrix.needsUpdate = true;
      }
    }
  }
}

export default DinosaurHorde;
