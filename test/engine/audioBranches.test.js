import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { AudioManager } from '../../src/engine/audio.js';
import { SynthBank, VRAudioManager } from '../../src/profile-xr/audio/index.js';

// Sounds that go through polyphony caps and/or the rate-limit `_gate` — spamming
// them hits BOTH the "fire" and the "capped/too-soon" branches; advancing
// ctx.currentTime mid-run flips the spacing gate the other way.
const GATED = [
  'playShot', 'playRoar', 'playExplosion', 'playBeam', 'playHit',
  'playSummon', 'playSpit', 'playRelic', 'playMiniBossIntro', 'playEnemyProjectile',
  'playShockwave', 'playUltimate', 'playHealPulse',
];

function sweep(bank) {
  for (const name of GATED) {
    if (typeof bank[name] !== 'function') continue;
    for (let i = 0; i < 14; i++) bank[name](); // immediate repeats -> capped / too-soon
  }
  if (bank.ctx) bank.ctx.currentTime += 100; // jump the clock -> spacing elapsed
  for (const name of GATED) {
    if (typeof bank[name] !== 'function') continue;
    for (let i = 0; i < 4; i++) bank[name]();
  }
}

describe('flat AudioManager branch sweep', () => {
  it('init no-ops when no AudioContext exists; voices stay silent + safe', () => {
    const saved = window.AudioContext; const savedWk = window.webkitAudioContext;
    window.AudioContext = undefined; window.webkitAudioContext = undefined;
    globalThis.AudioContext = undefined;
    try {
      const am = new AudioManager();
      am.init();
      expect(am.ctx).toBeNull();
      expect(() => { am.playShot(); am.playExplosion(); am.setMasterVolume(0.5); }).not.toThrow();
    } finally {
      window.AudioContext = saved; window.webkitAudioContext = savedWk; globalThis.AudioContext = saved;
    }
  });

  it('resumes a suspended context on the next voice', () => {
    const am = new AudioManager();
    am.init();
    am.ctx.state = 'suspended';
    am.playShot();
    expect(am.ctx.resume).toHaveBeenCalled();
  });

  it('polyphony caps + spacing gates across the gated voices', () => {
    const am = new AudioManager();
    am.init();
    expect(() => sweep(am)).not.toThrow();
    expect(am._activeShots).toBeLessThanOrEqual(am._maxShots);
    expect(am._activeExplosions).toBeLessThanOrEqual(am._maxExplosions);
  });

  it('dynamic music: intensity ramp + boss layer + ambient lifecycle', () => {
    const am = new AudioManager();
    am.init();
    am.playAmbient();
    for (const v of [0, 0.25, 0.5, 0.75, 1]) am.setMusicIntensity(v);
    am.playBossMusic();
    am.setMusicIntensity(0.4);
    am.stopBossMusic();
    am.stopMusic();
    am.stopAmbient();
    am.playAmbient(); am.playAmbient(); // re-entrant ambient guard
    expect(() => am.stopAmbient()).not.toThrow();
  });

  it('setMasterVolume before init (no masterGain) is safe + clamps', () => {
    const am = new AudioManager();
    expect(() => am.setMasterVolume(2)).not.toThrow();
    expect(am._masterVolume).toBe(1);
  });
});

describe('VR SynthBank branch sweep', () => {
  it('standalone init + gated voice sweep + music', () => {
    const s = new SynthBank();
    s.init();
    expect(() => sweep(s)).not.toThrow();
    s.playAmbient();
    for (const v of [0, 0.5, 1]) s.setMusicIntensity(v);
    s.playBossMusic(); s.stopBossMusic(); s.stopMusic(); s.stopAmbient();
    expect(s._activeShots).toBeLessThanOrEqual(s._maxShots);
  });
  it('adopts an external context (VR embed path)', () => {
    const ctx = globalThis.__makeMockAudioContext();
    const master = ctx.createGain();
    const s = new SynthBank();
    s.init({ ctx, masterGain: master, compressor: ctx.createDynamicsCompressor(), resume: false });
    expect(s.ctx).toBe(ctx);
    s.playShot();
    expect(() => s.setMasterVolume(0.3)).not.toThrow();
  });
});

describe('VRAudioManager branch sweep', () => {
  let am;
  beforeEach(() => { am = new VRAudioManager({ THREE }); });

  it('muted + volume clamps drive the listener gain', () => {
    am.setMuted(true);
    expect(am._muted).toBe(true);
    am.setMuted(false);
    am.setVolume(5); expect(am._volume).toBe(1);
    am.setVolume(-1); expect(am._volume).toBe(0);
  });

  it('attachListener tolerates a null camera; getListener sets up lazily', () => {
    expect(am.attachListener(null)).toBeNull();
    expect(am.getListener()).toBeTruthy();
    const cam = new THREE.PerspectiveCamera();
    expect(am.attachListener(cam)).toBe(am.getListener());
  });

  it('spatial voice pool: more concurrent positional sounds than the pool size recycles oldest', () => {
    const pos = new THREE.Vector3(2, 1, -3);
    for (let i = 0; i < 30; i++) am.playShot(new THREE.Vector3(i, 1, -i)); // > maxVoices -> reuse branch
    expect(() => am.playAt('playExplosion', pos)).not.toThrow();
    expect(() => am.playAt('nonexistentSound', pos)).not.toThrow(); // unknown name guard
  });

  it('a play before resume() still routes through _ensure', () => {
    expect(() => am.playRoar(new THREE.Vector3())).not.toThrow();
  });
});
