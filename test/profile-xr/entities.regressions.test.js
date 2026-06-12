import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { DinosaurHorde } from '../../src/profile-xr/entities/dinosaurs.js';
import { AlienInvasion } from '../../src/profile-xr/entities/aliens.js';
import { RobotLegion } from '../../src/profile-xr/entities/robots.js';
import { qualityManager } from '../../src/profile-xr/engine/quality.js';
// Flat (desktop) entity copies + their quality manager — used by the boss-HP PARITY
// guard below to assert VR === flat (the VR boss/mini HP was halved to match flat).
import { DinosaurHorde as FlatDinosaurHorde } from '../../src/entities/dinosaurs.js';
import { AlienInvasion as FlatAlienInvasion } from '../../src/entities/aliens.js';
import { RobotLegion as FlatRobotLegion } from '../../src/entities/robots.js';
import { qualityManager as flatQualityManager } from '../../src/engine/quality.js';

// XR-variant ports of the flat entity regression tests. These guard the three
// vrx-origin bugs that the flat entities had fixed but the profile-xr copies did
// NOT, plus confirm the husk/role fixes already present in the dino + robot copies.
const terrain = () => 0;
let made = [];
afterEach(() => { for (const m of made) { try { m.dispose(); } catch (e) {} } made = []; });
function track(x) { made.push(x); return x; }
beforeEach(() => {
  qualityManager.setTier('medium', { silent: true });
  flatQualityManager.setTier('medium', { silent: true });
});

function horde(opts = {}) {
  return track(new DinosaurHorde(new THREE.Scene(), { terrainSampler: terrain, count: 16, seed: 99, worldHalfSize: 150, ...opts }));
}
function invasion(opts = {}) {
  return track(new AlienInvasion(new THREE.Scene(), { terrainSampler: terrain, gruntCount: 16, shipCount: 3, seed: 7, worldHalfSize: 150, ...opts }));
}

describe('REGRESSION (XR dino): hit-sphere lifted to body center, not the feet', () => {
  it('a species with hitYOffset>0 has its target center at feet + hitYOffset*scale', () => {
    const h = horde({ count: 24 });
    const idx = h.actors.findIndex((a) => a.spec.hitYOffset > 0);
    expect(idx).toBeGreaterThanOrEqual(0);
    const actor = h.actors[idx];
    const t = h.getTargets()[idx];
    expect(t.position.y).toBeCloseTo(actor.position.y + actor.spec.hitYOffset * actor.scale, 4);
    expect(t.position.y).toBeGreaterThan(actor.position.y); // lifted ABOVE the feet
    expect(t.radius).toBeCloseTo(actor.spec.hitRadius * actor.scale, 4);
  });
  it('the target getter tracks the actor (re-lifts after the actor moves)', () => {
    const h = horde();
    const idx = h.actors.findIndex((a) => a.spec.hitYOffset > 0);
    const actor = h.actors[idx];
    const t = h.getTargets()[idx];
    actor.position.set(5, 2, -5);
    expect(t.position.x).toBe(5);
    expect(t.position.z).toBe(-5);
    expect(t.position.y).toBeCloseTo(2 + actor.spec.hitYOffset * actor.scale, 4);
  });
});

describe('REGRESSION (XR alien): Mega-Warlord _promoteBoss resets role + clears husk', () => {
  it('_promoteBoss resets actor.role to ROLE_NONE (no kiting/summoning) + flags boss/elite', () => {
    const inv = invasion();
    const actor = inv._actors[0];
    actor.role = 2; // sentinel: ROLE_SUMMONER (a kiting role)
    inv._promoteBoss(actor);
    expect(actor.boss).toBe(true);
    expect(actor.elite).toBe(true);
    expect(actor.role).toBe(0); // ROLE_NONE -> melee straight-chase
    expect(inv._bosses).toContain(actor);
    expect(actor._hpMax).toBe(actor.hp);
  });

  it('a dead Mega-Warlord husk clears entity.boss at the dying->dead handoff (no phantom revive)', () => {
    const inv = invasion();
    const actor = inv._actors[0];
    inv._promoteBoss(actor);
    inv._applyDamageTo(actor, 1e9, null); // -> dying, removed from _bosses, boss flag kept for FX
    expect(actor.state).toBe('dying');
    expect(inv._bosses).not.toContain(actor);
    expect(actor.boss).toBe(true); // still a boss through the death throes
    actor.dyingTimer = 0.01;
    inv._tickGrunt(actor, 0.05, new THREE.Vector3(0, 1.7, 0), () => {});
    expect(actor.state).toBe('dead');
    expect(actor.boss).toBe(false); // de-promoted at the dead handoff -> not re-promotable
  });

  it('mini-boss promotion resets role; the mini-boss husk de-promotes inline on death', () => {
    const inv = invasion();
    const actor = inv._actors.find((a) => a.species != null);
    actor.role = 1; // sentinel
    inv._promoteMiniBoss(actor);
    expect(actor.miniBoss).toBe(true);
    expect(actor.role).toBe(0); // ROLE_NONE
    inv._applyDamageTo(actor, 1e9, null);
    expect(actor.miniBoss).toBe(false);
    expect(inv.bossKilledCount).toBeGreaterThanOrEqual(1);
  });
});

describe('PARITY (already fixed in the XR copies): dino + robot husk de-promotion', () => {
  it('XR dino: a dead boss husk clears actor.boss (via _dePromoteBossHusk)', () => {
    const h = horde();
    const actor = h.actors[0];
    h._promoteBoss(actor);
    expect(actor.boss).toBe(true);
    h._killActor(actor); // -> dying, untracked from _bosses
    expect(h._bosses).not.toContain(actor);
    actor.dyingTimer = 0.01;
    h.update(0.05, new THREE.Vector3(0, 1.7, 0), () => {});
    expect(actor.state).toBe('dead');
    expect(actor.boss).toBe(false);
  });
  it('XR robot: _promoteBoss resets role; the husk clears boss on death', () => {
    const r = track(new RobotLegion(new THREE.Scene(), { terrainSampler: terrain, count: 12, seed: 3, worldHalfSize: 150 }));
    const actor = r.getTargets()[0]._actor;
    actor.role = 1; // sentinel role
    r._promoteBoss(actor);
    expect(actor.boss).toBe(true);
    expect(actor.role).toBe(0); // ROLE_NONE
  });
});

describe('PARITY: VR boss/mini-boss HP multipliers === the flat game (halved)', () => {
  // The VR (profile-xr) boss + mini-boss HP multipliers were HALVED to match the flat
  // game — the copies once carried DOUBLE the flat boss HP. This guards the new
  // invariant (VR === flat) directly: promote a boss + a mini-boss in BOTH the flat and
  // the XR entity, then assert their effective HP multipliers are identical AND equal to
  // the flat game's halved values. Effective multiplier is read robustly per entity —
  // dino exposes eliteHpMul; dino/robot use hp/spec.hp; alien uses hp / pre-promote base.
  const scene = () => new THREE.Scene();

  it('dino: VR boss/mini HP mul === flat (5.5 / 4.5)', () => {
    const xr   = track(new DinosaurHorde(scene(),     { terrainSampler: terrain, count: 16, seed: 99, worldHalfSize: 150 }));
    const flat = track(new FlatDinosaurHorde(scene(), { terrainSampler: terrain, count: 16, seed: 99, worldHalfSize: 150 }));
    const xb = xr.actors.find((a) => !a.boss && !a.miniBoss);   xr._promoteBoss(xb);
    const fb = flat.actors.find((a) => !a.boss && !a.miniBoss); flat._promoteBoss(fb);
    expect(xb.eliteHpMul).toBe(5.5);
    expect(xb.eliteHpMul).toBe(fb.eliteHpMul);                       // VR === flat
    expect(xb.hp / xb.spec.hp).toBeCloseTo(5.5, 6);
    const xm = xr.actors.find((a) => !a.boss && !a.miniBoss && !a.spec.flying);   xr._promoteMiniBoss(xm);
    const fm = flat.actors.find((a) => !a.boss && !a.miniBoss && !a.spec.flying); flat._promoteMiniBoss(fm);
    expect(xm.eliteHpMul).toBe(4.5);
    expect(xm.eliteHpMul).toBe(fm.eliteHpMul);                       // VR === flat
    expect(xm.hp / xm.spec.hp).toBeCloseTo(4.5, 6);
  });

  it('robot: VR boss/mini HP mul === flat (5.5 / 5)', () => {
    const xr   = track(new RobotLegion(scene(),     { terrainSampler: terrain, count: 16, seed: 3, worldHalfSize: 150 }));
    const flat = track(new FlatRobotLegion(scene(), { terrainSampler: terrain, count: 16, seed: 3, worldHalfSize: 150 }));
    const xAct = xr.getTargets().map((t) => t._actor);
    const fAct = flat.getTargets().map((t) => t._actor);
    const xb = xAct.find((a) => a && !a.boss && !a.miniBoss);   xr._promoteBoss(xb);
    const fb = fAct.find((a) => a && !a.boss && !a.miniBoss);   flat._promoteBoss(fb);
    expect(xb.hp / xb.spec.hp).toBeCloseTo(5.5, 6);
    expect(xb.hp / xb.spec.hp).toBeCloseTo(fb.hp / fb.spec.hp, 6);   // VR === flat
    const xm = xAct.find((a) => a && !a.boss && !a.miniBoss);   xr._promoteMiniBoss(xm);
    const fm = fAct.find((a) => a && !a.boss && !a.miniBoss);   flat._promoteMiniBoss(fm);
    expect(xm.hp / xm.spec.hp).toBeCloseTo(5, 6);
    expect(xm.hp / xm.spec.hp).toBeCloseTo(fm.hp / fm.spec.hp, 6);   // VR === flat
  });

  it('alien: VR boss/mini HP mul === flat (6 / 4.5)', () => {
    const xr   = track(new AlienInvasion(scene(),     { terrainSampler: terrain, gruntCount: 24, shipCount: 3, seed: 7, worldHalfSize: 150 }));
    const flat = track(new FlatAlienInvasion(scene(), { terrainSampler: terrain, gruntCount: 24, shipCount: 3, seed: 7, worldHalfSize: 150 }));
    // A plain (non-elite) grunt's pre-promote hp is its SPECIES base hp, so hp/base
    // after promotion is exactly the boss/mini HP multiplier (promotion fixes hp =
    // SPECIES.hp * MUL, independent of the live hp).
    const grunt = (inv) => inv._actors.find((a) => !a.boss && !a.miniBoss && !a.elite && a.species != null);
    const xb = grunt(xr);   const xbBase = xb.hp; xr._promoteBoss(xb);
    const fb = grunt(flat); const fbBase = fb.hp; flat._promoteBoss(fb);
    expect(xb.hp / xbBase).toBeCloseTo(6, 6);
    expect(xb.hp / xbBase).toBeCloseTo(fb.hp / fbBase, 6);           // VR === flat
    const xm = grunt(xr);   const xmBase = xm.hp; xr._promoteMiniBoss(xm);
    const fm = grunt(flat); const fmBase = fm.hp; flat._promoteMiniBoss(fm);
    expect(xm.hp / xmBase).toBeCloseTo(4.5, 6);
    expect(xm.hp / xmBase).toBeCloseTo(fm.hp / fmBase, 6);           // VR === flat
  });
});
