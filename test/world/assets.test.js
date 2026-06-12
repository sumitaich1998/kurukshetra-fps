import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createSignRegistry } from '../../src/world/svnit/signs.js';
import { createSignRegistry as createSignRegistryXR } from '../../src/profile-xr/world/svnit/signs.js';
import {
  SvnitProcedural, setWorldTiling, estimateProceduralTextureMB,
} from '../../src/world/svnit/textures.js';
import {
  MumbaiPBR, getDetailNormal, makeDecalAtlas, getTextureBudgetMB, getTextureInfo,
  refreshAnisotropy, installPbrUpgrades,
} from '../../src/world/mumbai/textures.js';

describe.each([['src', createSignRegistry], ['profile-xr', createSignRegistryXR]])('SVNIT sign registry (%s)', (_l, factory) => {
  it('add + commit bakes an atlas mesh into the group (text wraps + shrinks to fit)', () => {
    const reg = factory();
    expect(reg.count).toBe(0);
    reg.add(null);                 // ignored
    reg.add({ text: '' });          // ignored (no text)
    reg.add({ text: 'CSE', x: 10, z: 10, nz: 1 });
    reg.add({ text: 'Sardar Vallabhbhai National Institute of Technology Central Library', x: 0, z: 30, yaw: 0.5, width: 8, height: 1.4 });
    reg.add({ text: 'CSE', x: -10, z: 10, nx: 1, nz: 0 }); // dup name -> reuses cell
    expect(reg.count).toBe(3);
    const group = new THREE.Group();
    const stats = reg.commit(group, { anisotropy: 8 });
    expect(stats).toBeTruthy();
    let meshes = 0; group.traverse((o) => { if (o.isMesh) meshes++; });
    expect(meshes).toBeGreaterThan(0);
  });
  it('commit with no requests returns null', () => {
    expect(factory().commit(new THREE.Group(), {})).toBeNull();
  });
});

describe('SVNIT procedural textures', () => {
  it('every procedural material factory builds a usable PBR material', () => {
    for (const k of Object.keys(SvnitProcedural)) {
      const mat = SvnitProcedural[k]();
      expect(mat).toBeTruthy();
      expect(mat.isMaterial).toBe(true);
    }
  });
  it('setWorldTiling tiles a material map; estimateProceduralTextureMB returns a number', () => {
    const mat = SvnitProcedural.paving();
    expect(() => setWorldTiling(mat, 4)).not.toThrow();
    expect(typeof estimateProceduralTextureMB()).toBe('number');
  });
});

describe('Mumbai PBR textures', () => {
  it('every MumbaiPBR archetype builds a material', () => {
    for (const k of Object.keys(MumbaiPBR)) {
      const mat = MumbaiPBR[k]();
      expect(mat).toBeTruthy();
      expect(mat.isMaterial).toBe(true);
    }
  });
  it('shared helpers: detail normal, decal atlas, budget, info, anisotropy, pbr upgrade', () => {
    expect(getDetailNormal()).toBeTruthy();
    expect(makeDecalAtlas()).toBeTruthy();
    expect(typeof getTextureBudgetMB()).toBe('number');
    const info = getTextureInfo();
    expect(info).toBeTruthy();
    expect(() => refreshAnisotropy()).not.toThrow();
    const m = new THREE.MeshStandardMaterial();
    expect(() => installPbrUpgrades(m, { normalStrength: 1.5 })).not.toThrow();
  });
});
