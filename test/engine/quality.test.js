import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TIER, qualityManager } from '../../src/engine/quality.js';
import qmDefault from '../../src/engine/quality.js';

// The quality manager is a process-wide singleton; reset the mutable bits before
// each test so cases are independent (honest, no cross-test leakage).
function resetQM() {
  const qm = qualityManager;
  qm.manual = false;
  qm.dynResInManual = false;
  qm.dynamicScale = 1.0;
  qm.minScale = 0.6;
  qm.maxScale = 1.0;
  qm.renderScale = 1.0;
  qm.maxPixelRatio = null;
  qm._paramsHook = null;
  qm.targetFps = 32;
  qm.upshiftFps = 52;
  qm._window = 0.9;
  qm._cooldown = 0;
  qm._accum = 0;
  qm._frames = 0;
  qm._belowStreak = 0;
  qm._aboveStreak = 0;
  qm._detected = false;
  qm._isMobile = false;
  qm._downStep = 0.12;
  qm._upStep = 0.08;
  qm._minUpStreak = 3;
  qm._downCdScale = 1.6;
  qm._downCdTier = 3.0;
  qm._listeners = new Set();
  qm.setTier('medium', { silent: true });
}

beforeEach(() => {
  globalThis.__setCoarsePointer(false);
  window.devicePixelRatio = 1;
  resetQM();
});

describe('TIER constant', () => {
  it('exposes the four frozen tiers', () => {
    expect(TIER).toEqual({ LOW: 'low', MEDIUM: 'medium', HIGH: 'high', ULTRA: 'ultra' });
    expect(Object.isFrozen(TIER)).toBe(true);
  });
  it('default export is the singleton', () => {
    expect(qmDefault).toBe(qualityManager);
  });
});

describe('preset shape per tier', () => {
  const tiers = ['low', 'medium', 'high', 'ultra'];
  it.each(tiers)('tier %s yields a params object tagged with the tier', (tier) => {
    qualityManager.setTier(tier);
    const p = qualityManager.params;
    expect(p.tier).toBe(tier);
    expect(typeof p.pixelRatioCap).toBe('number');
    expect(p.entity).toBeTruthy();
    expect(typeof p.entity.cullDist).toBe('number');
    expect(p.shadows).toBeTruthy();
    expect(p.bloom).toBeTruthy();
    expect(p.water).toBeTruthy();
  });

  // Table of the load-bearing per-tier numbers the rest of the engine reads.
  const expectations = [
    ['low',    { pixelRatioCap: 1.0,  cullDist: 170, shadows: false, maxParticles: 220,  aa: 'fxaa' }],
    ['medium', { pixelRatioCap: 1.15, cullDist: 240, shadows: false, maxParticles: 500,  aa: 'fxaa' }],
    ['high',   { pixelRatioCap: 2.0,  cullDist: 320, shadows: true,  maxParticles: 1100, aa: 'smaa' }],
    ['ultra',  { pixelRatioCap: 2.5,  cullDist: 460, shadows: true,  maxParticles: 2400, aa: 'smaa' }],
  ];
  it.each(expectations)('tier %s has the expected load-bearing params', (tier, exp) => {
    qualityManager.setTier(tier);
    const p = qualityManager.params;
    expect(p.pixelRatioCap).toBe(exp.pixelRatioCap);
    expect(p.entity.cullDist).toBe(exp.cullDist);
    expect(p.shadows.enabled).toBe(exp.shadows);
    expect(p.maxParticles).toBe(exp.maxParticles);
    expect(p.aa).toBe(exp.aa);
  });

  it('cullDist / drawDistance / maxParticles increase monotonically across tiers', () => {
    const order = ['low', 'medium', 'high', 'ultra'];
    let prevCull = -1; let prevDraw = -1; let prevPart = -1;
    for (const t of order) {
      qualityManager.setTier(t);
      const p = qualityManager.params;
      expect(p.entity.cullDist).toBeGreaterThan(prevCull);
      expect(p.drawDistance).toBeGreaterThan(prevDraw);
      expect(p.maxParticles).toBeGreaterThan(prevPart);
      prevCull = p.entity.cullDist; prevDraw = p.drawDistance; prevPart = p.maxParticles;
    }
  });

  it('HIGH and ULTRA enable DOF + motion blur; LOW and MEDIUM do not', () => {
    qualityManager.setTier('low');
    expect(qualityManager.params.dof.enabled).toBe(false);
    expect(qualityManager.params.motionBlur.enabled).toBe(false);
    qualityManager.setTier('medium');
    expect(qualityManager.params.dof.enabled).toBe(false);
    qualityManager.setTier('high');
    expect(qualityManager.params.dof.enabled).toBe(true);
    expect(qualityManager.params.motionBlur.enabled).toBe(true);
    qualityManager.setTier('ultra');
    expect(qualityManager.params.dof.enabled).toBe(true);
  });

  it('setTier ignores an invalid tier', () => {
    qualityManager.setTier('high');
    qualityManager.setTier('bogus');
    expect(qualityManager.params.tier).toBe('high');
  });
});

describe('detect()', () => {
  it('desktop (fine pointer, generic GPU) detects HIGH and primes desktop tuning', () => {
    globalThis.__setCoarsePointer(false);
    const tier = qualityManager.detect();
    expect(tier).toBe('high');
    expect(qualityManager._isMobile).toBe(false);
    expect(qualityManager.targetFps).toBe(48);
    expect(qualityManager.upshiftFps).toBe(58);
    expect(qualityManager._detected).toBe(true);
  });

  it('coarse pointer detects a mobile tier and primes mobile tuning', () => {
    globalThis.__setCoarsePointer(true);
    const tier = qualityManager.detect();
    expect(['low', 'medium']).toContain(tier);
    expect(qualityManager._isMobile).toBe(true);
    expect(qualityManager.targetFps).toBe(30);
    expect(qualityManager._window).toBe(0.6);
  });

  it('emits a "detect" change to subscribers', () => {
    const cb = vi.fn();
    qualityManager.onChange(cb);
    qualityManager.detect();
    expect(cb).toHaveBeenCalledWith('detect', qualityManager);
  });
});

describe('manual tier + auto', () => {
  it('setManualTier locks the tier and resets dynamicScale', () => {
    qualityManager.dynamicScale = 0.7;
    qualityManager.setManualTier('ultra');
    expect(qualityManager.manual).toBe(true);
    expect(qualityManager.tier).toBe('ultra');
    expect(qualityManager.dynamicScale).toBe(qualityManager.maxScale);
  });
  it('setAuto re-enables the tuner and arms a cooldown', () => {
    qualityManager.setManualTier('high');
    qualityManager.setAuto();
    expect(qualityManager.manual).toBe(false);
    expect(qualityManager._cooldown).toBe(1.0);
  });
});

describe('params hook (desktop graphics lane)', () => {
  it('runs the hook on build and survives a throwing hook', () => {
    const hook = vi.fn((p) => { p.__hooked = true; return p; });
    qualityManager.setParamsHook(hook);
    expect(qualityManager.params.__hooked).toBe(true);
    expect(hook).toHaveBeenCalled();

    qualityManager.setParamsHook(() => { throw new Error('boom'); });
    // falls back to the untouched base preset (no throw)
    expect(qualityManager.params.tier).toBeTruthy();

    qualityManager.setParamsHook(null);
    expect(qualityManager.params.__hooked).toBeUndefined();
  });
  it('refreshParams re-runs the current hook and emits', () => {
    const cb = vi.fn();
    qualityManager.onChange(cb);
    let n = 0;
    qualityManager.setParamsHook((p) => { p.n = ++n; return p; });
    const before = qualityManager.params.n;
    qualityManager.refreshParams();
    expect(qualityManager.params.n).toBe(before + 1);
    expect(cb).toHaveBeenCalledWith('params', qualityManager);
  });
});

describe('effectivePixelRatio', () => {
  it('default identity: max(0.6, min(dpr, cap*scale))', () => {
    window.devicePixelRatio = 3;
    qualityManager.setTier('ultra'); // cap 2.5
    qualityManager.dynamicScale = 1.0;
    expect(qualityManager.effectivePixelRatio()).toBeCloseTo(2.5, 5);
  });
  it('clamps to the panel DPR when cap exceeds it', () => {
    window.devicePixelRatio = 1;
    qualityManager.setTier('ultra');
    expect(qualityManager.effectivePixelRatio()).toBeCloseTo(1, 5);
  });
  it('never drops below the 0.6 floor', () => {
    window.devicePixelRatio = 0.1;
    qualityManager.setTier('low');
    expect(qualityManager.effectivePixelRatio()).toBeCloseTo(0.6, 5);
  });
  it('render scale + raised ceiling enables supersampling', () => {
    window.devicePixelRatio = 1;
    qualityManager.setTier('ultra');
    qualityManager.setMaxPixelRatio(3);
    qualityManager.setRenderScale(2);
    // base = min(1, 2.5*1) = 1; *rs(2) = 2; ceil 3 -> 2
    expect(qualityManager.effectivePixelRatio()).toBeCloseTo(2, 5);
  });
});

describe('render scale + max pixel ratio setters', () => {
  it('setRenderScale clamps to [0.5, 2] and is a no-op when unchanged', () => {
    expect(qualityManager.setRenderScale(5)).toBe(2);
    expect(qualityManager.setRenderScale(0.01)).toBe(0.5);
    const cb = vi.fn();
    qualityManager.onChange(cb);
    qualityManager.setRenderScale(0.5); // unchanged -> no emit
    expect(cb).not.toHaveBeenCalled();
  });
  it('setMaxPixelRatio accepts a number or null', () => {
    expect(qualityManager.setMaxPixelRatio(4)).toBe(4);
    expect(qualityManager.setMaxPixelRatio(null)).toBe(null);
    expect(qualityManager.setMaxPixelRatio(-9)).toBe(0.6); // clamped to min 0.6
  });
  it('setDynResInManual toggles the flag', () => {
    expect(qualityManager.setDynResInManual(true)).toBe(true);
    expect(qualityManager.dynResInManual).toBe(true);
    expect(qualityManager.setDynResInManual(0)).toBe(false);
  });
});

describe('onChange subscription', () => {
  it('returns an unsubscribe fn and isolates throwing listeners', () => {
    const good = vi.fn();
    const bad = vi.fn(() => { throw new Error('x'); });
    qualityManager.onChange(bad);
    const off = qualityManager.onChange(good);
    qualityManager._emit('test');
    expect(good).toHaveBeenCalled();
    off();
    good.mockClear();
    qualityManager._emit('again');
    expect(good).not.toHaveBeenCalled();
  });
});

describe('sampleFrame auto-tuner', () => {
  it('returns false in manual mode without dynResInManual', () => {
    qualityManager.setManualTier('ultra');
    expect(qualityManager.sampleFrame(0.016)).toBe(false);
  });
  it('ignores invalid / stall frame deltas', () => {
    qualityManager.manual = false;
    expect(qualityManager.sampleFrame(0)).toBe(false);
    expect(qualityManager.sampleFrame(-1)).toBe(false);
    expect(qualityManager.sampleFrame(0.9)).toBe(false); // >0.5 stall
  });
  it('downscales resolution when fps is below target', () => {
    qualityManager.manual = false;
    qualityManager.setTier('high', { silent: true });
    qualityManager.dynamicScale = 1.0;
    qualityManager.targetFps = 30;
    qualityManager._window = 0.5;
    // ~20fps frames (0.05s each); loop past the window so it evaluates + downscales.
    let changed = false;
    for (let i = 0; i < 20; i++) changed = qualityManager.sampleFrame(0.05) || changed;
    expect(changed).toBe(true);
    expect(qualityManager.dynamicScale).toBeLessThan(1.0);
  });
  it('upshifts the tier after sustained high fps once resolution is full', () => {
    qualityManager.manual = false;
    qualityManager.setTier('medium', { silent: true });
    qualityManager.dynamicScale = 1.0;
    qualityManager.upshiftFps = 50;
    qualityManager._window = 0.1;
    qualityManager._minUpStreak = 1;
    let tierChanged = false;
    // 100fps windows; needs minUpStreak good windows + cooldown gaps
    for (let i = 0; i < 60; i++) {
      qualityManager._cooldown = 0;
      qualityManager.sampleFrame(0.01); // ~100 fps per 0.1s window (10 frames)
      if (qualityManager.tier === 'high' || qualityManager.tier === 'ultra') { tierChanged = true; break; }
    }
    expect(tierChanged).toBe(true);
  });
});

describe('downshift / upshift internals', () => {
  it('_downshift on mobile with a severe deficit drops a whole tier immediately', () => {
    qualityManager._isMobile = true;
    qualityManager.manual = false;
    qualityManager.setTier('high', { silent: true });
    qualityManager.dynamicScale = 1.0;
    qualityManager.targetFps = 30;
    const changed = qualityManager._downshift(5); // 5 < 30*0.7
    expect(changed).toBe(true);
    expect(qualityManager.tier).toBe('medium');
    expect(qualityManager.dynamicScale).toBe(qualityManager.maxScale);
  });
  it('_downshift nibbles resolution first, then drops a tier at the scale floor', () => {
    qualityManager._isMobile = false;
    qualityManager.manual = false;
    qualityManager.setTier('high', { silent: true });
    qualityManager.dynamicScale = qualityManager.minScale; // already at floor
    const changed = qualityManager._downshift(40);
    expect(changed).toBe(true);
    expect(qualityManager.tier).toBe('medium');
  });
  it('_downshift at LOW + floor scale can do nothing more', () => {
    qualityManager.manual = false;
    qualityManager.setTier('low', { silent: true });
    qualityManager.dynamicScale = qualityManager.minScale;
    expect(qualityManager._downshift(40)).toBe(false);
  });
  it('_upshift restores resolution before climbing tiers', () => {
    qualityManager.manual = false;
    qualityManager.setTier('medium', { silent: true });
    qualityManager.dynamicScale = qualityManager.minScale;
    expect(qualityManager._upshift()).toBe(true);
    expect(qualityManager.dynamicScale).toBeGreaterThan(qualityManager.minScale);
  });
  it('_upshift at full scale + ULTRA in auto cannot climb further', () => {
    qualityManager.manual = false;
    qualityManager.setTier('ultra', { silent: true });
    qualityManager.dynamicScale = qualityManager.maxScale;
    expect(qualityManager._upshift()).toBe(false);
  });
  it('_upshift in manual mode never changes the tier', () => {
    qualityManager.manual = true;
    qualityManager.setTier('medium', { silent: true });
    qualityManager.dynamicScale = qualityManager.maxScale;
    expect(qualityManager._upshift()).toBe(false);
    expect(qualityManager.tier).toBe('medium');
  });
});
