/**
 * endMenu.js — world-space VR end-of-run panel (DEFEAT / VICTORY).
 *
 * One curved TRUE-3D panel (UIPanel) shown via the menuManager when the player
 * dies (defeat) or clears the final wave (victory). Displays run stats (wave +
 * kills) pulled from the meta systems and offers RETRY / MAIN MENU. Mirrors the
 * pause/shop menu pattern (setHotspots + onRedraw + invalidate).
 *
 *   import { createEndMenu } from './ui/endMenu.js';
 *   const end = createEndMenu({ onRetry: () => restartRun(), onMainMenu: () => menus.open('start') });
 *   menus.register('end', end);
 *   end.setEnd('defeat', { wave: 5, kills: 142 });  menus.open('end');
 *
 * Returns { panel, refresh(), setEnd(kind, stats), dispose() }.
 */

import { UIPanel } from './raycastUI.js';
import * as T from './menuTheme.js';

const W = 1100;
const H = 820;
const MARGIN = 70;

export function createEndMenu(opts = {}) {
  const panel = new UIPanel({ widthM: 1.05, heightM: 1.05 * H / W, canvasW: W, canvasH: H, radius: 2.0, name: 'vr-end' });
  const bw = W - MARGIN * 2;

  const R = {
    retry: { x: MARGIN, y: 540, w: bw, h: 120 },
    mainmenu: { x: MARGIN, y: 678, w: bw, h: 96 },
  };

  let kind = 'defeat';
  let stats = { wave: 1, kills: 0 };

  panel.setHotspots([
    { id: 'retry', ...R.retry, onClick: () => call(opts.onRetry) },
    { id: 'mainmenu', ...R.mainmenu, onClick: () => call(opts.onMainMenu) },
  ]);

  function redraw(ctx, { hoveredId }) {
    T.clearPanel(ctx, W, H);
    const victory = kind === 'victory';
    const titleColor = victory ? T.COLORS.gold : '#ff6a5a';
    T.drawText(ctx, victory ? 'VICTORY' : 'GAME OVER', W / 2, 150, { size: 96, color: titleColor, weight: 'bold', align: 'center' });
    T.drawText(ctx, victory ? 'The field is held. Dharma prevails.' : 'You have fallen on Kurukshetra.', W / 2, 250, { size: 34, color: T.COLORS.goldDim, italic: true, align: 'center' });

    T.drawText(ctx, 'WAVE REACHED', W / 2 - 230, 360, { size: 26, color: T.COLORS.goldDim, align: 'center' });
    T.drawText(ctx, String(stats.wave), W / 2 - 230, 420, { size: 64, color: T.COLORS.gold, weight: 'bold', align: 'center' });
    T.drawText(ctx, 'FOES SLAIN', W / 2 + 230, 360, { size: 26, color: T.COLORS.goldDim, align: 'center' });
    T.drawText(ctx, String(stats.kills), W / 2 + 230, 420, { size: 64, color: T.COLORS.gold, weight: 'bold', align: 'center' });

    T.drawButton(ctx, R.retry, { label: 'RETRY', state: hoveredId === 'retry' ? 'hover' : 'active' });
    T.drawButton(ctx, R.mainmenu, { label: 'MAIN MENU', state: hoveredId === 'mainmenu' ? 'hover' : 'normal' });
  }

  panel.onRedraw(redraw);
  panel.invalidate();

  function setEnd(k, s) { kind = (k === 'victory') ? 'victory' : 'defeat'; stats = Object.assign({ wave: 1, kills: 0 }, s || {}); panel.invalidate(); }
  function refresh() { panel.invalidate(); }
  function dispose() { panel.dispose(); }

  return { panel, refresh, setEnd, dispose };
}

function call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }

export default createEndMenu;
