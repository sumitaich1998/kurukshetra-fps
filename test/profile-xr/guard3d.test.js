import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { rebirthPointsAs3D, stripNonStereo, audit3D } from '../../src/profile-xr/engine/guard3d.js';
import auditDefault from '../../src/profile-xr/engine/guard3d.js';

function pointsCloud(n = 100, color = 0x88ccff, additive = false) {
  const positions = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) { positions[i * 3] = i; positions[i * 3 + 1] = i * 0.5; positions[i * 3 + 2] = -i; }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({ color, transparent: true, opacity: 0.7 });
  if (additive) mat.blending = THREE.AdditiveBlending;
  const p = new THREE.Points(geo, mat);
  p.name = 'dust';
  return p;
}

describe('audit3D', () => {
  it('default export is audit3D and passes a clean (all-3D) scene', () => {
    expect(auditDefault).toBe(audit3D);
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    root.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)])));
    const res = audit3D(root, { label: 'clean' });
    expect(res.ok).toBe(true);
    expect(res.offenders).toEqual([]);
  });

  it('flags Sprite, Points + SpriteMaterial offenders (logs in non-strict)', () => {
    const root = new THREE.Group();
    root.add(pointsCloud(10));
    const spr = new THREE.Sprite(new THREE.SpriteMaterial());
    spr.name = 'flare';
    root.add(spr);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = audit3D(root, { label: 'dirty' });
    expect(res.ok).toBe(false);
    expect(res.offenders.length).toBeGreaterThanOrEqual(2);
    errSpy.mockRestore();
  });

  it('throws in strict mode when offenders exist', () => {
    const root = new THREE.Group();
    root.add(pointsCloud(5));
    expect(() => audit3D(root, { strict: true })).toThrow(/FORBIDDEN/);
  });
});

describe('stripNonStereo', () => {
  it('removes Sprite/Points from the graph (geometry left intact)', () => {
    const root = new THREE.Group();
    const pts = pointsCloud(10);
    const keep = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    root.add(pts); root.add(keep);
    const res = stripNonStereo(root, { label: 'strip' });
    expect(res.removed.length).toBe(1);
    expect(root.children).toContain(keep);
    expect(root.children).not.toContain(pts);
    expect(pts.geometry.attributes.position).toBeTruthy(); // not disposed
  });
  it('returns an empty removal list for a clean graph', () => {
    const root = new THREE.Group();
    root.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()));
    expect(stripNonStereo(root).removed).toEqual([]);
  });
});

describe('rebirthPointsAs3D', () => {
  it('converts Points emitters to instanced 3D specks at the same positions', () => {
    const root = new THREE.Group();
    root.add(pointsCloud(120, 0x88ccff, true));
    const res = rebirthPointsAs3D(root, { label: 'rebirth', maxPerEmitter: 50 });
    expect(res.converted).toBe(1);
    const inst = root.children.find((o) => o.isInstancedMesh);
    expect(inst).toBeTruthy();
    expect(inst.count).toBeLessThanOrEqual(50);
    expect(inst.name).toContain('-3d');
    // the original Points was removed; audit now passes
    expect(audit3D(root).ok).toBe(true);
  });

  it('removes Sprites outright (no rebirth) and empty Points clouds', () => {
    const root = new THREE.Group();
    const spr = new THREE.Sprite(new THREE.SpriteMaterial());
    root.add(spr);
    const empty = new THREE.Points(new THREE.BufferGeometry(), new THREE.PointsMaterial());
    root.add(empty);
    const res = rebirthPointsAs3D(root);
    expect(res.removed).toBeGreaterThanOrEqual(2);
    expect(root.children).not.toContain(spr);
  });

  it('preserves additive vs normal blending in the reborn material', () => {
    const rootA = new THREE.Group(); rootA.add(pointsCloud(30, 0xff8800, true));
    rebirthPointsAs3D(rootA);
    const instA = rootA.children.find((o) => o.isInstancedMesh);
    expect(instA.material.blending).toBe(THREE.AdditiveBlending);

    const rootB = new THREE.Group(); rootB.add(pointsCloud(30, 0xff8800, false));
    rebirthPointsAs3D(rootB);
    const instB = rootB.children.find((o) => o.isInstancedMesh);
    expect(instB.material.blending).toBe(THREE.NormalBlending);
  });
});
