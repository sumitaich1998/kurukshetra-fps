/**
 * warriors.js — Ambient Mahabharat warriors (PURELY VISUAL set-dressing).
 *
 * Populates Kurukshetra with the actual war: two human armies (Pandava
 * saffron/white vs Kaurava maroon/black) milling, marching and clashing in
 * skirmish lines between the two camps. They are decoration only:
 *   - never in getTargets(), never raycast/hit by the weapon, no damage,
 *   - no collision, no pathfinding, no AI — just cheap procedural motion.
 *
 * Realism (3 axes), kept cheap because these are the MOST numerous units on the
 * field (HIGH ~220 / ULTRA ~320, on top of the hostiles):
 *   1. GEOMETRY — proper jointed humanoid: head + (HIGH/ULTRA) army helmet,
 *      armoured cuirass with pauldrons + belt, two-segment legs (thigh+shin+foot
 *      → a real knee) and arms (upper+forearm+hand → a real elbow), distinct
 *      spear / sword / bow silhouettes, and a domed/bossed shield. Pandava vs
 *      Kaurava read apart by livery, build (per-instance scale) and helmet crest
 *      vs horns. Every part is ONE InstancedMesh, sub-shapes MERGED in (guarded,
 *      index-normalized merge — no mixed-index null crash), so draw calls stay
 *      flat as the army grows.
 *   2. MATERIALS — two shared lit materials instead of one flat Lambert: a matte
 *      Lambert (skin / cloth / leather) and a cheap Phong "metal" with a subtle
 *      sun highlight (cuirass / helmet / weapon-steel / shield). Weapons carry
 *      baked vertex colours (wood haft + steel) on a third shared material. Each
 *      body zone is one colour via instanceColor, with a per-instance livery jitter
 *      AND a per-warrior tone (wear/brightness) so the crowd reads as individuals.
 *      Every body part also bakes a static AO/sky shade into its vertex colours
 *      (up-faces lifted, undersides sunk) that multiplies with the livery + real
 *      sun — rounder, self-occluded armour/cloth/skin for ZERO per-frame cost.
 *   3. ANIMATION — believable march gait with a knee that lifts the swing foot
 *      and straightens the planted one (no skating), synced body bob + forward
 *      lean + lateral hip weight-shift, opposed arm swing with elbow follow-
 *      through, and a slow per-instance BREAK-STEP so ranks never lock in step; a
 *      varied clash where each fighter has a style (overhand chop / thrust / side-
 *      cut / shield guard) with stagger/recoil and a slow fallen-and-rise cycle for
 *      casualties on the line; and an idle weight-shift + breathing + (ULTRA only)
 *      independent head look-around. ALL of it stays in the instanced matrix path:
 *      zero per-frame allocation (scratch math reused), distance LOD + staggered
 *      far-throttle + hard cull. Round 2 adds NO draw calls and NO new instances —
 *      the richness is better scalar math + a static vertex attribute; the only
 *      extra per-warrior matrix (head look-around) is gated to ULTRA + near.
 *
 * Cost discipline / tiering (target A54, DEFAULT tier HIGH, ~20fps floor at HIGH;
 * ULTRA pushes further; MEDIUM/LOW stay lean):
 *   - Base parts draw on every tier; the RICH layer (army banners + crested/horned
 *     helmets) is invisible on MEDIUM/LOW so it issues ZERO draw calls there.
 *   - Only the live crowd slots [0, activeCount) draw + upload; the active crowd
 *     scales with the tier. Far ranks update ~1/4 per frame (staggered) and keep
 *     the last pose; beyond cullDist they're hidden cheaply.
 *
 * Public API (unchanged — main.js must not need edits):
 *   new AmbientWarriors(scene, { terrainSampler, worldHalfSize, count,
 *                               qualityManager, seed })
 *   update(dt, playerPos)
 *   get count
 *   setEffects(fx)     // optional: tiny, heavily rate-limited clash sparks
 *   dispose()
 */

import * as THREE from 'three';
import { qualityManager as defaultQM } from '../engine/quality.js';

// Crowd size per tier (active instances). Capacity is allocated at the ULTRA cap
// so the crowd can grow/shrink live when the tier changes.
const TIER_COUNTS = { low: 28, medium: 90, high: 220, ultra: 320 };
const MAXN = 320;
const TAU = Math.PI * 2;

// Humanoid proportions (metres, before per-instance size variation). The limbs
// are now two-segment, so the skeleton has real knee/elbow joints.
const HIP_Y = 0.5;                 // hip joint height (legs hang below to the feet)
const THIGH_LEN = 0.26;            // hip -> knee
const SHIN_LEN = 0.24;             // knee -> ankle (foot block adds forward toe)
const TORSO_H = 0.5;
const TORSO_CY = HIP_Y + TORSO_H * 0.5;      // torso centre
const SHOULDER_Y = HIP_Y + TORSO_H * 0.84;
const HEAD_Y = HIP_Y + TORSO_H + 0.12;
const UPPER_ARM_LEN = 0.22;        // shoulder -> elbow
const FOREARM_LEN = 0.22;          // elbow -> wrist
const HIP_X = 0.085;
const SHOULDER_X = 0.19;
// Upper body rotates about the HIP pivot, so offsets are measured from the hip.
const TORSO_FROM_HIP = TORSO_CY - HIP_Y;
const HEAD_FROM_HIP = HEAD_Y - HIP_Y;
const SHOULDER_FROM_HIP = SHOULDER_Y - HIP_Y;

// Behaviour modes.
const STAND = 0, MARCH = 1, CLASH = 2;

// Weapon types.
const SPEAR = 0, SWORD = 1, BOW = 2;

// Palettes. Body zones are single-colour-per-mesh (instanceColor); weapons use
// baked vertex colours so a single mesh can be wood + steel.
const SKINS = [0x8d5524, 0xa0673b, 0xc68642, 0x7a4a28, 0xb07a4f, 0x6b4326, 0xd29a6e];
const ARMY = [
  // Pandava — saffron tunic, off-white dhoti, gold shield, brassy helm.
  { primary: 0xe0902c, secondary: 0xe7decb, shield: 0xd4a838, helmet: 0xcaa23a },
  // Kaurava — dark maroon, near-black, dark shield, blackened-iron helm.
  { primary: 0x751619, secondary: 0x222028, shield: 0x401519, helmet: 0x3a3b42 },
];

// Vertex-colour swatches for the merged weapons (linear-ish RGB triplets).
const C_WOOD = [0.42, 0.31, 0.18];
const C_DARKWOOD = [0.30, 0.21, 0.12];
const C_STEEL = [0.72, 0.75, 0.80];
const C_STRING = [0.86, 0.84, 0.70];

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Merge a list of geometries into ONE position+normal buffer (non-indexed; index
// state normalized first so a mixed indexed/non-indexed list never crashes).
// CONSUMES (disposes) the inputs — callers pass throwaway primitives. Used for
// the single-colour body parts (colour comes from instanceColor).
function mergeParts(geos) {
  let total = 0;
  const flats = [];
  for (const g0 of geos) {
    const g = g0.index ? g0.toNonIndexed() : g0;
    if (!g.attributes.normal) g.computeVertexNormals();
    flats.push(g);
    total += g.attributes.position.count;
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  let off = 0;
  for (const g of flats) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, off * 3);
    nor.set(g.attributes.normal.array, off * 3);
    off += n;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  for (let i = 0; i < flats.length; i++) flats[i].dispose();
  return out;
}

// Merge a list of { geo, color:[r,g,b] } into ONE position+normal+COLOR buffer
// (non-indexed; index state normalized first). CONSUMES the inputs. Used for the
// vertex-coloured weapons (wood haft + steel head, etc.) and the army banner.
function mergeColoredParts(parts) {
  let total = 0;
  const flats = [];
  for (const p of parts) {
    const g = p.geo.index ? p.geo.toNonIndexed() : p.geo;
    if (!g.attributes.normal) g.computeVertexNormals();
    flats.push({ g, c: p.color });
    total += g.attributes.position.count;
  }
  const pos = new Float32Array(total * 3);
  const nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  let off = 0;
  for (const { g, c } of flats) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, off * 3);
    nor.set(g.attributes.normal.array, off * 3);
    for (let i = 0; i < n; i++) { col[(off + i) * 3] = c[0]; col[(off + i) * 3 + 1] = c[1]; col[(off + i) * 3 + 2] = c[2]; }
    off += n;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  out.setAttribute('color', new THREE.BufferAttribute(col, 3));
  for (const { g } of flats) g.dispose();
  return out;
}

// Bake a cheap STATIC "shade" into a geometry's vertex colours: a soft sky/ground
// gradient (up-facing brighter, down-facing darker) plus a mild bottom-of-part
// occlusion. At render time this multiplies with the per-instance livery colour
// (instanceColor) AND the real sun/ambient lighting, so the crowd's armour / cloth
// / skin reads as rounded and self-occluded for ZERO per-frame cost and NO extra
// draw calls (it's just a vertex attribute). Works on indexed or non-indexed
// inputs. Centred near ~0.94 so the army's overall brightness barely shifts.
function bakeAO(geo) {
  if (!geo.attributes.normal) geo.computeVertexNormals();
  const pos = geo.attributes.position;
  const nor = geo.attributes.normal;
  const n = pos.count;
  let minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < n; i++) { const y = pos.getY(i); if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const invH = maxY > minY ? 1 / (maxY - minY) : 0;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const sky = nor.getY(i) * 0.5 + 0.5;            // 0 (down) .. 1 (up)
    const h = (pos.getY(i) - minY) * invH;          // 0 (bottom) .. 1 (top)
    let s = 0.80 + sky * 0.22 + h * 0.05;           // lift tops/up-normals, sink undersides
    if (s < 0.74) s = 0.74; else if (s > 1.08) s = 1.08;
    col[i * 3] = s; col[i * 3 + 1] = s; col[i * 3 + 2] = s;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return geo;
}

export class AmbientWarriors {
  constructor(scene, opts = {}) {
    if (!scene) throw new Error('AmbientWarriors: scene is required');
    this.scene = scene;
    this.qm = opts.qualityManager || defaultQM;
    this.terrainSampler = (typeof opts.terrainSampler === 'function') ? opts.terrainSampler : () => 0;
    this._half = (opts.worldHalfSize || 480) - 6;
    this._rng = mulberry32((opts.seed || 0) ^ 0x9e3779b9);
    this._fx = null;

    // Active crowd size: tier-driven, unless an explicit count is given.
    this._countLocked = (opts.count != null);
    this._fixedCount = this._countLocked ? Math.min(MAXN, opts.count | 0) : 0;
    const tier = (this.qm.params && this.qm.params.tier) || 'medium';
    this._activeCount = this._countLocked ? this._fixedCount : Math.min(MAXN, TIER_COUNTS[tier] || 120);

    this._time = 0;
    this._frame = 0;
    this._rich = false;
    this._ultra = false;             // ULTRA-only flourishes (e.g. head look-around)
    this._spark = 0;                 // global clash-spark cooldown (rate limit)
    this._dust = 0;                  // global marching-dust cooldown (rate limit)
    this._volley = 0;                // global archer-arrow cooldown (rate limit)
    this._charge = 0;                // >0 while a coordinated charge/rally surge sweeps the lines
    this._chargeCd = 6 + this._rng() * 8;
    this._surge = 0;                 // smoothed 0..1 charge envelope (read in _compose)

    this._buildMeshes();
    this._buildConstants();
    this._layout();
  }

  // ---------------------------------------------------------------------------
  // Geometry / meshes — one InstancedMesh per part; sub-shapes merged in so the
  // draw-call count stays flat as the army grows. Three shared materials.
  // ---------------------------------------------------------------------------
  _buildMeshes() {
    const T = (g, x, y, z) => { g.translate(x, y, z); return g; };

    // --- shared materials -----------------------------------------------------
    // Matte cloth/skin (cheap, fog-aware, lit by sun + ambient/hemi). White base
    // so instanceColor is the final tint. vertexColors carries the baked AO shade
    // (multiplies with instanceColor) — richer form, still ONE shader/draw per part.
    this._matMatte = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true });
    // Cheap "metal": Phong with a low, tight specular so armour/steel catch a
    // sun glint; vertexColors adds the same baked AO. Still one shader, one draw
    // call per part.
    this._matMetal = new THREE.MeshPhongMaterial({ color: 0xffffff, vertexColors: true, shininess: 26, specular: 0x2b3038 });
    // Vertex-coloured weapons (wood + steel baked in). No instanceColor.
    this._matVtx = new THREE.MeshPhongMaterial({ color: 0xffffff, vertexColors: true, shininess: 30, specular: 0x33373c });

    // --- HEAD (skin): cranium + neck. -----------------------------------------
    const headSphere = new THREE.SphereGeometry(0.115, 7, 6); headSphere.scale(1, 1.08, 0.95);
    const jaw = T(new THREE.SphereGeometry(0.072, 6, 5), 0, -0.045, 0.055); jaw.scale(1, 0.82, 1.05); // brow→chin taper
    const neck = T(new THREE.CylinderGeometry(0.05, 0.062, 0.11, 6), 0, -0.135, 0);
    const headGeom = bakeAO(mergeParts([headSphere, jaw, neck]));

    // --- TORSO (armour, primary): tapered chest + chest plate + pauldrons +
    // belt. Centred at origin; placed by TORSO_FROM_HIP from the hip pivot. ------
    const chest = new THREE.CylinderGeometry(0.145, 0.205, TORSO_H * 0.82, 8);
    const plate = T(new THREE.BoxGeometry(0.27, 0.3, 0.07), 0, 0.04, 0.115);   // breastplate
    const pauldronL = T(new THREE.SphereGeometry(0.085, 6, 5), 0.205, 0.19, 0); pauldronL.scale(1.1, 0.8, 1.05); // flatter, more armour-like
    const pauldronR = T(new THREE.SphereGeometry(0.085, 6, 5), -0.205, 0.19, 0); pauldronR.scale(1.1, 0.8, 1.05);
    const collar = T(new THREE.CylinderGeometry(0.085, 0.12, 0.08, 7), 0, 0.235, 0);
    const belt = T(new THREE.CylinderGeometry(0.21, 0.205, 0.06, 8), 0, -0.225, 0);
    // War-kilt / tassets: a short flared skirt below the belt — a stronger period
    // warrior silhouette. One open cone, merged in (no extra draw call).
    const kilt = T(new THREE.CylinderGeometry(0.205, 0.27, 0.17, 8, 1, true), 0, -0.33, 0);
    const torsoGeom = bakeAO(mergeParts([chest, plate, pauldronL, pauldronR, collar, belt, kilt]));

    // --- LEGS — thigh (pivot at hip) and shin+foot (pivot at knee). ------------
    const thighGeom = bakeAO(T(new THREE.CylinderGeometry(0.066, 0.058, THIGH_LEN, 6), 0, -THIGH_LEN / 2, 0));
    const shinCyl = T(new THREE.CylinderGeometry(0.056, 0.044, SHIN_LEN, 6), 0, -SHIN_LEN / 2, 0);
    const foot = T(new THREE.BoxGeometry(0.09, 0.05, 0.18), 0, -SHIN_LEN + 0.015, 0.05);
    const heel = T(new THREE.BoxGeometry(0.085, 0.06, 0.06), 0, -SHIN_LEN + 0.02, -0.03); // squared heel
    const shinGeom = bakeAO(mergeParts([shinCyl, foot, heel]));

    // --- ARMS — upper (pivot at shoulder) and forearm+hand (pivot at elbow). ---
    const upperArmGeom = bakeAO(T(new THREE.CylinderGeometry(0.052, 0.045, UPPER_ARM_LEN, 6), 0, -UPPER_ARM_LEN / 2, 0));
    const foreCyl = T(new THREE.CylinderGeometry(0.045, 0.038, FOREARM_LEN, 6), 0, -FOREARM_LEN / 2, 0);
    const hand = T(new THREE.SphereGeometry(0.05, 5, 4), 0, -FOREARM_LEN - 0.01, 0.01); hand.scale(0.92, 1, 1.1); // fist
    const foreGeom = bakeAO(mergeParts([foreCyl, hand]));

    // --- SHIELD (metal): domed disc + rim + central boss; faces +Z forward. ----
    const disc = new THREE.CylinderGeometry(0.215, 0.215, 0.04, 14); disc.rotateX(Math.PI / 2);
    const rim = new THREE.TorusGeometry(0.215, 0.022, 5, 14); // already in XY plane → faces +Z
    const boss = T(new THREE.ConeGeometry(0.06, 0.07, 8), 0, 0, 0.05); boss.rotateX(Math.PI / 2);
    const studN = T(new THREE.SphereGeometry(0.02, 4, 4), 0, 0.135, 0.025);   // rivets read the rim
    const studS = T(new THREE.SphereGeometry(0.02, 4, 4), 0, -0.135, 0.025);
    const shieldGeom = bakeAO(mergeParts([disc, rim, boss, studN, studS]));

    // --- WEAPONS (vertex-coloured). Gripped near origin, blade up +Y. ----------
    const spearGeom = this._buildSpear();
    const swordGeom = this._buildSword();
    const bowGeom = this._buildBow();

    this._geoms = [headGeom, torsoGeom, thighGeom, shinGeom, upperArmGeom, foreGeom, shieldGeom,
      spearGeom, swordGeom, bowGeom];

    const mk = (geom, mat, n) => {
      const im = new THREE.InstancedMesh(geom, mat, n);
      im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      im.frustumCulled = false;
      im.castShadow = false;
      im.receiveShadow = false;
      this.scene.add(im);
      return im;
    };

    this._head = mk(headGeom, this._matMatte, MAXN);
    this._torso = mk(torsoGeom, this._matMetal, MAXN);
    this._legs = mk(thighGeom, this._matMatte, MAXN * 2);   // thighs
    this._shins = mk(shinGeom, this._matMatte, MAXN * 2);   // shins + feet
    this._arms = mk(upperArmGeom, this._matMatte, MAXN * 2); // upper arms
    this._forearms = mk(foreGeom, this._matMatte, MAXN * 2); // forearms + hands
    this._shield = mk(shieldGeom, this._matMetal, MAXN);
    this._wSpear = mk(spearGeom, this._matVtx, MAXN);
    this._wSword = mk(swordGeom, this._matVtx, MAXN);
    this._wBow = mk(bowGeom, this._matVtx, MAXN);
    this._weapons = [this._wSpear, this._wSword, this._wBow];

    // Dynamic meshes uploaded every frame the crowd moves. Each weapon mesh holds
    // only its own weapon type (others' slots stay zeroed), but DIFFERENT warriors
    // carry different weapons so all three are legitimately dirty each frame.
    this._meshes = [this._head, this._torso, this._legs, this._shins, this._arms,
      this._forearms, this._shield, this._wSpear, this._wSword, this._wBow];

    // --- RICH layer (HIGH/ULTRA only) — invisible on MEDIUM/LOW (zero draw). ---
    // Army helmets give the clearest Pandava/Kaurava silhouette. Each warrior's
    // army is fixed (i & 1), so the OFF-army helmet slot is left permanently zero
    // and only the matching helmet is posed per frame (one extra write/warrior).
    const helmetPGeom = this._buildHelmet(true);    // Pandava: dome + tall crest
    const helmetKGeom = this._buildHelmet(false);   // Kaurava: dome + horns
    this._helmetP = mk(helmetPGeom, this._matMetal, MAXN);
    this._helmetK = mk(helmetKGeom, this._matMetal, MAXN);
    this._helmetP.visible = false;
    this._helmetK.visible = false;
    this._richMeshes = [this._helmetP, this._helmetK];
    this._geoms.push(helmetPGeom, helmetKGeom);

    // Army standard banners (woody pole + cloth tinted per-instance by army).
    const WOOD_C = [0.43, 0.32, 0.19];
    const pole = T(new THREE.CylinderGeometry(0.022, 0.03, 2.0, 5), 0, 1.1, 0);
    const finial = T(new THREE.ConeGeometry(0.05, 0.18, 5), 0, 2.2, 0);
    const clothG = T(new THREE.BoxGeometry(0.55, 0.5, 0.02), 0.30, 1.78, 0);
    const bannerGeom = mergeColoredParts([
      { geo: pole, color: WOOD_C },
      { geo: finial, color: WOOD_C },
      { geo: clothG, color: [1, 1, 1] },             // white → army colour via instanceColor
    ]);
    this._bannerGeom = bannerGeom;
    this._bannerMat = new THREE.MeshLambertMaterial({ color: 0xffffff, vertexColors: true, side: THREE.DoubleSide });
    this._banner = mk(bannerGeom, this._bannerMat, MAXN);
    this._banner.visible = false;                    // revealed only on HIGH/ULTRA
    this._bannerDirty = false;

    // instanceColor-bearing meshes (weapons use vertex colours → excluded).
    this._coloredMeshes = [this._head, this._torso, this._legs, this._shins, this._arms,
      this._forearms, this._shield, this._helmetP, this._helmetK, this._banner];
  }

  _buildSpear() {
    const T = (g, x, y, z) => { g.translate(x, y, z); return g; };
    const haft = T(new THREE.CylinderGeometry(0.018, 0.02, 1.5, 5), 0, 0.5, 0); // grip ~0, spans -0.25..1.25
    const ferrule = T(new THREE.CylinderGeometry(0.024, 0.024, 0.07, 6), 0, -0.24, 0);
    const head = T(new THREE.ConeGeometry(0.045, 0.22, 6), 0, 1.36, 0);
    return mergeColoredParts([
      { geo: haft, color: C_DARKWOOD },
      { geo: ferrule, color: C_STEEL },
      { geo: head, color: C_STEEL },
    ]);
  }

  _buildSword() {
    const T = (g, x, y, z) => { g.translate(x, y, z); return g; };
    const grip = T(new THREE.CylinderGeometry(0.022, 0.024, 0.15, 5), 0, -0.075, 0);
    const pommel = T(new THREE.SphereGeometry(0.032, 5, 4), 0, -0.165, 0);
    const guard = T(new THREE.BoxGeometry(0.2, 0.035, 0.05), 0, 0.01, 0);
    const blade = T(new THREE.BoxGeometry(0.052, 0.62, 0.018), 0, 0.34, 0);
    return mergeColoredParts([
      { geo: grip, color: C_DARKWOOD },
      { geo: pommel, color: C_STEEL },
      { geo: guard, color: C_STEEL },
      { geo: blade, color: C_STEEL },
    ]);
  }

  _buildBow() {
    const T = (g, x, y, z) => { g.translate(x, y, z); return g; };
    // Arc in the vertical (Y/Z) plane, opening forward (+Z); string is the chord.
    const limb = new THREE.TorusGeometry(0.34, 0.014, 4, 12, Math.PI * 1.12);
    limb.rotateZ(Math.PI / 2 - Math.PI * 0.56);   // sweep symmetric about +Y
    limb.rotateY(Math.PI / 2);                     // ring into the Y/Z plane
    const string = T(new THREE.CylinderGeometry(0.005, 0.005, 0.6, 3), 0, 0, 0.30);
    const grip = new THREE.CylinderGeometry(0.02, 0.02, 0.12, 5);
    return mergeColoredParts([
      { geo: limb, color: C_WOOD },
      { geo: grip, color: C_DARKWOOD },
      { geo: string, color: C_STRING },
    ]);
  }

  // Army helmet: a domed skullcap with either a tall fore-aft crest (Pandava) or
  // a pair of swept horns (Kaurava). Single colour (instanceColor); the SHAPE is
  // the silhouette differentiator. Sits on the head (placed via HEAD offset).
  _buildHelmet(pandava) {
    const T = (g, x, y, z) => { g.translate(x, y, z); return g; };
    const dome = new THREE.SphereGeometry(0.135, 8, 5, 0, TAU, 0, Math.PI * 0.6);
    T(dome, 0, 0.02, 0);
    const brow = T(new THREE.TorusGeometry(0.128, 0.018, 4, 10, Math.PI), 0, 0.0, 0.0);
    brow.rotateX(Math.PI / 2);
    const parts = [dome, brow];
    if (pandava) {
      const crest = T(new THREE.BoxGeometry(0.022, 0.15, 0.27), 0, 0.16, 0);
      const crestTip = T(new THREE.ConeGeometry(0.03, 0.08, 5), 0, 0.165, -0.14);
      crestTip.rotateX(-Math.PI / 2);
      parts.push(crest, crestTip);
    } else {
      const hornL = new THREE.ConeGeometry(0.032, 0.18, 5); hornL.rotateZ(-0.7); T(hornL, 0.11, 0.12, 0);
      const hornR = new THREE.ConeGeometry(0.032, 0.18, 5); hornR.rotateZ(0.7); T(hornR, -0.11, 0.12, 0);
      const stud = T(new THREE.SphereGeometry(0.03, 5, 4), 0, 0.15, 0);
      parts.push(hornL, hornR, stud);
    }
    return bakeAO(mergeParts(parts));
  }

  _buildConstants() {
    const T = (x, y, z) => new THREE.Matrix4().makeTranslation(x, y, z);
    this._zero = new THREE.Matrix4().makeScale(0, 0, 0);
    // Upper-body part offsets (from the hip pivot).
    this._Ttorso = T(0, TORSO_FROM_HIP, 0);
    this._Thead = T(0, HEAD_FROM_HIP, 0);
    this._TarmL = T(+SHOULDER_X, SHOULDER_FROM_HIP, 0);
    this._TarmR = T(-SHOULDER_X, SHOULDER_FROM_HIP, 0);
    // Leg roots (from the body root, at the hip).
    this._TlegL = T(+HIP_X, HIP_Y, 0);
    this._TlegR = T(-HIP_X, HIP_Y, 0);
    // Joint drops.
    this._Tknee = T(0, -THIGH_LEN, 0);
    this._Telbow = T(0, -UPPER_ARM_LEN, 0);

    // Weapon in the hand (at the wrist) with a slight forward grip tilt.
    const Th = new THREE.Matrix4().makeTranslation(0, -FOREARM_LEN, 0);
    const Rg = new THREE.Matrix4().makeRotationX(-0.2);
    this._handLocal = new THREE.Matrix4().multiplyMatrices(Th, Rg);
    // Shield strapped across the left forearm, disc tipped up a touch.
    const Ts = new THREE.Matrix4().makeTranslation(0, -FOREARM_LEN * 0.5, 0.05);
    const Rs = new THREE.Matrix4().makeRotationX(0.28);
    this._shieldLocal = new THREE.Matrix4().multiplyMatrices(Ts, Rs);

    // Scratch (reused every frame — zero per-frame allocation).
    this._vPos = new THREE.Vector3();
    this._vScale = new THREE.Vector3();
    this._vDir = new THREE.Vector3();
    this._vSpark = new THREE.Vector3();
    this._qYaw = new THREE.Quaternion();
    this._yAxis = new THREE.Vector3(0, 1, 0);
    this._eHead = new THREE.Euler();   // reused for ULTRA head look-around (zero alloc)
    this._root = new THREE.Matrix4();
    this._upper = new THREE.Matrix4();
    this._mOff = new THREE.Matrix4();
    this._mRot = new THREE.Matrix4();
    this._mPart = new THREE.Matrix4();
    this._thighM = new THREE.Matrix4();
    this._armLM = new THREE.Matrix4();
    this._armRM = new THREE.Matrix4();
    this._foreLM = new THREE.Matrix4();
    this._foreRM = new THREE.Matrix4();
  }

  // ---------------------------------------------------------------------------
  // Per-warrior layout + liveries (all set once at spawn; zero per-frame cost).
  // ---------------------------------------------------------------------------
  _layout() {
    const rng = this._rng;
    const half = this._half;
    const campZ = half * 0.34;            // camps biased toward ±Z
    const col = new THREE.Color();
    const col2 = new THREE.Color();
    const jit = (hex, h, s, v) => { col.setHex(hex); col.offsetHSL((rng() - 0.5) * h, (rng() - 0.5) * s, (rng() - 0.5) * v); return col; };
    this._w = new Array(MAXN);

    for (let i = 0; i < MAXN; i++) {
      const army = i & 1;                 // alternate -> balanced armies
      const side = army === 0 ? 1 : -1;   // Pandava +Z, Kaurava -Z
      const roll = rng();

      let hx, hz, mode;
      if (roll < 0.38) {
        // Skirmish line near the centre — the clash.
        hz = side * (4 + rng() * 28);
        hx = (rng() - 0.5) * half * 1.2;
        mode = CLASH;
      } else {
        // Toward the camp: marchers + ranks standing in formation.
        hz = side * (campZ * 0.45 + rng() * campZ * 0.95);
        hx = (rng() - 0.5) * half * 1.4;
        mode = rng() < 0.4 ? STAND : MARCH;
      }
      hx = Math.max(-half, Math.min(half, hx));
      hz = Math.max(-half, Math.min(half, hz));
      // Keep clear of the player's spawn so a warrior never clips the camera at start.
      const AVOID = 22;
      if (hx * hx + hz * hz < AVOID * AVOID) {
        const aa = Math.atan2(hz, hx) || 0;
        hx = Math.cos(aa) * AVOID;
        hz = Math.sin(aa) * AVOID;
      }

      const baseYaw = army === 0 ? Math.PI : 0;   // face the enemy (toward centre)
      const yaw = baseYaw + (rng() - 0.5) * (mode === CLASH ? 0.5 : 1.4);

      // Weapon mix with a little army flavour (Kaurava lean to the blade).
      const weapon = mode === CLASH
        ? (rng() < (army ? 0.66 : 0.52) ? SWORD : SPEAR)
        : (rng() < 0.3 ? BOW : (rng() < 0.6 ? SWORD : SPEAR));
      const shield = weapon !== BOW && rng() < 0.45;
      // A fraction of the marching/standing ranks carry an army standard
      // (clashers have their hands full). Shown only on HIGH/ULTRA.
      const bearer = mode !== CLASH && rng() < 0.12;

      // Per-instance proportions (stocky↔tall) so the ranks don't read as clones,
      // with an army bias: Pandava leaner/taller, Kaurava broader/stockier.
      const bh = 0.92 + rng() * 0.16;
      let bw = 1.0 - (bh - 1.0) * 0.5 + (rng() - 0.5) * 0.08;
      if (army === 0) { bw *= 0.97; } else { bw *= 1.07; }
      if (bw < 0.88) bw = 0.88; else if (bw > 1.14) bw = 1.14;

      // Melee fighting style (CLASH only): spearmen favour the thrust, swordsmen
      // the chop / side-cut, a few hold the line on guard. 0 chop · 1 thrust ·
      // 2 side-cut · 3 guard. Just selects which angle formula runs — no new cost.
      let clashStyle;
      { const r = rng();
        if (weapon === SPEAR) clashStyle = r < 0.6 ? 1 : (r < 0.82 ? 0 : 3);
        else clashStyle = r < 0.42 ? 0 : (r < 0.74 ? 2 : (r < 0.9 ? 1 : 3)); }
      // A slow per-instance window where a clasher goes down (clutch / collapse /
      // writhe) then rises — blended in, mostly off, so only a few of the line are
      // down at any instant. Cheap: same matrices, different angles.
      const canFall = mode === CLASH && rng() < 0.22;

      const w = {
        hx, hz, yaw, mode, weapon, shield, bearer, bw, bh, army, clashStyle, canFall,
        size: 0.9 + rng() * 0.28,
        phase: rng() * TAU,
        gait: 1.6 + rng() * 1.6,
        amp: 0.38 + rng() * 0.3,
        atkRate: 2.4 + rng() * 2.0,
        atkPhase: rng() * TAU,
        stagRate: 0.45 + rng() * 0.5,
        stagPhase: rng() * TAU,
        // Break-step: slow cadence wobble so ranks never lock perfectly in step.
        breakSpd: 0.5 + rng() * 0.7,
        breakPhase: rng() * TAU,
        // Head look-around (ULTRA): per-instance scan rate/phase.
        headSpd: 0.25 + rng() * 0.35,
        headPhase: rng() * TAU,
        // Fallen/dying cycle rate/phase (used when canFall).
        fallSpd: 0.12 + rng() * 0.12,
        fallPhase: rng() * TAU,
        millAmp: mode === STAND ? 0 : (0.25 + rng() * 0.5),
        millSpd: 0.4 + rng() * 0.7,
        millPx: rng() * TAU,
        millPz: rng() * TAU,
        _vis: -1,                            // -1 unknown, 0 hidden, 1 shown
      };
      this._w[i] = w;

      // Per-instance liveries. A per-warrior TONE (overall brightness/wear) is
      // folded into every zone so the crowd reads as individuals lit/worn slightly
      // differently — richer variety, still one instanceColor write per zone. The
      // jitter ranges are a touch wider than Round 1 for more spread. (All static.)
      const a = ARMY[army];
      const tone = 0.88 + rng() * 0.20;            // dusty/worn ↔ fresh
      const J = (hex, h, s, vv) => jit(hex, h, s, vv).multiplyScalar(tone);
      const skin = SKINS[(rng() * SKINS.length) | 0];
      this._head.setColorAt(i, J(skin, 0.015, 0.06, 0.10));
      this._arms.setColorAt(i * 2, J(skin, 0.015, 0.06, 0.10));
      this._arms.setColorAt(i * 2 + 1, J(skin, 0.015, 0.06, 0.10));
      this._forearms.setColorAt(i * 2, J(skin, 0.015, 0.06, 0.09));
      this._forearms.setColorAt(i * 2 + 1, J(skin, 0.015, 0.06, 0.09));
      this._torso.setColorAt(i, J(a.primary, 0.025, 0.09, 0.11));
      this._legs.setColorAt(i * 2, J(a.secondary, 0.025, 0.08, 0.10));
      this._legs.setColorAt(i * 2 + 1, J(a.secondary, 0.025, 0.08, 0.10));
      // Boots/greaves: a darker, dustier take on the secondary cloth.
      col2.setHex(a.secondary).multiplyScalar(0.68 * tone);
      this._shins.setColorAt(i * 2, col2);
      this._shins.setColorAt(i * 2 + 1, col2);
      this._shield.setColorAt(i, J(a.shield, 0.02, 0.07, 0.09));
      this._helmetP.setColorAt(i, J(a.helmet, 0.015, 0.06, 0.07));
      this._helmetK.setColorAt(i, J(a.helmet, 0.015, 0.06, 0.07));
      this._banner.setColorAt(i, col.setHex(a.primary).multiplyScalar(tone));   // cloth → army colour (pole stays woody)

      // Start hidden; the first update reveals the in-range ones.
      this._hide(i);
    }

    for (const m of this._coloredMeshes) {
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
      m.instanceMatrix.needsUpdate = true;
    }
    for (const m of this._meshes) m.instanceMatrix.needsUpdate = true;
  }

  setEffects(fx) { this._fx = fx || null; }

  get count() { return this._activeCount; }

  // ---------------------------------------------------------------------------
  // Per-frame: distance LOD + staggered far-throttle + cheap procedural motion.
  // ---------------------------------------------------------------------------
  update(dt, playerPos) {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    this._time += dt;
    this._frame++;
    if (this._spark > 0) this._spark -= dt;
    if (this._dust > 0) this._dust -= dt;
    if (this._volley > 0) this._volley -= dt;

    // Coordinated CHARGE / RALLY surges sweep the clash lines every so often: the
    // armies press the attack (bigger chops + driving strides + denser sparks) for
    // a few seconds. PURELY VISUAL — warriors remain non-targetable set-dressing.
    if (this._charge > 0) this._charge -= dt;
    else { this._chargeCd -= dt; if (this._chargeCd <= 0) { this._charge = 3.5; this._chargeCd = 14 + this._rng() * 10; } }
    this._surge = this._charge > 0
      ? Math.max(0, Math.min(1, Math.min((3.5 - this._charge) / 0.6, this._charge / 0.6)))   // smooth trapezoid in/out
      : 0;

    const params = this.qm.params || {};
    const ent = params.entity || {};
    const tier = params.tier || 'medium';
    // RICH layer (army banners + crested/horned helmets) is a HIGH/ULTRA richness
    // layer: invisible (zero draw calls) on MEDIUM/LOW so the lean target stays lean.
    this._rich = (tier === 'high' || tier === 'ultra');
    // Heaviest per-warrior flourish (independent head look-around — the only extra
    // matrix in the compose path) is ULTRA-only, so HIGH's compose cost stays at
    // the Round-1 level. Everything else this round is free scalar math or static.
    this._ultra = (tier === 'ultra');
    if (this._banner) this._banner.visible = this._rich;
    this._helmetP.visible = this._rich;
    this._helmetK.visible = this._rich;
    this._bannerDirty = false;
    // Ambient set-dressing: pull cull in harder on MEDIUM/LOW (HIGH/ULTRA full).
    const lodMul = tier === 'low' ? 0.7 : tier === 'medium' ? 0.78 : 1;
    const full = (ent.fullDetailDist || 55) * (tier === 'high' || tier === 'ultra' ? 1 : 0.9);
    const mid = (ent.midDetailDist || 120) * lodMul;
    const cull = (ent.cullDist || 240) * lodMul;
    const full2 = full * full, mid2 = mid * mid, cull2 = cull * cull;

    // Live tier response: scale the active crowd with the current tier.
    this._activeCount = this._countLocked
      ? this._fixedCount
      : Math.min(MAXN, TIER_COUNTS[params.tier] || 120);

    // Only DRAW + UPLOAD the live crowd slots [0, activeCount). Capacity is the
    // ULTRA cap (MAXN=320), but MEDIUM/LOW run far fewer — so this skips hundreds
    // of degenerate (hidden) instances per body part every frame on the lean A54
    // target (limbs hold two slots per warrior). The loop below still poses the
    // active range; over-cap slots stay hidden and out of the draw range.
    const n = this._activeCount, n2 = n * 2;
    this._head.count = n; this._torso.count = n; this._shield.count = n;
    this._wSpear.count = n; this._wSword.count = n; this._wBow.count = n;
    this._legs.count = n2; this._shins.count = n2; this._arms.count = n2; this._forearms.count = n2;
    this._helmetP.count = n; this._helmetK.count = n;
    this._banner.count = n;

    const px = playerPos ? playerPos.x : 0;
    const pz = playerPos ? playerPos.z : 0;
    let wrote = false;

    for (let i = 0; i < MAXN; i++) {
      const w = this._w[i];

      if (i >= this._activeCount) {           // beyond live crowd cap
        if (w._vis !== 0) { this._hide(i); w._vis = 0; wrote = true; }
        continue;
      }
      const dx = w.hx - px, dz = w.hz - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 > cull2) {                        // culled
        if (w._vis !== 0) { this._hide(i); w._vis = 0; wrote = true; }
        continue;
      }
      // Far band: update ~1/4 of instances per frame (staggered), keep last pose
      // in between. Always update on the frame an instance (re)appears.
      if (d2 > mid2 && w._vis === 1 && ((this._frame + i) & 3) !== 0) continue;

      this._compose(i, w, d2, full2);
      w._vis = 1;
      wrote = true;
    }

    // Flush only the live range (in floats: 16 per matrix) instead of the whole
    // capacity buffer — trims the per-frame matrix upload to the active crowd.
    if (wrote) {
      for (const m of this._meshes) {
        const im = m.instanceMatrix;
        im.clearUpdateRanges?.(); im.addUpdateRange?.(0, m.count * 16); im.needsUpdate = true;
      }
      if (this._rich) {
        for (const m of this._richMeshes) {
          const im = m.instanceMatrix;
          im.clearUpdateRanges?.(); im.addUpdateRange?.(0, m.count * 16); im.needsUpdate = true;
        }
      }
    }
    if (this._bannerDirty) {
      const im = this._banner.instanceMatrix;
      im.clearUpdateRanges?.(); im.addUpdateRange?.(0, this._banner.count * 16); im.needsUpdate = true;
    }
  }

  _compose(i, w, d2, full2) {
    const t = this._time;
    const detail = d2 <= full2;
    const sv = w.size;
    const half = this._half;
    const surge = this._surge;        // 0..1 coordinated-charge envelope (visual only)
    const army = w.army;

    // Gentle milling drift; feet stay planted (terrain sampled at the new spot).
    const wx = Math.max(-half, Math.min(half, w.hx + Math.sin(t * w.millSpd + w.millPx) * w.millAmp));
    const wz = Math.max(-half, Math.min(half, w.hz + Math.cos(t * w.millSpd + w.millPz) * w.millAmp));
    const gy = this.terrainSampler(wx, wz);

    // --- Joint angles (radians). Local +Z is the warrior's forward. -----------
    // rotateX(+) on a downward limb swings its free end backward (-Z); the knee
    // therefore folds the shin backward (anatomically correct) for any kneeAngle≥0,
    // so the foot never punches through the ground regardless of stride phase.
    // swayX = lateral hip shift (upper body weight-shift over planted legs);
    // headYaw/headPitch drive the ULTRA look-around (free scalars otherwise).
    let thighL, thighR, kneeL, kneeR;
    let shoulderL, shoulderR, elbowL, elbowR;
    let bob, lean = 0, roll = 0, swayX = 0, headYaw = 0, headPitch = 0;

    if (w.mode === STAND) {
      // Idle: weight shifts foot to foot (the loaded leg straightens, the free one
      // softens), hips counter the shift, soft breathing, and a slow look-around.
      const sway = Math.sin(t * 0.7 + w.phase);
      const w8 = sway * (0.7 + 0.3 * Math.sin(t * 0.23 + w.millPx));   // wandering weight shift
      const breath = Math.sin(t * 1.4 + w.phase) * 0.5 + 0.5;
      roll = w8 * 0.06;
      swayX = w8 * 0.022;
      bob = breath * 0.012 * sv - Math.abs(w8) * 0.01;
      thighL = w8 * 0.05; thighR = -w8 * 0.05;
      kneeL = 0.1 + Math.max(0, -w8) * 0.22;
      kneeR = 0.1 + Math.max(0, w8) * 0.22;
      shoulderL = -0.05 + w8 * 0.03; shoulderR = 0.06 - w8 * 0.03;
      elbowL = 0.26 + breath * 0.05; elbowR = 0.5;        // right elbow bent so the weapon rests upright
      lean = 0.02;
      headYaw = Math.sin(t * w.headSpd + w.headPhase) * 0.6 + Math.sin(t * 0.13 + w.phase) * 0.18;
      headPitch = -0.04 + breath * 0.04;
    } else if (w.mode === CLASH) {
      // Planted combat crouch with a PER-INSTANCE fighting style so the line reads
      // as a real melee (chop / thrust / side-cut / guard), plus stagger/recoil and
      // a slow fallen-and-rise cycle. Only the chosen formula runs — no extra cost.
      const chop = Math.sin(t * w.atkRate + w.atkPhase);
      const stag = Math.max(0, Math.sin(t * w.stagRate + w.stagPhase) - 0.82) * 2.4;  // brief recoil spikes
      thighL = 0.2; thighR = -0.16;       // braced, feet apart
      kneeL = 0.5; kneeR = 0.42;          // crouched
      bob = Math.abs(chop) * 0.02 * sv;
      roll = chop * 0.05;
      lean = 0.2 + Math.max(0, chop) * 0.26 + surge * 0.1 - stag * 0.9;  // drive in; rock back on a recoil
      shoulderL = -0.85; elbowL = 1.25 - stag * 0.3;       // shield arm guards the chest (default)
      if (w.clashStyle === 1) {                            // THRUST — drive the point home
        const ex = Math.max(0, chop);
        shoulderR = -0.15 - ex * 0.1;
        elbowR = 1.05 - ex * 0.95;                         // arm snaps straight on the lunge
        lean = 0.18 + ex * 0.4 + surge * 0.12 - stag * 0.9;
        thighR = -0.1 - ex * 0.2;                          // rear leg drives the lunge
      } else if (w.clashStyle === 2) {                     // SIDE CUT — horizontal slash
        shoulderR = -0.5 + chop * 0.5;
        elbowR = 0.4 + Math.max(0, -chop) * 0.7;
        roll = chop * 0.16;                                // torso whips through the cut
        headYaw = chop * 0.2;
      } else if (w.clashStyle === 3) {                     // GUARD — shield high, short ready jabs
        const j = Math.max(0, chop) * 0.5;
        shoulderR = -0.6 + j * 0.4; elbowR = 0.9 - j * 0.5;
        shoulderL = -1.02; elbowL = 1.35 - stag * 0.3;
        lean = 0.1 + surge * 0.08 - stag * 0.8;
      } else {                                             // CHOP — cocked overhead → downstroke
        shoulderR = -1.5 + chop * (0.95 + surge * 0.4);
        elbowR = 0.35 + Math.max(0, -chop) * 1.05;
      }
      if (stag > 0) thighL += stag * 0.18;                 // a half-step back on the recoil
      headPitch = 0.16 + Math.max(0, chop) * 0.12 - stag * 0.5;   // eye the foe; head snaps on recoil

      // Fallen/dying: a slow per-instance window (mostly off) that blends the whole
      // pose toward a collapsed clutch-and-writhe and back — no pop, same matrices.
      if (w.canFall) {
        const dn = Math.min(1, Math.max(0, Math.sin(t * w.fallSpd + w.fallPhase) - 0.74) * 3.85);
        if (dn > 0) {
          const wr = Math.sin(t * 2.3 + w.fallPhase) * 0.06 * dn;   // death-throe twitch
          const k = 1 - dn;
          thighL = thighL * k + (0.5 + wr) * dn; thighR = thighR * k + 0.95 * dn;
          kneeL = kneeL * k + 1.7 * dn;          kneeR = kneeR * k + 1.5 * dn;
          shoulderR = shoulderR * k + (0.4 + wr) * dn; elbowR = elbowR * k + 0.3 * dn;
          shoulderL = shoulderL * k - 0.3 * dn;  elbowL = elbowL * k + (1.4 + wr) * dn;   // clutch the wound
          lean = lean * k + (0.55 + wr) * dn;    roll = roll * k + wr * 2 * dn;
          bob = bob * k - 0.2 * dn;              // sink toward the ground
          headPitch = headPitch * k + 0.5 * dn; // head lolls down
        }
      }
    } else { // MARCH
      let amp = w.amp;
      if (surge > 0) amp *= (1 + surge * 0.5);       // longer, driving strides on a charge
      // Break-step: a slow per-instance cadence wobble that occasionally shortens
      // the stride (a hitch), so ranks never lock perfectly in step.
      const cad = 1 - Math.max(0, Math.sin(t * w.breakSpd + w.breakPhase) - 0.55) * 1.15;
      amp *= cad;
      const p = t * w.gait + w.phase;
      const s = Math.sin(p);
      const c = Math.cos(p);
      thighL = s * amp; thighR = -s * amp;           // legs alternate
      // Knee lifts the swinging (forward) foot, straightens the planted one.
      kneeL = 0.15 + Math.max(0, -s) * 0.95;
      kneeR = 0.15 + Math.max(0, s) * 0.95;
      bob = Math.abs(s) * 0.05 * sv;
      swayX = c * 0.02 * cad;                         // hips sway side-to-side with the stride
      roll = s * 0.03 + c * 0.012;
      lean = 0.12 + surge * 0.12 + Math.abs(s) * 0.03;   // press forward as a foot plants
      const armAmp = amp * (detail ? 1.05 : 0.9);    // near marchers get more follow-through
      shoulderL = -s * armAmp; shoulderR = s * armAmp;
      elbowL = 0.4 + Math.max(0, s) * 0.3;
      elbowR = 0.4 + Math.max(0, -s) * 0.3;
      headYaw = Math.sin(t * 0.4 + w.headPhase) * 0.18;
      headPitch = -0.03 - Math.abs(s) * 0.05;        // chin bobs with the gait
    }

    // Root (feet on the ground) + hip-pivoted, bobbed/leaning upper frame.
    this._vPos.set(wx, gy, wz);
    this._qYaw.setFromAxisAngle(this._yAxis, w.yaw);
    this._vScale.set(sv * w.bw, sv * w.bh, sv * w.bw);
    this._root.compose(this._vPos, this._qYaw, this._vScale);
    this._mOff.makeTranslation(swayX, HIP_Y + bob, 0);   // swayX = lateral weight-shift
    this._upper.multiplyMatrices(this._root, this._mOff);
    if (lean !== 0) { this._mRot.makeRotationX(lean); this._upper.multiply(this._mRot); }
    if (roll !== 0) { this._mRot.makeRotationZ(roll); this._upper.multiply(this._mRot); }

    // Torso + head (and the matching army helmet on HIGH/ULTRA). The head gets an
    // independent look-around on ULTRA + near only — the SINGLE extra matrix this
    // round, so HIGH's compose path is unchanged. Helmet reuses the head matrix.
    this._mPart.multiplyMatrices(this._upper, this._Ttorso); this._torso.setMatrixAt(i, this._mPart);
    this._mPart.multiplyMatrices(this._upper, this._Thead);
    if (this._ultra && detail && (headYaw !== 0 || headPitch !== 0)) {
      this._mRot.makeRotationFromEuler(this._eHead.set(headPitch, headYaw, 0));
      this._mPart.multiply(this._mRot);
    }
    this._head.setMatrixAt(i, this._mPart);
    if (this._rich) (army === 0 ? this._helmetP : this._helmetK).setMatrixAt(i, this._mPart);

    // Legs: thigh (swing at hip) → shin+foot (fold at knee).
    this._thighM.multiplyMatrices(this._root, this._TlegL);
    this._mRot.makeRotationX(thighL); this._thighM.multiply(this._mRot);
    this._legs.setMatrixAt(i * 2, this._thighM);
    this._mPart.multiplyMatrices(this._thighM, this._Tknee);
    this._mRot.makeRotationX(kneeL); this._mPart.multiply(this._mRot);
    this._shins.setMatrixAt(i * 2, this._mPart);

    this._thighM.multiplyMatrices(this._root, this._TlegR);
    this._mRot.makeRotationX(thighR); this._thighM.multiply(this._mRot);
    this._legs.setMatrixAt(i * 2 + 1, this._thighM);
    this._mPart.multiplyMatrices(this._thighM, this._Tknee);
    this._mRot.makeRotationX(kneeR); this._mPart.multiply(this._mRot);
    this._shins.setMatrixAt(i * 2 + 1, this._mPart);

    // Arms: upper (swing at shoulder) → forearm+hand (bend at elbow).
    this._armLM.multiplyMatrices(this._upper, this._TarmL);
    this._mRot.makeRotationX(shoulderL); this._armLM.multiply(this._mRot);
    this._arms.setMatrixAt(i * 2, this._armLM);
    this._foreLM.multiplyMatrices(this._armLM, this._Telbow);
    this._mRot.makeRotationX(elbowL); this._foreLM.multiply(this._mRot);
    this._forearms.setMatrixAt(i * 2, this._foreLM);

    this._armRM.multiplyMatrices(this._upper, this._TarmR);
    this._mRot.makeRotationX(shoulderR); this._armRM.multiply(this._mRot);
    this._arms.setMatrixAt(i * 2 + 1, this._armRM);
    this._foreRM.multiplyMatrices(this._armRM, this._Telbow);
    this._mRot.makeRotationX(elbowR); this._foreRM.multiply(this._mRot);
    this._forearms.setMatrixAt(i * 2 + 1, this._foreRM);

    // Weapon in the right hand; shield on the left forearm (carriers only). The
    // warrior's weapon type is fixed, so only its own weapon mesh is posed — the
    // other two keep this slot zeroed (set at layout / on hide).
    this._mPart.multiplyMatrices(this._foreRM, this._handLocal);
    this._weapons[w.weapon].setMatrixAt(i, this._mPart);
    if (w.shield) {
      this._mPart.multiplyMatrices(this._foreLM, this._shieldLocal);
      this._shield.setMatrixAt(i, this._mPart);
    } else {
      this._shield.setMatrixAt(i, this._zero);
    }

    // Optional tiny clash spark — near clashers at a strike peak, hard rate-limited.
    if (detail && w.mode === CLASH && this._fx && this._spark <= 0
        && Math.sin(t * w.atkRate + w.atkPhase) > 0.9) {
      const fxd = Math.sin(w.yaw), fzd = Math.cos(w.yaw);
      this._vSpark.set(wx + fxd * 0.6 * sv, gy + 1.0 * sv, wz + fzd * 0.6 * sv);
      this._vDir.set(fxd, 0.4, fzd);
      this._fx.impactSpark(this._vSpark, this._vDir, 'metal', 0.5);
      // HIGH/ULTRA: a crisp little camera-facing clang ring on the parry so the
      // background battle reads with more punch up close. Bounded by the SAME
      // global spark cooldown, so cost never scales with the army size.
      if (this._rich && typeof this._fx.shockRing === 'function') {
        this._fx.shockRing(this._vSpark, 0.5 * sv, 1.0, 0.92, 0.7, { flat: false, life: 0.14, peak: 0.66, r0: 0.06, fp: 1.4 });
      }
      this._spark = surge > 0 ? 0.07 : 0.12;     // denser parries during a charge
    }

    // Tiny marching-boot dust under nearby marchers at a footplant — GLOBALLY
    // rate-limited (one puff per cooldown across the WHOLE crowd) so the cost
    // never scales with the army size. Budget-gated again inside effects.js.
    if (detail && w.mode === MARCH && this._fx && this._dust <= 0
        && typeof this._fx.dustTrail === 'function'
        && Math.sin(t * w.gait + w.phase) > 0.9) {
      this._vSpark.set(wx, gy + 0.05, wz);
      this._fx.dustTrail(this._vSpark, 0.32 * sv);
      this._dust = surge > 0 ? 0.06 : 0.1;       // more boot dust during a charge
    }

    // Archer VOLLEY (HIGH/ULTRA, near, GLOBALLY rate-limited): bow-armed ranks
    // loose the occasional arrow toward the enemy line. Pooled additive streak
    // (tracer pool → no new draw call); one arrow per cooldown across the WHOLE
    // crowd, so the cost never scales with the army size.
    if (this._rich && detail && w.weapon === BOW && this._fx && this._volley <= 0
        && typeof this._fx.motionTrail === 'function'
        && Math.sin(t * w.atkRate + w.atkPhase) > 0.92) {
      const sxd = Math.sin(w.yaw), szd = Math.cos(w.yaw);
      const ay = gy + SHOULDER_Y * sv * w.bh;
      const ax = wx + sxd * 0.3 * sv, az = wz + szd * 0.3 * sv;
      const reach = 7 + Math.random() * 5;
      this._vSpark.set(ax, ay, az);
      this._vDir.set(ax + sxd * reach, ay + 1.4, az + szd * reach);   // shallow forward+up arc
      this._fx.motionTrail(this._vSpark, this._vDir, 0.86, 0.78, 0.58, 0.03, 0.24);  // pale arrow streak
      this._volley = surge > 0 ? 0.1 : 0.16;     // thicker volleys during a charge
    }

    // Army standard (bearers only, HIGH/ULTRA): the carried banner sways in the
    // wind. Reuses the warrior root transform; written after all body parts so the
    // shared scratch matrices are free to reuse here. Zero per-frame allocation.
    if (this._rich && w.bearer) {
      const sway = Math.sin(t * 1.2 + w.phase) * 0.12 + Math.sin(t * 0.5 + w.millPx) * 0.045;
      this._mRot.makeRotationZ(sway);
      this._mPart.multiplyMatrices(this._root, this._mRot);
      this._banner.setMatrixAt(i, this._mPart);
      this._bannerDirty = true;
    }
  }

  _hide(i) {
    const z = this._zero;
    this._head.setMatrixAt(i, z);
    this._torso.setMatrixAt(i, z);
    this._legs.setMatrixAt(i * 2, z); this._legs.setMatrixAt(i * 2 + 1, z);
    this._shins.setMatrixAt(i * 2, z); this._shins.setMatrixAt(i * 2 + 1, z);
    this._arms.setMatrixAt(i * 2, z); this._arms.setMatrixAt(i * 2 + 1, z);
    this._forearms.setMatrixAt(i * 2, z); this._forearms.setMatrixAt(i * 2 + 1, z);
    // Zero this slot in all three weapon meshes (only one is ever non-zero, but
    // this keeps the invariant cheap and crash-free on visibility transitions).
    this._wSpear.setMatrixAt(i, z); this._wSword.setMatrixAt(i, z); this._wBow.setMatrixAt(i, z);
    this._shield.setMatrixAt(i, z);
    this._helmetP.setMatrixAt(i, z); this._helmetK.setMatrixAt(i, z);
    // Keep the banner consistent with its bearer (avoids a floating standard
    // when the warrior is hidden/over-cap). Cheap: only on visibility transitions.
    if (this._banner) { this._banner.setMatrixAt(i, z); this._bannerDirty = true; }
  }

  dispose() {
    const all = [].concat(this._meshes || [], this._richMeshes || [], this._banner ? [this._banner] : []);
    for (const m of all) {
      if (!m) continue;
      if (m.parent) m.parent.remove(m);
      if (typeof m.dispose === 'function') m.dispose();
    }
    for (const g of this._geoms) g.dispose();
    if (this._bannerGeom) { this._bannerGeom.dispose(); this._bannerGeom = null; }
    if (this._matMatte) this._matMatte.dispose();
    if (this._matMetal) this._matMetal.dispose();
    if (this._matVtx) this._matVtx.dispose();
    if (this._bannerMat) { this._bannerMat.dispose(); this._bannerMat = null; }
    this._banner = null;
    this._meshes = null;
    this._richMeshes = null;
    this._coloredMeshes = null;
    this._weapons = null;
    this._w = null;
  }
}

export default AmbientWarriors;
