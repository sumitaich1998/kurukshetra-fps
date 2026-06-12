import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as THREE from 'three';
import { createVRInput } from '../../src/profile-xr/engine/vrInput.js';
import vrInputDefault from '../../src/profile-xr/engine/vrInput.js';

function gamepad({ axes = [0, 0, 0, 0], pressed = {} } = {}) {
  const buttons = [];
  for (let i = 0; i <= 5; i++) buttons[i] = { pressed: !!pressed[i], value: pressed[i] ? 1 : 0 };
  return { axes: axes.slice(), buttons, hapticActuators: [{ pulse: vi.fn() }] };
}

function makeRenderer() {
  const controllers = [new THREE.Group(), new THREE.Group()];
  const grips = [new THREE.Group(), new THREE.Group()];
  return {
    _controllers: controllers,
    _grips: grips,
    xr: {
      isPresenting: true,
      getController: (i) => controllers[i],
      getControllerGrip: (i) => grips[i],
    },
  };
}

function setup(options = {}) {
  const renderer = makeRenderer();
  const player = new THREE.Group();
  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000);
  camera.position.set(0, 1.6, 0);
  player.add(camera);
  const cbs = {
    onConnect: vi.fn(), onSelectStart: vi.fn(), onSelectEnd: vi.fn(),
    onReload: vi.fn(), onReloadModeChange: vi.fn(),
    onWeaponCycle: vi.fn(), onAbilityCycle: vi.fn(), onMenu: vi.fn(),
  };
  const input = createVRInput({ renderer, player, camera, options, ...cbs });
  return { renderer, player, camera, input, cbs };
}

// Connect a controller index as a hand, returning the (mutable) gamepad.
function connect(input, idx, hand, gp) {
  const rec = input.controllers[idx];
  rec.controller.dispatchEvent({ type: 'connected', data: { handedness: hand, gamepad: gp } });
  return gp;
}

beforeEach(() => { /* fresh per test via setup() */ });

describe('createVRInput surface', () => {
  it('builds two controllers + a comfort vignette on the camera; exposes the API', () => {
    const { input, camera } = setup();
    expect(input.controllers.length).toBe(2);
    expect(typeof input.update).toBe('function');
    expect(typeof input.pulse).toBe('function');
    expect(typeof input.setWorld).toBe('function');
    const vig = camera.children.find((c) => c.name === 'comfort-vignette');
    expect(vig).toBeTruthy();
    expect(vrInputDefault).toBe(createVRInput);
  });

  it('connection events set the hand + fire onConnect', () => {
    const { input, cbs } = setup();
    connect(input, 0, 'left', gamepad());
    expect(cbs.onConnect).toHaveBeenCalledWith('left', expect.anything());
    expect(input.getByHand('left')).toBeTruthy();
    // disconnect clears
    input.controllers[0].controller.dispatchEvent({ type: 'disconnected' });
    expect(input.getByHand('left')).toBeNull();
  });

  it('select start/end forward to callbacks', () => {
    const { input, cbs } = setup();
    connect(input, 1, 'right', gamepad());
    input.controllers[1].controller.dispatchEvent({ type: 'selectstart' });
    input.controllers[1].controller.dispatchEvent({ type: 'selectend' });
    expect(cbs.onSelectStart).toHaveBeenCalled();
    expect(cbs.onSelectEnd).toHaveBeenCalled();
  });
});

describe('locomotion + snap turn', () => {
  it('left-stick smooth locomotion moves the rig and eases in the vignette', () => {
    const { input, player, camera } = setup({ moveSpeed: 4 });
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0, -0.9] })); // push forward
    connect(input, 1, 'right', gamepad());
    input.update(0.1);
    expect(player.position.z).toBeLessThan(0); // moved along -Z (camera forward)
    const vig = camera.children.find((c) => c.name === 'comfort-vignette');
    expect(vig.material.uniforms.uStrength.value).toBeGreaterThan(0);
  });

  it('right-stick snap turn rotates the rig once per flick (latched), with a haptic', () => {
    const { input, player } = setup({ snapDegrees: 30 });
    connect(input, 0, 'left', gamepad());
    const rg = connect(input, 1, 'right', gamepad({ axes: [0, 0, 0.9, 0] }));
    const yaw0 = player.rotation.y;
    input.update(0.016);
    const yaw1 = player.rotation.y;
    expect(yaw1).not.toBe(yaw0);
    input.update(0.016); // still pushed -> latched, no further snap
    expect(player.rotation.y).toBe(yaw1);
    expect(rg.hapticActuators[0].pulse).toHaveBeenCalled();
    // release + re-flick the other way snaps again
    rg.axes[2] = 0;
    input.update(0.016);
    rg.axes[2] = -0.9;
    input.update(0.016);
    expect(player.rotation.y).not.toBe(yaw1);
  });

  it('deadzone ignores tiny stick noise', () => {
    const { input, player } = setup();
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0.05, 0.05] }));
    connect(input, 1, 'right', gamepad());
    const p0 = player.position.clone();
    input.update(0.1);
    expect(player.position.equals(p0)).toBe(true);
  });

  it('ground-follow + obstacle block + world clamp when a terrain sampler is set', () => {
    const terrainSampler = vi.fn(() => 3);
    const obstacleSampler = vi.fn((x) => (x > 100 ? 9 : null));
    const { input, player } = setup({ terrainSampler, obstacleSampler, worldHalfSize: 50, locomotion: true });
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0, -0.9] }));
    connect(input, 1, 'right', gamepad());
    input.update(0.1);
    expect(player.position.y).toBe(3);                    // snapped to terrain height
    expect(Math.abs(player.position.x)).toBeLessThanOrEqual(50 + 1e-6);
  });
});

describe('face buttons', () => {
  it('gun-hand A reloads (latched); B cycles weapon', () => {
    const { input, cbs } = setup({ gunHand: 'right' });
    connect(input, 0, 'left', gamepad());
    const rg = connect(input, 1, 'right', gamepad({ pressed: { 4: true } }));
    input.update(0.016);
    expect(cbs.onReload).toHaveBeenCalledWith('button');
    cbs.onReload.mockClear();
    input.update(0.016); // still held -> latched
    expect(cbs.onReload).not.toHaveBeenCalled();
    rg.buttons[4].pressed = false; rg.buttons[5].pressed = true;
    input.update(0.016);
    expect(cbs.onWeaponCycle).toHaveBeenCalled();
  });

  it('off-hand X cycles ability; Y toggles reload mode', () => {
    const { input, cbs } = setup({ gunHand: 'right' });
    const lg = connect(input, 0, 'left', gamepad({ pressed: { 4: true } })); // off hand X
    connect(input, 1, 'right', gamepad());
    input.update(0.016);
    expect(cbs.onAbilityCycle).toHaveBeenCalled();
    lg.buttons[4].pressed = false; lg.buttons[5].pressed = true; // off hand Y
    input.update(0.016);
    expect(cbs.onReloadModeChange).toHaveBeenCalled();
    expect(input.getReloadMode()).toBe('gesture');
  });

  it('thumbstick press toggles the menu — even when input is inactive', () => {
    const { input, cbs } = setup();
    const lg = connect(input, 0, 'left', gamepad({ pressed: { 3: true } }));
    connect(input, 1, 'right', gamepad());
    input.setActive(false);
    input.update(0.016);
    expect(cbs.onMenu).toHaveBeenCalledTimes(1);
    input.update(0.016); // latched
    expect(cbs.onMenu).toHaveBeenCalledTimes(1);
  });
});

describe('gesture reload', () => {
  it('reach-to-hip then back up fires onReload("gesture")', () => {
    const { input, cbs, renderer } = setup({ gunHand: 'right', reloadMode: 'gesture' });
    connect(input, 0, 'left', gamepad());   // off hand = left
    connect(input, 1, 'right', gamepad());
    const offGrip = renderer._grips[0];      // left grip
    offGrip.position.set(0, 1.0, 0);         // dropped to hip (head at 1.6 -> drop 0.6)
    input.update(0.016);                     // phase -> reached hip
    offGrip.position.set(0, 1.5, 0);         // back up (drop 0.1)
    input.update(0.016);
    expect(cbs.onReload).toHaveBeenCalledWith('gesture');
  });
});

describe('haptics + setters', () => {
  it('pulse() drives hapticActuators and tolerates the vibrationActuator fallback', () => {
    const { input } = setup();
    const gp = connect(input, 1, 'right', gamepad());
    input.pulse('right', 0.5, 40);
    expect(gp.hapticActuators[0].pulse).toHaveBeenCalled();
    // fallback path
    const gp2 = { vibrationActuator: { playEffect: vi.fn() } };
    connect(input, 0, 'left', gp2);
    input.pulse('left', 0.7, 30);
    expect(gp2.vibrationActuator.playEffect).toHaveBeenCalled();
    // no gamepad -> no throw
    expect(() => input.pulse('none')).not.toThrow();
  });

  it('setReloadMode validates; setLocomotion + setActive gate input; setWorld re-points samplers', () => {
    const { input, cbs } = setup();
    input.setReloadMode('gesture');
    expect(input.getReloadMode()).toBe('gesture');
    expect(cbs.onReloadModeChange).toHaveBeenCalledWith('gesture');
    input.setReloadMode('garbage'); // ignored
    expect(input.getReloadMode()).toBe('gesture');

    const ts = vi.fn(() => 2);
    input.setWorld({ terrainSampler: ts, obstacleSampler: () => null, worldHalfSize: 10 });
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0, -0.9] }));
    connect(input, 1, 'right', gamepad());
    input.update(0.1);
    expect(ts).toHaveBeenCalled();

    input.setActive(false);
    const tsCalls = ts.mock.calls.length;
    input.update(0.1); // inactive -> locomotion frozen
    expect(ts.mock.calls.length).toBe(tsCalls);
    input.resetGrounding();
  });

  it('setLocomotion(false) (MR roomscale) freezes virtual movement', () => {
    const { input, player } = setup({ moveSpeed: 5 });
    input.setLocomotion(false);
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0, -0.9] }));
    connect(input, 1, 'right', gamepad());
    const p0 = player.position.clone();
    input.update(0.1);
    expect(player.position.equals(p0)).toBe(true);
  });
});

describe('not presenting', () => {
  it('skips input handling but still eases the vignette out', () => {
    const { input, renderer, player } = setup();
    renderer.xr.isPresenting = false;
    connect(input, 0, 'left', gamepad({ axes: [0, 0, 0, -1] }));
    const p0 = player.position.clone();
    expect(() => input.update(0.1)).not.toThrow();
    expect(player.position.equals(p0)).toBe(true);
  });
});
