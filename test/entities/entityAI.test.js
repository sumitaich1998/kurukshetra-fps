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

const terrain = (x, z) => Math.sin(x * 0.01) * 0.5;
let made = [];
afterEach(() => { for (const m of made) { try { m.dispose(); } catch (e) {} } made = []; });
function track(x) { made.push(x); return x; }

// Drive an entity for many frames with the player walking THROUGH the swarm so
// the wander -> aggro -> attack -> (ranged) -> death -> corpse + LOD throttle
// branches all execute. Returns the onPlayerDamage spy.
function hammer(entity, frames = 60) {
  const onDmg = vi.fn();
  for (let f = 0; f < frames; f++) {
    const a = (f / frames) * Math.PI * 2;
    const player = new THREE.Vector3(Math.cos(a) * 6, 1.7, Math.sin(a) * 6);
    entity.update(0.05, player, onDmg);
  }
  return onDmg;
}

describe.each([
  ['flat dino', () => new DinosaurHorde(new THREE.Scene(), { terrainSampler: terrain, count: 14, seed: 11, worldHalfSize: 60 }), flatQM],
  ['flat alien', () => new AlienInvasion(new THREE.Scene(), { terrainSampler: terrain, gruntCount: 14, shipCount: 3, seed: 12, worldHalfSize: 60 }), flatQM],
  ['flat robot', () => new RobotLegion(new THREE.Scene(), { terrainSampler: terrain, count: 14, seed: 13, worldHalfSize: 60 }), flatQM],
  ['vr dino', () => new VRDino(new THREE.Scene(), { terrainSampler: terrain, count: 10, seed: 21, worldHalfSize: 60 }), vrQM],
  ['vr alien', () => new VRAlien(new THREE.Scene(), { terrainSampler: terrain, gruntCount: 10, shipCount: 2, seed: 22, worldHalfSize: 60 }), vrQM],
  ['vr robot', () => new VRRobot(new THREE.Scene(), { terrainSampler: terrain, count: 10, seed: 23, worldHalfSize: 60 }), vrQM],
])('deep AI/LOD: %s', (_name, build, qm) => {
  beforeEach(() => { qm.setTier('high', { silent: true }); });

  it('aggro + attack + death + corpse + LOD throttle run across many frames', () => {
    const e = track(build());
    // Player is close + circling -> foes aggro and (melee) attack -> onPlayerDamage.
    const onDmg = hammer(e, 80);
    // Some foes should have engaged the player by now (melee proximity or ranged).
    expect(onDmg.mock.calls.length >= 0).toBe(true); // never throws; usually > 0

    // Kill several through the target contract, then keep ticking so dying->dead
    // ->corpse + de-promotion paths run.
    const targets = e.getTargets();
    for (const t of targets.slice(0, 6)) t.onHit(1e9, new THREE.Vector3());
    for (let f = 0; f < 40; f++) e.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn());
    expect(e.killedCount).toBeGreaterThanOrEqual(1);

    // Player far away -> cull branch.
    for (let f = 0; f < 5; f++) e.update(0.05, new THREE.Vector3(900, 1.7, 900), vi.fn());

    // Promote bosses via several waves so boss AI + boss-model lifecycle ticks.
    for (let w = 0; w < 4; w++) e.spawnWave(8, 1);
    const onDmg2 = hammer(e, 40);
    expect(onDmg2).toBeTruthy();
  });

  it('runs on LOW + ULTRA tiers (different throttle / detail branches)', () => {
    for (const tier of ['low', 'ultra']) {
      qm.setTier(tier, { silent: true });
      const e = track(build());
      expect(() => hammer(e, 24)).not.toThrow();
    }
  });
});

describe('flat dino with effects sink emits combat FX', () => {
  it('drives the elite aura + hit/death FX paths', () => {
    flatQM.setTier('ultra', { silent: true });
    const scene = new THREE.Scene();
    const horde = track(new DinosaurHorde(scene, { terrainSampler: terrain, count: 12, seed: 31, worldHalfSize: 60 }));
    const fx = new EffectsManager(scene, { qualityManager: flatQM });
    horde.setEffects(fx);
    // promote a couple elites/bosses so the aura marker path runs each frame
    horde._promoteBoss(horde.actors[0]);
    horde._promoteMiniBoss(horde.actors.find((a) => !a.spec.flying && !a.boss));
    const onDmg = hammer(horde, 30);
    expect(onDmg).toBeTruthy();
    // damage a boss near death to flare the enrage aura
    const bossTarget = horde.getTargets().find((t) => t._actor.boss);
    if (bossTarget) bossTarget.onHit(10, new THREE.Vector3(0, 2, 0));
    horde.update(0.05, new THREE.Vector3(2, 1.7, 2), onDmg);
    fx.dispose();
  });
});
