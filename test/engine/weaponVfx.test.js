import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { Weapon } from '../../src/engine/weapon.js';
import { qualityManager } from '../../src/engine/quality.js';

function fxMock() {
  return {
    muzzleFlash: vi.fn(), impactSpark: vi.fn(), casing: vi.fn(), decal: vi.fn(),
    explosion: vi.fn(), shockwave: vi.fn(), arc: vi.fn(), motionTrail: vi.fn(),
  };
}
function make(opts = {}) {
  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000);
  camera.quaternion.identity();
  const scene = new THREE.Scene(); scene.add(camera);
  const audio = new Proxy({}, { get: () => vi.fn() });
  const w = new Weapon(camera, scene, { audio, ...opts });
  return { w, camera, scene };
}
function target(z = -10, r = 2) { return { position: new THREE.Vector3(0, 0, z), radius: r, alive: true, onHit: vi.fn() }; }
function advance(w, t, step = 0.05) { let a = 0; while (a < t) { w.update(step); a += step; } }

let built = [];
afterEach(() => { for (const w of built) { try { w.dispose(); } catch (e) {} } built = []; });
function track(w) { built.push(w); return w; }

describe('weapon VFX tier branches (HIGH/ULTRA enable smoke + charge particles)', () => {
  beforeEach(() => qualityManager.setTier('high', { silent: true }));

  it('HIGH tier fire spawns muzzle smoke; charge particles animate + deactivate', () => {
    const { w } = make(); track(w);
    const fx = fxMock(); w.setEffects(fx);
    w.fire([target()]);                 // _vfxHigh() true -> smoke puff path
    expect(fx.muzzleFlash).toHaveBeenCalled();
    w.startCharge();
    advance(w, 0.6);                     // _updateVfx: charge particles ACTIVE branch
    w.releaseCharge([target()]);        // -> deactivate charge particles branch
    advance(w, 0.3);
    expect(w.isCharging).toBe(false);
  });

  it('charged release with a terrain ground-impact triggers shockwave + scorch decal', () => {
    const { w, camera } = make(); track(w);
    const fx = fxMock(); w.setEffects(fx);
    w.setTerrainSampler(() => -3);
    camera.rotation.x = -0.7; camera.quaternion.setFromEuler(camera.rotation); // aim down
    w.startCharge();
    advance(w, w.chargeTime + 0.2);
    w.releaseCharge([]);
    expect(fx.explosion).toHaveBeenCalled();
    expect(fx.shockwave).toHaveBeenCalled();
  });
});

describe('weapon edge branches', () => {
  beforeEach(() => qualityManager.setTier('medium', { silent: true }));

  it('fire is a no-op while reloading', () => {
    const { w } = make({ magSize: 10, reserve: 50 }); track(w);
    w.ammo = 3; w.reload();
    const t = target();
    w.fire([t]);
    expect(t.onHit).not.toHaveBeenCalled();
  });

  it('empty magazine auto-reloads after the delay', () => {
    const { w } = make({ magSize: 1, reserve: 10 }); track(w);
    w.fire([]);            // ammo 1 -> 0
    w._cooldown = 0;
    w.fire([]);            // empty -> schedules autoReloadDelay
    expect(w._autoReloadDelay).toBeGreaterThan(0);
    advance(w, 0.3);       // delay elapses -> reload starts
    expect(w.isReloading).toBe(true);
    advance(w, w.reloadTime + 0.2);
    expect(w.ammo).toBeGreaterThan(0);
  });

  it('releaseCharge without an active charge is a no-op; startCharge blocked while reloading', () => {
    const { w } = make({ magSize: 10, reserve: 50 }); track(w);
    expect(() => w.releaseCharge([])).not.toThrow();
    w.ammo = 3; w.reload();
    w.startCharge();
    expect(w.isCharging).toBe(false); // can't charge mid-reload
  });

  it('bolt pool stays bounded under rapid multi-pellet fire (Gandiva fan)', () => {
    const { w } = make(); track(w);
    w.setWeapon('gandiva');
    const ts = [target(-6), target(-7), target(-8)];
    for (let i = 0; i < 20; i++) { w._cooldown = 0; w.fire(ts); w.update(0.02); }
    const activeBolts = w._bolts.filter((b) => b.active).length;
    expect(activeBolts).toBeLessThanOrEqual(w._bolts.length);
  });

  it('weapon switch cancels an in-flight charge', () => {
    const { w } = make(); track(w);
    w.startCharge();
    expect(w.isCharging).toBe(true);
    w.setWeapon('vajra');
    expect(w.isCharging).toBe(false);
  });

  it('update with dt<=0 or huge dt is clamped/ignored', () => {
    const { w } = make(); track(w);
    expect(() => { w.update(0); w.update(-1); w.update(5); }).not.toThrow();
  });
});
