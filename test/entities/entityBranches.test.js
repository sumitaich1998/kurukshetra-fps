import { describe, it, expect, afterEach, vi } from 'vitest';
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

const terrain = (x, z) => Math.sin(x * 0.01) * 0.5 + Math.cos(z * 0.013) * 0.4;
const obstacle = (x, z) => (x > 40 && x < 60 ? 8 : null); // a wall to exercise LOS + spawn-avoid
let made = [];
afterEach(() => { for (const m of made) { try { m.dispose(); } catch (e) {} } made = []; });
function track(x) { made.push(x); return x; }
function actorsOf(e) { return e.actors || e._actors || []; }

const TIERS = ['low', 'medium', 'high', 'ultra'];
const BUILDERS = {
  'flat-dino': (qm) => new DinosaurHorde(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, count: 16, seed: 5, worldHalfSize: 120 }),
  'flat-alien': (qm) => new AlienInvasion(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, gruntCount: 16, shipCount: 4, seed: 6, worldHalfSize: 120 }),
  'flat-robot': (qm) => new RobotLegion(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, count: 16, seed: 7, worldHalfSize: 120 }),
  'vr-dino': () => new VRDino(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, count: 12, seed: 5, worldHalfSize: 120 }),
  'vr-alien': () => new VRAlien(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, gruntCount: 12, shipCount: 3, seed: 6, worldHalfSize: 120 }),
  'vr-robot': () => new VRRobot(new THREE.Scene(), { terrainSampler: terrain, obstacleSampler: obstacle, count: 12, seed: 7, worldHalfSize: 120 }),
};

// LOD distance bands relative to the quality contract: full(<55), mid(<120),
// cull-edge(~200), far(>cull). Sweeping the player across them hits the
// near/mid/far LOD + the staggered far-update throttle branches.
const BANDS = [3, 90, 170, 600];

describe.each(Object.keys(BUILDERS))('LOD + tier + corpse branch sweep: %s', (key) => {
  const qm = key.startsWith('vr') ? vrQM : flatQM;

  it('runs every tier across every LOD band with corpses + projectiles', () => {
    for (const tier of TIERS) {
      qm.setTier(tier, { silent: true });
      const e = track(BUILDERS[key](qm));
      // half the field already engaged near the player so ranged roles fire +
      // melee connects; spread the rest out for the far/cull bands.
      const actors = actorsOf(e);
      for (let i = 0; i < actors.length; i++) {
        const a = actors[i];
        const d = BANDS[i % BANDS.length];
        a.position.set(d, terrain(d, 0), 0);
        if (i % 3 === 0 && a.role !== undefined) a.role = (i % 5); // mix in ranged/special roles
      }
      const onDmg = vi.fn();
      for (let f = 0; f < 18; f++) {
        for (const a of actors) { if (a.state !== 'dead') { a.attackCooldown = 0; a.abilityCd = 0; } }
        e.update(0.05, new THREE.Vector3(BANDS[f % BANDS.length], 1.7, 0), onDmg);
      }
      // kill a chunk -> corpse spawn at this tier's corpse-cap factor
      for (const t of e.getTargets().slice(0, 8)) t.onHit(1e9, new THREE.Vector3());
      for (let f = 0; f < 20; f++) e.update(0.05, new THREE.Vector3(2, 1.7, 0), onDmg);
      // wave revive + boss top-up, then a couple frames of boss AI
      (key.indexOf('alien') >= 0 ? e.spawnWave(6, 1) : e.spawnWave(6));
      for (let f = 0; f < 6; f++) e.update(0.05, new THREE.Vector3(2, 1.7, 0), onDmg);
      expect(e.killedCount).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('flat entities with an effects sink drive the elite-aura + hit/death FX branches', () => {
  it('aura marker, ember/smolder, hit + death FX across factions', () => {
    flatQM.setTier('ultra', { silent: true });
    const scene = new THREE.Scene();
    const fx = new EffectsManager(scene, { qualityManager: flatQM });
    const horde = track(new DinosaurHorde(scene, { terrainSampler: terrain, count: 14, seed: 9, worldHalfSize: 80 }));
    horde.setEffects(fx);
    // a boss + a mini-boss + an elite near the player drive the aura/telegraph FX
    horde._promoteBoss(horde.actors[0]);
    horde._promoteMiniBoss(horde.actors.find((a) => !a.spec.flying && !a.boss));
    for (let i = 0; i < 30; i++) {
      horde.actors[0].position.set(4, terrain(4, 0), -4);
      horde.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn());
      fx.update(0.05, new THREE.Vector3(0, 2, 6));
    }
    // damage the boss to ~death so the enrage-aura flare branch runs
    const bt = horde.getTargets().find((t) => t._actor.boss);
    if (bt) { for (let k = 0; k < 5; k++) bt.onHit(50, new THREE.Vector3(0, 2, -4)); horde.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn()); }
    fx.dispose();
    expect(true).toBe(true);
  });
});
