import { describe, it, expect, beforeEach, vi } from 'vitest';
import { InputConfig, ACTIONS, STORAGE_KEY, CONFIG_VERSION } from '../../src/desktop/inputConfig.js';
import inputConfigSingleton from '../../src/desktop/inputConfig.js';

let cfg;
beforeEach(() => { cfg = new InputConfig(); });

describe('module surface', () => {
  it('exports ACTIONS, STORAGE_KEY, version + a singleton', () => {
    expect(Array.isArray(ACTIONS)).toBe(true);
    expect(ACTIONS.length).toBeGreaterThan(20);
    expect(STORAGE_KEY).toBe('kurukshetra.input.config');
    expect(CONFIG_VERSION).toBe(1);
    expect(inputConfigSingleton).toBeInstanceOf(InputConfig);
  });
  it('every action has default bindings populated', () => {
    for (const a of ACTIONS) {
      expect(cfg.getBinding(a.id)).toEqual(a.defaultKeys.slice());
    }
  });
});

describe('look / mouse settings (clamped + live)', () => {
  it('setSensitivity clamps to [0.05, 10]', () => {
    expect(cfg.setSensitivity(100)).toBe(10);
    expect(cfg.setSensitivity(0)).toBe(0.05);
    expect(cfg.setSensitivity(1.5)).toBe(1.5);
  });
  it('invert Y + smoothing setters', () => {
    expect(cfg.setInvertY(true)).toBe(true);
    expect(cfg.getInvertY()).toBe(true);
    expect(cfg.setSmoothing(5)).toBe(1);
    expect(cfg.setSmoothing(-1)).toBe(0);
  });
  it('ADS settings clamp + default mode is auto', () => {
    expect(cfg.getAdsMode()).toBe('auto');
    expect(cfg.setAdsMode('ads')).toBe('ads');
    expect(cfg.setAdsMode('garbage')).toBe('auto');
    expect(cfg.setAdsSensitivity(9)).toBe(2);
    expect(cfg.setAdsFovScale(0.1)).toBe(0.3);
    expect(cfg.setAdsZoomSpeed(100)).toBe(60);
  });
  it('right-click behavior per weapon behavior', () => {
    expect(cfg.getRightClickBehavior('hitscan')).toBe('ads');
    expect(cfg.getRightClickBehavior('cleave')).toBe('charge');
    cfg.setRightClickBehavior('hitscan', 'charge');
    expect(cfg.getRightClickBehavior('hitscan')).toBe('charge');
    cfg.setRightClickBehavior('', 'charge'); // ignored
  });
  it('wheel + gamepad settings', () => {
    cfg.setWheelWeaponSwitch(false);
    expect(cfg.getWheelCyclesWeapon()).toBe(false);
    cfg.setWheelCyclesWeapon(true); // alias
    expect(cfg.getWheelCyclesWeapon()).toBe(true);
    cfg.setInvertWheel(true);
    expect(cfg.getInvertWheel()).toBe(true);
    const g = cfg.setGamepad({ enabled: false, deadzone: 2, lookSpeed: 100, triggerThreshold: 2, axes: { leftX: 9 }, buttons: { fire: 1 } });
    expect(g.enabled).toBe(false);
    expect(g.deadzone).toBe(0.9);   // clamped
    expect(g.lookSpeed).toBe(20);   // clamped
    expect(g.axes.leftX).toBe(9);
    expect(g.buttons.fire).toBe(1);
    expect(cfg.setGamepad(null)).toBe(cfg.getGamepad()); // bad input → no-op returns current
  });
});

describe('bindings', () => {
  it('set / add / remove / clear / reset a binding', () => {
    expect(cfg.setBinding('fireMode', ['KeyB'])).toBe(true);
    expect(cfg.getBinding('fireMode')).toEqual(['KeyB']);
    expect(cfg.setBinding('unknownAction', ['KeyB'])).toBe(false);
    cfg.addBinding('fireMode', 'KeyN');
    expect(cfg.getBinding('fireMode')).toEqual(['KeyB', 'KeyN']);
    cfg.addBinding('fireMode', 'KeyN'); // dup ignored
    expect(cfg.getBinding('fireMode')).toEqual(['KeyB', 'KeyN']);
    cfg.removeBinding('fireMode', 'KeyB');
    expect(cfg.getBinding('fireMode')).toEqual(['KeyN']);
    cfg.clearBinding('fireMode');
    expect(cfg.getBinding('fireMode')).toEqual([]);
    cfg.resetBinding('fireMode');
    expect(cfg.getBinding('fireMode')).toEqual(['KeyQ']);
  });
  it('isBound + actionsForCode + findConflicts', () => {
    cfg.setBinding('weapon1', ['KeyZ']);
    cfg.setBinding('weapon2', ['KeyZ']); // conflict
    expect(cfg.isBound('weapon1', 'KeyZ')).toBe(true);
    expect(cfg.actionsForCode('KeyZ').sort()).toEqual(['weapon1', 'weapon2']);
    const conflicts = cfg.findConflicts();
    expect(conflicts.KeyZ.sort()).toEqual(['weapon1', 'weapon2']);
  });
  it('getAbilityKeys maps action ids to ability ids (first code wins)', () => {
    const keys = cfg.getAbilityKeys();
    expect(keys).toMatchObject({ dash: 'KeyF', shield: 'KeyG', time: 'KeyC', nova: 'KeyE', heal: 'KeyH', ult: 'KeyX' });
  });
});

describe('subscribe / notify', () => {
  it('fires listeners on change and returns an unsubscribe', () => {
    const fn = vi.fn();
    const off = cfg.subscribe(fn);
    cfg.setSensitivity(2);
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    cfg.setSensitivity(3);
    expect(fn).toHaveBeenCalledTimes(1);
  });
  it('updateSettings batches into a single notify', () => {
    const fn = vi.fn();
    cfg.subscribe(fn);
    cfg.updateSettings({ sensitivity: 2, invertY: true, smoothing: 0.5, gamepad: { deadzone: 0.3 }, rightClickBehavior: { cone: 'ads' } });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(cfg.getSensitivity()).toBe(2);
    expect(cfg.getRightClickBehavior('cone')).toBe('ads');
  });
});

describe('serialize + persistence + presets', () => {
  it('toJSON / load round-trip', () => {
    cfg.setSensitivity(3.3); cfg.setBinding('fireMode', ['KeyB']);
    const json = cfg.toJSON();
    expect(json.version).toBe(1);
    const cfg2 = new InputConfig();
    expect(cfg2.load(json)).toBe(true);
    expect(cfg2.getSensitivity()).toBe(3.3);
    expect(cfg2.getBinding('fireMode')).toEqual(['KeyB']);
    expect(cfg2.load(null)).toBe(false);
  });
  it('localStorage helpers (opt-in)', () => {
    cfg.setSensitivity(4);
    expect(cfg.saveToStorage()).toBe(true);
    const cfg2 = new InputConfig();
    expect(cfg2.loadFromStorage()).toBe(true);
    expect(cfg2.getSensitivity()).toBe(4);
  });
  it('resetAll restores defaults', () => {
    cfg.setSensitivity(9); cfg.setBinding('fireMode', ['KeyB']);
    cfg.resetAll();
    expect(cfg.getSensitivity()).toBe(1);
    expect(cfg.getBinding('fireMode')).toEqual(['KeyQ']);
  });
});

describe('labelForCode', () => {
  const cases = [
    ['KeyW', 'W'], ['Digit1', '1'], ['Numpad2', 'Num 2'], ['ArrowUp', 'Up Arrow'],
    ['Mouse0', 'Left Click'], ['Mouse1', 'Middle Click'], ['Mouse2', 'Right Click'],
    ['Mouse3', 'Mouse 3'], ['ShiftLeft', 'Left Shift'], ['Space', 'Space'], ['Escape', 'Esc'],
    ['', ''],
  ];
  it.each(cases)('labels %s as %s', (code, label) => {
    expect(InputConfig.labelForCode(code)).toBe(label);
    expect(new InputConfig().labelForCode(code)).toBe(label);
  });
});
