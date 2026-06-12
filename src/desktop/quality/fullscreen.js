/**
 * desktop/quality/fullscreen.js — desktop fullscreen + display handling.
 *
 * Thin, dependency-free wrapper over the Fullscreen API (with the WebKit-prefixed
 * fallbacks Safari/older Chrome use). Entering/exiting fullscreen fires a normal
 * window 'resize', which main.js already forwards to the render pipeline
 * (pipeline.setSize), so the canvas + post-FX chain re-fit automatically — and on
 * desktop the renderer also re-applies the pixel ratio when the display DPR
 * changes, so going fullscreen on a high-DPR panel stays crisp.
 *
 * Enhancements owned by this lane:
 *   - Remembers the user's fullscreen PREFERENCE (localStorage) and keeps it in
 *     sync with the real state, so the Settings toggle reflects intent across
 *     reloads. (Browsers can't silently re-enter fullscreen without a fresh user
 *     gesture, so the preference is applied on the next interaction via
 *     applyPreferred(), not forced on load.)
 *   - getRefreshRate(): best-effort display refresh hint for UI/telemetry.
 *
 * The setupFullscreen() return shape is STABLE (main.js relies on
 * isFullscreen/onChange/toggle/enter/exit) — new members are additive.
 *
 * Usage:
 *   const fs = setupFullscreen({ element: document.documentElement });
 *   fs.toggle();                 // enter/exit (also records the preference)
 *   fs.isFullscreen();           // -> boolean
 *   fs.getPreferred();           // -> boolean (persisted intent)
 *   const off = fs.onChange((on) => updateButton(on));
 */
export const FULLSCREEN_PREF_KEY = 'kurukshetra.gfx.fullscreen';

export function setupFullscreen({ element } = {}) {
  const target = element || document.documentElement;

  function isFullscreen() {
    return !!(document.fullscreenElement || document.webkitFullscreenElement);
  }

  function getPreferred() {
    try { return localStorage.getItem(FULLSCREEN_PREF_KEY) === '1'; } catch (e) { return false; }
  }

  function setPreferred(on) {
    try { localStorage.setItem(FULLSCREEN_PREF_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
  }

  function enter() {
    setPreferred(true);
    try {
      const req = target.requestFullscreen || target.webkitRequestFullscreen;
      if (req) return Promise.resolve(req.call(target)).catch(() => {});
    } catch (e) { /* ignore — unsupported / blocked without a user gesture */ }
    return Promise.resolve();
  }

  function exit() {
    setPreferred(false);
    try {
      const ex = document.exitFullscreen || document.webkitExitFullscreen;
      if (ex) return Promise.resolve(ex.call(document)).catch(() => {});
    } catch (e) { /* ignore */ }
    return Promise.resolve();
  }

  function toggle() { return isFullscreen() ? exit() : enter(); }

  /**
   * Apply the persisted preference. Must be called from within a user gesture
   * (click/keydown) — browsers reject programmatic fullscreen otherwise. Safe to
   * call when already in the desired state (no-op).
   */
  function applyPreferred() {
    const want = getPreferred();
    if (want && !isFullscreen()) return enter();
    if (!want && isFullscreen()) return exit();
    return Promise.resolve();
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return () => {};
    const handler = () => {
      // Keep the persisted preference aligned with reality (covers the user
      // pressing Esc / F11 outside our toggle).
      setPreferred(isFullscreen());
      try { cb(isFullscreen()); } catch (e) { /* keep alive */ }
    };
    document.addEventListener('fullscreenchange', handler);
    document.addEventListener('webkitfullscreenchange', handler);
    return () => {
      document.removeEventListener('fullscreenchange', handler);
      document.removeEventListener('webkitfullscreenchange', handler);
    };
  }

  /**
   * Best-effort display refresh-rate hint (Hz). Measures a couple of rAF deltas;
   * returns a callback with the estimate (e.g. 60, 120). Advisory only — useful
   * for showing "120 Hz" in Settings; never blocks rendering.
   */
  function getRefreshRate(cb) {
    if (typeof cb !== 'function') return;
    if (typeof requestAnimationFrame !== 'function') { cb(60); return; }
    let last = 0;
    let best = Infinity;
    let n = 0;
    const tick = (t) => {
      if (last) { const d = t - last; if (d > 0 && d < best) best = d; }
      last = t;
      if (++n < 8) requestAnimationFrame(tick);
      else cb(best < Infinity ? Math.round(1000 / best) : 60);
    };
    requestAnimationFrame(tick);
  }

  return { isFullscreen, enter, exit, toggle, onChange, getPreferred, setPreferred, applyPreferred, getRefreshRate };
}

export default setupFullscreen;
