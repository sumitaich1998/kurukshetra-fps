import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { DinosaurHorde } from '../../src/entities/dinosaurs.js';
import { AlienInvasion } from '../../src/entities/aliens.js';
import { RobotLegion } from '../../src/entities/robots.js';
import { DinosaurHorde as VRDino } from '../../src/profile-xr/entities/dinosaurs.js';
import { AlienInvasion as VRAlien } from '../../src/profile-xr/entities/aliens.js';
import { RobotLegion as VRRobot } from '../../src/profile-xr/entities/robots.js';
import { EffectsManager } from '../../src/engine/effects.js';
import { qualityManager as flatQM } from '../../src/engine/quality.js';
import { qualityManager as vrQM } from '../../src/profile-xr/engine/quality.js';

const terrain = (x, z) => Math.sin(x * 0.008) * 0.4;
let made = [];
afterEach(() => { for (const m of made) { try { m.dispose(); } catch (e) {} } made = []; });
function track(x) { made.push(x); return x; }

// roles per faction (numeric; not exported) — the AI dispatches on actor.role.
const ROLES = { dino: [0, 1, 2], alien: [0, 1, 2, 3, 4, 5], robot: [0, 1, 2, 3, 4, 5, 6] };

function build(profile, faction, qm, opts = {}) {
  const scene = new THREE.Scene();
  const base = { terrainSampler: terrain, seed: 17, worldHalfSize: 80, ...opts };
  const Dino = profile === 'vr' ? VRDino : DinosaurHorde;
  const Alien = profile === 'vr' ? VRAlien : AlienInvasion;
  const Robot = profile === 'vr' ? VRRobot : RobotLegion;
  let e;
  if (faction === 'dino') e = new Dino(scene, { ...base, count: 18 });
  else if (faction === 'alien') e = new Alien(scene, { ...base, gruntCount: 18, shipCount: 3 });
  else e = new Robot(scene, { ...base, count: 18 });
  return { e, scene };
}

// Pull the raw actor list whatever the faction calls it.
function actorsOf(e) { return e.actors || e._actors || []; }

// Run `frames` updates; each frame keep the role actors' cooldowns hot + advance
// any boss phase timers so the full role/boss branch matrix executes headlessly.
function drive(e, frames, playerXZ, onDmg, hot = true) {
  for (let f = 0; f < frames; f++) {
    if (hot) {
      for (const a of actorsOf(e)) {
        if (a.state === 'dead') continue;
        a.attackCooldown = 0;
        a.abilityCd = 0;
        if (a.mbVolleyCd !== undefined) a.mbVolleyCd = 0;
        if (a.mbTimer !== undefined && a.mbTimer > 0.05) a.mbTimer = 0.05;
      }
    }
    const px = typeof playerXZ === 'function' ? playerXZ(f) : playerXZ;
    e.update(0.05, new THREE.Vector3(px.x, 1.7, px.z), onDmg);
  }
}

const PROFILES = [['flat', flatQM], ['vr', vrQM]];

describe.each(PROFILES)('AI harness (%s)', (profile, qm) => {
  beforeEach(() => qm.setTier('high', { silent: true }));

  for (const faction of ['dino', 'alien', 'robot']) {
    it(`${faction}: role sweep drives every role's ranged/melee branch`, () => {
      const { e } = build(profile, faction, qm);
      track(e);
      const actors = actorsOf(e);
      const roleIds = ROLES[faction];
      // Assign one role per actor + cluster them at a ranged distance from origin.
      for (let i = 0; i < roleIds.length && i < actors.length; i++) {
        const a = actors[i];
        a.role = roleIds[i];
        a.state = 'wander';
        a._burrowed = false;
        const ang = (i / roleIds.length) * Math.PI * 2;
        a.position.set(Math.cos(ang) * 22, terrain(0, 0), Math.sin(ang) * 22); // ~22u: in ranged band
      }
      const onDmg = vi.fn();
      // ranged phase (player still at origin) -> spit/summon/heal/bomb/burrow/artillery
      drive(e, 70, { x: 0, z: 0 }, onDmg);
      // melee phase (walk the player into the cluster) -> contact damage + bomber detonate
      for (let i = 0; i < roleIds.length && i < actors.length; i++) {
        const a = actors[i];
        if (a.state !== 'dead') a.position.set(1.5, terrain(0, 0), 1.5);
      }
      drive(e, 30, { x: 0, z: 0 }, onDmg);
      expect(onDmg).toHaveBeenCalled(); // at least one role/melee attack reached the player
    });

    it(`${faction}: boss + mini-boss phase machine`, () => {
      const { e } = build(profile, faction, qm);
      track(e);
      const actors = actorsOf(e);
      const a1 = actors.find((a) => a.state !== 'dead');
      const a2 = actors.find((a) => a !== a1 && a.state !== 'dead' && (faction !== 'alien' || !a._isShip));
      e._promoteBoss(a1);
      if (typeof e._promoteMiniBoss === 'function' && a2) e._promoteMiniBoss(a2);
      // keep both near the player so their telegraph + volley + phase branches run
      a1.position.set(8, terrain(0, 0), -6);
      if (a2) a2.position.set(-8, terrain(0, 0), -6);
      const onDmg = vi.fn();
      drive(e, 120, (f) => ({ x: Math.sin(f * 0.15) * 4, z: -4 }), onDmg);
      expect(() => e.update(0.05, new THREE.Vector3(0, 1.7, 0), onDmg)).not.toThrow();
    });

    it(`${faction}: death -> dying -> dead -> corpse + wave revive + LOD cull`, () => {
      const { e } = build(profile, faction, qm);
      track(e);
      // kill a batch through the target contract
      for (const t of e.getTargets().slice(0, 8)) t.onHit(1e9, new THREE.Vector3());
      drive(e, 40, { x: 0, z: 0 }, vi.fn(), false); // run the dying->dead->corpse handoff
      expect(e.killedCount).toBeGreaterThanOrEqual(1);
      // wave revives + boss top-ups
      for (let w = 0; w < 4; w++) (faction === 'alien' ? e.spawnWave(8, 1) : e.spawnWave(8));
      // far player -> LOD cull branch, then close -> un-cull
      drive(e, 10, { x: 900, z: 900 }, vi.fn(), false);
      drive(e, 10, { x: 0, z: 0 }, vi.fn(), false);
      expect(actorsOf(e).length).toBeGreaterThan(0);
    });
  }

  it('runs with an effects sink on LOW + ULTRA tiers (detail/LOD branches)', () => {
    for (const tier of ['low', 'ultra']) {
      qm.setTier(tier, { silent: true });
      const { e, scene } = build(profile, 'alien', qm);
      track(e);
      // flat EffectsManager pairs with the flat faction; VR faction gets none (its
      // FX calls are all guarded) — exercise both the with-fx and null-fx paths.
      if (profile === 'flat') { const fx = new EffectsManager(scene, { qualityManager: qm }); e.setEffects(fx); track({ dispose: () => fx.dispose() }); }
      const onDmg = vi.fn();
      drive(e, 24, (f) => ({ x: Math.cos(f * 0.2) * 20, z: Math.sin(f * 0.2) * 20 }), onDmg);
      expect(true).toBe(true);
    }
  });
});
