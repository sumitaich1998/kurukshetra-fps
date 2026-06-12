/**
 * quality.js — Shared adaptive-quality / performance manager.
 *
 * This is the canonical contract that the rendering pipeline (worker A) and the
 * entity/effects systems (worker B) both build against. The PUBLIC INTERFACE
 * (exports, the shape of `params`, and method names) MUST remain stable so the
 * two systems can integrate without coordinating live. Implementations may be
 * enhanced, but do not rename/remove exports or change the `params` shape.
 *
 * Goal: look as rich as possible while holding a smooth frame rate on a
 * mid-tier phone (target device: Samsung Galaxy A54, Mali-G68 MP5, WebGL2).
 *
 * The manager:
 *   - Detects an initial tier from GPU/string + devicePixelRatio + memory.
 *   - Exposes a live `params` object describing what each subsystem should do.
 *   - Samples frame time every frame and auto-adjusts a `dynamicScale`
 *     (and, at the extremes, the whole tier) to defend the target FPS.
 *   - Notifies subscribers when the effective quality changes.
 */

export const TIER = Object.freeze({
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  ULTRA: 'ultra',
});

const TIER_ORDER = [TIER.LOW, TIER.MEDIUM, TIER.HIGH, TIER.ULTRA];

/**
 * Per-tier parameter presets. Subsystems read the RESOLVED params via
 * `qualityManager.params` (which already folds in the dynamic scale where it
 * matters, e.g. pixelRatio). Keep this shape stable.
 */
function presetFor(tier) {
  switch (tier) {
    case TIER.LOW:
      return {
        tier,
        pixelRatioCap: 1.0,
        shadows: { enabled: false, mapSize: 1024, type: 'basic', followRadius: 45 },
        bloom: { enabled: false, strength: 0.0, radius: 0.4, threshold: 0.85, resScale: 0.5 },
        ssao: { enabled: false, intensity: 0.0, radius: 8, resScale: 0.5 },
        aa: 'fxaa', // 'none' | 'fxaa' | 'smaa'
        env: { enabled: true, resolution: 128, intensity: 0.7 }, // IBL from sky
        colorGrade: { enabled: true, exposure: 1.05, contrast: 1.04, saturation: 0.95, vignette: 0.25, grain: 0.0, lift: 0.0 },
        fogDensityMul: 1.15,
        drawDistance: 600,
        entity: { fullDetailDist: 35, midDetailDist: 80, cullDist: 170, shadowCasterDist: 0 },
        maxParticles: 220,
        blobShadows: true,
        anisotropy: 2,
        terrainDetail: { tiling: 22, normalStrength: 0.5, splat: true },
        // --- Phase 2 additive fields (optional; older readers ignore them) ---
        terrainAdv: { triplanar: false, rockNormal: false, layers: 3, detailFadeStart: 55, detailFadeEnd: 200 },
        godRays: { enabled: false, strength: 0.0, samples: 16, decay: 0.95, density: 0.5, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 0.8, groundLevel: 2.0, falloff: 0.05, aerial: 0.15 },
        postFx: { dither: true, sharpen: 0.0, chroma: 0.0 },
        heatShimmer: 0.0,
        vultures: 0,
        // --- Phase 3 additive fields ---
        groundCover: { grassDensity: 0.0, grassRadius: 0, grassCell: 2.2, clutterDensity: 0.4, clutterRadius: 110 },
        cloudShadows: { enabled: false, strength: 0.0, scale: 0.004, speed: 1.0 },
        // --- Phase 5: instanced set-dressing (density multiplier + fade radius) ---
        setDressing: { density: 0.4, fadeRadius: 150 },
        // --- Phase 7: cinematic post-FX (DOF + motion blur are HIGH/ULTRA only) ---
        dof: { enabled: false, maxblur: 0.0, strength: 0.0 },
        motionBlur: { enabled: false, strength: 0.0 },
        lensFlare: { enabled: false, strength: 0.0, ghosts: false },
        // --- Phase 8: dynamic weather (cheap; visual intensity lower on LOW) ---
        weather: { intensity: 0.55 },
        // --- Phase 10: sacred river (fresnel-only, no mist, low geometry on LOW) ---
        water: { enabled: true, reflections: false, segments: 64, mist: false },
      };
    case TIER.MEDIUM:
      // A54 (Mali-G68 in a WebView) is fill-bound, so MEDIUM is tuned LEAN for a
      // reliable ~30fps: low pixel ratio, real shadows OFF (blob shadows + baked
      // terrain AO ground everything), quarter-res bloom, no cloud-shadow / heat
      // per-fragment work. DOF/MotionBlur/SSAO/GodRays stay off here (HIGH/ULTRA
      // only). The auto-tuner ramps these back via tier if the device has headroom.
      return {
        tier,
        pixelRatioCap: 1.15,  // was 1.5 — biggest fill-rate win on the 1080p panel
        shadows: { enabled: false, mapSize: 1024, type: 'pcf', followRadius: 55 }, // OFF: Mali hates shadow fill
        bloom: { enabled: true, strength: 0.35, radius: 0.5, threshold: 0.82, resScale: 0.25 }, // quarter-res
        ssao: { enabled: false, intensity: 0.0, radius: 10, resScale: 0.5 },
        aa: 'fxaa',
        env: { enabled: true, resolution: 256, intensity: 0.85 },
        colorGrade: { enabled: true, exposure: 1.08, contrast: 1.06, saturation: 0.98, vignette: 0.3, grain: 0.015, lift: 0.0 },
        fogDensityMul: 1.0,
        drawDistance: 800,
        entity: { fullDetailDist: 55, midDetailDist: 120, cullDist: 240, shadowCasterDist: 0 }, // no real shadow casters
        maxParticles: 500,
        blobShadows: true,   // ground entities without the real shadow pass
        anisotropy: 4,
        terrainDetail: { tiling: 28, normalStrength: 0.8, splat: true },
        // --- Phase 2 additive fields (A54 / MEDIUM tuning target) ---
        terrainAdv: { triplanar: false, rockNormal: false, layers: 5, detailFadeStart: 90, detailFadeEnd: 320 },
        godRays: { enabled: false, strength: 0.0, samples: 20, decay: 0.96, density: 0.5, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.25 },
        // sharpen OFF on MEDIUM (A54): keeps the final pass to ~1 tap + dither.
        postFx: { dither: true, sharpen: 0.0, chroma: 0.0 },
        heatShimmer: 0.0,    // OFF on MEDIUM: drops a per-fragment loop from the grade
        vultures: 3,
        // --- Phase 3 additive fields (A54 / MEDIUM tuning target) ---
        groundCover: { grassDensity: 0.4, grassRadius: 34, grassCell: 1.9, clutterDensity: 1.0, clutterRadius: 160 },
        cloudShadows: { enabled: false, strength: 0.0, scale: 0.0042, speed: 1.0 }, // OFF: saves terrain-fragment noise
        // --- Phase 5 (A54 / MEDIUM tuning target) ---
        setDressing: { density: 1.0, fadeRadius: 220 },
        // --- Phase 7 (A54): DOF + motion blur OFF; only the cheap flare + grade ---
        dof: { enabled: false, maxblur: 0.0, strength: 0.0 },
        motionBlur: { enabled: false, strength: 0.0 },
        lensFlare: { enabled: true, strength: 0.5, ghosts: false },
        // --- Phase 8 ---
        weather: { intensity: 1.0 },
        // --- Phase 10: river fresnel-only on MEDIUM (no reflection sample/mist) ---
        water: { enabled: true, reflections: false, segments: 110, mist: false },
      };
    case TIER.HIGH:
      return {
        tier,
        pixelRatioCap: 2.0,
        shadows: { enabled: true, mapSize: 2048, type: 'pcfsoft', followRadius: 70 },
        bloom: { enabled: true, strength: 0.5, radius: 0.55, threshold: 0.8, resScale: 0.75 },
        ssao: { enabled: true, intensity: 0.55, radius: 12, resScale: 0.5 },
        aa: 'smaa',
        env: { enabled: true, resolution: 512, intensity: 1.0 },
        colorGrade: { enabled: true, exposure: 1.1, contrast: 1.08, saturation: 1.0, vignette: 0.32, grain: 0.02, lift: 0.01 },
        fogDensityMul: 0.92,
        drawDistance: 1100,
        entity: { fullDetailDist: 80, midDetailDist: 180, cullDist: 320, shadowCasterDist: 70 },
        maxParticles: 1100,
        blobShadows: true,
        anisotropy: 8,
        terrainDetail: { tiling: 34, normalStrength: 1.0, splat: true },
        // --- Phase 2 additive fields ---
        terrainAdv: { triplanar: true, rockNormal: false, layers: 5, detailFadeStart: 140, detailFadeEnd: 480 },
        godRays: { enabled: true, strength: 0.5, samples: 24, decay: 0.96, density: 0.55, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.30 },
        postFx: { dither: true, sharpen: 0.22, chroma: 0.0015 },
        heatShimmer: 0.8,
        vultures: 7,
        // --- Phase 3 additive fields ---
        groundCover: { grassDensity: 0.65, grassRadius: 65, grassCell: 1.7, clutterDensity: 1.5, clutterRadius: 300 },
        cloudShadows: { enabled: true, strength: 0.22, scale: 0.0038, speed: 1.1 },
        // --- Phase 5 ---
        setDressing: { density: 1.5, fadeRadius: 400 },
        // --- Phase 7 ---
        dof: { enabled: true, maxblur: 0.0055, strength: 0.7 },
        motionBlur: { enabled: true, strength: 0.5 },
        lensFlare: { enabled: true, strength: 0.6, ghosts: true },
        // --- Phase 8 ---
        weather: { intensity: 1.0 },
        // --- Phase 10: river reflections + mist on HIGH ---
        water: { enabled: true, reflections: true, segments: 150, mist: true },
      };
    case TIER.ULTRA:
    default:
      return {
        tier: TIER.ULTRA,
        pixelRatioCap: 2.5,
        shadows: { enabled: true, mapSize: 4096, type: 'pcfsoft', followRadius: 90 },
        bloom: { enabled: true, strength: 0.6, radius: 0.6, threshold: 0.78, resScale: 1.0 },
        ssao: { enabled: true, intensity: 0.7, radius: 14, resScale: 0.75 },
        aa: 'smaa',
        env: { enabled: true, resolution: 1024, intensity: 1.05 },
        colorGrade: { enabled: true, exposure: 1.12, contrast: 1.1, saturation: 1.02, vignette: 0.34, grain: 0.025, lift: 0.015 },
        fogDensityMul: 0.85,
        drawDistance: 1500,
        entity: { fullDetailDist: 120, midDetailDist: 260, cullDist: 460, shadowCasterDist: 110 },
        maxParticles: 2400,
        blobShadows: true,
        anisotropy: 16,
        terrainDetail: { tiling: 40, normalStrength: 1.1, splat: true },
        // --- Phase 2 additive fields ---
        terrainAdv: { triplanar: true, rockNormal: true, layers: 5, detailFadeStart: 180, detailFadeEnd: 640 },
        godRays: { enabled: true, strength: 0.62, samples: 32, decay: 0.97, density: 0.6, threshold: 0.95 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.32 },
        postFx: { dither: true, sharpen: 0.25, chroma: 0.0022 },
        heatShimmer: 0.9,
        vultures: 9,
        // --- Phase 3 additive fields ---
        groundCover: { grassDensity: 0.8, grassRadius: 90, grassCell: 1.5, clutterDensity: 2.0, clutterRadius: 420 },
        cloudShadows: { enabled: true, strength: 0.25, scale: 0.0034, speed: 1.2 },
        // --- Phase 5 ---
        setDressing: { density: 2.0, fadeRadius: 560 },
        // --- Phase 7 ---
        dof: { enabled: true, maxblur: 0.007, strength: 0.8 },
        motionBlur: { enabled: true, strength: 0.6 },
        lensFlare: { enabled: true, strength: 0.7, ghosts: true },
        // --- Phase 8 ---
        weather: { intensity: 1.0 },
        // --- Phase 10: river reflections + mist on ULTRA ---
        water: { enabled: true, reflections: true, segments: 190, mist: true },
      };
  }
}

function readGpuString() {
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl2') || c.getContext('webgl');
    if (!gl) return '';
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    const s = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : (gl.getParameter(gl.RENDERER) || '');
    return String(s || '').toLowerCase();
  } catch (e) {
    return '';
  }
}

function isMobileDevice() {
  try {
    return /android|iphone|ipad|ipod|mobile/i.test(navigator.userAgent) ||
      matchMedia('(pointer: coarse)').matches;
  } catch (e) {
    return false;
  }
}

/**
 * Pick an initial tier. Conservative on phones — we'd rather start a notch low
 * and let the auto-tuner ramp UP than start high and stutter on first contact.
 */
function detectTier() {
  const dpr = window.devicePixelRatio || 1;
  const mem = navigator.deviceMemory || 4;          // GiB (Chrome only)
  const cores = navigator.hardwareConcurrency || 4;
  const gpu = readGpuString();
  const isMobile = isMobileDevice();

  // Desktop / strong GPUs.
  if (!isMobile) {
    if (/rtx|radeon rx|apple m[1-9]|geforce|quadro/i.test(gpu)) return TIER.ULTRA;
    return TIER.HIGH;
  }

  // Mobile. Score from GPU family + memory + cores.
  let score = 0;
  if (/mali-g7|mali-g6|adreno 6[5-9]\d|adreno 7\d\d|apple a1[2-9]|apple a[2-9]\d/i.test(gpu)) score += 2;
  else if (/mali-g5|adreno 6[0-4]\d|adreno 5\d\d/i.test(gpu)) score += 1;
  if (mem >= 6) score += 1;
  if (cores >= 8) score += 1;
  if (dpr <= 2.2) score += 1; // very high-DPR panels are costly to fill

  // A54-class (Mali-G68, 6-8GB) lands around score 3 -> MEDIUM start.
  if (score >= 5) return TIER.HIGH;
  if (score >= 3) return TIER.MEDIUM;
  return TIER.LOW;
}

class QualityManager {
  constructor() {
    this.targetFps = 32;          // floor we defend on mobile
    this.upshiftFps = 52;         // ramp up only with comfortable headroom
    this.manual = false;          // when true, the auto-tuner is disabled (user override)
    this.tier = TIER.MEDIUM;
    this.dynamicScale = 1.0;      // multiplies pixelRatioCap, 0.6..1.0
    this.minScale = 0.6;
    this.maxScale = 1.0;

    // --- Additive desktop graphics controls (owned by the desktop graphics
    // lane via the public setters below). The DEFAULTS here are identity: with
    // renderScale=1, maxPixelRatio=null and no params hook, effectivePixelRatio()
    // and `params` are byte-identical to the original mobile-tuned behaviour, so
    // the auto-tuner and every other subsystem are unaffected until a desktop
    // caller opts in. ---
    this.renderScale = 1.0;       // user render-scale multiplier on the resolved PR
    this.maxPixelRatio = null;    // optional ceiling above the panel DPR (supersampling)
    this._paramsHook = null;      // optional additive transform of freshly-built params
    // When true, the FPS auto-tuner adjusts the RESOLUTION (dynamicScale) even
    // while a manual tier is selected — it never changes the tier in manual mode,
    // only undersamples to defend the frame rate and restores with headroom. The
    // desktop lane opts in (default ULTRA is a manual tier); mobile leaves it off
    // so a manually-chosen tier stays byte-for-byte fixed. Default: identity (off).
    this.dynResInManual = false;

    this.params = this._buildParams(this.tier);
    this._listeners = new Set();

    // Frame sampling. (Mobile tightens these in detect() for a faster, more
    // aggressive defence of the target frame rate.)
    this._accum = 0;
    this._frames = 0;
    this._window = 0.9;           // seconds per evaluation window
    this._cooldown = 0;           // seconds before next adjustment
    this._belowStreak = 0;
    this._aboveStreak = 0;
    this._detected = false;
    this._isMobile = false;
    this._downStep = 0.12;        // pixel-scale reduction per downscale step
    this._upStep = 0.08;          // pixel-scale restore per upscale step
    this._minUpStreak = 3;        // consecutive good windows required before ramping up
    this._downCdScale = 1.6;      // cooldown (s) after a pixel-scale downscale
    this._downCdTier = 3.0;       // cooldown (s) after dropping a whole tier
  }

  detect() {
    this.tier = detectTier();
    this.params = this._buildParams(this.tier);
    this._detected = true;

    // Phones (esp. Mali in a WebView) are fill-bound and stutter fast — make the
    // auto-tuner react quicker: defend ~30, shorter sampling window, bigger
    // downscale steps, faster tier drops, and ramp UP only with real headroom.
    this._isMobile = isMobileDevice();
    if (this._isMobile) {
      this.targetFps = 30;
      this.upshiftFps = 55;       // cautious ramp-up
      this._window = 0.6;         // shorter sampling window -> faster reaction
      this._downStep = 0.18;      // bigger pixel-scale steps down
      this._upStep = 0.06;        // smaller steps up
      this._minUpStreak = 4;      // more good windows before upshifting
      this._downCdScale = 1.0;
      this._downCdTier = 2.0;     // quicker drop toward LOW
      this.minScale = 0.55;

      // Weak GPU / very high-DPR panel detected at MEDIUM: start a notch leaner so
      // the FIRST launch is smooth; the tuner ramps back to full scale if it can.
      const gpu = readGpuString();
      const dpr = window.devicePixelRatio || 1;
      const weak = /mali-g6[0-8]|mali-g5|mali-t|adreno 5\d\d|adreno 6[0-3]\d|powervr/i.test(gpu);
      if (this.tier === TIER.MEDIUM && (weak || dpr > 2.2)) {
        this.dynamicScale = 0.9;
      }
    } else {
      // Desktop / strong GPUs: defend a SMOOTH frame rate. The tuner mostly idles
      // (the Retina pixel-ratio caps keep ULTRA comfortable), but if a hitch drops
      // us below ~48fps it undersamples (dynamicScale) to recover, then restores
      // resolution once we're comfortably above ~58fps. With dynResInManual the
      // resolution flexes even at the manual ULTRA default without changing tier.
      this.targetFps = 48;
      this.upshiftFps = 58;
      this._window = 0.9;
      this._downStep = 0.12;
      this._upStep = 0.08;
      this._minUpStreak = 3;
      this._downCdScale = 1.6;
      this._downCdTier = 3.0;
      this.minScale = 0.6;
    }

    this._emit('detect');
    return this.tier;
  }

  setTier(tier, { silent = false } = {}) {
    if (!TIER_ORDER.includes(tier)) return;
    this.tier = tier;
    this.params = this._buildParams(tier);
    if (!silent) this._emit('tier');
  }

  /** Force a fixed tier and stop the auto-tuner (user/manual override). */
  setManualTier(tier) {
    this.manual = true;
    this.dynamicScale = this.maxScale;
    this.setTier(tier);
  }

  /** Re-enable the automatic FPS-driven tuner. */
  setAuto() {
    this.manual = false;
    this._cooldown = 1.0;
    this._emit('auto');
  }

  // -------------------------------------------------------------------------
  // Additive params hook (desktop graphics lane). Lets a desktop caller enrich
  // a freshly-built preset (e.g. an ULTRA+ overlay) and/or apply user post-FX
  // overrides WITHOUT editing the per-tier presets or the auto-tuner. The hook
  // runs every time params are (re)built — on detect(), setTier(), and manual
  // refreshes — so overrides survive auto-tuner tier changes. Default (no hook)
  // is the identity transform, keeping the mobile presets byte-identical.
  // -------------------------------------------------------------------------

  /** Build params for `tier`, applying the optional desktop hook. */
  _buildParams(tier) {
    let p = presetFor(tier);
    const hook = this._paramsHook;
    if (hook) {
      try {
        const out = hook(p, tier, this);
        if (out) p = out;
      } catch (e) { /* fall back to the untouched base preset */ }
    }
    return p;
  }

  /**
   * Install (or clear with null) an additive params transform:
   *   hook(baseParams, tier, manager) -> params
   * The returned object MUST keep the `params` shape (and SHOULD keep
   * `params.tier` a real tier string so the rest of the engine treats it as that
   * tier). Rebuilds + emits immediately.
   */
  setParamsHook(fn) {
    this._paramsHook = (typeof fn === 'function') ? fn : null;
    this.refreshParams();
  }

  /** Rebuild params for the current tier (re-running the hook) and notify. Call
   *  after changing hook-controlled desktop state (post-FX overrides, ULTRA+). */
  refreshParams() {
    this.params = this._buildParams(this.tier);
    this._emit('params');
  }

  /**
   * Effective device pixel ratio after dynamic scaling.
   *
   * Defaults (renderScale=1, maxPixelRatio=null) reproduce the original result
   * EXACTLY: max(0.6, min(devicePixelRatio, pixelRatioCap*dynamicScale)). The
   * desktop graphics lane can multiply by a user render scale and raise the
   * ceiling above the panel DPR to supersample (ULTRA / ULTRA+).
   */
  effectivePixelRatio() {
    const dpr = window.devicePixelRatio || 1;
    // Per-tier baseline, clamped to the panel — identical to the original value.
    const base = Math.min(dpr, this.params.pixelRatioCap * this.dynamicScale);
    const rs = (this.renderScale > 0) ? this.renderScale : 1;
    const ceil = (this.maxPixelRatio != null) ? this.maxPixelRatio : dpr;
    return Math.max(0.6, Math.min(ceil, base * rs));
  }

  /**
   * Desktop render-scale: a user multiplier on the resolved pixel ratio.
   *   1.0 = native per-tier resolution (default),
   *   <1  = undersample (cheaper, softer),
   *   >1  = supersample (crisper; only exceeds the panel DPR if maxPixelRatio
   *         has been raised above it — see setMaxPixelRatio).
   * Clamped to [0.5, 2.0]. No-op (and silent) if unchanged.
   */
  setRenderScale(scale) {
    const s = Math.max(0.5, Math.min(2.0, Number(scale) || 1));
    if (Math.abs(s - this.renderScale) < 1e-4) return this.renderScale;
    this.renderScale = s;
    this._emit('renderScale');
    return s;
  }

  /**
   * Raise/lower the absolute pixel-ratio ceiling. Pass a number to allow the
   * resolved pixel ratio (incl. render-scale supersampling) to exceed the panel
   * DPR up to that value; pass null to restore the default (clamp to the panel).
   * At render scale 1.0 this is a no-op visually (base <= DPR <= ceiling).
   */
  setMaxPixelRatio(v) {
    this.maxPixelRatio = (v == null) ? null : Math.max(0.6, Number(v) || 1);
    this._emit('renderScale');
    return this.maxPixelRatio;
  }

  /**
   * Enable/disable resolution-only auto-tuning while a manual tier is active.
   * When on, sampleFrame() scales the resolution (dynamicScale) to defend the
   * frame rate WITHOUT ever changing the player's chosen tier. Desktop opts in
   * (its default ULTRA is a manual tier); mobile leaves it off.
   */
  setDynResInManual(on) {
    this.dynResInManual = !!on;
    return this.dynResInManual;
  }

  /** Subscribe to quality changes. Returns an unsubscribe fn. cb(reason, manager). */
  onChange(cb) {
    this._listeners.add(cb);
    return () => this._listeners.delete(cb);
  }

  _emit(reason) {
    for (const cb of this._listeners) {
      try { cb(reason, this); } catch (e) { /* keep others alive */ }
    }
  }

  /**
   * Call once per rendered frame with the frame delta in seconds. Drives the
   * auto-tuner. Returns true if a change was emitted this frame.
   */
  sampleFrame(dt) {
    // Fully manual (mobile): tuner off. Desktop opts into dynResInManual so the
    // RESOLUTION still flexes at a manual tier (tier itself never changes below).
    if (this.manual && !this.dynResInManual) return false;
    if (!(dt > 0) || dt > 0.5) return false; // ignore stalls / tab resume
    this._accum += dt;
    this._frames += 1;
    if (this._cooldown > 0) this._cooldown -= dt;
    if (this._accum < this._window) return false;

    const fps = this._frames / this._accum;
    this._accum = 0;
    this._frames = 0;

    let changed = false;
    if (this._cooldown <= 0) {
      if (fps < this.targetFps) {
        this._belowStreak += 1;
        this._aboveStreak = 0;
        changed = this._downshift(fps);
      } else if (fps > this.upshiftFps) {
        this._aboveStreak += 1;
        this._belowStreak = 0;
        if (this._aboveStreak >= this._minUpStreak) changed = this._upshift();
      } else {
        this._belowStreak = 0;
        this._aboveStreak = 0;
      }
    }
    return changed;
  }

  _downshift(fps) {
    const idx = TIER_ORDER.indexOf(this.tier);
    // Severe deficit on mobile: skip the slow pixel-scale nibble and drop a whole
    // tier immediately for a quick escape toward a playable frame rate. (Auto only —
    // never yank the tier out from under a manual selection.)
    if (!this.manual && this._isMobile && fps !== undefined && fps < this.targetFps * 0.7 && idx > 0) {
      this.setTier(TIER_ORDER[idx - 1], { silent: true });
      this.dynamicScale = this.maxScale;
      this._cooldown = this._downCdTier;
      this._emit('downshift');
      return true;
    }
    // First pull pixel scale (resolution) down. This is the ONLY lever in manual
    // mode (desktop dynRes), and the first lever in auto mode.
    if (this.dynamicScale > this.minScale + 1e-3) {
      this.dynamicScale = Math.max(this.minScale, this.dynamicScale - this._downStep);
      this._cooldown = this._downCdScale;
      this._emit('downscale');
      return true;
    }
    // Resolution is already at the floor. In auto mode, drop a whole tier; in
    // manual mode hold the player's chosen tier (we've done what we can).
    if (!this.manual && idx > 0) {
      this.setTier(TIER_ORDER[idx - 1], { silent: true });
      this.dynamicScale = this.maxScale; // reset scale for the new (cheaper) tier
      this._cooldown = this._downCdTier;
      this._emit('downshift');
      return true;
    }
    return false;
  }

  _upshift() {
    // Restore resolution (dynamicScale) first — the only lever in manual mode.
    if (this.dynamicScale < this.maxScale - 1e-3) {
      this.dynamicScale = Math.min(this.maxScale, this.dynamicScale + this._upStep);
      this._cooldown = 2.5;
      this._aboveStreak = 0;
      this._emit('upscale');
      return true;
    }
    // Resolution is back to full. In auto mode climb to the next tier; in manual
    // mode hold the player's chosen tier.
    if (!this.manual) {
      const idx = TIER_ORDER.indexOf(this.tier);
      if (idx < TIER_ORDER.length - 1) {
        this.setTier(TIER_ORDER[idx + 1], { silent: true });
        this._cooldown = 4.0;
        this._aboveStreak = 0;
        this._emit('upshift');
        return true;
      }
    }
    return false;
  }
}

/** Singleton shared by every subsystem. */
export const qualityManager = new QualityManager();
export default qualityManager;
