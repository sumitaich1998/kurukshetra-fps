/**
 * vrInput.js — Touch Plus controllers, locomotion, snap-turn, comfort vignette,
 * controller HAPTICS, and the controller-driven RELOAD (button + gesture).
 *
 * The "player rig" pattern: in WebXR the headset drives the camera pose, so to
 * move the player we translate/rotate a parent Group (the rig) that contains BOTH
 * the camera and the controllers. Head tracking moves the camera WITHIN the rig;
 * locomotion moves the rig.
 *
 * Reload interactions (toggle at runtime with the off-hand secondary button):
 *   - 'button'  : press the primary face button (A / X) on either controller.
 *   - 'gesture' : reach the OFF hand down to your hip and bring it back up
 *                 (reach-to-hip mag-grab). A scaffold for a fuller grab-mag +
 *                 slide-insert motion — see PLAN.md for the options/recommendation.
 */

import * as THREE from 'three';
import { XRControllerModelFactory } from 'three/addons/webxr/XRControllerModelFactory.js';

const UP = new THREE.Vector3(0, 1, 0);

// xr-standard gamepad button indices for Quest Touch controllers.
const BTN_PRIMARY = 4;   // A (right) / X (left)
const BTN_SECONDARY = 5; // B (right) / Y (left)
const BTN_THUMBSTICK = 3; // thumbstick press (menu/pause toggle)

function buildPointer(color) {
  const group = new THREE.Group();

  // Aim ray (built along -Z, scaled to length). A 3D line between real points —
  // not a billboard — so it has correct stereo depth.
  const geom = new THREE.BufferGeometry().setFromPoints([
    new THREE.Vector3(0, 0, 0),
    new THREE.Vector3(0, 0, -1),
  ]);
  const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.65 });
  const line = new THREE.Line(geom, mat);
  line.name = 'aim-ray';
  line.scale.z = 4.0;
  group.add(line);

  // Reticle dot at the ray tip (a real 3D sphere).
  const dot = new THREE.Mesh(
    new THREE.SphereGeometry(0.012, 12, 12),
    new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9 }),
  );
  dot.position.set(0, 0, -1.0);
  group.add(dot);

  return group;
}

function buildVignette() {
  // Inward-facing sphere centered on the head. The fragment alpha ramps from 0
  // (looking forward, -Z) to opaque toward the periphery, giving tunnel vision.
  const geom = new THREE.SphereGeometry(0.5, 24, 16);
  const mat = new THREE.ShaderMaterial({
    transparent: true,
    depthTest: false,
    depthWrite: false,
    side: THREE.BackSide,
    uniforms: {
      uStrength: { value: 0.0 },
      uInner: { value: 0.55 },
      uOuter: { value: 0.18 },
      uColor: { value: new THREE.Color(0x000000) },
    },
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      varying vec3 vDir;
      uniform float uStrength, uInner, uOuter;
      uniform vec3 uColor;
      void main() {
        float f = dot(normalize(vDir), vec3(0.0, 0.0, -1.0));
        float a = smoothstep(uInner, uOuter, f);
        gl_FragColor = vec4(uColor, a * uStrength);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 999;
  mesh.name = 'comfort-vignette';
  return mesh;
}

/**
 * @param {Object} o
 * @param {THREE.WebGLRenderer} o.renderer
 * @param {THREE.Group} o.player        the rig (must already contain the camera)
 * @param {THREE.Camera} o.camera
 * @param {Object} [o.options]          { moveSpeed, snapDegrees, gunHand, reloadMode }
 * @param {Function} [o.onConnect]      (hand, rec) => void
 * @param {Function} [o.onSelectStart]  (hand, controller) => void
 * @param {Function} [o.onSelectEnd]    (hand, controller) => void
 * @param {Function} [o.onReload]       (source: 'button'|'gesture') => void
 * @param {Function} [o.onReloadModeChange] (mode) => void
 */
export function createVRInput({ renderer, player, camera, options = {}, onConnect, onSelectStart, onSelectEnd, onReload, onReloadModeChange, onWeaponCycle, onAbilityCycle, onMenu }) {
  const moveSpeed = options.moveSpeed ?? 3.2;
  const snapAngle = (options.snapDegrees ?? 30) * Math.PI / 180;
  const deadzone = options.deadzone ?? 0.18;
  const turnDeadzone = options.turnDeadzone ?? 0.7;
  const gunHand = options.gunHand ?? 'right';
  const offHandName = gunHand === 'right' ? 'left' : 'right';
  let reloadMode = options.reloadMode ?? 'button';

  // World grounding (set by main once the world exists).
  let terrainSampler = typeof options.terrainSampler === 'function' ? options.terrainSampler : null;
  let obstacleSampler = typeof options.obstacleSampler === 'function' ? options.obstacleSampler : null;
  let worldHalfSize = options.worldHalfSize ?? 470;
  let _lastX = null;
  let _lastZ = null;

  const modelFactory = new XRControllerModelFactory();

  const controllers = [];
  for (let i = 0; i < 2; i++) {
    const controller = renderer.xr.getController(i);
    controller.add(buildPointer(0xffd76b));
    player.add(controller);

    const grip = renderer.xr.getControllerGrip(i);
    grip.add(modelFactory.createControllerModel(grip));
    player.add(grip);

    const rec = { controller, grip, hand: 'none', index: i, inputSource: null };
    controllers.push(rec);

    controller.addEventListener('connected', (e) => {
      rec.inputSource = e.data;
      rec.hand = e.data && e.data.handedness ? e.data.handedness : 'none';
      if (typeof onConnect === 'function') onConnect(rec.hand, rec);
    });
    controller.addEventListener('disconnected', () => { rec.inputSource = null; rec.hand = 'none'; });
    controller.addEventListener('selectstart', () => { if (onSelectStart) onSelectStart(rec.hand, controller); });
    controller.addEventListener('selectend', () => { if (onSelectEnd) onSelectEnd(rec.hand, controller); });
  }

  const vignette = buildVignette();
  camera.add(vignette);
  let vignetteAmt = 0;

  // Scratch.
  const _fwd = new THREE.Vector3();
  const _right = new THREE.Vector3();
  const _move = new THREE.Vector3();
  const _head = new THREE.Vector3();
  const _offset = new THREE.Vector3();
  const _offHandW = new THREE.Vector3();
  let _snapLatched = false;
  let _reloadLatch = false;
  let _weaponLatch = false;
  let _abilityLatch = false;
  let _modeLatch = false;
  let _menuLatch = false;
  let _active = true; // when false (a menu is open) locomotion/combat input is frozen
  // Virtual locomotion master switch. VR: true. MIXED REALITY: false — the player
  // moves by physically walking the real room (roomscale), so stick-move, snap-turn
  // and terrain ground-follow are all disabled (combat input still runs).
  let _locomotion = options.locomotion !== false;
  let _gesturePhase = 0; // 0 idle, 1 reached hip

  function getByHand(hand) { return controllers.find((c) => c.hand === hand) || null; }

  function gamepadOf(rec) {
    return rec && rec.inputSource && rec.inputSource.gamepad ? rec.inputSource.gamepad : null;
  }

  function readAxes(rec) {
    const gp = gamepadOf(rec);
    if (!gp || !gp.axes) return null;
    const a = gp.axes;
    let x, y;
    if (a.length >= 4) { x = a[2]; y = a[3]; } else { x = a[0] || 0; y = a[1] || 0; }
    return [x || 0, y || 0];
  }

  function buttonPressed(rec, idx) {
    const gp = gamepadOf(rec);
    return !!(gp && gp.buttons && gp.buttons[idx] && gp.buttons[idx].pressed);
  }

  /** Fire a haptic pulse on the given hand. Tolerates both haptics APIs. */
  function pulse(hand, intensity = 0.5, durationMs = 40) {
    const gp = gamepadOf(getByHand(hand));
    if (!gp) return;
    const v = Math.max(0, Math.min(1, intensity));
    try {
      if (gp.hapticActuators && gp.hapticActuators[0] && gp.hapticActuators[0].pulse) {
        gp.hapticActuators[0].pulse(v, durationMs);
      } else if (gp.vibrationActuator && gp.vibrationActuator.playEffect) {
        gp.vibrationActuator.playEffect('dual-rumble', { duration: durationMs, strongMagnitude: v, weakMagnitude: v });
      }
    } catch (e) { /* haptics are best-effort */ }
  }

  function setReloadMode(mode) {
    if (mode !== 'button' && mode !== 'gesture') return;
    reloadMode = mode;
    if (onReloadModeChange) onReloadModeChange(reloadMode);
  }
  function getReloadMode() { return reloadMode; }

  function snapTurn(angle) {
    camera.getWorldPosition(_head);
    _offset.subVectors(player.position, _head);
    _offset.applyAxisAngle(UP, angle);
    player.position.copy(_head).add(_offset);
    player.rotateOnWorldAxis(UP, angle);
  }

  function update(dt) {
    let moving = false;

    if (renderer.xr.isPresenting) {
      const left = getByHand('left');
      const right = getByHand('right');

      // --- Menu toggle (thumbstick press, either hand) — works even while paused
      //     (the rest of input is gated by _active so menus can freeze the sim). ---
      const menuNow = buttonPressed(left, BTN_THUMBSTICK) || buttonPressed(right, BTN_THUMBSTICK);
      if (menuNow && !_menuLatch) { _menuLatch = true; if (onMenu) onMenu(); } else if (!menuNow) _menuLatch = false;

      if (_active) {
      // Virtual locomotion (smooth move + snap-turn + terrain ground-follow) is
      // gated by _locomotion so MIXED REALITY can switch it off (roomscale only).
      if (_locomotion) {
      // --- Smooth locomotion (left stick), relative to head yaw ---
      const la = left ? readAxes(left) : null;
      if (la && (Math.abs(la[0]) > deadzone || Math.abs(la[1]) > deadzone)) {
        camera.getWorldDirection(_fwd);
        _fwd.y = 0;
        if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, -1);
        _fwd.normalize();
        _right.crossVectors(_fwd, UP).normalize(); // +X when facing -Z = player's right
        _move.set(0, 0, 0);
        _move.addScaledVector(_right, la[0]);
        _move.addScaledVector(_fwd, -la[1]);
        if (_move.lengthSq() > 1e-6) {
          _move.normalize().multiplyScalar(moveSpeed * dt);
          player.position.add(_move);
          moving = true;
        }
      }

      // --- Snap turn (right stick X), latched so one flick = one snap ---
      const ra = right ? readAxes(right) : null;
      if (ra) {
        if (!_snapLatched && Math.abs(ra[0]) > turnDeadzone) {
          snapTurn(ra[0] > 0 ? -snapAngle : snapAngle);
          _snapLatched = true;
          pulse(gunHand, 0.25, 25);
        } else if (Math.abs(ra[0]) < turnDeadzone * 0.6) {
          _snapLatched = false;
        }
      }

      // --- Ground-follow + obstacle block + world bounds (keeps feet on the
      //     real terrain and out of solid structures; VR only) ---
      if (terrainSampler) {
        let px = player.position.x;
        let pz = player.position.z;
        const half = worldHalfSize;
        if (px < -half) px = -half; else if (px > half) px = half;
        if (pz < -half) pz = -half; else if (pz > half) pz = half;
        if (_lastX === null) { _lastX = px; _lastZ = pz; }
        if (obstacleSampler && obstacleSampler(px, pz) !== null) { px = _lastX; pz = _lastZ; }
        player.position.x = px;
        player.position.z = pz;
        player.position.y = terrainSampler(px, pz);
        _lastX = px; _lastZ = pz;
      }
      } // end if (_locomotion)

      // --- Face buttons (latched: one press = one action) ---
      // Gun hand A: reload   |  Gun hand B: cycle weapon
      const gun = getByHand(gunHand);
      const off = getByHand(offHandName);
      const aReload = buttonPressed(gun, BTN_PRIMARY);
      if (aReload && !_reloadLatch) { _reloadLatch = true; if (onReload) onReload('button'); } else if (!aReload) _reloadLatch = false;
      const bWeap = buttonPressed(gun, BTN_SECONDARY);
      if (bWeap && !_weaponLatch) { _weaponLatch = true; if (onWeaponCycle) onWeaponCycle(); pulse(gunHand, 0.4, 30); } else if (!bWeap) _weaponLatch = false;
      // Off hand X: cycle ability  |  Off hand Y: toggle reload mode
      const xAbil = buttonPressed(off, BTN_PRIMARY);
      if (xAbil && !_abilityLatch) { _abilityLatch = true; if (onAbilityCycle) onAbilityCycle(); pulse(offHandName, 0.4, 30); } else if (!xAbil) _abilityLatch = false;
      const yMode = buttonPressed(off, BTN_SECONDARY);
      if (yMode && !_modeLatch) { _modeLatch = true; setReloadMode(reloadMode === 'button' ? 'gesture' : 'button'); pulse(offHandName, 0.5, 40); } else if (!yMode) _modeLatch = false;

      // Gesture reload (off-hand reach-to-hip), active in gesture mode.
      if (reloadMode === 'gesture' && off) {
        off.grip.getWorldPosition(_offHandW);
        camera.getWorldPosition(_head);
        const drop = _head.y - _offHandW.y;
        if (_gesturePhase === 0 && drop > 0.45) { _gesturePhase = 1; pulse(offHandName, 0.35, 30); }
        else if (_gesturePhase === 1 && drop < 0.2) { _gesturePhase = 0; if (onReload) onReload('gesture'); }
      }
      } // end if (_active)
    }

    // Comfort vignette eases in while moving.
    const target = moving ? 0.7 : 0.0;
    vignetteAmt += (target - vignetteAmt) * Math.min(1, dt * 8);
    vignette.material.uniforms.uStrength.value = vignetteAmt;
  }

  function resetGrounding() { _lastX = null; _lastZ = null; }
  function setActive(v) { _active = !!v; }
  /** Toggle virtual locomotion. MIXED REALITY calls setLocomotion(false). */
  function setLocomotion(v) { _locomotion = !!v; }
  /** Re-point the locomotion samplers + clamp when the world is swapped live. */
  function setWorld(w = {}) {
    if (typeof w.terrainSampler === 'function') terrainSampler = w.terrainSampler;
    if (typeof w.obstacleSampler === 'function') obstacleSampler = w.obstacleSampler;
    if (typeof w.worldHalfSize === 'number') worldHalfSize = w.worldHalfSize;
    _lastX = null; _lastZ = null;
  }

  return { update, controllers, getByHand, pulse, setReloadMode, getReloadMode, resetGrounding, setActive, setLocomotion, setWorld };
}

export default createVRInput;
