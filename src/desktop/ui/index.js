/**
 * desktop/ui/index.js — barrel for the desktop UI lane (stream "b").
 *
 * One import surface for main.js so the orchestrator can pull the whole
 * mouse-native UI from a single path. Every module is self-contained (builds its
 * own scoped DOM + injected style) and reaches other lanes only through injected
 * adapters/callbacks — see each module's top-of-file INTEGRATION notes.
 *
 *   import {
 *     setupMainMenu, setupPauseMenu, setupSettingsMenu,
 *     setupCrosshair, setupDesktopHud, setupPointerLockPrompt,
 *   } from './desktop/ui/index.js';
 *
 * Recommended wiring order (all OPTIONAL; each works standalone):
 *   1. const settings = setupSettingsMenu({ graphics, audio, input, store });
 *   2. const mainMenu = setupMainMenu({ replaceLegacyStartScreen: true,
 *        onOpenSettings: () => settings.open(), onStart: ({map,difficulty}) => startGame() });
 *   3. const pause    = setupPauseMenu({ onResume: () => gameDirector.resume(),
 *        onOpenSettings: () => settings.open(), onRestart: () => location.reload(),
 *        onQuit: () => location.reload(), hideDirectorPauseSelector: '#gd-pause' });
 *      // open/close `pause` from the GameDirector onPause/onResume hooks.
 *   4. const cross    = setupCrosshair({ shouldShow: () => started && !player.dead && !gameOverlayPaused() });
 *   5. const hud      = setupDesktopHud({ onOpenSettings: () => settings.open('controls') });
 *   6. setupPointerLockPrompt({ canvas, controller, shouldShow, onEngage });
 *
 * The shared persistence keys + canonical action list are re-exported so the
 * integrator (and the input/persistence lanes) can agree on the same contracts.
 */
export { setupMainMenu } from './mainMenu.js';
export { setupPauseMenu } from './pauseMenu.js';
export { setupSettingsMenu } from './settingsMenu.js';
export { setupCrosshair } from './crosshair.js';
export { setupDesktopHud } from './hud.js';
export { setupPointerLockPrompt } from './pointerLock.js';

export {
  KEYS, DEFAULT_ACTIONS, ACTION_GROUPS, codeLabel, clamp, createDefaultStore,
} from './_shared.js';
