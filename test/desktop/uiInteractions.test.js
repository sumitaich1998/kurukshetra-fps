import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupMainMenu } from '../../src/desktop/ui/mainMenu.js';
import { setupPauseMenu } from '../../src/desktop/ui/pauseMenu.js';
import { setupSettingsMenu } from '../../src/desktop/ui/settingsMenu.js';
import { setupCrosshair } from '../../src/desktop/ui/crosshair.js';
import { setupDesktopHud } from '../../src/desktop/ui/hud.js';
import { setupPointerLockPrompt } from '../../src/desktop/ui/pointerLock.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });
let handles = [];
afterEach(() => { for (const h of handles) { try { h.dispose(); } catch (e) {} } handles = []; });
function track(h) { handles.push(h); return h; }

function clickAll(sel) { document.querySelectorAll(sel).forEach((b) => b.dispatchEvent(new MouseEvent('click', { bubbles: true }))); }
// Click each element TWICE back-to-back so two-click "confirm guard" buttons fire.
function doubleClickAll(sel) {
  document.querySelectorAll(sel).forEach((b) => {
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    b.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}
function fireInputs(sel) { document.querySelectorAll(sel).forEach((i) => { i.dispatchEvent(new Event('input', { bubbles: true })); i.dispatchEvent(new Event('change', { bubbles: true })); }); }
function key(code) { document.dispatchEvent(new KeyboardEvent('keydown', { code, bubbles: true })); }

describe('main menu handlers', () => {
  it('clicking maps / difficulties / gear / start fires the callbacks', () => {
    const cb = { onStart: vi.fn(), onOpenSettings: vi.fn(), onSelectMap: vi.fn(() => true), onSelectDifficulty: vi.fn() };
    const m = track(setupMainMenu({ ...cb, replaceLegacyStartScreen: true }));
    m.open();
    // map + difficulty selection (mouseenter on a difficulty too -> hover desc)
    document.querySelectorAll('#mm-overlay [data-diff]').forEach((d) => d.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true })));
    clickAll('#mm-overlay button');
    expect(cb.onStart).toHaveBeenCalled();
    expect(cb.onOpenSettings).toHaveBeenCalled();
    expect(cb.onSelectMap).toHaveBeenCalled();
    expect(cb.onSelectDifficulty).toHaveBeenCalled();
    m.setBusy(true, 'Loading\u2026');
    m.setBusy(false);
  });
});

describe('pause menu handlers', () => {
  it('buttons fire resume/restart/settings/quit', () => {
    const cb = { onResume: vi.fn(), onRestart: vi.fn(), onOpenSettings: vi.fn(), onQuit: vi.fn() };
    const p = track(setupPauseMenu(cb));
    p.open();
    doubleClickAll('#pm-card button'); // Restart/Quit are two-click confirm guards
    expect(cb.onResume).toHaveBeenCalled();
    expect(cb.onRestart).toHaveBeenCalled();
    expect(cb.onOpenSettings).toHaveBeenCalled();
    expect(cb.onQuit).toHaveBeenCalled();
  });
  it('Escape resumes; clicking the backdrop resumes', () => {
    const onResume = vi.fn();
    const p = track(setupPauseMenu({ onResume, bindEscape: true }));
    p.open();
    key('Escape');
    expect(onResume).toHaveBeenCalled();
    p.open();
    document.getElementById('pm-overlay').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(p.isOpen()).toBe(false);
  });
});

describe('settings menu handlers', () => {
  it('tab switching + sliders + toggles + rebind capture + close', () => {
    const onClose = vi.fn();
    const sm = track(setupSettingsMenu({ onClose }));
    sm.open();
    // visit every tab (renders graphics/audio/controls bodies)
    document.querySelectorAll('#sm-tabs button').forEach((t) => {
      t.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      fireInputs('#sm-body input');                 // drive sliders -> onInput
      clickAll('#sm-body button');                  // tier seg, toggles, keybind cells
      key('KeyJ');                                   // complete any in-flight rebind capture
      key('Escape');                                 // cancel-capture path
    });
    // footer DONE + the X both close
    clickAll('#sm-foot button');
    sm.open();
    document.getElementById('sm-x').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    sm.open();
    document.getElementById('sm-overlay').dispatchEvent(new MouseEvent('click', { bubbles: true })); // backdrop close
    expect(sm.isOpen()).toBe(false);
  });
});

describe('desktop HUD handlers', () => {
  it('toggle button opens; rebind + close buttons fire', () => {
    const onOpenSettings = vi.fn();
    const h = track(setupDesktopHud({ onOpenSettings }));
    h.open();
    h.refresh();
    clickAll('#dh-actions button'); // REBIND KEYS (-> onOpenSettings) + CLOSE
    expect(onOpenSettings).toHaveBeenCalled();
    document.getElementById('dh-overlay').dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
});

describe('pointer-lock prompt handlers', () => {
  it('clicking the prompt engages via onEngage; pointerlockchange refreshes', () => {
    const onEngage = vi.fn();
    const canvas = document.createElement('canvas');
    track(setupPointerLockPrompt({ canvas, controller: {}, shouldShow: () => true, onEngage }));
    document.getElementById('pl-prompt').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(onEngage).toHaveBeenCalled();
    document.dispatchEvent(new Event('pointerlockchange'));
  });
  it('with no onEngage it falls back to controller.requestPointerLock', () => {
    const controller = { requestPointerLock: vi.fn() };
    const canvas = document.createElement('canvas');
    track(setupPointerLockPrompt({ canvas, controller, shouldShow: () => true }));
    document.getElementById('pl-prompt').dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(controller.requestPointerLock).toHaveBeenCalled();
  });
});

describe('crosshair branches', () => {
  it('legacy mode toggles a static reticle opacity', () => {
    const reticle = document.createElement('div');
    reticle.id = 'crosshair';
    document.body.appendChild(reticle);
    let live = true;
    const c = track(setupCrosshair({ enhanced: false, shouldShow: () => live }));
    c.refresh();
    expect(reticle.style.opacity).toBe('1');
    live = false; c.refresh();
    expect(reticle.style.opacity).toBe('0');
  });
  it('legacy mode with no reticle returns inert no-ops', () => {
    const c = track(setupCrosshair({ enhanced: false }));
    expect(() => { c.refresh(); c.onHit(); c.onFire(); c.setMoving(true); }).not.toThrow();
  });
  it('enhanced mode reacts to fire/hit/reload/move/spread/color', () => {
    const c = track(setupCrosshair({ shouldShow: () => true }));
    expect(() => { c.onFire(); c.onHit(); c.onReload(); c.setMoving(true); c.setSpread(0.7); c.refresh(); }).not.toThrow();
    if (typeof c.setColor === 'function') c.setColor('#33ff99');
  });
});
