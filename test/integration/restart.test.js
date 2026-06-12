import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GameDirector } from '../../src/game/gameplay.js';
import { createMetaSystems } from '../../src/profile-xr/systems/index.js';
import { WaveDirector } from '../../src/profile-xr/systems/waves.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

describe('flat: defeat -> beginPlay restart (no dead run)', () => {
  it('GameDirector resets to a fresh, scoring run after a defeat', () => {
    const gd = new GameDirector({ scene: new THREE.Scene(), victoryWave: 3 });
    gd.onKill(5);
    expect(gd.score).toBeGreaterThan(0);
    gd.onPlayerDeath();
    gd.onKill(5); // dead run: no score
    const dead = gd.score;
    gd.reset(); // beginPlay
    expect(gd.score).toBe(0);
    gd.onKill(1);
    expect(gd.score).toBeGreaterThan(0);
    gd.dispose();
  });
});

describe('VR: defeat/victory -> reset + start (WaveDirector recovery)', () => {
  it('a defeated director plays again after reset()+start()', () => {
    const w = new WaveDirector({ persistHighScore: false });
    w.start();
    w.onPlayerDeath();
    expect(w.isOver).toBe(true);
    // beginPlay: must reset first (start() alone is inert while over/started)
    w.reset();
    w.start();
    expect(w.isOver).toBe(false);
    expect(w.wave).toBe(1);
    expect(w.started).toBe(true);
    w.dispose();
  });

  it('a VICTORY run also recovers via reset()+start()', () => {
    const w = new WaveDirector({ victoryWave: 1, persistHighScore: false });
    w.start();      // wave 1
    w.advanceWave(); // wave 2 > victoryWave 1 -> victory
    expect(w.isOver).toBe(true);
    w.reset();
    w.start();
    expect(w.isOver).toBe(false);
    expect(w.wave).toBe(1);
    w.dispose();
  });

  it('meta systems: kill credits both lanes; run restarts cleanly', () => {
    const meta = createMetaSystems({});
    meta.waves.start();
    meta.onKill({ kind: 'dino', count: 2 });
    expect(meta.waves.score).toBeGreaterThan(0);
    meta.waves.onPlayerDeath();
    expect(meta.waves.isOver).toBe(true);
    meta.waves.reset();
    meta.waves.start();
    expect(meta.waves.wave).toBe(1);
    expect(meta.waves.isOver).toBe(false);
    meta.dispose();
  });
});
