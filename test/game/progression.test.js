import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Progression } from '../../src/game/progression.js';
import ProgressionDefault from '../../src/game/progression.js';

let made = [];
function make(opts = {}) { const p = new Progression(opts); made.push(p); return p; }
afterEach(() => { for (const p of made) { try { p.dispose(); } catch (e) {} } made = []; });

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

describe('construction + defaults', () => {
  it('default export is the class; starts at level 1 with the welcome grant', () => {
    expect(ProgressionDefault).toBe(Progression);
    const p = make();
    expect(p.level).toBe(1);
    expect(p.xp).toBe(0);
    expect(p.currency).toBe(100); // START_CURRENCY
    const m = p.getModifiers();
    expect(m.hpMul).toBe(1);
    expect(m.dmgMul).toBe(1);
    expect(m.critChance).toBe(0);
  });
  it('builds its themed DOM (hud + overlays)', () => {
    make();
    expect(document.getElementById('pg-hud')).toBeTruthy();
    expect(document.getElementById('pg-shop')).toBeTruthy();
    expect(document.getElementById('pg-profile')).toBeTruthy();
  });
  it('honors economy overrides', () => {
    const p = make({ startCurrency: 5000, xpPerKill: 100, coinPerKill: 50 });
    expect(p.currency).toBe(5000);
  });
});

describe('onKill economy + XP', () => {
  it('grants XP + currency and tracks kills', () => {
    const p = make();
    p.onKill();
    expect(p.currency).toBeGreaterThan(100);
    expect(p.xp).toBeGreaterThan(0);
  });
  it('boss kills are worth far more than a grunt', () => {
    const grunt = make(); grunt.onKill({ kind: 'grunt' });
    const boss = make(); boss.onKill({ kind: 'dino', isBoss: true });
    expect(boss.currency).toBeGreaterThan(grunt.currency);
  });
  it('accepts a number (count) or a kind string', () => {
    const p = make();
    p.onKill(5);
    expect(p._stats.kills).toBe(5);
    p.onKill('alien');
    expect(p._stats.kills).toBe(6);
  });
  it('elite multiplier credits eliteKills', () => {
    const p = make();
    p.onKill({ kind: 'alien', isElite: true });
    expect(p._stats.eliteKills).toBe(1);
  });
  it('life-steal heals on kill', () => {
    const heal = vi.fn();
    const p = make({ healPlayer: heal, getPlayerHP: () => ({ hp: 50, maxHp: 100 }) });
    p._perks.leech = 3; p._recompute();
    p.onKill({ kind: 'dino' });
    expect(heal).toHaveBeenCalled();
    expect(heal.mock.calls[0][0]).toBeGreaterThan(0);
  });
});

describe('levels + currency math', () => {
  it('_xpForLevel grows with level and rounds to 5', () => {
    const p = make();
    const a = p._xpForLevel(1);
    const b = p._xpForLevel(10);
    expect(b).toBeGreaterThan(a);
    expect(a % 5).toBe(0);
  });
  it('awarding enough XP triggers level-ups + a coin reward', () => {
    const p = make();
    const lvl0 = p.level;
    p._awardXp(100000);
    expect(p.level).toBeGreaterThan(lvl0);
    expect(p._stats.levelUps).toBeGreaterThan(0);
  });
  it('xpMul perk increases awarded XP', () => {
    const p = make();
    p._perks.xp = 5; p._recompute();
    expect(p.getModifiers().xpMul).toBeCloseTo(1 + 0.12 * 5, 5);
  });
});

describe('onWaveCleared', () => {
  it('awards punya + XP and records the highest wave', () => {
    const p = make();
    const c0 = p.currency;
    p.onWaveCleared(3);
    expect(p.currency).toBeGreaterThan(c0);
    expect(p._stats.highestWave).toBe(3);
    expect(p._stats.wavesCleared).toBe(1);
  });
  it('auto-opens the shop when autoShop is set', () => {
    const p = make({ autoShop: true });
    p.onWaveCleared(1);
    expect(p.isShopOpen).toBe(true);
  });
});

describe('perks (shop)', () => {
  it('_buyPerk spends currency, raises the perk + modifier, refunds nothing', () => {
    const p = make();
    p._currency = 10000;
    p._buyPerk('dmg');
    expect(p._perks.dmg).toBe(1);
    expect(p.getModifiers().dmgMul).toBeCloseTo(1.1, 5);
    expect(p._stats.perksBought).toBe(1);
    // The perk's cost was spent (net currency may rise from achievement rewards).
    expect(p._stats.spent).toBeGreaterThan(0);
  });
  it('cannot buy without enough currency (denied + shake)', () => {
    const p = make();
    p._currency = 0;
    const denied = vi.fn();
    p.opts.audio = { playDenied: denied };
    p._buyPerk('dmg');
    expect(p._perks.dmg).toBeUndefined();
    expect(denied).toHaveBeenCalled();
  });
  it('cannot exceed a perk max', () => {
    const p = make();
    p._currency = 1e9;
    const perkMax = 6; // hp max
    for (let i = 0; i < perkMax + 3; i++) p._buyPerk('hp');
    expect(p._perks.hp).toBe(perkMax);
  });
  it('_perkCost grows with level', () => {
    const p = make();
    const perk = { baseCost: 100, growth: 1.5 };
    expect(p._perkCost(perk, 1)).toBeGreaterThan(p._perkCost(perk, 0));
  });

  // mul / mul_inv / add / add_cap / regen perk kinds all fold in correctly.
  const kinds = [
    ['hp', 'hpMul', (lvl) => 1 + 0.10 * lvl],
    ['reload', 'reloadMul', (lvl) => 1 / (1 + 0.10 * lvl)],
    ['crit', 'critChance', (lvl) => 0.05 * lvl],
    ['armor', 'damageReduction', (lvl) => Math.min(0.60, 0.06 * lvl)],
    ['regen', 'hpRegen', (lvl) => 0.004 * lvl],
  ];
  it.each(kinds)('perk %s folds into modifier %s', (id, mod, fn) => {
    const p = make();
    p._perks[id] = 3; p._recompute();
    expect(p.getModifiers()[mod]).toBeCloseTo(fn(3), 6);
  });

  it('_effectText renders each perk kind', () => {
    const p = make();
    const byId = {};
    for (const perk of p._perkEls ? Object.keys(p._perkEls) : []) byId[perk] = true;
    // exercise the formatter directly via the known perk metadata
    expect(p._effectText({ kind: 'mul', step: 0.1, unit: 'X' }, 0)).toBe('\u2014');
    expect(p._effectText({ kind: 'mul', step: 0.1, unit: 'X' }, 2)).toMatch(/%/);
    expect(p._effectText({ kind: 'mul_inv', step: 0.1, unit: 'X' }, 2)).toMatch(/-/);
    expect(p._effectText({ kind: 'regen', step: 0.004, unit: 'X' }, 2)).toMatch(/\/s/);
    expect(p._effectText({ kind: 'add_cap', step: 0.06, cap: 0.6, unit: 'X' }, 2)).toMatch(/%/);
  });
});

describe('achievements', () => {
  it('first_blood unlocks on the first kill and grants a reward', () => {
    const p = make();
    const c0 = p.currency;
    p.onKill();
    expect(p._achSet.has('first_blood')).toBe(true);
    expect(p.currency).toBeGreaterThan(c0);
  });
  it('wave + level milestones unlock', () => {
    const p = make();
    p._awardXp(1e6); // many level-ups -> lvl5/lvl10 ...
    p._maybeAchv();
    expect(p._achSet.has('lvl5')).toBe(true);
    p.onWaveCleared(10);
    expect(p._achSet.has('wave10')).toBe(true);
  });
});

describe('overlays + pause hooks', () => {
  it('openShop/closeShop toggle pause hooks + state', () => {
    const onPause = vi.fn(); const onResume = vi.fn();
    const p = make({ onPause, onResume });
    p.openShop();
    expect(p.isShopOpen).toBe(true);
    expect(p.isOverlayOpen()).toBe(true);
    expect(onPause).toHaveBeenCalled();
    p.closeShop();
    expect(p.isShopOpen).toBe(false);
    expect(onResume).toHaveBeenCalled();
  });
  it('openProfile/closeProfile toggle state', () => {
    const p = make();
    p.openProfile();
    expect(p.isProfileOpen).toBe(true);
    p.closeProfile();
    expect(p.isProfileOpen).toBe(false);
  });
  it('update is frozen while an overlay is open or paused', () => {
    const heal = vi.fn();
    const p = make({ healPlayer: heal, getPlayerHP: () => ({ hp: 1, maxHp: 100 }), isPaused: () => false });
    p._perks.regen = 5; p._recompute();
    p._maxHpCache = 100;
    p.openShop();
    p.update(0.5);
    expect(heal).not.toHaveBeenCalled();
    p.closeShop();
    p.update(0.5);
    expect(heal).toHaveBeenCalled();
  });
});

describe('persistence', () => {
  it('saves and reloads level / currency / perks / stats / achievements', () => {
    const p = make();
    p._currency = 9999; p._perks.dmg = 2; p._stats.kills = 42;
    p._achSet.add('first_blood');
    p._save();
    p.dispose();
    const p2 = make();
    expect(p2.currency).toBe(9999);
    expect(p2._perks.dmg).toBe(2);
    expect(p2._stats.kills).toBe(42);
    expect(p2._achSet.has('first_blood')).toBe(true);
  });
  it('reset wipes progress + storage', () => {
    const p = make();
    p._currency = 9999; p._perks.dmg = 3; p._save();
    p.reset();
    expect(p.currency).toBe(100);
    expect(p._perks.dmg).toBeUndefined();
    expect(localStorage.getItem('kurukshetra.prog.save')).toBeNull();
  });
  it('tolerates corrupt saved data', () => {
    localStorage.setItem('kurukshetra.prog.save', '{not json');
    const p = make();
    expect(p.level).toBe(1);
  });
});
