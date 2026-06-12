/**
 * renderer.js — VR-friendly render setup for Kurukshetra VR.
 *
 * IMPORTANT DESIGN NOTE (carried over from porting the flat game):
 * The shipping Kurukshetra FPS renders through a heavy EffectComposer stack
 * (SSAO, UnrealBloom, SMAA, color grade, god rays, DOF, motion blur). That
 * full-screen post-processing chain does NOT translate to WebXR: the WebXR
 * compositor owns the stereo framebuffer, and EffectComposer's single-target
 * full-screen passes break stereo (they render one eye's worth of post over the
 * whole buffer) and are far too expensive at 2x high-res anyway.
 *
 * So in VR we render DIRECTLY (renderer.render / setAnimationLoop) and lean on:
 *   - MSAA (antialias:true) for edge AA instead of SMAA/FXAA passes,
 *   - fixed-foveated rendering for peripheral fill savings,
 *   - a framebuffer scale factor for the resolution/perf trade,
 *   - in-material effects (vertex-colored sky, fog, emissive) rather than passes.
 *
 * Any bloom/grade we want later must be done with VR-safe techniques
 * (e.g. layer-based selective bloom rendered per-eye, or moving to WebGPU
 * multiview) — see PLAN.md.
 */

import * as THREE from 'three';

/**
 * @param {Object} o
 * @param {HTMLCanvasElement} o.canvas
 * @param {THREE.Scene} o.scene
 * @param {THREE.Camera} o.camera
 * @param {Object} o.qualityManager
 * @param {boolean} [o.alpha=false]  TRUE for MIXED REALITY (immersive-ar): the
 *        framebuffer must be transparent so Meta Quest 3 COLOR PASSTHROUGH shows
 *        through wherever no virtual content is drawn. VR leaves this false (opaque
 *        framebuffer — we draw our own sky).
 */
export function createVRRenderer({ canvas, scene, camera, qualityManager, alpha = false }) {
  const qm = qualityManager;

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,          // MSAA — the right AA for VR (post-AA passes are out)
    powerPreference: 'high-performance',
    stencil: false,
    depth: true,
    // alpha:false keeps an opaque framebuffer (correct for immersive-vr; we draw
    // our own sky). For passthrough AR (MR) we need a transparent context so the
    // real room composites behind our virtual content.
    alpha,
    premultipliedAlpha: !alpha,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  // MR: clear to fully transparent so passthrough is the background (no skybox).
  if (alpha) { renderer.setClearColor(0x000000, 0); renderer.setClearAlpha(0); }
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.shadowMap.autoUpdate = true;

  renderer.setPixelRatio(qm.effectivePixelRatio());
  renderer.setSize(window.innerWidth, window.innerHeight, false);

  // ---- WebXR ----
  renderer.xr.enabled = true;
  // 'local-floor' gives a real, room-scale floor origin: the headset reports the
  // user's true standing height, so camera.y ~ eye height with the rig at y=0.
  renderer.xr.setReferenceSpaceType('local-floor');

  let sun = null;

  function applyQuality() {
    const p = qm.params;
    renderer.setPixelRatio(qm.effectivePixelRatio());
    if (p.colorGrade && typeof p.colorGrade.exposure === 'number') {
      renderer.toneMappingExposure = p.colorGrade.exposure;
    }
    // FOVEATION is the cheap, IMMEDIATE stereo perf lever (applies next frame).
    // We bias it up as the dynamic scale drops, so transient load is absorbed by
    // peripheral blur before we touch resolution/tier — the live "dynamic res".
    if (typeof renderer.xr.setFoveation === 'function') {
      const fov = Math.max(0, Math.min(1, p.foveation + (1 - qm.dynamicScale) * 0.5));
      renderer.xr.setFoveation(fov);
    }
    // FRAMEBUFFER SCALE folds in the dynamic scale. NOTE: WebXR mostly reads this
    // at session/layer (re)init, so it's most effective at sessionstart; mid-
    // session it biases the next layer. (See PLAN.md on WebXR dynamic-res limits.)
    if (typeof renderer.xr.setFramebufferScaleFactor === 'function') {
      renderer.xr.setFramebufferScaleFactor(qm.effectiveFramebufferScale());
    }
    // Shadows: the directional sun (if any) is the only caster.
    renderer.shadowMap.enabled = !!p.shadows.enabled;
    if (p.shadows.enabled) {
      renderer.shadowMap.type = p.shadows.type === 'pcfsoft'
        ? THREE.PCFSoftShadowMap
        : (p.shadows.type === 'basic' ? THREE.BasicShadowMap : THREE.PCFShadowMap);
    }
    if (sun) {
      sun.castShadow = !!p.shadows.enabled;
      if (p.shadows.enabled && sun.shadow) {
        if (sun.shadow.mapSize.x !== p.shadows.mapSize) {
          sun.shadow.mapSize.set(p.shadows.mapSize, p.shadows.mapSize);
          if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
        }
        const r = p.shadows.followRadius;
        const cam = sun.shadow.camera;
        cam.left = -r; cam.right = r; cam.top = r; cam.bottom = -r;
        cam.near = 1; cam.far = r * 4 + 40;
        cam.updateProjectionMatrix();
        sun.shadow.bias = -0.0004;
        sun.shadow.normalBias = 0.5;
      }
    }
    renderer.shadowMap.needsUpdate = true;
  }

  function setSun(light) {
    sun = light || null;
    applyQuality();
  }

  function setSize(w, h) {
    const W = Math.max(1, w | 0);
    const H = Math.max(1, h | 0);
    if (camera.isPerspectiveCamera) {
      camera.aspect = W / H;
      camera.updateProjectionMatrix();
    }
    renderer.setSize(W, H, false);
    renderer.setPixelRatio(qm.effectivePixelRatio());
  }

  // Keep foveation/framebuffer scale fresh when a session begins.
  renderer.xr.addEventListener('sessionstart', () => {
    applyQuality();
    // Defend the actual display refresh rate the runtime granted us.
    const session = renderer.xr.getSession();
    if (session && session.frameRate) qm.setDisplayRefreshRate(session.frameRate);
  });

  qm.onChange(() => applyQuality());
  applyQuality();

  return { renderer, setSun, setSize, applyQuality };
}

export default createVRRenderer;
