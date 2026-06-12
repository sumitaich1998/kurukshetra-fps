import { describe, it, expect, vi } from 'vitest';
import { createSceneOwnership, markShared, isShared, KEEP_FLAG } from '../../src/profile-xr/engine/sceneOwnership.js';
import ownDefault from '../../src/profile-xr/engine/sceneOwnership.js';

// Duck-typed scene (the module takes no THREE dependency).
function makeScene() {
  const children = [];
  return {
    children,
    add(...objs) { for (const o of objs) children.push(o); return this; },
    remove(o) { const i = children.indexOf(o); if (i >= 0) children.splice(i, 1); return this; },
  };
}
let _uid = 1;
function obj3d(extra = {}) {
  return {
    isObject3D: true,
    userData: {},
    parent: null,
    _id: _uid++,
    children: [],
    traverse(fn) { fn(this); for (const c of this.children) c.traverse(fn); },
    ...extra,
  };
}
function disposable(extra = {}) {
  const disp = vi.fn();
  return { dispose: disp, _disp: disp, userData: {}, ...extra };
}

describe('markShared / isShared', () => {
  it('flags + reads the shared keep flag', () => {
    const t = { userData: {} };
    expect(isShared(t)).toBe(false);
    expect(markShared(t)).toBe(t);
    expect(t.userData[KEEP_FLAG]).toBe(true);
    expect(isShared(t)).toBe(true);
    expect(isShared(null)).toBe(false);
    expect(isShared({})).toBe(false);
  });
  it('default export is createSceneOwnership', () => {
    expect(ownDefault).toBe(createSceneOwnership);
  });
});

describe('createSceneOwnership', () => {
  it('requires a scene with add()', () => {
    expect(() => createSceneOwnership(null)).toThrow();
    expect(() => createSceneOwnership({})).toThrow();
  });

  it('attributes objects added during a tracked build to that build', async () => {
    const scene = makeScene();
    const own = createSceneOwnership(scene);
    const a = obj3d(); const b = obj3d();
    const { added } = await own.buildTracked(async () => { scene.add(a); scene.add(b); });
    expect(added).toEqual([a, b]);
    expect(a.userData.__vrxBuild).toBeDefined();
  });

  it('a plain scene.add outside any build is a no-op passthrough', () => {
    const scene = makeScene();
    createSceneOwnership(scene);
    const a = obj3d();
    scene.add(a);
    expect(scene.children).toContain(a);
    expect(a.userData.__vrxBuild).toBeUndefined();
  });

  it('first owner wins: an object is attributed to exactly one build', () => {
    const scene = makeScene();
    const own = createSceneOwnership(scene);
    const r1 = own.buildTrackedSync(() => { const o = obj3d(); scene.add(o); return o; });
    // re-adding the SAME object under a second build does NOT re-attribute it
    const r2 = own.buildTrackedSync(() => { scene.add(r1.result); });
    expect(r2.added).not.toContain(r1.result);
    expect(r1.added).toContain(r1.result);
  });

  it('interleaved builds: late add lands in the most-recently-started build', () => {
    const scene = makeScene();
    const own = createSceneOwnership(scene);
    // Simulate two overlapping builds by reaching into the live add hook through
    // sync builds nested in time: start build A, then build B adds, A's late add
    // is attributed to the newest active build (B).
    let aAdded; let bAdded;
    own.buildTrackedSync(() => {
      aAdded = obj3d();
      own.buildTrackedSync(() => {
        bAdded = obj3d();
        scene.add(bAdded); // newest active build = inner
        scene.add(aAdded); // also attributed to the newest active build
      });
    });
    expect(bAdded.userData.__vrxBuild).toBe(aAdded.userData.__vrxBuild);
  });

  it('disposeAdded removes + deep-disposes a build\'s own objects', () => {
    const scene = makeScene();
    const own = createSceneOwnership(scene);
    const geo = disposable();
    const mat = disposable();
    const node = obj3d({ geometry: geo, material: mat });
    const { added } = own.buildTrackedSync(() => { scene.add(node); });
    own.disposeAdded(added);
    expect(scene.children).not.toContain(node);
    expect(geo._disp).toHaveBeenCalled();
    expect(mat._disp).toHaveBeenCalled();
  });

  it('disposeDeep frees geometry, material slots + a light shadow map; honors shared', () => {
    const own = createSceneOwnership(makeScene());
    const sharedTex = markShared(disposable({ isTexture: true }));
    const tex = disposable({ isTexture: true });
    const mat = Object.assign(disposable(), { map: tex, normalMap: sharedTex });
    const shadowMap = disposable();
    const light = obj3d({ isLight: true, shadow: { map: shadowMap } });
    const mesh = obj3d({ geometry: disposable(), material: mat });
    light.children = [mesh];
    own.disposeDeep(light);
    expect(tex._disp).toHaveBeenCalled();          // own texture freed
    expect(sharedTex._disp).not.toHaveBeenCalled(); // shared texture kept
    expect(mat._disp).toHaveBeenCalled();
    expect(shadowMap._disp).toHaveBeenCalled();
    expect(light.shadow.map).toBeNull();
  });

  it('disposeMaterial keeps a shared material AND its textures', () => {
    const own = createSceneOwnership(makeScene());
    const tex = disposable({ isTexture: true });
    const mat = markShared(Object.assign(disposable(), { map: tex }));
    const mesh = obj3d({ material: mat });
    own.disposeDeep(mesh);
    expect(mat._disp).not.toHaveBeenCalled();
    expect(tex._disp).not.toHaveBeenCalled();
  });

  it('handles array materials + guards non-disposable / null inputs', () => {
    const own = createSceneOwnership(makeScene());
    const m1 = disposable(); const m2 = disposable();
    const mesh = obj3d({ material: [m1, m2] });
    own.disposeDeep(mesh);
    expect(m1._disp).toHaveBeenCalled();
    expect(m2._disp).toHaveBeenCalled();
    expect(() => own.disposeDeep(null)).not.toThrow();
    expect(() => own.disposeAdded(null)).not.toThrow();
  });

  it('tracks active build count + clears it after a build ends (even on throw)', async () => {
    const own = createSceneOwnership(makeScene());
    expect(own._activeCount()).toBe(0);
    await expect(own.buildTracked(async () => { throw new Error('x'); })).rejects.toThrow();
    expect(own._activeCount()).toBe(0);
  });
});
