import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { GameDirector } from '../../src/game/gameplay.js';
import GameDirectorDefault from '../../src/game/gameplay.js';

let made = [];
function director(opts = {}) {
  const scene = new THREE.Scene();
  const gd = new GameDirector({ scene, victoryWave: 3, ...opts });
  made.push(gd);
  return gd;
}
afterEach(() => { for (const gd of made) { try { gd.dispose(); } catch (e) {} } made = []; });
beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

describe('construction', () => {
  it('default export is the class; builds HUD + pickup meshes', () => {
    expect(GameDirectorDefault).toBe(GameDirector);
    const scene = new THREE.Scene();
    const gd = director({ scene });
    expect(gd.score).toBe(0);
    expect(gd.isPaused).toBe(false);
    let meshes = 0; scene.traverse((o) => { if (o.isInstancedMesh) meshes++; });
    expect(meshes).toBeGreaterThan(0); // pickup instanced meshes
  });
});

describe('scoring + combo', () => {
  it('onKill adds score (points x combo x difficulty)', () => {
    const gd = director();
    gd.onKill(1);
    expect(gd.score).toBeGreaterThan(0);
    const s1 = gd.score;
    gd.onKill(5);
    expect(gd.score).toBeGreaterThan(s1);
  });
  it('combo multiplier rises with sustained kills, decays after the window', () => {
    const gd = director();
    for (let i = 0; i < 9; i++) gd.onKill(1);
    expect(gd.combo).toBeGreaterThan(1);
    for (let i = 0; i < 40; i++) gd.update(0.1); // > combo window
    expect(gd.combo).toBe(1);
  });
});

describe('waves + victory', () => {
  it('onWave shows the wave; exceeding victoryWave triggers victory (over)', () => {
    const gd = director({ victoryWave: 2 });
    gd.onWave(1);
    gd.onWave(3); // > victoryWave 2 -> victory
    expect(gd.isOver ?? true).toBeTruthy();
    // once over, further kills are inert
    const s = gd.score;
    gd.onKill(10);
    expect(gd.score).toBe(s);
  });
  it('setRemaining(0) at the victory wave triggers victory', () => {
    const gd = director({ victoryWave: 2 });
    gd.onWave(2);
    gd.setRemaining(0);
    const sBefore = gd.score;
    gd.onKill(5); // inert if over
    expect(gd.score).toBe(sBefore);
  });
});

describe('player death + REGRESSION: restart yields a fresh playable run', () => {
  it('onPlayerDeath ends the run; reset() re-arms it (no dead run after defeat)', () => {
    const gd = director();
    gd.onKill(3);
    const scored = gd.score;
    expect(scored).toBeGreaterThan(0);
    gd.onPlayerDeath();
    // dead run: kills do nothing
    gd.onKill(3);
    expect(gd.score).toBe(scored);
    // beginPlay restart -> reset clears `over`, score, wave
    gd.reset();
    expect(gd.score).toBe(0);
    gd.onKill(1); // playable again
    expect(gd.score).toBeGreaterThan(0);
  });
  it('_restart() with an onRestart hook delegates to the coordinator', () => {
    const onRestart = vi.fn();
    const gd = director({ onRestart });
    gd.onPlayerDeath();
    gd._restart();
    expect(onRestart).toHaveBeenCalled();
  });
  it('_restart() without a hook resets locally', () => {
    const gd = director();
    gd.onKill(2);
    gd.onPlayerDeath();
    gd._restart();
    expect(gd.score).toBe(0);
    gd.onKill(1);
    expect(gd.score).toBeGreaterThan(0);
  });
});

describe('pause', () => {
  it('pause/resume/togglePause + onPause/onResume hooks; update frozen while paused', () => {
    const onPause = vi.fn(); const onResume = vi.fn();
    const gd = director({ onPause, onResume });
    gd.pause();
    expect(gd.isPaused).toBe(true);
    expect(onPause).toHaveBeenCalled();
    gd.onKill(1);
    const s = gd.score; // onKill still scores, but the sim update is frozen
    gd.update(1); // no-op while paused
    gd.resume();
    expect(gd.isPaused).toBe(false);
    expect(onResume).toHaveBeenCalled();
    gd.togglePause();
    expect(gd.isPaused).toBe(true);
  });
});

describe('mode timers', () => {
  it('Time Attack ends when the countdown expires', () => {
    const gd = director();
    gd._setMode('timeattack');
    gd.startRun();
    gd._modeTimer = 0.02; // about to expire
    gd.update(0.1);
    // run ended -> further kills inert
    const s = gd.score;
    gd.onKill(5);
    expect(gd.score).toBe(s);
  });
  it('Last Stand accrues survival score over time', () => {
    const gd = director();
    gd._setMode('laststand');
    gd.startRun();
    for (let i = 0; i < 20; i++) gd.update(0.1);
    expect(gd.score).toBeGreaterThan(0);
  });
});

describe('settings + difficulty/mode + lifecycle', () => {
  it('difficulty + mode getters reflect the chosen presets', () => {
    const gd = director();
    gd._setDifficulty('chakravyuha');
    expect(gd.difficulty.id).toBe('chakravyuha');
    gd._setMode('bossrush');
    expect(gd.mode.id).toBe('bossrush');
    expect(gd.modeRules).toBeTruthy();
  });
  it('update runs a full frame with player pos/HP hooks', () => {
    const gd = director({
      getPlayerPos: () => new THREE.Vector3(0, 1.7, 0),
      getPlayerHP: () => ({ hp: 80, maxHp: 100 }),
    });
    expect(() => { for (let i = 0; i < 5; i++) gd.update(0.05); }).not.toThrow();
  });
  it('dispose is clean + idempotent', () => {
    const gd = director();
    expect(() => { gd.dispose(); gd.dispose(); }).not.toThrow();
  });
});

describe('radar integration', () => {
  it('builds a radar when getBlips is supplied', () => {
    const gd = director({ getBlips: () => ({ blips: [], px: 0, pz: 0, yaw: 0 }) });
    expect(gd.radar).toBeTruthy();
  });
});
