import { describe, it, expect, beforeEach, vi } from 'vitest';
import { WaveDirector } from '../../src/profile-xr/systems/waves.js';
import { DifficultyManager, DIFFICULTIES, MODES } from '../../src/profile-xr/systems/difficulty.js';
import { Progression } from '../../src/profile-xr/systems/progression.js';
import { createMetaSystems, PERKS, ACHIEVEMENTS, COIN_GLYPH } from '../../src/profile-xr/systems/index.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

// ---------------------------------------------------------------- WaveDirector
describe('WaveDirector', () => {
  it('start() begins the run at wave 1 and requests the first spawn plan', () => {
    const onRequestSpawn = vi.fn(); const onWave = vi.fn();
    const w = new WaveDirector({ onRequestSpawn, onWave, persistHighScore: false });
    w.start();
    expect(w.wave).toBe(1);
    expect(w.started).toBe(true);
    expect(onRequestSpawn).toHaveBeenCalledTimes(1);
    expect(onWave).toHaveBeenCalledWith({ wave: 1 });
    w.start(); // idempotent
    expect(w.wave).toBe(1);
  });

  it('spawnPlanFor wave 1 uses FIRST_WAVE; reinforcement waves scale with wave number', () => {
    const w = new WaveDirector({ persistHighScore: false });
    const p1 = w.spawnPlanFor(1);
    const p2 = w.spawnPlanFor(2);
    const p5 = w.spawnPlanFor(5);
    expect(p1.total).toBe(p1.dino + p1.alienGrunt + p1.alienShip + p1.robot);
    // reinforcement counts grow with the wave number
    expect(p5.dino).toBeGreaterThan(p2.dino);
    expect(p5.total).toBeGreaterThan(p2.total);
  });

  it('setRemaining(0) mid-run advances the wave + awards the cleared one', () => {
    const onWaveCleared = vi.fn();
    const w = new WaveDirector({ onWaveCleared, persistHighScore: false });
    w.start();                 // wave 1
    w.setRemaining(0);         // clear -> wave 2, award wave 1
    expect(w.wave).toBe(2);
    expect(onWaveCleared).toHaveBeenCalledWith(1);
  });

  it('scoring + combo multiplier + milestone fire', () => {
    const onScore = vi.fn(); const onCombo = vi.fn(); const onMilestone = vi.fn();
    const w = new WaveDirector({ onScore, onCombo, onMilestone, persistHighScore: false });
    w.start();
    for (let i = 0; i < 30; i++) w.onKill(1);   // builds the combo + crosses milestones
    expect(w.score).toBeGreaterThan(0);
    expect(onScore).toHaveBeenCalled();
    expect(onCombo).toHaveBeenCalled();
    expect(onMilestone).toHaveBeenCalled();
    expect(w.comboMult).toBeGreaterThan(1);
  });

  it('combo resets after the combo window lapses', () => {
    const w = new WaveDirector({ persistHighScore: false });
    w.start();
    w.onKill(6);
    expect(w.comboMult).toBeGreaterThan(1);
    for (let i = 0; i < 40; i++) w.update(0.1); // > COMBO_WINDOW (3s)
    expect(w.comboMult).toBe(1);
  });

  it('Time Attack ends with timeUp when the clock runs out', () => {
    const onTimeUp = vi.fn();
    const w = new WaveDirector({ onTimeUp, persistHighScore: false });
    w.setModeRules({ id: 'timeattack', timed: true, timeLimit: 1 });
    w.start();
    for (let i = 0; i < 20; i++) w.update(0.1); // 2s > 1s limit
    expect(onTimeUp).toHaveBeenCalled();
    expect(w.isOver).toBe(true);
  });

  it('Last Stand accrues survival score over time', () => {
    const w = new WaveDirector({ persistHighScore: false });
    w.setModeRules({ id: 'laststand' });
    w.start();
    for (let i = 0; i < 20; i++) w.update(0.1);
    expect(w.score).toBeGreaterThan(0);
  });

  it('victoryWave triggers a victory after clearing it', () => {
    const onVictory = vi.fn();
    const w = new WaveDirector({ victoryWave: 2, onVictory, persistHighScore: false });
    w.start();          // wave 1
    w.advanceWave();    // wave 2
    w.advanceWave();    // wave 3 > 2 -> victory
    expect(onVictory).toHaveBeenCalled();
    expect(w.isOver).toBe(true);
  });

  it('persists the high score across instances', () => {
    const a = new WaveDirector({});
    a.start();
    for (let i = 0; i < 5; i++) a.onKill(1);
    const hs = a.highScore;
    expect(hs).toBeGreaterThan(0);
    const b = new WaveDirector({});
    expect(b.highScore).toBe(hs);
  });

  it('REGRESSION: a defeated (over) director resets + starts cleanly on beginPlay', () => {
    const onRequestSpawn = vi.fn();
    const w = new WaveDirector({ onRequestSpawn, persistHighScore: false });
    w.start();
    w.advanceWave(); w.advanceWave();        // progress a few waves
    w.onPlayerDeath();                        // defeat
    expect(w.isOver).toBe(true);
    // start() alone must NOT revive a finished run (still over / still started)
    w.start();
    expect(w.isOver).toBe(true);
    // advanceWave is inert while over -> no dead run
    const wave0 = w.wave;
    w.advanceWave();
    expect(w.wave).toBe(wave0);
    // beginPlay = reset() THEN start() -> a fresh run at wave 1
    w.reset();
    expect(w.isOver).toBe(false);
    expect(w.started).toBe(false);
    w.start();
    expect(w.wave).toBe(1);
    expect(w.isOver).toBe(false);
    expect(w.started).toBe(true);
  });

  it('getState returns a live snapshot; dispose halts updates', () => {
    const w = new WaveDirector({ persistHighScore: false });
    w.start();
    const s = w.getState();
    expect(s.wave).toBe(1);
    expect(s.started).toBe(true);
    expect(s.over).toBe(false);
    w.dispose();
    w.update(1);
    expect(w.getState().runClock).toBe(0);
  });
});

// ------------------------------------------------------------ DifficultyManager
describe('DifficultyManager', () => {
  it('exposes 4 difficulties + 4 modes and notifies on construction', () => {
    const onDifficultyChange = vi.fn(); const onModeChange = vi.fn();
    const d = new DifficultyManager({ onDifficultyChange, onModeChange, persist: false });
    expect(DIFFICULTIES.length).toBe(4);
    expect(MODES.length).toBe(4);
    expect(d.listDifficulties().length).toBe(4);
    expect(onDifficultyChange).toHaveBeenCalled();
    expect(onModeChange).toHaveBeenCalled();
    expect(d.difficulty.id).toBe('pilgrim');
  });
  it('setDifficulty / setMode update + persist + notify', () => {
    const onDifficultyChange = vi.fn(); const onModeChange = vi.fn();
    const d = new DifficultyManager({ onDifficultyChange, onModeChange });
    d.setDifficulty('chakravyuha');
    expect(d.difficulty.id).toBe('chakravyuha');
    expect(localStorage.getItem('kurukshetra.difficulty')).toBe('chakravyuha');
    d.setMode('laststand');
    expect(d.mode.id).toBe('laststand');
    const r = d.modeRules;
    expect(r.oneLife).toBe(true);
    expect(r.pickupsEnabled).toBe(false);
    expect(r.enemyHpMul).toBeCloseTo(1.35, 5);
  });
  it('modeRules per mode', () => {
    const d = new DifficultyManager({ persist: false });
    d.setMode('bossrush');
    expect(d.modeRules.bossChanceMul).toBe(3.0);
    d.setMode('timeattack');
    expect(d.modeRules.timed).toBe(true);
    expect(d.modeRules.timeLimit).toBeGreaterThan(0);
    d.setMode('endless');
    expect(d.modeRules.timed).toBe(false);
  });
  it('unknown ids are ignored; reset restores defaults', () => {
    const d = new DifficultyManager({ persist: false });
    d.setDifficulty('nope');
    expect(d.difficulty.id).toBe('pilgrim');
    d.setDifficulty('maharathi'); d.setMode('bossrush');
    d.reset();
    expect(d.difficulty.id).toBe('pilgrim');
    expect(d.mode.id).toBe('endless');
  });
  it('loads a persisted choice on construction', () => {
    localStorage.setItem('kurukshetra.difficulty', 'warrior');
    const d = new DifficultyManager({});
    expect(d.difficulty.id).toBe('warrior');
  });
});

// --------------------------------------------------------------- XR Progression
describe('XR Progression (headless)', () => {
  it('default export-less class: onKill awards currency + XP, tracks kills', () => {
    const p = new Progression({});
    const c0 = p.currency;
    p.onKill({ kind: 'dino' });
    expect(p.currency).toBeGreaterThan(c0);
    expect(p.xp).toBeGreaterThan(0);
    p.dispose();
  });
  it('getModifiers returns the SAME stable object across calls', () => {
    const p = new Progression({});
    expect(p.getModifiers()).toBe(p.getModifiers());
  });
  it('buyPerk returns a result object and folds into modifiers', () => {
    const p = new Progression({ startCurrency: 100000 });
    const r = p.buyPerk('dmg');
    expect(r.ok).toBe(true);
    expect(p.getModifiers().dmgMul).toBeCloseTo(1.1, 5);
    expect(p.buyPerk('ghost').reason).toBe('unknown');
    p.dispose();
    localStorage.clear(); // avoid the just-saved blob bleeding into the next instance
    const broke = new Progression({ startCurrency: 0 });
    expect(broke.buyPerk('dmg').reason).toBe('poor');
  });
  it('onWaveCleared returns a {wave,coin,xp} reward summary', () => {
    const p = new Progression({});
    const r = p.onWaveCleared(3);
    expect(r.wave).toBe(3);
    expect(r.coin).toBeGreaterThan(0);
    expect(r.xp).toBeGreaterThan(0);
  });
  it('update regenerates HP when the regen perk is owned', () => {
    const heal = vi.fn();
    const p = new Progression({ healPlayer: heal, getPlayerHP: () => ({ hp: 1, maxHp: 100 }) });
    p._perks.regen = 5; p._recompute(); p._maxHpCache = 100;
    p.update(0.5);
    expect(heal).toHaveBeenCalled();
  });
  it('persistence round-trips + reset wipes it', () => {
    const p = new Progression({ startCurrency: 50 });
    p._currency = 1234; p._perks.hp = 2; p._save();
    const p2 = new Progression({ startCurrency: 50 });
    expect(p2.currency).toBe(1234);
    expect(p2._perks.hp).toBe(2);
    p2.reset();
    expect(p2.currency).toBe(50);
  });
  it('exports PERKS / ACHIEVEMENTS / COIN_GLYPH', () => {
    expect(PERKS.length).toBeGreaterThan(5);
    expect(ACHIEVEMENTS.length).toBeGreaterThan(5);
    expect(typeof COIN_GLYPH).toBe('string');
  });
});

// ------------------------------------------------------------- createMetaSystems
describe('createMetaSystems wiring', () => {
  it('constructs all three systems + wires onKill to both progression and waves', () => {
    const onRequestSpawn = vi.fn();
    const meta = createMetaSystems({ onRequestSpawn });
    expect(meta.progression).toBeTruthy();
    expect(meta.difficulty).toBeTruthy();
    expect(meta.waves).toBeTruthy();
    meta.waves.start();
    const score0 = meta.waves.score;
    const cur0 = meta.progression.currency;
    meta.onKill({ kind: 'dino', count: 2 });
    expect(meta.waves.score).toBeGreaterThan(score0);
    expect(meta.progression.currency).toBeGreaterThan(cur0);
    meta.dispose();
  });
  it('difficulty change feeds the wave score multiplier', () => {
    const meta = createMetaSystems({});
    meta.waves.start();
    meta.difficulty.setDifficulty('chakravyuha'); // scoreMul 2.25
    meta.onKill(1);
    const hardScore = meta.waves.score;
    meta.dispose();
    const meta2 = createMetaSystems({});
    meta2.waves.start();
    meta2.difficulty.setDifficulty('warrior'); // scoreMul 1.0
    meta2.onKill(1);
    expect(hardScore).toBeGreaterThan(meta2.waves.score);
    meta2.dispose();
  });
  it('a wave clear awards progression BEFORE the UI callback', () => {
    const order = [];
    const meta = createMetaSystems({
      onWaveCleared: () => order.push('ui'),
      onProgressionWaveReward: () => order.push('reward'),
    });
    meta.waves.start();        // wave 1
    meta.waves.setRemaining(0); // clear wave 1
    expect(order[0]).toBe('reward');
    expect(order).toContain('ui');
    meta.dispose();
  });
  it('meta.update ticks both progression + waves', () => {
    const meta = createMetaSystems({});
    meta.waves.start();
    expect(() => meta.update(0.1)).not.toThrow();
    meta.dispose();
  });
});
