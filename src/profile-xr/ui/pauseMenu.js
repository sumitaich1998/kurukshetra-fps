/**
 * pauseMenu.js — world-space VR pause menu (replaces the flat game's 2D pause modal).
 *
 * One curved TRUE-3D panel: RESUME / RESTART / MAIN MENU plus a small settings block
 * (Haptics toggle, and Difficulty / Mode cyclers that reuse DifficultyManager). All
 * actions are callbacks; the current difficulty / mode / haptics labels are pulled
 * live via getStatus() so the panel always reflects the real state.
 *
 *   import { createPauseMenu } from './ui/pauseMenu.js';
 *   const pause = createPauseMenu({
 *     onResume:     () => menus.close(),
 *     onRestart:    () => location.reload(),
 *     onMainMenu:   () => menus.open('start'),
 *     onToggleHaptics: (on) => { hapticsEnabled = on; },
 *     onCycleDifficulty: () => diff.setDifficulty(nextDifficultyId()),
 *     onCycleMode:       () => diff.setMode(nextModeId()),
 *     getStatus: () => ({ difficulty: diff.difficulty.label, mode: diff.mode.label, haptics: hapticsEnabled }),
 *   });
 *   menus.register('pause', pause);  // toggle with the menu button: menus.toggle('pause')
 *
 * Returns { panel, refresh(), dispose() }.
 */

import { UIPanel } from './raycastUI.js';
import * as T from './menuTheme.js';

const W = 1100;
const H = 880;
const MARGIN = 64;

export function createPauseMenu(opts = {}) {
  const panel = new UIPanel({ widthM: 1.05, heightM: 1.05 * H / W, canvasW: W, canvasH: H, radius: 2.0, name: 'vr-pause' });
  const bw = W - MARGIN * 2;

  const R = {
    resume:   { x: MARGIN, y: 150, w: bw, h: 120 },
    restart:  { x: MARGIN, y: 292, w: bw, h: 92 },
    mainmenu: { x: MARGIN, y: 396, w: bw, h: 92 },
    haptics:  { x: MARGIN, y: 560, w: bw, h: 82 },
    diff:     { x: MARGIN, y: 654, w: (bw - 20) / 2, h: 82 },
    mode:     { x: MARGIN + (bw - 20) / 2 + 20, y: 654, w: (bw - 20) / 2, h: 82 },
  };

  function buildHotspots() {
    panel.setHotspots([
      { id: 'resume', ...R.resume, onClick: () => call(opts.onResume) },
      { id: 'restart', ...R.restart, onClick: () => call(opts.onRestart) },
      { id: 'mainmenu', ...R.mainmenu, onClick: () => call(opts.onMainMenu) },
      { id: 'haptics', ...R.haptics, onClick: () => { const st = status(); call(opts.onToggleHaptics, !st.haptics); refresh(); } },
      { id: 'diff', ...R.diff, onClick: () => { call(opts.onCycleDifficulty); refresh(); } },
      { id: 'mode', ...R.mode, onClick: () => { call(opts.onCycleMode); refresh(); } },
    ]);
  }

  function status() {
    if (typeof opts.getStatus === 'function') { try { return opts.getStatus() || {}; } catch (e) { /* noop */ } }
    return {};
  }

  function redraw(ctx, { hoveredId }) {
    const st = status();
    T.clearPanel(ctx, W, H);
    T.drawTitle(ctx, 'PAUSED', W / 2, 104, 54);

    T.drawButton(ctx, R.resume, { label: 'RESUME', state: hoveredId === 'resume' ? 'hover' : 'active' });
    T.drawButton(ctx, R.restart, { label: 'RESTART', state: hoveredId === 'restart' ? 'hover' : 'normal' });
    T.drawButton(ctx, R.mainmenu, { label: 'MAIN MENU', state: hoveredId === 'mainmenu' ? 'hover' : 'normal' });

    T.drawText(ctx, 'SETTINGS', MARGIN + 4, 528, { size: 22, color: T.COLORS.goldDim, weight: 'bold' });
    T.drawToggle(ctx, R.haptics, { label: 'Haptics', on: !!st.haptics, state: hoveredId === 'haptics' ? 'hover' : 'normal' });
    T.drawButton(ctx, R.diff, { label: st.difficulty ? ('Path: ' + st.difficulty) : 'Path', sub: 'tap to change', state: hoveredId === 'diff' ? 'hover' : 'normal' });
    T.drawButton(ctx, R.mode, { label: st.mode ? ('Mode: ' + st.mode) : 'Mode', sub: 'tap to change', state: hoveredId === 'mode' ? 'hover' : 'normal' });
  }

  panel.onRedraw(redraw);
  buildHotspots();
  panel.invalidate();

  function refresh() { panel.invalidate(); }
  function dispose() { panel.dispose(); }

  return { panel, refresh, dispose };
}

function call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }

export default createPauseMenu;
