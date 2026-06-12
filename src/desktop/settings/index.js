/**
 * desktop/settings/index.js — public entry point for the desktop persistence lane.
 *
 * Import everything from here; the internal split (store / settings / pwa) is an
 * implementation detail.
 *
 *     import { settings, initPwa } from './desktop/settings/index.js';
 *
 *     // persistence / settings
 *     settings.audio.setMaster(0.5);
 *     settings.graphics.subscribe('tier', applyTier);
 *
 *     // PWA: register the worker + wire the "update available" prompt
 *     initPwa();
 *
 * See INTEGRATION.md for exactly how main.js and the input / graphics / audio
 * lanes hook into the store.
 */

export { createStore } from './store.js';
export {
  settings,
  createSettings,
  DEFAULTS,
  LEGACY_KEYS,
  QUALITY_TIERS,
  SETTINGS_KEY,
  SCHEMA_VERSION,
} from './settings.js';
export { initPwa } from './pwa.js';

import { settings } from './settings.js';

/**
 * Convenience initialiser. Returns the shared settings facade (already live the
 * moment this module is imported — this is just an explicit, readable hook for
 * main.js and a place to do any one-time wiring later).
 *
 * @returns the shared `settings` facade.
 */
export function initSettings() {
  return settings;
}

export { settings as default };
