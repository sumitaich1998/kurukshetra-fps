/**
 * menuManager.js — mounts the world-space VR menus in front of the player, manages
 * which one is open, routes controller rays at them (via RaycastUI) and shows a
 * transient TRUE-3D banner for level-up / wave callouts.
 *
 * It owns a THREE.Group (this.group) that holds every registered panel mesh plus
 * the banner. Add the group to your scene once (pass `scene`, or call mount(scene)).
 * Only one modal panel is visible at a time; opening (re)places the group in front
 * of the camera (yaw-only, upright) at a comfortable distance, then it stays
 * world-fixed so the UI doesn't swim while you look around.
 *
 *   import { createMenuManager } from './ui/menuManager.js';
 *   const menus = createMenuManager({ scene, camera, onHaptic: (h,i,ms) => vrInput.pulse(h,i,ms) });
 *   menus.register('start', startMenu);
 *   menus.register('pause', pauseMenu);
 *   menus.register('shop',  shopMenu);
 *   menus.open('start');
 *
 *   // each frame:
 *   menus.update([
 *     { object: vrInput.getByHand('right')?.controller, hand: 'right' },
 *     { object: vrInput.getByHand('left')?.controller,  hand: 'left'  },
 *   ]);
 *   // on trigger while a menu is open:  menus.press(hand)
 *   // gate the sim:                     if (menus.isModalOpen()) { ...freeze the world... }
 *   // feedback:                         menus.banner('LEVEL 4'); menus.banner('WAVE 3', 'Foes converge');
 *
 * Returns a manager with { group, register, open, close, toggle, isModalOpen,
 * activeName, update, press, recenter, banner, dispose }.
 */

import * as THREE from 'three';
import { RaycastUI, UIPanel } from './raycastUI.js';
import * as T from './menuTheme.js';

export function createMenuManager(opts = {}) {
  const camera = opts.camera || null;
  const distance = opts.distance ?? 2.2;     // meters in front of the head
  const drop = opts.drop ?? 0.05;            // sit slightly below eye level
  const ui = new RaycastUI({ onHaptic: opts.onHaptic });

  const group = new THREE.Group();
  group.name = 'vr-menus';
  if (opts.scene && typeof opts.scene.add === 'function') opts.scene.add(group);

  const menus = {};        // name -> menu object ({ panel, refresh? })
  let active = null;       // active name

  // ---- transient banner (true-3D quad, drawn on canvas) ----
  const banner = new UIPanel({ widthM: 1.3, heightM: 0.34, canvasW: 1300, canvasH: 340, radius: 2.4, name: 'vr-banner' });
  banner.mesh.position.set(0, 0.62, 0.04);
  banner.mesh.visible = false;
  group.add(banner.mesh);
  let bannerMain = '';
  let bannerSub = '';
  let bannerUntil = 0;
  banner.onRedraw((ctx) => {
    ctx.clearRect(0, 0, 1300, 340);
    T.drawText(ctx, bannerMain, 650, 150, { size: 110, color: T.COLORS.gold, weight: 'bold', align: 'center' });
    if (bannerSub) T.drawText(ctx, bannerSub, 650, 250, { size: 40, color: T.COLORS.goldSoft, align: 'center', italic: true });
  });

  const _head = new THREE.Vector3();
  const _fwd = new THREE.Vector3();

  function register(name, menu) {
    if (!menu || !menu.panel) return;
    menus[name] = menu;
    menu.panel.setVisible(false);
    group.add(menu.panel.mesh);
    ui.add(menu.panel);
    return menu;
  }

  function recenter() {
    if (!camera) return;
    camera.getWorldPosition(_head);
    camera.getWorldDirection(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, -1);
    _fwd.normalize();
    group.position.set(
      _head.x + _fwd.x * distance,
      _head.y - drop,
      _head.z + _fwd.z * distance,
    );
    // face the player: panel +Z (its concave/front side) points back toward the head.
    group.rotation.set(0, Math.atan2(-_fwd.x, -_fwd.z), 0);
    group.updateMatrixWorld(true);
  }

  function open(name) {
    if (!menus[name]) return;
    for (const k in menus) menus[k].panel.setVisible(k === name);
    active = name;
    const m = menus[name];
    if (typeof m.refresh === 'function') m.refresh();
    recenter();
  }

  function close() {
    for (const k in menus) menus[k].panel.setVisible(false);
    active = null;
  }

  function toggle(name) { if (active === name) close(); else open(name); }

  function isModalOpen() { return active !== null; }
  function activeName() { return active; }

  function bannerShow(main, sub, ms) {
    bannerMain = String(main || '');
    bannerSub = String(sub || '');
    bannerUntil = now() + (ms || 2000);
    banner.invalidate();
    banner.mesh.visible = true;
    // a banner with no menu open still wants to sit in front of the player.
    if (!active) recenter();
  }

  function update(pointers) {
    // banner lifetime
    if (banner.mesh.visible && now() > bannerUntil) banner.mesh.visible = false;
    // only route rays when a modal is open (banner is non-interactive).
    if (active) ui.update(pointers);
    ui.renderPanels();
    banner.update();
  }

  function press(hand) { return active ? ui.press(hand) : false; }

  function dispose() {
    for (const k in menus) { ui.remove(menus[k].panel); if (typeof menus[k].dispose === 'function') menus[k].dispose(); }
    banner.dispose();
    if (group.parent) group.parent.remove(group);
  }

  return {
    group, ui,
    register, open, close, toggle, isModalOpen, activeName,
    update, press, recenter, banner: bannerShow, dispose,
    mount(scene) { if (scene && typeof scene.add === 'function') scene.add(group); },
  };
}

function now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

export default createMenuManager;
