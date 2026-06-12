import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  KEYS, DEFAULT_ACTIONS, ACTION_GROUPS, codeLabel, clamp, createDefaultStore,
} from '../../src/desktop/ui/index.js';
import {
  el, injectStyle, removeNode, createFullscreenFallback,
} from '../../src/desktop/ui/_shared.js';
import { setupMainMenu } from '../../src/desktop/ui/mainMenu.js';
import { setupPauseMenu } from '../../src/desktop/ui/pauseMenu.js';
import { setupSettingsMenu } from '../../src/desktop/ui/settingsMenu.js';
import { setupCrosshair } from '../../src/desktop/ui/crosshair.js';
import { setupDesktopHud } from '../../src/desktop/ui/hud.js';
import { setupPointerLockPrompt } from '../../src/desktop/ui/pointerLock.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

describe('_shared helpers', () => {
  it('clamp + codeLabel + constants', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
    expect(clamp('x', 0, 1)).toBe(0);
    expect(codeLabel('KeyW')).toBe('W');
    expect(codeLabel('Digit1')).toBe('1');
    expect(codeLabel('Space')).toBe('Space');
    expect(codeLabel('Mouse0')).toBe('L-Click');
    expect(codeLabel('')).toBe('—');
    expect(ACTION_GROUPS).toContain('Combat');
    expect(DEFAULT_ACTIONS.find((a) => a.id === 'fire').fixed).toBe(true);
    expect(KEYS.quality).toBe('kurukshetra.quality');
  });
  it('el / injectStyle / removeNode build + tear down DOM', () => {
    const node = el('div', { id: 't1', class: 'c', text: 'hi', attrs: { 'data-x': '1' }, style: { color: 'red' }, parent: document.body });
    expect(node.id).toBe('t1');
    expect(node.textContent).toBe('hi');
    expect(node.getAttribute('data-x')).toBe('1');
    const child = el('span', { text: 'k' });
    const wrap = el('div', { children: [child, null] });
    expect(wrap.children.length).toBe(1);
    const style = injectStyle('test-style', 'body{}');
    expect(injectStyle('test-style', 'body{}')).toBe(style); // idempotent
    removeNode(node);
    expect(document.getElementById('t1')).toBeNull();
  });
  it('createDefaultStore: get/set/getNumber/getBool/remove/subscribe', () => {
    const store = createDefaultStore();
    const cb = vi.fn();
    const off = store.subscribe(cb);
    store.set('k', 'v'); expect(store.get('k')).toBe('v');
    store.set('b', true); expect(store.getBool('b')).toBe(true);
    store.set('n', 3.5); expect(store.getNumber('n')).toBe(3.5);
    expect(store.getNumber('missing', 9)).toBe(9);
    expect(store.get('missing', 'd')).toBe('d');
    expect(cb).toHaveBeenCalled();
    store.remove('k'); expect(store.get('k')).toBeNull();
    off();
  });
  it('createFullscreenFallback wraps the API', () => {
    const target = document.createElement('div');
    target.requestFullscreen = vi.fn(() => Promise.resolve());
    const fs = createFullscreenFallback(target);
    expect(fs.isFullscreen()).toBe(false);
    expect(() => fs.enter()).not.toThrow();
    expect(() => fs.exit()).not.toThrow();
    expect(() => fs.toggle()).not.toThrow();
    const off = fs.onChange(vi.fn());
    off();
  });
});

describe('UI factory smoke (build + interact + dispose)', () => {
  it('setupMainMenu builds, opens/closes, setBusy, disposes', () => {
    const onStart = vi.fn();
    const m = setupMainMenu({ onStart, onOpenSettings: vi.fn(), replaceLegacyStartScreen: false });
    expect(typeof m.open).toBe('function');
    m.open(); expect(m.isOpen()).toBe(true);
    if (typeof m.setBusy === 'function') m.setBusy(true, 'Loading');
    m.close(); expect(m.isOpen()).toBe(false);
    m.dispose();
  });
  it('setupPauseMenu opens/closes/toggles + disposes', () => {
    const p = setupPauseMenu({ onResume: vi.fn(), onOpenSettings: vi.fn(), onRestart: vi.fn(), onQuit: vi.fn() });
    p.open(); expect(p.isOpen()).toBe(true);
    p.toggle(); expect(p.isOpen()).toBe(false);
    p.dispose();
  });
  it('setupSettingsMenu opens/closes + disposes', () => {
    const sm = setupSettingsMenu({});
    sm.open(); expect(sm.isOpen()).toBe(true);
    sm.close(); expect(sm.isOpen()).toBe(false);
    sm.dispose();
  });
  it('setupCrosshair refresh/onFire/onHit/dispose', () => {
    const c = setupCrosshair({ shouldShow: () => true });
    expect(() => { c.refresh(); c.onFire(); c.onHit(); c.onReload(); c.setMoving(true); c.setSpread(0.5); }).not.toThrow();
    if (typeof c.setColor === 'function') c.setColor('#fff');
    c.dispose();
  });
  it('setupDesktopHud open/close/refresh/dispose', () => {
    const h = setupDesktopHud({ onOpenSettings: vi.fn() });
    expect(() => { h.open(); h.refresh(); h.close(); }).not.toThrow();
    h.dispose();
  });
  it('setupPointerLockPrompt refresh/dispose', () => {
    const canvas = document.createElement('canvas');
    const pl = setupPointerLockPrompt({ canvas, controller: { requestPointerLock: vi.fn() }, shouldShow: () => true, onEngage: vi.fn() });
    expect(() => pl.refresh()).not.toThrow();
    pl.dispose();
  });
});
