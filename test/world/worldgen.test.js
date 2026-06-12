import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as THREE from 'three';
import { qualityManager } from '../../src/engine/quality.js';

import { createBattlefield } from '../../src/world/battlefield.js';
import { createMumbai } from '../../src/world/mumbai/index.js';
import { createSVNIT } from '../../src/world/svnit/index.js';
import { createBattlefield as createBattlefieldXR } from '../../src/profile-xr/world/battlefield.js';
import { createMumbai as createMumbaiXR } from '../../src/profile-xr/world/mumbai.js';
import { createSVNIT as createSVNITXR } from '../../src/profile-xr/world/svnit.js';

const MAPS = [
  ['battlefield (flat)', createBattlefield, 7],
  ['mumbai (flat)', createMumbai, 7777],
  ['svnit (flat)', createSVNIT, 1961],
  ['battlefield (xr)', createBattlefieldXR, 7],
  ['mumbai (xr)', createMumbaiXR, 7777],
  ['svnit (xr)', createSVNITXR, 1961],
];

beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

describe.each(MAPS)('world build smoke: %s', (_label, create, seed) => {
  it('returns the standard world contract with geometry + valid samplers', () => {
    const scene = new THREE.Scene();
    const world = create(scene, { worldHalfSize: 480, seed });

    // standard world contract
    expect(typeof world.terrainSampler).toBe('function');
    expect(typeof world.obstacleSampler).toBe('function');
    expect(typeof world.update).toBe('function');
    expect(world.decorations).toBeTruthy();

    // geometry actually got produced into the scene graph
    let meshCount = 0;
    scene.traverse((o) => { if (o.isMesh || o.isInstancedMesh) meshCount++; });
    expect(meshCount).toBeGreaterThan(0);

    // terrain sampler returns finite heights at several probes
    for (const [x, z] of [[0, 0], [100, 100], [-200, 50], [300, -300]]) {
      const y = world.terrainSampler(x, z);
      expect(Number.isFinite(y)).toBe(true);
    }

    // obstacle sampler returns either null or a finite top
    const o = world.obstacleSampler(0, 0);
    expect(o === null || Number.isFinite(o)).toBe(true);

    // the player spawn (origin) should be clear of solid obstacles
    expect(world.obstacleSampler(0, 0)).toBeNull();

    // update is a safe no-throw frame tick
    expect(() => world.update(0.016, 0.016)).not.toThrow();
  });

  it('terrainSampler is deterministic for a given seed', () => {
    const a = create(new THREE.Scene(), { worldHalfSize: 480, seed }).terrainSampler(42, -42);
    const b = create(new THREE.Scene(), { worldHalfSize: 480, seed }).terrainSampler(42, -42);
    expect(a).toBeCloseTo(b, 6);
  });
});

describe('battlefield extras', () => {
  it('exposes sun + sky (lighting for the renderer IBL)', () => {
    const scene = new THREE.Scene();
    const world = createBattlefield(scene, { worldHalfSize: 480, seed: 1 });
    // sun is a directional/keylight; sky is present for IBL
    expect(world.sun || world.sky).toBeTruthy();
  });

  it('runs across all quality tiers without throwing', () => {
    for (const tier of ['low', 'medium', 'high', 'ultra']) {
      qualityManager.setTier(tier, { silent: true });
      const scene = new THREE.Scene();
      expect(() => createBattlefield(scene, { worldHalfSize: 480, seed: 2 })).not.toThrow();
    }
  });
});
