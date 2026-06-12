/**
 * desktop/ui/settingsMenu.js — mouse-native Settings screen with tabs.
 * Owned by the desktop UI lane (stream "b").
 *
 * A single, self-contained Settings overlay (scoped #sm-* DOM + injected style)
 * with three tabs:
 *   - GRAPHICS : quality tier (Auto/Low/Medium/High/Ultra), fullscreen, FPS HUD
 *   - AUDIO    : master volume (+ optional music/sfx), mute
 *   - CONTROLS : look sensitivity, invert-Y, smoothing, full keybind remap
 *
 * It does NOT import any other lane. Everything it "drives" goes through
 * dependency-injected ADAPTERS, each with a localStorage-backed DEFAULT so the
 * screen is fully functional standalone and the integrator simply swaps in the
 * real lane APIs. The expected adapter shapes are documented below and are the
 * contracts the other lanes should satisfy (it's fine to treat these as the
 * proposed API if a lane hasn't finalised one).
 *
 * ============================ INTEGRATION (main.js) =========================
 * import { setupSettingsMenu } from './desktop/ui/settingsMenu.js';
 *
 * const settings = setupSettingsMenu({
 *   // ---- GRAPHICS (graphics/quality lane: src/engine/quality.js qualityManager
 *   //      + src/desktop/quality/{desktopTier,fullscreen}.js) ----
 *   graphics: {
 *     getTiers: () => [{ id:'auto', label:'Auto' }, { id:'low', label:'Low' }, ...],
 *     getTier:  () => qualityManager.manual ? qualityManager.tier : 'auto',
 *     setTier:  (t) => { if (t === 'auto') qualityManager.setAuto();
 *                        else qualityManager.setManualTier(t);
 *                        localStorage.setItem(QUALITY_PREF_KEY, t); },
 *     onChange: (cb) => qualityManager.onChange(() => cb()),    // optional, keeps UI in sync
 *     fullscreen: setupFullscreen({ element: document.documentElement }), // {isFullscreen,toggle,onChange}
 *     getFpsVisible: () => fpsEnabled,            // optional
 *     setFpsVisible: (b) => setFpsCounter(b),     // optional (drive main.js fpsEnabled + #fps-counter)
 *   },
 *   // ---- AUDIO (engine AudioManager) ----
 *   audio: {
 *     getMasterVolume: () => audio._masterVolume,         // 0..1
 *     setMasterVolume: (v) => { audio.setMasterVolume(v); localStorage.setItem('kurukshetra.masterVolume', v); },
 *     // optional, only shown if provided: getMusicVolume/setMusicVolume, getSfxVolume/setSfxVolume
 *   },
 *   // ---- INPUT (input lane: src/desktop/input.js handle + a future inputConfig) ----
 *   input: {
 *     getSensitivity: () => sensMult,    setSensitivity: (m) => { inputHandle.setSensitivityScale(m); store('kurukshetra.sensitivity', m); },
 *     getInvertY:     () => invertY,     setInvertY:     (b) => inputConfig.setInvertY(b),
 *     getSmoothing:   () => smooth,      setSmoothing:   (v) => inputConfig.setSmoothing(v),   // optional
 *     getActions:     () => inputConfig.getActions(),     // [{id,label,group,code,fixed?}]
 *     getBindings:    () => inputConfig.getBindings(),    // { actionId: 'KeyCode' }
 *     setBinding:     (id, code) => inputConfig.setBinding(id, code),
 *     resetBindings:  () => inputConfig.resetBindings(),
 *     onChange:       (cb) => inputConfig.onChange(cb),   // optional
 *   },
 *   store: settingsStore,        // persistence lane (src/desktop/settings/) — optional
 *   onClose: () => {},           // e.g. re-show the pause menu
 * });
 * // open from the pause menu / main menu / HUD:
 * settings.open();                // or settings.open('controls')
 *
 * Persistence lane (src/desktop/settings/) EXPECTED contract (store):
 *   get(k,d) / set(k,v) / getNumber(k,d) / getBool(k,d) / remove(k) / subscribe(cb)
 * The localStorage default here already satisfies it.
 *
 * @returns {{ open:(tab?)=>void, close:()=>void, isOpen:()=>boolean, dispose:()=>void }}
 */
import {
  el, injectStyle, removeNode, clamp, createDefaultStore, createFullscreenFallback,
  KEYS, DEFAULT_ACTIONS, ACTION_GROUPS, codeLabel,
} from './_shared.js';

const STYLE_ID = 'sm-style';
const STYLE = `
#sm-overlay {
  position: fixed; inset: 0; z-index: 1200; display: none;
  background: rgba(8,3,3,0.9); align-items: center; justify-content: center; padding: 20px;
  font-family: 'Georgia','Times New Roman',serif; color: #f5d089;
}
#sm-overlay.sm-show { display: flex; animation: sm-fade 0.2s ease; }
#sm-card {
  background: linear-gradient(150deg, rgba(62,24,13,0.98), rgba(20,8,5,0.99));
  border: 1px solid #b8860b; border-radius: 16px; width: min(580px, 95vw);
  max-height: 90vh; display: flex; flex-direction: column; overflow: hidden;
  box-shadow: 0 16px 50px rgba(0,0,0,0.7), inset 0 1px 0 rgba(255,220,150,0.1);
}
#sm-head { display: flex; align-items: center; justify-content: space-between;
  padding: 18px 22px 10px; }
#sm-head h2 { color: #ffd76b; font-size: 23px; letter-spacing: 3px; }
#sm-x { background: rgba(40,16,8,0.9); border: 1px solid #6b3a1a; color: #e8c789;
  width: 34px; height: 34px; border-radius: 8px; font-size: 18px; cursor: pointer; pointer-events: auto;
  transition: transform 0.12s ease, border-color 0.12s ease; }
#sm-x:hover { border-color: #b8860b; } #sm-x:active { transform: scale(0.92); }
#sm-tabs { display: flex; gap: 6px; padding: 0 22px; }
.sm-tab { flex: 1; background: rgba(40,16,8,0.7); border: 1px solid #6b3a1a; border-bottom: none;
  color: #c9a565; border-radius: 9px 9px 0 0; padding: 10px 8px; font-family: inherit;
  font-size: 14px; letter-spacing: 1px; cursor: pointer; pointer-events: auto; transition: all 0.12s ease; }
.sm-tab:hover { color: #ffe6a0; }
.sm-tab.sm-active { background: linear-gradient(180deg, rgba(184,134,11,0.4), rgba(120,80,5,0.18));
  border-color: #b8860b; color: #ffd76b; font-weight: bold; }
#sm-body { padding: 16px 22px 6px; overflow-y: auto; border-top: 1px solid #b8860b; }
.sm-section { color: #d4a55a; font-size: 11px; letter-spacing: 2px; text-transform: uppercase;
  margin: 14px 0 6px; }
.sm-section:first-child { margin-top: 2px; }
.sm-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 9px 2px; }
.sm-row + .sm-row { border-top: 1px solid rgba(184,134,11,0.14); }
.sm-row .sm-lbl { color: #e8c789; font-size: 14px; }
.sm-row .sm-sub { color: #9d8048; font-size: 11px; font-style: italic; margin-top: 2px; }
.sm-seg { display: flex; flex-wrap: wrap; gap: 6px; }
.sm-seg button { background: rgba(40,16,8,0.9); border: 1px solid #6b3a1a; color: #f5d089;
  border-radius: 8px; padding: 8px 13px; font-family: inherit; font-size: 13px; cursor: pointer; pointer-events: auto;
  transition: all 0.12s ease; }
.sm-seg button:hover { border-color: #b8860b; }
.sm-seg button.sm-on { background: linear-gradient(135deg,#d9a528,#8b6508); color: #1a0a05; border-color: #ffd76b; font-weight: bold; }
.sm-toggle { background: rgba(40,16,8,0.9); border: 1px solid #6b3a1a; color: #e8c789;
  border-radius: 8px; padding: 8px 20px; font-family: inherit; font-size: 13px; cursor: pointer; pointer-events: auto; min-width: 68px; }
.sm-toggle.sm-on { background: linear-gradient(135deg,#d9a528,#8b6508); color: #1a0a05; border-color: #ffd76b; font-weight: bold; }
.sm-slider-wrap { display: flex; align-items: center; gap: 12px; flex: 1; max-width: 60%; }
.sm-slider { flex: 1; -webkit-appearance: none; appearance: none; height: 5px; border-radius: 3px;
  background: #2a0a05; border: 1px solid #6b3a1a; outline: none; pointer-events: auto; }
.sm-slider::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 18px; height: 18px;
  border-radius: 50%; background: linear-gradient(135deg,#ffd76b,#b8860b); border: 1px solid #8b6508; cursor: pointer; }
.sm-slider::-moz-range-thumb { width: 18px; height: 18px; border-radius: 50%; border: 1px solid #8b6508;
  background: linear-gradient(135deg,#ffd76b,#b8860b); cursor: pointer; }
.sm-val { color: #fff3d0; font-size: 13px; font-weight: bold; min-width: 50px; text-align: right; }
.sm-bindgroup { color: #d4a55a; font-size: 11px; letter-spacing: 2px; text-transform: uppercase; margin: 14px 0 4px; }
.sm-bind { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 7px 2px; }
.sm-bind + .sm-bind { border-top: 1px solid rgba(184,134,11,0.12); }
.sm-bind .sm-bl { color: #e8c789; font-size: 13px; }
.sm-key { min-width: 96px; background: rgba(20,9,5,0.92); border: 1px solid #6b3a1a; color: #ffe6a0;
  border-radius: 7px; padding: 7px 12px; font-family: 'Courier New', monospace; font-size: 13px; font-weight: bold;
  cursor: pointer; pointer-events: auto; text-align: center; transition: all 0.12s ease; }
.sm-key:hover { border-color: #b8860b; }
.sm-key.sm-fixed { cursor: default; opacity: 0.7; }
.sm-key.sm-capturing { background: linear-gradient(135deg,#d9a528,#8b6508); color: #1a0a05; border-color: #ffd76b; animation: sm-pulse 1s ease-in-out infinite; }
#sm-foot { display: flex; gap: 10px; padding: 14px 22px 18px; border-top: 1px solid rgba(184,134,11,0.2); }
#sm-foot button { flex: 1; font-family: inherit; font-weight: bold; letter-spacing: 1px; cursor: pointer; pointer-events: auto;
  border-radius: 10px; padding: 12px; font-size: 15px; transition: transform 0.12s ease; }
#sm-foot .sm-primary { background: linear-gradient(135deg,#d9a528,#8b6508); color: #1a0a05; border: 2px solid #ffd76b; }
#sm-foot .sm-secondary { background: rgba(40,16,8,0.9); color: #e8c789; border: 1px solid #6b3a1a; }
#sm-foot button:active { transform: scale(0.98); }
@keyframes sm-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes sm-pulse { 0%,100% { box-shadow: 0 0 0 rgba(255,200,100,0); } 50% { box-shadow: 0 0 14px rgba(255,200,100,0.6); } }
@media (prefers-reduced-motion: reduce) { #sm-overlay.sm-show { animation: none; } .sm-key.sm-capturing { animation: none; } }
`;

const SENS_MIN = 0.3, SENS_MAX = 2.5;

/* ----------------------------- default adapters ----------------------------- */

function defaultGraphics(store, fsTarget) {
  const TIERS = [
    { id: 'auto', label: 'Auto' }, { id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' },
    { id: 'high', label: 'High' }, { id: 'ultra', label: 'Ultra' },
  ];
  return {
    getTiers: () => TIERS,
    getTier: () => store.get(KEYS.quality, 'auto') || 'auto',
    setTier: (t) => store.set(KEYS.quality, t),
    fullscreen: createFullscreenFallback(fsTarget),
    getFpsVisible: () => store.getBool(KEYS.fpsVisible, false),
    setFpsVisible: (b) => store.set(KEYS.fpsVisible, b),
  };
}

function defaultAudio(store) {
  return {
    getMasterVolume: () => clamp(store.getNumber(KEYS.volume, 0.8), 0, 1),
    setMasterVolume: (v) => store.set(KEYS.volume, clamp(v, 0, 1)),
  };
}

function defaultInput(store) {
  const readBinds = () => { try { return JSON.parse(store.get(KEYS.bindings, '') || '{}') || {}; } catch (e) { return {}; } };
  const writeBinds = (b) => store.set(KEYS.bindings, JSON.stringify(b));
  return {
    getSensitivity: () => clamp(store.getNumber(KEYS.sensitivity, 1.0), SENS_MIN, SENS_MAX),
    setSensitivity: (m) => store.set(KEYS.sensitivity, clamp(m, SENS_MIN, SENS_MAX)),
    getInvertY: () => store.getBool(KEYS.invertY, false),
    setInvertY: (b) => store.set(KEYS.invertY, b),
    getSmoothing: () => clamp(store.getNumber(KEYS.smoothing, 0), 0, 1),
    setSmoothing: (v) => store.set(KEYS.smoothing, clamp(v, 0, 1)),
    getActions: () => DEFAULT_ACTIONS.map((a) => ({ ...a })),
    getBindings: () => { const s = readBinds(); const o = {}; for (const a of DEFAULT_ACTIONS) o[a.id] = s[a.id] || a.code; return o; },
    setBinding: (id, code) => { const b = readBinds(); if (code == null) delete b[id]; else b[id] = code; writeBinds(b); },
    resetBindings: () => store.remove(KEYS.bindings),
  };
}

/* ----------------------------- module ----------------------------- */

export function setupSettingsMenu(opts = {}) {
  const store = opts.store || createDefaultStore();
  const graphics = Object.assign(defaultGraphics(store, opts.fullscreenTarget), opts.graphics || {});
  const audio = Object.assign(defaultAudio(store), opts.audio || {});
  const input = Object.assign(defaultInput(store), opts.input || {});
  const onClose = typeof opts.onClose === 'function' ? opts.onClose : null;

  injectStyle(STYLE_ID, STYLE);

  const overlay = el('div', { id: 'sm-overlay', parent: document.body });
  const card = el('div', { id: 'sm-card', parent: overlay });
  const head = el('div', { id: 'sm-head', parent: card });
  el('h2', { text: 'Settings', parent: head });
  el('button', { id: 'sm-x', attrs: { 'aria-label': 'Close', type: 'button' }, html: '&times;', parent: head, on: { click: () => close() } });

  const tabsRow = el('div', { id: 'sm-tabs', parent: card });
  const body = el('div', { id: 'sm-body', parent: card });

  const foot = el('div', { id: 'sm-foot', parent: card });
  const resetBtn = el('button', { class: 'sm-secondary', text: 'RESET TAB', parent: foot, on: { click: () => resetCurrentTab() } });
  el('button', { class: 'sm-primary', text: 'DONE', parent: foot, on: { click: () => close() } });

  const TABS = [
    { id: 'graphics', label: 'Graphics' },
    { id: 'audio', label: 'Audio' },
    { id: 'controls', label: 'Controls' },
  ];
  let active = 'graphics';
  const tabEls = {};
  for (const t of TABS) {
    tabEls[t.id] = el('button', {
      class: 'sm-tab', text: t.label, parent: tabsRow,
      on: { click: () => { active = t.id; render(); } },
    });
  }

  let capturing = null;        // { id, keyEl, prevCode } while listening for a key
  let unsubscribers = [];

  /* ---------- small builders ---------- */
  function rowSlider(label, sub, value, min, max, step, fmt, onInput) {
    const row = el('div', { class: 'sm-row' });
    const lblWrap = el('div', { parent: row });
    el('div', { class: 'sm-lbl', text: label, parent: lblWrap });
    if (sub) el('div', { class: 'sm-sub', text: sub, parent: lblWrap });
    const wrap = el('div', { class: 'sm-slider-wrap', parent: row });
    const valEl = el('span', { class: 'sm-val', text: fmt(value), parent: wrap });
    const slider = el('input', { class: 'sm-slider', attrs: { type: 'range', min: String(min), max: String(max), step: String(step) }, parent: wrap });
    slider.value = String(value);
    // keep the value element on the right of the slider visually
    wrap.insertBefore(slider, valEl);
    slider.addEventListener('input', () => { const v = parseFloat(slider.value); valEl.textContent = fmt(v); onInput(v); });
    return row;
  }
  function rowToggle(label, sub, on, onToggle) {
    const row = el('div', { class: 'sm-row' });
    const lblWrap = el('div', { parent: row });
    el('div', { class: 'sm-lbl', text: label, parent: lblWrap });
    if (sub) el('div', { class: 'sm-sub', text: sub, parent: lblWrap });
    const btn = el('button', { class: 'sm-toggle' + (on ? ' sm-on' : ''), text: on ? 'ON' : 'OFF', parent: row });
    btn.addEventListener('click', () => {
      const next = !btn.classList.contains('sm-on');
      btn.classList.toggle('sm-on', next);
      btn.textContent = next ? 'ON' : 'OFF';
      onToggle(next);
    });
    return row;
  }

  /* ---------- tab renderers ---------- */
  function renderGraphics() {
    el('div', { class: 'sm-section', text: 'Quality Preset', parent: body });
    const segRow = el('div', { class: 'sm-row', parent: body });
    el('div', { class: 'sm-lbl', text: 'Renderer', parent: segRow });
    const seg = el('div', { class: 'sm-seg', parent: segRow });
    const cur = (graphics.getTier && graphics.getTier()) || 'auto';
    for (const t of (graphics.getTiers ? graphics.getTiers() : [])) {
      const b = el('button', { class: (t.id === cur ? 'sm-on' : ''), text: t.label, parent: seg });
      b.addEventListener('click', () => {
        try { graphics.setTier(t.id); } catch (e) { /* ignore */ }
        seg.querySelectorAll('button').forEach((x) => x.classList.remove('sm-on'));
        b.classList.add('sm-on');
      });
    }
    el('div', { class: 'sm-section', text: 'Display', parent: body });
    if (graphics.fullscreen) {
      const fsRow = rowToggle('Fullscreen', 'Toggle borderless fullscreen (F11 also works)',
        !!graphics.fullscreen.isFullscreen && graphics.fullscreen.isFullscreen(),
        () => { try { graphics.fullscreen.toggle(); } catch (e) { /* ignore */ } });
      body.appendChild(fsRow);
      // keep the toggle synced if fullscreen state changes elsewhere
      if (typeof graphics.fullscreen.onChange === 'function') {
        const off = graphics.fullscreen.onChange((on) => {
          const t = fsRow.querySelector('.sm-toggle'); if (!t) return;
          t.classList.toggle('sm-on', !!on); t.textContent = on ? 'ON' : 'OFF';
        });
        if (typeof off === 'function') unsubscribers.push(off);
      }
    }
    if (graphics.getFpsVisible && graphics.setFpsVisible) {
      body.appendChild(rowToggle('FPS Counter', 'Show frames-per-second + active tier',
        !!graphics.getFpsVisible(), (on) => { try { graphics.setFpsVisible(on); } catch (e) { /* ignore */ } }));
    }
  }

  function renderAudio() {
    el('div', { class: 'sm-section', text: 'Volume', parent: body });
    body.appendChild(rowSlider('Master Volume', null, Math.round((audio.getMasterVolume() || 0) * 100), 0, 100, 1,
      (v) => Math.round(v) + '%', (v) => { try { audio.setMasterVolume(v / 100); } catch (e) { /* ignore */ } }));
    if (audio.getMusicVolume && audio.setMusicVolume) {
      body.appendChild(rowSlider('Music', null, Math.round((audio.getMusicVolume() || 0) * 100), 0, 100, 1,
        (v) => Math.round(v) + '%', (v) => { try { audio.setMusicVolume(v / 100); } catch (e) { /* ignore */ } }));
    }
    if (audio.getSfxVolume && audio.setSfxVolume) {
      body.appendChild(rowSlider('Effects', null, Math.round((audio.getSfxVolume() || 0) * 100), 0, 100, 1,
        (v) => Math.round(v) + '%', (v) => { try { audio.setSfxVolume(v / 100); } catch (e) { /* ignore */ } }));
    }
    el('div', { class: 'sm-section', text: 'Output', parent: body });
    const muted = store.getBool('kurukshetra.ui.muted', false);
    body.appendChild(rowToggle('Mute All', 'Silence every sound', muted, (on) => {
      store.set('kurukshetra.ui.muted', on);
      try {
        if (typeof audio.setMuted === 'function') audio.setMuted(on);
        else if (on) audio.setMasterVolume(0);
        else audio.setMasterVolume(clamp(store.getNumber(KEYS.volume, 0.8), 0, 1));
      } catch (e) { /* ignore */ }
    }));
  }

  function renderControls() {
    el('div', { class: 'sm-section', text: 'Mouse', parent: body });
    body.appendChild(rowSlider('Look Sensitivity', null, input.getSensitivity(), SENS_MIN, SENS_MAX, 0.05,
      (v) => v.toFixed(2) + '\u00d7', (v) => { try { input.setSensitivity(v); } catch (e) { /* ignore */ } }));
    body.appendChild(rowToggle('Invert Y-Axis', 'Flip vertical look direction', !!input.getInvertY(),
      (on) => { try { input.setInvertY(on); } catch (e) { /* ignore */ } }));
    if (input.getSmoothing && input.setSmoothing) {
      body.appendChild(rowSlider('Mouse Smoothing', 'Higher = smoother, more latency', Math.round((input.getSmoothing() || 0) * 100), 0, 100, 1,
        (v) => Math.round(v) + '%', (v) => { try { input.setSmoothing(v / 100); } catch (e) { /* ignore */ } }));
    }

    el('div', { class: 'sm-section', text: 'Key Bindings', parent: body });
    el('div', { class: 'sm-sub', text: 'Click a key, then press the new key. Esc cancels.', parent: body, style: { marginBottom: '4px' } });
    const actions = (input.getActions ? input.getActions() : DEFAULT_ACTIONS);
    const binds = input.getBindings ? input.getBindings() : {};
    for (const group of ACTION_GROUPS) {
      const inGroup = actions.filter((a) => a.group === group);
      if (!inGroup.length) continue;
      el('div', { class: 'sm-bindgroup', text: group, parent: body });
      for (const a of inGroup) {
        const row = el('div', { class: 'sm-bind', parent: body });
        el('span', { class: 'sm-bl', text: a.label, parent: row });
        const code = binds[a.id] || a.code;
        const keyEl = el('button', {
          class: 'sm-key' + (a.fixed ? ' sm-fixed' : ''), text: codeLabel(code), attrs: { 'data-action': a.id },
          parent: row,
        });
        if (!a.fixed) keyEl.addEventListener('click', () => beginCapture(a.id, keyEl, code));
      }
    }
  }

  function render() {
    cancelCapture();
    // detach previous subscriptions (e.g. fullscreen onChange) before re-render
    unsubscribers.forEach((u) => { try { u(); } catch (e) { /* ignore */ } });
    unsubscribers = [];
    for (const id in tabEls) tabEls[id].classList.toggle('sm-active', id === active);
    body.innerHTML = '';
    if (active === 'graphics') renderGraphics();
    else if (active === 'audio') renderAudio();
    else renderControls();
    resetBtn.textContent = active === 'controls' ? 'RESET KEYS' : 'RESET TAB';
  }

  /* ---------- keybind capture ---------- */
  function beginCapture(id, keyEl, prevCode) {
    cancelCapture();
    capturing = { id, keyEl, prevCode };
    keyEl.classList.add('sm-capturing');
    keyEl.textContent = 'Press\u2026';
    document.addEventListener('keydown', onCaptureKey, true);
  }
  function cancelCapture() {
    if (!capturing) return;
    document.removeEventListener('keydown', onCaptureKey, true);
    capturing = null;
  }
  function onCaptureKey(e) {
    if (!capturing) return;
    e.preventDefault(); e.stopPropagation();
    const code = e.code;
    if (code === 'Escape') { cancelCapture(); render(); return; }       // cancel
    const id = capturing.id, prev = capturing.prevCode;
    cancelCapture();
    try {
      // Resolve conflicts by swapping: whoever held `code` inherits our old key.
      const binds = input.getBindings ? input.getBindings() : {};
      for (const otherId in binds) {
        if (otherId !== id && binds[otherId] === code) {
          if (input.setBinding) input.setBinding(otherId, prev);
        }
      }
      if (input.setBinding) input.setBinding(id, code);
    } catch (err) { /* ignore */ }
    render();
  }

  function resetCurrentTab() {
    if (active === 'controls') {
      try { if (input.resetBindings) input.resetBindings(); } catch (e) { /* ignore */ }
      render();
      return;
    }
    if (active === 'audio') {
      try { audio.setMasterVolume(0.8); store.set('kurukshetra.ui.muted', false); } catch (e) { /* ignore */ }
      render();
      return;
    }
    if (active === 'graphics') {
      try { graphics.setTier('auto'); if (graphics.setFpsVisible) graphics.setFpsVisible(false); } catch (e) { /* ignore */ }
      render();
    }
  }

  /* ---------- visibility ---------- */
  let open_ = false;
  function open(tab) {
    if (tab && tabEls[tab]) active = tab;
    render();
    overlay.classList.add('sm-show');
    open_ = true;
  }
  function close() {
    cancelCapture();
    overlay.classList.remove('sm-show');
    open_ = false;
    if (onClose) { try { onClose(); } catch (e) { /* ignore */ } }
  }
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  // Esc closes settings (capture phase, so it doesn't also toggle game pause).
  function onEsc(e) {
    if (!open_ || capturing) return;          // while capturing, Esc cancels the bind (handled above)
    if (e.code === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
  }
  document.addEventListener('keydown', onEsc, true);

  // keep open UI in sync if a lane changes a value live (optional adapters)
  if (typeof graphics.onChange === 'function') { try { const o = graphics.onChange(() => { if (open_ && active === 'graphics') render(); }); if (typeof o === 'function') unsubscribers.push(o); } catch (e) { /* ignore */ } }

  return {
    open, close,
    isOpen: () => open_,
    dispose() {
      cancelCapture();
      document.removeEventListener('keydown', onEsc, true);
      unsubscribers.forEach((u) => { try { u(); } catch (e) { /* ignore */ } });
      removeNode(overlay);
    },
  };
}

export default setupSettingsMenu;
