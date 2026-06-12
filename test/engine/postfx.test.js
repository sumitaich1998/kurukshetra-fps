import { describe, it, expect, beforeEach } from 'vitest';
import {
  makeColorGradePass, makeGodRaysPass, makeDofPass,
  makeMotionBlurPass, makeAutoExposurePass, makeFxaaPass,
} from '../../src/engine/postfx.js';
import { qualityManager } from '../../src/engine/quality.js';

// postfx pass FACTORIES build ShaderMaterials + render targets (no GL needed at
// construction). Only pass.render(renderer,...) needs a live GPU, which lives in
// renderer.js (excluded). Here we construct + drive the uniform-update helpers.
let params;
beforeEach(() => { qualityManager.setTier('ultra', { silent: true }); params = qualityManager.params; });

function exercise(pass) {
  expect(pass).toBeTruthy();
  if (typeof pass.updateParams === 'function') expect(() => pass.updateParams(params)).not.toThrow();
  if (typeof pass.setTime === 'function') expect(() => pass.setTime(1.5)).not.toThrow();
  if (typeof pass.setResolution === 'function') expect(() => pass.setResolution(1920, 1080)).not.toThrow();
  if (typeof pass.setAspect === 'function') expect(() => pass.setAspect(16 / 9)).not.toThrow();
  if (typeof pass.setSun === 'function') expect(() => pass.setSun(0.5, 0.5, 1)).not.toThrow();
  if (typeof pass.setHeat === 'function') expect(() => pass.setHeat([0.5, 0.5, 1, 0.2, 0.2, 0.5], 2)).not.toThrow();
  if (typeof pass.setSize === 'function') expect(() => pass.setSize(1920, 1080)).not.toThrow();
  if (typeof pass.dispose === 'function') expect(() => pass.dispose()).not.toThrow();
}

describe('postfx pass factories', () => {
  it('makeColorGradePass builds + accepts uniform updates', () => {
    exercise(makeColorGradePass(params));
  });
  it('makeColorGradePass applies per-map grade moods', () => {
    for (const mood of ['kurukshetra', 'mumbai-day', 'svnit-day']) {
      const pass = makeColorGradePass(params);
      if (typeof pass.updateParams === 'function') {
        expect(() => pass.updateParams({ ...params, gradeMood: mood })).not.toThrow();
      }
    }
  });
  it('makeGodRaysPass builds + accepts sun/param updates', () => {
    exercise(makeGodRaysPass(params));
  });
  it('makeDofPass builds + accepts resolution updates', () => {
    exercise(makeDofPass(params));
  });
  it('makeMotionBlurPass builds', () => {
    exercise(makeMotionBlurPass());
  });
  it('makeAutoExposurePass builds', () => {
    exercise(makeAutoExposurePass(params));
  });
  it('makeFxaaPass builds', () => {
    exercise(makeFxaaPass());
  });

  it('passes build at every tier preset', () => {
    for (const tier of ['low', 'medium', 'high', 'ultra']) {
      qualityManager.setTier(tier, { silent: true });
      const p = qualityManager.params;
      expect(() => { makeColorGradePass(p); makeGodRaysPass(p); makeDofPass(p); }).not.toThrow();
    }
  });
});
