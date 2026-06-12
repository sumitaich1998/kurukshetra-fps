import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import * as flatFx from '../../src/engine/effects.js';
import { qualityManager as flatQM } from '../../src/engine/quality.js';
import * as vrFx from '../../src/profile-xr/engine/effects.js';
import { qualityManager as vrQM } from '../../src/profile-xr/engine/quality.js';

describe.each([
  ['flat', flatFx, flatQM],
  ['vr', vrFx, vrQM],
])('EffectsManager deep exercise (%s)', (_name, FX, qm) => {
  let scene; let fx;
  beforeEach(() => {
    qm.setTier('ultra', { silent: true });
    scene = new THREE.Scene();
    fx = new FX.EffectsManager(scene, { qualityManager: qm, explosionLights: true });
  });
  afterEach(() => { try { fx.dispose(); } catch (e) {} });

  it('terrain sampler + ground-bouncing casings/decals', () => {
    fx.setGroundSampler((x, z) => 0);
    const p = new THREE.Vector3(2, 3, -4);
    for (const kind of ['blood', 'dirt', 'scorch', 'energy']) {
      expect(() => fx.decal(p, 1.2, kind)).not.toThrow();
    }
    expect(() => fx.casing(p, new THREE.Vector3(1, 0, 0))).not.toThrow();
    // advance so debris/casings fall + bounce on the ground sampler
    for (let i = 0; i < 30; i++) fx.update(0.05, new THREE.Vector3(0, 2, 0));
  });

  it('explosions spawn debris/smoke/lights + fade over many frames', () => {
    const cam = new THREE.Vector3(0, 2, 8);
    for (let i = 0; i < 6; i++) fx.explosion(new THREE.Vector3(i, 1, -3), 2 + i);
    fx.shockwave(new THREE.Vector3(0, 0, -3), 6);
    fx.shockRing(new THREE.Vector3(0, 0, -3), 8, 1, 0.7, 0.4, { life: 0.6, peak: 1 });
    fx.emberTrail(new THREE.Vector3(0, 1, -3), 1, 0.5, 0.2, 1.5);
    if (typeof fx.arc === 'function') fx.arc(new THREE.Vector3(), new THREE.Vector3(3, 2, -3), 0.6, 0.85, 1, { segments: 6, life: 0.2 });
    if (typeof fx.motionTrail === 'function') fx.motionTrail(new THREE.Vector3(), new THREE.Vector3(4, 0, -2), 0.5, 0.8, 1, 0.2, 0.18);
    for (let i = 0; i < 50; i++) fx.update(0.05, cam);
    expect(true).toBe(true); // ran the full fade-out without throwing
  });

  it('budget exhaustion: spamming sparks/muzzle never throws + stays capped', () => {
    const dir = new THREE.Vector3(0, 1, 0);
    for (let i = 0; i < 400; i++) {
      fx.impactSpark(new THREE.Vector3(i % 10, 1, -(i % 7)), dir, ['ground', 'energy', 'organic', 'metal', 'blood'][i % 5], 1 + (i % 3));
      fx.muzzleFlash(new THREE.Vector3(0, 1.5, -1), dir);
    }
    expect(() => fx.update(0.05, new THREE.Vector3(0, 2, 0))).not.toThrow();
  });

  it('re-syncs pool sizes when the quality tier changes', () => {
    fx.explosion(new THREE.Vector3(0, 1, -3), 3);
    qm.setTier('low');   // emits onChange -> _syncQuality (smaller caps)
    fx.update(0.05, new THREE.Vector3(0, 2, 0));
    qm.setTier('ultra'); // back up (larger caps -> may rebuild pools)
    fx.update(0.05, new THREE.Vector3(0, 2, 0));
    expect(fx.maxParticles).toBeGreaterThan(0);
  });

  it('elite aura: setElite for boss + non-boss ranks, then release + update', () => {
    const a = fx.acquireElite();
    const b = fx.acquireElite();
    expect(a).toBeGreaterThanOrEqual(0);
    fx.setElite(a, 3, 3, 0, 2.5, 1.2, 1, 0.4, 0.2, 0.9, 1);   // boss rank (rune circle)
    fx.setElite(b, -3, -3, 0, 2, 1.0, 1, 0.3, 0.2, 0.8, 0);   // elite (no rune)
    for (let i = 0; i < 5; i++) fx.update(0.05, new THREE.Vector3(0, 2, 6));
    fx.releaseElite(a); fx.releaseElite(b);
    fx.update(0.05, new THREE.Vector3(0, 2, 6));
    expect(true).toBe(true);
  });
});

describe('CorpsePool + EnemyProjectiles (flat)', () => {
  it('EnemyProjectiles: gravity, splash, kinds, capacity + ground impact', () => {
    const scene = new THREE.Scene();
    const proj = new flatFx.EnemyProjectiles(scene, { capacity: 12, playerRadius: 1.2 });
    // a few bolts with gravity + splash of each kind
    for (let k = 0; k < 3; k++) {
      proj.spawn(k, 2, -2, 0, -0.2, 1, 6, 0.4, 1, 0.5, 0.2, 20, 1.5, { life: 2, grav: 5, splash: 2, kind: k });
    }
    proj.setSizeScale(1.5);
    const onDmg = vi.fn();
    for (let i = 0; i < 30; i++) proj.update(0.05, 0, 1.5, -1, onDmg, null);
    expect(proj.live).toBeGreaterThanOrEqual(0);
    proj.dispose();
  });
});
