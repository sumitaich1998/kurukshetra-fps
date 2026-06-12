import { describe, it, expect } from 'vitest';
import { AudioManager } from '../../src/engine/audio.js';
import { SynthBank } from '../../src/profile-xr/audio/index.js';

// Parameterized voices called with a spread of arg values -> distinct internal
// branches (counts, pitches, intensities, ability ids, urgency).
function paramSweep(bank) {
  for (const n of [1, 2, 3, 5, 8]) bank.playMultishot(n);
  for (const p of [0.5, 1, 1.5, 2]) bank.playCoin(p);
  for (const i of [0, 0.5, 1, 2]) bank.playTelegraph(i);
  bank.playCountdownTick(false); bank.playCountdownTick(true);
  for (const id of ['dash', 'shield', 'time', 'nova', 'heal', 'ult', 'mystery']) bank.playAbility(id);
}

// Drive the dynamic-music engine through a full calm<->combat intensity ramp with
// the boss layer toggled, advancing the clock so scheduler gates flip.
function musicSweep(bank) {
  bank.playAmbient();
  for (let v = 0; v <= 1.0001; v += 0.1) bank.setMusicIntensity(v);
  bank.playBossMusic();
  if (bank.ctx) bank.ctx.currentTime += 30;
  for (let v = 1; v >= 0; v -= 0.1) bank.setMusicIntensity(v);
  bank.stopBossMusic();
  bank.setMusicIntensity(0.6);
  if (bank.ctx) bank.ctx.currentTime += 30;
  bank.setMusicIntensity(0.0);
  bank.stopMusic();
  bank.stopAmbient();
  bank.playAmbient(); bank.stopAmbient(); // re-entrant
}

describe('flat AudioManager: music engine + parameterized voice branches', () => {
  it('parameter sweep across all parameterized voices', () => {
    const am = new AudioManager(); am.init();
    expect(() => paramSweep(am)).not.toThrow();
  });
  it('dynamic music intensity ramp + boss layer', () => {
    const am = new AudioManager(); am.init();
    expect(() => musicSweep(am)).not.toThrow();
  });
});

describe('VR SynthBank: music engine + parameterized voice branches', () => {
  it('parameter sweep', () => {
    const s = new SynthBank(); s.init();
    expect(() => paramSweep(s)).not.toThrow();
  });
  it('dynamic music intensity ramp + boss layer', () => {
    const s = new SynthBank(); s.init();
    expect(() => musicSweep(s)).not.toThrow();
  });
});
