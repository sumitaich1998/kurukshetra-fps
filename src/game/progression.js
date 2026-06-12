/**
 * Progression — self-contained PROGRESSION + PERKS + ECONOMY layer for
 * "Kurukshetra: Dinosaur Yuddha".
 *
 * A standalone account/meta system that lives entirely in this one file. It owns
 * its OWN themed DOM (built via document.createElement, scoped to a `pg-` prefix
 * + an injected <style>, so it never collides with index.html or the GameDirector's
 * `gd-` HUD) and persists to localStorage under a private `kurukshetra.prog.*`
 * namespace. It imports NOTHING — every cross-system effect arrives through `opts`
 * and is null-guarded, so the module is robust if a dependency is missing or a
 * sibling worker has not landed yet.
 *
 * WHAT IT DOES
 *   - XP from kills (scaled by enemy kind / elite / boss) -> account level-ups,
 *     each with a themed banner + a Punya (currency) reward.
 *   - A currency ("Punya") earned from kills and wave clears.
 *   - A between-waves UPGRADE SHOP (themed DOM overlay) where Punya buys multi-tier
 *     PERKS: max HP, damage, fire rate, reload, move speed, ammo, pickup radius,
 *     XP gain, ability cooldown, crit, life-steal, armor, regen, fortune.
 *   - getModifiers() -> a stable, cached plain object of multipliers/values that
 *     main.js / the weapon apply to the live game (defaults all neutral).
 *   - An ACHIEVEMENTS system with slide-in toast notifications + a profile panel.
 *   - Persistence of level, XP, currency, purchased perks, lifetime stats and
 *     unlocked achievements.
 *
 * PUBLIC API
 *   new Progression(opts)
 *   update(dt)                       allocation-free hot path: passive regen +
 *                                    pause/overlay freeze (no per-frame DOM/alloc).
 *   onKill(info)                     info = { kind, isBoss, isElite, count } | number | kindString
 *   onWaveCleared(n)                 award wave-clear Punya + XP (+ optional auto-shop)
 *   openShop(onClose)                show the upgrade shop; onClose() fires on close
 *   closeShop()
 *   openProfile() / closeProfile()
 *   getModifiers()                   -> cached { hpMul, dmgMul, fireRateMul, reloadMul,
 *                                       speedMul, ammoMul, pickupRadiusMul, xpMul,
 *                                       abilityCdMul, critChance, lifeSteal,
 *                                       damageReduction, hpRegen, coinMul }
 *   reset()                          wipe progress (and our localStorage)
 *   dispose()                        tear down DOM + listeners
 *   getters: level, currency, xp, xpToNext, isShopOpen, isProfileOpen
 *   method:  isOverlayOpen()         true while shop or profile is open (add this to
 *                                    main.js's pause gate so the sim freezes)
 *
 * opts = {
 *   // freeze hooks (wire like the GameDirector's onPause/onResume): disable the
 *   // controller + release pointer lock while an overlay is open.
 *   onPause(), onResume(),
 *   isPaused() -> bool,              // external pause (e.g. gameDirector.isPaused) — freezes update()
 *   isPlayerAlive() -> bool,         // optional; gates passive regen / life-steal
 *   // cross-system effects (all guarded / optional)
 *   healPlayer(n),                   // used by life-steal + regen
 *   getPlayerHP() -> { hp, maxHp },  // used to scale life-steal/regen + stats
 *   getWave() -> n,                  // optional wave fallback
 *   onModifiersChanged(mods),        // called whenever perks change (and once on load) so you can re-apply
 *   audio,                           // guarded: audio.playLevelUp?.() playBuy?.() playAchievement?.() playDenied?.() playShopOpen?.() playShopClose?.()
 *   effects,                         // accepted (reserved; unused today)
 *   autoShop = false,               // if true, onWaveCleared() auto-opens the shop
 *   // optional economy tuning overrides:
 *   xpPerKill, coinPerKill, startCurrency, ...
 * }
 *
 * localStorage: a single private blob key  ->  "kurukshetra.prog.save"
 *   { v, level, xp, currency, perks:{id:level}, stats:{...}, ach:[ids] }
 *   (namespaced so it never collides with the existing kurukshetra.highScore /
 *   .masterVolume / .sensitivity / .difficulty / .mode / .map / .howtoSeen / .haptics)
 */

// ----------------------------------------------------------------- persistence
const LS_SAVE = 'kurukshetra.prog.save';
const SAVE_VERSION = 1;
const SAVE_THROTTLE_MS = 1200; // min gap between localStorage writes from kill spam

// ----------------------------------------------------------------- economy tuning
const COIN_GLYPH = '\u2756';     // ❖  Punya marker
const START_CURRENCY = 100;      // small welcome grant on a fresh account
const XP_PER_KILL = 12;
const COIN_PER_KILL = 6;
const BOSS_MUL = 6.0;            // bosses are worth a lot of XP + coin
const ELITE_MUL = 2.5;
// per-kind reward weighting (unknown kinds default to 1)
const KIND_MUL = {
  dino: 1.0, alien: 1.0, robot: 1.0, grunt: 0.9, ship: 1.6,
  warrior: 1.0, elite: ELITE_MUL, boss: BOSS_MUL,
};
const WAVE_COIN_BASE = 60, WAVE_COIN_SCALE = 22;  // wave-clear Punya = base + n*scale
const WAVE_XP_BASE = 40, WAVE_XP_SCALE = 18;
const LEVELUP_COIN_BASE = 80, LEVELUP_COIN_SCALE = 14;
const BASE_XP = 80, XP_CURVE = 1.32;              // xp to reach level n+1
const ACHV_REWARD = 150;                          // Punya granted per achievement
const LEECH_FRAC = 0.05;                          // life-steal heal = maxHp*lifeSteal*LEECH_FRAC*tier*count

// ----------------------------------------------------------------- perks
// Each perk maps to exactly one modifier field. `kind` decides how `step*level`
// becomes the modifier value:
//   'mul'      -> field = 1 + step*level         (e.g. dmgMul 1.0 -> 1.5)
//   'mul_inv'  -> field = 1 / (1 + step*level)   (faster reload / cooldown: <1)
//   'add'      -> field = step*level             (crit chance / life-steal)
//   'add_cap'  -> field = min(cap, step*level)   (damage reduction, capped)
//   'regen'    -> field = step*level             (fraction of max HP per second)
const PERKS = [
  { id: 'hp',     name: 'Vitality',      icon: '\u2719', sub: 'Greater Prana (max HP)',        unit: 'Max HP',           max: 6, baseCost: 120, growth: 1.55, step: 0.10, kind: 'mul',     mod: 'hpMul' },
  { id: 'dmg',    name: 'Astra Might',   icon: '\u2694', sub: 'Sharper, deadlier strikes',     unit: 'Damage',           max: 8, baseCost: 140, growth: 1.50, step: 0.10, kind: 'mul',     mod: 'dmgMul' },
  { id: 'fire',   name: 'Rapid Volley',  icon: '\u27B9', sub: 'Faster rate of fire',           unit: 'Fire Rate',        max: 6, baseCost: 160, growth: 1.55, step: 0.08, kind: 'mul',     mod: 'fireRateMul' },
  { id: 'reload', name: 'Swift Hands',   icon: '\u21BB', sub: 'Quicker reloads',               unit: 'Reload Time',      max: 5, baseCost: 130, growth: 1.50, step: 0.10, kind: 'mul_inv', mod: 'reloadMul' },
  { id: 'speed',  name: 'Fleet of Foot', icon: '\u00BB', sub: 'Increased movement speed',      unit: 'Move Speed',       max: 5, baseCost: 150, growth: 1.50, step: 0.07, kind: 'mul',     mod: 'speedMul' },
  { id: 'ammo',   name: 'Deep Quiver',   icon: '\u25C8', sub: 'Larger magazine & reserves',    unit: 'Ammo',             max: 6, baseCost: 110, growth: 1.50, step: 0.12, kind: 'mul',     mod: 'ammoMul' },
  { id: 'pickup', name: 'Lodestone',     icon: '\u25CE', sub: 'Wider pickup radius',           unit: 'Pickup Range',     max: 4, baseCost: 90,  growth: 1.50, step: 0.18, kind: 'mul',     mod: 'pickupRadiusMul' },
  { id: 'xp',     name: 'Wisdom',        icon: '\u2756', sub: 'More XP from every kill',       unit: 'XP',               max: 5, baseCost: 130, growth: 1.55, step: 0.12, kind: 'mul',     mod: 'xpMul' },
  { id: 'cd',     name: 'Inner Focus',   icon: '\u2726', sub: 'Faster ability cooldown',       unit: 'Ability Cooldown', max: 5, baseCost: 170, growth: 1.55, step: 0.10, kind: 'mul_inv', mod: 'abilityCdMul' },
  { id: 'crit',   name: 'Eagle Eye',     icon: '\u2718', sub: 'Chance to strike critically',   unit: 'Crit Chance',      max: 6, baseCost: 180, growth: 1.50, step: 0.05, kind: 'add',     mod: 'critChance' },
  { id: 'leech',  name: 'Soul Siphon',   icon: '\u2767', sub: 'Heal on each kill (life-steal)',unit: 'Life-Steal',       max: 5, baseCost: 200, growth: 1.60, step: 0.04, kind: 'add',     mod: 'lifeSteal' },
  { id: 'armor',  name: 'Kavacha',       icon: '\u25C6', sub: 'Reduce incoming damage',        unit: 'Damage Reduction', max: 5, baseCost: 190, growth: 1.60, step: 0.06, kind: 'add_cap', mod: 'damageReduction', cap: 0.60 },
  { id: 'regen',  name: 'Sanjivani',     icon: '\u271A', sub: 'Regenerate HP over time',       unit: 'HP',               max: 5, baseCost: 160, growth: 1.55, step: 0.004,kind: 'regen',   mod: 'hpRegen' },
  { id: 'coin',   name: 'Fortune',       icon: '\u2748', sub: 'Earn more Punya',               unit: 'Punya',            max: 5, baseCost: 140, growth: 1.50, step: 0.12, kind: 'mul',     mod: 'coinMul' },
];
const PERK_BY_ID = {};
for (let i = 0; i < PERKS.length; i++) PERK_BY_ID[PERKS[i].id] = PERKS[i];

// ----------------------------------------------------------------- achievements
// `test(s)` reads a reused snapshot object — never store state in the test.
const ACHIEVEMENTS = [
  { id: 'first_blood', name: 'First Blood',            desc: 'Defeat your first foe',      test: (s) => s.kills >= 1 },
  { id: 'centurion',   name: 'Centurion',              desc: 'Defeat 100 foes',            test: (s) => s.kills >= 100 },
  { id: 'slayer',      name: 'Slayer',                 desc: 'Defeat 500 foes',            test: (s) => s.kills >= 500 },
  { id: 'myriad',      name: 'Myriad',                 desc: 'Defeat 1,000 foes',          test: (s) => s.kills >= 1000 },
  { id: 'legend',      name: 'Legend of Kurukshetra',  desc: 'Defeat 5,000 foes',          test: (s) => s.kills >= 5000 },
  { id: 'boss1',       name: 'Giant Slayer',           desc: 'Defeat a boss',              test: (s) => s.bossKills >= 1 },
  { id: 'boss10',      name: 'Bane of Tyrants',        desc: 'Defeat 10 bosses',           test: (s) => s.bossKills >= 10 },
  { id: 'boss50',      name: 'Devourer of Kings',      desc: 'Defeat 50 bosses',           test: (s) => s.bossKills >= 50 },
  { id: 'elite10',     name: 'Elite Hunter',           desc: 'Defeat 10 elites',           test: (s) => s.eliteKills >= 10 },
  { id: 'elite50',     name: 'Scourge of Champions',   desc: 'Defeat 50 elites',           test: (s) => s.eliteKills >= 50 },
  { id: 'wave5',       name: 'Skirmisher',             desc: 'Clear wave 5',               test: (s) => s.highestWave >= 5 },
  { id: 'wave10',      name: 'Warlord',                desc: 'Clear wave 10',              test: (s) => s.highestWave >= 10 },
  { id: 'wave20',      name: 'Immortal',               desc: 'Clear wave 20',              test: (s) => s.highestWave >= 20 },
  { id: 'lvl5',        name: 'Initiate',               desc: 'Reach level 5',              test: (s) => s.level >= 5 },
  { id: 'lvl10',       name: 'Adept',                  desc: 'Reach level 10',             test: (s) => s.level >= 10 },
  { id: 'lvl25',       name: 'Grandmaster',            desc: 'Reach level 25',             test: (s) => s.level >= 25 },
  { id: 'perk1',       name: 'Ascension',              desc: 'Purchase your first perk',   test: (s) => s.perksBought >= 1 },
  { id: 'perk10',      name: 'Empowered',              desc: 'Purchase 10 perk levels',    test: (s) => s.perksBought >= 10 },
  { id: 'perkmax',     name: 'Perfected',              desc: 'Max out any perk',           test: (s) => s.maxedPerks >= 1 },
  { id: 'rich',        name: 'Treasury',               desc: 'Bank 1,000 Punya',           test: (s) => s.currency >= 1000 },
  { id: 'spend',       name: 'Patron',                 desc: 'Spend 5,000 Punya',          test: (s) => s.spent >= 5000 },
  { id: 'wealth',      name: 'Maharaja',               desc: 'Earn 25,000 Punya in total', test: (s) => s.earned >= 25000 },
];

// ----------------------------------------------------------------- lifetime stats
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

// ----------------------------------------------------------------- theme (gold/maroon Georgia, pg- scoped)
const STYLE = `
#pg-hud { position:fixed; top:78px; left:50%; transform:translateX(-50%); z-index:52;
  display:flex; align-items:center; gap:11px; padding:5px 13px; cursor:pointer; pointer-events:auto;
  font-family:'Georgia','Times New Roman',serif; color:#f5d089; user-select:none;
  -webkit-tap-highlight-color:transparent;
  background:linear-gradient(135deg, rgba(60,20,10,0.82), rgba(30,10,5,0.82));
  border:1px solid #b8860b; border-radius:9px; box-shadow:0 3px 12px rgba(0,0,0,0.5); }
#pg-hud:active { transform:translateX(-50%) scale(0.97); }
.pg-lvl-badge { display:flex; flex-direction:column; align-items:center; line-height:1.05; min-width:30px; }
.pg-lvl-badge .pg-lvl-lbl { font-size:8px; letter-spacing:2px; color:#c9a565; }
.pg-lvl-badge .pg-lvl-num { font-size:18px; font-weight:bold; color:#ffd76b;
  text-shadow:0 0 8px rgba(255,180,80,0.45); }
.pg-xp-wrap { display:flex; flex-direction:column; gap:3px; width:118px; }
.pg-xp-outer { height:5px; width:100%; background:#2a0a05; border:1px solid #6b3a1a;
  border-radius:3px; overflow:hidden; }
.pg-xp-bar { height:100%; width:100%; transform-origin:left center; transform:scaleX(0);
  background:linear-gradient(90deg,#ffd76b,#e67e22); transition:transform 0.25s ease; }
.pg-coin { display:flex; align-items:center; gap:4px; font-size:14px; font-weight:bold;
  color:#ffe6a0; white-space:nowrap; }
.pg-coin .pg-coin-ic { color:#ffd76b; text-shadow:0 0 6px rgba(255,180,80,0.5); }

/* --- level-up banner --- */
#pg-banner { position:fixed; top:46%; left:50%; transform:translate(-50%,-50%); z-index:250;
  font-family:'Georgia','Times New Roman',serif; text-align:center; white-space:nowrap;
  opacity:0; pointer-events:none; }
#pg-banner .pg-banner-main { display:block; font-size:clamp(28px,7vw,56px); font-weight:bold;
  color:#ffd76b; letter-spacing:5px; text-shadow:0 0 26px rgba(255,180,80,0.65), 0 4px 14px rgba(0,0,0,0.9); }
#pg-banner .pg-banner-sub { display:block; font-size:clamp(13px,2.8vw,18px); letter-spacing:3px;
  color:#ffe6a0; margin-top:7px; text-shadow:0 2px 8px rgba(0,0,0,0.9); }

/* --- achievement toasts (slide in from the right) --- */
#pg-toasts { position:fixed; top:70px; right:10px; z-index:260; display:flex; flex-direction:column;
  gap:8px; align-items:flex-end; pointer-events:none; font-family:'Georgia','Times New Roman',serif; }
.pg-toast { display:flex; align-items:center; gap:11px; max-width:300px; padding:9px 14px;
  background:linear-gradient(135deg, rgba(60,20,10,0.95), rgba(30,10,5,0.95));
  border:1px solid #b8860b; border-left:4px solid #ffd76b; border-radius:8px;
  box-shadow:0 4px 16px rgba(0,0,0,0.6); animation:pg-toast-in 3.3s ease forwards; }
.pg-toast .pg-toast-ic { font-size:22px; color:#ffd76b; flex:none;
  text-shadow:0 0 10px rgba(255,180,80,0.6); }
.pg-toast .pg-toast-tx { min-width:0; text-align:left; }
.pg-toast .pg-toast-t { color:#ffd76b; font-weight:bold; font-size:14px; letter-spacing:1px; }
.pg-toast .pg-toast-d { color:#d4c39a; font-size:11.5px; line-height:1.3; }

/* --- modal overlays (shop + profile) --- */
.pg-modal { position:fixed; inset:0; z-index:240; display:none; opacity:0; padding:18px;
  flex-direction:column; justify-content:center; align-items:center; text-align:center;
  pointer-events:auto; transition:opacity 0.3s ease; font-family:'Georgia','Times New Roman',serif;
  background:radial-gradient(ellipse at center, rgba(42,14,8,0.93) 0%, rgba(6,2,2,0.97) 100%); }
.pg-modal.pg-show { display:flex; opacity:1; }
#pg-profile { z-index:245; }
.pg-modal-card { background:linear-gradient(135deg, rgba(60,20,10,0.97), rgba(30,10,5,0.97));
  border:1px solid #b8860b; border-radius:14px; padding:20px 22px; width:100%; max-width:min(540px,94vw);
  max-height:92vh; overflow-y:auto; box-shadow:0 12px 44px rgba(0,0,0,0.75); }
.pg-title { font-size:clamp(24px,6vw,38px); letter-spacing:3px; color:#ffd76b; margin-bottom:2px;
  text-shadow:0 0 20px rgba(255,180,80,0.4); }
.pg-subtitle { color:#d4a55a; font-style:italic; font-size:13px; margin-bottom:13px; line-height:1.4; }
.pg-balance { display:flex; justify-content:center; align-items:baseline; gap:16px; margin-bottom:13px;
  flex-wrap:wrap; }
.pg-balance .pg-bal-coin { font-weight:bold; color:#ffd76b; font-size:21px;
  text-shadow:0 0 10px rgba(255,180,80,0.4); }
.pg-balance .pg-bal-lvl { color:#e8c789; font-size:13px; letter-spacing:1px; }

/* --- shop grid + perk cards --- */
.pg-shop-grid { display:grid; grid-template-columns:1fr 1fr; gap:9px; text-align:left; }
.pg-perk { background:rgba(40,16,8,0.9); border:1px solid #6b3a1a; border-radius:9px; padding:9px 10px;
  display:flex; flex-direction:column; gap:6px; transition:border-color 0.15s ease; }
.pg-perk.pg-max { border-color:#ffd76b; box-shadow:inset 0 0 12px rgba(255,180,80,0.12); }
.pg-perk.pg-shake { animation:pg-shake 0.34s ease; }
.pg-perk-head { display:flex; align-items:center; gap:8px; }
.pg-perk-icon { width:30px; height:30px; flex:none; display:flex; align-items:center; justify-content:center;
  font-size:17px; color:#ffd76b; border:1px solid #b8860b; border-radius:7px;
  background:radial-gradient(circle at 40% 35%, rgba(184,134,11,0.5), rgba(60,20,10,0.6));
  text-shadow:0 0 8px rgba(255,180,80,0.5); }
.pg-perk-titles { flex:1; min-width:0; }
.pg-perk-name { color:#ffd76b; font-size:14px; font-weight:bold; letter-spacing:0.4px; }
.pg-perk-sub { color:#c9a565; font-size:10.5px; font-style:italic; line-height:1.25; }
.pg-perk-lv { color:#e8c789; font-size:11px; font-weight:bold; white-space:nowrap; }
.pg-perk-dots { display:flex; gap:3px; }
.pg-dot { flex:1; height:4px; border-radius:2px; background:#2a0a05; border:1px solid #5a3015; }
.pg-dot.pg-on { background:linear-gradient(90deg,#ffd76b,#e67e22); border-color:#b8860b; }
.pg-perk-eff { font-size:11px; color:#d4c39a; line-height:1.35; min-height:15px; }
.pg-perk-eff .pg-eff-next { color:#9fe07a; }
.pg-buy { width:100%; padding:8px 6px; font-size:13px; font-weight:bold; font-family:inherit;
  letter-spacing:0.8px; color:#1a0a05; border:2px solid #ffd76b; border-radius:7px; cursor:pointer;
  pointer-events:auto; background:linear-gradient(135deg,#b8860b,#8b6508); transition:transform 0.1s ease; }
.pg-buy:active { transform:scale(0.97); }
.pg-buy.pg-cant { background:rgba(40,16,8,0.9); color:#9d8048; border-color:#6b3a1a; }
.pg-buy.pg-maxed { background:rgba(20,8,4,0.7); color:#ffd76b; border-color:#b8860b; cursor:default; }

/* --- buttons + sections --- */
.pg-btn { display:block; width:100%; margin:10px 0 0; padding:13px 20px; font-size:17px; font-weight:bold;
  font-family:inherit; letter-spacing:2px; color:#1a0a05; border:2px solid #ffd76b; border-radius:8px;
  cursor:pointer; pointer-events:auto; background:linear-gradient(135deg,#b8860b,#8b6508);
  transition:transform 0.12s ease; }
.pg-btn:active { transform:scale(0.98); }
.pg-btn-sec { background:rgba(40,16,8,0.9); color:#e8c789; border:1px solid #6b3a1a;
  font-size:13px; letter-spacing:1px; padding:10px; }
.pg-btn-danger { color:#ff9b7a; border-color:#a3402a; }
.pg-section { text-align:left; margin:15px 0 7px; color:#d4a55a; font-size:12px; letter-spacing:2px;
  border-top:1px solid rgba(184,134,11,0.3); padding-top:11px; }

/* --- profile stats + achievements --- */
.pg-xp-bigouter { height:7px; width:100%; max-width:340px; margin:4px auto 3px; background:#2a0a05;
  border:1px solid #6b3a1a; border-radius:4px; overflow:hidden; }
.pg-xp-bigbar { height:100%; width:100%; transform-origin:left center; transform:scaleX(0);
  background:linear-gradient(90deg,#ffd76b,#e67e22); transition:transform 0.3s ease; }
.pg-xp-text { color:#c9a565; font-size:11px; letter-spacing:1px; margin-bottom:2px; }
.pg-stats { display:grid; grid-template-columns:1fr 1fr; gap:2px 18px; text-align:left; }
.pg-stat-row { display:flex; justify-content:space-between; gap:10px; font-size:13px; padding:4px 0;
  border-bottom:1px solid rgba(184,134,11,0.12); }
.pg-stat-row .pg-stat-k { color:#c9a565; }
.pg-stat-row .pg-stat-v { color:#fff3d0; font-weight:bold; }
.pg-ach-grid { display:grid; grid-template-columns:1fr 1fr; gap:7px; text-align:left; }
.pg-ach { display:flex; align-items:center; gap:9px; padding:7px 9px; border-radius:8px;
  background:rgba(40,16,8,0.6); border:1px solid #5a3015; opacity:0.5; transition:all 0.2s ease; }
.pg-ach.pg-unlocked { opacity:1; border-color:#b8860b;
  background:linear-gradient(135deg, rgba(184,134,11,0.22), rgba(60,20,10,0.5)); }
.pg-ach-ic { width:26px; height:26px; flex:none; display:flex; align-items:center; justify-content:center;
  border-radius:50%; font-size:14px; color:#1a0a05; background:linear-gradient(135deg,#ffd76b,#b8860b); }
.pg-ach.pg-locked .pg-ach-ic { background:#3a1c10; color:#7a5a3a; }
.pg-ach-tx { min-width:0; }
.pg-ach-n { color:#ffd76b; font-size:12.5px; font-weight:bold; }
.pg-ach.pg-locked .pg-ach-n { color:#9d8048; }
.pg-ach-d { color:#c9a565; font-size:10.5px; line-height:1.2; }

@media (max-width:430px) {
  .pg-shop-grid { grid-template-columns:1fr; }
  .pg-ach-grid { grid-template-columns:1fr; }
  .pg-stats { grid-template-columns:1fr; }
}

@keyframes pg-banner-anim {
  0% { opacity:0; transform:translate(-50%,-50%) scale(0.7); }
  16% { opacity:1; transform:translate(-50%,-50%) scale(1.08); }
  30% { transform:translate(-50%,-50%) scale(1.0); }
  74% { opacity:1; }
  100% { opacity:0; transform:translate(-50%,-50%) scale(1.1); } }
@keyframes pg-toast-in {
  0% { opacity:0; transform:translateX(120%); }
  9% { opacity:1; transform:translateX(0); }
  86% { opacity:1; transform:translateX(0); }
  100% { opacity:0; transform:translateX(120%); } }
@keyframes pg-shake {
  0%,100% { transform:translateX(0); }
  20% { transform:translateX(-6px); } 40% { transform:translateX(6px); }
  60% { transform:translateX(-4px); } 80% { transform:translateX(4px); } }
@keyframes pg-pulse {
  0% { transform:translateX(-50%) scale(1); }
  50% { transform:translateX(-50%) scale(1.12); }
  100% { transform:translateX(-50%) scale(1); } }
`;

export class Progression {
  constructor(opts = {}) {
    this.opts = opts || {};

    // --- economy tuning (opts may override) ---
    this._xpPerKill = numOr(opts.xpPerKill, XP_PER_KILL);
    this._coinPerKill = numOr(opts.coinPerKill, COIN_PER_KILL);
    this._startCurrency = numOr(opts.startCurrency, START_CURRENCY);
    this._autoShop = !!opts.autoShop;

    // --- account state ---
    this._level = 1;
    this._xp = 0;
    this._currency = this._startCurrency;
    this._perks = {};                 // { perkId: level }
    this._stats = this._defaultStats();
    this._achSet = new Set();

    // --- runtime flags ---
    this._disposed = false;
    this._shopOpen = false;
    this._profileOpen = false;
    this._onShopClose = null;
    this._maxHpCache = 0;             // refreshed from getPlayerHP on events (avoids per-frame alloc)
    this._playAccum = 0;             // unsaved playtime (seconds), flushed into stats on save
    this._lastSave = 0;
    this._resetArmed = false;        // two-step "reset progress" confirm
    this._resetTimer = null;

    // --- cached modifiers (single stable object; never reallocated) ---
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

    // DOM refs
    this._perkEls = {};
    this._achEls = {};
    this._statEls = {};

    this._load();

    if (typeof document !== 'undefined') {
      this._buildStyle();
      this._buildHud();
      this._buildBanner();
      this._buildToasts();
      this._buildShop();
      this._buildProfile();
    }

    this._recompute();   // apply loaded perks -> fires onModifiersChanged once
    this._refreshHud();
  }

  // ============================================================ public — hot path
  update(dt) {
    if (this._disposed) return;
    if (this._shopOpen || this._profileOpen) return;     // frozen while our overlay is up
    if (this._safeBool(this.opts.isPaused)) return;       // external pause
    const d = (dt > 0 && dt < 1) ? dt : 0.016;
    this._playAccum += d;

    // passive regen — allocation-free: heal a tiny per-frame amount (clamped by
    // healPlayer) so the GameDirector's green-heal vignette never spam-triggers.
    const rg = this._mods.hpRegen;
    if (rg > 0 && this._maxHpCache > 0 && typeof this.opts.healPlayer === 'function' && this._canHeal()) {
      this._call(this.opts.healPlayer, this._maxHpCache * rg * d);
    }
  }

  // ============================================================ public — events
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

    // refresh max-HP cache (used by regen) + apply life-steal heal
    this._refreshMaxHp();
    if (this._mods.lifeSteal > 0 && this._maxHpCache > 0 &&
        typeof this.opts.healPlayer === 'function' && this._canHeal()) {
      const heal = this._maxHpCache * this._mods.lifeSteal * LEECH_FRAC * tierMul * count;
      if (heal > 0) this._call(this.opts.healPlayer, heal);
    }

    this._refreshHud();
    this._maybeAchv();
    this._persistThrottled();
  }

  onWaveCleared(n) {
    if (this._disposed) return;
    n = (n | 0) || this._safeNum(this.opts.getWave, 0) || (this._stats.highestWave + 1);
    if (n < 1) n = 1;

    const coin = this._awardCurrency(WAVE_COIN_BASE + n * WAVE_COIN_SCALE);
    const xp = WAVE_XP_BASE + n * WAVE_XP_SCALE;
    this._awardXp(xp);

    this._stats.wavesCleared += 1;
    if (n > this._stats.highestWave) this._stats.highestWave = n;

    this._refreshHud();
    this._toast('Wave ' + n + ' Cleared', '+' + this._fmt(coin) + ' Punya  \u00b7  +' + this._fmt(Math.round(xp * this._mods.xpMul)) + ' XP', COIN_GLYPH);
    this._maybeAchv();
    this._refreshMaxHp();
    this._save();

    if (this._autoShop) this.openShop(this.opts.onAutoShopClose || null);
  }

  // ============================================================ public — shop
  openShop(onClose) {
    if (this._disposed || this._shopOpen) return;
    if (this._profileOpen) { // transitioning straight from profile -> shop (keep frozen)
      this._profileOpen = false;
      if (this._profileEl) this._profileEl.classList.remove('pg-show');
    }
    this._onShopClose = (typeof onClose === 'function') ? onClose : null;
    this._shopOpen = true;
    this._refreshMaxHp();
    this._refreshShop();
    if (this._shopEl) this._shopEl.classList.add('pg-show');
    this._call0(this.opts.onPause);
    this._audio('playShopOpen');
  }

  closeShop() {
    if (!this._shopOpen) return;
    this._shopOpen = false;
    if (this._shopEl) this._shopEl.classList.remove('pg-show');
    this._save();
    this._audio('playShopClose');
    this._call0(this.opts.onResume);
    const cb = this._onShopClose;
    this._onShopClose = null;
    if (cb) { try { cb(); } catch (e) { /* noop */ } }
  }

  // ============================================================ public — profile
  openProfile() {
    if (this._disposed || this._profileOpen || this._shopOpen) return;
    this._profileOpen = true;
    this._refreshProfile();
    if (this._profileEl) this._profileEl.classList.add('pg-show');
    this._call0(this.opts.onPause);
  }

  closeProfile() {
    if (!this._profileOpen) return;
    this._profileOpen = false;
    this._disarmReset();
    if (this._profileEl) this._profileEl.classList.remove('pg-show');
    this._call0(this.opts.onResume);
  }

  // ============================================================ public — getters
  get level() { return this._level; }
  get currency() { return this._currency; }
  get xp() { return this._xp; }
  get xpToNext() { return this._xpForLevel(this._level); }
  get isShopOpen() { return this._shopOpen; }
  get isProfileOpen() { return this._profileOpen; }
  isOverlayOpen() { return this._shopOpen || this._profileOpen; }

  getModifiers() { return this._mods; }

  // ============================================================ public — lifecycle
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
    this._refreshHud();
    if (this._shopEl) this._refreshShop();
    if (this._profileEl) this._refreshProfile();
  }

  dispose() {
    this._disposed = true;
    this._disarmReset();
    const nodes = [this._styleEl, this._hudEl, this._bannerEl, this._toastsEl, this._shopEl, this._profileEl];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n && n.parentNode) n.parentNode.removeChild(n);
    }
  }

  // ============================================================ internals — economy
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
    this._banner('LEVEL ' + this._level, '+' + this._fmt(reward) + ' Punya  \u00b7  Visit the War Council');
    this._audio('playLevelUp');
    this._refreshMaxHp();
    this._refreshHud();
    // level milestones are caught by the _maybeAchv() in the calling event
  }

  // ============================================================ internals — perks
  _perkLevel(id) { return this._perks[id] || 0; }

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

  // Reset all modifier fields to neutral, then fold in every owned perk. Mutates
  // the single cached _mods object (stable reference) and notifies the coordinator.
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

  _buyPerk(id) {
    const perk = PERK_BY_ID[id];
    if (!perk) return;
    const lvl = this._perks[id] || 0;
    if (lvl >= perk.max) return;
    const cost = this._perkCost(perk, lvl);
    if (this._currency < cost) {
      this._shakePerk(id);
      this._audio('playDenied');
      return;
    }
    this._currency -= cost;
    this._stats.spent += cost;
    this._stats.perksBought += 1;
    this._perks[id] = lvl + 1;
    this._recompute();           // updates _mods + onModifiersChanged
    this._audio('playBuy');
    this._refreshShop();
    this._refreshHud();
    this._maybeAchv();
    this._save();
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

  // ============================================================ internals — achievements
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
    this._currency += ACHV_REWARD;       // direct grant (don't re-trigger _maybeAchv)
    this._stats.earned += ACHV_REWARD;
    this._toast('\u2726 ' + a.name, a.desc + '  \u00b7  +' + ACHV_REWARD + ' Punya', '\u2726', '#9fe07a');
    this._audio('playAchievement');
    this._refreshHud();
    if (this._achEls[a.id]) this._markAchievement(a.id, true);
    this._save();
  }

  // ============================================================ DOM construction
  _el(tag, id, cls, parent, text) {
    const e = document.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    if (text != null) e.textContent = text;
    return e;
  }

  _buildStyle() {
    const st = document.createElement('style');
    st.id = 'pg-style';
    st.textContent = STYLE;
    document.head.appendChild(st);
    this._styleEl = st;
  }

  _buildHud() {
    const h = this._el('div', 'pg-hud', null, document.body);
    this._hudEl = h;
    const badge = this._el('div', null, 'pg-lvl-badge', h);
    this._el('div', null, 'pg-lvl-lbl', badge, 'LVL');
    this._lvlNumEl = this._el('div', null, 'pg-lvl-num', badge, '1');
    const xpWrap = this._el('div', null, 'pg-xp-wrap', h);
    const xpOuter = this._el('div', null, 'pg-xp-outer', xpWrap);
    this._xpBarEl = this._el('div', null, 'pg-xp-bar', xpOuter);
    const coin = this._el('div', null, 'pg-coin', h);
    this._el('span', null, 'pg-coin-ic', coin, COIN_GLYPH);
    this._coinEl = this._el('span', null, 'pg-coin-val', coin, '0');
    h.addEventListener('click', () => this.openProfile());
  }

  _buildBanner() {
    const b = this._el('div', 'pg-banner', null, document.body);
    this._bannerEl = b;
    this._bannerMainEl = this._el('span', null, 'pg-banner-main', b, 'LEVEL 2');
    this._bannerSubEl = this._el('span', null, 'pg-banner-sub', b, '');
  }

  _buildToasts() {
    this._toastsEl = this._el('div', 'pg-toasts', null, document.body);
  }

  _buildShop() {
    const ov = this._el('div', 'pg-shop', 'pg-modal', document.body);
    this._shopEl = ov;
    const card = this._el('div', null, 'pg-modal-card', ov);
    this._el('div', null, 'pg-title', card, 'WAR COUNCIL');
    this._el('div', null, 'pg-subtitle', card, 'Spend your Punya between battles to grow ever mightier');
    const bal = this._el('div', null, 'pg-balance', card);
    this._shopBalEl = this._el('span', null, 'pg-bal-coin', bal, COIN_GLYPH + ' 0');
    this._shopLvlEl = this._el('span', null, 'pg-bal-lvl', bal, 'Level 1');

    const grid = this._el('div', null, 'pg-shop-grid', card);
    for (let i = 0; i < PERKS.length; i++) this._buildPerkCard(grid, PERKS[i]);

    const cont = this._el('button', null, 'pg-btn', card, 'RETURN TO BATTLE');
    cont.addEventListener('click', () => this.closeShop());
  }

  _buildPerkCard(grid, perk) {
    const c = this._el('div', null, 'pg-perk', grid);
    const head = this._el('div', null, 'pg-perk-head', c);
    this._el('div', null, 'pg-perk-icon', head, perk.icon);
    const titles = this._el('div', null, 'pg-perk-titles', head);
    this._el('div', null, 'pg-perk-name', titles, perk.name);
    this._el('div', null, 'pg-perk-sub', titles, perk.sub);
    const lv = this._el('div', null, 'pg-perk-lv', head, 'Lv 0/' + perk.max);

    const dotsWrap = this._el('div', null, 'pg-perk-dots', c);
    const dots = [];
    for (let i = 0; i < perk.max; i++) dots.push(this._el('div', null, 'pg-dot', dotsWrap));

    const eff = this._el('div', null, 'pg-perk-eff', c);
    const effNow = this._el('span', null, 'pg-eff-now', eff);
    const effNext = this._el('span', null, 'pg-eff-next', eff);

    const buy = this._el('button', null, 'pg-buy', c, 'BUY');
    buy.addEventListener('click', () => this._buyPerk(perk.id));

    this._perkEls[perk.id] = { card: c, lv, dots, effNow, effNext, buy };
  }

  _buildProfile() {
    const ov = this._el('div', 'pg-profile', 'pg-modal', document.body);
    this._profileEl = ov;
    const card = this._el('div', null, 'pg-modal-card', ov);
    this._el('div', null, 'pg-title', card, 'CHRONICLE');
    this._el('div', null, 'pg-subtitle', card, 'Your deeds upon the field of Kurukshetra');

    const top = this._el('div', null, 'pg-balance', card);
    this._profLvlEl = this._el('span', null, 'pg-bal-coin', top, 'Level 1');
    this._profCoinEl = this._el('span', null, 'pg-bal-lvl', top, COIN_GLYPH + ' 0 Punya');
    const xpOuter = this._el('div', null, 'pg-xp-bigouter', card);
    this._profXpBarEl = this._el('div', null, 'pg-xp-bigbar', xpOuter);
    this._profXpTextEl = this._el('div', null, 'pg-xp-text', card, '0 / 0 XP');

    this._el('div', null, 'pg-section', card, 'STATISTICS');
    const statsWrap = this._el('div', null, 'pg-stats', card);
    for (let i = 0; i < STAT_ROWS.length; i++) {
      const key = STAT_ROWS[i][0];
      const row = this._el('div', null, 'pg-stat-row', statsWrap);
      this._el('span', null, 'pg-stat-k', row, STAT_ROWS[i][1]);
      this._statEls[key] = this._el('span', null, 'pg-stat-v', row, '0');
    }

    this._achSectionEl = this._el('div', null, 'pg-section', card, 'ACHIEVEMENTS');
    const ag = this._el('div', null, 'pg-ach-grid', card);
    for (let i = 0; i < ACHIEVEMENTS.length; i++) {
      const a = ACHIEVEMENTS[i];
      const el = this._el('div', null, 'pg-ach pg-locked', ag);
      this._el('div', null, 'pg-ach-ic', el, '\u2756');
      const tx = this._el('div', null, 'pg-ach-tx', el);
      this._el('div', null, 'pg-ach-n', tx, a.name);
      this._el('div', null, 'pg-ach-d', tx, a.desc);
      this._achEls[a.id] = el;
    }

    const close = this._el('button', null, 'pg-btn', card, 'CLOSE');
    close.addEventListener('click', () => this.closeProfile());
    const reset = this._el('button', null, 'pg-btn pg-btn-sec pg-btn-danger', card, 'RESET PROGRESS');
    this._resetBtn = reset;
    reset.addEventListener('click', () => this._onResetClick());
  }

  // ============================================================ DOM refresh
  _refreshHud() {
    if (!this._hudEl) return;
    if (this._lvlNumEl) this._lvlNumEl.textContent = String(this._level);
    if (this._xpBarEl) {
      const need = this._xpForLevel(this._level);
      const frac = need > 0 ? Math.max(0, Math.min(1, this._xp / need)) : 0;
      this._xpBarEl.style.transform = 'scaleX(' + frac.toFixed(3) + ')';
    }
    if (this._coinEl) this._coinEl.textContent = this._fmt(this._currency);
  }

  _refreshShop() {
    if (!this._shopEl) return;
    this._shopBalEl.textContent = COIN_GLYPH + ' ' + this._fmt(this._currency);
    this._shopLvlEl.textContent = 'Level ' + this._level;
    for (let i = 0; i < PERKS.length; i++) {
      const perk = PERKS[i];
      const refs = this._perkEls[perk.id];
      if (!refs) continue;
      const lvl = this._perks[perk.id] || 0;
      const maxed = lvl >= perk.max;

      refs.lv.textContent = maxed ? 'MAX' : ('Lv ' + lvl + '/' + perk.max);
      for (let d = 0; d < refs.dots.length; d++) {
        refs.dots[d].classList.toggle('pg-on', d < lvl);
      }

      if (maxed) {
        refs.effNow.textContent = this._effectText(perk, lvl) + '  \u00b7  MAX';
        refs.effNext.textContent = '';
        refs.buy.textContent = 'MAXED';
        refs.buy.className = 'pg-buy pg-maxed';
        refs.card.classList.add('pg-max');
      } else {
        refs.effNow.textContent = lvl > 0
          ? ('Now ' + this._effectText(perk, lvl))
          : (this._effectText(perk, 1) + ' at Lv 1');
        refs.effNext.textContent = lvl > 0 ? ('   \u2192   ' + this._effectText(perk, lvl + 1)) : '';
        const cost = this._perkCost(perk, lvl);
        refs.buy.textContent = 'BUY  ' + COIN_GLYPH + ' ' + this._fmt(cost);
        refs.buy.className = 'pg-buy' + (this._currency < cost ? ' pg-cant' : '');
        refs.card.classList.remove('pg-max');
      }
    }
  }

  _refreshProfile() {
    if (!this._profileEl) return;
    this._profLvlEl.textContent = 'Level ' + this._level;
    this._profCoinEl.textContent = COIN_GLYPH + ' ' + this._fmt(this._currency) + ' Punya';
    const need = this._xpForLevel(this._level);
    const frac = need > 0 ? Math.max(0, Math.min(1, this._xp / need)) : 0;
    this._profXpBarEl.style.transform = 'scaleX(' + frac.toFixed(3) + ')';
    this._profXpTextEl.textContent = this._fmt(this._xp) + ' / ' + this._fmt(need) + ' XP';

    for (let i = 0; i < STAT_ROWS.length; i++) {
      const key = STAT_ROWS[i][0];
      const el = this._statEls[key];
      if (!el) continue;
      if (key === 'playtime') {
        el.textContent = this._fmtTime((this._stats.playtime || 0) + this._playAccum);
      } else {
        el.textContent = this._fmt(this._stats[key] || 0);
      }
    }

    if (this._achSectionEl) {
      this._achSectionEl.textContent = 'ACHIEVEMENTS  \u00b7  ' + this._achSet.size + '/' + ACHIEVEMENTS.length;
    }
    for (let i = 0; i < ACHIEVEMENTS.length; i++) {
      this._markAchievement(ACHIEVEMENTS[i].id, this._achSet.has(ACHIEVEMENTS[i].id));
    }
  }

  _markAchievement(id, unlocked) {
    const el = this._achEls[id];
    if (!el) return;
    el.classList.toggle('pg-unlocked', !!unlocked);
    el.classList.toggle('pg-locked', !unlocked);
  }

  _banner(main, sub) {
    if (!this._bannerEl) return;
    this._bannerMainEl.textContent = main;
    this._bannerSubEl.textContent = sub || '';
    const b = this._bannerEl;
    b.style.animation = 'none';
    void b.offsetWidth;
    b.style.animation = 'pg-banner-anim 2.2s ease forwards';
    if (this._hudEl) {
      this._hudEl.style.animation = 'none';
      void this._hudEl.offsetWidth;
      this._hudEl.style.animation = 'pg-pulse 0.5s ease';
    }
  }

  _toast(title, desc, glyph, accent) {
    if (!this._toastsEl) return;
    const t = this._el('div', null, 'pg-toast', null);
    if (accent) t.style.borderLeftColor = accent;
    this._el('div', null, 'pg-toast-ic', t, glyph || COIN_GLYPH);
    const tx = this._el('div', null, 'pg-toast-tx', t);
    this._el('div', null, 'pg-toast-t', tx, title);
    if (desc) this._el('div', null, 'pg-toast-d', tx, desc);
    this._toastsEl.appendChild(t);
    setTimeout(() => { if (t.parentNode) t.parentNode.removeChild(t); }, 3300);
  }

  _shakePerk(id) {
    const refs = this._perkEls[id];
    if (!refs || !refs.card) return;
    refs.card.classList.remove('pg-shake');
    void refs.card.offsetWidth;
    refs.card.classList.add('pg-shake');
  }

  // ============================================================ reset confirm
  _onResetClick() {
    if (!this._resetArmed) {
      this._resetArmed = true;
      if (this._resetBtn) this._resetBtn.textContent = 'TAP AGAIN TO CONFIRM';
      this._resetTimer = setTimeout(() => this._disarmReset(), 3000);
      return;
    }
    this._disarmReset();
    this.reset();
    this.closeProfile();
  }

  _disarmReset() {
    this._resetArmed = false;
    if (this._resetTimer) { clearTimeout(this._resetTimer); this._resetTimer = null; }
    if (this._resetBtn) this._resetBtn.textContent = 'RESET PROGRESS';
  }

  // ============================================================ persistence
  _defaultStats() {
    return {
      kills: 0, bossKills: 0, eliteKills: 0, wavesCleared: 0, highestWave: 0,
      totalXp: 0, levelUps: 0, earned: 0, spent: 0, perksBought: 0, playtime: 0,
    };
  }

  _load() {
    let raw = null;
    try { raw = localStorage.getItem(LS_SAVE); } catch (e) { raw = null; }
    if (!raw) return; // fresh account -> constructor defaults stand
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

  _call(fn, arg) {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch (e) { /* noop */ }
  }

  _call0(fn) {
    if (typeof fn !== 'function') return;
    try { fn(); } catch (e) { /* noop */ }
  }

  _safe(fn) {
    if (typeof fn !== 'function') return null;
    try { return fn(); } catch (e) { return null; }
  }

  _safeBool(fn) {
    if (typeof fn !== 'function') return false;
    try { return !!fn(); } catch (e) { return false; }
  }

  _safeNum(fn, def) {
    if (typeof fn !== 'function') return def;
    try { const v = fn(); return Number.isFinite(v) ? v : def; } catch (e) { return def; }
  }

  _now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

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
