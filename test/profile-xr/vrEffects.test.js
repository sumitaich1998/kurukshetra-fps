import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import {
  makeGlowTexture, makeBlobTexture, makeDetailNormalTexture, makeSurfaceTextures,
  applyDetailNormal, applyEntityShader, applyEmissivePulse, losClear,
  gaitLift, gaitStride, gaitBob, gaitSway, gaitReach, gaitLand, gaitFlex, limbPhase, breathe,
  EffectsManager, EnemyProjectiles,
} from '../../src/profile-xr/engine/effects.js';
import { qualityManager } from '../../src/profile-xr/engine/quality.js';

beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

describe('VR effects: pure gait helpers', () => {
  it('gait helpers stay within expected ranges', () => {
    for (const p of [0, 0.2, 0.5, 0.8, 1.3]) {
      expect(gaitLift(p) >= 0).toBe(true);
      expect(Math.abs(gaitStride(p))).toBeLessThanOrEqual(1.0001);
      expect(gaitBob(p)).toBeGreaterThanOrEqual(0);
      expect(Math.abs(gaitSway(p))).toBeLessThanOrEqual(1.0001);
      expect(Math.abs(gaitReach(p))).toBeLessThanOrEqual(1.0001);
      expect(gaitLand(p)).toBeGreaterThan(0);
      expect(Math.abs(gaitFlex(p))).toBeLessThanOrEqual(1.0001);
    }
    expect(limbPhase(1, 2, 'biped')).toBe(0.5);
    expect(breathe(Math.PI / 2)).toBeCloseTo(1, 5);
  });
});

describe('VR effects: textures + material helpers', () => {
  it('texture makers + material hooks', () => {
    expect(makeGlowTexture().isTexture).toBe(true);
    expect(makeBlobTexture().isTexture).toBe(true);
    expect(makeDetailNormalTexture(64, 2).isTexture).toBe(true);
    expect(makeSurfaceTextures({ size: 64, normal: true }).map.isTexture).toBe(true);
    const m = new THREE.MeshStandardMaterial();
    applyDetailNormal(m);
    applyEntityShader(m, { detail: true });
    expect(() => applyEmissivePulse(m, {})).not.toThrow();
  });
  it('losClear blocks on a tall obstacle, clears otherwise', () => {
    expect(losClear(() => 50, 0, 1, 0, 40, 1, 0, 3.5, 16, 0.4)).toBe(false);
    expect(losClear(null, 0, 1, 0, 40, 1, 0, 3.5, 16, 0.4)).toBe(true);
  });
});

describe('VR EffectsManager', () => {
  let scene; let fx;
  beforeEach(() => { scene = new THREE.Scene(); fx = new EffectsManager(scene, { qualityManager }); });
  afterEach(() => { try { fx.dispose(); } catch (e) {} });

  it('runs the spectacle methods + update without throwing', () => {
    const p = new THREE.Vector3(1, 1, -3);
    expect(() => {
      fx.muzzleFlash(p, new THREE.Vector3(0, 0, -1));
      fx.impactSpark(p, new THREE.Vector3(0, 1, 0), 'energy', 1.2);
      fx.explosion(p, 2);
      if (typeof fx.shockRing === 'function') fx.shockRing(p, 4);
      fx.update(0.05, new THREE.Vector3(0, 2, 5));
    }).not.toThrow();
  });

  it('elite aura pool acquire/release/-1 exhaustion', () => {
    let s = fx.acquireElite(); const slots = [];
    while (s >= 0) { slots.push(s); s = fx.acquireElite(); }
    expect(slots.length).toBeGreaterThan(0);
    expect(fx.acquireElite()).toBe(-1);
    fx.releaseElite(slots[0]);
    expect(fx.acquireElite()).toBeGreaterThanOrEqual(0);
  });

  it('dispose tears down all pooled meshes', () => {
    const count = () => { let n = 0; scene.traverse((o) => { if (o.isMesh || o.isInstancedMesh) n++; }); return n; };
    expect(count()).toBeGreaterThan(0);
    fx.dispose();
    expect(count()).toBe(0);
  });
});

describe('VR EnemyProjectiles', () => {
  it('spawns + damages the player on proximity', () => {
    const scene = new THREE.Scene();
    const proj = new EnemyProjectiles(scene, { capacity: 6 });
    expect(proj.spawn(0, 1, 0, 0, 0, 1, 5, 0.3, 1, 0.5, 0.2, 25, 2.0, { life: 3 })).toBe(true);
    const onDmg = vi.fn();
    proj.update(0.05, 0, 1, 0, onDmg, null);
    expect(onDmg).toHaveBeenCalled();
    proj.dispose();
  });
});
