/**
 * desktop/settings/settings.js — the game's settings + save facade.
 *
 * Built on the generic reactive store (./store.js), this defines the canonical
 * shape of every persisted desktop setting (graphics / audio / input) plus game
 * progression, and gives each lane a small, typed API:
 *
 *     import { settings } from './desktop/settings/index.js';
 *     settings.audio.setMaster(0.5);
 *     settings.input.getSensitivity();          // 1.0
 *     settings.graphics.subscribe('tier', applyTier);
 *
 * BRIDGING THE LEGACY KEYS
 * ------------------------
 * The pre-split build already persists several settings under flat localStorage
 * keys owned by other lanes (graphics tier, master volume, mouse sensitivity,
 * map, difficulty, mode, high score, haptics). This facade *bridges* those exact
 * keys via `store.alias()` so:
 *   - reading `settings.graphics.getTier()` returns whatever the quality lane saved
 *     in `kurukshetra.quality`, and
 *   - writing `settings.graphics.setTier('high')` writes that SAME key, so the
 *     un-migrated quality lane (which reads `kurukshetra.quality` at startup) keeps
 *     working with no changes.
 * In other words this facade is a *superset* the other lanes can adopt
 * incrementally — see INTEGRATION.md. New settings that had no home before
 * (music/SFX volume, invert-Y, FPS counter, fullscreen preference, …) are stored
 * natively in the store document under `kurukshetra.pc`.
 */

import { createStore } from './store.js';

export const SETTINGS_KEY = 'kurukshetra.pc';
export const SCHEMA_VERSION = 1;

export const QUALITY_TIERS = ['auto', 'low', 'medium', 'high', 'ultra'];

/** Legacy flat localStorage keys owned by the other lanes (bridged via aliases). */
export const LEGACY_KEYS = {
  tier: 'kurukshetra.quality',
  map: 'kurukshetra.map',
  customMapLink: 'kurukshetra.customMapLink',
  masterVolume: 'kurukshetra.masterVolume',
  sensitivity: 'kurukshetra.sensitivity',
  difficulty: 'kurukshetra.difficulty',
  mode: 'kurukshetra.mode',
  highScore: 'kurukshetra.highScore',
  haptics: 'kurukshetra.haptics',
  howtoSeen: 'kurukshetra.howtoSeen',
  progressionSave: 'kurukshetra.prog.save',
};

/**
 * Native defaults for store-owned settings (NOT bridged to a legacy key). Bridged
 * values get their fallback from each alias' `defaultValue` instead, so they are
 * intentionally absent here.
 */
export const DEFAULTS = {
  graphics: {
    fpsCounter: false,
    fullscreen: false,
  },
  audio: {
    music: 0.6,
    sfx: 1.0,
    muted: false,
  },
  input: {
    invertY: false,
    smoothing: 0.0,
    keybinds: {}, // reserved for the input lane's future remapping UI
  },
  progression: {}, // store-owned progression extras (legacy blob bridged separately)
};

// ── value codecs for the bridged raw-string keys ────────────────────────────────
const clamp01 = (n) => Math.max(0, Math.min(1, n));

const stringCodec = {
  decode: (raw) => raw,
  encode: (v) => String(v),
};
const numberCodec = (digits = 3) => ({
  decode: (raw) => { const n = parseFloat(raw); return Number.isFinite(n) ? n : undefined; },
  encode: (v) => Number(v).toFixed(digits),
});
const intCodec = {
  decode: (raw) => { const n = parseInt(raw, 10); return Number.isFinite(n) ? n : undefined; },
  encode: (v) => String(Math.round(Number(v) || 0)),
};
// Haptics: any non-'0' (incl. absent) means ON, matching the GameDirector.
const hapticsCodec = {
  decode: (raw) => raw !== '0',
  encode: (v) => (v ? '1' : '0'),
};
const boolFlagCodec = {
  decode: (raw) => raw === '1',
  encode: (v) => (v ? '1' : '0'),
};
const jsonCodec = {
  decode: (raw) => { try { return JSON.parse(raw); } catch (e) { return undefined; } },
  encode: (v) => JSON.stringify(v),
};

/**
 * Build a settings facade over a fresh (or supplied) store. Exposed as a factory
 * mostly for testing; the app uses the shared `settings` singleton below.
 */
export function createSettings({ store } = {}) {
  const s = store || createStore({
    key: SETTINGS_KEY,
    version: SCHEMA_VERSION,
    defaults: DEFAULTS,
    migrate: (doc /* , fromVersion */) => doc, // no migrations yet; placeholder
  });

  // Bridge the legacy flat keys onto canonical store paths.
  s.alias('graphics.tier', { key: LEGACY_KEYS.tier, ...stringCodec, defaultValue: 'ultra' });
  s.alias('graphics.map', { key: LEGACY_KEYS.map, ...stringCodec, defaultValue: 'kurukshetra' });
  s.alias('audio.master', { key: LEGACY_KEYS.masterVolume, ...numberCodec(3), defaultValue: 0.8 });
  s.alias('input.sensitivity', { key: LEGACY_KEYS.sensitivity, ...numberCodec(3), defaultValue: 1.0 });
  s.alias('input.haptics', { key: LEGACY_KEYS.haptics, ...hapticsCodec, defaultValue: true });
  s.alias('game.difficulty', { key: LEGACY_KEYS.difficulty, ...stringCodec, defaultValue: 'pilgrim' });
  s.alias('game.mode', { key: LEGACY_KEYS.mode, ...stringCodec, defaultValue: 'endless' });
  s.alias('game.highScore', { key: LEGACY_KEYS.highScore, ...intCodec, defaultValue: 0 });
  s.alias('game.customMapLink', { key: LEGACY_KEYS.customMapLink, ...stringCodec, defaultValue: '' });
  s.alias('game.howtoSeen', { key: LEGACY_KEYS.howtoSeen, ...boolFlagCodec, defaultValue: false });
  // Full progression blob — exposed read/write for save backup + restore only.
  s.alias('saves.progression', { key: LEGACY_KEYS.progressionSave, ...jsonCodec, defaultValue: null });

  // Helper: namespaced subscribe — sub('master', cb) or sub(cb) for the namespace.
  const nsSubscribe = (prefix) => (sub, cb) => {
    if (typeof sub === 'function') { cb = sub; return s.subscribe(prefix, cb); }
    return s.subscribe(`${prefix}.${sub}`, cb);
  };

  const graphics = {
    getTier: () => s.get('graphics.tier', 'ultra'),
    setTier: (t) => { if (QUALITY_TIERS.includes(t)) s.set('graphics.tier', t); return graphics; },
    getMap: () => s.get('graphics.map', 'kurukshetra'),
    setMap: (m) => { if (m) s.set('graphics.map', String(m)); return graphics; },
    getFpsCounter: () => !!s.get('graphics.fpsCounter', false),
    setFpsCounter: (on) => { s.set('graphics.fpsCounter', !!on); return graphics; },
    getFullscreen: () => !!s.get('graphics.fullscreen', false),
    setFullscreen: (on) => { s.set('graphics.fullscreen', !!on); return graphics; },
    subscribe: nsSubscribe('graphics'),
  };

  const audio = {
    getMaster: () => s.get('audio.master', 0.8),
    setMaster: (v) => { s.set('audio.master', clamp01(Number(v) || 0)); return audio; },
    getMusic: () => s.get('audio.music', 0.6),
    setMusic: (v) => { s.set('audio.music', clamp01(Number(v) || 0)); return audio; },
    getSfx: () => s.get('audio.sfx', 1.0),
    setSfx: (v) => { s.set('audio.sfx', clamp01(Number(v) || 0)); return audio; },
    getMuted: () => !!s.get('audio.muted', false),
    setMuted: (on) => { s.set('audio.muted', !!on); return audio; },
    subscribe: nsSubscribe('audio'),
  };

  const input = {
    getSensitivity: () => s.get('input.sensitivity', 1.0),
    setSensitivity: (m) => { const n = Number(m); if (Number.isFinite(n) && n > 0) s.set('input.sensitivity', n); return input; },
    getInvertY: () => !!s.get('input.invertY', false),
    setInvertY: (on) => { s.set('input.invertY', !!on); return input; },
    getSmoothing: () => s.get('input.smoothing', 0.0),
    setSmoothing: (v) => { s.set('input.smoothing', clamp01(Number(v) || 0)); return input; },
    getHaptics: () => !!s.get('input.haptics', true),
    setHaptics: (on) => { s.set('input.haptics', !!on); return input; },
    getKeybinds: () => s.get('input.keybinds', {}),
    setKeybind: (action, code) => { s.set(`input.keybinds.${action}`, code); return input; },
    subscribe: nsSubscribe('input'),
  };

  const game = {
    getDifficulty: () => s.get('game.difficulty', 'pilgrim'),
    setDifficulty: (id) => { if (id) s.set('game.difficulty', String(id)); return game; },
    getMode: () => s.get('game.mode', 'endless'),
    setMode: (id) => { if (id) s.set('game.mode', String(id)); return game; },
    getHighScore: () => s.get('game.highScore', 0),
    setHighScore: (n) => { s.set('game.highScore', Math.max(0, Math.round(Number(n) || 0))); return game; },
    getCustomMapLink: () => s.get('game.customMapLink', ''),
    setCustomMapLink: (v) => { s.set('game.customMapLink', String(v || '')); return game; },
    getHowtoSeen: () => !!s.get('game.howtoSeen', false),
    setHowtoSeen: (on) => { s.set('game.howtoSeen', !!on); return game; },
    subscribe: nsSubscribe('game'),
  };

  const progression = {
    get: (key, fb) => (key == null ? s.get('progression', {}) : s.get(`progression.${key}`, fb)),
    set: (key, value) => { s.set(`progression.${key}`, value); return progression; },
    update: (key, fn, fb) => { s.update(`progression.${key}`, fn, fb); return progression; },
    /** Decoded copy of the legacy GameDirector/Progression save blob (or null). */
    getLegacySave: () => s.get('saves.progression', null),
    subscribe: nsSubscribe('progression'),
  };

  const backup = {
    /** Full settings + save snapshot as a JSON string (great for "export save"). */
    export: (pretty = true) => s.export(pretty),
    /** Restore a previously exported snapshot. `{ merge }` defaults to true. */
    import: (data, opts) => s.import(data, opts),
  };

  return {
    store: s,
    // generic passthrough
    get: s.get, set: s.set, update: s.update, subscribe: s.subscribe, reset: s.reset,
    snapshot: s.snapshot, flush: s.flush,
    get persistent() { return s.persistent; },
    // namespaced
    graphics, audio, input, game, progression, backup,
  };
}

/** Shared singleton used across the app. */
export const settings = createSettings();

export default settings;
