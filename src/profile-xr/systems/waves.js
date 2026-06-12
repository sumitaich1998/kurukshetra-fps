/**
 * waves.js — HEADLESS wave / difficulty pacing director for Kurukshetra VR.
 *
 * Consolidates the run-pacing logic that the flat game split between
 *   - main.js `reconcileKills()` (advance the wave when the field is clear; spawn
 *     reinforcements scaled by wave number), and
 *   - gameplay.js (score, combo multiplier, score/combo milestones, mode timers,
 *     victory / time-up / survival scoring).
 * …into one self-contained module with NO DOM and NO Three.js. The VR HUD reads
 * getState(); the combat/enemy worker is told WHAT to spawn via opts.onRequestSpawn
 * (it owns the actual entities). Everything cross-system is a guarded callback, so
 * this is fully testable in Node and safe before the combat lane lands.
 *
 * PUBLIC API
 *   new WaveDirector(opts)
 *   start()                  begin the run + spawn wave 1 (idempotent)
 *   reset()                  back to pre-run state (keeps mode/difficulty + high score)
 *   update(dt)               mode timers (Time Attack countdown / Last Stand survival)
 *   onKill(count, rank?)     score + combo (rank: { isBoss, isElite } only affects nothing here today)
 *   setRemaining(aliveCount) live foe count; when it hits 0 mid-run -> advance the wave
 *   advanceWave()            force the next wave (used internally by setRemaining)
 *   onPlayerDeath()          end the run (defeat)
 *   setModeRules(rules)      from DifficultyManager.onModeChange (boss cadence / one-life / timed)
 *   setScoreMul(mul)         from DifficultyManager.onDifficultyChange (difficulty score scale)
 *   spawnPlanFor(wave)       -> { wave, dino, alienGrunt, alienShip, robot, total, bossBias, enemyHpMul }
 *   getState()               -> { wave, remaining, score, highScore, comboMult, comboActive,
 *                                 mode, timeLeft, runClock, started, over, result }
 *   get wave / score / highScore / comboMult / isOver
 *   dispose()
 *
 * opts = {
 *   onWave({ wave }),                 // new wave began -> banner "WAVE n"
 *   onWaveCleared(prevWave),          // a wave was fully cleared -> wire to progression.onWaveCleared
 *   onRequestSpawn(plan),             // tell the combat worker to spawn this plan's counts
 *   onScore(score), onCombo({ mult, name }), onMilestone(score),
 *   onVictory({ wave, score }), onTimeUp({ score }), onDefeat({ wave, score }),
 *   onRunStart(),
 *   getScoreMul() -> number,          // optional alt to setScoreMul()
 *   victoryWave = 0,                  // 0 = endless (no victory); >0 = win after clearing it
 *   persistHighScore = true,
 * }
 *
 * ── INTEGRATION (main.js) ──
 *   import { WaveDirector } from './systems/waves.js';
 *   const waves = new WaveDirector({
 *     onRequestSpawn: (p) => { horde.spawnWave(p.dino); aliens.spawnWave(p.alienGrunt, p.alienShip); robots.spawnWave(p.robot); },
 *     onWave: ({ wave }) => menus.banner('WAVE ' + wave),
 *     onWaveCleared: (prev) => { progression.onWaveCleared(prev); shopMenu.open(); }, // between-waves shop
 *   });
 *   diff = new DifficultyManager({ onModeChange: (r) => waves.setModeRules(r), onDifficultyChange: (d) => waves.setScoreMul(d.scoreMul) });
 *   // on game start: waves.start();
 *   // each frame:    waves.update(dt); waves.setRemaining(horde.aliveCount + aliens.aliveCount + robots.aliveCount);
 *   // when a foe dies (combat worker): waves.onKill(deltaCount);
 *   // on player death: waves.onPlayerDeath();
 */

// --- scoring / combo (from gameplay.js) ---
const POINTS_PER_KILL = 100;
const COMBO_WINDOW = 3.0;   // seconds without a kill before the combo resets
const COMBO_STEP = 3;       // kills per +1 multiplier
const COMBO_MAX = 10;
const COMBO_TIERS = [3, 5, 10];
const COMBO_NAMES = { 3: 'BLOODTHIRST', 5: 'RAMPAGE', 10: 'DIVINE WRATH' };
const SCORE_MILESTONES = [1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000];
const SURVIVAL_RATE = 10;   // Last Stand score per second survived

const LS_HIGH = 'kurukshetra.highScore';

// --- initial populations (from main.js DINO_COUNT/ALIEN_*/ROBOT_COUNT) ---
const FIRST_WAVE = { dino: 6, alienGrunt: 44, alienShip: 4, robot: 52 };

// --- per-wave reinforcement scaling (from main.js reconcileKills) ---
function reinforcements(wave) {
  const w = Math.max(1, wave | 0);
  return {
    dino: 16 + w * 4,
    alienGrunt: 12 + w * 2,
    alienShip: Math.max(1, Math.round((10 + w * 2) * 0.1)),
    robot: 12 + w * 2,
  };
}

export class WaveDirector {
  constructor(opts = {}) {
    this.opts = opts || {};
    this.victoryWave = (opts.victoryWave | 0) || 0;   // 0 = endless
    this._persistHigh = opts.persistHighScore !== false;

    this._wave = 0;
    this._remaining = 0;
    this._score = 0;
    this._highScore = this._loadHigh();
    this._highAtStart = this._highScore;

    this._comboKills = 0;
    this._comboTimer = 0;
    this._comboTierShown = 0;
    this._milestoneIdx = 0;

    this._started = false;
    this._over = false;
    this._result = null;     // 'victory' | 'defeat' | 'timeup' | null

    this._scoreMul = 1;
    this._modeRules = { id: 'endless', bossChanceMul: 1, enemyHpMul: 1, pickupsEnabled: true, oneLife: false, timed: false, timeLimit: 0 };

    // mode timers
    this._runClock = 0;
    this._modeTimer = 0;     // Time Attack countdown
    this._survAccum = 0;     // Last Stand fractional survival points

    this._disposed = false;
    this._state = {};        // reused getState() object
  }

  // ============================================================ lifecycle
  start() {
    if (this._started || this._disposed) return;
    this._started = true;
    this._over = false;
    this._result = null;
    this._highAtStart = this._highScore;
    this._runClock = 0;
    this._modeTimer = this._modeRules.timed ? this._modeRules.timeLimit : 0;
    this._survAccum = 0;
    this._call0(this.opts.onRunStart);
    this._wave = 0;
    this.advanceWave();   // -> wave 1 + first spawn plan
  }

  reset() {
    this._wave = 0;
    this._remaining = 0;
    this._score = 0;
    this._comboKills = 0;
    this._comboTimer = 0;
    this._comboTierShown = 0;
    this._milestoneIdx = 0;
    this._started = false;
    this._over = false;
    this._result = null;
    this._runClock = 0;
    this._modeTimer = this._modeRules.timed ? this._modeRules.timeLimit : 0;
    this._survAccum = 0;
    this._highAtStart = this._highScore;
  }

  dispose() { this._disposed = true; }

  // ============================================================ config from difficulty
  setModeRules(rules) {
    if (!rules) return;
    this._modeRules = {
      id: rules.id || 'endless',
      bossChanceMul: numOr(rules.bossChanceMul, 1),
      enemyHpMul: numOr(rules.enemyHpMul, 1),
      pickupsEnabled: rules.pickupsEnabled !== false,
      oneLife: !!rules.oneLife,
      timed: !!rules.timed,
      timeLimit: numOr(rules.timeLimit, 0),
    };
    // re-arm a timed run if we are not mid-run
    if (!this._started) this._modeTimer = this._modeRules.timed ? this._modeRules.timeLimit : 0;
  }

  setScoreMul(mul) { this._scoreMul = (typeof mul === 'number' && mul > 0) ? mul : 1; }

  // ============================================================ spawn planning
  spawnPlanFor(wave) {
    const w = Math.max(1, wave | 0);
    const base = (w <= 1) ? FIRST_WAVE : reinforcements(w);
    const total = base.dino + base.alienGrunt + base.alienShip + base.robot;
    return {
      wave: w,
      dino: base.dino, alienGrunt: base.alienGrunt, alienShip: base.alienShip, robot: base.robot,
      total,
      bossBias: this._modeRules.bossChanceMul,   // combat worker scales boss spawn chance by this
      enemyHpMul: this._modeRules.enemyHpMul,    // and enemy HP by this (Last Stand toughness)
    };
  }

  advanceWave() {
    if (this._over || this._disposed) return;
    const prev = this._wave;
    this._wave = prev + 1;

    if (this.victoryWave > 0 && this._wave > this.victoryWave) {
      this._triggerEnd('victory');
      this._call(this.opts.onVictory, { wave: this.victoryWave, score: Math.round(this._score) });
      return;
    }

    const plan = this.spawnPlanFor(this._wave);
    this._call(this.opts.onRequestSpawn, plan);
    this._call(this.opts.onWave, { wave: this._wave });
    // award the wave we just finished (prev>=1); wire onWaveCleared -> progression.
    if (prev >= 1) this._call(this.opts.onWaveCleared, prev);
  }

  // ============================================================ live tracking
  setRemaining(aliveCount) {
    this._remaining = Math.max(0, aliveCount | 0);
    if (!this._started || this._over) return;
    if (this._remaining <= 0) this.advanceWave();
  }

  onKill(count, _rank) {
    if (this._over || !this._started) return;
    const n = Math.max(1, count | 0);
    this._comboTimer = 0;
    const prevMult = this._comboMult();
    this._comboKills += n;
    const mult = this._comboMult();
    const mul = (typeof this.opts.getScoreMul === 'function') ? (this._safeNum(this.opts.getScoreMul, this._scoreMul)) : this._scoreMul;
    const gained = POINTS_PER_KILL * n * mult * mul;
    this._score += gained;
    this._bumpHigh();
    this._checkComboMilestone(mult);
    this._checkScoreMilestone();
    if (mult > prevMult && mult >= 2) this._call(this.opts.onCombo, { mult, name: COMBO_NAMES[mult] || null });
    this._call(this.opts.onScore, Math.round(this._score));
  }

  onPlayerDeath() {
    if (this._over) return;
    this._triggerEnd('defeat');
    this._call(this.opts.onDefeat, { wave: this._wave, score: Math.round(this._score) });
  }

  update(dt) {
    if (this._disposed || !this._started || this._over) return;
    const d = (dt > 0 && dt < 1) ? dt : 0.016;
    this._runClock += d;

    // combo decay
    if (this._comboKills > 0) {
      this._comboTimer += d;
      if (this._comboTimer >= COMBO_WINDOW) {
        this._comboKills = 0;
        this._comboTierShown = 0;
      }
    }

    // mode timers
    const id = this._modeRules.id;
    if (id === 'timeattack') {
      this._modeTimer -= d;
      if (this._modeTimer <= 0) {
        this._modeTimer = 0;
        this._triggerEnd('timeup');
        this._call(this.opts.onTimeUp, { score: Math.round(this._score) });
      }
    } else if (id === 'laststand') {
      this._survAccum += SURVIVAL_RATE * d;
      if (this._survAccum >= 1) {
        const add = Math.floor(this._survAccum);
        this._survAccum -= add;
        this._score += add;
        this._bumpHigh();
        this._call(this.opts.onScore, Math.round(this._score));
      }
    }
  }

  // ============================================================ getters
  get wave() { return this._wave; }
  get score() { return Math.round(this._score); }
  get highScore() { return Math.round(this._highScore); }
  get comboMult() { return this._comboActive() ? this._comboMult() : 1; }
  get isOver() { return this._over; }
  get started() { return this._started; }

  getState() {
    const s = this._state;
    s.wave = this._wave;
    s.remaining = this._remaining;
    s.score = Math.round(this._score);
    s.highScore = Math.round(this._highScore);
    s.comboMult = this.comboMult;
    s.comboActive = this._comboActive();
    s.mode = this._modeRules.id;
    s.timeLeft = (this._modeRules.id === 'timeattack') ? Math.max(0, this._modeTimer) : 0;
    s.runClock = this._runClock;
    s.started = this._started;
    s.over = this._over;
    s.result = this._result;
    s.newHigh = this._score > this._highAtStart && this._score > 0;
    return s;
  }

  // ============================================================ internals
  _comboMult() { return Math.min(COMBO_MAX, 1 + Math.floor(this._comboKills / COMBO_STEP)); }
  _comboActive() { return this._comboKills > 0 && this._comboTimer < COMBO_WINDOW; }

  _triggerEnd(result) {
    this._over = true;
    this._result = result;
    this._bumpHigh();
    this._saveHigh();
  }

  _checkComboMilestone(mult) {
    let crossed = 0;
    for (let i = 0; i < COMBO_TIERS.length; i++) {
      const T = COMBO_TIERS[i];
      if (mult >= T && this._comboTierShown < T) crossed = T;
    }
    if (crossed) {
      this._comboTierShown = crossed;
      this._call(this.opts.onCombo, { mult, name: COMBO_NAMES[crossed] || null });
    }
  }

  _checkScoreMilestone() {
    let crossed = -1;
    while (this._milestoneIdx < SCORE_MILESTONES.length && this._score >= SCORE_MILESTONES[this._milestoneIdx]) {
      crossed = SCORE_MILESTONES[this._milestoneIdx];
      this._milestoneIdx++;
    }
    if (crossed >= 0) this._call(this.opts.onMilestone, crossed);
  }

  _bumpHigh() { if (this._score > this._highScore) { this._highScore = this._score; this._saveHigh(); } }

  _loadHigh() {
    try { const v = parseInt(localStorage.getItem(LS_HIGH) || '0', 10); return Number.isFinite(v) ? v : 0; } catch (e) { return 0; }
  }
  _saveHigh() {
    if (!this._persistHigh) return;
    try { localStorage.setItem(LS_HIGH, String(Math.round(this._highScore))); } catch (e) { /* noop */ }
  }

  _call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }
  _call0(fn) { if (typeof fn === 'function') { try { fn(); } catch (e) { /* noop */ } } }
  _safeNum(fn, def) { if (typeof fn !== 'function') return def; try { const v = fn(); return Number.isFinite(v) ? v : def; } catch (e) { return def; } }
}

function numOr(v, def) { return Number.isFinite(v) ? v : def; }

export default WaveDirector;
