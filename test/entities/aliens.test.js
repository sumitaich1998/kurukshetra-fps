import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { AlienInvasion } from '../../src/entities/aliens.js';
import { qualityManager } from '../../src/engine/quality.js';

const terrain = () => 0;
let made = [];
function invasion(opts = {}) {
  const scene = new THREE.Scene();
  const inv = new AlienInvasion(scene, { terrainSampler: terrain, gruntCount: 16, shipCount: 3, seed: 7, worldHalfSize: 200, ...opts });
  made.push(inv);
  return inv;
}
afterEach(() => { for (const inv of made) { try { inv.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

describe('construction', () => {
  it('requires scene + terrainSampler', () => {
    const scene = new THREE.Scene();
    expect(() => new AlienInvasion(null, { terrainSampler: terrain })).toThrow(/scene/);
    expect(() => new AlienInvasion(scene, {})).toThrow(/terrainSampler/);
  });
  it('builds grunts + ships with a target each and starts all alive', () => {
    const inv = invasion();
    expect(inv.getTargets().length).toBeGreaterThan(0);
    expect(inv.aliveCount).toBeGreaterThan(0);
    expect(inv.killedCount).toBe(0);
    expect(inv.totalCount).toBe(inv.gruntCount + inv.shipCount);
  });
});

describe('target contract (hit sphere lifted to body center)', () => {
  it('grunt target center is lifted above the feet by the aim offset', () => {
    const inv = invasion();
    const t = inv.getTargets().find((x) => x._entity && !x._entity._isShip);
    expect(t).toBeTruthy();
    expect(t.position.y).toBeGreaterThan(t._entity.position.y);
    expect(t.radius).toBeGreaterThan(0);
  });
});

describe('damage + death', () => {
  it('onHit lowers HP; lethal damage kills + increments killedCount', () => {
    const inv = invasion();
    const t = inv.getTargets()[0];
    const e = t._entity;
    const hp0 = e.hp;
    t.onHit(5, new THREE.Vector3());
    expect(e.hp).toBeLessThan(hp0);
    t.onHit(1e9, new THREE.Vector3());
    expect(e.state).toBe('dying');
    expect(inv.killedCount).toBe(1);
    inv._refreshTargetAlive();
    expect(t.alive).toBe(false);
  });
});

describe('boss caps + REGRESSION: Mega-Warlord promotion + husk de-promote', () => {
  it('bossScale multiplies the concurrent boss caps', () => {
    const inv = invasion({ bossScale: 10 });
    expect(inv._bossMax).toBeGreaterThan(1);
    expect(inv._bossMax % 1).toBe(0);
  });

  it('_promoteBoss resets actor.role + flags it boss/elite with fixed HP', () => {
    const inv = invasion();
    const actor = inv._actors[0];
    actor.role = 5; // sentinel non-ROLE_NONE
    inv._promoteBoss(actor);
    expect(actor.boss).toBe(true);
    expect(actor.elite).toBe(true);
    expect(actor.role).not.toBe(5);     // reset to ROLE_NONE (no kiting/summoning)
    expect(inv._bosses).toContain(actor);
    expect(actor._hpMax).toBe(actor.hp);
  });

  it('a dead Mega-Warlord husk clears entity.boss (no phantom revive)', () => {
    const inv = invasion();
    const actor = inv._actors[0];
    inv._promoteBoss(actor);
    inv._applyDamageTo(actor, 1e9, null);   // -> dying, removed from _bosses, still boss for FX
    expect(actor.state).toBe('dying');
    expect(inv._bosses).not.toContain(actor);
    actor.dyingTimer = 0.01;
    inv._tickGrunt(actor, 0.05, new THREE.Vector3(0, 1.7, 0), () => {});
    expect(actor.state).toBe('dead');
    expect(actor.boss).toBe(false);          // de-promoted at the dead handoff
  });

  it('mini-boss promotion also resets role + clears the husk on death', () => {
    const inv = invasion();
    const actor = inv._actors.find((a) => a.species != null);
    actor.role = 9;
    inv._promoteMiniBoss(actor);
    expect(actor.miniBoss).toBe(true);
    expect(actor.role).not.toBe(9);
    inv._applyDamageTo(actor, 1e9, null);
    expect(actor.miniBoss).toBe(false);      // mini-boss de-promoted inline on death
    expect(inv.bossKilledCount).toBeGreaterThanOrEqual(1);
  });
});

describe('spawnWave + update', () => {
  it('spawnWave advances the wave + scales HP', () => {
    const inv = invasion();
    for (const t of inv.getTargets().slice(0, 5)) t.onHit(1e9, new THREE.Vector3());
    const w0 = inv._waveCount;
    inv.spawnWave(8, 1);
    expect(inv._waveCount).toBe(w0 + 1);
    expect(inv._waveHpMul).toBeGreaterThan(1);
  });

  const tiers = ['low', 'medium', 'high', 'ultra'];
  it.each(tiers)('update runs a frame on %s without throwing', (tier) => {
    qualityManager.setTier(tier, { silent: true });
    const inv = invasion();
    const player = new THREE.Vector3(0, 1.7, 0);
    expect(() => { for (let i = 0; i < 3; i++) inv.update(0.05, player, vi.fn()); }).not.toThrow();
  });

  it('setEffects wires the FX sink', () => {
    const inv = invasion();
    const fx = { impactSpark: vi.fn(), explosion: vi.fn() };
    inv.setEffects(fx);
    inv.getTargets()[0].onHit(5, new THREE.Vector3(0, 1, 0));
    expect(fx.impactSpark).toHaveBeenCalled();
  });
});

describe('dispose', () => {
  it('tears down without throwing', () => {
    const inv = invasion();
    expect(() => inv.dispose()).not.toThrow();
  });
});
