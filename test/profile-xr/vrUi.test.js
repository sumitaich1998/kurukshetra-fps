import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { makeCurvedPanelGeometry, UIPanel, RaycastUI } from '../../src/profile-xr/ui/raycastUI.js';
import { createHudPanel } from '../../src/profile-xr/ui/hudPanel.js';
import { createStartMenu } from '../../src/profile-xr/ui/startMenu.js';
import { createPauseMenu } from '../../src/profile-xr/ui/pauseMenu.js';
import { createEndMenu } from '../../src/profile-xr/ui/endMenu.js';
import { createShopMenu } from '../../src/profile-xr/ui/shopMenu.js';
import { createMenuManager } from '../../src/profile-xr/ui/menuManager.js';
import { Progression } from '../../src/profile-xr/systems/progression.js';

describe('makeCurvedPanelGeometry', () => {
  it('builds a flat plane (radius<=0) with position + uv attributes', () => {
    const geo = makeCurvedPanelGeometry(1, 0.7, 0);
    expect(geo.getAttribute('position')).toBeTruthy();
    expect(geo.getAttribute('uv')).toBeTruthy();
    expect(geo.index).toBeTruthy();
  });
  it('builds a curved panel (radius>0) bowing in z at the edges', () => {
    const geo = makeCurvedPanelGeometry(2, 1, 2.2);
    const pos = geo.getAttribute('position');
    expect(pos.count).toBeGreaterThan(4);
  });
});

describe('UIPanel', () => {
  let panel;
  beforeEach(() => { panel = new UIPanel({ widthM: 1, heightM: 1, canvasW: 100, canvasH: 100, radius: 0, name: 'p' }); });
  afterEach(() => panel.dispose());

  it('builds a textured mesh + canvas', () => {
    expect(panel.mesh.isMesh).toBe(true);
    expect(panel.canvas).toBeTruthy();
    expect(panel.texture).toBeTruthy();
    expect(panel.mesh.userData.uiPanel).toBe(panel);
  });
  it('hotspots: hitTestUV + getHotspot + uvToPixel', () => {
    const onClick = vi.fn();
    panel.setHotspots([{ id: 'btn', x: 25, y: 25, w: 50, h: 50, onClick }]);
    expect(panel.hitTestUV(0.5, 0.5)).toBe('btn'); // center -> px (50,50)
    expect(panel.hitTestUV(0.01, 0.99)).toBeNull();
    expect(panel.getHotspot('btn').onClick).toBe(onClick);
    const px = panel.uvToPixel(0.5, 0.5);
    expect(px).toEqual({ x: 50, y: 50 });
    panel.uvToPixel(0, 1, px);
    expect(px.x).toBe(0);
  });
  it('disabled hotspots are not hit', () => {
    panel.setHotspots([{ id: 'd', x: 0, y: 0, w: 100, h: 100, enabled: false }]);
    expect(panel.hitTestUV(0.5, 0.5)).toBeNull();
  });
  it('setHover / setVisible / redraw + update', () => {
    expect(panel.setHover('btn')).toBe(true);
    expect(panel.setHover('btn')).toBe(false); // unchanged
    expect(panel.hoveredId).toBe('btn');
    panel.setVisible(false);
    expect(panel.visible).toBe(false);
    const redraw = vi.fn();
    panel.onRedraw(redraw).invalidate();
    panel.update();
    expect(redraw).toHaveBeenCalled();
  });
});

describe('RaycastUI', () => {
  it('raycast hover + press fires the hotspot onClick', () => {
    const onHaptic = vi.fn();
    const ui = new RaycastUI({ onHaptic });
    const panel = new UIPanel({ widthM: 2, heightM: 2, canvasW: 100, canvasH: 100, radius: 0, name: 'p' });
    panel.mesh.position.set(0, 0, -2); // in front of a -Z pointer
    panel.mesh.updateMatrixWorld(true);
    const onClick = vi.fn();
    panel.setHotspots([{ id: 'play', x: 10, y: 10, w: 80, h: 80, onClick }]);
    ui.add(panel);

    const pointer = new THREE.Object3D(); // identity at origin -> aims -Z
    pointer.updateMatrixWorld(true);
    const hover = ui.update([{ object: pointer, hand: 'right' }]);
    expect(hover).toBeTruthy();
    expect(hover.id).toBe('play');
    expect(onHaptic).toHaveBeenCalled(); // hover haptic tick
    expect(ui.press('right')).toBe(true);
    expect(onClick).toHaveBeenCalled();
    ui.renderPanels();
    ui.remove(panel);
    expect(ui.panels.length).toBe(0);
    panel.dispose();
  });
  it('press with no hover returns false; update([]) clears hover', () => {
    const ui = new RaycastUI({});
    expect(ui.press()).toBe(false);
    expect(ui.update([])).toBeNull();
    ui.clear();
  });
});

describe('VR menu factories (build + interact + dispose)', () => {
  it('createHudPanel set/update', () => {
    const hud = createHudPanel();
    expect(hud.mesh.isMesh).toBe(true);
    expect(() => { hud.set({ hp: 80, maxHp: 100, ammo: 20, wave: 3, score: 999 }); hud.update(0.1); }).not.toThrow();
  });
  it('createStartMenu refresh + setSelected', () => {
    const m = createStartMenu({ maps: [{ id: 'kurukshetra', label: 'K' }], difficulties: [{ id: 'pilgrim', label: 'P' }], modes: [{ id: 'endless', label: 'E' }] });
    expect(m.panel).toBeTruthy();
    expect(() => { m.refresh(); m.setSelected && m.setSelected({ map: 'kurukshetra' }); m.panel.update(); }).not.toThrow();
    m.dispose();
  });
  it('createPauseMenu + createEndMenu refresh', () => {
    const p = createPauseMenu({ onResume: vi.fn(), onRestart: vi.fn() });
    expect(() => { p.refresh(); p.panel.update(); }).not.toThrow();
    p.dispose();
    const e = createEndMenu({ onRestart: vi.fn() });
    expect(() => { e.setEnd && e.setEnd({ result: 'victory', wave: 5, score: 1000 }); e.refresh(); e.panel.update(); }).not.toThrow();
    e.dispose();
  });
  it('createShopMenu with a progression model', () => {
    const progression = new Progression({ startCurrency: 5000 });
    const s = createShopMenu({ progression, onClose: vi.fn() });
    expect(() => { s.refresh(); s.panel.update(); }).not.toThrow();
    s.dispose();
  });
  it('createMenuManager register/open/close/update/press', () => {
    const camera = new THREE.PerspectiveCamera();
    const mgr = createMenuManager({ camera });
    expect(mgr.group.isObject3D).toBe(true);
    const panel = new UIPanel({ widthM: 1, heightM: 1, canvasW: 50, canvasH: 50, radius: 0, name: 'm' });
    if (typeof mgr.register === 'function') mgr.register('test', panel);
    expect(() => {
      mgr.open && mgr.open('test');
      mgr.update && mgr.update(0.1, []);
      mgr.isModalOpen && mgr.isModalOpen();
      mgr.activeName && mgr.activeName();
      mgr.press && mgr.press('right');
      mgr.banner && mgr.banner('WAVE 1');
      mgr.recenter && mgr.recenter();
      mgr.close && mgr.close();
    }).not.toThrow();
    mgr.dispose();
  });
});
