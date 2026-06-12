/**
 * manager.js — VRAudioManager: the WebXR-spatialized audio manager.
 *
 * Wraps the procedural SynthBank (src/audio/synth.js, ported from the flat game)
 * and adds everything WebXR needs:
 *
 *   1. A head-tracked THREE.AudioListener (attach to the XR camera) so the Web
 *      Audio listener follows the headset pose every frame.
 *   2. A POOLED set of THREE.PositionalAudio voices (HRTF panners). Any one-shot
 *      can be spatialized at a world position by briefly re-binding the synth's
 *      `masterGain` to a voice's panner around the (synchronous) play() call —
 *      so enemy/weapon/world sounds come from their real 3D positions, while
 *      music / UI stay non-positional.
 *   3. AudioContext lifecycle for WebXR: the context starts SUSPENDED and must be
 *      RESUMED on a user gesture (Enter VR / first trigger). resume()/start()
 *      handle this, and every play() also opportunistically resumes.
 *   4. A single master mix bus + limiter, mute, and master volume.
 *
 * SIGNAL GRAPH (one limiter for the whole mix):
 *   positional:      synth → panner → posAudio.gain → listener.gain → comp → dest
 *   non-positional:  synth →                           listener.gain → comp → dest
 *   (this.masterGain === listener.gain; positional plays swap it for a panner)
 *
 * VOICE BUDGET: positional voices are hard-capped (default 14) and round-robin
 * stolen when exhausted, so a horde firing/dying in one frame can never spawn an
 * unbounded number of HRTF panners — protecting the 72 Hz budget. The synth's own
 * per-sound concurrency/spacing gates still apply on top.
 *
 * See ./index.js for the full main.js INTEGRATION guide.
 */

import * as THREE from 'three';
import { SynthBank } from './synth.js';

function clamp01(v) { v = +v; if (!(v >= 0)) v = 0; if (v > 1) v = 1; return v; }

const DEFAULTS = {
  volume: 0.8,
  muted: false,
  maxVoices: 14,          // hard cap on simultaneous positional voices (72 Hz budget)
  panningModel: 'HRTF',   // 'HRTF' = best VR immersion; 'equalpower' = cheapest
  distanceModel: 'inverse',
  refDistance: 6,         // metres at which attenuation starts
  rolloffFactor: 0.7,     // how fast it falls off with distance
  maxDistance: 320,       // clamp (world is ~480 half-size; far enemies stay faint)
  voiceHoldMs: 1600,      // how long a voice stays reserved before it can be reused
};

export class VRAudioManager extends SynthBank {
  /**
   * @param {Object} [opts]
   * @param {number}  [opts.volume=0.8]
   * @param {boolean} [opts.muted=false]
   * @param {number}  [opts.maxVoices=14]
   * @param {string}  [opts.panningModel='HRTF']
   * @param {boolean} [opts.eager=true]   create the (suspended) context up-front
   * @param {*}       [opts.THREE]        inject a THREE namespace (tests)
   * @param {Function}[opts.audioContext] () => AudioContext factory (tests)
   */
  constructor(opts = {}) {
    super();
    this._THREE = opts.THREE || THREE;
    this._ctxFactory = typeof opts.audioContext === 'function' ? opts.audioContext : null;
    this._cfg = Object.assign({}, DEFAULTS, opts);
    this._volume = clamp01(this._cfg.volume);
    this._muted = !!this._cfg.muted;

    this.listener = null;       // THREE.AudioListener (attach to XR camera)
    this._voices = [];          // [{ pa: THREE.PositionalAudio, until: number }]
    this._scratch = null;       // THREE.Vector3 scratch
    this._ready = false;
    this._setupFailed = false;

    if (opts.eager !== false) {
      // Create the (suspended) context now so the listener exists for main.js to
      // attach immediately; audio stays silent until resume() on a gesture.
      try { this._ensureSetup(); } catch (e) { /* retried on first gesture */ }
    }
  }

  // ===========================================================================
  // Setup / lifecycle
  // ===========================================================================

  _makeContext() {
    if (this._ctxFactory) { try { return this._ctxFactory(); } catch (e) { return null; } }
    const Ctx = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
    if (!Ctx) return null;
    try { return new Ctx({ latencyHint: 'interactive' }); }
    catch (e) { try { return new Ctx(); } catch (e2) { return null; } }
  }

  _ensureSetup() {
    if (this._ready) return true;
    if (this._setupFailed) return false;
    const T = this._THREE;
    const ctx = this._makeContext();
    if (!ctx) { this._setupFailed = true; return false; }
    try {
      // Share OUR context with THREE so the listener + every panner live in it
      // (a PannerNode spatializes against its own context's listener).
      if (T.AudioContext && typeof T.AudioContext.setContext === 'function') {
        T.AudioContext.setContext(ctx);
      }
      this.listener = new T.AudioListener(); // adopts ctx via AudioContext.getContext()

      // Master limiter on the listener's input gain. listener.gain is wired to
      // ctx.destination by THREE; reroute it through the compressor so BOTH
      // positional and non-positional voices share one master + one limiter.
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10; comp.knee.value = 12; comp.ratio.value = 6;
      comp.attack.value = 0.003; comp.release.value = 0.25;
      try { this.listener.gain.disconnect(); } catch (e) { /* may not be connected in mocks */ }
      this.listener.gain.connect(comp);
      comp.connect(ctx.destination);

      // The synth bank connects every voice to this.masterGain === listener.gain.
      // resume:false — the context must stay SUSPENDED until a user gesture
      // (Enter VR / first trigger); resume()/start() do the actual resuming.
      super.init({ ctx, masterGain: this.listener.gain, compressor: comp, resume: false });

      this.listener.setMasterVolume(this._muted ? 0 : this._volume);

      this._buildVoicePool();
      this._scratch = new T.Vector3();
      this._ready = true;
      return true;
    } catch (e) {
      console.warn('[VRAudioManager] setup failed', e);
      this._setupFailed = true;
      return false;
    }
  }

  _buildVoicePool() {
    const T = this._THREE; const c = this._cfg;
    for (let i = 0; i < c.maxVoices; i++) {
      const pa = new T.PositionalAudio(this.listener);
      const p = pa.panner;
      // Configure the PannerNode directly (works with real THREE + the mock).
      p.distanceModel = c.distanceModel;
      p.refDistance = c.refDistance;
      p.rolloffFactor = c.rolloffFactor;
      p.maxDistance = c.maxDistance;
      try { p.panningModel = c.panningModel; } catch (e) { /* some impls reject */ }
      this._voices.push({ pa, until: 0 });
    }
  }

  // Override SynthBank._ensure so every inherited play() routes through OUR setup
  // and opportunistically resumes a suspended context.
  _ensure() {
    if (!this.ctx) { if (!this._ensureSetup()) return null; }
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /** Attach the head-tracked listener to the XR camera. Call once at setup. */
  attachListener(camera) {
    if (!this._ensureSetup() || !this.listener || !camera) return null;
    if (this.listener.parent && this.listener.parent !== camera) {
      this.listener.parent.remove(this.listener);
    }
    if (this.listener.parent !== camera) camera.add(this.listener);
    return this.listener;
  }

  getListener() { this._ensureSetup(); return this.listener; }

  /** Resume the AudioContext (call on a user gesture: Enter VR / first trigger). */
  resume() {
    if (!this._ensureSetup()) return Promise.resolve(false);
    if (this.ctx.state === 'suspended') {
      return this.ctx.resume().then(() => true).catch(() => false);
    }
    return Promise.resolve(true);
  }

  /**
   * Convenience: resume + bring up the ambient bed (and optionally music).
   * Call from the WebXR 'sessionstart' handler and/or the first trigger.
   * @param {Object} [o]
   * @param {boolean}[o.ambient=true]
   * @param {boolean}[o.music=false]
   * @param {number} [o.musicIntensity=0]
   * @param {boolean}[o.warcry=false]   one-shot battle warcry on entry
   */
  start(o = {}) {
    const ambient = o.ambient !== false;
    return this.resume().then((ok) => {
      if (!ok) return false;
      if (ambient) this.playAmbient();
      if (o.music) this.setMusicIntensity(o.musicIntensity || 0);
      if (o.warcry) this.playWarcry();
      return true;
    });
  }

  // ===========================================================================
  // Volume / mute  (respects a settings toggle, as required for the headset)
  // ===========================================================================

  setVolume(v) {
    this._volume = clamp01(v);
    this._masterVolume = this._volume; // keep the SynthBank field coherent
    if (this.listener && !this._muted) this.listener.setMasterVolume(this._volume);
    return this._volume;
  }
  getVolume() { return this._volume; }

  setMuted(m) {
    this._muted = !!m;
    if (this.listener) this.listener.setMasterVolume(this._muted ? 0 : this._volume);
    return this._muted;
  }
  isMuted() { return this._muted; }
  toggleMuted() { return this.setMuted(!this._muted); }

  // Flat-compat: route the bank's master-volume setter through the VR master.
  setMasterVolume(v) { return this.setVolume(v); }

  // ===========================================================================
  // Spatialization core
  // ===========================================================================

  _now() { return this.ctx ? this.ctx.currentTime : 0; }

  // Reserve a positional voice for `pos`; returns its panner (the synth bus) or
  // null if spatial audio isn't available. Never exceeds maxVoices: steals the
  // longest-reserved voice when the pool is exhausted.
  _acquireVoice(pos) {
    if (!this._ready || !this._voices.length) return null;
    const now = this._now();
    let chosen = null;
    for (let i = 0; i < this._voices.length; i++) {
      if (this._voices[i].until <= now) { chosen = this._voices[i]; break; }
    }
    if (!chosen) {
      chosen = this._voices[0];
      for (let i = 1; i < this._voices.length; i++) {
        if (this._voices[i].until < chosen.until) chosen = this._voices[i];
      }
    }
    chosen.until = now + this._cfg.voiceHoldMs / 1000;
    this._positionVoice(chosen.pa, pos);
    return chosen.pa.getOutput(); // the PannerNode
  }

  _positionVoice(pa, pos) {
    const x = +pos.x || 0;
    const y = (pos.y != null ? +pos.y : 0) || 0;
    const z = +pos.z || 0;
    const p = pa.panner;
    const t = this._now();
    if (p.positionX && typeof p.positionX.setValueAtTime === 'function') {
      try { p.positionX.setValueAtTime(x, t); p.positionY.setValueAtTime(y, t); p.positionZ.setValueAtTime(z, t); return; }
      catch (e) { /* fall through */ }
    }
    if (typeof p.setPosition === 'function') { try { p.setPosition(x, y, z); } catch (e) {} }
  }

  // Run `fn` (a synchronous synth one-shot) either non-positionally (no pos) or
  // routed through a pooled positional voice at `pos`. Backbone of all spatial SFX.
  _spatial(pos, fn) {
    const ctx = this._ensure();
    if (!ctx) return;
    if (!pos) { fn(); return; }
    const panner = this._acquireVoice(pos);
    if (!panner) { fn(); return; } // graceful fallback: play non-positional
    const saved = this.masterGain;
    this.masterGain = panner;
    try { fn(); } finally { this.masterGain = saved; }
  }

  // ===========================================================================
  // Position-aware overrides of the core combat one-shots.
  // Called with NO arg → non-positional (back-compat with ported entities that do
  // `this.audio.playHit?.()`). Called with a Vector3-like → spatialized.
  // ===========================================================================

  playShot(pos)      { this._spatial(pos, () => super.playShot()); }
  playEmpty(pos)     { this._spatial(pos, () => super.playEmpty()); }
  playReload(pos)    { this._spatial(pos, () => super.playReload()); }
  playHit(pos)       { this._spatial(pos, () => super.playHit()); }
  playRoar(pos)      { this._spatial(pos, () => super.playRoar()); }
  playExplosion(pos) { this._spatial(pos, () => super.playExplosion()); }
  playBeam(pos)      { this._spatial(pos, () => super.playBeam()); }

  // ===========================================================================
  // Positional convenience API (what main.js wires combat events to).
  // `pos` is any { x, y, z } (THREE.Vector3 works).
  // ===========================================================================

  /** Weapon fire at a world position (use the gun-hand controller pose). */
  weaponFireAt(weaponId, pos) { this._spatial(pos, () => this._fireSynth(weaponId)); }
  _fireSynth(weaponId) {
    switch (String(weaponId || '').toLowerCase()) {
      case 'chakra':   return super.playChakra();
      case 'trishula': return super.playTrishula();
      case 'gandiva':  return super.playMultishot(3);
      case 'agneya':   return super.playAgneya();
      case 'vajra':    return super.playVajra();
      case 'astra': case 'sharanga': default: return super.playShot();
    }
  }

  reloadAt(pos)    { this.playReload(pos); }
  emptyAt(pos)     { this.playEmpty(pos); }
  enemyHitAt(pos)  { this.playHit(pos); }
  enemyRoarAt(pos) { this.playRoar(pos); }
  enemyBeamAt(pos) { this.playBeam(pos); }
  explosionAt(pos) { this.playExplosion(pos); }
  beamAt(pos)      { this.playBeam(pos); }

  /** Enemy death. kind: 'boss'|'elite'|'ship'|'heavy'|'big' → boom; else a hit. */
  enemyDeathAt(pos, kind) {
    const k = String(kind || '').toLowerCase();
    if (k === 'big' || k === 'boss' || k === 'elite' || k === 'ship' || k === 'heavy' || k === 'bruiser') {
      this.playExplosion(pos);
    } else {
      this.playHit(pos);
    }
  }

  /** Off-hand ability cast (player-centric → non-positional). Pass abilities id. */
  castAbility(id) { this.playAbility(id); }

  /**
   * Generic positional dispatch: playAt('Hit', vec3) or playAt('playRoar', vec3).
   * Routes the SynthBank base method through a positional voice.
   */
  playAt(name, pos, ...args) {
    let key = String(name || '');
    if (!/^play/.test(key)) key = 'play' + key.charAt(0).toUpperCase() + key.slice(1);
    const base = SynthBank.prototype[key];
    if (typeof base !== 'function') { console.warn('[VRAudioManager] unknown synth', key); return; }
    this._spatial(pos, () => base.apply(this, args));
  }

  // ===========================================================================
  // OPTIONAL helper: spatialize enemy DEATHS from main.js with ZERO coupling to
  // entity internals. Pass the enemies' getTargets fn; call .update() each frame.
  // Detects alive→dead transitions on the shared combat target contract
  // ({ position, alive, isBoss/boss/elite }) and emits a positional death SFX.
  // ===========================================================================
  createDeathWatcher(getTargets) {
    const self = this;
    const seen = new Set();     // targets currently known-alive
    const present = new Set();  // reused scratch (no per-frame alloc)
    return {
      update() {
        const list = (typeof getTargets === 'function') ? getTargets() : getTargets;
        present.clear();
        if (list && list.length) {
          for (let i = 0; i < list.length; i++) {
            const t = list[i];
            if (!t) continue;
            present.add(t);
            if (t.alive && t.position) {
              if (!seen.has(t)) seen.add(t);
            } else if (!t.alive && seen.has(t)) {
              const kind = (t.isBoss || t.boss) ? 'boss' : (t.elite ? 'elite' : '');
              if (t.position) self.enemyDeathAt(t.position, kind);
              seen.delete(t);
            }
          }
        }
        // Prune targets that despawned while still alive (avoid unbounded growth).
        for (const t of seen) if (!present.has(t)) seen.delete(t);
      },
      reset() { seen.clear(); present.clear(); },
    };
  }

  // ===========================================================================
  // Introspection (handy for the HUD / a settings panel / the self-test).
  // ===========================================================================
  isReady() { return this._ready; }
  state() { return this.ctx ? this.ctx.state : 'uninitialized'; }
  activeVoiceCount() {
    const now = this._now();
    let n = 0;
    for (let i = 0; i < this._voices.length; i++) if (this._voices[i].until > now) n++;
    return n;
  }
}

export default VRAudioManager;
