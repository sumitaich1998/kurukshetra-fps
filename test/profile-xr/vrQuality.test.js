import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TIER, qualityManager } from '../../src/profile-xr/engine/quality.js';
import qmDefault from '../../src/profile-xr/engine/quality.js';

function resetQM() {
  const qm = qualityManager;
  qm.manual = false;
  qm.tier = TIER.MEDIUM;
  qm.dynamicScale = 1.0;
  qm.minScale = 0.6; qm.maxScale = 1.0;
  qm.targetFps = 72; qm.upshiftFps = 71;
  qm._window = 0.6; qm._cooldown = 0; qm._accum = 0; qm._frames = 0;
  qm._belowStreak = 0; qm._aboveStreak = 0; qm._isMobile = false;
  qm._downStep = 0.12; qm._upStep = 0.06; qm._minUpStreak = 4;
  qm._downCdScale = 1.0; qm._downCdTier = 2.0;
  qm._listeners = new Set();
  qm.setTier('medium', { silent: true });
}
beforeEach(() => { globalThis.__setCoarsePointer(false); window.devicePixelRatio = 1; resetQM(); });

describe('VR presets + knobs', () => {
  it('default export is the singleton; default tier MEDIUM', () => {
    expect(qmDefault).toBe(qualityManager);
    expect(qualityManager.tier).toBe('medium');
  });
  const tiers = ['low', 'medium', 'high', 'ultra'];
  it.each(tiers)('tier %s carries the VR foveation + framebufferScale knobs', (tier) => {
    qualityManager.setTier(tier);
    const p = qualityManager.params;
    expect(p.tier).toBe(tier);
    expect(typeof p.foveation).toBe('number');
    expect(typeof p.framebufferScale).toBe('number');
    expect(p.entity.cullDist).toBeGreaterThan(0);
  });
  it('foveation decreases (sharper periphery) as the tier rises', () => {
    qualityManager.setTier('low'); const lo = qualityManager.params.foveation;
    qualityManager.setTier('ultra'); const hi = qualityManager.params.foveation;
    expect(hi).toBeLessThan(lo);
  });
});

describe('refresh-rate defense', () => {
  it('setDisplayRefreshRate retargets the tuner', () => {
    qualityManager.setDisplayRefreshRate(90);
    expect(qualityManager.targetFps).toBe(90);
    expect(qualityManager.upshiftFps).toBe(89);
    qualityManager.setDisplayRefreshRate(0); // ignored
    expect(qualityManager.targetFps).toBe(90);
  });
  it('effectiveFramebufferScale folds in the dynamic scale (clamped 0.6..1.6)', () => {
    qualityManager.setTier('ultra'); // framebufferScale 1.4
    qualityManager.dynamicScale = 1.0;
    expect(qualityManager.effectiveFramebufferScale()).toBeCloseTo(1.4, 5);
    qualityManager.dynamicScale = 0.5; // 1.4*0.5=0.7
    expect(qualityManager.effectiveFramebufferScale()).toBeCloseTo(0.7, 5);
    qualityManager.dynamicScale = 0.1; // floor 0.6
    expect(qualityManager.effectiveFramebufferScale()).toBeCloseTo(0.6, 5);
  });
  it('effectivePixelRatio (non-XR canvas) respects the cap + panel', () => {
    window.devicePixelRatio = 3;
    qualityManager.setTier('ultra');
    expect(qualityManager.effectivePixelRatio()).toBeCloseTo(2.5, 5);
  });
});

describe('72Hz auto-tuner stepping', () => {
  it('manual mode disables the tuner', () => {
    qualityManager.setManualTier('high');
    expect(qualityManager.sampleFrame(0.016)).toBe(false);
  });
  it('low fps downscales the framebuffer first, then drops a tier at the floor', () => {
    qualityManager.manual = false;
    qualityManager.setTier('high', { silent: true });
    qualityManager.dynamicScale = 1.0;
    // ~60fps: below target (72*0.97=69.8) but ABOVE the severe-deficit cutoff
    // (72*0.7=50.4), so the tuner trims framebuffer scale rather than dropping a tier.
    let changed = false;
    for (let i = 0; i < 50; i++) changed = qualityManager.sampleFrame(1 / 60) || changed;
    expect(changed).toBe(true);
    expect(qualityManager.dynamicScale).toBeLessThan(1.0);
    expect(qualityManager.tier).toBe('high'); // tier held; only resolution flexed
  });
  it('_downshift drops a whole tier on a severe deficit', () => {
    qualityManager.manual = false;
    qualityManager.setTier('high', { silent: true });
    qualityManager.dynamicScale = 1.0;
    const changed = qualityManager._downshift(20); // < 72*0.7
    expect(changed).toBe(true);
    expect(qualityManager.tier).toBe('medium');
  });
  it('_upshift restores scale then climbs tiers', () => {
    qualityManager.manual = false;
    qualityManager.setTier('medium', { silent: true });
    qualityManager.dynamicScale = qualityManager.minScale;
    expect(qualityManager._upshift()).toBe(true);
    expect(qualityManager.dynamicScale).toBeGreaterThan(qualityManager.minScale);
    qualityManager.dynamicScale = qualityManager.maxScale;
    expect(qualityManager._upshift()).toBe(true);
    expect(qualityManager.tier).toBe('high');
  });
  it('detect() picks a tier + emits', () => {
    const cb = vi.fn();
    qualityManager.onChange(cb);
    const t = qualityManager.detect();
    expect(['low', 'medium', 'high', 'ultra']).toContain(t);
    expect(cb).toHaveBeenCalledWith('detect', qualityManager);
  });
  it('setAuto re-arms the tuner', () => {
    qualityManager.setManualTier('ultra');
    qualityManager.setAuto();
    expect(qualityManager.manual).toBe(false);
  });
});
