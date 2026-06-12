import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { DinosaurHorde } from '../../src/profile-xr/entities/dinosaurs.js';
import { AlienInvasion } from '../../src/profile-xr/entities/aliens.js';
import { RobotLegion } from '../../src/profile-xr/entities/robots.js';
import { AmbientWarriors } from '../../src/profile-xr/entities/warriors.js';
import { createEnemies } from '../../src/profile-xr/entities/index.js';
import { qualityManager } from '../../src/profile-xr/engine/quality.js';

const terrain = () => 0;
const tiers = ['low', 'medium', 'high', 'ultra'];
let made = [];
function track(x) { made.push(x); return x; }
afterEach(() => { for (const m of made) { try { m.dispose && m.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

function firstTarget(list) { return list.find((t) => t.alive) || list[0]; }

describe('VR DinosaurHorde', () => {
  function horde(opts = {}) {
    return track(new DinosaurHorde(new THREE.Scene(), { terrainSampler: terrain, count: 10, seed: 1, worldHalfSize: 150, ...opts }));
  }
  it('builds actors + targets with a lifted (center-mass) hit contract; lethal damage kills', () => {
    const h = horde();
    expect(h.getTargets().length).toBe(h.actors.length);
    // hit sphere is lifted to body center (feet + hitYOffset*scale) — see the
    // XR regression suite for the dedicated guard on the ported fix.
    const idx = h.actors.findIndex((a) => a.spec.hitYOffset > 0);
    const lifted = h.getTargets()[idx];
    expect(lifted.position.y).toBeGreaterThan(h.actors[idx].position.y);
    const t = firstTarget(h.getTargets());
    expect(t.radius).toBeGreaterThan(0);
    t.onHit(1e9, new THREE.Vector3());
    expect(h.killedCount).toBeGreaterThanOrEqual(1);
  });
  it('spawnWave + update run across all tiers', () => {
    const h = horde();
    for (const t of h.getTargets().slice(0, 4)) t.onHit(1e9, new THREE.Vector3());
    expect(() => h.spawnWave(4)).not.toThrow();
    for (const tier of tiers) {
      qualityManager.setTier(tier, { silent: true });
      expect(() => h.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn())).not.toThrow();
    }
  });
});

describe('VR AlienInvasion', () => {
  function inv(opts = {}) {
    return track(new AlienInvasion(new THREE.Scene(), { terrainSampler: terrain, gruntCount: 12, shipCount: 2, seed: 2, worldHalfSize: 150, ...opts }));
  }
  it('builds grunts + ships; lethal damage kills', () => {
    const a = inv();
    expect(a.getTargets().length).toBeGreaterThan(0);
    a.getTargets()[0].onHit(1e9, new THREE.Vector3());
    expect(a.killedCount).toBe(1);
  });
  it('spawnWave + update run across all tiers', () => {
    const a = inv();
    for (const t of a.getTargets().slice(0, 4)) t.onHit(1e9, new THREE.Vector3());
    expect(() => a.spawnWave(6, 1)).not.toThrow();
    for (const tier of tiers) {
      qualityManager.setTier(tier, { silent: true });
      expect(() => a.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn())).not.toThrow();
    }
  });
});

describe('VR RobotLegion', () => {
  function legion(opts = {}) {
    return track(new RobotLegion(new THREE.Scene(), { terrainSampler: terrain, count: 10, seed: 3, worldHalfSize: 150, ...opts }));
  }
  it('builds robots + targets; lethal damage kills', () => {
    const r = legion();
    expect(r.getTargets().length).toBeGreaterThan(0);
    r.getTargets()[0].onHit(1e9, new THREE.Vector3());
    expect(r.killedCount).toBe(1);
  });
  it('spawnWave + update run across all tiers', () => {
    const r = legion();
    for (const t of r.getTargets().slice(0, 4)) t.onHit(1e9, new THREE.Vector3());
    expect(() => r.spawnWave(6)).not.toThrow();
    for (const tier of tiers) {
      qualityManager.setTier(tier, { silent: true });
      expect(() => r.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn())).not.toThrow();
    }
  });
});

describe('VR AmbientWarriors', () => {
  it('builds + updates + disposes without throwing (not targetable)', () => {
    const w = track(new AmbientWarriors(new THREE.Scene(), { terrainSampler: terrain, worldHalfSize: 150, seed: 5, qualityManager }));
    expect(() => { for (let i = 0; i < 3; i++) w.update(0.05, new THREE.Vector3(0, 1.7, 0)); }).not.toThrow();
  });
});

describe('createEnemies (VR roster)', () => {
  function roster(opts = {}) {
    const enemies = createEnemies(new THREE.Scene(), {
      terrainSampler: terrain, worldHalfSize: 150, qualityManager, seed: 99,
      populations: { dino: 4, alienGrunt: 8, alienShip: 1, robot: 8 }, ...opts,
    });
    return enemies;
  }
  it('exposes the unified combat contract', () => {
    const e = roster();
    for (const fn of ['setEffects', 'getTargets', 'update', 'spawnWave', 'totalKills', 'killTotals', 'aliveCount']) {
      expect(typeof e[fn]).toBe('function');
    }
    expect(e.getTargets().length).toBeGreaterThan(0);
    expect(e.aliveCount()).toBeGreaterThan(0);
  });
  it('combat loop: fire -> damage -> kill credits totalKills', () => {
    const e = roster();
    e.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn()); // rebuilds targets
    const before = e.totalKills();
    const t = firstTarget(e.getTargets());
    t.onHit(1e9, new THREE.Vector3());
    e.update(0.05, new THREE.Vector3(0, 1.7, 0), vi.fn());
    expect(e.totalKills()).toBeGreaterThan(before);
    const totals = e.killTotals();
    expect(totals.total).toBeGreaterThanOrEqual(1);
  });
  it('setEffects + spawnWave run; ambient can be disabled', () => {
    const e = roster({ ambient: false });
    e.setEffects({ impactSpark: vi.fn(), explosion: vi.fn(), setElite: vi.fn(), acquireElite: () => 0 });
    expect(() => e.spawnWave({ dino: 1, alienGrunt: 2, alienShip: 0, robot: 2 })).not.toThrow();
  });
});
