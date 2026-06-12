/**
 * desktop/ui/hud.js — desktop HUD extras: a keybinding-aware controls overlay.
 * Owned by the desktop UI lane (stream "b").
 *
 * Adds a small always-available "?" button (bottom-left) that opens a scoped
 * controls cheat-sheet. Unlike the flat build's hard-coded list, this overlay is
 * grouped (Movement / Combat / Weapons / Abilities / System) and reflects the
 * player's LIVE keybindings — so when a key is remapped in Settings → Controls,
 * the cheat-sheet updates automatically. Self-contained DOM (#dh-* ids + an
 * injected <style>) so it never collides with index.html, the gameplay HUD, the
 * GameDirector HUD, or the ability bar.
 *
 * ============================ INTEGRATION (main.js) =========================
 * Drop-in: the existing call `setupDesktopHud()` keeps working unchanged.
 * Optional wiring for a fully live cheat-sheet + a Settings shortcut:
 *   const hud = setupDesktopHud({
 *     // reflect remaps from the input lane (else falls back to KEYS.bindings):
 *     getBindings: () => inputConfig.getBindings(),       // { actionId: 'KeyCode' }
 *     onBindingsChanged: (cb) => inputConfig.onChange(cb),// subscribe; return unsub
 *     onOpenSettings: () => settings.open('controls'),    // wire to settingsMenu.js
 *   });
 * The action ids/labels are the canonical list in _shared.js (DEFAULT_ACTIONS),
 * shared with Settings → Controls so the two always agree.
 *
 * @param {Object}   [opts]
 * @param {Function} [opts.getBindings]       () => ({ actionId: code }) live binds
 * @param {Function} [opts.onBindingsChanged] (cb) => unsubscribe; refreshes on change
 * @param {Function} [opts.onOpenSettings]    () => void; shows a "Rebind in Settings" button
 * @param {Object}   [opts.store]             persistence adapter (defaults to localStorage)
 */
import { el, injectStyle, removeNode, createDefaultStore, KEYS, DEFAULT_ACTIONS, ACTION_GROUPS, codeLabel } from './_shared.js';

const STYLE_ID = 'dh-style';
const STYLE = `
#dh-help-btn {
  position: fixed; left: 12px; bottom: 12px; z-index: 60; width: 38px; height: 38px;
  border-radius: 9px; cursor: pointer; pointer-events: auto;
  background: linear-gradient(135deg, #d9a528, #8b6508); color: #1a0a05;
  border: 1px solid #ffd76b; font-family: 'Georgia', serif; font-size: 19px; font-weight: bold;
  display: flex; align-items: center; justify-content: center;
  box-shadow: 0 2px 12px rgba(0,0,0,0.5); transition: transform 0.15s ease;
}
#dh-help-btn:hover { transform: translateY(-2px) scale(1.05); }
#dh-help-btn:active { transform: scale(0.94); }
#dh-overlay {
  position: fixed; inset: 0; z-index: 145; display: none;
  background: rgba(8,3,3,0.86); align-items: center; justify-content: center; padding: 20px;
  font-family: 'Georgia','Times New Roman',serif;
}
#dh-overlay.dh-show { display: flex; animation: dh-fade 0.2s ease; }
#dh-card {
  background: linear-gradient(150deg, rgba(62,24,13,0.97), rgba(22,9,5,0.98));
  border: 1px solid #b8860b; border-radius: 16px; padding: 22px 26px;
  width: min(520px, 94vw); max-height: 86vh; overflow-y: auto;
  box-shadow: 0 12px 40px rgba(0,0,0,0.65), inset 0 1px 0 rgba(255,220,150,0.1);
}
#dh-card h3 { color: #ffd76b; font-size: 22px; margin-bottom: 6px; letter-spacing: 2px; text-align: center; }
#dh-card .dh-tip { color: #a07b45; font-size: 12px; text-align: center; margin-bottom: 12px; font-style: italic; }
.dh-group { color: #d4a55a; font-size: 11px; letter-spacing: 2px; text-transform: uppercase;
  margin: 14px 0 4px; border-top: 1px solid rgba(184,134,11,0.28); padding-top: 9px; }
.dh-cols { display: grid; grid-template-columns: 1fr 1fr; gap: 0 22px; }
@media (max-width: 460px) { .dh-cols { grid-template-columns: 1fr; } }
.dh-row { display: flex; justify-content: space-between; align-items: baseline; gap: 14px; padding: 5px 2px; }
.dh-row .dh-label { color: #c9a565; font-size: 13px; }
.dh-row .dh-keys {
  color: #fff3d0; font-weight: bold; font-family: 'Courier New', monospace; font-size: 12px;
  letter-spacing: 0.5px; text-align: right; white-space: nowrap;
}
.dh-kbd { display: inline-block; background: rgba(20,9,5,0.9); border: 1px solid #6b3a1a;
  border-radius: 5px; padding: 1px 7px; margin-left: 4px; color: #ffe6a0; }
#dh-actions { display: flex; gap: 10px; margin-top: 18px; }
#dh-actions button {
  flex: 1; background: linear-gradient(135deg, #d9a528, #8b6508);
  color: #1a0a05; border: 2px solid #ffd76b; border-radius: 10px; padding: 11px;
  font-size: 15px; font-weight: bold; font-family: inherit; cursor: pointer; pointer-events: auto;
  letter-spacing: 1px; transition: transform 0.15s ease;
}
#dh-actions button.dh-sec { background: rgba(40,16,8,0.9); color: #e8c789; border: 1px solid #6b3a1a; }
#dh-actions button:active { transform: scale(0.98); }
@keyframes dh-fade { from { opacity: 0; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { #dh-overlay.dh-show { animation: none; } }
`;

// A couple of synthetic, mouse-driven rows the canonical action list doesn't
// cover (they aren't keyboard-rebindable), shown per group for completeness.
const SYNTHETIC = {
  Movement: [{ label: 'Look', keys: 'Mouse' }],
};

export function setupDesktopHud(opts = {}) {
  const store = opts.store || createDefaultStore();

  function resolveBindings() {
    if (typeof opts.getBindings === 'function') {
      try { const b = opts.getBindings(); if (b) return b; } catch (e) { /* fall through */ }
    }
    let saved = {};
    try { saved = JSON.parse(store.get(KEYS.bindings, '') || '{}') || {}; } catch (e) { saved = {}; }
    const out = {};
    for (const a of DEFAULT_ACTIONS) out[a.id] = saved[a.id] || a.code;
    return out;
  }

  injectStyle(STYLE_ID, STYLE);

  const btn = el('button', {
    id: 'dh-help-btn', attrs: { type: 'button', 'aria-label': 'Controls' }, text: '?', parent: document.body,
  });

  const overlay = el('div', { id: 'dh-overlay', parent: document.body });
  const card = el('div', { id: 'dh-card', parent: overlay });
  el('h3', { text: 'Controls', parent: card });
  el('div', { class: 'dh-tip', text: 'Keyboard + Mouse \u00b7 rebind any key in Settings \u2192 Controls', parent: card });
  const body = el('div', { parent: card });

  function rowsFor(group, binds) {
    const wrap = el('div', { class: 'dh-cols' });
    for (const s of (SYNTHETIC[group] || [])) {
      const r = el('div', { class: 'dh-row', parent: wrap });
      el('span', { class: 'dh-label', text: s.label, parent: r });
      el('span', { class: 'dh-keys', text: s.keys, parent: r });
    }
    for (const a of DEFAULT_ACTIONS) {
      if (a.group !== group) continue;
      const r = el('div', { class: 'dh-row', parent: wrap });
      el('span', { class: 'dh-label', text: a.label, parent: r });
      el('span', { class: 'dh-keys', html: '<span class="dh-kbd">' + codeLabel(binds[a.id] || a.code) + '</span>', parent: r });
    }
    return wrap;
  }

  function render() {
    body.innerHTML = '';
    const binds = resolveBindings();
    for (const group of ACTION_GROUPS) {
      el('div', { class: 'dh-group', text: group, parent: body });
      body.appendChild(rowsFor(group, binds));
    }
  }
  render();

  const actions = el('div', { id: 'dh-actions', parent: card });
  if (typeof opts.onOpenSettings === 'function') {
    el('button', {
      text: 'REBIND KEYS', parent: actions,
      on: { click: () => { close(); try { opts.onOpenSettings(); } catch (e) { /* ignore */ } } },
    });
  }
  const closeBtn = el('button', { class: typeof opts.onOpenSettings === 'function' ? 'dh-sec' : '', text: 'CLOSE', parent: actions });

  function open() { render(); overlay.classList.add('dh-show'); }
  function close() { overlay.classList.remove('dh-show'); }

  btn.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

  // Live refresh when bindings change (input lane subscription or store).
  let unsub = () => {};
  if (typeof opts.onBindingsChanged === 'function') {
    try { unsub = opts.onBindingsChanged(render) || (() => {}); } catch (e) { unsub = () => {}; }
  } else {
    unsub = store.subscribe((k) => { if (k === KEYS.bindings) render(); });
  }

  return {
    open, close, refresh: render,
    dispose() { try { unsub(); } catch (e) { /* ignore */ } [btn, overlay].forEach(removeNode); },
  };
}

export default setupDesktopHud;
