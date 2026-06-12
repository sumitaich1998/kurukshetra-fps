/**
 * desktop/quality/desktopTier.js — desktop-first graphics core.
 *
 * Owns the DESKTOP graphics/perf state that sits ON TOP of the shared engine
 * quality contract (src/engine/quality.js), without changing the per-tier
 * presets or the auto-tuner the mobile build depends on:
 *
 *   - First-run tier resolution (defaults to ULTRA on capable laptop GPUs while
 *     honouring a saved Settings choice, including 'auto' and the desktop-only
 *     'ultraplus').
 *   - An additive ENGINE PARAMS HOOK (qualityManager.setParamsHook) that:
 *       (a) enriches the ULTRA preset into "ULTRA+" when selected — bigger
 *           shadow map, more particles, longer draw distance, richer post — while
 *           keeping params.tier === 'ultra' so EVERY other subsystem (world,
 *           entities, effects, weapon, postfx) keeps its richest 'ultra' code
 *           path; and
 *       (b) applies the user's per-effect POST-FX overrides (on/off/auto).
 *     The hook is the identity transform until something is enabled, so the
 *     mobile presets stay byte-identical.
 *   - RENDER SCALE (resolution scale) + a raised pixel-ratio CEILING so capable
 *     desktops can supersample (render scale > 1) or undersample for perf.
 *   - localStorage persistence for the tier selection, render scale and post-FX.
 *
 * The export names `resolveDesktopQuality` and `QUALITY_PREF_KEY` are stable —
 * main.js imports them and must not need to change. The user-facing Settings API
 * for the UI lane lives in ./graphicsSettings.js (which builds on this module).
 */
import { qualityManager } from '../../engine/quality.js';

// ---------------------------------------------------------------------------
// localStorage keys (all under the existing 'kurukshetra.*' namespace).
// ---------------------------------------------------------------------------
export const QUALITY_PREF_KEY = 'kurukshetra.quality';        // tier selection (incl. 'auto'/'ultraplus')
export const RENDER_SCALE_KEY = 'kurukshetra.gfx.renderScale'; // number as string
export const POSTFX_KEY = 'kurukshetra.gfx.postfx';            // JSON map id -> 'on'|'off'

// Selections the desktop build understands. 'ultraplus' is a DESKTOP pseudo-tier
// that maps onto engine tier 'ultra' + the enrichment overlay below.
export const TIER_SELECTIONS = Object.freeze(['low', 'medium', 'high', 'ultra']);
export const VALID_SELECTIONS = Object.freeze(['auto', ...TIER_SELECTIONS, 'ultraplus']);

// First-run default for the DESKTOP build. ULTRA (not ULTRA+) because any modern
// laptop GPU has ample headroom over the A54 the engine was tuned for, so the
// player gets the best STANDARD preset out of the box; ULTRA+ stays an explicit
// opt-in for capable machines. Overridden by a saved Settings choice.
export const DESKTOP_DEFAULT_TIER = 'ultra';

// Render-scale slider range (resolution scale). 1.0 = native per-tier resolution.
export const RENDER_SCALE = Object.freeze({ min: 0.5, max: 2.0, step: 0.05, default: 1.0 });

// Absolute pixel-ratio ceiling we allow render-scale supersampling to reach on
// desktop. The effective ceiling is min(devicePixelRatio * 2, this) so a 1x
// external monitor can supersample to ~2x and a Retina panel up to ~1.5x native.
export const DESKTOP_PR_CEILING = 3.0;

// ---------------------------------------------------------------------------
// Preset catalogue (metadata the UI lane renders). 'ultraplus' is desktop-only.
// ---------------------------------------------------------------------------
export const PRESETS = Object.freeze([
  { id: 'auto', label: 'Auto', desktopOnly: false, description: 'Adapts quality live to hold a smooth frame rate.' },
  { id: 'low', label: 'Low', desktopOnly: false, description: 'Lightest preset. Effects and draw distance minimised.' },
  { id: 'medium', label: 'Medium', desktopOnly: false, description: 'Balanced. Bloom + lens flare, no real-time shadows.' },
  { id: 'high', label: 'High', desktopOnly: false, description: 'Real-time shadows, SSAO, god rays, DOF, motion blur.' },
  { id: 'ultra', label: 'Ultra', desktopOnly: false, description: 'Richest standard preset. The desktop default.' },
  { id: 'ultraplus', label: 'Ultra+', desktopOnly: true, description: 'Desktop-only. 8K shadows, more particles, longer draw distance, supersampling-ready.' },
]);

// ---------------------------------------------------------------------------
// Post-FX the desktop Settings screen can toggle. kind:'bool' flips an .enabled
// flag; kind:'num' zeroes the amount when off (and restores `onDefault` when
// forced on at a tier whose preset had it at 0). State is tri-state:
// 'auto' (use the preset value), 'on', or 'off'.
// ---------------------------------------------------------------------------
export const POSTFX_DEFS = Object.freeze([
  { id: 'bloom', label: 'Bloom', kind: 'bool', path: ['bloom', 'enabled'] },
  { id: 'ssao', label: 'Ambient Occlusion', kind: 'bool', path: ['ssao', 'enabled'] },
  { id: 'godRays', label: 'God Rays', kind: 'bool', path: ['godRays', 'enabled'] },
  { id: 'dof', label: 'Depth of Field', kind: 'bool', path: ['dof', 'enabled'] },
  { id: 'motionBlur', label: 'Motion Blur', kind: 'bool', path: ['motionBlur', 'enabled'] },
  { id: 'lensFlare', label: 'Lens Flare', kind: 'bool', path: ['lensFlare', 'enabled'] },
  { id: 'chromatic', label: 'Chromatic Aberration', kind: 'num', path: ['postFx', 'chroma'], onDefault: 0.0022 },
  { id: 'sharpen', label: 'Sharpen', kind: 'num', path: ['postFx', 'sharpen'], onDefault: 0.22 },
  { id: 'filmGrain', label: 'Film Grain', kind: 'num', path: ['colorGrade', 'grain'], onDefault: 0.02 },
  { id: 'vignette', label: 'Vignette', kind: 'num', path: ['colorGrade', 'vignette'], onDefault: 0.3 },
  { id: 'heatShimmer', label: 'Heat Shimmer', kind: 'num', path: ['heatShimmer'], onDefault: 0.8 },
]);

// ---------------------------------------------------------------------------
// ULTRA+ enrichment overlay. Deep-merged ONTO a fresh ULTRA preset. NOTE: it
// deliberately does NOT set `tier`, so params.tier stays 'ultra' and every other
// lane keeps its richest path while these numbers go beyond ULTRA.
// ---------------------------------------------------------------------------
const ULTRA_PLUS_OVERLAY = Object.freeze({
  pixelRatioCap: 3.0,                 // lets render-scale supersample up to the desktop ceiling
  shadows: { mapSize: 8192, followRadius: 110 },
  bloom: { strength: 0.72 },
  ssao: { intensity: 0.85, radius: 16, resScale: 1.0 },
  env: { resolution: 2048, intensity: 1.1 },
  drawDistance: 1900,
  entity: { fullDetailDist: 150, midDetailDist: 320, cullDist: 560, shadowCasterDist: 140 },
  maxParticles: 3200,
  anisotropy: 16,
  terrainAdv: { detailFadeStart: 220, detailFadeEnd: 760 },
  godRays: { strength: 0.66, samples: 40 },
  atmosphere: { aerial: 0.34 },
  postFx: { sharpen: 0.28, chroma: 0.0026 },
  heatShimmer: 1.0,
  vultures: 12,
  groundCover: { grassDensity: 0.9, grassRadius: 110, clutterDensity: 2.4, clutterRadius: 520 },
  cloudShadows: { strength: 0.28 },
  setDressing: { density: 2.5, fadeRadius: 680 },
  dof: { maxblur: 0.008 },
  motionBlur: { strength: 0.62 },
  lensFlare: { strength: 0.78 },
  water: { segments: 240 },
  colorGrade: { grain: 0.022 },       // a touch less grain — cleaner at higher resolution
});

// ---------------------------------------------------------------------------
// Shared, mutable desktop graphics state. The engine params hook reads this by
// reference, so updating it + calling qualityManager.refreshParams() re-applies.
// ---------------------------------------------------------------------------
export const desktopState = {
  ultraPlus: false,                   // is the ULTRA+ overlay active?
  renderScale: RENDER_SCALE.default,  // user render-scale multiplier
  postfx: Object.create(null),        // id -> 'on' | 'off' (absent => 'auto')
};

// ---------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function deepClone(v) {
  if (!isPlainObject(v)) return v;
  const out = {};
  for (const k of Object.keys(v)) out[k] = deepClone(v[k]);
  return out;
}

function deepMerge(target, overlay) {
  if (!isPlainObject(target) || !isPlainObject(overlay)) return overlay;
  for (const k of Object.keys(overlay)) {
    const ov = overlay[k];
    if (isPlainObject(ov)) {
      if (isPlainObject(target[k])) deepMerge(target[k], ov);
      else target[k] = deepClone(ov);
    } else {
      target[k] = ov;
    }
  }
  return target;
}

function getPath(obj, path) {
  let o = obj;
  for (let i = 0; i < path.length - 1; i++) {
    if (!isPlainObject(o[path[i]])) return undefined;
    o = o[path[i]];
  }
  return o ? o[path[path.length - 1]] : undefined;
}

function setPath(obj, path, value) {
  let o = obj;
  for (let i = 0; i < path.length - 1; i++) {
    if (!isPlainObject(o[path[i]])) return;
    o = o[path[i]];
  }
  if (o) o[path[path.length - 1]] = value;
}

function clamp(n, lo, hi) {
  n = Number(n);
  if (!Number.isFinite(n)) return lo;
  return Math.max(lo, Math.min(hi, n));
}

export function isCoarsePointer() {
  try { return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches; }
  catch (e) { return false; }
}

function readGpuString() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const s = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl.getParameter(gl.RENDERER) || '');
    return String(s || '').toLowerCase();
  } catch (e) { return ''; }
}

let _ultraPlusSupported = null;
/**
 * Heuristic: is this machine a good candidate for ULTRA+? Used by the UI to
 * decide whether to surface / recommend the preset. ULTRA+ is still selectable
 * regardless (the GPU clamps anything it can't do); this is advisory only.
 */
export function isUltraPlusSupported() {
  if (_ultraPlusSupported != null) return _ultraPlusSupported;
  if (isCoarsePointer()) { _ultraPlusSupported = false; return false; }
  let ok = true;
  try {
    const gpu = readGpuString();
    if (/apple m[1-9]|rtx|radeon rx|geforce rtx|geforce gtx 1[6-9]|quadro|radeon pro/i.test(gpu)) ok = true;
    else {
      const mem = (typeof navigator !== 'undefined' && navigator.deviceMemory) || 4;
      const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
      ok = mem >= 8 && cores >= 8;
    }
  } catch (e) { ok = true; } // desktop default: assume capable
  _ultraPlusSupported = ok;
  return ok;
}

// ---------------------------------------------------------------------------
// Desktop fill-rate caps for the STANDARD high tiers (NOT ultra+, which is an
// explicit opt-in for capable machines and keeps its supersampling-ready ceiling).
//
// PERF: on a Retina panel (devicePixelRatio 2) full-DPR HIGH/ULTRA renders ~2×2 =
// 4× the pixels, which (with the heavy ULTRA post-FX stack) is the dominant ULTRA
// hitch source on a MacBook Pro M1 Pro. These caps land the effective DPR around
// ~1.5 on Retina — a big fill-rate win for almost no visible loss. They are
// PANEL-AWARE no-ops on a 1× external monitor because effectivePixelRatio() clamps
// to min(devicePixelRatio, pixelRatioCap·dynamicScale): when dpr is already ≤ the
// cap nothing changes. The dynamic-resolution auto-tuner (now active in manual
// mode on desktop) scales dynamicScale on top of these, so a hitch undersamples
// further and self-corrects. ULTRA also trims its shadow map a notch (4096→3072).
// ---------------------------------------------------------------------------
const DESKTOP_TIER_CAPS = Object.freeze({
  high:  { pixelRatioCap: 1.6 },
  ultra: { pixelRatioCap: 1.5, shadowMapSize: 3072 },
});

function applyDesktopTierCaps(p, tier) {
  const cap = DESKTOP_TIER_CAPS[tier];
  if (!cap) return;
  if (cap.pixelRatioCap != null && p.pixelRatioCap > cap.pixelRatioCap) {
    p.pixelRatioCap = cap.pixelRatioCap;
  }
  if (cap.shadowMapSize != null && p.shadows && p.shadows.mapSize > cap.shadowMapSize) {
    p.shadows.mapSize = cap.shadowMapSize;
  }
}

// ---------------------------------------------------------------------------
// The engine params hook: enrich ULTRA -> ULTRA+ and apply post-FX overrides.
// Pure function of (preset, tier, desktopState). Mutates the FRESH preset that
// quality.js hands us (presetFor allocates a new object each call) and returns it.
// ---------------------------------------------------------------------------
function applyPostFxOverride(p, def, st) {
  if (st !== 'on' && st !== 'off') return; // 'auto'/absent => leave the preset value
  if (def.kind === 'bool') {
    setPath(p, def.path, st === 'on');
    return;
  }
  // numeric amount
  if (st === 'off') { setPath(p, def.path, 0); return; }
  const cur = getPath(p, def.path);
  if (!(cur > 0)) setPath(p, def.path, def.onDefault != null ? def.onDefault : 1);
}

function paramsHook(p, tier /*, qm */) {
  if (tier === 'ultra' && desktopState.ultraPlus) {
    deepMerge(p, ULTRA_PLUS_OVERLAY);   // ultra+ keeps the full pixel/shadow ceiling
  } else {
    applyDesktopTierCaps(p, tier);      // standard tiers: Retina pixel-load + shadow caps
  }
  const overrides = desktopState.postfx;
  for (let i = 0; i < POSTFX_DEFS.length; i++) {
    const def = POSTFX_DEFS[i];
    const st = overrides[def.id];
    if (st) applyPostFxOverride(p, def, st);
  }
  return p;
}

// ---------------------------------------------------------------------------
// Install the desktop graphics extensions onto the quality manager. Idempotent.
// Raises the supersampling ceiling (a no-op visually at render scale 1.0),
// applies the current render scale, and installs the params hook.
// ---------------------------------------------------------------------------
let _installed = false;
export function installDesktopGraphics(qm = qualityManager) {
  if (_installed) return;
  // DESKTOP-ONLY (additive-merge safety): on a coarse-pointer (touch / mobile)
  // device install NOTHING — no Retina pixel-ratio ceiling, no dynamic-res-in-
  // manual, no render scale, and crucially NO params hook. The params hook applies
  // the desktop Retina tier CAPS (e.g. HIGH pixelRatioCap 2.0 -> 1.6, ULTRA 2.5 ->
  // 1.5 + shadow 4096 -> 3072); leaving the shared qualityManager untouched on
  // mobile keeps the original mobile build byte-identical. This module is imported
  // unconditionally (its Settings API is a static import in main.js), so this
  // early-return is what makes that import side-effect-free on the touch path.
  if (isCoarsePointer()) return;
  _installed = true;
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  if (typeof qm.setMaxPixelRatio === 'function') {
    qm.setMaxPixelRatio(Math.min(dpr * 2, DESKTOP_PR_CEILING));
  }
  // Let the FPS auto-tuner flex the RESOLUTION (dynamicScale) even when the
  // player has picked a fixed tier (the desktop default is manual ULTRA). It
  // never changes the chosen tier in manual mode — it only undersamples to
  // defend the frame rate and restores when there's headroom — so a hitch at
  // HIGH/ULTRA self-corrects instead of stuttering. Desktop-only (mobile manual
  // tiers stay fully fixed).
  if (typeof qm.setDynResInManual === 'function') qm.setDynResInManual(true);
  else qm.dynResInManual = true;
  if (typeof qm.setRenderScale === 'function') qm.setRenderScale(desktopState.renderScale);
  if (typeof qm.setParamsHook === 'function') qm.setParamsHook(paramsHook);
}

// ---------------------------------------------------------------------------
// State mutation + query (no persistence here — the Settings API persists).
// ---------------------------------------------------------------------------

/** Apply a tier selection ('auto'|'low'|'medium'|'high'|'ultra'|'ultraplus'). */
export function applySelection(sel, qm = qualityManager) {
  switch (sel) {
    case 'auto':
      desktopState.ultraPlus = false;
      qm.setAuto();
      return 'auto';
    case 'ultraplus':
      desktopState.ultraPlus = true;
      qm.setManualTier('ultra');     // engine tier stays 'ultra'; hook adds the overlay
      return 'ultraplus';
    case 'low':
    case 'medium':
    case 'high':
    case 'ultra':
      desktopState.ultraPlus = false;
      qm.setManualTier(sel);
      return sel;
    default:
      desktopState.ultraPlus = false;
      qm.setManualTier(DESKTOP_DEFAULT_TIER);
      return DESKTOP_DEFAULT_TIER;
  }
}

/** Current selection as the UI thinks of it (incl. 'auto'/'ultraplus'). */
export function currentSelection(qm = qualityManager) {
  if (!qm.manual) return 'auto';
  if (desktopState.ultraPlus && qm.tier === 'ultra') return 'ultraplus';
  return qm.tier;
}

/** Apply a render scale (clamped). Returns the applied value. */
export function applyRenderScale(scale, qm = qualityManager) {
  const s = clamp(scale, RENDER_SCALE.min, RENDER_SCALE.max);
  desktopState.renderScale = s;
  if (typeof qm.setRenderScale === 'function') qm.setRenderScale(s);
  return s;
}

/** Set a post-FX override ('on'|'off'|'auto'). Returns the normalized state. */
export function applyPostFx(id, fxState, qm = qualityManager) {
  const def = POSTFX_DEFS.find((d) => d.id === id);
  if (!def) return null;
  const st = (fxState === 'on' || fxState === 'off') ? fxState : 'auto';
  if (st === 'auto') delete desktopState.postfx[id];
  else desktopState.postfx[id] = st;
  if (typeof qm.refreshParams === 'function') qm.refreshParams();
  else qm._emit && qm._emit('params');
  return st;
}

/** Read a single post-FX override state. */
export function getPostFxState(id) {
  return desktopState.postfx[id] || 'auto';
}

/** Snapshot of the resolved graphics state (handy for UI display). */
export function effectiveSummary(qm = qualityManager) {
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  const postFx = {};
  for (let i = 0; i < POSTFX_DEFS.length; i++) postFx[POSTFX_DEFS[i].id] = getPostFxState(POSTFX_DEFS[i].id);
  const pr = (typeof qm.effectivePixelRatio === 'function') ? qm.effectivePixelRatio() : dpr;
  return {
    selection: currentSelection(qm),
    tier: qm.tier,
    auto: !qm.manual,
    ultraPlus: desktopState.ultraPlus,
    renderScale: desktopState.renderScale,
    pixelRatio: Math.round(pr * 1000) / 1000,
    devicePixelRatio: dpr,
    maxPixelRatio: qm.maxPixelRatio != null ? qm.maxPixelRatio : null,
    postFx,
  };
}

// ---------------------------------------------------------------------------
// Persistence (load is here so first-run resolve sees saved render-scale/post-FX;
// the Settings API writes on each change).
// ---------------------------------------------------------------------------
export function loadDesktopState() {
  try {
    const rs = localStorage.getItem(RENDER_SCALE_KEY);
    if (rs != null) desktopState.renderScale = clamp(parseFloat(rs), RENDER_SCALE.min, RENDER_SCALE.max);
  } catch (e) { /* ignore */ }
  try {
    const raw = localStorage.getItem(POSTFX_KEY);
    if (raw) {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object') {
        for (const def of POSTFX_DEFS) {
          const v = obj[def.id];
          if (v === 'on' || v === 'off') desktopState.postfx[def.id] = v;
        }
      }
    }
  } catch (e) { /* ignore malformed */ }
}

// ---------------------------------------------------------------------------
// MAIN ENTRY (called once by main.js BEFORE the pipeline is built). Loads saved
// desktop state, installs the engine extensions, primes the auto-tuner, then
// resolves + applies the tier selection.
// @returns {string} the resolved selection.
// ---------------------------------------------------------------------------
export function resolveDesktopQuality(qm = qualityManager) {
  loadDesktopState();
  installDesktopGraphics(qm);

  // Authoritatively (re)apply the saved render scale. installDesktopGraphics() is
  // idempotent, so if the Settings API module already installed the hooks at
  // import time (before this ran), the render scale push inside it would have
  // used the pre-load default — re-apply here so the saved value always wins.
  if (typeof qm.setRenderScale === 'function') qm.setRenderScale(desktopState.renderScale);

  let saved = null;
  try { saved = localStorage.getItem(QUALITY_PREF_KEY); } catch (e) { /* ignore */ }

  // Prime the auto-tuner profile (frame-pacing constants + a detected tier) so
  // 'auto' behaves correctly if selected later. We override below unless 'auto'.
  qm.detect();

  if (saved && VALID_SELECTIONS.includes(saved)) return applySelection(saved, qm);
  return applySelection(DESKTOP_DEFAULT_TIER, qm);
}

export default resolveDesktopQuality;
