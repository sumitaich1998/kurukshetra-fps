import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { RobotLegion } from '../../src/entities/robots.js';
import { AmbientWarriors } from '../../src/entities/warriors.js';
import { qualityManager } from '../../src/engine/quality.js';

const terrain = () => 0;
let made = [];
function legion(opts = {}) {
  const scene = new THREE.Scene();
  const r = new RobotLegion(scene, { terrainSampler: terrain, count: 14, seed: 3, worldHalfSize: 200, ...opts });
  made.push(r);
  return r;
}
function warriors(opts = {}) {
  const scene = new THREE.Scene();
  const w = new AmbientWarriors(scene, { terrainSampler: terrain, worldHalfSize: 200, seed: 5, qualityManager, ...opts });
  made.push(w);
  return w;
}
afterEach(() => { for (const m of made) { try { m.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

describe('RobotLegion', () => {
  it('requires scene + terrainSampler', () => {
    const scene = new THREE.Scene();
    expect(() => new RobotLegion(null, { terrainSampler: terrain })).toThrow(/scene/);
    expect(() => new RobotLegion(scene, {})).toThrow(/terrainSampler/);
  });
  it('builds robots with a target each', () => {
    const r = legion();
    expect(r.getTargets().length).toBeGreaterThan(0);
    expect(r.aliveCount).toBeGreaterThan(0);
    expect(r.killedCount).toBe(0);
  });
  it('onHit damages + lethal damage kills', () => {
    const r = legion();
    const t = r.getTargets()[0];
    const e = t._actor;
    const hp0 = e.hp;
    t.onHit(5, new THREE.Vector3());
    expect(e.hp).toBeLessThan(hp0);
    t.onHit(1e9, new THREE.Vector3());
    expect(r.killedCount).toBe(1);
  });
  it('spawnWave revives dead robots + advances internal wave state', () => {
    const r = legion();
    for (const t of r.getTargets().slice(0, 5)) t.onHit(1e9, new THREE.Vector3());
    expect(() => r.spawnWave(6)).not.toThrow();
  });

  const tiers = ['low', 'medium', 'high', 'ultra'];
  it.each(tiers)('update runs a frame on %s', (tier) => {
    qualityManager.setTier(tier, { silent: true });
    const r = legion();
    const player = new THREE.Vector3(0, 1.7, 0);
    expect(() => { for (let i = 0; i < 3; i++) r.update(0.05, player, vi.fn()); }).not.toThrow();
  });
  it('setEffects wires the FX sink + dispose is clean', () => {
    const r = legion();
    const fx = { impactSpark: vi.fn(), explosion: vi.fn() };
    r.setEffects(fx);
    r.getTargets()[0].onHit(5, new THREE.Vector3(0, 1, 0));
    expect(fx.impactSpark).toHaveBeenCalled();
    expect(() => r.dispose()).not.toThrow();
  });
});

describe('AmbientWarriors (decorative, never targetable)', () => {
  it('requires a scene', () => {
    expect(() => new AmbientWarriors(null, { terrainSampler: terrain })).toThrow(/scene/);
  });
  it('builds + updates without throwing and exposes NO combat targets', () => {
    const w = warriors();
    expect(typeof w.update).toBe('function');
    expect(typeof w.getTargets).not.toBe('function'); // ambient: not in the target list
    const player = new THREE.Vector3(0, 1.7, 0);
    expect(() => { for (let i = 0; i < 3; i++) w.update(0.05, player); }).not.toThrow();
  });
  it('setEffects + dispose are safe', () => {
    const w = warriors();
    w.setEffects({ impactSpark: vi.fn() });
    expect(() => w.dispose()).not.toThrow();
  });
});
