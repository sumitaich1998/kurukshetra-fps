import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import {
  makeGlowTexture, makeBlobTexture, makeDetailNormalTexture, makeSurfaceTextures,
  applyDetailNormal, applyEntityShader, applyEmissivePulse, losClear,
  gaitLift, gaitStride, gaitBob, gaitSway, gaitReach, gaitLand, gaitFlex, limbPhase, breathe,
  EffectsManager, EnemyProjectiles,
} from '../../src/engine/effects.js';
import { qualityManager } from '../../src/engine/quality.js';

beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

describe('gait helpers (pure scalar)', () => {
  it('gaitLift is 0 in stance, positive in swing, peaks ~mid-swing', () => {
    expect(gaitLift(0.0)).toBe(0);
    expect(gaitLift(0.3, 0.6)).toBe(0); // within stance
    expect(gaitLift(0.8, 0.6)).toBeGreaterThan(0);
    expect(gaitLift(0.5, 1)).toBe(0); // duty>=1 short-circuit
  });
  it('gaitStride / gaitBob / gaitSway ranges', () => {
    for (const p of [0, 0.1, 0.25, 0.5, 0.75, 1.2, -0.3]) {
      expect(Math.abs(gaitStride(p))).toBeLessThanOrEqual(1.0001);
      expect(gaitBob(p)).toBeGreaterThanOrEqual(0);
      expect(gaitBob(p)).toBeLessThanOrEqual(1.0001);
      expect(Math.abs(gaitSway(p))).toBeLessThanOrEqual(1.0001);
    }
  });
  it('gaitReach sweeps front->back in stance, back->front in swing', () => {
    expect(gaitReach(0.0, 0.6)).toBeCloseTo(1, 5);   // front at plant
    expect(gaitReach(0.6, 0.6)).toBeCloseTo(-1, 1);  // back at stance end
    expect(gaitReach(0.5, 0)).toBe(0);               // degenerate duty
    expect(gaitReach(0.5, 1)).toBe(0);
  });
  it('gaitLand spikes near the plant instant', () => {
    expect(gaitLand(0.0)).toBeGreaterThan(gaitLand(0.5));
  });
  it('gaitFlex returns a bend in [−1,1] across stance + swing + degenerate duty', () => {
    for (const p of [0.1, 0.4, 0.6, 0.9]) expect(Math.abs(gaitFlex(p, 0.6))).toBeLessThanOrEqual(1);
    expect(Math.abs(gaitFlex(0.5, 0))).toBeLessThanOrEqual(1); // duty=0 -> swing branch
  });
  it('limbPhase patterns', () => {
    expect(limbPhase(0, 2, 'biped')).toBe(0);
    expect(limbPhase(1, 2, 'biped')).toBe(0.5);
    expect(limbPhase(1, 4, 'trot')).toBe(0.5);
    expect(limbPhase(2, 4, 'gallop')).toBeCloseTo(0.55, 5);
    expect(limbPhase(2, 4, undefined)).toBeCloseTo(0.5, 5);
    expect(limbPhase(0, 0, undefined)).toBe(0);
  });
  it('breathe oscillates', () => {
    expect(breathe(Math.PI / 2, 1)).toBeCloseTo(1, 5);
    expect(breathe(0)).toBe(0);
  });
});

describe('texture + material helpers', () => {
  it('makeGlowTexture / makeBlobTexture / makeDetailNormalTexture produce THREE textures', () => {
    expect(makeGlowTexture().isTexture).toBe(true);
    expect(makeBlobTexture().isTexture).toBe(true);
    expect(makeDetailNormalTexture(64, 2).isTexture).toBe(true);
  });
  it('makeSurfaceTextures returns a material-map bundle (cached)', () => {
    const a = makeSurfaceTextures({ mode: 1, size: 64, rough: true, normal: true });
    expect(a.map.isTexture).toBe(true);
    expect(a.roughnessMap.isTexture).toBe(true);
    expect(a.normalMap.isTexture).toBe(true);
    const b = makeSurfaceTextures({ mode: 1, size: 64, rough: true, normal: true });
    expect(b).toBe(a); // cache hit (same key)
  });
  it('applyDetailNormal / applyEntityShader / applyEmissivePulse hook a material', () => {
    const m1 = new THREE.MeshStandardMaterial();
    applyDetailNormal(m1, 1.7, 0.1);
    expect(typeof m1.onBeforeCompile).toBe('function');
    const m2 = new THREE.MeshStandardMaterial();
    applyEntityShader(m2, { detail: true });
    expect(typeof m2.onBeforeCompile).toBe('function');
    const m3 = new THREE.MeshStandardMaterial();
    expect(() => applyEmissivePulse(m3, { speed: 2 })).not.toThrow();
  });
});

describe('losClear (line-of-sight raymarch)', () => {
  it('no sampler -> clear', () => {
    expect(losClear(null, 0, 1, 0, 10, 1, 0, 3.5, 16, 0.4)).toBe(true);
  });
  it('very close -> clear', () => {
    expect(losClear(() => 100, 0, 1, 0, 0.0001, 1, 0, 3.5, 16, 0.4)).toBe(true);
  });
  it('a tall obstacle on the ray blocks', () => {
    expect(losClear(() => 50, 0, 1, 0, 40, 1, 0, 3.5, 16, 0.4)).toBe(false);
  });
  it('low/absent terrain does not block', () => {
    expect(losClear(() => -10, 0, 1, 0, 40, 1, 0, 3.5, 16, 0.4)).toBe(true);
    expect(losClear(() => null, 0, 1, 0, 40, 1, 0, 3.5, 16, 0.4)).toBe(true);
  });
});

describe('EffectsManager', () => {
  let scene; let fx;
  beforeEach(() => { scene = new THREE.Scene(); fx = new EffectsManager(scene, { qualityManager }); });
  afterEach(() => { try { fx.dispose(); } catch (e) {} });

  it('requires a scene', () => {
    expect(() => new EffectsManager(null)).toThrow(/scene/);
  });

  const kinds = ['ground', 'energy', 'organic', 'metal', 'blood'];
  it.each(kinds)('impactSpark(kind=%s) does not throw', (kind) => {
    expect(() => fx.impactSpark(new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 1, 0), kind, 1.5)).not.toThrow();
  });

  it('all the spectacle methods run without throwing', () => {
    const p = new THREE.Vector3(1, 1, -3);
    const d = new THREE.Vector3(0, 0, -1);
    expect(() => {
      fx.muzzleFlash(p, d);
      fx.explosion(p, 2);
      fx.shockwave(p, 4);
      fx.shockRing(p, 5, 1, 0.8, 0.5, { life: 0.5, peak: 1 });
      fx.emberTrail(p, 1, 0.5, 0.2, 1);
      fx.motionTrail(new THREE.Vector3(), p, 0.5, 0.8, 1, 0.2, 0.16);
      fx.arc(new THREE.Vector3(), p, 0.6, 0.85, 1, { segments: 4, life: 0.1 });
      fx.casing(p, new THREE.Vector3(1, 0, 0));
      fx.decal(new THREE.Vector3(0, 0, 0), 1.2, 'blood');
    }).not.toThrow();
  });

  it('update runs a frame across all tiers', () => {
    for (const tier of ['low', 'medium', 'high', 'ultra']) {
      qualityManager.setTier(tier, { silent: true });
      fx.explosion(new THREE.Vector3(0, 1, 0), 2);
      expect(() => fx.update(0.05, new THREE.Vector3(0, 2, 5))).not.toThrow();
    }
  });

  it('elite/boss aura pool: acquire returns slots up to capacity then -1; release frees', () => {
    const slots = [];
    let s = fx.acquireElite();
    while (s >= 0) { slots.push(s); s = fx.acquireElite(); }
    expect(slots.length).toBeGreaterThan(0);     // crown slots available for bosses
    expect(fx.acquireElite()).toBe(-1);          // exhausted -> graceful -1 (no crash)
    fx.releaseElite(slots[0]);
    expect(fx.acquireElite()).toBeGreaterThanOrEqual(0); // a freed slot is reusable
    // setElite positions a live marker (boss rank=1 shows the rune circle)
    expect(() => fx.setElite(slots[1], 5, 5, 0, 3, 1.2, 1, 0.4, 0.2, 0.9, 1)).not.toThrow();
  });

  it('REGRESSION: dispose() tears down ALL pooled meshes (9-pool leak fix)', () => {
    const count = () => { let n = 0; scene.traverse((o) => { if (o.isMesh || o.isInstancedMesh) n++; }); return n; };
    const before = count();
    expect(before).toBeGreaterThan(0);
    fx.dispose();
    expect(count()).toBe(0); // every pool removed its mesh from the scene
  });
});

describe('EnemyProjectiles', () => {
  it('spawns a bolt and damages the player on proximity', () => {
    const scene = new THREE.Scene();
    const proj = new EnemyProjectiles(scene, { capacity: 8 });
    const ok = proj.spawn(0, 1, 0, 0, 0, 1, 5, 0.3, 1, 0.5, 0.2, 25, 2.0, { life: 3 });
    expect(ok).toBe(true);
    expect(proj.live).toBe(1);
    const onDmg = vi.fn();
    proj.update(0.05, 0, 1, 0, onDmg, null); // player at the spawn point, within hitR
    expect(onDmg).toHaveBeenCalled();
    proj.dispose();
  });
  it('respects the active capacity', () => {
    const scene = new THREE.Scene();
    const proj = new EnemyProjectiles(scene, { capacity: 2 });
    expect(proj.spawn(0, 0, 0, 0, 0, 1, 5, 0.3, 1, 1, 1, 1, 1)).toBe(true);
    expect(proj.spawn(0, 0, 0, 0, 0, 1, 5, 0.3, 1, 1, 1, 1, 1)).toBe(true);
    expect(proj.spawn(0, 0, 0, 0, 0, 1, 5, 0.3, 1, 1, 1, 1, 1)).toBe(false); // full
    proj.dispose();
  });
});
