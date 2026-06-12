/**
 * guard3d.js — enforces the project's hard VR rule: EVERYTHING IS TRUE 3D.
 *
 * Flat, camera-facing primitives break stereo: a billboard/sprite/point-sprite
 * has no real depth, so the two eyes can't triangulate it and it reads as a
 * wrong-distance "cardboard cut-out". Forbidden:
 *   - THREE.Sprite / SpriteMaterial
 *   - THREE.Points (point sprites are screen-space squares — same problem)
 *
 * `audit3D(root)` flags offenders (throws in dev, logs in prod). `stripNonStereo`
 * removes them from a graph (used to gate the ported flat world's atmospheric
 * Points — dust/ash/embers/drift — until they're reborn as GPU-instanced 3D
 * specks; see PLAN.md §7). Allowed: world-space UI quads at a FIXED pose (real
 * stereo depth) and THREE.Line/LineSegments (laser rays/tracers between real 3D
 * points).
 */

import * as THREE from 'three';

/**
 * Rebirth flat THREE.Points emitters (e.g. the ported worlds' dust/ash/embers/
 * drift) as true-3D GPU-instanced specks at the same positions, then remove the
 * Points — so the atmosphere reads volumetrically in stereo and the true-3D audit
 * passes. Sprites (if any) are simply removed. Each instanced mesh gets its own
 * geometry so disposal on a map-swap is clean. Cheap: one draw call per emitter.
 */
export function rebirthPointsAs3D(root, { label = 'scene', maxPerEmitter = 1600, speck = 0.13 } = {}) {
  const flats = [];
  root.traverse((o) => { if (o.isPoints || o.isSprite) flats.push(o); });
  let converted = 0; let removed = 0;
  const _m = new THREE.Matrix4();
  const _v = new THREE.Vector3();
  const _q = new THREE.Quaternion();
  const _s = new THREE.Vector3();
  for (const p of flats) {
    const parent = p.parent;
    if (!parent) continue;
    if (p.isSprite) { parent.remove(p); removed++; continue; }
    const posAttr = p.geometry && p.geometry.attributes && p.geometry.attributes.position;
    if (!posAttr || posAttr.count === 0) { parent.remove(p); removed++; continue; }
    const mat0 = Array.isArray(p.material) ? p.material[0] : p.material;
    const color = (mat0 && mat0.color) ? mat0.color.clone() : new THREE.Color(0xffffff);
    const additive = !!(mat0 && mat0.blending === THREE.AdditiveBlending);
    const opacity = (mat0 && typeof mat0.opacity === 'number') ? Math.min(1, mat0.opacity) : 0.8;
    const n = Math.min(posAttr.count, maxPerEmitter);
    const geo = new THREE.IcosahedronGeometry(speck, 0);
    const mat = new THREE.MeshBasicMaterial({
      color, transparent: true, opacity, depthWrite: false, toneMapped: false,
      blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    const inst = new THREE.InstancedMesh(geo, mat, n);
    inst.name = (p.name || 'points') + '-3d';
    inst.frustumCulled = false;
    const stride = Math.max(1, Math.floor(posAttr.count / n));
    let w = 0;
    for (let i = 0; i < posAttr.count && w < n; i += stride) {
      _v.set(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
      const sc = 0.6 + Math.random() * 0.9;
      _s.set(sc, sc, sc);
      _m.compose(_v, _q, _s);
      inst.setMatrixAt(w++, _m);
    }
    inst.count = w;
    inst.instanceMatrix.needsUpdate = true;
    parent.remove(p);
    parent.add(inst);
    converted++;
  }
  if (converted || removed) {
    console.log(`[guard3d] ${label}: rebirthed ${converted} Points emitter(s) as instanced 3D specks${removed ? `, removed ${removed} sprite(s)` : ''}.`);
  }
  return { converted, removed };
}

function collectOffenders(root) {
  const offenders = [];
  root.traverse((o) => {
    if (o.isSprite) offenders.push({ o, why: 'THREE.Sprite' });
    else if (o.isPoints) offenders.push({ o, why: 'THREE.Points' });
    const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    for (const m of mats) {
      if (m && m.isSpriteMaterial) offenders.push({ o, why: 'SpriteMaterial' });
    }
  });
  return offenders;
}

/**
 * Remove flat (Sprite/Points) objects from a scene graph so the true-3D audit
 * passes. Returns the names/types removed. Geometry is left intact (not disposed)
 * so any animation that still holds a reference won't write to a freed buffer.
 */
export function stripNonStereo(root, { label = 'scene' } = {}) {
  const offenders = collectOffenders(root);
  const removed = [];
  for (const { o, why } of offenders) {
    removed.push(`${o.name || o.type} (${why})`);
    if (o.parent) o.parent.remove(o);
  }
  if (removed.length) {
    console.log(`[guard3d] ${label}: stripped ${removed.length} flat object(s) pending true-3D conversion: ${removed.slice(0, 12).join(', ')}`);
  }
  return { removed };
}

export function audit3D(root, { strict = false, label = 'scene' } = {}) {
  const offenders = collectOffenders(root);
  if (offenders.length) {
    const names = offenders.map((x) => `${x.o.name || x.o.type} (${x.why})`);
    const msg = `[guard3d] ${label}: found ${offenders.length} flat/billboard object(s) — FORBIDDEN in VR (they break stereo depth): ${names.slice(0, 12).join(', ')}`;
    if (strict) throw new Error(msg);
    console.error(msg);
    return { ok: false, offenders: names };
  }
  console.log(`[guard3d] ${label}: OK — no Sprite / SpriteMaterial / Points. True-3D rule satisfied.`);
  return { ok: true, offenders: [] };
}

export default audit3D;
