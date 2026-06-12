/**
 * weapon.js — the controller-driven VR ARSENAL (6 astras).
 *
 * Ported (as data + VR-native behaviors) from the flat game's 6-weapon system.
 * All aim is controller-relative (mesh on the grip, raycast from the target-ray);
 * fire on trigger; finite per-weapon magazine + reserve; controller-button reload
 * (wired in main/vrInput); HAPTICS on fire/dry-fire/reload via onHaptic.
 *
 * Weapons (faithful stats from androidx/.../engine/weapon.js):
 *   1 Sharanga          hitscan   — fast precise bolt
 *   2 Sudarshana Chakra pierce    — slow, heavy, pierces everything on the ray
 *   3 Trishula          cleave    — short-range frontal cleave (hits a cone)
 *   4 Gandiva           multishot — 3-arrow spread bow
 *   5 Agneyastra        cone      — short flamethrower (wide multi-ray)
 *   6 Vajra             chain     — chain lightning that arcs between foes
 *
 * TRUE-3D: gun, muzzle flash (sphere), tracers (3D line segments between real
 * points) and impacts (spheres). No sprites/points (see engine/guard3d.js).
 */

import * as THREE from 'three';

const TRACER_POOL = 24;
const IMPACT_POOL = 16;

export const ARSENAL = [
  { id: 'astra', name: 'Sharanga', behavior: 'hitscan', magSize: 30, reserve: 240, damage: 42, range: 240, fireRate: 9, reloadTime: 1.4, spread: 0.014, tracer: 0xfff2b8, gem: 0x6aaaff },
  { id: 'chakra', name: 'Sudarshana Chakra', behavior: 'pierce', magSize: 8, reserve: 64, damage: 72, range: 200, fireRate: 2.4, reloadTime: 2.2, spread: 0.004, tracer: 0x9fe8ff, gem: 0x49d6ff },
  { id: 'trishula', name: 'Trishula', behavior: 'cleave', magSize: 18, reserve: 108, damage: 60, range: 16, fireRate: 2.0, reloadTime: 1.9, spread: 0.02, tracer: 0xffc070, gem: 0xffae5a },
  { id: 'gandiva', name: 'Gandiva', behavior: 'multishot', pellets: 3, magSize: 24, reserve: 144, damage: 25, range: 220, fireRate: 1.8, reloadTime: 2.0, spread: 0.05, tracer: 0xd8ffd0, gem: 0x9affc0 },
  { id: 'agneya', name: 'Agneyastra', behavior: 'cone', pellets: 6, magSize: 64, reserve: 256, damage: 15, range: 22, fireRate: 7, reloadTime: 2.4, spread: 0.20, tracer: 0xff8a3a, gem: 0xff6a2a },
  { id: 'vajra', name: 'Vajra', behavior: 'chain', chain: 4, chainRadius: 18, magSize: 18, reserve: 120, damage: 42, range: 220, fireRate: 3, reloadTime: 1.8, spread: 0.006, tracer: 0xbfe0ff, gem: 0x8fd0ff },
];

export function createWeapon({ getTargets, onHaptic } = {}) {
  // ---- Held weapon model (attached to the right grip by main.js) ----
  const mesh = new THREE.Group();
  mesh.name = 'weapon';
  const hiltMat = new THREE.MeshStandardMaterial({ color: 0x3a2412, roughness: 0.6, metalness: 0.3 });
  const goldMat = new THREE.MeshStandardMaterial({ color: 0xb8860b, roughness: 0.35, metalness: 0.85, emissive: 0x5a3d05, emissiveIntensity: 0.4 });
  const gemMat = new THREE.MeshStandardMaterial({ color: 0x6fd0ff, roughness: 0.1, metalness: 0.0, emissive: 0x3fa8ff, emissiveIntensity: 1.6 });

  const gripMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.022, 0.10, 10), hiltMat);
  gripMesh.rotation.x = Math.PI * 0.5; gripMesh.position.set(0, -0.01, 0.02); mesh.add(gripMesh);
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.016, 0.16, 10), goldMat);
  barrel.rotation.x = Math.PI * 0.5; barrel.position.set(0, 0.01, -0.08); mesh.add(barrel);
  const magazine = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.06, 0.045), hiltMat);
  magazine.position.set(0, -0.05, 0.0); mesh.add(magazine);
  const magHomeY = magazine.position.y;
  const gem = new THREE.Mesh(new THREE.OctahedronGeometry(0.022, 0), gemMat);
  gem.position.set(0, 0.03, 0.0); mesh.add(gem);
  const muzzle = new THREE.Object3D(); muzzle.position.set(0, 0.01, -0.16); mesh.add(muzzle);
  const muzzleFlash = new THREE.Mesh(new THREE.SphereGeometry(0.04, 10, 10), new THREE.MeshBasicMaterial({ color: 0xfff2c0, transparent: true, opacity: 0 }));
  muzzleFlash.position.copy(muzzle.position); mesh.add(muzzleFlash);

  // ---- Pools (world space) ----
  const fxRoot = new THREE.Group(); fxRoot.name = 'weapon-fx';
  const tracers = [];
  for (let i = 0; i < TRACER_POOL; i++) {
    const g = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]);
    const m = new THREE.LineBasicMaterial({ color: 0xfff2b8, transparent: true, opacity: 0 });
    const line = new THREE.Line(g, m); line.frustumCulled = false; line.visible = false;
    tracers.push({ line, life: 0 }); fxRoot.add(line);
  }
  let tracerIdx = 0;
  const impacts = [];
  for (let i = 0; i < IMPACT_POOL; i++) {
    const m = new THREE.Mesh(new THREE.SphereGeometry(0.12, 10, 10), new THREE.MeshBasicMaterial({ color: 0xffd9a0, transparent: true, opacity: 0 }));
    m.visible = false; impacts.push({ mesh: m, life: 0 }); fxRoot.add(m);
  }
  let impactIdx = 0;

  const _m = new THREE.Matrix4();
  const _origin = new THREE.Vector3();
  const _dir = new THREE.Vector3();
  const _tmpDir = new THREE.Vector3();
  const _muzzleW = new THREE.Vector3();
  const _end = new THREE.Vector3();
  const _tp = new THREE.Vector3();
  const _prev = new THREE.Vector3();
  const _co = new THREE.Vector3();

  // ---- Per-weapon ammo + active state ----
  const ammoStore = ARSENAL.map((w) => ({ ammo: w.magSize, reserve: w.reserve }));
  let wi = 0;                 // weapon index
  let cfg = ARSENAL[wi];
  let cooldown = 0, flash = 0, dryCooldown = 0, reloadAnim = 0;
  let reloading = false, reloadT = 0;
  let _dmgMul = 1, _fireRateMul = 1; // progression perks (setStatMultipliers)

  function applyWeaponLook() {
    gem.material.color.setHex(cfg.gem);
    gem.material.emissive.setHex(cfg.gem);
  }
  applyWeaponLook();

  function haptic(type) { if (typeof onHaptic === 'function') onHaptic(type); }

  function spawnTracer(from, to, color) {
    const t = tracers[tracerIdx]; tracerIdx = (tracerIdx + 1) % TRACER_POOL;
    const pos = t.line.geometry.attributes.position;
    pos.setXYZ(0, from.x, from.y, from.z); pos.setXYZ(1, to.x, to.y, to.z); pos.needsUpdate = true;
    t.line.material.color.setHex(color); t.line.visible = true; t.line.material.opacity = 0.95; t.life = 0.12;
  }
  function spawnImpact(at) {
    const im = impacts[impactIdx]; impactIdx = (impactIdx + 1) % IMPACT_POOL;
    im.mesh.position.copy(at); im.mesh.scale.setScalar(0.4); im.mesh.visible = true; im.mesh.material.opacity = 0.95; im.life = 0.18;
  }

  function rayFrom(controller, spread) {
    _m.identity().extractRotation(controller.matrixWorld);
    _origin.setFromMatrixPosition(controller.matrixWorld);
    _dir.set(0, 0, -1).applyMatrix4(_m).normalize();
    if (spread) {
      _dir.x += (Math.random() - 0.5) * spread;
      _dir.y += (Math.random() - 0.5) * spread;
      _dir.z += (Math.random() - 0.5) * spread;
      _dir.normalize();
    }
  }

  // Ray-vs-sphere against the ENTITY target shape {position, radius, alive, onHit}.
  // Returns the distance t>=0 along the ray to the sphere, or -1 (miss/behind).
  function raySphere(center, radius) {
    _co.subVectors(center, _origin);
    const tca = _co.dot(_dir);
    if (tca < 0) return -1;
    const r = radius || 0.6;
    const d2 = _co.lengthSq() - tca * tca;
    const r2 = r * r;
    if (d2 > r2) return -1;
    const t = tca - Math.sqrt(r2 - d2);
    return t < 0 ? tca : t;
  }
  function castNearest(targets) {
    let best = null; let bestT = cfg.range;
    for (let i = 0; i < targets.length; i++) {
      const tt = targets[i]; if (!tt || !tt.alive || !tt.position) continue;
      const t = raySphere(tt.position, tt.radius);
      if (t >= 0 && t < bestT) { bestT = t; best = tt; }
    }
    return best ? { t: bestT, target: best } : null;
  }
  function damage(target, dmg, pointVec) {
    if (target && typeof target.onHit === 'function') target.onHit(dmg * _dmgMul, pointVec.clone());
    spawnImpact(pointVec);
  }
  function setStatMultipliers(m = {}) {
    _dmgMul = (typeof m.dmgMul === 'number' && m.dmgMul > 0) ? m.dmgMul : 1;
    _fireRateMul = (typeof m.fireRateMul === 'number' && m.fireRateMul > 0) ? m.fireRateMul : 1;
  }

  function fire(controller) {
    if (!controller || reloading || cooldown > 0) return false;
    const store = ammoStore[wi];
    if (store.ammo <= 0) { if (dryCooldown <= 0) { haptic('empty'); dryCooldown = 0.35; } return false; }
    cooldown = 1 / (cfg.fireRate * _fireRateMul); store.ammo -= 1;
    muzzle.getWorldPosition(_muzzleW);
    const targets = (typeof getTargets === 'function') ? getTargets() : [];

    if (cfg.behavior === 'multishot' || cfg.behavior === 'cone') {
      const n = cfg.pellets || 3;
      for (let i = 0; i < n; i++) {
        rayFrom(controller, cfg.spread);
        const hit = castNearest(targets);
        _end.copy(_origin).addScaledVector(_dir, hit ? hit.t : cfg.range);
        spawnTracer(_muzzleW, _end, cfg.tracer);
        if (hit) damage(hit.target, cfg.damage, _end);
      }
    } else if (cfg.behavior === 'pierce') {
      rayFrom(controller, cfg.spread);
      for (let i = 0; i < targets.length; i++) {
        const tt = targets[i]; if (!tt || !tt.alive || !tt.position) continue;
        const t = raySphere(tt.position, tt.radius);
        if (t >= 0 && t <= cfg.range) { _tp.copy(_origin).addScaledVector(_dir, t); damage(tt, cfg.damage, _tp); }
      }
      _end.copy(_origin).addScaledVector(_dir, cfg.range);
      spawnTracer(_muzzleW, _end, cfg.tracer);
    } else if (cfg.behavior === 'cleave') {
      rayFrom(controller, 0);
      _end.copy(_origin).addScaledVector(_dir, cfg.range);
      spawnTracer(_muzzleW, _end, cfg.tracer);
      for (let i = 0; i < targets.length; i++) {
        const tt = targets[i]; if (!tt || !tt.alive || !tt.position) continue;
        _tmpDir.subVectors(tt.position, _origin); const dist = _tmpDir.length();
        if (dist > cfg.range) continue;
        _tmpDir.normalize();
        if (_tmpDir.dot(_dir) > 0.55) damage(tt, cfg.damage, tt.position);
      }
    } else if (cfg.behavior === 'chain') {
      rayFrom(controller, cfg.spread);
      const hit = castNearest(targets);
      _end.copy(_origin).addScaledVector(_dir, hit ? hit.t : cfg.range);
      spawnTracer(_muzzleW, _end, cfg.tracer);
      if (hit) {
        damage(hit.target, cfg.damage, _end);
        const hitSet = new Set([hit.target]); _prev.copy(_end);
        for (let j = 0; j < (cfg.chain || 3); j++) {
          let best = null; let bestD = cfg.chainRadius * cfg.chainRadius;
          for (let i = 0; i < targets.length; i++) {
            const tt = targets[i]; if (!tt || !tt.alive || hitSet.has(tt) || !tt.position) continue;
            const d = tt.position.distanceToSquared(_prev);
            if (d < bestD) { bestD = d; best = tt; }
          }
          if (!best) break;
          spawnTracer(_prev, best.position, cfg.tracer);
          damage(best, cfg.damage * 0.8, best.position);
          hitSet.add(best); _prev.copy(best.position);
        }
      }
    } else { // hitscan
      rayFrom(controller, cfg.spread);
      const hit = castNearest(targets);
      _end.copy(_origin).addScaledVector(_dir, hit ? hit.t : cfg.range);
      spawnTracer(_muzzleW, _end, cfg.tracer);
      if (hit) damage(hit.target, cfg.damage, _end);
    }

    flash = 1; haptic('fire');
    if (store.ammo <= 0) haptic('empty');
    return true;
  }

  function startReload() {
    const store = ammoStore[wi];
    if (reloading || store.ammo >= cfg.magSize || store.reserve <= 0) return false;
    reloading = true; reloadT = cfg.reloadTime; haptic('reloadStart'); return true;
  }
  function finishReload() {
    const store = ammoStore[wi];
    const need = cfg.magSize - store.ammo; const take = Math.min(need, store.reserve);
    store.ammo += take; store.reserve -= take; reloading = false; reloadT = 0; haptic('reloadEnd');
  }

  function setWeapon(idx) {
    if (idx < 0 || idx >= ARSENAL.length || idx === wi) return;
    wi = idx; cfg = ARSENAL[wi]; reloading = false; reloadT = 0; cooldown = 0; applyWeaponLook();
    haptic('swap');
  }
  function cycleWeapon(dir = 1) { setWeapon((wi + dir + ARSENAL.length) % ARSENAL.length); }

  function update(dt) {
    if (cooldown > 0) cooldown -= dt;
    if (dryCooldown > 0) dryCooldown -= dt;
    if (reloading) { reloadT -= dt; if (reloadT <= 0) finishReload(); }
    const reloadTarget = reloading ? 1 : 0;
    reloadAnim += (reloadTarget - reloadAnim) * Math.min(1, dt * 10);
    mesh.rotation.x = -reloadAnim * 0.5; mesh.position.y = -reloadAnim * 0.03;
    magazine.position.y = magHomeY - reloadAnim * 0.07;
    gem.material.emissiveIntensity = reloading ? 0.3 : (1.2 + Math.sin(performance.now() * 0.005) * 0.4);
    if (flash > 0) { flash = Math.max(0, flash - dt * 9); muzzleFlash.material.opacity = flash * 0.9; muzzleFlash.scale.setScalar(0.6 + flash * 0.8); }
    for (let i = 0; i < tracers.length; i++) { const t = tracers[i]; if (t.life > 0) { t.life -= dt; t.line.material.opacity = Math.max(0, t.life / 0.12) * 0.95; if (t.life <= 0) t.line.visible = false; } }
    for (let i = 0; i < impacts.length; i++) { const im = impacts[i]; if (im.life > 0) { im.life -= dt; const k = Math.max(0, im.life / 0.18); im.mesh.material.opacity = k * 0.95; im.mesh.scale.setScalar(0.4 + (1 - k) * 1.4); if (im.life <= 0) im.mesh.visible = false; } }
  }

  function getState() {
    const store = ammoStore[wi];
    return {
      ammo: store.ammo, magSize: cfg.magSize, reserve: store.reserve,
      reloading, reloadProgress: reloading ? 1 - Math.max(0, reloadT) / cfg.reloadTime : 0,
      empty: store.ammo <= 0, weaponName: cfg.name, weaponId: cfg.id, weaponIndex: wi,
    };
  }

  return { mesh, fxRoot, fire, startReload, setWeapon, cycleWeapon, setStatMultipliers, update, getState };
}

export default createWeapon;
