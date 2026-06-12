/**
 * progression.js — HEADLESS progression + economy + perks core for Kurukshetra VR.
 *
 * A faithful port of the flat game's src/game/progression.js with ALL DOM stripped
 * out. The flat module owned its own `pg-` HUD / shop / profile overlays; in VR
 * those 2D screens are replaced by world-space 3D panels (see src/ui/shopMenu.js),
 * so this module is now pure logic + state + persistence. It imports NOTHING and
 * every cross-system effect arrives through `opts` (null-guarded), so it is robust
 * if a sibling worker (combat / enemies) has not landed yet and is fully testable
 * in Node (no document / window / WebGL required).
 *
 * WHAT IT OWNS
 *   - XP from kills (scaled by enemy kind / elite / boss) -> account level-ups.
 *   - A currency ("Punya") earned from kills, wave clears and level-ups.
 *   - Multi-tier PERKS bought with Punya -> a cached modifier object the live game
 *     applies (hpMul, dmgMul, fireRateMul, reloadMul, speedMul, ammoMul,
 *     pickupRadiusMul, xpMul, abilityCdMul, critChance, lifeSteal, damageReduction,
 *     hpRegen, coinMul). Defaults are all neutral.
 *   - ACHIEVEMENTS + lifetime STATS.
 *   - localStorage persistence under a private "kurukshetra.prog.save" key.
 *
 * PUBLIC API
 *   new Progression(opts)
 *   update(dt)                       allocation-free: passive regen + playtime accrual.
 *   onKill(info)                     info = { kind, isBoss, isElite, count } | number | kindString
 *   onWaveCleared(n)                 award wave-clear Punya + XP; returns { wave, coin, xp }
 *   getModifiers()                   -> the stable cached modifier object (never reallocated)
 *   buyPerk(id)                      -> { ok, reason?, id, level, cost } (reason: 'maxed' | 'poor')
 *   perkViews()                      -> [{ id,name,icon,sub,unit,level,max,maxed,cost,affordable,
 *                                        effectNow,effectNext }]  (drives the VR shop panel)
 *   summary()                        -> { level, xp, xpToNext, xpFrac, currency, coinGlyph }
 *   profileView()                    -> { level, currency, xp, xpToNext, stats[], achievements[] }
 *   reset()                          wipe progress (+ our localStorage key)
 *   save() / load()                  manual persistence (auto-saved on events too)
 *   dispose()                        stop timers (no DOM to tear down)
 *   getters: level, currency, xp, xpToNext
 *
 * opts = {
 *   isPaused() -> bool,              // external pause freezes update() (regen/playtime)
 *   isPlayerAlive() -> bool,         // gates passive regen / life-steal
 *   healPlayer(n),                   // used by life-steal + regen
 *   getPlayerHP() -> { hp, maxHp },  // scales life-steal/regen + stats
 *   getWave() -> n,                  // optional wave fallback for onWaveCleared()
 *   onModifiersChanged(mods),        // re-apply perks to weapon/player (also fired once on load)
 *   onChange(summary),               // level/xp/currency/perks changed -> refresh HUD + shop
 *   onLevelUp({ level, reward }),    // show a level-up banner
 *   onAchievement({ id, name, desc, reward }),  // show an achievement toast
 *   onWaveCleared({ wave, coin, xp }),          // show a wave-reward toast
 *   audio,                           // guarded: playLevelUp?() playBuy?() playAchievement?() playDenied?()
 *   xpPerKill, coinPerKill, startCurrency,      // optional economy overrides
 * }
 *
 * ── INTEGRATION (main.js — owned by another worker; do NOT edit from this lane) ──
 *   import { Progression } from './systems/progression.js';
 *   const progression = new Progression({
 *     isPaused: () => menus.isModalOpen(),         // freeze regen while a menu is up
 *     isPlayerAlive: () => !playerState.dead,
 *     healPlayer: (n) => { playerState.hp = Math.min(playerState.maxHp, playerState.hp + n); },
 *     getPlayerHP: () => ({ hp: playerState.hp, maxHp: playerState.maxHp }),
 *     onModifiersChanged: (m) => applyMods(m),     // weapon.setStatMultipliers + player.maxHp + moveSpeed
 *     onChange: (s) => { hud.set({ level: s.level }); shopMenu.refresh(); },
 *     onLevelUp: ({ level }) => menus.banner('LEVEL ' + level),
 *     audio,
 *   });
 *   // hot path, every frame:  progression.update(dt);
 *   // when an enemy dies (combat/enemy worker emits this — feed it the SAME shape):
 *   //   progression.onKill({ kind:'dino'|'alien'|'robot'|'warrior'|'ship', isBoss, isElite, count });
 *   // when a wave is fully cleared (from waves.js onWaveCleared):
 *   //   progression.onWaveCleared(clearedWaveNumber);
 *   // the VR shop reads perkViews()/summary() and calls buyPerk(id) on trigger-click.
 */

// ----------------------------------------------------------------- persistence
const LS_SAVE = 'kurukshetra.prog.save';
const SAVE_VERSION = 1;
const SAVE_THROTTLE_MS = 1200; // min gap between localStorage writes from kill spam

// ----------------------------------------------------------------- economy tuning
export const COIN_GLYPH = '\u2756';     // ❖  Punya marker
const START_CURRENCY = 100;
const XP_PER_KILL = 12;
const COIN_PER_KILL = 6;
const BOSS_MUL = 6.0;
const ELITE_MUL = 2.5;
const KIND_MUL = {
  dino: 1.0, alien: 1.0, robot: 1.0, grunt: 0.9, ship: 1.6,
  warrior: 1.0, elite: ELITE_MUL, boss: BOSS_MUL,
};
const WAVE_COIN_BASE = 60, WAVE_COIN_SCALE = 22;
const WAVE_XP_BASE = 40, WAVE_XP_SCALE = 18;
const LEVELUP_COIN_BASE = 80, LEVELUP_COIN_SCALE = 14;
const BASE_XP = 80, XP_CURVE = 1.32;
const ACHV_REWARD = 150;
const LEECH_FRAC = 0.05;

// ----------------------------------------------------------------- perks
// Each perk maps to exactly one modifier field. `kind` decides how step*level
// becomes the modifier value:
//   'mul'      -> field = 1 + step*level
//   'mul_inv'  -> field = 1 / (1 + step*level)   (faster reload / cooldown)
//   'add'      -> field = step*level             (crit chance / life-steal)
//   'add_cap'  -> field = min(cap, step*level)   (damage reduction)
//   'regen'    -> field = step*level             (fraction of max HP per second)
export const PERKS = [
  { id: 'hp',     name: 'Vitality',      icon: '\u2719', sub: 'Greater Prana (max HP)',         unit: 'Max HP',           max: 6, baseCost: 120, growth: 1.55, step: 0.10, kind: 'mul',     mod: 'hpMul' },
  { id: 'dmg',    name: 'Astra Might',   icon: '\u2694', sub: 'Sharper, deadlier strikes',      unit: 'Damage',           max: 8, baseCost: 140, growth: 1.50, step: 0.10, kind: 'mul',     mod: 'dmgMul' },
  { id: 'fire',   name: 'Rapid Volley',  icon: '\u27B9', sub: 'Faster rate of fire',            unit: 'Fire Rate',        max: 6, baseCost: 160, growth: 1.55, step: 0.08, kind: 'mul',     mod: 'fireRateMul' },
  { id: 'reload', name: 'Swift Hands',   icon: '\u21BB', sub: 'Quicker reloads',                unit: 'Reload Time',      max: 5, baseCost: 130, growth: 1.50, step: 0.10, kind: 'mul_inv', mod: 'reloadMul' },
  { id: 'speed',  name: 'Fleet of Foot', icon: '\u00BB', sub: 'Increased movement speed',       unit: 'Move Speed',       max: 5, baseCost: 150, growth: 1.50, step: 0.07, kind: 'mul',     mod: 'speedMul' },
  { id: 'ammo',   name: 'Deep Quiver',   icon: '\u25C8', sub: 'Larger magazine & reserves',     unit: 'Ammo',             max: 6, baseCost: 110, growth: 1.50, step: 0.12, kind: 'mul',     mod: 'ammoMul' },
  { id: 'pickup', name: 'Lodestone',     icon: '\u25CE', sub: 'Wider pickup radius',            unit: 'Pickup Range',     max: 4, baseCost: 90,  growth: 1.50, step: 0.18, kind: 'mul',     mod: 'pickupRadiusMul' },
  { id: 'xp',     name: 'Wisdom',        icon: '\u2756', sub: 'More XP from every kill',        unit: 'XP',               max: 5, baseCost: 130, growth: 1.55, step: 0.12, kind: 'mul',     mod: 'xpMul' },
  { id: 'cd',     name: 'Inner Focus',   icon: '\u2726', sub: 'Faster ability cooldown',        unit: 'Ability Cooldown', max: 5, baseCost: 170, growth: 1.55, step: 0.10, kind: 'mul_inv', mod: 'abilityCdMul' },
  { id: 'crit',   name: 'Eagle Eye',     icon: '\u2718', sub: 'Chance to strike critically',    unit: 'Crit Chance',      max: 6, baseCost: 180, growth: 1.50, step: 0.05, kind: 'add',     mod: 'critChance' },
  { id: 'leech',  name: 'Soul Siphon',   icon: '\u2767', sub: 'Heal on each kill (life-steal)', unit: 'Life-Steal',       max: 5, baseCost: 200, growth: 1.60, step: 0.04, kind: 'add',     mod: 'lifeSteal' },
  { id: 'armor',  name: 'Kavacha',       icon: '\u25C6', sub: 'Reduce incoming damage',         unit: 'Damage Reduction', max: 5, baseCost: 190, growth: 1.60, step: 0.06, kind: 'add_cap', mod: 'damageReduction', cap: 0.60 },
  { id: 'regen',  name: 'Sanjivani',     icon: '\u271A', sub: 'Regenerate HP over time',        unit: 'HP',               max: 5, baseCost: 160, growth: 1.55, step: 0.004, kind: 'regen',  mod: 'hpRegen' },
  { id: 'coin',   name: 'Fortune',       icon: '\u2748', sub: 'Earn more Punya',                unit: 'Punya',            max: 5, baseCost: 140, growth: 1.50, step: 0.12, kind: 'mul',     mod: 'coinMul' },
];
const PERK_BY_ID = {};
for (let i = 0; i < PERKS.length; i++) PERK_BY_ID[PERKS[i].id] = PERKS[i];

// ----------------------------------------------------------------- achievements
export const ACHIEVEMENTS = [
  { id: 'first_blood', name: 'First Blood',           desc: 'Defeat your first foe',      test: (s) => s.kills >= 1 },
  { id: 'centurion',   name: 'Centurion',             desc: 'Defeat 100 foes',            test: (s) => s.kills >= 100 },
  { id: 'slayer',      name: 'Slayer',                desc: 'Defeat 500 foes',            test: (s) => s.kills >= 500 },
  { id: 'myriad',      name: 'Myriad',                desc: 'Defeat 1,000 foes',          test: (s) => s.kills >= 1000 },
  { id: 'legend',      name: 'Legend of Kurukshetra', desc: 'Defeat 5,000 foes',          test: (s) => s.kills >= 5000 },
  { id: 'boss1',       name: 'Giant Slayer',          desc: 'Defeat a boss',              test: (s) => s.bossKills >= 1 },
  { id: 'boss10',      name: 'Bane of Tyrants',       desc: 'Defeat 10 bosses',           test: (s) => s.bossKills >= 10 },
  { id: 'boss50',      name: 'Devourer of Kings',     desc: 'Defeat 50 bosses',           test: (s) => s.bossKills >= 50 },
  { id: 'elite10',     name: 'Elite Hunter',          desc: 'Defeat 10 elites',           test: (s) => s.eliteKills >= 10 },
  { id: 'elite50',     name: 'Scourge of Champions',  desc: 'Defeat 50 elites',           test: (s) => s.eliteKills >= 50 },
  { id: 'wave5',       name: 'Skirmisher',            desc: 'Clear wave 5',               test: (s) => s.highestWave >= 5 },
  { id: 'wave10',      name: 'Warlord',               desc: 'Clear wave 10',              test: (s) => s.highestWave >= 10 },
  { id: 'wave20',      name: 'Immortal',              desc: 'Clear wave 20',              test: (s) => s.highestWave >= 20 },
  { id: 'lvl5',        name: 'Initiate',              desc: 'Reach level 5',              test: (s) => s.level >= 5 },
  { id: 'lvl10',       name: 'Adept',                 desc: 'Reach level 10',             test: (s) => s.level >= 10 },
  { id: 'lvl25',       name: 'Grandmaster',           desc: 'Reach level 25',             test: (s) => s.level >= 25 },
  { id: 'perk1',       name: 'Ascension',             desc: 'Purchase your first perk',   test: (s) => s.perksBought >= 1 },
  { id: 'perk10',      name: 'Empowered',             desc: 'Purchase 10 perk levels',    test: (s) => s.perksBought >= 10 },
  { id: 'perkmax',     name: 'Perfected',             desc: 'Max out any perk',           test: (s) => s.maxedPerks >= 1 },
  { id: 'rich',        name: 'Treasury',              desc: 'Bank 1,000 Punya',           test: (s) => s.currency >= 1000 },
  { id: 'spend',       name: 'Patron',                desc: 'Spend 5,000 Punya',          test: (s) => s.spent >= 5000 },
  { id: 'wealth',      name: 'Maharaja',              desc: 'Earn 25,000 Punya in total', test: (s) => s.earned >= 25000 },
];

// label rows for the profile panel (key -> human label); 'playtime' is special-cased.
const STAT_ROWS = [
  ['kills', 'Foes Vanquished'],
  ['bossKills', 'Bosses Felled'],
  ['eliteKills', 'Elites Slain'],
  ['wavesCleared', 'Waves Cleared'],
  ['highestWave', 'Highest Wave'],
  ['levelUps', 'Level-Ups'],
  ['totalXp', 'Total XP'],
  ['earned', 'Punya Earned'],
  ['spent', 'Punya Spent'],
  ['perksBought', 'Perk Levels Bought'],
  ['playtime', 'Time Played'],
];

export class Progression {
  constructor(opts = {}) {
    this.opts = opts || {};

    this._xpPerKill = numOr(opts.xpPerKill, XP_PER_KILL);
    this._coinPerKill = numOr(opts.coinPerKill, COIN_PER_KILL);
    this._startCurrency = numOr(opts.startCurrency, START_CURRENCY);

    this._level = 1;
    this._xp = 0;
    this._currency = this._startCurrency;
    this._perks = {};                 // { perkId: level }
    this._stats = this._defaultStats();
    this._achSet = new Set();

    this._disposed = false;
    this._maxHpCache = 0;             // refreshed from getPlayerHP on events (no per-frame alloc)
    this._playAccum = 0;             // unsaved playtime (seconds)
    this._lastSave = 0;

    // cached modifiers — single stable object, never reallocated.
    this._mods = {
      hpMul: 1, dmgMul: 1, fireRateMul: 1, reloadMul: 1, speedMul: 1, ammoMul: 1,
      pickupRadiusMul: 1, xpMul: 1, abilityCdMul: 1, critChance: 0, lifeSteal: 0,
      damageReduction: 0, hpRegen: 0, coinMul: 1,
    };
    // reused achievement snapshot (no per-event allocation)
    this._snap = {
      kills: 0, bossKills: 0, eliteKills: 0, highestWave: 0, level: 1,
      perksBought: 0, maxedPerks: 0, currency: 0, spent: 0, earned: 0,
    };
    // reused summary object handed to onChange / the HUD (stable reference)
    this._summary = { level: 1, xp: 0, xpToNext: 0, xpFrac: 0, currency: 0, coinGlyph: COIN_GLYPH };

    this._load();
    this._recompute();   // apply loaded perks -> fires onModifiersChanged once
    this._emitChange();
  }

  // ============================================================ hot path
  update(dt) {
    if (this._disposed) return;
    if (this._safeBool(this.opts.isPaused)) return;
    const d = (dt > 0 && dt < 1) ? dt : 0.016;
    this._playAccum += d;

    const rg = this._mods.hpRegen;
    if (rg > 0 && this._maxHpCache > 0 && typeof this.opts.healPlayer === 'function' && this._canHeal()) {
      this._call(this.opts.healPlayer, this._maxHpCache * rg * d);
    }
  }

  // ============================================================ events
  // info: { kind, isBoss, isElite, count } | number(count) | kindString
  onKill(info) {
    if (this._disposed) return;
    let count = 1, kind = null, isBoss = false, isElite = false;
    if (typeof info === 'number') {
      count = (info | 0) || 1;
    } else if (typeof info === 'string') {
      kind = info;
    } else if (info) {
      count = (info.count | 0) || 1;
      kind = info.kind || null;
      isBoss = !!info.isBoss;
      isElite = !!info.isElite;
    }
    if (count < 1) count = 1;

    const kindMul = (kind && KIND_MUL[kind]) || 1;
    const tierMul = isBoss ? BOSS_MUL : (isElite ? ELITE_MUL : 1);

    this._awardXp(this._xpPerKill * kindMul * tierMul * count);
    this._awardCurrency(this._coinPerKill * kindMul * tierMul * count);

    this._stats.kills += count;
    if (isBoss) this._stats.bossKills += count;
    if (isElite) this._stats.eliteKills += count;

    this._refreshMaxHp();
    if (this._mods.lifeSteal > 0 && this._maxHpCache > 0 &&
        typeof this.opts.healPlayer === 'function' && this._canHeal()) {
      const heal = this._maxHpCache * this._mods.lifeSteal * LEECH_FRAC * tierMul * count;
      if (heal > 0) this._call(this.opts.healPlayer, heal);
    }

    this._maybeAchv();
    this._emitChange();
    this._persistThrottled();
  }

  onWaveCleared(n) {
    if (this._disposed) return { wave: 0, coin: 0, xp: 0 };
    n = (n | 0) || this._safeNum(this.opts.getWave, 0) || (this._stats.highestWave + 1);
    if (n < 1) n = 1;

    const coin = this._awardCurrency(WAVE_COIN_BASE + n * WAVE_COIN_SCALE);
    const xpRaw = WAVE_XP_BASE + n * WAVE_XP_SCALE;
    this._awardXp(xpRaw);
    const xp = Math.round(xpRaw * this._mods.xpMul);

    this._stats.wavesCleared += 1;
    if (n > this._stats.highestWave) this._stats.highestWave = n;

    this._maybeAchv();
    this._refreshMaxHp();
    this._save();
    this._emitChange();
    this._call(this.opts.onWaveCleared, { wave: n, coin, xp });
    return { wave: n, coin, xp };
  }

  // ============================================================ getters / views
  get level() { return this._level; }
  get currency() { return this._currency; }
  get xp() { return this._xp; }
  get xpToNext() { return this._xpForLevel(this._level); }

  getModifiers() { return this._mods; }

  // Live summary handed to onChange + the HUD (stable, reused object).
  summary() {
    const need = this._xpForLevel(this._level);
    const s = this._summary;
    s.level = this._level;
    s.xp = Math.round(this._xp);
    s.xpToNext = need;
    s.xpFrac = need > 0 ? Math.max(0, Math.min(1, this._xp / need)) : 0;
    s.currency = this._currency;
    s.coinGlyph = COIN_GLYPH;
    return s;
  }

  // Per-perk view models for the VR shop panel (fresh array — called only on open/refresh).
  perkViews() {
    const out = [];
    for (let i = 0; i < PERKS.length; i++) {
      const perk = PERKS[i];
      const level = this._perks[perk.id] || 0;
      const maxed = level >= perk.max;
      const cost = maxed ? 0 : this._perkCost(perk, level);
      out.push({
        id: perk.id, name: perk.name, icon: perk.icon, sub: perk.sub, unit: perk.unit,
        level, max: perk.max, maxed, cost,
        affordable: !maxed && this._currency >= cost,
        effectNow: this._effectText(perk, level),
        effectNext: maxed ? '' : this._effectText(perk, level + 1),
      });
    }
    return out;
  }

  profileView() {
    const stats = [];
    for (let i = 0; i < STAT_ROWS.length; i++) {
      const key = STAT_ROWS[i][0];
      const value = (key === 'playtime')
        ? this._fmtTime((this._stats.playtime || 0) + this._playAccum)
        : this._fmt(this._stats[key] || 0);
      stats.push({ key, label: STAT_ROWS[i][1], value });
    }
    const achievements = [];
    for (let i = 0; i < ACHIEVEMENTS.length; i++) {
      const a = ACHIEVEMENTS[i];
      achievements.push({ id: a.id, name: a.name, desc: a.desc, unlocked: this._achSet.has(a.id) });
    }
    return {
      level: this._level, currency: this._currency,
      xp: Math.round(this._xp), xpToNext: this._xpForLevel(this._level),
      achievementsUnlocked: this._achSet.size, achievementsTotal: ACHIEVEMENTS.length,
      stats, achievements,
    };
  }

  // ============================================================ purchases
  // Returns { ok, reason?, id, level, cost }. reason: 'maxed' | 'poor' | 'unknown'.
  buyPerk(id) {
    const perk = PERK_BY_ID[id];
    if (!perk) return { ok: false, reason: 'unknown', id, level: 0, cost: 0 };
    const lvl = this._perks[id] || 0;
    if (lvl >= perk.max) return { ok: false, reason: 'maxed', id, level: lvl, cost: 0 };
    const cost = this._perkCost(perk, lvl);
    if (this._currency < cost) {
      this._audio('playDenied');
      return { ok: false, reason: 'poor', id, level: lvl, cost };
    }
    this._currency -= cost;
    this._stats.spent += cost;
    this._stats.perksBought += 1;
    this._perks[id] = lvl + 1;
    this._recompute();
    this._audio('playBuy');
    this._maybeAchv();
    this._save();
    this._emitChange();
    return { ok: true, id, level: lvl + 1, cost };
  }

  // ============================================================ lifecycle
  reset() {
    this._level = 1;
    this._xp = 0;
    this._currency = this._startCurrency;
    this._perks = {};
    this._stats = this._defaultStats();
    this._achSet = new Set();
    this._playAccum = 0;
    this._lastSave = 0;
    try { localStorage.removeItem(LS_SAVE); } catch (e) { /* noop */ }
    this._recompute();
    this._emitChange();
  }

  dispose() { this._disposed = true; }

  // ============================================================ economy internals
  _xpForLevel(level) {
    const raw = BASE_XP * Math.pow(Math.max(1, level), XP_CURVE);
    return Math.max(5, Math.round(raw / 5) * 5);
  }

  _awardXp(amount) {
    amount = Math.round(amount * this._mods.xpMul);
    if (amount <= 0) return;
    this._xp += amount;
    this._stats.totalXp += amount;
    let need = this._xpForLevel(this._level);
    let guard = 0;
    while (this._xp >= need && guard++ < 200) {
      this._xp -= need;
      this._levelUp();
      need = this._xpForLevel(this._level);
    }
  }

  _awardCurrency(amount) {
    amount = Math.floor(amount * this._mods.coinMul);
    if (amount <= 0) return 0;
    this._currency += amount;
    this._stats.earned += amount;
    return amount;
  }

  _levelUp() {
    this._level += 1;
    this._stats.levelUps += 1;
    const reward = Math.floor((LEVELUP_COIN_BASE + this._level * LEVELUP_COIN_SCALE) * this._mods.coinMul);
    this._currency += reward;
    this._stats.earned += reward;
    this._audio('playLevelUp');
    this._refreshMaxHp();
    this._call(this.opts.onLevelUp, { level: this._level, reward });
  }

  // ============================================================ perk internals
  _perkCost(perk, level) {
    const raw = perk.baseCost * Math.pow(perk.growth, level);
    return Math.max(5, Math.round(raw / 5) * 5);
  }

  _countMaxed() {
    let n = 0;
    for (let i = 0; i < PERKS.length; i++) {
      if ((this._perks[PERKS[i].id] || 0) >= PERKS[i].max) n++;
    }
    return n;
  }

  // Reset modifier fields to neutral, then fold in every owned perk. Mutates the
  // single cached _mods object (stable reference) and notifies the coordinator.
  _recompute() {
    const m = this._mods;
    m.hpMul = 1; m.dmgMul = 1; m.fireRateMul = 1; m.reloadMul = 1; m.speedMul = 1;
    m.ammoMul = 1; m.pickupRadiusMul = 1; m.xpMul = 1; m.abilityCdMul = 1;
    m.critChance = 0; m.lifeSteal = 0; m.damageReduction = 0; m.hpRegen = 0; m.coinMul = 1;
    for (let i = 0; i < PERKS.length; i++) {
      const perk = PERKS[i];
      const lvl = this._perks[perk.id] || 0;
      if (lvl <= 0) continue;
      const v = perk.step * lvl;
      switch (perk.kind) {
        case 'mul':     m[perk.mod] = 1 + v; break;
        case 'mul_inv': m[perk.mod] = 1 / (1 + v); break;
        case 'add':     m[perk.mod] = v; break;
        case 'add_cap': m[perk.mod] = Math.min(perk.cap, v); break;
        case 'regen':   m[perk.mod] = v; break;
        default: break;
      }
    }
    this._call(this.opts.onModifiersChanged, m);
  }

  _effectText(perk, level) {
    if (level <= 0) return '\u2014';
    const v = perk.step * level;
    switch (perk.kind) {
      case 'mul':
      case 'add':     return '+' + Math.round(v * 100) + '% ' + perk.unit;
      case 'add_cap': return '+' + Math.round(Math.min(perk.cap, v) * 100) + '% ' + perk.unit;
      case 'mul_inv': return '-' + Math.round((1 - 1 / (1 + v)) * 100) + '% ' + perk.unit;
      case 'regen':   return (v * 100).toFixed(1) + '%/s ' + perk.unit;
      default:        return '+' + Math.round(v * 100) + '% ' + perk.unit;
    }
  }

  // ============================================================ achievements
  _maybeAchv() {
    const s = this._snap;
    s.kills = this._stats.kills;
    s.bossKills = this._stats.bossKills;
    s.eliteKills = this._stats.eliteKills;
    s.highestWave = this._stats.highestWave;
    s.level = this._level;
    s.perksBought = this._stats.perksBought;
    s.maxedPerks = this._countMaxed();
    s.currency = this._currency;
    s.spent = this._stats.spent;
    s.earned = this._stats.earned;
    for (let i = 0; i < ACHIEVEMENTS.length; i++) {
      const a = ACHIEVEMENTS[i];
      if (this._achSet.has(a.id)) continue;
      let ok = false;
      try { ok = !!a.test(s); } catch (e) { ok = false; }
      if (ok) this._unlock(a);
    }
  }

  _unlock(a) {
    this._achSet.add(a.id);
    this._currency += ACHV_REWARD;
    this._stats.earned += ACHV_REWARD;
    this._audio('playAchievement');
    this._save();
    this._call(this.opts.onAchievement, { id: a.id, name: a.name, desc: a.desc, reward: ACHV_REWARD });
  }

  // ============================================================ change emit
  _emitChange() { this._call(this.opts.onChange, this.summary()); }

  // ============================================================ persistence
  _defaultStats() {
    return {
      kills: 0, bossKills: 0, eliteKills: 0, wavesCleared: 0, highestWave: 0,
      totalXp: 0, levelUps: 0, earned: 0, spent: 0, perksBought: 0, playtime: 0,
    };
  }

  load() { this._load(); this._recompute(); this._emitChange(); }

  _load() {
    let raw = null;
    try { raw = localStorage.getItem(LS_SAVE); } catch (e) { raw = null; }
    if (!raw) return;
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data || typeof data !== 'object') return;

    if (Number.isFinite(data.level)) this._level = Math.max(1, data.level | 0);
    if (Number.isFinite(data.xp)) this._xp = Math.max(0, data.xp);
    if (Number.isFinite(data.currency)) this._currency = Math.max(0, Math.floor(data.currency));

    if (data.perks && typeof data.perks === 'object') {
      for (let i = 0; i < PERKS.length; i++) {
        const perk = PERKS[i];
        const v = data.perks[perk.id];
        if (Number.isFinite(v)) this._perks[perk.id] = Math.max(0, Math.min(perk.max, v | 0));
      }
    }

    if (data.stats && typeof data.stats === 'object') {
      const def = this._defaultStats();
      for (const k in def) {
        if (Number.isFinite(data.stats[k])) def[k] = data.stats[k];
      }
      this._stats = def;
    }

    if (Array.isArray(data.ach)) {
      for (let i = 0; i < data.ach.length; i++) {
        if (typeof data.ach[i] === 'string') this._achSet.add(data.ach[i]);
      }
    }
  }

  save() { this._save(); }

  _save() {
    this._stats.playtime = (this._stats.playtime || 0) + this._playAccum;
    this._playAccum = 0;
    this._lastSave = this._now();
    let payload;
    try {
      payload = JSON.stringify({
        v: SAVE_VERSION,
        level: this._level,
        xp: Math.round(this._xp),
        currency: Math.round(this._currency),
        perks: this._perks,
        stats: this._stats,
        ach: this._achListFromSet(),
      });
    } catch (e) { return; }
    try { localStorage.setItem(LS_SAVE, payload); } catch (e) { /* quota / disabled — ignore */ }
  }

  _persistThrottled() {
    if (this._now() - this._lastSave > SAVE_THROTTLE_MS) this._save();
  }

  _achListFromSet() {
    const out = [];
    this._achSet.forEach((id) => out.push(id));
    return out;
  }

  // ============================================================ guarded helpers
  _refreshMaxHp() {
    const hp = this._safe(this.opts.getPlayerHP);
    if (hp && typeof hp.maxHp === 'number' && hp.maxHp > 0) this._maxHpCache = hp.maxHp;
    return hp;
  }

  _canHeal() {
    if (typeof this.opts.isPlayerAlive !== 'function') return true;
    try { return !!this.opts.isPlayerAlive(); } catch (e) { return true; }
  }

  _audio(name) {
    const a = this.opts.audio;
    if (!a || typeof a[name] !== 'function') return;
    try { a[name](); } catch (e) { /* noop */ }
  }

  _call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }
  _safe(fn) { if (typeof fn !== 'function') return null; try { return fn(); } catch (e) { return null; } }
  _safeBool(fn) { if (typeof fn !== 'function') return false; try { return !!fn(); } catch (e) { return false; } }
  _safeNum(fn, def) { if (typeof fn !== 'function') return def; try { const v = fn(); return Number.isFinite(v) ? v : def; } catch (e) { return def; } }
  _now() { return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now(); }

  _fmt(n) {
    n = Math.round(n);
    try { return n.toLocaleString('en-US'); } catch (e) { return String(n); }
  }

  _fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    if (h > 0) return h + 'h ' + m + 'm';
    if (m > 0) return m + 'm ' + s + 's';
    return s + 's';
  }
}

function numOr(v, def) { return Number.isFinite(v) ? v : def; }

export default Progression;
