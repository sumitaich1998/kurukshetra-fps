import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { createStartMenu } from '../../src/profile-xr/ui/startMenu.js';
import { createPauseMenu } from '../../src/profile-xr/ui/pauseMenu.js';
import { createEndMenu } from '../../src/profile-xr/ui/endMenu.js';
import { createShopMenu } from '../../src/profile-xr/ui/shopMenu.js';
import { createMenuManager } from '../../src/profile-xr/ui/menuManager.js';
import { createHudPanel } from '../../src/profile-xr/ui/hudPanel.js';
import { Progression, PERKS } from '../../src/profile-xr/systems/progression.js';

let made = [];
afterEach(() => { for (const m of made) { try { m.dispose && m.dispose(); } catch (e) {} } made = []; });
function track(m) { made.push(m); return m; }

// Hover EACH hotspot + repaint -> the redraw hover/normal branch for every cell.
function hoverAll(panel) {
  const hs = panel._hotspots || [];
  for (const h of hs) { panel.setHover(h.id); panel.invalidate(); panel.update(); }
  panel.setHover(null); panel.invalidate(); panel.update();
  return hs;
}
// Fire each hotspot's action.
function pressAll(panel) {
  for (const h of (panel._hotspots || [])) { if (typeof h.onClick === 'function') { try { h.onClick(h, panel); } catch (e) { /* noop */ } } }
}

describe('VR start menu redraw + selection branches', () => {
  it('hovers/selects every map/path/mode + fires start', () => {
    const cb = { onSelectMap: vi.fn(), onSelectDifficulty: vi.fn(), onSelectMode: vi.fn(), onStart: vi.fn() };
    const m = track(createStartMenu({
      maps: [{ id: 'kurukshetra', label: 'K' }, { id: 'mumbai', label: 'M' }, { id: 'svnit', label: 'S' }],
      difficulties: [{ id: 'pilgrim', label: 'P', hpLabel: 'HP inf' }, { id: 'warrior', label: 'W', desc: 'fair' }],
      modes: [{ id: 'endless', label: 'E' }, { id: 'timeattack', label: 'T' }],
      ...cb,
    }));
    m.panel.update();
    hoverAll(m.panel);                       // hover branch for every choice + start
    m.setSelected({ map: 'mumbai', difficulty: 'warrior', mode: 'timeattack' }); // active-state branch
    m.panel.update();
    pressAll(m.panel);                        // -> onSelectMap/Difficulty/Mode + onStart
    expect(cb.onStart).toHaveBeenCalled();
    expect(cb.onSelectMap).toHaveBeenCalled();
    expect(cb.onSelectMode).toHaveBeenCalled();
  });
});

describe('VR pause menu redraw branches', () => {
  it('hovers + presses resume/restart', () => {
    const cb = { onResume: vi.fn(), onRestart: vi.fn(), onSettings: vi.fn(), onMainMenu: vi.fn() };
    const m = track(createPauseMenu(cb));
    m.refresh(); m.panel.update();
    hoverAll(m.panel);
    pressAll(m.panel);
    m.panel.update();
    expect(m.panel._hotspots.length).toBeGreaterThan(0);
  });
});

describe('VR end menu victory + defeat branches', () => {
  it('renders both outcomes + hovers retry/main menu', () => {
    const cb = { onRetry: vi.fn(), onMainMenu: vi.fn() };
    const m = track(createEndMenu(cb));
    m.setEnd('victory', { wave: 7, kills: 220 });
    m.panel.update();
    hoverAll(m.panel);
    m.setEnd('defeat', { wave: 3, kills: 40 });
    m.panel.update();
    hoverAll(m.panel);
    pressAll(m.panel);
    expect(cb.onRetry).toHaveBeenCalled();
    expect(cb.onMainMenu).toHaveBeenCalled();
  });
});

describe('VR shop menu card-state branches', () => {
  it('renders affordable + maxed + disabled cards; buys via hotspots', () => {
    const onClose = vi.fn();
    const progression = track(new Progression({ startCurrency: 1e7 }));
    // max ONE perk so the "maxed" card branch draws; leave others affordable.
    const first = PERKS[0];
    for (let i = 0; i < first.max + 1; i++) progression.buyPerk(first.id);
    const m = track(createShopMenu({ progression, onClose }));
    m.refresh(); m.panel.update();
    hoverAll(m.panel);                         // hover branch for cards + return
    pressAll(m.panel);                          // buy each affordable perk + return -> onClose
    m.panel.update();
    expect(onClose).toHaveBeenCalled();

    // a broke account -> the "disabled / not affordable" card branch
    const broke = track(new Progression({ startCurrency: 0 }));
    const m2 = track(createShopMenu({ progression: broke, onClose: vi.fn() }));
    m2.refresh(); hoverAll(m2.panel);
    expect(m2.panel._hotspots.length).toBeGreaterThan(0);
  });
});

describe('VR wrist HUD redraw state matrix', () => {
  it('renders full/low HP, reloading, empty ammo, ult vs cooldown, reload modes', () => {
    const hud = track(createHudPanel());
    const states = [
      { hp: 100, maxHp: 100, ammo: 30, reserve: 240, reloading: false, abilityUlt: false, abilityReady: true, reloadMode: 'button' },
      { hp: 12, maxHp: 600, ammo: 0, reserve: 0, reloading: false, abilityUlt: false, abilityReady: false, abilityCd: 0.6, reloadMode: 'gesture' },
      { hp: 300, maxHp: 600, reloading: true, reloadProgress: 0.5, abilityUlt: true, abilityReady: true, abilityEnergy: 1 },
      { hp: 0, maxHp: 600, ammo: 5, reserve: 12, abilityUlt: true, abilityReady: false, abilityEnergy: 0.4, wave: 9, kills: 333 },
    ];
    for (const s of states) { hud.set(s); hud.update(); }
    expect(() => hud.update()).not.toThrow(); // no-op when not dirty
  });
});

describe('VR menu manager full lifecycle', () => {
  it('registers menus, opens/toggles, routes a pointer ray, presses, banners', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(); camera.position.set(0, 1.6, 0); camera.updateMatrixWorld(true);
    const onHaptic = vi.fn();
    const mgr = track(createMenuManager({ camera, scene, onHaptic }));
    const start = createStartMenu({ maps: [{ id: 'kurukshetra', label: 'K' }], difficulties: [], modes: [], onStart: vi.fn() });
    const pause = createPauseMenu({ onResume: vi.fn() });
    mgr.register('start', start);
    mgr.register('pause', pause);

    expect(mgr.isModalOpen()).toBe(false);
    mgr.open('start');
    expect(mgr.activeName()).toBe('start');
    mgr.recenter();

    // a pointer at the head aiming -Z should hit the recentered panel in front
    const pointer = new THREE.Object3D();
    camera.getWorldPosition(pointer.position);
    pointer.updateMatrixWorld(true);
    mgr.update([{ object: pointer, hand: 'right' }]);
    mgr.press('right');

    mgr.banner('WAVE 1', 'Begin', 1500);
    mgr.update([{ object: pointer, hand: 'right' }]);
    mgr.toggle('pause');     // switch active
    mgr.toggle('pause');     // close
    mgr.open('nope');         // unknown -> no-op
    mgr.close();
    expect(mgr.isModalOpen()).toBe(false);
  });
});
