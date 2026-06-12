import { describe, it, expect, beforeEach, vi } from 'vitest';

// desktopTier has module-level state (_installed guard, desktopState, the params
// hook on the singleton). Load fresh per test for clean isolation.
async function load({ coarse = false, dpr = 1, cores, mem } = {}) {
  vi.resetModules();
  globalThis.__setCoarsePointer(coarse);
  window.devicePixelRatio = dpr;
  if (cores != null) Object.defineProperty(navigator, 'hardwareConcurrency', { configurable: true, value: cores });
  if (mem != null) Object.defineProperty(navigator, 'deviceMemory', { configurable: true, value: mem });
  const mod = await import('../../src/desktop/quality/desktopTier.js');
  const { qualityManager } = await import('../../src/engine/quality.js');
  return { mod, qm: qualityManager };
}

beforeEach(() => { globalThis.__setCoarsePointer(false); window.devicePixelRatio = 1; });

describe('constants + metadata', () => {
  it('exposes the stable keys, selections and presets', async () => {
    const { mod } = await load();
    expect(mod.QUALITY_PREF_KEY).toBe('kurukshetra.quality');
    expect(mod.DESKTOP_DEFAULT_TIER).toBe('ultra');
    expect(mod.TIER_SELECTIONS).toEqual(['low', 'medium', 'high', 'ultra']);
    expect(mod.VALID_SELECTIONS).toContain('auto');
    expect(mod.VALID_SELECTIONS).toContain('ultraplus');
    expect(mod.RENDER_SCALE.min).toBe(0.5);
    expect(mod.RENDER_SCALE.max).toBe(2.0);
    expect(mod.DESKTOP_PR_CEILING).toBe(3.0);
    expect(mod.PRESETS.find((p) => p.id === 'ultraplus').desktopOnly).toBe(true);
    expect(mod.POSTFX_DEFS.length).toBeGreaterThan(8);
  });
});

describe('isCoarsePointer + isUltraPlusSupported', () => {
  it('isCoarsePointer reflects matchMedia', async () => {
    const a = await load({ coarse: true });
    expect(a.mod.isCoarsePointer()).toBe(true);
    const b = await load({ coarse: false });
    expect(b.mod.isCoarsePointer()).toBe(false);
  });
  it('ultra+ unsupported on coarse pointer; supported on a beefy desktop', async () => {
    const a = await load({ coarse: true });
    expect(a.mod.isUltraPlusSupported()).toBe(false);
    const b = await load({ coarse: false, cores: 16, mem: 16 });
    expect(b.mod.isUltraPlusSupported()).toBe(true);
  });
});

describe('installDesktopGraphics (coarse-pointer early return REGRESSION)', () => {
  it('on a coarse pointer it installs NOTHING (mobile stays byte-identical)', async () => {
    const { mod, qm } = await load({ coarse: true });
    mod.installDesktopGraphics(qm);
    expect(qm.maxPixelRatio).toBeNull();
    expect(qm.dynResInManual).toBe(false);
    expect(qm._paramsHook).toBeNull();
  });
  it('on desktop it installs the ceiling, dyn-res-in-manual, render scale + hook', async () => {
    const { mod, qm } = await load({ coarse: false, dpr: 2 });
    mod.installDesktopGraphics(qm);
    expect(qm.maxPixelRatio).toBe(Math.min(2 * 2, 3.0)); // min(dpr*2, ceiling)
    expect(qm.dynResInManual).toBe(true);
    expect(typeof qm._paramsHook).toBe('function');
  });
});

describe('DESKTOP_TIER_CAPS (Retina pixel-load caps REGRESSION)', () => {
  it('caps HIGH pixelRatioCap to 1.6', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    mod.applySelection('high', qm);
    expect(qm.params.pixelRatioCap).toBe(1.6);
  });
  it('caps ULTRA pixelRatioCap to 1.5 and shadow map to 3072', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    mod.applySelection('ultra', qm);
    expect(qm.params.pixelRatioCap).toBe(1.5);
    expect(qm.params.shadows.mapSize).toBe(3072);
    expect(qm.params.tier).toBe('ultra');
  });
});

describe('ULTRA+ overlay', () => {
  it('enriches ULTRA while keeping params.tier === "ultra"', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    expect(mod.applySelection('ultraplus', qm)).toBe('ultraplus');
    expect(mod.desktopState.ultraPlus).toBe(true);
    expect(qm.tier).toBe('ultra');
    expect(qm.params.tier).toBe('ultra');           // every other lane stays "ultra"
    expect(qm.params.pixelRatioCap).toBe(3.0);       // overlay raises it
    expect(qm.params.shadows.mapSize).toBe(8192);
    expect(qm.params.entity.cullDist).toBe(560);
    expect(qm.params.maxParticles).toBe(3200);
  });
});

describe('selection + render scale + post-FX', () => {
  it('applySelection handles every selection + unknown fallback', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    expect(mod.applySelection('auto', qm)).toBe('auto');
    expect(qm.manual).toBe(false);
    expect(mod.applySelection('low', qm)).toBe('low');
    expect(qm.tier).toBe('low');
    expect(mod.applySelection('weird', qm)).toBe('ultra'); // fallback to default
  });
  it('currentSelection reflects auto / tier / ultraplus', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    mod.applySelection('auto', qm);
    expect(mod.currentSelection(qm)).toBe('auto');
    mod.applySelection('high', qm);
    expect(mod.currentSelection(qm)).toBe('high');
    mod.applySelection('ultraplus', qm);
    expect(mod.currentSelection(qm)).toBe('ultraplus');
  });
  it('applyRenderScale clamps and updates desktopState', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    expect(mod.applyRenderScale(5, qm)).toBe(2.0);
    expect(mod.applyRenderScale(0.1, qm)).toBe(0.5);
    expect(mod.desktopState.renderScale).toBe(0.5);
  });
  it('applyPostFx toggles a preset value via the hook', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    mod.applySelection('ultra', qm);
    expect(qm.params.bloom.enabled).toBe(true);
    mod.applyPostFx('bloom', 'off', qm);
    expect(qm.params.bloom.enabled).toBe(false);
    expect(mod.getPostFxState('bloom')).toBe('off');
    mod.applyPostFx('bloom', 'auto', qm);
    expect(mod.getPostFxState('bloom')).toBe('auto');
    expect(qm.params.bloom.enabled).toBe(true);
    // numeric post-fx forced on from a 0 preset value
    mod.applySelection('low', qm); // chroma 0 on low
    mod.applyPostFx('chromatic', 'on', qm);
    expect(qm.params.postFx.chroma).toBeGreaterThan(0);
    expect(mod.applyPostFx('nope', 'on', qm)).toBeNull();
  });
  it('effectiveSummary returns a resolved snapshot', async () => {
    const { mod, qm } = await load();
    mod.installDesktopGraphics(qm);
    mod.applySelection('ultra', qm);
    const s = mod.effectiveSummary(qm);
    expect(s.selection).toBe('ultra');
    expect(s.tier).toBe('ultra');
    expect(typeof s.pixelRatio).toBe('number');
    expect(s.postFx).toBeTruthy();
  });
});

describe('persistence + resolve', () => {
  it('loadDesktopState reads render scale + post-fx overrides', async () => {
    localStorage.setItem('kurukshetra.gfx.renderScale', '1.5');
    localStorage.setItem('kurukshetra.gfx.postfx', JSON.stringify({ bloom: 'off' }));
    const { mod } = await load();
    mod.loadDesktopState();
    expect(mod.desktopState.renderScale).toBe(1.5);
    expect(mod.getPostFxState('bloom')).toBe('off');
  });
  it('resolveDesktopQuality applies a saved selection, else the default', async () => {
    localStorage.setItem('kurukshetra.quality', 'high');
    const a = await load();
    expect(a.mod.resolveDesktopQuality(a.qm)).toBe('high');

    localStorage.removeItem('kurukshetra.quality');
    const b = await load();
    expect(b.mod.resolveDesktopQuality(b.qm)).toBe('ultra');
  });
});
