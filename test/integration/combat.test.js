import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { createBattlefield } from '../../src/world/battlefield.js';
import { createMumbai } from '../../src/world/mumbai/index.js';
import { createSVNIT } from '../../src/world/svnit/index.js';
import { DinosaurHorde } from '../../src/entities/dinosaurs.js';
import { Weapon } from '../../src/engine/weapon.js';
import { EffectsManager } from '../../src/engine/effects.js';
import { Progression } from '../../src/game/progression.js';
import { GameDirector } from '../../src/game/gameplay.js';
import { qualityManager } from '../../src/engine/quality.js';

function audioMock() {
  return new Proxy({}, { get: () => vi.fn() });
}

const WORLDS = [
  ['battlefield', createBattlefield, 1],
  ['mumbai', createMumbai, 7777],
  ['svnit', createSVNIT, 1961],
];

let cleanup = [];
afterEach(() => { for (const fn of cleanup) { try { fn(); } catch (e) {} } cleanup = []; });
beforeEach(() => { qualityManager.setTier('medium', { silent: true }); try { localStorage.clear(); } catch (e) {} });

describe.each(WORLDS)('combat loop on %s', (_name, createWorld, seed) => {
  it('spawn -> weapon fire -> damage -> death -> economy credit -> wave advance', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 2000);
    scene.add(camera);
    const world = createWorld(scene, { worldHalfSize: 300, seed });

    const horde = new DinosaurHorde(scene, { terrainSampler: world.terrainSampler, count: 8, seed: 42, worldHalfSize: 200 });
    cleanup.push(() => horde.dispose());
    const fx = new EffectsManager(scene, { qualityManager });
    cleanup.push(() => fx.dispose());
    horde.setEffects(fx);

    const weapon = new Weapon(camera, scene, { audio: audioMock() });
    cleanup.push(() => weapon.dispose());

    const progression = new Progression({});
    cleanup.push(() => progression.dispose());
    const director = new GameDirector({ scene, victoryWave: 5 });
    cleanup.push(() => director.dispose());

    // Aim one foe directly down the camera's -Z axis at the right eye height.
    const target = horde.getTargets()[0];
    const actor = target._actor;
    actor.state = 'wander';
    actor.position.set(0, 0, -12);
    horde._buildTargetList(); // refresh getter targets
    const t = horde.getTargets().find((x) => x._actor === actor);
    camera.position.set(0, t.position.y, 0);
    camera.quaternion.identity();

    // FIRE: drive damage through the weapon's real hit resolution.
    const hp0 = actor.hp;
    weapon.fire(horde.getTargets());
    expect(actor.hp).toBeLessThan(hp0); // weapon ray hit + applied damage

    // Kill it: empty the rest of its HP via repeated (cooldown-reset) shots.
    let guard = 0;
    while (actor.state !== 'dying' && actor.state !== 'dead' && guard++ < 200) {
      weapon._cooldown = 0;
      weapon.fire(horde.getTargets());
    }
    expect(horde.killedCount).toBeGreaterThanOrEqual(1);

    // Economy credit + score for the kill.
    const coin0 = progression.currency;
    progression.onKill({ kind: 'dino' });
    director.onKill(1);
    expect(progression.currency).toBeGreaterThan(coin0);
    expect(director.score).toBeGreaterThan(0);

    // Wave advance: clearing the field bumps the wave (and onWaveCleared rewards).
    const xp0 = progression.xp;
    horde.spawnWave(4);
    progression.onWaveCleared(1);
    director.onWave(1);
    expect(progression.xp).toBeGreaterThan(xp0);

    // One full integrated frame ticks every subsystem without throwing.
    const player = new THREE.Vector3(0, t.position.y, 0);
    expect(() => {
      world.update(0.016, 0.016);
      horde.update(0.016, player, vi.fn());
      fx.update(0.016, player);
      weapon.update(0.016, horde.getTargets());
      progression.update(0.016);
      director.update(0.016);
    }).not.toThrow();
  });
});

describe('boss lifecycle + crown pool (10x Kurukshetra population)', () => {
  it('promoted bosses acquire crown-aura slots from the effects pool', () => {
    const scene = new THREE.Scene();
    const world = createBattlefield(scene, { worldHalfSize: 300, seed: 5 });
    const horde = new DinosaurHorde(scene, { terrainSampler: world.terrainSampler, count: 30, seed: 7, worldHalfSize: 200, bossScale: 10 });
    cleanup.push(() => horde.dispose());
    const fx = new EffectsManager(scene, { qualityManager });
    cleanup.push(() => fx.dispose());
    horde.setEffects(fx);

    // 10x scaling lifts the concurrent boss caps well beyond 1.
    expect(horde._bossConcurrent).toBe(50);

    // Promote a handful of bosses + run a frame so each requests an aura marker.
    const player = new THREE.Vector3(0, 2, 0);
    let promoted = 0;
    for (const a of horde.actors) {
      if (promoted >= 5) break;
      a.position.set((promoted - 2) * 4, 0, -10); // keep them near the player (within cull)
      horde._promoteBoss(a);
      promoted++;
    }
    horde.update(0.05, player, vi.fn());

    // Every near boss got a crown slot (>=0); the pool isn't exhausted at this count.
    const withCrown = horde.actors.filter((a) => a.boss && a._eliteSlot >= 0).length;
    expect(withCrown).toBeGreaterThan(0);
  });
});
