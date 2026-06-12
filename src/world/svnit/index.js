/**
 * index.js — SVNIT campus map composition. Returns the standard world object
 * { terrainSampler, obstacleSampler, sun, ambient, sky, decorations, update }
 * so main.js / entities / the render pipeline use it unchanged.
 */
import * as THREE from 'three';
import { qualityManager } from '../../engine/quality.js';
import * as layout from './layout.js';
import { buildTerrainGreen } from './terrainGreen.js';
import { buildAcademic } from './academic.js';
import { buildHostelsSports } from './hostelsSports.js';
import { buildCampusLandmarks } from './campusLandmarks.js';
import { buildCampusCommons } from './campusCommons.js';
import { buildCampusIdentity } from './campusIdentity.js';
import { buildSkyAndLife } from './skyLife.js';
import { createSignRegistry } from './signs.js';

export function createSVNIT(scene, opts = {}) {
  const worldHalfSize = opts.worldHalfSize ?? layout.SVNIT.worldHalfSize;
  const seed = opts.seed ?? 1961;
  const rng = layout.mulberry32(seed);

  const obstacles = [];
  const updaters = [];
  const decorations = new THREE.Group();
  decorations.name = 'svnit';
  scene.add(decorations);

  const terrainSampler = (x, z) => layout.groundY(x, z);

  // Shared building name-sign registry: builders register entrance signs, then we
  // commit them to ONE baked atlas + ONE merged mesh after all builders run.
  const signs = createSignRegistry();

  const ctx = {
    layout,
    rng,
    qualityManager,
    worldHalfSize,
    group: decorations,
    terrainSampler,
    signs,
    registerObstacle: (o) => { if (o) obstacles.push(o); },
    addUpdater: (fn) => { if (typeof fn === 'function') updaters.push(fn); },
  };

  try { buildTerrainGreen(scene, ctx); } catch (e) { console.error('[svnit] terrainGreen failed', e); }
  try { buildAcademic(scene, ctx); } catch (e) { console.error('[svnit] academic failed', e); }
  try { buildHostelsSports(scene, ctx); } catch (e) { console.error('[svnit] hostelsSports failed', e); }
  try { buildCampusLandmarks(scene, ctx); } catch (e) { console.error('[svnit] campusLandmarks failed', e); }
  try { buildCampusCommons(scene, ctx); } catch (e) { console.error('[svnit] campusCommons failed', e); }
  try { buildCampusIdentity(scene, ctx); } catch (e) { console.error('[svnit] campusIdentity failed', e); }
  let skyRes = {};
  try { skyRes = buildSkyAndLife(scene, ctx) || {}; } catch (e) { console.error('[svnit] skyLife failed', e); }

  // Commit all registered building name signs into one baked atlas + merged mesh
  // (one draw call, one texture) — done after every builder has registered.
  try {
    const aniso = qualityManager?.params?.anisotropy || 4;
    const signStats = signs.commit(decorations, { anisotropy: aniso });
    if (signStats) console.log('[svnit] building signs', signStats);
  } catch (e) { console.error('[svnit] signs failed', e); }

  const obstacleSampler = (x, z) => {
    for (let i = 0; i < obstacles.length; i++) {
      const o = obstacles[i];
      if (o.type === 'cyl') {
        const dx = x - o.x, dz = z - o.z;
        if (dx * dx + dz * dz < o.r * o.r) return o.top;
      } else if (o.type === 'aabb') {
        if (x > o.x0 && x < o.x1 && z > o.z0 && z < o.z1) return o.top;
      }
    }
    return null;
  };

  function update(dt, elapsed) {
    for (let i = 0; i < updaters.length; i++) {
      try { updaters[i](dt, elapsed); } catch (e) { /* keep others alive */ }
    }
  }

  console.log('[svnit] ready', { obstacles: obstacles.length, updaters: updaters.length });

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

export default createSVNIT;
