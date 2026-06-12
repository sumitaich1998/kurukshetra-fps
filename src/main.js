import * as THREE from 'three';
import { qualityManager } from './engine/quality.js';
import { createRenderPipeline } from './engine/renderer.js';
import { EffectsManager } from './engine/effects.js';
import { FPSController } from './engine/fpsController.js';
import { Weapon } from './engine/weapon.js';
import { AudioManager } from './engine/audio.js';
import { createBattlefield } from './world/battlefield.js';
import { createMumbai } from './world/mumbai/index.js';
import { createSVNIT } from './world/svnit/index.js';
import { DinosaurHorde } from './entities/dinosaurs.js';
import { AlienInvasion } from './entities/aliens.js';
import { RobotLegion } from './entities/robots.js';
import { AmbientWarriors } from './entities/warriors.js';
import GameDirector from './game/gameplay.js';
import Progression from './game/progression.js';
import { AbilitySystem } from './game/abilities.js';
// ---- Desktop (PC) layer: KBM input + mouse-driven UI + desktop graphics + PWA. ----
// Folded in ADDITIVELY from the pcx desktop fork and RUNTIME-GATED: the existing
// touch / mobile / Android path stays exactly as it was. The desktop modules live
// under src/desktop/* and are only wired when a desktop runtime is detected
// (fine-pointer / KBM browser, or the Electron shell). The desktop "realism" pass
// is intentionally NOT included (it needs large glTF/HDRI downloads) — desktop
// reuses the same standard render pipeline as mobile.
import { setupDesktopInput } from './desktop/input.js';
import { inputConfig } from './desktop/inputConfig.js';
import {
  setupMainMenu, setupPauseMenu, setupSettingsMenu,
  setupCrosshair, setupDesktopHud, setupPointerLockPrompt,
  DEFAULT_ACTIONS, createDefaultStore,
} from './desktop/ui/index.js';
import { resolveDesktopQuality } from './desktop/quality/desktopTier.js';
import { setupFullscreen } from './desktop/quality/fullscreen.js';
import { desktopGraphics } from './desktop/quality/graphicsSettings.js';
// Import initPwa from pwa.js DIRECTLY (not settings/index.js): pwa.js is
// dependency-free, so this keeps the heavier `settings` singleton (and its
// createStore storage/pagehide/visibilitychange listeners) out of the module graph
// entirely — main.js never uses that singleton (the desktop menus use uiStore).
import { initPwa } from './desktop/settings/pwa.js';

// ---------------------------------------------------------------------------
// Runtime platform / input gate (the ONE switch). A coarse pointer (phones,
// tablets, and the Capacitor Android/iOS webview) keeps the original touch path,
// UNCHANGED. A fine pointer (KBM) browser, or the Electron desktop shell, gets the
// pcx desktop input + mouse-native UI + desktop quality tiers.
// ---------------------------------------------------------------------------
const IS_ELECTRON = !!(typeof window !== 'undefined' && window.kurukshetra && window.kurukshetra.isElectron);
const IS_COARSE_POINTER = (() => {
  try { return typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches; }
  catch (e) { return false; }
})();
const IS_CAPACITOR_NATIVE = !!(typeof window !== 'undefined' && window.Capacitor
  && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
const IS_DESKTOP = IS_ELECTRON || !IS_COARSE_POINTER;

const WORLD_HALF = 480;
const DINO_COUNT = 6;            // dino population cut ~5x (was 32)
const ALIEN_GRUNT_COUNT = 44;    // alien grunt population cut ~5x (was 220)
// Alien SHIP population cap (shared across all 3 maps). This pool size is the hard
// upper bound on how many ships can EVER be alive at once (spawnWave only revives
// dead ships from this pool), so it is the dominant ~10x ship reduction (was 40).
// NOT reduced again here — ships were already cut in a prior change.
const ALIEN_SHIP_COUNT = 4;
const ROBOT_COUNT = 52;          // robot population cut ~5x (was 260)

// Spawn protection: the player takes NO damage for this long after the battle
// starts, so a nearby (especially ranged) enemy can't shoot them dead the instant
// they spawn. Pairs with the larger enemy SPAWN_AVOID radius (entities/*.js) which
// keeps initial spawns outside aggro range. Applies on ALL maps (the spawn code is
// shared).
const SPAWN_GRACE_SECONDS = 3.5;

const canvas = document.getElementById('game-canvas');

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x3a1810);

const camera = new THREE.PerspectiveCamera(
  72,
  window.innerWidth / window.innerHeight,
  0.1,
  2500,
);
camera.position.set(0, 2, 0);
scene.add(camera);

// QA-only hook for headless look-around captures (smoke tests). Completely inert
// in normal play — only attached when the 'kurukshetra.qa' flag is explicitly set
// by the test harness, never in the shipped game.
try { if (localStorage.getItem('kurukshetra.qa') === '1') window.__qaCam = camera; } catch (e) { /* ignore */ }

// Resolve the quality tier BEFORE the world + pipeline are built so procedural
// texture sizes and the renderer pixel ratio are correct from the very first
// frame. GATED:
//   - DESKTOP: the pcx desktop graphics core (ULTRA default + render scale +
//     Ultra+ params hook + post-FX overrides), honouring a saved Settings choice.
//   - MOBILE: the original fixed-HIGH inline init (device 'auto' still available
//     if previously chosen). This branch is byte-identical to the prior build.
const QUALITY_PREF_KEY = 'kurukshetra.quality';
if (IS_DESKTOP) {
  resolveDesktopQuality();
} else {
  (function initQualityTier() {
    let saved = null;
    try { saved = localStorage.getItem(QUALITY_PREF_KEY); } catch (e) { /* ignore */ }
    // detect() primes the mobile auto-tuner profile (frame-pacing constants) so the
    // Auto option still behaves correctly if the user selects it later; the tier it
    // resolves is then overridden below unless Auto is the saved choice.
    qualityManager.detect();
    if (saved === 'auto') qualityManager.setAuto();
    else if (saved === 'low' || saved === 'medium' || saved === 'high' || saved === 'ultra') qualityManager.setManualTier(saved);
    else qualityManager.setManualTier('high');   // first-run default: fixed HIGH
  })();
}

// QA-only hook (same gate as __qaCam): expose the quality manager so the headless
// smoke harness can confirm the resolved tier. Inert in the shipped game.
try { if (localStorage.getItem('kurukshetra.qa') === '1') window.__qaQuality = qualityManager; } catch (e) { /* ignore */ }

// ---- Desktop input persistence (load BEFORE the world wires input) --------
// inputConfig is the single source of truth for KBM bindings / sensitivity /
// invert-Y / smoothing. Load the saved config, then let the shared legacy
// sensitivity key (kurukshetra.sensitivity, also read by the GameDirector) win so
// both UIs agree. Persist on every change. Desktop-only — mobile never touches it.
if (IS_DESKTOP) {
  try { inputConfig.loadFromStorage(); } catch (e) { /* ignore */ }
  try {
    const savedSens = parseFloat(localStorage.getItem('kurukshetra.sensitivity'));
    if (Number.isFinite(savedSens) && savedSens > 0) inputConfig.setSensitivity(savedSens);
  } catch (e) { /* ignore */ }
  inputConfig.subscribe(() => { try { inputConfig.saveToStorage(); } catch (e) { /* ignore */ } });
}

// Shared flat localStorage store for the desktop mouse-native menus (null on the
// mobile path). It reads/writes the SAME flat keys (kurukshetra.map / .difficulty
// / .quality / .masterVolume) that the rest of the game uses.
const uiStore = IS_DESKTOP ? createDefaultStore() : null;

// PWA: register the service worker on the WEB build (desktop + mobile web) so the
// game is installable and plays offline. Skipped inside the Capacitor native app
// (Android/iOS) so those shells stay byte-unchanged. Idempotent.
if (!IS_CAPACITOR_NATIVE) { try { initPwa(); } catch (e) { /* ignore */ } }

const pipeline = createRenderPipeline({
  canvas,
  scene,
  camera,
  qualityManager,
  getFollowTarget: () => camera,
});
const renderer = pipeline.renderer;

const audio = new AudioManager();

const selectedMap = (() => {
  try { return localStorage.getItem('kurukshetra.map') || 'kurukshetra'; } catch (e) { return 'kurukshetra'; }
})();

const MAP_KEY = 'kurukshetra.map';

// Loading-screen helpers (module scope so an init-failure path can reach them
// even when downstream init never runs).
const loadingScreen = document.getElementById('loading-screen');
const startScreenEl = document.getElementById('start-screen');
let loadingHidden = false;
function hideLoading() {
  if (loadingHidden || !loadingScreen) return;
  loadingHidden = true;
  loadingScreen.classList.add('hide');
  setTimeout(() => { loadingScreen.style.display = 'none'; }, 600);
}

// Battlefield (map) chooser — the LEGACY start-screen selector used by the mobile
// path. On desktop the mouse-native main menu owns map selection instead.
function setupMapSelect() {
  const opts = document.querySelectorAll('#map-select .map-opt');
  opts.forEach((el) => {
    if (el.dataset.map === selectedMap) el.classList.add('active');
    const choose = (e) => {
      if (e) e.preventDefault();
      const m = el.dataset.map;
      if (m === selectedMap) return;
      try { localStorage.setItem(MAP_KEY, m); } catch (err) { /* ignore */ }
      location.reload();
    };
    el.addEventListener('click', choose);
    el.addEventListener('touchend', choose, { passive: false });
  });
}

// Resolve the selected world. All three maps build synchronously (returned via an
// already-resolved promise). Default (kurukshetra / any unknown value) is
// createBattlefield.
async function createWorld() {
  if (selectedMap === 'mumbai') return createMumbai(scene, { worldHalfSize: WORLD_HALF, seed: 1337 });
  if (selectedMap === 'svnit') return createSVNIT(scene, { worldHalfSize: WORLD_HALF, seed: 1961 });
  return createBattlefield(scene, { worldHalfSize: WORLD_HALF, seed: 1337 });
}

// World build + all downstream init. `await createWorld()` resolves immediately
// for all three maps (they build synchronously).
async function initWorld() {
const world = await createWorld();
// QA-only hook (same gate as __qaCam/__qaQuality): expose the resolved world
// contract so the headless QA harness can sample terrainSampler to place an
// elevated establishing-shot camera relative to the real relief. Inert in play.
try { if (localStorage.getItem('kurukshetra.qa') === '1') window.__qaWorld = world; } catch (e) { /* ignore */ }
pipeline.setSun(world.sun);
pipeline.buildEnvironment();
if (typeof pipeline.setMood === 'function') {
  if (selectedMap === 'mumbai') pipeline.setMood('mumbai-day');
  else if (selectedMap === 'svnit') pipeline.setMood('svnit-day');
}

const controller = new FPSController(camera, canvas, {
  terrainSampler: world.terrainSampler,
  obstacleSampler: world.obstacleSampler,
  worldHalfSize: WORLD_HALF - 8,
});

// HYBRID-BOSS POPULATION SCALE — Kurukshetra fields extra boss + mini-boss ranks
// (glTF "hybrid" bosses) across ALL waves; every other map (mumbai / svnit) keeps
// its current boss counts. MOBILE keeps the original 10× (path unchanged). DESKTOP
// uses the pcx perf-sane 3× — the laptop GPU runs the richer ULTRA default, where
// ~10× boss-rank actors (heavy skinned animation + AI + draw calls) hitch.
const BOSS_POP_SCALE = (selectedMap === 'kurukshetra') ? (IS_DESKTOP ? 3 : 10) : 1;

// Bosses are CARVED from each faction's population (a dead grunt is re-promoted to
// a boss/mini-boss — no headcount balloon by design), so the live boss-rank count
// can never exceed the faction's headcount. To actually FIELD the scaled hybrid
// bosses on Kurukshetra we therefore add dedicated "boss material" headcount:
// enough units to fill the scaled boss + mini-boss caps (base 5 + 5 = 10 per
// faction). These extra units start as ordinary grunts and convert to bosses over
// the waves. Other maps add NONE (BOSS_POP_SCALE === 1 → headroom 0).
const BOSS_HEADROOM = (BOSS_POP_SCALE > 1) ? BOSS_POP_SCALE * 10 : 0;

const horde = new DinosaurHorde(scene, {
  terrainSampler: world.terrainSampler,
  obstacleSampler: world.obstacleSampler,
  worldHalfSize: WORLD_HALF - 10,
  count: DINO_COUNT + BOSS_HEADROOM,
  audio,
  seed: 4242,
  bossScale: BOSS_POP_SCALE,
});

const aliens = new AlienInvasion(scene, {
  terrainSampler: world.terrainSampler,
  obstacleSampler: world.obstacleSampler,
  worldHalfSize: WORLD_HALF - 10,
  gruntCount: ALIEN_GRUNT_COUNT + BOSS_HEADROOM,
  shipCount: ALIEN_SHIP_COUNT,
  audio,
  seed: 9999,
  bossScale: BOSS_POP_SCALE,
});

const robots = new RobotLegion(scene, {
  terrainSampler: world.terrainSampler,
  obstacleSampler: world.obstacleSampler,
  worldHalfSize: WORLD_HALF - 10,
  count: ROBOT_COUNT + BOSS_HEADROOM,
  audio,
  seed: 7777,
  bossScale: BOSS_POP_SCALE,
});

// QA-only hook (same gate as __qaCam/__qaWorld): expose the enemy systems + the
// resolved boss-population scale so the headless harness can confirm the hybrid-boss
// caps (and live counts after forced waves). Inert in play.
try {
  if (localStorage.getItem('kurukshetra.qa') === '1') {
    window.__qaEnemies = {
      bossScale: BOSS_POP_SCALE,
      map: selectedMap,
      dino: horde, alien: aliens, robot: robots,
      caps: {
        dino:  { boss: horde._bossConcurrent, mini: horde._miniBossConcurrent },
        alien: { boss: aliens._bossMax,       mini: aliens._miniBossMax },
        robot: { boss: robots._bossMax,       mini: robots._miniBossMax },
      },
    };
  }
} catch (e) { /* ignore */ }

const warriors = new AmbientWarriors(scene, {
  terrainSampler: world.terrainSampler,
  worldHalfSize: WORLD_HALF,
  qualityManager,
  seed: 31415,
});

const weapon = new Weapon(camera, scene, {
  audio,
  magSize: 30,
  reserve: 240,
  damage: 42,
  range: 240,
  fireRate: 9,
  spread: 0.014,
});

const fx = new EffectsManager(scene, { qualityManager, audio });
fx.setGroundSampler(world.terrainSampler);
horde.setEffects(fx);
aliens.setEffects(fx);
robots.setEffects(fx);
weapon.setEffects(fx);
weapon.setTerrainSampler(world.terrainSampler);
warriors.setEffects(fx);

const targetCache = { list: [], dirty: true, rebuildTimer: 0 };
function getAllTargets() {
  targetCache.rebuildTimer -= 1;
  if (targetCache.dirty || targetCache.rebuildTimer <= 0) {
    targetCache.list = horde.getTargets()
      .concat(aliens.getTargets())
      .concat(robots.getTargets());
    targetCache.dirty = false;
    targetCache.rebuildTimer = 30;
  }
  return targetCache.list;
}

const player = {
  hp: 10000,
  maxHp: 10000,
  kills: 0,
  wave: 1,
  dead: false,
  invuln: false,   // set true by the Kavacha ability (abilities.setInvulnerable)
};

// Spawn-protection countdown (seconds). Armed when the battle starts (startGame)
// and ticked down in the animate loop; while > 0 the player takes no damage.
let spawnGraceTimer = 0;

let started = false;
const BASE_SENS = controller.mouseSensitivity;  // mobile sensitivity base (GameDirector slider)
const BASE_WALK = controller.walkSpeed;        // base speeds for the speed perk
const BASE_SPRINT = controller.sprintSpeed;
let basePlayerMaxHp = player.maxHp;            // difficulty's base HP (perk hpMul stacks on this)
let enemyDamageMul = 0.5;

// New gameplay-depth systems. Declared (null) BEFORE gameDirector so its option
// callbacks (onDifficultyChange, etc.) can reference them without a temporal-
// dead-zone error during construction; assigned right after gameDirector below.
let progression = null;
let abilities = null;
let timeScale = 1;   // bullet-time (Kala): scales ONLY the world/entity sim dt

// Desktop mouse-native UI handles (assigned in the desktop UI-wiring block below;
// stay null on the mobile path). The shared GameDirector pause hooks reference
// pauseMenu, so declare them first.
let mainMenu = null;
let pauseMenu = null;
let settingsMenu = null;
let crosshair = null;

// Radar blip source (pooled, zero steady-state allocation).
const _blips = [];
const _blipPool = [];
let _blipPoolN = 0;
const _radarFwd = new THREE.Vector3();
function _emitBlip(x, z, kind) {
  let o = _blipPool[_blipPoolN];
  if (!o) { o = { x: 0, z: 0, kind: '' }; _blipPool[_blipPoolN] = o; }
  o.x = x; o.z = z; o.kind = kind; _blipPoolN++; _blips.push(o);
}
function _pushTargets(list, kind) {
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    if (!t || !t.alive) continue;
    const p = t.position;
    if (!p || typeof p.x !== 'number') continue;
    _emitBlip(p.x, p.z, t.isBoss || t.boss ? 'boss' : kind);
  }
}
function getBlips() {
  _blips.length = 0; _blipPoolN = 0;
  _pushTargets(horde.getTargets(), 'dino');
  _pushTargets(aliens.getTargets(), 'alien');
  _pushTargets(robots.getTargets(), 'robot');
  camera.getWorldDirection(_radarFwd);
  return { blips: _blips, px: camera.position.x, pz: camera.position.z, yaw: Math.atan2(_radarFwd.x, _radarFwd.z) };
}

const gameDirector = new GameDirector({
  scene,
  camera,
  terrainSampler: world.terrainSampler,
  getPlayerPos: () => camera.position,
  addAmmo: (n) => { weapon.reserveAmmo += n; },
  healPlayer: (n) => { player.hp = Math.min(player.maxHp, player.hp + n); },
  getPlayerHP: () => ({ hp: player.hp, maxHp: player.maxHp }),
  getAmmo: () => ({ ammo: weapon.ammo, reserve: weapon.reserveAmmo }),
  audio,
  effects: fx,
  onRestart: () => location.reload(),
  victoryWave: 10,
  onPause: () => {
    controller.setEnabled(false);
    if (document.exitPointerLock) document.exitPointerLock();
    // Desktop only: show the mouse-native pause menu during live play.
    if (IS_DESKTOP && started && !player.dead && pauseMenu) pauseMenu.open();
  },
  onResume: () => {
    if (IS_DESKTOP && pauseMenu) pauseMenu.close();
    if (!player.dead) controller.setEnabled(true);
    const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
    if (!isTouch && started && !player.dead) controller.requestPointerLock();
  },
  setMasterVolume: (v) => audio.setMasterVolume(v),
  // Sensitivity: desktop routes through inputConfig (single source of truth shared
  // with the desktop Settings screen); mobile scales the engine field directly.
  setSensitivity: (m) => {
    if (IS_DESKTOP) inputConfig.setSensitivity(m);
    else controller.mouseSensitivity = BASE_SENS * m;
  },
  onDifficultyChange: (d) => {
    enemyDamageMul = d.enemyDamageMul;
    basePlayerMaxHp = d.playerHP;
    const hpMul = progression ? progression.getModifiers().hpMul : 1;
    const newMax = Math.max(1, Math.round(basePlayerMaxHp * hpMul));
    player.maxHp = newMax;
    player.hp = started ? Math.min(player.hp, newMax) : newMax;
  },
  getBlips,
  radarRange: 120,
  radarSize: 120,
});
let gdLastKills = 0;
let gdLastWave = player.wave;

// ---------------------------------------------------------------------------
// Gameplay-depth integration: progression/perks/economy and divine abilities.
// Constructed after the GameDirector so they can share its callbacks/scene;
// each owns its own scoped DOM + persistence.
// ---------------------------------------------------------------------------

// Unified "is the sim frozen" test: GameDirector pause OR a progression overlay
// (the between-waves shop / the profile panel) being open.
function gameOverlayPaused() {
  return gameDirector.isPaused || (progression != null && progression.isOverlayOpen());
}

// Apply progression modifiers to the live game. Receives the cached mods object;
// it is also invoked by Progression's constructor BEFORE `progression` itself is
// assigned, so it must use the passed `mods` and never read the global.
function applyProgressionMods(mods) {
  if (!mods) return;
  // Weapon damage / fire-rate / ammo / reload perks apply OVER the equipped
  // weapon's base (weapon.setStatMultipliers), so they stack on any astra.
  if (weapon && typeof weapon.setStatMultipliers === 'function') {
    weapon.setStatMultipliers({
      dmgMul: mods.dmgMul, fireRateMul: mods.fireRateMul,
      ammoMul: mods.ammoMul, reloadMul: mods.reloadMul,
    });
  }
  // Max-HP perk stacks on the difficulty's base HP.
  const newMax = Math.max(1, Math.round(basePlayerMaxHp * (mods.hpMul || 1)));
  if (newMax !== player.maxHp) {
    const wasFull = player.hp >= player.maxHp;
    player.maxHp = newMax;
    if (!started || wasFull) player.hp = newMax;
    else if (player.hp > newMax) player.hp = newMax;
  }
  // Move-speed perk stacks on the controller's base speeds.
  const sm = (typeof mods.speedMul === 'number' && mods.speedMul > 0) ? mods.speedMul : 1;
  controller.walkSpeed = BASE_WALK * sm;
  controller.sprintSpeed = BASE_SPRINT * sm;
}

// Best-effort outward shove for the Bhumi Astra shockwave (optional / guarded):
// nudge the foe's world position; its AI re-paths next frame.
function applyKnockback(t, nx, nz, force) {
  if (!t) return;
  const f = (typeof force === 'number' ? force : 0) * 0.08;
  if (!f) return;
  const ent = t._entity || t._actor || null;
  const entPos = ent && ent.position;
  if (entPos && typeof entPos.x === 'number') { entPos.x += nx * f; entPos.z += nz * f; }
  if (t.position && typeof t.position.x === 'number' && t.position !== entPos) {
    t.position.x += nx * f; t.position.z += nz * f;
  }
}

progression = new Progression({
  isPaused: () => gameDirector.isPaused,
  isPlayerAlive: () => !player.dead,
  getPlayerHP: () => ({ hp: player.hp, maxHp: player.maxHp }),
  getWave: () => player.wave,
  healPlayer: (n) => { player.hp = Math.min(player.maxHp, player.hp + n); },
  // The shop/profile overlay freezes the controller + releases the pointer, just
  // like the GameDirector's pause; the unified gate keeps the sim frozen too.
  onPause: () => { controller.setEnabled(false); if (document.exitPointerLock) document.exitPointerLock(); },
  onResume: () => {
    if (!player.dead && !gameDirector.isPaused) controller.setEnabled(true);
    const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
    if (!isTouch && started && !player.dead && !gameDirector.isPaused) controller.requestPointerLock();
  },
  onModifiersChanged: (mods) => applyProgressionMods(mods),
  audio,
});

// Ability keys come from the rebindable input config ONLY on desktop (a remap in
// Settings → Controls drives F/G/C/E/H/X). Mobile uses the AbilitySystem defaults.
const abilityOpts = {
  getPlayer: () => camera,
  getTargets: () => getAllTargets(),
  setTimeScale: (s) => { timeScale = (typeof s === 'number' && s > 0) ? s : 1; },
  setInvulnerable: (on) => { player.invuln = !!on; },
  applyKnockback,
  healPlayer: (n) => { player.hp = Math.min(player.maxHp, player.hp + n); },
  effects: fx,
  audio,
  getModifiers: () => ({ cooldownMul: progression ? progression.getModifiers().abilityCdMul : 1 }),
  worldHalfSize: WORLD_HALF - 8,
};
if (IS_DESKTOP) abilityOpts.keys = inputConfig.getAbilityKeys();
abilities = new AbilitySystem(abilityOpts);
abilities.setEnabled(false);   // (re)gated every frame once the battle is live

const ui = {
  kills: document.getElementById('stat-kills'),
  remaining: document.getElementById('stat-remaining'),
  wave: document.getElementById('stat-wave'),
  hpBar: document.getElementById('health-bar-inner'),
  hpValue: document.getElementById('hp-value'),
  ammoCurrent: document.getElementById('ammo-current'),
  ammoReserve: document.getElementById('ammo-reserve'),
  message: document.getElementById('message-overlay'),
  startScreen: document.getElementById('start-screen'),
  startBtn: document.getElementById('start-btn'),
  touchControls: document.getElementById('touch-controls'),
};

let messageTimer = 0;
function showMessage(text, duration = 2200) {
  ui.message.textContent = text;
  ui.message.classList.add('show');
  messageTimer = duration;
}
function tickMessage(dtMs) {
  if (messageTimer > 0) {
    messageTimer -= dtMs;
    if (messageTimer <= 0) ui.message.classList.remove('show');
  }
}

function refreshHud() {
  ui.kills.textContent = String(player.kills);
  ui.remaining.textContent = String(horde.aliveCount + aliens.aliveCount + robots.aliveCount);
  ui.wave.textContent = String(player.wave);
  const pct = Math.max(0, player.hp) / player.maxHp;
  ui.hpBar.style.width = `${pct * 100}%`;
  ui.hpValue.textContent = String(Math.max(0, Math.round(player.hp)));
  ui.ammoCurrent.textContent = String(weapon.ammo);
  ui.ammoReserve.textContent = String(weapon.reserveAmmo);
}

function onPlayerDamage(amount) {
  if (player.dead || player.invuln) return;   // Kavacha shield early-outs here
  if (spawnGraceTimer > 0) return;            // spawn protection: no damage right after spawn
  const dr = progression ? progression.getModifiers().damageReduction : 0;
  player.hp -= amount * enemyDamageMul * (1 - dr);
  document.body.style.transition = 'background 0.05s';
  if (player.hp <= 0) {
    player.dead = true;
    player.hp = 0;
    if (abilities) abilities.setEnabled(false);
    gameDirector.onPlayerDeath();
  }
}

document.addEventListener('player:fire', () => {
  if (player.dead || gameOverlayPaused()) return;
  weapon.fire(getAllTargets());
});
document.addEventListener('player:reload', () => weapon.reload());

// Per-source kill trackers: total + per-rank (boss/elite) snapshots so the
// progression layer can award boss (6×) / elite (2.5×) bonus XP and unlock the
// boss/elite achievements. Mirrors the gdLastKills-style delta tracking; the
// rank counters are purely additive and never alter killedCount semantics.
const killTrack = {
  dino:  { src: horde,  kills: 0, boss: 0, elite: 0 },
  alien: { src: aliens, kills: 0, boss: 0, elite: 0 },
  robot: { src: robots, kills: 0, boss: 0, elite: 0 },
};
// Credit one faction's new deaths: advance player.kills, return the total delta
// (for abilities energy), and split that delta into boss/elite/normal so each is
// credited to progression with the correct multiplier. normalΔ is clamped ≥0 so
// a kill is never double-counted. Mini-bosses are already folded into the
// entity's bossKilledCount, so they credit as bosses here.
function creditSource(kind, t) {
  const src = t.src;
  if (!src || typeof src.killedCount !== 'number' || src.killedCount <= t.kills) return 0;
  const delta = src.killedCount - t.kills;
  player.kills += delta;
  t.kills = src.killedCount;
  const bAll = (typeof src.bossKilledCount === 'number') ? src.bossKilledCount : t.boss;
  const eAll = (typeof src.eliteKilledCount === 'number') ? src.eliteKilledCount : t.elite;
  let bD = bAll - t.boss; if (bD < 0) bD = 0;
  let eD = eAll - t.elite; if (eD < 0) eD = 0;
  t.boss = bAll; t.elite = eAll;
  let nD = delta - bD - eD; if (nD < 0) nD = 0;   // rank-and-file remainder (clamped ≥0)
  if (progression) {
    if (bD > 0) progression.onKill({ kind, isBoss: true, count: bD });
    if (eD > 0) progression.onKill({ kind, isElite: true, count: eD });
    if (nD > 0) progression.onKill({ kind, count: nD });
  }
  targetCache.dirty = true;
  return delta;
}
function reconcileKills() {
  // Per-source kill deltas → progression (faction kind + boss/elite rank) and a
  // running total → abilities energy. The GameDirector is fed separately from
  // player.kills (below), and that totalΔ path is intentionally unchanged.
  let killDelta = 0;
  killDelta += creditSource('dino', killTrack.dino);
  killDelta += creditSource('alien', killTrack.alien);
  killDelta += creditSource('robot', killTrack.robot);
  if (killDelta > 0 && abilities) abilities.notifyKill(killDelta);

  if (started && horde.aliveCount + aliens.aliveCount + robots.aliveCount <= 0 && !player.dead) {
    const prevWave = player.wave;
    player.wave += 1;
    showMessage(`Wave ${player.wave} approaches!\nDinosaurs, aliens and robots converge anew...`, 3000);
    // Dino/grunt/robot wave reinforcements cut ~5x (was 80+wave*20, 60+wave*10, 60+wave*10).
    if (typeof horde.spawnWave === 'function') horde.spawnWave(16 + player.wave * 4);
    // Grunts cut ~5x; alien SHIP reinforcements stay cut ~10x at every wave (ship arg unchanged).
    if (typeof aliens.spawnWave === 'function') aliens.spawnWave(12 + player.wave * 2, Math.max(1, Math.round((10 + player.wave * 2) * 0.1)));
    if (typeof robots.spawnWave === 'function') robots.spawnWave(12 + player.wave * 2);
    targetCache.dirty = true;
    // Reward the wave just cleared, then open the between-waves shop (which
    // freezes the sim via the unified pause gate).
    if (progression) {
      progression.onWaveCleared(prevWave);
      progression.openShop();
    }
  }
}

function startGame() {
  if (started) return;
  // Desktop: clear any stray pre-start pause (e.g. Esc on the main menu) so the
  // sim is not frozen the moment we begin.
  if (IS_DESKTOP && gameDirector.isPaused) gameDirector.resume();
  started = true;
  spawnGraceTimer = SPAWN_GRACE_SECONDS;   // arm spawn protection at battle start
  audio.init();
  audio.playAmbient();
  audio.playWarcry();
  showMessage(
    selectedMap === 'mumbai'
      ? 'Defend Mumbai!\nHold the line at Marine Drive!'
      : selectedMap === 'svnit'
      ? 'Defend SVNIT!\nHold the campus, cadet!'
      : 'For Dharma! For Bharata!\nDefend Kurukshetra!',
    3500,
  );
  if (IS_DESKTOP) {
    if (mainMenu) mainMenu.close();           // close the mouse-native main menu
    if (ui.startScreen) ui.startScreen.style.display = 'none';
    controller.setEnabled(true);
    // Begin the run clock (Time Attack / Last Stand). Idempotent — difficulty was
    // already chosen in the main menu (gameDirector.setDifficulty).
    if (typeof gameDirector.startRun === 'function') gameDirector.startRun();
    // Capture the mouse now — we're inside the START click (a user gesture).
    controller.requestPointerLock();
  } else {
    ui.startScreen.style.display = 'none';
    controller.setEnabled(true);
    const isTouch = matchMedia('(pointer: coarse)').matches || 'ontouchstart' in window;
    if (isTouch) {
      ui.touchControls.classList.add('active');
    }
    gameDirector.showDifficulty();
  }
}

ui.startBtn.addEventListener('click', startGame);
ui.startBtn.addEventListener('touchend', (e) => { e.preventDefault(); startGame(); }, { passive: false });

// ---------------------------------------------------------------------------
// Shared HUD plumbing used by BOTH paths: weapon label, charge bar, resize, and
// the FPS counter. (The input + menu wiring below is the only gated part.)
// ---------------------------------------------------------------------------
const fireModeLabel = document.getElementById('fire-mode-label');
// Show the equipped astra's name; for the default Sharanga also show its fire mode.
function updateWeaponLabel() {
  if (!fireModeLabel) return;
  const w = (weapon && typeof weapon.weapon === 'object') ? weapon.weapon : null;
  const name = (w && w.name) ? w.name : 'Sharanga';
  if ((!w || w.id === 'astra') && typeof weapon.fireMode === 'string') {
    fireModeLabel.textContent = name + ' \u00b7 ' + weapon.fireMode;
  } else {
    fireModeLabel.textContent = name;
  }
}
// After a switch, re-apply progression perks over the freshly equipped weapon's
// base (defence-in-depth; weapon.setWeapon already preserves them), then refresh.
function onWeaponChanged() {
  if (progression && typeof weapon.setStatMultipliers === 'function') {
    applyProgressionMods(progression.getModifiers());
  }
  updateWeaponLabel();
}
updateWeaponLabel();

const chargeBarInner = document.getElementById('charge-bar-inner');

window.addEventListener('resize', () => {
  pipeline.setSize(window.innerWidth, window.innerHeight);
});

const fpsCounter = document.getElementById('fps-counter');
let fpsEnabled = false;
let fpsAccum = 0;
let fpsFrames = 0;
function updateFps(dt) {
  if (!fpsEnabled) return;
  fpsAccum += dt;
  fpsFrames += 1;
  if (fpsAccum >= 0.5) {
    const fps = Math.round(fpsFrames / fpsAccum);
    if (fpsCounter) {
      const mode = qualityManager.manual ? qualityManager.tier : `${qualityManager.tier}\u00b7auto`;
      fpsCounter.textContent = `${fps} fps \u00b7 ${mode}`;
    }
    fpsAccum = 0;
    fpsFrames = 0;
  }
}

// ---------------------------------------------------------------------------
// Mobile-only helpers (touch controls + the legacy quality/FPS settings panel).
// Defined here, invoked only on the mobile path below.
// ---------------------------------------------------------------------------
function setupTouchControls(ctrl) {
  const joyZone = document.getElementById('joystick-zone');
  const joyBase = document.getElementById('joystick-base');
  const joyKnob = document.getElementById('joystick-knob');
  const lookZone = document.getElementById('look-zone');
  const fireBtn = document.getElementById('fire-btn');
  const jumpBtn = document.getElementById('jump-btn');
  const reloadBtn = document.getElementById('reload-btn');

  let joyId = null;
  let joyCenter = { x: 0, y: 0 };
  const JOY_R = 55;

  joyZone.addEventListener('touchstart', (e) => {
    if (joyId !== null) return;
    const t = e.changedTouches[0];
    joyId = t.identifier;
    joyCenter.x = t.clientX;
    joyCenter.y = t.clientY;
    joyBase.style.left = `${t.clientX}px`;
    joyBase.style.bottom = `${window.innerHeight - t.clientY}px`;
    joyBase.style.display = 'block';
    e.preventDefault();
  }, { passive: false });

  joyZone.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== joyId) continue;
      const dx = t.clientX - joyCenter.x;
      const dy = t.clientY - joyCenter.y;
      const dist = Math.hypot(dx, dy);
      const clamped = Math.min(dist, JOY_R);
      const nx = (dx / (dist || 1)) * clamped;
      const ny = (dy / (dist || 1)) * clamped;
      joyKnob.style.left = `calc(50% + ${nx}px)`;
      joyKnob.style.top = `calc(50% + ${ny}px)`;
      ctrl.setMoveInput(nx / JOY_R, -ny / JOY_R);
      e.preventDefault();
    }
  }, { passive: false });

  const endJoy = (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== joyId) continue;
      joyId = null;
      joyBase.style.display = 'none';
      joyKnob.style.left = '50%';
      joyKnob.style.top = '50%';
      ctrl.setMoveInput(0, 0);
      e.preventDefault();
    }
  };
  joyZone.addEventListener('touchend', endJoy, { passive: false });
  joyZone.addEventListener('touchcancel', endJoy, { passive: false });

  let lookId = null;
  let lookLast = { x: 0, y: 0 };
  lookZone.addEventListener('touchstart', (e) => {
    if (lookId !== null) return;
    const t = e.changedTouches[0];
    lookId = t.identifier;
    lookLast.x = t.clientX;
    lookLast.y = t.clientY;
    e.preventDefault();
  }, { passive: false });
  lookZone.addEventListener('touchmove', (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== lookId) continue;
      const dx = t.clientX - lookLast.x;
      const dy = t.clientY - lookLast.y;
      lookLast.x = t.clientX;
      lookLast.y = t.clientY;
      ctrl.setLookInput(dx, dy);
      e.preventDefault();
    }
  }, { passive: false });
  const endLook = (e) => {
    for (const t of e.changedTouches) {
      if (t.identifier !== lookId) continue;
      lookId = null;
      e.preventDefault();
    }
  };
  lookZone.addEventListener('touchend', endLook, { passive: false });
  lookZone.addEventListener('touchcancel', endLook, { passive: false });

  let firing = false;
  const startFire = (e) => {
    firing = true;
    ctrl.fireOnce?.();
    e.preventDefault();
  };
  const stopFire = (e) => { firing = false; e.preventDefault(); };
  fireBtn.addEventListener('touchstart', startFire, { passive: false });
  fireBtn.addEventListener('touchend', stopFire, { passive: false });
  fireBtn.addEventListener('mousedown', () => { firing = true; ctrl.fireOnce?.(); });
  fireBtn.addEventListener('mouseup', () => { firing = false; });

  setInterval(() => {
    if (firing) ctrl.fireOnce?.();
  }, 110);

  const onJump = (e) => { ctrl.triggerJump?.(); e.preventDefault(); };
  jumpBtn.addEventListener('touchstart', onJump, { passive: false });
  jumpBtn.addEventListener('click', () => ctrl.triggerJump?.());

  const onReload = (e) => { ctrl.reloadOnce?.(); e.preventDefault(); };
  reloadBtn.addEventListener('touchstart', onReload, { passive: false });
  reloadBtn.addEventListener('click', () => ctrl.reloadOnce?.());
}

function setupSettings() {
  const btn = document.getElementById('settings-btn');
  const panel = document.getElementById('settings-panel');
  const closeBtn = document.getElementById('settings-close');
  const qualityRow = document.getElementById('quality-row');
  const fpsToggle = document.getElementById('fps-toggle');
  if (!btn || !panel || !qualityRow) return;

  const opts = Array.from(qualityRow.querySelectorAll('.quality-opt'));
  function syncActive() {
    const current = qualityManager.manual ? qualityManager.tier : 'auto';
    opts.forEach((el) => el.classList.toggle('active', el.dataset.tier === current));
  }
  btn.addEventListener('click', () => { syncActive(); panel.classList.add('show'); });
  closeBtn.addEventListener('click', () => panel.classList.remove('show'));
  opts.forEach((el) => {
    el.addEventListener('click', () => {
      const tier = el.dataset.tier;
      if (tier === 'auto') qualityManager.setAuto();
      else qualityManager.setManualTier(tier);
      // Persist the choice so it survives reloads and overrides the default HIGH
      // on next startup. Mirrors the existing map/volume/sensitivity persistence.
      try { localStorage.setItem(QUALITY_PREF_KEY, tier); } catch (e) { /* ignore */ }
      syncActive();
    });
  });
  fpsToggle.addEventListener('click', () => {
    fpsEnabled = !fpsEnabled;
    fpsToggle.textContent = fpsEnabled ? 'ON' : 'OFF';
    fpsToggle.classList.toggle('on', fpsEnabled);
    if (fpsCounter) fpsCounter.classList.toggle('show', fpsEnabled);
  });
}

// ---------------------------------------------------------------------------
// GATED input + UI wiring. DESKTOP → pcx KBM input + mouse-native menus. MOBILE →
// the original touch controls + inline keyboard + legacy settings panel.
// ---------------------------------------------------------------------------
if (IS_DESKTOP) {
  // ---- Desktop (KBM) input. Core move/look/fire/jump/sprint/reload live in the
  // engine controller; the six abilities own their own keys. setupDesktopInput
  // wires the weapon bindings (1-6 / cycle / fire-mode / wheel / aim-or-charge)
  // and gamepad, all from the rebindable inputConfig. ----
  setupDesktopInput({
    weapon,
    controller,
    config: inputConfig,
    isInteractive: () => started && !player.dead && !gameOverlayPaused(),
    canRelease: () => started && !player.dead,
    getTargets: () => getAllTargets(),
    onWeaponChanged: () => onWeaponChanged(),
    onFireModeChanged: () => updateWeaponLabel(),
  });

  const fullscreen = setupFullscreen({ element: document.documentElement });

  // Settings → GRAPHICS: the desktop graphics facade (tier incl. Ultra/Ultra+;
  // render-scale + post-FX live there) + fullscreen + the FPS HUD toggle.
  const graphicsAdapter = {
    getTiers: () => desktopGraphics.listPresets().map((p) => ({ id: p.id, label: p.label })),
    getTier: () => desktopGraphics.getTier(),
    setTier: (t) => desktopGraphics.setTier(t),
    onChange: (cb) => desktopGraphics.onChange(() => cb()),
    fullscreen,
    getFpsVisible: () => fpsEnabled,
    setFpsVisible: (b) => { fpsEnabled = !!b; if (fpsCounter) fpsCounter.classList.toggle('show', fpsEnabled); },
  };

  // Settings → AUDIO: the engine AudioManager + the shared legacy master-volume key.
  const audioAdapter = {
    getMasterVolume: () => (typeof audio._masterVolume === 'number' ? audio._masterVolume : 0.7),
    setMasterVolume: (v) => { audio.setMasterVolume(v); try { localStorage.setItem('kurukshetra.masterVolume', String(v)); } catch (e) { /* ignore */ } },
  };

  // Settings → CONTROLS: bridge the UI's settings shape to the rebindable
  // inputConfig (single source of truth). Sensitivity also mirrors the shared
  // legacy key (kurukshetra.sensitivity) so the GameDirector stays in agreement.
  const SENS_MIN = 0.3, SENS_MAX = 2.5;
  const inputAdapter = {
    getSensitivity: () => Math.max(SENS_MIN, Math.min(SENS_MAX, inputConfig.getSensitivity())),
    setSensitivity: (m) => { inputConfig.setSensitivity(m); try { localStorage.setItem('kurukshetra.sensitivity', String(m)); } catch (e) { /* ignore */ } },
    getInvertY: () => inputConfig.getInvertY(),
    setInvertY: (b) => inputConfig.setInvertY(b),
    getSmoothing: () => inputConfig.getSmoothing(),
    setSmoothing: (v) => inputConfig.setSmoothing(v),
    getActions: () => inputConfig.getActions().map((a) => ({
      id: a.id, label: a.label, group: a.category,
      code: (inputConfig.getBinding(a.id)[0] || ''),
      fixed: a.owner === 'engine',     // engine-owned move/look/fire: shown, not rebindable yet
    })),
    getBindings: () => { const out = {}; const b = inputConfig.getBindings(); for (const id in b) out[id] = (b[id] && b[id][0]) || ''; return out; },
    setBinding: (id, code) => inputConfig.setBinding(id, code ? [code] : []),
    resetBindings: () => { inputConfig.getActions().forEach((a) => inputConfig.resetBinding(a.id)); },
    onChange: (cb) => inputConfig.subscribe(cb),
  };

  settingsMenu = setupSettingsMenu({
    graphics: graphicsAdapter,
    audio: audioAdapter,
    input: inputAdapter,
    store: uiStore,
    onClose: () => { if (gameDirector.isPaused && pauseMenu) pauseMenu.open(); },
  });

  pauseMenu = setupPauseMenu({
    onResume: () => gameDirector.resume(),
    onRestart: () => location.reload(),
    onOpenSettings: () => { if (settingsMenu) settingsMenu.open(); },
    onQuit: () => location.reload(),
    getInfo: () => ({ difficulty: gameDirector.difficulty.label, wave: player.wave, map: selectedMap }),
    hideDirectorPauseSelector: '#gd-pause',   // hide the GameDirector's built-in modal; it still owns the freeze
  });

  // Mouse-native main menu — the 3 hardcoded maps (no custom map in this build).
  mainMenu = setupMainMenu({
    replaceLegacyStartScreen: true,
    store: uiStore,
    maps: [
      { id: 'kurukshetra', label: 'Kurukshetra', sub: 'Dinosaur Yuddha', accent: '#ff9a4d' },
      { id: 'mumbai', label: 'Mumbai', sub: 'Marine Drive & Taj', accent: '#4ab6e0' },
      { id: 'svnit', label: 'SVNIT Surat', sub: 'Campus Siege', accent: '#7fd36a' },
    ],
    onSelectMap: (id) => {
      if (id !== selectedMap) { try { localStorage.setItem(MAP_KEY, id); } catch (e) { /* ignore */ } location.reload(); }
      return true;
    },
    onOpenSettings: () => { if (settingsMenu) settingsMenu.open(); },
    onStart: ({ difficulty }) => {
      if (difficulty && typeof gameDirector.setDifficulty === 'function') gameDirector.setDifficulty(difficulty);
      startGame();
    },
  });

  // Crosshair (dynamic spread + hit markers) — visible only during live combat.
  crosshair = setupCrosshair({ store: uiStore, shouldShow: () => started && !player.dead && !gameOverlayPaused() });

  // Controls cheat-sheet ("?" button) — reflects live remaps; opens Settings → Controls.
  const HUD_ID_FROM_SHARED = {
    cycleWeapon: 'weaponNext', charge: 'aim',
    dash: 'abilityDash', shield: 'abilityShield', time: 'abilityTime',
    nova: 'abilityNova', heal: 'abilityHeal', ult: 'abilityUlt',
  };
  setupDesktopHud({
    store: uiStore,
    getBindings: () => {
      const ic = inputConfig.getBindings();
      const out = {};
      for (const a of DEFAULT_ACTIONS) {
        const arr = ic[HUD_ID_FROM_SHARED[a.id] || a.id];
        out[a.id] = (arr && arr[0]) || a.code;
      }
      return out;
    },
    onBindingsChanged: (cb) => inputConfig.subscribe(cb),
    onOpenSettings: () => { if (settingsMenu) settingsMenu.open('controls'); },
  });

  // "Click to play" pointer-lock prompt — re-captures the mouse whenever play is
  // live but pointer lock dropped (Esc / alt-tab / click-away).
  setupPointerLockPrompt({
    canvas,
    controller,
    shouldShow: () => started && !player.dead && !gameOverlayPaused(),
    onEngage: () => { if (gameDirector.isPaused) gameDirector.resume(); else controller.requestPointerLock(); },
  });

  // Repoint the legacy settings gear (#settings-btn) at the new Settings overlay.
  const gearBtn = document.getElementById('settings-btn');
  if (gearBtn) gearBtn.addEventListener('click', () => { if (settingsMenu) settingsMenu.open(); });

  // Show the mouse-native main menu (replaces the static #start-screen).
  mainMenu.open();
} else {
  // ---- Mobile (touch) input + legacy UI. This is the ORIGINAL path, verbatim. ----
  setupTouchControls(controller);

  const chargeBtn = document.getElementById('charge-btn');
  document.addEventListener('mousedown', (e) => {
    if (e.button === 2 && started && !player.dead && !gameOverlayPaused()) weapon.startCharge();
  });
  document.addEventListener('mouseup', (e) => {
    if (e.button === 2 && started && !player.dead) weapon.releaseCharge(getAllTargets());
  });
  document.addEventListener('contextmenu', (e) => e.preventDefault());
  if (chargeBtn) {
    chargeBtn.addEventListener('touchstart', (e) => {
      e.preventDefault();
      if (started && !player.dead && !gameOverlayPaused()) weapon.startCharge();
    }, { passive: false });
    chargeBtn.addEventListener('touchend', (e) => {
      e.preventDefault();
      if (started && !player.dead) weapon.releaseCharge(getAllTargets());
    }, { passive: false });
  }

  document.addEventListener('keydown', (e) => {
    if (!started || player.dead || gameOverlayPaused()) return;
    // Fire-mode toggle (Sharanga) — Q.
    if ((e.key === 'q' || e.key === 'Q') && typeof weapon.cycleFireMode === 'function') {
      weapon.cycleFireMode();
      updateWeaponLabel();
      return;
    }
    // Weapon select — Digit1..Digit6.
    if (e.code && e.code.indexOf('Digit') === 0 && e.code.length === 6) {
      const idx = e.code.charCodeAt(5) - 49;   // '1' -> 0 ... '6' -> 5
      if (idx >= 0 && idx <= 5 && typeof weapon.setWeapon === 'function') {
        weapon.setWeapon(idx);
        onWeaponChanged();
        if (typeof e.preventDefault === 'function') e.preventDefault();
      }
      return;
    }
    // Cycle weapon — T.
    if (e.code === 'KeyT' && typeof weapon.cycleWeapon === 'function') {
      weapon.cycleWeapon();
      onWeaponChanged();
    }
  });

  // Mouse wheel cycles the arsenal (desktop convenience; ignored mid-overlay).
  window.addEventListener('wheel', (e) => {
    if (!started || player.dead || gameOverlayPaused()) return;
    if (Math.abs(e.deltaY) < 1 || typeof weapon.cycleWeapon !== 'function') return;
    weapon.cycleWeapon();
    onWeaponChanged();
  }, { passive: true });

  const modeBtn = document.getElementById('mode-btn');
  if (modeBtn && typeof weapon.cycleFireMode === 'function') {
    const onMode = (e) => {
      e.preventDefault();
      if (!started || player.dead || gameOverlayPaused()) return;
      weapon.cycleFireMode();
      modeBtn.textContent = weapon.fireMode;
      updateWeaponLabel();
    };
    modeBtn.addEventListener('touchstart', onMode, { passive: false });
    modeBtn.addEventListener('click', onMode);
  }

  setupSettings();
}

const clock = new THREE.Clock();
let lastTime = 0;
function animate() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const elapsed = clock.elapsedTime;

  // Bullet-time (Kala) scales ONLY the world + entity simulation; the player,
  // weapon, VFX, abilities and all HUD/director systems stay on REAL dt.
  const simDt = dt * timeScale;
  // Unified freeze: GameDirector pause OR a progression overlay (shop/profile).
  const paused = gameDirector.isPaused || progression.isOverlayOpen();

  // Ability input is live only during active, unpaused play.
  abilities.setEnabled(started && !player.dead && !paused);

  if (started && !player.dead && !paused) {
    controller.update(dt);                 // REAL dt
    if (spawnGraceTimer > 0) spawnGraceTimer = Math.max(0, spawnGraceTimer - dt);
  }
  if (!paused) {
    world.update(simDt, elapsed);
    horde.update(simDt, camera.position, onPlayerDamage);
    aliens.update(simDt, camera.position, onPlayerDamage);
    robots.update(simDt, camera.position, onPlayerDamage);
    warriors.update(simDt, camera.position);
    weapon.update(dt, getAllTargets());    // REAL dt
    fx.update(dt, camera.position);         // REAL dt
    abilities.update(dt);                   // REAL dt (cooldowns are wall-clock)
  }
  gameDirector.update(dt);
  progression.update(dt);                   // self-freezes on overlay / external pause

  const speedFactor = controller.currentSpeed ? Math.min(controller.currentSpeed / 7, 1) : 0;
  if (typeof weapon.setMovementBob === 'function') weapon.setMovementBob(speedFactor);
  // Desktop crosshair movement bloom (guarded — crosshair is null on mobile).
  if (crosshair && typeof crosshair.setMoving === 'function') {
    const sprint = controller.sprintSpeed || 12;
    crosshair.setMoving(controller.currentSpeed ? Math.min(controller.currentSpeed / sprint, 1) : 0);
  }
  if (chargeBarInner) {
    const cl = (weapon.isCharging ? weapon.chargeLevel : 0) || 0;
    chargeBarInner.style.width = `${cl * 100}%`;
  }

  const dtMs = dt * 1000;
  tickMessage(dtMs);

  if (!paused && elapsed - lastTime > 0.15) {
    lastTime = elapsed;
    reconcileKills();
    if (player.kills > gdLastKills) { gameDirector.onKill(player.kills - gdLastKills); gdLastKills = player.kills; }
    if (player.wave !== gdLastWave) { gameDirector.onWave(player.wave); gdLastWave = player.wave; }
    gameDirector.setRemaining(horde.aliveCount + aliens.aliveCount + robots.aliveCount);
    refreshHud();
  }

  qualityManager.sampleFrame(dt);
  pipeline.render(dt);
  updateFps(dt);
  hideLoading();
  requestAnimationFrame(animate);
}
animate();

refreshHud();
}   // ----- end initWorld() -----

// ---------------------------------------------------------------------------
// Boot. On mobile the legacy map chooser is wired unconditionally so the player
// can switch maps from the start screen; on desktop the mouse-native main menu
// owns map selection. All three maps build synchronously inside initWorld(); any
// failure surfaces in the console and falls back to the chooser — never a
// blank/stuck screen.
// ---------------------------------------------------------------------------
function handleWorldInitError(e) {
  console.error('[world-init] failed', e);
  hideLoading();
  if (startScreenEl) startScreenEl.style.display = 'flex';
}

if (!IS_DESKTOP) setupMapSelect();
initWorld().catch(handleWorldInitError);
