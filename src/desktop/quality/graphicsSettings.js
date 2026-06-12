/**
 * desktop/quality/graphicsSettings.js
 * ===================================
 * The DOCUMENTED desktop graphics Settings API. This is the single module the
 * UI lane imports to drive the Settings screen. It is a thin, stable facade over
 * the engine quality manager (src/engine/quality.js) + the desktop graphics core
 * (./desktopTier.js). The UI lane owns the markup/controls; this lane owns the
 * behaviour. Do NOT build UI here.
 *
 * Quick start (UI lane):
 *
 *   import { desktopGraphics as gfx } from './desktop/quality/graphicsSettings.js';
 *
 *   gfx.listPresets();      // [{ id, label, description, active, supported, desktopOnly }]
 *   gfx.getTier();          // 'auto' | 'low' | 'medium' | 'high' | 'ultra' | 'ultraplus'
 *   gfx.setTier('ultraplus');
 *
 *   gfx.getRenderScale();        // 1.0
 *   gfx.getRenderScaleRange();   // { min:0.5, max:2.0, step:0.05, default:1.0 }
 *   gfx.setRenderScale(1.25);    // supersample (needs ultra/ultra+ headroom to exceed native)
 *
 *   gfx.listPostFx();            // [{ id, label, kind, state }]  state: 'auto'|'on'|'off'
 *   gfx.setPostFx('motionBlur', 'off');
 *
 *   const off = gfx.onChange((summary) => repaintSettings(summary));  // returns unsubscribe
 *   gfx.getSummary();            // resolved snapshot incl. effective pixelRatio
 *
 * Everything is persisted to localStorage and re-applied on the next launch by
 * resolveDesktopQuality() (already called in main.js), so the UI only needs to
 * call these setters — no extra wiring.
 *
 * ---------------------------------------------------------------------------
 * INTEGRATION NOTES (for the UI / coordinator lanes — no edits needed in THIS lane)
 * ---------------------------------------------------------------------------
 * 1. Startup is ALREADY wired: main.js calls resolveDesktopQuality() before the
 *    render pipeline is created. That installs the engine hooks (params hook,
 *    render scale, supersampling ceiling) and applies the saved tier + render
 *    scale + post-FX. No new call is required for the defaults to work.
 *
 * 2. To drive a Settings screen, import `desktopGraphics` from this file and call
 *    the methods above from the UI lane's settings/ code. The render pipeline
 *    reacts automatically (it subscribes to qualityManager.onChange), so changing
 *    tier / render scale / post-FX takes effect on the next frame with no extra
 *    plumbing — there is no need to touch renderer.js or main.js.
 *
 * 3. Device-pixel-ratio changes (dragging Chrome between the Retina panel and a
 *    1x monitor, OS display-scale, or browser zoom) are handled automatically by
 *    the renderer on desktop — no UI work required.
 *
 * 4. Fullscreen is a separate concern: setupFullscreen() in ./fullscreen.js is
 *    already imported by main.js. The UI lane can also read/write the persisted
 *    fullscreen preference via that module (getPreferred/setPreferred).
 *
 * 5. The legacy quality buttons in index.html (data-tier auto/low/medium/high/
 *    ultra) and the existing main.js setupSettings() handler keep working
 *    unchanged. To add Ultra+, render scale and post-FX to the UI, the UI lane
 *    should render from gfx.listPresets()/listPostFx()/getRenderScaleRange() and
 *    call the setters here instead of poking qualityManager directly, so the
 *    desktop state (Ultra+ flag, overrides) stays consistent.
 *
 * 6. No new dependencies. Pure ESM + DOM/WebGL. Validate with
 *    `node --check` + `npm run build`.
 */
import { qualityManager } from '../../engine/quality.js';
import {
  PRESETS,
  POSTFX_DEFS,
  RENDER_SCALE,
  QUALITY_PREF_KEY,
  RENDER_SCALE_KEY,
  POSTFX_KEY,
  desktopState,
  installDesktopGraphics,
  applySelection,
  currentSelection,
  applyRenderScale,
  applyPostFx,
  getPostFxState,
  effectiveSummary,
  isUltraPlusSupported,
} from './desktopTier.js';

function persist(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* private mode / quota — ignore */ }
}

function persistPostFx() {
  try { localStorage.setItem(POSTFX_KEY, JSON.stringify(desktopState.postfx)); } catch (e) { /* ignore */ }
}

/**
 * Build a desktop graphics settings API bound to a quality manager. Defaults to
 * the shared singleton; pass your own for testing.
 * @param {object} [deps]
 * @param {object} [deps.qualityManager] shared quality manager (engine/quality.js)
 * @returns {object} the Settings API (see method docs below)
 */
export function createDesktopGraphics({ qualityManager: qm = qualityManager } = {}) {
  // Make sure the engine hooks exist even if this is imported before (or without)
  // resolveDesktopQuality having run. Idempotent.
  installDesktopGraphics(qm);

  const api = {
    /** Range metadata for the render-scale slider. */
    RENDER_SCALE,

    /**
     * List the selectable quality presets, with live status.
     * @returns {Array<{id,label,description,desktopOnly,active,supported}>}
     */
    listPresets() {
      const active = currentSelection(qm);
      const uPlus = isUltraPlusSupported();
      return PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        description: p.description,
        desktopOnly: !!p.desktopOnly,
        active: p.id === active,
        // ultra+ is always selectable, but flag whether the device looks capable
        supported: p.id === 'ultraplus' ? uPlus : true,
      }));
    },

    /** Current selection: 'auto'|'low'|'medium'|'high'|'ultra'|'ultraplus'. */
    getTier() { return currentSelection(qm); },

    /**
     * Apply + persist a tier selection. Unknown values fall back to the default.
     * @param {string} sel one of listPresets() ids
     * @returns {string} the applied selection
     */
    setTier(sel) {
      const applied = applySelection(sel, qm);
      persist(QUALITY_PREF_KEY, applied);
      return applied;
    },

    /** Is ULTRA+ advisable on this machine (heuristic; it is always selectable). */
    isUltraPlusSupported() { return isUltraPlusSupported(); },

    /** Current render scale (resolution scale) multiplier, 0.5..2.0. */
    getRenderScale() { return desktopState.renderScale; },

    /** Slider range: { min, max, step, default }. */
    getRenderScaleRange() { return RENDER_SCALE; },

    /**
     * Apply + persist a render scale. Values > 1 supersample (crisper) but only
     * exceed the panel's native resolution on tiers with headroom (ultra/ultra+,
     * via the raised pixel-ratio ceiling); values < 1 undersample for performance.
     * @param {number} scale 0.5..2.0
     * @returns {number} the applied (clamped) value
     */
    setRenderScale(scale) {
      const s = applyRenderScale(scale, qm);
      persist(RENDER_SCALE_KEY, String(s));
      return s;
    },

    /**
     * List the toggleable post-FX with their current override state.
     * @returns {Array<{id,label,kind,state}>}  state: 'auto'|'on'|'off'
     */
    listPostFx() {
      return POSTFX_DEFS.map((d) => ({
        id: d.id,
        label: d.label,
        kind: d.kind,
        state: getPostFxState(d.id),
      }));
    },

    /** Read one post-FX override state ('auto'|'on'|'off'). */
    getPostFx(id) { return getPostFxState(id); },

    /**
     * Set + persist a post-FX override. 'auto' clears the override (use preset);
     * 'on'/'off' force it. Rebuilds the render pipeline's pass set automatically.
     * @param {string} id one of listPostFx() ids
     * @param {('auto'|'on'|'off')} state
     * @returns {('auto'|'on'|'off')|null} the applied state, or null if id unknown
     */
    setPostFx(id, state) {
      const applied = applyPostFx(id, state, qm);
      if (applied != null) persistPostFx();
      return applied;
    },

    /** Reset post-FX overrides back to the preset defaults (all 'auto'). */
    resetPostFx() {
      for (const def of POSTFX_DEFS) applyPostFx(def.id, 'auto', qm);
      persistPostFx();
      return this.listPostFx();
    },

    /**
     * Resolved snapshot for display: selection, tier, auto, ultraPlus,
     * renderScale, effective pixelRatio, devicePixelRatio, maxPixelRatio, postFx.
     */
    getSummary() { return effectiveSummary(qm); },

    /**
     * Subscribe to graphics changes (manual edits AND auto-tuner drift). The
     * callback receives a fresh getSummary() plus the change reason.
     * @param {(summary:object, reason:string)=>void} cb
     * @returns {()=>void} unsubscribe
     */
    onChange(cb) {
      if (typeof cb !== 'function') return () => {};
      return qm.onChange((reason) => {
        try { cb(effectiveSummary(qm), reason); } catch (e) { /* keep others alive */ }
      });
    },
  };

  return api;
}

/** Default API bound to the shared engine quality manager. Import this. */
export const desktopGraphics = createDesktopGraphics();

export default desktopGraphics;
