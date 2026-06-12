import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as skeletonClone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import qualityManager from '../engine/quality.js';
import { applyEntityShader, applyEmissivePulse, CorpsePool, makeBlobTexture, EnemyProjectiles, losClear } from '../engine/effects.js';

const FLASH_TIME = 0.15;     // damage emissive flash duration (s)
const FLINCH_TIME = 0.18;    // stagger duration (s)
const RECOIL_TIME = 0.22;    // firing-recoil settle duration (s)
const CORPSE_CAP_ROBOT = 6;  // persistent wrecks per variant (~18 total)
const CORPSE_LIFE = 18;      // seconds before a corpse fades out + frees its slot

// The soft radial blob-shadow texture builder is shared from the FX module
// (one copy for all factions): see makeBlobTexture in engine/effects.js.

/**
 * Robot Legion module for "Kurukshetra: Dinosaur Yuddha".
 *
 * Spawns a procedural army of three humanoid robot variants — Sentry (chrome
 * standard), Heavy Mech (bulky armored), and Recon Walker (slim agile) —
 * onto the existing battlefield alongside the dinosaurs and aliens.
 *
 * Everything is built from THREE primitives (Box / Sphere / Cylinder / Cone)
 * plus a tiny inline merge helper. No GLTF, PNG, MP3 — the whole module is
 * self-contained so the bundle can ship inside a Capacitor APK.
 *
 * Rendering is heavily instanced. Per variant we keep:
 *   - one InstancedMesh for the merged static body (head + torso, etc.)
 *   - optionally one InstancedMesh for accent trim (brass pads / gold plate)
 *   - one InstancedMesh for the emissive glow piece (visor / core / optic)
 *   - one InstancedMesh for both legs (count * 2 instances, two slots/actor)
 *   - one InstancedMesh for both arms (count * 2 instances, two slots/actor)
 * giving ~4–5 meshes per variant × 3 variants = ~14 total. Per-frame matrix
 * composition is fully allocation-free (scratch Matrix4 / Quaternion / Vec3).
 *
 * Important hit-sphere note: each robot's target sphere is positioned at the
 * BODY CENTER (chest height), not at the feet — the alien module had a bug
 * where the hit sphere sat at ground level so bullets aimed at the body
 * flew over it. We fix that here by allocating a fresh Vector3 per target
 * and refreshing it each `update()` to `actor.position + (0, aimOffsetY, 0)`.
 */

// ============================================================
// Tiny seeded RNG (mulberry32) — deterministic, no deps.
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
// Inline geometry merge — replaces BufferGeometryUtils so this
// file has zero deps beyond the bare 'three' import.
// ============================================================
function mergeGeoms(geoms) {
  let posCount = 0;
  let indexCount = 0;
  let hasNormal = true;
  for (const g of geoms) {
    posCount += g.attributes.position.count;
    if (!g.attributes.normal) hasNormal = false;
    indexCount += g.index ? g.index.count : g.attributes.position.count;
  }
  const positions = new Float32Array(posCount * 3);
  const normals   = hasNormal ? new Float32Array(posCount * 3) : null;
  const IndexArr  = posCount < 65536 ? Uint16Array : Uint32Array;
  const indices   = new IndexArr(indexCount);

  let vOff = 0;
  let iOff = 0;
  for (const g of geoms) {
    const pos = g.attributes.position.array;
    const cnt = g.attributes.position.count;
    positions.set(pos, vOff * 3);
    if (hasNormal) normals.set(g.attributes.normal.array, vOff * 3);
    if (g.index) {
      const arr = g.index.array;
      for (let i = 0; i < arr.length; i++) indices[iOff + i] = arr[i] + vOff;
      iOff += arr.length;
    } else {
      for (let i = 0; i < cnt; i++) indices[iOff + i] = i + vOff;
      iOff += cnt;
    }
    vOff += cnt;
  }

  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  if (hasNormal) out.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  out.setIndex(new THREE.BufferAttribute(indices, 1));
  for (const g of geoms) g.dispose();
  return out;
}

// Segmented mechanical limbs (thigh/upper + joint + shin/forearm + boxy
// foot/fist). Pivot stays at the hip/shoulder (y=0), extending to y=-length —
// so the existing single-axis limb swing animation is unchanged.
function buildMechLeg(radius, length) {
  const thigh = new THREE.CylinderGeometry(radius, radius * 0.82, length * 0.5, 6);
  thigh.translate(0, -length * 0.25, 0);
  const knee = new THREE.SphereGeometry(radius * 0.9, 6, 4);   // low-poly joint
  knee.translate(0, -length * 0.5, 0);
  const shin = new THREE.CylinderGeometry(radius * 0.7, radius * 0.55, length * 0.5, 6);
  shin.translate(0, -length * 0.76, 0);
  const foot = new THREE.BoxGeometry(radius * 2.2, radius * 0.9, radius * 3.4);
  foot.translate(0, -length + radius * 0.35, radius * 0.6);
  return mergeGeoms([thigh, knee, shin, foot]);
}

function buildMechArm(radius, length) {
  const upper = new THREE.CylinderGeometry(radius, radius * 0.85, length * 0.5, 5);
  upper.translate(0, -length * 0.25, 0);
  const elbow = new THREE.SphereGeometry(radius * 1.0, 6, 4);  // low-poly joint
  elbow.translate(0, -length * 0.5, 0);
  const fore = new THREE.CylinderGeometry(radius * 0.72, radius * 0.6, length * 0.5, 5);
  fore.translate(0, -length * 0.76, 0);
  const fist = new THREE.BoxGeometry(radius * 2.0, radius * 2.0, radius * 2.4);
  fist.translate(0, -length, 0);
  return mergeGeoms([upper, elbow, fore, fist]);
}

// Cheaper single-segment limbs used at LOW tier (no joint, fewer verts).
function buildSimpleLeg(radius, length) {
  const shaft = new THREE.CylinderGeometry(radius * 0.95, radius * 0.7, length, 5);
  shaft.translate(0, -length * 0.5, 0);
  const foot = new THREE.BoxGeometry(radius * 2.0, radius * 0.8, radius * 2.8);
  foot.translate(0, -length + radius * 0.3, radius * 0.4);
  return mergeGeoms([shaft, foot]);
}

function buildSimpleArm(radius, length) {
  const shaft = new THREE.CylinderGeometry(radius * 0.9, radius * 0.7, length, 5);
  shaft.translate(0, -length * 0.5, 0);
  const fist = new THREE.BoxGeometry(radius * 1.8, radius * 1.8, radius * 2.0);
  fist.translate(0, -length, 0);
  return mergeGeoms([shaft, fist]);
}

// ============================================================
// ARTICULATED limb segments (HIGH/ULTRA). Each segment PIVOTS at y=0 (its own
// joint) and extends DOWN to y=-len, so a hierarchical compose
//   actor → thigh(hip) → shin(knee)   /   upper(shoulder) → forearm(elbow)
// rotates each piece about its joint. This gives true hydraulic knee/elbow flex
// and a planted foot (the stance leg can keep its foot down while the hip and
// knee carry the body forward). `hi` adds the finest greebles (pistons, plates,
// toe/heel) — callers gate it to HIGH/ULTRA so MEDIUM/LOW never pay for it.
// ============================================================
function buildMechThigh(radius, len, hi) {
  const parts = [];
  const hip = new THREE.SphereGeometry(radius * 1.15, hi ? 8 : 6, hi ? 6 : 4);
  hip.scale(1.0, 0.92, 1.0); parts.push(hip);                       // hip ball joint
  const thigh = new THREE.CylinderGeometry(radius * 0.95, radius * 0.78, len, hi ? 8 : 6);
  thigh.translate(0, -len * 0.5, 0); parts.push(thigh);
  const plate = new THREE.BoxGeometry(radius * 0.55, len * 0.62, radius * 1.7);
  plate.translate(radius * 0.85, -len * 0.42, 0); parts.push(plate); // outer armor panel
  const knee = new THREE.SphereGeometry(radius * 0.92, hi ? 8 : 6, hi ? 5 : 4);
  knee.translate(0, -len, 0); parts.push(knee);                     // knee actuator
  if (hi) {
    const pist = new THREE.CylinderGeometry(radius * 0.2, radius * 0.2, len * 0.72, 6);
    pist.translate(0, -len * 0.5, radius * 0.78); parts.push(pist); // hydraulic piston
    const cap = new THREE.BoxGeometry(radius * 0.6, radius * 0.42, radius * 0.6);
    cap.translate(0, -len * 0.12, radius * 0.78); parts.push(cap);  // piston mount
  }
  return mergeGeoms(parts);
}

function buildMechShin(radius, len, hi) {
  const parts = [];
  const shin = new THREE.CylinderGeometry(radius * 0.8, radius * 0.58, len, hi ? 8 : 6);
  shin.translate(0, -len * 0.5, 0); parts.push(shin);
  const ankle = new THREE.SphereGeometry(radius * 0.62, 6, 4);
  ankle.translate(0, -len, 0); parts.push(ankle);
  const foot = new THREE.BoxGeometry(radius * 2.2, radius * 0.9, radius * 3.5);
  foot.translate(0, -len + radius * 0.4, radius * 0.7); parts.push(foot);
  if (hi) {
    const toe = new THREE.BoxGeometry(radius * 1.9, radius * 0.55, radius * 1.1);
    toe.translate(0, -len + radius * 0.22, radius * 2.0); parts.push(toe);
    const heel = new THREE.BoxGeometry(radius * 1.55, radius * 0.6, radius * 0.9);
    heel.translate(0, -len + radius * 0.34, -radius * 0.7); parts.push(heel);
    const guard = new THREE.BoxGeometry(radius * 1.4, len * 0.5, radius * 0.4);
    guard.translate(0, -len * 0.4, radius * 0.66); parts.push(guard); // shin guard plate
  }
  return mergeGeoms(parts);
}

function buildMechUpperArm(radius, len, hi) {
  const parts = [];
  const sh = new THREE.SphereGeometry(radius * 1.2, hi ? 8 : 6, hi ? 6 : 4);
  sh.scale(1.1, 0.95, 1.1); parts.push(sh);                        // shoulder joint
  const up = new THREE.CylinderGeometry(radius * 0.92, radius * 0.78, len, hi ? 7 : 5);
  up.translate(0, -len * 0.5, 0); parts.push(up);
  const elbow = new THREE.SphereGeometry(radius * 0.85, 6, 4);
  elbow.translate(0, -len, 0); parts.push(elbow);                  // elbow joint
  if (hi) {
    const pad = new THREE.BoxGeometry(radius * 1.0, len * 0.5, radius * 1.15);
    pad.translate(radius * 0.5, -len * 0.32, 0); parts.push(pad);  // bicep armor
  }
  return mergeGeoms(parts);
}

function buildMechForearm(radius, len, hi) {
  const parts = [];
  const fore = new THREE.CylinderGeometry(radius * 0.84, radius * 0.64, len, hi ? 7 : 5);
  fore.translate(0, -len * 0.5, 0); parts.push(fore);
  const fist = new THREE.BoxGeometry(radius * 2.0, radius * 1.9, radius * 2.3);
  fist.translate(0, -len - radius * 0.3, radius * 0.1); parts.push(fist);
  if (hi) {
    const knuck = new THREE.BoxGeometry(radius * 2.0, radius * 0.5, radius * 0.75);
    knuck.translate(0, -len - radius * 0.3, radius * 1.2); parts.push(knuck); // knuckle guard
    const vent = new THREE.BoxGeometry(radius * 1.2, len * 0.42, radius * 0.3);
    vent.translate(0, -len * 0.42, radius * 0.66); parts.push(vent);          // forearm vent
  }
  return mergeGeoms(parts);
}

// Greeble cluster: small mechanical bits (bolts, louvers, micro-panels) merged
// onto a body. `cx/cy/cz` = cluster center, `w/h/dp` = bounding box it fills.
// Cheap, additive detail; callers gate the call by tier so LOW stays bare.
function buildGreebles(cx, cy, cz, w, h, dp, hi) {
  const parts = [];
  const louver = new THREE.BoxGeometry(w * 0.9, h * 0.12, dp * 0.5);
  louver.translate(cx, cy + h * 0.18, cz); parts.push(louver);
  const louver2 = new THREE.BoxGeometry(w * 0.9, h * 0.12, dp * 0.5);
  louver2.translate(cx, cy - h * 0.12, cz); parts.push(louver2);
  if (hi) {
    const boltL = new THREE.BoxGeometry(w * 0.1, h * 0.1, dp * 0.6);
    boltL.translate(cx - w * 0.42, cy, cz); parts.push(boltL);
    const boltR = new THREE.BoxGeometry(w * 0.1, h * 0.1, dp * 0.6);
    boltR.translate(cx + w * 0.42, cy, cz); parts.push(boltR);
    const seam = new THREE.BoxGeometry(w * 0.06, h * 0.95, dp * 0.55);
    seam.translate(cx, cy + h * 0.02, cz); parts.push(seam);
  }
  return mergeGeoms(parts);
}

// ============================================================
// Variant IDs + tunables.
// ============================================================
const V_SENTRY  = 0;
const V_HEAVY   = 1;
const V_RECON   = 2;
const V_BRUISER = 3;   // Shielded Bruiser — tanky melee mech with frontal armor

// Elite "Juggernaut" champions — a few oversized, armored, glowing-core Heavy
// Mechs carved out of the normal population (NO extra spawn count / main.js).
const JUGGER_VARIANT = V_HEAVY;
const JUGGER_COUNT   = 3;
const JUGGER_HP_MUL  = 4;
const JUGGER_DMG_MUL = 1.8;
const JUGGER_SCALE   = 1.7;

// Escalating wave boss — a "Titan-Mech" promoted from a Heavy. The population was
// raised ~5×: up to BOSS_MAX bosses live AT ONCE (was ≤1) and a boss-promotion
// wave now fires ~5× more often (every wave vs. every 5th), topping the arena up
// toward BOSS_MAX a few at a time. Each boss is an independent actor (own
// HP/aura/model), all carved from DEAD legion units so the headcount never grows.
const BOSS_EVERY    = 1;    // boss-promotion eligibility every wave (~5× more often; was 5)
const BOSS_MAX      = 5;    // concurrent Titan-Mech bosses (was ≤1 → ~5× population)
const BOSS_PROMOTE_PER_WAVE = 2;   // ramp toward BOSS_MAX a couple/eligible wave (smooth fill, no single-wave dump)
const BOSS_HP_MUL   = 5.5;  // halved (was 11): boss takes ~½ the bullets to kill, GLOBAL across all maps/waves (HP is fixed, not wave-scaled, so this holds at every level)
const BOSS_DMG_MUL  = 3;
const BOSS_SCALE    = 2.4;
const WAVE_HP_PER    = 0.06, WAVE_HP_CAP    = 0.6;   // +6%/wave, cap +60%
const WAVE_AGGRO_PER = 0.04, WAVE_AGGRO_CAP = 0.4;   // +4%/wave, cap +40%

// ------------------------------------------------------------------------------
// Combat-DEPTH roles — carved from the EXISTING legion by instance index (NO
// extra spawn count → no main.js change), like the Juggernaut champions. A
// minority of each chassis fields a special doctrine on top of the melee march:
// plasma GUNNERS + lobbing ARTILLERY (ranged), REPAIR drones (support), blinking
// recon (teleport), FABRICATORS (summon), and overloading kamikaze BOMBERS.
// ------------------------------------------------------------------------------
const ROLE_NONE = 0, ROLE_GUNNER = 1, ROLE_ARTILLERY = 2, ROLE_REPAIR = 3, ROLE_BLINK = 4, ROLE_BOMBER = 5, ROLE_FABRICATOR = 6;

// Escalating wave MINI-BOSS — an "Arc Warden" promoted from a Sentry/Recon. Like
// the bosses above, the population was raised ~5×: up to MINIBOSS_MAX live at once
// (was ≤1) and the promotion wave fires every wave (was every 3rd non-boss wave),
// topping up a few at a time. Multi-phase telegraphed specials: plasma volley →
// EMP slam → fabricate → charge. Carved from DEAD units → headcount unchanged.
const MINIBOSS_EVERY   = 1;   // mini-boss-promotion eligibility every wave (~5× more often; was 3)
const MINIBOSS_MAX     = 5;   // concurrent Arc Warden mini-bosses (was ≤1 → ~5× population)
const MINIBOSS_PROMOTE_PER_WAVE = 2;   // ramp toward MINIBOSS_MAX a couple/eligible wave
const MINIBOSS_HP_MUL  = 5;  // halved (was 10): mini-boss takes ~½ the bullets to kill, GLOBAL across all maps/waves
const MINIBOSS_DMG_MUL = 2.2;
const MINIBOSS_SCALE   = 2.0;

// Per-variant paint liveries (instanceColor multipliers over the baked body
// color) — steel / gunmetal / rust / desert / faction tints. Picked at spawn so
// each chassis reads varied while keeping the variant's base identity.
const ROBOT_MORPHS = [
  // V_SENTRY (light steel: chrome / gunmetal / brass-wash / blued / rust)
  [[1.05, 1.06, 1.10], [0.74, 0.78, 0.86], [1.16, 1.02, 0.80], [0.80, 0.88, 1.08], [1.20, 0.76, 0.64]],
  // V_HEAVY (dark slate: std / rust / steel-blue / sand / charcoal)
  [[1.0, 1.0, 1.0], [1.26, 0.82, 0.64], [0.66, 0.74, 0.90], [1.14, 1.06, 0.76], [0.54, 0.56, 0.62]],
  // V_RECON (near-black: std / copper / cyan-sheen / crimson / blued)
  [[1.0, 1.0, 1.0], [1.36, 0.88, 0.64], [0.74, 1.04, 1.16], [1.16, 0.62, 0.62], [0.64, 0.66, 0.80]],
  // V_BRUISER (dark gunmetal: std / cold-steel / brass-wash / navy / oxide)
  [[1.0, 1.0, 1.0], [0.80, 0.88, 1.02], [1.14, 0.98, 0.78], [0.66, 0.74, 0.92], [1.06, 0.82, 0.66]],
];
const VARIANT_NAMES = ['sentry', 'heavy', 'recon', 'bruiser'];

// Geometry / behavior parameters per variant. All sizes in world units.
// `hipY` / `shoulderY` are actor-local heights of the limb pivots; the
// actor's `position` represents the FEET, so visible body pieces all live
// at +Y above the position.
const VARIANTS = [
  {
    id: V_SENTRY,
    name: 'sentry',
    ratio: 0.42,
    hp: 80,  damage: 8,  speed: 8,
    bodyRadius: 0.45,
    aimOffsetY: 0.9, targetRadius: 1.10,
    bobAmp: 0.035,
    gaitRate: 5.5,
    legSwingAmp: 0.55, armSwingAmp: 0.45,
    hipY: 0.85, shoulderY: 1.42,
    legLength: 0.85, legRadius: 0.10,
    armLength: 0.62, armRadius: 0.07,
    hipDX: 0.13, shoulderDX: 0.28,
    turnRate: 5.0,
    blobMul: 1.7,
    // Realistic-gait tunables (articulated HIGH/ULTRA + cheap body motion all tiers):
    kneeAmp: 0.95, kneeBase: 0.08, elbowBase: -0.48, elbowAmp: 0.26,
    swayAmp: 0.055, twistAmp: 0.10, aimBlend: 0.45, leanTurn: 0.11, leanAccel: 0.06, idleAmp: 1.0,
    // Round-2 weight/character tunables: footfall settle dip, hydraulic stride
    // snap (hold at stride extremes), knee fold snap, firing recoil, hit-rock,
    // and per-variant panel-seam cavity/density. All read with `?? default`.
    settleAmp: 0.030, gaitSnap: 0.16, kneeSnap: 0.18, recoilAmt: 0.13, hurtPitch: 0.11, cavity: 0.20, seam: 2.8,
  },
  {
    id: V_HEAVY,
    name: 'heavy',
    ratio: 0.21,
    hp: 280, damage: 16, speed: 5,
    bodyRadius: 0.85,
    aimOffsetY: 1.2, targetRadius: 1.60,
    bobAmp: 0.05,
    gaitRate: 3.5,
    legSwingAmp: 0.30, armSwingAmp: 0.26,
    hipY: 1.00, shoulderY: 2.00,
    legLength: 1.00, legRadius: 0.20,
    armLength: 0.95, armRadius: 0.16,
    hipDX: 0.32, shoulderDX: 0.58,
    turnRate: 2.5,
    blobMul: 2.1,
    // Ponderous heavy gait: shallow knees, heavy weight-shift, slow torso.
    kneeAmp: 0.55, kneeBase: 0.13, elbowBase: -0.38, elbowAmp: 0.14,
    swayAmp: 0.11, twistAmp: 0.07, aimBlend: 0.26, leanTurn: 0.06, leanAccel: 0.05, idleAmp: 1.2,
    // Ponderous: deep stomping settle, soft deliberate stride, near-rigid hit-rock,
    // big coarse armor panels with deep seam cavity. Heavy artillery → strong recoil.
    settleAmp: 0.052, gaitSnap: 0.12, kneeSnap: 0.06, recoilAmt: 0.17, hurtPitch: 0.07, cavity: 0.27, seam: 2.0,
  },
  {
    id: V_RECON,
    name: 'recon',
    ratio: 0.22,
    hp: 60,  damage: 6,  speed: 11,
    bodyRadius: 0.40,
    aimOffsetY: 0.8, targetRadius: 0.95,
    bobAmp: 0.030,
    gaitRate: 8.0,
    legSwingAmp: 0.72, armSwingAmp: 0.58,
    hipY: 0.78, shoulderY: 1.24,
    legLength: 0.78, legRadius: 0.07,
    armLength: 0.55, armRadius: 0.055,
    hipDX: 0.13, shoulderDX: 0.22,
    turnRate: 6.5,
    blobMul: 1.5,
    // Quick light recon: deep snappy knees, minimal sway, agile torso/aim.
    kneeAmp: 1.1, kneeBase: 0.06, elbowBase: -0.58, elbowAmp: 0.3,
    swayAmp: 0.04, twistAmp: 0.12, aimBlend: 0.55, leanTurn: 0.15, leanAccel: 0.08, idleAmp: 0.85,
    // Snappy scout: light quick settle, darting stride + crisp knee fold, jittery
    // hit-flinch, light recoil, fine dense panel seams (low cavity, glossier).
    settleAmp: 0.020, gaitSnap: 0.34, kneeSnap: 0.30, recoilAmt: 0.10, hurtPitch: 0.15, cavity: 0.17, seam: 3.4,
  },
  {
    id: V_BRUISER,
    name: 'bruiser',
    ratio: 0.15,                 // modest fraction of the legion
    hp: 240, damage: 14, speed: 4.5,
    frontArmor: 0.35,            // frontal hits deal only 35% — flank it!
    bodyRadius: 0.70,
    aimOffsetY: 1.15, targetRadius: 1.5,
    bobAmp: 0.045,
    gaitRate: 3.2,
    legSwingAmp: 0.28, armSwingAmp: 0.20,
    hipY: 1.00, shoulderY: 1.90,
    legLength: 1.00, legRadius: 0.18,
    armLength: 0.85, armRadius: 0.14,
    hipDX: 0.30, shoulderDX: 0.52,
    turnRate: 2.2,
    blobMul: 2.0,
    // Tank bruiser: braced shallow stride, big sway, near-rigid torso.
    kneeAmp: 0.5, kneeBase: 0.13, elbowBase: -0.34, elbowAmp: 0.12,
    swayAmp: 0.10, twistAmp: 0.05, aimBlend: 0.2, leanTurn: 0.05, leanAccel: 0.04, idleAmp: 1.1,
    // Braced tank: heavy planted settle, soft stride, barely flinches (shield up),
    // coarse riveted armor panels with deep seam cavity.
    settleAmp: 0.046, gaitSnap: 0.10, kneeSnap: 0.05, recoilAmt: 0.12, hurtPitch: 0.06, cavity: 0.27, seam: 2.1,
  },
];

const AGGRO_RADIUS      = 50;
const AI_CULL_DIST      = 220;
const ATTACK_COOLDOWN   = 1.4;

// --- Ranged-fire tuning (see aliens.js for the full rationale) ----------------
// Multiply every ranged fire INTERVAL by this so gunners/artillery/volleys fire
// ~10× LESS often. Melee/contact damage + movement are untouched.
const RANGED_FIRE_MUL = 10;
// Short recheck delay when an attacker has no line of sight (player behind cover)
// so the LOS test runs ~twice/sec per blocked unit, not every frame.
const LOS_RETRY = 0.5;
// Mini-boss "Arc Warden" ranged-volley cooldown (≈10× its natural re-volley gap);
// melee specials (charge/slam) keep their cadence.
const MINIBOSS_VOLLEY_CD = 5.5 * RANGED_FIRE_MUL;
const DYING_DURATION    = 1.2;
const SPAWN_AVOID_R     = 64;   // keep initial spawns OUTSIDE AGGRO_RADIUS (50) so the
                                // legion can't spawn on top of / point-blank to the player
                                // and open fire the instant the battle starts (was 30).
const MAX_DAMAGE_DIST   = 220;
const ROAR_DEATH_CHANCE = 0.06;

// ============================================================
// HYBRID boss visual — a rigged/animated glTF (three.js RobotExpressive, CC0,
// skinned) drives ONLY the Titan-Mech BOSS + Arc Warden MINI-BOSS. Grunts and
// elites stay 100% procedural. The model is purely cosmetic: every hit-sphere,
// HP, damage, kill-count, aura and the melee straight-chase all stay on the
// existing actor logic — the clone just visualizes that actor each frame.
//
// Loaded ONCE; per active boss-rank unit we SkeletonUtils.clone it with its own
// AnimationMixer + cached actions. The boss population is now ~5× (up to BOSS_MAX
// bosses + MINIBOSS_MAX mini-bosses live at once → up to ~10 skinned mechs), so an
// animation LOD (see BOSS_ANIM_*) keeps A54 affordable: only the nearest visible
// mechs re-skin every frame; far ones throttle; off-screen ones freeze. Until the
// asset loads / if it fails we fall back to the procedural boss and never touch
// the model path.
// ============================================================
const BOSS_MODEL_URL = '/models/boss-robot.glb';
// Clip suffixes (matched via clip.name.endsWith(...)) → logical anim states.
const BOSS_CLIP_IDLE   = 'Idle';
const BOSS_CLIP_WALK   = 'Walking';
const BOSS_CLIP_RUN    = 'Running';
const BOSS_CLIP_ATTACK = 'Punch';
const BOSS_CLIP_DEATH  = 'Death';
// Local silhouette height (actor-space, BEFORE sizeVar/propH) of each procedural
// variant, so the model is scaled to MATCH the boss it replaces:
//   Heavy → Titan-Mech boss;  Sentry/Recon → Arc Warden mini-boss.
// (Tuned to the baked head-top of each chassis; tweak if the model reads tall/short.)
const BOSS_BODY_LOCAL_HEIGHT = [1.86, 2.70, 1.70, 1.95];   // [sentry, heavy, recon, bruiser]
const BOSS_MODEL_FADE  = 0.18;   // crossfade between locomotion states (s)
const BOSS_MODEL_YAW   = 0;      // model +Z forward matches actor forward; set Math.PI if it faces away
const BOSS_RUN_FRAC    = 0.55;   // ground speed > spec.speed*frac → Running, else Walking
const BOSS_WALK_MIN    = 0.6;    // ground speed > this (world u/s) → at least Walking, else Idle

// Boss-model clone POOL cap. Covers the new max (BOSS_MAX + MINIBOSS_MAX ≈ 10)
// with headroom; if ever exceeded, extra boss-rank actors simply render
// procedurally (guarded — never crashes, never leaks). Clones are created lazily
// and disposed the frame their actor dies (see _ensureBossUnit / _syncBossModels).
const BOSS_MODEL_MAX = 12;
// Hard ceiling on live skinned glTF boss clones AFTER the map boss-scale is applied
// (Kurukshetra runs a 10× boss population). Beyond this, extra boss-rank actors
// still spawn + fight but render PROCEDURALLY, so a huge arena degrades gracefully
// instead of exhausting A54 GPU memory with hundreds of skinned meshes.
const BOSS_MODEL_CEIL = 32;
// --- A54 boss-model animation LOD ---------------------------------------------
// CPU skinning (mixer.update → bone matrix recompute) on ~10 skinned mechs every
// frame is the dominant cost of a multi-boss arena. So per frame we only FULLY
// animate the NEAREST few VISIBLE bosses, THROTTLE other visible ones (advance
// their mixer every Nth frame with accumulated dt), and FREEZE off-screen /
// distance-culled ones (skip mixer.update entirely). Transforms (move + face)
// still update every frame while visible — only the expensive skinning is LOD'd,
// so far bosses still slide/turn smoothly, they just don't re-skin every frame.
const BOSS_ANIM_FULL_BUDGET = 3;   // nearest N *visible* bosses get a per-frame mixer.update
const BOSS_FAR_THROTTLE     = 3;   // other visible bosses advance their mixer every Nth frame (staggered)

// Shared axis constants (do NOT mutate — setFromAxisAngle only reads them).
const _Y_AXIS = new THREE.Vector3(0, 1, 0);
const _X_AXIS = new THREE.Vector3(1, 0, 0);
const _Z_AXIS = new THREE.Vector3(0, 0, 1);

// ============================================================
// RobotLegion
// ============================================================
export class RobotLegion {
  constructor(scene, opts = {}) {
    if (!scene) throw new Error('RobotLegion: scene is required');
    if (typeof opts.terrainSampler !== 'function') {
      throw new Error('RobotLegion: opts.terrainSampler(x,z) is required');
    }

    this.scene           = scene;
    this.terrainSampler  = opts.terrainSampler;
    this.obstacleSampler = typeof opts.obstacleSampler === 'function'
      ? opts.obstacleSampler
      : null;
    this.worldHalfSize   = opts.worldHalfSize ?? 480;
    this.count           = Math.max(0, (opts.count | 0) || 260);
    this.audio           = opts.audio || null;
    this.seed            = (opts.seed | 0) || 7777;

    // HYBRID-BOSS POPULATION SCALE — map-gated by main.js (10× on Kurukshetra, 1×
    // elsewhere). Scales the concurrent boss + mini-boss caps AND the per-wave
    // promotion ramp (so the bigger cap actually fills across the waves). The glTF
    // model pool is scaled too but clamped (BOSS_MODEL_CEIL) so the build stays
    // device-safe; the surplus boss-rank units render procedurally.
    const bossScale = Math.max(1, Math.round(opts.bossScale || 1));
    this._bossScale       = bossScale;
    this._bossMax         = BOSS_MAX * bossScale;
    this._miniBossMax     = MINIBOSS_MAX * bossScale;
    this._bossPerWave     = BOSS_PROMOTE_PER_WAVE * bossScale;
    this._miniBossPerWave = MINIBOSS_PROMOTE_PER_WAVE * bossScale;
    this._bossModelMax    = Math.min(BOSS_MODEL_MAX * bossScale, BOSS_MODEL_CEIL);

    this._rng = mulberry32(this.seed);

    // Reusable scratch — zero allocations in the hot per-frame loops.
    this._mActor  = new THREE.Matrix4();
    this._mUpper  = new THREE.Matrix4();   // upper body (torso/head/arms) — twist + aim ride this
    this._mThigh  = new THREE.Matrix4();   // intermediate joint matrix for articulated limb chains
    this._mLimb   = new THREE.Matrix4();
    this._mFinal  = new THREE.Matrix4();
    this._qActor  = new THREE.Quaternion();
    this._qYaw    = new THREE.Quaternion();
    this._qPitch  = new THREE.Quaternion();
    this._qLimb   = new THREE.Quaternion();
    this._qIdent  = new THREE.Quaternion();
    this._vPos    = new THREE.Vector3();
    this._vScale  = new THREE.Vector3();
    this._vOffset = new THREE.Vector3();
    this._oc      = new THREE.Vector3();
    this._oneScale  = new THREE.Vector3(1, 1, 1);
    this._zeroScale = new THREE.Vector3(0, 0, 0);
    this._zeroMat   = new THREE.Matrix4().makeScale(0, 0, 0);
    this._vDir      = new THREE.Vector3();
    this._vBlob     = new THREE.Vector3();
    this._lastPlayerPos = new THREE.Vector3();

    // Combat-feedback sink (optional) + live LOD caches (re-read each frame).
    this._fx = null;
    this._cull2 = 240 * 240;
    this._mid2 = 120 * 120;
    this._blobOn = true;
    this._time = 0;          // wall clock for idle servo motion
    const _tierNow = (qualityManager.params && qualityManager.params.tier) || 'medium';
    this._detailOn = _tierNow !== 'low';
    this._detailHi = _tierNow === 'high' || _tierNow === 'ultra';   // richer near-LOD detail (HIGH/ULTRA only)
    this._detailUltra = _tierNow === 'ultra';   // heaviest geometry/shading extras gated to ULTRA only (HIGH stays lean)
    this._frame = 0;         // far-entity update throttle counter
    this._corpseFactor = -1; // last-applied corpse cap factor
    this._pulseMats = [];    // materials with an in-shader emissive pulse (optics/cores/visors)

    // Per-variant headcount (rounded, remainder distributed round-robin).
    this._countsByVariant = this._computeCounts(this.count);

    // Build geometry + InstancedMeshes for each variant.
    this._variantData = new Array(VARIANTS.length).fill(null);
    this._buildSentry();
    this._buildHeavy();
    this._buildRecon();
    this._buildBruiser();
    this._buildCorpses();

    // Spawn actors and slot them into the InstancedMesh instance grid.
    this._actors = [];
    this._spawnInitial();
    this._aliveCount  = this._actors.length;
    this._killedCount = 0;
    this._bossKilledCount  = 0;   // boss-rank deaths (Titan-Mech boss + Arc Warden mini-boss)
    this._eliteKilledCount = 0;   // elite (Juggernaut) deaths

    // Build the stable target list used by the weapon module. Each
    // entry's `position` is a NEW Vector3 (not a ref to actor.position)
    // and is refreshed each `update()` to the body CENTER, not the feet.
    this._targets = [];

    // Internal wave progression (driven by spawnWave; no main.js needed).
    this._waveCount = 0;
    this._waveHpMul = 1;
    this._waveAggroMul = 1;
    this._bosses = [];          // live Titan-Mech bosses (≤ BOSS_MAX) — each its own actor/HP/aura/model
    this._miniBosses = [];      // live Arc Warden mini-bosses (≤ MINIBOSS_MAX) — each its own actor/HP/aura/model
    this._rs = 0; this._ry = 0; // scratch: role-requested desired speed / heading
    this._buildTargetCache();

    // One shared blob-shadow InstancedMesh under every robot.
    this._buildBlobShadows();

    // Pooled INCOMING fire (gunner plasma / artillery shells / mini-boss volleys).
    // ONE additive draw, own tier-trimmed cap, advanced once per frame from
    // update() with this faction's onPlayerDamage — so no main.js wiring needed.
    this._projectiles = new EnemyProjectiles(scene, { capacity: 30 });

    // HYBRID boss models: load the rigged glTF ONCE in the background. Until it
    // is ready (or if it fails) the boss + mini-boss render procedurally — the
    // model layer simply stays empty, so nothing here can block or crash spawns.
    this._disposed     = false;
    this._modelProto   = null;    // loaded scene graph to SkeletonUtils.clone from
    this._modelClips   = null;    // gltf.animations (resolved by name suffix per unit)
    this._modelReady   = false;   // true once the asset + bbox are available
    this._modelFailed  = false;   // true on load/parse error → procedural fallback
    this._modelHeight  = 1;       // natural (unscaled) model height, world units
    this._modelMinY    = 0;       // natural (unscaled) bbox floor → sit on ground
    this._bossUnits    = [];      // ≤ BOSS_MODEL_MAX live skinned units: { actor, root, mixer, actions, ... }
    this._loadBossModel();

    // Per-instance tint / battle-damage variation (seeded, one-time).
    this._applyVariation();

    // Initial pose so meshes appear correctly on frame 1 before update().
    for (const a of this._actors) this._composeActor(a, true, false);
    this._markAllDirty();
  }

  _computeCounts(total) {
    const counts = new Array(VARIANTS.length).fill(0);
    let assigned = 0;
    for (let i = 0; i < VARIANTS.length; i++) {
      const c = Math.floor(total * VARIANTS[i].ratio);
      counts[i] = c;
      assigned += c;
    }
    let rem = total - assigned;
    let i = 0;
    while (rem > 0) {
      counts[i % counts.length] += 1;
      rem -= 1;
      i++;
    }
    return counts;
  }

  // ----------------------------------------------------------
  // Material + InstancedMesh helpers
  // ----------------------------------------------------------
  // Guarded enrich via the shared entity shader. If effects.js's applyEntityShader
  // is ever absent or its signature shifts under another lane, the plain
  // MeshStandardMaterial still renders — robots just lose the surface micro-detail.
  // Lane 4 may extend the `surface` mode set; we pass the robot panel mode (3) and
  // sensible opts, which any forward-compatible shader ignores if unrecognised.
  _entityShader(m, opts) {
    try {
      if (typeof applyEntityShader === 'function') applyEntityShader(m, opts);
    } catch (e) { /* shader enrich is optional; material still renders unshaded */ }
    return m;
  }

  _mat(color, opts = {}) {
    const m = new THREE.MeshStandardMaterial({
      color,
      metalness:         opts.metalness         ?? 0.7,
      roughness:         opts.roughness         ?? 0.4,
      emissive:          opts.emissive          ?? 0x000000,
      emissiveIntensity: opts.emissiveIntensity ?? 0,
    });
    if (opts.envMapIntensity != null) m.envMapIntensity = opts.envMapIntensity;
    if (opts.detail || opts.flash || opts.irid) {
      this._entityShader(m, {
        detail: !!opts.detail, detailHi: this._detailHi, detailUltra: this._detailUltra,
        detailFreq: opts.detailFreq ?? 1.8, detailAmp: opts.detailAmp ?? 0.1,
        roughVar: opts.roughVar ?? 0.13,   // brushed-metal / panel micro-breakup (MEDIUM+ only)
        flashColor: opts.flashColor || { r: 1.1, g: 0.7, b: 0.6 },
        rim: opts.rim || null,
        irid: opts.irid || null,           // tempered-steel oil-slick sheen (HIGH/ULTRA only)
        surface: opts.surface || 0,        // 3 = plated/panelled metal seams (MEDIUM+)
        // Per-variant panel character: deeper seam cavity on thick armor, finer
        // seam grid on light chassis. Both ride the existing shader (free ALU);
        // when unset the shader falls back to its surface-3 defaults.
        cavity: opts.cavity,               // panel-seam darkening depth (richer plated metal)
        seam: opts.seam,                   // panel-seam grid scale (panel density)
      });
    }
    return m;
  }

  _addFlash(mesh) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count), 1);
    a.setUsage(THREE.DynamicDrawUsage);
    mesh.geometry.setAttribute('aFlash', a);
    return a;
  }

  _addColor(mesh) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }

  _instanced(geom, mat, instanceCount) {
    if (instanceCount <= 0) return null;
    const im = new THREE.InstancedMesh(geom, mat, instanceCount);
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // Instances are spread across the whole battlefield; per-mesh frustum
    // culling would almost never trip and only adds overhead.
    im.frustumCulled = false;
    im.castShadow    = false;
    im.receiveShadow = false;
    for (let i = 0; i < instanceCount; i++) im.setMatrixAt(i, this._zeroMat);
    im.instanceMatrix.needsUpdate = true;
    this.scene.add(im);
    return im;
  }

  // ----------------------------------------------------------
  // Build the per-actor LIMB instanced meshes + animation metadata, shared by
  // all variants. At HIGH/ULTRA (this._detailHi) limbs are ARTICULATED: separate
  // thigh+shin and upper-arm+forearm meshes driven by a hip→knee / shoulder→elbow
  // matrix chain (true joint flex + foot-plant). At MEDIUM/LOW they stay the lean
  // single-segment swing (mech leg/arm at MEDIUM, simple shaft at LOW) — byte-for-
  // byte the old cost. Returns fields spread straight onto the variant data.
  //   limbMeshes : every per-actor limb InstancedMesh (each n*2 instances; [0..1]
  //                = left/right). Articulated → [thigh, shin, upper, fore];
  //                non-articulated → [legs, arms]. All loops iterate this list.
  // ----------------------------------------------------------
  _buildLimbs(def, n, bodyMat, mulLeg = 1, mulArm = 1) {
    const articulated = this._detailHi;
    let limbMeshes, thighLen = 0, upperLen = 0;
    if (articulated) {
      // Split lengths; ×1.04 so a slight rest-pose knee bend still reaches the floor.
      thighLen = def.legLength * 0.5 * 1.04;
      const shinLen = thighLen;
      upperLen = def.armLength * 0.5;
      const foreLen = upperLen;
      const thighMesh = this._instanced(buildMechThigh(def.legRadius * mulLeg, thighLen, true), bodyMat, n * 2);
      const shinMesh  = this._instanced(buildMechShin(def.legRadius * mulLeg, shinLen, true), bodyMat, n * 2);
      const upperMesh = this._instanced(buildMechUpperArm(def.armRadius * mulArm, upperLen, true), bodyMat, n * 2);
      const foreMesh  = this._instanced(buildMechForearm(def.armRadius * mulArm, foreLen, true), bodyMat, n * 2);
      limbMeshes = [thighMesh, shinMesh, upperMesh, foreMesh];
    } else {
      const legGeom = this._detailOn ? buildMechLeg(def.legRadius * mulLeg, def.legLength) : buildSimpleLeg(def.legRadius * mulLeg, def.legLength);
      const armGeom = this._detailOn ? buildMechArm(def.armRadius * mulArm, def.armLength) : buildSimpleArm(def.armRadius * mulArm, def.armLength);
      limbMeshes = [this._instanced(legGeom, bodyMat, n * 2), this._instanced(armGeom, bodyMat, n * 2)];
    }
    for (const m of limbMeshes) this._addColor(m);
    return {
      limbMeshes, articulated, thighLen, upperLen,
      legSlots: [
        { dx: -def.hipDX, dy: def.hipY, dz: 0, phase: 0,       sign: 1 },
        { dx:  def.hipDX, dy: def.hipY, dz: 0, phase: Math.PI, sign: 1 },
      ],
      // Arms swing opposite to corresponding leg (phase π offset).
      armSlots: [
        { dx: -def.shoulderDX, dy: def.shoulderY, dz: 0, phase: Math.PI, sign: 1 },
        { dx:  def.shoulderDX, dy: def.shoulderY, dz: 0, phase: 0,       sign: 1 },
      ],
    };
  }

  // ----------------------------------------------------------
  // Variant 0 — Sentry (chrome humanoid, ~1.8u tall)
  // ----------------------------------------------------------
  _buildSentry() {
    const def = VARIANTS[V_SENTRY];
    const n   = this._countsByVariant[V_SENTRY];
    if (n <= 0) return;

    const bodyMat = this._mat(0xaab0b6, { metalness: 0.93, roughness: 0.2, envMapIntensity: this._detailUltra ? 1.8 : 1.5, surface: 3, detail: this._detailOn, flash: true, cavity: def.cavity, seam: def.seam, rim: { strength: 0.18, r: 0.72, g: 0.85, b: 1.0, power: 3.0 },
      irid: this._detailHi ? { strength: 0.2, bands: 5.5, power: 3.2, r: 1.0, g: 1.0, b: 1.0, near: 58, far: 165 } : null });   // polished chrome rainbow sheen (ULTRA catches more sky IBL)
    const visorMat = this._mat(0x0a1a26, {
      metalness: 0.4, roughness: 0.14,
      emissive: 0x3ddfff, emissiveIntensity: 1.6,   // brighter cyan optic strip
    });
    applyEmissivePulse(visorMat, { speed: 2.4, amp: 0.22 });   // sensor optic breathing (in-shader)
    this._pulseMats.push(visorMat);

    // Body: torso block + shoulder yoke + spherical head, merged. The base set
    // is always present (so LOW still reads as a sentry); MEDIUM+ bolts on a
    // beveled chest plate + a shoulder weapon pod + a backpack, and HIGH/ULTRA
    // adds the finest greebles (antenna tip, panel louvers, collar actuators).
    const torso = new THREE.BoxGeometry(0.50, 0.62, 0.30);
    torso.translate(0, 1.16, 0);                     // y=0.85..1.47
    const yoke = new THREE.BoxGeometry(0.46, 0.16, 0.30);
    yoke.translate(0, 1.43, 0);
    const neck = new THREE.CylinderGeometry(0.08, 0.10, 0.08, 8);
    neck.translate(0, 1.53, 0);
    const head = new THREE.SphereGeometry(0.20, 12, 8);
    head.scale(1.0, 1.05, 0.95);
    head.translate(0, 1.62, 0);
    // Chest vent grille + head sensor antenna (mechanical detail).
    const vent = new THREE.BoxGeometry(0.30, 0.16, 0.04);
    vent.translate(0, 1.12, 0.16);
    const sensor = new THREE.BoxGeometry(0.04, 0.12, 0.04);
    sensor.translate(0.0, 1.80, 0.0);
    const body = [torso, yoke, neck, head, vent, sensor];
    if (this._detailOn) {
      const chestPlate = new THREE.BoxGeometry(0.46, 0.40, 0.06); chestPlate.translate(0, 1.22, 0.16); body.push(chestPlate);
      const collar = new THREE.BoxGeometry(0.30, 0.10, 0.26); collar.translate(0, 1.40, 0.04); body.push(collar);
      // Shoulder weapon pod (right) — a clear silhouette tell.
      const pod = new THREE.BoxGeometry(0.17, 0.18, 0.34); pod.translate(0.34, 1.45, 0.02); body.push(pod);
      const barrel = new THREE.CylinderGeometry(0.045, 0.045, 0.34, 7); barrel.rotateX(Math.PI / 2); barrel.translate(0.34, 1.45, 0.24); body.push(barrel);
      // Backpack / thruster block.
      const pack = new THREE.BoxGeometry(0.34, 0.42, 0.12); pack.translate(0, 1.20, -0.20); body.push(pack);
    }
    if (this._detailHi) {
      const tip = new THREE.SphereGeometry(0.035, 6, 5); tip.translate(0, 1.87, 0); body.push(tip);
      const jaw = new THREE.BoxGeometry(0.12, 0.05, 0.10); jaw.translate(0, 1.55, 0.16); body.push(jaw);
      body.push(buildGreebles(0, 1.02, 0.165, 0.30, 0.18, 0.05, true));   // lower-chest louvers
      body.push(buildGreebles(0, 1.18, -0.205, 0.30, 0.34, 0.10, true));  // backpack vents
      const exhaustL = new THREE.CylinderGeometry(0.04, 0.05, 0.16, 6); exhaustL.translate(-0.10, 1.46, -0.24); body.push(exhaustL);
      const exhaustR = new THREE.CylinderGeometry(0.04, 0.05, 0.16, 6); exhaustR.translate(0.10, 1.46, -0.24); body.push(exhaustR);
    }
    if (this._detailUltra) {
      // ULTRA-only micro-greebles merged into the SAME body mesh (zero new draw
      // calls; the extra verts exist only on ULTRA): beveled chest emblem, a thin
      // collar actuator bar, and shoulder-seam bolt rows for a crisp near silhouette.
      const emblem = new THREE.BoxGeometry(0.14, 0.14, 0.03); emblem.translate(0, 1.255, 0.205); body.push(emblem);
      const actuator = new THREE.CylinderGeometry(0.02, 0.02, 0.30, 6); actuator.rotateZ(Math.PI / 2); actuator.translate(0, 1.40, 0.13); body.push(actuator);
      body.push(buildGreebles(0.235, 1.30, 0.04, 0.10, 0.18, 0.06, true));   // right shoulder-seam bolts
      body.push(buildGreebles(-0.235, 1.30, 0.04, 0.10, 0.18, 0.06, true));  // left shoulder-seam bolts
    }
    const bodyGeom = mergeGeoms(body);

    // Visor strip across the front of the head (emissive cyan).
    const visorGeom = new THREE.BoxGeometry(0.30, 0.055, 0.05);
    visorGeom.translate(0, 1.62, 0.18);

    const bodyMesh  = this._instanced(bodyGeom,  bodyMat,  n);
    const visorMesh = this._instanced(visorGeom, visorMat, n);

    const flashAttr = this._addFlash(bodyMesh);
    this._addColor(bodyMesh);

    this._variantData[V_SENTRY] = {
      def, count: n,
      bodyMeshes: [bodyMesh, visorMesh],
      bodyDetail: [false, true],          // visor = small detail (drop at mid)
      flashAttr, opticIndex: 1,           // visor tracks the player
      ...this._buildLimbs(def, n, bodyMat),
    };
  }

  // ----------------------------------------------------------
  // Variant 1 — Heavy Mech (bulky armored, ~2.4u tall)
  // ----------------------------------------------------------
  _buildHeavy() {
    const def = VARIANTS[V_HEAVY];
    const n   = this._countsByVariant[V_HEAVY];
    if (n <= 0) return;

    const bodyMat = this._mat(0x4a5058, { metalness: 0.9, roughness: 0.3, envMapIntensity: this._detailUltra ? 1.75 : 1.45, surface: 3, detail: this._detailOn, flash: true, cavity: def.cavity, seam: def.seam, rim: { strength: 0.18, r: 0.72, g: 0.85, b: 1.0, power: 3.0 },
      irid: this._detailHi ? { strength: 0.14, bands: 4.0, power: 3.0, r: 0.82, g: 0.92, b: 1.12, near: 58, far: 165 } : null });   // heat-tempered steel-blue sheen (deep coarse armor seams)
    const brassMat = this._mat(0xb8860b, {
      metalness: 0.86, roughness: 0.26, envMapIntensity: 1.3,
      emissive: 0x4a3008, emissiveIntensity: 0.28,
    });
    const coreMat = this._mat(0xff6622, {
      metalness: 0.4, roughness: 0.24,
      emissive: 0xff5511, emissiveIntensity: 1.95,   // hotter reactor core
    });
    applyEmissivePulse(coreMat, { speed: 3.5, amp: 0.25 });   // reactor core throb (in-shader)
    this._pulseMats.push(coreMat);

    // Body: waist block, big chest, dome head — all merged. MEDIUM+ layers on
    // beveled armor plates, hip skirts, twin shoulder cannons + back exhaust
    // stacks (heavier silhouette); HIGH/ULTRA adds radiator louvers + bolt rows.
    const waist = new THREE.BoxGeometry(0.85, 0.40, 0.55);
    waist.translate(0, 1.20, 0);                     // y=1.00..1.40
    const chest = new THREE.BoxGeometry(1.10, 0.90, 0.72);
    chest.translate(0, 1.85, 0);                     // y=1.40..2.30
    const collar = new THREE.BoxGeometry(0.95, 0.18, 0.55);
    collar.translate(0, 2.34, 0);
    const head = new THREE.SphereGeometry(0.32, 12, 8);
    head.scale(1.05, 0.95, 1.0);
    head.translate(0, 2.55, 0);
    // Upper-chest vent grille + head sensor antenna.
    const vent = new THREE.BoxGeometry(0.55, 0.22, 0.05);
    vent.translate(0, 2.12, 0.37);
    const sensor = new THREE.BoxGeometry(0.05, 0.16, 0.05);
    sensor.translate(0.18, 2.82, 0);
    const body = [waist, chest, collar, head, vent, sensor];
    if (this._detailOn) {
      const plateU = new THREE.BoxGeometry(1.02, 0.42, 0.10); plateU.translate(0, 2.02, 0.36); body.push(plateU);
      const plateL = new THREE.BoxGeometry(0.92, 0.34, 0.10); plateL.translate(0, 1.60, 0.38); body.push(plateL);
      const skirtL = new THREE.BoxGeometry(0.22, 0.40, 0.56); skirtL.translate(-0.52, 1.16, 0); body.push(skirtL);
      const skirtR = new THREE.BoxGeometry(0.22, 0.40, 0.56); skirtR.translate(0.52, 1.16, 0); body.push(skirtR);
      // Twin shoulder cannons (gunmetal barrels mounted ahead of the pads).
      for (const sx of [-0.66, 0.66]) {
        const mount = new THREE.BoxGeometry(0.22, 0.20, 0.34); mount.translate(sx, 2.06, 0.14); body.push(mount);
        const bar = new THREE.CylinderGeometry(0.06, 0.06, 0.46, 7); bar.rotateX(Math.PI / 2); bar.translate(sx, 2.06, 0.40); body.push(bar);
      }
      // Back exhaust stacks.
      const exL = new THREE.CylinderGeometry(0.08, 0.10, 0.55, 7); exL.translate(-0.26, 2.05, -0.42); body.push(exL);
      const exR = new THREE.CylinderGeometry(0.08, 0.10, 0.55, 7); exR.translate(0.26, 2.05, -0.42); body.push(exR);
    }
    if (this._detailHi) {
      body.push(buildGreebles(0, 2.12, 0.40, 0.55, 0.22, 0.06, true));   // radiator louvers
      const neckPistL = new THREE.CylinderGeometry(0.03, 0.03, 0.20, 6); neckPistL.translate(-0.12, 2.40, 0.0); body.push(neckPistL);
      const neckPistR = new THREE.CylinderGeometry(0.03, 0.03, 0.20, 6); neckPistR.translate(0.12, 2.40, 0.0); body.push(neckPistR);
      const capL = new THREE.SphereGeometry(0.05, 6, 5); capL.translate(-0.26, 2.33, -0.42); body.push(capL);
      const capR = new THREE.SphereGeometry(0.05, 6, 5); capR.translate(0.26, 2.33, -0.42); body.push(capR);
    }
    if (this._detailUltra) {
      // ULTRA-only (same body mesh; no new draw calls): a lower radiator fin bank,
      // hip-skirt bolt rows, and a chin sensor block — heavier industrial read.
      body.push(buildGreebles(0, 1.62, 0.39, 0.50, 0.20, 0.06, true));        // lower radiator bank
      body.push(buildGreebles(-0.52, 1.16, 0.30, 0.18, 0.30, 0.06, true));    // L hip-skirt bolts
      body.push(buildGreebles(0.52, 1.16, 0.30, 0.18, 0.30, 0.06, true));     // R hip-skirt bolts
      const chin = new THREE.BoxGeometry(0.18, 0.06, 0.10); chin.translate(0, 2.44, 0.30); body.push(chin);
    }
    const bodyGeom = mergeGeoms(body);

    // Brass shoulder pads (one InstancedMesh, both pads merged).
    const padL = new THREE.SphereGeometry(0.40, 10, 6);
    padL.scale(1.30, 0.70, 1.05);
    padL.translate(-0.66, 2.20, 0);
    const padR = new THREE.SphereGeometry(0.40, 10, 6);
    padR.scale(1.30, 0.70, 1.05);
    padR.translate( 0.66, 2.20, 0);
    const pads = [padL, padR];
    if (this._detailHi) {                              // beveled rivet rims on the pads
      const rivL = new THREE.TorusGeometry(0.34, 0.04, 6, 12); rivL.rotateX(Math.PI / 2); rivL.translate(-0.66, 2.28, 0); pads.push(rivL);
      const rivR = new THREE.TorusGeometry(0.34, 0.04, 6, 12); rivR.rotateX(Math.PI / 2); rivR.translate(0.66, 2.28, 0); pads.push(rivR);
    }
    const padsGeom = mergeGeoms(pads);

    // Glowing orange chest core (emissive).
    const coreCore = new THREE.SphereGeometry(0.22, 10, 8);
    coreCore.translate(0, 1.82, 0.36);
    const coreRing = new THREE.TorusGeometry(0.28, 0.05, 6, 16);
    coreRing.translate(0, 1.82, 0.36);
    const coreGeom = mergeGeoms([coreCore, coreRing]);

    const bodyMesh = this._instanced(bodyGeom,  bodyMat,  n);
    const padsMesh = this._instanced(padsGeom,  brassMat, n);
    const coreMesh = this._instanced(coreGeom,  coreMat,  n);

    const flashAttr = this._addFlash(bodyMesh);
    this._addColor(bodyMesh);

    this._variantData[V_HEAVY] = {
      def, count: n,
      bodyMeshes: [bodyMesh, padsMesh, coreMesh],
      bodyDetail: [false, false, true],   // glow core = small detail (drop at mid)
      flashAttr, opticIndex: -1,          // no eye to track (baked head)
      ...this._buildLimbs(def, n, bodyMat, 1.08, 1.02),
    };
  }

  // ----------------------------------------------------------
  // Variant 2 — Recon Walker (slim agile, ~1.6u tall)
  // ----------------------------------------------------------
  _buildRecon() {
    const def = VARIANTS[V_RECON];
    const n   = this._countsByVariant[V_RECON];
    if (n <= 0) return;

    const bodyMat = this._mat(0x22282e, { metalness: 0.72, roughness: 0.42, envMapIntensity: this._detailUltra ? 1.6 : 1.35, surface: 3, detail: this._detailOn, flash: true, cavity: def.cavity, seam: def.seam, rim: { strength: 0.22, r: 0.72, g: 0.85, b: 1.0, power: 2.8 },
      irid: this._detailHi ? { strength: 0.15, bands: 4.5, power: 2.8, r: 0.85, g: 0.96, b: 1.12, near: 55, far: 160 } : null });   // dark blued-steel cyan-violet sheen (fine dense panel seams)
    const goldMat = this._mat(0xd4af37, {
      metalness: 0.9, roughness: 0.24, envMapIntensity: 1.4,
      emissive: 0x6a4f12, emissiveIntensity: 0.45,
    });
    const opticMat = this._mat(0x441108, {
      metalness: 0.3, roughness: 0.16,
      emissive: 0xff3322, emissiveIntensity: 1.95,   // fierce red optic eye
    });
    applyEmissivePulse(opticMat, { speed: 5.0, amp: 0.3 });   // restless scanning optic (in-shader)
    this._pulseMats.push(opticMat);

    // Body: slim torso + small angular head + neck cylinder. MEDIUM+ adds an
    // angular head crest + a slim arm blaster + shoulder fins; HIGH/ULTRA adds a
    // sensor antenna array + back fin for the quick scout silhouette.
    const torso = new THREE.BoxGeometry(0.36, 0.55, 0.22);
    torso.translate(0, 1.06, 0);                     // y=0.78..1.34
    const yoke = new THREE.BoxGeometry(0.36, 0.10, 0.22);
    yoke.translate(0, 1.31, 0);
    const neck = new THREE.CylinderGeometry(0.05, 0.06, 0.08, 6);
    neck.translate(0, 1.38, 0);
    const head = new THREE.SphereGeometry(0.16, 10, 7);
    head.scale(1.0, 0.95, 1.1);
    head.translate(0, 1.46, 0);
    // Lower-chest vent + angled head sensor.
    const vent = new THREE.BoxGeometry(0.20, 0.12, 0.04);
    vent.translate(0, 0.92, 0.11);
    const sensor = new THREE.BoxGeometry(0.03, 0.16, 0.03);
    sensor.rotateZ(0.4);
    sensor.translate(0.10, 1.60, 0.03);
    const body = [torso, yoke, neck, head, vent, sensor];
    if (this._detailOn) {
      const crest = new THREE.BoxGeometry(0.05, 0.10, 0.22); crest.translate(0, 1.54, 0.0); body.push(crest);   // angular head crest
      const cheek = new THREE.BoxGeometry(0.22, 0.10, 0.05); cheek.translate(0, 1.45, 0.13); body.push(cheek);  // faceplate
      // Slim left arm-mounted blaster.
      const gun = new THREE.BoxGeometry(0.10, 0.12, 0.26); gun.translate(-0.26, 1.20, 0.06); body.push(gun);
      const gunBar = new THREE.CylinderGeometry(0.03, 0.03, 0.30, 6); gunBar.rotateX(Math.PI / 2); gunBar.translate(-0.26, 1.20, 0.24); body.push(gunBar);
      // Shoulder fins.
      const finL = new THREE.BoxGeometry(0.05, 0.10, 0.20); finL.translate(-0.22, 1.30, -0.04); body.push(finL);
      const finR = new THREE.BoxGeometry(0.05, 0.10, 0.20); finR.translate(0.22, 1.30, -0.04); body.push(finR);
    }
    if (this._detailHi) {
      for (let s = 0; s < 3; s++) { const a = new THREE.CylinderGeometry(0.012, 0.012, 0.14 + s * 0.04, 5); a.translate(-0.06 + s * 0.06, 1.62 + s * 0.02, -0.02); body.push(a); }   // antenna array
      const backFin = new THREE.BoxGeometry(0.04, 0.34, 0.12); backFin.translate(0, 1.12, -0.13); body.push(backFin);
      body.push(buildGreebles(0, 1.00, 0.115, 0.18, 0.16, 0.04, true));
    }
    if (this._detailUltra) {
      // ULTRA-only (same body mesh; no new draw calls): a fine antenna tip, an
      // upper-chest micro-vent bank, and a dorsal-fin spur for the agile scout.
      const tip = new THREE.SphereGeometry(0.018, 5, 4); tip.translate(0.06, 1.74, -0.02); body.push(tip);
      body.push(buildGreebles(0, 1.18, 0.115, 0.16, 0.12, 0.04, true));       // upper-chest micro-vents
      const serr = new THREE.BoxGeometry(0.03, 0.10, 0.10); serr.translate(0, 1.30, -0.18); body.push(serr);  // back-fin spur
    }
    const bodyGeom = mergeGeoms(body);

    // Gold accents: chest plate stripe + knee-style trim ring on hips.
    const chestStripe = new THREE.BoxGeometry(0.16, 0.30, 0.04);
    chestStripe.translate(0, 1.06, 0.115);
    const hipBand = new THREE.TorusGeometry(0.18, 0.02, 6, 14);
    hipBand.rotateX(Math.PI / 2);
    hipBand.translate(0, 0.80, 0);
    const trimGeom = mergeGeoms([chestStripe, hipBand]);

    // Single emissive red optic eye on the head front.
    const opticGeom = new THREE.SphereGeometry(0.055, 8, 6);
    opticGeom.scale(1.4, 1.0, 1.0);
    opticGeom.translate(0, 1.46, 0.15);

    const bodyMesh  = this._instanced(bodyGeom,  bodyMat,   n);
    const trimMesh  = this._instanced(trimGeom,  goldMat,   n);
    const opticMesh = this._instanced(opticGeom, opticMat,  n);

    const flashAttr = this._addFlash(bodyMesh);
    this._addColor(bodyMesh);

    this._variantData[V_RECON] = {
      def, count: n,
      bodyMeshes: [bodyMesh, trimMesh, opticMesh],
      bodyDetail: [false, true, true],    // gold trim + optic = detail (drop at mid)
      flashAttr, opticIndex: 2,           // optic eye tracks the player
      ...this._buildLimbs(def, n, bodyMat),
    };
  }

  // ----------------------------------------------------------
  // Variant 3 — Shielded Bruiser (tanky melee; big front shield, frontal armor)
  // ----------------------------------------------------------
  _buildBruiser() {
    const def = VARIANTS[V_BRUISER];
    const n   = this._countsByVariant[V_BRUISER];
    if (n <= 0) return;

    const bodyMat = this._mat(0x3a4048, { metalness: 0.88, roughness: 0.34, envMapIntensity: this._detailUltra ? 1.7 : 1.4, surface: 3, detail: this._detailOn, flash: true, cavity: def.cavity, seam: def.seam, rim: { strength: 0.18, r: 0.68, g: 0.85, b: 1.0, power: 3.0 },
      irid: this._detailHi ? { strength: 0.14, bands: 4.0, power: 3.0, r: 0.85, g: 0.92, b: 1.06, near: 58, far: 165 } : null });   // gunmetal panel sheen (coarse riveted armor seams)
    const shieldMat = this._mat(0x59636f, { metalness: 0.92, roughness: 0.24, envMapIntensity: 1.55,
      irid: this._detailHi ? { strength: 0.16, bands: 5.0, power: 3.2, r: 0.9, g: 0.96, b: 1.08, near: 58, far: 165 } : null });
    const rimMat = this._mat(0x33ccff, {
      metalness: 0.3, roughness: 0.22,
      emissive: 0x33ccff, emissiveIntensity: 1.8,   // brighter energy shield frame
    });
    applyEmissivePulse(rimMat, { speed: 3.0, amp: 0.2 });   // energy-shield frame pulse (in-shader)
    this._pulseMats.push(rimMat);

    // Squat heavy torso + dome head (merged). MEDIUM+ adds a heavy right pauldron
    // (the shield arm is the left), chest vents + hip guards; HIGH/ULTRA rivets
    // the shield border and adds concentric boss rings + back greebles.
    const waist = new THREE.BoxGeometry(0.80, 0.42, 0.60); waist.translate(0, 1.18, 0);
    const chest = new THREE.BoxGeometry(1.00, 0.80, 0.66); chest.translate(0, 1.78, 0);
    const collar = new THREE.BoxGeometry(0.85, 0.16, 0.50); collar.translate(0, 2.22, 0);
    const head = new THREE.SphereGeometry(0.28, 12, 8); head.scale(1.05, 0.9, 1.0); head.translate(0, 2.42, 0);
    const sensor = new THREE.BoxGeometry(0.05, 0.14, 0.05); sensor.translate(0.16, 2.62, 0);
    const body = [waist, chest, collar, head, sensor];
    if (this._detailOn) {
      // Heavy pauldron on the exposed (right) shoulder.
      const pauld = new THREE.SphereGeometry(0.34, 10, 7); pauld.scale(1.2, 0.85, 1.1); pauld.translate(0.56, 1.98, 0); body.push(pauld);
      const pauldCap = new THREE.BoxGeometry(0.5, 0.16, 0.5); pauldCap.translate(0.56, 2.12, 0); body.push(pauldCap);
      const skirtL = new THREE.BoxGeometry(0.20, 0.36, 0.6); skirtL.translate(-0.46, 1.12, 0); body.push(skirtL);
      const skirtR = new THREE.BoxGeometry(0.20, 0.36, 0.6); skirtR.translate(0.46, 1.12, 0); body.push(skirtR);
      const cVent = new THREE.BoxGeometry(0.5, 0.2, 0.05); cVent.translate(0.18, 1.62, 0.34); body.push(cVent);
    }
    if (this._detailHi) {
      body.push(buildGreebles(0.18, 1.9, 0.34, 0.45, 0.2, 0.06, true));   // upper-chest louvers
      const backPlate = new THREE.BoxGeometry(0.7, 0.7, 0.08); backPlate.translate(0.1, 1.8, -0.35); body.push(backPlate);
    }
    if (this._detailUltra) {
      // ULTRA-only (same body mesh; no new draw calls): a pauldron rivet ring, a
      // waist bolt row, and back-plate vents for the heavy bruiser silhouette.
      const riv = new THREE.TorusGeometry(0.30, 0.03, 6, 12); riv.rotateX(Math.PI / 2); riv.translate(0.56, 2.06, 0); body.push(riv);
      body.push(buildGreebles(0, 1.18, 0.31, 0.50, 0.16, 0.05, true));    // waist bolt row
      body.push(buildGreebles(0.1, 1.80, -0.36, 0.50, 0.40, 0.06, true)); // back-plate vents
    }
    const bodyGeom = mergeGeoms(body);

    // BIG front shield slab — the silhouette tell — carried forward (+Z).
    const plate = new THREE.BoxGeometry(1.25, 1.70, 0.14); plate.translate(-0.12, 1.70, 0.62);
    const bossKnob = new THREE.SphereGeometry(0.20, 10, 8); bossKnob.scale(1, 1, 0.5); bossKnob.translate(-0.12, 1.70, 0.72);
    const shield = [plate, bossKnob];
    if (this._detailHi) {
      const ring = new THREE.TorusGeometry(0.30, 0.03, 6, 16); ring.translate(-0.12, 1.70, 0.71); shield.push(ring);   // shield boss ring
      // Rivet rows down both shield edges.
      for (let r = 0; r < 5; r++) {
        const y = 1.70 + (r - 2) * 0.33;
        const bl = new THREE.BoxGeometry(0.06, 0.06, 0.06); bl.translate(-0.66, y, 0.70); shield.push(bl);
        const br = new THREE.BoxGeometry(0.06, 0.06, 0.06); br.translate(0.40, y, 0.70); shield.push(br);
      }
    }
    const shieldGeom = mergeGeoms(shield);

    // Glowing energy rim framing the shield (emissive; drops at mid LOD).
    const rT = new THREE.BoxGeometry(1.25, 0.08, 0.16); rT.translate(-0.12, 2.53, 0.62);
    const rB = new THREE.BoxGeometry(1.25, 0.08, 0.16); rB.translate(-0.12, 0.87, 0.62);
    const rL = new THREE.BoxGeometry(0.08, 1.70, 0.16); rL.translate(-0.745, 1.70, 0.62);
    const rR = new THREE.BoxGeometry(0.08, 1.70, 0.16); rR.translate(0.505, 1.70, 0.62);
    const rimGeom = mergeGeoms([rT, rB, rL, rR]);

    const bodyMesh   = this._instanced(bodyGeom,   bodyMat,   n);
    const shieldMesh = this._instanced(shieldGeom, shieldMat, n);
    const rimMesh    = this._instanced(rimGeom,    rimMat,    n);

    const flashAttr = this._addFlash(bodyMesh);
    this._addColor(bodyMesh);

    this._variantData[V_BRUISER] = {
      def, count: n,
      bodyMeshes: [bodyMesh, shieldMesh, rimMesh],
      bodyDetail: [false, false, true],   // shield stays (silhouette); energy rim drops at mid
      flashAttr, opticIndex: -1,
      ...this._buildLimbs(def, n, bodyMat, 1.05, 1.0),
    };
  }

  // ----------------------------------------------------------
  // Initial spawn
  // ----------------------------------------------------------
  _spawnInitial() {
    const indexByVariant = [0, 0, 0, 0];
    for (let v = 0; v < VARIANTS.length; v++) {
      const def = VARIANTS[v];
      const n   = this._countsByVariant[v];
      for (let i = 0; i < n; i++) {
        const sp = this._randomSpawn();
        const idx = indexByVariant[v]++;
        const elite = (def.id === JUGGER_VARIANT && idx < JUGGER_COUNT);
        const role = this._assignRole(def.id, idx, elite);
        // Per-instance proportions (stocky↔lanky) so the legion doesn't look cloned.
        const propH = 0.9 + this._rng() * 0.2;
        let propW = 1.0 - (propH - 1.0) * 0.55 + (this._rng() - 0.5) * 0.08;
        if (propW < 0.88) propW = 0.88; else if (propW > 1.1) propW = 1.1;
        const actor = {
          variant:         def.name,        // 'sentry' | 'heavy' | 'recon'
          _variantId:      def.id,
          spec:            def,
          instanceIndex:   idx,
          elite,
          eliteDmgMul:     elite ? JUGGER_DMG_MUL : 1,
          position:        new THREE.Vector3(
            sp.x, this.terrainSampler(sp.x, sp.z), sp.z,
          ),
          velocity:        new THREE.Vector3(),
          yaw:             this._rng() * Math.PI * 2,
          hp:              def.hp * (elite ? JUGGER_HP_MUL : 1),
          state:           'wander',
          phase:           this._rng() * Math.PI * 2,
          attackCooldown:  this._rng() * 0.8,
          dyingTimer:      0,
          wanderTimer:     this._rng() * 2,
          wanderYaw:       this._rng() * Math.PI * 2,
          swayPhase:       this._rng() * Math.PI * 2,
          fxTimer:         this._rng() * 0.12,
          prevPhase:       0,
          angVel:          0, leanPitch: 0, leanRoll: 0,   // smoothed turn-rate + servo body lean (compose)
          flashTimer:      0, flashMag: 1, flinch: 0, flinchX: 0, flinchZ: 0,
          recoil:          0, gaitWeight: 0,        // firing-recoil impulse + smoothed move↔idle blend
          aimYaw:          0,                       // optic/visor track
          attackTimer:     0,                       // lunge + arm-raise window
          sizeVar:         elite ? (JUGGER_SCALE + this._rng() * 0.2) : (0.86 + this._rng() * 0.28),
          propW, propH,                             // per-instance body proportions
          _eliteSlot:      -1,                      // pooled elite-aura marker slot (or -1)
          _acc:            0,                       // accumulated dt for far-LOD throttle
          // --- combat-depth role state (see _assignRole / _roleBehavior) ---
          role,                                     // ROLE_* (gun / artillery / repair / blink / bomb / fabricate)
          abilityCd:       this._rng() * 2,         // shared cooldown: fire / summon / repair / blink
          windup:          0,                       // >0 while telegraphing a special before it fires
          armed:           0,                       // kamikaze overload ramp (0..1)
          _phased:         false, burrowT: 0,       // blink (teleport) state
          _shieldT:        0,                       // brief repair shield (halves incoming dmg)
          // --- mini-boss (Arc Warden) multi-phase state ---
          miniBoss:        false,
          mbPhase: 0, mbState: 0, mbTimer: 0, mbKind: 0, mbShots: 0, mbVolleyCd: 0,
        };
        this._actors.push(actor);
      }
    }
  }

  // Carve a special role out of the EXISTING legion by instance index, so the
  // headcount (and main.js) is untouched — the same trick the Juggernauts use.
  _assignRole(variantId, idx, elite) {
    if (elite) return ROLE_NONE;                                  // champions keep the brute melee identity
    if (variantId === V_SENTRY) return (idx % 2 === 0) ? ROLE_GUNNER : ROLE_NONE;   // ~half the sentries fire plasma
    if (variantId === V_RECON) { const m = idx % 3; return m === 0 ? ROLE_GUNNER : m === 1 ? ROLE_BLINK : ROLE_BOMBER; }
    if (variantId === V_HEAVY) { if (idx < JUGGER_COUNT) return ROLE_NONE; return (idx % 2 === 0) ? ROLE_ARTILLERY : ROLE_FABRICATOR; }
    if (variantId === V_BRUISER) return (idx % 2 === 0) ? ROLE_REPAIR : ROLE_NONE;  // engineer-bruisers repair the line
    return ROLE_NONE;
  }

  _randomSpawn() {
    const half = this.worldHalfSize;
    for (let t = 0; t < 24; t++) {
      const x = (this._rng() * 2 - 1) * (half - 4);
      const z = (this._rng() * 2 - 1) * (half - 4);
      if (Math.hypot(x, z) < SPAWN_AVOID_R) continue;
      if (this.obstacleSampler) {
        const g = this.terrainSampler(x, z);
        const o = this.obstacleSampler(x, z);
        if (o != null && o > g + 4) continue;
      }
      return { x, z };
    }
    const ang = this._rng() * Math.PI * 2;
    const r   = SPAWN_AVOID_R + 8 + this._rng() * (half - SPAWN_AVOID_R - 18);
    return { x: Math.cos(ang) * r, z: Math.sin(ang) * r };
  }

  _perimeterSpawn() {
    const half = this.worldHalfSize;
    const ang  = this._rng() * Math.PI * 2;
    const r    = Math.max(SPAWN_AVOID_R + 6, half - 28 - this._rng() * 30);
    return { x: Math.cos(ang) * r, z: Math.sin(ang) * r };
  }

  // ----------------------------------------------------------
  // Target cache
  //
  // CRITICAL: each target.position is its OWN Vector3, NOT a shared
  // reference to actor.position. We refresh it every frame to
  // actor.position + (0, aimOffsetY, 0) so the hit sphere sits at the
  // body CENTER (chest height), not at the feet. Without this, bullets
  // aimed at the visible torso fly over the sphere and never hit.
  // ----------------------------------------------------------
  _buildTargetCache() {
    this._targets.length = 0;
    for (const a of this._actors) {
      const def = a.spec;
      const target = {
        position: new THREE.Vector3(
          a.position.x,
          a.position.y + def.aimOffsetY * a.sizeVar,
          a.position.z,
        ),
        radius:   def.targetRadius * a.sizeVar,
        alive:    true,
        onHit:    null,
        _actor:   a,
      };
      target.onHit = (dmg, hitPoint) => this._applyDamage(a, dmg, hitPoint);
      this._targets.push(target);
    }
  }

  _refreshTargetPositions() {
    const targets = this._targets;
    for (let i = 0, n = targets.length; i < n; i++) {
      const t = targets[i];
      const a = t._actor;
      const dead = a.state === 'dead' || a.state === 'dying';
      t.alive = !dead && !a._phased;   // blinked-out (phased) = untargetable
      if (dead) continue;   // dead targets aren't hittable; skip the position write
      const off = a.spec.aimOffsetY * a.sizeVar;   // center scales with the model (elite-accurate)
      t.position.set(a.position.x, a.position.y + off, a.position.z);
    }
  }

  // ----------------------------------------------------------
  // Damage application — shared by damageNearest and target.onHit.
  // ----------------------------------------------------------
  _triggerHit(actor, power) {
    actor.flashTimer = FLASH_TIME;
    actor.flashMag = Math.max(0.9, Math.min(2.0, power || 1));
    actor.flinch = 1;
    const dxh = actor.position.x - this._lastPlayerPos.x;
    const dzh = actor.position.z - this._lastPlayerPos.z;
    const l = Math.hypot(dxh, dzh) || 1;
    actor.flinchX = dxh / l; actor.flinchZ = dzh / l;
  }

  _applyDamage(actor, damage, hitPoint) {
    if (actor.state === 'dying' || actor.state === 'dead') return false;

    // Shielded Bruiser: hits inside its frontal arc are largely deflected by the
    // shield (flank or rear it for full damage). A frontal block "clangs".
    let dmg = damage;
    let blocked = false;
    if (actor._variantId === V_BRUISER) {
      const fx = Math.sin(actor.yaw), fz = Math.cos(actor.yaw);
      let tx = this._lastPlayerPos.x - actor.position.x;
      let tz = this._lastPlayerPos.z - actor.position.z;
      const l = Math.hypot(tx, tz) || 1;
      if ((fx * tx + fz * tz) / l > 0.42) {        // within ~±65° front arc
        dmg = damage * (actor.spec.frontArmor || 0.35);
        blocked = true;
      }
    }

    if (actor._shieldT > 0) dmg *= 0.5;          // repair-drone shield absorbs half
    actor.hp -= dmg;
    const power = Math.max(0.7, Math.min(2.2, (dmg || 0) / 35));   // 1.0 = baseline shot
    this._triggerHit(actor, power);
    if (blocked && this._fx && hitPoint) {         // bright clang off the shield
      this._vDir.set(this._lastPlayerPos.x - hitPoint.x, this._lastPlayerPos.y - hitPoint.y, this._lastPlayerPos.z - hitPoint.z);
      if (this._vDir.lengthSq() < 1e-6) this._vDir.set(0, 1, 0);
      this._vDir.normalize();
      this._fx.impactSpark(hitPoint, this._vDir, 'metal', 1.4);
      // Cyan energy-shield deflect ring at the impact: a clear "frontal hit was
      // absorbed — flank it!" readability tell. Camera-facing; own small cap +
      // opacity-trimmed on MEDIUM/LOW, so it's negligible cost on every tier.
      if (typeof this._fx.shockRing === 'function') {
        this._fx.shockRing(hitPoint, 0.95, 0.3, 0.8, 1.0, { flat: false, life: 0.18, peak: 0.9, r0: 0.12, fp: 1.4 });
      }
    }
    if (this.audio && typeof this.audio.playHit === 'function') {
      try { this.audio.playHit(); } catch (e) { /* ignore audio errors */ }
    }

    // Metallic impact feedback (sprays back toward the player), scaled w/ damage.
    if (this._fx && hitPoint) {
      this._vDir.set(
        this._lastPlayerPos.x - hitPoint.x,
        this._lastPlayerPos.y - hitPoint.y,
        this._lastPlayerPos.z - hitPoint.z,
      );
      if (this._vDir.lengthSq() < 1e-6) this._vDir.set(0, 1, 0);
      this._vDir.normalize();
      this._fx.impactSpark(hitPoint, this._vDir, 'metal', power);
    }

    if (actor.hp <= 0) {
      actor.state      = 'dying';
      actor.dyingTimer = DYING_DURATION;     // body also energy-dissolves (glow in compose)
      this._killedCount++;
      // Per-rank tally for progression XP bonuses (boss 6× / elite 2.5×). The Arc
      // Warden mini-boss is boss-rank everywhere (crown/aura/death FX key off
      // boss||miniBoss), so credit it as a boss; Juggernaut champions are elites.
      if (actor.boss || actor.miniBoss) this._bossKilledCount++;
      else if (actor.elite) this._eliteKilledCount++;
      if (this.audio
          && typeof this.audio.playRoar === 'function'
          && this._rng() < ROAR_DEATH_CHANCE) {
        try { this.audio.playRoar(); } catch (e) { /* ignore */ }
      }
      const wasBoss = !!actor.boss;
      const wasMiniBoss = !!actor.miniBoss;
      // Free the slot(s) AND fully de-promote the husk so a later spawnWave revive
      // can't bring it back as a phantom boss (clears boss/miniBoss; the array no
      // longer tracks it). Capture wasBoss/wasMiniBoss first — the death FX below
      // keys off them.
      if (wasBoss) { this._removeBossRank(this._bosses, actor); actor.boss = false; }
      if (wasMiniBoss) { this._removeBossRank(this._miniBosses, actor); actor.miniBoss = false; }
      // Big/elite mechs (and the chunky Bruiser) detonate audibly (capped in audio).
      if ((actor.elite || actor.spec.id === V_HEAVY || actor.spec.id === V_BRUISER) && this.audio && typeof this.audio.playExplosion === 'function') {
        try { this.audio.playExplosion(); } catch (e) { /* ignore */ }
      }
      // Robots are machines: fiery explosion + energy discharge + shrapnel + scorch.
      // Juggernauts detonate in a multi-stage blast; a Titan-Mech boss fills the screen.
      if (this._fx) {
        const def = actor.spec;
        const elite = actor.elite;
        const boss = wasBoss || wasMiniBoss;   // boss-rank (Titan-Mech or Arc Warden) gets the screen-filling death
        this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY, actor.position.z);
        const scale = def.id === V_HEAVY ? 1.1 : (def.id === V_RECON ? 0.5 : (def.id === V_BRUISER ? 0.95 : 0.7));
        const exScale = boss ? 7 : (elite ? 4.5 : scale);   // > 3 triggers the multi-stage cluster
        const deathPower = Math.min(2.4, exScale * 0.7 + 0.6);
        this._fx.explosion(this._vBlob, exScale);
        this._vDir.set(0, 1, 0);
        this._fx.impactSpark(this._vBlob, this._vDir, 'energy', deathPower); // energy dissolve burst
        // Machine death: an electric-cyan EMP nova (self-gated HIGH/ULTRA) — the
        // overcharged core letting go in a ring of lightning.
        if (typeof this._fx.empBurst === 'function') this._fx.empBurst(this._vBlob, Math.min(2.6, exScale * 0.42 + 0.5), 0.5, 0.85, 1.0);
        if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vBlob, boss ? 3.0 : (elite ? 2.4 : scale), 'metal');
        else if (typeof this._fx.debris === 'function') this._fx.debris(this._vBlob, boss ? 3.0 : (elite ? 2.4 : scale), 'metal');
        if (def.id === V_BRUISER && typeof this._fx.debris === 'function') this._fx.debris(this._vBlob, 1.6, 'metal'); // shield shatters
        if (boss) {
          // One offset secondary blast (not a screen-filling cluster of stacked
          // explosions) so the on-death frame stays cheap on mobile; the primary
          // blast above plus the shockwave/decal below keep the Titan-Mech /
          // Arc Warden death weighty.
          this._vBlob.set(actor.position.x + (this._rng() - 0.5) * 5, actor.position.y + this._rng() * 3, actor.position.z + (this._rng() - 0.5) * 5);
          this._fx.explosion(this._vBlob, 4 + this._rng() * 2);
        }
        this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
        const ringR = def.targetRadius * (boss ? 4.5 * actor.sizeVar : (elite ? 3.2 * actor.sizeVar : 1.6));
        if ((boss || elite || def.id === V_HEAVY) && typeof this._fx.shockwave === 'function') {
          this._fx.shockwave(this._vBlob, ringR);
        }
        if (typeof this._fx.decal === 'function') this._fx.decal(this._vBlob, def.targetRadius * (boss ? 4.5 * actor.sizeVar : (elite ? 3.0 * actor.sizeVar : 1.4)), 'scorch');
      }
      return true;
    }
    return false;
  }

  // ==========================================================
  // Combat-feedback effects (optional) + blob shadows
  // ==========================================================
  setEffects(fx) { this._fx = fx || null; }

  // Elite/boss aura marker (pooled in effects.js): a hovering crown + ground glow.
  // Juggernauts and the Titan-Mech boss glow electric cyan-blue.
  _eliteMarker(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.setElite !== 'function') return;
    if (actor._eliteSlot < 0) {
      if (typeof fx.acquireElite !== 'function') return;
      actor._eliteSlot = fx.acquireElite();
      if (actor._eliteSlot < 0) return;
    }
    const def = actor.spec;
    const topY = actor.position.y + def.aimOffsetY * actor.sizeVar * 1.8;
    const radius = def.targetRadius * actor.sizeVar * 0.7;
    const t = this._time;
    // ENRAGE tell: an overcharged core flares brighter + the pulse races as a
    // Juggernaut/Titan-Mech nears death (all tiers; modulates the existing glow).
    const hpMax = actor._hpMax || actor.hp;
    const enr = hpMax > 0 ? Math.max(0, 1 - (actor.hp / hpMax) / 0.4) : 0;   // 0..1 under 40% HP
    let gr, gg, gb, glow;
    const boss = actor.boss || actor.miniBoss;   // Arc Warden gets the boss-rank crown + rune circle
    if (boss) {
      glow = 0.95 + 0.3 * Math.sin(t * (3.2 + enr * 7) + actor.swayPhase) + enr * 0.45;
      if (actor.miniBoss) { gr = 1.0; gg = 0.55 + enr * 0.2; gb = 0.2 + enr * 0.1; }   // Arc Warden hot amber
      else { gr = 0.55 + enr * 0.4; gg = 0.7 + enr * 0.25; gb = 1.0; }                  // Titan-Mech cyan
    } else {
      glow = 0.7 + 0.25 * Math.sin(t * (2.5 + enr * 6) + actor.swayPhase) + enr * 0.35;
      gr = 0.45 + enr * 0.35; gg = 0.8 + enr * 0.18; gb = 1.0;
    }
    fx.setElite(actor._eliteSlot, actor.position.x, actor.position.z, actor.position.y, topY, radius, gr, gg, gb, glow, boss ? 1 : 0);
  }

  // Living Titan-Mech menace: an overcharged-core look — rate-limited cyan energy
  // wisps + the occasional arcing discharge spark. Near-LOD only; budget-gated.
  _bossOvercharge(actor) {
    const fx = this._fx;
    if (!fx) return;
    const f = this._frame + actor.instanceIndex;
    const def = actor.spec;
    const hr = def.targetRadius * actor.sizeVar;
    if (typeof fx.emberTrail === 'function' && (f & 3) === 0) {
      this._vBlob.set(
        actor.position.x + (Math.random() - 0.5) * hr,
        actor.position.y + def.aimOffsetY * actor.sizeVar * (0.6 + Math.random() * 0.6),
        actor.position.z + (Math.random() - 0.5) * hr,
      );
      fx.emberTrail(this._vBlob, 0.5, 0.82, 1.0, 1.0);   // electric-cyan rising wisp
    }
    if (typeof fx.impactSpark === 'function' && (f % 17) === 0) {
      this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z);
      this._vDir.set(Math.random() - 0.5, 0.6 + Math.random() * 0.6, Math.random() - 0.5);
      fx.impactSpark(this._vBlob, this._vDir, 'energy', 0.6);   // arcing discharge
    }
    // HIGH/ULTRA: actual cyan lightning arcs leaping off the overcharged core.
    if (this._rich && typeof fx.arc === 'function' && (f % 8) === 0) {
      const cyTop = actor.position.y + def.aimOffsetY * actor.sizeVar * 1.3;
      this._vBlob.set(actor.position.x, cyTop, actor.position.z);
      this._vDir.set(
        actor.position.x + (Math.random() - 0.5) * hr * 2.4,
        actor.position.y + def.aimOffsetY * actor.sizeVar * (0.15 + Math.random() * 0.8),
        actor.position.z + (Math.random() - 0.5) * hr * 2.4,
      );
      fx.arc(this._vBlob, this._vDir, 0.5, 0.85, 1.0, { segments: 4, width: 0.05, life: 0.08, jitter: 0.6 });
    }
  }

  _releaseElite(actor) {
    if (actor._eliteSlot >= 0 && this._fx && typeof this._fx.releaseElite === 'function') this._fx.releaseElite(actor._eliteSlot);
    actor._eliteSlot = -1;
  }

  // Charging Juggernaut/Titan-Mech motion trail (pooled additive streak; near-LOD
  // only, frame rate-limited, fires only while moving fast).
  _eliteTrail(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + actor.instanceIndex) % 3) !== 0) return;
    const vx = actor.velocity.x, vz = actor.velocity.z;
    const sp2 = vx * vx + vz * vz;
    if (sp2 < 16) return;
    const inv = 1 / Math.sqrt(sp2);
    const def = actor.spec;
    const cy = actor.position.y + def.aimOffsetY * actor.sizeVar * 0.8;
    const len = 1.4 * actor.sizeVar;
    this._vDir.set(actor.position.x - vx * inv * len, cy, actor.position.z - vz * inv * len);
    this._vBlob.set(actor.position.x, cy, actor.position.z);
    const w = 0.22 * Math.min(2.2, actor.sizeVar);
    if (actor.boss) fx.motionTrail(this._vDir, this._vBlob, 0.55, 0.7, 1.0, w, 0.2);
    else fx.motionTrail(this._vDir, this._vBlob, 0.45, 0.8, 1.0, w, 0.18);
  }

  // Recon Walker SCAN BEAM: a thin red optic line sweeping forward as it hunts —
  // a short beam (it does not reach the player; pure flavour). Pooled additive
  // streak (tracer pool → no new draw call); HIGH/ULTRA + near only, frame
  // rate-limited. Scratch (_vDir/_vBlob) is free here (limb compose runs after).
  _reconScan(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + actor.instanceIndex) % 6) !== 0) return;
    const def = actor.spec;
    const fwd = actor.yaw + actor.aimYaw;                 // optic look direction
    const sx = Math.sin(fwd), sz = Math.cos(fwd);
    const oy = actor.position.y + def.aimOffsetY * actor.sizeVar * 1.02;
    this._vDir.set(actor.position.x + sx * 0.18, oy, actor.position.z + sz * 0.18);
    const reach = 2.6 * actor.sizeVar;
    this._vBlob.set(actor.position.x + sx * reach, oy + 0.05, actor.position.z + sz * reach);
    fx.motionTrail(this._vDir, this._vBlob, 1.0, 0.16, 0.10, 0.025, 0.06);   // thin red scan
  }

  // Battle damage on a badly-wounded mech: a sooty rising smoke wisp (alpha
  // pool) plus, on HIGH/ULTRA, the odd electrical fault spark. Pooled +
  // budget-gated + rate-limited; near only. `_hpMax` is captured lazily at full
  // HP during compose, so this only triggers once a mech drops below ~⅓ HP.
  _battleDamage(actor) {
    const fx = this._fx;
    if (!fx) return;
    const hpMax = actor._hpMax || actor.spec.hp;
    if (actor.hp > hpMax * 0.32) return;                 // only the badly-wounded smoke
    const f = this._frame + actor.instanceIndex;
    if ((f % 5) !== 0) return;
    const def = actor.spec;
    const hr = def.bodyRadius * actor.sizeVar;
    const cy = actor.position.y + def.aimOffsetY * actor.sizeVar * (0.65 + Math.random() * 0.55);
    this._vBlob.set(actor.position.x + (Math.random() - 0.5) * hr, cy, actor.position.z + (Math.random() - 0.5) * hr);
    if (typeof fx.smokeWisp === 'function') fx.smokeWisp(this._vBlob, 0.16, 0.15, 0.15, 0.7 * actor.sizeVar, 1.0);
    if (this._rich && (f % 15) === 0 && typeof fx.impactSpark === 'function') {
      this._vDir.set(Math.random() - 0.5, 0.7 + Math.random() * 0.5, Math.random() - 0.5);
      fx.impactSpark(this._vBlob, this._vDir, 'energy', 0.5);   // electrical fault spark
    }
  }

  // Spawn entrance: robots assemble-in (power-on flash + converging sparks).
  // Distance-gated so off-screen perimeter spawns don't waste the budget.
  _spawnEntrance(actor, isBoss) {
    const fx = this._fx;
    if (!fx || typeof fx.assembleIn !== 'function') return;
    const dx = actor.position.x - this._lastPlayerPos.x;
    const dz = actor.position.z - this._lastPlayerPos.z;
    if (dx * dx + dz * dz > 260 * 260) return;
    this._vDir.set(actor.position.x, actor.position.y, actor.position.z);
    const s = isBoss ? 2.6 : ((actor.spec.id === V_HEAVY || actor.spec.id === V_BRUISER) ? 1.6 : 1.1);
    fx.assembleIn(this._vDir, s);
  }

  _buildBlobShadows() {
    const n = this._actors.length;
    if (n <= 0) { this._blobMesh = null; return; }
    this._blobTex = makeBlobTexture();
    const geo = new THREE.PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: this._blobTex, color: 0x000000,
      transparent: true, depthWrite: false, opacity: 1,
    });
    const mesh = new THREE.InstancedMesh(geo, mat, n);
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.name = 'robot_blobs';
    for (let i = 0; i < n; i++) {
      this._actors[i]._blobIndex = i;
      mesh.setMatrixAt(i, this._zeroMat);
    }
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this._blobMesh = mesh;
  }

  _composeBlob(actor) {
    const idx = actor._blobIndex;
    if (idx == null || !this._blobMesh) return;
    const foot = actor.spec.bodyRadius * (actor.spec.blobMul || 1.8) * actor.sizeVar;
    this._vPos.set(actor.position.x, actor.position.y + 0.05, actor.position.z);
    this._vBlob.set(foot, 1, foot);
    this._mLimb.compose(this._vPos, this._qIdent, this._vBlob);
    this._blobMesh.setMatrixAt(idx, this._mLimb);
    this._blobDirty = true;
  }

  _zeroBlob(idx) {
    if (idx == null || !this._blobMesh) return;
    this._blobMesh.setMatrixAt(idx, this._zeroMat);
    this._blobDirty = true;
  }

  // ----------------------------------------------------------
  // Persistent corpses (capped, recycled; share the body geometry)
  // ----------------------------------------------------------
  _buildCorpses() {
    this._corpseMat = new THREE.MeshStandardMaterial({ roughness: 0.85, metalness: 0.35 });
    this._corpsePools = new Array(this._variantData.length).fill(null);
    this._corpseTints = [];
    const hexes = [0xaab0b6, 0x4a5058, 0x22282e, 0x3a4048];
    for (let v = 0; v < this._variantData.length; v++) {
      const data = this._variantData[v];
      if (!data) continue;
      this._corpsePools[v] = new CorpsePool(this.scene, data.bodyMeshes[0].geometry, this._corpseMat, CORPSE_CAP_ROBOT);
      const c = new THREE.Color(hexes[v]).multiplyScalar(0.5);
      this._corpseTints[v] = { r: c.r, g: c.g, b: c.b };
    }
  }

  _spawnCorpse(actor) {
    if (!this._corpsePools) return;
    const pool = this._corpsePools[actor._variantId];
    if (!pool) return;
    const t = this._corpseTints[actor._variantId];
    const tilt = 1.15 + (this._rng() - 0.5) * 0.3;     // match the topple end pose
    // Wreck keeps the live paint/elite/boss identity (no colour pop at the handoff):
    // the per-variant corpse tint × this actor's stored paint multiplier.
    const mr = actor.cr != null ? actor.cr : 1, mg = actor.cg != null ? actor.cg : 1, mb = actor.cb != null ? actor.cb : 1;
    pool.add(actor.position.x, actor.position.y, actor.position.z, actor.yaw,
      actor.sizeVar, actor.sizeVar * 0.5, tilt, t.r * mr, t.g * mg, t.b * mb, CORPSE_LIFE);
  }

  _updateCorpses(dt) {
    if (!this._corpsePools) return;
    for (let v = 0; v < this._corpsePools.length; v++) {
      if (this._corpsePools[v]) this._corpsePools[v].update(dt);
    }
  }

  // Write one actor's paint to its body + EVERY limb segment (works for both the
  // articulated [thigh,shin,upper,fore] and lean [legs,arms] mesh layouts, since
  // both keep 2 instances per actor at idx*2 / idx*2+1).
  _paintActor(data, idx, c) {
    data.bodyMeshes[0].setColorAt(idx, c);
    const lm = data.limbMeshes;
    for (let li = 0; li < lm.length; li++) { lm[li].setColorAt(idx * 2, c); lm[li].setColorAt(idx * 2 + 1, c); }
  }

  _markActorColorDirty(data) {
    if (data.bodyMeshes[0].instanceColor) data.bodyMeshes[0].instanceColor.needsUpdate = true;
    const lm = data.limbMeshes;
    for (let li = 0; li < lm.length; li++) if (lm[li].instanceColor) lm[li].instanceColor.needsUpdate = true;
  }

  // Seeded per-instance tint via instanceColor: subtle variation + a rust/scorch
  // (battle-damaged) subset so the legion isn't uniform. Written once at spawn.
  _applyVariation() {
    const c = new THREE.Color();
    for (const a of this._actors) {
      const data = this._variantData[a._variantId];
      if (!data) continue;
      const pal = ROBOT_MORPHS[a._variantId] || ROBOT_MORPHS[0];
      const m = pal[Math.floor(this._rng() * pal.length) % pal.length];
      let tr = m[0] * (1 + (this._rng() - 0.5) * 0.10);
      let tg = m[1] * (1 + (this._rng() - 0.5) * 0.10);
      let tb = m[2] * (1 + (this._rng() - 0.5) * 0.10);
      if (this._rng() < 0.22) { const k = 0.72 + this._rng() * 0.18; tr *= k; tg *= k; tb *= k; } // heavy weathering
      if (a.elite) { tr = 0.62; tg = 0.68; tb = 0.82; }    // Juggernaut: dark steel-blue armor
      c.setRGB(Math.max(0, tr), Math.max(0, tg), Math.max(0, tb));
      a.cr = c.r; a.cg = c.g; a.cb = c.b;   // remember the live paint mult so the wreck keeps this chassis' identity (no colour pop)
      this._paintActor(data, a.instanceIndex, c);
    }
    for (let v = 0; v < this._variantData.length; v++) {
      const data = this._variantData[v];
      if (!data) continue;
      this._markActorColorDirty(data);
    }
  }

  // ==========================================================
  // Public API
  // ==========================================================

  /**
   * Per-frame update: AI tick + animation + matrix flush + target refresh.
   */
  update(dt, playerPos, onPlayerDamage) {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    if (!playerPos) return;
    this._lastPlayerPos.copy(playerPos);
    this._time += dt;
    // Advance the in-shader emissive-pulse clock: ONE uniform write per material
    // (optics/visors/cores); the sine modulation runs per-fragment in the shader.
    for (let i = 0; i < this._pulseMats.length; i++) {
      const u = this._pulseMats[i].userData.pulseUniform;
      if (u) u.value = this._time;
    }

    // Live LOD thresholds + blob toggle from the shared quality contract.
    const params = qualityManager.params;
    const ent = params.entity || {};
    const tier = params.tier || 'medium';
    // A54 relief: pull LOD in modestly on MEDIUM/LOW (HIGH/ULTRA unchanged).
    const lodMul  = tier === 'low' ? 0.8 : tier === 'medium' ? 0.86 : 1;
    const fullMul = tier === 'low' ? 0.85 : tier === 'medium' ? 0.92 : 1;
    const cd = (ent.cullDist || 240) * lodMul;
    const md = (ent.midDetailDist || 120) * lodMul;
    const cull2 = cd * cd;
    const mid2 = md * md;
    const full2 = ((ent.fullDetailDist || 55) * fullMul) * ((ent.fullDetailDist || 55) * fullMul);
    const aiCull2 = Math.min(cull2, AI_CULL_DIST * AI_CULL_DIST);
    this._blobOn = !!params.blobShadows;
    if (this._blobMesh) this._blobMesh.visible = this._blobOn;
    // Blob shadows are alpha overdraw — only draw them up close on MEDIUM/LOW.
    const blobD = (tier === 'high' || tier === 'ultra') ? cd : md;
    const blob2 = blobD * blobD;

    // Adaptive far-entity throttle + corpse caps by live tier.
    this._frame++;
    const frame = this._frame;
    this._rich = (tier === 'high' || tier === 'ultra');   // gate denser FX (overcharge arcs) to HIGH/ULTRA
    const throttleN = tier === 'low' ? 6 : tier === 'medium' ? 4 : tier === 'high' ? 2 : 1;
    const cf = tier === 'low' ? 0.5 : tier === 'medium' ? 0.8 : 1.0;
    if (cf !== this._corpseFactor && this._corpsePools) {
      this._corpseFactor = cf;
      for (let v = 0; v < this._corpsePools.length; v++) {
        const p = this._corpsePools[v];
        if (p) p.setActiveCap(Math.max(1, Math.round(p.capacity * cf)));
      }
    }

    const actors = this._actors;

    // Per-frame upload gating: clear dirty flags; only variants/blobs actually
    // written this frame get flushed (fully-culled variants cost zero upload).
    for (let v = 0; v < this._variantData.length; v++) { const d = this._variantData[v]; if (d) d._dirty = false; }
    this._blobDirty = false;

    for (let i = 0, n = actors.length; i < n; i++) {
      const a = actors[i];

      if (a.state === 'dead') {
        if (!a._hiddenW) {
          this._composeActor(a, false, true);
          this._zeroBlob(a._blobIndex);
          a._hiddenW = true;
        }
        continue;
      }

      // Decay combat reactions (cheap; covers dying + soon-to-cull actors).
      if (a.flashTimer > 0) a.flashTimer -= dt;
      if (a.flinch > 0) { a.flinch -= dt / FLINCH_TIME; if (a.flinch < 0) a.flinch = 0; }
      if (a.attackTimer > 0) a.attackTimer -= dt;
      if (a.recoil > 0) { a.recoil -= dt / RECOIL_TIME; if (a.recoil < 0) a.recoil = 0; }   // firing recoil settles

      if (a.state === 'dying') {
        a.dyingTimer -= dt;
        if (a.dyingTimer <= 0) {
          a.state      = 'dead';
          a.dyingTimer = 0;
          this._aliveCount = Math.max(0, this._aliveCount - 1);
          this._spawnCorpse(a);          // leave a collapsed wreck behind
        }
        this._composeActor(a, true, false);
        if (this._blobOn) this._composeBlob(a);
        a._hiddenW = false;
        continue;
      }

      const dx = playerPos.x - a.position.x;
      const dz = playerPos.z - a.position.z;
      const d2 = dx * dx + dz * dz;

      // Beyond cullDist: hide once, then skip all work.
      if (d2 > cull2) {
        if (!a._hiddenW) {
          this._composeActor(a, false, true);
          this._zeroBlob(a._blobIndex);
          a._hiddenW = true;
        }
        continue;
      }
      const wasHidden = a._hiddenW;
      a._hiddenW = false;

      // Far-entity throttle: beyond mid, update only on this actor's staggered
      // frame (integrating accumulated dt). Always update the frame an actor
      // un-hides so it never pops in late.
      let useDt;
      if (d2 > mid2 && !wasHidden) {
        a._acc += dt;
        if (throttleN > 1 && ((frame + a.instanceIndex) % throttleN) !== 0) continue;
        useDt = a._acc; a._acc = 0;
      } else {
        useDt = dt + a._acc; a._acc = 0;
      }

      if (d2 <= aiCull2) {
        this._updateAI(a, useDt, playerPos, onPlayerDamage, dx, dz, d2);
      } else {
        a.phase += useDt * 0.8;  // keep idle gait alive between aiCull and cull
      }
      const detail = d2 <= mid2;
      const near   = d2 <= full2;
      this._composeActor(a, detail, false, near);
      if (this._blobOn) { if (!a._phased && d2 <= blob2) this._composeBlob(a); else this._zeroBlob(a._blobIndex); }
    }

    // HYBRID boss visual: drive/cull/dispose the rigged glTF clones for the live
    // boss + mini-boss, and hide the procedural body they replace. Runs after the
    // actor loop (so it can override the composed pose) and before the flush below,
    // so any zeroed boss matrices reach the GPU this frame. No-op when the model
    // isn't loaded / failed (procedural fallback) — never throttled (≤2 units).
    this._syncBossModels(dt);

    this._markAllDirty();
    if (this._blobOn && this._blobMesh && this._blobDirty) this._blobMesh.instanceMatrix.needsUpdate = true;

    // Advance INCOMING enemy fire ONCE per frame with this faction's
    // onPlayerDamage (proximity → damage) + the shared FX for impacts.
    if (this._projectiles) this._projectiles.update(dt, playerPos.x, playerPos.y, playerPos.z, onPlayerDamage, this._fx);

    this._refreshTargetPositions();
    this._updateCorpses(dt);
  }

  /**
   * Hitscan: ray-vs-sphere against every alive robot's body-center sphere.
   * Returns the nearest hit within `maxDist` (or { hit:false } on miss).
   */
  damageNearest(origin, direction, damage, maxDist = MAX_DAMAGE_DIST) {
    let bestT      = maxDist;
    let bestTarget = null;
    const targets  = this._targets;
    for (let i = 0, n = targets.length; i < n; i++) {
      const t = targets[i];
      if (!t.alive) continue;
      const r = t.radius;
      this._oc.subVectors(origin, t.position);
      const b = this._oc.dot(direction);
      const c = this._oc.lengthSq() - r * r;
      const disc = b * b - c;
      if (disc < 0) continue;
      const sq = Math.sqrt(disc);
      let tt = -b - sq;
      if (tt < 0) tt = -b + sq;
      if (tt < 0 || tt > bestT) continue;
      bestT      = tt;
      bestTarget = t;
    }
    if (!bestTarget) return { hit: false, killed: false };

    const hitPoint = new THREE.Vector3()
      .copy(origin)
      .addScaledVector(direction, bestT);
    const robot  = bestTarget._actor;
    const killed = this._applyDamage(robot, damage, hitPoint);
    return { hit: true, robot, killed, hitPoint };
  }

  /**
   * STABLE sphere-target array for the Weapon module. The returned array
   * reference never changes; per-entry `position` is live (refreshed each
   * `update()`) and `alive` flips to false when a robot enters dying/dead.
   *
   * Each `position` is a fresh Vector3 sitting at the robot's body CENTER
   * (chest height), so bullets aimed at the visible torso reliably hit.
   */
  getTargets() {
    return this._targets;
  }

  get aliveCount()  { return this._aliveCount; }
  get killedCount() { return this._killedCount; }
  get bossKilledCount()  { return this._bossKilledCount; }
  get eliteKilledCount() { return this._eliteKilledCount; }
  get totalCount()  { return this._actors.length; }

  /**
   * Respawn up to `extra` previously-dead robots at the world perimeter.
   * Returns the number actually revived (capped by the dead-pool size).
   */
  spawnWave(extra = 60) {
    this._waveCount++;
    this._waveHpMul = 1 + Math.min(WAVE_HP_CAP, this._waveCount * WAVE_HP_PER);
    this._waveAggroMul = 1 + Math.min(WAVE_AGGRO_CAP, this._waveCount * WAVE_AGGRO_PER);
    this._maybeSpawnBoss();        // promote a Heavy to a Titan-Mech on boss waves
    this._maybeSpawnMiniBoss();    // promote a Sentry/Recon to an Arc Warden on its own cadence

    let revived = 0;
    const actors = this._actors;
    for (let i = 0; i < actors.length && revived < extra; i++) {
      const a = actors[i];
      if (a.state !== 'dead') continue;
      const sp = this._perimeterSpawn();
      a.position.set(sp.x, this.terrainSampler(sp.x, sp.z), sp.z);
      a.velocity.set(0, 0, 0);
      a.yaw            = this._rng() * Math.PI * 2;
      a.wanderYaw      = a.yaw;
      a.hp             = a.spec.hp * (a.elite ? JUGGER_HP_MUL : 1) * this._waveHpMul;
      a.state          = 'wander';
      a.phase          = this._rng() * Math.PI * 2;
      a.attackCooldown = 0;
      a.wanderTimer    = this._rng() * 2;
      a.dyingTimer     = 0;
      a._hiddenW       = false;
      a._phased = false; a.burrowT = 0; a._shieldT = 0; a.windup = 0; a.armed = 0;
      a.abilityCd = this._rng() * 2;       // reset role timers so revived units behave correctly
      this._composeActor(a, true, false);
      if (this._blobOn) this._composeBlob(a);
      this._spawnEntrance(a, false);
      revived++;
      this._aliveCount++;
    }
    if (revived > 0 || this._bosses.length || this._miniBosses.length) this._markAllDirty();
    return revived;
  }

  // Remove a de-promoted (dead) boss-rank actor from its live tracking array.
  _removeBossRank(arr, actor) {
    const i = arr.indexOf(actor);
    if (i >= 0) arr.splice(i, 1);
  }

  // Find a spare DEAD, non-boss-rank actor to carve a boss-rank unit from (so the
  // headcount never grows). Prefers `preferId` chassis (else any dead spare).
  _findDeadCandidate(preferId, preferIdB) {
    const actors = this._actors;
    let any = null;
    for (let i = 0; i < actors.length; i++) {
      const a = actors[i];
      if (a.state !== 'dead' || a.boss || a.miniBoss) continue;
      if (!any) any = a;
      if (a._variantId === preferId || (preferIdB !== undefined && a._variantId === preferIdB)) return a;
    }
    return any;
  }

  // Reset a carved DEAD actor to a clean live state before (re)promotion — clears
  // any leftover role/blink/shield state from its previous life so a boss can't
  // spawn invisible (stale _phased) or behave like a kiter.
  _resetCarvedActor(a) {
    const sp = this._perimeterSpawn();
    a.position.set(sp.x, this.terrainSampler(sp.x, sp.z), sp.z);
    a.velocity.set(0, 0, 0);
    a.yaw = this._rng() * Math.PI * 2; a.wanderYaw = a.yaw;
    a.state = 'wander'; a.phase = this._rng() * Math.PI * 2;
    a.attackCooldown = 0; a.wanderTimer = this._rng() * 2; a.dyingTimer = 0;
    a._hiddenW = false; a._phased = false; a.burrowT = 0; a._shieldT = 0; a.windup = 0; a.armed = 0;
    a.abilityCd = this._rng() * 2;
  }

  // Promote toward BOSS_MAX live Titan-Mech bosses, a few per eligible wave. Each
  // is an independent boss actor (own HP/aura/model). All carved from DEAD units.
  _maybeSpawnBoss() {
    if (this._waveCount % BOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._bosses.length < this._bossMax && promoted < this._bossPerWave) {
      const cand = this._findDeadCandidate(JUGGER_VARIANT);   // prefer a Heavy chassis
      if (!cand) break;                                       // no spare dead actor → carve none (no count balloon)
      this._resetCarvedActor(cand);
      this._aliveCount++;
      this._promoteBoss(cand);
      this._composeActor(cand, true, false);
      this._spawnEntrance(cand, true);
      promoted++;
    }
  }

  _promoteBoss(actor) {
    actor.boss = true;
    actor.elite = true;
    actor.role = ROLE_NONE;                      // bosses use the melee straight-chase (their model is melee: Walk/Run/Punch)
    actor.eliteDmgMul = BOSS_DMG_MUL;
    actor.sizeVar = BOSS_SCALE;
    actor.hp = actor.spec.hp * BOSS_HP_MUL;     // fixed boss HP (not wave-scaled)
    actor._hpMax = actor.hp;                     // enrage/overcharge keys off this peak
    this._bosses.push(actor);
    // Target hit-sphere radius is baked at build time → resize it for the boss.
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      if (t._actor === actor) { t.radius = actor.spec.targetRadius * actor.sizeVar; break; }
    }
    this._setBossColor(actor);
    if (this.audio && typeof this.audio.playRoar === 'function') { try { this.audio.playRoar(); } catch (e) {} }
  }

  _setBossColor(actor) {
    const data = this._variantData[actor._variantId];
    if (!data) return;
    const c = new THREE.Color(0.5, 0.52, 0.62);   // dark steel; the overcharged core adds menace
    const idx = actor.instanceIndex;
    actor.cr = c.r; actor.cg = c.g; actor.cb = c.b;   // keep the wreck tint in sync with the boss paint
    this._paintActor(data, idx, c);
    this._markActorColorDirty(data);
  }

  // Promote Sentry/Recon chassis into multi-phase "Arc Warden" mini-bosses, a few
  // per eligible wave up to MINIBOSS_MAX live at once. Bosses + mini-bosses can now
  // both promote the same wave (population was raised ~5×); they pick DISJOINT
  // candidates (boss → Heavy, mini → Sentry/Recon) and a just-promoted unit is no
  // longer dead, so no candidate is ever double-claimed. Carved from DEAD units →
  // totalCount/main.js untouched.
  _maybeSpawnMiniBoss() {
    if (this._waveCount % MINIBOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._miniBosses.length < this._miniBossMax && promoted < this._miniBossPerWave) {
      const cand = this._findDeadCandidate(V_SENTRY, V_RECON);   // prefer light/recon chassis (distinct from Heavy bosses)
      if (!cand) break;
      this._resetCarvedActor(cand);
      this._aliveCount++;
      this._promoteMiniBoss(cand);
      this._composeActor(cand, true, false);
      this._spawnEntrance(cand, true);
      promoted++;
    }
  }

  _promoteMiniBoss(actor) {
    actor.miniBoss = true;
    actor.elite = true;                          // flow through elite death / aura / FX paths
    actor.role = ROLE_NONE;                       // its AI is the dedicated mini-boss controller
    actor.eliteDmgMul = MINIBOSS_DMG_MUL;
    actor.sizeVar = MINIBOSS_SCALE;
    actor.hp = actor.spec.hp * MINIBOSS_HP_MUL;   // fixed (not wave-scaled → never spongy)
    actor._hpMax = actor.hp;
    actor.mbPhase = 1; actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0; actor.mbTimer = 1.5; actor.mbVolleyCd = 0;
    this._miniBosses.push(actor);
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      if (t._actor === actor) { t.radius = actor.spec.targetRadius * actor.sizeVar; break; }
    }
    this._setMiniBossColor(actor);
    this.audio?.playRoar?.();
  }

  _setMiniBossColor(actor) {
    const data = this._variantData[actor._variantId];
    if (!data) return;
    const c = new THREE.Color(0.62, 0.42, 0.18);   // dark bronze; the amber arc-core adds menace
    const idx = actor.instanceIndex;
    actor.cr = c.r; actor.cg = c.g; actor.cb = c.b;
    this._paintActor(data, idx, c);
    this._markActorColorDirty(data);
  }

  // ==========================================================
  // HYBRID boss visual — rigged glTF for the boss + mini-boss
  // (grunts/elites stay procedural; model is cosmetic only)
  // ==========================================================

  // Load the skinned boss model ONCE. Async + fully guarded: any failure simply
  // leaves _modelFailed/!_modelReady so every boss renders procedurally.
  _loadBossModel() {
    let loader;
    try { loader = new GLTFLoader(); }
    catch (e) { this._modelFailed = true; return; }
    loader.load(
      BOSS_MODEL_URL,
      (gltf) => {
        // Module may have been torn down while the asset was in flight.
        if (this._disposed) { this._disposeGltf(gltf && (gltf.scene || (gltf.scenes && gltf.scenes[0]))); return; }
        try {
          const proto = gltf.scene || (gltf.scenes && gltf.scenes[0]);
          if (!proto) { this._modelFailed = true; return; }
          proto.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(proto);
          this._modelMinY   = isFinite(box.min.y) ? box.min.y : 0;
          this._modelHeight = Math.max(1e-3, (box.max.y - box.min.y) || 1);
          this._modelProto  = proto;
          this._modelClips  = gltf.animations || [];
          this._modelReady  = true;
        } catch (e) { this._modelFailed = true; }
      },
      undefined,
      () => { this._modelFailed = true; },   // network/parse error → procedural fallback
    );
  }

  _findClip(suffix) {
    const clips = this._modelClips;
    if (!clips) return null;
    for (let i = 0; i < clips.length; i++) {
      const c = clips[i];
      if (c && typeof c.name === 'string' && c.name.endsWith(suffix)) return c;
    }
    return null;
  }

  _mkAction(mixer, suffix) {
    const clip = this._findClip(suffix);
    if (!clip) return null;
    const act = mixer.clipAction(clip);
    return act || null;
  }

  // Per-frame: ensure a clone exists for every live boss + mini-boss (up to the
  // model pool cap), then update / cull / dispose each tracked unit. With the ~5×
  // population this can be up to ~10 skinned units, so it also applies the A54
  // animation LOD: only the nearest BOSS_ANIM_FULL_BUDGET *visible* mechs re-skin
  // every frame, other visible ones throttle, off-screen ones freeze. Allocation
  // free (distance/visibility cached on the unit object; rank via a tiny O(n²)
  // pass, n ≤ BOSS_MODEL_MAX).
  _syncBossModels(dt) {
    if (this._modelReady && !this._modelFailed) {
      const bosses = this._bosses;
      for (let i = 0; i < bosses.length; i++) this._ensureBossUnit(bosses[i]);
      const minis = this._miniBosses;
      for (let i = 0; i < minis.length; i++) this._ensureBossUnit(minis[i]);
    }
    const units = this._bossUnits;
    if (units.length === 0) return;
    const failed = this._modelFailed;   // if the model ever fails, tear clones down → procedural reappears

    // Pass 1 — dispose dead/failed clones; for survivors cache squared distance to
    // the player + visibility (reused below for the anim-LOD ranking).
    const px = this._lastPlayerPos.x, pz = this._lastPlayerPos.z;
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      // Failed/cleared, or dead (corpse has taken over): remove the model + dispose its mixer.
      if (failed || !u.actor || u.actor.state === 'dead') {
        this._disposeBossUnit(u);
        units.splice(i, 1);
        continue;
      }
      const a = u.actor;
      u._vis = !a._hiddenW && !a._phased;
      const ddx = px - a.position.x, ddz = pz - a.position.z;
      u._d2 = ddx * ddx + ddz * ddz;
    }

    // Pass 2 — pick an animation mode per unit and drive it. mode: 0 = full (every
    // frame), 1 = throttled (every Nth frame, accumulated dt), 2 = freeze (skip
    // skinning). A unit is FULL when it ranks within BOSS_ANIM_FULL_BUDGET by
    // distance among the VISIBLE units (so the nearest mechs always stay fully
    // animated regardless of how many cluster); other visible units throttle;
    // off-screen / distance-culled units freeze; dying units always animate so the
    // death completes. Ranking counts strictly-nearer visible peers — O(n²), n is
    // tiny and there is zero allocation.
    const n = units.length;
    for (let i = 0; i < n; i++) {
      const u = units[i];
      let mode;
      if (u.actor.state === 'dying') {
        mode = 0;
      } else if (!u._vis) {
        mode = 2;
      } else {
        let rank = 0;
        const d2 = u._d2;
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const v = units[j];
          if (!v._vis || v.actor.state === 'dying') continue;
          if (v._d2 < d2 || (v._d2 === d2 && j < i)) rank++;   // tie-break by index → stable, no double counting
        }
        mode = rank < BOSS_ANIM_FULL_BUDGET ? 0 : 1;
      }
      this._updateBossUnit(u, dt, mode);
    }
  }

  // Create a skinned clone for a boss-rank actor if one isn't already tracked.
  // Guarded by the pool cap: beyond BOSS_MODEL_MAX live clones the extra boss-rank
  // actors simply render procedurally (no clone, no crash, no leak).
  _ensureBossUnit(actor) {
    if (!actor || actor.state === 'dead') return;
    if (!(actor.boss || actor.miniBoss)) return;
    const units = this._bossUnits;
    if (units.length >= this._bossModelMax) return;   // pool cap reached → procedural fallback for the extras
    for (let i = 0; i < units.length; i++) if (units[i].actor === actor) return;   // no duplicates
    this._createBossUnit(actor);
  }

  _createBossUnit(actor) {
    let root = null;
    try {
      root = skeletonClone(this._modelProto);
      if (!root) throw new Error('SkeletonUtils.clone returned null');
      root.traverse((o) => {
        if (o.isMesh || o.isSkinnedMesh) { o.castShadow = false; o.receiveShadow = false; o.frustumCulled = false; }
      });
      // Scale the model to match the procedural silhouette it replaces (height-led;
      // uniform so the model keeps its own proportions). sizeVar/propH are baked at
      // promotion and never change, so the scale is computed once here.
      const localH   = BOSS_BODY_LOCAL_HEIGHT[actor._variantId] || 2.0;
      const desiredH = localH * (actor.sizeVar || 1) * (actor.propH || 1);
      const scale    = desiredH / this._modelHeight;
      root.scale.setScalar(scale);
      const footY = this._modelMinY * scale;           // lift so the lowest vertex sits on the ground
      root.position.set(actor.position.x, actor.position.y - footY, actor.position.z);
      root.rotation.set(0, actor.yaw + BOSS_MODEL_YAW, 0);

      const mixer = new THREE.AnimationMixer(root);
      const actions = {
        idle:   this._mkAction(mixer, BOSS_CLIP_IDLE),
        walk:   this._mkAction(mixer, BOSS_CLIP_WALK),
        run:    this._mkAction(mixer, BOSS_CLIP_RUN),
        attack: this._mkAction(mixer, BOSS_CLIP_ATTACK),
        death:  this._mkAction(mixer, BOSS_CLIP_DEATH),
      };
      const unit = {
        actor, root, mixer, actions,
        current: null, state: '',
        footY, deathPlaying: false, lastAtk: 0,
        _d2: 0, _vis: true, _animAcc: 0,   // anim-LOD scratch (set each frame in _syncBossModels)
      };
      this.scene.add(root);
      this._bossPlay(unit, 'idle', 0, false, false);   // sensible first pose (no pop-in)
      this._bossUnits.push(unit);
    } catch (e) {
      // Anything went wrong → revert this actor (and all clones) to procedural.
      this._modelFailed = true;
      if (root && root.parent) this.scene.remove(root);
    }
  }

  // Crossfade a unit to a logical anim state. Allocation-free; graceful fallback
  // when a clip is missing (run→walk→idle, attack/death→idle). `once` clamps a
  // one-shot (attack/death); `restart` re-triggers from frame 0 (Punch retrigger).
  _bossPlay(unit, name, fade, once, restart) {
    const acts = unit.actions;
    let next = acts[name];
    if (!next) {
      if (name === 'run')       next = acts.walk || acts.idle;
      else if (name === 'walk') next = acts.idle;
      else if (name === 'attack') next = acts.idle;
      else if (name === 'death')  next = null;
      else next = acts.idle;
    }
    if (!next) return false;
    if (next === unit.current && !restart) { unit.state = name; return true; }
    if (once) { next.setLoop(THREE.LoopOnce, 1); next.clampWhenFinished = true; }
    else      { next.setLoop(THREE.LoopRepeat, Infinity); next.clampWhenFinished = false; }
    next.enabled = true;
    next.setEffectiveWeight(1);
    next.setEffectiveTimeScale(1);
    next.reset();
    if (unit.current && unit.current !== next && fade > 0) next.crossFadeFrom(unit.current, fade, false);
    next.play();
    unit.current = next;
    unit.state = name;
    return true;
  }

  // Sync one clone to its actor: transform (feet on ground, face yaw), visibility
  // (hidden when the actor is distance-culled / phased) and animation state. The
  // transform is updated every frame while visible (cheap) regardless of the anim
  // LOD `mode` (0 full / 1 throttle / 2 freeze) applied to the skinning below.
  _updateBossUnit(unit, dt, mode) {
    const a = unit.actor;
    const root = unit.root;
    const visible = unit._vis;
    if (root.visible !== visible) root.visible = visible;
    if (visible) {
      root.position.set(a.position.x, a.position.y - unit.footY, a.position.z);
      root.rotation.y = a.yaw + BOSS_MODEL_YAW;
      // Hide the procedural body the model replaces. Only needed while the actor is
      // actually composed (within cull → visible); when distance-culled the main
      // loop already zeroed it, so we skip the extra dirtying.
      this._hideProceduralActor(a);
    }
    this._updateBossAnim(unit, dt, mode);
  }

  // `mode`: 0 = full (advance skinning every frame), 1 = throttle (advance every
  // BOSS_FAR_THROTTLE-th frame with accumulated dt), 2 = freeze (skip skinning).
  // Death always animates fully (it's brief + drives the corpse handoff look).
  _updateBossAnim(unit, dt, mode) {
    const a = unit.actor;

    // Dying → play Death ONCE, sped to finish within the corpse-handoff window.
    if (a.state === 'dying') {
      if (!unit.deathPlaying) {
        if (this._bossPlay(unit, 'death', 0.12, true, true)) {
          const act = unit.actions.death;
          const clip = act && (act.getClip ? act.getClip() : act._clip);
          if (act && clip && clip.duration > 0) {
            let ts = clip.duration / DYING_DURATION;
            if (ts < 0.5) ts = 0.5; else if (ts > 3) ts = 3;
            act.setEffectiveTimeScale(ts);
          }
        }
        unit.deathPlaying = true;
      }
      unit.mixer.update(dt + unit._animAcc); unit._animAcc = 0;
      return;
    }

    // Freeze (off-screen / distance-culled): skip the expensive skinning entirely.
    // Don't accumulate dt → it resumes from the frozen pose when it reappears (no
    // sudden multi-second jump). The transform already tracked the actor in
    // _updateBossUnit, so it pops back in the right place.
    if (mode === 2) return;

    // Locomotion / attack state from the EXISTING actor fields (visual only). This
    // selection stays per-frame (cheap) so a throttled unit is in the right state
    // whenever its mixer does advance.
    let desired;
    if (a.attackTimer > 0 && unit.actions.attack) {
      desired = 'attack';
    } else {
      const vx = a.velocity.x, vz = a.velocity.z;
      const speed = Math.sqrt(vx * vx + vz * vz);
      const runT = (a.spec.speed || 6) * BOSS_RUN_FRAC;
      if (speed > runT)            desired = 'run';
      else if (speed > BOSS_WALK_MIN) desired = 'walk';
      else                         desired = 'idle';
    }

    if (desired === 'attack') {
      const edge = a.attackTimer > unit.lastAtk + 1e-4;     // new strike committed → restart Punch
      if (unit.state !== 'attack' || edge) this._bossPlay(unit, 'attack', 0.08, true, true);
    } else if (unit.state !== desired) {
      this._bossPlay(unit, desired, BOSS_MODEL_FADE, false, false);
    }
    unit.lastAtk = a.attackTimer;

    if (mode === 1) {
      // Throttled far boss: bank dt, advance the mixer every Nth frame (staggered
      // by instanceIndex so the far herd doesn't re-skin on the same frame).
      unit._animAcc += dt;
      if (((this._frame + a.instanceIndex) % BOSS_FAR_THROTTLE) === 0) {
        unit.mixer.update(unit._animAcc); unit._animAcc = 0;
      }
    } else {
      unit.mixer.update(dt + unit._animAcc); unit._animAcc = 0;   // full (flush any carried-over dt)
    }
  }

  // Collapse a single actor's procedural body + limb instances to a point so only
  // the glTF model shows. Mirrors the dead/hidden branch in _composeActor and
  // marks the variant dirty so the zeroed matrices flush this frame.
  _hideProceduralActor(actor) {
    const data = this._variantData[actor._variantId];
    if (!data) return;
    const idx0 = actor.instanceIndex;
    const z = this._zeroMat;
    const bm = data.bodyMeshes;
    for (let i = 0; i < bm.length; i++) bm[i].setMatrixAt(idx0, z);
    const lm = data.limbMeshes;
    for (let i = 0; i < lm.length; i++) { lm[i].setMatrixAt(idx0 * 2, z); lm[i].setMatrixAt(idx0 * 2 + 1, z); }
    data._dirty = true;
  }

  // Remove a clone from the scene + free its mixer. Geometry/materials are SHARED
  // with the proto (SkeletonUtils.clone) and other clones, so they are freed only
  // once at full teardown (_disposeBossModel) — NOT here.
  _disposeBossUnit(unit) {
    if (!unit) return;
    const mixer = unit.mixer;
    if (mixer) { try { mixer.stopAllAction(); if (unit.root) mixer.uncacheRoot(unit.root); } catch (e) { /* ignore */ } }
    if (unit.root && unit.root.parent) this.scene.remove(unit.root);
    unit.actor = null; unit.root = null; unit.mixer = null; unit.actions = null; unit.current = null;
  }

  // Full teardown: drop every live clone, then dispose the shared proto geometry +
  // materials exactly once.
  _disposeBossModel() {
    const units = this._bossUnits;
    if (units) { for (let i = 0; i < units.length; i++) this._disposeBossUnit(units[i]); units.length = 0; }
    this._disposeGltf(this._modelProto);
    this._modelProto = null; this._modelClips = null; this._modelReady = false;
  }

  _disposeGltf(proto) {
    if (!proto || typeof proto.traverse !== 'function') return;
    proto.traverse((o) => {
      if (o.isMesh || o.isSkinnedMesh) {
        if (o.geometry) o.geometry.dispose();
        const m = o.material;
        if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) if (m[i]) m[i].dispose(); }
        else if (m) m.dispose();
      }
    });
  }

  /**
   * Free GPU resources held by all variant InstancedMeshes.
   */
  dispose() {
    this._disposed = true;
    this._disposeBossModel();   // drop boss/mini-boss clones + the shared glTF proto
    const drop = (mesh) => {
      if (!mesh) return;
      this.scene.remove(mesh);
      if (mesh.geometry) mesh.geometry.dispose();
      if (mesh.material) mesh.material.dispose();
    };
    for (let v = 0; v < this._variantData.length; v++) {
      const data = this._variantData[v];
      if (!data) continue;
      for (const m of data.bodyMeshes) drop(m);
      for (const m of data.limbMeshes) drop(m);
    }
    if (this._corpsePools) { for (const p of this._corpsePools) if (p) p.dispose(); }
    if (this._corpseMat) { this._corpseMat.dispose(); this._corpseMat = null; }
    drop(this._blobMesh);
    if (this._blobTex) { this._blobTex.dispose(); this._blobTex = null; }
    if (this._projectiles) { this._projectiles.dispose(); this._projectiles = null; }
    this._variantData = [];
  }

  // ==========================================================
  // Internals — AI + matrix composition
  // ==========================================================

  _updateAI(actor, dt, playerPos, onPlayerDamage, dx, dz, d2) {
    const def     = actor.spec;
    const dist    = Math.sqrt(d2);
    const attackR = def.bodyRadius + 0.9;
    if (actor.attackCooldown > 0) actor.attackCooldown -= dt;

    let desiredSpeed  = 0;
    let desiredYaw    = actor.yaw;
    let triggerAttack = false;

    if (actor._shieldT > 0) actor._shieldT -= dt;   // repair-drone shield decays

    // Special roles + the mini-boss take over movement/attacks (carved from the
    // legion). They report a desired speed/heading via _rs/_ry (a negative speed
    // back-pedals while still facing the player → ranged kiting); otherwise we
    // fall through to the default melee march AI.
    let handled = false;
    if (actor.miniBoss) handled = this._miniBossControl(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, d2, def);
    else if (actor.role) handled = this._roleBehavior(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, d2, def);

    if (handled) {
      actor.state = 'chase';
      desiredSpeed = this._rs;
      desiredYaw = this._ry;
    } else if (dist <= attackR) {
      actor.state = 'attack';
      desiredSpeed = 0;
      desiredYaw   = Math.atan2(dx, dz);
      if (actor.attackCooldown <= 0) {
        actor.attackCooldown = ATTACK_COOLDOWN;
        actor.attackTimer = 0.3;          // lunge + arm-raise window
        triggerAttack = true;
        // Juggernaut/Titan-Mech wind-up TELEGRAPH: electric-cyan ground warning
        // ring as the mech commits to a slam (near only; one-shot per attack).
        if ((actor.elite || actor.boss) && this._fx && typeof this._fx.telegraph === 'function' && d2 < 85 * 85) {
          this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
          const tr = def.targetRadius * actor.sizeVar * (actor.boss ? 2.4 : 1.7);
          this._fx.telegraph(this._vBlob, tr, 0.5, 0.8, 1.0);
          // Gathering-power CHARGE-UP at the mech's fist height (electric cyan).
          if (typeof this._fx.chargeUp === 'function') {
            this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z);
            this._fx.chargeUp(this._vBlob, (actor.boss ? 1.5 : 1.05) * actor.sizeVar, 0.5, 0.8, 1.0);
          }
        }
      }
    } else if (dist < AGGRO_RADIUS) {
      actor.state = 'chase';
      desiredSpeed = def.speed;
      desiredYaw   = Math.atan2(dx, dz);
    } else {
      if (actor.state !== 'wander') actor.state = 'wander';
      actor.wanderTimer -= dt;
      if (actor.wanderTimer <= 0) {
        actor.wanderTimer = 2 + this._rng() * 3;
        actor.wanderYaw   = this._rng() * Math.PI * 2;
      }
      desiredYaw   = actor.wanderYaw;
      desiredSpeed = def.speed * 0.30;
    }

    // Smooth-rotate actor.yaw toward desiredYaw using the variant's turn rate.
    let yawDiff = desiredYaw - actor.yaw;
    while (yawDiff >  Math.PI) yawDiff -= Math.PI * 2;
    while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
    const maxTurn = def.turnRate * dt;
    if (yawDiff >  maxTurn) yawDiff =  maxTurn;
    if (yawDiff < -maxTurn) yawDiff = -maxTurn;
    actor.yaw += yawDiff;
    // Smoothed angular velocity → the chassis banks INTO turns (read in compose).
    const angInst = dt > 1e-4 ? yawDiff / dt : 0;
    actor.angVel += (angInst - actor.angVel) * Math.min(1, dt * 6);

    // Integrate horizontal position. A robot normally walks along its smoothed
    // facing, but a turn-rate-limited facing makes a fast MELEE chaser carve a
    // circle AROUND the player rather than reaching it: its minimum turn radius
    // (speed / turnRate) is wider than the attack-stop ring (bodyRadius + 0.9),
    // so it can never get close enough to switch to 'attack' and keeps orbiting.
    // For the melee chase we therefore translate straight along the bearing to
    // the player so the mech closes HEAD-ON and lands in its attack ring.
    // Kiting roles (handled) and wander still move along their facing.
    let mvx = Math.sin(actor.yaw);
    let mvz = Math.cos(actor.yaw);
    if (!handled && actor.state === 'chase' && dist > 1e-4) {
      const invd = 1 / dist;     // unit vector toward the player (no allocation)
      mvx = dx * invd;
      mvz = dz * invd;
    }
    desiredSpeed *= this._waveAggroMul;   // per-wave aggression ramp (capped)
    let nx = actor.position.x + mvx * desiredSpeed * dt;
    let nz = actor.position.z + mvz * desiredSpeed * dt;

    const lim = this.worldHalfSize - 4;
    let bumped = false;
    if (nx >  lim) { nx =  lim; bumped = true; }
    if (nx < -lim) { nx = -lim; bumped = true; }
    if (nz >  lim) { nz =  lim; bumped = true; }
    if (nz < -lim) { nz = -lim; bumped = true; }
    if (bumped) actor.wanderTimer = 0;

    actor.position.x = nx;
    actor.position.z = nz;
    actor.velocity.set(mvx * desiredSpeed, 0, mvz * desiredSpeed);

    // Snap feet to terrain every frame.
    actor.position.y = this.terrainSampler(nx, nz);

    // Optic/visor tracking toward the player (used in compose at full detail).
    if (dist < AGGRO_RADIUS) {
      let ay = Math.atan2(dx, dz) - actor.yaw;
      ay = Math.atan2(Math.sin(ay), Math.cos(ay));
      if (ay > 0.6) ay = 0.6; else if (ay < -0.6) ay = -0.6;
      actor.aimYaw += (ay - actor.aimYaw) * Math.min(1, dt * 8);
    } else if (actor.aimYaw !== 0) {
      actor.aimYaw += -actor.aimYaw * Math.min(1, dt * 6);
    }

    // Gait phase LOCKED to ground speed so stride length tracks distance travelled
    // (the planted foot doesn't skate): ~1× cadence at the variant's nominal speed,
    // capped, with a small idle-shuffle floor when standing.
    const moveSpeed = Math.hypot(actor.velocity.x, actor.velocity.z);
    let gscale = moveSpeed > 0.3 ? moveSpeed / (def.speed || 1) : 0;
    if (gscale > 1.8) gscale = 1.8;
    actor.phase += dt * def.gaitRate * (gscale > 0 ? gscale : 0.18);

    // Lean targets (smoothed): pitch forward proportional to speed (lean into a
    // charge), roll banked opposite the turn rate. Both decay back when stopped.
    const leanPT = Math.min(1.5, moveSpeed / (def.speed || 1)) * (def.leanAccel ?? 0.05);
    actor.leanPitch += (leanPT - actor.leanPitch) * Math.min(1, dt * 5);
    let leanRT = -actor.angVel * (def.leanTurn ?? 0.08);
    if (leanRT > 0.3) leanRT = 0.3; else if (leanRT < -0.3) leanRT = -0.3;
    actor.leanRoll += (leanRT - actor.leanRoll) * Math.min(1, dt * 5);

    // Smoothed gait weight (0 standing → 1 striding): body sway, footfall settle
    // and idle servo motion crossfade on this instead of popping at the velocity
    // threshold — a cleaner start/stop blend (read in _composeActor / _composeLimbs).
    const gwTarget = Math.min(1, moveSpeed / (def.speed * 0.6 || 1));
    actor.gaitWeight += (gwTarget - actor.gaitWeight) * Math.min(1, dt * 8);

    if (this._fx) this._movementFx(actor, desiredSpeed, d2, dt);

    if (triggerAttack && typeof onPlayerDamage === 'function') {
      try { onPlayerDamage(def.damage * (actor.elite ? actor.eliteDmgMul : 1)); } catch (e) { /* host errors are not ours */ }
    }
  }

  // ----------------------------------------------------------
  // Special-role AI. Sets this._rs / this._ry (desired speed / heading; a
  // negative speed back-pedals while facing the player) and returns true when it
  // fully drives this frame's movement/attack; false → default melee march.
  // ----------------------------------------------------------
  _roleBehavior(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, d2, def) {
    if (actor.abilityCd > 0) actor.abilityCd -= dt;
    const role = actor.role;
    const faceYaw = Math.atan2(dx, dz);

    // BLINK — phase out, then re-materialize in a flanking spot near the player.
    if (role === ROLE_BLINK) {
      if (actor._phased) {
        this._rs = 0; this._ry = actor.yaw;
        actor.burrowT -= dt;
        if (actor.burrowT <= 0) this._emergeBlink(actor, playerPos);
        return true;
      }
      if (actor.abilityCd <= 0 && dist < AGGRO_RADIUS && dist > 8) { this._beginBlink(actor); this._rs = 0; this._ry = actor.yaw; return true; }
      return false;
    }

    // BOMBER — overloads and rushes; detonates near the player (AoE).
    if (role === ROLE_BOMBER) {
      if (dist < AGGRO_RADIUS * 1.4) {
        this._ry = faceYaw; this._rs = def.speed * 1.6;
        if (dist < 16) {
          actor.armed = Math.min(1, actor.armed + dt * 1.6);
          actor.flashTimer = FLASH_TIME; actor.flashMag = 1.2 + actor.armed;
          if (this._fx && typeof this._fx.emberTrail === 'function' && ((this._frame + actor.instanceIndex) & 3) === 0) {
            this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY * 0.8, actor.position.z);
            this._fx.emberTrail(this._vBlob, 0.5, 0.85, 1.0, 1.0 + actor.armed);   // cyan overload
          }
        }
        if (dist < 3.4) this._detonateBomber(actor, playerPos, onPlayerDamage);
        return true;
      }
      return false;
    }

    // GUNNER — ranged plasma kiter (fast direct bolts).
    if (role === ROLE_GUNNER) {
      const FIRE_MAX = 72;
      if (dist < FIRE_MAX && dist > 5) {
        this._ry = faceYaw;
        this._rs = dist < 20 ? -def.speed * 0.6 : (dist > 46 ? def.speed * 0.55 : 0);   // kite to mid-range
        if (actor.windup > 0) { actor.windup -= dt; if (actor.windup <= 0) this._fireBolt(actor, playerPos, def); }
        else if (actor.abilityCd <= 0) {
          // Only commit to a (now ~10× rarer) bolt with line of sight to the player.
          if (this._losToPlayer(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z, playerPos)) {
            actor.windup = 0.34; actor.abilityCd = (1.3 + this._rng() * 0.7) * RANGED_FIRE_MUL; this._boltTelegraph(actor, def);
          } else { actor.abilityCd = LOS_RETRY; }
        }
        return true;
      }
      return false;
    }

    // ARTILLERY — lobs ballistic shells onto the player's position (splash).
    if (role === ROLE_ARTILLERY) {
      const FIRE_MIN = 16, FIRE_MAX = 110;
      if (dist < FIRE_MAX && dist > FIRE_MIN) {
        this._ry = faceYaw;
        this._rs = dist < 30 ? -def.speed * 0.4 : 0;       // hold / shuffle back
        if (actor.windup > 0) { actor.windup -= dt; if (actor.windup <= 0) this._fireShell(actor, playerPos, def); }
        else if (actor.abilityCd <= 0) {
          // Straight-line LOS gates the (now ~10× rarer) shell too: no lobbing
          // blind through a building at a fully-covered player.
          if (this._losToPlayer(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z, playerPos)) {
            actor.windup = 0.6; actor.abilityCd = (2.6 + this._rng() * 1.2) * RANGED_FIRE_MUL; this._shellTelegraph(actor, playerPos, def);
          } else { actor.abilityCd = LOS_RETRY; }
        }
        return true;
      }
      return false;
    }

    // FABRICATOR — hangs back and assembles reinforcements from the wreck pool.
    if (role === ROLE_FABRICATOR) {
      if (dist < AGGRO_RADIUS && dist > 4) {
        this._ry = faceYaw;
        this._rs = dist < 28 ? -def.speed * 0.5 : (dist > 46 ? def.speed * 0.5 : 0);
        if (actor.windup > 0) { actor.windup -= dt; if (actor.windup <= 0) this._fabricate(actor); }
        else if (actor.abilityCd <= 0) {
          actor.windup = 0.7; actor.abilityCd = 8 + this._rng() * 3;
          if (this._fx && typeof this._fx.summonPortal === 'function' && d2 < 120 * 120) {
            this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
            this._fx.summonPortal(this._vBlob, 1.3, 0.5, 0.85, 1.0);   // cyan assembly tell
          }
        }
        return true;
      }
      return false;
    }

    // REPAIR — engineer; melees normally but pulses a repair field on cooldown.
    if (role === ROLE_REPAIR) {
      if (dist < AGGRO_RADIUS && actor.abilityCd <= 0) { actor.abilityCd = 4 + this._rng() * 2; this._repairAllies(actor); }
      return false;
    }

    return false;
  }

  // Line-of-sight gate to the player torso via the world obstacleSampler. Called
  // only at fire-decision time (now ~10× rarer) so plasma bolts / shells / volleys
  // never pass through buildings. Returns true (fire allowed) when clear OR when
  // this map exposes no obstacleSampler (graceful fallback).
  _losToPlayer(ax, ay, az, playerPos) {
    return losClear(this.obstacleSampler, ax, ay, az, playerPos.x, playerPos.y + 1.0, playerPos.z, 3.5, 16, 0.4);
  }

  _boltTelegraph(actor, def) {
    if (!this._fx || typeof this._fx.chargeUp !== 'function') return;
    this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z);
    this._fx.chargeUp(this._vBlob, 0.6 * actor.sizeVar, 0.5, 0.85, 1.0);   // cyan gather
  }

  _fireBolt(actor, playerPos, def) {
    if (!this._projectiles) return;
    const aim = def.aimOffsetY * actor.sizeVar;
    const fxx = Math.sin(actor.yaw), fzz = Math.cos(actor.yaw);
    const ox = actor.position.x + fxx * 0.4, oy = actor.position.y + aim, oz = actor.position.z + fzz * 0.4;
    const tx = playerPos.x, ty = playerPos.y + 1.0, tz = playerPos.z;
    this._projectiles.spawn(ox, oy, oz, tx - ox, ty - oy, tz - oz, 46,
      0.42 * actor.sizeVar, 0.5, 0.9, 1.0, def.damage * 0.85, 0.7, { life: 2.2, kind: 0 });
    actor.recoil = 1;                 // plasma-bolt kick (read in compose: brace back + arm jolt)
    this.audio?.playBeam?.();
  }

  _shellTelegraph(actor, playerPos, def) {
    if (!this._fx) return;
    if (typeof this._fx.telegraph === 'function') {   // mark the predicted landing zone
      this._vBlob.set(playerPos.x, this.terrainSampler(playerPos.x, playerPos.z), playerPos.z);
      this._fx.telegraph(this._vBlob, 2.6, 1.0, 0.55, 0.2);
    }
    if (typeof this._fx.chargeUp === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar, actor.position.z);
      this._fx.chargeUp(this._vBlob, 0.9 * actor.sizeVar, 1.0, 0.6, 0.25);
    }
  }

  // Ballistic lobbed shell: solve a simple arc (fixed gravity) so it lands on the
  // player's current position; a generous hit radius makes it a splash threat.
  _fireShell(actor, playerPos, def) {
    if (!this._projectiles) return;
    const ox = actor.position.x, oy = actor.position.y + def.aimOffsetY * actor.sizeVar, oz = actor.position.z;
    const tx = playerPos.x, ty = playerPos.y + 0.5, tz = playerPos.z;
    const g = 26;
    const dh = Math.hypot(tx - ox, tz - oz);
    const T = Math.max(0.7, Math.min(2.2, dh / 26));        // flight time scales with range
    const vx = (tx - ox) / T, vz = (tz - oz) / T;
    const vy = (ty - oy) / T + 0.5 * g * T;                  // launch up so it arcs back down onto the target
    const speed = Math.hypot(vx, vy, vz);
    this._projectiles.spawn(ox, oy, oz, vx, vy, vz, speed, 0.8 * actor.sizeVar,
      1.0, 0.55, 0.2, def.damage * 1.1, 2.0, { life: T + 0.35, grav: g, splash: 2.6, kind: 0 });
    actor.recoil = 1.3;              // heavy shell launch — a bigger, slower-settling kick
    this.audio?.playExplosion?.();
  }

  _detonateBomber(actor, playerPos, onPlayerDamage) {
    const def = actor.spec;
    const aim = def.aimOffsetY * actor.sizeVar;
    const ex = actor.position.x, ey = actor.position.y + aim, ez = actor.position.z;
    const ddx = playerPos.x - ex, ddy = (playerPos.y + 1) - ey, ddz = playerPos.z - ez;
    const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
    const blast = 6.5;
    if (d < blast && typeof onPlayerDamage === 'function') {
      const fall = d < 3 ? 1 : 1 - (d - 3) / (blast - 3);
      try { onPlayerDamage(def.damage * 2.2 * Math.max(0.25, fall)); } catch (e) { /* host */ }
    }
    if (this._fx) {
      this._vBlob.set(ex, ey, ez);
      if (typeof this._fx.explosion === 'function') this._fx.explosion(this._vBlob, 2.4);
      if (typeof this._fx.empBurst === 'function') this._fx.empBurst(this._vBlob, 1.6, 0.5, 0.85, 1.0);
      if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vBlob, 1.8, 'metal');
      this._vBlob.set(ex, this.terrainSampler(ex, ez), ez);
      if (typeof this._fx.shockwave === 'function') this._fx.shockwave(this._vBlob, 3.2);
      if (typeof this._fx.decal === 'function') this._fx.decal(this._vBlob, 2.4, 'scorch');
    }
    this.audio?.playExplosion?.();
    if (actor.state !== 'dying' && actor.state !== 'dead') { actor.state = 'dying'; actor.dyingTimer = DYING_DURATION; }
  }

  _beginBlink(actor) {
    actor._phased = true;
    actor.burrowT = 0.45 + this._rng() * 0.35;
    if (this._fx) {
      this._vBlob.set(actor.position.x, actor.position.y + actor.spec.aimOffsetY * actor.sizeVar, actor.position.z);
      this._vDir.set(0, 1, 0);
      if (typeof this._fx.impactSpark === 'function') this._fx.impactSpark(this._vBlob, this._vDir, 'energy', 1.1);
      if (typeof this._fx.empBurst === 'function') this._fx.empBurst(this._vBlob, 1.0, 0.5, 0.85, 1.0);   // HIGH/ULTRA extra
    }
    this.audio?.playBeam?.();
  }

  _emergeBlink(actor, playerPos) {
    actor._phased = false;
    actor.burrowT = 0;
    actor.abilityCd = 3.5 + this._rng() * 2.5;
    const a = this._rng() * Math.PI * 2;
    const r = 6 + this._rng() * 7;
    let x = playerPos.x + Math.cos(a) * r;
    let z = playerPos.z + Math.sin(a) * r;
    const lim = this.worldHalfSize - 4;
    if (x > lim) x = lim; else if (x < -lim) x = -lim;
    if (z > lim) z = lim; else if (z < -lim) z = -lim;
    actor.position.set(x, this.terrainSampler(x, z), z);
    actor._hiddenW = false;
    if (this._fx && typeof this._fx.assembleIn === 'function') { this._vBlob.set(x, actor.position.y, z); this._fx.assembleIn(this._vBlob, 1.1); }
  }

  _fabricate(actor) {
    this.audio?.playRoar?.();
    const maxSummon = 2;
    let summoned = 0;
    for (let i = 0; i < this._actors.length && summoned < maxSummon; i++) {
      const m = this._actors[i];
      if (m === actor || m.state !== 'dead' || m.elite || m.boss || m.miniBoss) continue;
      const a = this._rng() * Math.PI * 2;
      const r = 3.5 + this._rng() * 4;
      let x = actor.position.x + Math.cos(a) * r;
      let z = actor.position.z + Math.sin(a) * r;
      const lim = this.worldHalfSize - 4;
      if (x > lim) x = lim; else if (x < -lim) x = -lim;
      if (z > lim) z = lim; else if (z < -lim) z = -lim;
      this._reviveRobot(m, x, z);
      if (this._fx && typeof this._fx.summonPortal === 'function') {
        this._vBlob.set(x, this.terrainSampler(x, z), z);
        this._fx.summonPortal(this._vBlob, 0.9, 0.5, 0.85, 1.0);
      }
      summoned++;
    }
  }

  _reviveRobot(a, x, z) {
    a.position.set(x, this.terrainSampler(x, z), z);
    a.velocity.set(0, 0, 0);
    a.yaw = this._rng() * Math.PI * 2; a.wanderYaw = a.yaw;
    a.hp = a.spec.hp * (a.elite ? JUGGER_HP_MUL : 1) * this._waveHpMul;
    a.state = 'wander'; a.phase = this._rng() * Math.PI * 2;
    a.attackCooldown = 0; a.wanderTimer = this._rng() * 2; a.dyingTimer = 0;
    a._hiddenW = false; a._phased = false; a.burrowT = 0; a._shieldT = 0; a.windup = 0; a.armed = 0;
    a.abilityCd = this._rng() * 2;
    this._aliveCount++;
  }

  _repairAllies(actor) {
    const R2 = 12 * 12;
    const ax = actor.position.x, az = actor.position.z;
    let healed = 0;
    for (let i = 0; i < this._actors.length; i++) {
      const m = this._actors[i];
      if (m.state === 'dead' || m.state === 'dying') continue;
      const ddx = m.position.x - ax, ddz = m.position.z - az;
      if (ddx * ddx + ddz * ddz > R2) continue;
      const hpMax = m._hpMax || m.spec.hp * (m.elite ? JUGGER_HP_MUL : 1);
      if (m.hp < hpMax) { m.hp = Math.min(hpMax, m.hp + hpMax * 0.25); m._shieldT = 2.2; healed++; }
      else if (m._shieldT < 1.6) m._shieldT = 1.6;
      if (healed >= 8) break;
    }
    this.audio?.playBeam?.();
    if (this._fx && typeof this._fx.healPulse === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y + actor.spec.aimOffsetY * actor.sizeVar, actor.position.z);
      this._fx.healPulse(this._vBlob, 1.4 + healed * 0.1, 0.5, 0.9, 1.0);
    }
  }

  // ----------------------------------------------------------
  // Mini-boss "Arc Warden" — multi-phase, fully telegraphed specials. Always
  // returns true (it owns its movement via _rs/_ry). Phases escalate by HP.
  // ----------------------------------------------------------
  _miniBossControl(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, d2, def) {
    const hpMax = actor._hpMax || actor.hp;
    const frac = hpMax > 0 ? actor.hp / hpMax : 1;
    const phase = frac > 0.66 ? 1 : frac > 0.33 ? 2 : 3;
    actor.mbPhase = phase;
    this._ry = Math.atan2(dx, dz);
    let mv = dist > 24 ? 0.7 : (dist < 13 ? -0.35 : 0.1);
    this._rs = def.speed * 0.85 * mv;
    if (phase === 3 && actor.mbState === 0) this._rs = def.speed * 1.0;

    if (actor.mbTimer > 0) actor.mbTimer -= dt;
    if (actor.mbVolleyCd > 0) actor.mbVolleyCd -= dt;   // throttles the ranged volley ~10×
    if (actor.mbState === 0) {
      if (actor.mbTimer <= 0 && dist < 95) {
        const roll = this._rng();
        let kind;
        if (phase === 1) kind = roll < 0.7 ? 'volley' : 'charge';
        else if (phase === 2) kind = roll < 0.45 ? 'volley' : (roll < 0.8 ? 'summon' : 'slam');
        else kind = roll < 0.4 ? 'volley' : (roll < 0.7 ? 'slam' : (roll < 0.85 ? 'summon' : 'charge'));
        // Throttle + LOS-gate the ranged volley; a cooling/blocked volley idles the
        // cast cycle without becoming an extra melee (melee cadence unchanged).
        if (kind === 'volley' &&
            (actor.mbVolleyCd > 0 ||
             !this._losToPlayer(actor.position.x, actor.position.y + def.aimOffsetY * actor.sizeVar * 1.1, actor.position.z, playerPos))) {
          this._endMiniBossAbility(actor, phase);
          return true;
        }
        if (kind === 'volley') actor.mbVolleyCd = MINIBOSS_VOLLEY_CD;
        actor.mbKind = kind; actor.mbState = 1;
        actor.mbTimer = (kind === 'slam' || kind === 'charge') ? 0.7 : 0.5;
        this._miniBossTelegraph(actor, kind, def);
      }
    } else if (actor.mbState === 1) {
      if (actor.mbTimer <= 0) { actor.mbState = 2; this._miniBossExecuteBegin(actor, phase); }
    } else {
      this._miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase, def);
    }
    return true;
  }

  _miniBossTelegraph(actor, kind, def) {
    if (!this._fx) return;
    const aim = def.aimOffsetY * actor.sizeVar;
    if ((kind === 'slam' || kind === 'charge') && typeof this._fx.telegraph === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
      this._fx.telegraph(this._vBlob, def.targetRadius * actor.sizeVar * 2.4, 0.5, 0.85, 1.0);
    }
    if (typeof this._fx.chargeUp === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y + aim, actor.position.z);
      this._fx.chargeUp(this._vBlob, 1.6 * actor.sizeVar, 0.5, 0.85, 1.0);
    }
    this.audio?.playRoar?.();
  }

  _miniBossExecuteBegin(actor, phase) {
    const kind = actor.mbKind;
    if (kind === 'volley') { actor.mbShots = phase === 3 ? 5 : 3; actor.mbTimer = 0; }
    else if (kind === 'summon') { this._fabricate(actor); this._endMiniBossAbility(actor, phase); }
    else if (kind === 'slam') { actor.mbTimer = 0; actor.mbShots = 1; }
    else if (kind === 'charge') { actor.mbShots = 1; actor.mbTimer = 0.5; }
  }

  _miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase, def) {
    const kind = actor.mbKind;
    if (kind === 'volley') {
      if (actor.mbTimer <= 0 && actor.mbShots > 0) {
        this._miniBossVolley(actor, playerPos, phase, def);
        actor.mbShots--;
        actor.mbTimer = 0.16;
        if (actor.mbShots <= 0) this._endMiniBossAbility(actor, phase);
      }
    } else if (kind === 'charge') {
      const ddx = playerPos.x - actor.position.x, ddz = playerPos.z - actor.position.z;
      const d = Math.hypot(ddx, ddz) || 1, inv = 1 / d;
      const rush = def.speed * 2.0;
      this._rs = rush; this._ry = Math.atan2(ddx, ddz);
      if (d < 3.5) {
        if (typeof onPlayerDamage === 'function') { try { onPlayerDamage(def.damage * 1.6); } catch (e) { /* host */ } }
        if (this._fx && typeof this._fx.impactSpark === 'function') { this._vBlob.set(playerPos.x, playerPos.y, playerPos.z); this._vDir.set(0, 1, 0); this._fx.impactSpark(this._vBlob, this._vDir, 'energy', 1.6); }
        this._endMiniBossAbility(actor, phase);
      } else if (actor.mbTimer <= 0) this._endMiniBossAbility(actor, phase);
    } else if (kind === 'slam') {
      const ex = actor.position.x, ez = actor.position.z;
      if (this._fx && typeof this._fx.groundSlam === 'function') {
        this._vBlob.set(ex, this.terrainSampler(ex, ez), ez);
        this._fx.groundSlam(this._vBlob, 3 + 3.6 * actor.sizeVar, 0.5, 0.85, 1.0);
      }
      if (this._fx && typeof this._fx.empBurst === 'function') { this._vBlob.set(ex, actor.position.y + def.aimOffsetY * actor.sizeVar, ez); this._fx.empBurst(this._vBlob, 2.0, 0.5, 0.85, 1.0); }
      const dx2 = playerPos.x - ex, dz2 = playerPos.z - ez;
      const slamR = 7.5;
      if (dx2 * dx2 + dz2 * dz2 < slamR * slamR && typeof onPlayerDamage === 'function') {
        try { onPlayerDamage(def.damage * 2.0); } catch (e) { /* host */ }
      }
      this.audio?.playExplosion?.();
      this._endMiniBossAbility(actor, phase);
    } else {
      this._endMiniBossAbility(actor, phase);
    }
  }

  _miniBossVolley(actor, playerPos, phase, def) {
    if (!this._projectiles) return;
    const aim = def.aimOffsetY * actor.sizeVar;
    const ox = actor.position.x, oy = actor.position.y + aim * 1.1, oz = actor.position.z;
    const baseYaw = Math.atan2(playerPos.x - ox, playerPos.z - oz);
    const spread = phase === 3 ? 5 : 3;
    const arc = 0.5;
    for (let k = 0; k < spread; k++) {
      const a = baseYaw + (k - (spread - 1) / 2) * (arc / Math.max(1, spread - 1));
      const diry = ((playerPos.y + 1) - oy) * 0.04;
      this._projectiles.spawn(ox, oy, oz, Math.sin(a), diry, Math.cos(a), 44,
        0.6 * actor.sizeVar, 0.5, 0.9, 1.0, def.damage * 0.8, 0.9, { life: 2.6, kind: 0, splash: 1.2 });
    }
    actor.recoil = 0.9;             // arc-volley kick per salvo
    this.audio?.playBeam?.();
  }

  _endMiniBossAbility(actor, phase) {
    actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0;
    actor.mbTimer = (phase === 3 ? 1.2 : phase === 2 ? 1.8 : 2.4) + this._rng() * 0.8;
  }

  // Heavy Mech footstep puffs + Recon dust trail (capped, near player only).
  _movementFx(actor, desiredSpeed, d2, dt) {
    if (d2 > 60 * 60) { actor.prevPhase = actor.phase; return; }
    const def = actor.spec;
    if ((def.id === V_HEAVY || def.id === V_BRUISER) && desiredSpeed > 1) {
      const p0 = Math.floor(actor.prevPhase / Math.PI);
      const p1 = Math.floor(actor.phase / Math.PI);
      if (p1 !== p0) {
        this._vDir.set(actor.position.x, actor.position.y + 0.05, actor.position.z);
        const it = 1 - Math.sqrt(d2) / 60;   // distance-fade within the near band
        if (typeof this._fx.groundRipple === 'function') this._fx.groundRipple(this._vDir, 0.9 * actor.sizeVar, it);
        else this._fx.dustKick(this._vDir, 0.8);
      }
    } else if (def.id === V_RECON && desiredSpeed > def.speed * 0.7) {
      actor.fxTimer -= dt;
      if (actor.fxTimer <= 0) {
        actor.fxTimer = 0.1;
        const bx = actor.position.x - Math.sin(actor.yaw) * 0.4;
        const bz = actor.position.z - Math.cos(actor.yaw) * 0.4;
        this._vDir.set(bx, actor.position.y + 0.05, bz);
        this._fx.dustTrail(this._vDir, 0.5);
      }
    }
    actor.prevPhase = actor.phase;
  }

  _composeActor(actor, detail, hidden, near) {
    const data = this._variantData[actor._variantId];
    if (!data) return;
    data._dirty = true;               // this variant changed → flush its buffers
    const def   = data.def;
    const dying = actor.state === 'dying';
    const dead  = actor.state === 'dead';
    // Capture peak HP at full health (spawn / revive / promote all compose at
    // full HP) so the battle-damage smoke can key off a ~⅓-HP threshold later.
    if (!dead && !dying && actor.hp > (actor._hpMax || 0)) actor._hpMax = actor.hp;

    // Dead OR distance-culled OR blinked-out (phased): collapse to a point → hidden.
    if (dead || hidden || actor._phased) {
      this._vPos.set(actor.position.x, actor.position.y, actor.position.z);
      this._mActor.compose(this._vPos, this._qIdent, this._zeroScale);
      const idx0 = actor.instanceIndex;
      for (const m of data.bodyMeshes) m.setMatrixAt(idx0, this._mActor);
      for (const lm of data.limbMeshes) { lm.setMatrixAt(idx0 * 2, this._mActor); lm.setMatrixAt(idx0 * 2 + 1, this._mActor); }
      if (actor._eliteSlot >= 0) this._releaseElite(actor);
      return;
    }

    // Dying ends in (approximately) the resting wreck pose so the handoff to the
    // persistent corpse is seamless: topple forward, flatten, settle.
    const dyingU = dying ? (1 - actor.dyingTimer / DYING_DURATION) : 0;
    const heavy  = def.id === V_HEAVY;
    // Dramatic collapse → resting wreck pose: eased topple + early buckle + a
    // sideways lurch that settles flat (ends at the corpse pose for a seamless handoff).
    let pitch    = dying ? (dyingU * dyingU) * 1.15 : 0;
    const sink   = dying ? (dyingU * (2 - dyingU)) * 0.13 : 0; // gentle settle (corpse rests here)
    const deathRoll = dying ? Math.sin(dyingU * Math.PI) * 0.16 * ((actor.instanceIndex & 1) ? 1 : -1) : 0;
    const dieScaleY = dying ? (1 - dyingU * 0.5) : 1;         // flatten down to the wreck height

    // ── Body posture ──────────────────────────────────────────────────────
    // `moving` gates branchy logic; `gw` (smoothed gait weight, 0 idle → 1 striding)
    // scales the gait sway / footfall settle / idle motion so start↔stop crossfades
    // cleanly instead of popping at the velocity threshold. Lean (charge + bank) is
    // smoothed in _updateAI and simply read here.
    const moving = !dying && (actor.velocity.x * actor.velocity.x + actor.velocity.z * actor.velocity.z) > 0.5;
    const gw = dying ? 0 : (actor.gaitWeight || 0);
    let exYaw = 0, exRoll = 0;
    let bob = dying ? 0 : Math.sin(actor.phase * 2) * def.bobAmp;
    if (!dying) { exRoll += actor.leanRoll || 0; pitch += actor.leanPitch || 0; }   // bank into turns + lean into a charge
    if (detail && gw > 0.01) {
      exRoll += Math.sin(actor.phase) * (def.swayAmp ?? 0.06) * gw;   // weight-shift onto the stance leg
      pitch  += Math.sin(actor.phase * 2) * 0.025 * gw;               // chassis gait-nod (once per footfall)
      // Heavy mechanical FOOTFALL SETTLE: a sharp suspension dip at each foot-plant
      // (twice per stride), squared for a crisp stomp impact, weighted per variant
      // (heavy/bruiser stomp hard; recon barely dips). Faded by gw so it eases in/out.
      const tro = Math.max(0, -Math.sin(actor.phase * 2));
      bob -= tro * tro * (def.settleAmp ?? 0.03) * gw;
    }
    if (near && !dying && gw < 0.985) {
      const ia = (def.idleAmp ?? 1) * (1 - gw);                       // idle fades out as it strides off
      exYaw += Math.sin(this._time * 1.1 + actor.swayPhase) * 0.045 * ia;   // idle servo scan
      bob   += Math.sin(this._time * 1.6 + actor.swayPhase) * 0.018 * ia;   // idle hum (breathing)
      exRoll += Math.sin(this._time * 0.5 + actor.swayPhase) * 0.020 * ia;  // slow idle weight-shift (small posture sway)
    }
    if (dying && dyingU < 0.4) {
      // POWER-DOWN: failing-servo shudder as systems cut out, fading over the first
      // ~40% of the collapse (deterministic → zero-alloc, no RNG in the hot path).
      const tw = (0.4 - dyingU) * 2.5;
      exYaw += Math.sin(this._time * 34 + actor.swayPhase) * 0.05 * tw;
      bob   -= Math.sin(this._time * 26 + actor.swayPhase) * 0.010 * tw;
    }
    exRoll += deathRoll;   // sideways buckle during the collapse (0 when alive)

    // Hit-flinch stagger + attack lunge + firing recoil (mechanical life).
    let offX = 0, offZ = 0, lunge = 0;
    if (!dying) {
      if (actor.attackTimer > 0) {                 // wind-up → strike → recover
        const cc = Math.max(0, Math.min(1, 1 - actor.attackTimer / 0.3));
        if (cc < 0.35) lunge = -Math.sin(cc / 0.35 * Math.PI) * 0.4;   // lean back
        else lunge = Math.sin((cc - 0.35) / 0.65 * Math.PI);           // strike + recover
      }
      if (actor.flinch > 0) {
        const f = actor.flinch * 0.3; offX += actor.flinchX * f; offZ += actor.flinchZ * f;
        // Mechanical HIT REACTION: the chassis rocks back from the impulse and banks
        // toward the struck side (heavies barely budge; light recon jolts hard).
        pitch += actor.flinch * (def.hurtPitch ?? 0.10);
        const lat = actor.flinchX * Math.cos(actor.yaw) - actor.flinchZ * Math.sin(actor.yaw);   // struck side (right +)
        exRoll += lat * actor.flinch * 0.10;
      }
      if (lunge !== 0) { const ld = 0.4 * lunge; offX += Math.sin(actor.yaw) * ld; offZ += Math.cos(actor.yaw) * ld; }
      if (actor.recoil > 0) {
        // FIRING RECOIL: brace straight back along the facing + a small backward tilt
        // (barrel climb). Arms add their own kick in _composeLimbs.
        const rc = actor.recoil * (def.recoilAmt ?? 0.12);
        offX -= Math.sin(actor.yaw) * rc; offZ -= Math.cos(actor.yaw) * rc;
        pitch -= actor.recoil * 0.05;
      }
    }

    this._vPos.set(actor.position.x + offX, actor.position.y + bob - sink, actor.position.z + offZ);
    this._qYaw.setFromAxisAngle(_Y_AXIS, actor.yaw + exYaw);
    this._qActor.copy(this._qYaw);
    if (pitch !== 0) {
      this._qPitch.setFromAxisAngle(_X_AXIS, pitch);
      this._qActor.multiply(this._qPitch);
    }
    if (exRoll !== 0) {
      this._qLimb.setFromAxisAngle(_Z_AXIS, exRoll);   // reuse _qLimb (limbs recompute below)
      this._qActor.multiply(this._qLimb);
    }
    const fsXZ = actor.sizeVar * actor.propW;
    const fsY  = actor.sizeVar * actor.propH * dieScaleY;
    this._vScale.set(fsXZ, fsY, fsXZ);
    this._mActor.compose(this._vPos, this._qActor, this._vScale);   // LOWER body / hips → legs ride this

    // Upper body (torso + head + accents + arms) rides a frame that COUNTER-ROTATES
    // against the hips while walking and AIMS the chest/head/optic toward the player
    // while hunting. Pure local-Y rotation after the actor matrix (x/z share one
    // scale → no shear). Falls back to _mActor when there's nothing to add (cheap).
    let upperMat = this._mActor;
    if (detail && !dying) {
      const twist = (moving ? Math.sin(actor.phase) * (def.twistAmp ?? 0.08) : 0)
                  + (actor.aimYaw || 0) * (def.aimBlend ?? 0.4);
      if (twist > 0.002 || twist < -0.002) {
        this._mLimb.makeRotationY(twist);
        this._mUpper.multiplyMatrices(this._mActor, this._mLimb);
        upperMat = this._mUpper;
      }
    }

    // Optic / visor look-offset toward the player (full detail, when tracking).
    let opticMat = null;
    if (detail && data.opticIndex >= 0 && (actor.aimYaw > 0.01 || actor.aimYaw < -0.01)) {
      this._mLimb.makeTranslation(Math.sin(actor.aimYaw) * 0.06, 0, 0.012);
      this._mFinal.multiplyMatrices(upperMat, this._mLimb);
      opticMat = this._mFinal;
    }

    // Body / accents / glow ride the UPPER frame. Detail meshes drop at mid-LOD;
    // the optic additionally tracks via its own offset.
    const meshes = data.bodyMeshes;
    const flags = data.bodyDetail;
    for (let k = 0; k < meshes.length; k++) {
      let m = upperMat;
      if (!detail && flags[k]) m = this._zeroMat;
      else if (k === data.opticIndex && opticMat) m = opticMat;
      meshes[k].setMatrixAt(actor.instanceIndex, m);
    }

    // Per-instance damage flash (brighter on big hits) + energy-dissolve glow:
    // a dying machine glows hot and ramps up as it collapses/shrinks.
    if (data.flashAttr) {
      let fv = actor.flashTimer > 0 ? (actor.flashTimer / FLASH_TIME) * actor.flashMag : 0;
      if (dying) fv = Math.max(fv, 0.5 + dyingU * 1.6);
      else if (actor.boss || actor.elite) {    // overcharged core; ENRAGES (hotter + faster) as HP drains
        const hpMax = actor._hpMax || actor.hp;
        const enr = hpMax > 0 ? Math.max(0, 1 - (actor.hp / hpMax) / 0.4) : 0;
        const base = actor.boss ? 0.52 : 0.3;
        const amp  = actor.boss ? 0.18 : 0.14;
        const spd  = (actor.boss ? 3.2 : 2.5) + enr * 6;
        const glow = base + amp * Math.sin(this._time * spd + actor.swayPhase) + enr * 0.5;
        if (glow > fv) fv = glow;
      }
      data.flashAttr.setX(actor.instanceIndex, fv);
    }

    if (actor.elite || actor.boss || actor.miniBoss) {
      this._eliteMarker(actor);
      if (near) { this._eliteTrail(actor); if (actor.boss || actor.miniBoss) this._bossOvercharge(actor); }
    }

    // Near-LOD battle life: smoldering damage on wounded mechs (any tier; pooled
    // + rate-limited), and the Recon optic scan beam (HIGH/ULTRA flavour).
    if (near && !dying) {
      this._battleDamage(actor);
      if (this._rich && actor._variantId === V_RECON && (actor.state === 'chase' || actor.state === 'attack')) this._reconScan(actor);
    }

    // Limb groups: legs (hip frame) + arms (upper/torso frame). Articulated knee +
    // elbow flex at HIGH/ULTRA; lean single-segment swing at MEDIUM/LOW. Arms raise
    // on the attack lunge. Animate only at detail LOD.
    this._composeLimbs(actor, data, dying, detail, lunge, upperMat, dyingU);
  }

  _composeLimbs(actor, data, dying, animate, lunge, upperMat, dyingU) {
    const def   = data.def;
    const phase = actor.phase;
    const idx2  = actor.instanceIndex * 2;
    const raise = lunge ? lunge * 0.9 : 0;   // arms swing forward during attack
    const kSnap = def.gaitSnap ?? 0;         // stride snap: hold at fore/aft extremes (mechanical hydraulics)
    const knSnap = def.kneeSnap ?? 0;        // knee-fold snap: crisp lift (recon) vs soft glide (heavy)
    const recoilKick = (actor.recoil || 0) * 0.45;   // both arms jolt up on firing recoil
    const du = dyingU || 0;                  // collapse progress (0→1) → power-down limb slack

    // ── ARTICULATED (HIGH/ULTRA): hip→knee and shoulder→elbow chains ──
    // Knee flex is the key to a planted foot + believable servo gait: during STANCE
    // the knee stays near-straight while the hip rotates the planted foot backward
    // (carrying the body forward, ~no skate when the stride is speed-locked); during
    // SWING the knee folds so the foot lifts, clears, and re-plants ahead.
    if (data.articulated) {
      const legAmp   = def.legSwingAmp;
      const kneeAmp  = def.kneeAmp ?? 0.7;
      const kneeBase = def.kneeBase ?? 0.08;
      const tl = data.thighLen;
      const meshThigh = data.limbMeshes[0], meshShin = data.limbMeshes[1];
      for (let i = 0; i < 2; i++) {
        const slot = data.legSlots[i];
        const p = phase + slot.phase;
        let s = Math.sin(p);
        s += kSnap * s * (1 - s * s);                          // snap stride toward its extremes (planted, mechanical)
        let kc = Math.max(0, -Math.cos(p));
        kc += knSnap * (kc * kc - kc);                         // crisper (recon) / softer (heavy) knee-fold onset
        const hipAng  = dying ? (slot.sign * 0.12 * (1 - du) + du * 0.45) : (animate ? legAmp * s : 0);
        const kneeAng = dying ? (0.5 + du * 0.9) : kneeBase + (animate ? kneeAmp * kc : 0);   // knees buckle on power-down
        this._vOffset.set(slot.dx, slot.dy, slot.dz);          // thigh pivots at the hip (lower-body frame)
        this._qLimb.setFromAxisAngle(_X_AXIS, hipAng);
        this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
        this._mThigh.multiplyMatrices(this._mActor, this._mLimb);
        meshThigh.setMatrixAt(idx2 + i, this._mThigh);
        this._vOffset.set(0, -tl, 0);                          // shin pivots at the knee (child of thigh)
        this._qLimb.setFromAxisAngle(_X_AXIS, kneeAng);
        this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
        this._mFinal.multiplyMatrices(this._mThigh, this._mLimb);
        meshShin.setMatrixAt(idx2 + i, this._mFinal);
      }
      const armAmp    = def.armSwingAmp;
      const elbowBase = def.elbowBase ?? -0.4;
      const elbowAmp  = def.elbowAmp ?? 0.2;
      const ul = data.upperLen;
      const meshUp = data.limbMeshes[2], meshFore = data.limbMeshes[3];
      for (let i = 0; i < 2; i++) {
        const slot = data.armSlots[i];
        const p = phase + slot.phase;
        let as = Math.sin(p);
        as += kSnap * as * (1 - as * as);
        const ec = Math.max(0, Math.cos(p));
        const shAng  = dying ? (slot.sign * 0.1 * (1 - du) + du * 0.5) : ((animate ? armAmp * as : 0) - raise - recoilKick);   // fall slack on death / jolt on recoil
        const elbAng = dying ? (-0.3 - du * 0.5) : elbowBase + (animate ? elbowAmp * ec : 0);
        this._vOffset.set(slot.dx, slot.dy, slot.dz);          // upper arm pivots at the shoulder (upper-body frame)
        this._qLimb.setFromAxisAngle(_X_AXIS, shAng);
        this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
        this._mThigh.multiplyMatrices(upperMat, this._mLimb);
        meshUp.setMatrixAt(idx2 + i, this._mThigh);
        this._vOffset.set(0, -ul, 0);                          // forearm pivots at the elbow (child of upper arm)
        this._qLimb.setFromAxisAngle(_X_AXIS, elbAng);
        this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
        this._mFinal.multiplyMatrices(this._mThigh, this._mLimb);
        meshFore.setMatrixAt(idx2 + i, this._mFinal);
      }
      return;
    }

    // ── LEAN single-segment (MEDIUM/LOW): legs on the hip frame, arms on torso ──
    const legsMesh = data.limbMeshes[0], armsMesh = data.limbMeshes[1];
    for (let i = 0; i < 2; i++) {
      const slot  = data.legSlots[i];
      let ls = Math.sin(phase + slot.phase);
      ls += kSnap * ls * (1 - ls * ls);                  // same mechanical stride snap (cheap; MEDIUM stays lean)
      const swing = dying
        ? slot.sign * (0.10 + du * 0.4)                  // limbs splay slack as it collapses
        : (animate ? slot.sign * def.legSwingAmp * ls : 0);
      this._vOffset.set(slot.dx, slot.dy, slot.dz);
      this._qLimb.setFromAxisAngle(_X_AXIS, swing);
      this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
      this._mFinal.multiplyMatrices(this._mActor, this._mLimb);
      legsMesh.setMatrixAt(idx2 + i, this._mFinal);
    }
    for (let i = 0; i < 2; i++) {
      const slot  = data.armSlots[i];
      let ms = Math.sin(phase + slot.phase);
      ms += kSnap * ms * (1 - ms * ms);
      const swing = (dying
        ? slot.sign * (0.08 + du * 0.3)
        : (animate ? slot.sign * def.armSwingAmp * ms : 0)) - raise - recoilKick;
      this._vOffset.set(slot.dx, slot.dy, slot.dz);
      this._qLimb.setFromAxisAngle(_X_AXIS, swing);
      this._mLimb.compose(this._vOffset, this._qLimb, this._oneScale);
      this._mFinal.multiplyMatrices(upperMat, this._mLimb);
      armsMesh.setMatrixAt(idx2 + i, this._mFinal);
    }
  }

  _markAllDirty() {
    for (let v = 0; v < this._variantData.length; v++) {
      const data = this._variantData[v];
      if (!data || !data._dirty) continue;   // skip variants with no writes this frame
      for (const m of data.bodyMeshes) m.instanceMatrix.needsUpdate = true;
      for (const m of data.limbMeshes) m.instanceMatrix.needsUpdate = true;
      if (data.flashAttr) data.flashAttr.needsUpdate = true;
    }
  }
}

export default RobotLegion;
