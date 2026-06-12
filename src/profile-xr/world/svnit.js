/**
 * svnit.js — SVNIT (Sardar Vallabhbhai NIT, Surat) campus map for Kurukshetra VR.
 *
 * A WebXR (Meta Quest 3) port of the flat game's SVNIT campus, adapted to the VR
 * pipeline EXACTLY like the Kurukshetra world (src/world/battlefield.js):
 *   - VR DIRECT-RENDER: NO EffectComposer / post stack. Sky, fog, sun-glow and
 *     all "effects" live in-material (vertex-coloured sky dome, FogExp2, emissive,
 *     in-shader wind/limb/wheel/wave animation). MSAA + foveation + framebuffer
 *     scale (engine/renderer.js + engine/quality.js) carry image quality.
 *   - HARD TRUE-3D rule (engine/guard3d.js): NO THREE.Sprite, NO THREE.Points.
 *     Every blade of grass, tree, person, cyclist, bird, flag and bicycle is real
 *     3D geometry drawn through InstancedMesh. (This map never used Sprite/Points,
 *     so nothing needed converting.)
 *   - FULLY PROCEDURAL: the flat game loaded CC0 jpg/png sets from public/textures.
 *     The VR build ships without those folders, so world/svnit/textures.js now
 *     generates every PBR material (albedo/normal/rough + optional AO/detail) into
 *     DataTextures at load — zero asset dependency, same as battlefield.js.
 *   - 72 Hz STEREO budget: instancing everywhere, tier-gated population caps + LOD
 *     read (read-only) from engine/quality.js (groundCover, entity LOD, anisotropy,
 *     shadows, fogDensityMul, drawDistance, …).
 *
 * MODULE INTERFACE — identical to createBattlefield() so a uniform map-switcher
 * can consume it without changes:
 *
 *   import { createSVNIT } from './world/svnit.js';
 *   const world = createSVNIT(scene, { worldHalfSize: 480, seed: 1961 });
 *   // world = { terrainSampler, obstacleSampler, sun, ambient, sky, decorations, update }
 *
 *   world.terrainSampler(x, z)   -> ground height (metres); feed vrInput grounding.
 *   world.obstacleSampler(x, z)  -> blocking height | null (vrInput blocks when
 *                                   the return is !== null). Buildings/towers/walls
 *                                   are registered as typed { type:'cyl'|'aabb' }.
 *   world.sun                    -> DirectionalLight (pass to renderer.setSun()).
 *   world.ambient                -> AmbientLight handle.
 *   world.sky                    -> sky-dome Mesh (named 'sky').
 *   world.decorations            -> THREE.Group holding all world meshes.
 *   world.update(dt, elapsed)    -> per-frame tick (campus life + sky time).
 *   The world sets scene.fog itself (daytime FogExp2). It does NOT set
 *   scene.background — match it to the fog colour like main.js already does.
 *
 * ============================================================================
 * INTEGRATION (do this in main.js — NOT done here, to keep this a clean module):
 * ----------------------------------------------------------------------------
 * Option A — straight swap (quickest A/B against Kurukshetra):
 *   1. import { createSVNIT } from './world/svnit.js';
 *   2. Replace:  const world = createBattlefield(scene, { worldHalfSize: WORLD_HALF, seed: 1337 });
 *      with:     const world = createSVNIT(scene, { worldHalfSize: WORLD_HALF, seed: 1961 });
 *      (WORLD_HALF = 480 already matches; SVNIT spawn is the clear central plaza.)
 *   3. Everything downstream is unchanged: setSun(world.sun); the
 *      `scene.background = scene.fog.color.clone()` line; the
 *      stripNonStereo(scene) call (a no-op here — SVNIT has no Sprite/Points);
 *      targets via world.terrainSampler; vrInput's terrainSampler/obstacleSampler/
 *      worldHalfSize; and the sessionstart spawn
 *      `player.position.set(0, world.terrainSampler(0, 14), 14)`.
 *   4. (cosmetic) audit3D label 'kurukshetra-vr' -> 'svnit-vr'.
 *
 * Option B — uniform map switcher (recommended for multiple maps):
 *   const MAPS = {
 *     kurukshetra: (scene, o) => createBattlefield(scene, { worldHalfSize: 480, seed: 1337, ...o }),
 *     svnit:       (scene, o) => createSVNIT(scene,      { worldHalfSize: 480, seed: 1961, ...o }),
 *   };
 *   const world = MAPS[mapId](scene);   // returns the identical world object shape
 *   // then the existing setSun / fog / stripNonStereo / vrInput wiring is shared.
 *
 * No new npm dependencies. Uses only `three` + `three/addons/utils/
 * BufferGeometryUtils.js` (already used by main.js / battlefield.js).
 * ============================================================================
 */

import * as THREE from 'three';
import { qualityManager } from '../engine/quality.js';
import * as layout from './svnit/layout.js';
import { buildTerrainGreen } from './svnit/terrainGreen.js';
import { buildAcademic } from './svnit/academic.js';
import { buildHostelsSports } from './svnit/hostelsSports.js';
import { buildCampusLandmarks } from './svnit/campusLandmarks.js';
import { buildCampusCommons } from './svnit/campusCommons.js';
import { buildCampusIdentity } from './svnit/campusIdentity.js';
import { buildSkyAndLife } from './svnit/skyLife.js';
import { createSignRegistry } from './svnit/signs.js';

/** Default world extent for SVNIT (matches battlefield.js WORLD_HALF). */
export const SVNIT_WORLD_HALF = layout.SVNIT.worldHalfSize; // 480

/**
 * Build the SVNIT campus into `scene` and return the standard VR world object.
 * @param {THREE.Scene} scene
 * @param {{ worldHalfSize?: number, seed?: number }} [opts]
 */
export function createSVNIT(scene, opts = {}) {
  const worldHalfSize = opts.worldHalfSize ?? layout.SVNIT.worldHalfSize;
  const seed = opts.seed ?? 1961;
  const rng = layout.mulberry32(seed);

  const obstacles = [];
  const updaters = [];
  const decorations = new THREE.Group();
  decorations.name = 'svnit';
  scene.add(decorations);

  // Authoritative ground height (flat campus ~+0.5, lake dips). Builders must
  // match this; locomotion grounds on it.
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

  // Each builder is isolated so one failure can't blank the whole campus.
  try { buildTerrainGreen(scene, ctx); } catch (e) { console.error('[svnit] terrainGreen failed', e); }
  try { buildAcademic(scene, ctx); } catch (e) { console.error('[svnit] academic failed', e); }
  try { buildHostelsSports(scene, ctx); } catch (e) { console.error('[svnit] hostelsSports failed', e); }
  try { buildCampusLandmarks(scene, ctx); } catch (e) { console.error('[svnit] campusLandmarks failed', e); }
  try { buildCampusCommons(scene, ctx); } catch (e) { console.error('[svnit] campusCommons failed', e); }
  try { buildCampusIdentity(scene, ctx); } catch (e) { console.error('[svnit] campusIdentity failed', e); }
  let skyRes = {};
  try { skyRes = buildSkyAndLife(scene, ctx) || {}; } catch (e) { console.error('[svnit] skyLife failed', e); }

  // Commit all registered building name signs into one baked atlas + merged mesh
  // (one draw call, one texture) — after every builder has registered.
  try {
    const aniso = qualityManager?.params?.anisotropy || 4;
    const signStats = signs.commit(decorations, { anisotropy: aniso });
    if (signStats) console.log('[svnit] building signs', signStats);
  } catch (e) { console.error('[svnit] signs failed', e); }

  // Collision: typed cylinders + AABBs. Returns the blocking top height (truthy,
  // non-null) inside any solid prop, else null — vrInput blocks on `!== null`.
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
