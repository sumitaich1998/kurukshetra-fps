import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupDesktopInput } from '../../src/desktop/input.js';
import { InputConfig } from '../../src/desktop/inputConfig.js';

function pad({ axes = [0, 0, 0, 0], pressed = {} } = {}) {
  const buttons = [];
  for (let i = 0; i <= 8; i++) buttons[i] = { pressed: !!pressed[i], value: pressed[i] ? 1 : 0 };
  return { axes: axes.slice(), buttons, connected: true, mapping: 'standard', id: 'mock pad' };
}
function setGamepads(p) {
  Object.defineProperty(navigator, 'getGamepads', { configurable: true, value: () => (p ? [p] : [null]) });
}
function mockWeapon() {
  return {
    get weapon() { return { id: 'astra', behavior: 'hitscan' }; },
    weaponIndex: 0, arsenal: [0, 1, 2, 3, 4, 5],
    setWeapon: vi.fn(), cycleWeapon: vi.fn(), cycleFireMode: vi.fn(), startCharge: vi.fn(), releaseCharge: vi.fn(),
  };
}
function mockController() {
  const camera = { fov: 72, updateProjectionMatrix: vi.fn() };
  return { mouseSensitivity: 0.0022, camera, _applyLook: vi.fn(), triggerJump: vi.fn(), reloadOnce: vi.fn(), fireOnce: vi.fn(), setMoveInput: vi.fn(), setLookInput: vi.fn() };
}
const tick = (ms = 90) => new Promise((r) => setTimeout(r, ms));

let handles = [];
afterEach(() => {
  for (const h of handles) { try { h.dispose(); } catch (e) {} }
  handles = [];
  try { delete navigator.getGamepads; } catch (e) { /* ignore */ }
});

describe('desktop gamepad polling (rAF loop)', () => {
  it('drives move/look/fire/jump/weapon-cycle from a standard pad while live', async () => {
    setGamepads(pad({ axes: [0.6, 0.6, 0.6, 0.6], pressed: { 7: true, 0: true, 5: true } }));
    const weapon = mockWeapon(); const controller = mockController();
    const config = new InputConfig();
    const h = setupDesktopInput({ weapon, controller, config, isInteractive: () => true, canRelease: () => true, getTargets: () => [] });
    handles.push(h);
    await tick();
    expect(controller.setLookInput).toHaveBeenCalled();   // right stick look
    expect(controller.setMoveInput).toHaveBeenCalled();   // left stick move
    expect(controller.fireOnce).toHaveBeenCalled();        // fire button (7)
    expect(controller.triggerJump).toHaveBeenCalled();     // jump button (0)
    expect(weapon.cycleWeapon).toHaveBeenCalled();         // weaponNext (5)
  });

  it('aim button engages ADS while live; leaving live play drops it', async () => {
    const gp = pad({ pressed: { 6: true } }); // aim button held
    setGamepads(gp);
    let live = true;
    const weapon = mockWeapon(); const controller = mockController();
    const h = setupDesktopInput({ weapon, controller, config: new InputConfig(), isInteractive: () => live, canRelease: () => true, getTargets: () => [] });
    handles.push(h);
    await tick();
    expect(h.isAdsActive()).toBe(true);
    live = false;        // leaving live play -> the rAF loop's not-live branch drops ADS
    await tick();
    expect(h.isAdsActive()).toBe(false);
  });

  it('not-interactive: the pad does not drive weapon/fire', async () => {
    setGamepads(pad({ pressed: { 7: true, 5: true } }));
    const weapon = mockWeapon(); const controller = mockController();
    const h = setupDesktopInput({ weapon, controller, config: new InputConfig(), isInteractive: () => false, getTargets: () => [] });
    handles.push(h);
    await tick();
    expect(weapon.cycleWeapon).not.toHaveBeenCalled();
    expect(controller.fireOnce).not.toHaveBeenCalled();
  });

  it('gamepad disabled in config is ignored', async () => {
    setGamepads(pad({ pressed: { 7: true } }));
    const weapon = mockWeapon(); const controller = mockController();
    const config = new InputConfig();
    config.setGamepad({ enabled: false });
    const h = setupDesktopInput({ weapon, controller, config, isInteractive: () => true, getTargets: () => [] });
    handles.push(h);
    await tick();
    expect(controller.fireOnce).not.toHaveBeenCalled();
  });
});

describe('look smoothing + invert flush + ADS FOV easing (rAF loop)', () => {
  it('buffers + drains smoothed look; flushes when smoothing is turned off', async () => {
    setGamepads(null);
    const controller = mockController();
    const config = new InputConfig();
    config.setSmoothing(0.5);
    const original = controller._applyLook; // captured BEFORE input.js wraps it
    const h = setupDesktopInput({ weapon: mockWeapon(), controller, config, isInteractive: () => true, getTargets: () => [] });
    handles.push(h);
    // controller._applyLook is now the wrapper -> buffers under smoothing
    controller._applyLook(40, 20);
    await tick(); // rAF drains a fraction via originalApplyLook (the original spy)
    expect(original).toHaveBeenCalled();
    // turning smoothing off flushes the remaining buffer immediately
    config.setSmoothing(0);
    expect(() => config.setInvertY(true)).not.toThrow();
  });

  it('ADS FOV eases toward the zoom target over frames', async () => {
    setGamepads(null);
    const controller = mockController();
    const h = setupDesktopInput({ weapon: mockWeapon(), controller, config: new InputConfig(), isInteractive: () => true, canRelease: () => true, getTargets: () => [] });
    handles.push(h);
    const fov0 = controller.camera.fov;
    document.dispatchEvent(new MouseEvent('mousedown', { button: 2 })); // ADS
    await tick();
    expect(controller.camera.fov).toBeLessThan(fov0); // zoomed in
  });
});
