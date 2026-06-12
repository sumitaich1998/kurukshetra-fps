import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { DinosaurHorde } from '../../src/entities/dinosaurs.js';
import { qualityManager } from '../../src/engine/quality.js';

const terrain = () => 0;
let made = [];
function horde(opts = {}) {
  const scene = new THREE.Scene();
  const h = new DinosaurHorde(scene, { terrainSampler: terrain, count: 12, seed: 99, worldHalfSize: 200, ...opts });
  made.push(h);
  return h;
}
afterEach(() => { for (const h of made) { try { h.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

function firstLiveTarget(h) {
  return h.getTargets().find((t) => t.alive);
}

describe('construction', () => {
  it('requires scene + terrainSampler', () => {
    const scene = new THREE.Scene();
    expect(() => new DinosaurHorde(null, { terrainSampler: terrain })).toThrow(/scene/);
    expect(() => new DinosaurHorde(scene, {})).toThrow(/terrainSampler/);
  });
  it('spawns actors + a target per actor', () => {
    const h = horde({ count: 12 });
    expect(h.actors.length).toBeGreaterThan(0);
    expect(h.getTargets().length).toBe(h.actors.length);
    expect(h.totalCount).toBe(h.actors.length);
    expect(h.aliveCount).toBe(h.actors.length);
    expect(h.killedCount).toBe(0);
  });
});

describe('target contract + REGRESSION: hit sphere lifted to body center', () => {
  it('the hit sphere sits at feet + hitYOffset*scale (NOT at the feet)', () => {
    const h = horde({ count: 24 });
    // find an actor whose species has a positive hitYOffset (e.g. trex/raptor)
    const idx = h.actors.findIndex((a) => a.spec.hitYOffset > 0);
    expect(idx).toBeGreaterThanOrEqual(0);
    const actor = h.actors[idx];
    const t = h.getTargets()[idx];
    const center = t.position;
    expect(center.y).toBeCloseTo(actor.position.y + actor.spec.hitYOffset * actor.scale, 4);
    expect(center.y).toBeGreaterThan(actor.position.y); // lifted above the feet
    expect(t.radius).toBeCloseTo(actor.spec.hitRadius * actor.scale, 4);
  });
});

describe('damage + death', () => {
  it('onHit reduces HP; lethal damage kills (killedCount up, target not alive)', () => {
    const h = horde({ count: 12 });
    const t = firstLiveTarget(h);
    const actor = t._actor;
    const hp0 = actor.hp;
    t.onHit(5, new THREE.Vector3());
    expect(actor.hp).toBeLessThan(hp0);
    t.onHit(1e9, new THREE.Vector3());
    expect(h.killedCount).toBe(1);
    expect(t.alive).toBe(false); // alive getter reads actor.state
  });
  it('damageNearest hits along a ray and reports the kill', () => {
    const h = horde({ count: 12 });
    const a = h.actors[0];
    a.position.set(0, 0, -20); a.state = 'wander';
    h._buildTargetList?.();
    const res = h.damageNearest(new THREE.Vector3(0, a.spec.hitYOffset * a.scale, 0), new THREE.Vector3(0, 0, -1), 1e9, 200);
    expect(res.hit).toBe(true);
    expect(res.killed).toBe(true);
  });
});

describe('boss population scaling + promotion', () => {
  it('REGRESSION: 10x Kurukshetra bossScale multiplies concurrent boss caps', () => {
    const h = horde({ count: 40, bossScale: 10 });
    expect(h._bossConcurrent).toBe(5 * 10);
    expect(h._miniBossConcurrent).toBe(5 * 10);
  });
  it('spawnWave scales wave HP + advances the wave counter', () => {
    const h = horde({ count: 20 });
    // kill a few so spawnWave has dead slots to revive/promote
    for (const t of h.getTargets().slice(0, 6)) t.onHit(1e9, new THREE.Vector3());
    const before = h._waveCount;
    h.spawnWave(4);
    expect(h._waveCount).toBe(before + 1);
    expect(h._waveHpMul).toBeGreaterThan(1);
  });

  it('REGRESSION: a dead Colossus boss husk clears actor.boss (no phantom revive)', () => {
    const h = horde({ count: 12 });
    const actor = h.actors[0];
    h._promoteBoss(actor);
    expect(actor.boss).toBe(true);
    expect(h._bosses).toContain(actor);
    h._killActor(actor);                 // -> dying, freed from _bosses
    expect(h._bosses).not.toContain(actor);
    actor.dyingTimer = 0.01;             // hasten the dying->dead handoff
    h.update(0.05, new THREE.Vector3(0, 1.7, 0), () => {});
    expect(actor.state).toBe('dead');
    expect(actor.boss).toBe(false);      // de-promoted at the dead handoff
  });

  it('mini-boss promotion resets role + flags it elite', () => {
    const h = horde({ count: 12 });
    const actor = h.actors.find((a) => !a.spec.flying);
    actor.role = 99; // sentinel
    h._promoteMiniBoss(actor);
    expect(actor.miniBoss).toBe(true);
    expect(actor.elite).toBe(true);
    expect(actor.role).not.toBe(99); // reset to D_ROLE_NONE
  });
});

describe('update loop across tiers', () => {
  const tiers = ['low', 'medium', 'high', 'ultra'];
  it.each(tiers)('runs a frame on tier %s without throwing', (tier) => {
    qualityManager.setTier(tier, { silent: true });
    const h = horde({ count: 18 });
    const player = new THREE.Vector3(0, 1.7, 0);
    const onDmg = vi.fn();
    expect(() => { for (let i = 0; i < 3; i++) h.update(0.05, player, onDmg); }).not.toThrow();
  });
  it('setEffects wires the FX sink + a hit emits a spark', () => {
    const h = horde({ count: 12 });
    const fx = { impactSpark: vi.fn(), explosion: vi.fn(), setElite: vi.fn(), acquireElite: vi.fn(() => 0), emberTrail: vi.fn() };
    h.setEffects(fx);
    const t = firstLiveTarget(h);
    t.onHit(5, new THREE.Vector3(0, 1, 0));
    expect(fx.impactSpark).toHaveBeenCalled();
  });
});

describe('dispose', () => {
  it('tears down without throwing', () => {
    const h = horde({ count: 12 });
    expect(() => h.dispose()).not.toThrow();
  });
});
