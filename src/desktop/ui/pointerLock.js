/**
 * desktop/ui/pointerLock.js — "click to play" pointer-lock prompt.
 *
 * Desktop FPS controls need the mouse captured (pointer lock) for mouse-look.
 * Pointer lock can drop at any time — the player presses Esc, alt-tabs, or clicks
 * outside the window — and the browser only re-grants it from inside a user
 * gesture. This module shows a full-screen "click to play" overlay whenever the
 * game is live but the pointer is NOT locked, and re-acquires the lock on click.
 *
 * It builds its OWN scoped DOM (#pl-* ids + an injected <style>) so it never
 * collides with index.html or the gameplay HUD, mirroring abilities.js.
 *
 * It deliberately does NOT show while a menu/pause/shop overlay is open (the
 * caller's shouldShow() returns false then) so it never stacks on those screens.
 *
 * PHASE 2 (UI worker, stream "b") owns this file: styling, copy, key hints, a
 * "paused" vs "focus lost" variant, etc. Keep setupPointerLockPrompt's shape.
 *
 * The copy is now themeable via opts (defaults are unchanged), so the integrator
 * can localize it or swap in a "paused / resume" variant without forking this
 * module.
 *
 * @param {Object} opts
 * @param {HTMLElement} opts.canvas        the pointer-lock target (game canvas)
 * @param {Object}      opts.controller    FPSController (requestPointerLock + enabled)
 * @param {Function}    opts.shouldShow    () => bool: game live & no blocking overlay
 * @param {Function}    opts.onEngage      () => void: re-acquire lock / resume
 * @param {string}     [opts.title]        headline copy (default "Click to Play")
 * @param {string}     [opts.subtitle]     body copy (default re-capture prompt)
 * @param {string}     [opts.keysHtml]     key-hint row HTML (default WASD/Mouse/…)
 */
const STYLE = `
#pl-prompt {
  position: fixed; inset: 0; z-index: 90; display: none;
  flex-direction: column; justify-content: center; align-items: center;
  text-align: center; cursor: pointer; user-select: none;
  background: radial-gradient(ellipse at center, rgba(20,8,4,0.42) 0%, rgba(8,3,3,0.72) 100%);
  font-family: 'Georgia','Times New Roman',serif; color: #f5d089;
  -webkit-tap-highlight-color: transparent;
}
#pl-prompt.pl-show { display: flex; animation: pl-fade 0.25s ease; }
#pl-prompt .pl-ring {
  width: 86px; height: 86px; border-radius: 50%;
  border: 2px solid rgba(255,215,130,0.55);
  box-shadow: 0 0 26px rgba(255,180,80,0.35), inset 0 0 22px rgba(255,180,80,0.18);
  display: flex; align-items: center; justify-content: center; margin-bottom: 22px;
  animation: pl-pulse 1.8s ease-in-out infinite;
}
#pl-prompt .pl-ring::before {
  content: ''; width: 8px; height: 8px; border-radius: 50%;
  background: #ffd76b; box-shadow: 0 0 10px rgba(255,200,100,0.9);
}
#pl-prompt .pl-title {
  font-size: clamp(22px, 4vw, 34px); font-weight: bold; letter-spacing: 2px;
  color: #ffd76b; text-shadow: 0 2px 10px rgba(0,0,0,0.9), 0 0 22px rgba(255,180,80,0.35);
  margin-bottom: 10px;
}
#pl-prompt .pl-sub {
  font-size: clamp(12px, 2vw, 15px); color: #c9a565; line-height: 1.8; letter-spacing: 0.5px;
  max-width: 540px; padding: 0 18px;
}
#pl-prompt .pl-keys { margin-top: 14px; color: #a07b45; font-size: 12px; letter-spacing: 0.5px; }
#pl-prompt .pl-keys b { color: #f5d089; font-family: 'Courier New', monospace; }
@keyframes pl-fade { from { opacity: 0; } to { opacity: 1; } }
@keyframes pl-pulse {
  0%,100% { transform: scale(1); box-shadow: 0 0 22px rgba(255,180,80,0.30), inset 0 0 20px rgba(255,180,80,0.15); }
  50%     { transform: scale(1.08); box-shadow: 0 0 34px rgba(255,200,110,0.55), inset 0 0 26px rgba(255,200,110,0.25); }
}
@media (prefers-reduced-motion: reduce) {
  #pl-prompt.pl-show { animation: none; }
  #pl-prompt .pl-ring { animation: none; }
}
`;

export function setupPointerLockPrompt(opts = {}) {
  const canvas = opts.canvas || document.getElementById('game-canvas');
  const controller = opts.controller || null;
  const shouldShow = typeof opts.shouldShow === 'function' ? opts.shouldShow : () => false;
  const onEngage = typeof opts.onEngage === 'function' ? opts.onEngage : null;

  const style = document.createElement('style');
  style.id = 'pl-style';
  style.textContent = STYLE;
  document.head.appendChild(style);

  const title = opts.title || 'Click to Play';
  const subtitle = opts.subtitle || 'Your mouse is released. Click anywhere to capture it and keep fighting.';
  const keysHtml = opts.keysHtml ||
    '<b>WASD</b> move &middot; <b>Mouse</b> look &middot; <b>Click</b> fire &middot; ' +
    '<b>R</b> reload &middot; <b>Space</b> jump &middot; <b>Esc</b> pause';

  const el = document.createElement('div');
  el.id = 'pl-prompt';
  el.innerHTML =
    '<div class="pl-ring"></div>' +
    '<div class="pl-title">' + title + '</div>' +
    '<div class="pl-sub">' + subtitle + '</div>' +
    '<div class="pl-keys">' + keysHtml + '</div>';
  document.body.appendChild(el);

  let shown = false;
  function isLocked() { return document.pointerLockElement === canvas; }
  function setShown(on) {
    if (on === shown) return;
    shown = on;
    el.classList.toggle('pl-show', on);
  }
  function refresh() {
    let want = false;
    try { want = !!shouldShow() && !isLocked(); } catch (e) { want = false; }
    setShown(want);
  }

  function engage() {
    if (onEngage) { try { onEngage(); return; } catch (e) { /* fall through */ } }
    if (controller && typeof controller.requestPointerLock === 'function') controller.requestPointerLock();
  }

  el.addEventListener('click', (e) => { e.preventDefault(); engage(); });
  document.addEventListener('pointerlockchange', refresh);
  // Light poll covers state transitions that don't emit pointerlockchange
  // (game start, death, pause/shop open & close).
  const timer = setInterval(refresh, 250);

  refresh();

  return {
    refresh,
    dispose() {
      clearInterval(timer);
      document.removeEventListener('pointerlockchange', refresh);
      if (el.parentNode) el.parentNode.removeChild(el);
      if (style.parentNode) style.parentNode.removeChild(style);
    },
  };
}

export default setupPointerLockPrompt;
