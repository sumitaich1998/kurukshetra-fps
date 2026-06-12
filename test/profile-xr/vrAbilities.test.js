import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { createAbilities, ABILITIES } from '../../src/profile-xr/game/abilities.js';

function foe(x, y, z) { return { position: new THREE.Vector3(x, y, z), radius: 1, alive: true, onHit: vi.fn() }; }
function advance(a, t, step = 0.1) { let acc = 0; while (acc < t) { a.update(step); acc += step; } }

let scene; let player; let camera;
function make(opts = {}) {
  scene = new THREE.Scene();
  player = new THREE.Group(); player.position.set(0, 0, 0);
  camera = new THREE.PerspectiveCamera(); player.add(camera);
  return createAbilities({ scene, player, camera, getTargets: () => [], ...opts });
}

describe('createAbilities surface', () => {
  it('exposes the 6 abilities + factory API', () => {
    expect(ABILITIES.length).toBe(6);
    const a = make();
    for (const fn of ['cast', 'cycle', 'select', 'notifyKill', 'update', 'getState']) expect(typeof a[fn]).toBe('function');
    expect(a.getState().index).toBe(0);
  });
});

describe('casting', () => {
  it('dash moves the player along facing', () => {
    const a = make();
    a.select(0);
    const z0 = player.position.z;
    expect(a.cast()).toBe(true);
    expect(player.position.z).not.toBe(z0);
    expect(a.getState().ready).toBe(false); // on cooldown
  });
  it('shield toggles invuln for its duration', () => {
    const onInvuln = vi.fn();
    const a = make({ onInvuln });
    a.select(1);
    a.cast();
    expect(onInvuln).toHaveBeenCalledWith(true);
    advance(a, 6);
    expect(onInvuln).toHaveBeenLastCalledWith(false);
  });
  it('time scales the sim then restores', () => {
    const onTimeScale = vi.fn();
    const a = make({ onTimeScale });
    a.select(2); a.cast();
    expect(onTimeScale).toHaveBeenCalledWith(0.4);
    advance(a, 6);
    expect(onTimeScale).toHaveBeenLastCalledWith(1);
  });
  it('nova damages foes in radius', () => {
    const near = foe(0, 0, 3); const far = foe(0, 0, 100);
    const a = make({ getTargets: () => [near, far] });
    a.select(3); a.cast();
    expect(near.onHit).toHaveBeenCalled();
    expect(far.onHit).not.toHaveBeenCalled();
  });
  it('heal restores health', () => {
    const onHeal = vi.fn();
    const a = make({ onHeal });
    a.select(4); a.cast();
    expect(onHeal).toHaveBeenCalledWith(60);
  });
  it('ultimate is energy-gated; notifyKill charges it', () => {
    const hit = foe(0, 0, 5);
    const a = make({ getTargets: () => [hit] });
    a.select(5);
    expect(a.cast()).toBe(false); // no energy
    a.notifyKill(20); // saturate
    expect(a.getState().energy).toBe(1);
    expect(a.cast()).toBe(true);
    expect(hit.onHit).toHaveBeenCalled();
    expect(a.getState().energy).toBe(0); // consumed
  });
  it('a cooled ability is denied (haptic) then ready after the cd', () => {
    const onHaptic = vi.fn();
    const a = make({ onHaptic });
    a.select(3); a.cast();
    onHaptic.mockClear();
    expect(a.cast()).toBe(false);
    expect(onHaptic).toHaveBeenCalledWith('deny');
    advance(a, 13);
    expect(a.getState().ready).toBe(true);
  });
});

describe('selection + state + update', () => {
  it('cycle + select change the active ability', () => {
    const a = make();
    a.cycle(1);
    expect(a.getState().index).toBe(1);
    a.cycle(-1);
    expect(a.getState().index).toBe(0);
    a.select(4);
    expect(a.getState().id).toBe('heal');
    a.select(99); // out of range -> ignored
    expect(a.getState().id).toBe('heal');
  });
  it('update advances ring/shield FX without throwing', () => {
    const a = make();
    a.select(3); a.cast(); // spawn a ring
    expect(() => advance(a, 1)).not.toThrow();
  });
});
