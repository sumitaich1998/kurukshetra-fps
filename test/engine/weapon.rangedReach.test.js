import { describe, it, expect, beforeEach, vi } from 'vitest';

// The desktop reach gate (_isDesktop) is MEMOIZED at module scope, so each gate
// case must load weapon.js fresh with the environment set FIRST. This is the
// REGRESSION coverage for the desktop-gated _rangedReach().
async function loadWeapon({ coarse, electron, tier = 'medium' }) {
  vi.resetModules();
  globalThis.__setCoarsePointer(coarse);
  if (electron) window.kurukshetra = { isElectron: true };
  else { try { delete window.kurukshetra; } catch (e) { window.kurukshetra = undefined; } }

  const THREE = await import('three');
  const { Weapon } = await import('../../src/engine/weapon.js');
  const { qualityManager } = await import('../../src/engine/quality.js');
  qualityManager.setTier(tier, { silent: true });

  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000);
  const scene = new THREE.Scene();
  scene.add(camera);
  const audio = { playShot: vi.fn(), playHit: vi.fn(), playEmpty: vi.fn(), playReload: vi.fn() };
  const weapon = new Weapon(camera, scene, { audio });
  return { THREE, weapon, qualityManager };
}

beforeEach(() => {
  globalThis.__setCoarsePointer(false);
  try { delete window.kurukshetra; } catch (e) { window.kurukshetra = undefined; }
});

describe('_rangedReach desktop gate (REGRESSION)', () => {
  it('TOUCH/MOBILE (coarse pointer, no Electron) keeps the BASE range', async () => {
    const { weapon } = await loadWeapon({ coarse: true, electron: false });
    expect(weapon._rangedReach()).toBe(weapon.range); // 220 base, unchanged
  });

  it('DESKTOP (fine pointer) extends reach to entity.cullDist + 40', async () => {
    const { weapon, qualityManager } = await loadWeapon({ coarse: false, electron: false, tier: 'medium' });
    const cull = qualityManager.params.entity.cullDist; // 240
    expect(weapon._rangedReach()).toBe(cull + 40);      // 280 > base 220
    expect(weapon._rangedReach()).toBeGreaterThan(weapon.range);
  });

  it('Electron on a coarse pointer is STILL desktop (extends reach)', async () => {
    const { weapon, qualityManager } = await loadWeapon({ coarse: true, electron: true, tier: 'high' });
    const cull = qualityManager.params.entity.cullDist; // 320
    expect(weapon._rangedReach()).toBe(cull + 40);
  });

  it('DESKTOP at a tier whose cullDist+40 is below base range keeps base range', async () => {
    const { weapon, qualityManager } = await loadWeapon({ coarse: false, electron: false, tier: 'low' });
    // low cullDist = 170 -> need 210 < base 220 -> stays 220
    expect(qualityManager.params.entity.cullDist).toBe(170);
    expect(weapon._rangedReach()).toBe(weapon.range);
  });

  it('short-range cleave/cone astras stay BASE range regardless of the gate', async () => {
    const { THREE, weapon } = await loadWeapon({ coarse: false, electron: false, tier: 'ultra' });
    // Trishula (cleave) base range is 16; a foe just past it is NOT hit even on desktop.
    weapon.setWeapon('trishula');
    weapon._cooldown = 0;
    const near = { position: new THREE.Vector3(0, 0, -10), radius: 1, alive: true, onHit: vi.fn() };
    const far = { position: new THREE.Vector3(0, 0, -200), radius: 1, alive: true, onHit: vi.fn() };
    weapon.fire([near, far]);
    expect(near.onHit).toHaveBeenCalled();
    expect(far.onHit).not.toHaveBeenCalled();
  });
});
