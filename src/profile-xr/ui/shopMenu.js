/**
 * shopMenu.js — world-space VR "War Council" upgrade shop (replaces the flat game's
 * 2D between-waves shop overlay).
 *
 * A single curved TRUE-3D panel (UIPanel) that renders the headless progression's
 * perk view-models as a 2-column grid of perk cards. Point a controller at a card
 * and pull the trigger to buy it (progression.buyPerk(id)); the panel repaints with
 * the new level / cost / balance. A RETURN TO BATTLE button closes it.
 *
 *   import { createShopMenu } from './ui/shopMenu.js';
 *   const shop = createShopMenu({ progression, onClose: () => menus.close() });
 *   menus.register('shop', shop);   // registers shop.panel with the RaycastUI + group
 *   // open it between waves (after progression.onWaveCleared):
 *   //   menus.open('shop');  shop.refresh();
 *
 * Returns { panel, refresh(), dispose() }.
 */

import { UIPanel } from './raycastUI.js';
import * as T from './menuTheme.js';

const W = 1600;
const H = 1280;
const COLS = 2;
const GUTTER = 34;
const TOP = 210;        // grid top
const BOTTOM = 168;     // reserved for the RETURN button

export function createShopMenu({ progression, onClose } = {}) {
  const panel = new UIPanel({ widthM: 1.5, heightM: 1.5 * H / W, canvasW: W, canvasH: H, radius: 2.2, name: 'vr-shop' });

  // ---- static layout (rects are reused for drawing AND hit-testing) ----
  const perks = progression ? progression.perkViews() : [];
  const rows = Math.ceil(perks.length / COLS);
  const gridH = H - TOP - BOTTOM;
  const rowGap = 16;
  const rowH = Math.floor((gridH - rowGap * (rows - 1)) / rows);
  const cardW = Math.floor((W - GUTTER * (COLS + 1)) / COLS);

  const cards = perks.map((p, i) => {
    const col = i % COLS;
    const row = (i / COLS) | 0;
    return {
      id: p.id,
      x: GUTTER + col * (cardW + GUTTER),
      y: TOP + row * (rowH + rowGap),
      w: cardW,
      h: rowH,
    };
  });
  const returnRect = { x: W / 2 - 320, y: H - BOTTOM + 36, w: 640, h: 86 };

  function buildHotspots() {
    const views = progression ? progression.perkViews() : [];
    const byId = {};
    for (const v of views) byId[v.id] = v;
    const list = cards.map((c) => ({
      id: c.id, x: c.x, y: c.y, w: c.w, h: c.h,
      enabled: !!(byId[c.id] && !byId[c.id].maxed),
      onClick: () => { if (progression) { progression.buyPerk(c.id); refresh(); } },
    }));
    list.push({
      id: 'return', x: returnRect.x, y: returnRect.y, w: returnRect.w, h: returnRect.h,
      enabled: true, onClick: () => { if (typeof onClose === 'function') onClose(); },
    });
    panel.setHotspots(list);
  }

  function drawCard(ctx, rect, v, hovered) {
    const { x, y, w, h } = rect;
    // card body
    ctx.fillStyle = v.maxed ? 'rgba(60,40,10,0.6)' : (hovered ? 'rgba(120,80,5,0.45)' : T.COLORS.cardBg);
    T.roundRect(ctx, x, y, w, h, 14); ctx.fill();
    ctx.lineWidth = hovered ? 3 : 2;
    ctx.strokeStyle = v.maxed ? T.COLORS.gold : (hovered ? T.COLORS.gold : T.COLORS.lineDim);
    if (hovered) { ctx.shadowColor = 'rgba(255,180,80,0.5)'; ctx.shadowBlur = 14; }
    T.roundRect(ctx, x, y, w, h, 14); ctx.stroke();
    ctx.shadowBlur = 0;

    // icon
    const ic = Math.min(h - 28, 70);
    const icx = x + 18, icy = y + (h - ic) / 2;
    const ig = ctx.createRadialGradient(icx + ic * 0.4, icy + ic * 0.35, ic * 0.1, icx + ic / 2, icy + ic / 2, ic * 0.7);
    ig.addColorStop(0, 'rgba(184,134,11,0.55)'); ig.addColorStop(1, 'rgba(60,20,10,0.6)');
    ctx.fillStyle = ig; T.roundRect(ctx, icx, icy, ic, ic, 12); ctx.fill();
    ctx.strokeStyle = T.COLORS.line; ctx.lineWidth = 1.5; T.roundRect(ctx, icx, icy, ic, ic, 12); ctx.stroke();
    T.drawText(ctx, v.icon, icx + ic / 2, icy + ic / 2 + 2, { size: Math.round(ic * 0.5), color: T.COLORS.gold, align: 'center', weight: 'bold' });

    // texts
    const tx = icx + ic + 18;
    T.drawText(ctx, v.name, tx, y + 28, { size: 27, color: T.COLORS.gold, weight: 'bold' });
    const lvTxt = v.maxed ? 'MAX' : ('Lv ' + v.level + ' / ' + v.max);
    T.drawText(ctx, lvTxt, x + w - 18, y + 28, { size: 20, color: T.COLORS.goldDim, weight: 'bold', align: 'right' });

    // effect now -> next
    let eff;
    if (v.maxed) eff = v.effectNow + '   \u00b7  MAX';
    else if (v.level > 0) eff = v.effectNow + '   \u2192   ' + v.effectNext;
    else eff = v.effectNext + '  at Lv 1';
    T.drawText(ctx, eff, tx, y + 62, { size: 19, color: v.level > 0 ? T.COLORS.good : T.COLORS.goldSoft });

    // level dots
    const dotN = v.max;
    const dotW = Math.min(26, (w - (tx - x) - 230) / dotN - 5);
    let dx = tx;
    const dy = y + h - 28;
    for (let i = 0; i < dotN; i++) {
      ctx.fillStyle = i < v.level ? T.COLORS.gold : T.COLORS.slotBg;
      T.roundRect(ctx, dx, dy, dotW, 7, 3); ctx.fill();
      ctx.strokeStyle = T.COLORS.lineDim; ctx.lineWidth = 1; T.roundRect(ctx, dx, dy, dotW, 7, 3); ctx.stroke();
      dx += dotW + 5;
    }

    // buy pill (right, vertically centered)
    const pillW = 200, pillH = 56;
    const pillX = x + w - pillW - 16, pillY = y + h - pillH - 16;
    if (v.maxed) {
      T.drawButton(ctx, { x: pillX, y: pillY, w: pillW, h: pillH }, { label: 'MAXED', state: 'active' });
    } else {
      T.drawButton(ctx, { x: pillX, y: pillY, w: pillW, h: pillH },
        { label: '\u2756 ' + T.fmt(v.cost), state: v.affordable ? (hovered ? 'hover' : 'normal') : 'disabled' });
    }
  }

  function redraw(ctx, { hoveredId }) {
    T.clearPanel(ctx, W, H);
    T.drawTitle(ctx, 'WAR COUNCIL', W / 2, 84, 50);
    T.drawSubtitle(ctx, 'Spend Punya between battles to grow ever mightier', W / 2, 124, 22);

    const s = progression ? progression.summary() : { currency: 0, level: 1, xpFrac: 0, xp: 0, xpToNext: 0 };
    // balance row
    T.drawText(ctx, '\u2756 ' + T.fmt(s.currency) + ' Punya', GUTTER + 4, 168, { size: 30, color: T.COLORS.gold, weight: 'bold' });
    T.drawText(ctx, 'Level ' + s.level, W - GUTTER - 4, 168, { size: 24, color: T.COLORS.goldDim, weight: 'bold', align: 'right' });
    T.drawBar(ctx, GUTTER + 4, 184, W - GUTTER * 2 - 8, 10, s.xpFrac);

    const views = progression ? progression.perkViews() : [];
    for (let i = 0; i < cards.length; i++) {
      const v = views[i];
      if (!v) continue;
      drawCard(ctx, cards[i], v, hoveredId === cards[i].id);
    }

    T.drawButton(ctx, returnRect, { label: 'RETURN TO BATTLE', state: hoveredId === 'return' ? 'hover' : 'active' });
  }

  panel.onRedraw(redraw);
  buildHotspots();
  panel.invalidate();

  function refresh() { buildHotspots(); panel.invalidate(); }
  function dispose() { panel.dispose(); }

  return { panel, refresh, dispose };
}

export default createShopMenu;
