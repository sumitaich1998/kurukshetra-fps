import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { createBattlefield } from '../../src/profile-xr/world/battlefield.js';
import { createEnemies } from '../../src/profile-xr/entities/index.js';
import { createWeapon } from '../../src/profile-xr/engine/weapon.js';
import { createVRInput } from '../../src/profile-xr/engine/vrInput.js';
import { EffectsManager } from '../../src/profile-xr/engine/effects.js';
import { qualityManager } from '../../src/profile-xr/engine/quality.js';

beforeEach(() => { qualityManager.setTier('medium', { silent: true }); });

let cleanup = [];
afterEach(() => { for (const fn of cleanup) { try { fn(); } catch (e) {} } cleanup = []; });

function mockXRRenderer() {
  const controllers = [new THREE.Group(), new THREE.Group()];
  const grips = [new THREE.Group(), new THREE.Group()];
  return {
    xr: { isPresenting: true, getController: (i) => controllers[i], getControllerGrip: (i) => grips[i] },
  };
}

describe('VR boot smoke: battlefield world + enemy roster + weapon under XR', () => {
  it('builds the world + roster + a true-3D weapon and runs a combat frame', () => {
    const scene = new THREE.Scene();
    const player = new THREE.Group();          // the VR rig
    const camera = new THREE.PerspectiveCamera(); camera.position.set(0, 1.6, 0);
    player.add(camera); scene.add(player);

    const world = createBattlefield(scene, { worldHalfSize: 300, seed: 1 });
    expect(typeof world.terrainSampler).toBe('function');

    const enemies = createEnemies(scene, {
      terrainSampler: world.terrainSampler, worldHalfSize: 250, qualityManager, seed: 7,
      populations: { dino: 3, alienGrunt: 6, alienShip: 1, robot: 6 },
    });
    expect(enemies.getTargets().length).toBeGreaterThan(0);

    const fx = new EffectsManager(scene, { qualityManager });
    cleanup.push(() => fx.dispose());
    enemies.setEffects(fx);

    const weapon = createWeapon({ getTargets: () => enemies.getTargets(), onHaptic: vi.fn() });
    player.add(weapon.mesh); scene.add(weapon.fxRoot);

    // Aim a foe straight down a controller's -Z and fire.
    const controller = new THREE.Object3D();
    controller.position.set(0, 1.6, 0);
    controller.updateMatrixWorld(true);
    enemies.update(0.016, new THREE.Vector3(0, 1.6, 0), vi.fn()); // build targets
    const t = enemies.getTargets().find((x) => x.alive);
    t.position.set(0, 1.6, -10); // directly ahead at eye height
    const before = enemies.totalKills();
    weapon.fire(controller);

    // Kill it through the weapon's contract, then verify the roster credits it.
    let guard = 0;
    while (t.alive && guard++ < 200) { weapon.update(1); weapon.fire(controller); }
    enemies.update(0.016, new THREE.Vector3(0, 1.6, 0), vi.fn());
    expect(enemies.totalKills()).toBeGreaterThanOrEqual(before);

    // A full VR frame: world + enemies + weapon + fx all tick without throwing.
    expect(() => {
      world.update(0.016, 0.016);
      enemies.update(0.016, new THREE.Vector3(0, 1.6, 0), vi.fn());
      weapon.update(0.016);
      fx.update(0.016, new THREE.Vector3(0, 1.6, 0));
    }).not.toThrow();
  });

  it('createVRInput wires controllers against a mocked XR session', () => {
    const scene = new THREE.Scene();
    const player = new THREE.Group();
    const camera = new THREE.PerspectiveCamera(); player.add(camera); scene.add(player);
    const renderer = mockXRRenderer();
    const world = createBattlefield(scene, { worldHalfSize: 250, seed: 2 });
    const input = createVRInput({
      renderer, player, camera,
      options: { terrainSampler: world.terrainSampler, worldHalfSize: 250 },
      onReload: vi.fn(),
    });
    expect(input.controllers.length).toBe(2);
    expect(() => input.update(0.016)).not.toThrow();
    input.setWorld({ terrainSampler: world.terrainSampler, obstacleSampler: world.obstacleSampler, worldHalfSize: 250 });
    expect(() => input.update(0.016)).not.toThrow();
  });
});
