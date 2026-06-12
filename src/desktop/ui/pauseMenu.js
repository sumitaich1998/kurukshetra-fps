/**
 * desktop/ui/pauseMenu.js — mouse-native PAUSE menu (resume / restart / settings
 * / quit). Owned by the desktop UI lane (stream "b").
 *
 * A self-contained, centered pause overlay (scoped #pm-* DOM + injected style)
 * with a vertical, mouse-first button stack:
 *   RESUME · RESTART · SETTINGS · QUIT TO MENU
 * RESTART and QUIT use a one-click confirm guard so a stray click never throws
 * away a run. It can show the live difficulty / wave / map via an optional
 * getInfo() adapter.
 *
 * It imports NOTHING from other lanes; every action is an injected callback so it
 * stays decoupled and testable, and it never freezes the sim itself — the freeze
 * stays owned by the GameDirector (game/gameplay.js). This module is purely the
 * desktop face of "paused".
 *
 * ============================ INTEGRATION (main.js) =========================
 * The GameDirector already FREEZES the sim (its `isPaused` gates the animate
 * loop) and ships a minimal built-in pause modal. To use THIS richer desktop menu
 * instead, drive it from the director's pause hooks and hide the built-in modal.
 *
 *   import { setupPauseMenu } from './desktop/ui/pauseMenu.js';
 *
 *   const pause = setupPauseMenu({
 *     onResume:       () => gameDirector.resume(),       // closes + unfreezes
 *     onRestart:      () => location.reload(),           // matches GameDirector onRestart
 *     onOpenSettings: () => settings.open(),             // settingsMenu.js overlay (z above this)
 *     onQuit:         () => location.reload(),       // back to the main menu
 *     getInfo:        () => ({ difficulty: gameDirector.difficulty.label,
 *                              wave: player.wave, map: selectedMap }),  // OPTIONAL
 *   });
 *
 *   // Open/close from the director's existing freeze hooks (main.js GameDirector
 *   // opts). These already fire on pause()/resume():
 *   //   onPause:  () => { controller.setEnabled(false); ...; pause.open(); }
 *   //   onResume: () => { ...; pause.close(); }
 *
 *   // Suppress the GameDirector's built-in pause modal so only ONE shows. Either
 *   // inject a tiny CSS rule for its element, or pass its selector here:
 *   //   setupPauseMenu({ ..., hideDirectorPauseSelector: '#gd-pause' });
 *   // (The freeze still works — we only hide the director's *modal*, not pause().)
 *
 * If you are NOT using the GameDirector, call pause.open()/close() yourself and
 * wire onResume to your own unfreeze.
 *
 * @param {Object} [opts]
 * @param {Function}[opts.onResume]       () => void
 * @param {Function}[opts.onRestart]      () => void (default: location.reload())
 * @param {Function}[opts.onOpenSettings] () => void (omitted -> no Settings button)
 * @param {Function}[opts.onQuit]         () => void (omitted -> no Quit button)
 * @param {Function}[opts.getInfo]        () => ({ difficulty?, wave?, map? })
 * @param {string}  [opts.hideDirectorPauseSelector] CSS selector of a built-in modal to hide
 * @param {boolean} [opts.bindEscape=false] bind Esc to resume (leave false if GameDirector owns Esc)
 * @param {Object}  [opts.store]          persistence adapter (unused by default; reserved)
 * @returns {{ open:()=>void, close:()=>void, toggle:()=>void, isOpen:()=>boolean, dispose:()=>void }}
 */
import { el, injectStyle, removeNode } from './_shared.js';

const STYLE_ID = 'pm-style';
const STYLE = `
#pm-overlay {
  position: fixed; inset: 0; z-index: 1100; display: none;
  flex-direction: column; justify-content: center; align-items: center; padding: 22px;
  background: radial-gradient(ellipse at center, rgba(28,10,5,0.82) 0%, rgba(6,2,2,0.92) 100%);
  font-family: 'Georgia','Times New Roman',serif; color: #f5d089; user-select: none;
}
#pm-overlay.pm-show { display: flex; animation: pm-fade 0.2s ease; }
#pm-card {
  background: linear-gradient(150deg, rgba(62,24,13,0.98), rgba(20,8,5,0.99));
  border: 1px solid #b8860b; border-radius: 16px; padding: 28px 30px; width: min(380px, 92vw);
  box-shadow: 0 16px 50px rgba(0,0,0,0.7), inset 0 1px 0 rgba(255,220,150,0.1);
  animation: pm-rise 0.22s ease;
}
#pm-card h2 {
  color: #ffd76b; font-size: 30px; letter-spacing: 5px; text-align: center; margin-bottom: 4px;
  text-shadow: 0 0 22px rgba(255,180,80,0.4);
}
#pm-info { text-align: center; color: #c9a565; font-size: 12px; letter-spacing: 1px; margin-bottom: 18px; min-height: 16px; }
#pm-info .pm-dot { color: #6b3a1a; margin: 0 7px; }
#pm-info b { color: #ffe6a0; font-weight: bold; }
.pm-stack { display: flex; flex-direction: column; gap: 11px; }
.pm-btn {
  width: 100%; font-family: inherit; font-weight: bold; letter-spacing: 2px; font-size: 16px;
  cursor: pointer; pointer-events: auto; border-radius: 10px; padding: 14px;
  background: rgba(40,16,8,0.92); border: 1px solid #6b3a1a; color: #f5d089;
  transition: transform 0.14s ease, box-shadow 0.14s ease, border-color 0.14s ease, background 0.14s ease;
}
.pm-btn:hover { transform: translateY(-1px); border-color: #b8860b; }
.pm-btn:active { transform: scale(0.98); }
.pm-btn:focus-visible { outline: 2px solid #ffd76b; outline-offset: 2px; }
.pm-primary { background: linear-gradient(135deg, #d9a528, #8b6508); color: #1a0a05; border: 2px solid #ffd76b;
  box-shadow: 0 6px 20px rgba(255,180,80,0.30); }
.pm-primary:hover { transform: translateY(-2px); box-shadow: 0 10px 26px rgba(255,180,80,0.45); }
.pm-danger { color: #ffb59a; border-color: #7a2a1a; }
.pm-danger:hover { border-color: #c0392b; background: rgba(70,20,12,0.92); }
.pm-btn.pm-confirm { background: linear-gradient(135deg,#c0392b,#7a2a1a); color: #fff3e8; border-color: #ff7a55; }
#pm-foot { margin-top: 16px; text-align: center; color: #8b6f3a; font-size: 11px; letter-spacing: 0.5px; }
@keyframes pm-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes pm-rise { from { opacity: 0; transform: translateY(12px) scale(0.98); } to { opacity: 1; transform: translateY(0) scale(1); } }
@media (prefers-reduced-motion: reduce) { #pm-overlay.pm-show, #pm-card { animation: none; } }
`;

export function setupPauseMenu(opts = {}) {
  const onResume = typeof opts.onResume === 'function' ? opts.onResume : null;
  const onRestart = typeof opts.onRestart === 'function' ? opts.onRestart : () => { try { location.reload(); } catch (e) { /* ignore */ } };
  const onOpenSettings = typeof opts.onOpenSettings === 'function' ? opts.onOpenSettings : null;
  const onQuit = typeof opts.onQuit === 'function' ? opts.onQuit : null;
  const getInfo = typeof opts.getInfo === 'function' ? opts.getInfo : null;
  const bindEscape = !!opts.bindEscape;

  injectStyle(STYLE_ID, STYLE);

  // Optionally hide a built-in (e.g. GameDirector) pause modal so only one shows.
  if (opts.hideDirectorPauseSelector) {
    injectStyle('pm-hide-director', `${opts.hideDirectorPauseSelector}{display:none !important;}`);
  }

  const overlay = el('div', { id: 'pm-overlay', parent: document.body });
  const card = el('div', { id: 'pm-card', parent: overlay });
  el('h2', { text: 'PAUSED', parent: card });
  const info = el('div', { id: 'pm-info', parent: card });
  const stack = el('div', { class: 'pm-stack', parent: card });

  // Resume.
  el('button', {
    class: 'pm-btn pm-primary', attrs: { type: 'button' }, text: 'RESUME', parent: stack,
    on: { click: () => resume() },
  });

  // Restart (one-click confirm).
  const restartBtn = el('button', { class: 'pm-btn', attrs: { type: 'button' }, text: 'RESTART', parent: stack });
  guardConfirm(restartBtn, 'RESTART', 'RESTART \u2014 sure?', () => { close(); onRestart(); });

  // Settings (optional).
  if (onOpenSettings) {
    el('button', {
      class: 'pm-btn', attrs: { type: 'button' }, text: 'SETTINGS', parent: stack,
      on: { click: () => { try { onOpenSettings(); } catch (e) { /* ignore */ } } },
    });
  }

  // Quit to menu (optional, one-click confirm).
  if (onQuit) {
    const quitBtn = el('button', { class: 'pm-btn pm-danger', attrs: { type: 'button' }, text: 'QUIT TO MENU', parent: stack });
    guardConfirm(quitBtn, 'QUIT TO MENU', 'QUIT \u2014 lose this run?', () => { close(); onQuit(); });
  }

  el('div', { id: 'pm-foot', text: 'Esc resumes \u00b7 click to choose', parent: card });

  /* ---------- confirm guard ---------- */
  function guardConfirm(btn, baseLabel, confirmLabel, action) {
    let armed = false; let timer = 0;
    function disarm() { armed = false; btn.classList.remove('pm-confirm'); btn.textContent = baseLabel; if (timer) { clearTimeout(timer); timer = 0; } }
    btn.addEventListener('click', () => {
      if (armed) { disarm(); action(); return; }
      armed = true; btn.classList.add('pm-confirm'); btn.textContent = confirmLabel;
      timer = setTimeout(disarm, 3200);
    });
    // expose disarm so close() can reset every guard
    btn._pmDisarm = disarm;
  }
  function disarmAll() { stack.querySelectorAll('.pm-btn').forEach((b) => { if (typeof b._pmDisarm === 'function') b._pmDisarm(); }); }

  /* ---------- info line ---------- */
  function renderInfo() {
    if (!getInfo) { info.style.display = 'none'; return; }
    let i = null; try { i = getInfo() || null; } catch (e) { i = null; }
    if (!i) { info.innerHTML = ''; return; }
    const parts = [];
    if (i.map) parts.push('<b>' + String(i.map) + '</b>');
    if (i.difficulty) parts.push('<b>' + String(i.difficulty) + '</b>');
    if (i.wave != null) parts.push('Wave <b>' + String(i.wave) + '</b>');
    info.style.display = parts.length ? '' : 'none';
    info.innerHTML = parts.join('<span class="pm-dot">\u00b7</span>');
  }

  /* ---------- visibility ---------- */
  let open_ = false;
  function open() { disarmAll(); renderInfo(); overlay.classList.add('pm-show'); open_ = true; }
  function close() { disarmAll(); overlay.classList.remove('pm-show'); open_ = false; }
  function resume() { close(); if (onResume) { try { onResume(); } catch (e) { /* ignore */ } } }
  function toggle() { if (open_) resume(); else open(); }

  // Clicking the dim backdrop resumes (forgiving desktop behaviour).
  overlay.addEventListener('click', (e) => { if (e.target === overlay) resume(); });

  // Optional Esc-to-resume. OFF by default: the GameDirector typically owns Esc
  // (togglePause), which already drives open()/close() via its onPause/onResume.
  function onEsc(e) {
    if (!open_) return;
    if (e.code === 'Escape') { e.preventDefault(); e.stopPropagation(); resume(); }
  }
  if (bindEscape) document.addEventListener('keydown', onEsc, true);

  return {
    open, close, toggle,
    isOpen: () => open_,
    dispose() {
      if (bindEscape) document.removeEventListener('keydown', onEsc, true);
      removeNode(overlay);
    },
  };
}

export default setupPauseMenu;
