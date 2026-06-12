/**
 * abilities.js — the 6 divine abilities (VR), ported from the flat game's
 * AbilitySystem as data + VR-native true-3D effects.
 *
 *   1 Vayu Dash    (dash)   CD 5s   — instant wind-blink along your facing (comfort: blink, no vection)
 *   2 Kavacha      (shield) CD 16s  — 5s invulnerability bubble (3D sphere)
 *   3 Kala         (time)   CD 22s  — 5s bullet-time (scales the world/enemy sim)
 *   4 Bhumi Astra  (nova)   CD 12s  — shockwave ring: damages/knocks back nearby foes
 *   5 Sanjivani    (heal)   CD 18s  — restores health (3D glow)
 *   6 Pashupatastra(ult)    energy  — ultimate: huge AoE burst; charged by kills
 *
 * Bindings (see main.js / vrInput.js): off-hand X cycles the selected ability;
 * off-hand (left) TRIGGER casts it. HUD shows the selected ability + cooldown.
 *
 * Effects are real 3D meshes (torus rings / spheres) — no sprites (guard3d).
 */

import * as THREE from 'three';

const ENERGY_PER_KILL = 0.12;
const ENERGY_PER_SEC = 0.02;

export const ABILITIES = [
  { id: 'dash', name: 'Vayu Dash', cooldown: 5, duration: 0, color: 0x7fe0ff, dashDist: 6 },
  { id: 'shield', name: 'Kavacha', cooldown: 16, duration: 5, color: 0xffd76b },
  { id: 'time', name: 'Kala', cooldown: 22, duration: 5, color: 0xc9a0ff, timeScale: 0.4 },
  { id: 'nova', name: 'Bhumi Astra', cooldown: 12, duration: 0, color: 0xff9a4a, radius: 16, damage: 80, knockback: 4 },
  { id: 'heal', name: 'Sanjivani', cooldown: 18, duration: 0, color: 0x6dffae, heal: 60 },
  { id: 'ult', name: 'Pashupatastra', cooldown: 0, duration: 0, color: 0xff5a5a, ultimate: true, radius: 60, damage: 400 },
];

export function createAbilities({ scene, player, camera, getTargets, onHeal, onInvuln, onTimeScale, onHaptic } = {}) {
  const slots = ABILITIES.map((def) => ({ def, cd: 0 }));
  let selected = 0;
  let energy = 0;

  // Durations for the two timed abilities.
  let shieldT = 0;
  let timeT = 0;

  // ---- True-3D effect pool (expanding rings) + the shield bubble ----
  const fxRoot = new THREE.Group(); fxRoot.name = 'ability-fx'; scene.add(fxRoot);
  const rings = [];
  for (let i = 0; i < 6; i++) {
    const m = new THREE.Mesh(
      new THREE.TorusGeometry(1, 0.12, 8, 36),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0 }),
    );
    m.rotation.x = -Math.PI / 2; m.visible = false; m.frustumCulled = false;
    rings.push({ mesh: m, life: 0, max: 1, grow: 1 }); fxRoot.add(m);
  }
  let ringIdx = 0;

  const shieldBubble = new THREE.Mesh(
    new THREE.SphereGeometry(0.7, 20, 16),
    new THREE.MeshBasicMaterial({ color: 0xffd76b, transparent: true, opacity: 0.0, side: THREE.BackSide, depthWrite: false }),
  );
  shieldBubble.visible = false; camera.add(shieldBubble);

  const _p = new THREE.Vector3();
  const _fwd = new THREE.Vector3();

  function haptic(type) { if (typeof onHaptic === 'function') onHaptic(type); }

  function spawnRing(at, color, max, grow) {
    const r = rings[ringIdx]; ringIdx = (ringIdx + 1) % rings.length;
    r.mesh.position.copy(at); r.mesh.position.y += 0.4;
    r.mesh.scale.setScalar(0.5); r.mesh.material.color.setHex(color);
    r.mesh.material.opacity = 0.9; r.mesh.visible = true;
    r.life = 0.6; r.max = max; r.grow = grow;
  }

  function aoe(center, radius, dmg) {
    const targets = (typeof getTargets === 'function') ? getTargets() : [];
    const r2 = radius * radius;
    for (let i = 0; i < targets.length; i++) {
      const tgt = targets[i]; if (!tgt || !tgt.alive || !tgt.position) continue;
      if (tgt.position.distanceToSquared(center) <= r2 && typeof tgt.onHit === 'function') {
        tgt.onHit(dmg, tgt.position.clone());
      }
    }
  }

  function cast() {
    const s = slots[selected]; const def = s.def;
    if (def.ultimate) { if (energy < 1) { haptic('deny'); return false; } }
    else if (s.cd > 0) { haptic('deny'); return false; }

    player.getWorldPosition(_p); // rig origin (feet)
    camera.getWorldPosition(_p); _p.y = player.position.y; // use head XZ at ground level

    switch (def.id) {
      case 'dash': {
        camera.getWorldDirection(_fwd); _fwd.y = 0; _fwd.normalize();
        player.position.addScaledVector(_fwd, def.dashDist);
        spawnRing(_p, def.color, 3, 6);
        break;
      }
      case 'shield': {
        shieldT = def.duration; if (onInvuln) onInvuln(true);
        break;
      }
      case 'time': {
        timeT = def.duration; if (onTimeScale) onTimeScale(def.timeScale);
        break;
      }
      case 'nova': {
        spawnRing(_p, def.color, def.radius, 30);
        aoe(_p, def.radius, def.damage, def.knockback);
        break;
      }
      case 'heal': {
        if (onHeal) onHeal(def.heal);
        spawnRing(_p, def.color, 2.5, 5);
        break;
      }
      case 'ult': {
        spawnRing(_p, def.color, def.radius, 80);
        aoe(_p, def.radius, def.damage, 6);
        energy = 0;
        break;
      }
      default: break;
    }
    if (!def.ultimate) s.cd = def.cooldown;
    haptic('cast');
    return true;
  }

  function cycle(dir = 1) { selected = (selected + dir + slots.length) % slots.length; }
  function select(i) { if (i >= 0 && i < slots.length) selected = i; }
  function notifyKill(n = 1) { energy = Math.min(1, energy + ENERGY_PER_KILL * n); }

  function update(dt) {
    for (let i = 0; i < slots.length; i++) if (slots[i].cd > 0) slots[i].cd = Math.max(0, slots[i].cd - dt);
    if (energy < 1) energy = Math.min(1, energy + ENERGY_PER_SEC * dt);

    if (shieldT > 0) { shieldT -= dt; if (shieldT <= 0) { if (onInvuln) onInvuln(false); shieldBubble.visible = false; } else { shieldBubble.visible = true; shieldBubble.material.opacity = 0.12 + 0.05 * Math.sin(performance.now() * 0.01); } }
    if (timeT > 0) { timeT -= dt; if (timeT <= 0 && onTimeScale) onTimeScale(1); }

    for (let i = 0; i < rings.length; i++) {
      const r = rings[i];
      if (r.life > 0) {
        r.life -= dt;
        const k = 1 - Math.max(0, r.life) / 0.6;
        r.mesh.scale.setScalar(0.5 + k * r.grow * (r.max / 6 + 0.5));
        r.mesh.material.opacity = (1 - k) * 0.9;
        if (r.life <= 0) r.mesh.visible = false;
      }
    }
  }

  function getState() {
    const s = slots[selected]; const def = s.def;
    return {
      name: def.name, id: def.id, index: selected, color: def.color, ultimate: !!def.ultimate,
      ready: def.ultimate ? energy >= 1 : s.cd <= 0,
      cdFrac: def.ultimate ? 0 : (def.cooldown ? s.cd / def.cooldown : 0),
      energy,
    };
  }

  return { cast, cycle, select, notifyKill, update, getState };
}

export default createAbilities;
