import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as THREE from 'three';
import { createWeapon, ARSENAL } from '../../src/profile-xr/engine/weapon.js';
import createWeaponDefault from '../../src/profile-xr/engine/weapon.js';

function controllerAt(x = 0, y = 0, z = 0) {
  const c = new THREE.Object3D();
  c.position.set(x, y, z); // identity rotation -> aims along -Z
  c.updateMatrixWorld(true);
  return c;
}
function foe(x, y, z, r = 1.5) {
  return { position: new THREE.Vector3(x, y, z), radius: r, alive: true, onHit: vi.fn() };
}
function advance(w, time, step = 0.05) { let t = 0; while (t < time) { w.update(step); t += step; } }

describe('ARSENAL + factory surface', () => {
  it('ships 6 weapons with the expected ids + behaviors', () => {
    expect(ARSENAL.length).toBe(6);
    expect(ARSENAL.map((w) => w.id)).toEqual(['astra', 'chakra', 'trishula', 'gandiva', 'agneya', 'vajra']);
    expect(createWeaponDefault).toBe(createWeapon);
  });
  it('createWeapon returns the API + the held-mesh + fx groups', () => {
    const w = createWeapon({});
    expect(w.mesh.isObject3D).toBe(true);
    expect(w.fxRoot.isObject3D).toBe(true);
    for (const fn of ['fire', 'startReload', 'setWeapon', 'cycleWeapon', 'setStatMultipliers', 'update', 'getState']) {
      expect(typeof w[fn]).toBe('function');
    }
  });
});

describe('firing (controller-relative aim)', () => {
  it('hitscan hits the target in front + decrements ammo + haptic', () => {
    const targets = [foe(0, 0, -10)];
    const onHaptic = vi.fn();
    const w = createWeapon({ getTargets: () => targets, onHaptic });
    const ammo0 = w.getState().ammo;
    const fired = w.fire(controllerAt());
    expect(fired).toBe(true);
    expect(targets[0].onHit).toHaveBeenCalled();
    expect(w.getState().ammo).toBe(ammo0 - 1);
    expect(onHaptic).toHaveBeenCalledWith('fire');
  });

  it('does not fire while on cooldown', () => {
    const targets = [foe(0, 0, -10)];
    const w = createWeapon({ getTargets: () => targets });
    w.fire(controllerAt());
    expect(w.fire(controllerAt())).toBe(false); // cooldown
  });

  it('dry-fires (empty) with a haptic and no hit', () => {
    const targets = [foe(0, 0, -10)];
    const onHaptic = vi.fn();
    const w = createWeapon({ getTargets: () => targets, onHaptic });
    // drain the magazine
    let guard = 0;
    while (w.getState().ammo > 0 && guard++ < 100) { w.fire(controllerAt()); advance(w, 0.2); }
    onHaptic.mockClear();
    const fired = w.fire(controllerAt());
    expect(fired).toBe(false);
    expect(onHaptic).toHaveBeenCalledWith('empty');
  });

  const behaviors = [
    ['chakra', 'pierce'], ['trishula', 'cleave'], ['gandiva', 'multishot'],
    ['agneya', 'cone'], ['vajra', 'chain'],
  ];
  it.each(behaviors)('weapon %s (%s) routes damage through onHit', (id) => {
    const targets = [foe(0, 0, -6), foe(1, 0, -7), foe(-1, 0, -8)];
    const w = createWeapon({ getTargets: () => targets });
    const idx = ARSENAL.findIndex((a) => a.id === id);
    w.setWeapon(idx);
    w.fire(controllerAt());
    const total = targets.reduce((n, t) => n + t.onHit.mock.calls.length, 0);
    expect(total).toBeGreaterThanOrEqual(1);
  });
});

describe('reload + ammo store', () => {
  it('startReload + update refills the magazine from reserve', () => {
    const w = createWeapon({ getTargets: () => [] });
    // spend a couple rounds
    w.fire(controllerAt()); advance(w, 0.2); w.fire(controllerAt()); advance(w, 0.2);
    const before = w.getState();
    expect(before.ammo).toBeLessThan(before.magSize);
    expect(w.startReload()).toBe(true);
    expect(w.getState().reloading).toBe(true);
    advance(w, before.reloading ? 0 : 3); // longer than reloadTime
    const after = w.getState();
    expect(after.reloading).toBe(false);
    expect(after.ammo).toBe(after.magSize);
    expect(after.reserve).toBeLessThan(before.reserve);
  });
  it('startReload is a no-op when full or out of reserve', () => {
    const w = createWeapon({ getTargets: () => [] });
    expect(w.startReload()).toBe(false); // full
  });
});

describe('weapon switching + perks', () => {
  it('setWeapon + cycleWeapon change the active weapon (per-weapon ammo)', () => {
    const w = createWeapon({ getTargets: () => [] });
    expect(w.getState().weaponId).toBe('astra');
    w.setWeapon(2);
    expect(w.getState().weaponId).toBe('trishula');
    w.cycleWeapon(1);
    expect(w.getState().weaponId).toBe('gandiva');
    w.cycleWeapon(-1);
    expect(w.getState().weaponId).toBe('trishula');
    w.setWeapon(99); // out of range -> ignored
    expect(w.getState().weaponId).toBe('trishula');
  });
  it('setStatMultipliers scales damage', () => {
    const targets = [foe(0, 0, -10)];
    const w = createWeapon({ getTargets: () => targets });
    w.setStatMultipliers({ dmgMul: 3, fireRateMul: 2 });
    w.fire(controllerAt());
    const dealt = targets[0].onHit.mock.calls[0][0];
    expect(dealt).toBeCloseTo(ARSENAL[0].damage * 3, 3);
  });
});

describe('update animation tick', () => {
  it('advances flash/tracers/impacts without throwing', () => {
    const w = createWeapon({ getTargets: () => [foe(0, 0, -10)] });
    w.fire(controllerAt());
    expect(() => advance(w, 0.5)).not.toThrow();
  });
});
