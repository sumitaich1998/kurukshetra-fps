import * as THREE from 'three';
import { makeDetailNormalTexture } from './effects.js';
import { qualityManager } from './quality.js'; // READ-ONLY (tier gating for heavier VFX)

const _tmp = new THREE.Vector3();
const _origin = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _muzzleWorld = new THREE.Vector3();
const _oc = new THREE.Vector3();
const _Y = new THREE.Vector3(0, 1, 0);
const _gdir = new THREE.Vector3();
const _pdir = new THREE.Vector3();   // per-pellet direction scratch
const _bdir = new THREE.Vector3();   // VFX bolt direction scratch
const _bmid = new THREE.Vector3();   // VFX bolt midpoint scratch
const _hpA = new THREE.Vector3();    // arsenal hit-chain point A (pierce/ricochet/chain)
const _hpB = new THREE.Vector3();    // arsenal hit-chain point B
const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// ARSENAL — selectable divine astras (additive layer over the primary-fire
// modes). Index 0 ("astra") is the original Sharanga rifle and KEEPS the
// NORMAL/RAPID/TRISHULA fire-mode system + charged Brahmastra; its stats are
// overwritten from the constructor opts so default behavior is unchanged. Every
// other weapon swaps the live stat fields (damage/range/fireRate/spread/mag/…)
// and routes its own hit resolution through the SAME onHit target contract, so
// kills always count. Each weapon reuses the pooled bolt/flash/charge VFX and
// the shared effects.js calls — no new per-shot allocation.
//
//   behavior:
//     'hitscan'   — precise single/pellet rifle (uses FIRE_MODES). [astra]
//     'chakra'    — Sudarshana: piercing disc that drills through a line of
//                   foes then ricochets to nearby targets.
//     'cleave'    — Trishula: short-range forward cone cleave (hits a group).
//     'multishot' — Gandiva: a fan of spread arrows (hitscan pellets).
//     'cone'      — Agneyastra: rapid close cone of fire (crowd melter).
//     'chain'     — Vajra: chain-lightning that arcs between nearby foes.
// ---------------------------------------------------------------------------
function makeArsenal(astra) {
  return [
    astra,
    {
      id: 'chakra', name: 'Sudarshana Chakra', behavior: 'chakra',
      magSize: 8, reserve: 64, damage: 72, range: 200, fireRate: 2.4, spread: 0.004,
      reloadTime: 2.2, chargeCost: 3, ammoCost: 1, recoilMul: 1.1,
      tracer: 0x66f0ff, gem: 0x33e0ff, boltW: 0.075,
      pierce: 6, discRadius: 1.1, ricochet: 3, ricochetRange: 15, ricochetFalloff: 0.82,
    },
    {
      id: 'trishula', name: 'Trishula', behavior: 'cleave',
      magSize: 18, reserve: 108, damage: 60, range: 16, fireRate: 2.0, spread: 0.02,
      reloadTime: 1.9, chargeCost: 4, ammoCost: 1, recoilMul: 1.5,
      tracer: 0xffc070, gem: 0xffae5a, boltW: 0.06,
      cleaveAngle: 0.62, cleaveMax: 6,
    },
    {
      id: 'gandiva', name: 'Gandiva', behavior: 'multishot',
      magSize: 24, reserve: 144, damage: 25, range: 220, fireRate: 1.8, spread: 0.022,
      reloadTime: 2.0, chargeCost: 4, ammoCost: 1, recoilMul: 1.25,
      tracer: 0xaef58a, gem: 0x9be870, boltW: 0.024,
      pellets: 5, fanSpread: 0.09,
    },
    {
      id: 'agneya', name: 'Agneyastra', behavior: 'cone',
      magSize: 64, reserve: 256, damage: 15, range: 22, fireRate: 7, spread: 0.05,
      reloadTime: 2.4, chargeCost: 8, ammoCost: 1, recoilMul: 0.5,
      tracer: 0xff7a2a, gem: 0xff5a1e, boltW: 0.05,
      coneAngle: 0.72, coneMax: 8,
    },
    {
      id: 'vajra', name: 'Vajra', behavior: 'chain',
      magSize: 18, reserve: 120, damage: 42, range: 220, fireRate: 3, spread: 0.006,
      reloadTime: 1.8, chargeCost: 4, ammoCost: 1, recoilMul: 0.8,
      tracer: 0x9fd0ff, gem: 0x6ab8ff, boltW: 0.04,
      aimRadius: 2.2, chainCount: 5, chainRange: 13, chainFalloff: 0.85,
    },
  ];
}

// Primary-fire modes. fire() reads the current mode and scales rate/damage/
// spread/pellets/ammo from the weapon's baseline values, so each has a niche:
//   NORMAL   — precise single shot (the baseline).
//   RAPID    — fast, weaker, looser; sustained swarm clearing.
//   TRISHULA — 3-5 spread pellets, heavy ammo cost; brutal up close.
const FIRE_MODES = [
  { id: 'NORMAL',   rateMul: 1.0, dmgMul: 1.0,  spreadMul: 1.0, pellets: 1, ammoCost: 1, recoilMul: 1.0,  tracer: 0xfff2b8, gem: 0x6aaaff },
  { id: 'RAPID',    rateMul: 1.6, dmgMul: 0.62, spreadMul: 1.7, pellets: 1, ammoCost: 1, recoilMul: 0.65, tracer: 0xaaffd0, gem: 0x7affc0 },
  { id: 'TRISHULA', rateMul: 0.7, dmgMul: 0.55, spreadMul: 3.0, pellets: 4, ammoCost: 2, recoilMul: 1.5,  tracer: 0xffc070, gem: 0xffae5a },
];

// Clamp an external stat multiplier to a sane positive number (defaults to 1 for
// missing / non-finite / non-positive values). reloadMul is intentionally <1.
function _posMul(v) { return (typeof v === 'number' && isFinite(v) && v > 0) ? v : 1; }

// Desktop gate for the extended weapon reach. Mirrors the platform detection in
// src/main.js EXACTLY (IS_DESKTOP = IS_ELECTRON || !IS_COARSE_POINTER, where
// IS_ELECTRON reads the preload marker `window.kurukshetra.isElectron`). Memoized
// — the platform can't change mid-session. On TOUCH/MOBILE (coarse pointer, incl.
// the Capacitor Android native build) this stays false so the weapon's reach is
// byte-for-byte the existing mobile behavior; only DESKTOP lifts the reach to the
// live cull edge.
let _desktopGate;
function _isDesktop() {
  if (_desktopGate !== undefined) return _desktopGate;
  let isElectron = false, coarse = false;
  try {
    isElectron = !!(typeof window !== 'undefined' && window.kurukshetra && window.kurukshetra.isElectron);
  } catch (e) { isElectron = false; }
  try {
    coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  } catch (e) { coarse = false; }
  _desktopGate = isElectron || !coarse;
  return _desktopGate;
}

function raySphere(origin, dir, center, radius) {
  _oc.subVectors(origin, center);
  const b = _oc.dot(dir);
  const c = _oc.lengthSq() - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  let t = -b - s;
  if (t < 0) t = -b + s;
  return t < 0 ? null : t;
}

/**
 * Stylized "divine astra" hitscan weapon.
 *
 * The visual model is a small Group parented to the camera so it tracks every
 * look movement; recoil, bob, and reload animations are applied to an inner
 * pivot Group so they don't leak into the camera transform. Hits are computed
 * against a list of {position, radius, alive, onHit} sphere targets.
 */
export class Weapon {
  constructor(camera, scene, opts = {}) {
    if (!camera) throw new Error('Weapon: camera is required');
    if (!scene) throw new Error('Weapon: scene is required');
    if (!opts.audio) throw new Error('Weapon: opts.audio (AudioManager) is required');

    this.camera = camera;
    this.scene = scene;
    this.audio = opts.audio;

    this.magSize = opts.magSize ?? 30;
    this.reserve = opts.reserve ?? 120;
    this.damage = opts.damage ?? 35;
    this.range = opts.range ?? 220;
    this.fireRate = opts.fireRate ?? 9;
    this.reloadTime = opts.reloadTime ?? 1.8;
    this.spread = opts.spread ?? 0.012;

    // External stat multipliers (e.g. progression perks). These are applied ON
    // TOP of the CURRENT weapon's BASE stats — re-derived on every weapon switch
    // and whenever the multipliers change — so the perks stack on whichever astra
    // is equipped instead of a single captured Sharanga baseline (conflict #1).
    // Default neutral (all 1), so the constructor's stats are byte-for-byte the
    // original until setStatMultipliers() is called.
    this._statMul = { dmgMul: 1, fireRateMul: 1, ammoMul: 1, reloadMul: 1 };

    // --- Charged secondary fire ("Brahmastra") — additive; normal fire() unchanged. ---
    this.chargeTime = opts.chargeTime ?? 1.2;     // seconds of hold to reach full charge
    this.chargeCost = opts.chargeCost ?? 5;       // ammo consumed by a full blast
    this.chargeCooldown = opts.chargeCooldown ?? 0.6;
    this._charging = false;
    this._charge = 0;                             // 0..1 build-up
    this._chargeCd = 0;                           // post-blast lockout
    this._gemBaseEmissive = 1.1;                  // gem rest glow (restored after charge)
    this._gemBaseLight = 0.4;

    // Primary-fire mode (NORMAL by default; charged secondary is independent).
    this._modeIndex = 0;
    this._mode = FIRE_MODES[0];

    this.ammo = this.magSize;
    this.reserveAmmo = this.reserve;
    this.isReloading = false;

    // --- Arsenal (additive): selectable divine weapons. The first entry mirrors
    // the resolved opts so the default Sharanga astra is byte-for-byte unchanged;
    // switching swaps the live stat fields + remembers each weapon's ammo. ---
    this._arsenal = makeArsenal({
      id: 'astra', name: 'Sharanga', behavior: 'hitscan',
      magSize: this.magSize, reserve: this.reserve, damage: this.damage, range: this.range,
      fireRate: this.fireRate, spread: this.spread, reloadTime: this.reloadTime,
      chargeCost: this.chargeCost, ammoCost: 1, recoilMul: 1.0,
      tracer: 0xfff2b8, gem: 0x6aaaff, boltW: 0.03,
    });
    this._weaponIndex = 0;
    this._weapon = this._arsenal[0];
    this._ammoStore = {};
    for (let i = 0; i < this._arsenal.length; i++) {
      const w = this._arsenal[i];
      this._ammoStore[w.id] = { ammo: w.magSize, reserveAmmo: w.reserve };
    }
    this._ammoStore['astra'].ammo = this.ammo;
    this._ammoStore['astra'].reserveAmmo = this.reserveAmmo;
    // Preallocated hit-resolution scratch (allocation-free fire loops).
    this._excl = new Array(16).fill(null);   // already-hit targets for pierce/chain
    this._scanAlong = 0;                      // along-ray distance from the last _scanRay

    this._cooldown = 0;
    this._autoReloadDelay = 0;
    this._reloadTimer = 0;
    this._reloadAngle = 0;

    this._recoilZ = 0;
    this._recoilPitch = 0;

    this._bobTime = 0;
    this._bobAmount = 0;
    this._idleTime = 0;
    this._steady = 0;        // 0..1 aim-settle: rises when held still, drops when moving/firing

    this._targets = [];

    // Optional effects sink (muzzle flash / tracer / casings routed here).
    this._fx = null;
    // Optional terrain height fn — lets missed shots hit the ground.
    this._terrainSampler = null;
    this._muzzleLightLife = 0;
    this._muzzleLightMax = 0.05;
    this._muzzleLightPeak = 8;

    this._buildModel();
    this._initVfxPools();

    this._onFireEvt = () => this.fire(this._targets);
    this._onReloadEvt = () => this.reload();
    document.addEventListener('player:fire', this._onFireEvt);
    document.addEventListener('player:reload', this._onReloadEvt);

    console.log('[Weapon] divine astra ready');
  }

  _buildModel() {
    this.group = new THREE.Group();
    this.group.position.set(0.28, -0.28, -0.55);
    this.group.renderOrder = 5;

    this.pivot = new THREE.Group();
    this.group.add(this.pivot);

    // PBR materials — they reflect scene.environment (set by the renderer worker)
    // automatically, so the astra catches the battlefield light.
    const gold = new THREE.MeshStandardMaterial({
      color: 0xd4af37, metalness: 0.92, roughness: 0.26,
      emissive: 0x3a2206, emissiveIntensity: 0.22,
    });
    const darkGold = new THREE.MeshStandardMaterial({
      color: 0x9c6b1f, metalness: 0.85, roughness: 0.4,
      emissive: 0x241502, emissiveIntensity: 0.12,
    });
    const steel = new THREE.MeshStandardMaterial({
      color: 0x6b7079, metalness: 0.9, roughness: 0.34,
    });
    const wood = new THREE.MeshStandardMaterial({
      color: 0x3a1f0e, metalness: 0.05, roughness: 0.7,
    });
    const gem = new THREE.MeshStandardMaterial({
      color: 0x4080ff, emissive: 0x6aaaff, emissiveIntensity: 1.1,
      metalness: 0.25, roughness: 0.05,
    });

    // Procedural detail-normal map (the weapon's primitives have UVs, so this
    // works directly) — gives the gold/steel/wood micro-relief under IBL.
    const detailN = makeDetailNormalTexture(128, 2.2);
    detailN.repeat.set(3, 3);
    this._detailN = detailN;
    for (const m of [gold, darkGold, steel]) {
      m.normalMap = detailN;
      m.normalScale.set(0.35, 0.35);
      m.envMapIntensity = 1.35;      // catch Worker A's IBL more strongly
    }
    wood.normalMap = detailN;
    wood.normalScale.set(0.55, 0.55);
    gem.envMapIntensity = 1.2;

    // --- Barrel + inner steel liner ---
    const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.040, 0.05, 0.56, 22), gold);
    barrel.rotation.x = Math.PI / 2; barrel.position.set(0, 0, -0.22);
    this.pivot.add(barrel);
    const liner = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 0.58, 16), steel);
    liner.rotation.x = Math.PI / 2; liner.position.set(0, 0, -0.22);
    this.pivot.add(liner);

    // Ornate engraved bands.
    for (let i = 0; i < 4; i++) {
      const ring = new THREE.Mesh(new THREE.TorusGeometry(0.052, 0.012, 8, 20), darkGold);
      ring.position.set(0, 0, -0.05 - i * 0.11);
      this.pivot.add(ring);
    }

    // Muzzle crown + radial prongs.
    const muzzleCap = new THREE.Mesh(new THREE.CylinderGeometry(0.062, 0.052, 0.06, 20), gold);
    muzzleCap.rotation.x = Math.PI / 2; muzzleCap.position.set(0, 0, -0.47);
    this.pivot.add(muzzleCap);
    for (let i = 0; i < 6; i++) {
      const ang = (i / 6) * Math.PI * 2;
      const prong = new THREE.Mesh(new THREE.ConeGeometry(0.013, 0.07, 6), gold);
      const radial = new THREE.Vector3(Math.cos(ang), Math.sin(ang), 0);
      prong.position.set(radial.x * 0.06, radial.y * 0.06, -0.47);
      prong.quaternion.setFromUnitVectors(_Y, radial);
      this.pivot.add(prong);
    }

    // Front sight post.
    const sight = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.05, 0.03), steel);
    sight.position.set(0, 0.07, -0.40);
    this.pivot.add(sight);

    // --- Receiver / body ---
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.09, 0.22), darkGold);
    body.position.set(0, -0.005, 0.06);
    this.pivot.add(body);
    const rail = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.02, 0.18), steel);
    rail.position.set(0, 0.052, 0.04);
    this.pivot.add(rail);
    const rearSight = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.03, 0.018), steel);
    rearSight.position.set(0, 0.066, 0.12);
    this.pivot.add(rearSight);
    for (const sx of [-1, 1]) {
      const plate = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.07, 0.18), gold);
      plate.position.set(sx * 0.052, -0.005, 0.06);
      this.pivot.add(plate);
    }

    // Curved "energy magazine" with a glowing window.
    const mag = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.16, 0.08), darkGold);
    mag.position.set(0, -0.12, -0.02); mag.rotation.x = 0.28;
    this.pivot.add(mag);
    const magGlow = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.12, 0.012), gem);
    magGlow.position.set(0, -0.12, 0.022); magGlow.rotation.x = 0.28;
    this.pivot.add(magGlow);

    // Trigger guard + trigger.
    const triggerGuard = new THREE.Mesh(new THREE.TorusGeometry(0.03, 0.008, 8, 14), gold);
    triggerGuard.rotation.x = Math.PI / 2; triggerGuard.position.set(0, -0.06, 0.06);
    this.pivot.add(triggerGuard);
    const trigger = new THREE.Mesh(new THREE.BoxGeometry(0.01, 0.03, 0.012), steel);
    trigger.position.set(0, -0.05, 0.05);
    this.pivot.add(trigger);

    // --- Grip + pommel (dark wood) ---
    const grip = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.18, 0.06), wood);
    grip.position.set(0, -0.14, 0.11); grip.rotation.x = -0.2;
    this.pivot.add(grip);
    const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.03, 12, 8), gold);
    pommel.position.set(0, -0.225, 0.145);
    this.pivot.add(pommel);

    // --- Divine gem (emissive) + resident gem glow light ---
    const gemMesh = new THREE.Mesh(new THREE.OctahedronGeometry(0.045), gem);
    gemMesh.position.set(0, 0.055, -0.02); gemMesh.rotation.y = Math.PI / 4;
    this.pivot.add(gemMesh);
    this._gemMesh = gemMesh;

    this._gemLight = new THREE.PointLight(0x6aaaff, 0.4, 1.4, 2);
    this._gemLight.position.set(0, 0.06, -0.02);
    this.pivot.add(this._gemLight);

    // Muzzle reference + RESIDENT muzzle light. The light is added ONCE and only
    // its intensity is modulated, so firing never adds/removes a light (which
    // would recompile every material in view and hitch on mobile).
    this.muzzleObj = new THREE.Object3D();
    this.muzzleObj.position.set(0, 0, -0.5);
    this.pivot.add(this.muzzleObj);

    this._muzzleLight = new THREE.PointLight(0xffb866, 0, 6, 2);
    this._muzzleLight.position.copy(this.muzzleObj.position);
    this._muzzleLight.castShadow = false;
    this.pivot.add(this._muzzleLight);

    this.camera.add(this.group);
  }

  /** Route muzzle flash / tracer / casing FX through a shared EffectsManager. */
  setEffects(fx) { this._fx = fx || null; }

  /** Provide a terrain height fn so missed shots impact the ground. */
  setTerrainSampler(fn) { this._terrainSampler = (typeof fn === 'function') ? fn : null; }

  // Cheap fixed-step ray-march vs terrain; returns the hit distance or -1.
  _marchTerrain(origin, dir, maxDist) {
    const sampler = this._terrainSampler;
    if (!sampler) return -1;
    const steps = 48;
    const stepLen = maxDist / steps;
    for (let i = 1; i <= steps; i++) {
      const t = i * stepLen;
      const g = sampler(origin.x + dir.x * t, origin.z + dir.z * t);
      if (g != null && (origin.y + dir.y * t) <= g) {
        // Crossed the ground in [t-stepLen, t]; refine with a few bisections.
        let lo = t - stepLen, hi = t;
        for (let k = 0; k < 4; k++) {
          const mid = (lo + hi) * 0.5;
          const mg = sampler(origin.x + dir.x * mid, origin.z + dir.z * mid);
          if ((origin.y + dir.y * mid) <= mg) hi = mid; else lo = mid;
        }
        return hi;
      }
    }
    return -1;
  }

  // The farthest a RANGED shot may reach.
  //
  // TOUCH/MOBILE: returns the weapon's BASE range UNCHANGED. The mobile tiers
  // cull entities at ~240 (MEDIUM), which the base range already matches, so the
  // mobile aim/feel is byte-for-byte the original behavior — this method exits at
  // the desktop gate before reading anything else.
  //
  // DESKTOP: the renderer draws foes far past the mobile range (ULTRA cull 460,
  // ULTRA+ higher, draw distance up to ~1500), so the farthest-rendered ground
  // foes and high-flying ships used to soak fire untouched. Mirroring pcx's
  // _rangedReach(), the reach is lifted to cover the LIVE entity cull distance
  // (read from qualityManager.params.entity.cullDist) plus a small margin for a
  // foe sitting on the cull edge / ship altitude slant, so any enemy the current
  // graphics tier still RENDERS is hittable.
  //
  // Short-range AoE astras (cleave / cone) deliberately do NOT use this — they
  // stay close-quarters by design.
  _rangedReach() {
    let reach = this.range;
    if (!_isDesktop()) return reach;   // touch/mobile: unchanged base range
    try {
      const p = qualityManager && qualityManager.params;
      const cull = p && p.entity && p.entity.cullDist;
      if (typeof cull === 'number' && isFinite(cull)) {
        const need = cull + 40;   // clear a foe at the cull edge + ship altitude slant
        if (need > reach) reach = need;
      }
    } catch (e) { /* fall back to the base range */ }
    return reach;
  }

  setMovementBob(speedFactor) {
    this._bobAmount = Math.max(0, Math.min(1, +speedFactor || 0));
  }

  _pulseMuzzleLight(colorHex, scale) {
    this._muzzleLightLife = this._muzzleLightMax;
    if (this._muzzleLight) {
      this._muzzleLight.color.setHex(colorHex || 0xffb866);
      this._muzzleLightPeak = 8 * (scale || 1);
      this._muzzleLight.intensity = this._muzzleLightPeak;
    }
  }

  /**
   * Primary fire. Shared ammo/cooldown/auto-reload gate, then dispatch to the
   * current weapon's behavior. The default Sharanga ('hitscan') is the original
   * code path verbatim; the divine astras add their own hit resolution but all
   * route damage through the same onHit target contract so kills always count.
   */
  fire(targets) {
    if (this.isReloading) return;
    if (this._cooldown > 0) return;
    if (this.ammo <= 0) {
      this.audio.playEmpty?.();
      if (this.reserveAmmo > 0 && this._autoReloadDelay <= 0) {
        this._autoReloadDelay = 0.18;
      }
      return;
    }
    const list = targets || this._targets || [];
    switch (this._weapon.behavior) {
      case 'chakra':    this._fireChakra(list); break;
      case 'cleave':    this._fireCleave(list); break;
      case 'multishot': this._fireMultishot(list); break;
      case 'cone':      this._fireCone(list); break;
      case 'chain':     this._fireChain(list); break;
      case 'hitscan':
      default:          this._fireHitscan(list); break;
    }
  }

  // ----- Sharanga (default): the original hitscan rifle using FIRE_MODES. -----
  _fireHitscan(list) {
    const mode = this._mode;
    // Consume the mode's ammo cost (clamped so a last round still fires).
    this.ammo -= Math.min(mode.ammoCost, this.ammo);
    this._cooldown = 1 / (this.fireRate * mode.rateMul);
    this.audio.playShot?.();

    // Recoil scales with the mode (heavy Trishula kicks; Rapid is light).
    const rk = mode.recoilMul;
    this._recoilZ = Math.min(this._recoilZ + 0.10 * rk, 0.24);
    this._recoilPitch = Math.min(this._recoilPitch + 0.14 * rk, 0.32);

    // Shared ray basis; each pellet adds its own spread to this base forward.
    this.camera.getWorldPosition(_origin);
    _dir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    _right.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    _up.set(0, 1, 0).applyQuaternion(this.camera.quaternion);

    this.muzzleObj.getWorldPosition(_muzzleWorld);
    this._pulseMuzzleLight(mode.tracer, mode.id === 'TRISHULA' ? 1.4 : 1.0);
    this._spawnMuzzleFlash(mode.tracer, mode.id === 'TRISHULA' ? 1.3 : 1.0); // rich per-mode flash (pooled)
    if (this._fx) this._fx.muzzleFlash(_muzzleWorld, _dir);   // effects.js sparks/world flash (reused)
    if (this._vfxHigh()) this._spawnSmoke(_muzzleWorld);       // muzzle smoke puff (HIGH/ULTRA)

    const pelletDmg = this.damage * mode.dmgMul;
    const spread = this.spread * mode.spreadMul;
    const reach = this._rangedReach();   // cover everything this tier still renders (desktop)
    let anyHit = false;

    for (let p = 0; p < mode.pellets; p++) {
      const sx = (Math.random() - 0.5) * 2 * spread;
      const sy = (Math.random() - 0.5) * 2 * spread;
      _pdir.copy(_dir).addScaledVector(_right, sx).addScaledVector(_up, sy).normalize();

      let hit = null;
      let hitDist = reach;
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.alive) continue;
        const r = t.radius || 0.5;
        const d = raySphere(_origin, _pdir, t.position, r);
        if (d != null && d < hitDist) { hitDist = d; hit = t; }
      }

      // Missed every entity? March the ray against the terrain so the shot lands.
      let groundImpact = false;
      if (!hit && this._terrainSampler) {
        const gt = this._marchTerrain(_origin, _pdir, reach);
        if (gt > 0) { hitDist = gt; groundImpact = true; }
      }

      const endPoint = _origin.clone().addScaledVector(_pdir, hitDist);
      if (hit) {
        try { hit.onHit?.(pelletDmg, endPoint.clone()); } catch (e) { /* keep firing */ }
        anyHit = true;
      } else if (groundImpact && this._fx) {
        _gdir.set(-_pdir.x, 0.7, -_pdir.z).normalize();       // spray up/back toward shooter
        this._fx.impactSpark(endPoint, _gdir, 'ground');
        if (typeof this._fx.decal === 'function') this._fx.decal(endPoint, 0.5, 'dirt');
      }

      this._spawnBolt(_muzzleWorld, endPoint, mode); // rich glowing bolt (pooled, per-mode)
    }

    if (anyHit) this.audio.playHit?.();

    // One brass casing per trigger pull (effects.js, reused).
    if (this._fx && typeof this._fx.casing === 'function') {
      _tmp.copy(_origin)
        .addScaledVector(_right, 0.22)
        .addScaledVector(_up, -0.06)
        .addScaledVector(_dir, -0.12);
      this._fx.casing(_tmp, _right);
    }
  }

  // ----- Shared firing prologue for the divine astras: consume ammo, set the
  // cooldown, kick recoil, refresh the aim basis (_origin/_dir/_right/_up +
  // _muzzleWorld), and emit the pooled muzzle flash. Each behavior then resolves
  // its own hits + tracer bolts. -----
  _fireCommon(flashScale, lightScale) {
    const w = this._weapon;
    this.ammo -= Math.min(w.ammoCost || 1, this.ammo);
    this._cooldown = 1 / this.fireRate;
    this.audio.playShot?.();

    const rk = w.recoilMul || 1;
    this._recoilZ = Math.min(this._recoilZ + 0.10 * rk, 0.30);
    this._recoilPitch = Math.min(this._recoilPitch + 0.14 * rk, 0.42);

    this.camera.getWorldPosition(_origin);
    _dir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);
    _right.set(1, 0, 0).applyQuaternion(this.camera.quaternion);
    _up.set(0, 1, 0).applyQuaternion(this.camera.quaternion);

    this.muzzleObj.getWorldPosition(_muzzleWorld);
    this._pulseMuzzleLight(w.tracer, lightScale || 1);
    this._spawnMuzzleFlash(w.tracer, flashScale || 1);
    if (this._fx) this._fx.muzzleFlash(_muzzleWorld, _dir);
    if (this._vfxHigh()) this._spawnSmoke(_muzzleWorld);
  }

  // Sudarshana Chakra — a piercing disc: drill the line of foes along the aim
  // ray (up to `pierce`), then ricochet from the last hit to nearby targets.
  _fireChakra(list) {
    const w = this._weapon;
    this._fireCommon(1.2, 1.3);
    const ex = this._excl; let n = 0;

    let maxDist = this._rangedReach();
    if (this._terrainSampler) {
      const gt = this._marchTerrain(_origin, _dir, maxDist);
      if (gt > 0) maxDist = gt;
    }

    _hpA.copy(_muzzleWorld);
    let anyHit = false;
    const pierce = w.pierce || 5;
    for (let p = 0; p < pierce; p++) {
      const t = this._scanRay(list, _origin, _dir, maxDist, w.discRadius || 1.0, ex, n);
      if (!t) break;
      const along = Math.max(0.1, this._scanAlong);
      _hpB.copy(_origin).addScaledVector(_dir, along);
      try { t.onHit?.(this.damage, _hpB.clone()); } catch (e) { /* keep going */ }
      anyHit = true;
      this._spawnBolt(_hpA, _hpB, w);
      if (this._fx) this._fx.impactSpark(_hpB, _dir, 'energy', 1.2);
      _hpA.copy(_hpB);
      ex[n++] = t; if (n >= ex.length) break;
    }

    if (!anyHit) {
      _hpB.copy(_origin).addScaledVector(_dir, maxDist);
      this._spawnBolt(_muzzleWorld, _hpB, w);
      if (this._fx) {
        _gdir.set(-_dir.x, 0.7, -_dir.z).normalize();
        this._fx.impactSpark(_hpB, _gdir, 'ground');
      }
      return;
    }

    // Ricochet: chain from the last impact to the nearest un-hit foes.
    const ric = w.ricochet || 0;
    const rfall = w.ricochetFalloff || 0.8;
    let rdmg = this.damage * rfall;
    for (let r = 0; r < ric; r++) {
      const t = this._scanNearestPoint(list, _hpA, w.ricochetRange || 12, ex, n);
      if (!t) break;
      _hpB.copy(t.position);
      try { t.onHit?.(rdmg, _hpB.clone()); } catch (e) { /* keep going */ }
      this._spawnBolt(_hpA, _hpB, w);
      if (this._fx) {
        this._fx.impactSpark(_hpB, _up, 'energy', 0.9);
        if (typeof this._fx.arc === 'function') this._fx.arc(_hpA, _hpB, 0.4, 0.92, 1.0, { segments: 4, life: 0.1, width: 0.05, jitter: 0.45 });
      }
      _hpA.copy(_hpB);
      rdmg *= rfall;
      ex[n++] = t; if (n >= ex.length) break;
    }
    this.audio.playHit?.();
  }

  // Trishula — a short-range forward cone cleave: every alive foe inside the
  // wedge (within range) takes the full hit. Brutal in a crowd, useless at range.
  _fireCleave(list) {
    const w = this._weapon;
    this._fireCommon(1.4, 1.4);
    const range = this.range;
    const cosHalf = Math.cos(w.cleaveAngle || 0.6);
    const maxHits = w.cleaveMax || 6;

    // Three fanned tracer prongs for the trident sweep (pooled).
    for (let f = -1; f <= 1; f++) {
      _pdir.copy(_dir).addScaledVector(_right, f * 0.16).normalize();
      _hpB.copy(_origin).addScaledVector(_pdir, range * 0.92);
      this._spawnBolt(_muzzleWorld, _hpB, w);
    }

    let hits = 0, anyHit = false;
    for (let i = 0; i < list.length && hits < maxHits; i++) {
      const t = list[i];
      if (!t || !t.alive) continue;
      _oc.subVectors(t.position, _origin);
      const dist = _oc.length();
      if (dist > range + (t.radius || 0.5)) continue;
      _oc.multiplyScalar(1 / (dist || 1));
      if (_oc.dot(_dir) < cosHalf) continue;          // outside the wedge
      _hpB.copy(t.position);
      try { t.onHit?.(this.damage, _hpB.clone()); } catch (e) { /* keep going */ }
      if (this._fx) this._fx.impactSpark(_hpB, _dir, 'organic', 1.4);
      hits++; anyHit = true;
    }
    if (anyHit) this.audio.playHit?.();
  }

  // Gandiva — a fan of spread arrows (independent hitscan pellets).
  _fireMultishot(list) {
    const w = this._weapon;
    this._fireCommon(1.2, 1.1);
    const pellets = w.pellets || 5;
    const fan = w.fanSpread || 0.08;
    const jitter = this.spread;
    const reach = this._rangedReach();   // cover everything this tier still renders (desktop)
    let anyHit = false;

    for (let p = 0; p < pellets; p++) {
      const frac = pellets > 1 ? (p / (pellets - 1) - 0.5) : 0;   // -0.5..0.5 across the fan
      const sx = frac * fan + (Math.random() - 0.5) * jitter;
      const sy = (Math.random() - 0.5) * jitter;
      _pdir.copy(_dir).addScaledVector(_right, sx).addScaledVector(_up, sy).normalize();

      let hit = null;
      let hitDist = reach;
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.alive) continue;
        const d = raySphere(_origin, _pdir, t.position, t.radius || 0.5);
        if (d != null && d < hitDist) { hitDist = d; hit = t; }
      }
      let groundImpact = false;
      if (!hit && this._terrainSampler) {
        const gt = this._marchTerrain(_origin, _pdir, reach);
        if (gt > 0) { hitDist = gt; groundImpact = true; }
      }
      _hpB.copy(_origin).addScaledVector(_pdir, hitDist);
      if (hit) {
        try { hit.onHit?.(this.damage, _hpB.clone()); } catch (e) { /* keep going */ }
        anyHit = true;
      } else if (groundImpact && this._fx) {
        _gdir.set(-_pdir.x, 0.7, -_pdir.z).normalize();
        this._fx.impactSpark(_hpB, _gdir, 'ground');
      }
      this._spawnBolt(_muzzleWorld, _hpB, w);
    }
    if (anyHit) this.audio.playHit?.();
  }

  // Agneyastra — a rapid close cone of fire: torch a wide group up close.
  _fireCone(list) {
    const w = this._weapon;
    this._fireCommon(1.5, 1.3);
    const range = this.range;
    const cosHalf = Math.cos(w.coneAngle || 0.7);
    const maxHits = w.coneMax || 8;

    // Short jittered flame tongues (pooled bolts).
    for (let f = 0; f < 3; f++) {
      _pdir.copy(_dir)
        .addScaledVector(_right, (Math.random() - 0.5) * 0.5)
        .addScaledVector(_up, (Math.random() - 0.5) * 0.3)
        .normalize();
      _hpB.copy(_origin).addScaledVector(_pdir, range * (0.6 + Math.random() * 0.4));
      this._spawnBolt(_muzzleWorld, _hpB, w);
    }

    let hits = 0, anyHit = false;
    for (let i = 0; i < list.length && hits < maxHits; i++) {
      const t = list[i];
      if (!t || !t.alive) continue;
      _oc.subVectors(t.position, _origin);
      const dist = _oc.length();
      if (dist > range + (t.radius || 0.5)) continue;
      _oc.multiplyScalar(1 / (dist || 1));
      if (_oc.dot(_dir) < cosHalf) continue;
      _hpB.copy(t.position);
      try { t.onHit?.(this.damage, _hpB.clone()); } catch (e) { /* keep going */ }
      if (this._fx) this._fx.impactSpark(_hpB, _dir, 'energy', 1.0);
      hits++; anyHit = true;
    }
    // Occasional scorch on the ground ahead (HIGH/ULTRA, rate-limited by chance).
    if (this._fx && this._vfxHigh() && typeof this._fx.decal === 'function' && Math.random() < 0.3) {
      _hpB.copy(_origin).addScaledVector(_dir, Math.min(range, 8));
      this._fx.decal(_hpB, 1.2, 'scorch');
    }
    if (anyHit) this.audio.playHit?.();
  }

  // Vajra — chain lightning: hit the foe under the reticle, then arc to the
  // nearest un-hit foes within range, the bolt weakening with each jump.
  _fireChain(list) {
    const w = this._weapon;
    this._fireCommon(1.0, 1.4);
    const ex = this._excl; let n = 0;

    let maxDist = this._rangedReach();
    if (this._terrainSampler) {
      const gt = this._marchTerrain(_origin, _dir, maxDist);
      if (gt > 0) maxDist = gt;
    }

    let t = this._scanRay(list, _origin, _dir, maxDist, w.aimRadius || 2.0, ex, n);
    _hpA.copy(_muzzleWorld);
    if (!t) {
      _hpB.copy(_origin).addScaledVector(_dir, maxDist);
      this._spawnBolt(_muzzleWorld, _hpB, w);
      if (this._fx && typeof this._fx.arc === 'function') {
        this._fx.arc(_muzzleWorld, _hpB, 0.5, 0.8, 1.0, { segments: 5, life: 0.1, width: 0.05, jitter: 0.4 });
      }
      return;
    }

    const chain = w.chainCount || 5;
    const fall = w.chainFalloff || 0.85;
    let dmg = this.damage;
    let anyHit = false;
    for (let c = 0; c < chain && t; c++) {
      _hpB.copy(t.position);
      try { t.onHit?.(dmg, _hpB.clone()); } catch (e) { /* keep going */ }
      anyHit = true;
      this._spawnBolt(_hpA, _hpB, w);
      if (this._fx) {
        if (typeof this._fx.arc === 'function') this._fx.arc(_hpA, _hpB, 0.55, 0.85, 1.0, { segments: 5, life: 0.1, width: 0.06, jitter: 0.5 });
        this._fx.impactSpark(_hpB, _up, 'energy', 1.0);
      }
      ex[n++] = t; if (n >= ex.length) break;
      _hpA.copy(_hpB);
      dmg *= fall;
      t = this._scanNearestPoint(list, _hpA, w.chainRange || 13, ex, n);
    }
    if (anyHit) this.audio.playHit?.();
  }

  // ----- Hit-resolution helpers (allocation-free: scratch + the preallocated
  // exclude buffer). _scanRay writes the along-ray distance to this._scanAlong. -----
  _isExcluded(t, exclude, n) {
    for (let i = 0; i < n; i++) if (exclude[i] === t) return true;
    return false;
  }

  // Nearest alive (not-excluded) target whose sphere intersects the aim column.
  _scanRay(list, origin, dir, maxDist, radius, exclude, excludeN) {
    let best = null, bestAlong = Infinity;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.alive) continue;
      if (this._isExcluded(t, exclude, excludeN)) continue;
      _oc.subVectors(t.position, origin);
      const along = _oc.dot(dir);
      const tr = (t.radius || 0.5) + radius;
      if (along < -tr || along > maxDist + tr) continue;
      _tmp.copy(origin).addScaledVector(dir, along < 0 ? 0 : along);
      if (_tmp.distanceTo(t.position) <= tr && along < bestAlong) {
        bestAlong = along; best = t;
      }
    }
    this._scanAlong = bestAlong === Infinity ? 0 : bestAlong;
    return best;
  }

  // Nearest alive (not-excluded) target to a world point, within `range`.
  _scanNearestPoint(list, point, range, exclude, excludeN) {
    let best = null, bestD = range * range;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.alive) continue;
      if (this._isExcluded(t, exclude, excludeN)) continue;
      _oc.subVectors(t.position, point);
      const d2 = _oc.lengthSq();
      if (d2 < bestD) { bestD = d2; best = t; }
    }
    return best;
  }

  // ----- Weapon switching (number-key / weapon-wheel / touch friendly) -----
  get arsenal() {
    const out = [];
    for (let i = 0; i < this._arsenal.length; i++) {
      const w = this._arsenal[i];
      out.push({ id: w.id, name: w.name, behavior: w.behavior, index: i });
    }
    return out;
  }

  get weapon() {
    const w = this._weapon;
    return { id: w.id, name: w.name, behavior: w.behavior, index: this._weaponIndex };
  }

  get weaponIndex() { return this._weaponIndex; }

  /** Select a weapon by string id or numeric index. Returns the active id. */
  setWeapon(id) {
    let idx = -1;
    if (typeof id === 'number') {
      if (id >= 0 && id < this._arsenal.length) idx = id;
    } else {
      idx = this._arsenal.findIndex((w) => w.id === id);
    }
    if (idx < 0 || idx === this._weaponIndex) return this._weapon.id;

    // Stash the outgoing weapon's ammo so swapping back restores it.
    const cur = this._ammoStore[this._weapon.id];
    if (cur) { cur.ammo = this.ammo; cur.reserveAmmo = this.reserveAmmo; }

    // Drop any in-progress reload/charge cleanly on the swap.
    this._cancelCharge();
    this.isReloading = false;
    this._reloadAngle = 0;
    this._reloadTimer = 0;
    this._autoReloadDelay = 0;

    this._weaponIndex = idx;
    this._weapon = this._arsenal[idx];
    this._applyWeaponStats(this._weapon);

    const st = this._ammoStore[this._weapon.id];
    this.ammo = st ? st.ammo : this.magSize;
    this.reserveAmmo = st ? st.reserveAmmo : this.reserve;

    this._cooldown = Math.max(this._cooldown, 0.18);   // brief swap lockout
    this._applyWeaponVisual();
    if (this.audio.playWeaponSwitch) this.audio.playWeaponSwitch();
    else this.audio.playModeSwitch?.();
    return this._weapon.id;
  }

  /** Cycle to the next weapon in the arsenal. Returns the active id. */
  cycleWeapon() {
    return this.setWeapon((this._weaponIndex + 1) % this._arsenal.length);
  }

  _applyWeaponStats(w) {
    // Live stats = the weapon's BASE stats × the external multipliers, so a
    // perk like +Damage applies over whichever astra is currently equipped.
    const m = this._statMul || { dmgMul: 1, fireRateMul: 1, ammoMul: 1, reloadMul: 1 };
    this.magSize = Math.max(1, Math.round(w.magSize * m.ammoMul));
    this.reserve = Math.max(0, Math.round(w.reserve * m.ammoMul));
    this.damage = w.damage * m.dmgMul;
    this.range = w.range;
    this.fireRate = w.fireRate * m.fireRateMul;
    this.spread = w.spread;
    this.reloadTime = w.reloadTime * m.reloadMul;
    if (w.chargeCost != null) this.chargeCost = w.chargeCost;
  }

  /**
   * Set external stat multipliers (progression perks) applied ON TOP of the
   * CURRENT weapon's base stats. Re-derives the live stats immediately and — via
   * _applyWeaponStats() — again on every setWeapon()/cycleWeapon(), so perks
   * follow whichever astra is equipped rather than a captured baseline.
   *
   * Only stat CAPACITIES scale (magSize/reserve via ammoMul); the live ammo
   * COUNT is preserved (and clamped if the magazine would overflow), so changing
   * perks never silently refills or empties the gun.
   */
  setStatMultipliers(m) {
    m = m || {};
    const s = this._statMul;
    s.dmgMul = _posMul(m.dmgMul);
    s.fireRateMul = _posMul(m.fireRateMul);
    s.ammoMul = _posMul(m.ammoMul);
    s.reloadMul = _posMul(m.reloadMul);
    this._applyWeaponStats(this._weapon);          // re-derive over the equipped base
    if (this.ammo > this.magSize) this.ammo = this.magSize;
    return this._statMul;
  }

  // Recolor the divine gem + its glow to match the active weapon (the Sharanga
  // keeps deferring to its fire-mode tint).
  _applyWeaponVisual() {
    const g = (this._weapon.id === 'astra') ? this._mode.gem : this._weapon.gem;
    if (this._gemMesh && this._gemMesh.material && this._gemMesh.material.emissive) {
      this._gemMesh.material.emissive.setHex(g);
    }
    if (this._gemLight) this._gemLight.color.setHex(g);
  }

  // ----- Primary-fire mode system (charged secondary is independent) -----
  get fireMode() { return this._mode.id; }

  setFireMode(id) {
    let idx = -1;
    if (typeof id === 'number') {
      if (id >= 0 && id < FIRE_MODES.length) idx = id;
    } else {
      idx = FIRE_MODES.findIndex((m) => m.id === id);
    }
    if (idx < 0) return this._mode.id;        // unknown id → no change
    this._modeIndex = idx;
    this._mode = FIRE_MODES[idx];
    this._applyModeVisual();
    this.audio.playModeSwitch?.();
    return this._mode.id;
  }

  cycleFireMode() {
    return this.setFireMode((this._modeIndex + 1) % FIRE_MODES.length);
  }

  // Per-mode visual tell: recolor the divine gem (+ mag-window glow + gem light).
  // Fire modes only tint the Sharanga astra; other weapons own the gem color.
  _applyModeVisual() {
    if (this._weapon && this._weapon.id !== 'astra') return;
    const g = this._mode.gem;
    if (this._gemMesh && this._gemMesh.material && this._gemMesh.material.emissive) {
      this._gemMesh.material.emissive.setHex(g);
    }
    if (this._gemLight) this._gemLight.color.setHex(g);
  }

  // ----- Charged secondary fire ("Brahmastra") -----
  get isCharging() { return this._charging; }
  get chargeLevel() { return this._charge; }   // 0..1, for an optional HUD bar

  /** Begin holding to charge. Safe to call repeatedly; ignored if it can't start. */
  startCharge() {
    if (this._charging) return;
    if (this.isReloading || this._chargeCd > 0) return;
    if (this.ammo <= 0) { this.audio.playEmpty?.(); return; }
    this._charging = true;
    this._charge = 0;
    this.audio.startChargeSound?.();
  }

  _cancelCharge() {
    if (!this._charging) return;
    this._charging = false;
    this._charge = 0;
    this.audio.stopChargeSound?.();
  }

  /**
   * Release the charge → a high-damage PIERCING astra beam scaled by charge.
   * Hits every alive target within a (charge-widened) beam radius along the aim
   * ray via the SAME onHit contract, so it works for all factions/elites. A weak
   * charge fires a weak blast. Consumes ammo + sets a short cooldown.
   */
  releaseCharge(targets) {
    if (!this._charging) return;
    this._charging = false;
    this.audio.stopChargeSound?.();
    const charge = this._charge;
    this._charge = 0;

    if (this.isReloading || this.ammo <= 0) { this.audio.playEmpty?.(); return; }

    const cost = Math.min(this.chargeCost, this.ammo);
    this.ammo -= cost;
    this._chargeCd = this.chargeCooldown;
    this._cooldown = Math.max(this._cooldown, 0.25);   // briefly lock out normal fire

    // Charge-scaled power: weak tap → modest; full hold → devastating.
    const blastDamage = this.damage * (2 + 6 * charge);   // ~2x .. 8x normal
    const beamR = 1.4 + 3.6 * charge;                     // pierce/AoE column width

    // Heavy recoil.
    this._recoilZ = Math.min(this._recoilZ + 0.28, 0.42);
    this._recoilPitch = Math.min(this._recoilPitch + 0.42, 0.62);

    // Aim ray (no spread for the deliberate charged shot).
    this.camera.getWorldPosition(_origin);
    _dir.set(0, 0, -1).applyQuaternion(this.camera.quaternion);

    // End point: terrain march or max range (the beam reaches the impact).
    let dist = this._rangedReach();
    let groundImpact = false;
    if (this._terrainSampler) {
      const gt = this._marchTerrain(_origin, _dir, dist);
      if (gt > 0) { dist = gt; groundImpact = true; }
    }

    // Pierce: damage EVERY alive target whose center lies within the beam column.
    const list = targets || this._targets || [];
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (!t || !t.alive) continue;
      _oc.subVectors(t.position, _origin);
      const along = _oc.dot(_dir);
      if (along < 0 || along > dist + 6) continue;          // behind, or past the impact
      _tmp.copy(_origin).addScaledVector(_dir, along);      // closest point on the ray
      if (_tmp.distanceTo(t.position) <= (t.radius || 0.5) + beamR) {
        try { t.onHit?.(blastDamage, _tmp.clone()); } catch (e) { /* keep going */ }
      }
    }

    // Spectacle: big flash + thick twin tracer + AoE explosion (capped in fx).
    this.muzzleObj.getWorldPosition(_muzzleWorld);
    this._pulseMuzzleLight(0x9fd0ff, 2.4);
    const endPoint = _origin.clone().addScaledVector(_dir, dist);
    // Dramatic self-contained astra: big release flash + a thick blue beam wrapped
    // around a white-hot core, both charge-scaled (pooled).
    this._spawnMuzzleFlash(0x9fd0ff, 2.2 + charge * 2.0);
    this._spawnBolt(_muzzleWorld, endPoint, { id: 'ASTRA', tracer: 0x9fd0ff, _w: 0.06 + charge * 0.10 });
    this._spawnBolt(_muzzleWorld, endPoint, { id: 'ASTRA_CORE', tracer: 0xffffff, _w: 0.02 + charge * 0.035 });
    if (this._fx) {
      this._fx.muzzleFlash(_muzzleWorld, _dir);
      if (typeof this._fx.explosion === 'function') this._fx.explosion(endPoint, 2 + 4 * charge);
      if (groundImpact) {
        if (typeof this._fx.shockwave === 'function') this._fx.shockwave(endPoint, 3 + 4 * charge);
        if (typeof this._fx.decal === 'function') this._fx.decal(endPoint, 1.5 + 2 * charge, 'scorch');
      }
    }

    this.audio.playExplosion?.();
    this.audio.playShot?.();
  }

  reload() {
    if (this.isReloading) return;
    if (this.ammo >= this.magSize) return;
    if (this.reserveAmmo <= 0) return;
    this._cancelCharge();              // can't reload mid-charge; drop the charge cleanly
    this.isReloading = true;
    this._reloadTimer = this.reloadTime;
    this.audio.playReload?.();
  }

  update(dt, targets) {
    if (targets) this._targets = targets;
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;

    if (this._cooldown > 0) this._cooldown -= dt;
    if (this._chargeCd > 0) this._chargeCd -= dt;
    if (this._charging) this._charge = Math.min(1, this._charge + dt / this.chargeTime);

    if (this._autoReloadDelay > 0) {
      this._autoReloadDelay -= dt;
      if (this._autoReloadDelay <= 0 && this.ammo <= 0 && !this.isReloading) {
        this.reload();
      }
    }

    if (this.isReloading) {
      this._reloadTimer -= dt;
      const u = 1 - Math.max(0, this._reloadTimer) / this.reloadTime;
      const a = u < 0.5 ? (u * 2) : (1 - (u - 0.5) * 2);
      this._reloadAngle = a * 0.65;
      if (this._reloadTimer <= 0) {
        this.isReloading = false;
        this._reloadAngle = 0;
        const need = this.magSize - this.ammo;
        const take = Math.min(need, this.reserveAmmo);
        this.ammo += take;
        this.reserveAmmo -= take;
      }
    }

    // Exponential decay toward rest. The pitch (muzzle-climb) settles a touch
    // slower than the back-kick so the barrel climbs then eases down — visual only.
    const decayZ = Math.exp(-dt * 10);
    const decayP = Math.exp(-dt * 8.0);
    this._recoilZ *= decayZ;
    this._recoilPitch *= decayP;
    if (Math.abs(this._recoilZ) < 1e-4) this._recoilZ = 0;
    if (Math.abs(this._recoilPitch) < 1e-4) this._recoilPitch = 0;

    this._bobTime += dt * (6 + this._bobAmount * 6);
    const bobAmp = 0.014 * this._bobAmount;
    const bobX = Math.cos(this._bobTime) * bobAmp;
    const bobY = Math.sin(this._bobTime * 2) * bobAmp * 0.6;

    // Idle/inspect sway — gentle drift + roll when standing still (fades out
    // as movement bob takes over). Aim settles (steadier) the longer you hold
    // still without firing; recoil/movement immediately unsettles it.
    this._idleTime += dt;
    const stationary = this._bobAmount < 0.05 && this._recoilZ < 0.012;
    if (stationary) this._steady = Math.min(1, this._steady + dt * 1.2);
    else this._steady = Math.max(0, this._steady - dt * 4);
    const idle = (1 - this._bobAmount) * (1 - 0.55 * this._steady);
    const swayX = Math.sin(this._idleTime * 0.8) * 0.006 * idle;
    const swayY = Math.sin(this._idleTime * 1.1 + 1.0) * 0.005 * idle;
    const swayYaw = Math.sin(this._idleTime * 0.6) * 0.02 * idle;

    // Charge-up pose: draw the astra back with a rising tremor as it builds.
    let chX = 0, chY = 0, chZ = 0;
    if (this._charging) {
      const c = this._charge;
      chZ = c * 0.05;
      const tremor = c * 0.004;
      chX = Math.sin(this._idleTime * 60) * tremor;
      chY = Math.cos(this._idleTime * 55) * tremor;
    }
    this.pivot.position.set(bobX + swayX + chX, bobY + swayY + chY, this._recoilZ + chZ);
    this.pivot.rotation.set(this._recoilPitch - this._reloadAngle, swayYaw, swayYaw * 0.5);

    // Resident muzzle light decay (quadratic falloff).
    if (this._muzzleLightLife > 0) {
      this._muzzleLightLife -= dt;
      const k = Math.max(0, this._muzzleLightLife / this._muzzleLightMax);
      this._muzzleLight.intensity = this._muzzleLightPeak * k * k;
    } else if (this._muzzleLight && this._muzzleLight.intensity !== 0) {
      this._muzzleLight.intensity = 0;
    }
    // Divine gem: idle spin, glowing harder + larger while charging the astra.
    if (this._gemMesh) {
      this._gemMesh.rotation.y += dt * (1.2 + this._charge * 6);
      const tE = this._charging ? this._gemBaseEmissive + this._charge * 3.0 : this._gemBaseEmissive;
      const tL = this._charging ? this._gemBaseLight + this._charge * 2.2 : this._gemBaseLight;
      const tS = this._charging ? 1 + this._charge * 0.5 : 1;
      const k = Math.min(1, dt * 10);
      const mat = this._gemMesh.material;
      mat.emissiveIntensity += (tE - mat.emissiveIntensity) * k;
      if (this._gemLight) this._gemLight.intensity += (tL - this._gemLight.intensity) * k;
      const s = this._gemMesh.scale.x + (tS - this._gemMesh.scale.x) * k;
      this._gemMesh.scale.setScalar(s);
    }

    this._updateVfx(dt);
  }

  // ----- Pooled VFX (pre-allocated; no per-shot or per-frame allocation). Bright
  // bits are additive and fade via opacity, so they bloom out cheaply. Heavier
  // extras (smoke, charge particles) only ever ACTIVATE on HIGH/ULTRA. -----
  _vfxHigh() {
    const t = qualityManager && qualityManager.params && qualityManager.params.tier;
    return t === 'high' || t === 'ultra';
  }

  _makeGlowTexture() {
    const s = 64;
    const cv = document.createElement('canvas');
    cv.width = cv.height = s;
    const ctx = cv.getContext('2d');
    const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    g.addColorStop(0.0, 'rgba(255,255,255,1)');
    g.addColorStop(0.45, 'rgba(255,255,255,0.45)');
    g.addColorStop(1.0, 'rgba(255,255,255,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, s, s);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  _initVfxPools() {
    // Bolt pool widened from 24 → 40 to comfortably cover the multi-hit astras
    // (Gandiva fan, Vajra chain, Sudarshana pierce+ricochet) without ever
    // allocating per shot. Bolts live ~0.13s, so even rapid fire recycles fast.
    const BOLT_N = 40, FLASH_N = 5, CHARGE_N = 12, SMOKE_N = 5;
    this._glowTex = this._makeGlowTexture();
    this._boltGeo = new THREE.CylinderGeometry(1, 1, 1, 6, 1, true); // unit; scaled per shot
    this._quadGeo = new THREE.PlaneGeometry(1, 1);
    const mkMat = (opts) => new THREE.MeshBasicMaterial(Object.assign({
      transparent: true, opacity: 0, depthWrite: false, toneMapped: false,
    }, opts));

    // Glowing tracer bolts (world-space additive cylinders).
    this._bolts = [];
    for (let i = 0; i < BOLT_N; i++) {
      const mat = mkMat({ color: 0xffffff, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(this._boltGeo, mat);
      mesh.visible = false; mesh.frustumCulled = false; mesh.renderOrder = 4;
      this.scene.add(mesh);
      this._bolts.push({ mesh, mat, life: 0, maxLife: 0.13, w: 0.03, active: false });
    }

    // Muzzle flash (camera-space, parented to the gun: white core + per-mode halo).
    this._mflashes = [];
    for (let i = 0; i < FLASH_N; i++) {
      const coreMat = mkMat({ map: this._glowTex, color: 0xffffff, blending: THREE.AdditiveBlending });
      const haloMat = mkMat({ map: this._glowTex, color: 0xffd9a0, blending: THREE.AdditiveBlending });
      const core = new THREE.Mesh(this._quadGeo, coreMat);
      const halo = new THREE.Mesh(this._quadGeo, haloMat);
      core.position.set(0, 0, -0.52); halo.position.set(0, 0, -0.52);
      core.visible = halo.visible = false;
      core.renderOrder = halo.renderOrder = 7;
      this.pivot.add(halo); this.pivot.add(core);
      this._mflashes.push({ core, halo, coreMat, haloMat, cb: 0.2, hb: 0.5, life: 0, maxLife: 0.06, active: false });
    }

    // Charge particles (camera-space; HIGH/ULTRA only) — orbit + spiral into the muzzle.
    this._chargeP = [];
    for (let i = 0; i < CHARGE_N; i++) {
      const mat = mkMat({ map: this._glowTex, color: 0x6aaaff, blending: THREE.AdditiveBlending });
      const mesh = new THREE.Mesh(this._quadGeo, mat);
      mesh.visible = false; mesh.renderOrder = 7;
      this.pivot.add(mesh);
      this._chargeP.push({ mesh, mat, ang: (i / CHARGE_N) * TAU });
    }
    this._chargeActive = false;

    // Muzzle smoke (world-space; HIGH/ULTRA only) — soft drifting puff.
    this._smoke = [];
    for (let i = 0; i < SMOKE_N; i++) {
      const mat = mkMat({ map: this._glowTex, color: 0x8a857a });
      const mesh = new THREE.Mesh(this._quadGeo, mat);
      mesh.visible = false; mesh.frustumCulled = false; mesh.renderOrder = 3;
      this.scene.add(mesh);
      this._smoke.push({ mesh, mat, life: 0, maxLife: 0.6, vx: 0, vy: 0, vz: 0, active: false });
    }
  }

  _spawnBolt(start, end, mode) {
    let b = null;
    for (let i = 0; i < this._bolts.length; i++) { if (!this._bolts[i].active) { b = this._bolts[i]; break; } }
    if (!b) return;
    _bdir.subVectors(end, start);
    const len = _bdir.length();
    if (len < 0.05) return;
    _bdir.multiplyScalar(1 / len);
    const w = (mode && (mode._w != null ? mode._w : mode.boltW))
      || (mode && mode.id === 'TRISHULA' ? 0.05 : (mode && mode.id === 'RAPID' ? 0.022 : 0.03));
    _bmid.addVectors(start, end).multiplyScalar(0.5);
    b.mesh.position.copy(_bmid);
    b.mesh.quaternion.setFromUnitVectors(_Y, _bdir);
    b.mesh.scale.set(w, len, w);
    b.w = w;
    b.mat.color.setHex((mode && mode.tracer) || 0xfff2b8);
    b.mat.opacity = 1;
    b.mesh.visible = true;
    b.active = true; b.life = b.maxLife;
  }

  _spawnMuzzleFlash(colorHex, scale) {
    scale = scale || 1;
    let f = null;
    for (let i = 0; i < this._mflashes.length; i++) { if (!this._mflashes[i].active) { f = this._mflashes[i]; break; } }
    if (!f) return;
    f.coreMat.color.setHex(0xffffff);
    f.haloMat.color.setHex(colorHex || 0xffd9a0);
    f.coreMat.opacity = 1; f.haloMat.opacity = 0.85;
    const base = 0.34 * scale;
    f.cb = base * 0.55; f.hb = base * 1.6;
    f.core.scale.set(f.cb, f.cb, 1);
    f.halo.scale.set(f.hb, f.hb, 1);
    f.core.rotation.z = Math.random() * TAU;
    f.halo.rotation.z = Math.random() * TAU;
    f.core.visible = f.halo.visible = true;
    f.active = true; f.life = f.maxLife;
  }

  _spawnSmoke(worldPos) {
    let s = null;
    for (let i = 0; i < this._smoke.length; i++) { if (!this._smoke[i].active) { s = this._smoke[i]; break; } }
    if (!s) return;
    s.mesh.position.copy(worldPos);
    s.mesh.quaternion.copy(this.camera.quaternion);
    s.mesh.scale.set(0.28, 0.28, 1);
    s.mat.color.setHex(0x8a857a);
    s.mat.opacity = 0.32;
    s.vx = (Math.random() - 0.5) * 0.4;
    s.vy = 0.5 + Math.random() * 0.5;
    s.vz = (Math.random() - 0.5) * 0.4;
    s.mesh.visible = true;
    s.active = true; s.life = s.maxLife;
  }

  _updateVfx(dt) {
    // Tracer bolts: fade + slightly taper (soft trail look), then recycle.
    for (let i = 0; i < this._bolts.length; i++) {
      const b = this._bolts[i];
      if (!b.active) continue;
      b.life -= dt;
      if (b.life <= 0) { b.active = false; b.mesh.visible = false; continue; }
      const k = b.life / b.maxLife;
      b.mat.opacity = k;
      const ws = b.w * (0.45 + 0.55 * k);
      b.mesh.scale.x = ws; b.mesh.scale.z = ws;
    }
    // Muzzle flashes: fade + slight grow.
    for (let i = 0; i < this._mflashes.length; i++) {
      const f = this._mflashes[i];
      if (!f.active) continue;
      f.life -= dt;
      if (f.life <= 0) { f.active = false; f.core.visible = f.halo.visible = false; continue; }
      const k = f.life / f.maxLife;
      const grow = 1 + (1 - k) * 0.6;
      f.coreMat.opacity = k;
      f.haloMat.opacity = k * 0.85;
      f.core.scale.set(f.cb * grow, f.cb * grow, 1);
      f.halo.scale.set(f.hb * grow, f.hb * grow, 1);
    }
    // Muzzle smoke: drift up + grow + fade (billboard to camera).
    for (let i = 0; i < this._smoke.length; i++) {
      const s = this._smoke[i];
      if (!s.active) continue;
      s.life -= dt;
      if (s.life <= 0) { s.active = false; s.mesh.visible = false; continue; }
      const k = s.life / s.maxLife;
      s.mesh.position.x += s.vx * dt;
      s.mesh.position.y += s.vy * dt;
      s.mesh.position.z += s.vz * dt;
      s.mesh.quaternion.copy(this.camera.quaternion);
      const sc = 0.28 + (1 - k) * 0.7;
      s.mesh.scale.set(sc, sc, 1);
      s.mat.opacity = k * 0.32;
    }
    // Charge build-up particles (HIGH/ULTRA): orbit + spiral inward, brightening.
    if (this._charging && this._vfxHigh()) {
      this._chargeActive = true;
      const c = this._charge;
      const col = (this._weapon && this._weapon.id !== 'astra' && this._weapon.gem)
        || (this._mode && this._mode.gem) || 0x6aaaff;
      for (let i = 0; i < this._chargeP.length; i++) {
        const p = this._chargeP[i];
        p.ang += dt * (2.5 + c * 9);
        const a = p.ang + i * 0.9;
        const r = 0.30 * (1 - c) + 0.05;     // spiral toward the muzzle as it charges
        p.mesh.position.set(Math.cos(a) * r, Math.sin(a) * r, -0.52 + Math.sin(a * 2.0) * 0.04);
        const sc = 0.03 + c * 0.05;
        p.mesh.scale.set(sc, sc, 1);
        p.mat.color.setHex(col);
        p.mat.opacity = 0.25 + c * 0.65;
        if (!p.mesh.visible) p.mesh.visible = true;
      }
    } else if (this._chargeActive) {
      this._chargeActive = false;
      for (let i = 0; i < this._chargeP.length; i++) {
        this._chargeP[i].mesh.visible = false;
        this._chargeP[i].mat.opacity = 0;
      }
    }
  }

  dispose() {
    this._cancelCharge();   // stop any in-progress charge hum
    document.removeEventListener('player:fire', this._onFireEvt);
    document.removeEventListener('player:reload', this._onReloadEvt);

    if (this.group && this.group.parent) {
      this.group.parent.remove(this.group);
    }

    // Pooled VFX teardown — detach BEFORE the group.traverse below so the shared
    // bolt/quad geometry + glow texture aren't double-freed by the traverse.
    for (const b of (this._bolts || [])) { this.scene.remove(b.mesh); if (b.mat) b.mat.dispose(); }
    for (const f of (this._mflashes || [])) {
      if (f.core.parent) f.core.parent.remove(f.core);
      if (f.halo.parent) f.halo.parent.remove(f.halo);
      if (f.coreMat) f.coreMat.dispose();
      if (f.haloMat) f.haloMat.dispose();
    }
    for (const p of (this._chargeP || [])) { if (p.mesh.parent) p.mesh.parent.remove(p.mesh); if (p.mat) p.mat.dispose(); }
    for (const s of (this._smoke || [])) { this.scene.remove(s.mesh); if (s.mat) s.mat.dispose(); }
    if (this._boltGeo) { this._boltGeo.dispose(); this._boltGeo = null; }
    if (this._quadGeo) { this._quadGeo.dispose(); this._quadGeo = null; }
    if (this._glowTex) { this._glowTex.dispose(); this._glowTex = null; }
    this._bolts = []; this._mflashes = []; this._chargeP = []; this._smoke = [];

    if (this.group) {
      this.group.traverse((obj) => {
        if (obj.geometry && typeof obj.geometry.dispose === 'function') obj.geometry.dispose();
        if (obj.material) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) if (m && typeof m.dispose === 'function') m.dispose();
        }
      });
    }
    if (this._detailN) { this._detailN.dispose(); this._detailN = null; }
  }
}

export default Weapon;
