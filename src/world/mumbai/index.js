/**
 * index.js — Mumbai map composition.
 *
 * Assembles the four builder modules into the SAME world contract that
 * createBattlefield returns, so main.js / entities / the render pipeline use it
 * unchanged: { terrainSampler, obstacleSampler, sun, ambient, sky, decorations, update }.
 */
import * as THREE from 'three';
import { qualityManager } from '../../engine/quality.js';
import * as layout from './layout.js';
import { buildTerrainAndSea } from './terrainSea.js';
import { buildLandmarks } from './landmarks.js';
import { buildCity } from './city.js';
import { buildSkyAndLife } from './skyLife.js';

export function createMumbai(scene, opts = {}) {
  const worldHalfSize = opts.worldHalfSize ?? layout.MUMBAI.worldHalfSize;
  const seed = opts.seed ?? 7777;
  const rng = layout.mulberry32(seed);

  const obstacles = [];
  const updaters = [];
  const decorations = new THREE.Group();
  decorations.name = 'mumbai';
  scene.add(decorations);

  // Authoritative ground height (shared by every builder + entities).
  const terrainSampler = (x, z) => layout.groundY(x, z);

  const ctx = {
    layout,
    rng,
    qualityManager,
    worldHalfSize,
    group: decorations,
    terrainSampler,
    registerObstacle: (o) => { if (o) obstacles.push(o); },
    addUpdater: (fn) => { if (typeof fn === 'function') updaters.push(fn); },
  };

  // Build order: ground/sea first (others may sample it), then structures, then sky/life.
  try { buildTerrainAndSea(scene, ctx); } catch (e) { console.error('[mumbai] terrainSea failed', e); }
  try { buildLandmarks(scene, ctx); } catch (e) { console.error('[mumbai] landmarks failed', e); }
  try { buildCity(scene, ctx); } catch (e) { console.error('[mumbai] city failed', e); }
  let skyRes = {};
  try { skyRes = buildSkyAndLife(scene, ctx) || {}; } catch (e) { console.error('[mumbai] skyLife failed', e); }

  const obstacleSampler = (x, z) => {
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      if (o.type === 'cyl') {
        const dx = x - o.x;
        const dz = z - o.z;
        if (dx * dx + dz * dz < o.r * o.r) return o.top;
      } else if (o.type === 'aabb') {
        if (x > o.x0 && x < o.x1 && z > o.z0 && z < o.z1) return o.top;
      }
    }
    return null;
  };

  function update(dt, elapsed) {
    for (let i = 0; i < updaters.length; i++) {
      try { updaters[i](dt, elapsed); } catch (e) { /* keep other updaters alive */ }
    }
  }

  console.log('[mumbai] ready', { obstacles: obstacles.length, updaters: updaters.length });

  return {
    terrainSampler,
    obstacleSampler,
    sun: skyRes.sun || null,
    ambient: skyRes.ambient || null,
    sky: skyRes.sky || null,
    decorations,
    update,
  };
}

export default createMumbai;
