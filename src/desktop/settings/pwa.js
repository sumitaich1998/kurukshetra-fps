/**
 * desktop/settings/pwa.js — service-worker registration + "update available" flow.
 *
 * The service worker itself (public/sw.js) is deliberately conservative about
 * activation: when a NEW build is deployed, the new worker installs but *waits*
 * instead of taking over silently (which could swap code/assets under a running
 * match). This module is the page-side half of that contract:
 *
 *   1. registers ./sw.js (idempotent — safe alongside the inline registration in
 *      index.html),
 *   2. detects when an updated worker is waiting,
 *   3. shows a small, themed "A new version is ready — Reload" prompt (or hands the
 *      event to your own UI via `onUpdateAvailable`), and
 *   4. on accept, tells the waiting worker to `skipWaiting()` and reloads once it
 *      takes control.
 *
 * Usage (see INTEGRATION.md — one line from main.js):
 *
 *     import { initPwa } from './desktop/settings/index.js';
 *     initPwa();                                  // default toast prompt
 *     // or, drive your own UI:
 *     initPwa({ showDefaultPrompt: false, onUpdateAvailable: (apply) => myToast(apply) });
 *
 * Zero dependencies; no-ops gracefully where service workers are unavailable.
 */

const THEME = {
  panel: 'linear-gradient(150deg, rgba(62,24,13,0.97), rgba(22,9,5,0.98))',
  gold: '#ffd76b',
  goldSoft: '#f5d089',
  line: '#b8860b',
  ink: '#1a0a05',
  btn: 'linear-gradient(135deg, #d9a528, #8b6508)',
};

let _handle = null; // module-level singleton guard

/**
 * Initialise PWA service-worker handling.
 *
 * @param {Object}   [opts]
 * @param {string}   [opts.swUrl='./sw.js']          worker URL (scope = its folder).
 * @param {boolean}  [opts.showDefaultPrompt=true]   render the built-in toast.
 * @param {Function} [opts.onUpdateAvailable]        (applyUpdate, registration) => void.
 * @param {Function} [opts.onReady]                  (registration) => void after register.
 * @param {Function} [opts.onActive]                 () => void once a worker controls the page.
 * @param {boolean}  [opts.checkOnFocus=true]        re-check for updates when refocused.
 * @returns {{ checkForUpdate, applyUpdate, getRegistration, isSupported }}
 */
export function initPwa(opts = {}) {
  const {
    swUrl = './sw.js',
    showDefaultPrompt = true,
    onUpdateAvailable = null,
    onReady = null,
    onActive = null,
    checkOnFocus = true,
  } = opts;

  const supported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
  if (_handle) return _handle; // already initialised this session

  let registration = null;
  let reloading = false;
  let promptShown = false;

  function inert(extra) {
    return Object.assign({
      isSupported: false,
      checkForUpdate: () => Promise.resolve(null),
      applyUpdate: () => {},
      getRegistration: () => null,
    }, extra);
  }

  if (!supported) {
    _handle = inert();
    return _handle;
  }

  // Reload exactly once when the new worker takes control (skipWaiting → claim).
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloading) return;
    reloading = true;
    try { window.location.reload(); } catch (e) { /* noop */ }
  });

  function tellWaitingToActivate() {
    const w = registration && registration.waiting;
    if (w) { try { w.postMessage({ type: 'SKIP_WAITING' }); } catch (e) { /* noop */ } }
  }

  function announceUpdate() {
    if (promptShown) return;
    promptShown = true;
    const apply = () => { tellWaitingToActivate(); };
    if (typeof onUpdateAvailable === 'function') {
      try { onUpdateAvailable(apply, registration); } catch (e) { /* noop */ }
    }
    if (showDefaultPrompt) showUpdateToast(apply);
  }

  // A worker is "waiting" only when one already controls the page → a real update,
  // not the first install. That distinction keeps first-run silent.
  function watchInstalling(worker) {
    if (!worker) return;
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && navigator.serviceWorker.controller) {
        announceUpdate();
      }
    });
  }

  function register() {
    navigator.serviceWorker.register(swUrl).then((reg) => {
      registration = reg;
      if (typeof onReady === 'function') { try { onReady(reg); } catch (e) { /* noop */ } }
      if (typeof onActive === 'function' && navigator.serviceWorker.controller) {
        try { onActive(); } catch (e) { /* noop */ }
      }
      if (reg.waiting && navigator.serviceWorker.controller) announceUpdate();
      reg.addEventListener('updatefound', () => watchInstalling(reg.installing));
    }).catch(() => { /* registration failed — game still runs online */ });
  }

  // Register after load so it never competes with first paint / asset fetches.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });

  // Opportunistically re-check for a new build when the user returns to the tab.
  if (checkOnFocus) {
    let lastCheck = 0;
    const maybeCheck = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastCheck < 60000) return; // at most once a minute
      lastCheck = now;
      if (registration) { try { registration.update(); } catch (e) { /* noop */ } }
    };
    document.addEventListener('visibilitychange', maybeCheck);
    window.addEventListener('focus', maybeCheck);
  }

  _handle = {
    isSupported: true,
    getRegistration: () => registration,
    checkForUpdate: () => (registration ? registration.update().catch(() => null) : Promise.resolve(null)),
    applyUpdate: tellWaitingToActivate,
  };
  return _handle;
}

/** Minimal, dependency-free, theme-matched update toast. */
function showUpdateToast(apply) {
  if (typeof document === 'undefined' || !document.body) return;
  if (document.getElementById('kpc-update-toast')) return;

  const reduceMotion = (() => {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  })();

  const wrap = document.createElement('div');
  wrap.id = 'kpc-update-toast';
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');
  Object.assign(wrap.style, {
    position: 'fixed', left: '50%', bottom: '22px', transform: 'translateX(-50%)',
    zIndex: '99999', display: 'flex', alignItems: 'center', gap: '14px',
    padding: '12px 16px 12px 18px', maxWidth: 'min(92vw, 440px)',
    background: THEME.panel, color: THEME.goldSoft,
    border: `1px solid ${THEME.line}`, borderRadius: '12px',
    boxShadow: '0 12px 40px rgba(0,0,0,0.6), inset 0 1px 0 rgba(255,220,150,0.1)',
    font: "14px/1.4 'Georgia','Times New Roman',serif", letterSpacing: '0.3px',
    opacity: reduceMotion ? '1' : '0',
    transition: reduceMotion ? 'none' : 'opacity 0.35s ease, transform 0.35s ease',
  });

  const msg = document.createElement('span');
  msg.textContent = 'A new version of Kurukshetra is ready.';
  msg.style.flex = '1 1 auto';

  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  Object.assign(reload.style, {
    cursor: 'pointer', fontFamily: 'inherit', fontWeight: 'bold', letterSpacing: '1px',
    color: THEME.ink, background: THEME.btn, border: `1px solid ${THEME.gold}`,
    borderRadius: '8px', padding: '8px 16px', flex: '0 0 auto',
  });

  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.setAttribute('aria-label', 'Dismiss');
  dismiss.textContent = '\u2715';
  Object.assign(dismiss.style, {
    cursor: 'pointer', fontFamily: 'inherit', color: THEME.goldSoft,
    background: 'transparent', border: 'none', fontSize: '16px',
    padding: '4px 2px', flex: '0 0 auto', opacity: '0.8',
  });

  const close = () => {
    if (reduceMotion) { wrap.remove(); return; }
    wrap.style.opacity = '0';
    wrap.style.transform = 'translateX(-50%) translateY(8px)';
    setTimeout(() => wrap.remove(), 360);
  };

  reload.addEventListener('click', () => { try { apply(); } catch (e) { /* noop */ } close(); });
  dismiss.addEventListener('click', close);

  wrap.appendChild(msg);
  wrap.appendChild(reload);
  wrap.appendChild(dismiss);
  document.body.appendChild(wrap);

  if (!reduceMotion) {
    requestAnimationFrame(() => {
      wrap.style.opacity = '1';
      wrap.style.transform = 'translateX(-50%) translateY(0)';
    });
  }
}

export default initPwa;
