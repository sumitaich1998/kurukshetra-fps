/**
 * systems/index.js — barrel + a one-call wiring helper for the VR "meta" layer.
 *
 * Re-exports the three headless systems and provides createMetaSystems(), which
 * constructs all three and wires the cross-system plumbing the flat game's main.js
 * did by hand (difficulty -> waves tuning, wave-cleared -> progression reward,
 * perks -> live modifiers). This keeps the integration in main.js (owned by another
 * worker) to ONE import + a few callbacks. Imports nothing but the sibling systems;
 * fully headless / Node-testable.
 *
 *   import { createMetaSystems } from './systems/index.js';
 *   const meta = createMetaSystems({
 *     // combat / player hooks (all guarded):
 *     getPlayerHP: () => ({ hp: player.hp, maxHp: player.maxHp }),
 *     healPlayer: (n) => { player.hp = Math.min(player.maxHp, player.hp + n); },
 *     isPlayerAlive: () => !player.dead,
 *     isPaused: () => menus.isModalOpen(),
 *     audio,
 *     // re-tune the live game from perks + difficulty:
 *     onModifiersChanged: (m) => applyMods(m),                 // weapon.setStatMultipliers + maxHp + speed
 *     onDifficultyChange: (d) => { enemyDamageMul = d.enemyDamageMul; basePlayerMaxHp = d.playerHP; },
 *     // spawn reinforcements (combat worker owns the entities):
 *     onRequestSpawn: (p) => { horde.spawnWave(p.dino); aliens.spawnWave(p.alienGrunt, p.alienShip); robots.spawnWave(p.robot); },
 *     // UI reactions:
 *     onChange: (s) => hud.set({ level: s.level, currency: s.currency }),
 *     onWave: ({ wave }) => menus.banner('WAVE ' + wave),
 *     onWaveCleared: (prev) => shopMenu.open(),                // open the between-waves shop (after reward)
 *     onLevelUp: ({ level }) => menus.banner('LEVEL ' + level),
 *   });
 *   // each frame:  meta.update(dt); meta.waves.setRemaining(aliveCount);
 *   // on a kill:   meta.onKill({ kind, isBoss, isElite, count });
 *   // on start:    meta.waves.start();
 *   // on death:    meta.waves.onPlayerDeath();
 */

import { Progression } from './progression.js';
import { DifficultyManager } from './difficulty.js';
import { WaveDirector } from './waves.js';

export { Progression } from './progression.js';
export { DifficultyManager, DIFFICULTIES, MODES } from './difficulty.js';
export { WaveDirector } from './waves.js';
export { PERKS, ACHIEVEMENTS, COIN_GLYPH } from './progression.js';

export function createMetaSystems(opts = {}) {
  const o = opts || {};

  const progression = new Progression({
    isPaused: o.isPaused,
    isPlayerAlive: o.isPlayerAlive,
    getPlayerHP: o.getPlayerHP,
    healPlayer: o.healPlayer,
    getWave: () => waves.wave,
    audio: o.audio,
    xpPerKill: o.xpPerKill,
    coinPerKill: o.coinPerKill,
    startCurrency: o.startCurrency,
    onModifiersChanged: o.onModifiersChanged,
    onChange: o.onChange,
    onLevelUp: o.onLevelUp,
    onAchievement: o.onAchievement,
    onWaveCleared: o.onProgressionWaveReward,   // {wave,coin,xp} reward summary (toast)
  });

  const waves = new WaveDirector({
    victoryWave: o.victoryWave || 0,
    onRequestSpawn: o.onRequestSpawn,
    onWave: o.onWave,
    onWaveCleared: (prev) => {
      // award the cleared wave first, then let the UI react (e.g. open the shop).
      progression.onWaveCleared(prev);
      _call(o.onWaveCleared, prev);
    },
    onScore: o.onScore,
    onCombo: o.onCombo,
    onMilestone: o.onMilestone,
    onVictory: o.onVictory,
    onTimeUp: o.onTimeUp,
    onDefeat: o.onDefeat,
    onRunStart: o.onRunStart,
  });

  const difficulty = new DifficultyManager({
    defaultDifficulty: o.defaultDifficulty,
    defaultMode: o.defaultMode,
    onDifficultyChange: (d) => {
      waves.setScoreMul(d.scoreMul);
      _call(o.onDifficultyChange, d);
    },
    onModeChange: (rules) => {
      waves.setModeRules(rules);
      _call(o.onModeChange, rules);
    },
  });

  // Unified kill feed: progression (XP/currency/achievements, rank-aware) AND the
  // wave director's score/combo (count only). Accepts the same shapes as
  // progression.onKill: { kind, isBoss, isElite, count } | number | kindString.
  function onKill(info) {
    progression.onKill(info);
    waves.onKill(countOf(info), rankOf(info));
  }

  function update(dt) {
    progression.update(dt);
    waves.update(dt);
  }

  function dispose() {
    progression.dispose();
    waves.dispose();
  }

  return { progression, difficulty, waves, onKill, update, dispose };
}

function countOf(info) {
  if (typeof info === 'number') return (info | 0) || 1;
  if (info && typeof info === 'object') return (info.count | 0) || 1;
  return 1;
}
function rankOf(info) {
  if (info && typeof info === 'object') return { isBoss: !!info.isBoss, isElite: !!info.isElite };
  return null;
}
function _call(fn, arg) { if (typeof fn === 'function') { try { fn(arg); } catch (e) { /* noop */ } } }

export default createMetaSystems;
