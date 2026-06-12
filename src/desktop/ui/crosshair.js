/**
 * desktop/ui/crosshair.js — desktop combat reticle: visibility + dynamic spread
 * + hit-markers. Owned by the desktop UI lane (stream "b").
 *
 * The flat build shipped a static reticle (#crosshair in index.html) that was
 * always on. This module replaces it, during play, with a self-contained,
 * fully-owned reticle that:
 *   - shows ONLY while combat is live (start/pause/shop/death hide it),
 *   - BLOOMS its gap on every shot and while moving/airborne (dynamic spread),
 *     then settles back, and
 *   - flashes a HIT-MARKER (white = hit, gold = headshot, red = kill) on
 *     confirmed damage.
 *
 * Backwards compatible: the existing main.js call
 *   setupCrosshair({ shouldShow: () => live });
 * keeps working with NO changes — the dynamic spread already self-drives off the
 * global `player:fire` event main.js dispatches, and hit-markers fire off an
 * optional `player:hit` event. For richer feedback the integrator can call the
 * returned handle directly (see INTEGRATION below).
 *
 * ============================ INTEGRATION (main.js) =========================
 * Already wired (no change needed): visibility via shouldShow; spread bloom on
 * each `document` 'player:fire'.
 *
 * Recommended extra wiring for full feel (all OPTIONAL):
 *   const cross = setupCrosshair({ shouldShow: () => started && !player.dead && !gameOverlayPaused() });
 *   // (a) bloom from movement/airborne — feed a 0..1 intensity each frame:
 *   //     cross.setMoving(Math.min(controller.currentSpeed / controller.sprintSpeed, 1));
 *   // (b) hit-markers — call on a confirmed hit (or dispatch the event below):
 *   //     cross.onHit({ kill: bool, headshot: bool });
 *   //   OR, with zero coupling, anywhere a hit is detected:
 *   //     document.dispatchEvent(new CustomEvent('player:hit', { detail: { kill, headshot } }));
 *   // (c) reload feedback: cross.onReload();  // or document 'player:reload' (auto)
 *
 * Persistence/customisation (OPTIONAL): pass opts.store (persistence lane) +
 * opts.config to theme the reticle; defaults are localStorage-backed via
 * KEYS.crosshair / KEYS.hitMarkers. None of this edits other lanes.
 *
 * @param {Object} opts
 * @param {Function}   opts.shouldShow  () => bool: combat is live
 * @param {HTMLElement}[opts.element]    the legacy static reticle (default #crosshair) — hidden while ours is active
 * @param {boolean}   [opts.enhanced=true]  false => legacy behaviour (just toggle the static reticle's opacity)
 * @param {boolean}   [opts.autoEvents=true] listen for document 'player:fire'/'player:hit'/'player:reload'
 * @param {Object}    [opts.store]       persistence adapter (KEYS.* ); defaults to localStorage
 */
import { injectStyle, removeNode, clamp, createDefaultStore, KEYS } from './_shared.js';

const STYLE_ID = 'dx-crosshair-style';
const STYLE = `
#dx-crosshair {
  position: fixed; left: 50%; top: 50%; width: 0; height: 0; z-index: 40;
  pointer-events: none; opacity: 0; transition: opacity 0.18s ease;
}
#dx-crosshair.dx-on { opacity: 1; }
#dx-crosshair .dx-dot {
  position: absolute; left: 50%; top: 50%; width: 3px; height: 3px; border-radius: 50%;
  transform: translate(-50%, -50%);
  background: var(--xh, #ffd76b); box-shadow: 0 0 5px rgba(255, 200, 100, 0.7);
}
#dx-crosshair .dx-tick {
  position: absolute; left: 50%; top: 50%; background: var(--xh, #ffd76b);
  box-shadow: 0 0 4px rgba(0,0,0,0.6); border-radius: 1px;
}
#dx-crosshair .dx-up, #dx-crosshair .dx-down { width: 2px; height: 7px; }
#dx-crosshair .dx-left, #dx-crosshair .dx-right { width: 7px; height: 2px; }
#dx-crosshair .dx-ring {
  position: absolute; left: 50%; top: 50%; width: 30px; height: 30px; border-radius: 50%;
  transform: translate(-50%, -50%);
  border: 1px solid rgba(255, 215, 130, 0.16);
}
/* hit-marker: four diagonal ticks that pop + fade on a confirmed hit */
#dx-hit {
  position: absolute; left: 50%; top: 50%; width: 0; height: 0; opacity: 0;
}
#dx-hit .dx-hm {
  position: absolute; left: 50%; top: 50%; width: 2px; height: 9px; border-radius: 1px;
  background: var(--hm, #fff3d0); box-shadow: 0 0 6px rgba(0,0,0,0.7);
}
#dx-hit .dx-hm.a { transform: translate(-50%, -50%) rotate(45deg)  translateY(-13px); }
#dx-hit .dx-hm.b { transform: translate(-50%, -50%) rotate(135deg) translateY(-13px); }
#dx-hit .dx-hm.c { transform: translate(-50%, -50%) rotate(225deg) translateY(-13px); }
#dx-hit .dx-hm.d { transform: translate(-50%, -50%) rotate(315deg) translateY(-13px); }
#dx-hit.dx-pop { animation: dx-hit-pop 0.34s ease-out; }
@keyframes dx-hit-pop {
  0%   { opacity: 0; transform: scale(0.5); }
  18%  { opacity: 1; transform: scale(1.18); }
  100% { opacity: 0; transform: scale(1.0); }
}
@media (prefers-reduced-motion: reduce) {
  #dx-crosshair { transition: none; }
  #dx-hit.dx-pop { animation-duration: 0.18s; }
}
`;

// Spread tuning (in px of gap from centre to the inner end of each tick).
const BASE_GAP = 5;
const MAX_GAP = 24;
const FIRE_KICK = 0.55;    // spread added per shot (0..1)
const DECAY_PER_S = 6.5;   // how fast spread relaxes toward its floor
const MOVE_MAX = 0.5;      // movement contributes up to this much floor spread

export function setupCrosshair(opts = {}) {
  const shouldShow = typeof opts.shouldShow === 'function' ? opts.shouldShow : () => true;
  const enhanced = opts.enhanced !== false;
  const autoEvents = opts.autoEvents !== false;
  const store = opts.store || createDefaultStore();
  const legacy = opts.element || document.getElementById('crosshair');

  // ----- legacy fallback: just toggle the static reticle, original behaviour -----
  if (!enhanced) {
    if (!legacy) return { refresh() {}, onHit() {}, onFire() {}, onReload() {}, setMoving() {}, setSpread() {}, dispose() {} };
    legacy.style.transition = legacy.style.transition || 'opacity 0.2s ease';
    let shown = null;
    const refresh = () => {
      let want = true; try { want = !!shouldShow(); } catch (e) { want = true; }
      if (want === shown) return; shown = want; legacy.style.opacity = want ? '1' : '0';
    };
    refresh();
    const t = setInterval(refresh, 200);
    return { refresh, onHit() {}, onFire() {}, onReload() {}, setMoving() {}, setSpread() {}, dispose() { clearInterval(t); legacy.style.opacity = ''; } };
  }

  injectStyle(STYLE_ID, STYLE);

  // Hide the static reticle for the lifetime of the enhanced one (restored on dispose).
  let legacyDisplay = '';
  if (legacy) { legacyDisplay = legacy.style.display; legacy.style.display = 'none'; }

  // Build our reticle.
  const root = document.createElement('div');
  root.id = 'dx-crosshair';
  const reticleColor = opts.color || store.get(KEYS.crosshair, '') || '#ffd76b';
  root.style.setProperty('--xh', reticleColor);
  const showRing = opts.ring !== false;
  root.innerHTML =
    (showRing ? '<div class="dx-ring"></div>' : '') +
    '<div class="dx-dot"></div>' +
    '<div class="dx-tick dx-up"></div>' +
    '<div class="dx-tick dx-down"></div>' +
    '<div class="dx-tick dx-left"></div>' +
    '<div class="dx-tick dx-right"></div>' +
    '<div id="dx-hit"><div class="dx-hm a"></div><div class="dx-hm b"></div><div class="dx-hm c"></div><div class="dx-hm d"></div></div>';
  document.body.appendChild(root);

  const up = root.querySelector('.dx-up');
  const down = root.querySelector('.dx-down');
  const left = root.querySelector('.dx-left');
  const right = root.querySelector('.dx-right');
  const hit = root.querySelector('#dx-hit');
  const hitOn = opts.hitMarkers != null ? !!opts.hitMarkers : store.getBool(KEYS.hitMarkers, true);

  let shown = false;
  let spread = 0;        // dynamic 0..1
  let moveFloor = 0;     // movement-driven floor 0..MOVE_MAX
  let raf = 0;
  let last = 0;
  let disposed = false;

  function applyGap(gapPx) {
    // Anchor each tick's inner edge at centre, then push it outward by gapPx.
    up.style.transform = `translate(-50%, -100%) translateY(-${gapPx}px)`;
    down.style.transform = `translate(-50%, 0%) translateY(${gapPx}px)`;
    left.style.transform = `translate(-100%, -50%) translateX(-${gapPx}px)`;
    right.style.transform = `translate(0%, -50%) translateX(${gapPx}px)`;
  }
  applyGap(BASE_GAP);

  function setShown(on) {
    if (on === shown) return;
    shown = on;
    root.classList.toggle('dx-on', on);
  }

  function frame(ts) {
    if (disposed) return;
    raf = requestAnimationFrame(frame);
    const dt = last ? Math.min(0.05, (ts - last) / 1000) : 0;
    last = ts;

    let want = false; try { want = !!shouldShow(); } catch (e) { want = false; }
    setShown(want);

    // Relax spread toward its movement floor (never below it), exponential decay.
    const floor = moveFloor;
    if (spread > floor) spread = floor + (spread - floor) * Math.exp(-DECAY_PER_S * dt);
    if (spread < floor) spread = floor + (spread - floor) * Math.exp(-DECAY_PER_S * dt);
    if (Math.abs(spread - floor) < 0.001) spread = floor;

    if (want) applyGap(BASE_GAP + (MAX_GAP - BASE_GAP) * clamp(spread, 0, 1));
  }
  raf = requestAnimationFrame(frame);

  // ----- public feedback API -----
  function onFire() { spread = clamp(spread + FIRE_KICK, 0, 1); }
  function onReload() { spread = clamp(spread + 0.35, 0, 1); }
  function setMoving(intensity01) { moveFloor = clamp(intensity01, 0, 1) * MOVE_MAX; }
  function setSpread(v01) { spread = clamp(v01, 0, 1); }
  function onHit(info) {
    if (!hitOn || !hit) return;
    const kill = !!(info && info.kill);
    const head = !!(info && info.headshot);
    const color = kill ? '#ff5a4d' : head ? '#ffe08a' : '#fff3d0';
    hit.style.setProperty('--hm', color);
    // restart the pop animation
    hit.classList.remove('dx-pop');
    void hit.offsetWidth;
    hit.classList.add('dx-pop');
  }

  // ----- optional zero-coupling event listeners -----
  const onFireEvt = () => onFire();
  const onReloadEvt = () => onReload();
  const onHitEvt = (e) => onHit(e && e.detail);
  if (autoEvents) {
    document.addEventListener('player:fire', onFireEvt);
    document.addEventListener('player:reload', onReloadEvt);
    document.addEventListener('player:hit', onHitEvt);
  }

  return {
    refresh() { /* spread loop self-refreshes; kept for API compat */ },
    onFire, onReload, onHit, setMoving, setSpread,
    /** Recolor the reticle (also persisted via KEYS.crosshair when store is the default). */
    setColor(c) { if (c) { root.style.setProperty('--xh', c); try { store.set(KEYS.crosshair, c); } catch (e) { /* ignore */ } } },
    dispose() {
      disposed = true;
      if (raf) cancelAnimationFrame(raf);
      if (autoEvents) {
        document.removeEventListener('player:fire', onFireEvt);
        document.removeEventListener('player:reload', onReloadEvt);
        document.removeEventListener('player:hit', onHitEvt);
      }
      removeNode(root);
      if (legacy) legacy.style.display = legacyDisplay;
    },
  };
}

export default setupCrosshair;
