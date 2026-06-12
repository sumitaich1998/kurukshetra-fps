/**
 * menuTheme.js — shared canvas-2D drawing helpers + palette for the VR menus.
 *
 * The world-space menus (startMenu / pauseMenu / shopMenu) paint their CanvasTexture
 * with these helpers so they share the flat game's gold-on-maroon Georgia look
 * (see index.html / progression.js STYLE). Pure 2D canvas — imports nothing, no
 * THREE — and is only ever called in the browser (panels skip drawing headless).
 *
 * Convention: all rects are in CANVAS pixel space, which is exactly the space the
 * UIPanel hit-tests, so a button you DRAW at {x,y,w,h} and REGISTER as a hotspot at
 * the same {x,y,w,h} line up perfectly.
 */

export const COLORS = {
  gold: '#ffd76b',
  goldSoft: '#f5d089',
  goldDim: '#d4a55a',
  goldFaint: '#a07b45',
  ink: '#1a0a05',
  line: '#b8860b',
  lineDim: '#6b3a1a',
  good: '#9fe07a',
  bad: '#ff7a5a',
  cream: '#fff3d0',
  panelTop: 'rgba(62,24,13,0.93)',
  panelBot: 'rgba(20,8,4,0.96)',
  cardBg: 'rgba(40,16,8,0.92)',
  slotBg: '#240a05',
};

export const FONT = "'Georgia','Times New Roman',serif";

export function font(px, weight = '') { return `${weight ? weight + ' ' : ''}${px}px ${FONT}`; }

export function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w * 0.5, h * 0.5);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

/** Clear + paint the panel background (rounded card with a gold border). */
export function clearPanel(ctx, W, H) {
  ctx.clearRect(0, 0, W, H);
  const g = ctx.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, COLORS.panelTop);
  g.addColorStop(1, COLORS.panelBot);
  ctx.fillStyle = g;
  roundRect(ctx, 6, 6, W - 12, H - 12, 26);
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = COLORS.line;
  roundRect(ctx, 6, 6, W - 12, H - 12, 26);
  ctx.stroke();
}

export function drawTitle(ctx, text, cx, y, size = 44) {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = COLORS.gold;
  ctx.font = font(size, 'bold');
  ctx.shadowColor = 'rgba(255,180,80,0.45)';
  ctx.shadowBlur = 18;
  ctx.fillText(text, cx, y);
  ctx.shadowBlur = 0;
}

export function drawSubtitle(ctx, text, cx, y, size = 20) {
  ctx.textAlign = 'center';
  ctx.fillStyle = COLORS.goldDim;
  ctx.font = font(size, 'italic');
  ctx.fillText(text, cx, y);
}

/**
 * Draw a button. `state` is one of 'normal' | 'hover' | 'disabled' | 'active'.
 * rect = { x, y, w, h }.
 */
export function drawButton(ctx, rect, { label, sub, state = 'normal', align = 'center' } = {}) {
  const { x, y, w, h } = rect;
  const hover = state === 'hover';
  const disabled = state === 'disabled';
  const active = state === 'active';

  // fill
  if (active) {
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, '#d9a528');
    g.addColorStop(1, '#8b6508');
    ctx.fillStyle = g;
  } else if (disabled) {
    ctx.fillStyle = 'rgba(28,12,6,0.85)';
  } else if (hover) {
    const g = ctx.createLinearGradient(x, y, x, y + h);
    g.addColorStop(0, 'rgba(184,134,11,0.55)');
    g.addColorStop(1, 'rgba(120,80,5,0.5)');
    ctx.fillStyle = g;
  } else {
    ctx.fillStyle = COLORS.cardBg;
  }
  roundRect(ctx, x, y, w, h, 14);
  ctx.fill();

  // border (+ hover glow)
  ctx.lineWidth = hover || active ? 3 : 2;
  ctx.strokeStyle = disabled ? COLORS.lineDim : (hover || active ? COLORS.gold : COLORS.line);
  if (hover) { ctx.shadowColor = 'rgba(255,180,80,0.6)'; ctx.shadowBlur = 16; }
  roundRect(ctx, x, y, w, h, 14);
  ctx.stroke();
  ctx.shadowBlur = 0;

  // label
  const labelColor = disabled ? COLORS.goldFaint : (active ? COLORS.ink : COLORS.gold);
  ctx.fillStyle = labelColor;
  ctx.textBaseline = 'middle';
  const cx = align === 'left' ? x + 26 : x + w / 2;
  ctx.textAlign = align === 'left' ? 'left' : 'center';
  if (sub) {
    ctx.font = font(Math.round(h * 0.30), 'bold');
    ctx.fillText(label, cx, y + h * 0.36);
    ctx.fillStyle = disabled ? COLORS.goldFaint : (active ? 'rgba(26,10,5,0.85)' : COLORS.goldDim);
    ctx.font = font(Math.round(h * 0.20), 'italic');
    ctx.fillText(sub, cx, y + h * 0.70);
  } else {
    ctx.font = font(Math.round(h * 0.40), 'bold');
    ctx.fillText(label, cx, y + h / 2);
  }
  ctx.textAlign = 'left';
}

/** A small pill toggle (e.g. ON/OFF). rect = {x,y,w,h}. */
export function drawToggle(ctx, rect, { label, on, state = 'normal' } = {}) {
  const { x, y, w, h } = rect;
  drawButton(ctx, rect, { label: label + ':  ' + (on ? 'ON' : 'OFF'), state: on ? 'active' : (state === 'hover' ? 'hover' : 'normal') });
}

/** Horizontal progress / value bar. */
export function drawBar(ctx, x, y, w, h, frac, opts = {}) {
  const f = Math.max(0, Math.min(1, frac));
  ctx.fillStyle = opts.track || COLORS.slotBg;
  roundRect(ctx, x, y, w, h, h / 2);
  ctx.fill();
  if (f > 0) {
    const g = ctx.createLinearGradient(x, 0, x + w, 0);
    g.addColorStop(0, opts.from || COLORS.gold);
    g.addColorStop(1, opts.to || '#e67e22');
    ctx.fillStyle = g;
    roundRect(ctx, x, y, Math.max(h, w * f), h, h / 2);
    ctx.fill();
  }
  if (opts.border !== false) {
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = COLORS.lineDim;
    roundRect(ctx, x, y, w, h, h / 2);
    ctx.stroke();
  }
}

/** Draw a left-aligned label + right-aligned value row. */
export function drawRow(ctx, label, value, x, y, w, size = 22) {
  ctx.textBaseline = 'middle';
  ctx.font = font(size);
  ctx.textAlign = 'left';
  ctx.fillStyle = COLORS.goldDim;
  ctx.fillText(label, x, y);
  ctx.textAlign = 'right';
  ctx.fillStyle = COLORS.cream;
  ctx.font = font(size, 'bold');
  ctx.fillText(String(value), x + w, y);
  ctx.textAlign = 'left';
}

export function drawText(ctx, text, x, y, { size = 22, color = COLORS.goldSoft, weight = '', align = 'left', italic = false } = {}) {
  ctx.textAlign = align;
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color;
  ctx.font = font(size, (italic ? 'italic ' : '') + weight);
  ctx.fillText(text, x, y);
  ctx.textAlign = 'left';
}

/** Format a number with thousands separators. */
export function fmt(n) {
  n = Math.round(n);
  try { return n.toLocaleString('en-US'); } catch (e) { return String(n); }
}

export default { COLORS, FONT, font, roundRect, clearPanel, drawTitle, drawSubtitle, drawButton, drawToggle, drawBar, drawRow, drawText, fmt };
