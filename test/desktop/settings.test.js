import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createSettings, createStore, DEFAULTS, LEGACY_KEYS, QUALITY_TIERS, SETTINGS_KEY } from '../../src/desktop/settings/index.js';
import settingsSingleton, { initSettings } from '../../src/desktop/settings/index.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

function settings() {
  return createSettings({ store: createStore({ key: SETTINGS_KEY, version: 1, defaults: DEFAULTS, writeDelay: 0 }) });
}

describe('module surface', () => {
  it('exports the facade, constants + initSettings', () => {
    expect(QUALITY_TIERS).toContain('ultra');
    expect(LEGACY_KEYS.tier).toBe('kurukshetra.quality');
    expect(initSettings()).toBe(settingsSingleton);
  });
});

describe('graphics namespace (bridged tier)', () => {
  it('getTier defaults to ultra; setTier writes the legacy key', () => {
    const s = settings();
    expect(s.graphics.getTier()).toBe('ultra');
    s.graphics.setTier('high');
    expect(localStorage.getItem('kurukshetra.quality')).toBe('high');
    expect(s.graphics.getTier()).toBe('high');
    s.graphics.setTier('bogus'); // invalid -> ignored
    expect(s.graphics.getTier()).toBe('high');
  });
  it('fps counter + fullscreen flags (store-owned)', () => {
    const s = settings();
    s.graphics.setFpsCounter(true);
    expect(s.graphics.getFpsCounter()).toBe(true);
    s.graphics.setFullscreen(true);
    expect(s.graphics.getFullscreen()).toBe(true);
  });
  it('namespaced subscribe fires on a graphics change', () => {
    const s = settings();
    const cb = vi.fn();
    s.graphics.subscribe('fpsCounter', cb);
    s.graphics.setFpsCounter(true);
    expect(cb).toHaveBeenCalled();
  });
});

describe('audio namespace', () => {
  it('master is bridged; music/sfx/muted are store-owned; values clamp', () => {
    const s = settings();
    expect(s.audio.getMaster()).toBe(0.8);
    s.audio.setMaster(2);
    expect(s.audio.getMaster()).toBe(1);
    expect(localStorage.getItem('kurukshetra.masterVolume')).toBeTruthy();
    s.audio.setMusic(0.3); expect(s.audio.getMusic()).toBe(0.3);
    s.audio.setSfx(0.5); expect(s.audio.getSfx()).toBe(0.5);
    s.audio.setMuted(true); expect(s.audio.getMuted()).toBe(true);
  });
});

describe('input namespace', () => {
  it('sensitivity (bridged) + invertY/smoothing/haptics/keybinds', () => {
    const s = settings();
    expect(s.input.getSensitivity()).toBe(1.0);
    s.input.setSensitivity(1.5);
    expect(s.input.getSensitivity()).toBe(1.5);
    s.input.setSensitivity(-3); // invalid -> ignored
    expect(s.input.getSensitivity()).toBe(1.5);
    s.input.setInvertY(true); expect(s.input.getInvertY()).toBe(true);
    s.input.setSmoothing(2); expect(s.input.getSmoothing()).toBe(1); // clamped
    s.input.setHaptics(false); expect(s.input.getHaptics()).toBe(false);
    s.input.setKeybind('fire', 'KeyF');
    expect(s.input.getKeybinds().fire).toBe('KeyF');
  });
});

describe('game namespace (all bridged to legacy keys)', () => {
  it('difficulty / mode / highScore / customMapLink / howtoSeen', () => {
    const s = settings();
    expect(s.game.getDifficulty()).toBe('pilgrim');
    s.game.setDifficulty('maharathi');
    expect(localStorage.getItem('kurukshetra.difficulty')).toBe('maharathi');
    s.game.setMode('bossrush');
    expect(localStorage.getItem('kurukshetra.mode')).toBe('bossrush');
    s.game.setHighScore(1234.6);
    expect(s.game.getHighScore()).toBe(1235);
    s.game.setCustomMapLink('http://x');
    expect(s.game.getCustomMapLink()).toBe('http://x');
    s.game.setHowtoSeen(true);
    expect(s.game.getHowtoSeen()).toBe(true);
  });
});

describe('progression + backup', () => {
  it('progression get/set/update + legacy save read', () => {
    const s = settings();
    s.progression.set('kills', 5);
    expect(s.progression.get('kills')).toBe(5);
    s.progression.update('kills', (n) => n + 1);
    expect(s.progression.get('kills')).toBe(6);
    localStorage.setItem('kurukshetra.prog.save', JSON.stringify({ level: 4 }));
    expect(s.progression.getLegacySave()).toEqual({ level: 4 });
  });
  it('export -> import round-trips through the facade', () => {
    const s = settings();
    s.audio.setMaster(0.42);
    const json = s.backup.export();
    const s2 = settings();
    expect(s2.backup.import(json)).toBe(true);
    expect(s2.audio.getMaster()).toBeCloseTo(0.42, 3);
  });
  it('generic passthrough + persistent flag', () => {
    const s = settings();
    s.set('x.y', 1); expect(s.get('x.y')).toBe(1);
    expect(typeof s.persistent).toBe('boolean');
    expect(() => s.flush()).not.toThrow();
  });
});
