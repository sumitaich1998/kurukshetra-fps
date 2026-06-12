/**
 * sceneOwnership.js — EXPLICIT per-build ownership tagging for the live map-swap
 * pipeline (main.js) and the MR field rebuild (mr.js).
 *
 * ───────────────────────────────────────────────────────────────────────────
 * WHY (the bug this replaces)
 * ───────────────────────────────────────────────────────────────────────────
 * Worlds + the enemy roster add their objects straight to the scene. The previous
 * tracker diffed `scene.children` BEFORE and AFTER an `await`, calling everything
 * new "this build's objects". With the ASYNC Custom map (OSM/DEM/weather fetch) two
 * builds can interleave at await points, so a slow build's diff captured a
 * CONCURRENT build's objects — and superseded-cleanup `disposeAdded()` then disposed
 * the *active* world+enemies, leaving a blank/broken scene.
 *
 * FIX: a persistent `scene.add` hook tags every top-level object a build adds with
 * that build's UNIQUE id, and pushes it onto THAT build's `added` list. Each object
 * lands in EXACTLY ONE build's list, so `disposeAdded(build.added)` disposes strictly
 * that build's own objects — never a concurrent or active build's. (Objects added by
 * an already-superseded build's late `await` continuation are attributed to the most
 * recently started build, so the live/active build's own objects are always tagged
 * with the active id and are never in a superseded build's list.)
 *
 * ───────────────────────────────────────────────────────────────────────────
 * Leak-safe disposal
 * ───────────────────────────────────────────────────────────────────────────
 * `disposeDeep` frees geometries, materials, the textures in each material's slots
 * (map/normalMap/roughnessMap/emissiveMap/envMap/…) and a light's `shadow.map`
 * render target — EXCEPT resources flagged `userData.__vrxKeep` via `markShared()`.
 * Those are the module-scope-cached textures/materials created ONCE and reused
 * across every (re)build (svnit's procedural material/canvas caches, the custom
 * map's surface caches). They do not leak (the cache reuses them) and MUST survive
 * a swap so a later swap back to that map still renders. Shader-uniform textures
 * (custom onBeforeCompile, e.g. the entity surface textures) are not in standard
 * material slots, so shared ones bound that way are never touched either.
 *
 * Dependency-free + duck-typed (no `three` import) → unit-testable headlessly; see
 * tools/swap_dispose_harness.mjs.
 */

export const KEEP_FLAG = '__vrxKeep';
const OWNER_FLAG = '__vrxBuild';

/** Mark a texture/material/render-target as shared across builds → never disposed. */
export function markShared(resource) {
  if (resource && resource.userData) resource.userData[KEEP_FLAG] = true;
  return resource;
}

/** True if a resource is flagged shared (do-not-dispose). */
export function isShared(resource) {
  return !!(resource && resource.userData && resource.userData[KEEP_FLAG]);
}

/**
 * Install ownership tracking on a scene and return the build/dispose helpers.
 * @param {{ add:Function, remove:Function, children:Array }} scene
 */
export function createSceneOwnership(scene) {
  if (!scene || typeof scene.add !== 'function') throw new Error('createSceneOwnership: a scene with add() is required');

  let _idCounter = 0;
  const _active = new Map();             // buildId -> Array(owned top-level objects)
  const _realAdd = scene.add.bind(scene);

  // Persistent scene.add hook: attribute each newly-added top-level object to the
  // most-recently-started active build (the one whose objects should be "live").
  // No-op passthrough when no build is active (normal scene.add calls).
  scene.add = function patchedAdd(...objs) {
    const ret = _realAdd(...objs);
    if (_active.size) {
      let maxId = -1;
      for (const id of _active.keys()) if (id > maxId) maxId = id;
      const arr = _active.get(maxId);
      if (arr) {
        for (let i = 0; i < objs.length; i++) {
          const o = objs[i];
          if (o && o.isObject3D && o.userData && o.userData[OWNER_FLAG] == null) {
            o.userData[OWNER_FLAG] = maxId;     // first owner wins (sticky)
            arr.push(o);
          }
        }
      }
    }
    return ret;
  };

  function _begin() { const id = ++_idCounter; const added = []; _active.set(id, added); return { id, added }; }
  function _end(id) { _active.delete(id); }

  /** Run an ASYNC build, returning only the objects IT added. */
  async function buildTracked(fn) {
    const { id, added } = _begin();
    let result;
    try { result = await fn(); } finally { _end(id); }
    return { result, added, buildId: id };
  }

  /** Run a SYNCHRONOUS build (MR field rebuild), returning only its own objects. */
  function buildTrackedSync(fn) {
    const { id, added } = _begin();
    let result;
    try { result = fn(); } finally { _end(id); }
    return { result, added, buildId: id };
  }

  function disposeTexture(t) {
    if (!t || typeof t.dispose !== 'function') return;
    if (isShared(t)) return;             // module-cached / shared across builds
    t.dispose();
  }

  function disposeMaterial(m) {
    if (!m) return;
    if (isShared(m)) return;             // shared cached material: keep it + its textures
    // Free every texture the material holds in a standard slot (map, normalMap,
    // roughnessMap, emissiveMap, envMap, aoMap, …). Shader-uniform textures (custom
    // onBeforeCompile) are NOT in own slots, so shared ones bound that way are left
    // untouched. Per-slot textures flagged shared are skipped by disposeTexture.
    const keys = Object.keys(m);
    for (let i = 0; i < keys.length; i++) {
      const v = m[keys[i]];
      if (v && v.isTexture) disposeTexture(v);
    }
    if (typeof m.dispose === 'function') m.dispose();
  }

  /** Recursively free an object's GPU resources (geometry, materials, textures and
   *  light shadow maps), honoring the shared (__vrxKeep) protection set. */
  function disposeDeep(obj) {
    if (!obj || typeof obj.traverse !== 'function') return;
    obj.traverse((o) => {
      if (o.geometry && typeof o.geometry.dispose === 'function') o.geometry.dispose();
      if (o.isLight && o.shadow && o.shadow.map && typeof o.shadow.map.dispose === 'function') {
        o.shadow.map.dispose();
        o.shadow.map = null;             // let three reallocate if the light is reused
      }
      const m = o.material;
      if (m) {
        if (Array.isArray(m)) { for (let i = 0; i < m.length; i++) disposeMaterial(m[i]); }
        else disposeMaterial(m);
      }
    });
  }

  /** Remove + deep-dispose exactly the objects in `list` (one build's `added`). */
  function disposeAdded(list) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (o && o.parent) o.parent.remove(o); else if (o) scene.remove(o);
      disposeDeep(o);
    }
  }

  return {
    buildTracked, buildTrackedSync, disposeAdded, disposeDeep,
    _activeCount: () => _active.size,
  };
}

export default createSceneOwnership;
