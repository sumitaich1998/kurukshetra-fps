import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { SynthBank, VRAudioManager } from '../../src/profile-xr/audio/index.js';
import { AudioManager as AliasAudioManager } from '../../src/profile-xr/audio/index.js';

const VOICES = [
  ['playShot'], ['playEmpty'], ['playReload'], ['playHit'], ['playRoar'], ['playWarcry'],
  ['playExplosion'], ['playBeam'], ['playModeSwitch'],
  ['playChakra'], ['playBowShot'], ['playMultishot', 4], ['playFlame'], ['playAgneya'],
  ['playVajra'], ['playSpear'], ['playTrishula'], ['playWeaponSwitch'],
  ['playAbility', 'dash'], ['playAbilityGeneric'], ['playDash'], ['playShield'],
  ['playTimeSlow'], ['playTimeResume'], ['playShockwave'], ['playHealSurge'], ['playUltimate'],
  ['playLevelUp'], ['playBuy'], ['playPurchaseDenied'], ['playCoin', 1.1], ['playPickupCurrency'],
  ['playAchievement'], ['playObjectiveStart'], ['playObjectiveSuccess'], ['playObjectiveFail'],
  ['playCountdownTick', true], ['playRelic'], ['playEnemyProjectile'], ['playSpit'], ['playSummon'],
  ['playHealPulse'], ['playMiniBossIntro'], ['playTelegraph', 1.3],
  ['playDenied'], ['playShopOpen'], ['playShopClose'], ['playHeal'], ['playPickup'],
];

describe('SynthBank (standalone)', () => {
  let s;
  beforeEach(() => { s = new SynthBank(); s.init(); });

  it('inits a standalone context + master bus', () => {
    expect(s.ctx).toBeTruthy();
    expect(s.masterGain).toBeTruthy();
  });
  it.each(VOICES)('voice %s runs without throwing', (name, ...args) => {
    expect(() => s[name](...args)).not.toThrow();
  });
  it('polyphony caps + ambient + music + charge', () => {
    for (let i = 0; i < 40; i++) s.playShot();
    expect(s._activeShots).toBeLessThanOrEqual(s._maxShots);
    expect(() => { s.playAmbient(); s.setMusicIntensity(0.7); s.playBossMusic(); s.stopBossMusic(); s.stopMusic(); s.stopAmbient(); }).not.toThrow();
    expect(() => { s.startChargeSound(); s.stopChargeSound(); }).not.toThrow();
    s.setMasterVolume(0.5);
    expect(s._masterVolume).toBe(0.5);
  });
});

describe('VRAudioManager (spatial)', () => {
  let am; let camera;
  beforeEach(() => {
    am = new VRAudioManager({ THREE });
    camera = new THREE.PerspectiveCamera();
  });

  it('eagerly sets up a head-tracked listener; alias export matches', () => {
    expect(AliasAudioManager).toBe(VRAudioManager);
    const l = am.getListener();
    expect(l).toBeTruthy();
    am.attachListener(camera);
    expect(l.parent).toBe(camera);
  });

  it('volume + mute setters', () => {
    am.setVolume(0.4);
    expect(am._volume).toBeCloseTo(0.4, 5);
    am.setMuted(true);
    expect(am._muted).toBe(true);
    am.setMasterVolume(0.9); // alias for setVolume
    expect(am._volume).toBeCloseTo(0.9, 5);
  });

  it('spatial voices + playAt run with a world position', () => {
    const pos = new THREE.Vector3(3, 1, -5);
    for (const name of ['playShot', 'playExplosion', 'playHit', 'playRoar', 'playBeam', 'playReload', 'playEmpty']) {
      expect(() => am[name](pos)).not.toThrow();
    }
    expect(() => am.playAt('playShot', pos)).not.toThrow();
  });

  it('inherited non-spatial voices still run', () => {
    expect(() => { am.playLevelUp(); am.playBuy(); am.playUltimate(); }).not.toThrow();
  });

  it('resume() is safe to call', async () => {
    await expect(am.resume()).resolves.not.toThrow?.();
  });
});
