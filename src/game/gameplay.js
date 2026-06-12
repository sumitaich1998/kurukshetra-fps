/**
 * GameDirector — self-contained gameplay layer for "Kurukshetra: Dinosaur Yuddha".
 *
 * Owns its OWN themed DOM HUD (built via document.createElement, scoped to a
 * `gd-` prefix + an injected <style>, so it never collides with index.html) and
 * a small instanced pickup system in the 3D scene. The coordinator only needs to
 * construct it, pass a few callbacks, and call the public methods each frame.
 *
 * It does NOT import or edit any other module — scene/camera/samplers/audio/
 * effects all arrive through `opts`, and every external call is null-guarded so
 * the module is robust if a dependency is missing.
 *
 * Public API:
 *   new GameDirector(opts)
 *   update(dt)              — drive pickups + combo decay + HUD (allocation-light)
 *   onKill(count = 1)       — award score (× difficulty scoreMul), bump combo
 *   onWave(n)               — animated "WAVE n" banner; victory past victoryWave
 *   setRemaining(n)         — objective readout; victory when last wave is cleared
 *   onPlayerDeath()         — themed Game Over overlay
 *   pause() / resume() / togglePause()  — pause menu + freeze hooks
 *   showDifficulty()        — show the difficulty chooser (freezes while open)
 *   showModeSelect(onClose) — show the game-mode chooser; onClose chains the next chooser
 *   startRun()              — begin the mode run clock (auto-begins otherwise)
 *   showHowTo(fromPause)    — show the How To Play overlay (auto-shows once on first run)
 *   reset()                 — restart internal state (no reload)
 *   dispose()               — tear down DOM + scene meshes + listeners
 *   getters: score, combo, highScore, isPaused, difficulty, radar,
 *            mode, modeRules ({ id, bossChanceMul, enemyHpMul, pickupsEnabled, oneLife, timed })
 *
 * opts = {
 *   scene, camera, terrainSampler,
 *   getPlayerPos() -> THREE.Vector3,
 *   addAmmo(n), healPlayer(n),
 *   getPlayerHP() -> { hp, maxHp }, getAmmo() -> { ammo, reserve },
 *   audio, effects, onRestart(), victoryWave = 10,
 *   onPause(), onResume(),                          // freeze sim + release/lock pointer
 *   setMasterVolume(0..1), setSensitivity(0.3..2.5),
 *   onDifficultyChange({ id, label, playerHP, enemyDamageMul, scoreMul }),
 *   onModeChange({ id, bossChanceMul, enemyHpMul, pickupsEnabled, oneLife, timed }),
 *   getBlips() -> { blips:[{x,z,kind}], px, pz, yaw },  // enables the radar (pickups auto-added)
 *   radarRange = 120, radarSize = 120,
 * }
 */
import * as THREE from 'three';
import { Radar } from './radar.js';

const LS_KEY = 'kurukshetra.highScore';
const TAU = Math.PI * 2;

// --- scoring / combo ---
const POINTS_PER_KILL = 100;
const COMBO_WINDOW = 3.0;   // seconds without a kill before the combo resets
const COMBO_STEP = 3;       // kills needed per +1 multiplier
const COMBO_MAX = 10;

// --- pickups ---
const MAX_PICKUPS = 8;
const PICKUP_INTERVAL = 7.5;    // seconds between ambient spawns
const COLLECT_RADIUS = 2.4;
const KILL_DROP_CHANCE = 0.08;  // per kill, chance of a bonus "bump" drop
const SPAWN_MIN_R = 9;
const SPAWN_MAX_R = 22;
const HOVER = 1.15;             // hover height above the sampled ground
const HEALTH_AMOUNT = 1500;
const AMMO_AMOUNT = 60;

const TYPE_HEALTH = 0;
const TYPE_AMMO = 1;

// --- settings + difficulty ("feels finished" layer) ---
const LS_VOL = 'kurukshetra.masterVolume';
const LS_SENS = 'kurukshetra.sensitivity';
const LS_DIFF = 'kurukshetra.difficulty';
const DEFAULT_VOLUME = 0.8;
const DEFAULT_SENS = 1.0;
const DEFAULT_DIFFICULTY = 'pilgrim';
const SENS_MIN = 0.3;
const SENS_MAX = 2.5;
// --- game modes ---
const LS_MODE = 'kurukshetra.mode';
const DEFAULT_MODE = 'endless';
const TIME_ATTACK_SECONDS = 180; // Time Attack length (3:00)
const SURVIVAL_RATE = 10;        // Last Stand score per second survived
const MODES = [
  { id: 'endless',    label: 'Endless',     desc: 'Survive escalating waves, without end.' },
  { id: 'timeattack', label: 'Time Attack', desc: 'Score as high as you can in 3:00.' },
  { id: 'laststand',  label: 'Last Stand',  desc: 'One life, no pickups, tougher foes.' },
  { id: 'bossrush',   label: 'Boss Rush',   desc: 'Relentless boss waves, back to back.' },
];
const DIFFICULTIES = [
  { id: 'pilgrim',     label: 'Pilgrim',     desc: 'A gentle pilgrimage \u2014 near-invincible.', playerHP: 10000, enemyDamageMul: 0.5, scoreMul: 0.5 },
  { id: 'warrior',     label: 'Warrior',     desc: 'A fair and honest battle.',                   playerHP: 600,   enemyDamageMul: 1.0, scoreMul: 1.0 },
  { id: 'maharathi',   label: 'Maharathi',   desc: 'For seasoned champions.',                     playerHP: 300,   enemyDamageMul: 1.6, scoreMul: 1.5 },
  { id: 'chakravyuha', label: 'Chakravyuha', desc: 'The inescapable formation \u2014 insane.',    playerHP: 150,   enemyDamageMul: 2.4, scoreMul: 2.25 },
];

// --- onboarding + game feel ---
const LS_HOWTO = 'kurukshetra.howtoSeen';
const LS_HAPTICS = 'kurukshetra.haptics';
const FLASH_DMG = 0;
const FLASH_HEAL = 1;
const FLASH_DECAY = 3.2;                     // screen-flash fade speed (~0.3s)
const COMBO_TIERS = [3, 5, 10];
const COMBO_NAMES = { 3: 'BLOODTHIRST', 5: 'RAMPAGE', 10: 'DIVINE WRATH' };
const SCORE_MILESTONES = [1000, 2500, 5000, 10000, 25000, 50000, 100000, 250000, 500000];
const VIBE_MIN_GAP = 40;                     // ms between haptic pulses (rate-limit)

// Theme (matches index.html): golden #ffd76b, dark maroon panels, #b8860b borders.
const STYLE = `
#gd-hud { position:fixed; inset:0; pointer-events:none; z-index:50;
  font-family:'Georgia','Times New Roman',serif; color:#f5d089; }
#gd-top { position:absolute; top:12px; left:50%; transform:translateX(-50%);
  display:flex; flex-direction:column; align-items:center; gap:6px; }
#gd-score { background:linear-gradient(135deg, rgba(60,20,10,0.85), rgba(30,10,5,0.85));
  border:1px solid #b8860b; border-radius:8px; padding:7px 20px; text-align:center;
  box-shadow:0 4px 16px rgba(0,0,0,0.5); min-width:210px; }
#gd-score .gd-lbl { color:#d4a55a; font-size:10px; letter-spacing:3px; }
#gd-score .gd-score-val { color:#fff3d0; font-size:27px; font-weight:bold; letter-spacing:1px; line-height:1.05; }
#gd-best { color:#c9a565; font-size:11px; letter-spacing:1px; margin-top:2px; }
#gd-combo { margin-top:5px; display:none; }
#gd-combo .gd-combo-num { color:#ffd76b; font-size:16px; font-weight:bold;
  text-shadow:0 0 8px rgba(255,180,80,0.65); display:inline-block; }
#gd-combo-bar-outer { width:100%; height:3px; background:#2a0a05; border:1px solid #6b3a1a;
  border-radius:2px; margin-top:3px; overflow:hidden; }
#gd-combo-bar { height:100%; width:100%; transform-origin:left center;
  background:linear-gradient(90deg,#ffd76b,#e67e22); }
#gd-objective { color:#e8c789; font-size:12px; letter-spacing:1.5px;
  background:rgba(20,8,4,0.55); border:1px solid #6b3a1a; border-radius:6px;
  padding:3px 14px; text-shadow:0 1px 4px rgba(0,0,0,0.85); }
#gd-timer { display:none; font-family:'Courier New',monospace; font-weight:bold; font-size:22px;
  letter-spacing:2px; color:#fff3d0; padding:2px 14px; border-radius:8px;
  background:linear-gradient(135deg, rgba(60,20,10,0.82), rgba(30,10,5,0.82)); border:1px solid #b8860b;
  text-shadow:0 0 10px rgba(255,180,80,0.5), 0 2px 6px rgba(0,0,0,0.9); }
#gd-timer.gd-urgent { color:#ff7a55; border-color:#e0633a; text-shadow:0 0 12px rgba(255,90,60,0.75); }
#gd-modeline { color:#c9a565; font-size:10px; letter-spacing:3px; }
#gd-banner { position:absolute; top:34%; left:50%; transform:translate(-50%,-50%);
  font-size:clamp(34px,8vw,66px); font-weight:bold; color:#ffd76b; letter-spacing:5px;
  text-align:center; white-space:nowrap; opacity:0; pointer-events:none;
  text-shadow:0 0 26px rgba(255,180,80,0.6), 0 4px 14px rgba(0,0,0,0.9); }
#gd-toasts { position:absolute; top:57%; left:50%; transform:translateX(-50%);
  display:flex; flex-direction:column; align-items:center; gap:4px; }
.gd-toast { font-size:21px; font-weight:bold; text-shadow:0 2px 8px rgba(0,0,0,0.9);
  animation:gd-toast-anim 1.5s ease forwards; }
#gd-overlay { position:fixed; inset:0; z-index:200; display:none; opacity:0;
  flex-direction:column; justify-content:center; align-items:center; text-align:center;
  padding:24px; pointer-events:auto; transition:opacity 0.5s ease;
  background:radial-gradient(ellipse at center, rgba(42,14,8,0.92) 0%, rgba(6,2,2,0.96) 100%);
  font-family:'Georgia','Times New Roman',serif; }
#gd-overlay.gd-show { display:flex; opacity:1; }
#gd-overlay .gd-ov-card { background:linear-gradient(135deg, rgba(60,20,10,0.96), rgba(30,10,5,0.96));
  border:1px solid #b8860b; border-radius:14px; padding:30px 38px; max-width:min(440px,90vw);
  box-shadow:0 10px 40px rgba(0,0,0,0.7); }
#gd-ov-title { font-size:clamp(30px,7vw,52px); letter-spacing:3px; margin-bottom:8px; color:#ffd76b;
  text-shadow:0 0 22px rgba(255,180,80,0.45); }
#gd-ov-sub { color:#d4a55a; font-style:italic; font-size:15px; margin-bottom:6px; line-height:1.5; }
#gd-ov-new { color:#9fe07a; font-size:13px; letter-spacing:2px; margin-bottom:14px; font-weight:bold; }
.gd-ov-row { display:flex; justify-content:space-between; gap:30px; padding:4px 2px;
  font-size:16px; border-top:1px solid rgba(184,134,11,0.3); }
.gd-ov-row .gd-ov-k { color:#d4a55a; } .gd-ov-row .gd-ov-v { color:#fff3d0; font-weight:bold; }
#gd-ov-btn { margin-top:20px; background:linear-gradient(135deg, #b8860b, #8b6508); color:#1a0a05;
  border:2px solid #ffd76b; padding:14px 36px; font-size:19px; font-weight:bold; border-radius:8px;
  cursor:pointer; pointer-events:auto; font-family:inherit; letter-spacing:2px;
  box-shadow:0 4px 16px rgba(255,180,80,0.3); transition:transform 0.15s ease; }
#gd-ov-btn:active { transform:scale(0.97); }
@keyframes gd-banner-anim {
  0% { opacity:0; transform:translate(-50%,-50%) scale(0.7); }
  16% { opacity:1; transform:translate(-50%,-50%) scale(1.06); }
  30% { transform:translate(-50%,-50%) scale(1.0); }
  74% { opacity:1; }
  100% { opacity:0; transform:translate(-50%,-50%) scale(1.08); } }
@keyframes gd-toast-anim {
  0% { opacity:0; transform:translateY(14px) scale(0.9); }
  18% { opacity:1; transform:translateY(0) scale(1); }
  72% { opacity:1; }
  100% { opacity:0; transform:translateY(-26px) scale(1); } }
@keyframes gd-combo-pulse {
  0% { transform:scale(1.5); } 100% { transform:scale(1); } }

/* --- pause button + modal (pause menu / difficulty chooser) --- */
#gd-pause-btn { position:fixed; top:12px; right:60px; z-index:60; width:40px; height:40px;
  border-radius:8px; background:linear-gradient(135deg, rgba(184,134,11,0.85), rgba(120,80,5,0.85));
  border:1px solid #ffd76b; cursor:pointer; pointer-events:auto; display:flex; gap:5px;
  align-items:center; justify-content:center; box-shadow:0 2px 10px rgba(0,0,0,0.5); }
#gd-pause-btn:active { transform:scale(0.94); }
#gd-pause-btn .gd-bar { width:4px; height:15px; background:#1a0a05; border-radius:1px; }
.gd-modal { position:fixed; inset:0; z-index:210; display:none; opacity:0; padding:20px;
  flex-direction:column; justify-content:center; align-items:center; text-align:center;
  background:radial-gradient(ellipse at center, rgba(30,12,8,0.9) 0%, rgba(6,2,2,0.95) 100%);
  pointer-events:auto; transition:opacity 0.3s ease; font-family:'Georgia','Times New Roman',serif; }
.gd-modal.gd-show { display:flex; opacity:1; }
#gd-diffchooser { z-index:215; }
#gd-modechooser { z-index:215; }
.gd-modal-card { background:linear-gradient(135deg, rgba(60,20,10,0.96), rgba(30,10,5,0.96));
  border:1px solid #b8860b; border-radius:14px; padding:22px 26px; width:100%; max-width:min(460px,92vw);
  max-height:90vh; overflow-y:auto; box-shadow:0 10px 40px rgba(0,0,0,0.7); }
.gd-modal-title { font-size:clamp(26px,6vw,40px); letter-spacing:3px; color:#ffd76b; margin-bottom:12px;
  text-shadow:0 0 20px rgba(255,180,80,0.4); }
.gd-btn { display:block; width:100%; margin:8px 0; padding:12px 20px; font-size:17px; font-weight:bold;
  background:linear-gradient(135deg,#b8860b,#8b6508); color:#1a0a05; border:2px solid #ffd76b;
  border-radius:8px; cursor:pointer; pointer-events:auto; font-family:inherit; letter-spacing:1.5px;
  transition:transform 0.12s ease; }
.gd-btn:active { transform:scale(0.97); }
.gd-btn.gd-btn-sec { background:rgba(40,16,8,0.9); color:#e8c789; border:1px solid #6b3a1a; }
.gd-section { text-align:left; margin:15px 0 2px; color:#d4a55a; font-size:12px; letter-spacing:2px;
  border-top:1px solid rgba(184,134,11,0.3); padding-top:11px; }
.gd-slider-row { display:flex; align-items:center; gap:10px; padding:7px 0; }
.gd-slider-row .gd-slbl { color:#e8c789; font-size:13px; min-width:104px; text-align:left; }
.gd-slider-row .gd-sval { color:#fff3d0; font-size:13px; font-weight:bold; min-width:44px; text-align:right; }
.gd-slider { flex:1; -webkit-appearance:none; appearance:none; height:5px; border-radius:3px;
  background:#2a0a05; border:1px solid #6b3a1a; outline:none; pointer-events:auto; }
.gd-slider::-webkit-slider-thumb { -webkit-appearance:none; appearance:none; width:18px; height:18px;
  border-radius:50%; background:linear-gradient(135deg,#ffd76b,#b8860b); border:1px solid #8b6508; cursor:pointer; }
.gd-slider::-moz-range-thumb { width:18px; height:18px; border-radius:50%; border:1px solid #8b6508;
  background:linear-gradient(135deg,#ffd76b,#b8860b); cursor:pointer; }
.gd-howto { display:none; text-align:left; color:#c9a565; font-size:13px; line-height:1.7; margin:6px 0;
  background:rgba(20,8,4,0.5); border:1px solid #6b3a1a; border-radius:8px; padding:10px 14px; }
.gd-howto.gd-show { display:block; }
.gd-diff-grid { display:flex; flex-direction:column; gap:8px; }
.gd-diff-opt { text-align:left; background:rgba(40,16,8,0.9); border:1px solid #6b3a1a; border-radius:8px;
  padding:10px 14px; cursor:pointer; pointer-events:auto; transition:all 0.12s ease; }
.gd-diff-opt:active { transform:scale(0.99); }
.gd-diff-opt.gd-active { background:linear-gradient(135deg, rgba(184,134,11,0.35), rgba(120,80,5,0.25)); border-color:#ffd76b; }
.gd-diff-opt .gd-diff-name { color:#ffd76b; font-size:16px; font-weight:bold; letter-spacing:1px; }
.gd-diff-opt .gd-diff-desc { color:#c9a565; font-size:12px; font-style:italic; margin-top:2px; }
.gd-diff-opt .gd-diff-stats { color:#9d8048; font-size:11px; margin-top:3px; letter-spacing:0.5px; }
.gd-toggle { margin-left:auto; background:rgba(40,16,8,0.9); border:1px solid #6b3a1a; color:#e8c789;
  border-radius:6px; padding:6px 16px; font-family:inherit; font-size:13px; cursor:pointer; pointer-events:auto; min-width:54px; }
.gd-toggle.gd-on { background:linear-gradient(135deg,#b8860b,#8b6508); color:#1a0a05; border-color:#ffd76b; font-weight:bold; }

/* --- first-run How To Play overlay --- */
#gd-howto-ov { z-index:95; } /* below the start screen (100) so it reveals once the player begins; raised to 220 when opened from pause */
.gd-howto-grid { text-align:left; margin:4px 0 8px; }
.gd-howto-row { display:flex; gap:12px; padding:6px 0; border-top:1px solid rgba(184,134,11,0.22); }
.gd-howto-k { color:#ffd76b; font-weight:bold; font-size:14px; min-width:120px; }
.gd-howto-v { color:#d4c39a; font-size:13px; line-height:1.45; flex:1; }

/* --- damage / heal screen flash (vignette) --- */
#gd-flash { position:fixed; inset:0; z-index:55; pointer-events:none; opacity:0; }

/* --- milestone callout + score popup (event-driven, single reused element each) --- */
#gd-callout { position:absolute; top:22%; left:50%; transform:translate(-50%,-50%);
  font-size:clamp(22px,5vw,40px); font-weight:bold; color:#ffd76b; letter-spacing:3px; white-space:nowrap;
  text-align:center; opacity:0; pointer-events:none;
  text-shadow:0 0 18px rgba(255,180,80,0.7), 0 3px 10px rgba(0,0,0,0.9); }
#gd-scorepop { position:absolute; top:50%; left:56%; font-size:19px; font-weight:bold; color:#fff3d0;
  opacity:0; pointer-events:none; text-shadow:0 2px 6px rgba(0,0,0,0.9), 0 0 10px rgba(255,180,80,0.5); }
@keyframes gd-callout-anim {
  0% { opacity:0; transform:translate(-50%,-50%) scale(0.6); }
  18% { opacity:1; transform:translate(-50%,-50%) scale(1.12); }
  32% { transform:translate(-50%,-50%) scale(1.0); }
  72% { opacity:1; }
  100% { opacity:0; transform:translate(-50%,-50%) scale(1.05); } }
@keyframes gd-scorepop-anim {
  0% { opacity:0; transform:translateY(6px) scale(0.9); }
  20% { opacity:1; transform:translateY(0) scale(1); }
  70% { opacity:1; }
  100% { opacity:0; transform:translateY(-22px) scale(1); } }
`;

export class GameDirector {
  constructor(opts = {}) {
    this.opts = opts;
    this.victoryWave = opts.victoryWave ?? 10;

    // --- state ---
    this._score = 0;
    this._highScore = this._loadHigh();
    this._highAtStart = this._highScore;
    this._comboKills = 0;
    this._comboTimer = 0;
    this._totalKills = 0;
    this._wave = 0;
    this._remaining = 0;
    this._over = false;
    this._spawnTimer = 0;
    this._activeCount = 0;
    this._hasPlayerPos = false;
    this._disposed = false;
    this._paused = false;
    this._frozenForChooser = false;
    this._diffFromPause = false;
    this._volume = DEFAULT_VOLUME;
    this._sensitivity = DEFAULT_SENS;
    this._difficulty = DIFFICULTIES.find((x) => x.id === DEFAULT_DIFFICULTY) || DIFFICULTIES[0];
    // game-mode state
    this._mode = MODES.find((x) => x.id === DEFAULT_MODE) || MODES[0];
    this._runStarted = false;       // run clock begins when play starts (chooser close / first kill / startRun)
    this._runClock = 0;             // seconds survived this run
    this._modeTimer = TIME_ATTACK_SECONDS; // Time Attack countdown
    this._survAccum = 0;            // fractional Last Stand survival points
    this._shownTimer = '';          // last drawn timer string (no per-frame DOM thrash)
    this._modeFromPause = false;
    this._modeOnClose = null;       // chain the next start-flow chooser
    // onboarding + game-feel state
    this._haptics = (this._loadStr(LS_HAPTICS) !== '0'); // default ON
    this._howtoAutoChecked = false;
    this._lastHp = 0;
    this._resyncHp = true;          // re-baseline HP on next update (avoid false flash on diff/reset/respawn)
    this._flashA = 0;
    this._flashKind = -1;
    this._comboTierShown = 0;       // highest combo tier announced this streak
    this._milestoneIdx = 0;         // next score-milestone index
    this._lastVibe = 0;

    // HUD change-tracking (write DOM text only when these differ)
    this._shownScore = -1;
    this._shownHigh = -1;
    this._shownMult = -1;
    this._shownWave = -1;
    this._shownRem = -1;
    this._hudDirty = true;
    this._objectiveDirty = true;

    // --- scratch (no per-frame allocation) ---
    this._m4 = new THREE.Matrix4();
    this._zeroM4 = new THREE.Matrix4().makeScale(0, 0, 0);
    this._q = new THREE.Quaternion();
    this._euler = new THREE.Euler(0, 0, 0, 'YXZ');
    this._vPos = new THREE.Vector3();
    this._vScl = new THREE.Vector3(1, 1, 1);
    this._playerPos = new THREE.Vector3();
    this._up = new THREE.Vector3(0, 1, 0);
    this._vSpark = new THREE.Vector3();

    this._pickups = [];
    for (let i = 0; i < MAX_PICKUPS; i++) {
      this._pickups.push({ active: false, type: TYPE_HEALTH, x: 0, y: 0, z: 0, baseY: 0, rot: 0, spin: 1, phase: 0 });
    }

    this._buildPickupMeshes();
    this._buildDom();
    this._buildPauseUI();
    this._buildDifficultyUI();
    this._buildModeUI();
    this._buildFeedbackUI();
    this._buildHowTo();
    this._refreshHud();
    this._refreshObjective();
    this._applySettingsOnLoad();
    this._setDifficulty(this._loadStr(LS_DIFF) || DEFAULT_DIFFICULTY);
    this._setMode(this._loadStr(LS_MODE) || DEFAULT_MODE);
    this._bindGlobalEvents();

    // Radar/minimap (only if the coordinator supplies a blip source). The radar
    // is fed via _collectBlips() so this module can inject its own pickup blips.
    this._radar = null;
    this._pkBlips = [];
    if (typeof opts.getBlips === 'function') {
      for (let i = 0; i < MAX_PICKUPS; i++) this._pkBlips.push({ x: 0, z: 0, kind: 'ammo' });
      this._radar = new Radar({
        getBlips: () => this._collectBlips(),
        range: opts.radarRange || 120,
        size: opts.radarSize || 120,
      });
    }
  }

  // ============================================================ scene meshes
  _buildPickupMeshes() {
    const scene = this.opts.scene;
    // Health = green/white gem; ammo = gold crate. Emissive so they glow/read.
    const healthGeo = new THREE.OctahedronGeometry(0.55, 0);
    const ammoGeo = new THREE.BoxGeometry(0.72, 0.72, 0.72);
    this._healthMat = new THREE.MeshStandardMaterial({
      color: 0x6dffae, emissive: 0x21d678, emissiveIntensity: 0.9, roughness: 0.35, metalness: 0.0,
    });
    this._ammoMat = new THREE.MeshStandardMaterial({
      color: 0xffd76b, emissive: 0xffac2e, emissiveIntensity: 0.85, roughness: 0.5, metalness: 0.35,
    });
    this._healthMesh = new THREE.InstancedMesh(healthGeo, this._healthMat, MAX_PICKUPS);
    this._ammoMesh = new THREE.InstancedMesh(ammoGeo, this._ammoMat, MAX_PICKUPS);
    for (const m of [this._healthMesh, this._ammoMesh]) {
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      m.frustumCulled = false;
      m.castShadow = false;
      m.receiveShadow = false;
      for (let i = 0; i < MAX_PICKUPS; i++) m.setMatrixAt(i, this._zeroM4);
      m.instanceMatrix.needsUpdate = true;
      if (scene) scene.add(m);
    }
  }

  // ============================================================ DOM
  _el(tag, id, cls, parent) {
    const e = document.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  _buildDom() {
    this._style = document.createElement('style');
    this._style.id = 'gd-style';
    this._style.textContent = STYLE;
    document.head.appendChild(this._style);

    const root = this._el('div', 'gd-hud', null, document.body);
    this._root = root;

    const top = this._el('div', 'gd-top', null, root);
    const score = this._el('div', 'gd-score', null, top);
    this._el('div', null, 'gd-lbl', score).textContent = 'SCORE';
    this._scoreEl = this._el('div', null, 'gd-score-val', score);
    this._scoreEl.textContent = '0';
    this._bestEl = this._el('div', 'gd-best', null, score);
    this._bestEl.textContent = 'BEST 0';
    const combo = this._el('div', 'gd-combo', null, score);
    this._comboEl = combo;
    this._comboNumEl = this._el('span', null, 'gd-combo-num', combo);
    this._comboNumEl.textContent = '\u00d72';
    const barOuter = this._el('div', 'gd-combo-bar-outer', null, combo);
    this._comboBarEl = this._el('div', 'gd-combo-bar', null, barOuter);

    this._objEl = this._el('div', 'gd-objective', null, top);
    this._objEl.textContent = 'WAVE 1';

    this._timerEl = this._el('div', 'gd-timer', null, top);      // Time Attack / Last Stand clock
    this._modeLineEl = this._el('div', 'gd-modeline', null, top); // current mode label

    this._bannerEl = this._el('div', 'gd-banner', null, root);
    this._toastsEl = this._el('div', 'gd-toasts', null, root);

    // Overlay (game over / victory) — separate, pointer-events enabled.
    const ov = this._el('div', 'gd-overlay', null, document.body);
    this._overlayEl = ov;
    const card = this._el('div', null, 'gd-ov-card', ov);
    this._ovTitleEl = this._el('div', 'gd-ov-title', null, card);
    this._ovSubEl = this._el('div', 'gd-ov-sub', null, card);
    this._ovNewEl = this._el('div', 'gd-ov-new', null, card);
    this._ovNewEl.textContent = 'NEW HIGH SCORE!';
    const rowS = this._el('div', null, 'gd-ov-row', card);
    this._el('span', null, 'gd-ov-k', rowS).textContent = 'Final Score';
    this._ovScoreEl = this._el('span', null, 'gd-ov-v', rowS);
    const rowB = this._el('div', null, 'gd-ov-row', card);
    this._el('span', null, 'gd-ov-k', rowB).textContent = 'High Score';
    this._ovBestEl = this._el('span', null, 'gd-ov-v', rowB);
    this._ovBtnEl = this._el('button', 'gd-ov-btn', null, card);
    this._ovBtnEl.textContent = 'FIGHT AGAIN';
    this._ovBtnEl.addEventListener('click', () => this._restart());
  }

  // ============================================================ public API
  onKill(count = 1) {
    if (this._over) return;
    this._beginRun(); // first combat starts the run clock (safety net if startRun wasn't called)
    const n = Math.max(1, count | 0);
    this._comboTimer = 0;
    const prevMult = this._comboMult();
    this._comboKills += n;
    this._totalKills += n;
    const mult = this._comboMult();
    const scoreMul = (this._difficulty && this._difficulty.scoreMul) || 1;
    const gained = POINTS_PER_KILL * n * mult * scoreMul;
    this._score += gained;
    if (this._score > this._highScore) { this._highScore = this._score; this._persist(); }
    this._scorePop('+' + this._fmt(gained));
    this._checkComboMilestone(mult);
    this._checkScoreMilestone();
    if (n >= 3) this._vibrate([22, 28, 22]); // charged-blast / multi-kill burst
    // chance "bump" drop near the player (count-scaled so multi-kills drop more)
    if (this._hasPlayerPos && Math.random() < 1 - Math.pow(1 - KILL_DROP_CHANCE, n)) {
      this._spawnPickup();
    }
    if (mult > prevMult && mult >= 2) this._pulseCombo();
    this._hudDirty = true;
    this._refreshHud(); // immediate response (clears the dirty flag -> no double write)
  }

  onWave(n) {
    if (this._over) return;
    this._wave = n | 0;
    if (this._wave > this.victoryWave) { this._triggerVictory(); return; }
    this._showBanner('WAVE ' + this._wave);
    this._spawnPickup(TYPE_AMMO); // a small reward each wave
    this._objectiveDirty = true;
    this._refreshObjective();
  }

  setRemaining(n) {
    this._remaining = Math.max(0, n | 0);
    this._objectiveDirty = true;
    this._refreshObjective();
    if (this._remaining <= 0 && this._wave >= this.victoryWave && !this._over) {
      this._triggerVictory();
    }
  }

  onPlayerDeath() {
    if (this._over) return;
    this._over = true;
    this._resyncHp = true; // ignore the post-death HP reset/respawn delta
    this._persist();
    this._showOverlay({
      title: 'YOU HAVE FALLEN',
      accent: '#e0633a',
      subtitle: 'The wheel of dharma turns once more\u2026',
      btn: 'FIGHT AGAIN',
    });
  }

  update(dt) {
    if (this._disposed) return;
    // First-run How To Play (auto-shows once; z-layered to reveal after the start screen).
    if (!this._howtoAutoChecked) {
      this._howtoAutoChecked = true;
      if (!this._loadStr(LS_HOWTO)) {
        this.showHowTo(false);
        try { localStorage.setItem(LS_HOWTO, '1'); } catch (e) { /* noop */ }
      }
    }
    if (this._paused) return; // frozen while paused / choosing difficulty
    const d = (dt > 0 && dt < 1) ? dt : 0.016;

    const gp = this.opts.getPlayerPos && this.opts.getPlayerPos();
    if (gp) { this._playerPos.copy(gp); this._hasPlayerPos = true; }

    this._updateHpFeedback(d); // damage/heal vignette + haptics from getPlayerHP() deltas

    // Mode run clock (Time Attack countdown / Last Stand survival). Only ticks
    // while actually playing — update() already returned above when paused.
    if (this._runStarted && !this._over) {
      this._runClock += d;
      const id = this._mode.id;
      if (id === 'timeattack') {
        this._modeTimer -= d;
        if (this._modeTimer <= 0) { this._modeTimer = 0; this._triggerTimeUp(); }
      } else if (id === 'laststand') {
        this._survAccum += SURVIVAL_RATE * d;
        if (this._survAccum >= 1) {
          const add = Math.floor(this._survAccum);
          this._survAccum -= add;
          this._score += add;
          if (this._score > this._highScore) { this._highScore = this._score; this._persist(); }
          this._hudDirty = true;
        }
      }
      this._updateTimerHud();
    }

    if (!this._over) {
      // combo decay
      if (this._comboKills > 0) {
        this._comboTimer += d;
        if (this._comboTimer >= COMBO_WINDOW) {
          this._comboKills = 0;
          this._comboTierShown = 0; // reset milestone announcements for the next streak
          this._hudDirty = true;
        } else if (this._comboMult() >= 2) {
          const frac = 1 - this._comboTimer / COMBO_WINDOW;
          this._comboBarEl.style.transform = 'scaleX(' + (frac > 0 ? frac.toFixed(3) : '0') + ')';
        }
      }
      // ambient pickup spawning
      this._spawnTimer += d;
      if (this._spawnTimer >= PICKUP_INTERVAL) {
        this._spawnTimer = 0;
        if (this._activeCount < MAX_PICKUPS) this._spawnPickup();
      }
    }

    this._updatePickups(d);
    if (this._radar && !this._over) this._radar.update(d);
    this._refreshHud();
    this._refreshObjective();
  }

  reset() {
    this._score = 0;
    this._comboKills = 0;
    this._comboTimer = 0;
    this._totalKills = 0;
    this._wave = 0;
    this._remaining = 0;
    this._over = false;
    this._spawnTimer = 0;
    this._highAtStart = this._highScore;
    for (let i = 0; i < this._pickups.length; i++) this._pickups[i].active = false;
    this._activeCount = 0;
    this._hideAllPickups();
    if (this._overlayEl) this._overlayEl.classList.remove('gd-show');
    if (this._pauseEl) this._pauseEl.classList.remove('gd-show');
    if (this._diffChooserEl) this._diffChooserEl.classList.remove('gd-show');
    if (this._modeChooserEl) this._modeChooserEl.classList.remove('gd-show');
    if (this._howtoEl) this._howtoEl.classList.remove('gd-show');
    this._frozenForChooser = false;
    this._diffFromPause = false;
    this._modeFromPause = false;
    this._modeOnClose = null;
    // re-arm the run (mode itself persists)
    this._runStarted = false;
    this._runClock = 0;
    this._modeTimer = TIME_ATTACK_SECONDS;
    this._survAccum = 0;
    this._shownTimer = '';
    this._freeze(false); // fires onResume only if we were paused
    if (this._comboEl) this._comboEl.style.display = 'none';
    this._comboTierShown = 0;
    this._milestoneIdx = 0;
    this._resyncHp = true;
    this._flashA = 0;
    if (this._flashEl) this._flashEl.style.opacity = '0';
    this._shownScore = -1; this._shownHigh = -1; this._shownMult = -1;
    this._shownWave = -1; this._shownRem = -1;
    this._hudDirty = true; this._objectiveDirty = true;
    this._refreshHud();
    this._refreshObjective();
    this._refreshModeHud();
  }

  dispose() {
    this._disposed = true;
    if (this._style && this._style.parentNode) this._style.parentNode.removeChild(this._style);
    if (this._root && this._root.parentNode) this._root.parentNode.removeChild(this._root);
    if (this._overlayEl && this._overlayEl.parentNode) this._overlayEl.parentNode.removeChild(this._overlayEl);
    if (this._pauseBtn && this._pauseBtn.parentNode) this._pauseBtn.parentNode.removeChild(this._pauseBtn);
    if (this._pauseEl && this._pauseEl.parentNode) this._pauseEl.parentNode.removeChild(this._pauseEl);
    if (this._diffChooserEl && this._diffChooserEl.parentNode) this._diffChooserEl.parentNode.removeChild(this._diffChooserEl);
    if (this._modeChooserEl && this._modeChooserEl.parentNode) this._modeChooserEl.parentNode.removeChild(this._modeChooserEl);
    if (this._flashEl && this._flashEl.parentNode) this._flashEl.parentNode.removeChild(this._flashEl);
    if (this._howtoEl && this._howtoEl.parentNode) this._howtoEl.parentNode.removeChild(this._howtoEl);
    if (this._radar) this._radar.dispose();
    if (this._onVis) { try { document.removeEventListener('visibilitychange', this._onVis); } catch (e) { /* noop */ } }
    if (this._onKey) { try { document.removeEventListener('keydown', this._onKey); } catch (e) { /* noop */ } }
    const scene = this.opts.scene;
    for (const m of [this._healthMesh, this._ammoMesh]) {
      if (!m) continue;
      if (scene) scene.remove(m);
      if (m.geometry) m.geometry.dispose();
    }
    if (this._healthMat) this._healthMat.dispose();
    if (this._ammoMat) this._ammoMat.dispose();
  }

  get score() { return this._score; }
  get highScore() { return this._highScore; }
  get combo() { return this._comboActive() ? this._comboMult() : 1; }

  // ============================================================ internals
  _comboMult() { return Math.min(COMBO_MAX, 1 + Math.floor(this._comboKills / COMBO_STEP)); }
  _comboActive() { return this._comboKills > 0 && this._comboTimer < COMBO_WINDOW; }

  _spawnPickup(forceType) {
    if (this._mode.id === 'laststand') return false; // Last Stand: no pickups
    if (!this._hasPlayerPos) return false;
    let slot = -1;
    for (let i = 0; i < this._pickups.length; i++) { if (!this._pickups[i].active) { slot = i; break; } }
    if (slot < 0) return false;
    const ang = Math.random() * TAU;
    const r = SPAWN_MIN_R + Math.random() * (SPAWN_MAX_R - SPAWN_MIN_R);
    const x = this._playerPos.x + Math.cos(ang) * r;
    const z = this._playerPos.z + Math.sin(ang) * r;
    const gy = this.opts.terrainSampler ? this.opts.terrainSampler(x, z) : 0;
    const type = (forceType == null) ? this._chooseType() : forceType;
    const p = this._pickups[slot];
    p.active = true; p.type = type;
    p.x = x; p.z = z; p.baseY = gy + HOVER; p.y = p.baseY;
    p.rot = Math.random() * TAU; p.phase = Math.random() * TAU;
    p.spin = 0.8 + Math.random() * 0.9;
    this._activeCount++;
    return true;
  }

  _chooseType() {
    let wantH = 0.5, wantA = 0.5;
    const hp = this._safe(this.opts.getPlayerHP);
    if (hp && hp.maxHp) { if (hp.hp / hp.maxHp < 0.5) wantH = 0.8; }
    const am = this._safe(this.opts.getAmmo);
    if (am) { if (((am.ammo || 0) + (am.reserve || 0)) < 60) wantA = 0.8; }
    return Math.random() < wantH / (wantH + wantA) ? TYPE_HEALTH : TYPE_AMMO;
  }

  _updatePickups(d) {
    let dirty = false;
    for (let i = 0; i < this._pickups.length; i++) {
      const p = this._pickups[i];
      if (!p.active) continue;
      p.phase += d * 2.2;
      p.rot += d * p.spin;
      const y = p.baseY + Math.sin(p.phase) * 0.18;

      const dx = this._playerPos.x - p.x;
      const dz = this._playerPos.z - p.z;
      if (dx * dx + dz * dz < COLLECT_RADIUS * COLLECT_RADIUS) {
        this._collect(i, y);
        dirty = true;
        continue;
      }

      this._euler.set(0, p.rot, 0);
      this._q.setFromEuler(this._euler);
      this._vPos.set(p.x, y, p.z);
      this._vScl.set(1, 1, 1);
      this._m4.compose(this._vPos, this._q, this._vScl);
      if (p.type === TYPE_HEALTH) {
        this._healthMesh.setMatrixAt(i, this._m4);
        this._ammoMesh.setMatrixAt(i, this._zeroM4);
      } else {
        this._ammoMesh.setMatrixAt(i, this._m4);
        this._healthMesh.setMatrixAt(i, this._zeroM4);
      }
      dirty = true;
    }
    if (dirty) {
      this._healthMesh.instanceMatrix.needsUpdate = true;
      this._ammoMesh.instanceMatrix.needsUpdate = true;
    }
  }

  _collect(i, y) {
    const p = this._pickups[i];
    p.active = false;
    this._activeCount = Math.max(0, this._activeCount - 1);
    this._healthMesh.setMatrixAt(i, this._zeroM4);
    this._ammoMesh.setMatrixAt(i, this._zeroM4);

    if (p.type === TYPE_HEALTH) {
      this._call(this.opts.healPlayer, HEALTH_AMOUNT);
      this._toast('+ Health', '#6dffae');
    } else {
      this._call(this.opts.addAmmo, AMMO_AMOUNT);
      this._toast('+ Ammo', '#ffd76b');
    }
    this._playPickupSound();
    this._vibrate([14]); // short pickup pulse (green heal-flash comes from the HP delta)
    const fx = this.opts.effects;
    if (fx && typeof fx.impactSpark === 'function') {
      this._vSpark.set(p.x, y, p.z);
      try { fx.impactSpark(this._vSpark, this._up, p.type === TYPE_HEALTH ? 'energy' : 'metal', 1); } catch (e) { /* noop */ }
    }
  }

  _hideAllPickups() {
    if (!this._healthMesh) return;
    for (let i = 0; i < MAX_PICKUPS; i++) {
      this._healthMesh.setMatrixAt(i, this._zeroM4);
      this._ammoMesh.setMatrixAt(i, this._zeroM4);
    }
    this._healthMesh.instanceMatrix.needsUpdate = true;
    this._ammoMesh.instanceMatrix.needsUpdate = true;
  }

  _refreshHud() {
    if (!this._hudDirty) return;
    this._hudDirty = false;
    if (this._score !== this._shownScore) {
      this._shownScore = this._score;
      this._scoreEl.textContent = this._fmt(this._score);
    }
    if (this._highScore !== this._shownHigh) {
      this._shownHigh = this._highScore;
      this._bestEl.textContent = 'BEST ' + this._fmt(this._highScore);
    }
    const mult = this._comboActive() ? this._comboMult() : 1;
    if (mult !== this._shownMult) {
      this._shownMult = mult;
      if (mult >= 2) {
        this._comboEl.style.display = 'block';
        this._comboNumEl.textContent = '\u00d7' + mult;
      } else {
        this._comboEl.style.display = 'none';
      }
    }
  }

  _refreshObjective() {
    if (!this._objectiveDirty) return;
    this._objectiveDirty = false;
    // Guard against redundant writes if setRemaining() is called every frame.
    if (this._wave === this._shownWave && this._remaining === this._shownRem) return;
    this._shownWave = this._wave;
    this._shownRem = this._remaining;
    const w = this._wave > 0 ? this._wave : 1;
    this._objEl.textContent = 'WAVE ' + w + '  \u00b7  FOES ' + this._remaining;
  }

  _showBanner(text) {
    const b = this._bannerEl;
    b.textContent = text;
    b.style.animation = 'none';
    void b.offsetWidth; // reflow so the animation restarts every wave
    b.style.animation = 'gd-banner-anim 2.4s ease forwards';
  }

  _pulseCombo() {
    const n = this._comboNumEl;
    if (!n) return;
    n.style.animation = 'none';
    void n.offsetWidth;
    n.style.animation = 'gd-combo-pulse 0.28s ease';
  }

  _toast(text, color) {
    if (!this._toastsEl) return;
    const t = document.createElement('div');
    t.className = 'gd-toast';
    t.style.color = color;
    t.textContent = text;
    this._toastsEl.appendChild(t);
    setTimeout(() => { if (t.parentNode) t.parentNode.removeChild(t); }, 1500);
  }

  _triggerVictory() {
    if (this._over) return;
    this._over = true;
    this._persist();
    this._showOverlay({
      title: 'VICTORY',
      accent: '#ffd76b',
      subtitle: 'You have upheld the dharma through all ' + this.victoryWave + ' waves of Kurukshetra.',
      btn: 'PLAY AGAIN',
    });
  }

  _showOverlay(cfg) {
    this._ovTitleEl.textContent = cfg.title;
    this._ovTitleEl.style.color = cfg.accent;
    this._ovSubEl.textContent = cfg.subtitle;
    this._ovBtnEl.textContent = cfg.btn;
    this._ovScoreEl.textContent = this._fmt(this._score);
    this._ovBestEl.textContent = this._fmt(this._highScore);
    this._ovNewEl.style.display = (this._score > this._highAtStart && this._score > 0) ? 'block' : 'none';
    this._overlayEl.classList.add('gd-show');
  }

  _restart() {
    if (typeof this.opts.onRestart === 'function') {
      try { this.opts.onRestart(); return; } catch (e) { /* fall through to local reset */ }
    }
    this.reset();
  }

  _playPickupSound() {
    const a = this.opts.audio;
    if (!a) return;
    try {
      if (typeof a.playPickup === 'function') a.playPickup();
      else if (typeof a.playHit === 'function') a.playHit();
    } catch (e) { /* noop */ }
  }

  _safe(fn) {
    if (typeof fn !== 'function') return null;
    try { return fn(); } catch (e) { return null; }
  }

  _call(fn, arg) {
    if (typeof fn !== 'function') return;
    try { fn(arg); } catch (e) { /* noop */ }
  }

  _fmt(n) {
    n = Math.round(n);
    try { return n.toLocaleString('en-US'); } catch (e) { return String(n); }
  }

  _loadHigh() {
    try {
      const v = parseInt(localStorage.getItem(LS_KEY) || '0', 10);
      return Number.isFinite(v) ? v : 0;
    } catch (e) { return 0; }
  }

  _persist() {
    try { localStorage.setItem(LS_KEY, String(Math.round(this._highScore))); } catch (e) { /* noop */ }
  }

  // ============================================================ pause + freeze
  get isPaused() { return this._paused; }

  pause() {
    if (this._paused || this._over || this._disposed) return;
    this._freeze(true);
    if (this._pauseEl) this._pauseEl.classList.add('gd-show');
  }

  resume() {
    if (!this._paused) return;
    if (this._pauseEl) this._pauseEl.classList.remove('gd-show');
    if (this._diffChooserEl) this._diffChooserEl.classList.remove('gd-show');
    if (this._howtoEl) this._howtoEl.classList.remove('gd-show');
    this._frozenForChooser = false;
    this._freeze(false);
  }

  togglePause() { if (this._paused) this.resume(); else this.pause(); }

  // Low-level freeze: flips _paused and notifies the coordinator (no UI here).
  _freeze(on) {
    if (on === this._paused) return;
    this._paused = on;
    if (on) this._call0(this.opts.onPause); else this._call0(this.opts.onResume);
  }

  // ============================================================ difficulty
  get difficulty() {
    const d = this._difficulty;
    return { id: d.id, label: d.label, playerHP: d.playerHP, enemyDamageMul: d.enemyDamageMul, scoreMul: d.scoreMul };
  }

  // Show the standalone chooser (e.g. on the start flow). Freezes the sim while open.
  showDifficulty() {
    if (this._over || this._disposed) return;
    this._diffFromPause = false;
    if (!this._paused) { this._freeze(true); this._frozenForChooser = true; }
    if (this._diffChooserEl) this._diffChooserEl.classList.add('gd-show');
    this._updateDifficultyHighlights();
  }

  _setDifficulty(id) {
    const d = DIFFICULTIES.find((x) => x.id === id) || DIFFICULTIES[0];
    this._difficulty = d;
    this._resyncHp = true; // HP max changes here -> don't flash the next update's delta
    try { localStorage.setItem(LS_DIFF, d.id); } catch (e) { /* noop */ }
    this._call(this.opts.onDifficultyChange, {
      id: d.id, label: d.label, playerHP: d.playerHP, enemyDamageMul: d.enemyDamageMul, scoreMul: d.scoreMul,
    });
    this._updateDifficultyHighlights();
  }

  _chooseDifficultyClose(id) {
    this._setDifficulty(id);
    if (this._diffChooserEl) this._diffChooserEl.classList.remove('gd-show');
    if (!this._diffFromPause && this._frozenForChooser) {
      this._frozenForChooser = false;
      this._freeze(false); // start-flow chooser -> drop back into the game
      this._beginRun();    // last start-flow chooser closed -> begin the run clock
    }
    this._diffFromPause = false;
  }

  _updateDifficultyHighlights() {
    if (this._diffOptEls) {
      for (const id in this._diffOptEls) {
        this._diffOptEls[id].classList.toggle('gd-active', id === this._difficulty.id);
      }
    }
    if (this._pauseDiffBtn) this._pauseDiffBtn.textContent = 'Difficulty: ' + this._difficulty.label;
  }

  // ============================================================ game modes
  get mode() {
    const m = this._mode;
    return { id: m.id, label: m.label, desc: m.desc };
  }

  // Gameplay rules the coordinator reads to shape spawning/lives/toughness.
  get modeRules() {
    const id = this._mode.id;
    return {
      id,
      bossChanceMul: id === 'bossrush' ? 3.0 : 1.0, // raise boss cadence in Boss Rush
      enemyHpMul: id === 'laststand' ? 1.35 : 1.0,  // tougher foes in Last Stand
      pickupsEnabled: id !== 'laststand',
      oneLife: id === 'laststand',
      timed: id === 'timeattack',
    };
  }

  // Show the standalone chooser (start flow). Pass an onClose to chain the next
  // start-flow chooser (e.g. difficulty) without unfreezing in between.
  showModeSelect(onClose) {
    if (this._over || this._disposed) return;
    this._modeFromPause = false;
    this._modeOnClose = (typeof onClose === 'function') ? onClose : null;
    if (!this._paused) { this._freeze(true); this._frozenForChooser = true; }
    if (this._modeChooserEl) this._modeChooserEl.classList.add('gd-show');
    this._updateModeHighlights();
  }

  // Begin the run clock (Time Attack countdown / Last Stand survival). Idempotent;
  // the coordinator may call this when play starts, else it auto-begins (chooser
  // close / first kill).
  startRun() { this._beginRun(); }

  _beginRun() {
    if (this._runStarted) return;
    this._runStarted = true;
    this._runClock = 0;
    this._modeTimer = TIME_ATTACK_SECONDS;
    this._survAccum = 0;
  }

  _setMode(id) {
    const m = MODES.find((x) => x.id === id) || MODES[0];
    this._mode = m;
    try { localStorage.setItem(LS_MODE, m.id); } catch (e) { /* noop */ }
    this._modeTimer = TIME_ATTACK_SECONDS; // re-arm a timed run on mode change
    this._call(this.opts.onModeChange, this.modeRules);
    this._updateModeHighlights();
    this._refreshModeHud();
  }

  _chooseModeClose(id) {
    this._setMode(id);
    if (this._modeChooserEl) this._modeChooserEl.classList.remove('gd-show');
    if (this._modeFromPause) { this._modeFromPause = false; return; } // re-select from pause -> stay paused
    const next = this._modeOnClose; this._modeOnClose = null;
    if (next) { next(); return; } // chain the next start-flow chooser (stays frozen)
    if (this._frozenForChooser) { this._frozenForChooser = false; this._freeze(false); }
    this._beginRun(); // start-flow finished -> begin the run
  }

  _updateModeHighlights() {
    if (this._modeOptEls) {
      for (const id in this._modeOptEls) this._modeOptEls[id].classList.toggle('gd-active', id === this._mode.id);
    }
    if (this._pauseModeBtn) this._pauseModeBtn.textContent = 'Mode: ' + this._mode.label;
  }

  _refreshModeHud() {
    if (this._modeLineEl) this._modeLineEl.textContent = this._mode.label.toUpperCase();
    const showTimer = (this._mode.id === 'timeattack' || this._mode.id === 'laststand');
    if (this._timerEl) this._timerEl.style.display = showTimer ? 'block' : 'none';
    this._shownTimer = ''; // force a timer text refresh
    this._updateTimerHud();
  }

  _updateTimerHud() {
    if (!this._timerEl) return;
    const id = this._mode.id;
    let txt = '', urgent = false;
    if (id === 'timeattack') { txt = this._fmtTime(this._modeTimer); urgent = this._modeTimer <= 30; }
    else if (id === 'laststand') { txt = this._fmtTime(this._runClock); }
    if (txt !== this._shownTimer) {
      this._shownTimer = txt;
      this._timerEl.textContent = txt;
      this._timerEl.classList.toggle('gd-urgent', urgent);
    }
  }

  _fmtTime(sec) {
    sec = Math.max(0, Math.ceil(sec));
    const m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' + s : s);
  }

  _triggerTimeUp() {
    if (this._over) return;
    this._over = true;
    this._persist();
    this._showOverlay({
      title: 'TIME!',
      accent: '#ffd76b',
      subtitle: 'Time Attack complete \u2014 here is your final tally.',
      btn: 'PLAY AGAIN',
    });
  }

  _buildModeUI() {
    const ov = this._el('div', 'gd-modechooser', 'gd-modal', document.body);
    this._modeChooserEl = ov;
    const card = this._el('div', null, 'gd-modal-card', ov);
    this._el('div', null, 'gd-modal-title', card).textContent = 'CHOOSE A MODE';
    const grid = this._el('div', null, 'gd-diff-grid', card);
    this._modeOptEls = {};
    for (let i = 0; i < MODES.length; i++) {
      const m = MODES[i];
      const opt = this._el('div', null, 'gd-diff-opt', grid);
      this._el('div', null, 'gd-diff-name', opt).textContent = m.label;
      this._el('div', null, 'gd-diff-desc', opt).textContent = m.desc;
      opt.addEventListener('click', () => this._chooseModeClose(m.id));
      this._modeOptEls[m.id] = opt;
    }
  }

  // ============================================================ settings
  _applySettingsOnLoad() {
    this._volume = this._loadNum(LS_VOL, DEFAULT_VOLUME);
    this._sensitivity = this._loadNum(LS_SENS, DEFAULT_SENS);
    this._volume = Math.max(0, Math.min(1, this._volume));
    this._sensitivity = Math.max(SENS_MIN, Math.min(SENS_MAX, this._sensitivity));
    if (this._volSlider) this._volSlider.value = String(Math.round(this._volume * 100));
    if (this._volValEl) this._volValEl.textContent = Math.round(this._volume * 100) + '%';
    if (this._sensSlider) this._sensSlider.value = this._sensitivity.toFixed(2);
    if (this._sensValEl) this._sensValEl.textContent = this._sensitivity.toFixed(2) + '\u00d7';
    this._call(this.opts.setMasterVolume, this._volume);
    this._call(this.opts.setSensitivity, this._sensitivity);
    if (this._hapBtn) {
      this._hapBtn.textContent = this._haptics ? 'ON' : 'OFF';
      this._hapBtn.classList.toggle('gd-on', this._haptics);
    }
  }

  _setVolume(v) {
    v = Math.max(0, Math.min(1, v));
    this._volume = v;
    try { localStorage.setItem(LS_VOL, v.toFixed(3)); } catch (e) { /* noop */ }
    this._call(this.opts.setMasterVolume, v);
    if (this._volValEl) this._volValEl.textContent = Math.round(v * 100) + '%';
  }

  _setSensitivity(s) {
    s = Math.max(SENS_MIN, Math.min(SENS_MAX, s));
    this._sensitivity = s;
    try { localStorage.setItem(LS_SENS, s.toFixed(3)); } catch (e) { /* noop */ }
    this._call(this.opts.setSensitivity, s);
    if (this._sensValEl) this._sensValEl.textContent = s.toFixed(2) + '\u00d7';
  }

  // ============================================================ pause / difficulty DOM
  _buildPauseUI() {
    const btn = this._el('button', 'gd-pause-btn', null, document.body);
    btn.setAttribute('aria-label', 'Pause');
    this._el('span', null, 'gd-bar', btn);
    this._el('span', null, 'gd-bar', btn);
    btn.addEventListener('click', () => this.togglePause());
    this._pauseBtn = btn;

    const ov = this._el('div', 'gd-pause', 'gd-modal', document.body);
    this._pauseEl = ov;
    const card = this._el('div', null, 'gd-modal-card', ov);
    this._el('div', null, 'gd-modal-title', card).textContent = 'PAUSED';

    const resume = this._el('button', null, 'gd-btn', card);
    resume.textContent = 'RESUME';
    resume.addEventListener('click', () => this.resume());

    const restart = this._el('button', null, 'gd-btn gd-btn-sec', card);
    restart.textContent = 'RESTART';
    restart.addEventListener('click', () => this._restart());

    const howBtn = this._el('button', null, 'gd-btn gd-btn-sec', card);
    howBtn.textContent = 'HOW TO PLAY';
    howBtn.addEventListener('click', () => this.showHowTo(true)); // opens the full overlay (above the pause menu)

    this._el('div', null, 'gd-section', card).textContent = 'SOUND';
    const volRow = this._el('div', null, 'gd-slider-row', card);
    this._el('span', null, 'gd-slbl', volRow).textContent = 'Master Volume';
    const volS = this._el('input', null, 'gd-slider', volRow);
    volS.type = 'range'; volS.min = '0'; volS.max = '100'; volS.step = '1';
    this._volSlider = volS;
    this._volValEl = this._el('span', null, 'gd-sval', volRow);
    volS.addEventListener('input', () => this._setVolume(parseInt(volS.value, 10) / 100));

    this._el('div', null, 'gd-section', card).textContent = 'CONTROLS';
    const sRow = this._el('div', null, 'gd-slider-row', card);
    this._el('span', null, 'gd-slbl', sRow).textContent = 'Look Sensitivity';
    const sS = this._el('input', null, 'gd-slider', sRow);
    sS.type = 'range'; sS.min = String(SENS_MIN); sS.max = String(SENS_MAX); sS.step = '0.05';
    this._sensSlider = sS;
    this._sensValEl = this._el('span', null, 'gd-sval', sRow);
    sS.addEventListener('input', () => this._setSensitivity(parseFloat(sS.value)));

    const hapRow = this._el('div', null, 'gd-slider-row', card);
    this._el('span', null, 'gd-slbl', hapRow).textContent = 'Haptics';
    const hapBtn = this._el('button', null, 'gd-toggle', hapRow);
    this._hapBtn = hapBtn;
    hapBtn.addEventListener('click', () => this._setHaptics(!this._haptics));

    this._el('div', null, 'gd-section', card).textContent = 'MODE';
    const modeBtn = this._el('button', null, 'gd-btn gd-btn-sec', card);
    this._pauseModeBtn = modeBtn;
    modeBtn.addEventListener('click', () => {
      this._modeFromPause = true;
      if (this._modeChooserEl) this._modeChooserEl.classList.add('gd-show');
      this._updateModeHighlights();
    });

    this._el('div', null, 'gd-section', card).textContent = 'DIFFICULTY';
    const diffBtn = this._el('button', null, 'gd-btn gd-btn-sec', card);
    this._pauseDiffBtn = diffBtn;
    diffBtn.addEventListener('click', () => {
      this._diffFromPause = true;
      if (this._diffChooserEl) this._diffChooserEl.classList.add('gd-show');
      this._updateDifficultyHighlights();
    });
  }

  _buildDifficultyUI() {
    const ov = this._el('div', 'gd-diffchooser', 'gd-modal', document.body);
    this._diffChooserEl = ov;
    const card = this._el('div', null, 'gd-modal-card', ov);
    this._el('div', null, 'gd-modal-title', card).textContent = 'CHOOSE YOUR PATH';
    const grid = this._el('div', null, 'gd-diff-grid', card);
    this._diffOptEls = {};
    for (let i = 0; i < DIFFICULTIES.length; i++) {
      const d = DIFFICULTIES[i];
      const opt = this._el('div', null, 'gd-diff-opt', grid);
      this._el('div', null, 'gd-diff-name', opt).textContent = d.label;
      this._el('div', null, 'gd-diff-desc', opt).textContent = d.desc;
      const hpTxt = d.playerHP >= 10000 ? 'HP \u221e' : ('HP ' + d.playerHP);
      this._el('div', null, 'gd-diff-stats', opt).textContent =
        hpTxt + '  \u00b7  Threat \u00d7' + d.enemyDamageMul + '  \u00b7  Score \u00d7' + d.scoreMul;
      opt.addEventListener('click', () => this._chooseDifficultyClose(d.id));
      this._diffOptEls[d.id] = opt;
    }
  }

  // ============================================================ global events
  _bindGlobalEvents() {
    this._onVis = () => { try { if (document.hidden) this.pause(); } catch (e) { /* noop */ } };
    this._onKey = (e) => {
      if (this._over || this._disposed) return;
      if (e.code === 'Escape' || e.code === 'KeyP') this.togglePause();
    };
    try { document.addEventListener('visibilitychange', this._onVis); } catch (e) { /* noop */ }
    try { document.addEventListener('keydown', this._onKey); } catch (e) { /* noop */ }
  }

  _loadNum(key, def) {
    try { const v = parseFloat(localStorage.getItem(key)); return Number.isFinite(v) ? v : def; } catch (e) { return def; }
  }

  _loadStr(key) {
    try { return localStorage.getItem(key); } catch (e) { return null; }
  }

  // onPause/onResume take no argument; keep a tiny zero-arg variant of _call.
  _call0(fn) {
    if (typeof fn !== 'function') return;
    try { fn(); } catch (e) { /* noop */ }
  }

  // ============================================================ radar
  get radar() { return this._radar; }

  // Wraps the coordinator's getBlips and appends our own active pickups so the
  // coordinator never needs to know about the pickup system. Allocation-free:
  // pickup blip objects are pooled (this._pkBlips) and the coordinator is expected
  // to reuse its blips array each call.
  _collectBlips() {
    const data = this._safe(this.opts.getBlips);
    if (!data || !data.blips) return data || null;
    for (let i = 0; i < this._pickups.length; i++) {
      const p = this._pickups[i];
      if (!p.active) continue;
      const pb = this._pkBlips[i];
      pb.x = p.x; pb.z = p.z;
      pb.kind = (p.type === TYPE_HEALTH) ? 'health' : 'ammo';
      data.blips.push(pb);
    }
    return data;
  }

  // ============================================================ how to play
  showHowTo(fromPause) {
    if (!this._howtoEl) return;
    // From the pause menu it must sit ABOVE the pause modal; on first run it sits
    // just below the start screen so it reveals naturally once the player begins.
    this._howtoEl.style.zIndex = fromPause ? '220' : '95';
    this._howtoEl.classList.add('gd-show');
  }

  _hideHowTo() { if (this._howtoEl) this._howtoEl.classList.remove('gd-show'); }

  _buildHowTo() {
    const ov = this._el('div', 'gd-howto-ov', 'gd-modal', document.body);
    this._howtoEl = ov;
    const card = this._el('div', null, 'gd-modal-card', ov);
    this._el('div', null, 'gd-modal-title', card).textContent = 'HOW TO PLAY';
    const grid = this._el('div', null, 'gd-howto-grid', card);
    const rows = [
      ['Move', 'WASD  /  left stick'],
      ['Look', 'Mouse  /  drag the right side'],
      ['Fire', 'Click or hold  /  FIRE button'],
      ['Charged Astra', 'Hold fire to charge, release to unleash a divine astra blast'],
      ['Reload', 'R  /  RELOAD button'],
      ['Jump', 'Space  /  JUMP button'],
      ['Pickups', 'Green orbs restore Prana (health), gold orbs replenish ammo'],
      ['Waves', 'Survive endless waves \u2014 chain kills fast for combo multipliers'],
    ];
    for (let i = 0; i < rows.length; i++) {
      const row = this._el('div', null, 'gd-howto-row', grid);
      this._el('div', null, 'gd-howto-k', row).textContent = rows[i][0];
      this._el('div', null, 'gd-howto-v', row).textContent = rows[i][1];
    }
    const btn = this._el('button', null, 'gd-btn', card);
    btn.textContent = 'GOT IT';
    btn.addEventListener('click', () => this._hideHowTo());
  }

  // ============================================================ feedback (flash + flair)
  _buildFeedbackUI() {
    this._flashEl = this._el('div', 'gd-flash', null, document.body);
    // callout + score popup live inside the pointer-events:none HUD root
    this._calloutEl = this._el('div', 'gd-callout', null, this._root);
    this._scorePopEl = this._el('div', 'gd-scorepop', null, this._root);
  }

  _updateHpFeedback(d) {
    const hp = this._safe(this.opts.getPlayerHP);
    if (hp && typeof hp.hp === 'number') {
      if (this._resyncHp) {
        this._lastHp = hp.hp;
        this._resyncHp = false;
      } else if (hp.hp !== this._lastHp) {
        const delta = hp.hp - this._lastHp;
        this._lastHp = hp.hp;
        const maxHp = hp.maxHp || 100;
        if (delta < -0.5) {                 // took damage -> red vignette + buzz
          const frac = -delta / maxHp;
          this._flash(FLASH_DMG, Math.max(0.35, Math.min(0.9, 0.35 + frac * 3)));
          this._vibrate(frac > 0.08 ? [45] : [22]);
        } else if (delta > 0.5) {           // healed -> green vignette (pickup buzz fires in _collect)
          this._flash(FLASH_HEAL, 0.5);
        }
      }
    }
    if (this._flashA > 0) {
      this._flashA = Math.max(0, this._flashA - d * FLASH_DECAY);
      if (this._flashEl) this._flashEl.style.opacity = this._flashA.toFixed(3);
    }
  }

  _flash(kind, intensity) {
    if (!this._flashEl) return;
    if (this._flashKind !== kind) {
      this._flashKind = kind;
      this._flashEl.style.background = (kind === FLASH_DMG)
        ? 'radial-gradient(ellipse at center, rgba(120,0,0,0) 42%, rgba(200,20,20,0.9) 100%)'
        : 'radial-gradient(ellipse at center, rgba(0,80,30,0) 48%, rgba(50,210,120,0.7) 100%)';
    }
    this._flashA = Math.max(this._flashA, intensity);
    this._flashEl.style.opacity = this._flashA.toFixed(3);
  }

  _checkComboMilestone(mult) {
    let crossed = 0;
    for (let i = 0; i < COMBO_TIERS.length; i++) {
      const T = COMBO_TIERS[i];
      if (mult >= T && this._comboTierShown < T) crossed = T;
    }
    if (crossed) {
      this._comboTierShown = crossed;
      this._callout(COMBO_NAMES[crossed] + '  \u00d7' + mult, '#ffd76b');
      this._vibrate([15, 40, 15]);
    }
  }

  _checkScoreMilestone() {
    let crossed = -1;
    while (this._milestoneIdx < SCORE_MILESTONES.length && this._score >= SCORE_MILESTONES[this._milestoneIdx]) {
      crossed = SCORE_MILESTONES[this._milestoneIdx];
      this._milestoneIdx++;
    }
    if (crossed >= 0) {
      // Use the toast channel so it never clobbers a combo callout fired the same kill.
      this._toast(this._fmt(crossed) + ' POINTS!', '#ffe6a0');
      this._vibrate([30]);
    }
  }

  _callout(text, color) {
    const e = this._calloutEl;
    if (!e) return;
    e.textContent = text;
    if (color) e.style.color = color;
    e.style.animation = 'none';
    void e.offsetWidth;
    e.style.animation = 'gd-callout-anim 1.3s ease forwards';
  }

  _scorePop(text) {
    const e = this._scorePopEl;
    if (!e) return;
    e.textContent = text;
    e.style.animation = 'none';
    void e.offsetWidth;
    e.style.animation = 'gd-scorepop-anim 0.9s ease forwards';
  }

  // ============================================================ haptics
  _setHaptics(on) {
    this._haptics = !!on;
    try { localStorage.setItem(LS_HAPTICS, this._haptics ? '1' : '0'); } catch (e) { /* noop */ }
    if (this._hapBtn) {
      this._hapBtn.textContent = this._haptics ? 'ON' : 'OFF';
      this._hapBtn.classList.toggle('gd-on', this._haptics);
    }
    if (this._haptics) this._vibrate([10]); // confirm tap
  }

  _vibrate(pattern) {
    if (!this._haptics) return;
    if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return;
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    if (now - this._lastVibe < VIBE_MIN_GAP) return; // rate-limit
    this._lastVibe = now;
    try { navigator.vibrate(pattern); } catch (e) { /* noop */ }
  }
}

export default GameDirector;
