/**
 * src/audio/index.js — Kurukshetra VR audio module (entry point).
 *
 * Self-contained, asset-free, WebXR-spatialized audio for the VR port. Everything
 * is procedural (Web Audio synthesis), head-tracked (THREE.AudioListener on the XR
 * camera), and 3D-positional for world SFX (pooled THREE.PositionalAudio voices).
 *
 * Default export + named `AudioManager` is the VR manager. `SynthBank` is the raw
 * procedural bank (no spatialization) if a lane ever needs it.
 *
 * ===========================================================================
 *  MAIN.JS INTEGRATION  (everything below is the OWNER of src/main.js's job —
 *  this audio lane only touches src/audio/*). All calls are safe no-ops before
 *  the AudioContext resumes, so wiring order is forgiving.
 * ===========================================================================
 *
 *  0) IMPORT + CONSTRUCT (module top-level):
 *       import { AudioManager } from './audio/index.js';
 *       const audio = new AudioManager({ volume: 0.8 });   // ctx is created
 *                                                          // suspended (silent)
 *
 *  1) ATTACH THE LISTENER TO THE XR CAMERA (once, right after the camera/rig
 *     exist — in this codebase `camera` is the head, child of the `player` rig):
 *       audio.attachListener(camera);   // listener follows the headset pose
 *
 *  2) RESUME ON A USER GESTURE (WebXR starts the context suspended). Wire BOTH
 *     so audio reliably starts in the headset:
 *       renderer.xr.addEventListener('sessionstart', () => {
 *         audio.start({ ambient: true, warcry: true, music: false });
 *       });
 *       // and as a belt-and-braces fallback, on the first gun-hand trigger:
 *       // inside onSelectStart(GUN_HAND): audio.resume();
 *     (The existing VRButton click is also a gesture; audio.resume() there is fine
 *      too.)  On 'sessionend' you may call audio.stopAmbient() / audio.stopMusic().
 *
 *  3) WEAPON SFX — spatialize at the gun-hand controller (the muzzle):
 *       // weapon.fire() already returns true on a real shot. In updateCombatHud():
 *       const fired = weapon.fire(firingController);
 *       if (fired) {
 *         firingController.getWorldPosition(_v);      // reuse a scratch Vector3
 *         audio.weaponFireAt(weapon.getState().weaponId, _v);
 *       }
 *     RELOAD / DRY-FIRE / SWAP via the weapon's onHaptic hook (you already have it):
 *       onHaptic: (type) => {
 *         ...existing haptics...
 *         gunCtrl?.getWorldPosition(_v);
 *         if (type === 'reloadStart') audio.reloadAt(_v);
 *         else if (type === 'empty')  audio.emptyAt(_v);
 *         else if (type === 'swap')   audio.playWeaponSwitch();   // non-positional UI tick
 *         else if (type === 'reloadEnd') audio.reloadAt(_v);      // optional clack
 *       }
 *     (onReload also works: `onReload: () => { if (weapon.startReload()) audio.reloadAt(_v); }`)
 *
 *  4) ABILITY SFX — off-hand cast (player-centric, non-positional):
 *       onSelectStart(OFF_HAND): { abilities.cast(); audio.castAbility(abilities.getState().id); }
 *       // deny/cast feedback also available via abilities' onHaptic:
 *       //   'cast' → (already covered by castAbility) ; 'deny' → audio.playPurchaseDenied()
 *     Ability ids map automatically: dash, shield, time (Kala), nova (Bhumi),
 *     heal (Sanjivani), ult (Pashupatastra).
 *
 *  5) ENEMY SFX — two options:
 *     (a) ZERO-COUPLING, SPATIAL DEATHS (recommended, main.js-only):
 *           const deaths = audio.createDeathWatcher(enemies.getTargets);
 *           // in animate(): deaths.update();   // emits a positional boom/hit per death
 *     (b) FULL per-faction SFX (hits/roars/explosions/beams): pass `audio` to the
 *         factions. NOTE: src/entities/index.js (entities lane) must forward it —
 *         add `audio` to each faction's opts in createEnemies(). Those ported
 *         calls (this.audio.playHit?.() etc.) then fire NON-positionally. To make
 *         them positional, the entity lane can pass the entity position, e.g.
 *         `this.audio.playHit(this.position)` / `this.audio.playRoar(actor.position)`.
 *
 *  6) MUSIC / SETTINGS:
 *       audio.setMusicIntensity(0..1);    // calm → combat crossfade (e.g. from wave/among)
 *       audio.playBossMusic(); audio.stopBossMusic();
 *       audio.setVolume(0..1); audio.setMuted(true/false); audio.toggleMuted();
 *
 *  PERF NOTES: positional voices are hard-capped (default 14, HRTF) and stolen
 *  round-robin; the synth's own per-sound gates limit polyphony further. No media
 *  decode cost (everything is oscillator/noise synthesis). Listener tracking is
 *  free (THREE updates it during the normal scene matrix-world pass). Switch
 *  `panningModel: 'equalpower'` in the constructor if HRTF ever shows on the
 *  72 Hz frame budget.
 */

export { VRAudioManager, VRAudioManager as AudioManager } from './manager.js';
export { SynthBank } from './synth.js';

import VRAudioManager from './manager.js';
export default VRAudioManager;
