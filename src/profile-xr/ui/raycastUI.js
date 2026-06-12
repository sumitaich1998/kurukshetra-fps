/**
 * raycastUI.js — reusable WORLD-SPACE, TRUE-3D, raycast-pointer UI toolkit for VR.
 *
 * The building blocks the VR menus (startMenu / pauseMenu / shopMenu) are made of.
 * Everything here is REAL 3D geometry — a curved (or flat) panel mesh carrying a
 * CanvasTexture — so it has correct stereo depth and passes guard3d.js (NO Sprites,
 * NO Points). Interaction reuses the controller aim ray from engine/vrInput.js:
 * point a controller at a panel, the hovered "hotspot" highlights (with a haptic
 * tick), pull the trigger and its onClick fires (with a stronger tick).
 *
 * Two layers:
 *   makeCurvedPanelGeometry(w, h, radius, segX, segY)
 *       A vertical slice of a cylinder (concave toward the viewer, like an IMAX
 *       screen). UVs span 0..1 across the visible surface so a ray hit's `uv` maps
 *       straight to canvas pixels for hit-testing. radius<=0 -> a flat quad.
 *   class UIPanel
 *       canvas + CanvasTexture + mesh + a list of hit-test "hotspots". The OWNER
 *       paints the canvas via an onRedraw(ctx, { hoveredId }) callback (so each menu
 *       controls its own look — see menuTheme.js) and registers hotspot rects in
 *       CANVAS pixel space. Pure-math hit-testing (uv -> px -> rect) works headless
 *       (no document / WebGL needed), which is what the menu harness exercises.
 *   class RaycastUI
 *       Routes one or more controller pointers (THREE.Object3D) at the active
 *       panels each frame, tracks the hovered hotspot, emits hover/press haptics,
 *       and fires onClick on trigger.
 *
 * Headless-safe: if `document` is absent, the canvas/texture are skipped but the
 * geometry, mesh and hit-testing still work, so this is unit-testable in Node.
 *
 * ── INTEGRATION (main.js) ──
 *   import { RaycastUI } from './ui/raycastUI.js';
 *   const ui = new RaycastUI({ onHaptic: (hand, i, ms) => vrInput.pulse(hand, i, ms) });
 *   // register each menu's panel:  ui.add(startMenu.panel); ui.add(pauseMenu.panel); ...
 *   // each frame (point both controllers):
 *   //   ui.update([{ object: vrInput.getByHand('right').controller, hand: 'right' },
 *   //              { object: vrInput.getByHand('left').controller,  hand: 'left'  }]);
 *   // on trigger (route the gun-hand selectstart here while a menu is open):
 *   //   onSelectStart: (hand) => { if (menus.isModalOpen()) ui.press(hand); else weapon.fire(); }
 */

import * as THREE from 'three';

const HAS_DOC = (typeof document !== 'undefined');

/**
 * Build a curved panel geometry. The surface CENTER is the local origin; the panel
 * curves toward +Z (the viewer side) so it wraps around the player. UVs are 0..1
 * (u: left->right, v: bottom->top) over the whole surface.
 */
export function makeCurvedPanelGeometry(widthM, heightM, radius = 2.2, segX = 28, segY = 3) {
  const flat = !(radius > 0) || radius > 1e4;
  const arc = flat ? 0 : widthM / radius;          // total horizontal arc angle (rad)
  const sx = Math.max(1, segX | 0);
  const sy = Math.max(1, segY | 0);

  const positions = [];
  const uvs = [];
  const indices = [];

  for (let iy = 0; iy <= sy; iy++) {
    const v = iy / sy;
    const y = (v - 0.5) * heightM;
    for (let ix = 0; ix <= sx; ix++) {
      const u = ix / sx;
      let x, z;
      if (flat) {
        x = (u - 0.5) * widthM;
        z = 0;
      } else {
        const a = (u - 0.5) * arc;
        x = radius * Math.sin(a);
        z = radius - radius * Math.cos(a);          // 0 at center, +Z at the edges
      }
      positions.push(x, y, z);
      uvs.push(u, v);
    }
  }

  const cols = sx + 1;
  for (let iy = 0; iy < sy; iy++) {
    for (let ix = 0; ix < sx; ix++) {
      const a = iy * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      // winding so the front face (toward the viewer / +Z) is front-facing.
      indices.push(a, c, b, b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

let _panelId = 0;

export class UIPanel {
  /**
   * @param {Object} o
   * @param {number} o.widthM     panel width in meters
   * @param {number} o.heightM    panel height in meters
   * @param {number} [o.canvasW]  canvas pixel width  (default scaled from widthM)
   * @param {number} [o.canvasH]  canvas pixel height (default scaled from heightM)
   * @param {number} [o.radius]   curve radius in meters (<=0 = flat)
   * @param {string} [o.name]
   */
  constructor(o = {}) {
    this.widthM = o.widthM ?? 1.0;
    this.heightM = o.heightM ?? 0.7;
    this.radius = o.radius ?? 2.2;
    this.name = o.name || ('ui-panel-' + (_panelId++));
    // ~1100 px/m gives crisp text at arm's length without huge textures.
    this.canvasW = Math.max(2, (o.canvasW ?? Math.round(this.widthM * 1100)) | 0);
    this.canvasH = Math.max(2, (o.canvasH ?? Math.round(this.heightM * 1100)) | 0);

    this._hotspots = [];
    this._hoveredId = null;
    this._redrawFn = null;
    this._dirty = true;

    const geo = makeCurvedPanelGeometry(this.widthM, this.heightM, this.radius);

    if (HAS_DOC) {
      this.canvas = document.createElement('canvas');
      this.canvas.width = this.canvasW;
      this.canvas.height = this.canvasH;
      this.ctx = this.canvas.getContext('2d');
      this.texture = new THREE.CanvasTexture(this.canvas);
      this.texture.colorSpace = THREE.SRGBColorSpace;
      this.texture.anisotropy = 4;
      this.material = new THREE.MeshBasicMaterial({
        map: this.texture, transparent: true, depthTest: true, depthWrite: false,
        side: THREE.DoubleSide, toneMapped: false,
      });
    } else {
      this.canvas = null;
      this.ctx = null;
      this.texture = null;
      this.material = new THREE.MeshBasicMaterial({ color: 0x241008, side: THREE.DoubleSide });
    }

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = this.name;
    this.mesh.renderOrder = 1000;          // draw UI over the world
    this.mesh.frustumCulled = false;
    this.mesh.userData.uiPanel = this;
  }

  /** Register the interactive rects (CANVAS pixel space). Each: {id,x,y,w,h,enabled?,onClick?,data?}. */
  setHotspots(list) {
    this._hotspots = Array.isArray(list) ? list.slice() : [];
    if (this._hoveredId && !this._hotspots.some((h) => h.id === this._hoveredId)) this._hoveredId = null;
    this._dirty = true;
    return this;
  }

  getHotspot(id) { return this._hotspots.find((h) => h.id === id) || null; }

  /** The owner's painter: fn(ctx, { hoveredId, panel }). */
  onRedraw(fn) { this._redrawFn = fn; this._dirty = true; return this; }

  /** uv (0..1) -> canvas px. */
  uvToPixel(u, v, out) {
    const px = u * this.canvasW;
    const py = (1 - v) * this.canvasH;
    if (out) { out.x = px; out.y = py; return out; }
    return { x: px, y: py };
  }

  /** uv (0..1) -> hovered hotspot id (or null). */
  hitTestUV(u, v) {
    const px = u * this.canvasW;
    const py = (1 - v) * this.canvasH;
    for (let i = 0; i < this._hotspots.length; i++) {
      const h = this._hotspots[i];
      if (h.enabled === false) continue;
      if (px >= h.x && px <= h.x + h.w && py >= h.y && py <= h.y + h.h) return h.id;
    }
    return null;
  }

  get hoveredId() { return this._hoveredId; }

  /** Set hovered hotspot; returns true if it changed (triggers a repaint). */
  setHover(id) {
    if (id === this._hoveredId) return false;
    this._hoveredId = id;
    this._dirty = true;
    return true;
  }

  setVisible(on) { this.mesh.visible = !!on; if (on) this._dirty = true; return this; }
  get visible() { return this.mesh.visible; }

  /** Repaint the canvas if dirty (no-op headless). Call once per frame from the loop. */
  update() {
    if (!this._dirty) return;
    this._dirty = false;
    if (!this.ctx || !this._redrawFn) return;
    try { this._redrawFn(this.ctx, { hoveredId: this._hoveredId, panel: this }); } catch (e) { /* noop */ }
    if (this.texture) this.texture.needsUpdate = true;
  }

  /** Force a repaint next update(). */
  invalidate() { this._dirty = true; return this; }

  dispose() {
    if (this.mesh && this.mesh.geometry) this.mesh.geometry.dispose();
    if (this.material) this.material.dispose();
    if (this.texture) this.texture.dispose();
  }
}

export class RaycastUI {
  /** @param {Object} [o] @param {(hand:string,intensity:number,ms:number)=>void} [o.onHaptic] */
  constructor(o = {}) {
    this.onHaptic = typeof o.onHaptic === 'function' ? o.onHaptic : null;
    this.panels = [];
    this._raycaster = new THREE.Raycaster();
    this._origin = new THREE.Vector3();
    this._dir = new THREE.Vector3();
    // current hover: which panel + hotspot, and the hand pointing at it.
    this.hover = { panel: null, id: null, hand: null, distance: 0, point: new THREE.Vector3() };
    this._hoverHaptics = o.hoverHaptics !== false;
  }

  add(panel) { if (panel && this.panels.indexOf(panel) < 0) this.panels.push(panel); return this; }
  remove(panel) { const i = this.panels.indexOf(panel); if (i >= 0) this.panels.splice(i, 1); return this; }
  clear() { this.panels.length = 0; }

  /**
   * Point controllers at the active panels and update hover.
   * @param {Array<{object: THREE.Object3D, hand: string}>} pointers
   * @returns {{panel, id, hand, distance, point}|null} current hover (or null)
   */
  update(pointers) {
    let best = null;       // { panel, id, hand, distance, point, u, v }
    if (Array.isArray(pointers)) {
      for (let p = 0; p < pointers.length; p++) {
        const ptr = pointers[p];
        if (!ptr || !ptr.object) continue;
        ptr.object.updateMatrixWorld();              // fresh controller pose (cheap; pre-render call)
        const m = ptr.object.matrixWorld;
        this._origin.setFromMatrixPosition(m);
        this._dir.set(0, 0, -1).transformDirection(m).normalize();
        this._raycaster.set(this._origin, this._dir);
        for (let i = 0; i < this.panels.length; i++) {
          const panel = this.panels[i];
          if (!panel || !panel.mesh.visible) continue;
          panel.mesh.updateMatrixWorld();            // panel is static while open, so this is near-free
          const hits = this._raycaster.intersectObject(panel.mesh, false);
          if (!hits.length) continue;
          const hit = hits[0];
          if (best && hit.distance >= best.distance) continue;
          const uv = hit.uv;
          const id = uv ? panel.hitTestUV(uv.x, uv.y) : null;
          best = { panel, id, hand: ptr.hand || null, distance: hit.distance, point: hit.point, u: uv ? uv.x : 0, v: uv ? uv.y : 0 };
        }
      }
    }

    // Apply hover state to panels (only the hit panel can have a hovered id).
    const prevId = this.hover.id;
    const prevPanel = this.hover.panel;
    for (let i = 0; i < this.panels.length; i++) {
      const panel = this.panels[i];
      panel.setHover(best && best.panel === panel ? best.id : null);
    }

    if (best) {
      this.hover.panel = best.panel;
      this.hover.id = best.id;
      this.hover.hand = best.hand;
      this.hover.distance = best.distance;
      this.hover.point.copy(best.point);
    } else {
      this.hover.panel = null;
      this.hover.id = null;
      this.hover.hand = null;
      this.hover.distance = 0;
    }

    // Haptic tick when the hovered hotspot changes to a new (non-null) one.
    if (this._hoverHaptics && this.hover.id && (this.hover.id !== prevId || this.hover.panel !== prevPanel)) {
      this._haptic(this.hover.hand, 0.25, 12);
    }
    return this.hover.id ? this.hover : null;
  }

  /**
   * Activate the currently hovered hotspot (call from the trigger / selectstart).
   * @param {string} [hand] the pressing hand (for the haptic); defaults to hover hand.
   * @returns {boolean} whether a hotspot fired.
   */
  press(hand) {
    const panel = this.hover.panel;
    const id = this.hover.id;
    if (!panel || !id) return false;
    const hs = panel.getHotspot(id);
    if (!hs || hs.enabled === false) return false;
    this._haptic(hand || this.hover.hand, 0.55, 28);
    if (typeof hs.onClick === 'function') {
      try { hs.onClick(hs, panel); } catch (e) { /* noop */ }
    }
    return true;
  }

  /** Repaint every registered panel that needs it (call once per frame). */
  renderPanels() { for (let i = 0; i < this.panels.length; i++) this.panels[i].update(); }

  _haptic(hand, intensity, ms) { if (this.onHaptic) { try { this.onHaptic(hand, intensity, ms); } catch (e) { /* noop */ } } }
}

export default RaycastUI;
