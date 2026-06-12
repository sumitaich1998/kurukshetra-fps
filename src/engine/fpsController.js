import * as THREE from 'three';

// Clamp pitch slightly inside ±90° to avoid gimbal singularities in YXZ Euler.
const MAX_PITCH = Math.PI * 0.494;

/**
 * First-person camera + input controller.
 *
 * Combines keyboard (WASD / Shift / Space / R / mouse) with touch inputs
 * (analog stick + look-drag + buttons). The keyboard and touch move vectors are
 * summed together each frame so a player can mix sources without one clobbering
 * the other. Physics is simple kinematic integration against a terrain sampler
 * with an optional obstacle sampler for solid block collisions.
 */
export class FPSController {
  constructor(camera, domElement, opts = {}) {
    if (!camera) throw new Error('FPSController: camera is required');
    if (!domElement) throw new Error('FPSController: domElement is required');
    if (typeof opts.terrainSampler !== 'function') {
      throw new Error('FPSController: opts.terrainSampler(x,z) is required');
    }

    this.camera = camera;
    this.domElement = domElement;

    this.terrainSampler = opts.terrainSampler;
    this.obstacleSampler = typeof opts.obstacleSampler === 'function'
      ? opts.obstacleSampler
      : () => null;

    this.eyeHeight = opts.eyeHeight ?? 1.7;
    this.walkSpeed = opts.walkSpeed ?? 7.0;
    this.sprintSpeed = opts.sprintSpeed ?? 12.0;
    this.jumpSpeed = opts.jumpSpeed ?? 7.5;
    this.gravity = opts.gravity ?? 22.0;
    this.mouseSensitivity = opts.mouseSensitivity ?? 0.0022;
    this.worldHalfSize = opts.worldHalfSize ?? 480;

    this.enabled = false;
    this.pointerLocked = false;

    this.velocity = new THREE.Vector3();
    this.onGround = false;
    this.jumpRequested = false;

    // Keyboard state. `sprint` is also publicly mutable so a touch sprint
    // button can poke it directly without needing a dedicated setter.
    this.keys = {
      forward: false, back: false, left: false, right: false, sprint: false,
    };

    // Touch joystick state.  x: -1 left .. +1 right.  y: -1 back .. +1 forward.
    this.touchMove = { x: 0, y: 0 };
    // Accumulated touch look delta in raw pixels (consumed each update()).
    this.touchLook = { x: 0, y: 0 };

    this._euler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._tmpForward = new THREE.Vector3();

    const groundY = this.terrainSampler(0, 0);
    this.camera.position.set(0, groundY + this.eyeHeight, 0);
    this.camera.quaternion.identity();

    this._onKeyDown = this._onKeyDown.bind(this);
    this._onKeyUp = this._onKeyUp.bind(this);
    this._onMouseMove = this._onMouseMove.bind(this);
    this._onMouseDown = this._onMouseDown.bind(this);
    this._onPointerLockChange = this._onPointerLockChange.bind(this);

    window.addEventListener('keydown', this._onKeyDown);
    window.addEventListener('keyup', this._onKeyUp);
    document.addEventListener('mousemove', this._onMouseMove);
    document.addEventListener('mousedown', this._onMouseDown);
    document.addEventListener('pointerlockchange', this._onPointerLockChange);

    console.log('[FPSController] initialized');
  }

  setEnabled(enabled) {
    this.enabled = !!enabled;
    if (!this.enabled) {
      this.keys.forward = this.keys.back = false;
      this.keys.left = this.keys.right = false;
      this.keys.sprint = false;
      this.touchMove.x = this.touchMove.y = 0;
      this.touchLook.x = this.touchLook.y = 0;
      this.velocity.set(0, 0, 0);
      this.jumpRequested = false;
    }
  }

  requestPointerLock() {
    if (!this.enabled) return;
    const el = this.domElement;
    if (el && typeof el.requestPointerLock === 'function') {
      try { el.requestPointerLock(); } catch (e) { /* ignore on platforms w/o pointer lock */ }
    }
  }

  setMoveInput(x, y) {
    this.touchMove.x = Math.max(-1, Math.min(1, +x || 0));
    this.touchMove.y = Math.max(-1, Math.min(1, +y || 0));
  }

  setLookInput(deltaX, deltaY) {
    this.touchLook.x += +deltaX || 0;
    this.touchLook.y += +deltaY || 0;
  }

  triggerJump() {
    this.jumpRequested = true;
  }

  fireOnce() {
    document.dispatchEvent(new CustomEvent('player:fire'));
  }

  reloadOnce() {
    document.dispatchEvent(new CustomEvent('player:reload'));
  }

  get position() {
    return this.camera.position;
  }

  get forward() {
    return new THREE.Vector3(0, 0, -1)
      .applyQuaternion(this.camera.quaternion)
      .normalize();
  }

  get horizontalForward() {
    const v = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    v.y = 0;
    if (v.lengthSq() < 1e-8) v.set(0, 0, -1);
    return v.normalize();
  }

  _onKeyDown(e) {
    if (!this.enabled) return;
    switch (e.code) {
      case 'KeyW': case 'ArrowUp':    this.keys.forward = true; break;
      case 'KeyS': case 'ArrowDown':  this.keys.back = true; break;
      case 'KeyA': case 'ArrowLeft':  this.keys.left = true; break;
      case 'KeyD': case 'ArrowRight': this.keys.right = true; break;
      case 'ShiftLeft': case 'ShiftRight': this.keys.sprint = true; break;
      case 'Space':
        this.jumpRequested = true;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        break;
      case 'KeyR':
        this.reloadOnce();
        break;
      default: break;
    }
  }

  _onKeyUp(e) {
    switch (e.code) {
      case 'KeyW': case 'ArrowUp':    this.keys.forward = false; break;
      case 'KeyS': case 'ArrowDown':  this.keys.back = false; break;
      case 'KeyA': case 'ArrowLeft':  this.keys.left = false; break;
      case 'KeyD': case 'ArrowRight': this.keys.right = false; break;
      case 'ShiftLeft': case 'ShiftRight': this.keys.sprint = false; break;
      default: break;
    }
  }

  _onMouseMove(e) {
    if (!this.enabled || !this.pointerLocked) return;
    this._applyLook(e.movementX || 0, e.movementY || 0);
  }

  _onMouseDown(e) {
    if (!this.enabled || !this.pointerLocked) return;
    if (e.button === 0) this.fireOnce();
  }

  _onPointerLockChange() {
    this.pointerLocked = document.pointerLockElement === this.domElement;
  }

  _applyLook(dx, dy) {
    this._euler.setFromQuaternion(this.camera.quaternion);
    this._euler.y -= dx * this.mouseSensitivity;
    this._euler.x -= dy * this.mouseSensitivity;
    if (this._euler.x >  MAX_PITCH) this._euler.x =  MAX_PITCH;
    if (this._euler.x < -MAX_PITCH) this._euler.x = -MAX_PITCH;
    this._euler.z = 0;
    this.camera.quaternion.setFromEuler(this._euler);
  }

  update(dt) {
    if (!this.enabled) return;
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;

    if (this.touchLook.x !== 0 || this.touchLook.y !== 0) {
      this._applyLook(this.touchLook.x, this.touchLook.y);
      this.touchLook.x = 0;
      this.touchLook.y = 0;
    }

    // Combine keyboard + touch into one move vector (x right, y forward).
    let mx = this.touchMove.x;
    let my = this.touchMove.y;
    if (this.keys.forward) my += 1;
    if (this.keys.back)    my -= 1;
    if (this.keys.left)    mx -= 1;
    if (this.keys.right)   mx += 1;

    const mLen = Math.hypot(mx, my);
    if (mLen > 1) { mx /= mLen; my /= mLen; }

    // Yaw-only horizontal basis so up/down look does not affect ground speed.
    this._euler.setFromQuaternion(this.camera.quaternion);
    const yaw = this._euler.y;
    const sinY = Math.sin(yaw);
    const cosY = Math.cos(yaw);
    const fwdX   = -sinY;
    const fwdZ   = -cosY;
    const rightX =  cosY;
    const rightZ = -sinY;

    const speed = this.keys.sprint ? this.sprintSpeed : this.walkSpeed;
    this.velocity.x = (fwdX * my + rightX * mx) * speed;
    this.velocity.z = (fwdZ * my + rightZ * mx) * speed;

    if (this.jumpRequested && this.onGround) {
      this.velocity.y = this.jumpSpeed;
      this.onGround = false;
    }
    this.jumpRequested = false;

    this.velocity.y -= this.gravity * dt;

    const pos = this.camera.position;
    pos.x += this.velocity.x * dt;
    pos.y += this.velocity.y * dt;
    pos.z += this.velocity.z * dt;

    const hb = this.worldHalfSize;
    if (pos.x < -hb) { pos.x = -hb; this.velocity.x = 0; }
    else if (pos.x >  hb) { pos.x =  hb; this.velocity.x = 0; }
    if (pos.z < -hb) { pos.z = -hb; this.velocity.z = 0; }
    else if (pos.z >  hb) { pos.z =  hb; this.velocity.z = 0; }

    const wasOnGround = this.onGround;
    const terrainY = this.terrainSampler(pos.x, pos.z);
    const obstY = this.obstacleSampler(pos.x, pos.z);
    const groundY = (obstY != null && obstY > terrainY) ? obstY : terrainY;
    const minCamY = groundY + this.eyeHeight;

    if (pos.y <= minCamY + 0.01) {
      pos.y = minCamY;
      if (this.velocity.y < 0) this.velocity.y = 0;
      this.onGround = true;
    } else if (wasOnGround && this.velocity.y <= 0.5 && (pos.y - minCamY) < 0.6) {
      // Smooth step-down so walking off small drops doesn't make the player float.
      pos.y = minCamY;
      this.velocity.y = 0;
      this.onGround = true;
    } else {
      this.onGround = false;
    }
  }

  dispose() {
    window.removeEventListener('keydown', this._onKeyDown);
    window.removeEventListener('keyup', this._onKeyUp);
    document.removeEventListener('mousemove', this._onMouseMove);
    document.removeEventListener('mousedown', this._onMouseDown);
    document.removeEventListener('pointerlockchange', this._onPointerLockChange);
  }
}

export default FPSController;
