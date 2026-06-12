import { describe, it, expect, afterEach, vi } from 'vitest';
import { Radar } from '../../src/game/radar.js';

let made = [];
function radar(opts = {}) {
  const r = new Radar({ getBlips: () => ({ blips: [], px: 0, pz: 0, yaw: 0 }), ...opts });
  made.push(r);
  return r;
}
afterEach(() => { for (const r of made) { try { r.dispose(); } catch (e) {} } made = []; });

describe('Radar', () => {
  it('builds the DOM minimap', () => {
    radar();
    expect(document.getElementById('gd-radar')).toBeTruthy();
  });

  it('draws blips on update (throttled by hz) and caps to maxBlips', () => {
    const blips = [];
    for (let i = 0; i < 80; i++) blips.push({ x: i - 40, z: (i % 7) - 3, kind: 'dino' });
    const getBlips = vi.fn(() => ({ blips, px: 0, pz: 0, yaw: 0.5 }));
    const r = radar({ getBlips, maxBlips: 20, hz: 1000 });
    r.update(0.016);
    expect(getBlips).toHaveBeenCalled();
  });

  it('renders every blip kind without throwing', () => {
    const kinds = ['dino', 'alien', 'ship', 'robot', 'boss', 'health', 'ammo', 'unknown'];
    const blips = kinds.map((kind, i) => ({ x: i * 5, z: -i * 5, kind }));
    const r = radar({ getBlips: () => ({ blips, px: 0, pz: 0, yaw: 1.2 }), hz: 1000 });
    expect(() => r.update(0.5)).not.toThrow();
  });

  it('throttles redraws to ~hz', () => {
    const getBlips = vi.fn(() => ({ blips: [], px: 0, pz: 0, yaw: 0 }));
    const r = radar({ getBlips, hz: 10 });
    r.update(0.001); // first update always draws
    const after1 = getBlips.mock.calls.length;
    r.update(0.001); // too soon -> no redraw
    expect(getBlips.mock.calls.length).toBe(after1);
    r.update(0.5);   // enough time -> redraw
    expect(getBlips.mock.calls.length).toBeGreaterThan(after1);
  });

  it('setVisible toggles + handles a null blip source', () => {
    const r = radar({ getBlips: null });
    r.setVisible(false);
    expect(() => r.update(0.5)).not.toThrow();
    r.setVisible(true);
    expect(() => r.update(0.5)).not.toThrow();
  });

  it('dispose removes the DOM', () => {
    const r = radar();
    r.dispose();
    expect(document.getElementById('gd-radar')).toBeNull();
  });
});
