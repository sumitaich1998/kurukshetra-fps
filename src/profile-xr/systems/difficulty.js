/**
 * difficulty.js — HEADLESS difficulty + game-mode presets and selection state.
 *
 * Ported from the flat game's src/game/gameplay.js (the DIFFICULTIES / MODES tables
 * and their selection + persistence logic), with all DOM choosers removed. The VR
 * start menu (src/ui/startMenu.js) renders these lists as 3D buttons and calls
 * setDifficulty/setMode; this module just owns the canonical data + current choice
 * + persistence and notifies the coordinator so it can re-tune the live game.
 *
 * Imports nothing; safe in Node (localStorage is guarded). Persists to the SAME
 * keys the flat game used so a player's choice carries across the two builds.
 *
 * PUBLIC API
 *   new DifficultyManager(opts)
 *   listDifficulties() -> [{ id, label, desc, playerHP, enemyDamageMul, scoreMul, hpLabel }]
 *   listModes()        -> [{ id, label, desc }]
 *   setDifficulty(id)  -> the resolved difficulty (also fires opts.onDifficultyChange)
 *   setMode(id)        -> the resolved mode        (also fires opts.onModeChange)
 *   get difficulty     -> { id, label, playerHP, enemyDamageMul, scoreMul }
 *   get mode           -> { id, label, desc }
 *   get modeRules      -> { id, bossChanceMul, enemyHpMul, pickupsEnabled, oneLife, timed, timeLimit }
 *   reset()            -> back to defaults (does not clear localStorage)
 *
 * opts = {
 *   onDifficultyChange({ id, label, playerHP, enemyDamageMul, scoreMul }),
 *   onModeChange(modeRules),
 *   defaultDifficulty = 'pilgrim', defaultMode = 'endless',
 *   persist = true,
 * }
 *
 * ── INTEGRATION (main.js) ──
 *   import { DifficultyManager } from './systems/difficulty.js';
 *   const diff = new DifficultyManager({
 *     onDifficultyChange: (d) => { enemyDamageMul = d.enemyDamageMul; basePlayerMaxHp = d.playerHP; ... },
 *     onModeChange: (rules) => waves.setModeRules(rules),
 *   });
 *   // start menu buttons call diff.setDifficulty(id) / diff.setMode(id).
 *   // combat reads diff.difficulty.enemyDamageMul to scale incoming damage;
 *   // waves.js reads diff.modeRules + diff.difficulty.scoreMul.
 */

const LS_DIFF = 'kurukshetra.difficulty';
const LS_MODE = 'kurukshetra.mode';
const DEFAULT_DIFFICULTY = 'pilgrim';
const DEFAULT_MODE = 'endless';
const TIME_ATTACK_SECONDS = 180; // Time Attack length (3:00)

export const DIFFICULTIES = [
  { id: 'pilgrim',     label: 'Pilgrim',     desc: 'A gentle pilgrimage \u2014 near-invincible.', playerHP: 10000, enemyDamageMul: 0.5, scoreMul: 0.5 },
  { id: 'warrior',     label: 'Warrior',     desc: 'A fair and honest battle.',                   playerHP: 600,   enemyDamageMul: 1.0, scoreMul: 1.0 },
  { id: 'maharathi',   label: 'Maharathi',   desc: 'For seasoned champions.',                     playerHP: 300,   enemyDamageMul: 1.6, scoreMul: 1.5 },
  { id: 'chakravyuha', label: 'Chakravyuha', desc: 'The inescapable formation \u2014 insane.',    playerHP: 150,   enemyDamageMul: 2.4, scoreMul: 2.25 },
];

export const MODES = [
  { id: 'endless',    label: 'Endless',     desc: 'Survive escalating waves, without end.' },
  { id: 'timeattack', label: 'Time Attack', desc: 'Score as high as you can in 3:00.' },
  { id: 'laststand',  label: 'Last Stand',  desc: 'One life, no pickups, tougher foes.' },
  { id: 'bossrush',   label: 'Boss Rush',   desc: 'Relentless boss waves, back to back.' },
];

const DIFF_BY_ID = {};
for (let i = 0; i < DIFFICULTIES.length; i++) DIFF_BY_ID[DIFFICULTIES[i].id] = DIFFICULTIES[i];
const MODE_BY_ID = {};
for (let i = 0; i < MODES.length; i++) MODE_BY_ID[MODES[i].id] = MODES[i];

export class DifficultyManager {
  constructor(opts = {}) {
    this.opts = opts || {};
    this._persist = opts.persist !== false;
    const dDef = opts.defaultDifficulty || DEFAULT_DIFFICULTY;
    const mDef = opts.defaultMode || DEFAULT_MODE;

    this._difficulty = DIFF_BY_ID[this._loadStr(LS_DIFF) || dDef] || DIFF_BY_ID[dDef] || DIFFICULTIES[0];
    this._mode = MODE_BY_ID[this._loadStr(LS_MODE) || mDef] || MODE_BY_ID[mDef] || MODES[0];

    // Notify once on construction so the coordinator starts in sync.
    this._call(this.opts.onDifficultyChange, this.difficulty);
    this._call(this.opts.onModeChange, this.modeRules);
  }

  listDifficulties() {
    return DIFFICULTIES.map((d) => ({
      id: d.id, label: d.label, desc: d.desc,
      playerHP: d.playerHP, enemyDamageMul: d.enemyDamageMul, scoreMul: d.scoreMul,
      hpLabel: d.playerHP >= 10000 ? 'HP \u221e' : ('HP ' + d.playerHP),
    }));
  }

  listModes() { return MODES.map((m) => ({ id: m.id, label: m.label, desc: m.desc })); }

  get difficulty() {
    const d = this._difficulty;
    return { id: d.id, label: d.label, playerHP: d.playerHP, enemyDamageMul: d.enemyDamageMul, scoreMul: d.scoreMul };
  }

  get mode() {
    const m = this._mode;
    return { id: m.id, label: m.label, desc: m.desc };
  }

  // The gameplay knobs the coordinator/waves read to shape spawning, lives, toughness.
  get modeRules() {
    const id = this._mode.id;
    return {
      id,
      bossChanceMul: id === 'bossrush' ? 3.0 : 1.0,
      enemyHpMul: id === 'laststand' ? 1.35 : 1.0,
      pickupsEnabled: id !== 'laststand',
      oneLife: id === 'laststand',
      timed: id === 'timeattack',
      timeLimit: id === 'timeattack' ? TIME_ATTACK_SECONDS : 0,
    };
  }

  setDifficulty(id) {
    const d = DIFF_BY_ID[id] || this._difficulty;
    this._difficulty = d;
    if (this._persist) { try { localStorage.setItem(LS_DIFF, d.id); } catch (e) { /* noop */ } }
    this._call(this.opts.onDifficultyChange, this.difficulty);
    return this.difficulty;
  }

  setMode(id) {
    const m = MODE_BY_ID[id] || this._mode;
    this._mode = m;
    if (this._persist) { try { localStorage.setItem(LS_MODE, m.id); } catch (e) { /* noop */ } }
    this._call(this.opts.onModeChange, this.modeRules);
    return this.mode;
  }

  reset() {
    this.setDifficulty(DEFAULT_DIFFICULTY);
    this.setMode(DEFAULT_MODE);
  }

  _loadStr(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  _call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }
}

export default DifficultyManager;
