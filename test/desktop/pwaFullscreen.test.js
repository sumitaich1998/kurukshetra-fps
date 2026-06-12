import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setupFullscreen, FULLSCREEN_PREF_KEY } from '../../src/desktop/quality/fullscreen.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

// ----------------------------------------------------------------- fullscreen
describe('setupFullscreen', () => {
  function make() {
    const element = document.createElement('div');
    element.requestFullscreen = vi.fn(() => Promise.resolve());
    document.exitFullscreen = vi.fn(() => Promise.resolve());
    return { fs: setupFullscreen({ element }), element };
  }
  it('isFullscreen reflects document state; preference persists', () => {
    const { fs } = make();
    expect(fs.isFullscreen()).toBe(false);
    expect(fs.getPreferred()).toBe(false);
    fs.setPreferred(true);
    expect(localStorage.getItem(FULLSCREEN_PREF_KEY)).toBe('1');
    expect(fs.getPreferred()).toBe(true);
  });
  it('enter/exit/toggle call the API + record the preference', async () => {
    const { fs, element } = make();
    await fs.enter();
    expect(element.requestFullscreen).toHaveBeenCalled();
    expect(fs.getPreferred()).toBe(true);
    await fs.exit();
    expect(document.exitFullscreen).toHaveBeenCalled();
    expect(fs.getPreferred()).toBe(false);
    await fs.toggle(); // not fullscreen -> enter
    expect(element.requestFullscreen).toHaveBeenCalledTimes(2);
  });
  it('applyPreferred enters when the saved intent wants it', async () => {
    const { fs, element } = make();
    fs.setPreferred(true);
    await fs.applyPreferred();
    expect(element.requestFullscreen).toHaveBeenCalled();
  });
  it('onChange subscribes + returns an unsubscribe', () => {
    const { fs } = make();
    const cb = vi.fn();
    const off = fs.onChange(cb);
    document.dispatchEvent(new Event('fullscreenchange'));
    expect(cb).toHaveBeenCalled();
    off();
  });
  it('getRefreshRate returns an estimate via rAF', async () => {
    const { fs } = make();
    const hz = await new Promise((resolve) => fs.getRefreshRate(resolve));
    expect(typeof hz).toBe('number');
    expect(hz).toBeGreaterThan(0);
  });
});

// ----------------------------------------------------------------- pwa
describe('initPwa', () => {
  afterEach(() => { try { delete navigator.serviceWorker; } catch (e) { /* ignore */ } });

  async function loadPwa() { vi.resetModules(); return (await import('../../src/desktop/settings/pwa.js')).initPwa; }

  it('no-ops gracefully when service workers are unsupported', async () => {
    const initPwa = await loadPwa();
    const h = initPwa();
    expect(h.isSupported).toBe(false);
    expect(h.getRegistration()).toBeNull();
    await expect(h.checkForUpdate()).resolves.toBeNull();
    expect(() => h.applyUpdate()).not.toThrow();
  });

  it('registers the worker when supported + exposes update controls', async () => {
    const reg = { waiting: null, installing: null, addEventListener: vi.fn(), update: vi.fn(() => Promise.resolve()) };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: null, addEventListener: vi.fn(), register: vi.fn(() => Promise.resolve(reg)) },
    });
    const initPwa = await loadPwa();
    const h = initPwa({ showDefaultPrompt: false });
    expect(h.isSupported).toBe(true);
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith('./sw.js');
    await Promise.resolve(); await Promise.resolve();
    expect(h.getRegistration()).toBe(reg);
    await expect(h.checkForUpdate()).resolves.not.toThrow?.();
  });

  it('announces an update + shows the default toast when a worker is waiting', async () => {
    const waiting = { postMessage: vi.fn() };
    const reg = { waiting, installing: null, addEventListener: vi.fn(), update: vi.fn(() => Promise.resolve()) };
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { controller: {}, addEventListener: vi.fn(), register: vi.fn(() => Promise.resolve(reg)) },
    });
    const onUpdateAvailable = vi.fn();
    const initPwa = await loadPwa();
    initPwa({ onUpdateAvailable });
    await Promise.resolve(); await Promise.resolve();
    expect(onUpdateAvailable).toHaveBeenCalled();
    expect(document.getElementById('kpc-update-toast')).toBeTruthy();
    // applying the update tells the waiting worker to skipWaiting
    onUpdateAvailable.mock.calls[0][0]();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
  });
});
