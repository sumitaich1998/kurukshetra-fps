/**
 * entities/index.js — enemy roster manager for VR.
 *
 * Composes the four ported factions (dinosaurs / aliens / robots + ambient
 * warriors), wires them to the 3D EffectsManager, and exposes ONE combat contract
 * to the weapon + abilities:
 *   getTargets() -> [{ position, radius, alive, onHit(dmg, hitPoint), isBoss... }]
 * plus update(dt, playerPos, onPlayerDamage), kill counts, and a simple internal
 * wave refill (until the dedicated wave/difficulty director — owned by another
 * worker in src/systems/* — is merged).
 *
 * Bosses + mini-bosses are PROCEDURAL in VR (the flat game's rigged glTF assets
 * aren't shipped; each faction's _loadBossModel is short-circuited to the
 * procedural fallback — see the entity files). Populations are cut for the 72 Hz
 * stereo budget; the entities' own tier/LOD knobs (quality.js) do the rest.
 */

import { DinosaurHorde } from './dinosaurs.js';
import { AlienInvasion } from './aliens.js';
import { RobotLegion } from './robots.js';
import { AmbientWarriors } from './warriors.js';

export function createEnemies(scene, opts = {}) {
  const terrainSampler = opts.terrainSampler;
  const obstacleSampler = opts.obstacleSampler;
  const worldHalfSize = opts.worldHalfSize ?? 470;
  const qualityManager = opts.qualityManager;
  const seed = opts.seed ?? 1337;

  // MIXED REALITY hooks (all optional; VR passes none → identical behavior):
  //   spawnSpace  — when present, factions place spawns via spawnSpace.point(rng)
  //                 (a ring around the live player in the real room) instead of the
  //                 big-world perimeter/random placement. See engine/mrSpace.js.
  //   populations — per-faction counts so a room gets a sane enemy density.
  //   ambient     — set false to drop the decorative AmbientWarriors crowd (MR).
  const spawnSpace = opts.spawnSpace || null;
  const pop = opts.populations || null;
  const withAmbient = opts.ambient !== false;

  // VR-trimmed populations (≈2× below the flat game's already-reduced counts).
  const horde = new DinosaurHorde(scene, {
    terrainSampler, obstacleSampler, worldHalfSize: worldHalfSize - 10,
    count: pop ? pop.dino : 4, seed: seed + 4242, spawnSpace,
  });
  const aliens = new AlienInvasion(scene, {
    terrainSampler, obstacleSampler, worldHalfSize: worldHalfSize - 10,
    gruntCount: pop ? pop.alienGrunt : 22, shipCount: pop ? pop.alienShip : 2, seed: seed + 9999, spawnSpace,
  });
  const robots = new RobotLegion(scene, {
    terrainSampler, obstacleSampler, worldHalfSize: worldHalfSize - 10,
    count: pop ? pop.robot : 26, seed: seed + 7777, spawnSpace,
  });
  const warriors = withAmbient ? new AmbientWarriors(scene, {
    terrainSampler, worldHalfSize, qualityManager, seed: seed + 31415,
  }) : null;

  const combat = [horde, aliens, robots];

  function setEffects(fx) {
    for (const f of combat) if (typeof f.setEffects === 'function') f.setEffects(fx);
    if (warriors && typeof warriors.setEffects === 'function') warriors.setEffects(fx);
  }

  let _targets = [];
  function rebuildTargets() {
    _targets = horde.getTargets().concat(aliens.getTargets(), robots.getTargets());
  }
  function getTargets() { return _targets; }

  function totalKills() {
    let k = 0; for (const f of combat) k += (f.killedCount || 0); return k;
  }
  function killTotals() {
    let total = 0; let boss = 0; let elite = 0;
    for (const f of combat) { total += (f.killedCount || 0); boss += (f.bossKilledCount || 0); elite += (f.eliteKilledCount || 0); }
    return { total, boss, elite };
  }
  function aliveCount() {
    let n = 0; for (const f of combat) n += (f.aliveCount || 0); return n;
  }

  function update(dt, playerPos, onPlayerDamage) {
    horde.update(dt, playerPos, onPlayerDamage);
    aliens.update(dt, playerPos, onPlayerDamage);
    robots.update(dt, playerPos, onPlayerDamage);
    if (warriors) warriors.update(dt, playerPos);
    rebuildTargets();
  }

  // Driven by the wave director (systems/waves via main.js onRequestSpawn).
  function spawnWave(p = {}) {
    if (horde.spawnWave) horde.spawnWave(p.dino ?? 0);
    if (aliens.spawnWave) aliens.spawnWave(p.alienGrunt ?? 0, p.alienShip ?? 0);
    if (robots.spawnWave) robots.spawnWave(p.robot ?? 0);
    rebuildTargets();
  }

  rebuildTargets();

  return { setEffects, getTargets, update, spawnWave, totalKills, killTotals, aliveCount };
}

export default createEnemies;
