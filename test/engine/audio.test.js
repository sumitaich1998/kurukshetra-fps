import { describe, it, expect, beforeEach } from 'vitest';
import { AudioManager } from '../../src/engine/audio.js';

let am;
beforeEach(() => { am = new AudioManager(); am.init(); });

describe('AudioManager lifecycle', () => {
  it('lazy-inits an AudioContext + master bus on init()', () => {
    const fresh = new AudioManager();
    expect(fresh.ctx).toBeNull();
    fresh.init();
    expect(fresh.ctx).toBeTruthy();
    expect(fresh.masterGain).toBeTruthy();
    fresh.init(); // idempotent (resume path)
    expect(fresh.ctx).toBeTruthy();
  });
  it('setMasterVolume clamps to [0,1] and drives the master gain', () => {
    am.setMasterVolume(5);
    expect(am._masterVolume).toBe(1);
    expect(am.masterGain.gain.value).toBe(1);
    am.setMasterVolume(-2);
    expect(am._masterVolume).toBe(0);
    am.setMasterVolume(0.5);
    expect(am._masterVolume).toBe(0.5);
  });
});

// Every one-shot synth voice must run end-to-end against the mocked Web Audio
// graph without throwing. This exercises the bulk of the procedural synth bank.
const VOICES = [
  ['playShot'], ['playEmpty'], ['playReload'], ['playHit'], ['playRoar'], ['playWarcry'],
  ['playExplosion'], ['playBeam'], ['playModeSwitch'],
  ['playChakra'], ['playBowShot'], ['playMultishot', 5], ['playFlame'], ['playAgneya'],
  ['playVajra'], ['playSpear'], ['playTrishula'], ['playWeaponSwitch'],
  ['playAbility', 'dash'], ['playAbilityGeneric'], ['playDash'], ['playShield'],
  ['playTimeSlow'], ['playTimeResume'], ['playShockwave'], ['playHealSurge'], ['playUltimate'],
  ['playLevelUp'], ['playBuy'], ['playPurchaseDenied'], ['playCoin', 1.2], ['playPickupCurrency'],
  ['playAchievement'], ['playObjectiveStart'], ['playObjectiveSuccess'], ['playObjectiveFail'],
  ['playCountdownTick', true], ['playRelic'], ['playEnemyProjectile'], ['playSpit'], ['playSummon'],
  ['playHealPulse'], ['playMiniBossIntro'], ['playTelegraph', 1.5],
  // aliases
  ['playDenied'], ['playShopOpen'], ['playShopClose'], ['playHeal'], ['playPickup'],
];

describe('synth voices (no throw against the mocked Web Audio graph)', () => {
  it.each(VOICES)('%s runs', (name, ...args) => {
    expect(typeof am[name]).toBe('function');
    expect(() => am[name](...args)).not.toThrow();
  });

  it('a voice triggered BEFORE init() lazily inits the context', () => {
    const fresh = new AudioManager();
    expect(() => fresh.playShot()).not.toThrow();
    expect(fresh.ctx).toBeTruthy();
  });
});

describe('polyphony caps', () => {
  it('playShot is capped to _maxShots concurrent voices', () => {
    for (let i = 0; i < 40; i++) am.playShot();
    expect(am._activeShots).toBeLessThanOrEqual(am._maxShots);
  });
  it('playRoar is capped to _maxRoars concurrent voices', () => {
    for (let i = 0; i < 40; i++) am.playRoar();
    expect(am._activeRoars).toBeLessThanOrEqual(am._maxRoars);
  });
});

describe('ambient + dynamic music', () => {
  it('playAmbient / stopAmbient run; setMusicIntensity + boss music toggle', () => {
    expect(() => am.playAmbient()).not.toThrow();
    expect(() => am.setMusicIntensity(0.8)).not.toThrow();
    expect(() => am.playBossMusic()).not.toThrow();
    expect(() => am.stopBossMusic()).not.toThrow();
    expect(() => am.stopMusic()).not.toThrow();
    expect(() => am.stopAmbient()).not.toThrow();
  });
  it('charge sound start/stop', () => {
    expect(() => am.startChargeSound()).not.toThrow();
    expect(() => am.stopChargeSound()).not.toThrow();
  });
});
