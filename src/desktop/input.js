/**
 * desktop/input.js — desktop keyboard + mouse + gamepad input (KBM/pad).
 *
 * Owned by the INPUT lane (stream "a", branch pc/input) together with
 * desktop/inputConfig.js. Everything here is driven by the shared `inputConfig`
 * store (data-driven, rebindable). This module wires the live input the lane
 * owns; the UI + persistence lanes drive `inputConfig` to change settings.
 *
 * WHAT THIS MODULE DOES (live):
 *   - Weapon select 1..6, cycle next/prev (key + mouse wheel), fire-mode toggle
 *     — all REBINDABLE through inputConfig.
 *   - Aim (right mouse by default) reconciled per-weapon as ADS *or* the existing
 *     charged "Brahmastra": precise/ranged astras aim-down-sights (FOV zoom +
 *     reduced sensitivity); short-range AoE astras keep the held charge. The
 *     policy is data-driven (inputConfig.adsMode + rightClickBehavior table).
 *   - Mouse-look polish: sensitivity (via the engine sensitivity field), invert-Y
 *     and optional look-smoothing — applied by wrapping the controller's look
 *     transform (the one private seam; see LOOK PIPELINE below).
 *   - Optional gamepad support (standard mapping) for move/look/fire/aim/jump/
 *     reload/weapon-cycle, gated on inputConfig.gamepad.enabled.
 *   - Additive jump/reload proxies so those actions are rebindable today even
 *     though the engine controller also owns their defaults (Space / R).
 *
 * WHAT IT DOES NOT TOUCH (owned by other lanes — see INTEGRATION):
 *   - Movement/look/fire/jump/sprint/reload primitives live in the engine
 *     controller (engine/fpsController.js). We drive its PUBLIC API only
 *     (setMoveInput/setLookInput/triggerJump/reloadOnce/fireOnce + the public
 *     mouseSensitivity field) and wrap ONE private method for look polish.
 *   - The six abilities own F/G/C/E/H/X (game/abilities.js). We declare them in
 *     inputConfig so the UI can rebind them; main wires them via opts.keys.
 *   - Menus / settings / remap UI (src/desktop/ui/*) and persistence are other
 *     lanes; they import the `inputConfig` singleton.
 *
 * ===========================================================================
 * INTEGRATION (no edits to this file needed by other lanes):
 *
 *  main.js — already calls setupDesktopInput({ weapon, controller, ... }); the
 *  same call now also enables sensitivity/invert/smoothing/ADS/gamepad. The
 *  returned handle additionally exposes { config, isAdsActive, onAdsChange }.
 *  Nothing else in main.js needs to change. OPTIONAL niceties (other lanes):
 *
 *  1) Persistence lane: load the saved config BEFORE the game wires input so the
 *     player's bindings/sensitivity take effect on first frame:
 *         import { inputConfig } from './desktop/inputConfig.js';
 *         inputConfig.loadFromStorage();                 // or your own store
 *         inputConfig.subscribe(() => inputConfig.saveToStorage());
 *
 *  2) UI settings/remap lane: import `inputConfig` and call its get/set API
 *     (sensitivity, invertY, smoothing, adsMode, getActions/getBinding/setBinding,
 *     findConflicts, describeKey). Changes apply live (this module subscribes).
 *     The legacy in-game Settings sensitivity slider (GameDirector.setSensitivity
 *     in game/gameplay.js) writes the SAME engine field as our sensitivity — make
 *     inputConfig the single source of truth by routing that slider through
 *     inputConfig.setSensitivity() (or removing it from the desktop settings).
 *
 *  3) Abilities rebinding: pass the configured ability keys into AbilitySystem
 *     (constructed in main.js) so remaps drive them:
 *         new AbilitySystem({ ..., keys: inputConfig.getAbilityKeys() });
 *     To make WASD/sprint/fire fully rebindable too, engine/fpsController.js would
 *     need to read inputConfig (its key handling is currently hardcoded); until
 *     then those are shown in the remap UI as engine defaults.
 *
 *  4) Crosshair lane (src/desktop/ui/crosshair.js): ADS state is broadcast as a
 *     DOM event `kbm:ads` (detail { active, weaponId, behavior }) and via
 *     handle.onAdsChange(fn) — react to tighten/hide the reticle while aiming.
 *
 * ---------------------------------------------------------------------------
 * LOOK PIPELINE (the one private seam): the engine controller applies mouse +
 * touch look through controller._applyLook(dx, dy). To add invert-Y and
 * smoothing without editing the engine, we wrap that method:
 *   - invert-Y: flip dy at the single apply point (covers mouse AND gamepad).
 *   - smoothing: when enabled, buffer raw deltas and drain a frame-rate-indep.
 *     fraction each frame (our own rAF), so motion is eased over a few frames.
 *   - sensitivity: unchanged mechanism — controller.mouseSensitivity (set from
 *     inputConfig.sensitivity, with an extra ADS multiplier while aiming).
 * The wrap is fully restored on dispose(). If the method is ever missing we
 * degrade gracefully (sensitivity + gamepad still work; invert/smoothing no-op
 * for the mouse, and gamepad self-inverts).
 *
 * @param {Object} opts
 * @param {Object}   opts.weapon            the Weapon instance (engine/weapon.js)
 * @param {Object}  [opts.controller]       FPSController (sensitivity + look + pad)
 * @param {Function} opts.isInteractive     () => bool: live play (not dead/paused/menu)
 * @param {Function} opts.canRelease        () => bool: charge may release (started && !dead)
 * @param {Function} opts.getTargets        () => target[]: current hit candidates
 * @param {Function} opts.onWeaponChanged   () => void: after a weapon switch
 * @param {Function} opts.onFireModeChanged () => void: after a fire-mode toggle
 * @param {Object}  [opts.config]           inputConfig instance (defaults to the singleton)
 * @returns handle: { setSensitivityScale, getBaseSensitivity, config, isAdsActive,
 *                    getAimBehavior, onAdsChange, dispose }
 */
import { inputConfig as defaultInputConfig } from './inputConfig.js';

// Heaviest look-smoothing time-constant (seconds) at smoothing = 1. Higher =
// smoother but laggier. smoothing scales this linearly; 0 disables smoothing.
const MAX_SMOOTH_TAU = 0.14;
// Converts a gamepad stick deflection (0..1) * lookSpeed into pixel-equivalent
// look delta per second (then * engine sensitivity). Tuned for ~190°/s at the
// default lookSpeed (2.4) and default sensitivity; the user can tune lookSpeed.
const GAMEPAD_LOOK_GAIN = 650;

const PRESS_ACTIONS = [
  'weapon1', 'weapon2', 'weapon3', 'weapon4', 'weapon5', 'weapon6',
  'weaponNext', 'weaponPrev', 'fireMode', 'jump', 'reload',
];

export function setupDesktopInput(opts = {}) {
  const weapon = opts.weapon;
  const controller = opts.controller || null;
  const config = opts.config || defaultInputConfig;

  // ---- guarded hooks from main.js (decoupled from game state) ----
  const interactive = () => { try { return !!(opts.isInteractive && opts.isInteractive()); } catch (e) { return false; } };
  const canRelease = () => { try { return !!(opts.canRelease && opts.canRelease()); } catch (e) { return false; } };
  const targets = () => { try { return (opts.getTargets && opts.getTargets()) || []; } catch (e) { return []; } };
  const fireModeChanged = () => { try { opts.onFireModeChanged && opts.onFireModeChanged(); } catch (e) { /* noop */ } };
  const rawWeaponChanged = () => { try { opts.onWeaponChanged && opts.onWeaponChanged(); } catch (e) { /* noop */ } };

  // PerspectiveCamera used for the ADS zoom (optional; guarded).
  const camera = (controller && controller.camera && typeof controller.camera.updateProjectionMatrix === 'function'
    && typeof controller.camera.fov === 'number') ? controller.camera : null;

  // ===================================================================== look
  // Engine base sensitivity captured at wire-up (matches the prior behaviour:
  // inputConfig.sensitivity multiplies THIS base). At the default sensitivity 1
  // and no ADS, this is a no-op so we never fight the engine until the player
  // actually changes a setting.
  const baseSensitivity = controller ? controller.mouseSensitivity : 0.0022;

  // Hot-path locals mirrored from config (kept in sync via subscribe()).
  let invertY = config.getInvertY();
  let smoothing = config.getSmoothing();

  // Smoothing accumulator (raw, pre-sensitivity pixel deltas).
  let bufX = 0;
  let bufY = 0;

  // Wrap controller._applyLook for invert-Y + smoothing (see LOOK PIPELINE).
  let originalApplyLook = null;
  let lookWrapInstalled = false;
  if (controller && typeof controller._applyLook === 'function') {
    originalApplyLook = controller._applyLook.bind(controller);
    controller._applyLook = function wrappedApplyLook(dx, dy) {
      const idy = invertY ? -dy : dy;
      if (smoothing > 0) { bufX += dx; bufY += idy; }
      else originalApplyLook(dx, idy);
    };
    lookWrapInstalled = true;
  }

  // ===================================================================== ADS
  let adsActive = false;
  const baseFov = camera ? camera.fov : null;
  let targetFov = baseFov;
  const adsListeners = new Set();

  function applySensitivity() {
    if (!controller) return;
    const scale = config.getSensitivity() * (adsActive ? config.getAdsSensitivity() : 1);
    controller.mouseSensitivity = baseSensitivity * (scale > 0 ? scale : 1);
  }

  function emitAds(active) {
    const w = (weapon && weapon.weapon) ? weapon.weapon : null;
    const detail = { active, weaponId: w ? w.id : null, behavior: w ? w.behavior : null };
    try { document.dispatchEvent(new CustomEvent('kbm:ads', { detail })); } catch (e) { /* noop */ }
    for (const fn of adsListeners) { try { fn(detail); } catch (e) { /* noop */ } }
  }

  function enterAds() {
    if (adsActive || !interactive()) return;
    adsActive = true;
    applySensitivity();
    if (baseFov != null) targetFov = baseFov * config.getAdsFovScale();
    emitAds(true);
  }
  function exitAds() {
    if (!adsActive) return;
    adsActive = false;
    applySensitivity();
    if (baseFov != null) targetFov = baseFov;
    emitAds(false);
  }

  // Decide what the aim button does for the equipped weapon.
  function resolveAimBehavior() {
    const mode = config.getAdsMode();
    if (mode === 'ads') return 'ads';
    if (mode === 'charge') return 'charge';
    const w = (weapon && weapon.weapon) ? weapon.weapon : null;
    const beh = w ? w.behavior : 'hitscan';
    return config.getRightClickBehavior(beh);
  }

  // ---- aim button (mouse / key / gamepad all funnel here) ----
  let aimHeld = false;
  let aimMode = null;   // 'ads' | 'charge' currently engaged
  function aimDown() {
    if (!weapon || aimHeld) return;
    aimHeld = true;
    aimMode = resolveAimBehavior();
    if (aimMode === 'charge') {
      if (interactive() && typeof weapon.startCharge === 'function') weapon.startCharge();
    } else {
      enterAds();
    }
  }
  function aimUp() {
    if (!aimHeld) return;
    aimHeld = false;
    const mode = aimMode; aimMode = null;
    if (mode === 'charge') {
      if (canRelease() && typeof weapon.releaseCharge === 'function') weapon.releaseCharge(targets());
    } else {
      exitAds();
    }
  }

  // ================================================================= weapons
  function selectPrevWeapon() {
    if (!weapon || typeof weapon.setWeapon !== 'function') return;
    const arsenal = (typeof weapon.arsenal !== 'undefined') ? weapon.arsenal : [];
    const len = (arsenal && arsenal.length) ? arsenal.length : 1;
    const idx = (typeof weapon.weaponIndex === 'number') ? weapon.weaponIndex : 0;
    weapon.setWeapon((idx - 1 + len) % len);
    onWeaponChanged();
  }

  // A weapon switch can change the aim behaviour (e.g. ADS weapon -> charge
  // weapon): drop a live ADS so we don't leave the view zoomed, then notify main.
  function onWeaponChanged() {
    if (adsActive && resolveAimBehavior() === 'charge') { aimHeld = false; aimMode = null; exitAds(); }
    rawWeaponChanged();
  }

  // ================================================================= keyboard
  function prevent(e) { if (e && typeof e.preventDefault === 'function') e.preventDefault(); }

  function handlePressAction(action, e) {
    if (action === 'fireMode') {
      if (interactive() && typeof weapon.cycleFireMode === 'function') { weapon.cycleFireMode(); fireModeChanged(); }
      return;
    }
    if (action === 'weaponNext') {
      if (interactive() && typeof weapon.cycleWeapon === 'function') { weapon.cycleWeapon(); onWeaponChanged(); }
      return;
    }
    if (action === 'weaponPrev') {
      if (interactive()) selectPrevWeapon();
      return;
    }
    if (action === 'jump') {
      if (interactive() && controller && typeof controller.triggerJump === 'function') { controller.triggerJump(); prevent(e); }
      return;
    }
    if (action === 'reload') {
      if (interactive() && controller && typeof controller.reloadOnce === 'function') controller.reloadOnce();
      return;
    }
    // weapon1..weapon6
    if (action.indexOf('weapon') === 0) {
      const idx = parseInt(action.slice(6), 10) - 1;
      if (interactive() && idx >= 0 && idx <= 5 && typeof weapon.setWeapon === 'function') {
        weapon.setWeapon(idx); onWeaponChanged(); prevent(e);
      }
    }
  }

  function onKeyDown(e) {
    if (!weapon || !e || e.repeat) return;
    const tgt = e.target;
    if (tgt && tgt.tagName && /INPUT|TEXTAREA|SELECT/.test(tgt.tagName)) return;
    const code = e.code;
    if (!code) return;

    // Aim (hold) bound to a keyboard key.
    if (config.getBinding('aim').indexOf(code) !== -1) { aimDown(); prevent(e); return; }

    for (let i = 0; i < PRESS_ACTIONS.length; i++) {
      const action = PRESS_ACTIONS[i];
      if (config.getBinding(action).indexOf(code) !== -1) { handlePressAction(action, e); return; }
    }
  }

  function onKeyUp(e) {
    if (!e || !e.code) return;
    if (config.getBinding('aim').indexOf(e.code) !== -1) aimUp();
  }

  // ================================================================= mouse
  function onMouseDown(e) {
    if (!weapon || !e) return;
    const code = 'Mouse' + e.button;
    if (config.getBinding('aim').indexOf(code) !== -1) aimDown();
  }
  function onMouseUp(e) {
    if (!e) return;
    const code = 'Mouse' + e.button;
    if (config.getBinding('aim').indexOf(code) !== -1) aimUp();
  }
  function onContextMenu(e) { prevent(e); }

  function onWheel(e) {
    if (!weapon || !interactive() || !config.getWheelCyclesWeapon()) return;
    if (!e || Math.abs(e.deltaY) < 1) return;
    let down = e.deltaY > 0;
    if (config.getInvertWheel()) down = !down;
    if (down) { if (typeof weapon.cycleWeapon === 'function') { weapon.cycleWeapon(); onWeaponChanged(); } }
    else selectPrevWeapon();
  }

  // ================================================================= gamepad
  let gpPrev = [];           // previous pressed-state per button (edge detection)
  let gpAimPrev = false;     // previous gamepad aim-held state
  let gpMoveActive = false;  // whether we last fed a move vector (to zero it once)

  function deadzone(v, dz) {
    const a = Math.abs(v);
    if (a < dz) return 0;
    const s = (a - dz) / (1 - dz);
    return (v < 0 ? -s : s);
  }

  function pollGamepad(dt, live) {
    if (!controller) return;
    const g = config.getGamepad();
    const pads = (typeof navigator !== 'undefined' && navigator.getGamepads) ? navigator.getGamepads() : null;
    let pad = null;
    if (g.enabled && pads) {
      for (let i = 0; i < pads.length; i++) {
        const p = pads[i];
        if (p && p.connected && p.axes && p.buttons) { pad = p; break; }
      }
    }
    if (!pad) {
      if (gpMoveActive && typeof controller.setMoveInput === 'function') { controller.setMoveInput(0, 0); gpMoveActive = false; }
      if (gpAimPrev) { aimUp(); gpAimPrev = false; }
      gpPrev = [];
      return;
    }

    const ax = g.axes, btn = g.buttons, dz = g.deadzone, thr = g.triggerThreshold;
    const isPressed = (idx) => {
      const b = pad.buttons[idx];
      if (b == null) return false;
      return (typeof b === 'object') ? (b.pressed || b.value > thr) : (b > thr);
    };

    // movement (left stick) — only while live; zero once when not.
    if (live && typeof controller.setMoveInput === 'function') {
      const lx = deadzone(pad.axes[ax.leftX] || 0, dz);
      const ly = deadzone(pad.axes[ax.leftY] || 0, dz);
      controller.setMoveInput(lx, -ly);     // stick up (-1) => forward (+1)
      gpMoveActive = true;
    } else if (gpMoveActive && typeof controller.setMoveInput === 'function') {
      controller.setMoveInput(0, 0); gpMoveActive = false;
    }

    // look (right stick) — only while live; routed through the look wrap.
    if (live && typeof controller.setLookInput === 'function') {
      const rx = deadzone(pad.axes[ax.rightX] || 0, dz);
      const ry = deadzone(pad.axes[ax.rightY] || 0, dz);
      if (rx || ry) {
        const gain = g.lookSpeed * GAMEPAD_LOOK_GAIN * dt;
        let dyv = ry * gain;
        if (!lookWrapInstalled && invertY) dyv = -dyv;   // wrap (if present) handles invert
        controller.setLookInput(rx * gain, dyv);
      }
    }

    // buttons
    const aimNow = isPressed(btn.aim);
    if (live) {
      if (isPressed(btn.fire) && typeof controller.fireOnce === 'function') controller.fireOnce();  // weapon cooldown gates rate
      if (aimNow && !gpAimPrev) aimDown();
      if (!aimNow && gpAimPrev) aimUp();
      if (isPressed(btn.jump) && !gpPrev[btn.jump] && typeof controller.triggerJump === 'function') controller.triggerJump();
      if (isPressed(btn.reload) && !gpPrev[btn.reload] && typeof controller.reloadOnce === 'function') controller.reloadOnce();
      if (isPressed(btn.weaponNext) && !gpPrev[btn.weaponNext] && typeof weapon.cycleWeapon === 'function') { weapon.cycleWeapon(); onWeaponChanged(); }
      if (isPressed(btn.weaponPrev) && !gpPrev[btn.weaponPrev]) selectPrevWeapon();
    } else if (gpAimPrev) {
      aimUp();
    }
    gpAimPrev = live ? aimNow : false;

    // store edge state for next poll
    const n = pad.buttons.length;
    const next = new Array(n);
    for (let i = 0; i < n; i++) next[i] = isPressed(i);
    gpPrev = next;
  }

  // ================================================================= rAF loop
  // Self-contained per-frame loop (independent of main.js's animate()) for the
  // ADS FOV lerp, the look-smoothing buffer drain, and gamepad polling.
  let raf = 0;
  let lastT = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();

  function frame(now) {
    const t = now || ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now());
    let dt = (t - lastT) / 1000;
    lastT = t;
    if (!(dt > 0) || dt > 0.1) dt = 0.016;

    const live = interactive();

    if (!live) {
      // Leaving live play: drop ADS, require a fresh aim press, clear stale look.
      if (adsActive) exitAds();
      aimHeld = false; aimMode = null;
      bufX = 0; bufY = 0;
    } else if (smoothing > 0 && lookWrapInstalled && originalApplyLook && (bufX || bufY)) {
      // Drain a frame-rate-independent fraction of the buffered look.
      const tau = Math.max(0.0001, smoothing * MAX_SMOOTH_TAU);
      let a = 1 - Math.exp(-dt / tau);
      if (a > 1) a = 1; else if (a < 0) a = 0;
      let ox = bufX * a, oy = bufY * a;
      bufX -= ox; bufY -= oy;
      if (Math.abs(bufX) < 1e-3 && Math.abs(bufY) < 1e-3) { ox += bufX; oy += bufY; bufX = 0; bufY = 0; }
      originalApplyLook(ox, oy);
    }

    pollGamepad(dt, live);

    // ADS FOV easing (runs always so a paused/just-exited ADS restores cleanly).
    if (camera && baseFov != null) {
      const diff = targetFov - camera.fov;
      if (Math.abs(diff) > 0.01) {
        let k = 1 - Math.exp(-dt * (config.getAdsZoomSpeed() || 14));
        if (k > 1) k = 1;
        camera.fov += diff * k;
        if (Math.abs(targetFov - camera.fov) < 0.02) camera.fov = targetFov;
        camera.updateProjectionMatrix();
      }
    }

    raf = requestAnimationFrame(frame);
  }

  // ================================================================= wiring
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('wheel', onWheel, { passive: true });
  document.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mouseup', onMouseUp);
  document.addEventListener('contextmenu', onContextMenu);

  // React to live config changes (UI settings / remap / persistence load).
  const unsubscribe = config.subscribe(() => {
    invertY = config.getInvertY();
    const next = config.getSmoothing();
    if (next === 0 && smoothing > 0 && lookWrapInstalled && originalApplyLook && (bufX || bufY)) {
      originalApplyLook(bufX, bufY);   // flush any buffered look when smoothing is turned off
      bufX = 0; bufY = 0;
    }
    smoothing = next;
    applySensitivity();
  });

  applySensitivity();                  // apply initial sensitivity (no-op at default)
  raf = requestAnimationFrame(frame);

  return {
    /** Back-compat: scale sensitivity relative to the engine default (routes to config). */
    setSensitivityScale(mul) { return config.setSensitivity(mul); },
    getBaseSensitivity() { return baseSensitivity; },

    /** The shared inputConfig store (UI + persistence lanes can use this too). */
    config,

    /** Runtime ADS state for the crosshair / HUD lanes. */
    isAdsActive() { return adsActive; },
    getAimBehavior() { return resolveAimBehavior(); },
    onAdsChange(fn) {
      if (typeof fn !== 'function') return () => {};
      adsListeners.add(fn);
      return () => adsListeners.delete(fn);
    },

    dispose() {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('wheel', onWheel);
      document.removeEventListener('mousedown', onMouseDown);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('contextmenu', onContextMenu);
      if (typeof unsubscribe === 'function') unsubscribe();
      adsListeners.clear();
      // Restore the engine look transform + camera + sensitivity to pristine state.
      if (lookWrapInstalled && originalApplyLook && controller) controller._applyLook = originalApplyLook;
      if (camera && baseFov != null) { camera.fov = baseFov; camera.updateProjectionMatrix(); }
      if (controller) controller.mouseSensitivity = baseSensitivity;
      if (controller && typeof controller.setMoveInput === 'function') controller.setMoveInput(0, 0);
    },
  };
}

export default setupDesktopInput;
