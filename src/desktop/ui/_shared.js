/**
 * desktop/ui/_shared.js — shared helpers for the desktop UI lane (stream "b").
 *
 * Small, dependency-free utilities reused by the mouse-native menus / HUD that
 * this lane owns (mainMenu.js, pauseMenu.js, settingsMenu.js, hud.js,
 * crosshair.js). It imports NOTHING from other lanes — every cross-lane concern
 * (input config, graphics/quality, audio, persistence) is reached through
 * dependency-injected ADAPTERS so the UI builds + runs standalone and the
 * integrator wires the real lane APIs in main.js (see each module's INTEGRATION
 * notes).
 *
 * Nothing here is imported by main.js directly; it is an internal helper for the
 * src/desktop/ui/* modules only.
 */

/* ------------------------------------------------------------------ storage */

// Canonical localStorage keys. The first block MIRRORS keys already used by the
// shipped game (GameDirector / desktopTier) so the desktop Settings screen reads
// and writes the SAME persisted values — no divergence. The `ui.*` block is new
// and owned by this lane.
export const KEYS = Object.freeze({
  // shared with the rest of the game (do not rename)
  map: 'kurukshetra.map',
  difficulty: 'kurukshetra.difficulty',
  quality: 'kurukshetra.quality',
  volume: 'kurukshetra.masterVolume',
  sensitivity: 'kurukshetra.sensitivity',
  // owned by the desktop UI lane (new)
  invertY: 'kurukshetra.ui.invertY',
  smoothing: 'kurukshetra.ui.smoothing',
  bindings: 'kurukshetra.ui.bindings',
  fpsVisible: 'kurukshetra.ui.fpsVisible',
  crosshair: 'kurukshetra.ui.crosshair',
  hitMarkers: 'kurukshetra.ui.hitMarkers',
  music: 'kurukshetra.ui.musicVolume',
  sfx: 'kurukshetra.ui.sfxVolume',
});

export function clamp(v, min, max) {
  v = +v;
  if (!Number.isFinite(v)) return min;
  return v < min ? min : v > max ? max : v;
}

/**
 * A tiny localStorage-backed settings store implementing the persistence lane's
 * EXPECTED contract (see src/desktop/settings/ INTEGRATION note in
 * settingsMenu.js). Used as the DEFAULT when the integrator does not inject the
 * real persistence store, so every screen is fully functional on its own.
 *
 * Contract: get(k, d) / set(k, v) / getNumber(k, d) / getBool(k, d) /
 * remove(k) / subscribe(cb) -> unsubscribe.
 */
export function createDefaultStore() {
  const subs = new Set();
  function read(k) {
    try { return localStorage.getItem(k); } catch (e) { return null; }
  }
  function emit(k, v) { for (const cb of subs) { try { cb(k, v); } catch (e) { /* keep others */ } } }
  // Cross-tab sync (also fires our subscribers when another tab writes).
  try {
    window.addEventListener('storage', (e) => { if (e && e.key) emit(e.key, e.newValue); });
  } catch (e) { /* ignore (no window) */ }
  return {
    get(k, d = null) { const v = read(k); return v == null ? d : v; },
    getNumber(k, d = 0) { const v = parseFloat(read(k)); return Number.isFinite(v) ? v : d; },
    getBool(k, d = false) { const v = read(k); return v == null ? d : (v === '1' || v === 'true'); },
    set(k, v) {
      try {
        if (typeof v === 'boolean') v = v ? '1' : '0';
        localStorage.setItem(k, String(v));
      } catch (e) { /* private mode / quota — keep going */ }
      emit(k, String(v));
    },
    remove(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } emit(k, null); },
    subscribe(cb) { if (typeof cb === 'function') subs.add(cb); return () => subs.delete(cb); },
  };
}

/* ------------------------------------------------------------------ DOM */

/**
 * Concise createElement helper.
 * el('div', { id, class, text, html, parent, attrs, style, on, children })
 */
export function el(tag, opts = {}) {
  const node = document.createElement(tag);
  if (opts.id) node.id = opts.id;
  if (opts.class) node.className = opts.class;
  if (opts.text != null) node.textContent = opts.text;
  if (opts.html != null) node.innerHTML = opts.html;
  if (opts.attrs) for (const k in opts.attrs) node.setAttribute(k, opts.attrs[k]);
  if (opts.style) for (const k in opts.style) node.style[k] = opts.style[k];
  if (opts.on) for (const ev in opts.on) node.addEventListener(ev, opts.on[ev]);
  if (opts.children) for (const c of opts.children) { if (c) node.appendChild(c); }
  if (opts.parent) opts.parent.appendChild(node);
  return node;
}

/** Inject a <style> exactly once (idempotent by id). Returns the style node. */
export function injectStyle(id, css) {
  let node = document.getElementById(id);
  if (node) return node;
  node = document.createElement('style');
  node.id = id;
  node.textContent = css;
  document.head.appendChild(node);
  return node;
}

export function removeNode(n) { if (n && n.parentNode) n.parentNode.removeChild(n); }

/* ------------------------------------------------------------------ fullscreen fallback */

/**
 * Self-contained Fullscreen API wrapper used as the DEFAULT when the integrator
 * does not inject the graphics lane's setupFullscreen() handle. Mirrors that
 * handle's shape: isFullscreen() / enter() / exit() / toggle() / onChange(cb).
 */
export function createFullscreenFallback(element) {
  const target = element || document.documentElement;
  function isFullscreen() { return !!(document.fullscreenElement || document.webkitFullscreenElement); }
  function enter() {
    try { const r = target.requestFullscreen || target.webkitRequestFullscreen; if (r) return Promise.resolve(r.call(target)).catch(() => {}); } catch (e) { /* ignore */ }
    return Promise.resolve();
  }
  function exit() {
    try { const x = document.exitFullscreen || document.webkitExitFullscreen; if (x) return Promise.resolve(x.call(document)).catch(() => {}); } catch (e) { /* ignore */ }
    return Promise.resolve();
  }
  function toggle() { return isFullscreen() ? exit() : enter(); }
  function onChange(cb) {
    if (typeof cb !== 'function') return () => {};
    const h = () => { try { cb(isFullscreen()); } catch (e) { /* keep alive */ } };
    document.addEventListener('fullscreenchange', h);
    document.addEventListener('webkitfullscreenchange', h);
    return () => { document.removeEventListener('fullscreenchange', h); document.removeEventListener('webkitfullscreenchange', h); };
  }
  return { isFullscreen, enter, exit, toggle, onChange };
}

/* ------------------------------------------------------------------ keybindings */

// Canonical desktop action list (id, label, default key code, group). This is
// the SINGLE source of truth shared by the HUD controls cheat-sheet and the
// Settings → Controls remap tab, so both always agree. The input lane is
// EXPECTED to consume the same ids/codes (see settingsMenu.js INTEGRATION note);
// `fixed: true` marks bindings driven by the mouse / engine that the remap UI
// shows but does not rebind.
export const ACTION_GROUPS = ['Movement', 'Combat', 'Weapons', 'Abilities', 'System'];

export const DEFAULT_ACTIONS = Object.freeze([
  { id: 'moveForward', label: 'Move Forward', group: 'Movement', code: 'KeyW' },
  { id: 'moveBack', label: 'Move Back', group: 'Movement', code: 'KeyS' },
  { id: 'moveLeft', label: 'Move Left', group: 'Movement', code: 'KeyA' },
  { id: 'moveRight', label: 'Move Right', group: 'Movement', code: 'KeyD' },
  { id: 'jump', label: 'Jump', group: 'Movement', code: 'Space' },
  { id: 'sprint', label: 'Sprint', group: 'Movement', code: 'ShiftLeft' },
  { id: 'fire', label: 'Fire', group: 'Combat', code: 'Mouse0', fixed: true },
  { id: 'charge', label: 'Charge Shot', group: 'Combat', code: 'Mouse2', fixed: true },
  { id: 'reload', label: 'Reload', group: 'Combat', code: 'KeyR' },
  { id: 'fireMode', label: 'Fire Mode', group: 'Combat', code: 'KeyQ' },
  { id: 'weapon1', label: 'Weapon 1', group: 'Weapons', code: 'Digit1' },
  { id: 'weapon2', label: 'Weapon 2', group: 'Weapons', code: 'Digit2' },
  { id: 'weapon3', label: 'Weapon 3', group: 'Weapons', code: 'Digit3' },
  { id: 'weapon4', label: 'Weapon 4', group: 'Weapons', code: 'Digit4' },
  { id: 'weapon5', label: 'Weapon 5', group: 'Weapons', code: 'Digit5' },
  { id: 'weapon6', label: 'Weapon 6', group: 'Weapons', code: 'Digit6' },
  { id: 'cycleWeapon', label: 'Cycle Weapon', group: 'Weapons', code: 'KeyT' },
  { id: 'dash', label: 'Vayu Dash', group: 'Abilities', code: 'KeyF' },
  { id: 'shield', label: 'Kavacha Shield', group: 'Abilities', code: 'KeyG' },
  { id: 'time', label: 'Kala (Time)', group: 'Abilities', code: 'KeyC' },
  { id: 'nova', label: 'Bhumi Astra (Nova)', group: 'Abilities', code: 'KeyE' },
  { id: 'heal', label: 'Sanjivani (Heal)', group: 'Abilities', code: 'KeyH' },
  { id: 'ult', label: 'Pashupatastra (Ultimate)', group: 'Abilities', code: 'KeyX' },
  { id: 'pause', label: 'Pause', group: 'System', code: 'Escape' },
]);

const CODE_LABELS = {
  Space: 'Space', Escape: 'Esc', Enter: 'Enter', Tab: 'Tab', Backspace: '⌫',
  ShiftLeft: 'Shift', ShiftRight: 'R-Shift', ControlLeft: 'Ctrl', ControlRight: 'R-Ctrl',
  AltLeft: 'Alt', AltRight: 'R-Alt', MetaLeft: 'Cmd', MetaRight: 'R-Cmd',
  ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
  Mouse0: 'L-Click', Mouse1: 'M-Click', Mouse2: 'R-Click',
  CapsLock: 'Caps', Backquote: '`', Minus: '-', Equal: '=',
  BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';',
  Quote: '\'', Comma: ',', Period: '.', Slash: '/',
};

/** Human-readable label for a KeyboardEvent.code (or our Mouse0/1/2 tokens). */
export function codeLabel(code) {
  if (!code) return '—';
  if (CODE_LABELS[code]) return CODE_LABELS[code];
  if (code.indexOf('Key') === 0) return code.slice(3);
  if (code.indexOf('Digit') === 0) return code.slice(5);
  if (code.indexOf('Numpad') === 0) return 'Num ' + code.slice(6);
  return code;
}
