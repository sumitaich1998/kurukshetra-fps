import { describe, it, expect, beforeEach, vi } from 'vitest';

// createDesktopGraphics builds on desktopTier's module state, so load fresh.
async function load() {
  vi.resetModules();
  globalThis.__setCoarsePointer(false);
  window.devicePixelRatio = 1;
  const mod = await import('../../src/desktop/quality/graphicsSettings.js');
  const { qualityManager } = await import('../../src/engine/quality.js');
  return mod.createDesktopGraphics({ qualityManager });
}

beforeEach(() => { try { localStorage.clear(); } catch (e) {} globalThis.__setCoarsePointer(false); });

describe('desktopGraphics API', () => {
  it('listPresets includes auto + ultraplus with active status', async () => {
    const gfx = await load();
    const presets = gfx.listPresets();
    expect(presets.find((p) => p.id === 'auto')).toBeTruthy();
    const uplus = presets.find((p) => p.id === 'ultraplus');
    expect(uplus.desktopOnly).toBe(true);
    expect(presets.some((p) => p.active)).toBe(true);
  });

  it('setTier applies + persists; getTier reflects it', async () => {
    const gfx = await load();
    expect(gfx.setTier('high')).toBe('high');
    expect(gfx.getTier()).toBe('high');
    expect(localStorage.getItem('kurukshetra.quality')).toBe('high');
    expect(gfx.setTier('ultraplus')).toBe('ultraplus');
    expect(gfx.getTier()).toBe('ultraplus');
  });

  it('render scale clamps + persists', async () => {
    const gfx = await load();
    expect(gfx.getRenderScaleRange().max).toBe(2.0);
    expect(gfx.setRenderScale(9)).toBe(2.0);
    expect(gfx.getRenderScale()).toBe(2.0);
    expect(localStorage.getItem('kurukshetra.gfx.renderScale')).toBe('2');
  });

  it('post-fx list / set / get / reset', async () => {
    const gfx = await load();
    gfx.setTier('ultra');
    const list = gfx.listPostFx();
    expect(list.length).toBeGreaterThan(0);
    expect(gfx.setPostFx('bloom', 'off')).toBe('off');
    expect(gfx.getPostFx('bloom')).toBe('off');
    expect(localStorage.getItem('kurukshetra.gfx.postfx')).toContain('bloom');
    expect(gfx.setPostFx('nope', 'on')).toBeNull();
    gfx.resetPostFx();
    expect(gfx.getPostFx('bloom')).toBe('auto');
  });

  it('getSummary + onChange', async () => {
    const gfx = await load();
    gfx.setTier('ultra');
    const s = gfx.getSummary();
    expect(s.tier).toBe('ultra');
    expect(typeof s.pixelRatio).toBe('number');
    const cb = vi.fn();
    const off = gfx.onChange(cb);
    gfx.setTier('high');
    expect(cb).toHaveBeenCalled();
    off();
    expect(typeof gfx.isUltraPlusSupported()).toBe('boolean');
  });
});
