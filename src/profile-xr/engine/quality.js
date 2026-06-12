/**
 * quality.js — adaptive-quality / performance manager (VR build).
 *
 * This is a PORT of the shipping flat game's quality contract
 * (androidx/mahabharat-fps/src/engine/quality.js) so the ported world generators,
 * entities and effects can read the SAME `params` shape (terrainDetail,
 * groundCover, entity LOD, water, weather, fogDensityMul, …) with zero edits.
 *
 * VR additions on top of the flat contract:
 *   - per-tier `foveation` (renderer.xr.setFoveation) and `framebufferScale`
 *     (renderer.xr.setFramebufferScaleFactor) — the two big stereo perf levers.
 *   - `effectiveFramebufferScale()` folds the dynamic scale into the framebuffer
 *     factor (the VR analogue of the flat game's dynamic pixel-ratio).
 *   - `setDisplayRefreshRate()` so the auto-tuner defends the headset's real Hz
 *     (72 locked for v1) instead of the flat game's 30/60.
 *
 * Keep the `params` shape + exports stable — lots of ported code depends on it.
 */

export const TIER = Object.freeze({ LOW: 'low', MEDIUM: 'medium', HIGH: 'high', ULTRA: 'ultra' });
const TIER_ORDER = [TIER.LOW, TIER.MEDIUM, TIER.HIGH, TIER.ULTRA];

// Per-tier VR stereo knobs (added on top of the flat presets).
const VR_KNOBS = {
  low: { foveation: 0.9, framebufferScale: 0.9 },
  medium: { foveation: 0.6, framebufferScale: 1.0 },
  high: { foveation: 0.4, framebufferScale: 1.2 },
  ultra: { foveation: 0.3, framebufferScale: 1.4 },
};

function presetFor(tier) {
  let p;
  switch (tier) {
    case TIER.LOW:
      p = {
        tier,
        pixelRatioCap: 1.0,
        shadows: { enabled: false, mapSize: 1024, type: 'basic', followRadius: 45 },
        bloom: { enabled: false, strength: 0.0, radius: 0.4, threshold: 0.85, resScale: 0.5 },
        ssao: { enabled: false, intensity: 0.0, radius: 8, resScale: 0.5 },
        aa: 'fxaa',
        env: { enabled: true, resolution: 128, intensity: 0.7 },
        colorGrade: { enabled: true, exposure: 1.05, contrast: 1.04, saturation: 0.95, vignette: 0.25, grain: 0.0, lift: 0.0 },
        fogDensityMul: 1.15,
        drawDistance: 600,
        entity: { fullDetailDist: 35, midDetailDist: 80, cullDist: 170, shadowCasterDist: 0 },
        maxParticles: 220,
        blobShadows: true,
        anisotropy: 2,
        terrainDetail: { tiling: 22, normalStrength: 0.5, splat: true },
        terrainAdv: { triplanar: false, rockNormal: false, layers: 3, detailFadeStart: 55, detailFadeEnd: 200 },
        godRays: { enabled: false, strength: 0.0, samples: 16, decay: 0.95, density: 0.5, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 0.8, groundLevel: 2.0, falloff: 0.05, aerial: 0.15 },
        postFx: { dither: true, sharpen: 0.0, chroma: 0.0 },
        heatShimmer: 0.0,
        vultures: 0,
        groundCover: { grassDensity: 0.0, grassRadius: 0, grassCell: 2.2, clutterDensity: 0.4, clutterRadius: 110 },
        cloudShadows: { enabled: false, strength: 0.0, scale: 0.004, speed: 1.0 },
        setDressing: { density: 0.4, fadeRadius: 150 },
        dof: { enabled: false, maxblur: 0.0, strength: 0.0 },
        motionBlur: { enabled: false, strength: 0.0 },
        lensFlare: { enabled: false, strength: 0.0, ghosts: false },
        weather: { intensity: 0.55 },
        water: { enabled: true, reflections: false, segments: 64, mist: false },
      };
      break;
    case TIER.HIGH:
      p = {
        tier,
        pixelRatioCap: 2.0,
        shadows: { enabled: true, mapSize: 2048, type: 'pcf', followRadius: 70 },
        bloom: { enabled: false, strength: 0.5, radius: 0.55, threshold: 0.8, resScale: 0.75 },
        ssao: { enabled: false, intensity: 0.55, radius: 12, resScale: 0.5 },
        aa: 'msaa',
        env: { enabled: true, resolution: 512, intensity: 1.0 },
        colorGrade: { enabled: true, exposure: 1.1, contrast: 1.08, saturation: 1.0, vignette: 0.32, grain: 0.02, lift: 0.01 },
        fogDensityMul: 0.92,
        drawDistance: 1100,
        entity: { fullDetailDist: 80, midDetailDist: 180, cullDist: 320, shadowCasterDist: 70 },
        maxParticles: 1100,
        blobShadows: true,
        anisotropy: 8,
        terrainDetail: { tiling: 34, normalStrength: 1.0, splat: true },
        terrainAdv: { triplanar: true, rockNormal: false, layers: 5, detailFadeStart: 140, detailFadeEnd: 480 },
        godRays: { enabled: false, strength: 0.5, samples: 24, decay: 0.96, density: 0.55, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.30 },
        postFx: { dither: true, sharpen: 0.22, chroma: 0.0015 },
        heatShimmer: 0.0,
        vultures: 7,
        groundCover: { grassDensity: 0.65, grassRadius: 65, grassCell: 1.7, clutterDensity: 1.5, clutterRadius: 300 },
        cloudShadows: { enabled: true, strength: 0.22, scale: 0.0038, speed: 1.1 },
        setDressing: { density: 1.5, fadeRadius: 400 },
        dof: { enabled: false, maxblur: 0.0055, strength: 0.7 },
        motionBlur: { enabled: false, strength: 0.5 },
        lensFlare: { enabled: false, strength: 0.6, ghosts: true },
        weather: { intensity: 1.0 },
        water: { enabled: true, reflections: false, segments: 150, mist: true },
      };
      break;
    case TIER.ULTRA:
      p = {
        tier,
        pixelRatioCap: 2.5,
        shadows: { enabled: true, mapSize: 4096, type: 'pcfsoft', followRadius: 90 },
        bloom: { enabled: false, strength: 0.6, radius: 0.6, threshold: 0.78, resScale: 1.0 },
        ssao: { enabled: false, intensity: 0.7, radius: 14, resScale: 0.75 },
        aa: 'msaa',
        env: { enabled: true, resolution: 1024, intensity: 1.05 },
        colorGrade: { enabled: true, exposure: 1.12, contrast: 1.1, saturation: 1.02, vignette: 0.34, grain: 0.025, lift: 0.015 },
        fogDensityMul: 0.85,
        drawDistance: 1500,
        entity: { fullDetailDist: 120, midDetailDist: 260, cullDist: 460, shadowCasterDist: 110 },
        maxParticles: 2400,
        blobShadows: true,
        anisotropy: 16,
        terrainDetail: { tiling: 40, normalStrength: 1.1, splat: true },
        terrainAdv: { triplanar: true, rockNormal: true, layers: 5, detailFadeStart: 180, detailFadeEnd: 640 },
        godRays: { enabled: false, strength: 0.62, samples: 32, decay: 0.97, density: 0.6, threshold: 0.95 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.32 },
        postFx: { dither: true, sharpen: 0.25, chroma: 0.0022 },
        heatShimmer: 0.0,
        vultures: 9,
        groundCover: { grassDensity: 0.8, grassRadius: 90, grassCell: 1.5, clutterDensity: 2.0, clutterRadius: 420 },
        cloudShadows: { enabled: true, strength: 0.25, scale: 0.0034, speed: 1.2 },
        setDressing: { density: 2.0, fadeRadius: 560 },
        dof: { enabled: false, maxblur: 0.007, strength: 0.8 },
        motionBlur: { enabled: false, strength: 0.6 },
        lensFlare: { enabled: false, strength: 0.7, ghosts: true },
        weather: { intensity: 1.0 },
        water: { enabled: true, reflections: false, segments: 190, mist: true },
      };
      break;
    case TIER.MEDIUM:
    default:
      // DEFAULT VR tier (XR2 Gen 2). Lean: real shadows OFF, no post stack, no
      // water reflections — base for holding 72 Hz in stereo.
      p = {
        tier: TIER.MEDIUM,
        pixelRatioCap: 1.15,
        shadows: { enabled: false, mapSize: 1024, type: 'pcf', followRadius: 55 },
        bloom: { enabled: false, strength: 0.35, radius: 0.5, threshold: 0.82, resScale: 0.25 },
        ssao: { enabled: false, intensity: 0.0, radius: 10, resScale: 0.5 },
        aa: 'msaa',
        env: { enabled: true, resolution: 256, intensity: 0.85 },
        colorGrade: { enabled: true, exposure: 1.08, contrast: 1.06, saturation: 0.98, vignette: 0.3, grain: 0.015, lift: 0.0 },
        fogDensityMul: 1.0,
        drawDistance: 800,
        entity: { fullDetailDist: 55, midDetailDist: 120, cullDist: 240, shadowCasterDist: 0 },
        maxParticles: 500,
        blobShadows: true,
        anisotropy: 4,
        terrainDetail: { tiling: 28, normalStrength: 0.8, splat: true },
        terrainAdv: { triplanar: false, rockNormal: false, layers: 5, detailFadeStart: 90, detailFadeEnd: 320 },
        godRays: { enabled: false, strength: 0.0, samples: 20, decay: 0.96, density: 0.5, threshold: 1.0 },
        atmosphere: { heightFog: true, heightFogMul: 1.0, groundLevel: 2.0, falloff: 0.05, aerial: 0.25 },
        postFx: { dither: true, sharpen: 0.0, chroma: 0.0 },
        heatShimmer: 0.0,
        vultures: 3,
        groundCover: { grassDensity: 0.4, grassRadius: 34, grassCell: 1.9, clutterDensity: 1.0, clutterRadius: 160 },
        cloudShadows: { enabled: false, strength: 0.0, scale: 0.0042, speed: 1.0 },
        setDressing: { density: 1.0, fadeRadius: 220 },
        dof: { enabled: false, maxblur: 0.0, strength: 0.0 },
        motionBlur: { enabled: false, strength: 0.0 },
        lensFlare: { enabled: false, strength: 0.5, ghosts: false },
        weather: { intensity: 1.0 },
        water: { enabled: true, reflections: false, segments: 110, mist: false },
      };
      break;
  }
  const vr = VR_KNOBS[p.tier] || VR_KNOBS.medium;
  p.foveation = vr.foveation;
  p.framebufferScale = vr.framebufferScale;
  return p;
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

function isMobileDevice() {
  try {
    return /android|iphone|ipad|ipod|mobile|oculus|quest/i.test(navigator.userAgent) ||
      matchMedia('(pointer: coarse)').matches;
  } catch (e) { return false; }
}

function detectTier() {
  const dpr = window.devicePixelRatio || 1;
  const mem = navigator.deviceMemory || 4;
  const cores = navigator.hardwareConcurrency || 4;
  const gpu = readGpuString();
  const isMobile = isMobileDevice();
  if (!isMobile) {
    if (/rtx|radeon rx|apple m[1-9]|geforce|quadro/i.test(gpu)) return TIER.ULTRA;
    return TIER.HIGH;
  }
  let score = 0;
  if (/mali-g7|mali-g6|adreno 6[5-9]\d|adreno 7\d\d|apple a1[2-9]|apple a[2-9]\d/i.test(gpu)) score += 2;
  else if (/mali-g5|adreno 6[0-4]\d|adreno 5\d\d/i.test(gpu)) score += 1;
  if (mem >= 6) score += 1;
  if (cores >= 8) score += 1;
  if (dpr <= 2.2) score += 1;
  if (score >= 5) return TIER.HIGH;
  if (score >= 3) return TIER.MEDIUM;
  return TIER.LOW;
}

class QualityManager {
  constructor() {
    this.targetFps = 72;          // VR: locked headset Hz (set from the session)
    this.upshiftFps = 71;
    this.manual = false;          // auto-tuner ON by default in VR
    this.tier = TIER.MEDIUM;
    this.dynamicScale = 1.0;      // multiplies framebufferScale (and desktop pixelRatio)
    this.minScale = 0.6;
    this.maxScale = 1.0;
    this.params = presetFor(this.tier);
    this._listeners = new Set();
    this._accum = 0; this._frames = 0; this._window = 0.6; this._cooldown = 0;
    this._belowStreak = 0; this._aboveStreak = 0; this._detected = false; this._isMobile = false;
    this._downStep = 0.12; this._upStep = 0.06; this._minUpStreak = 4;
    this._downCdScale = 1.0; this._downCdTier = 2.0;
  }

  detect() {
    this.tier = detectTier();
    this.params = presetFor(this.tier);
    this._detected = true;
    this._isMobile = isMobileDevice();
    this._emit('detect');
    return this.tier;
  }

  setTier(tier, { silent = false } = {}) {
    if (!TIER_ORDER.includes(tier)) return;
    this.tier = tier;
    this.params = presetFor(tier);
    if (!silent) this._emit('tier');
  }

  setManualTier(tier) { this.manual = true; this.dynamicScale = this.maxScale; this.setTier(tier); }
  setAuto() { this.manual = false; this._cooldown = 1.0; this._emit('auto'); }

  /** Defend the active headset refresh rate (72 Hz for v1). */
  setDisplayRefreshRate(hz) {
    if (hz && hz > 0) { this.targetFps = hz; this.upshiftFps = Math.max(1, hz - 1); }
  }

  /** Desktop (non-XR) canvas pixel ratio. */
  effectivePixelRatio() {
    const cap = this.params.pixelRatioCap * this.dynamicScale;
    return Math.max(0.6, Math.min(window.devicePixelRatio || 1, cap));
  }

  /** VR per-eye framebuffer scale, folding in the dynamic scale. */
  effectiveFramebufferScale() {
    return Math.max(0.6, Math.min(1.6, this.params.framebufferScale * this.dynamicScale));
  }

  onChange(cb) { this._listeners.add(cb); return () => this._listeners.delete(cb); }
  _emit(reason) { for (const cb of this._listeners) { try { cb(reason, this); } catch (e) { /* keep others */ } } }

  sampleFrame(dt) {
    if (this.manual) return false;
    if (!(dt > 0) || dt > 0.5) return false;
    this._accum += dt; this._frames += 1;
    if (this._cooldown > 0) this._cooldown -= dt;
    if (this._accum < this._window) return false;
    const fps = this._frames / this._accum;
    this._accum = 0; this._frames = 0;
    let changed = false;
    if (this._cooldown <= 0) {
      if (fps < this.targetFps * 0.97) {
        this._belowStreak += 1; this._aboveStreak = 0; changed = this._downshift(fps);
      } else if (fps > this.upshiftFps) {
        this._aboveStreak += 1; this._belowStreak = 0;
        if (this._aboveStreak >= this._minUpStreak) changed = this._upshift();
      } else { this._belowStreak = 0; this._aboveStreak = 0; }
    }
    return changed;
  }

  _downshift(fps) {
    const idx = TIER_ORDER.indexOf(this.tier);
    if (fps !== undefined && fps < this.targetFps * 0.7 && idx > 0) {
      this.setTier(TIER_ORDER[idx - 1], { silent: true });
      this.dynamicScale = this.maxScale; this._cooldown = this._downCdTier; this._emit('downshift'); return true;
    }
    if (this.dynamicScale > this.minScale + 1e-3) {
      this.dynamicScale = Math.max(this.minScale, this.dynamicScale - this._downStep);
      this._cooldown = this._downCdScale; this._emit('downscale'); return true;
    }
    if (idx > 0) {
      this.setTier(TIER_ORDER[idx - 1], { silent: true });
      this.dynamicScale = this.maxScale; this._cooldown = this._downCdTier; this._emit('downshift'); return true;
    }
    return false;
  }

  _upshift() {
    if (this.dynamicScale < this.maxScale - 1e-3) {
      this.dynamicScale = Math.min(this.maxScale, this.dynamicScale + this._upStep);
      this._cooldown = 2.5; this._aboveStreak = 0; this._emit('upscale'); return true;
    }
    const idx = TIER_ORDER.indexOf(this.tier);
    if (idx < TIER_ORDER.length - 1) {
      this.setTier(TIER_ORDER[idx + 1], { silent: true });
      this._cooldown = 4.0; this._aboveStreak = 0; this._emit('upshift'); return true;
    }
    return false;
  }
}

export const qualityManager = new QualityManager();
export default qualityManager;
