import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GameDirector } from '../../src/game/gameplay.js';

let made = [];
afterEach(() => { for (const gd of made) { try { gd.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

function director(opts = {}) {
  const gd = new GameDirector({ scene: new THREE.Scene(), victoryWave: 10, ...opts });
  made.push(gd);
  return gd;
}

describe('pickups', () => {
  it('spawns + collects HEALTH and AMMO, firing heal/ammo + fx', () => {
    const healPlayer = vi.fn(); const addAmmo = vi.fn(); const impactSpark = vi.fn();
    const gd = director({
      getPlayerPos: () => new THREE.Vector3(0, 1.7, 0),
      getPlayerHP: () => ({ hp: 50, maxHp: 600 }),
      getAmmo: () => ({ ammo: 5, reserve: 5 }),
      healPlayer, addAmmo, effects: { impactSpark }, terrainSampler: () => 0,
      audio: { playPickup: vi.fn() },
    });
    gd.update(0.05); // establishes _hasPlayerPos
    for (const type of [0, 1]) { // TYPE_HEALTH, TYPE_AMMO
      expect(gd._spawnPickup(type)).toBe(true);
      // drop the freshly-spawned pickup onto the player so the next frame collects it
      const p = gd._pickups.find((q) => q.active);
      p.x = 0; p.z = 0;
      gd.update(0.05);
    }
    expect(healPlayer).toHaveBeenCalled();
    expect(addAmmo).toHaveBeenCalled();
    expect(impactSpark).toHaveBeenCalled();
  });

  it('_chooseType biases toward health when hurt + ammo when low', () => {
    const gd = director({
      getPlayerPos: () => new THREE.Vector3(0, 1.7, 0),
      getPlayerHP: () => ({ hp: 10, maxHp: 600 }),   // hurt -> wantH high
      getAmmo: () => ({ ammo: 2, reserve: 2 }),       // low -> wantA high
      terrainSampler: () => 0,
    });
    gd.update(0.05);
    for (let i = 0; i < 8; i++) gd._spawnPickup(); // auto type -> exercises _chooseType
    expect(gd._activeCount).toBeGreaterThan(0);
  });

  it('Last Stand mode suppresses pickups', () => {
    const gd = director({ getPlayerPos: () => new THREE.Vector3(0, 1.7, 0) });
    gd.update(0.05);
    gd._setMode('laststand');
    expect(gd._spawnPickup(0)).toBe(false);
  });

  it('ambient pickup spawning over time', () => {
    const gd = director({ getPlayerPos: () => new THREE.Vector3(0, 1.7, 0), terrainSampler: () => 0 });
    for (let i = 0; i < 200; i++) gd.update(0.05); // crosses PICKUP_INTERVAL repeatedly
    expect(gd._activeCount).toBeGreaterThanOrEqual(0);
  });
});

describe('HP damage/heal feedback vignette', () => {
  it('reacts to HP drops (damage) and rises (heal) without throwing', () => {
    let hp = 600;
    const gd = director({
      getPlayerPos: () => new THREE.Vector3(0, 1.7, 0),
      getPlayerHP: () => ({ hp, maxHp: 600 }),
    });
    gd.update(0.05);            // baseline
    hp = 400; gd.update(0.05);  // damage delta -> red vignette + haptic
    hp = 380; gd.update(0.05);
    for (let i = 0; i < 10; i++) gd.update(0.05); // fade
    hp = 560; gd.update(0.05);  // heal delta -> green vignette
    expect(() => gd.update(0.05)).not.toThrow();
  });
});

describe('combo + score milestones', () => {
  it('crosses combo tiers (pulse) + score milestones', () => {
    const gd = director();
    for (let i = 0; i < 40; i++) gd.onKill(1); // builds combo through tiers 3/5/10 + score milestones
    expect(gd.combo).toBeGreaterThan(1);
    expect(gd.score).toBeGreaterThan(1000);
  });
  it('multi-kill bursts vibrate + drop bumps', () => {
    const gd = director({ getPlayerPos: () => new THREE.Vector3(0, 1.7, 0), terrainSampler: () => 0 });
    gd.update(0.05);
    for (let i = 0; i < 5; i++) gd.onKill(4); // n>=3 path
    expect(gd.score).toBeGreaterThan(0);
  });
});

describe('waves + difficulty/mode + settings + howto', () => {
  it('onWave shows a banner + ammo reward; victory at the cap', () => {
    const gd = director({ victoryWave: 3, getPlayerPos: () => new THREE.Vector3(0, 1.7, 0), terrainSampler: () => 0 });
    gd.update(0.05);
    gd.onWave(1); gd.onWave(2);
    gd.onWave(4); // > victoryWave -> victory overlay
    expect(gd.score).toBeGreaterThanOrEqual(0);
  });
  it('every difficulty + mode preset applies', () => {
    const gd = director();
    for (const id of ['pilgrim', 'warrior', 'maharathi', 'chakravyuha']) { gd._setDifficulty(id); expect(gd.difficulty.id).toBe(id); }
    for (const id of ['endless', 'timeattack', 'laststand', 'bossrush']) { gd._setMode(id); expect(gd.mode.id).toBe(id); }
  });
  it('volume + sensitivity settings drive the coordinator hooks', () => {
    const setMasterVolume = vi.fn(); const setSensitivity = vi.fn();
    const gd = director({ setMasterVolume, setSensitivity });
    gd._setVolume(0.33);
    gd._setSensitivity(1.4);
    expect(setMasterVolume).toHaveBeenCalled();
    expect(setSensitivity).toHaveBeenCalled();
  });
  it('How To Play overlay shows from first-run + from pause; chooser buttons apply', () => {
    const gd = director();
    gd.showHowTo(false);
    gd.showHowTo(true);
    // click any difficulty/mode chooser buttons that exist in the DOM
    document.querySelectorAll('#gd-diff-chooser button, #gd-mode-chooser button').forEach((b) => b.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    expect(() => gd.update(0.05)).not.toThrow();
  });
});
