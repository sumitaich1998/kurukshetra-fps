import { describe, it, expect } from 'vitest';
import {
  COLORS, FONT, font, roundRect, clearPanel, drawTitle, drawSubtitle,
  drawButton, drawToggle, drawBar, drawRow, drawText, fmt,
} from '../../src/profile-xr/ui/menuTheme.js';
import theme from '../../src/profile-xr/ui/menuTheme.js';

function ctx() {
  const c = document.createElement('canvas');
  c.width = 600; c.height = 400;
  return c.getContext('2d');
}

describe('menuTheme palette + helpers', () => {
  it('COLORS + FONT + font()', () => {
    expect(COLORS.gold).toBe('#ffd76b');
    expect(FONT).toContain('Georgia');
    expect(font(20)).toBe("20px 'Georgia','Times New Roman',serif");
    expect(font(20, 'bold')).toBe("bold 20px 'Georgia','Times New Roman',serif");
    expect(theme.COLORS).toBe(COLORS);
  });
  it('fmt formats with thousands separators', () => {
    expect(fmt(1234567)).toBe('1,234,567');
    expect(fmt(5.7)).toBe('6');
  });
  it('every draw helper paints to a 2D context without throwing', () => {
    const c = ctx();
    expect(() => {
      roundRect(c, 10, 10, 100, 50, 8);
      clearPanel(c, 600, 400);
      drawTitle(c, 'KURUKSHETRA', 300, 60);
      drawSubtitle(c, 'subtitle', 300, 90);
      drawButton(c, { x: 20, y: 120, w: 200, h: 56 }, { label: 'PLAY', state: 'normal' });
      drawButton(c, { x: 20, y: 120, w: 200, h: 56 }, { label: 'PLAY', sub: 'go', state: 'hover', align: 'left' });
      drawButton(c, { x: 20, y: 120, w: 200, h: 56 }, { label: 'X', state: 'disabled' });
      drawButton(c, { x: 20, y: 120, w: 200, h: 56 }, { label: 'X', state: 'active' });
      drawToggle(c, { x: 20, y: 200, w: 200, h: 40 }, { label: 'Haptics', on: true });
      drawToggle(c, { x: 20, y: 200, w: 200, h: 40 }, { label: 'Haptics', on: false, state: 'hover' });
      drawBar(c, 20, 260, 200, 12, 0.5);
      drawBar(c, 20, 260, 200, 12, 0, { border: false });
      drawRow(c, 'Score', 999, 20, 300, 200);
      drawText(c, 'hello', 20, 340, { size: 18, italic: true, align: 'center', weight: 'bold' });
    }).not.toThrow();
  });
});
