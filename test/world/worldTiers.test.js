import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { createMumbai } from '../../src/world/mumbai/index.js';
import { createSVNIT } from '../../src/world/svnit/index.js';
import { createMumbai as createMumbaiXR } from '../../src/profile-xr/world/mumbai.js';
import { createSVNIT as createSVNITXR } from '../../src/profile-xr/world/svnit.js';
import { createBattlefield as createBattlefieldXR } from '../../src/profile-xr/world/battlefield.js';
import { qualityManager as flatQM } from '../../src/engine/quality.js';
import { qualityManager as vrQM } from '../../src/profile-xr/engine/quality.js';

// Mumbai + SVNIT are only smoke-built at MEDIUM elsewhere; building them across
// the tiers exercises the tier-gated detail/density/material branches in their
// (large) builder files (terrain, city/academic, skyLife, textures, landmarks).
function buildAtTiers(label, create, qm, tiers, seed) {
  describe(`${label} across tiers`, () => {
    it.each(tiers)('builds + samples at tier %s', (tier) => {
      qm.setTier(tier, { silent: true });
      const scene = new THREE.Scene();
      const world = create(scene, { worldHalfSize: 360, seed });
      expect(typeof world.terrainSampler).toBe('function');
      let meshes = 0; scene.traverse((o) => { if (o.isMesh || o.isInstancedMesh) meshes++; });
      expect(meshes).toBeGreaterThan(0);
      for (const [x, z] of [[0, 0], [120, -120], [-200, 80]]) {
        expect(Number.isFinite(world.terrainSampler(x, z))).toBe(true);
      }
      expect(() => world.update(0.05, 0.05)).not.toThrow();
    });
  });
}

buildAtTiers('Mumbai (flat)', createMumbai, flatQM, ['low', 'high', 'ultra'], 7777);
buildAtTiers('SVNIT (flat)', createSVNIT, flatQM, ['low', 'high', 'ultra'], 1961);
buildAtTiers('Mumbai (xr)', createMumbaiXR, vrQM, ['low', 'ultra'], 7777);
buildAtTiers('SVNIT (xr)', createSVNITXR, vrQM, ['low', 'ultra'], 1961);
buildAtTiers('Battlefield (xr)', createBattlefieldXR, vrQM, ['low', 'high', 'ultra'], 7);
