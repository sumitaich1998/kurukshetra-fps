import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { Weapon } from '../../src/engine/weapon.js';
import WeaponDefault from '../../src/engine/weapon.js';
import { qualityManager } from '../../src/engine/quality.js';

function makeAudio() {
  return {
    playShot: vi.fn(), playEmpty: vi.fn(), playReload: vi.fn(), playHit: vi.fn(),
    playExplosion: vi.fn(), playModeSwitch: vi.fn(), playWeaponSwitch: vi.fn(),
    startChargeSound: vi.fn(), stopChargeSound: vi.fn(),
  };
}

function makeWeapon(opts = {}) {
  const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000);
  camera.position.set(0, 0, 0);
  camera.quaternion.identity();      // faces -Z
  const scene = new THREE.Scene();
  scene.add(camera);
  const audio = makeAudio();
  const weapon = new Weapon(camera, scene, { audio, ...opts });
  return { camera, scene, audio, weapon };
}

// A target on the contract used by the weapon: {position, radius, alive, onHit}.
function target(x, y, z, r = 1) {
  return { position: new THREE.Vector3(x, y, z), radius: r, alive: true, onHit: vi.fn() };
}

// update() clamps dt to 0.1s, so advance wall-clock time in small steps.
function advance(weapon, time, step = 0.1) {
  let t = 0;
  while (t < time) { weapon.update(step); t += step; }
}

let built = [];
afterEach(() => {
  for (const w of built) { try { w.dispose(); } catch (e) { /* noop */ } }
  built = [];
});
function track(weapon) { built.push(weapon); return weapon; }

beforeEach(() => {
  qualityManager.setTier('medium', { silent: true });
});

describe('constructor validation', () => {
  it('requires camera, scene, audio', () => {
    const cam = new THREE.PerspectiveCamera();
    const scene = new THREE.Scene();
    expect(() => new Weapon(null, scene, { audio: makeAudio() })).toThrow(/camera/);
    expect(() => new Weapon(cam, null, { audio: makeAudio() })).toThrow(/scene/);
    expect(() => new Weapon(cam, scene, {})).toThrow(/audio/);
  });
  it('default export is the class', () => {
    expect(WeaponDefault).toBe(Weapon);
  });
  it('applies default + override stats', () => {
    const { weapon } = makeWeapon(); track(weapon);
    expect(weapon.magSize).toBe(30);
    expect(weapon.reserve).toBe(120);
    expect(weapon.damage).toBe(35);
    expect(weapon.ammo).toBe(30);
    const { weapon: w2 } = makeWeapon({ magSize: 10, damage: 99 }); track(w2);
    expect(w2.magSize).toBe(10);
    expect(w2.ammo).toBe(10);
    expect(w2.damage).toBe(99);
  });
});

describe('hitscan fire (default Sharanga)', () => {
  it('NORMAL mode fires one pellet, consumes 1 ammo, sets cooldown, hits a target', () => {
    const { weapon, audio } = makeWeapon(); track(weapon);
    const t = target(0, 0, -10);
    weapon.fire([t]);
    expect(weapon.ammo).toBe(29);
    expect(weapon._cooldown).toBeGreaterThan(0);
    expect(audio.playShot).toHaveBeenCalled();
    expect(t.onHit).toHaveBeenCalledTimes(1);
    expect(t.onHit.mock.calls[0][0]).toBeCloseTo(35, 5); // damage
    expect(audio.playHit).toHaveBeenCalled();
  });

  it('does not fire while on cooldown', () => {
    const { weapon } = makeWeapon(); track(weapon);
    const t = target(0, 0, -10);
    weapon.fire([t]);
    weapon.fire([t]); // blocked by cooldown
    expect(t.onHit).toHaveBeenCalledTimes(1);
    expect(weapon.ammo).toBe(29);
  });

  it('TRISHULA mode fires 4 pellets and costs 2 ammo', () => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon.setFireMode('TRISHULA');
    const t = target(0, 0, -10, 3);
    weapon.fire([t]);
    expect(weapon.ammo).toBe(28); // 30 - 2
    // 4 pellets but all aimed at the same fat target → up to 4 onHit
    expect(t.onHit.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('RAPID mode has a shorter cooldown than NORMAL', () => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon.fire([]);
    const normalCd = weapon._cooldown;
    weapon._cooldown = 0;
    weapon.setFireMode('RAPID');
    weapon.fire([]);
    expect(weapon._cooldown).toBeLessThan(normalCd);
  });

  it('empty magazine plays empty + schedules an auto-reload', () => {
    const { weapon, audio } = makeWeapon({ magSize: 1, reserve: 10 }); track(weapon);
    weapon.fire([]);          // ammo 1 -> 0
    weapon._cooldown = 0;
    weapon.fire([]);          // empty
    expect(audio.playEmpty).toHaveBeenCalled();
    expect(weapon._autoReloadDelay).toBeGreaterThan(0);
  });

  it('a missed shot with a terrain sampler lands on the ground', () => {
    const { weapon } = makeWeapon(); track(weapon);
    const fx = { muzzleFlash: vi.fn(), impactSpark: vi.fn(), decal: vi.fn(), casing: vi.fn() };
    weapon.setEffects(fx);
    weapon.setTerrainSampler(() => -5); // ground 5 below the eye → downward shots hit
    // Aim slightly down so the ray descends into the ground plane.
    weapon.camera.rotation.x = -0.6;
    weapon.camera.quaternion.setFromEuler(weapon.camera.rotation);
    weapon.fire([]);
    expect(fx.muzzleFlash).toHaveBeenCalled();
  });
});

describe('reload', () => {
  it('refills the magazine from reserve', () => {
    const { weapon, audio } = makeWeapon({ magSize: 10, reserve: 100 }); track(weapon);
    weapon.ammo = 3;
    weapon.reload();
    expect(weapon.isReloading).toBe(true);
    expect(audio.playReload).toHaveBeenCalled();
    advance(weapon, weapon.reloadTime + 0.2); // finish (dt is clamped per-step)
    expect(weapon.isReloading).toBe(false);
    expect(weapon.ammo).toBe(10);
    expect(weapon.reserveAmmo).toBe(93);
  });
  it('does not reload when full or out of reserve', () => {
    const { weapon } = makeWeapon({ magSize: 10, reserve: 0 }); track(weapon);
    weapon.reload();                 // full
    expect(weapon.isReloading).toBe(false);
    weapon.ammo = 2;
    weapon.reload();                 // no reserve
    expect(weapon.isReloading).toBe(false);
  });
});

describe('charged secondary (Brahmastra)', () => {
  it('charges over time and releases an AoE hit scaled by charge', () => {
    const { weapon, audio } = makeWeapon(); track(weapon);
    weapon.startCharge();
    expect(weapon.isCharging).toBe(true);
    advance(weapon, weapon.chargeTime + 0.2); // fully charge (dt clamped per-step)
    expect(weapon.chargeLevel).toBeCloseTo(1, 1);
    const t = target(0, 0, -10, 1);
    weapon.releaseCharge([t]);
    expect(weapon.isCharging).toBe(false);
    expect(t.onHit).toHaveBeenCalled();
    const dmg = t.onHit.mock.calls[0][0];
    expect(dmg).toBeGreaterThan(weapon.damage); // 2x..8x
    expect(audio.playExplosion).toHaveBeenCalled();
  });
  it('cannot start charge while empty', () => {
    const { weapon, audio } = makeWeapon({ magSize: 1 }); track(weapon);
    weapon.ammo = 0;
    weapon.startCharge();
    expect(weapon.isCharging).toBe(false);
    expect(audio.playEmpty).toHaveBeenCalled();
  });
  it('reload cancels an in-progress charge', () => {
    const { weapon } = makeWeapon({ magSize: 10 }); track(weapon);
    weapon.ammo = 5;
    weapon.startCharge();
    weapon.reload();
    expect(weapon.isCharging).toBe(false);
  });
});

describe('fire-mode system', () => {
  it('cycles NORMAL -> RAPID -> TRISHULA -> NORMAL', () => {
    const { weapon } = makeWeapon(); track(weapon);
    expect(weapon.fireMode).toBe('NORMAL');
    expect(weapon.cycleFireMode()).toBe('RAPID');
    expect(weapon.cycleFireMode()).toBe('TRISHULA');
    expect(weapon.cycleFireMode()).toBe('NORMAL');
  });
  it('setFireMode accepts id or index and ignores unknown', () => {
    const { weapon } = makeWeapon(); track(weapon);
    expect(weapon.setFireMode(1)).toBe('RAPID');
    expect(weapon.setFireMode('TRISHULA')).toBe('TRISHULA');
    expect(weapon.setFireMode('nope')).toBe('TRISHULA'); // unchanged
  });
});

describe('arsenal (divine astras)', () => {
  it('lists all 6 weapons with the Sharanga first', () => {
    const { weapon } = makeWeapon(); track(weapon);
    const arsenal = weapon.arsenal;
    expect(arsenal.length).toBe(6);
    expect(arsenal[0].id).toBe('astra');
    expect(arsenal.map((w) => w.id)).toEqual(['astra', 'chakra', 'trishula', 'gandiva', 'agneya', 'vajra']);
  });
  it('setWeapon swaps live stats + remembers per-weapon ammo', () => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon.ammo = 5;
    weapon.setWeapon('chakra');
    expect(weapon.weapon.id).toBe('chakra');
    expect(weapon.magSize).toBe(8);
    expect(weapon.ammo).toBe(8); // chakra's own stash
    weapon.setWeapon('astra');
    expect(weapon.ammo).toBe(5); // restored
  });
  it('cycleWeapon advances through the arsenal', () => {
    const { weapon } = makeWeapon(); track(weapon);
    expect(weapon.cycleWeapon()).toBe('chakra');
    expect(weapon.weaponIndex).toBe(1);
  });
  it('setWeapon on the current weapon or invalid id is a no-op', () => {
    const { weapon } = makeWeapon(); track(weapon);
    expect(weapon.setWeapon('astra')).toBe('astra'); // already
    expect(weapon.setWeapon('ghost')).toBe('astra'); // unknown
    expect(weapon.setWeapon(99)).toBe('astra');      // out of range
  });

  const fireBehaviors = ['chakra', 'trishula', 'gandiva', 'agneya', 'vajra'];
  it.each(fireBehaviors)('%s fires through the shared onHit contract', (id) => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon.setWeapon(id);
    weapon._cooldown = 0;
    const targets = [target(0, 0, -6, 2), target(1, 0, -7, 2), target(-1, 0, -8, 2)];
    weapon.fire(targets);
    const totalHits = targets.reduce((n, t) => n + t.onHit.mock.calls.length, 0);
    expect(totalHits).toBeGreaterThanOrEqual(1);
  });
});

describe('stat multipliers (progression perks)', () => {
  it('apply over the equipped weapon base and clamp ammo', () => {
    const { weapon } = makeWeapon(); track(weapon);
    const base = weapon.damage;
    weapon.setStatMultipliers({ dmgMul: 2, fireRateMul: 1.5, ammoMul: 2, reloadMul: 0.5 });
    expect(weapon.damage).toBeCloseTo(base * 2, 5);
    expect(weapon.magSize).toBe(60);
    // bad multipliers fall back to 1
    weapon.setStatMultipliers({ dmgMul: -1, fireRateMul: 'x', ammoMul: 0 });
    expect(weapon.damage).toBeCloseTo(base, 5);
  });
});

describe('document event wiring + update + dispose', () => {
  it('player:fire and player:reload events drive the weapon', () => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon._targets = [target(0, 0, -10)];
    document.dispatchEvent(new CustomEvent('player:fire'));
    expect(weapon.ammo).toBe(29);
    weapon.ammo = 1;
    document.dispatchEvent(new CustomEvent('player:reload'));
    expect(weapon.isReloading).toBe(true);
  });
  it('update decays recoil and advances bob without throwing', () => {
    const { weapon } = makeWeapon(); track(weapon);
    weapon.fire([]);
    const r0 = weapon._recoilZ;
    weapon.update(0.05);
    expect(weapon._recoilZ).toBeLessThan(r0);
    weapon.setMovementBob(1);
    weapon.update(0.05);
    expect(() => weapon.update(0.2)).not.toThrow(); // dt clamp path
  });
  it('dispose removes listeners + the group and is safe to call once', () => {
    const { weapon, camera } = makeWeapon();
    const hadGroup = camera.children.includes(weapon.group);
    expect(hadGroup).toBe(true);
    weapon.dispose();
    expect(camera.children.includes(weapon.group)).toBe(false);
    // firing after dispose via the event must be a no-op (listener removed)
    document.dispatchEvent(new CustomEvent('player:fire'));
  });
});
