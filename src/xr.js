/**
 * xr.js — Kurukshetra FPS · VR (Meta Quest 3) boot + INTEGRATION.
 *
 * This is the SECOND, independent engine profile for kurukshetra-fps. The FLAT
 * game (touch / KBM / Android / macOS) boots from index.html → src/main.js and is
 * left completely untouched. This XR profile boots from xr.html → src/xr.js and
 * runs the self-contained WebXR engine ported from the `vrx` fork into
 * src/profile-xr/* (its own renderer / vrInput / weapon / guard3d / quality +
 * createEnemies() factory + world-space UI). The two profiles share the repo and
 * its public/ assets (models, textures, icons, sw.js) but NOT the engine.
 *
 * Adapted from vrx/src/main.js with three deliberate deltas for this game:
 *   1. Map-set = the THREE hardcoded battlefields only (Kurukshetra / Mumbai /
 *      SVNIT). The vrx fork's async real-world "Custom" map is NOT ported, so its
 *      import + map branch are removed and it's dropped from the map registry.
 *   2. Mixed Reality (immersive-ar passthrough) is DEFERRED for v1 — no mr.html /
 *      mrSession / mrSpace / mrDepth are brought over (the fixed historical/city
 *      maps don't suit room-scale passthrough).
 *   3. Because the only async world (Custom) is gone, every map builds
 *      synchronously, so the initial build uses buildTrackedSync() — this avoids
 *      module top-level await and keeps the shared Vite build target (es2020,
 *      used by the flat path) unchanged.
 *
 * Renders DIRECTLY (no EffectComposer) and enforces the true-3D rule
 * (profile-xr/engine/guard3d.js). Map is chosen in the VR start menu (saved +
 * live-swapped) or forced with a `?map=kurukshetra|mumbai|svnit` URL param;
 * `?tier=` forces a quality tier.
 */

import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

import { qualityManager } from './profile-xr/engine/quality.js';
import { createVRRenderer } from './profile-xr/engine/renderer.js';
import { createVRInput } from './profile-xr/engine/vrInput.js';
import { createWeapon } from './profile-xr/engine/weapon.js';
import { EffectsManager } from './profile-xr/engine/effects.js';
import { audit3D, rebirthPointsAs3D } from './profile-xr/engine/guard3d.js';
import { createSceneOwnership } from './profile-xr/engine/sceneOwnership.js';
import { createEnemies } from './profile-xr/entities/index.js';
import { createAbilities } from './profile-xr/game/abilities.js';
import { createHudPanel } from './profile-xr/ui/hudPanel.js';
import { createMenuManager } from './profile-xr/ui/menuManager.js';
import { createStartMenu } from './profile-xr/ui/startMenu.js';
import { createPauseMenu } from './profile-xr/ui/pauseMenu.js';
import { createShopMenu } from './profile-xr/ui/shopMenu.js';
import { createEndMenu } from './profile-xr/ui/endMenu.js';
import { createMetaSystems } from './profile-xr/systems/index.js';
import { AudioManager } from './profile-xr/audio/index.js';

import { createBattlefield } from './profile-xr/world/battlefield.js';
import { createMumbai } from './profile-xr/world/mumbai.js';
import { createSVNIT } from './profile-xr/world/svnit.js';

const WORLD_HALF = 480;
const MAP_KEY = 'kurukshetra.vr.map';
// kurukshetra-fps VR ships exactly these three hardcoded maps (Custom + MR are
// intentionally out of scope for v1 — see header).
const MAPS = ['kurukshetra', 'mumbai', 'svnit'];

const canvas = document.getElementById('game-canvas');
const overlay = document.getElementById('overlay');
const xrStatus = document.getElementById('xr-status');

// ---- Scene + camera + player rig ----
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 2600);
camera.position.set(0, 1.6, 6);
const player = new THREE.Group();
player.name = 'player-rig';
player.add(camera);
scene.add(player);

// ---- Quality tier (auto-tuner enabled only in VR; ?tier= forces one) ----
qualityManager.detect();
const _params = new URLSearchParams(location.search);
const _tierParam = _params.get('tier');
if (_tierParam && ['low', 'medium', 'high', 'ultra'].includes(_tierParam)) qualityManager.setManualTier(_tierParam);
else qualityManager.setManualTier(qualityManager.tier);

const { renderer, setSun, setSize } = createVRRenderer({ canvas, scene, camera, qualityManager });

// ---- Map registry (all return the same world contract) ----
const selectedMap = (() => {
  const q = _params.get('map');
  if (q && MAPS.includes(q)) return q;
  try { return localStorage.getItem(MAP_KEY) || 'kurukshetra'; } catch (e) { return 'kurukshetra'; }
})();
let currentMap = selectedMap; // tracked for RETRY (rebuild the same map)

// Synchronous: every shipped map (battlefield / mumbai / svnit) builds inline.
// (The vrx fork's async Custom/OSM map is not ported here.)
function buildWorld(mapId) {
  if (mapId === 'mumbai') return createMumbai(scene, { worldHalfSize: WORLD_HALF, seed: 7777 });
  if (mapId === 'svnit') return createSVNIT(scene, { worldHalfSize: WORLD_HALF, seed: 1961 });
  return createBattlefield(scene, { worldHalfSize: WORLD_HALF, seed: 1337 });
}

// ---- World lifecycle helpers (live map-switch without a page reload) ----
// Worlds add their objects (decorations, sun, ambient, hemi, sky, …) straight to the
// scene. engine/sceneOwnership tags every object a build adds with that build's
// UNIQUE id, so each build's `added` list holds ONLY its own objects. Disposal also
// frees textures + light shadow maps, while preserving module-cached shared
// resources flagged via markShared().
const { buildTrackedSync, disposeAdded } = createSceneOwnership(scene);

let fx = null; // the 3D FX engine (assigned below; re-pointed by applyWorld on swaps)
function applyWorld(w, mapId) {
  setSun(w.sun);
  if (scene.fog && scene.fog.color) scene.background = scene.fog.color.clone();
  rebirthPointsAs3D(scene, { label: mapId }); // flat Points -> instanced 3D specks
  if (fx) fx.setGroundSampler(w.terrainSampler);
}

// Initial world build. SYNCHRONOUS (no top-level await) — all three maps resolve
// inline, which keeps the shared Vite es2020 target (the flat path) untouched.
let world; let worldAdded; let worldHalf;
{ const r = buildTrackedSync(() => buildWorld(selectedMap)); world = r.result; worldAdded = r.added; }
worldHalf = world.worldHalfSize || WORLD_HALF;
applyWorld(world, selectedMap);

// ---- Player state: REAL difficulty-table values (Warrior default 600 HP, ×1.0
// damage). Per-faction enemy damage is the ported flat value; perks scale maxHp.
// Difficulty + perk multipliers both apply live (onDifficultyChange + applyMods).
const playerState = { hp: 600, maxHp: 600, kills: 0, invuln: false };
let basePlayerHP = 600;   // set from the active difficulty (DifficultyManager)
let enemyDamageMul = 1.0;

// ---- 3D FX engine + enemy roster ----
fx = new EffectsManager(scene, { qualityManager, terrainSampler: world.terrainSampler });

function enemyOpts() {
  return {
    terrainSampler: world.terrainSampler, obstacleSampler: world.obstacleSampler,
    worldHalfSize: worldHalf, qualityManager, seed: 1337,
  };
}
let enemies; let enemiesAdded;
{ const r = buildTrackedSync(() => createEnemies(scene, enemyOpts())); enemies = r.result; enemiesAdded = r.added; }
enemies.setEffects(fx);
// Stable accessor so the weapon / abilities / death-watcher survive a live map-swap
// (which disposes + rebuilds `enemies`).
function getTargets() { return enemies ? enemies.getTargets() : []; }

// ---- Spatial audio (head-tracked; resumes on a user gesture) ----
const audio = new AudioManager({ volume: 0.85 });
audio.attachListener(camera);
let deaths = audio.createDeathWatcher(getTargets); // zero-coupling positional death SFX

// ---- Hands + forward refs (callbacks reach these at runtime) ----
const GUN_HAND = 'right';
const OFF_HAND = 'left';
let vrInput = null;
let abilities = null;
let menus = null;
let meta = null;
let started = false;
let timeScale = 1;
const _v = new THREE.Vector3();
function haptic(hand, intensity, ms) { if (vrInput) vrInput.pulse(hand, intensity, ms); }
function gunCtrl() { const r = vrInput && vrInput.getByHand(GUN_HAND); return r ? r.controller : null; }

// ---- Weapon arsenal (gun hand) ----
const weapon = createWeapon({
  getTargets,
  onHaptic: (type) => {
    const c = gunCtrl();
    if (c) c.getWorldPosition(_v);
    if (type === 'fire') haptic(GUN_HAND, 0.6, 35);
    else if (type === 'empty') { haptic(GUN_HAND, 0.2, 25); if (c) audio.emptyAt(_v); }
    else if (type === 'reloadStart') { haptic(GUN_HAND, 0.35, 60); if (c) audio.reloadAt(_v); }
    else if (type === 'reloadEnd') { haptic(GUN_HAND, 0.8, 90); haptic(OFF_HAND, 0.5, 60); }
    else if (type === 'swap') { haptic(GUN_HAND, 0.3, 30); audio.playWeaponSwitch(); }
  },
});
scene.add(weapon.fxRoot);

// ---- Wrist HUD (off hand) ----
const hud = createHudPanel();
const _ws0 = weapon.getState();
hud.set({ ...playerState, ammo: _ws0.ammo, reserve: _ws0.reserve, reloadMode: 'button', weaponName: _ws0.weaponName });

// ---- Meta systems (progression / difficulty / waves) ----
function applyMods(m) {
  if (!m) return;
  weapon.setStatMultipliers({ dmgMul: m.dmgMul, fireRateMul: m.fireRateMul });
  const newMax = Math.max(1, Math.round(basePlayerHP * (m.hpMul || 1)));
  const wasFull = playerState.hp >= playerState.maxHp;
  playerState.maxHp = newMax;
  if (wasFull || playerState.hp > newMax) playerState.hp = newMax;
  hud.set({ hp: playerState.hp, maxHp: playerState.maxHp });
}
meta = createMetaSystems({
  getPlayerHP: () => ({ hp: playerState.hp, maxHp: playerState.maxHp }),
  healPlayer: (n) => { playerState.hp = Math.min(playerState.maxHp, playerState.hp + n); hud.set({ hp: playerState.hp }); },
  isPlayerAlive: () => playerState.hp > 0,
  isPaused: () => (menus ? menus.isModalOpen() : false),
  audio,
  victoryWave: 8,                       // clear wave 8 → VICTORY
  onVictory: () => triggerVictory(),
  onModifiersChanged: (m) => applyMods(m),
  onDifficultyChange: (d) => {
    if (typeof d.enemyDamageMul === 'number') enemyDamageMul = d.enemyDamageMul;
    if (typeof d.playerHP === 'number') basePlayerHP = d.playerHP;
    if (meta) applyMods(meta.progression.getModifiers()); // re-apply maxHp on the new base
  },
  onRequestSpawn: (p) => { if (enemies) enemies.spawnWave(p); },
  onChange: (s) => hud.set({ wave: s.level }),
  onWave: ({ wave }) => { if (menus) menus.banner('WAVE ' + wave); hud.set({ wave }); audio.setMusicIntensity?.(Math.min(1, 0.3 + wave * 0.08)); },
  onWaveCleared: () => { if (menus) { const shop = menus && _shop; if (shop) shop.refresh(); menus.open('shop'); } },
  onLevelUp: ({ level }) => { if (menus) menus.banner('LEVEL ' + level); },
});
applyMods(meta.progression.getModifiers()); // apply starting perk modifiers

// ---- Divine abilities (off hand) ----
abilities = createAbilities({
  scene, player, camera,
  getTargets,
  onHeal: (n) => { playerState.hp = Math.min(playerState.maxHp, playerState.hp + n); hud.set({ hp: playerState.hp }); },
  onInvuln: (on) => { playerState.invuln = on; },
  onTimeScale: (s) => { timeScale = (s > 0 ? s : 1); },
  onHaptic: (type) => {
    if (type === 'cast') haptic(OFF_HAND, 0.6, 50);
    else if (type === 'deny') { haptic(OFF_HAND, 0.15, 20); audio.playPurchaseDenied?.(); }
  },
});

// ---- Combat input state ----
let firing = false;
let firingController = null;

// ---- VR input (controllers / locomotion / combat + menu routing) ----
vrInput = createVRInput({
  renderer,
  player,
  camera,
  options: {
    moveSpeed: 3.2, snapDegrees: 30, gunHand: GUN_HAND, reloadMode: 'button',
    terrainSampler: world.terrainSampler, obstacleSampler: world.obstacleSampler, worldHalfSize: worldHalf - 8,
  },
  onConnect: (hand, rec) => {
    if (hand === GUN_HAND) rec.grip.add(weapon.mesh);
    else if (hand === OFF_HAND) {
      hud.mesh.position.set(0, 0.06, -0.04);
      hud.mesh.rotation.set(-Math.PI * 0.38, 0, 0);
      rec.grip.add(hud.mesh);
    }
  },
  onSelectStart: (hand, controller) => {
    audio.resume();                                   // first trigger = user gesture
    if (menus && menus.isModalOpen()) { menus.press(hand); return; } // route to the menu
    if (!started) return;
    if (hand === GUN_HAND) { firing = true; firingController = controller; }
    else if (hand === OFF_HAND) { if (abilities.cast()) audio.castAbility(abilities.getState().id); }
  },
  onSelectEnd: (hand) => {
    if (hand === GUN_HAND) { firing = false; firingController = null; }
  },
  onReload: () => weapon.startReload(),
  onReloadModeChange: (mode) => hud.set({ reloadMode: mode }),
  onWeaponCycle: () => weapon.cycleWeapon(1),
  onAbilityCycle: () => abilities.cycle(1),
  onMenu: () => { if (menus) menus.toggle('pause'); },   // thumbstick-press toggles pause
});

// ---- Desktop preview controls ----
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true; controls.dampingFactor = 0.08;
controls.target.set(0, 1.4, 0);
controls.minDistance = 2; controls.maxDistance = 40;
controls.maxPolarAngle = Math.PI * 0.495;
controls.autoRotate = true; controls.autoRotateSpeed = 0.3;
controls.update();

// ---- World-space VR menus (start / pause / shop) ----
menus = createMenuManager({ scene, camera, onHaptic: (h, i, ms) => haptic(h, i, ms) });
const _start = createStartMenu({
  difficulties: meta.difficulty.listDifficulties(),
  modes: meta.difficulty.listModes(),
  selected: { map: selectedMap, difficulty: meta.difficulty.difficulty.id, mode: meta.difficulty.mode.id },
  onSelectMap: (id) => { swapMap(id); },   // live in-session swap (no page reload)
  onSelectDifficulty: (id) => meta.difficulty.setDifficulty(id),
  onSelectMode: (id) => meta.difficulty.setMode(id),
  onStart: () => beginPlay(),
});
const _pause = createPauseMenu({
  onResume: () => menus.close(),
  onRestart: () => location.reload(),
  onMainMenu: () => menus.open('start'),
  onToggleHaptics: () => {},
  onCycleDifficulty: () => {
    const list = meta.difficulty.listDifficulties();
    const i = list.findIndex((d) => d.id === meta.difficulty.difficulty.id);
    meta.difficulty.setDifficulty(list[(i + 1) % list.length].id);
  },
  onCycleMode: () => {
    const list = meta.difficulty.listModes();
    const i = list.findIndex((m) => m.id === meta.difficulty.mode.id);
    meta.difficulty.setMode(list[(i + 1) % list.length].id);
  },
  getStatus: () => ({ difficulty: meta.difficulty.difficulty.label, mode: meta.difficulty.mode.label, haptics: true }),
});
const _shop = createShopMenu({ progression: meta.progression, onClose: () => menus.close() });
const _end = createEndMenu({ onRetry: () => restartRun(), onMainMenu: () => menus.open('start') });
menus.register('start', _start);
menus.register('pause', _pause);
menus.register('shop', _shop);
menus.register('end', _end);

// ---- Defeat / Victory flow ----
function endStats() { return { wave: (meta && meta.waves) ? meta.waves.wave : 1, kills: playerState.kills }; }
function triggerDefeat() {
  if (!started) return; // started flips false here, so re-entry is a no-op
  started = false;
  if (meta && meta.waves && meta.waves.onPlayerDeath) meta.waves.onPlayerDeath();
  _end.setEnd('defeat', endStats());
  menus.open('end');
}
function triggerVictory() {
  if (!started) return;
  started = false;
  _end.setEnd('victory', endStats());
  menus.open('end');
}
function restartRun() {
  playerState.hp = playerState.maxHp; hud.set({ hp: playerState.hp });
  swapMap(currentMap).then(() => beginPlay());
}

function beginPlay() {
  // A finished run (defeat/victory) leaves the wave director in its `over` state,
  // where start() is a no-op and setRemaining/update/advanceWave bail out — so a
  // fresh run would never spawn or advance waves. Reset it first. (RETRY rebuilds
  // enemies via swapMap; the Main-Menu -> Enter path reuses them, but either way the
  // director must be restarted here.)
  if (meta && meta.waves && meta.waves.isOver) { meta.waves.reset(); meta.waves.start(); }
  started = true;
  if (menus) menus.close();
  audio.resume();
}

// ---- Live map swap (dispose current world+enemies, build the new one, re-seat) ----
// Builds are synchronous here (no async Custom map), so a swap can't interleave; the
// swapSeq guard is kept as cheap defence-in-depth.
let swapping = false;
let swapSeq = 0;
async function swapMap(mapId) {
  if (!MAPS.includes(mapId)) return;
  const my = ++swapSeq;
  swapping = true;
  firing = false; firingController = null;
  try { localStorage.setItem(MAP_KEY, mapId); } catch (e) { /* ignore */ }
  currentMap = mapId;
  if (menus) menus.banner('Loading ' + mapId.toUpperCase() + '\u2026');

  // Tear down current enemies + world (fx / weapon / menus / abilities stay).
  disposeAdded(enemiesAdded); enemiesAdded = null; enemies = null;
  const prevSun = world && world.sun;
  disposeAdded(worldAdded); worldAdded = null;
  if (prevSun && prevSun.target && prevSun.target.parent) prevSun.target.parent.remove(prevSun.target);
  world = null;

  let r = null;
  try { r = buildTrackedSync(() => buildWorld(mapId)); }
  catch (e) { console.error('[swapMap] world build failed for ' + mapId, e); }
  if (my !== swapSeq) { if (r) disposeAdded(r.added); return; } // a newer swap superseded us
  if (!r || !r.result) { swapping = false; return; }
  world = r.result; worldAdded = r.added;
  worldHalf = world.worldHalfSize || WORLD_HALF;
  applyWorld(world, mapId);
  vrInput.setWorld({ terrainSampler: world.terrainSampler, obstacleSampler: world.obstacleSampler, worldHalfSize: worldHalf - 8 });

  const er = buildTrackedSync(() => createEnemies(scene, enemyOpts()));
  if (my !== swapSeq) { disposeAdded(er.added); return; }
  enemies = er.result; enemiesAdded = er.added; enemies.setEffects(fx);
  deaths = audio.createDeathWatcher(getTargets);
  _killsPrev = { total: 0, boss: 0, elite: 0 };

  player.position.set(0, world.terrainSampler(0, 14), 14);
  player.quaternion.identity();
  vrInput.resetGrounding();
  meta.waves.start();
  audit3D(scene, { strict: false, label: 'kurukshetra-vr:' + mapId });
  swapping = false;
}
if (typeof window !== 'undefined') {
  window.__xrSwapMap = swapMap; // QA / headless hooks
  window.__xrTriggerEnd = (k) => (k === 'victory' ? triggerVictory() : triggerDefeat());
}

// ---- VR button ----
const vrButton = VRButton.createButton(renderer, {
  optionalFeatures: ['local-floor', 'bounded-floor', 'hand-tracking', 'layers'],
});
document.body.appendChild(vrButton);

renderer.xr.addEventListener('sessionstart', () => {
  overlay.classList.add('hide');
  controls.enabled = false;
  player.position.set(0, world.terrainSampler(0, 14), 14);
  player.quaternion.identity();
  vrInput.resetGrounding();
  qualityManager.setAuto();
  audio.start({ ambient: true, warcry: true, music: false });
  // Gate play behind the world-space start menu in VR.
  started = false;
  menus.open('start');
});
renderer.xr.addEventListener('sessionend', () => {
  overlay.classList.remove('hide');
  controls.enabled = true;
  player.position.set(0, 0, 0);
  player.quaternion.identity();
  vrInput.resetGrounding();
  qualityManager.setManualTier(qualityManager.tier);
  audio.stopAmbient?.();
});

// ---- WebXR support probe ----
(async function probeXR() {
  if (!('xr' in navigator) || !navigator.xr) {
    xrStatus.innerHTML = '<span class="warn">WebXR is not available in this browser.</span><br>Open this page in the <strong>Meta Quest 3 Browser</strong> and press Enter VR. You can still explore the non-VR preview here.';
    return;
  }
  try {
    const ok = await navigator.xr.isSessionSupported('immersive-vr');
    xrStatus.innerHTML = ok
      ? '<span class="ok">immersive-vr is supported.</span> Put on the headset and press <strong>Enter VR</strong>.'
      : '<span class="warn">immersive-vr is not supported on this device.</span><br>This is expected on a desktop without a headset &mdash; the scene below is the non-VR preview.';
  } catch (e) {
    xrStatus.innerHTML = '<span class="warn">Could not query WebXR.</span> The non-VR preview is available below.';
  }
})();

window.addEventListener('resize', () => setSize(window.innerWidth, window.innerHeight));

// ---- Hard true-3D audit + service worker ----
audit3D(scene, { strict: import.meta.env.DEV, label: 'kurukshetra-vr' });
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Reuses the shared PWA service worker (public/sw.js, same one the flat path
  // registers). Register on load to keep it out of the first-frame critical path.
  const reg = () => { navigator.serviceWorker.register('./sw.js').catch(() => {}); };
  if (document.readyState === 'complete') reg();
  else window.addEventListener('load', reg);
}

// ---- Player damage + kill tracking ----
const _playerPos = new THREE.Vector3();
function onPlayerDamage(amount) {
  if (playerState.invuln || playerState.hp <= 0) return;
  playerState.hp = Math.max(0, playerState.hp - amount * enemyDamageMul);
  hud.set({ hp: playerState.hp });
  if (playerState.hp <= 0) triggerDefeat();
}
let _killsPrev = { total: 0, boss: 0, elite: 0 };

// ---- Menu ray helper ----
function menuRays() {
  const out = [];
  const r = vrInput.getByHand('right'); if (r && r.controller) out.push({ object: r.controller, hand: 'right' });
  const l = vrInput.getByHand('left'); if (l && l.controller) out.push({ object: l.controller, hand: 'left' });
  return out;
}

// ---- HUD combat sync (quantized repaint) ----
const _hudLast = { ammo: -1, reserve: -1, reloading: null, progress: -1, weapon: -1, ability: -1, acdQ: -1, aenQ: -1, aready: null };
function hexColor(n) { return '#' + (n >>> 0).toString(16).padStart(6, '0'); }
function updateCombatHud() {
  if (firing && firingController) {
    if (weapon.fire(firingController)) { firingController.getWorldPosition(_v); audio.weaponFireAt(weapon.getState().weaponId, _v); }
  }
  const ws = weapon.getState();
  const as = abilities.getState();
  const progQ = ws.reloading ? Math.round(ws.reloadProgress * 20) : 0;
  const acdQ = Math.round(as.cdFrac * 20);
  const aenQ = Math.round(as.energy * 20);
  if (ws.ammo !== _hudLast.ammo || ws.reserve !== _hudLast.reserve || ws.reloading !== _hudLast.reloading || progQ !== _hudLast.progress
      || ws.weaponIndex !== _hudLast.weapon || as.index !== _hudLast.ability || acdQ !== _hudLast.acdQ || aenQ !== _hudLast.aenQ || as.ready !== _hudLast.aready) {
    hud.set({
      ammo: ws.ammo, reserve: ws.reserve, reloading: ws.reloading, reloadProgress: ws.reloadProgress, weaponName: ws.weaponName,
      abilityName: as.name, abilityReady: as.ready, abilityCd: as.cdFrac, abilityEnergy: as.energy, abilityUlt: as.ultimate, abilityColor: hexColor(as.color),
    });
    _hudLast.ammo = ws.ammo; _hudLast.reserve = ws.reserve; _hudLast.reloading = ws.reloading; _hudLast.progress = progQ;
    _hudLast.weapon = ws.weaponIndex; _hudLast.ability = as.index; _hudLast.acdQ = acdQ; _hudLast.aenQ = aenQ; _hudLast.aready = as.ready;
  }
}

// ---- Render loop ----
const clock = new THREE.Clock();
function animate() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const elapsed = clock.elapsedTime;
  const modal = menus.isModalOpen();
  const playing = started && !modal && !swapping;
  const simDt = dt * timeScale;
  camera.getWorldPosition(_playerPos);

  // Controllers always tick (so the menu button works while paused); locomotion +
  // combat input are frozen when not playing.
  vrInput.setActive(playing);
  vrInput.update(dt);

  if (playing && enemies && world) {
    world.update(simDt, elapsed);
    enemies.update(simDt, _playerPos, onPlayerDamage);
    abilities.update(dt);
    updateCombatHud();
    weapon.update(dt);
    fx.update(dt, _playerPos);
    deaths.update();
    meta.update(dt);
    meta.waves.setRemaining(enemies.aliveCount());
    const kc = enemies.killTotals();
    if (kc.total !== _killsPrev.total) {
      const dT = kc.total - _killsPrev.total;
      const dB = Math.max(0, kc.boss - _killsPrev.boss);
      const dE = Math.max(0, kc.elite - _killsPrev.elite);
      const dN = Math.max(0, dT - dB - dE);
      if (dB > 0) meta.onKill({ kind: 'enemy', isBoss: true, count: dB });
      if (dE > 0) meta.onKill({ kind: 'enemy', isElite: true, count: dE });
      if (dN > 0) meta.onKill({ kind: 'enemy', count: dN });
      if (dT > 0) { abilities.notifyKill(dT); playerState.kills += dT; hud.set({ kills: playerState.kills }); }
      _killsPrev = kc;
    }
  } else {
    // Menu / pre-start: keep visuals settling but freeze the sim + combat.
    weapon.update(dt);
    fx.update(dt, _playerPos);
  }

  menus.update(menuRays());
  hud.update();
  if (!renderer.xr.isPresenting) controls.update();
  qualityManager.sampleFrame(dt);
  renderer.render(scene, camera);
}

// Boot: start the wave director; desktop preview auto-plays (VR re-gates behind the
// start menu on sessionstart).
meta.waves.start();
started = true;

renderer.setAnimationLoop(animate);
