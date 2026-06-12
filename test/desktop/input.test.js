import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupDesktopInput } from '../../src/desktop/input.js';
import { InputConfig } from '../../src/desktop/inputConfig.js';

function mockWeapon(behavior = 'hitscan') {
  return {
    _beh: behavior,
    get weapon() { return { id: 'astra', behavior: this._beh }; },
    weaponIndex: 0,
    arsenal: [0, 1, 2, 3, 4, 5],
    setWeapon: vi.fn(), cycleWeapon: vi.fn(), cycleFireMode: vi.fn(),
    startCharge: vi.fn(), releaseCharge: vi.fn(),
  };
}
function mockController() {
  const camera = { fov: 72, updateProjectionMatrix: vi.fn() };
  return {
    mouseSensitivity: 0.0022, camera,
    _applyLook: vi.fn(), triggerJump: vi.fn(), reloadOnce: vi.fn(), fireOnce: vi.fn(), setMoveInput: vi.fn(),
  };
}

let handles = [];
function setup(opts = {}) {
  const config = new InputConfig();
  const weapon = opts.weapon || mockWeapon(opts.behavior);
  const controller = opts.controller || mockController();
  const h = setupDesktopInput({
    weapon, controller, config,
    isInteractive: () => true, canRelease: () => true, getTargets: () => [],
    ...opts,
  });
  handles.push(h);
  return { h, weapon, controller, config };
}
afterEach(() => { for (const h of handles) { try { h.dispose(); } catch (e) {} } handles = []; });

describe('setupDesktopInput surface', () => {
  it('returns the handle API', () => {
    const { h } = setup();
    for (const fn of ['setSensitivityScale', 'getBaseSensitivity', 'isAdsActive', 'getAimBehavior', 'onAdsChange', 'dispose']) {
      expect(typeof h[fn]).toBe('function');
    }
    expect(h.config).toBeTruthy();
    expect(h.getBaseSensitivity()).toBeCloseTo(0.0022, 6);
  });
});

describe('keyboard actions', () => {
  it('weapon number keys select that weapon', () => {
    const { weapon } = setup();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit1' }));
    expect(weapon.setWeapon).toHaveBeenCalledWith(0);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit3' }));
    expect(weapon.setWeapon).toHaveBeenCalledWith(2);
  });
  it('fire-mode + next-weapon keys', () => {
    const { weapon } = setup();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyQ' })); // fireMode
    expect(weapon.cycleFireMode).toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyT' })); // weaponNext
    expect(weapon.cycleWeapon).toHaveBeenCalled();
  });
  it('jump + reload proxy to the controller', () => {
    const { controller } = setup();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    expect(controller.triggerJump).toHaveBeenCalled();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyR' }));
    expect(controller.reloadOnce).toHaveBeenCalled();
  });
  it('ignores keys while typing in an input field', () => {
    const { weapon } = setup();
    const input = document.createElement('input');
    document.body.appendChild(input);
    const ev = new KeyboardEvent('keydown', { code: 'Digit1' });
    Object.defineProperty(ev, 'target', { value: input });
    window.dispatchEvent(ev);
    expect(weapon.setWeapon).not.toHaveBeenCalled();
  });
});

describe('aim button (ADS vs charge)', () => {
  it('a hitscan weapon aims down sights', () => {
    const { h } = setup({ behavior: 'hitscan' });
    document.dispatchEvent(new MouseEvent('mousedown', { button: 2 }));
    expect(h.isAdsActive()).toBe(true);
    document.dispatchEvent(new MouseEvent('mouseup', { button: 2 }));
    expect(h.isAdsActive()).toBe(false);
  });
  it('a short-range AoE weapon charges instead of ADS', () => {
    const { h, weapon } = setup({ behavior: 'cleave' });
    expect(h.getAimBehavior()).toBe('charge');
    document.dispatchEvent(new MouseEvent('mousedown', { button: 2 }));
    expect(weapon.startCharge).toHaveBeenCalled();
    document.dispatchEvent(new MouseEvent('mouseup', { button: 2 }));
    expect(weapon.releaseCharge).toHaveBeenCalled();
  });
  it('onAdsChange listeners fire on ADS enter/exit', () => {
    const { h } = setup({ behavior: 'hitscan' });
    const cb = vi.fn();
    const off = h.onAdsChange(cb);
    document.dispatchEvent(new MouseEvent('mousedown', { button: 2 }));
    expect(cb).toHaveBeenCalledWith(expect.objectContaining({ active: true }));
    off();
  });
});

describe('look pipeline (invert-Y wrap)', () => {
  it('wraps controller._applyLook and inverts Y when configured', () => {
    const controller = mockController();
    const original = controller._applyLook;
    const { config } = setup({ controller });
    config.setInvertY(true);
    config.setSmoothing(0);
    controller._applyLook(10, 5); // the wrapper
    expect(original).toHaveBeenCalledWith(10, -5);
  });
});

describe('dispose', () => {
  it('removes listeners + restores the controller look transform/sensitivity', () => {
    const controller = mockController();
    const original = controller._applyLook;
    const { h, weapon } = setup({ controller });
    h.dispose();
    // restored: look now passes straight through to the original (no invert wrap)
    controller._applyLook(1, 2);
    expect(original).toHaveBeenCalledWith(1, 2);
    expect(controller.mouseSensitivity).toBeCloseTo(0.0022, 6);
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Digit1' }));
    expect(weapon.setWeapon).not.toHaveBeenCalled(); // listener removed
  });
});
