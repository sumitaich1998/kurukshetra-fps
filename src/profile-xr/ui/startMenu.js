/**
 * startMenu.js — world-space VR start / map-select / difficulty / mode menu
 * (replaces the flat game's 2D start screen + map / difficulty / mode choosers).
 *
 * One curved TRUE-3D panel with three rows of selectable buttons (battlefield,
 * path/difficulty, mode) and a big ENTER THE BATTLE button. Selection state is
 * highlighted; choices are reported through callbacks so main.js can swap the world
 * (map), tune difficulty (DifficultyManager.setDifficulty) and set the mode.
 *
 *   import { createStartMenu } from './ui/startMenu.js';
 *   const start = createStartMenu({
 *     difficulties: diff.listDifficulties(),
 *     modes: diff.listModes(),
 *     selected: { map: 'kurukshetra', difficulty: diff.difficulty.id, mode: diff.mode.id },
 *     onSelectMap:        (id) => saveMapAndReloadWorld(id),  // main swaps the world for this map
 *     onSelectDifficulty: (id) => diff.setDifficulty(id),
 *     onSelectMode:       (id) => diff.setMode(id),
 *     onStart:            ()   => { menus.close(); waves.start(); },
 *   });
 *   menus.register('start', start);  menus.open('start');
 *
 * Returns { panel, refresh(), setSelected(sel), dispose() }.
 */

import { UIPanel } from './raycastUI.js';
import * as T from './menuTheme.js';

const W = 1600;
const H = 1120;

// kurukshetra-fps VR ships the THREE hardcoded battlefields only. The Custom
// (real-world OSM) map from the vrx fork is intentionally NOT ported here, so it
// is dropped from the VR start-menu map list (see src/xr.js — no custom branch).
const DEFAULT_MAPS = [
  { id: 'kurukshetra', label: 'Kurukshetra', desc: 'The dharma field' },
  { id: 'mumbai',      label: 'Mumbai',      desc: 'Hold Marine Drive' },
  { id: 'svnit',       label: 'SVNIT',       desc: 'Defend the campus' },
];

export function createStartMenu(opts = {}) {
  const maps = opts.maps || DEFAULT_MAPS;
  const difficulties = opts.difficulties || [];
  const modes = opts.modes || [];
  const sel = Object.assign({ map: maps[0] && maps[0].id, difficulty: null, mode: null }, opts.selected || {});

  const panel = new UIPanel({ widthM: 1.5, heightM: 1.5 * H / W, canvasW: W, canvasH: H, radius: 2.3, name: 'vr-start' });

  const MARGIN = 44;
  const rowW = W - MARGIN * 2;

  function rowRects(count, y, h) {
    const gut = 20;
    const bw = Math.floor((rowW - gut * (count - 1)) / count);
    const out = [];
    for (let i = 0; i < count; i++) out.push({ x: MARGIN + i * (bw + gut), y, w: bw, h });
    return out;
  }

  // Vertical layout cursor.
  const btnH = 116;
  let y = 196;
  const yMapLbl = y - 20; const mapRects = rowRects(maps.length, y, btnH); y += btnH + 52;
  const yDiffLbl = y - 20; const diffRects = rowRects(Math.max(1, difficulties.length), y, btnH); y += btnH + 52;
  const yModeLbl = y - 20; const modeRects = rowRects(Math.max(1, modes.length), y, btnH); y += btnH + 40;
  const startRect = { x: W / 2 - 380, y: H - 130, w: 760, h: 96 };

  function buildHotspots() {
    const list = [];
    maps.forEach((m, i) => list.push({ id: 'map:' + m.id, ...mapRects[i], onClick: () => { sel.map = m.id; call(opts.onSelectMap, m.id); refresh(); } }));
    difficulties.forEach((d, i) => list.push({ id: 'diff:' + d.id, ...diffRects[i], onClick: () => { sel.difficulty = d.id; call(opts.onSelectDifficulty, d.id); refresh(); } }));
    modes.forEach((m, i) => list.push({ id: 'mode:' + m.id, ...modeRects[i], onClick: () => { sel.mode = m.id; call(opts.onSelectMode, m.id); refresh(); } }));
    list.push({ id: 'start', ...startRect, onClick: () => call(opts.onStart) });
    panel.setHotspots(list);
  }

  function drawChoiceRow(ctx, label, lblY, items, rects, selectedId, hoveredId, prefix) {
    T.drawText(ctx, label, MARGIN + 4, lblY, { size: 22, color: T.COLORS.goldDim, weight: 'bold' });
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const id = prefix + ':' + it.id;
      const state = it.id === selectedId ? 'active' : (hoveredId === id ? 'hover' : 'normal');
      T.drawButton(ctx, rects[i], { label: it.label, sub: it.desc || it.hpLabel || '', state });
    }
  }

  function redraw(ctx, { hoveredId }) {
    T.clearPanel(ctx, W, H);
    T.drawTitle(ctx, 'KURUKSHETRA', W / 2, 96, 60);
    T.drawSubtitle(ctx, 'Dharmakshetra \u2014 choose your battlefield, path and mode', W / 2, 142, 22);

    drawChoiceRow(ctx, 'BATTLEFIELD', yMapLbl, maps, mapRects, sel.map, hoveredId, 'map');
    drawChoiceRow(ctx, 'PATH', yDiffLbl, difficulties, diffRects, sel.difficulty, hoveredId, 'diff');
    drawChoiceRow(ctx, 'MODE', yModeLbl, modes, modeRects, sel.mode, hoveredId, 'mode');

    T.drawButton(ctx, startRect, { label: 'ENTER THE BATTLE', state: hoveredId === 'start' ? 'hover' : 'active' });
  }

  panel.onRedraw(redraw);
  buildHotspots();
  panel.invalidate();

  function refresh() { panel.invalidate(); }
  function setSelected(next) { Object.assign(sel, next || {}); refresh(); }
  function dispose() { panel.dispose(); }

  return { panel, refresh, setSelected, dispose };
}

function call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }

export default createStartMenu;
