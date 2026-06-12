import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { Weapon } from '../../src/engine/weapon.js';
import { createWeapon, ARSENAL } from '../../src/profile-xr/engine/weapon.js';
import { DinosaurHorde } from '../../src/entities/dinosaurs.js';
import { AlienInvasion } from '../../src/entities/aliens.js';
import { RobotLegion } from '../../src/entities/robots.js';
import { DinosaurHorde as VRDino } from '../../src/profile-xr/entities/dinosaurs.js';
import { AlienInvasion as VRAlien } from '../../src/profile-xr/entities/aliens.js';
import { RobotLegion as VRRobot } from '../../src/profile-xr/entities/robots.js';
import { WaveDirector } from '../../src/profile-xr/systems/waves.js';
import { InputConfig, ACTIONS } from '../../src/desktop/inputConfig.js';
import { Progression, PERKS } from '../../src/profile-xr/systems/progression.js';
import { qualityManager as flatQM } from '../../src/engine/quality.js';
import { qualityManager as vrQM } from '../../src/profile-xr/engine/quality.js';

const terrain = () => 0;
const audioMock = () => new Proxy({}, { get: () => vi.fn() });
const WEAPONS = ['astra', 'chakra', 'trishula', 'gandiva', 'agneya', 'vajra'];

let made = [];
afterEach(() => { for (const m of made) { try { m.dispose && m.dispose(); } catch (e) {} } made = []; });
function track(x) { made.push(x); return x; }

function flatFaction(name) {
  const scene = new THREE.Scene();
  if (name === 'dino') return track(new DinosaurHorde(scene, { terrainSampler: terrain, count: 6, seed: 1, worldHalfSize: 60 }));
  if (name === 'alien') return track(new AlienInvasion(scene, { terrainSampler: terrain, gruntCount: 6, shipCount: 1, seed: 2, worldHalfSize: 60 }));
  return track(new RobotLegion(scene, { terrainSampler: terrain, count: 6, seed: 3, worldHalfSize: 60 }));
}
function vrFaction(name) {
  const scene = new THREE.Scene();
  if (name === 'dino') return track(new VRDino(scene, { terrainSampler: terrain, count: 6, seed: 1, worldHalfSize: 60 }));
  if (name === 'alien') return track(new VRAlien(scene, { terrainSampler: terrain, gruntCount: 6, shipCount: 1, seed: 2, worldHalfSize: 60 }));
  return track(new VRRobot(scene, { terrainSampler: terrain, count: 6, seed: 3, worldHalfSize: 60 }));
}

// ── Damage matrix: every astra behavior vs every enemy faction lands a hit ──
describe('damage matrix (flat): weapon x faction', () => {
  beforeEach(() => flatQM.setTier('medium', { silent: true }));
  for (const wid of WEAPONS) {
    for (const fac of ['dino', 'alien', 'robot']) {
      it(`${wid} damages a ${fac}`, () => {
        const faction = flatFaction(fac);
        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(72, 1, 0.1, 1000); scene.add(camera);
        const weapon = track(new Weapon(camera, scene, { audio: audioMock() }));
        weapon.setWeapon(wid);
        const t = faction.getTargets().find((x) => x.alive);
        const tp = t.position.clone();
        camera.position.set(tp.x, tp.y, tp.z + 8); // 8u behind the foe, looking -Z
        camera.quaternion.identity();
        const actor = t._actor || t._entity; // dino/robot use _actor; alien uses _entity
        const hp0 = actor.hp;
        for (let i = 0; i < 8; i++) { weapon._cooldown = 0; weapon.fire([t]); }
        expect(actor.hp).toBeLessThan(hp0);
      });
    }
  }
});

describe('damage matrix (VR): weapon x faction', () => {
  beforeEach(() => vrQM.setTier('medium', { silent: true }));
  for (const wid of WEAPONS) {
    for (const fac of ['dino', 'alien', 'robot']) {
      it(`${wid} damages a ${fac}`, () => {
        const faction = vrFaction(fac);
        const t = faction.getTargets().find((x) => x.alive);
        const weapon = createWeapon({ getTargets: () => [t], onHaptic: vi.fn() });
        weapon.setWeapon(ARSENAL.findIndex((a) => a.id === wid));
        const tp = t.position.clone();
        const controller = new THREE.Object3D();
        controller.position.set(tp.x, tp.y, tp.z + 8);
        controller.updateMatrixWorld(true);
        const actor = t._actor || t._entity;
        const hp0 = actor.hp;
        for (let i = 0; i < 10; i++) { weapon.update(1); weapon.fire(controller); }
        expect(actor.hp).toBeLessThan(hp0);
      });
    }
  }
});

// ── Wave spawn-plan table: counts scale monotonically with the wave number ──
describe('WaveDirector spawn-plan table (waves 1..20)', () => {
  const w = new WaveDirector({ persistHighScore: false });
  let prevReinforce = -1;
  for (let wave = 1; wave <= 20; wave++) {
    it(`wave ${wave} yields a valid, totaled plan`, () => {
      const p = w.spawnPlanFor(wave);
      expect(p.wave).toBe(wave);
      expect(p.total).toBe(p.dino + p.alienGrunt + p.alienShip + p.robot);
      expect(p.total).toBeGreaterThan(0);
      if (wave >= 2) {
        // reinforcement waves grow with the wave number
        if (prevReinforce >= 0) expect(p.dino).toBeGreaterThanOrEqual(prevReinforce);
        prevReinforce = p.dino;
      }
    });
  }
});

// ── Input-binding matrix: every declared action has defaults + a label ──
describe('input binding matrix (every action)', () => {
  const cfg = new InputConfig();
  for (const action of ACTIONS) {
    it(`${action.id} has its default binding + a human label`, () => {
      expect(cfg.getBinding(action.id)).toEqual(action.defaultKeys.slice());
      for (const code of action.defaultKeys) {
        expect(typeof InputConfig.labelForCode(code)).toBe('string');
      }
      expect(cfg.getAction(action.id).id).toBe(action.id);
    });
  }
});

// ── Perk fold matrix: every perk folds into exactly its modifier ──
describe('progression perk fold matrix (every perk)', () => {
  for (const perk of PERKS) {
    it(`${perk.id} -> modifier ${perk.mod}`, () => {
      const p = new Progression({ startCurrency: 0 });
      p._perks[perk.id] = 2;
      p._recompute();
      const m = p.getModifiers();
      const v = perk.step * 2;
      let expected;
      switch (perk.kind) {
        case 'mul': expected = 1 + v; break;
        case 'mul_inv': expected = 1 / (1 + v); break;
        case 'add': expected = v; break;
        case 'add_cap': expected = Math.min(perk.cap, v); break;
        case 'regen': expected = v; break;
        default: expected = v;
      }
      expect(m[perk.mod]).toBeCloseTo(expected, 6);
    });
  }
});
