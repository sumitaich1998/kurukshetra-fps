import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { clone as skeletonClone } from 'three/examples/jsm/utils/SkeletonUtils.js';
import qualityManager from '../engine/quality.js';
import { applyEntityShader, applyEmissivePulse, CorpsePool, makeBlobTexture, EnemyProjectiles, losClear } from '../engine/effects.js';

const FLASH_TIME = 0.15;     // damage emissive flash duration (s)
const FLINCH_TIME = 0.18;    // stagger duration (s)
const CORPSE_CAP_ALIEN = 5;  // persistent corpses per type (~25 total)
const CORPSE_LIFE = 18;      // seconds before a corpse fades out + frees its slot

// Per-instance chitin morphs / ship liveries (instanceColor multipliers over the
// baked species color) — picked at spawn so each faction reads varied.
const GREY_MORPHS    = [[1.24, 1.24, 1.18], [1.0, 1.0, 1.0], [0.66, 0.70, 0.76], [0.86, 1.08, 0.84], [0.80, 0.90, 1.18], [1.05, 0.95, 1.12]]; // pale/std/ashen/sickly-green/cold-blue/lilac
const WARLORD_MORPHS = [[1.0, 1.0, 1.0], [1.28, 0.74, 0.82], [0.50, 0.46, 0.60], [0.86, 0.74, 1.28], [1.12, 0.62, 1.05]]; // royal/crimson/void/violet/magenta
const CRAWLER_MORPHS = [[1.0, 1.0, 1.0], [0.74, 1.10, 0.96], [1.20, 0.96, 0.64], [0.64, 0.78, 0.58], [0.82, 1.12, 1.10]]; // std/teal/amber/swamp/cyan
const SCOUT_MORPHS   = [[1.0, 1.0, 1.0], [1.28, 1.08, 0.66], [0.66, 0.70, 0.80], [0.74, 0.88, 1.22], [0.9, 1.0, 0.94]]; // chrome/gold/gunmetal/blue/pewter
const DREAD_MORPHS   = [[1.0, 1.0, 1.0], [1.26, 0.82, 0.66], [0.54, 0.57, 0.68], [1.32, 0.64, 0.66], [0.78, 0.84, 0.92]]; // steel/rust/black/red/cold-iron

// Elite "Warlord Champion" — a few oversized, glowing warlord brutes carved out
// of the normal grunt population (NO extra spawn count / main.js change).
const ELITE_WARLORD_COUNT   = 3;
const ELITE_WARLORD_HP_MUL  = 4;
const ELITE_WARLORD_DMG_MUL = 1.8;
const ELITE_WARLORD_SCALE   = 1.7;

// Escalating wave boss — "Mega-Warlord" units promoted from Warlords. The boss
// population is ~5× the original single boss: up to BOSS_MAX run CONCURRENTLY and
// promotion tops the live count back up to the cap EVERY wave (BOSS_EVERY 5→1 →
// ~5× more often). Each boss is an independent unit with its own HP / aura /
// skinned model, carved from the EXISTING dead-grunt pool (a dead actor is
// re-used), so total headcount + main.js stay unchanged.
const BOSS_EVERY    = 1;    // promote opportunity EVERY wave (was 5 → ~5× more often)
const BOSS_MAX      = 5;    // concurrent Mega-Warlord bosses (was effectively 1 → 5×)
const BOSS_HP_MUL   = 6;  // halved (was 12): boss takes ~½ the bullets to kill, GLOBAL across all maps/waves (HP is fixed, not wave-scaled, so this holds at every level)
const BOSS_DMG_MUL  = 3;
const BOSS_SCALE    = 2.6;
const WAVE_HP_PER    = 0.06, WAVE_HP_CAP    = 0.6;   // +6%/wave, cap +60%
const WAVE_AGGRO_PER = 0.04, WAVE_AGGRO_CAP = 0.4;   // +4%/wave, cap +40%

// ------------------------------------------------------------------------------
// Combat-DEPTH roles — carved from the EXISTING grunt population by instance
// index (NO extra spawn count → no main.js change), exactly like the elite
// champions. A visible minority of each species takes on a special behavior on
// top of the base melee swarm: ranged acid spitters, summoners, support healers,
// kamikaze bombers, and burrowing flankers.
// ------------------------------------------------------------------------------
const ROLE_NONE = 0, ROLE_SPITTER = 1, ROLE_SUMMONER = 2, ROLE_HEALER = 3, ROLE_BOMBER = 4, ROLE_BURROWER = 5;

// Escalating wave MINI-BOSS — "Hive Tyrant" units promoted from Crawlers. Also
// ~5× the original single mini-boss: up to MINIBOSS_MAX run CONCURRENTLY, topped
// back up to the cap every wave. Each is an independent unit (own HP / aura /
// skinned model) carved from the dead-grunt pool. Boss + mini-boss are tracked in
// SEPARATE arrays and a candidate can only join one, so the two never collide
// (the old "skip boss waves" cadence is no longer needed). Multi-phase (volley →
// summon → slam/charge) telegraphed specials.
const MINIBOSS_EVERY  = 1;   // top up EVERY wave (was every 3rd non-boss wave)
const MINIBOSS_MAX    = 5;   // concurrent Hive Tyrant mini-bosses (was effectively 1 → 5×)
const MINIBOSS_HP_MUL = 4.5;  // halved (was 9): mini-boss takes ~½ the bullets to kill, GLOBAL across all maps/waves
const MINIBOSS_DMG_MUL = 2.2;
const MINIBOSS_SCALE  = 2.0;

// The soft radial blob-shadow texture builder is shared from the FX module
// (one copy for all factions): see makeBlobTexture in engine/effects.js.

/**
 * Alien invasion module for "Kurukshetra: Dinosaur Yuddha".
 *
 * Spawns a procedural alien army onto an existing battlefield: three species
 * of ground grunts (Greys, Warlords, Crawlers) and two ship classes (Scout
 * UFOs, Dreadnoughts). Everything is built from THREE primitives + a tiny
 * inline merge helper — no GLTF, PNG, or external assets — so the bundle
 * can ship inside a Capacitor APK.
 *
 * Rendering is heavily instanced: each (species × body-part) pair gets one
 * InstancedMesh whose matrices are rewritten in place each frame. A body
 * "part" is positioned in entity-local space via geometry baking, so every
 * part shares the same per-entity transform — no per-part matrix math.
 *
 * AI is distance-culled past 220u from the player. Ship beams are pooled
 * to at most 8 active at once. No PointLights are introduced by this
 * module; all glow is emissive material so we stay well under any
 * mobile-GPU light-count limit.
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
// Type IDs + tunables
// ============================================================
const SP_GREY    = 0;
const SP_WARLORD = 1;
const SP_CRAWLER = 2;

const SH_SCOUT = 0;
const SH_DREAD = 1;

const SPECIES = {
  [SP_GREY]:    { hp:  50, damage:  4, speed:  9, radius: 0.45, bob: 0.07, bodyHeight: 1.5, aimOffset: 0.90, hitRadius: 1.05, neckY: 1.05 },
  [SP_WARLORD]: { hp: 240, damage: 18, speed:  6, radius: 0.85, bob: 0.10, bodyHeight: 2.6, aimOffset: 1.50, hitRadius: 1.55, neckY: 1.95 },
  [SP_CRAWLER]: { hp:  90, damage: 10, speed: 11, radius: 0.70, bob: 0.04, bodyHeight: 1.0, aimOffset: 0.60, hitRadius: 1.05, neckY: 0 },
};

const SHIPS = {
  [SH_SCOUT]: {
    hp: 220, damage:  8, fireRate: 0.6, moveSpeed: 12,
    altMin: 22, altMax: 35, radius: 3.3, beamColor: 0x33ddff,
    beamTop: 0.07, beamBot: 0.32,
  },
  [SH_DREAD]: {
    hp: 900, damage: 18, fireRate: 0.35, moveSpeed: 8,
    altMin: 35, altMax: 55, radius: 7.5, beamColor: 0xff4433,
    beamTop: 0.12, beamBot: 0.55,
  },
};

// Per-species gait rig (entity-local pivot points + swing amplitudes) used by the
// matrix-path locomotion in _writeActorMatrix. Bipeds swing legs/arms about the
// hip/shoulder; crawlers shuffle two alternating leg tripods. Pivot coordinates
// match the baked limb geometry (see _buildGreys / _buildWarlords / _buildCrawlers).
const GAIT = {
  [SP_GREY]:    { biped: true,  hipX: 0.10, hipY: 0.62, shX: 0.21, shY: 1.16, legAmp: 0.62, armAmp: 0.52 },
  [SP_WARLORD]: { biped: true,  hipX: 0.28, hipY: 0.95, shX: 0.60, shY: 1.52, legAmp: 0.46, armAmp: 0.36 },
  [SP_CRAWLER]: { biped: false, lift: 0.14, stride: 0.17 },
};

// ------------------------------------------------------------------------------
// HYBRID boss model — the GROUND bosses (Mega-Warlords) + mini-bosses (Hive
// Tyrants) swap their procedural geometry for a real rigged/animated alien glTF.
// Grunts, elites and ships/UFOs stay fully procedural. The asset is loaded ONCE;
// per active boss-rank unit we SkeletonUtils.clone it with its own AnimationMixer
// + cached actions. With the 5× boss population this is now up to BOSS_MAX +
// MINIBOSS_MAX (=10) skinned clones, so the per-frame mixer/skinning cost is held
// down by a distance LOD (see _updateBossUnit): off-LOD clones STOP animating and
// far-but-visible ones throttle their mixer — only the nearest pose every frame.
// Until the asset loads / if it fails we fall back to the procedural boss and
// never touch the model path — so nothing here can crash.
// ------------------------------------------------------------------------------
const BOSS_MODEL_URL   = '/models/boss-alien.glb';
// Skinned-clone pool cap. Covers the new max boss-rank population (BOSS_MAX +
// MINIBOSS_MAX = 10) with headroom; any boss-rank unit beyond it renders with its
// procedural body (graceful — exactly the failed/late-load fallback path).
const BOSS_MODEL_POOL_CAP = 12;
// Hard ceiling on live skinned glTF boss clones AFTER the map boss-scale is applied
// (Kurukshetra runs a 10× boss population). Beyond this, extra boss-rank actors
// still spawn + fight but render PROCEDURALLY, keeping A54 GPU memory bounded.
const BOSS_MODEL_CEIL = 32;
// Clip suffixes (matched via clip.name.endsWith(...)) → logical anim states.
const BOSS_CLIP_IDLE   = 'Idle';
const BOSS_CLIP_WALK   = 'Walk';
const BOSS_CLIP_RUN    = 'Run';
const BOSS_CLIP_ATTACK = 'Punch';
const BOSS_CLIP_DEATH  = 'Death';
// Local silhouette height (actor-space, BEFORE sizeVar/propH) the model is scaled
// to MATCH per host species. Warlord = its true body height; the low Crawler is
// bumped above its flat insectoid silhouette so the upright alien mini-boss still
// reads imposing on its footprint. (Tweak if a unit reads tall/short.)
const BOSS_MODEL_LOCAL_HEIGHT = { [SP_GREY]: 1.5, [SP_WARLORD]: 2.6, [SP_CRAWLER]: 1.7 };
const BOSS_MODEL_FADE  = 0.18;   // crossfade between locomotion states (s)
const BOSS_MODEL_YAW   = 0;      // model +Z forward matches actor forward; set Math.PI if it faces away
const BOSS_RUN_FRAC    = 0.55;   // ground speed > species.speed*frac → Run, else Walk
const BOSS_WALK_MIN    = 0.6;    // ground speed > this (world u/s) → at least Walk, else Idle

const AGGRO_RADIUS         = 55;
const AI_CULL_DIST         = 220;
const SHIP_FIRE_DIST       = 200;
const MAX_BEAMS            = 8;
const GRUNT_DYING_DURATION = 1.2;
const SHIP_DYING_DURATION  = 1.5;
const ATTACK_COOLDOWN      = 1.4;
const BEAM_LIFE            = 0.15;
const EXPLOSION_LIFE       = 0.40;
const BEAM_HIT_RADIUS      = 1.2;
const SPAWN_AVOID_RADIUS   = 64;   // keep initial spawns OUTSIDE AGGRO_RADIUS (55) so grunts
                                   // can't spawn adjacent to the player and attack at spawn (was 30).

// --- Ranged-fire tuning -------------------------------------------------------
// Every ranged/beam fire INTERVAL is multiplied by this so ranged enemies (and
// ship beams) fire ~10× LESS often. Melee/contact damage + movement are NOT
// touched — only the cadence of ranged attacks. One constant so it stays tunable.
const RANGED_FIRE_MUL = 10;
// When a ranged attacker has NO line of sight to the player (an obstacle blocks
// the shot) it does not commit to the long cooldown; it rechecks after this short
// delay instead — so a covered player isn't fired through a building, yet the
// LOS test still runs only ~twice/sec per blocked attacker (not every frame).
const LOS_RETRY = 0.5;
// Mini-boss "Hive Tyrant" ranged volley cooldown (≈10× its natural re-volley
// interval). Melee specials (charge/slam) keep their normal cadence; only the
// ranged volley is throttled. A would-be volley that is on cooldown OR blocked by
// cover idles that cast cycle (it does NOT convert into an extra melee).
const MINIBOSS_VOLLEY_CD = 5.5 * RANGED_FIRE_MUL;

// ============================================================
// Inline geometry merge (replaces BufferGeometryUtils so this
// file has zero deps beyond the bare 'three' import).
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
  const normals = hasNormal ? new Float32Array(posCount * 3) : null;
  const IndexArr = posCount < 65536 ? Uint16Array : Uint32Array;
  const indices = new IndexArr(indexCount);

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

// ============================================================
// AlienInvasion
// ============================================================
export class AlienInvasion {
  constructor(scene, opts = {}) {
    if (!scene) throw new Error('AlienInvasion: scene is required');
    if (typeof opts.terrainSampler !== 'function') {
      throw new Error('AlienInvasion: opts.terrainSampler(x,z) is required');
    }

    this.scene = scene;
    this.terrainSampler = opts.terrainSampler;
    this.obstacleSampler = typeof opts.obstacleSampler === 'function'
      ? opts.obstacleSampler
      : null;

    this.worldHalfSize = opts.worldHalfSize ?? 480;
    this.gruntCount    = Math.max(0, opts.gruntCount ?? 220);
    this.shipCount     = Math.max(0, opts.shipCount  ?? 4);   // ship pool ~10x smaller (was 36); main.js passes ALIEN_SHIP_COUNT
    this.audio         = opts.audio ?? null;
    this.seed          = opts.seed  ?? 9999;

    // HYBRID-BOSS POPULATION SCALE — map-gated by main.js (10× on Kurukshetra, 1×
    // elsewhere). Scales the concurrent Mega-Warlord boss + Hive-Tyrant mini-boss
    // caps and the glTF model pool (clamped to BOSS_MODEL_CEIL so a huge arena
    // degrades gracefully — surplus boss-rank units render procedurally). At scale
    // 1 the per-wave top-up keeps its original behaviour (fill the cap in one
    // wave); scaled up it ramps a few per wave so a single wave can't dump 50.
    const bossScale = Math.max(1, Math.round(opts.bossScale || 1));
    this._bossScale       = bossScale;
    this._bossMax         = BOSS_MAX * bossScale;
    this._miniBossMax     = MINIBOSS_MAX * bossScale;
    this._bossPerWave     = bossScale > 1 ? (2 * bossScale) : this._bossMax;
    this._miniBossPerWave = bossScale > 1 ? (2 * bossScale) : this._miniBossMax;
    this._bossModelMax    = Math.min(BOSS_MODEL_POOL_CAP * bossScale, BOSS_MODEL_CEIL);

    this._rng = mulberry32(this.seed);

    // Internal wave progression (driven by spawnWave; no main.js needed).
    this._waveCount = 0;
    this._waveHpMul = 1;
    this._waveAggroMul = 1;
    this._bosses = [];          // live Mega-Warlord bosses (≤ BOSS_MAX concurrent)
    this._miniBosses = [];      // live Hive Tyrant mini-bosses (≤ MINIBOSS_MAX concurrent)

    // Scratch primitives reused across the hot loop to avoid GC churn.
    this._sV1 = new THREE.Vector3();
    this._sV2 = new THREE.Vector3();
    this._sQ  = new THREE.Quaternion();
    this._sE  = new THREE.Euler();
    this._sM  = new THREE.Matrix4();
    this._sS  = new THREE.Vector3();
    this._oc  = new THREE.Vector3();
    this._yAxis = new THREE.Vector3(0, 1, 0);
    this._zeroMat = new THREE.Matrix4().makeScale(0, 0, 0);
    this._vDir  = new THREE.Vector3();
    this._vBlob = new THREE.Vector3();
    this._sMHead = new THREE.Matrix4();    // head-tracking matrix
    this._sMPiv  = new THREE.Matrix4();    // neck-pivot matrix
    this._sV3    = new THREE.Vector3();
    this._one    = new THREE.Vector3(1, 1, 1);

    // Limb-animation scratch (allocated ONCE; reused across the hot loop so the
    // gait/secondary-motion path stays zero-allocation). Bipeds pivot their legs
    // /arms about the hip/shoulder (like the head's neck pivot); crawlers shift
    // two alternating leg tripods. One reusable pivot builder + four output
    // matrices (legL/legR or tripodA/tripodB, plus armL/armR) feed the per-part
    // InstancedMesh setMatrixAt calls in _setActorMatrices.
    this._eLimb   = new THREE.Euler();
    this._qLimb   = new THREE.Quaternion();
    this._vLimbA  = new THREE.Vector3();
    this._vLimbB  = new THREE.Vector3();
    this._mLimbPiv = new THREE.Matrix4();
    this._mLegL   = new THREE.Matrix4();
    this._mLegR   = new THREE.Matrix4();
    this._mArmL   = new THREE.Matrix4();
    this._mArmR   = new THREE.Matrix4();

    // Combat-feedback sink (optional) + live LOD caches (re-read each frame).
    this._fx = null;
    this._cull2 = 240 * 240;
    this._mid2 = 120 * 120;
    this._blobOn = true;
    this._time = 0;                 // wall clock for idle motion + engine pulse
    this._shipGlowMats = [];        // (legacy) retained for compatibility
    this._pulseMats = [];           // materials with an in-shader emissive pulse (cores/rings/stripes)
    const _tierNow = (qualityManager.params && qualityManager.params.tier) || 'medium';
    this._detailOn = _tierNow !== 'low';
    this._detailHi = _tierNow === 'high' || _tierNow === 'ultra';   // richer near-LOD detail (HIGH/ULTRA only)
    this._detailUltra = _tierNow === 'ultra';   // extra geometry flourishes — ULTRA ONLY (keeps already-heavy HIGH untouched)
    this._frame = 0;                // far-entity update throttle counter
    this._throttleN = 3;           // updates-per-N for far entities (tier-scaled)
    this._full2 = 55 * 55;         // near band² (secondary motion gate)
    this._corpseFactor = -1;       // last-applied corpse cap factor

    // Player kinematics tracked across frames so ship beams can lead aim.
    this._prevPlayerPos = new THREE.Vector3();
    this._playerVel     = new THREE.Vector3();
    this._playerVelHas  = false;

    // Species headcount split.
    this._greyCount    = Math.round(this.gruntCount * 0.50);
    this._warlordCount = Math.round(this.gruntCount * 0.15);
    this._crawlerCount = Math.max(0, this.gruntCount - this._greyCount - this._warlordCount);

    this._scoutCount = Math.round(this.shipCount * 0.75);
    this._dreadCount = Math.max(0, this.shipCount - this._scoutCount);

    this._actors      = [];
    this._ships       = [];
    this._beams       = [];
    this._explosions  = [];

    this._killedCount  = 0;
    this._bossKilledCount  = 0;   // boss-rank deaths (Mega-Warlord boss + Hive Tyrant mini-boss)
    this._eliteKilledCount = 0;   // elite (Warlord Champion) deaths
    this._aliveGrunts  = 0;
    this._aliveShips   = 0;

    this._buildGreys();
    this._buildWarlords();
    this._buildCrawlers();
    this._buildScouts();
    this._buildDreadnoughts();
    this._buildCorpses();

    this._spawnGrunts();
    this._spawnShips();

    this._targets = [];
    this._buildTargetCache();

    // One shared blob-shadow InstancedMesh under every grunt + ship.
    this._buildBlobShadows();

    // Pre-pooled ship beams (no per-shot geometry/material/mesh allocation).
    this._buildBeamPool();

    // Pooled INCOMING fire (spitter acid / summoner bolts / mini-boss volleys).
    // ONE additive draw, own tier-trimmed cap, advanced once per frame from
    // update() with this faction's onPlayerDamage — so no main.js wiring needed.
    this._projectiles = new EnemyProjectiles(scene, { capacity: 30 });

    // HYBRID boss models: load the rigged alien glTF ONCE in the background. Until
    // it is ready (or if it fails) the boss + mini-boss render procedurally — the
    // model layer simply stays empty, so nothing here can block or crash spawns.
    this._disposed    = false;
    this._modelProto  = null;     // loaded scene graph to SkeletonUtils.clone from
    this._modelClips  = null;     // gltf.animations (resolved by name suffix per unit)
    this._modelReady  = false;    // true once the asset + bbox are available
    this._modelFailed = false;    // true on load/parse error → procedural fallback
    this._modelHeight = 1;        // natural (unscaled) model height, world units
    this._modelMinY   = 0;        // natural (unscaled) bbox floor → sit on ground
    this._bossUnits   = [];       // ≤ BOSS_MODEL_POOL_CAP live skinned units: { actor, root, mixer, actions, ... }
    this._procPartCache = null;   // cached per-species InstancedMesh part lists (hide-proc hot path)
    this._loadBossModel();

    // Per-instance tint / battle-damage variation (seeded, one-time).
    this._applyVariation();
  }

  // ----------------------------------------------------------
  // Material + InstancedMesh helpers
  // ----------------------------------------------------------
  _mat(color, opts = {}) {
    const m = new THREE.MeshStandardMaterial({
      color,
      metalness: opts.metalness ?? 0.15,
      roughness: opts.roughness ?? 0.78,
      emissive: opts.emissive ?? 0x000000,
      emissiveIntensity: opts.emissiveIntensity ?? 0,
      transparent: !!opts.transparent,
      opacity: opts.opacity ?? 1,
      depthWrite: opts.depthWrite ?? true,
    });
    if (opts.envMapIntensity != null) m.envMapIntensity = opts.envMapIntensity;
    if (opts.detail || opts.flash || opts.irid) {
      applyEntityShader(m, {
        detail: !!opts.detail, detailHi: this._detailHi, detailFreq: opts.detailFreq ?? 1.8, detailAmp: opts.detailAmp ?? 0.13,
        roughVar: opts.roughVar ?? 0.15,   // chitin/hull micro-breakup (MEDIUM+ only)
        flashColor: opts.flashColor || { r: 1.2, g: 0.5, b: 0.45 },
        rim: opts.rim || null,
        irid: opts.irid || null,           // thin-film sheen (HIGH/ULTRA only; callers gate)
        surface: opts.surface || 0,        // 2 = chitin carapace, 3 = panelled hull (MEDIUM+)
        // Forwarded (undefined → effects.js falls back to its own defaults, so this
        // is byte-compatible with the old call AND with an effects.js that lacks
        // these knobs): per-variant fake-depth cavity + organic subsurface sheen.
        // Subsurface only ever activates at detailHi (HIGH/ULTRA) inside the shader,
        // so MEDIUM/LOW stay exactly as lean as before.
        cavity: opts.cavity,
        sss: opts.sss,
        sssColor: opts.sssColor,
        pbr: opts.pbr,
      });
    }
    return m;
  }

  // Per-instance damage-flash attribute (aFlash) on a body InstancedMesh.
  _addFlash(mesh) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count), 1);
    a.setUsage(THREE.DynamicDrawUsage);
    mesh.geometry.setAttribute('aFlash', a);
    return a;
  }

  // Per-instance tint (instanceColor, default white) on a body InstancedMesh.
  _addColor(mesh) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(mesh.count * 3).fill(1), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }

  _instanced(geom, mat, count) {
    if (count <= 0) return null;
    const im = new THREE.InstancedMesh(geom, mat, count);
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // Spread across the whole battlefield: per-InstancedMesh frustum culling
    // would almost never trip and would only add overhead.
    im.frustumCulled = false;
    im.castShadow = false;
    im.receiveShadow = false;
    for (let i = 0; i < count; i++) im.setMatrixAt(i, this._zeroMat);
    im.instanceMatrix.needsUpdate = true;
    this.scene.add(im);
    return im;
  }

  // Compose a limb matrix = bodyMatrix · (rotation about a LOCAL pivot point).
  // This is the head's neck-pivot trick generalized to an arbitrary hip/shoulder
  // joint with fore-aft (X) + splay/lean (Z) rotation, so the joint stays put
  // while the limb swings — giving real foot-arc gait instead of a sliding limb.
  // Optional `liftY` raises the whole limb in LOCAL space (scaled by the body
  // matrix) so a swinging foot CLEARS the ground during its swing and plants
  // during stance — the foot-plant realism pass. Writes into `out`; uses only the
  // pre-allocated limb scratch (zero-alloc).
  _limbPivot(out, bodyMat, px, py, pz, rotX, rotZ, liftY) {
    this._eLimb.set(rotX, 0, rotZ, 'XZY');
    this._qLimb.setFromEuler(this._eLimb);
    this._vLimbA.set(px, py, pz);
    this._vLimbB.copy(this._vLimbA).applyQuaternion(this._qLimb);
    this._vLimbA.sub(this._vLimbB);            // translation = pivot − R·pivot
    if (liftY) this._vLimbA.y += liftY;        // swing-phase foot clearance
    this._mLimbPiv.compose(this._vLimbA, this._qLimb, this._one);
    out.multiplyMatrices(bodyMat, this._mLimbPiv);
  }

  // Compose a limb matrix = bodyMatrix · translate(local). Used for the crawler's
  // two alternating leg tripods (a lift + fore/aft shuffle of the whole group).
  // Writes into `out`; zero-alloc.
  _limbShift(out, bodyMat, tx, ty, tz) {
    this._vLimbA.set(tx, ty, tz);
    this._qLimb.identity();
    this._mLimbPiv.compose(this._vLimbA, this._qLimb, this._one);
    out.multiplyMatrices(bodyMat, this._mLimbPiv);
  }

  // ----------------------------------------------------------
  // Grunt geometry — Greys (classic small humanoid)
  // ----------------------------------------------------------
  _buildGreys() {
    const n = this._greyCount;
    if (n <= 0) return;
    const hi = this._detailHi, md = this._detailOn, ult = this._detailUltra;     // HIGH/ULTRA · MEDIUM+ · ULTRA-only detail gates

    const skin = this._mat(0x8b9a99, { metalness: 0.04, roughness: 0.8, envMapIntensity: 0.95, surface: 2, detail: this._detailOn, flash: true, flashColor: { r: 1.3, g: 0.4, b: 0.32 }, rim: { strength: 0.34, r: 0.78, g: 0.92, b: 1.0, power: 2.3 },
      irid: this._detailHi ? { strength: 0.16, bands: 4.5, power: 2.4, r: 0.82, g: 0.95, b: 1.12, near: 60, far: 165 } : null,   // cool clammy chitin sheen
      sss: hi ? 0.15 : undefined, sssColor: { r: 0.80, g: 0.96, b: 1.12 },   // translucent clammy grey flesh at the silhouette (HIGH/ULTRA)
      cavity: hi ? 0.26 : undefined });                                        // deeper pore/skin-fold shadowing (HIGH/ULTRA)
    const eyeMat = this._mat(0x050505, {
      emissive: 0x3a2470, emissiveIntensity: 1.15,  // glossy black almonds with an eerie inner violet
      metalness: 0.5, roughness: 0.14,
    });
    applyEmissivePulse(eyeMat, { speed: 1.6, amp: 0.18, base: 1.0, phase: 0.5 });   // faint living eye-shine flicker
    this._pulseMats.push(eyeMat);

    // ---- Torso (spindly, slightly hunched ribcage) — legs/arms are now their
    //      own instanced meshes so they can articulate, so the body is torso +
    //      neck + pelvis only. Finer ribs/clavicle ride MEDIUM+ / HIGH. ----
    const mkTorso = () => {
      const parts = [];
      const torso = new THREE.CapsuleGeometry(0.17, 0.55, 4, hi ? 8 : 6);
      torso.scale(1.05, 1.0, 0.86);                  // flatter chest
      torso.translate(0, 0.835, 0);
      parts.push(torso);
      const pelvis = new THREE.SphereGeometry(0.18, hi ? 10 : 7, 6);
      pelvis.scale(1.1, 0.8, 0.9); pelvis.translate(0, 0.50, 0);
      parts.push(pelvis);
      const neck = new THREE.CylinderGeometry(0.058, 0.075, 0.24, hi ? 7 : 5);
      neck.translate(0, 1.21, 0);
      parts.push(neck);
      if (md) {                                       // collar + sternum ridge
        const collar = new THREE.TorusGeometry(0.16, 0.022, 4, 10, Math.PI);
        collar.rotateX(Math.PI / 2); collar.rotateZ(Math.PI); collar.translate(0, 1.06, 0.05);
        parts.push(collar);
      }
      if (hi) {                                       // suggested ribs (two faint bands)
        for (const ry of [0.92, 0.76]) {
          const rib = new THREE.TorusGeometry(0.165, 0.014, 3, 10, Math.PI * 1.1);
          rib.rotateX(Math.PI / 2); rib.rotateZ(Math.PI * 1.05); rib.scale(1, 1, 0.86); rib.translate(0, ry, 0.02);
          parts.push(rib);
        }
      }
      return mergeGeoms(parts);
    };

    // ---- Segmented leg: thigh + knee knob + tapered shin + splayed foot, baked
    //      so the HIP joint sits at (sx·0.10, 0.62, 0) for clean pivot swing. ----
    const mkLeg = (sx) => {
      const x = sx * 0.10, parts = [];
      const thigh = new THREE.CylinderGeometry(0.052, 0.044, 0.30, hi ? 6 : 5);
      thigh.translate(x, 0.47, 0); parts.push(thigh);
      const shin = new THREE.CylinderGeometry(0.044, 0.03, 0.32, hi ? 6 : 5);
      shin.translate(x, 0.16, 0.018); parts.push(shin);
      const foot = new THREE.BoxGeometry(0.10, 0.06, 0.24);
      foot.translate(x, 0.035, 0.06); parts.push(foot);
      if (md) {
        const knee = new THREE.SphereGeometry(0.055, 6, 5); knee.translate(x, 0.32, 0.006); parts.push(knee);
        const ankle = new THREE.SphereGeometry(0.042, 5, 4); ankle.translate(x, 0.05, 0.0); parts.push(ankle);
      }
      if (hi) {                                       // splayed three-toe tips (classic grey)
        for (const tx of [-0.03, 0, 0.03]) {
          const toe = new THREE.ConeGeometry(0.018, 0.07, 4); toe.rotateX(Math.PI / 2); toe.translate(x + tx, 0.03, 0.17); parts.push(toe);
        }
      }
      return mergeGeoms(parts);
    };

    // ---- Segmented arm: upper + elbow + forearm + long-fingered hand, baked so
    //      the SHOULDER sits at (sx·0.21, 1.16, 0) for counter-swing pivot. ----
    const mkArm = (sx) => {
      const x = sx * 0.21, parts = [];
      const up = new THREE.CylinderGeometry(0.04, 0.033, 0.34, hi ? 6 : 5);
      up.translate(x, 1.0, 0); parts.push(up);
      const fore = new THREE.CylinderGeometry(0.033, 0.026, 0.32, hi ? 6 : 5);
      fore.translate(x - sx * 0.01, 0.67, 0.02); parts.push(fore);
      const hand = new THREE.BoxGeometry(0.05, 0.11, 0.045);
      hand.translate(x - sx * 0.012, 0.47, 0.03); parts.push(hand);
      if (md) {
        const sh = new THREE.SphereGeometry(0.05, 6, 5); sh.translate(x, 1.16, 0); parts.push(sh);
        const elb = new THREE.SphereGeometry(0.04, 5, 4); elb.translate(x - sx * 0.005, 0.83, 0.005); parts.push(elb);
      }
      if (ult) {   // ULTRA: three long slender grey fingers + opposed thumb
        const hx = x - sx * 0.012;
        for (const fx of [-0.022, 0, 0.022]) { const fng = new THREE.ConeGeometry(0.011, 0.14, 4); fng.rotateX(Math.PI); fng.translate(hx + fx, 0.34, 0.05); parts.push(fng); }
        const thumb = new THREE.ConeGeometry(0.011, 0.10, 4); thumb.rotateX(Math.PI); thumb.rotateZ(sx * 0.6); thumb.translate(hx + sx * 0.03, 0.37, 0.03); parts.push(thumb);
      }
      return mergeGeoms(parts);
    };

    // ---- Elongated tapered cranium + brow + pointed chin (classic grey). ----
    const mkHead = () => {
      const parts = [];
      const cranium = new THREE.SphereGeometry(0.32, hi ? 14 : 10, hi ? 10 : 7);
      cranium.scale(0.9, 1.32, 1.05); cranium.translate(0, 1.36, 0);
      parts.push(cranium);
      const jaw = new THREE.ConeGeometry(0.18, 0.26, hi ? 8 : 6);
      jaw.rotateX(Math.PI); jaw.scale(1.0, 1.0, 0.82); jaw.translate(0, 1.16, 0.04);
      parts.push(jaw);
      if (md) {                                       // brow ridge over the eyes
        const brow = new THREE.TorusGeometry(0.20, 0.026, 4, 12, Math.PI);
        brow.rotateX(Math.PI / 2); brow.scale(1.0, 1.0, 0.6); brow.translate(0, 1.40, 0.12);
        parts.push(brow);
      }
      if (hi) {                                       // temple swellings + tiny mouth slit
        for (const sx of [-1, 1]) { const t = new THREE.SphereGeometry(0.09, 7, 6); t.scale(0.7, 1.1, 0.8); t.translate(sx * 0.24, 1.40, 0.02); parts.push(t); }
        const mouth = new THREE.BoxGeometry(0.10, 0.018, 0.04); mouth.translate(0, 1.15, 0.18); parts.push(mouth);
      }
      return mergeGeoms(parts);
    };

    // ---- Wrap-around glossy almond eyes (emissive). HIGH adds a faint inner pupil bead. ----
    const mkEyes = () => {
      const parts = [];
      const eyeBase = () => { const e = new THREE.SphereGeometry(0.145, hi ? 10 : 8, hi ? 7 : 6); e.scale(1.05, 0.6, 0.62); return e; };
      const eL = eyeBase(); eL.rotateY(0.35); eL.translate(-0.145, 1.36, 0.205); parts.push(eL);
      const eR = eyeBase(); eR.rotateY(-0.35); eR.translate( 0.145, 1.36, 0.205); parts.push(eR);
      return mergeGeoms(parts);
    };

    this._greyBody = this._instanced(mkTorso(), skin, n);
    this._greyHead = this._instanced(mkHead(),  skin, n);
    this._greyEyes = this._instanced(mkEyes(),  eyeMat, n);
    this._greyLegL = this._instanced(mkLeg(-1), skin, n);
    this._greyLegR = this._instanced(mkLeg( 1), skin, n);
    this._greyArmL = this._instanced(mkArm(-1), skin, n);
    this._greyArmR = this._instanced(mkArm( 1), skin, n);
    this._greyFlash = this._addFlash(this._greyBody);
    this._addColor(this._greyBody); this._addColor(this._greyHead);
    this._addColor(this._greyLegL); this._addColor(this._greyLegR);
    this._addColor(this._greyArmL); this._addColor(this._greyArmR);
    // Full-silhouette corpse geometry (keeps legs/arms after the live body split).
    this._greyCorpseGeom = mergeGeoms([mkTorso(), mkHead(), mkLeg(-1), mkLeg(1), mkArm(-1), mkArm(1)]);
  }

  // ----------------------------------------------------------
  // Grunt geometry — Warlords (tall purple armored brute)
  // ----------------------------------------------------------
  _buildWarlords() {
    const n = this._warlordCount;
    if (n <= 0) return;
    const hi = this._detailHi, md = this._detailOn, ult = this._detailUltra;

    const skin  = this._mat(0x5b2a78, { metalness: 0.06, roughness: 0.78, surface: 2, detail: this._detailOn, flash: true, flashColor: { r: 1.3, g: 0.4, b: 0.32 }, rim: { strength: 0.3, r: 1.0, g: 0.5, b: 0.7, power: 2.3 },
      irid: this._detailHi ? { strength: 0.2, bands: 5.0, power: 2.1, r: 1.1, g: 0.7, b: 1.2, near: 60, far: 165 } : null,   // royal violet-magenta carapace shimmer
      sss: hi ? 0.12 : undefined, sssColor: { r: 0.95, g: 0.55, b: 1.08 },   // waxy violet flesh glow at grazing angles (HIGH/ULTRA)
      cavity: hi ? 0.3 : undefined });                                        // deeper carapace-groove shadowing (HIGH/ULTRA)
    const armor = this._mat(0x351848, { metalness: 0.74, roughness: 0.32, envMapIntensity: 1.3, surface: 2, detail: this._detailOn,
      irid: this._detailHi ? { strength: 0.14, bands: 4.0, power: 2.6, r: 0.9, g: 0.6, b: 1.15, near: 55, far: 150 } : null });
    const coreMat = this._mat(0xff2a18, {
      emissive: 0xff3622, emissiveIntensity: 1.95,  // hotter reactor glow
      metalness: 0.55, roughness: 0.2,
    });
    applyEmissivePulse(coreMat, { speed: 4.0, amp: 0.3 });    // reactor throb (in-shader, time-based)
    this._pulseMats.push(coreMat);
    const eyeMat = this._mat(0xff1a0a, {
      emissive: 0xff2a10, emissiveIntensity: 2.0,   // burning predator eyes
      metalness: 0.4, roughness: 0.18,
    });
    applyEmissivePulse(eyeMat, { speed: 5.0, amp: 0.25, phase: 0.7 });
    this._pulseMats.push(eyeMat);

    // ---- Hulking armored torso + abdomen + waist (legs/arms split out). ----
    const mkTorso = () => {
      const parts = [];
      const torso = new THREE.CapsuleGeometry(0.55, 0.92, 4, hi ? 12 : 8);
      torso.scale(1.08, 1.0, 0.9); torso.translate(0, 1.34, 0); parts.push(torso);
      const abd = new THREE.SphereGeometry(0.5, hi ? 12 : 8, 7); abd.scale(1.05, 0.78, 0.92); abd.translate(0, 1.0, 0); parts.push(abd);
      const waist = new THREE.CylinderGeometry(0.42, 0.5, 0.3, hi ? 10 : 7); waist.translate(0, 0.86, 0); parts.push(waist);
      if (hi) {                                       // dorsal spine knobs
        for (const sy of [1.5, 1.75, 2.0]) { const v = new THREE.ConeGeometry(0.08, 0.18, 5); v.translate(0, sy, -0.42); parts.push(v); }
      }
      return mergeGeoms(parts);
    };

    // ---- Massive armored leg: thigh + knee guard + greave/boot + foot. Hip at
    //      (sx·0.28, 0.95, 0). ----
    const mkLeg = (sx) => {
      const x = sx * 0.28, parts = [];
      const thigh = new THREE.CylinderGeometry(0.21, 0.17, 0.46, hi ? 8 : 6); thigh.translate(x, 0.72, 0); parts.push(thigh);
      const shin = new THREE.CylinderGeometry(0.17, 0.2, 0.42, hi ? 8 : 6); shin.translate(x, 0.26, 0.02); parts.push(shin);
      const foot = new THREE.BoxGeometry(0.3, 0.14, 0.5); foot.translate(x, 0.07, 0.12); parts.push(foot);
      if (md) { const knee = new THREE.SphereGeometry(0.2, 7, 6); knee.scale(1, 0.9, 1.1); knee.translate(x, 0.49, 0.04); parts.push(knee); }
      if (hi) { const shard = new THREE.ConeGeometry(0.08, 0.26, 5); shard.rotateX(-0.5); shard.translate(x, 0.5, -0.16); parts.push(shard); }   // knee shard
      return mergeGeoms(parts);
    };

    // ---- Heavy arm: upper + elbow + forearm gauntlet + clenched fist. Shoulder
    //      at (sx·0.6, 1.52, 0). ----
    const mkArm = (sx) => {
      const x = sx * 0.6, parts = [];
      const up = new THREE.CylinderGeometry(0.15, 0.12, 0.44, hi ? 7 : 6); up.translate(x, 1.3, 0); parts.push(up);
      const fore = new THREE.CylinderGeometry(0.13, 0.11, 0.42, hi ? 7 : 6); fore.translate(x + sx * 0.02, 0.86, 0.03); parts.push(fore);
      const fist = new THREE.BoxGeometry(0.2, 0.2, 0.24); fist.translate(x + sx * 0.03, 0.6, 0.06); parts.push(fist);
      if (md) { const elb = new THREE.SphereGeometry(0.14, 6, 5); elb.translate(x + sx * 0.01, 1.07, 0.01); parts.push(elb); }
      if (hi) { const spike = new THREE.ConeGeometry(0.07, 0.22, 5); spike.rotateZ(sx * -Math.PI / 2); spike.translate(x + sx * 0.18, 1.07, 0); parts.push(spike); }   // elbow spike
      if (ult) {   // ULTRA: brutal knuckle spikes jutting forward off the fist
        for (const kx of [-0.06, 0, 0.06]) { const kn = new THREE.ConeGeometry(0.03, 0.13, 4); kn.rotateX(Math.PI / 2); kn.translate(x + sx * 0.03 + kx, 0.63, 0.2); parts.push(kn); }
      }
      return mergeGeoms(parts);
    };

    // ---- Skull-helm head: cranium + brow + jaw + tusks + (HIGH) horns/crest. ----
    const mkHead = () => {
      const parts = [];
      const skull = new THREE.SphereGeometry(0.4, hi ? 14 : 10, hi ? 10 : 7); skull.scale(1.0, 1.05, 0.95); skull.translate(0, 2.35, 0); parts.push(skull);
      const jaw = new THREE.BoxGeometry(0.42, 0.22, 0.38); jaw.translate(0, 2.12, 0.08); parts.push(jaw);
      const brow = new THREE.BoxGeometry(0.5, 0.1, 0.16); brow.translate(0, 2.42, 0.28); parts.push(brow);
      for (const sx of [-1, 1]) {                     // forward tusks
        const tusk = new THREE.ConeGeometry(0.05, 0.26, 5); tusk.rotateX(2.2); tusk.translate(sx * 0.14, 2.06, 0.22); parts.push(tusk);
      }
      if (hi) {
        for (const sx of [-1, 1]) { const horn = new THREE.ConeGeometry(0.09, 0.46, 6); horn.rotateZ(sx * -0.5); horn.translate(sx * 0.3, 2.62, -0.05); parts.push(horn); }
        const crest = new THREE.ConeGeometry(0.07, 0.3, 5); crest.translate(0, 2.7, 0); parts.push(crest);
      }
      return mergeGeoms(parts);
    };

    const mkEyes = () => {
      const parts = [];
      for (const sx of [-1, 1]) { const e = new THREE.SphereGeometry(0.07, 7, 6); e.scale(1.3, 0.7, 0.7); e.translate(sx * 0.16, 2.36, 0.32); parts.push(e); }
      return mergeGeoms(parts);
    };

    // Spiked pauldrons + layered chest plate + waist band (heavy armor).
    const mkPauldrons = () => {
      const armorParts = [];
      for (const sx of [-1, 1]) {
        const shoulder = new THREE.ConeGeometry(0.45, 0.8, hi ? 8 : 7); shoulder.rotateZ(sx * Math.PI / 2); shoulder.translate(sx * 0.78, 1.9, 0); armorParts.push(shoulder);
        const cap = new THREE.ConeGeometry(0.3, 0.5, hi ? 8 : 7); cap.rotateZ(sx * Math.PI / 2); cap.translate(sx * 0.6, 1.96, 0); armorParts.push(cap);
        const spike = new THREE.ConeGeometry(0.1, 0.42, 5); spike.translate(sx * 0.78, 2.34, 0); armorParts.push(spike);
        if (hi) { const spk2 = new THREE.ConeGeometry(0.07, 0.3, 5); spk2.rotateZ(sx * 0.4); spk2.translate(sx * 0.95, 2.16, 0); armorParts.push(spk2); }
      }
      const chest = new THREE.BoxGeometry(0.72, 0.52, 0.45); chest.translate(0, 1.64, 0.2); armorParts.push(chest);
      if (md) { const gorget = new THREE.BoxGeometry(0.5, 0.16, 0.4); gorget.translate(0, 1.92, 0.16); armorParts.push(gorget); }
      const band = new THREE.BoxGeometry(0.92, 0.18, 0.64); band.translate(0, 1.18, 0); armorParts.push(band);
      if (hi) { for (const sx of [-1, 1]) { const stud = new THREE.SphereGeometry(0.06, 5, 4); stud.translate(sx * 0.34, 1.18, 0.32); armorParts.push(stud); } }
      return mergeGeoms(armorParts);
    };

    const coreGeom = new THREE.BoxGeometry(0.32, 0.34, 0.2);
    coreGeom.translate(0, 1.6, 0.46);

    this._warlordBody      = this._instanced(mkTorso(),     skin,    n);
    this._warlordHead      = this._instanced(mkHead(),      skin,    n);
    this._warlordEyes      = this._instanced(mkEyes(),      eyeMat,  n);
    this._warlordPauldrons = this._instanced(mkPauldrons(), armor,   n);
    this._warlordCore      = this._instanced(coreGeom,      coreMat, n);
    this._warlordLegL      = this._instanced(mkLeg(-1),     skin,    n);
    this._warlordLegR      = this._instanced(mkLeg( 1),     skin,    n);
    this._warlordArmL      = this._instanced(mkArm(-1),     skin,    n);
    this._warlordArmR      = this._instanced(mkArm( 1),     skin,    n);
    this._warlordFlash = this._addFlash(this._warlordBody);
    this._addColor(this._warlordBody); this._addColor(this._warlordHead); this._addColor(this._warlordPauldrons);
    this._addColor(this._warlordLegL); this._addColor(this._warlordLegR);
    this._addColor(this._warlordArmL); this._addColor(this._warlordArmR);
    this._warlordCorpseGeom = mergeGeoms([mkTorso(), mkHead(), mkPauldrons(), mkLeg(-1), mkLeg(1), mkArm(-1), mkArm(1)]);
  }

  // ----------------------------------------------------------
  // Grunt geometry — Crawlers (four-legged insectoid scuttler)
  // ----------------------------------------------------------
  _buildCrawlers() {
    const n = this._crawlerCount;
    if (n <= 0) return;
    const hi = this._detailHi, md = this._detailOn, ult = this._detailUltra;

    const skin = this._mat(0x6ba35a, { metalness: 0.04, roughness: 0.82, surface: 2, detail: this._detailOn, flash: true, flashColor: { r: 1.3, g: 0.4, b: 0.32 }, rim: { strength: 0.3, r: 0.7, g: 1.0, b: 0.62, power: 2.3 },
      irid: this._detailHi ? { strength: 0.2, bands: 5.5, power: 2.2, r: 0.7, g: 1.12, b: 0.95, near: 60, far: 165 } : null,   // emerald beetle-shell oil sheen
      sss: hi ? 0.13 : undefined, sssColor: { r: 0.58, g: 1.08, b: 0.70 },   // moist green inner-shell translucency (HIGH/ULTRA)
      cavity: hi ? 0.3 : undefined });                                        // deeper segmented-plate shadowing (HIGH/ULTRA)
    const dark = this._mat(0x36572b, { metalness: 0.08, roughness: 0.6, envMapIntensity: 1.1, surface: 2, detail: this._detailOn });
    const glow = this._mat(0x00ffff, {
      emissive: 0x33ffff, emissiveIntensity: 1.8,   // brighter bioluminescent stripes/organs/eyes
      metalness: 0.3, roughness: 0.28,
    });
    applyEmissivePulse(glow, { speed: 2.6, amp: 0.38, phase: 1.0 });   // slow bioluminescent breathing
    this._pulseMats.push(glow);

    // Tapered cylinder between two points (build-time only → temp alloc is fine).
    const seg = (ax, ay, az, bx, by, bz, r0, r1, rad) => {
      const dx = bx - ax, dy = by - ay, dz = bz - az; const len = Math.hypot(dx, dy, dz) || 1e-3;
      const g = new THREE.CylinderGeometry(r1, r0, len, rad);
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx / len, dy / len, dz / len));
      g.applyQuaternion(q); g.translate((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
      return g;
    };

    // ---- Segmented body: 3-part abdomen taper + thorax + chitin head with
    //      mandibles + antennae. ----
    const mkBody = () => {
      const parts = [];
      const abdomen = new THREE.CapsuleGeometry(0.34, 0.7, 4, hi ? 10 : 7); abdomen.rotateX(Math.PI / 2); abdomen.scale(1.0, 0.92, 1.0); abdomen.translate(0, 0.55, -0.32); parts.push(abdomen);
      const seg2 = new THREE.SphereGeometry(0.3, hi ? 11 : 8, 7); seg2.scale(1.05, 0.9, 1.0); seg2.translate(0, 0.56, 0.18); parts.push(seg2);
      const thorax = new THREE.SphereGeometry(0.28, hi ? 10 : 8, 7); thorax.scale(1.05, 0.88, 1.1); thorax.translate(0, 0.6, 0.56); parts.push(thorax);
      const head = new THREE.SphereGeometry(0.26, hi ? 11 : 8, 7); head.scale(1.05, 0.85, 1.05); head.translate(0, 0.62, 0.98); parts.push(head);
      for (const sx of [-1, 1]) {                     // mandibles (forward pincers)
        const m = seg(sx * 0.1, 0.58, 1.16, sx * 0.22, 0.55, 1.34, 0.045, 0.012, 5); parts.push(m);
        if (hi) { const inner = seg(sx * 0.08, 0.56, 1.18, sx * 0.04, 0.55, 1.36, 0.03, 0.01, 4); parts.push(inner); }
      }
      if (md) {                                       // antennae (curved, forward/up)
        for (const sx of [-1, 1]) {
          parts.push(seg(sx * 0.1, 0.72, 1.04, sx * 0.18, 0.92, 1.22, 0.022, 0.016, 4));
          parts.push(seg(sx * 0.18, 0.92, 1.22, sx * 0.2, 1.06, 1.5, 0.016, 0.008, 4));
        }
      }
      if (hi) { const rost = new THREE.ConeGeometry(0.06, 0.16, 6); rost.rotateX(Math.PI / 2); rost.translate(0, 0.58, 1.18); parts.push(rost); }   // rostrum
      return mergeGeoms(parts);
    };

    // ---- Segmented carapace plates over the back (dark chitin). ----
    const mkArch = () => {
      const parts = [];
      const arch = new THREE.TorusGeometry(0.55, 0.1, hi ? 8 : 6, hi ? 18 : 14, Math.PI); arch.rotateY(Math.PI / 2); arch.translate(0, 0.8, 0); parts.push(arch);
      if (md) {                                       // overlapping shell plates
        for (const z of [-0.55, -0.2, 0.15, 0.5]) { const p = new THREE.SphereGeometry(0.34, hi ? 10 : 7, 5, 0, Math.PI * 2, 0, Math.PI * 0.5); p.scale(1.0, 0.5, 0.7); p.translate(0, 0.82, z); parts.push(p); }
      }
      if (hi) { for (const sx of [-1, 1]) { const sp = new THREE.ConeGeometry(0.05, 0.2, 5); sp.rotateZ(sx * 0.4); sp.translate(sx * 0.3, 1.0, -0.3); parts.push(sp); } }   // back spines
      if (ult) { for (const z of [-0.35, -0.05, 0.25, 0.5]) { const r = new THREE.ConeGeometry(0.04, 0.16, 4); r.rotateX(-0.3); r.translate(0, 1.04, z); parts.push(r); } }   // ULTRA: serrated dorsal ridge
      return mergeGeoms(parts);
    };

    // ---- Bioluminescent glow: back stripes + joint organs + compound eyes. ----
    const mkGlow = () => {
      const parts = [];
      for (const z of [-0.45, 0.0, 0.45]) { const g = new THREE.BoxGeometry(0.5, 0.05, 0.1); g.translate(0, 1.08, z); parts.push(g); }
      for (const sx of [-1, 1]) { const eye = new THREE.SphereGeometry(0.06, 7, 6); eye.translate(sx * 0.16, 0.66, 1.1); parts.push(eye); }   // compound eyes
      if (md) { for (const z of [-0.5, -0.1, 0.3]) for (const sx of [-1, 1]) { const o = new THREE.SphereGeometry(0.035, 5, 4); o.translate(sx * 0.34, 0.62, z); parts.push(o); } }   // flank organs
      if (hi) { for (const sx of [-1, 1]) { const v = new THREE.SphereGeometry(0.028, 5, 4); v.translate(sx * 0.06, 0.66, 1.18); parts.push(v); } }   // ocelli
      return mergeGeoms(parts);
    };

    // ---- Insectoid bent leg (femur + knee + tibia + foot tip) between joints. ----
    const mkLeg = (sx, z) => {
      const parts = [];
      const hipX = sx * 0.32, kneeX = sx * 0.74, footX = sx * 0.6;
      parts.push(seg(hipX, 0.62, z, kneeX, 0.7, z + sx * 0.02, 0.058, 0.04, hi ? 6 : 5));   // femur (out + up)
      parts.push(seg(kneeX, 0.7, z + sx * 0.02, footX, 0.02, z + 0.05, 0.04, 0.022, hi ? 6 : 5)); // tibia (down to foot)
      if (md) { const knee = new THREE.SphereGeometry(0.055, 6, 5); knee.translate(kneeX, 0.7, z + sx * 0.02); parts.push(knee); }
      if (hi) { const foot = new THREE.ConeGeometry(0.03, 0.08, 4); foot.rotateX(-Math.PI / 2); foot.translate(footX, 0.015, z + 0.09); parts.push(foot); }
      return mergeGeoms(parts);
    };
    // Alternating tripod split: A = {front-L, mid-R, rear-L}, B = {front-R, mid-L, rear-R}.
    const tripodA = mergeGeoms([mkLeg(-1, 0.55), mkLeg(1, 0.0), mkLeg(-1, -0.55)]);
    const tripodB = mergeGeoms([mkLeg(1, 0.55), mkLeg(-1, 0.0), mkLeg(1, -0.55)]);

    this._crawlerBody    = this._instanced(mkBody(),  skin, n);
    this._crawlerArch    = this._instanced(mkArch(),  dark, n);
    this._crawlerStripes = this._instanced(mkGlow(),  glow, n);
    this._crawlerLegsA   = this._instanced(tripodA,   skin, n);
    this._crawlerLegsB   = this._instanced(tripodB,   skin, n);
    this._crawlerFlash = this._addFlash(this._crawlerBody);
    this._addColor(this._crawlerBody); this._addColor(this._crawlerArch);
    this._addColor(this._crawlerLegsA); this._addColor(this._crawlerLegsB);
    this._crawlerCorpseGeom = mergeGeoms([mkBody(), mkArch(), mkLeg(-1, 0.55), mkLeg(1, 0.55), mkLeg(-1, 0.0), mkLeg(1, 0.0), mkLeg(-1, -0.55), mkLeg(1, -0.55)]);
  }

  // ----------------------------------------------------------
  // Ship geometry — Scout UFO (flying saucer)
  // ----------------------------------------------------------
  _buildScouts() {
    const n = this._scoutCount;
    if (n <= 0) return;
    const hi = this._detailHi, md = this._detailOn, ult = this._detailUltra;

    const hull = this._mat(0xa6acba, { metalness: 0.94, roughness: 0.2, envMapIntensity: 1.6, surface: 3, detail: this._detailOn, flash: true, flashColor: { r: 1.1, g: 0.85, b: 0.7 }, rim: { strength: 0.22, r: 0.66, g: 0.82, b: 1.0, power: 3.2 },
      irid: this._detailHi ? { strength: 0.26, bands: 6.0, power: 3.0, r: 1.0, g: 1.0, b: 1.0, near: 65, far: 185 } : null,   // chrome saucer oil-slick
      cavity: hi ? 0.26 : undefined });   // crisper hull panel seams (HIGH/ULTRA)
    const dome = this._mat(0x1a2f55, {
      metalness: 0.3, roughness: 0.06,
      emissive: 0x1f4a82, emissiveIntensity: 0.6, envMapIntensity: 1.45,
    });
    const ringMat = this._mat(0x33ddff, {
      emissive: 0x55eeff, emissiveIntensity: 2.0,
      metalness: 0.4, roughness: 0.26,
    });
    applyEmissivePulse(ringMat, { speed: 6.0, amp: 0.22 });   // underside thruster pulse (in-shader)
    this._pulseMats.push(ringMat);
    const engMat = this._mat(0x66f0ff, {
      emissive: 0x66f0ff, emissiveIntensity: 2.2,   // underside drive pods
      metalness: 0.4, roughness: 0.3,
    });
    applyEmissivePulse(engMat, { speed: 8.0, amp: 0.35, phase: 1.7 });   // faster engine flicker
    this._pulseMats.push(engMat);

    // Flat saucer body: rim panel greebles + (MEDIUM+) underbelly cone + (HIGH)
    // intake vents and a sensor blister ring.
    const mkDisc = () => {
      const disc = new THREE.CylinderGeometry(3.0, 2.4, 0.45, hi ? 26 : 22, 1); disc.scale(1, 0.85, 1);
      const parts = [disc];
      const np = hi ? 12 : 8;
      for (let i = 0; i < np; i++) {
        const a = (i / np) * Math.PI * 2;
        const panel = new THREE.BoxGeometry(0.55, 0.12, 0.32); panel.rotateY(-a); panel.translate(Math.cos(a) * 2.55, 0.06, Math.sin(a) * 2.55); parts.push(panel);
        if (hi) { const vent = new THREE.BoxGeometry(0.22, 0.05, 0.5); vent.rotateY(-a); vent.translate(Math.cos(a) * 1.7, 0.2, Math.sin(a) * 1.7); parts.push(vent); }
      }
      if (md) { const belly = new THREE.ConeGeometry(2.0, 0.7, hi ? 20 : 14); belly.rotateX(Math.PI); belly.translate(0, -0.35, 0); parts.push(belly); }
      if (hi) { const lip = new THREE.TorusGeometry(2.95, 0.07, 6, 26); lip.rotateX(Math.PI / 2); lip.translate(0, 0.02, 0); parts.push(lip); }   // rim lip
      return mergeGeoms(parts);
    };

    // Cockpit dome + (MEDIUM+) collar ring + (HIGH) antenna mast.
    const mkDome = () => {
      const parts = [];
      const d = new THREE.SphereGeometry(1.45, hi ? 18 : 14, hi ? 10 : 8, 0, Math.PI * 2, 0, Math.PI / 2); d.translate(0, 0.2, 0); parts.push(d);
      if (md) { const collar = new THREE.CylinderGeometry(1.5, 1.6, 0.18, hi ? 20 : 14); collar.translate(0, 0.16, 0); parts.push(collar); }
      if (hi) { const mast = new THREE.CylinderGeometry(0.03, 0.05, 0.8, 5); mast.translate(0, 1.7, 0); parts.push(mast); }
      if (ult) {   // ULTRA: mast sensor bead + ring of dome instrument studs
        const bead = new THREE.SphereGeometry(0.08, 7, 6); bead.translate(0, 2.12, 0); parts.push(bead);
        for (let i = 0; i < 4; i++) { const a = (i / 4) * Math.PI * 2; const stud = new THREE.SphereGeometry(0.05, 6, 5); stud.translate(Math.cos(a) * 0.7, 0.95, Math.sin(a) * 0.7); parts.push(stud); }
      }
      return mergeGeoms(parts);
    };

    const mkRing = () => {
      const parts = [];
      const ring = new THREE.TorusGeometry(2.3, 0.1, 6, hi ? 26 : 22); ring.rotateX(Math.PI / 2); ring.translate(0, -0.22, 0); parts.push(ring);
      if (hi) { const inner = new THREE.TorusGeometry(1.5, 0.06, 6, 22); inner.rotateX(Math.PI / 2); inner.translate(0, -0.28, 0); parts.push(inner); }
      return mergeGeoms(parts);
    };

    // Underside drive pods (emissive beads around the belly) — detail-LOD accent.
    const mkEngine = () => {
      const parts = [];
      const np = hi ? 8 : 6;
      for (let i = 0; i < np; i++) { const a = (i / np) * Math.PI * 2; const pod = new THREE.SphereGeometry(0.16, 7, 6); pod.scale(1, 0.7, 1); pod.translate(Math.cos(a) * 1.95, -0.3, Math.sin(a) * 1.95); parts.push(pod); }
      const core = new THREE.SphereGeometry(0.4, 9, 7); core.scale(1, 0.6, 1); core.translate(0, -0.42, 0); parts.push(core);
      return mergeGeoms(parts);
    };

    this._scoutDisc = this._instanced(mkDisc(),   hull,    n);
    this._scoutDome = this._instanced(mkDome(),   dome,    n);
    this._scoutRing = this._instanced(mkRing(),   ringMat, n);
    this._scoutEngine = this._instanced(mkEngine(), engMat, n);
    this._scoutFlash = this._addFlash(this._scoutDisc);
    this._addColor(this._scoutDisc); this._addColor(this._scoutDome);
    this._scoutCorpseGeom = mergeGeoms([mkDisc(), mkDome(), mkRing()]);
  }

  // ----------------------------------------------------------
  // Ship geometry — Dreadnought (crescent gunship)
  // ----------------------------------------------------------
  _buildDreadnoughts() {
    const n = this._dreadCount;
    if (n <= 0) return;
    const hi = this._detailHi, md = this._detailOn, ult = this._detailUltra;

    const hull = this._mat(0x444a55, { metalness: 0.86, roughness: 0.34, envMapIntensity: 1.55, surface: 3, detail: this._detailOn, flash: true, flashColor: { r: 1.1, g: 0.8, b: 0.65 }, rim: { strength: 0.22, r: 0.66, g: 0.82, b: 1.0, power: 3.2 },
      irid: this._detailHi ? { strength: 0.22, bands: 5.0, power: 3.0, r: 1.0, g: 0.96, b: 1.05, near: 65, far: 190 } : null,   // gunship hull heat-tint sheen
      cavity: hi ? 0.28 : undefined });   // crisper armored hull panel seams (HIGH/ULTRA)
    const coreMat = this._mat(0xff3322, {
      emissive: 0xff6644, emissiveIntensity: 2.15,
      metalness: 0.55, roughness: 0.2,
    });
    applyEmissivePulse(coreMat, { speed: 5.0, amp: 0.24 });   // forward plasma core pulse (in-shader)
    this._pulseMats.push(coreMat);
    const engMat = this._mat(0xff5522, {
      emissive: 0xff6a33, emissiveIntensity: 2.3,   // rear drive nacelles
      metalness: 0.5, roughness: 0.28,
    });
    applyEmissivePulse(engMat, { speed: 9.0, amp: 0.4, phase: 2.1 });   // hot thruster throb
    this._pulseMats.push(engMat);

    // Tilted central fuselage + dorsal ridges + side vents + (HIGH) gun barrels,
    // sensor pods, hull plating.
    const mkBody = () => {
      const body = new THREE.BoxGeometry(3.0, 1.3, 5.0); body.rotateX(-0.07);
      const parts = [body];
      for (let i = -1; i <= 1; i++) { const ridge = new THREE.BoxGeometry(0.4, 0.22, 1.1); ridge.translate(0, 0.72, i * 1.45); parts.push(ridge); }
      for (const sx of [-1, 1]) { const vent = new THREE.BoxGeometry(0.28, 0.55, 1.7); vent.translate(sx * 1.5, -0.05, 0.6); parts.push(vent); }
      const prow = new THREE.ConeGeometry(0.7, 1.6, hi ? 10 : 6); prow.rotateX(-Math.PI / 2); prow.scale(1.4, 0.7, 1); prow.translate(0, 0.0, -3.0); parts.push(prow);   // armored prow
      if (md) { const spine = new THREE.BoxGeometry(0.5, 0.4, 3.2); spine.translate(0, 0.78, -0.2); parts.push(spine); const tail = new THREE.BoxGeometry(1.4, 0.6, 1.0); tail.translate(0, 0.3, 2.6); parts.push(tail); }
      if (hi) {
        for (const sx of [-1, 1]) { const barrel = new THREE.CylinderGeometry(0.1, 0.12, 2.2, 6); barrel.rotateX(Math.PI / 2); barrel.translate(sx * 0.7, -0.4, -1.6); parts.push(barrel); }   // chin guns
        for (const sx of [-1, 1]) { const pod = new THREE.SphereGeometry(0.3, 8, 6); pod.scale(1, 0.7, 1.4); pod.translate(sx * 1.2, 0.5, -0.8); parts.push(pod); }   // sensor pods
        for (let i = -1; i <= 1; i++) { const plate = new THREE.BoxGeometry(2.6, 0.08, 0.7); plate.translate(0, 0.68, i * 1.1 + 0.3); parts.push(plate); }   // hull plating seams
      }
      if (ult) {   // ULTRA: command mast + sensor dish + antenna whiskers + dorsal greeble cluster
        const mast = new THREE.CylinderGeometry(0.05, 0.08, 1.0, 6); mast.translate(0, 1.25, -0.4); parts.push(mast);
        const dish = new THREE.SphereGeometry(0.16, 8, 6, 0, Math.PI * 2, 0, Math.PI / 2); dish.translate(0, 1.72, -0.4); parts.push(dish);
        for (const sx of [-1, 1]) { const ant = new THREE.CylinderGeometry(0.015, 0.025, 0.6, 4); ant.rotateZ(sx * 0.4); ant.translate(sx * 0.3, 1.1, 0.6); parts.push(ant); }
        for (let i = -1; i <= 1; i++) { const box = new THREE.BoxGeometry(0.28, 0.16, 0.3); box.translate(i * 0.5, 0.78, -1.4); parts.push(box); }
      }
      return mergeGeoms(parts);
    };

    // Two angled triangular wings (raw 2-tri geo) + (HIGH) wingtip drop-pods.
    const mkWings = () => {
      const w = 6.5;
      const wingVerts = new Float32Array([
        0.0, 0.05, -0.5, -w, -0.35, 1.9, -w * 0.3, 0.2, -2.3,
        0.0, 0.05, -0.5, w * 0.3, 0.2, -2.3, w, -0.35, 1.9,
      ]);
      const wingGeom = new THREE.BufferGeometry();
      wingGeom.setAttribute('position', new THREE.BufferAttribute(wingVerts, 3));
      wingGeom.computeVertexNormals();
      if (!hi) return wingGeom;
      const parts = [wingGeom];
      for (const sx of [-1, 1]) { const tip = new THREE.CylinderGeometry(0.12, 0.18, 1.6, 6); tip.rotateX(Math.PI / 2); tip.translate(sx * w * 0.92, -0.3, 1.4); parts.push(tip); }   // wingtip pods
      return mergeGeoms(parts);
    };

    const coreGeom = new THREE.BoxGeometry(0.85, 0.55, 0.4); coreGeom.translate(0, 0.1, -2.7);

    // Rear drive nacelles (emissive) — detail-LOD accent.
    const mkEngines = () => {
      const parts = [];
      for (const sx of [-1, 1]) {
        const cone = new THREE.ConeGeometry(0.34, 0.7, hi ? 10 : 7); cone.rotateX(-Math.PI / 2); cone.translate(sx * 0.9, 0.0, 2.7); parts.push(cone);
        if (hi) { const ring = new THREE.TorusGeometry(0.32, 0.06, 5, 10); ring.translate(sx * 0.9, 0.0, 2.5); parts.push(ring); }
      }
      const mid = new THREE.ConeGeometry(0.26, 0.5, hi ? 9 : 6); mid.rotateX(-Math.PI / 2); mid.translate(0, 0.25, 2.8); parts.push(mid);
      return mergeGeoms(parts);
    };

    this._dreadBody  = this._instanced(mkBody(),    hull,    n);
    this._dreadWings = this._instanced(mkWings(),   hull,    n);
    this._dreadCore  = this._instanced(coreGeom,    coreMat, n);
    this._dreadEngines = this._instanced(mkEngines(), engMat, n);
    this._dreadFlash = this._addFlash(this._dreadBody);
    this._addColor(this._dreadBody); this._addColor(this._dreadWings);
    this._dreadCorpseGeom = mergeGeoms([mkBody(), mkWings()]);
  }

  // ----------------------------------------------------------
  // Spawning
  // ----------------------------------------------------------
  _spawnGrunts() {
    let gi = 0, wi = 0, ci = 0;
    for (let i = 0; i < this._greyCount; i++)    this._actors.push(this._makeGrunt(SP_GREY,    gi++));
    for (let i = 0; i < this._warlordCount; i++) this._actors.push(this._makeGrunt(SP_WARLORD, wi++));
    for (let i = 0; i < this._crawlerCount; i++) this._actors.push(this._makeGrunt(SP_CRAWLER, ci++));
    this._aliveGrunts = this._actors.length;
  }

  _makeGrunt(species, instanceIndex) {
    const sp = this._randomGruntSpawn();
    const data = SPECIES[species];
    const elite = (species === SP_WARLORD && instanceIndex < ELITE_WARLORD_COUNT);
    const role = this._assignRole(species, instanceIndex, elite);
    // Per-instance proportions (stocky↔lanky) so the swarm doesn't look cloned.
    const propH = 0.9 + this._rng() * 0.22;
    let propW = 1.0 - (propH - 1.0) * 0.55 + (this._rng() - 0.5) * 0.08;
    if (propW < 0.86) propW = 0.86; else if (propW > 1.12) propW = 1.12;
    return {
      _isShip: false,
      species,
      instanceIndex,
      elite,
      eliteDmgMul: elite ? ELITE_WARLORD_DMG_MUL : 1,
      position: new THREE.Vector3(sp.x, this.terrainSampler(sp.x, sp.z), sp.z),
      velocity: new THREE.Vector3(),
      yaw: this._rng() * Math.PI * 2,
      hp: data.hp * (elite ? ELITE_WARLORD_HP_MUL : 1),
      state: 'wander',
      phase: this._rng() * Math.PI * 2,
      attackCooldown: 0,
      wanderTimer: this._rng() * 2,
      dyingTimer: 0,
      fxTimer: this._rng() * 0.1,
      swayPhase: this._rng() * Math.PI * 2,
      flashTimer: 0, flashMag: 1, flinch: 0, flinchX: 0, flinchZ: 0,
      headYaw: 0, headPitch: 0,
      scanTimer: this._rng() * 3, scanYaw: 0, scanPitch: 0,   // idle "look around" saccades (greys/warlords)
      gsp: 0, lean: 0, _yawPrev: 0,         // ground speed + smoothed bank-into-turn for gait/lean
      sizeVar: elite ? (ELITE_WARLORD_SCALE + this._rng() * 0.2) : (0.85 + this._rng() * 0.3),
      propW, propH,                         // per-instance body proportions
      _eliteSlot: -1,                       // pooled elite-aura marker slot (or -1)
      attackTimer: 0,                       // lunge window
      _acc: 0, _frozen: false,              // far-LOD throttle state
      // --- combat-depth role state (see _assignRole / _roleBehavior) ---
      role,                                 // ROLE_* (ranged / summon / heal / bomb / burrow)
      abilityCd: this._rng() * 2,           // shared cooldown: fire / summon / heal / dive
      windup: 0,                            // >0 while telegraphing a special before it fires
      armed: 0,                             // kamikaze arming ramp (0..1)
      _burrowed: false, burrowT: 0,         // burrow/teleport reposition state
      _shieldT: 0,                          // brief support shield (halves incoming dmg)
      // --- mini-boss (Hive Tyrant) multi-phase state ---
      miniBoss: false,
      mbPhase: 0, mbState: 0, mbTimer: 0, mbKind: 0, mbShots: 0, mbVolleyCd: 0,
    };
  }

  // Carve a special role out of the EXISTING population by instance index, so the
  // headcount (and main.js) is untouched — the same trick the elite champions use.
  _assignRole(species, idx, elite) {
    if (elite) return ROLE_NONE;                            // champions keep the brute melee identity
    if (species === SP_GREY) return (idx % 3 === 0) ? ROLE_SPITTER : ROLE_NONE;   // ~1/3 of greys spit acid
    if (species === SP_WARLORD) return (idx % 2 === 1) ? ROLE_SUMMONER : ROLE_NONE; // ~half the non-elite warlords summon
    // Crawlers: a varied raiding mix + plain scuttlers.
    switch (idx % 5) {
      case 0: return ROLE_BOMBER;     // kamikaze rusher
      case 1: return ROLE_BURROWER;   // burrow → teleport flank
      case 2: return ROLE_HEALER;     // support pulse
      default: return ROLE_NONE;      // plain melee
    }
  }

  _randomGruntSpawn() {
    const half = this.worldHalfSize;
    // Try uniform-in-square placement first; reroll if it lands inside the
    // 30u "safe zone" around the player's spawn at the origin.
    for (let t = 0; t < 18; t++) {
      const x = (this._rng() * 2 - 1) * half;
      const z = (this._rng() * 2 - 1) * half;
      if (Math.hypot(x, z) >= SPAWN_AVOID_RADIUS) return { x, z };
    }
    const ang = this._rng() * Math.PI * 2;
    const r = SPAWN_AVOID_RADIUS + 5 + this._rng() * (half - SPAWN_AVOID_RADIUS - 10);
    return { x: Math.cos(ang) * r, z: Math.sin(ang) * r };
  }

  _perimeterGruntSpawn() {
    const half = this.worldHalfSize;
    const ang = this._rng() * Math.PI * 2;
    const r = Math.max(SPAWN_AVOID_RADIUS + 5, half - 30 - this._rng() * 30);
    return { x: Math.cos(ang) * r, z: Math.sin(ang) * r };
  }

  _spawnShips() {
    let si = 0, di = 0;
    for (let i = 0; i < this._scoutCount; i++)  this._ships.push(this._makeShip(SH_SCOUT, si++));
    for (let i = 0; i < this._dreadCount; i++)  this._ships.push(this._makeShip(SH_DREAD, di++));
    this._aliveShips = this._ships.length;
  }

  _makeShip(kind, instanceIndex) {
    const pos  = this._randomShipSpawn(kind);
    const data = SHIPS[kind];
    // Subtle hull proportion variation (wider/flatter vs taller-domed).
    const propH = 0.93 + this._rng() * 0.14;
    let propW = 1.0 - (propH - 1.0) * 0.5 + (this._rng() - 0.5) * 0.06;
    if (propW < 0.9) propW = 0.9; else if (propW > 1.1) propW = 1.1;
    return {
      _isShip: true,
      kind,
      instanceIndex,
      position: pos,
      velocity: new THREE.Vector3(),
      yaw: this._rng() * Math.PI * 2,
      bank: 0,
      hp: data.hp,
      state: 'wander',
      fireCooldown: this._rng() * (1 / data.fireRate) * RANGED_FIRE_MUL,   // first beam also spread ~10×
      waypointTimer: 0,
      targetPoint: this._randomShipWaypoint(kind),
      dyingTimer: 0,
      phase: this._rng() * Math.PI * 2,
      fxTimer: this._rng() * 0.15,
      flashTimer: 0, flashMag: 1, flinch: 0, flinchX: 0, flinchZ: 0,
      recoil: 0,                            // weapon-fire kick (set on beam, decays in tick)
      sizeVar: 0.9 + this._rng() * 0.2,
      propW, propH,                         // per-instance hull proportions
      _acc: 0, _frozen: false,              // far-LOD throttle state
    };
  }

  _randomShipSpawn(kind) {
    const half = this.worldHalfSize;
    const data = SHIPS[kind];
    const x = (this._rng() * 2 - 1) * half * 0.92;
    const z = (this._rng() * 2 - 1) * half * 0.92;
    const ground = this.terrainSampler(x, z);
    const y = ground + data.altMin + this._rng() * (data.altMax - data.altMin);
    return new THREE.Vector3(x, y, z);
  }

  _randomShipWaypoint(kind) {
    const half = this.worldHalfSize;
    const data = SHIPS[kind];
    const x = (this._rng() * 2 - 1) * half * 0.9;
    const z = (this._rng() * 2 - 1) * half * 0.9;
    const ground = this.terrainSampler(x, z);
    const y = ground + data.altMin + this._rng() * (data.altMax - data.altMin);
    return new THREE.Vector3(x, y, z);
  }

  // ----------------------------------------------------------
  // Target cache (used by getTargets + damageNearest)
  // ----------------------------------------------------------
  _buildTargetCache() {
    this._targets.length = 0;
    for (const a of this._actors) {
      const spec = SPECIES[a.species];
      // BUGFIX: actor.position is at the feet (ground level), but the visible body
      // extends upward. We must lift the hit sphere to the body center so the
      // player aiming at the chest actually intersects it. Use an own Vector3.
      const aimOffset = spec.aimOffset != null ? spec.aimOffset : (spec.bodyHeight || 1.5) * 0.5;
      const hitRadius = spec.hitRadius != null ? spec.hitRadius : (spec.radius + 0.6);
      const t = {
        position: new THREE.Vector3(a.position.x, a.position.y + aimOffset * a.sizeVar, a.position.z),
        radius:   hitRadius * a.sizeVar,
        alive:    true,
        _entity:  a,
        _aimOffset: aimOffset * a.sizeVar,   // center scales with the model (elite-accurate)
        onHit:    null,
      };
      t.onHit = (dmg, hitPoint) => this._applyDamageTo(a, dmg, hitPoint);
      this._targets.push(t);
    }
    for (const s of this._ships) {
      // Ships hover at their hover altitude, so position.y is already at body level.
      const t = {
        position: s.position,
        radius:   (SHIPS[s.kind].radius + 0.5) * s.sizeVar,
        alive:    true,
        _entity:  s,
        _aimOffset: 0,
        onHit:    null,
      };
      t.onHit = (dmg, hitPoint) => this._applyDamageTo(s, dmg, hitPoint);
      this._targets.push(t);
    }
  }

  _refreshTargetAlive() {
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      const e = t._entity;
      const alive = (e.state !== 'dying' && e.state !== 'dead' && !e._burrowed);   // burrowed = untargetable
      t.alive = alive;
      // Only LIVE grunts need their center re-synced (dead aren't hittable; ships
      // share position by reference). Saves a Vector3.set for every corpse.
      if (alive && !e._isShip) {
        const ap = e.position;
        t.position.set(ap.x, ap.y + t._aimOffset, ap.z);
      }
    }
  }

  // ----------------------------------------------------------
  // Combat-feedback effects (optional) + blob shadows
  // ----------------------------------------------------------
  setEffects(fx) { this._fx = fx || null; }

  // Elite/boss aura marker (pooled in effects.js): a hovering crown + ground glow.
  // Champions glow crimson; the Mega-Warlord boss glows searing violet.
  _eliteMarker(entity) {
    const fx = this._fx;
    if (!fx || typeof fx.setElite !== 'function') return;
    if (entity._eliteSlot < 0) {
      if (typeof fx.acquireElite !== 'function') return;
      entity._eliteSlot = fx.acquireElite();
      if (entity._eliteSlot < 0) return;
    }
    const data = SPECIES[entity.species];
    const aim = data.aimOffset != null ? data.aimOffset : 1;
    const topY = entity.position.y + aim * entity.sizeVar * 1.9;
    const radius = (data.hitRadius || 1) * entity.sizeVar * 0.7;
    const t = this._time;
    // ENRAGE tell: as a champion/boss nears death its aura flares brighter +
    // hotter and the pulse races (all tiers; just modulates the existing glow).
    const hpMax = entity._hpMax || entity.hp;
    const enr = hpMax > 0 ? Math.max(0, 1 - (entity.hp / hpMax) / 0.4) : 0;   // 0..1 under 40% HP
    let gr, gg, gb, glow;
    const boss = entity.boss || entity.miniBoss;   // Hive Tyrant gets the boss-rank crown + rune circle
    if (boss) {
      glow = 0.95 + 0.3 * Math.sin(t * (4 + enr * 7) + entity.swayPhase) + enr * 0.45;
      if (entity.miniBoss) { gr = 0.4 + enr * 0.3; gg = 1.0; gb = 0.45 + enr * 0.2; }   // toxic emerald Hive Tyrant
      else { gr = 0.85 + enr * 0.15; gg = 0.3 + enr * 0.32; gb = 1.0; }                  // Mega-Warlord violet
    } else {
      glow = 0.7 + 0.25 * Math.sin(t * (3 + enr * 6) + entity.swayPhase) + enr * 0.35;
      gr = 1.0; gg = 0.32 + enr * 0.2; gb = 0.55 + enr * 0.18;
    }
    fx.setElite(entity._eliteSlot, entity.position.x, entity.position.z, entity.position.y, topY, radius, gr, gg, gb, glow, boss ? 1 : 0);
  }

  // Living Mega-Warlord menace: a rate-limited rising VIOLET energy wisp so the
  // boss reads as crackling with power. Near-LOD only; budget-gated in effects.
  _bossSmolder(entity) {
    const fx = this._fx;
    if (!fx) return;
    const data = SPECIES[entity.species];
    const aim = data.aimOffset != null ? data.aimOffset : 1;
    const hr = (data.hitRadius || 1) * entity.sizeVar;
    const f = this._frame + entity.instanceIndex;
    if (typeof fx.emberTrail === 'function' && (f & 3) === 0) {
      this._vBlob.set(
        entity.position.x + (Math.random() - 0.5) * hr,
        entity.position.y + aim * entity.sizeVar * (0.6 + Math.random() * 0.6),
        entity.position.z + (Math.random() - 0.5) * hr,
      );
      fx.emberTrail(this._vBlob, 0.78, 0.34, 1.0, 1.0);
    }
    // HIGH/ULTRA: crackling violet power arcs leaping off the Mega-Warlord.
    if (this._rich && typeof fx.arc === 'function' && (f % 11) === 0) {
      const cyTop = entity.position.y + aim * entity.sizeVar * 1.25;
      this._vBlob.set(entity.position.x, cyTop, entity.position.z);
      this._vDir.set(
        entity.position.x + (Math.random() - 0.5) * hr * 2.4,
        entity.position.y + aim * entity.sizeVar * (0.2 + Math.random() * 0.7),
        entity.position.z + (Math.random() - 0.5) * hr * 2.4,
      );
      fx.arc(this._vBlob, this._vDir, 0.85, 0.4, 1.0, { segments: 4, width: 0.05, life: 0.08, jitter: 0.65 });
    }
  }

  _releaseElite(entity) {
    if (entity._eliteSlot >= 0 && this._fx && typeof this._fx.releaseElite === 'function') this._fx.releaseElite(entity._eliteSlot);
    entity._eliteSlot = -1;
  }

  // Charging champion/boss motion trail (pooled additive streak; near-LOD only,
  // frame rate-limited, fires only while moving fast).
  _eliteTrail(entity) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + entity.instanceIndex) % 3) !== 0) return;
    const vx = entity.velocity.x, vz = entity.velocity.z;
    const sp2 = vx * vx + vz * vz;
    if (sp2 < 16) return;
    const inv = 1 / Math.sqrt(sp2);
    const data = SPECIES[entity.species];
    const aim = data.aimOffset != null ? data.aimOffset : 1;
    const cy = entity.position.y + aim * entity.sizeVar * 0.8;
    const len = 1.4 * entity.sizeVar;
    this._vDir.set(entity.position.x - vx * inv * len, cy, entity.position.z - vz * inv * len);
    this._vBlob.set(entity.position.x, cy, entity.position.z);
    const w = 0.22 * Math.min(2.2, entity.sizeVar);
    if (entity.boss) fx.motionTrail(this._vDir, this._vBlob, 0.85, 0.35, 1.0, w, 0.2);
    else fx.motionTrail(this._vDir, this._vBlob, 1.0, 0.35, 0.6, w, 0.18);
  }

  // Crawler bioluminescent SCUTTLE TRAIL: a short cyan-green streak smeared
  // behind a fast-scuttling insectoid so the swarm reads as bio-electric. Pooled
  // additive streak (tracer pool → no new draw call); HIGH/ULTRA + near only,
  // frame rate-limited, fires only above a real ground speed. Scratch (_vDir/
  // _vBlob) is free here — the blob compose right after uses the _sX scratch set.
  _crawlerTrail(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.motionTrail !== 'function') return;
    if (((this._frame + actor.instanceIndex) & 1) !== 0) return;   // ~1/2 frames
    const vx = actor.velocity.x, vz = actor.velocity.z;
    const sp2 = vx * vx + vz * vz;
    if (sp2 < 40) return;                                          // only while scuttling fast
    const inv = 1 / Math.sqrt(sp2);
    const len = 0.7 * actor.sizeVar;
    const cy = actor.position.y + 0.5 * actor.sizeVar;
    this._vDir.set(actor.position.x - vx * inv * len, cy, actor.position.z - vz * inv * len);
    this._vBlob.set(actor.position.x, cy, actor.position.z);
    fx.motionTrail(this._vDir, this._vBlob, 0.2, 1.0, 0.85, 0.14 * actor.sizeVar, 0.16);   // bioluminescent teal
  }

  // Wounded battle-damage: a badly-hurt alien grunt leaks species-tinted ichor
  // (organic counterpart to the robots' damage smoke). Pooled alpha droplet → no
  // new draw call; near + HIGH/ULTRA, rate-limited + budget-gated. Keyed off the
  // lazily-captured peak HP (only below ~⅓ HP). Scratch (_vBlob) is free here.
  _woundIchor(actor) {
    const fx = this._fx;
    if (!fx || typeof fx.bleed !== 'function') return;
    const data = SPECIES[actor.species];
    const hpMax = actor._hpMax || data.hp;
    if (actor.hp > hpMax * 0.34) return;                 // only the badly-wounded leak
    const f = this._frame + actor.instanceIndex;
    if ((f % 7) !== 0) return;
    const aim = data.aimOffset != null ? data.aimOffset : 1;
    const hr = (data.hitRadius || 1) * actor.sizeVar;
    this._vBlob.set(
      actor.position.x + (Math.random() - 0.5) * hr,
      actor.position.y + aim * actor.sizeVar * (0.4 + Math.random() * 0.5),
      actor.position.z + (Math.random() - 0.5) * hr,
    );
    // Species ichor tint: crawler = acid green, warlord = violet, grey = pale grey.
    if (actor.species === SP_CRAWLER) fx.bleed(this._vBlob, 0.12, 0.34, 0.06, 0.7);
    else if (actor.species === SP_WARLORD) fx.bleed(this._vBlob, 0.30, 0.05, 0.30, 0.85);
    else fx.bleed(this._vBlob, 0.34, 0.36, 0.30, 0.6);
  }

  // Crashing-ship death trail: black smoke + the odd fire ember pouring off a
  // spiralling wreck (rich + near; reuses the pooled smoke + sprite glow → no new
  // draw call; rate-limited). Scratch (_vBlob) is free here — no compose runs in
  // the ship dying branch.
  _shipDeathTrail(ship) {
    const fx = this._fx;
    if (!fx) return;
    const f = this._frame + ship.instanceIndex;
    const r = SHIPS[ship.kind].radius * 0.5 * ship.sizeVar;
    this._vBlob.set(
      ship.position.x + (Math.random() - 0.5) * r,
      ship.position.y,
      ship.position.z + (Math.random() - 0.5) * r,
    );
    if (typeof fx.smokeWisp === 'function' && (f & 1) === 0) fx.smokeWisp(this._vBlob, 0.11, 0.10, 0.10, 1.0 * ship.sizeVar, 0.5);
    if (typeof fx.emberTrail === 'function' && (f & 3) === 0) {
      const dread = ship.kind === SH_DREAD;
      fx.emberTrail(this._vBlob, 1.0, dread ? 0.42 : 0.6, dread ? 0.2 : 0.34, 0.8);
    }
  }

  // Spawn entrance: aliens shimmer / beam-in. Distance-gated so off-screen
  // perimeter spawns don't waste the particle budget.
  _spawnEntrance(entity, isBoss) {
    const fx = this._fx;
    if (!fx || typeof fx.beamIn !== 'function') return;
    const dx = entity.position.x - this._prevPlayerPos.x;
    const dz = entity.position.z - this._prevPlayerPos.z;
    if (dx * dx + dz * dz > 280 * 280) return;
    if (entity._isShip) {
      fx.beamIn(entity.position, entity.kind === SH_DREAD ? 2.2 : 1.6, 0.4, 0.85, 1.0);
    } else if (isBoss) {
      fx.beamIn(entity.position, 2.4, 0.85, 0.35, 1.0);
    } else {
      const green = entity.species === SP_CRAWLER;
      fx.beamIn(entity.position, 1.0, green ? 0.5 : 0.45, green ? 1.0 : 0.9, green ? 0.7 : 1.0);
    }
  }

  _buildBlobShadows() {
    const n = this._actors.length + this._ships.length;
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
    mesh.name = 'alien_blobs';
    let k = 0;
    for (let i = 0; i < this._actors.length; i++) { this._actors[i]._blobIndex = k; mesh.setMatrixAt(k, this._zeroMat); k++; }
    for (let i = 0; i < this._ships.length; i++)  { this._ships[i]._blobIndex  = k; mesh.setMatrixAt(k, this._zeroMat); k++; }
    mesh.instanceMatrix.needsUpdate = true;
    this.scene.add(mesh);
    this._blobMesh = mesh;
  }

  _composeBlob(idx, x, z, groundY, foot) {
    if (idx == null || !this._blobMesh) return;
    this._sV1.set(x, groundY + 0.06, z);
    this._sQ.identity();
    this._sS.set(foot, 1, foot);
    this._sM.compose(this._sV1, this._sQ, this._sS);
    this._blobMesh.setMatrixAt(idx, this._sM);
    this._dBlob = true;
  }

  _zeroBlob(idx) {
    if (idx == null || !this._blobMesh) return;
    this._blobMesh.setMatrixAt(idx, this._zeroMat);
    this._dBlob = true;
  }

  // Seeded per-instance tint via instanceColor: subtle variation + weathered /
  // scorched subsets so the horde isn't uniform. Written once at spawn.
  _applyVariation() {
    const c = new THREE.Color();
    const pick = (arr) => arr[Math.floor(this._rng() * arr.length) % arr.length];
    const jit = () => 1 + (this._rng() - 0.5) * 0.12;
    for (const a of this._actors) {
      const m = a.species === SP_GREY ? pick(GREY_MORPHS)
        : a.species === SP_WARLORD ? pick(WARLORD_MORPHS) : pick(CRAWLER_MORPHS);
      let tr = m[0] * jit(), tg = m[1] * jit(), tb = m[2] * jit();
      if (this._rng() < 0.2) { const k = 0.6 + this._rng() * 0.2; tr *= k; tg *= k; tb *= k; } // weathered
      if (a.elite) { tr = 1.4; tg = 0.55; tb = 0.6; }   // Warlord Champion: blazing crimson
      c.setRGB(Math.max(0, tr), Math.max(0, tg), Math.max(0, tb));
      a.cr = c.r; a.cg = c.g; a.cb = c.b;   // remember the live chitin mult so the corpse keeps this unit's identity (no colour pop)
      const idx = a.instanceIndex;
      if (a.species === SP_GREY) {
        this._greyBody.setColorAt(idx, c); this._greyHead.setColorAt(idx, c);
        this._greyLegL.setColorAt(idx, c); this._greyLegR.setColorAt(idx, c);
        this._greyArmL.setColorAt(idx, c); this._greyArmR.setColorAt(idx, c);
      } else if (a.species === SP_WARLORD) {
        this._warlordBody.setColorAt(idx, c); this._warlordHead.setColorAt(idx, c); this._warlordPauldrons.setColorAt(idx, c);
        this._warlordLegL.setColorAt(idx, c); this._warlordLegR.setColorAt(idx, c);
        this._warlordArmL.setColorAt(idx, c); this._warlordArmR.setColorAt(idx, c);
      } else {
        this._crawlerBody.setColorAt(idx, c); this._crawlerArch.setColorAt(idx, c);
        this._crawlerLegsA.setColorAt(idx, c); this._crawlerLegsB.setColorAt(idx, c);
      }
    }
    for (const s of this._ships) {
      const m = s.kind === SH_SCOUT ? pick(SCOUT_MORPHS) : pick(DREAD_MORPHS);
      let tr = m[0] * jit(), tg = m[1] * jit(), tb = m[2] * jit();
      if (this._rng() < 0.25) { const k = 0.65 + this._rng() * 0.2; tr *= k; tg *= k; tb *= k; } // scorched
      c.setRGB(Math.max(0, tr), Math.max(0, tg), Math.max(0, tb));
      s.cr = c.r; s.cg = c.g; s.cb = c.b;   // remember the live livery mult so the wreck keeps this hull's identity (no colour pop)
      const idx = s.instanceIndex;
      if (s.kind === SH_SCOUT) { this._scoutDisc.setColorAt(idx, c); this._scoutDome.setColorAt(idx, c); }
      else { this._dreadBody.setColorAt(idx, c); this._dreadWings.setColorAt(idx, c); }
    }
    const meshes = [this._greyBody, this._greyHead, this._greyLegL, this._greyLegR, this._greyArmL, this._greyArmR,
      this._warlordBody, this._warlordHead, this._warlordPauldrons, this._warlordLegL, this._warlordLegR, this._warlordArmL, this._warlordArmR,
      this._crawlerBody, this._crawlerArch, this._crawlerLegsA, this._crawlerLegsB,
      this._scoutDisc, this._scoutDome, this._dreadBody, this._dreadWings];
    for (const m of meshes) if (m && m.instanceColor) m.instanceColor.needsUpdate = true;
  }

  // ----------------------------------------------------------
  // Persistent corpses (capped, recycled; share the body geometry)
  // ----------------------------------------------------------
  _buildCorpses() {
    this._corpseMat = new THREE.MeshStandardMaterial({ roughness: 0.92, metalness: 0.15 });
    this._corpsePools = {};
    this._corpseTints = {};
    // Corpses use a DEDICATED full-silhouette geometry (built alongside each
    // species) so a felled grunt keeps its legs/arms even though the live body
    // was split into separately-animated limb meshes. CorpsePool never disposes
    // its geometry, so we dispose these in dispose().
    const mk = (key, geom, hex) => {
      if (!geom) return;
      this._corpsePools[key] = new CorpsePool(this.scene, geom, this._corpseMat, CORPSE_CAP_ALIEN);
      const c = new THREE.Color(hex).multiplyScalar(0.42);
      this._corpseTints[key] = { r: c.r, g: c.g, b: c.b };
    };
    mk(SP_GREY,    this._greyCorpseGeom,    0x8b9a99);
    mk(SP_WARLORD, this._warlordCorpseGeom, 0x5b2a78);
    mk(SP_CRAWLER, this._crawlerCorpseGeom, 0x6ba35a);
    mk('scout',    this._scoutCorpseGeom,   0xa6acba);
    mk('dread',    this._dreadCorpseGeom,   0x444a55);
  }

  _spawnGruntCorpse(actor) {
    const pool = this._corpsePools[actor.species];
    if (!pool) return;
    const t = this._corpseTints[actor.species];
    const tilt = 1.0 + (this._rng() - 0.5) * 0.3;     // match the topple end pose
    // Corpse keeps the live chitin/elite/boss identity (no colour pop at the handoff):
    // the per-species corpse tint × this actor's stored chitin multiplier.
    const mr = actor.cr != null ? actor.cr : 1, mg = actor.cg != null ? actor.cg : 1, mb = actor.cb != null ? actor.cb : 1;
    pool.add(actor.position.x, actor.position.y, actor.position.z, actor.yaw,
      actor.sizeVar, actor.sizeVar * 0.5, tilt, t.r * mr, t.g * mg, t.b * mb, CORPSE_LIFE);
  }

  _spawnShipCorpse(ship) {
    const key = ship.kind === SH_SCOUT ? 'scout' : 'dread';
    const pool = this._corpsePools[key];
    if (!pool) return;
    const t = this._corpseTints[key];
    const gy = this.terrainSampler(ship.position.x, ship.position.z);
    const tilt = 0.8 + this._rng() * 0.8;     // crashed wreck angle
    // Wreck keeps the live hull livery (no colour pop): per-class corpse tint × mult.
    const mr = ship.cr != null ? ship.cr : 1, mg = ship.cg != null ? ship.cg : 1, mb = ship.cb != null ? ship.cb : 1;
    pool.add(ship.position.x, gy + 0.4, ship.position.z, ship.yaw,
      ship.sizeVar, ship.sizeVar * 0.45, tilt, t.r * mr, t.g * mg, t.b * mb, CORPSE_LIFE);
  }

  _updateCorpses(dt) {
    const p = this._corpsePools;
    if (p[SP_GREY]) p[SP_GREY].update(dt);
    if (p[SP_WARLORD]) p[SP_WARLORD].update(dt);
    if (p[SP_CRAWLER]) p[SP_CRAWLER].update(dt);
    if (p.scout) p.scout.update(dt);
    if (p.dread) p.dread.update(dt);
  }

  // ----------------------------------------------------------
  // Damage application
  // ----------------------------------------------------------
  _triggerHit(entity, power) {
    entity.flashTimer = FLASH_TIME;
    entity.flashMag = Math.max(0.9, Math.min(2.0, power || 1));
    entity.flinch = 1;
    const dxh = entity.position.x - this._prevPlayerPos.x;
    const dzh = entity.position.z - this._prevPlayerPos.z;
    const l = Math.hypot(dxh, dzh) || 1;
    entity.flinchX = dxh / l; entity.flinchZ = dzh / l;
  }

  _applyDamageTo(entity, damage, hitPoint) {
    if (entity.state === 'dying' || entity.state === 'dead') return false;
    let dmg = damage;
    if (entity._shieldT > 0) dmg *= 0.5;                  // support-healer shield absorbs half
    entity.hp -= dmg;
    const isShip = entity._isShip;
    const power = Math.max(0.7, Math.min(2.2, (damage || 0) / 35));   // 1.0 = baseline shot
    this._triggerHit(entity, power);

    // Impact feedback (metal for ships, organic for grunts), scaled with damage.
    if (this._fx && hitPoint) {
      this._vDir.set(
        this._prevPlayerPos.x - hitPoint.x,
        this._prevPlayerPos.y - hitPoint.y,
        this._prevPlayerPos.z - hitPoint.z,
      );
      if (this._vDir.lengthSq() < 1e-6) this._vDir.set(0, 1, 0);
      this._vDir.normalize();
      this._fx.impactSpark(hitPoint, this._vDir, isShip ? 'metal' : 'organic', power);
    }

    if (entity.hp <= 0) {
      entity.state = 'dying';
      entity.dyingTimer = isShip ? SHIP_DYING_DURATION : GRUNT_DYING_DURATION;
      this._killedCount++;
      // Per-rank tally for progression XP bonuses (boss 6× / elite 2.5×). The
      // Hive Tyrant mini-boss is boss-rank everywhere (crown/aura/death FX key
      // off boss||miniBoss), so credit it as a boss; Warlord Champions are elites.
      if (entity.boss || entity.miniBoss) this._bossKilledCount++;
      else if (entity.elite) this._eliteKilledCount++;
      if (this.audio && typeof this.audio.playHit === 'function') this.audio.playHit();
      const wasMiniBoss = !!entity.miniBoss;
      if (entity.boss) {                                    // free this boss's slot (keep entity.boss for corpse tint + death FX below)
        const bi = this._bosses.indexOf(entity);
        if (bi >= 0) this._bosses.splice(bi, 1);
      }
      if (wasMiniBoss) {                                    // free the mini-boss slot + de-promote the husk (so a revive isn't a mini-boss)
        const mi = this._miniBosses.indexOf(entity);
        if (mi >= 0) this._miniBosses.splice(mi, 1);
        entity.miniBoss = false;
      }
      // Big/elite/ship deaths get a boom (rate-limited + capped inside audio).
      if ((isShip || entity.elite) && this.audio && typeof this.audio.playExplosion === 'function') {
        this.audio.playExplosion();
      }
      if (isShip) {
        const r = entity.kind === SH_DREAD ? 7 : 4;
        if (this._fx) {
          this._fx.explosion(entity.position, r);               // big multi-stage for dreads (r>3)
          // Tech death: an EMP energy nova (self-gated HIGH/ULTRA) — searing red
          // plasma for dreadnoughts, electric cyan for scout saucers.
          if (typeof this._fx.empBurst === 'function') {
            if (entity.kind === SH_DREAD) this._fx.empBurst(entity.position, r * 0.4, 1.0, 0.5, 0.3);
            else this._fx.empBurst(entity.position, r * 0.45, 0.35, 0.85, 1.0);
          }
          const gy = this.terrainSampler(entity.position.x, entity.position.z);
          this._vBlob.set(entity.position.x, gy, entity.position.z);
          if (typeof this._fx.shockwave === 'function') this._fx.shockwave(this._vBlob, r * 0.7);
          if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vBlob, r * 0.5, 'metal');  // shrapnel + dust ring
          if (typeof this._fx.decal === 'function') this._fx.decal(this._vBlob, r * 0.8, 'scorch');
        } else {
          this._spawnExplosion(entity.position, r);             // fallback sphere
        }
      } else if (this._fx) {
        const aim = SPECIES[entity.species].aimOffset || 1;
        const warlord = entity.species === SP_WARLORD;
        const elite = entity.elite;
        const hr = SPECIES[entity.species].hitRadius || 1;
        this._vBlob.set(entity.position.x, entity.position.y + aim, entity.position.z);
        this._vDir.set(0, 1, 0);
        this._fx.impactSpark(this._vBlob, this._vDir, 'organic', elite ? 3.0 : (warlord ? 2.0 : 1.2));
        if (warlord) {                                          // big brute: gib burst + thud
          if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vBlob, (elite ? 2.2 : 1.3) * entity.sizeVar, 'organic');
          else if (typeof this._fx.debris === 'function') this._fx.debris(this._vBlob, elite ? 2.2 : 1.3, 'organic');
          if (typeof this._fx.shockwave === 'function') {
            this._vBlob.set(entity.position.x, entity.position.y, entity.position.z);
            this._fx.shockwave(this._vBlob, elite ? hr * 2.6 * entity.sizeVar : 2.4);
          }
        }
        if (elite) {                                            // Champion: multi-stage viscera + 2nd ring
          this._vBlob.set(entity.position.x + 1.0 * entity.sizeVar, entity.position.y + aim, entity.position.z);
          this._fx.impactSpark(this._vBlob, this._vDir, 'organic', 2.4);
          this._vBlob.set(entity.position.x - 1.0 * entity.sizeVar, entity.position.y + aim, entity.position.z);
          this._fx.impactSpark(this._vBlob, this._vDir, 'organic', 2.4);
          if (typeof this._fx.shockwave === 'function') {
            this._vBlob.set(entity.position.x, entity.position.y, entity.position.z);
            this._fx.shockwave(this._vBlob, hr * 3.4 * entity.sizeVar);
          }
        }
        if (entity.boss || wasMiniBoss) {                       // boss / Hive Tyrant: weighty end
          // One big secondary blast (not a screen-filling cluster of stacked
          // explosions) so the on-death frame stays cheap on mobile; the shockwave
          // below keeps it weighty.
          this._vBlob.set(entity.position.x + (this._rng() - 0.5) * 4 * entity.sizeVar, entity.position.y + aim + this._rng() * 2, entity.position.z + (this._rng() - 0.5) * 4 * entity.sizeVar);
          if (typeof this._fx.explosion === 'function') this._fx.explosion(this._vBlob, 4 + this._rng() * 2);
          if (typeof this._fx.shockwave === 'function') {
            this._vBlob.set(entity.position.x, entity.position.y, entity.position.z);
            this._fx.shockwave(this._vBlob, hr * 4.5 * entity.sizeVar);
          }
        }
        if (typeof this._fx.decal === 'function') {
          this._vBlob.set(entity.position.x, entity.position.y, entity.position.z);
          this._fx.decal(this._vBlob, hr * (entity.boss ? 4.5 * entity.sizeVar : elite ? 3.0 * entity.sizeVar : 1.7), 'blood');
        }
      }
      return true;
    }
    if (this.audio && typeof this.audio.playHit === 'function') this.audio.playHit();
    return false;
  }

  // ----------------------------------------------------------
  // Per-frame entry point
  // ----------------------------------------------------------
  update(dt, playerPos, onPlayerDamage) {
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;

    // Live LOD thresholds + blob toggle from the shared quality contract.
    const params = qualityManager.params;
    const ent = params.entity || {};
    const tier = params.tier || 'medium';
    // A54 relief: pull LOD in modestly on MEDIUM/LOW (HIGH/ULTRA unchanged).
    const lodMul  = tier === 'low' ? 0.8 : tier === 'medium' ? 0.86 : 1;
    const fullMul = tier === 'low' ? 0.85 : tier === 'medium' ? 0.92 : 1;
    const cd = (ent.cullDist || 240) * lodMul;
    const md = (ent.midDetailDist || 120) * lodMul;
    this._cull2 = cd * cd;
    this._mid2 = md * md;
    this._full2 = ((ent.fullDetailDist || 55) * fullMul) * ((ent.fullDetailDist || 55) * fullMul);
    this._blobOn = !!params.blobShadows;
    if (this._blobMesh) this._blobMesh.visible = this._blobOn;
    // Blob shadows are alpha overdraw — only draw them up close on MEDIUM/LOW.
    const blobD = (tier === 'high' || tier === 'ultra') ? cd : md;
    this._blob2 = blobD * blobD;

    // Adaptive far-entity throttle + corpse caps by live tier.
    this._frame++;
    this._throttleN = tier === 'low' ? 6 : tier === 'medium' ? 4 : tier === 'high' ? 2 : 1;
    this._rich = (tier === 'high' || tier === 'ultra');   // gate denser FX (exhaust embers) to HIGH/ULTRA
    const cf = tier === 'low' ? 0.5 : tier === 'medium' ? 0.8 : 1.0;
    if (cf !== this._corpseFactor && this._corpsePools) {
      this._corpseFactor = cf;
      for (const k in this._corpsePools) {
        const p = this._corpsePools[k];
        if (p) p.setActiveCap(Math.max(1, Math.round(p.capacity * cf)));
      }
    }

    // Advance the in-shader emissive-pulse clock: ONE uniform write per material
    // (cores/rings/stripes); the sine modulation runs per-fragment in the shader.
    this._time += dt;
    for (let i = 0; i < this._pulseMats.length; i++) {
      const u = this._pulseMats[i].userData.pulseUniform;
      if (u) u.value = this._time;
    }

    // Estimate player horizontal velocity for ship aim-lead.
    if (this._playerVelHas) {
      const invDt = 1 / Math.max(0.001, dt);
      this._playerVel.set(
        (playerPos.x - this._prevPlayerPos.x) * invDt,
        0,
        (playerPos.z - this._prevPlayerPos.z) * invDt,
      );
      const vl = this._playerVel.length();
      if (vl > 25) this._playerVel.multiplyScalar(25 / vl);
    }
    this._prevPlayerPos.copy(playerPos);
    this._playerVelHas = true;

    // AI ticks.
    const actors = this._actors;
    for (let i = 0; i < actors.length; i++) this._tickGrunt(actors[i], dt, playerPos, onPlayerDamage);
    const ships = this._ships;
    for (let i = 0; i < ships.length;  i++) this._tickShip(ships[i],  dt, playerPos, onPlayerDamage);

    // Render — flush updated matrices to the GPU.
    this._writeAllMatrices();

    // HYBRID boss models: clone/attach for the live boss + mini-boss, then drive
    // each skinned clone's transform + animation + cull + death/disposal. Runs
    // AFTER the matrix write so it can hide the procedural body it replaces.
    this._syncBossModels(dt);

    this._tickBeams(dt);
    this._tickExplosions(dt);
    this._updateCorpses(dt);

    // Advance INCOMING enemy fire ONCE per frame with this faction's
    // onPlayerDamage (proximity → damage) + the shared FX for impacts.
    if (this._projectiles) this._projectiles.update(dt, playerPos.x, playerPos.y, playerPos.z, onPlayerDamage, this._fx);

    this._refreshTargetAlive();
  }

  // ----------------------------------------------------------
  // Per-grunt AI
  // ----------------------------------------------------------
  _tickGrunt(actor, dt, playerPos, onPlayerDamage) {
    // Decay combat reactions for every grunt (cheap; covers dying/far too).
    if (actor.flashTimer > 0) actor.flashTimer -= dt;
    if (actor.flinch > 0) { actor.flinch -= dt / FLINCH_TIME; if (actor.flinch < 0) actor.flinch = 0; }
    if (actor.attackTimer > 0) actor.attackTimer -= dt;
    if (actor._shieldT > 0) actor._shieldT -= dt;          // support-healer shield decays

    if (actor.state === 'dead') return;
    if (actor.state === 'dying') {
      actor.dyingTimer -= dt;
      if (actor.dyingTimer <= 0) {
        actor.state = 'dead';
        this._aliveGrunts = Math.max(0, this._aliveGrunts - 1);
        this._spawnGruntCorpse(actor);
        // De-promote a dead Mega-Warlord boss husk so a later spawnWave grunt-revive
        // can't resurrect it as an untracked "phantom" boss (it was already removed
        // from this._bosses on the death trigger). Mirrors the mini-boss de-promote
        // in _applyDamageTo and the robots/dinos death paths. Done at the dead handoff
        // (after the boss-scaled corpse spawns) so the death throes keep the boss look.
        if (actor.boss) actor.boss = false;
      }
      return;
    }

    const data = SPECIES[actor.species];
    const dx = playerPos.x - actor.position.x;
    const dz = playerPos.z - actor.position.z;
    const distSq = dx * dx + dz * dz;
    actor._d2 = distSq;                       // cached for LOD in the matrix writer

    // Far-entity throttle: beyond mid, only run AI on this actor's staggered
    // frame (integrating accumulated dt); the writer freezes its matrix between.
    if (distSq > this._mid2) {
      actor._acc += dt;
      if (this._throttleN > 1 && !actor._hiddenW
          && ((this._frame + actor.instanceIndex) % this._throttleN) !== 0) {
        actor._frozen = true; return;
      }
      dt = actor._acc; actor._acc = 0;
    } else {
      dt += actor._acc; actor._acc = 0;
    }
    actor._frozen = false;

    const dist = Math.sqrt(distSq);

    // Head tracking: turn toward the player while engaged + within mid LOD.
    if (data.neckY > 0 && distSq < this._mid2 && (actor.state === 'chase' || actor.state === 'attack' || dist < AGGRO_RADIUS)) {
      let hy = Math.atan2(dx, dz) - actor.yaw;
      hy = Math.atan2(Math.sin(hy), Math.cos(hy));
      if (hy > 0.7) hy = 0.7; else if (hy < -0.7) hy = -0.7;
      const dyP = (playerPos.y + 1.0) - (actor.position.y + data.aimOffset);
      let hp = Math.atan2(dyP, dist < 2 ? 2 : dist);
      if (hp > 0.4) hp = 0.4; else if (hp < -0.4) hp = -0.4;
      actor.headYaw += (hy - actor.headYaw) * Math.min(1, dt * 8);
      actor.headPitch += (hp - actor.headPitch) * Math.min(1, dt * 8);
    } else if (data.neckY > 0 && distSq < this._mid2) {
      // Idle SCAN: when not engaged, slowly sweep the head to new random targets
      // so a wandering alien reads as alert and alive rather than frozen. Cheap
      // (a couple of eased lerps; near/mid only, greys + warlords only).
      actor.scanTimer -= dt;
      if (actor.scanTimer <= 0) {
        actor.scanTimer = 1.6 + this._rng() * 2.8;
        actor.scanYaw = (this._rng() - 0.5) * 0.95;     // glance left/right
        actor.scanPitch = (this._rng() - 0.5) * 0.28;   // and a little up/down
      }
      actor.headYaw += (actor.scanYaw - actor.headYaw) * Math.min(1, dt * 3);
      actor.headPitch += (actor.scanPitch - actor.headPitch) * Math.min(1, dt * 3);
    } else if (actor.headYaw !== 0 || actor.headPitch !== 0) {
      actor.headYaw += (0 - actor.headYaw) * Math.min(1, dt * 6);
      actor.headPitch += (0 - actor.headPitch) * Math.min(1, dt * 6);
    }

    // Far away: just tick phase so they look alive if camera glances them.
    if (dist > AI_CULL_DIST) {
      actor.phase += dt * 1.5;
      return;
    }

    // Special roles + the mini-boss take over movement/attacks (carved from the
    // population). They fall back to the default melee swarm AI when the role
    // doesn't apply at this range (e.g. a spitter the player has closed on).
    let handled = false;
    if (actor.miniBoss) handled = this._miniBossControl(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, distSq, data);
    else if (actor.role) handled = this._roleBehavior(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, distSq, data);

    const attackR = data.radius + 0.9;
    if (!handled) {
      if (dist < AGGRO_RADIUS) {
        actor.state = (dist <= attackR) ? 'attack' : 'chase';
      } else if (actor.state !== 'wander') {
        actor.state = 'wander';
      }

      if (actor.state === 'chase') {
        const inv = 1 / Math.max(0.001, dist);
        actor.velocity.x = dx * inv * data.speed;
        actor.velocity.z = dz * inv * data.speed;
        actor.yaw = Math.atan2(actor.velocity.x, actor.velocity.z);
      } else if (actor.state === 'wander') {
        if (actor.wanderTimer <= 0) {
          actor.wanderTimer = 2 + this._rng() * 3;
          actor.yaw = this._rng() * Math.PI * 2;
        }
        actor.wanderTimer -= dt;
        const sp = data.speed * 0.32;
        actor.velocity.x = Math.sin(actor.yaw) * sp;
        actor.velocity.z = Math.cos(actor.yaw) * sp;
      } else {
        // attack — face the player, contact-damage on cooldown.
        actor.velocity.x *= 0.6;
        actor.velocity.z *= 0.6;
        actor.yaw = Math.atan2(dx, dz);
        if (actor.attackCooldown <= 0) {
          actor.attackCooldown = ATTACK_COOLDOWN;
          actor.attackTimer = 0.3;              // begin attack lunge
          // Elite/boss wind-up TELEGRAPH ground ring (near only; one per attack).
          if ((actor.elite || actor.boss) && this._fx && typeof this._fx.telegraph === 'function' && distSq < 85 * 85) {
            const hr = data.hitRadius || 1;
            this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
            const tr = hr * actor.sizeVar * (actor.boss ? 2.5 : 1.7);
            if (actor.boss) this._fx.telegraph(this._vBlob, tr, 0.85, 0.3, 1.0);   // searing violet
            else this._fx.telegraph(this._vBlob, tr, 1.0, 0.34, 0.55);             // crimson champion
            // Gathering-power CHARGE-UP burst at the brute's strike height.
            if (typeof this._fx.chargeUp === 'function') {
              this._vBlob.set(actor.position.x, actor.position.y + (data.aimOffset || 1) * actor.sizeVar, actor.position.z);
              if (actor.boss) this._fx.chargeUp(this._vBlob, 1.6 * actor.sizeVar, 0.85, 0.35, 1.0);
              else this._fx.chargeUp(this._vBlob, 1.1 * actor.sizeVar, 1.0, 0.4, 0.6);
            }
          }
          if (typeof onPlayerDamage === 'function') onPlayerDamage(data.damage * (actor.elite ? actor.eliteDmgMul : 1));
        }
      }
    }
    if (actor.attackCooldown > 0) actor.attackCooldown -= dt;

    // Integrate (per-wave aggression ramp scales the step; capped).
    const am = this._waveAggroMul;
    actor.position.x += actor.velocity.x * dt * am;
    actor.position.z += actor.velocity.z * dt * am;

    const limit = this.worldHalfSize - 4;
    if (actor.position.x >  limit) actor.position.x =  limit;
    if (actor.position.x < -limit) actor.position.x = -limit;
    if (actor.position.z >  limit) actor.position.z =  limit;
    if (actor.position.z < -limit) actor.position.z = -limit;

    actor.position.y = this.terrainSampler(actor.position.x, actor.position.z);

    // Locomotion clock: step cadence scales with ACTUAL ground speed so the gait
    // tracks distance covered (minimal foot-slide); when (near) stationary a slow
    // idle keeps a faint sway/breath alive. Plus a smoothed bank-into-turn lean.
    const gsp = Math.hypot(actor.velocity.x, actor.velocity.z);
    actor.gsp = gsp;
    const spd01 = data.speed > 0 ? Math.min(1, gsp / (data.speed * 0.82)) : 0;
    actor.phase += dt * (2.4 + spd01 * 13.0);
    let dYaw = actor.yaw - actor._yawPrev;
    dYaw = Math.atan2(Math.sin(dYaw), Math.cos(dYaw));
    actor._yawPrev = actor.yaw;
    const turn = Math.max(-2.5, Math.min(2.5, dYaw / Math.max(0.001, dt)));
    actor.lean += (turn * 0.06 - actor.lean) * Math.min(1, dt * 6);

    // Light ground dust behind fast chasers near the player (rate-limited).
    if (this._fx && actor.state === 'chase' && distSq < 60 * 60) {
      actor.fxTimer -= dt;
      if (actor.fxTimer <= 0) {
        actor.fxTimer = 0.11;
        this._sV2.set(actor.position.x, actor.position.y + 0.05, actor.position.z);
        this._fx.dustTrail(this._sV2, 0.4);
      }
    }

    // Rare snarl from up-close aliens (well under any audio polyphony cap).
    if (this.audio && dist < 90 && this._rng() < 0.0006 && typeof this.audio.playRoar === 'function') {
      this.audio.playRoar();
    }
  }

  // ----------------------------------------------------------
  // Special-role AI (ranged / summon / heal / kamikaze / burrow). Returns true
  // when it fully drives this actor's movement/attack for the frame (so the
  // default melee block is skipped); false to fall through to the swarm AI.
  // ----------------------------------------------------------
  _roleBehavior(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, distSq, data) {
    if (actor.abilityCd > 0) actor.abilityCd -= dt;
    const role = actor.role;

    // BURROWER — phase underground, then re-emerge in a flanking spot (teleport).
    if (role === ROLE_BURROWER) {
      if (actor._burrowed) {
        actor.velocity.set(0, 0, 0);
        actor.burrowT -= dt;
        if (actor.burrowT <= 0) this._emergeBurrower(actor, playerPos);
        return true;
      }
      if (actor.abilityCd <= 0 && dist < AGGRO_RADIUS && dist > 7) { this._beginBurrow(actor); return true; }
      return false;   // otherwise scuttle in like a normal crawler
    }

    // BOMBER — kamikaze rush; arms + detonates near the player (AoE).
    if (role === ROLE_BOMBER) {
      if (dist < AGGRO_RADIUS * 1.4) {
        actor.state = 'chase';
        const inv = 1 / Math.max(0.001, dist);
        const rush = data.speed * 1.5;                 // faster than a normal crawler
        actor.velocity.x = dx * inv * rush;
        actor.velocity.z = dz * inv * rush;
        actor.yaw = Math.atan2(actor.velocity.x, actor.velocity.z);
        if (dist < 16) {                                // arm + warn as it closes
          actor.armed = Math.min(1, actor.armed + dt * 1.5);
          actor.flashTimer = FLASH_TIME; actor.flashMag = 1.2 + actor.armed;   // visible warning pulse
          if (this._fx && typeof this._fx.emberTrail === 'function' && ((this._frame + actor.instanceIndex) & 3) === 0) {
            this._vBlob.set(actor.position.x, actor.position.y + 0.6, actor.position.z);
            this._fx.emberTrail(this._vBlob, 1.0, 0.45, 0.12, 1.0 + actor.armed);
          }
        }
        if (dist < 3.2) this._detonateBomber(actor, playerPos, onPlayerDamage);
        return true;
      }
      return false;
    }

    // SPITTER — ranged acid kiter: keeps mid distance, lobs telegraphed globs.
    if (role === ROLE_SPITTER) {
      const FIRE_MAX = 64;
      if (dist < FIRE_MAX && dist > 4) {
        actor.state = 'attack';
        actor.yaw = Math.atan2(dx, dz);
        const mv = dist < 18 ? -1 : (dist > 40 ? 0.6 : 0);    // back-pedal / close / hold
        const sp = data.speed * 0.7 * mv;
        actor.velocity.x = Math.sin(actor.yaw) * sp;
        actor.velocity.z = Math.cos(actor.yaw) * sp;
        if (actor.windup > 0) {
          actor.windup -= dt;
          if (actor.windup <= 0) this._fireSpit(actor, playerPos);
        } else if (actor.abilityCd <= 0) {
          // Only commit to a (now ~10× rarer) spit when the player is in sight.
          const aimY = (data.aimOffset != null ? data.aimOffset : 1) * actor.sizeVar;
          if (this._losToPlayer(actor.position.x, actor.position.y + aimY, actor.position.z, playerPos)) {
            actor.windup = 0.42;                                // telegraph window
            actor.abilityCd = (1.6 + this._rng() * 0.8) * RANGED_FIRE_MUL;   // ~10× rarer
            this._spitTelegraph(actor);
          } else {
            actor.abilityCd = LOS_RETRY;                        // blocked by cover; recheck soon
          }
        }
        return true;
      }
      return false;
    }

    // SUMMONER — hangs back and conjures reinforcements from the dead pool.
    if (role === ROLE_SUMMONER) {
      if (dist < AGGRO_RADIUS && dist > 3) {
        actor.state = 'chase';
        actor.yaw = Math.atan2(dx, dz);
        const mv = dist < 26 ? -0.5 : (dist > 44 ? 0.5 : 0.1);
        const sp = data.speed * 0.6 * mv;
        actor.velocity.x = Math.sin(actor.yaw) * sp;
        actor.velocity.z = Math.cos(actor.yaw) * sp;
        if (actor.windup > 0) {
          actor.windup -= dt;
          if (actor.windup <= 0) this._summon(actor);
        } else if (actor.abilityCd <= 0) {
          actor.windup = 0.7;
          actor.abilityCd = 7 + this._rng() * 3;
          if (this._fx && typeof this._fx.summonPortal === 'function' && distSq < 120 * 120) {
            this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
            this._fx.summonPortal(this._vBlob, 1.3, 0.85, 0.4, 1.0);   // royal-violet conjure tell
          }
        }
        return true;
      }
      return false;
    }

    // HEALER — cautious support; pulses a restorative wave over nearby allies.
    if (role === ROLE_HEALER) {
      if (dist < AGGRO_RADIUS && actor.abilityCd <= 0) {
        actor.abilityCd = 4 + this._rng() * 2;
        this._healAllies(actor);
      }
      return false;   // movement: default scuttle
    }

    return false;
  }

  // Line-of-sight gate to the player torso via the world obstacleSampler. Called
  // only at fire-decision time (now ~10× rarer), so ranged attacks / ship beams
  // never pass through buildings. Returns true (fire allowed) when the path is
  // clear OR when this map exposes no obstacleSampler (graceful fallback).
  _losToPlayer(ax, ay, az, playerPos) {
    return losClear(this.obstacleSampler, ax, ay, az, playerPos.x, playerPos.y + 1.0, playerPos.z, 3.5, 16, 0.4);
  }

  _spitTelegraph(actor) {
    if (!this._fx || typeof this._fx.chargeUp !== 'function') return;
    const data = SPECIES[actor.species];
    const aim = (data.aimOffset != null ? data.aimOffset : 1) * actor.sizeVar;
    this._vBlob.set(actor.position.x, actor.position.y + aim, actor.position.z);
    this._fx.chargeUp(this._vBlob, 0.7 * actor.sizeVar, 0.4, 1.0, 0.3);   // acid-green gather
  }

  _fireSpit(actor, playerPos) {
    if (!this._projectiles) return;
    const data = SPECIES[actor.species];
    const aim = (data.aimOffset != null ? data.aimOffset : 1) * actor.sizeVar;
    const ox = actor.position.x, oy = actor.position.y + aim * 1.05, oz = actor.position.z;
    const lead = 0.18;                                          // a touch of velocity lead
    const tx = playerPos.x + this._playerVel.x * lead;
    const tz = playerPos.z + this._playerVel.z * lead;
    const ty = playerPos.y + 1.0;
    this._projectiles.spawn(ox, oy, oz, tx - ox, ty - oy, tz - oz, 34,
      0.5 * actor.sizeVar, 0.45, 1.0, 0.3, data.damage * 0.9, 0.7, { life: 2.6, kind: 1 });
    this.audio?.playBeam?.();
  }

  // Revive up to a few dead grunts in a ring around the summoner (reuses the
  // fixed actor pool → totalCount/main.js untouched; just shrinks the dead pool).
  _summon(actor) {
    this.audio?.playRoar?.();
    const maxSummon = 3;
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
      this._reviveGrunt(m, x, z);
      if (this._fx && typeof this._fx.summonPortal === 'function') {
        this._vBlob.set(x, this.terrainSampler(x, z), z);
        this._fx.summonPortal(this._vBlob, 0.9, 0.6, 1.0, 0.5);
      }
      summoned++;
    }
  }

  _reviveGrunt(a, x, z) {
    a.position.set(x, this.terrainSampler(x, z), z);
    a.velocity.set(0, 0, 0);
    a.yaw = this._rng() * Math.PI * 2;
    a.hp = SPECIES[a.species].hp * (a.elite ? ELITE_WARLORD_HP_MUL : 1) * this._waveHpMul;
    a.state = 'wander';
    a.phase = this._rng() * Math.PI * 2;
    a.attackCooldown = 0;
    a.wanderTimer = this._rng() * 2;
    a.dyingTimer = 0;
    a._frozen = false; a._hiddenW = false;
    a._burrowed = false; a.burrowT = 0; a._shieldT = 0; a.windup = 0; a.armed = 0;
    a.abilityCd = this._rng() * 2;
    this._aliveGrunts++;
  }

  // Support pulse: restore HP to wounded allies in range (and shield topped-up
  // ones briefly). O(n) but rate-limited + only when engaged, so it's cheap.
  _healAllies(actor) {
    const R2 = 11 * 11;
    const ax = actor.position.x, az = actor.position.z;
    let healed = 0;
    for (let i = 0; i < this._actors.length; i++) {
      const m = this._actors[i];
      if (m.state === 'dead' || m.state === 'dying') continue;
      const ddx = m.position.x - ax, ddz = m.position.z - az;
      if (ddx * ddx + ddz * ddz > R2) continue;
      const hpMax = m._hpMax || SPECIES[m.species].hp * (m.elite ? ELITE_WARLORD_HP_MUL : 1);
      if (m.hp < hpMax) { m.hp = Math.min(hpMax, m.hp + hpMax * 0.28); m._shieldT = 2.2; healed++; }
      else { if (m._shieldT < 1.6) m._shieldT = 1.6; }       // already full → brief shield instead
      if (healed >= 8) break;
    }
    this.audio?.playBeam?.();
    if (this._fx && typeof this._fx.healPulse === 'function') {
      const aim = (SPECIES[actor.species].aimOffset || 1) * actor.sizeVar;
      this._vBlob.set(actor.position.x, actor.position.y + aim, actor.position.z);
      this._fx.healPulse(this._vBlob, 1.4 + healed * 0.1, 0.5, 1.0, 0.6);
    }
  }

  _detonateBomber(actor, playerPos, onPlayerDamage) {
    const data = SPECIES[actor.species];
    const aim = (data.aimOffset || 1) * actor.sizeVar;
    const ex = actor.position.x, ey = actor.position.y + aim, ez = actor.position.z;
    const ddx = playerPos.x - ex, ddy = (playerPos.y + 1) - ey, ddz = playerPos.z - ez;
    const d = Math.sqrt(ddx * ddx + ddy * ddy + ddz * ddz);
    const blast = 6.5;
    if (d < blast && typeof onPlayerDamage === 'function') {
      const fall = d < 3 ? 1 : 1 - (d - 3) / (blast - 3);
      try { onPlayerDamage(data.damage * 2.4 * Math.max(0.25, fall)); } catch (e) { /* host errors are not ours */ }
    }
    if (this._fx) {
      this._vBlob.set(ex, ey, ez);
      if (typeof this._fx.explosion === 'function') this._fx.explosion(this._vBlob, 2.2);
      if (typeof this._fx.deathBurst === 'function') this._fx.deathBurst(this._vBlob, 1.8, 'organic');
      this._vBlob.set(ex, this.terrainSampler(ex, ez), ez);
      if (typeof this._fx.shockwave === 'function') this._fx.shockwave(this._vBlob, 3.2);
      if (typeof this._fx.decal === 'function') this._fx.decal(this._vBlob, 2.4, 'scorch');
    }
    this.audio?.playExplosion?.();
    // Self-destruct: NOT a player kill → leave killedCount alone, just remove it.
    if (actor.state !== 'dying' && actor.state !== 'dead') {
      actor.state = 'dying';
      actor.dyingTimer = GRUNT_DYING_DURATION;
    }
  }

  _beginBurrow(actor) {
    actor._burrowed = true;
    actor.burrowT = 0.6 + this._rng() * 0.5;
    actor.velocity.set(0, 0, 0);
    if (this._fx && typeof this._fx.emergeDust === 'function') {
      this._vBlob.set(actor.position.x, this.terrainSampler(actor.position.x, actor.position.z), actor.position.z);
      this._fx.emergeDust(this._vBlob, 1.0);
    }
    this.audio?.playRoar?.();
  }

  _emergeBurrower(actor, playerPos) {
    actor._burrowed = false;
    actor.burrowT = 0;
    actor.abilityCd = 4 + this._rng() * 3;
    const a = this._rng() * Math.PI * 2;
    const r = 5 + this._rng() * 6;
    let x = playerPos.x + Math.cos(a) * r;
    let z = playerPos.z + Math.sin(a) * r;
    const lim = this.worldHalfSize - 4;
    if (x > lim) x = lim; else if (x < -lim) x = -lim;
    if (z > lim) z = lim; else if (z < -lim) z = -lim;
    actor.position.set(x, this.terrainSampler(x, z), z);
    actor._hiddenW = false;                              // force a re-compose next writer pass
    if (this._fx && typeof this._fx.emergeDust === 'function') {
      this._vBlob.set(x, actor.position.y, z);
      this._fx.emergeDust(this._vBlob, 1.2);
    }
  }

  // ----------------------------------------------------------
  // Mini-boss "Hive Tyrant" — multi-phase, fully telegraphed specials. Always
  // returns true (it owns its movement). Phases escalate by HP fraction.
  // ----------------------------------------------------------
  _miniBossControl(actor, dt, playerPos, onPlayerDamage, dx, dz, dist, distSq, data) {
    const hpMax = actor._hpMax || actor.hp;
    const frac = hpMax > 0 ? actor.hp / hpMax : 1;
    const phase = frac > 0.66 ? 1 : frac > 0.33 ? 2 : 3;
    actor.mbPhase = phase;
    actor.state = 'chase';
    actor.yaw = Math.atan2(dx, dz);

    // Reposition: keep mid-range for casting; phase 3 presses the attack.
    let mv = dist > 22 ? 0.7 : (dist < 12 ? -0.3 : 0.1);
    let sp = data.speed * 0.8 * mv;
    if (phase === 3 && actor.mbState === 0) sp = data.speed * 1.0;
    actor.velocity.x = Math.sin(actor.yaw) * sp;
    actor.velocity.z = Math.cos(actor.yaw) * sp;

    if (actor.mbTimer > 0) actor.mbTimer -= dt;
    if (actor.mbVolleyCd > 0) actor.mbVolleyCd -= dt;   // throttles the ranged volley ~10×
    if (actor.mbState === 0) {                  // idle → pick + telegraph an ability
      if (actor.mbTimer <= 0 && dist < 90) {
        const roll = this._rng();
        let kind;
        if (phase === 1) kind = roll < 0.7 ? 'volley' : 'charge';
        else if (phase === 2) kind = roll < 0.45 ? 'volley' : (roll < 0.8 ? 'summon' : 'charge');
        else kind = roll < 0.4 ? 'volley' : (roll < 0.7 ? 'slam' : (roll < 0.85 ? 'summon' : 'charge'));
        // Ranged volley is throttled (cooldown) AND needs line of sight; a
        // cooling/blocked volley idles this cast cycle — it does NOT convert into
        // an extra melee, so melee cadence (charge/slam) is unchanged.
        if (kind === 'volley' &&
            (actor.mbVolleyCd > 0 ||
             !this._losToPlayer(actor.position.x, actor.position.y + (data.aimOffset || 1) * actor.sizeVar * 1.1, actor.position.z, playerPos))) {
          this._endMiniBossAbility(actor, phase);
          return true;
        }
        if (kind === 'volley') actor.mbVolleyCd = MINIBOSS_VOLLEY_CD;
        actor.mbKind = kind;
        actor.mbState = 1;
        actor.mbTimer = (kind === 'slam' || kind === 'charge') ? 0.7 : 0.55;
        this._miniBossTelegraph(actor, kind);
      }
    } else if (actor.mbState === 1) {           // winding → execute
      if (actor.mbTimer <= 0) { actor.mbState = 2; this._miniBossExecuteBegin(actor, phase); }
    } else {                                    // executing
      this._miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase);
    }
    return true;
  }

  _miniBossTelegraph(actor, kind) {
    if (!this._fx) return;
    const data = SPECIES[actor.species];
    const aim = (data.aimOffset || 1) * actor.sizeVar;
    if ((kind === 'slam' || kind === 'charge') && typeof this._fx.telegraph === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y, actor.position.z);
      this._fx.telegraph(this._vBlob, (data.hitRadius || 1) * actor.sizeVar * 2.4, 0.4, 1.0, 0.45);
    }
    if (typeof this._fx.chargeUp === 'function') {
      this._vBlob.set(actor.position.x, actor.position.y + aim, actor.position.z);
      this._fx.chargeUp(this._vBlob, 1.6 * actor.sizeVar, 0.45, 1.0, 0.4);
    }
    this.audio?.playRoar?.();
  }

  _miniBossExecuteBegin(actor, phase) {
    const kind = actor.mbKind;
    if (kind === 'volley') { actor.mbShots = phase === 3 ? 5 : 3; actor.mbTimer = 0; }
    else if (kind === 'summon') { this._summon(actor); this._endMiniBossAbility(actor, phase); }
    else if (kind === 'slam') { actor.mbTimer = 0; actor.mbShots = 1; }
    else if (kind === 'charge') { actor.mbShots = 1; actor.mbTimer = 0.5; }
  }

  _miniBossExecuteTick(actor, dt, playerPos, onPlayerDamage, dist, phase) {
    const kind = actor.mbKind;
    if (kind === 'volley') {
      if (actor.mbTimer <= 0 && actor.mbShots > 0) {
        this._miniBossVolley(actor, playerPos, phase);
        actor.mbShots--;
        actor.mbTimer = 0.16;                   // inter-pulse cadence
        if (actor.mbShots <= 0) this._endMiniBossAbility(actor, phase);
      }
    } else if (kind === 'charge') {
      const dx = playerPos.x - actor.position.x, dz = playerPos.z - actor.position.z;
      const d = Math.hypot(dx, dz) || 1, inv = 1 / d;
      const rush = SPECIES[actor.species].speed * 2.0;
      actor.velocity.x = dx * inv * rush; actor.velocity.z = dz * inv * rush;
      actor.yaw = Math.atan2(dx, dz);
      if (d < 3.5) {
        if (typeof onPlayerDamage === 'function') { try { onPlayerDamage(SPECIES[actor.species].damage * 1.6); } catch (e) { /* host */ } }
        if (this._fx && typeof this._fx.impactSpark === 'function') { this._vBlob.set(playerPos.x, playerPos.y, playerPos.z); this._vDir.set(0, 1, 0); this._fx.impactSpark(this._vBlob, this._vDir, 'organic', 1.6); }
        this._endMiniBossAbility(actor, phase);
      } else if (actor.mbTimer <= 0) this._endMiniBossAbility(actor, phase);
    } else if (kind === 'slam') {
      const ex = actor.position.x, ez = actor.position.z;
      if (this._fx && typeof this._fx.groundSlam === 'function') {
        this._vBlob.set(ex, this.terrainSampler(ex, ez), ez);
        this._fx.groundSlam(this._vBlob, 3 + 3.6 * actor.sizeVar, 0.5, 1.0, 0.55);
      }
      const dx = playerPos.x - ex, dz = playerPos.z - ez;
      const slamR = 7.5;
      if (dx * dx + dz * dz < slamR * slamR && typeof onPlayerDamage === 'function') {
        try { onPlayerDamage(SPECIES[actor.species].damage * 2.0); } catch (e) { /* host */ }
      }
      this.audio?.playExplosion?.();
      this._endMiniBossAbility(actor, phase);
    } else {
      this._endMiniBossAbility(actor, phase);
    }
  }

  _miniBossVolley(actor, playerPos, phase) {
    if (!this._projectiles) return;
    const data = SPECIES[actor.species];
    const aim = (data.aimOffset || 1) * actor.sizeVar;
    const ox = actor.position.x, oy = actor.position.y + aim * 1.1, oz = actor.position.z;
    const baseYaw = Math.atan2(playerPos.x - ox, playerPos.z - oz);
    const spread = phase === 3 ? 5 : 3;
    const arc = 0.5;
    for (let k = 0; k < spread; k++) {
      const a = baseYaw + (k - (spread - 1) / 2) * (arc / Math.max(1, spread - 1));
      const diry = ((playerPos.y + 1) - oy) * 0.04;
      this._projectiles.spawn(ox, oy, oz, Math.sin(a), diry, Math.cos(a), 38,
        0.7 * actor.sizeVar, 0.5, 1.0, 0.35, data.damage * 0.8, 0.9, { life: 2.8, kind: 1, splash: 1.2 });
    }
    this.audio?.playBeam?.();
  }

  _endMiniBossAbility(actor, phase) {
    actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0;
    actor.mbTimer = (phase === 3 ? 1.2 : phase === 2 ? 1.8 : 2.4) + this._rng() * 0.8;
  }

  // ----------------------------------------------------------
  // Per-ship AI
  // ----------------------------------------------------------
  _tickShip(ship, dt, playerPos, onPlayerDamage) {
    if (ship.flashTimer > 0) ship.flashTimer -= dt;
    if (ship.flinch > 0) { ship.flinch -= dt / FLINCH_TIME; if (ship.flinch < 0) ship.flinch = 0; }
    if (ship.recoil > 0) { ship.recoil -= dt * 3.5; if (ship.recoil < 0) ship.recoil = 0; }
    if (ship.state === 'dead') return;
    if (ship.state === 'dying') {
      ship.dyingTimer -= dt;
      ship.position.y -= dt * 5;        // spiral downward
      ship.yaw  += dt * 4;
      ship.bank += dt * 1.2;
      if (ship.dyingTimer <= 0) {
        ship.state = 'dead';
        this._aliveShips = Math.max(0, this._aliveShips - 1);
        this._spawnShipCorpse(ship);
      }
      // Crashing-ship death trail (HIGH/ULTRA, near): smoke + embers off the wreck.
      if (this._rich && this._fx) {
        const ddx = ship.position.x - this._prevPlayerPos.x, ddz = ship.position.z - this._prevPlayerPos.z;
        if (ddx * ddx + ddz * ddz < this._mid2) this._shipDeathTrail(ship);
      }
      return;
    }

    const data = SHIPS[ship.kind];

    // Cache distance² (horizontal) for LOD in the matrix writer.
    const pdx = ship.position.x - playerPos.x;
    const pdz = ship.position.z - playerPos.z;
    ship._d2 = pdx * pdx + pdz * pdz;

    // Far-entity throttle (same staggered scheme as grunts).
    if (ship._d2 > this._mid2) {
      ship._acc += dt;
      if (this._throttleN > 1 && !ship._hiddenW
          && ((this._frame + ship.instanceIndex) % this._throttleN) !== 0) {
        ship._frozen = true; return;
      }
      dt = ship._acc; ship._acc = 0;
    } else {
      dt += ship._acc; ship._acc = 0;
    }
    ship._frozen = false;

    // Refresh waypoint when reached or timer expires.
    ship.waypointTimer -= dt;
    const distToWP = ship.position.distanceTo(ship.targetPoint);
    if (ship.waypointTimer <= 0 || distToWP < 5) {
      ship.waypointTimer = 4 + this._rng() * 4;
      ship.targetPoint.copy(this._randomShipWaypoint(ship.kind));
    }

    // Steer toward target.
    const dx = ship.targetPoint.x - ship.position.x;
    const dy = ship.targetPoint.y - ship.position.y;
    const dz = ship.targetPoint.z - ship.position.z;
    const d = Math.hypot(dx, dy, dz);
    if (d > 0.1) {
      const inv = 1 / d;
      ship.velocity.x = dx * inv * data.moveSpeed;
      ship.velocity.y = dy * inv * data.moveSpeed * 0.4;
      ship.velocity.z = dz * inv * data.moveSpeed;
    }
    ship.position.x += ship.velocity.x * dt;
    ship.position.y += ship.velocity.y * dt;
    ship.position.z += ship.velocity.z * dt;

    // Enforce altitude band so the ship never touches the ground.
    const ground = this.terrainSampler(ship.position.x, ship.position.z);
    const minY = ground + data.altMin;
    const maxY = ground + data.altMax + 6;
    if (ship.position.y < minY) ship.position.y = minY;
    if (ship.position.y > maxY) ship.position.y = maxY;

    ship.phase += dt;

    // Smoothly rotate to face movement direction; bank into turns.
    const vMag = Math.abs(ship.velocity.x) + Math.abs(ship.velocity.z);
    if (vMag > 0.05) {
      const targetYaw = Math.atan2(ship.velocity.x, ship.velocity.z);
      let da = targetYaw - ship.yaw;
      da = Math.atan2(Math.sin(da), Math.cos(da));
      const k = Math.min(1, dt * 2.5);
      ship.yaw += da * k;
      const bk = Math.min(1, dt * 3);
      ship.bank = ship.bank * (1 - bk) + (-da * 0.5) * bk;   // bank harder into turns
      if (ship.bank > 0.5) ship.bank = 0.5; else if (ship.bank < -0.5) ship.bank = -0.5; // clamp over-bank
    } else {
      ship.bank *= Math.max(0, 1 - dt * 2);
    }

    // Thruster heat trail behind the ship (additive tracer dashes), near + fast.
    if (this._fx && ship._d2 < this._mid2 && vMag > 3) {
      ship.fxTimer -= dt;
      if (ship.fxTimer <= 0) {
        ship.fxTimer = 0.07;
        const vlen = Math.hypot(ship.velocity.x, ship.velocity.z) + 1e-3;
        const ux = ship.velocity.x / vlen, uz = ship.velocity.z / vlen;
        const rear = data.radius * 0.9;
        this._sV1.set(ship.position.x - ux * rear, ship.position.y - 0.3, ship.position.z - uz * rear);
        this._sV2.set(ship.position.x - ux * (rear + 2.6), ship.position.y - 0.3, ship.position.z - uz * (rear + 2.6));
        if (typeof this._fx.motionTrail === 'function') {
          if (ship.kind === SH_DREAD) {
            this._fx.motionTrail(this._sV2, this._sV1, 1.0, 0.47, 0.27, 0.22, 0.16);
            // HIGH/ULTRA: a fiery exhaust ember off the dreadnought's drive cones.
            if (this._rich && typeof this._fx.emberTrail === 'function') {
              this._fx.emberTrail(this._sV1, 1.0, 0.5, 0.22, 0.8);
            }
          } else {
            this._fx.motionTrail(this._sV2, this._sV1, 0.4, 0.8, 1.0, 0.2, 0.16);
          }
        } else {
          this._fx.tracer(this._sV2, this._sV1, ship.kind === SH_DREAD ? 0xff7744 : 0x66ccff);
        }
      }
    }

    // Engage player when in range.
    const ddx = ship.position.x - playerPos.x;
    const ddz = ship.position.z - playerPos.z;
    const ph = Math.hypot(ddx, ddz);
    if (ph < SHIP_FIRE_DIST) {
      ship.fireCooldown -= dt;
      if (ship.fireCooldown <= 0) {
        // Beams must not pass through buildings: only fire with line of sight.
        if (this._losToPlayer(ship.position.x, ship.position.y - 1.0, ship.position.z, playerPos)) {
          ship.fireCooldown = (1 / data.fireRate) * RANGED_FIRE_MUL;   // ~10× rarer
          this._fireBeam(ship, playerPos, onPlayerDamage);
        } else {
          ship.fireCooldown = LOS_RETRY;                                // blocked by cover; recheck soon
        }
      }
    } else if (ship.fireCooldown > 0) {
      ship.fireCooldown -= dt;
    }
  }

  // ----------------------------------------------------------
  // Ship beam — pooled meshes (no per-shot allocation/GPU-buffer churn)
  //
  // One UNIT-height (len=1) open cylinder per ship kind is built once; each beam
  // reuses it and is scaled to the actual length each fire (so the radii — and
  // thus the saucer/dread beam taper — are preserved exactly). A small pool of
  // reusable meshes (one additive material each, so per-beam opacity fades
  // independently) is acquired on fire and returned on expiry instead of being
  // created + disposed. Visually identical to the previous per-shot build.
  // ----------------------------------------------------------
  _buildBeamPool() {
    this._beamGeom = {};
    for (const kind of [SH_SCOUT, SH_DREAD]) {
      const d = SHIPS[kind];
      this._beamGeom[kind] = new THREE.CylinderGeometry(d.beamTop, d.beamBot, 1, 8, 1, true);
    }
    this._beamPool = [];
    for (let i = 0; i < MAX_BEAMS; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: 0xffffff,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(this._beamGeom[SH_SCOUT], mat);
      mesh.renderOrder = 5;
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.scene.add(mesh);
      this._beamPool.push(mesh);
    }
  }

  // ----------------------------------------------------------
  // Ship beam — visual + approximate hit test
  // ----------------------------------------------------------
  _fireBeam(ship, playerPos, onPlayerDamage) {
    if (this._beams.length >= MAX_BEAMS) return; // hard cap; skip until one fades
    const data = SHIPS[ship.kind];
    ship.recoil = 1;                              // hull kicks up/back as the cannon discharges
    if (this.audio && typeof this.audio.playBeam === 'function') this.audio.playBeam();

    // Lead aim using observed player velocity, plus a small accuracy scatter
    // so a stationary target doesn't take 100% of incoming fire.
    const leadTime = 0.30 + this._rng() * 0.35;
    const accuracy = ship.kind === SH_DREAD ? 0.70 : 0.55;
    const scatterRange = ship.kind === SH_DREAD ? 4.5 : 3.5;
    const sx = (this._rng() - 0.5) * 2 * scatterRange * (1 - accuracy);
    const sz = (this._rng() - 0.5) * 2 * scatterRange * (1 - accuracy);
    const tx = playerPos.x + this._playerVel.x * leadTime + sx;
    const tz = playerPos.z + this._playerVel.z * leadTime + sz;
    const ty = this.terrainSampler(tx, tz);

    // "Ray-vs-player approximate test" — horizontal distance from beam impact
    // point to the player's real-time position.
    const horiz = Math.hypot(playerPos.x - tx, playerPos.z - tz);
    if (horiz < BEAM_HIT_RADIUS && typeof onPlayerDamage === 'function') {
      onPlayerDamage(data.damage);
    }

    // Visual: tapered additive cylinder from just below the ship down to
    // ground level at the impact point.
    const sx0 = ship.position.x;
    const sy0 = ship.position.y - 1.0;
    const sz0 = ship.position.z;
    const ex0 = tx;
    const ey0 = ty + 0.4;
    const ez0 = tz;
    const len = Math.hypot(ex0 - sx0, ey0 - sy0, ez0 - sz0);
    if (len < 0.5) return;

    // Acquire a pooled beam mesh: a unit cylinder (kind-specific radii) scaled to
    // the beam length — no per-shot geometry/material allocation or GPU-buffer
    // churn. Active beams are capped at MAX_BEAMS and the pool holds exactly that
    // many, so a free mesh is always available once the cap check above passed.
    const mesh = this._beamPool.pop();
    if (!mesh) return;
    mesh.geometry = this._beamGeom[ship.kind];
    mesh.material.color.set(data.beamColor);
    mesh.material.opacity = 0.92;
    mesh.position.set((sx0 + ex0) * 0.5, (sy0 + ey0) * 0.5, (sz0 + ez0) * 0.5);
    this._sV1.set(ex0 - sx0, ey0 - sy0, ez0 - sz0).normalize();
    mesh.quaternion.setFromUnitVectors(this._yAxis, this._sV1);
    mesh.scale.set(1, len, 1);
    mesh.visible = true;

    // Beam ground-impact flash where it lands (readability + punch). Near only +
    // budget-gated inside effects.js, so the cost stays bounded under heavy fire.
    if (this._fx && typeof this._fx.impactSpark === 'function') {
      const idx0 = ex0 - this._prevPlayerPos.x, idz0 = ez0 - this._prevPlayerPos.z;
      if (idx0 * idx0 + idz0 * idz0 < 120 * 120) {
        this._vBlob.set(ex0, ey0, ez0);
        this._vDir.set(0, 1, 0);
        this._fx.impactSpark(this._vBlob, this._vDir, 'energy', ship.kind === SH_DREAD ? 1.3 : 0.8);
      }
    }

    this._beams.push({ mesh, life: BEAM_LIFE, maxLife: BEAM_LIFE });
  }

  _tickBeams(dt) {
    for (let i = this._beams.length - 1; i >= 0; i--) {
      const b = this._beams[i];
      b.life -= dt;
      const k = Math.max(0, b.life / b.maxLife);
      b.mesh.material.opacity = k * 0.92;
      if (b.life <= 0) {
        b.mesh.visible = false;          // recycle: hide + return to the pool
        this._beamPool.push(b.mesh);
        this._beams.splice(i, 1);
      }
    }
  }

  // ----------------------------------------------------------
  // Death explosion (additive sphere that puffs out and fades)
  // ----------------------------------------------------------
  _spawnExplosion(position, baseRadius) {
    const geom = new THREE.SphereGeometry(0.6, 10, 8);
    const mat = new THREE.MeshBasicMaterial({
      color: 0xffaa44,
      transparent: true,
      opacity: 1,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geom, mat);
    mesh.position.copy(position);
    mesh.renderOrder = 5;
    mesh.frustumCulled = false;
    this.scene.add(mesh);
    this._explosions.push({ mesh, life: EXPLOSION_LIFE, maxLife: EXPLOSION_LIFE, baseRadius });
  }

  _tickExplosions(dt) {
    for (let i = this._explosions.length - 1; i >= 0; i--) {
      const ex = this._explosions[i];
      ex.life -= dt;
      const u = 1 - ex.life / ex.maxLife;          // 0 → 1
      const s = 0.5 + u * (ex.baseRadius + 1);
      ex.mesh.scale.set(s, s, s);
      ex.mesh.material.opacity = Math.max(0, 1 - u) * 0.95;
      if (ex.life <= 0) {
        this.scene.remove(ex.mesh);
        ex.mesh.geometry.dispose();
        ex.mesh.material.dispose();
        this._explosions.splice(i, 1);
      }
    }
  }

  // ----------------------------------------------------------
  // Matrix writeback to all InstancedMesh slots
  // ----------------------------------------------------------
  _writeAllMatrices() {
    // Per-frame upload gating: clear dirty flags; the per-species/ship writers set
    // them only when they actually write, so fully-culled groups cost zero upload.
    this._dGrey = false; this._dWarlord = false; this._dCrawler = false;
    this._dScout = false; this._dDread = false; this._dBlob = false;

    const actors = this._actors;
    for (let i = 0; i < actors.length; i++) this._writeActorMatrix(actors[i]);

    if (this._dGrey && this._greyBody) {
      this._greyBody.instanceMatrix.needsUpdate = true;
      this._greyHead.instanceMatrix.needsUpdate = true;
      this._greyEyes.instanceMatrix.needsUpdate = true;
      this._greyLegL.instanceMatrix.needsUpdate = true;
      this._greyLegR.instanceMatrix.needsUpdate = true;
      this._greyArmL.instanceMatrix.needsUpdate = true;
      this._greyArmR.instanceMatrix.needsUpdate = true;
      if (this._greyFlash) this._greyFlash.needsUpdate = true;
    }
    if (this._dWarlord && this._warlordBody) {
      this._warlordBody.instanceMatrix.needsUpdate      = true;
      this._warlordHead.instanceMatrix.needsUpdate      = true;
      this._warlordEyes.instanceMatrix.needsUpdate      = true;
      this._warlordPauldrons.instanceMatrix.needsUpdate = true;
      this._warlordCore.instanceMatrix.needsUpdate      = true;
      this._warlordLegL.instanceMatrix.needsUpdate      = true;
      this._warlordLegR.instanceMatrix.needsUpdate      = true;
      this._warlordArmL.instanceMatrix.needsUpdate      = true;
      this._warlordArmR.instanceMatrix.needsUpdate      = true;
      if (this._warlordFlash) this._warlordFlash.needsUpdate = true;
    }
    if (this._dCrawler && this._crawlerBody) {
      this._crawlerBody.instanceMatrix.needsUpdate    = true;
      this._crawlerArch.instanceMatrix.needsUpdate    = true;
      this._crawlerStripes.instanceMatrix.needsUpdate = true;
      this._crawlerLegsA.instanceMatrix.needsUpdate   = true;
      this._crawlerLegsB.instanceMatrix.needsUpdate   = true;
      if (this._crawlerFlash) this._crawlerFlash.needsUpdate = true;
    }

    const ships = this._ships;
    for (let i = 0; i < ships.length; i++) this._writeShipMatrix(ships[i]);

    if (this._dScout && this._scoutDisc) {
      this._scoutDisc.instanceMatrix.needsUpdate = true;
      this._scoutDome.instanceMatrix.needsUpdate = true;
      this._scoutRing.instanceMatrix.needsUpdate = true;
      this._scoutEngine.instanceMatrix.needsUpdate = true;
      if (this._scoutFlash) this._scoutFlash.needsUpdate = true;
    }
    if (this._dDread && this._dreadBody) {
      this._dreadBody.instanceMatrix.needsUpdate  = true;
      this._dreadWings.instanceMatrix.needsUpdate = true;
      this._dreadCore.instanceMatrix.needsUpdate  = true;
      this._dreadEngines.instanceMatrix.needsUpdate = true;
      if (this._dreadFlash) this._dreadFlash.needsUpdate = true;
    }

    if (this._blobOn && this._blobMesh && this._dBlob) this._blobMesh.instanceMatrix.needsUpdate = true;
  }

  // Write core matrix + detail matrix (detail meshes are the small emissive
  // accents that get dropped at mid-LOD).
  // coreMat = body transform; detailMat = emissive accents (zeroed at mid-LOD);
  // headMat = neck-tracked head; legL/legR/armL/armR = articulated limb matrices
  // (for crawlers legL/legR are the two leg tripods). Any limb arg left null falls
  // back to coreMat → the limb renders in its baked rest pose (mid-LOD / hidden).
  _setActorMatrices(actor, coreMat, detailMat, headMat, legL, legR, armL, armR) {
    const idx = actor.instanceIndex;
    const hm = headMat || coreMat;     // tracked head matrix (falls back to body)
    const lL = legL || coreMat, lR = legR || coreMat, aL = armL || coreMat, aR = armR || coreMat;
    if (actor.species === SP_GREY) {
      this._dGrey = true;
      this._greyBody.setMatrixAt(idx, coreMat);
      this._greyHead.setMatrixAt(idx, hm);
      this._greyEyes.setMatrixAt(idx, hm);
      this._greyLegL.setMatrixAt(idx, lL);
      this._greyLegR.setMatrixAt(idx, lR);
      this._greyArmL.setMatrixAt(idx, aL);
      this._greyArmR.setMatrixAt(idx, aR);
    } else if (actor.species === SP_WARLORD) {
      this._dWarlord = true;
      this._warlordBody.setMatrixAt(idx, coreMat);
      this._warlordHead.setMatrixAt(idx, hm);
      this._warlordEyes.setMatrixAt(idx, hm);
      this._warlordPauldrons.setMatrixAt(idx, coreMat);
      this._warlordCore.setMatrixAt(idx, detailMat);
      this._warlordLegL.setMatrixAt(idx, lL);
      this._warlordLegR.setMatrixAt(idx, lR);
      this._warlordArmL.setMatrixAt(idx, aL);
      this._warlordArmR.setMatrixAt(idx, aR);
    } else {
      this._dCrawler = true;
      this._crawlerBody.setMatrixAt(idx, coreMat);
      this._crawlerArch.setMatrixAt(idx, coreMat);
      this._crawlerStripes.setMatrixAt(idx, detailMat);
      this._crawlerLegsA.setMatrixAt(idx, lL);
      this._crawlerLegsB.setMatrixAt(idx, lR);
    }
  }

  _writeActorMatrix(actor) {
    const dead  = actor.state === 'dead';
    const dying = actor.state === 'dying';
    // Capture peak HP at full health (spawn/revive/promote compose at full HP) so
    // the wounded-ichor + boss "enrage" tell can key off an HP fraction later.
    if (!dead && !dying && actor.hp > (actor._hpMax || 0)) actor._hpMax = actor.hp;

    // Hide if dead or beyond cullDist — write zero once, then skip.
    const hide = dead || actor._burrowed || (!dying && actor._d2 > this._cull2);   // burrowed = sunk + hidden
    if (hide) {
      if (actor._hiddenW) return;
      this._setActorMatrices(actor, this._zeroMat, this._zeroMat);
      this._zeroBlob(actor._blobIndex);
      actor._hiddenW = true;
      if (actor._eliteSlot >= 0) this._releaseElite(actor);
      return;
    }
    if (actor._frozen && !dying && !actor._hiddenW) return;   // throttled far: keep matrix
    actor._hiddenW = false;

    const scaleVal = dying ? Math.max(0, actor.dyingTimer / GRUNT_DYING_DURATION) : 1;
    const data = SPECIES[actor.species];
    const detail = dying || actor._d2 <= this._mid2;
    const near = actor._d2 <= this._full2;

    // Speed fraction (0..1) drives gait cadence amplitude, bob depth + forward
    // hunch so a sprinter reads differently from a menacing idle.
    const spd01 = (!dying && data.speed > 0) ? Math.min(1, actor.gsp / (data.speed * 0.82)) : 0;
    let yaw = actor.yaw;
    let bobY = dying ? 0 : Math.sin(actor.phase) * data.bob * (0.55 + spd01 * 0.95);
    let sink = 0;
    let pitchDie = 0;
    let offX = 0, offZ = 0;
    let breatheScl = 0;
    let deathRoll = 0;
    let roll = 0, pitchLean = 0;
    let armStrike = 0, attackPitch = 0, hurtPitch = 0;   // attack claw-swing + lunge pitch + hit-recoil rock
    if (dying) {
      // Dramatic collapse → resting corpse pose: eased topple + early knee-buckle
      // + a sideways lurch that settles back flat (keeps the corpse handoff seamless).
      const dp = 1 - scaleVal;
      pitchDie = (dp * dp) * 1.0;                       // ease-in topple
      sink = (dp * (2 - dp)) * 0.13;                    // ease-out settle
      deathRoll = Math.sin(dp * Math.PI) * 0.18 * ((actor.instanceIndex & 1) ? 1 : -1);
    } else if (near) {
      yaw += Math.sin(this._time * 1.3 + actor.swayPhase) * 0.05;   // idle sway (near only)
      bobY += Math.sin(this._time * 1.8 + actor.swayPhase) * 0.03;  // breathing (vertical)
      breatheScl = Math.sin(this._time * 1.7 + actor.swayPhase) * 0.012;  // breathing (chest swell)
      // Bank into turns + a faint menacing forward hunch that deepens at a run.
      roll = actor.lean < -0.45 ? -0.45 : actor.lean > 0.45 ? 0.45 : actor.lean;
      pitchLean = actor.species === SP_CRAWLER ? spd01 * 0.04 : (0.05 + spd01 * 0.12);
      // --- STEP-SYNCED secondary motion (gait realism; near only, zero-alloc) ---
      const ph = actor.phase;
      if (GAIT[actor.species].biped) {
        bobY += Math.sin(ph * 2) * data.bob * 0.35 * spd01;        // torso double-bounce (settles on each plant)
        roll += Math.sin(ph) * (0.035 + spd01 * 0.06);            // weight-shift hip roll, foot to foot
        pitchLean += Math.cos(ph * 2) * 0.022 * spd01;            // chest rocks with the stride
      } else {
        bobY += Math.sin(ph * 2) * 0.022 * (0.4 + spd01);        // crawler abdomen pump
        yaw += Math.sin(ph) * 0.05 * spd01;                       // side-to-side scuttle weave
        pitchLean += Math.sin(ph * 2 + 1.0) * 0.03 * spd01;       // abdomen flex
      }
    }
    if (!dying) {
      if (actor.flinch > 0) {                          // hit stagger
        const f = actor.flinch * 0.3;
        offX += actor.flinchX * f; offZ += actor.flinchZ * f;
        hurtPitch = -actor.flinch * 0.16;              // rock back from the impact (eases out with flinch)
      }
      if (actor.attackTimer > 0) {                     // attack wind-up → strike → recover
        const cc = Math.max(0, Math.min(1, 1 - actor.attackTimer / 0.3));
        let la;
        if (cc < 0.35) la = -Math.sin(cc / 0.35 * Math.PI) * 0.4;   // wind up (lean back)
        else la = Math.sin((cc - 0.35) / 0.65 * Math.PI);           // strike + recover
        const ld = 0.6 * la;
        offX += Math.sin(actor.yaw) * ld; offZ += Math.cos(actor.yaw) * ld;
        // Claw/limb STRIKE: cock back then slam forward, returning to rest at the
        // end of the window (so it blends cleanly with the walk swing — no pop).
        // Crawlers have no arms → the lunge reads as a harder head/mandible dip.
        if (cc < 0.35) { armStrike = -Math.sin(cc / 0.35 * Math.PI) * 0.7; attackPitch = Math.sin(cc / 0.35 * Math.PI) * -0.12; }
        else { armStrike = Math.sin((cc - 0.35) / 0.65 * Math.PI) * 1.3; attackPitch = Math.sin((cc - 0.35) / 0.65 * Math.PI) * (actor.species === SP_CRAWLER ? 0.28 : 0.16); }
      }
    }

    const fsXZ = actor.sizeVar * actor.propW * (1 + breatheScl * 0.5);         // keep footprint (breathes near)
    const fsY  = actor.sizeVar * actor.propH * (dying ? (0.5 + 0.5 * scaleVal) : (1 + breatheScl));  // flatten as it dies
    this._sV1.set(actor.position.x + offX, actor.position.y + bobY - sink, actor.position.z + offZ);
    if (dying) { this._sE.set(pitchDie, yaw, deathRoll, 'YXZ'); this._sQ.setFromEuler(this._sE); }
    else if (near) { this._sE.set(pitchLean + attackPitch + hurtPitch, yaw, roll, 'YXZ'); this._sQ.setFromEuler(this._sE); }   // lean/bank + strike-lunge + hit-recoil (near)
    else { this._sQ.setFromAxisAngle(this._yAxis, yaw); }                                            // cheap (far)
    this._sS.set(fsXZ, fsY, fsXZ);
    this._sM.compose(this._sV1, this._sQ, this._sS);

    // Head tracking (grey / warlord heads are separate meshes; pivot at the neck).
    let headMat = null;
    if (!dying && data.neckY > 0 && (actor.headYaw > 0.01 || actor.headYaw < -0.01 || actor.headPitch > 0.01 || actor.headPitch < -0.01)) {
      this._sE.set(actor.headPitch, actor.headYaw, 0, 'YXZ');
      this._sQ.setFromEuler(this._sE);                 // reuse _sQ (body already composed)
      this._sV2.set(0, data.neckY, 0);
      this._sV3.copy(this._sV2).applyQuaternion(this._sQ);
      this._sV2.sub(this._sV3);                         // translation = neck - R*neck
      this._sMPiv.compose(this._sV2, this._sQ, this._one);
      this._sMHead.multiplyMatrices(this._sM, this._sMPiv);
      headMat = this._sMHead;
    }

    // Articulated limbs (near + living only): bipeds swing legs about the hip with
    // a contralateral arm counter-swing (arms HIGH/ULTRA-gated); crawlers shuffle
    // two alternating leg tripods (lift on the swing half, plant + drag on the
    // stance half → minimal foot-slide). Mid-LOD / dying leave limbs null → they
    // render in their baked rest pose. All pivots reuse pre-allocated scratch.
    let legL = null, legR = null, armL = null, armR = null;
    if (near && !dying) {
      const g = GAIT[actor.species];
      const ph = actor.phase;
      if (g.biped) {
        const sw = g.legAmp * spd01 * Math.sin(ph);
        // Foot-plant: each foot LIFTS through its swing (around the neutral pass)
        // and PLANTS through the rearward stance sweep → real ground contact, not
        // a sliding pendulum. Lift grows with speed; opposite legs are 180° apart.
        const cph = Math.cos(ph), liftAmt = (0.035 + 0.05 * spd01) * spd01;
        const liftL = (cph > 0 ? cph : 0) * liftAmt, liftR = (cph < 0 ? -cph : 0) * liftAmt;
        this._limbPivot(this._mLegL, this._sM, -g.hipX, g.hipY, 0,  sw, 0, liftL);
        this._limbPivot(this._mLegR, this._sM,  g.hipX, g.hipY, 0, -sw, 0, liftR);
        legL = this._mLegL; legR = this._mLegR;
        // Arms: contralateral counter-swing on HIGH/ULTRA, PLUS a claw strike on
        // any tier mid-attack (so even MEDIUM melee reads as a real swipe). Both
        // contributions return to rest at their window's end → seamless blend.
        let awL = 0, awR = 0, doArms = false;
        if (this._rich) { const aw = g.armAmp * spd01 * Math.sin(ph + Math.PI); awL = aw; awR = -aw; doArms = true; }
        if (armStrike !== 0) { awL += armStrike; awR += armStrike; doArms = true; }
        if (doArms) {
          this._limbPivot(this._mArmL, this._sM, -g.shX, g.shY, 0, awL, 0);
          this._limbPivot(this._mArmR, this._sM,  g.shX, g.shY, 0, awR, 0);
          armL = this._mArmL; armR = this._mArmR;
        }
      } else {
        const s = Math.sin(ph), c = Math.cos(ph), drv = (0.25 + spd01) * g.lift, st = c * g.stride * spd01;
        this._limbShift(this._mLegL, this._sM, 0, (s > 0 ?  s : 0) * drv, -st);
        this._limbShift(this._mLegR, this._sM, 0, (s < 0 ? -s : 0) * drv,  st);
        legL = this._mLegL; legR = this._mLegR;
      }
    }

    this._setActorMatrices(actor, this._sM, detail ? this._sM : this._zeroMat, headMat, legL, legR, armL, armR);

    // Per-instance damage flash.
    const fa = actor.species === SP_GREY ? this._greyFlash
      : actor.species === SP_WARLORD ? this._warlordFlash : this._crawlerFlash;
    if (fa) {
      let fv = actor.flashTimer > 0 ? (actor.flashTimer / FLASH_TIME) * actor.flashMag : 0;
      if (actor.boss) {                        // Mega-Warlord: fierce searing aura
        const glow = 0.52 + 0.18 * Math.sin(this._time * 4 + actor.swayPhase);
        if (glow > fv) fv = glow;
      } else if (actor.elite) {                // Warlord Champion: pulsing emissive markings
        const glow = 0.3 + 0.14 * Math.sin(this._time * 3 + actor.swayPhase);
        if (glow > fv) fv = glow;
      }
      fa.setX(actor.instanceIndex, fv);
    }

    if (actor.elite || actor.boss || actor.miniBoss) {
      this._eliteMarker(actor);
      if (near) { this._eliteTrail(actor); if (actor.boss || actor.miniBoss) this._bossSmolder(actor); }
    } else if (this._rich && near && !dying && actor.species === SP_CRAWLER) {
      this._crawlerTrail(actor);                 // bioluminescent scuttle trail (HIGH/ULTRA)
    }
    // Wounded battle-damage: badly-hurt grunts leak ichor up close (HIGH/ULTRA,
    // rate-limited + budget-gated; reuses the pooled smoke → no new draw call).
    if (this._rich && near && !dying) this._woundIchor(actor);

    if (this._blobOn) {
      if (actor._d2 <= this._blob2) {
        const foot = (data.hitRadius || data.radius + 0.6) * 1.7 * scaleVal * actor.sizeVar;
        this._composeBlob(actor._blobIndex, actor.position.x, actor.position.z, actor.position.y, foot);
      } else {
        this._zeroBlob(actor._blobIndex);
      }
    }
  }

  _setShipMatrices(ship, coreMat, detailMat) {
    const idx = ship.instanceIndex;
    if (ship.kind === SH_SCOUT) {
      this._dScout = true;
      this._scoutDisc.setMatrixAt(idx, coreMat);
      this._scoutDome.setMatrixAt(idx, coreMat);
      this._scoutRing.setMatrixAt(idx, detailMat);
      this._scoutEngine.setMatrixAt(idx, detailMat);
    } else {
      this._dDread = true;
      this._dreadBody.setMatrixAt(idx, coreMat);
      this._dreadWings.setMatrixAt(idx, coreMat);
      this._dreadCore.setMatrixAt(idx, detailMat);
      this._dreadEngines.setMatrixAt(idx, detailMat);
    }
  }

  _writeShipMatrix(ship) {
    const dead  = ship.state === 'dead';
    const dying = ship.state === 'dying';
    // Peak HP capture (for the wounded-hull smoke threshold below).
    if (!dead && !dying && ship.hp > (ship._hpMax || 0)) ship._hpMax = ship.hp;

    const hide = dead || (!dying && ship._d2 > this._cull2);
    if (hide) {
      if (ship._hiddenW) return;
      this._setShipMatrices(ship, this._zeroMat, this._zeroMat);
      this._zeroBlob(ship._blobIndex);
      ship._hiddenW = true;
      return;
    }
    if (ship._frozen && !dying && !ship._hiddenW) return;   // throttled far: keep matrix
    ship._hiddenW = false;

    const scaleVal = dying ? Math.max(0, ship.dyingTimer / SHIP_DYING_DURATION) : 1;
    const idxP = ship.instanceIndex * 0.7;
    const rec = dying ? 0 : ship.recoil;   // 1→0 weapon-fire kick
    // Layered anti-grav hover: three slow sine rates so the float never reads as a
    // rigid lock-step bob, plus a faint lateral drift sway (no rigid sliding). The
    // cannon recoil bumps the whole hull up a touch as it fires.
    let bobY = Math.sin(ship.phase * 1.2 + idxP) * 0.34
             + Math.sin(ship.phase * 0.47 + idxP * 1.7) * 0.16
             + Math.sin(ship.phase * 0.91 + idxP * 0.6) * 0.07;
    bobY += rec * 0.18;
    const swayX = dying ? 0 : Math.sin(ship.phase * 0.6 + idxP) * 0.12;
    const swayZ = dying ? 0 : Math.cos(ship.phase * 0.52 + idxP * 1.3) * 0.12;

    let offX = swayX, offZ = swayZ;
    if (!dying && ship.flinch > 0) {       // hit shudder
      const f = ship.flinch * 0.4;
      offX += ship.flinchX * f; offZ += ship.flinchZ * f;
    }
    if (rec > 0) {                         // recoil shoves the hull back along its facing
      offX -= Math.sin(ship.yaw) * rec * 0.16;
      offZ -= Math.cos(ship.yaw) * rec * 0.16;
    }

    // Attitude: nose pitches with climb/dive rate + a slow idle nod + a sharp
    // nose-up recoil kick on fire; bank tracks turns (set in _tickShip) and now
    // also leans into lateral drift with a faint idle wobble; a faint yaw weave
    // keeps the hover organic. All held flat while spiralling to a crash.
    let pitch = 0;
    let bankA = ship.bank;
    let yawA = ship.yaw;
    if (!dying) {
      pitch = -ship.velocity.y * 0.025 + Math.sin(ship.phase * 0.7 + idxP) * 0.02 - rec * 0.18;
      if (pitch > 0.35) pitch = 0.35; else if (pitch < -0.35) pitch = -0.35;
      // Bank into the strafe: lateral velocity component (ship-right · velocity).
      const latv = ship.velocity.x * Math.cos(ship.yaw) - ship.velocity.z * Math.sin(ship.yaw);
      bankA += -latv * 0.012 + Math.sin(ship.phase * 0.8 + idxP * 1.5) * 0.045;   // strafe lean + idle roll wobble
      if (bankA > 0.6) bankA = 0.6; else if (bankA < -0.6) bankA = -0.6;
      yawA += Math.sin(ship.phase * 0.33 + idxP) * 0.02;                          // subtle heading weave
    }

    const fsXZ = scaleVal * ship.sizeVar * ship.propW;
    const fsY  = scaleVal * ship.sizeVar * ship.propH;
    this._sV1.set(ship.position.x + offX, ship.position.y + bobY, ship.position.z + offZ);
    // YXZ: yaw first, then pitch, then bank around Z — classic aircraft feel.
    this._sE.set(pitch, yawA, bankA, 'YXZ');
    this._sQ.setFromEuler(this._sE);
    this._sS.set(fsXZ, fsY, fsXZ);
    this._sM.compose(this._sV1, this._sQ, this._sS);

    const detail = dying || ship._d2 <= this._mid2;
    this._setShipMatrices(ship, this._sM, detail ? this._sM : this._zeroMat);

    const fa = ship.kind === SH_SCOUT ? this._scoutFlash : this._dreadFlash;
    if (fa) fa.setX(ship.instanceIndex, ship.flashTimer > 0 ? (ship.flashTimer / FLASH_TIME) * ship.flashMag : 0);

    if (this._blobOn) {
      if (ship._d2 <= this._blob2) {
        const data = SHIPS[ship.kind];
        const gy = this.terrainSampler(ship.position.x, ship.position.z);
        const alt = ship.position.y - gy;
        const foot = (data.radius * 0.95 * scaleVal) / (1 + (alt > 0 ? alt : 0) * 0.03);  // smaller/fainter when high
        this._composeBlob(ship._blobIndex, ship.position.x, ship.position.z, gy, foot);
      } else {
        this._zeroBlob(ship._blobIndex);
      }
    }

    // Wounded hull: a badly-damaged ship trails dark smoke before it goes down
    // (HIGH/ULTRA, near; pooled smoke → no new draw call; rate-limited). Scratch
    // (_sV2) is free here — the blob compose above uses the _sX matrix set.
    if (this._rich && !dying && this._fx && ship._d2 <= this._full2 && typeof this._fx.smokeWisp === 'function') {
      const hpMax = ship._hpMax || SHIPS[ship.kind].hp;
      if (ship.hp < hpMax * 0.34 && ((this._frame + ship.instanceIndex) % 6) === 0) {
        const rad = SHIPS[ship.kind].radius * 0.4 * ship.sizeVar;
        this._sV2.set(ship.position.x + (Math.random() - 0.5) * rad, ship.position.y - 0.25, ship.position.z + (Math.random() - 0.5) * rad);
        this._fx.smokeWisp(this._sV2, 0.13, 0.12, 0.12, 0.9 * ship.sizeVar, 0.5);
      }
    }
  }

  // ==========================================================
  // Public API
  // ==========================================================

  /**
   * Hitscan against every alive grunt and ship. Caller supplies a ray
   * (origin + normalized direction). Returns the closest hit within
   * maxDist (or { hit:false } on a clean miss).
   */
  damageNearest(origin, direction, damage, maxDist = 240) {
    let nearest = null;
    let nearestT = maxDist;
    const targets = this._targets;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      if (!t.alive) continue;
      const r = t.radius;
      this._oc.subVectors(origin, t.position);
      const b = this._oc.dot(direction);
      const c = this._oc.lengthSq() - r * r;
      const disc = b * b - c;
      if (disc < 0) continue;
      const s = Math.sqrt(disc);
      let tt = -b - s;
      if (tt < 0) tt = -b + s;
      if (tt < 0) continue;
      if (tt < nearestT) {
        nearestT = tt;
        nearest = t;
      }
    }
    if (!nearest) return { hit: false, killed: false };

    const hitPoint = new THREE.Vector3()
      .copy(origin)
      .addScaledVector(direction, nearestT);
    const entity = nearest._entity;
    const killed = this._applyDamageTo(entity, damage, hitPoint);
    return { hit: true, entity, killed, hitPoint };
  }

  /**
   * Stable sphere-target list for the Weapon module. The returned array is
   * the same array reference every call; `position` is live and `alive` is
   * refreshed once per update().
   */
  getTargets() {
    return this._targets;
  }

  get aliveCount() { return this._aliveGrunts + this._aliveShips; }
  get killedCount() { return this._killedCount; }
  get bossKilledCount()  { return this._bossKilledCount; }
  get eliteKilledCount() { return this._eliteKilledCount; }
  get totalCount()  { return this.gruntCount + this.shipCount; }

  /**
   * Wave respawn: revives up to `extraGrunts` dead grunts at the perimeter
   * and up to `extraShips` dead ships scattered across the sky. Capped by
   * the number of dead slots currently in the pool.
   */
  // Promote dead grunts into Mega-Warlord bosses until the live boss count is
  // back at BOSS_MAX (top-up), or no dead candidate remains. Each promotion
  // re-uses a dead actor (prefer a Warlord), so the total headcount is unchanged.
  _maybeSpawnBoss() {
    if (this._waveCount % BOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._bosses.length < this._bossMax && promoted < this._bossPerWave) {
      let any = null, warlord = null;
      for (const a of this._actors) {
        if (a.state !== 'dead') continue;     // dead boss husks (boss=true) are recyclable, like the original
        if (!any) any = a;
        if (a.species === SP_WARLORD) { warlord = a; break; }
      }
      const cand = warlord || any;
      if (!cand) break;                        // no dead slot available → stop topping up
      const sp = this._perimeterGruntSpawn();
      cand.position.set(sp.x, this.terrainSampler(sp.x, sp.z), sp.z);
      cand.velocity.set(0, 0, 0);
      cand.yaw = this._rng() * Math.PI * 2;
      cand.state = 'wander'; cand.phase = this._rng() * Math.PI * 2;
      cand.attackCooldown = 0; cand.wanderTimer = this._rng() * 2; cand.dyingTimer = 0;
      cand._frozen = false; cand._hiddenW = false;
      this._aliveGrunts++;
      this._promoteBoss(cand);                 // pushes cand into this._bosses
      this._spawnEntrance(cand, true);
      promoted++;
    }
  }

  _promoteBoss(actor) {
    actor.boss = true;
    actor.elite = true;
    actor.role = ROLE_NONE;                       // boss uses the melee chase (like robots/dinos + the mini-boss); a carved summoner-warlord must not keep kiting/summoning
    actor.eliteDmgMul = BOSS_DMG_MUL;
    actor.sizeVar = BOSS_SCALE;
    actor.hp = SPECIES[actor.species].hp * BOSS_HP_MUL;   // fixed boss HP (not wave-scaled)
    actor._hpMax = actor.hp;                               // enrage-aura HP fraction keys off this
    if (this._bosses.indexOf(actor) < 0) this._bosses.push(actor);   // track as a live boss
    // The target hit-sphere is baked at build time → resize radius + lifted center.
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      if (t._entity === actor) {
        const spec = SPECIES[actor.species];
        const aimOffset = spec.aimOffset != null ? spec.aimOffset : (spec.bodyHeight || 1.5) * 0.5;
        const hr = spec.hitRadius != null ? spec.hitRadius : (spec.radius + 0.6);
        t.radius = hr * actor.sizeVar;
        t._aimOffset = aimOffset * actor.sizeVar;
        break;
      }
    }
    this._setBossColor(actor);
    if (this.audio && typeof this.audio.playRoar === 'function') this.audio.playRoar();
  }

  // Paint every tinted body mesh of a unit (all the split limb meshes included)
  // a single colour + flag their instanceColor dirty. Shared by the boss + mini-
  // boss promotions so a promoted unit recolours head-to-toe with no leftover
  // base-tint limbs.
  _paintUnit(actor, c) {
    const idx = actor.instanceIndex;
    let ms;
    if (actor.species === SP_GREY) ms = [this._greyBody, this._greyHead, this._greyLegL, this._greyLegR, this._greyArmL, this._greyArmR];
    else if (actor.species === SP_WARLORD) ms = [this._warlordBody, this._warlordHead, this._warlordPauldrons, this._warlordLegL, this._warlordLegR, this._warlordArmL, this._warlordArmR];
    else ms = [this._crawlerBody, this._crawlerArch, this._crawlerLegsA, this._crawlerLegsB];
    for (const m of ms) { if (m) { m.setColorAt(idx, c); if (m.instanceColor) m.instanceColor.needsUpdate = true; } }
  }

  _setBossColor(actor) {
    const c = new THREE.Color(0.95, 0.25, 1.0);   // searing magenta-violet
    actor.cr = c.r; actor.cg = c.g; actor.cb = c.b;   // keep the corpse tint in sync with the boss paint
    this._paintUnit(actor, c);
  }

  // Promote a Crawler into a multi-phase "Hive Tyrant" mini-boss on a cadence
  // DISTINCT from the Mega-Warlord (every 3rd wave that isn't a 5th/boss wave),
  // so the two never collide. Reuses a dead actor → totalCount/main.js untouched.
  // Top up live Hive Tyrant mini-bosses to MINIBOSS_MAX. Candidates skip any
  // actor that is already a boss/mini-boss, so the boss + mini-boss pools never
  // pick the same unit (the two are tracked in separate arrays).
  _maybeSpawnMiniBoss() {
    if (this._waveCount % MINIBOSS_EVERY !== 0) return;
    let promoted = 0;
    while (this._miniBosses.length < this._miniBossMax && promoted < this._miniBossPerWave) {
      let any = null, crawler = null;
      for (const a of this._actors) {
        if (a.state !== 'dead' || a.boss || a.miniBoss) continue;
        if (!any) any = a;
        if (a.species === SP_CRAWLER) { crawler = a; break; }   // prefer a Crawler (distinct from the Warlord boss)
      }
      const cand = crawler || any;
      if (!cand) break;                          // no dead slot available → stop topping up
      const sp = this._perimeterGruntSpawn();
      cand.position.set(sp.x, this.terrainSampler(sp.x, sp.z), sp.z);
      cand.velocity.set(0, 0, 0);
      cand.yaw = this._rng() * Math.PI * 2;
      cand.state = 'wander'; cand.phase = this._rng() * Math.PI * 2;
      cand.attackCooldown = 0; cand.wanderTimer = this._rng() * 2; cand.dyingTimer = 0;
      cand._frozen = false; cand._hiddenW = false; cand._burrowed = false; cand._shieldT = 0;
      this._aliveGrunts++;
      this._promoteMiniBoss(cand);               // pushes cand into this._miniBosses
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
    actor.hp = SPECIES[actor.species].hp * MINIBOSS_HP_MUL;   // fixed (not wave-scaled → never spongy)
    actor._hpMax = actor.hp;
    actor.mbPhase = 1; actor.mbState = 0; actor.mbKind = 0; actor.mbShots = 0; actor.mbTimer = 1.5; actor.mbVolleyCd = 0;
    if (this._miniBosses.indexOf(actor) < 0) this._miniBosses.push(actor);   // track as a live mini-boss
    // Resize the baked hit-sphere for the giant body (elite-accurate aim).
    for (let i = 0; i < this._targets.length; i++) {
      const t = this._targets[i];
      if (t._entity === actor) {
        const spec = SPECIES[actor.species];
        const aimOffset = spec.aimOffset != null ? spec.aimOffset : (spec.bodyHeight || 1.5) * 0.5;
        const hr = spec.hitRadius != null ? spec.hitRadius : (spec.radius + 0.6);
        t.radius = hr * actor.sizeVar;
        t._aimOffset = aimOffset * actor.sizeVar;
        break;
      }
    }
    this._setMiniBossColor(actor);
    this.audio?.playRoar?.();
  }

  _setMiniBossColor(actor) {
    const c = new THREE.Color(0.3, 1.0, 0.45);   // toxic emerald Hive Tyrant
    actor.cr = c.r; actor.cg = c.g; actor.cb = c.b;
    this._paintUnit(actor, c);
  }

  spawnWave(extraGrunts = 60, extraShips = 1) {   // default ship reinforcement cut ~10x (was 10); callers pass explicit reduced values
    this._waveCount++;
    this._waveHpMul = 1 + Math.min(WAVE_HP_CAP, this._waveCount * WAVE_HP_PER);
    this._waveAggroMul = 1 + Math.min(WAVE_AGGRO_CAP, this._waveCount * WAVE_AGGRO_PER);
    this._maybeSpawnBoss();        // top up Mega-Warlord bosses toward BOSS_MAX (every wave)
    this._maybeSpawnMiniBoss();    // top up Hive Tyrant mini-bosses toward MINIBOSS_MAX (every wave)

    let revivedG = 0;
    for (let i = 0; i < this._actors.length && revivedG < extraGrunts; i++) {
      const a = this._actors[i];
      if (a.state !== 'dead') continue;
      const sp = this._perimeterGruntSpawn();
      a.position.set(sp.x, this.terrainSampler(sp.x, sp.z), sp.z);
      a.velocity.set(0, 0, 0);
      a.yaw = this._rng() * Math.PI * 2;
      a.hp = SPECIES[a.species].hp * (a.elite ? ELITE_WARLORD_HP_MUL : 1) * this._waveHpMul;
      a.state = 'wander';
      a.phase = this._rng() * Math.PI * 2;
      a.attackCooldown = 0;
      a.wanderTimer = this._rng() * 2;
      a.dyingTimer = 0;
      a._burrowed = false; a.burrowT = 0; a._shieldT = 0; a.windup = 0; a.armed = 0;
      a.abilityCd = this._rng() * 2;       // reset role timers so revived units behave correctly
      revivedG++;
      this._aliveGrunts++;
      this._spawnEntrance(a, false);
    }

    let revivedS = 0;
    for (let i = 0; i < this._ships.length && revivedS < extraShips; i++) {
      const s = this._ships[i];
      if (s.state !== 'dead') continue;
      const pos = this._randomShipSpawn(s.kind);
      s.position.copy(pos);
      s.velocity.set(0, 0, 0);
      s.yaw = this._rng() * Math.PI * 2;
      s.bank = 0;
      s.hp = SHIPS[s.kind].hp * this._waveHpMul;
      s.state = 'wander';
      s.fireCooldown = this._rng() * (1 / SHIPS[s.kind].fireRate) * RANGED_FIRE_MUL;
      s.waypointTimer = 0;
      s.targetPoint.copy(this._randomShipWaypoint(s.kind));
      s.dyingTimer = 0;
      s.phase = this._rng() * Math.PI * 2;
      revivedS++;
      this._aliveShips++;
      this._spawnEntrance(s, false);
    }

    return { revivedGrunts: revivedG, revivedShips: revivedS };
  }

  // ----------------------------------------------------------
  // HYBRID boss model (rigged glTF alien for the GROUND boss + mini-boss)
  // ----------------------------------------------------------
  _loadBossModel() {
    let loader;
    try { loader = new GLTFLoader(); }
    catch (e) { this._modelFailed = true; return; }
    try {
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
    } catch (e) { this._modelFailed = true; }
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
    return mixer.clipAction(clip) || null;
  }

  // Per-frame: ensure a clone exists for every live boss + mini-boss, then update
  // / cull / dispose each tracked unit. Bounded by BOSS_MODEL_POOL_CAP units and
  // a distance LOD on the mixer (see _updateBossUnit); never allocates.
  _syncBossModels(dt) {
    if (this._modelFailed) return;                 // global procedural fallback
    if (this._modelReady) {
      const bosses = this._bosses;
      for (let i = 0; i < bosses.length; i++) this._ensureBossUnit(bosses[i]);
      const minis = this._miniBosses;
      for (let i = 0; i < minis.length; i++) this._ensureBossUnit(minis[i]);
    }
    const units = this._bossUnits;
    for (let i = units.length - 1; i >= 0; i--) {
      const u = units[i];
      // Dead → corpse has taken over: remove the model + dispose its mixer.
      if (!u.actor || u.actor.state === 'dead') {
        this._disposeBossUnit(u);
        units.splice(i, 1);
        continue;
      }
      this._updateBossUnit(u, dt);
    }
  }

  // Create a skinned clone for a boss-rank actor if one isn't already tracked.
  _ensureBossUnit(actor) {
    if (!actor || actor.state === 'dead') return;
    if (!(actor.boss || actor.miniBoss)) return;
    const units = this._bossUnits;
    for (let i = 0; i < units.length; i++) if (units[i].actor === actor) return;   // already has a clone
    if (units.length >= this._bossModelMax) return;   // pool full → this unit renders procedurally (graceful)
    this._createBossUnit(actor);
  }

  _createBossUnit(actor) {
    let root;
    try { root = skeletonClone(this._modelProto); }
    catch (e) { this._modelFailed = true; return; }   // clone failed → fall back globally
    if (!root) { this._modelFailed = true; return; }
    root.traverse((o) => {
      if (o.isMesh || o.isSkinnedMesh) { o.castShadow = false; o.receiveShadow = false; o.frustumCulled = false; }
    });
    // Scale the model to match the procedural silhouette it replaces (height-led;
    // uniform so the model keeps its own proportions). sizeVar/propH are baked at
    // promotion and never change, so the scale is computed once here.
    const data     = SPECIES[actor.species];
    const localH   = BOSS_MODEL_LOCAL_HEIGHT[actor.species] || (data && data.bodyHeight) || 2.0;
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
      _animAcc: 0,                 // accumulated dt while the mixer is throttled (far-LOD)
    };
    this.scene.add(root);
    this._bossPlay(unit, 'idle', 0, false, false);   // sensible first pose (no T-pose pop-in)
    this._hideProceduralActor(actor);                 // hide the proc body from frame 1 (no overlap)
    this._bossUnits.push(unit);
  }

  // Crossfade a unit to a logical anim state. Allocation-free; graceful fallback
  // when a clip is missing (run→walk→idle, attack/death→idle). `once` clamps a
  // one-shot (attack/death); `restart` re-triggers from frame 0 (Punch retrigger).
  _bossPlay(unit, name, fade, once, restart) {
    const acts = unit.actions;
    let next = acts[name];
    if (!next) {
      if (name === 'run')         next = acts.walk || acts.idle;
      else if (name === 'walk')   next = acts.idle;
      else if (name === 'attack') next = acts.idle;
      else if (name === 'death')  next = null;
      else                        next = acts.idle;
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
  // (hidden when the actor is distance-culled / phased) and animation state.
  _updateBossUnit(unit, dt) {
    const a = unit.actor;
    const root = unit.root;
    const visible = !a._hiddenW && !a._burrowed;
    if (root.visible !== visible) root.visible = visible;

    // The procedural body for this actor is always hidden while a model backs it
    // (whether or not the clone is currently drawn).
    this._hideProceduralActor(a);

    // A54 model LOD — the per-frame skinned-pose (mixer) update is the dominant
    // cost with up to ~10 boss-rank clones, so animate as few as possible:
    //  • off-LOD (distance-culled / burrowed → not drawn): STOP the mixer entirely.
    //    Re-entry resumes from the current pose; any snap is beyond the cull range
    //    so it is imperceptible.
    if (!visible) { unit._animAcc = 0; return; }

    root.position.set(a.position.x, a.position.y - unit.footY, a.position.z);
    root.rotation.y = a.yaw + BOSS_MODEL_YAW;

    //  • nearest (≤ mid-detail) + any DYING unit: animate every frame.
    //  • far-but-visible: throttle the mixer at the existing far-LOD cadence
    //    (_throttleN, tier-scaled + staggered) and feed it the accumulated dt so
    //    playback speed stays correct.
    const dying = a.state === 'dying';
    if (dying || a._d2 <= this._mid2) {
      if (unit._animAcc > 0) { dt += unit._animAcc; unit._animAcc = 0; }
      this._updateBossAnim(unit, dt);
      return;
    }
    unit._animAcc += dt;
    const n = this._throttleN;
    if (n <= 1 || ((this._frame + a.instanceIndex) % n) === 0) {
      const adt = unit._animAcc; unit._animAcc = 0;
      this._updateBossAnim(unit, adt);
    }
  }

  _updateBossAnim(unit, dt) {
    const a = unit.actor;

    // Dying → play Death ONCE, sped to finish within the corpse-handoff window.
    if (a.state === 'dying') {
      if (!unit.deathPlaying) {
        if (this._bossPlay(unit, 'death', 0.12, true, true)) {
          const act = unit.actions.death;
          const clip = act && (act.getClip ? act.getClip() : act._clip);
          if (act && clip && clip.duration > 0) {
            let ts = clip.duration / GRUNT_DYING_DURATION;
            if (ts < 0.5) ts = 0.5; else if (ts > 3) ts = 3;
            act.setEffectiveTimeScale(ts);
          }
        }
        unit.deathPlaying = true;
      }
      unit.mixer.update(dt);
      return;
    }

    // Locomotion / attack state from the EXISTING actor fields (visual only).
    let desired;
    if (a.attackTimer > 0 && unit.actions.attack) {
      desired = 'attack';
    } else {
      const vx = a.velocity.x, vz = a.velocity.z;
      const speed = Math.sqrt(vx * vx + vz * vz);
      const data = SPECIES[a.species];
      const runT = ((data && data.speed) || 6) * BOSS_RUN_FRAC;
      if (speed > runT)               desired = 'run';
      else if (speed > BOSS_WALK_MIN) desired = 'walk';
      else                            desired = 'idle';
    }

    if (desired === 'attack') {
      const edge = a.attackTimer > unit.lastAtk + 1e-4;     // new strike committed → restart Punch
      if (unit.state !== 'attack' || edge) this._bossPlay(unit, 'attack', 0.08, true, true);
    } else if (unit.state !== desired) {
      this._bossPlay(unit, desired, BOSS_MODEL_FADE, false, false);
    }
    unit.lastAtk = a.attackTimer;
    unit.mixer.update(dt);
  }

  // Collapse a single actor's procedural body + limb instances to a point so only
  // the glTF model shows. Flips the affected species' instanceMatrix dirty so the
  // zeroed matrices flush this frame (this runs AFTER _writeAllMatrices). The
  // per-species part list is cached on first use → zero per-frame allocation.
  _hideProceduralActor(actor) {
    const sp = actor.species;
    if (!this._procPartCache) this._procPartCache = {};
    let ms = this._procPartCache[sp];
    if (!ms) {
      if (sp === SP_GREY) ms = [this._greyBody, this._greyHead, this._greyEyes, this._greyLegL, this._greyLegR, this._greyArmL, this._greyArmR];
      else if (sp === SP_WARLORD) ms = [this._warlordBody, this._warlordHead, this._warlordEyes, this._warlordPauldrons, this._warlordCore, this._warlordLegL, this._warlordLegR, this._warlordArmL, this._warlordArmR];
      else ms = [this._crawlerBody, this._crawlerArch, this._crawlerStripes, this._crawlerLegsA, this._crawlerLegsB];
      this._procPartCache[sp] = ms;
    }
    const idx = actor.instanceIndex, z = this._zeroMat;
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i];
      if (m) { m.setMatrixAt(idx, z); m.instanceMatrix.needsUpdate = true; }
    }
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
  // materials/textures exactly once.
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
        if (Array.isArray(m)) {
          for (let i = 0; i < m.length; i++) { const mm = m[i]; if (mm) { this._disposeMatTextures(mm); mm.dispose(); } }
        } else if (m) { this._disposeMatTextures(m); m.dispose(); }
      }
    });
  }

  _disposeMatTextures(mat) {
    for (const k in mat) {
      const v = mat[k];
      if (v && v.isTexture) v.dispose();
    }
  }

  // ----------------------------------------------------------
  // Cleanup
  // ----------------------------------------------------------
  dispose() {
    this._disposed = true;
    this._disposeBossModel();   // drop boss/mini-boss clones + the shared glTF proto
    const drop = (im) => {
      if (!im) return;
      this.scene.remove(im);
      if (im.geometry) im.geometry.dispose();
      if (im.material) im.material.dispose();
    };
    drop(this._greyBody);    drop(this._greyHead);    drop(this._greyEyes);
    drop(this._greyLegL);    drop(this._greyLegR);    drop(this._greyArmL);  drop(this._greyArmR);
    drop(this._warlordBody); drop(this._warlordHead); drop(this._warlordEyes); drop(this._warlordPauldrons); drop(this._warlordCore);
    drop(this._warlordLegL); drop(this._warlordLegR); drop(this._warlordArmL); drop(this._warlordArmR);
    drop(this._crawlerBody); drop(this._crawlerArch); drop(this._crawlerStripes);   drop(this._crawlerLegsA); drop(this._crawlerLegsB);
    drop(this._scoutDisc);   drop(this._scoutDome);   drop(this._scoutRing);   drop(this._scoutEngine);
    drop(this._dreadBody);   drop(this._dreadWings);  drop(this._dreadCore);   drop(this._dreadEngines);
    drop(this._blobMesh);
    if (this._blobTex) { this._blobTex.dispose(); this._blobTex = null; }
    if (this._corpsePools) { for (const k in this._corpsePools) this._corpsePools[k].dispose(); }
    if (this._corpseMat) { this._corpseMat.dispose(); this._corpseMat = null; }
    // CorpsePool does NOT own its geometry, so dispose the dedicated corpse geoms.
    for (const g of [this._greyCorpseGeom, this._warlordCorpseGeom, this._crawlerCorpseGeom, this._scoutCorpseGeom, this._dreadCorpseGeom]) {
      if (g) g.dispose();
    }
    this._greyCorpseGeom = this._warlordCorpseGeom = this._crawlerCorpseGeom = this._scoutCorpseGeom = this._dreadCorpseGeom = null;

    // Pooled beams share the per-kind template geometry — dispose materials +
    // remove meshes here, then dispose the (shared) geometries once below.
    for (const b of this._beams) {
      this.scene.remove(b.mesh);
      if (b.mesh.material) b.mesh.material.dispose();
    }
    this._beams.length = 0;
    if (this._beamPool) {
      for (const m of this._beamPool) {
        this.scene.remove(m);
        if (m.material) m.material.dispose();
      }
      this._beamPool.length = 0;
    }
    if (this._beamGeom) {
      for (const k in this._beamGeom) if (this._beamGeom[k]) this._beamGeom[k].dispose();
      this._beamGeom = null;
    }

    for (const e of this._explosions) {
      this.scene.remove(e.mesh);
      e.mesh.geometry.dispose();
      e.mesh.material.dispose();
    }
    this._explosions.length = 0;

    if (this._projectiles) { this._projectiles.dispose(); this._projectiles = null; }
  }
}

export default AlienInvasion;
