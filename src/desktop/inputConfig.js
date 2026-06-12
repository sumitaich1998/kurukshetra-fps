/**
 * desktop/inputConfig.js — the data-driven, rebindable input config store.
 *
 * This is the SINGLE SOURCE OF TRUTH for the desktop (keyboard+mouse+gamepad)
 * input scheme: the key bindings, mouse look settings (sensitivity / invert-Y /
 * smoothing), the aim-down-sights ↔ charge policy, and the gamepad mapping.
 *
 * It is a pure data + tiny-API module with NO Three.js / DOM dependency and no
 * side effects on import (it never auto-reads/writes localStorage). The live
 * input wiring (src/desktop/input.js) READS this store and reacts to changes via
 * subscribe(); the Settings UI lane and the persistence lane WRITE to it.
 *
 * ───────────────────────────────────────────────────────────────────────────
 * INTEGRATION (for the UI lane: src/desktop/ui/*, and the persistence lane)
 * ───────────────────────────────────────────────────────────────────────────
 *   import inputConfig, { ACTIONS, STORAGE_KEY } from '../inputConfig.js';
 *
 *   // Look / mouse settings (each setter is live; input.js applies instantly):
 *   inputConfig.setSensitivity(1.4);        // multiplier of the engine base
 *   inputConfig.setInvertY(true);
 *   inputConfig.setSmoothing(0.5);          // 0 = raw, 1 = max smoothing
 *   inputConfig.setAdsSensitivity(0.55);    // sensitivity multiplier while ADS
 *   inputConfig.setAdsMode('auto');         // 'auto' | 'ads' | 'charge'
 *
 *   // Rebinding (build a remap screen from ACTIONS, then drive these):
 *   inputConfig.getActions();               // metadata for every action
 *   inputConfig.getBinding('weapon1');      // -> ['Digit1','Numpad1']
 *   inputConfig.setBinding('fireMode', ['KeyB']);
 *   inputConfig.findConflicts();            // { code: [actionId, ...] } for warnings
 *   inputConfig.resetBinding('fireMode');
 *   inputConfig.resetAll();
 *
 *   // React to external changes (e.g. to keep the menu in sync):
 *   const off = inputConfig.subscribe(() => repaintMenu());
 *
 *   // Persistence lane (own the WHEN; this module owns the WHAT):
 *   inputConfig.load(JSON.parse(saved));    // or inputConfig.loadFromStorage()
 *   const json = inputConfig.toJSON();      // or inputConfig.saveToStorage()
 *
 * NOTE on key codes: bindings use KeyboardEvent.code values ('KeyW', 'Digit1',
 * 'ArrowUp', 'Space', 'ShiftLeft', ...). Mouse buttons use 'Mouse0' (left),
 * 'Mouse1' (middle), 'Mouse2' (right). These strings are display-agnostic; use
 * labelForCode() for a friendly label in the UI.
 *
 * NOTE on ownership: not every action is *executed* by input.js. The `owner`
 * field says which lane consumes a binding:
 *   - 'input'   : fully handled live by src/desktop/input.js (rebindable now).
 *   - 'shared'  : engine has a hardwired default key AND input.js also proxies
 *                 any extra bound keys (jump/reload). Rebinding ADDS keys; the
 *                 engine default cannot be removed from this lane.
 *   - 'engine'  : owned by src/engine/fpsController.js (move / sprint / left-
 *                 click fire). Declared here as the source of truth; to make
 *                 these rebindable the controller must read this store (see the
 *                 INTEGRATION block in src/desktop/input.js).
 *   - 'ability' : owned by src/game/abilities.js, which already accepts a
 *                 `keys` override — pass inputConfig.getAbilityKeys() to it.
 *   - 'system'  : owned by the gameplay director (pause). Declared for the UI.
 */

export const STORAGE_KEY = 'kurukshetra.input.config';
export const CONFIG_VERSION = 1;

// Every rebindable / declarable action. defaultKeys are KeyboardEvent.code or
// 'Mouse<button>' strings. `hold` actions act on press+release (aim/sprint).
export const ACTIONS = [
  // ---- Movement (engine-owned) ----
  { id: 'moveForward', label: 'Move forward', category: 'Movement', owner: 'engine', defaultKeys: ['KeyW', 'ArrowUp'] },
  { id: 'moveBack',    label: 'Move back',    category: 'Movement', owner: 'engine', defaultKeys: ['KeyS', 'ArrowDown'] },
  { id: 'moveLeft',    label: 'Move left',    category: 'Movement', owner: 'engine', defaultKeys: ['KeyA', 'ArrowLeft'] },
  { id: 'moveRight',   label: 'Move right',   category: 'Movement', owner: 'engine', defaultKeys: ['KeyD', 'ArrowRight'] },
  { id: 'sprint',      label: 'Sprint',       category: 'Movement', owner: 'engine', defaultKeys: ['ShiftLeft', 'ShiftRight'], hold: true },
  { id: 'jump',        label: 'Jump',         category: 'Movement', owner: 'shared', defaultKeys: ['Space'] },

  // ---- Combat ----
  { id: 'fire',     label: 'Fire',          category: 'Combat', owner: 'engine', defaultKeys: ['Mouse0'] },
  { id: 'aim',      label: 'Aim (ADS / charge)', category: 'Combat', owner: 'input', defaultKeys: ['Mouse2'], hold: true },
  { id: 'reload',   label: 'Reload',        category: 'Combat', owner: 'shared', defaultKeys: ['KeyR'] },

  // ---- Weapons (input-owned, fully rebindable now) ----
  { id: 'weapon1', label: 'Weapon 1 (Sharanga)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit1', 'Numpad1'] },
  { id: 'weapon2', label: 'Weapon 2 (Sudarshana)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit2', 'Numpad2'] },
  { id: 'weapon3', label: 'Weapon 3 (Trishula)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit3', 'Numpad3'] },
  { id: 'weapon4', label: 'Weapon 4 (Gandiva)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit4', 'Numpad4'] },
  { id: 'weapon5', label: 'Weapon 5 (Agneyastra)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit5', 'Numpad5'] },
  { id: 'weapon6', label: 'Weapon 6 (Vajra)', category: 'Weapons', owner: 'input', defaultKeys: ['Digit6', 'Numpad6'] },
  { id: 'weaponNext', label: 'Next weapon', category: 'Weapons', owner: 'input', defaultKeys: ['KeyT'] },
  { id: 'weaponPrev', label: 'Previous weapon', category: 'Weapons', owner: 'input', defaultKeys: [] },
  { id: 'fireMode',   label: 'Cycle fire mode', category: 'Weapons', owner: 'input', defaultKeys: ['KeyQ'] },

  // ---- Abilities (ability-owned; consumed via getAbilityKeys()) ----
  { id: 'abilityDash',   label: 'Vayu Dash',        category: 'Abilities', owner: 'ability', defaultKeys: ['KeyF'] },
  { id: 'abilityShield', label: 'Kavacha (shield)', category: 'Abilities', owner: 'ability', defaultKeys: ['KeyG'] },
  { id: 'abilityTime',   label: 'Kala (time)',      category: 'Abilities', owner: 'ability', defaultKeys: ['KeyC'] },
  { id: 'abilityNova',   label: 'Bhumi Astra (nova)', category: 'Abilities', owner: 'ability', defaultKeys: ['KeyE'] },
  { id: 'abilityHeal',   label: 'Sanjivani (heal)', category: 'Abilities', owner: 'ability', defaultKeys: ['KeyH'] },
  { id: 'abilityUlt',    label: 'Pashupatastra (ult)', category: 'Abilities', owner: 'ability', defaultKeys: ['KeyX'] },

  // ---- System (gameplay-director-owned) ----
  { id: 'pause', label: 'Pause', category: 'System', owner: 'system', defaultKeys: ['Escape', 'KeyP'] },
];

// Map ability action ids -> the AbilitySystem ability ids (for getAbilityKeys()).
const ABILITY_ID_MAP = {
  abilityDash: 'dash', abilityShield: 'shield', abilityTime: 'time',
  abilityNova: 'nova', abilityHeal: 'heal', abilityUlt: 'ult',
};

// Default look / mouse / ADS / gamepad settings. All multipliers are relative to
// the engine's own base (FPSController.mouseSensitivity, camera fov, etc.).
const DEFAULT_SETTINGS = {
  sensitivity: 1.0,      // × engine base mouse sensitivity
  invertY: false,
  smoothing: 0.0,        // 0 = raw (recommended), 1 = max look-smoothing

  // Aim-down-sights ↔ charge reconciliation. 'auto' uses rightClickBehavior per
  // weapon behavior; 'ads' / 'charge' force one globally.
  adsMode: 'auto',
  adsSensitivity: 0.6,   // × current sensitivity while ADS (slower, steadier aim)
  adsFovScale: 0.72,     // × base camera fov while ADS (the zoom)
  adsZoomSpeed: 14,      // fov lerp responsiveness (higher = snappier)

  // Which right-click behavior each weapon BEHAVIOR gets in 'auto' mode. ADS for
  // the precise/ranged astras; charge stays where it matters (short-range AoE
  // weapons, whose charged Brahmastra beam gives them a ranged option).
  rightClickBehavior: {
    hitscan: 'ads',     // Sharanga (precision rifle)
    chakra: 'ads',      // Sudarshana (ranged disc)
    multishot: 'ads',   // Gandiva (ranged fan)
    chain: 'ads',       // Vajra (ranged chain)
    cleave: 'charge',   // Trishula (short-range cleave)
    cone: 'charge',     // Agneyastra (short-range cone)
  },

  // Mouse-wheel weapon switching (down = next, up = previous).
  wheelWeaponSwitch: true,
  invertWheel: false,

  gamepad: {
    enabled: true,        // only does anything when a pad is actually connected
    deadzone: 0.18,
    lookSpeed: 3.2,       // max look speed in radians/second at full stick
    triggerThreshold: 0.5,
    axes: { leftX: 0, leftY: 1, rightX: 2, rightY: 3 },
    // Standard-mapping button indices.
    buttons: { fire: 7, aim: 6, jump: 0, reload: 2, weaponNext: 5, weaponPrev: 4 },
  },
};

function clampNum(v, lo, hi, dflt) {
  const n = typeof v === 'number' && isFinite(v) ? v : dflt;
  return Math.max(lo, Math.min(hi, n));
}
function asCodeArray(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const c = v[i];
    if (typeof c === 'string' && c && out.indexOf(c) === -1) out.push(c);
  }
  return out;
}
function deepCloneSettings(s) {
  return {
    ...s,
    rightClickBehavior: { ...s.rightClickBehavior },
    gamepad: {
      ...s.gamepad,
      axes: { ...s.gamepad.axes },
      buttons: { ...s.gamepad.buttons },
    },
  };
}

export class InputConfig {
  constructor() {
    this._settings = deepCloneSettings(DEFAULT_SETTINGS);
    this._bindings = {};
    for (const a of ACTIONS) this._bindings[a.id] = asCodeArray(a.defaultKeys);
    this._actionById = {};
    for (const a of ACTIONS) this._actionById[a.id] = a;
    this._listeners = new Set();
    this._silent = false;
  }

  // ---------------------------------------------------------------- change bus
  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }
  _notify() {
    if (this._silent) return;
    for (const fn of this._listeners) { try { fn(this); } catch (e) { /* isolate listeners */ } }
  }

  // ---------------------------------------------------------------- settings
  /** Live (read-only) settings object — do NOT mutate; use the setters. */
  getSettings() { return this._settings; }
  /** Detached copy of the settings (safe to mutate by the caller). */
  getSettingsSnapshot() { return deepCloneSettings(this._settings); }

  getActions() { return ACTIONS.map((a) => ({ ...a, defaultKeys: a.defaultKeys.slice() })); }
  getAction(id) { const a = this._actionById[id]; return a ? { ...a, defaultKeys: a.defaultKeys.slice() } : null; }

  getSensitivity() { return this._settings.sensitivity; }
  setSensitivity(v) { this._settings.sensitivity = clampNum(v, 0.05, 10, 1); this._notify(); return this._settings.sensitivity; }

  getInvertY() { return this._settings.invertY; }
  setInvertY(on) { this._settings.invertY = !!on; this._notify(); return this._settings.invertY; }

  getSmoothing() { return this._settings.smoothing; }
  setSmoothing(v) { this._settings.smoothing = clampNum(v, 0, 1, 0); this._notify(); return this._settings.smoothing; }

  getAdsMode() { return this._settings.adsMode; }
  setAdsMode(mode) {
    this._settings.adsMode = (mode === 'ads' || mode === 'charge') ? mode : 'auto';
    this._notify(); return this._settings.adsMode;
  }
  getAdsSensitivity() { return this._settings.adsSensitivity; }
  setAdsSensitivity(v) { this._settings.adsSensitivity = clampNum(v, 0.05, 2, 0.6); this._notify(); return this._settings.adsSensitivity; }
  getAdsFovScale() { return this._settings.adsFovScale; }
  setAdsFovScale(v) { this._settings.adsFovScale = clampNum(v, 0.3, 1, 0.72); this._notify(); return this._settings.adsFovScale; }
  getAdsZoomSpeed() { return this._settings.adsZoomSpeed; }
  setAdsZoomSpeed(v) { this._settings.adsZoomSpeed = clampNum(v, 1, 60, 14); this._notify(); return this._settings.adsZoomSpeed; }

  /** Per-weapon-behavior right-click policy in 'auto' mode ('ads' | 'charge'). */
  getRightClickBehavior(behavior) {
    const m = this._settings.rightClickBehavior || {};
    return m[behavior] === 'charge' ? 'charge' : 'ads';
  }
  setRightClickBehavior(behavior, mode) {
    if (typeof behavior !== 'string' || !behavior) return;
    this._settings.rightClickBehavior[behavior] = (mode === 'charge') ? 'charge' : 'ads';
    this._notify();
  }

  getWheelCyclesWeapon() { return this._settings.wheelWeaponSwitch; }
  setWheelWeaponSwitch(on) { this._settings.wheelWeaponSwitch = !!on; this._notify(); }
  /** Alias for setWheelWeaponSwitch (matches getWheelCyclesWeapon naming). */
  setWheelCyclesWeapon(on) { return this.setWheelWeaponSwitch(on); }
  getInvertWheel() { return this._settings.invertWheel; }
  setInvertWheel(on) { this._settings.invertWheel = !!on; this._notify(); }

  getGamepad() { return this._settings.gamepad; }
  setGamepad(partial) {
    if (!partial || typeof partial !== 'object') return this._settings.gamepad;
    const g = this._settings.gamepad;
    if ('enabled' in partial) g.enabled = !!partial.enabled;
    if ('deadzone' in partial) g.deadzone = clampNum(partial.deadzone, 0, 0.9, 0.18);
    if ('lookSpeed' in partial) g.lookSpeed = clampNum(partial.lookSpeed, 0.2, 20, 3.2);
    if ('triggerThreshold' in partial) g.triggerThreshold = clampNum(partial.triggerThreshold, 0.05, 0.99, 0.5);
    if (partial.axes && typeof partial.axes === 'object') g.axes = { ...g.axes, ...partial.axes };
    if (partial.buttons && typeof partial.buttons === 'object') g.buttons = { ...g.buttons, ...partial.buttons };
    this._notify();
    return g;
  }

  /** Merge an arbitrary partial settings object (used by the UI / loaders). */
  updateSettings(partial) {
    if (!partial || typeof partial !== 'object') return;
    const prevSilent = this._silent; this._silent = true;
    try {
      if ('sensitivity' in partial) this.setSensitivity(partial.sensitivity);
      if ('invertY' in partial) this.setInvertY(partial.invertY);
      if ('smoothing' in partial) this.setSmoothing(partial.smoothing);
      if ('adsMode' in partial) this.setAdsMode(partial.adsMode);
      if ('adsSensitivity' in partial) this.setAdsSensitivity(partial.adsSensitivity);
      if ('adsFovScale' in partial) this.setAdsFovScale(partial.adsFovScale);
      if ('adsZoomSpeed' in partial) this.setAdsZoomSpeed(partial.adsZoomSpeed);
      if ('wheelWeaponSwitch' in partial) this.setWheelWeaponSwitch(partial.wheelWeaponSwitch);
      if ('invertWheel' in partial) this.setInvertWheel(partial.invertWheel);
      if (partial.rightClickBehavior && typeof partial.rightClickBehavior === 'object') {
        for (const k of Object.keys(partial.rightClickBehavior)) this.setRightClickBehavior(k, partial.rightClickBehavior[k]);
      }
      if (partial.gamepad) this.setGamepad(partial.gamepad);
    } finally { this._silent = prevSilent; }
    this._notify();
  }

  // ---------------------------------------------------------------- bindings
  getBindings() {
    const out = {};
    for (const id of Object.keys(this._bindings)) out[id] = this._bindings[id].slice();
    return out;
  }
  getBinding(actionId) { return (this._bindings[actionId] || []).slice(); }

  setBinding(actionId, keys) {
    if (!this._actionById[actionId]) return false;
    this._bindings[actionId] = asCodeArray(keys);
    this._notify();
    return true;
  }
  addBinding(actionId, code) {
    if (!this._actionById[actionId] || typeof code !== 'string' || !code) return false;
    const arr = this._bindings[actionId] || (this._bindings[actionId] = []);
    if (arr.indexOf(code) === -1) { arr.push(code); this._notify(); }
    return true;
  }
  removeBinding(actionId, code) {
    const arr = this._bindings[actionId];
    if (!arr) return false;
    const i = arr.indexOf(code);
    if (i >= 0) { arr.splice(i, 1); this._notify(); return true; }
    return false;
  }
  clearBinding(actionId) {
    if (!this._actionById[actionId]) return false;
    this._bindings[actionId] = [];
    this._notify();
    return true;
  }
  resetBinding(actionId) {
    const a = this._actionById[actionId];
    if (!a) return false;
    this._bindings[actionId] = asCodeArray(a.defaultKeys);
    this._notify();
    return true;
  }

  isBound(actionId, code) {
    const arr = this._bindings[actionId];
    return !!arr && arr.indexOf(code) !== -1;
  }
  /** All action ids currently bound to a given code. */
  actionsForCode(code) {
    const out = [];
    for (const id of Object.keys(this._bindings)) {
      if (this._bindings[id].indexOf(code) !== -1) out.push(id);
    }
    return out;
  }
  /** Codes bound to more than one action -> { code: [actionId, ...] }. */
  findConflicts() {
    const byCode = {};
    for (const id of Object.keys(this._bindings)) {
      for (const code of this._bindings[id]) (byCode[code] || (byCode[code] = [])).push(id);
    }
    const conflicts = {};
    for (const code of Object.keys(byCode)) if (byCode[code].length > 1) conflicts[code] = byCode[code];
    return conflicts;
  }

  /** { dash, shield, time, nova, heal, ult } -> e.code, for AbilitySystem opts.keys. */
  getAbilityKeys() {
    const out = {};
    for (const actionId of Object.keys(ABILITY_ID_MAP)) {
      const codes = this._bindings[actionId];
      if (codes && codes.length) out[ABILITY_ID_MAP[actionId]] = codes[0];
    }
    return out;
  }

  // ---------------------------------------------------------------- presets
  resetAll() {
    this._silent = true;
    try {
      this._settings = deepCloneSettings(DEFAULT_SETTINGS);
      for (const a of ACTIONS) this._bindings[a.id] = asCodeArray(a.defaultKeys);
    } finally { this._silent = false; }
    this._notify();
  }

  // ---------------------------------------------------------------- (de)serialize
  toJSON() {
    return {
      version: CONFIG_VERSION,
      settings: deepCloneSettings(this._settings),
      bindings: this.getBindings(),
    };
  }
  /** Merge a previously-saved object (from toJSON / JSON.parse). Tolerant. */
  load(obj) {
    if (!obj || typeof obj !== 'object') return false;
    this._silent = true;
    try {
      if (obj.settings) this.updateSettings(obj.settings);
      if (obj.bindings && typeof obj.bindings === 'object') {
        for (const id of Object.keys(obj.bindings)) {
          if (this._actionById[id]) this._bindings[id] = asCodeArray(obj.bindings[id]);
        }
      }
    } finally { this._silent = false; }
    this._notify();
    return true;
  }

  // Optional localStorage helpers — NOT auto-invoked. The persistence lane (or
  // main.js) decides when to load/save so this lane never collides with theirs.
  loadFromStorage(key = STORAGE_KEY) {
    try {
      const raw = (typeof localStorage !== 'undefined') ? localStorage.getItem(key) : null;
      if (!raw) return false;
      return this.load(JSON.parse(raw));
    } catch (e) { return false; }
  }
  saveToStorage(key = STORAGE_KEY) {
    try {
      if (typeof localStorage === 'undefined') return false;
      localStorage.setItem(key, JSON.stringify(this.toJSON()));
      return true;
    } catch (e) { return false; }
  }

  // ---------------------------------------------------------------- labels
  /** Friendly label for a KeyboardEvent.code or 'Mouse<n>' string, for the UI. */
  labelForCode(code) { return InputConfig.labelForCode(code); }
  /** Alias for labelForCode (advertised to the remap UI as describeKey). */
  describeKey(code) { return InputConfig.labelForCode(code); }
  static labelForCode(code) {
    if (!code || typeof code !== 'string') return '';
    if (code.indexOf('Key') === 0) return code.slice(3);
    if (code.indexOf('Digit') === 0) return code.slice(5);
    if (code.indexOf('Numpad') === 0) return 'Num ' + code.slice(6);
    if (code.indexOf('Arrow') === 0) return code.slice(5) + ' Arrow';
    if (code === 'Mouse0') return 'Left Click';
    if (code === 'Mouse1') return 'Middle Click';
    if (code === 'Mouse2') return 'Right Click';
    if (code.indexOf('Mouse') === 0) return 'Mouse ' + code.slice(5);
    const map = {
      ShiftLeft: 'Left Shift', ShiftRight: 'Right Shift',
      ControlLeft: 'Left Ctrl', ControlRight: 'Right Ctrl',
      AltLeft: 'Left Alt', AltRight: 'Right Alt',
      Space: 'Space', Escape: 'Esc', Enter: 'Enter', Tab: 'Tab',
      Backquote: '`', Minus: '-', Equal: '=',
    };
    return map[code] || code;
  }
}

// Process-wide singleton: the input lane, the UI lane, and the persistence lane
// all import THIS instance so they share one source of truth.
export const inputConfig = new InputConfig();
export default inputConfig;
