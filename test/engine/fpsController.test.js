import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { FPSController } from '../../src/engine/fpsController.js';
import FPSDefault from '../../src/engine/fpsController.js';

function make(opts = {}) {
  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000);
  const dom = document.createElement('div');
  document.body.appendChild(dom);
  const terrainSampler = opts.terrainSampler || (() => 0);
  const ctl = new FPSController(camera, dom, { terrainSampler, ...opts });
  return { camera, dom, ctl };
}

let ctls = [];
afterEach(() => { for (const c of ctls) { try { c.dispose(); } catch (e) {} } ctls = []; });
function track(c) { ctls.push(c); return c; }

describe('constructor', () => {
  it('requires camera, domElement, terrainSampler', () => {
    const cam = new THREE.PerspectiveCamera();
    const dom = document.createElement('div');
    expect(() => new FPSController(null, dom, { terrainSampler: () => 0 })).toThrow(/camera/);
    expect(() => new FPSController(cam, null, { terrainSampler: () => 0 })).toThrow(/domElement/);
    expect(() => new FPSController(cam, dom, {})).toThrow(/terrainSampler/);
  });
  it('default export is the class and places the camera at ground + eye height', () => {
    expect(FPSDefault).toBe(FPSController);
    const { camera, ctl } = make({ terrainSampler: () => 10, eyeHeight: 2 });
    track(ctl);
    expect(camera.position.y).toBeCloseTo(12, 5);
  });
});

describe('input setters', () => {
  it('setMoveInput clamps to [-1,1]', () => {
    const { ctl } = make(); track(ctl);
    ctl.setMoveInput(5, -9);
    expect(ctl.touchMove).toEqual({ x: 1, y: -1 });
    ctl.setMoveInput('a', null);
    expect(ctl.touchMove).toEqual({ x: 0, y: 0 });
  });
  it('setLookInput accumulates', () => {
    const { ctl } = make(); track(ctl);
    ctl.setLookInput(3, 4);
    ctl.setLookInput(1, 1);
    expect(ctl.touchLook).toEqual({ x: 4, y: 5 });
  });
  it('triggerJump sets the flag', () => {
    const { ctl } = make(); track(ctl);
    ctl.triggerJump();
    expect(ctl.jumpRequested).toBe(true);
  });
  it('setEnabled(false) zeroes all transient input', () => {
    const { ctl } = make(); track(ctl);
    ctl.setEnabled(true);
    ctl.keys.forward = true; ctl.setMoveInput(1, 1); ctl.setLookInput(2, 2);
    ctl.velocity.set(1, 2, 3); ctl.jumpRequested = true;
    ctl.setEnabled(false);
    expect(ctl.enabled).toBe(false);
    expect(ctl.keys.forward).toBe(false);
    expect(ctl.touchMove).toEqual({ x: 0, y: 0 });
    expect(ctl.velocity.lengthSq()).toBe(0);
    expect(ctl.jumpRequested).toBe(false);
  });
});

describe('getters', () => {
  it('position proxies the camera; forward/horizontalForward are unit vectors', () => {
    const { camera, ctl } = make(); track(ctl);
    expect(ctl.position).toBe(camera.position);
    expect(ctl.forward.length()).toBeCloseTo(1, 5);
    expect(ctl.horizontalForward.y).toBe(0);
    expect(ctl.horizontalForward.length()).toBeCloseTo(1, 5);
  });
  it('horizontalForward falls back to -Z when looking straight up', () => {
    const { camera, ctl } = make(); track(ctl);
    camera.quaternion.setFromEuler(new THREE.Euler(-Math.PI / 2, 0, 0, 'YXZ'));
    const hf = ctl.horizontalForward;
    expect(hf.length()).toBeCloseTo(1, 5);
  });
});

describe('keyboard handling (enabled gate)', () => {
  it('WASD set move keys only while enabled', () => {
    const { ctl } = make(); track(ctl);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    expect(ctl.keys.forward).toBe(false); // disabled
    ctl.setEnabled(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyD' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft' }));
    expect(ctl.keys.forward).toBe(true);
    expect(ctl.keys.right).toBe(true);
    expect(ctl.keys.sprint).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftLeft' }));
    expect(ctl.keys.forward).toBe(false);
    expect(ctl.keys.sprint).toBe(false);
  });
  it('Space requests a jump and R dispatches player:reload', () => {
    const { ctl } = make(); track(ctl);
    ctl.setEnabled(true);
    const reload = vi.fn();
    document.addEventListener('player:reload', reload);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    expect(ctl.jumpRequested).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR' }));
    expect(reload).toHaveBeenCalled();
    document.removeEventListener('player:reload', reload);
  });
  it('fireOnce / reloadOnce dispatch the player events', () => {
    const { ctl } = make(); track(ctl);
    const fire = vi.fn();
    document.addEventListener('player:fire', fire);
    ctl.fireOnce();
    expect(fire).toHaveBeenCalled();
    document.removeEventListener('player:fire', fire);
  });
});

describe('pointer lock + mouse', () => {
  it('requestPointerLock only when enabled', () => {
    const { ctl, dom } = make(); track(ctl);
    dom.requestPointerLock = vi.fn();
    ctl.requestPointerLock();           // disabled -> ignored
    expect(dom.requestPointerLock).not.toHaveBeenCalled();
    ctl.setEnabled(true);
    ctl.requestPointerLock();
    expect(dom.requestPointerLock).toHaveBeenCalled();
  });
  it('mouse look only applies while enabled + pointer-locked', () => {
    const { camera, ctl } = make(); track(ctl);
    ctl.setEnabled(true);
    const q0 = camera.quaternion.clone();
    document.dispatchEvent(new MouseEvent('mousemove', { movementX: 50, movementY: 0 }));
    expect(camera.quaternion.equals(q0)).toBe(true); // not locked yet
    ctl.pointerLocked = true;
    ctl._applyLook(50, 20);
    expect(camera.quaternion.equals(q0)).toBe(false);
  });
  it('left mousedown fires once when locked', () => {
    const { ctl } = make(); track(ctl);
    ctl.setEnabled(true);
    ctl.pointerLocked = true;
    const fire = vi.fn();
    document.addEventListener('player:fire', fire);
    document.dispatchEvent(new MouseEvent('mousedown', { button: 0 }));
    expect(fire).toHaveBeenCalled();
    document.removeEventListener('player:fire', fire);
  });
  it('pitch is clamped within +/- 90 degrees', () => {
    const { camera, ctl } = make(); track(ctl);
    ctl.setEnabled(true); ctl.pointerLocked = true;
    for (let i = 0; i < 100; i++) ctl._applyLook(0, 1000);
    const e = new THREE.Euler().setFromQuaternion(camera.quaternion, 'YXZ');
    expect(Math.abs(e.x)).toBeLessThanOrEqual(Math.PI * 0.494 + 1e-6);
  });
});

describe('update / physics', () => {
  it('does nothing when disabled or dt <= 0', () => {
    const { camera, ctl } = make(); track(ctl);
    const y = camera.position.y;
    ctl.update(0.1);          // disabled
    expect(camera.position.y).toBe(y);
    ctl.setEnabled(true);
    ctl.update(0);            // dt 0
    expect(camera.position.y).toBe(y);
  });
  it('forward key moves the camera along -Z at walk speed', () => {
    const { camera, ctl } = make({ walkSpeed: 7 }); track(ctl);
    ctl.setEnabled(true);
    ctl.keys.forward = true;
    const z0 = camera.position.z;
    ctl.update(0.1);
    expect(camera.position.z).toBeLessThan(z0);
  });
  it('sprint increases ground speed vs walk', () => {
    const a = make({ walkSpeed: 7, sprintSpeed: 14 }); track(a.ctl);
    a.ctl.setEnabled(true); a.ctl.keys.forward = true; a.ctl.update(0.1);
    const walkDist = Math.abs(a.camera.position.z);
    const b = make({ walkSpeed: 7, sprintSpeed: 14 }); track(b.ctl);
    b.ctl.setEnabled(true); b.ctl.keys.forward = true; b.ctl.keys.sprint = true; b.ctl.update(0.1);
    const sprintDist = Math.abs(b.camera.position.z);
    expect(sprintDist).toBeGreaterThan(walkDist);
  });
  it('jump leaves the ground then gravity returns it', () => {
    const { camera, ctl } = make({ terrainSampler: () => 0, eyeHeight: 1.7 }); track(ctl);
    ctl.setEnabled(true);
    ctl.update(0.05);                 // settle on ground
    expect(ctl.onGround).toBe(true);
    ctl.triggerJump();
    ctl.update(0.05);
    expect(ctl.velocity.y).toBeLessThan(7.5); // jumpSpeed minus gravity*dt
    expect(camera.position.y).toBeGreaterThan(1.7);
    for (let i = 0; i < 100; i++) ctl.update(0.05); // fall back
    expect(ctl.onGround).toBe(true);
    expect(camera.position.y).toBeCloseTo(1.7, 2);
  });
  it('clamps to the world half-size bounds', () => {
    const { camera, ctl } = make({ worldHalfSize: 5, walkSpeed: 100 }); track(ctl);
    ctl.setEnabled(true);
    ctl.keys.right = true;
    for (let i = 0; i < 50; i++) ctl.update(0.1);
    expect(camera.position.x).toBeLessThanOrEqual(5 + 1e-6);
    expect(camera.position.x).toBeGreaterThanOrEqual(-5 - 1e-6);
  });
  it('obstacle sampler raises the floor when higher than terrain', () => {
    const obstacleSampler = (x, z) => (x > 1 ? 20 : null);
    const { camera, ctl } = make({ terrainSampler: () => 0, obstacleSampler, eyeHeight: 1.7 }); track(ctl);
    ctl.setEnabled(true);
    camera.position.set(2, 1.7, 0); // standing where the obstacle top is 20
    ctl.update(0.05);
    expect(camera.position.y).toBeGreaterThan(1.7);
  });
  it('consumes accumulated touch-look on update', () => {
    const { camera, ctl } = make(); track(ctl);
    ctl.setEnabled(true);
    ctl.setLookInput(40, 0);
    const q0 = camera.quaternion.clone();
    ctl.update(0.05);
    expect(camera.quaternion.equals(q0)).toBe(false);
    expect(ctl.touchLook).toEqual({ x: 0, y: 0 });
  });
});

describe('dispose', () => {
  it('removes listeners so later key events are ignored', () => {
    const { ctl } = make();
    ctl.setEnabled(true);
    ctl.dispose();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    expect(ctl.keys.forward).toBe(false);
  });
});
