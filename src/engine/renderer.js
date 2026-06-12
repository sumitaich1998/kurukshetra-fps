/**
 * renderer.js — Cinematic render pipeline for "Kurukshetra: Dinosaur Yuddha".
 * (Worker A — rendering pipeline & world look.)
 *
 * Builds on the shared quality contract (src/engine/quality.js). Everything
 * expensive is gated on `qualityManager.params` so the A54 (MEDIUM) target
 * stays cheap and LOW is very cheap, while HIGH/ULTRA light up on desktop.
 *
 * Pipeline (passes only added when enabled in params):
 *
 *   RenderPass            -> scene, linear HDR into a HalfFloat buffer
 *   [SSAOPass]            -> HIGH/ULTRA only, runs at params.ssao.resScale
 *   [UnrealBloomPass]     -> sized to canvas * params.bloom.resScale
 *   OutputPass            -> ACES tone map + sRGB (exposure = colorGrade.exposure)
 *   [SMAAPass | FXAA]     -> AA on the tone-mapped sRGB image
 *   ColorGradePass        -> display-space filmic grade (last, to screen)
 *
 * NOTE on ordering: three.js forces NoToneMapping while rendering into a render
 * target, so tone mapping MUST happen in a post pass (OutputPass). We therefore
 * tone-map first, then anti-alias, then color-grade in display space — which is
 * the correct space for contrast / saturation / split-tone / vignette / grain
 * and keeps the grain crisp (applied after AA). This differs slightly from a
 * naive "grade-before-output" order but looks materially better and is cheap.
 *
 * Shadows use a single directional cascade that FOLLOWS the player so a tiny,
 * crisp shadow map covers the huge world for almost no cost.
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js';
import { SSAOPass } from 'three/addons/postprocessing/SSAOPass.js';
import { makeColorGradePass, makeFxaaPass, makeGodRaysPass, makeDofPass, makeMotionBlurPass, makeAutoExposurePass } from './postfx.js';

// ----------------------------------------------------------------
// Global atmosphere patch: height-based fog (denser near the ground) layered on
// the existing FogExp2, plus subtle aerial perspective (distant haze shifts
// cooler + desaturated). Implemented by overriding the shared fog ShaderChunks
// ONCE so it applies to every fogged material in the scene — including the
// entity/effects meshes owned by Worker B — without touching their source or
// running an extra depth pass. Constants are gentle at all tiers; overall
// strength still scales with scene.fog density (per-tier fogDensityMul).
// ----------------------------------------------------------------
let _atmospherePatched = false;
function patchAtmosphereFog() {
  if (_atmospherePatched) return;
  _atmospherePatched = true;

  THREE.ShaderChunk.fog_pars_vertex = /* glsl */`
#ifdef USE_FOG
  varying float vFogDepth;
  varying float vFogWorldY;
#endif`;

  // NOTE: use `position` (a universally-declared attribute) rather than
  // `transformed`, because some core shaders that include <fog_vertex> (e.g.
  // SpriteMaterial) never define `transformed`. `position` is an approximation
  // for skinned/morphed/displaced meshes but is more than accurate enough for a
  // fog HEIGHT term, and it keeps the patch safe for every material type.
  THREE.ShaderChunk.fog_vertex = /* glsl */`
#ifdef USE_FOG
  vFogDepth = - mvPosition.z;
  #ifdef USE_INSTANCING
    vFogWorldY = ( modelMatrix * instanceMatrix * vec4( position, 1.0 ) ).y;
  #else
    vFogWorldY = ( modelMatrix * vec4( position, 1.0 ) ).y;
  #endif
#endif`;

  THREE.ShaderChunk.fog_pars_fragment = /* glsl */`
#ifdef USE_FOG
  uniform vec3 fogColor;
  varying float vFogDepth;
  varying float vFogWorldY;
  #ifdef FOG_EXP2
    uniform float fogDensity;
  #else
    uniform float fogNear;
    uniform float fogFar;
  #endif
#endif`;

  THREE.ShaderChunk.fog_fragment = /* glsl */`
#ifdef USE_FOG
  // Height fog: thicker near the ground, thinner with altitude. Phase 4: lower
  // the near-ground cap so the MIDGROUND ground plane is not greyed out.
  float fogHeightMul = clamp( exp( -( vFogWorldY - 2.0 ) * 0.05 ), 0.55, 1.45 );
  #ifdef FOG_EXP2
    float fogDens = fogDensity * fogHeightMul;
    float fogFactor = 1.0 - exp( - fogDens * fogDens * vFogDepth * vFogDepth );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
  #endif
  fogFactor = clamp( fogFactor, 0.0, 1.0 );
  // Aerial perspective: distant geometry fades toward a desaturated, slightly
  // lifted version of THIS MAP's own sky/haze colour (fogColor) so it picks up the
  // sky colour and reads cohesive on every map (warm dusk / bright coastal / cool
  // campus) with no per-map plumbing. Cheap (one dot + mix) on all tiers.
  float fogLum = dot( fogColor, vec3( 0.299, 0.587, 0.114 ) );
  vec3 fogAerial = mix( fogColor, vec3( fogLum ) * 1.06, 0.5 );
  vec3 fogTinted = mix( fogColor, fogAerial, clamp( vFogDepth / 900.0, 0.0, 1.0 ) * 0.55 );
  gl_FragColor.rgb = mix( gl_FragColor.rgb, fogTinted, fogFactor );
#endif`;
}

function shadowTypeConst(t) {
  if (t === 'basic') return THREE.BasicShadowMap;
  if (t === 'pcfsoft') return THREE.PCFSoftShadowMap;
  return THREE.PCFShadowMap;
}

// Phase 4: soften bloom so emissive highlights (weapon gem, muzzle flash, alien
// cores) read as GLOWS rather than blown-out white blobs. We cut strength and
// raise the threshold RELATIVE to the per-tier preset (quality.js is left
// untouched), so this scales correctly across tiers. Worker B is also lowering
// the emissive intensities, so this is the tasteful midpoint.
// MEDIUM/LOW keep the lean, blowout-safe bloom (elites pulse + river glint). HIGH/
// ULTRA get a RICHER bloom (brighter water glints + specular sparkle) for the
// strongest "best graphics" look on capable devices.
function bloomLush(p) { return p.tier === 'high' || p.tier === 'ultra'; }
// GPU metered auto-exposure: HIGH/ULTRA only (a few 1x1 passes/frame). MEDIUM/LOW
// never build it, so they pay nothing and the JS view-driven eye-adapt is unused
// only when this real meter is present.
function aeEnabled(p) { return p.tier === 'high' || p.tier === 'ultra'; }
function tunedBloomStrength(p) { return p.bloom.strength * (bloomLush(p) ? 0.68 : 0.58); }
function tunedBloomThreshold(p) { return Math.min(0.97, p.bloom.threshold + (bloomLush(p) ? 0.06 : 0.085)); }
// Wider radius (softer, extra-octave-like falloff) for the most cinematic bloom:
// ULTRA gets the widest spread, HIGH a gentle widen for a softer glow. MEDIUM/LOW
// stay at exactly x1.0 (byte-identical) so the A54 target is untouched.
function tunedBloomRadius(p) {
  const mul = (p.tier === 'ultra') ? 1.3 : (p.tier === 'high') ? 1.12 : 1.0;
  return p.bloom.radius * mul;
}
// Spectral / dispersive bloom (HIGH/ULTRA only). Real camera bloom disperses
// chromatically: the tight inner glow runs warm and the wide outer halo runs
// cool. We bake that into UnrealBloomPass's five per-mip tint colours (mip 0 =
// tightest -> mip 4 = widest). The per-mip deviations are ENERGY-BALANCED against
// the pass's OWN composite weights (which, at our wide HIGH/ULTRA radius, lean on
// the broad mips), so the bloom's OVERALL colour stays neutral — it only gains a
// filmic chromatic STRUCTURE, never a per-mood cast. MEDIUM/LOW keep the default
// white tints (applyBloomTint leaves them untouched) -> byte-identical there.
const _BLOOM_DISP = [
  [ 0.05, 0.0, -0.08], // tightest mip: warm core
  [ 0.02, 0.0, -0.04],
  [ 0.00, 0.0,  0.00], // neutral middle
  [-0.01, 0.0,  0.02],
  [-0.03, 0.0,  0.04], // widest mip: cool halo
];

/**
 * @param {Object}   o
 * @param {HTMLCanvasElement} o.canvas
 * @param {THREE.Scene}       o.scene
 * @param {THREE.Camera}      o.camera
 * @param {Object}            o.qualityManager  shared singleton (quality.js)
 * @param {Function}          o.getFollowTarget () => Object3D|Vector3 (player/cam)
 */
export function createRenderPipeline({ canvas, scene, camera, qualityManager, getFollowTarget }) {
  const qm = qualityManager;
  let params = qm.params;

  // Per-map MOOD (additive). Default 'kurukshetra' keeps the EXACT current grade
  // and exposure; 'mumbai-day' retunes for bright clean daylight via setMood().
  let _mood = 'kurukshetra';
  let _moodExposureMul = 1.0;
  // Eye-adaptation (HIGH/ULTRA only): a subtle, JS-smoothed exposure that stops
  // down a touch when bright sky/sun fills the view and opens up in shade. Bounded
  // + slow (no flicker), no GPU readback. MEDIUM/LOW never touch it (zero cost).
  let _eyeAdapt = 1.0;
  let _eyeAdaptOn = false;
  // Per-mood exposure multiplier (bright daytime maps trim exposure so the sky
  // doesn't blow out). Unknown moods fall back to 'kurukshetra' (×1.0, exact).
  // Daylight maps share one exposure (consistent bright-day look); Kurukshetra dusk
  // stays distinct (brighter, warmer). Per-mood colour casts differ in postfx grade.
  const MOOD_EXPOSURE_MUL = { 'kurukshetra': 1.0, 'mumbai-day': 0.91, 'svnit-day': 0.91 };
  const moodExposure = () => (((params.colorGrade && params.colorGrade.exposure) || 1.0) * _moodExposureMul);

  // Shinier IBL reflections (glass/metal) on HIGH/ULTRA only — MEDIUM/LOW use the
  // raw per-tier intensity unchanged (×1.0 is exact -> byte-identical).
  const effectiveEnvIntensity = () => {
    const base = (params.env && params.env.intensity) || 1.0;
    const mul = (params.tier === 'ultra') ? 1.16 : (params.tier === 'high') ? 1.1 : 1.0;
    return base * mul;
  };

  // Patch global fog -> height fog + aerial perspective BEFORE any material
  // compiles (this runs before the world/entities are built).
  patchAtmosphereFog();

  // ----------------------------------------------------------------
  // Renderer (WebGL2). Base AA off — we do AA in post (or via an MSAA
  // composer target when params.aa === 'none').
  // ----------------------------------------------------------------
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    powerPreference: 'high-performance',
    stencil: false,
    depth: true,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = moodExposure();
  renderer.shadowMap.autoUpdate = true;
  renderer.setPixelRatio(qm.effectivePixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  // ----------------------------------------------------------------
  // State + preallocated scratch (no per-frame allocation in render()).
  // ----------------------------------------------------------------
  let composer = null;
  let renderPass = null;
  let ssaoPass = null;
  let autoExposurePass = null;
  let godRaysPass = null;
  let bloomPass = null;
  let outputPass = null;
  let aaPass = null;
  let colorGradePass = null;
  let dofPass = null;
  let motionBlurPass = null;

  let sun = null;
  let envRT = null;

  // Reusable scratch for sun-screen projection + heat-source gathering.
  const _sunWorld = new THREE.Vector3();
  const _ndc = new THREE.Vector3();
  const _camFwd = new THREE.Vector3();
  const _heat = [
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
    { x: 0, y: 0, z: 0 },
  ];
  const _heatTmp = new THREE.Vector3();

  let _w = window.innerWidth;
  let _h = window.innerHeight;
  let _time = 0;
  let _qualityDirty = false;
  let _sig = '';
  let _shadowDist = 140;
  let _shadowTexel = 0;

  const _follow = new THREE.Vector3();
  const _sunDir = new THREE.Vector3(0.6, 0.55, 0.45).normalize();
  const _tmpSize = new THREE.Vector2();

  // Camera angular-velocity scratch for motion blur (direction + magnitude).
  const _prevCamQuat = new THREE.Quaternion().copy(camera.quaternion);
  const _dQuat = new THREE.Quaternion();
  const _dEuler = new THREE.Euler(0, 0, 0, 'YXZ');

  const unsubscribe = qm.onChange(() => { _qualityDirty = true; });

  // ----------------------------------------------------------------
  // Pass-set signature: when this changes we rebuild the composer; when
  // only the pixel ratio changes (dynamic downscale) we just resize, so
  // gameplay downscales never pay for a full composer rebuild.
  // ----------------------------------------------------------------
  function signature(p) {
    const gr = p.godRays || {};
    const pf = p.postFx || {};
    return [
      p.aa,
      !!p.bloom.enabled,
      !!p.ssao.enabled,
      aeEnabled(p) ? 1 : 0,
      !!(p.colorGrade && p.colorGrade.enabled),
      !!gr.enabled,
      gr.samples | 0,
      (pf.sharpen || 0) > 0 ? 1 : 0,
      (pf.chroma || 0) > 0 ? 1 : 0,
      (p.heatShimmer || 0) > 0 ? 1 : 0,
      !!(p.dof && p.dof.enabled),
      !!(p.motionBlur && p.motionBlur.enabled),
      !!(p.lensFlare && p.lensFlare.enabled),
      !!(p.lensFlare && p.lensFlare.ghosts),
      (p.tier === 'ultra') ? 1 : 0, // ULTRA-only grade defines (anamorphic streak)
    ].join('|');
  }

  function disposeComposer() {
    if (!composer) return;
    for (const pass of composer.passes) {
      if (pass && typeof pass.dispose === 'function') {
        try { pass.dispose(); } catch (e) { /* keep going */ }
      }
    }
    composer.dispose();
    composer = null;
    renderPass = ssaoPass = autoExposurePass = godRaysPass = bloomPass = outputPass = aaPass = colorGradePass = dofPass = motionBlurPass = null;
  }

  function buildComposer() {
    disposeComposer();
    params = qm.params;
    const pr = renderer.getPixelRatio();

    // Optional MSAA primary target (only when AA is delegated to MSAA).
    let primaryRT;
    if (params.aa === 'none') {
      renderer.getSize(_tmpSize);
      const rw = Math.max(1, Math.floor(_tmpSize.x * pr));
      const rh = Math.max(1, Math.floor(_tmpSize.y * pr));
      primaryRT = new THREE.WebGLRenderTarget(rw, rh, {
        type: THREE.HalfFloatType,
        samples: 4,
      });
    }

    composer = new EffectComposer(renderer, primaryRT);
    // Normalize internal width/height to CSS pixels (the constructor stores
    // device pixels when a custom render target is supplied) so subsequent
    // setSize()/setPixelRatio() math stays correct.
    composer.setSize(_w, _h);

    renderPass = new RenderPass(scene, camera);
    composer.addPass(renderPass);

    if (params.ssao.enabled) {
      ssaoPass = new SSAOPass(scene, camera, _w, _h);
      ssaoPass.kernelRadius = params.ssao.radius || 10;
      // Tighter range -> crisper CONTACT occlusion with less large-scale haloing
      // (HIGH/ULTRA only; MEDIUM never runs SSAO).
      ssaoPass.minDistance = 0.003;
      ssaoPass.maxDistance = 0.10;
      composer.addPass(ssaoPass);
    }

    // Metered auto-exposure in LINEAR HDR (HIGH/ULTRA only), placed after the lit
    // (AO-composited) scene but BEFORE god rays / bloom / tone map so the whole
    // downstream chain — including the bloom threshold and the ACES curve — sees a
    // consistently-exposed image. MEDIUM/LOW skip it entirely (zero cost).
    if (aeEnabled(params)) {
      // HIGH/ULTRA only. Enable highlight-protected metering so glancing at the sun
      // or a big muzzle/explosion flash doesn't slam the whole frame dark — the meter
      // weights down blown sources and tracks the scene for a steadier, cohesive
      // exposure. ULTRA protects a touch harder. Passed without mutating shared params.
      const aeOpts = Object.assign({}, params.autoExposure, {
        highlightProtect: (params.tier === 'ultra') ? 0.85 : 0.75,
      });
      autoExposurePass = makeAutoExposurePass(Object.assign({}, params, { autoExposure: aeOpts }));
      composer.addPass(autoExposurePass);
    }

    // God rays in LINEAR HDR (before tone map) so the bright sky/sun drive the
    // shafts and bloom can pick them up. Gated to HIGH/ULTRA via params.godRays.
    if (params.godRays && params.godRays.enabled) {
      godRaysPass = makeGodRaysPass(params);
      composer.addPass(godRaysPass);
    }

    if (params.bloom.enabled) {
      bloomPass = new UnrealBloomPass(
        new THREE.Vector2(_w, _h),
        tunedBloomStrength(params),
        tunedBloomRadius(params),
        tunedBloomThreshold(params),
      );
      // Soft-knee threshold on HIGH/ULTRA: a gradual luminance roll-in (vs the hard
      // default) is energy-preserving and reduces harsh popping / colored fringing.
      // It's just a uniform (no extra cost); MEDIUM/LOW keep the default knee so
      // they gain ZERO cost and stay unchanged.
      if (bloomLush(params) && bloomPass.highPassUniforms && bloomPass.highPassUniforms.smoothWidth) {
        bloomPass.highPassUniforms.smoothWidth.value = (params.tier === 'ultra') ? 0.5 : 0.4;
      }
      // Spectral chromatic dispersion (HIGH/ULTRA); white / no-op on MEDIUM/LOW.
      applyBloomTint(params);
      composer.addPass(bloomPass);
    }

    // Tone map (ACES) + sRGB. Exposure read from renderer.toneMappingExposure.
    outputPass = new OutputPass();
    composer.addPass(outputPass);

    if (params.aa === 'smaa') {
      aaPass = new SMAAPass(Math.floor(_w * pr), Math.floor(_h * pr));
      composer.addPass(aaPass);
    } else if (params.aa === 'fxaa') {
      aaPass = makeFxaaPass();
      composer.addPass(aaPass);
    }

    // Depth-of-field (HIGH/ULTRA only): subtle far-field bokeh; weapon stays sharp.
    if (params.dof && params.dof.enabled) {
      dofPass = makeDofPass(params);
      composer.addPass(dofPass);
    }

    if (params.colorGrade && params.colorGrade.enabled) {
      colorGradePass = makeColorGradePass(params);
      composer.addPass(colorGradePass);
      // Re-apply a non-default mood after a rebuild (fresh pass starts at the
      // Kurukshetra defaults). Kurukshetra is left untouched -> byte-identical.
      if (_mood !== 'kurukshetra' && colorGradePass.setMood) {
        colorGradePass.updateParams(params); // establish the base grade first
        colorGradePass.setMood(_mood);
      }
    }

    // Camera motion blur (HIGH/ULTRA only): restrained directional blur on turns.
    if (params.motionBlur && params.motionBlur.enabled) {
      motionBlurPass = makeMotionBlurPass(params);
      composer.addPass(motionBlurPass);
    }

    _sig = signature(params);
    applyPassSizes();
  }

  // Re-apply the per-pass resolutions that differ from the composer default
  // (bloom/ssao run at a fraction of canvas res; FXAA needs inverse pixels).
  function applyPassSizes() {
    if (!composer) return;
    const pr = renderer.getPixelRatio();
    const dw = Math.max(1, _w * pr);
    const dh = Math.max(1, _h * pr);

    if (bloomPass) {
      const bs = params.bloom.resScale || 0.5;
      bloomPass.setSize(Math.max(1, Math.floor(dw * bs)), Math.max(1, Math.floor(dh * bs)));
    }
    if (ssaoPass) {
      const ss = params.ssao.resScale || 0.5;
      ssaoPass.setSize(Math.max(1, Math.floor(dw * ss)), Math.max(1, Math.floor(dh * ss)));
    }
    if (aaPass && params.aa === 'fxaa' && aaPass.material && aaPass.material.uniforms.resolution) {
      aaPass.material.uniforms.resolution.value.set(1 / dw, 1 / dh);
    }
    if (colorGradePass && colorGradePass.setResolution) {
      colorGradePass.setResolution(dw, dh);
    }
    if (dofPass && dofPass.setResolution) {
      dofPass.setResolution(dw, dh);
    }
  }

  // Apply (or clear) the per-mip spectral bloom tint for the current tier.
  // HIGH/ULTRA get the energy-balanced warm-core / cool-halo dispersion (ULTRA a
  // touch stronger); MEDIUM/LOW are reset to white so their bloom stays
  // byte-identical (zero added cost, no colour cast). Uniform-only — no extra
  // per-fragment work in the bloom composite (the tint is already multiplied in).
  function applyBloomTint(p) {
    if (!bloomPass || !bloomPass.bloomTintColors) return;
    const tints = bloomPass.bloomTintColors;
    if (!bloomLush(p)) {
      for (let i = 0; i < tints.length; i++) tints[i].set(1, 1, 1);
      return;
    }
    const k = (p.tier === 'ultra') ? 1.0 : 0.7; // gentler dispersion on HIGH
    for (let i = 0; i < tints.length && i < _BLOOM_DISP.length; i++) {
      const d = _BLOOM_DISP[i];
      tints[i].set(1.0 + d[0] * k, 1.0 + d[1] * k, 1.0 + d[2] * k);
    }
  }

  function configureShadows() {
    const s = params.shadows;
    renderer.shadowMap.enabled = !!s.enabled;
    if (s.enabled) renderer.shadowMap.type = shadowTypeConst(s.type);

    if (sun) {
      if (s.enabled) {
        sun.castShadow = true;
        if (sun.shadow.mapSize.x !== s.mapSize) {
          sun.shadow.mapSize.set(s.mapSize, s.mapSize);
          if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
        }
        const r = s.followRadius;
        const cam = sun.shadow.camera;
        cam.left = -r; cam.right = r; cam.top = r; cam.bottom = -r;
        _shadowDist = Math.max(120, r * 2 + 40);
        cam.near = Math.max(1, _shadowDist - 70);
        cam.far = _shadowDist + 100;
        cam.updateProjectionMatrix();
        // Phase 4: a much smaller normalBias keeps shadows ANCHORED at the
        // contact point (the old 0.9 peter-panned them off, making the scene
        // read flat). Tightened bias avoids acne at the new mapSize/radius.
        sun.shadow.bias = -0.00026;
        sun.shadow.normalBias = 0.42;
        sun.shadow.radius = (s.type === 'pcfsoft') ? 3 : 1;
        if ('intensity' in sun.shadow) sun.shadow.intensity = 1.0;
        _shadowTexel = (2 * r) / s.mapSize;
      } else {
        sun.castShadow = false;
      }
    }
    renderer.shadowMap.needsUpdate = true;
  }

  function applyQuality() {
    params = qm.params;
    const pr = qm.effectivePixelRatio();
    renderer.setPixelRatio(pr);
    renderer.toneMappingExposure = moodExposure();
    if (params.env) scene.environmentIntensity = effectiveEnvIntensity();
    _eyeAdaptOn = (params.tier === 'high' || params.tier === 'ultra'); // eye-adapt: HIGH/ULTRA only

    configureShadows();

    const sig = signature(params);
    if (!composer || sig !== _sig) {
      buildComposer();
      return;
    }

    // Same pass set — just push updated values + resize for the new pixel ratio.
    if (bloomPass) {
      bloomPass.strength = tunedBloomStrength(params);
      bloomPass.radius = tunedBloomRadius(params);
      bloomPass.threshold = tunedBloomThreshold(params);
      applyBloomTint(params);
    }
    if (godRaysPass && godRaysPass.updateParams) godRaysPass.updateParams(params);
    if (dofPass && dofPass.updateParams) dofPass.updateParams(params);
    if (colorGradePass && colorGradePass.updateParams) colorGradePass.updateParams(params);
    composer.setPixelRatio(pr);
    applyPassSizes();
  }

  // ----------------------------------------------------------------
  // Public: register the world's sun so render() can drive its shadow cam.
  // Captures the (constant) sun DIRECTION from its current position/target so
  // following the player only translates the shadow frustum, never relights.
  // ----------------------------------------------------------------
  // ----------------------------------------------------------------
  // Public: set the per-map MOOD for the grade + exposure. 'kurukshetra' (default)
  // is the unchanged golden-dusk look; 'mumbai-day' is clean bright daylight.
  // Only retunes grade uniforms + exposure — pass structure is unchanged, and
  // dither/sharpen/AA/DOF/god-rays/flare all keep working in both moods.
  // ----------------------------------------------------------------
  function setMood(mood) {
    _mood = (MOOD_EXPOSURE_MUL[mood] !== undefined) ? mood : 'kurukshetra';
    _moodExposureMul = MOOD_EXPOSURE_MUL[_mood];
    renderer.toneMappingExposure = moodExposure();
    if (colorGradePass && colorGradePass.setMood) {
      if (_mood !== 'kurukshetra') colorGradePass.updateParams(params); // establish base for the adj
      colorGradePass.setMood(_mood);
    }
  }

  function setSun(light) {
    sun = light || null;
    if (!sun) return;
    _sunDir.copy(sun.position);
    if (sun.target) _sunDir.sub(sun.target.position);
    if (_sunDir.lengthSq() < 1e-6) _sunDir.set(0.6, 0.55, 0.45);
    _sunDir.normalize();
    if (sun.target && !sun.target.parent) scene.add(sun.target);
    configureShadows();
  }

  // ----------------------------------------------------------------
  // Public: build a PMREM IBL environment from the sky dome (once at init).
  // Renders ONLY the sky into a cube, PMREMs it, assigns scene.environment so
  // every PBR material gets believable ambient + reflections for free.
  // ----------------------------------------------------------------
  function buildEnvironment() {
    params = qm.params;
    if (!params.env || !params.env.enabled) return null;

    const res = params.env.resolution || 256;
    const cubeRT = new THREE.WebGLCubeRenderTarget(res, { type: THREE.HalfFloatType });
    const cubeCam = new THREE.CubeCamera(1, 8000, cubeRT);
    cubeCam.position.set(0, 18, 0);

    const sky = scene.getObjectByName('sky');

    // Hide everything except the sky so only the gradient/sun is captured.
    const hidden = [];
    for (const child of scene.children) {
      if (child === sky) continue;
      if (child.visible) { child.visible = false; hidden.push(child); }
    }
    const prevFog = scene.fog;
    const prevBg = scene.background;
    scene.fog = null;
    scene.background = null;
    let skyPrevVisible = true;
    if (sky) { skyPrevVisible = sky.visible; sky.visible = true; }

    cubeCam.update(renderer, scene);

    // Restore the scene.
    scene.fog = prevFog;
    scene.background = prevBg;
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
    if (sky) sky.visible = skyPrevVisible;

    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileCubemapShader();
    if (envRT) { envRT.dispose(); envRT = null; }
    envRT = pmrem.fromCubemap(cubeRT.texture);
    scene.environment = envRT.texture;
    scene.environmentIntensity = effectiveEnvIntensity();

    cubeRT.dispose();
    pmrem.dispose();
    return envRT.texture;
  }

  // ----------------------------------------------------------------
  // Public: resize (renderer + composer + camera aspect + AA/grain uniforms).
  // ----------------------------------------------------------------
  function setSize(w, h) {
    _w = Math.max(1, w | 0);
    _h = Math.max(1, h | 0);
    camera.aspect = _w / _h;
    camera.updateProjectionMatrix();
    renderer.setSize(_w, _h, false);
    if (composer) {
      composer.setSize(_w, _h);
      applyPassSizes();
    }
  }

  // ----------------------------------------------------------------
  // Public: render one frame.
  // ----------------------------------------------------------------
  function render(dt) {
    if (!(dt > 0)) dt = 0.0166;
    if (dt > 0.1) dt = 0.1;
    _time += dt;

    if (_qualityDirty) { _qualityDirty = false; applyQuality(); }

    // Slide the directional shadow frustum to stay around the player. Snap to
    // the shadow-map texel grid (world XZ) to suppress edge shimmer.
    if (sun && sun.castShadow) {
      const t = getFollowTarget ? getFollowTarget() : null;
      if (t) {
        if (t.isVector3) _follow.copy(t);
        else if (t.position) _follow.copy(t.position);
        if (_shadowTexel > 0) {
          _follow.x = Math.round(_follow.x / _shadowTexel) * _shadowTexel;
          _follow.z = Math.round(_follow.z / _shadowTexel) * _shadowTexel;
        }
        sun.target.position.copy(_follow);
        sun.position.copy(_follow).addScaledVector(_sunDir, _shadowDist);
        sun.target.updateMatrixWorld();
        sun.updateMatrixWorld();
      }
    }

    // Project the sun direction to screen + estimate visibility. Used by BOTH
    // god rays (HIGH/ULTRA) and the lens flare in the color grade (MEDIUM+), so
    // it runs whenever either consumer exists. Cheap (one projection, no samples).
    if (godRaysPass || (colorGradePass && colorGradePass.setSun)) {
      camera.getWorldDirection(_camFwd);
      const facing = _camFwd.dot(_sunDir); // > 0 => sun is in front of camera
      _sunWorld.copy(camera.position).addScaledVector(_sunDir, 1000.0);
      _ndc.copy(_sunWorld).project(camera);
      const sx = _ndc.x * 0.5 + 0.5;
      const sy = _ndc.y * 0.5 + 0.5;
      let vis = 0.0;
      if (facing > 0.0 && _ndc.z < 1.0) {
        const edge = Math.max(0, Math.min(1, Math.min(Math.min(sx, 1 - sx), Math.min(sy, 1 - sy)) * 6.0));
        vis = Math.max(0, Math.min(1, facing)) * edge;
      }
      if (godRaysPass) godRaysPass.setSun(sx, sy, vis);
      if (colorGradePass && colorGradePass.setSun) colorGradePass.setSun(sx, sy, vis);

      // Eye-adaptation (HIGH/ULTRA): ease exposure toward a target driven by how
      // much bright sky/sun is in view. Bounded ~[0.93,1.05], ~0.8s time-constant.
      // Superseded by the GPU metered auto-exposure pass when that is active (the
      // real image-driven meter is strictly better), so skip it to avoid stacking
      // two exposure controllers; falls back to this heuristic if AE isn't built.
      if (_eyeAdaptOn && !autoExposurePass) {
        const upness = _camFwd.y > 0 ? _camFwd.y : 0;
        const vb = Math.max(0, Math.min(1, 0.45 + 0.35 * vis + 0.22 * upness));
        const target = 1.05 - 0.12 * vb; // neutral at rest; stops down toward bright sky/sun
        _eyeAdapt += (target - _eyeAdapt) * (1 - Math.exp(-dt / 0.8));
        renderer.toneMappingExposure = moodExposure() * _eyeAdapt;
      }
    }

    // Camera motion blur: screen-space blur vector from the camera's angular
    // velocity this frame (yaw -> x, pitch -> y; sign-agnostic, clamped subtle).
    if (motionBlurPass) {
      _dQuat.copy(_prevCamQuat).invert().multiply(camera.quaternion);
      _dEuler.setFromQuaternion(_dQuat, 'YXZ');
      const k = ((params.motionBlur && params.motionBlur.strength) || 0.5) * 0.25;
      let bx = _dEuler.y * k;
      let by = _dEuler.x * k;
      const mag = Math.hypot(bx, by);
      const cap = 0.02; // keep it very restrained
      if (mag > cap) { const s = cap / mag; bx *= s; by *= s; }
      motionBlurPass.setBlurDir(bx, by);
    }
    _prevCamQuat.copy(camera.quaternion);

    // Heat shimmer: feed the nearest fire pits (world) as screen-space sources.
    // Skip the whole per-frame gather + uniform write unless the active tier
    // actually compiles heat (heatShimmer > 0). MEDIUM/LOW keep it OFF (CG_HEAT not
    // compiled there), so this is pure redundant work removed — zero visual change.
    const heatStrength = params.heatShimmer || 0;
    if (heatStrength > 0 && colorGradePass && colorGradePass.setHeat) {
      let n = 0;
      const sources = scene.userData && scene.userData.heatSources;
      if (sources && sources.length) {
        for (let i = 0; i < sources.length && n < 3; i++) {
          _heatTmp.copy(sources[i]);
          const dist = _heatTmp.distanceTo(camera.position);
          if (dist > 70) continue; // only nearby pits shimmer
          _ndc.copy(_heatTmp).project(camera);
          if (_ndc.z >= 1.0) continue; // behind camera
          const sx = _ndc.x * 0.5 + 0.5;
          const sy = _ndc.y * 0.5 + 0.5;
          if (sx < -0.1 || sx > 1.1 || sy < -0.1 || sy > 1.1) continue;
          const fall = Math.max(0, 1 - dist / 70);
          _heat[n].x = sx; _heat[n].y = sy; _heat[n].z = heatStrength * fall * fall;
          n++;
        }
      }
      colorGradePass.setHeat(_heat, n);
    }

    if (colorGradePass && colorGradePass.setTime) colorGradePass.setTime(_time);

    if (composer) composer.render(dt);
    else renderer.render(scene, camera);
  }

  function dispose() {
    if (unsubscribe) unsubscribe();
    disposeComposer();
    if (envRT) { envRT.dispose(); envRT = null; }
    renderer.dispose();
  }

  // Build the initial pipeline now (sun/env get wired by the coordinator after
  // the world exists, via setSun()/buildEnvironment()).
  applyQuality();

  const api = {
    renderer,
    render,
    setSize,
    applyQuality,
    buildEnvironment,
    setSun,
    setMood,
    dispose,
  };
  Object.defineProperty(api, 'composer', { get() { return composer; } });
  return api;
}

export default createRenderPipeline;
