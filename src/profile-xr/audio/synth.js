/**
 * synth.js — fully procedural Web Audio synth bank (ported from the flat
 * Kurukshetra FPS: androidx/mahabharat-fps/src/engine/audio.js).
 *
 * Nothing is loaded from disk — every sound is generated from oscillators,
 * noise BufferSources, biquad filters, and gain envelopes, so the VR bundle
 * ships with ZERO audio assets (important for the Quest TWA size budget).
 *
 * VR ADAPTATION
 * -------------
 * This file keeps the proven synth voices verbatim. The ONLY change vs. the
 * flat game is that init() can be handed an EXTERNAL AudioContext + master bus
 * (see manager.js / VRAudioManager): the VR manager owns the AudioContext (it
 * shares it with THREE.AudioListener) and the master limiter, and points
 * `this.masterGain` at the listener's input. Every voice still connects to
 * `this.masterGain`, so the VR manager can transparently SPATIALIZE any one-shot
 * by briefly swapping `this.masterGain` for a THREE.PositionalAudio panner
 * around a synchronous play() call — no per-voice edits required.
 *
 * `this.masterGain` is therefore a RE-BINDABLE bus, never assume it is stable
 * across a single synchronous play() call (it is) but it MAY differ between
 * calls (positional vs non-positional).
 *
 * PUBLIC API (stable — callers depend on these): init, playShot, playEmpty,
 * playReload, playHit, playRoar, playWarcry, playAmbient, stopAmbient,
 * setMasterVolume. Optional additions: playExplosion, playBeam, the astra/
 * ability/progression one-shots, and the dynamic music engine.
 */
export class SynthBank {
  constructor() {
    this.ctx = null;
    this.masterGain = null;
    this._compressor = null;
    this._noiseBuffer = null;
    this._ambient = null;
    this._chargeVoice = null;       // sustained "charging" hum (Brahmastra)
    this._masterVolume = 0.7;

    // Polyphony caps so a horde of hundreds can't blow up / mush the mix.
    this._activeRoars = 0;
    this._maxRoars = 4;
    this._activeShots = 0;
    this._maxShots = 8;
    // Big one-shots: cap concurrency AND a min spacing so a mass wipe / many
    // ships firing can't spam dozens of booms/beams in a single frame.
    this._activeExplosions = 0;
    this._maxExplosions = 4;
    this._lastExplosionT = -1;
    this._activeBeams = 0;
    this._maxBeams = 6;
    this._lastBeamT = -1;

    // --- Additive gameplay-depth state (weapon arsenal, abilities, economy,
    //     objectives, enemy depth, dynamic music). Rate-limiting for every new
    //     one-shot below is handled by the generic _gate() helper keyed by name,
    //     so no extra per-sound counters are needed in the constructor. ---
    this._gates = {};            // { key: { active, last } } concurrency + spacing gates
    this._music = null;          // dynamic music engine state (lazy-built on first use)
    this._musicIntensity = 0;    // 0..1 target intensity (calm -> combat)
    this._bossMusic = false;     // boss layer toggle

    console.log('[SynthBank] ready (lazy init on first user gesture)');
  }

  /**
   * @param {Object} [opts]
   * @param {AudioContext} [opts.ctx]        EXTERNAL context to adopt (VR: shared
   *                                         with THREE.AudioListener). When given,
   *                                         no new context/limiter is created.
   * @param {AudioNode}   [opts.masterGain]  EXTERNAL master bus to connect voices
   *                                         to (VR: the listener's input gain).
   * @param {DynamicsCompressorNode} [opts.compressor]  Optional, for reference.
   */
  init(opts = {}) {
    if (!this.ctx) {
      try {
        if (opts.ctx) {
          // ---- VR / embedded path: adopt the manager's context + master bus.
          this.ctx = opts.ctx;
          this.masterGain = opts.masterGain || this.ctx.createGain();
          this._compressor = opts.compressor || null;
          if (!opts.masterGain) {
            // No external bus given but external ctx was: wire a local master so
            // the bank is still audible standalone.
            this.masterGain.gain.value = this._masterVolume;
            this.masterGain.connect(this.ctx.destination);
          }
        } else {
          // ---- Standalone path (mirrors the flat game): own the whole chain.
          const Ctx = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
          if (!Ctx) return;
          this.ctx = new Ctx();
          this.masterGain = this.ctx.createGain();
          this.masterGain.gain.value = this._masterVolume;

          // Gentle bus limiter: tames stacked combat peaks without obvious pumping.
          try {
            const comp = this.ctx.createDynamicsCompressor();
            comp.threshold.value = -10;
            comp.knee.value = 12;
            comp.ratio.value = 6;
            comp.attack.value = 0.003;
            comp.release.value = 0.25;
            this._compressor = comp;
            this.masterGain.connect(comp);
            comp.connect(this.ctx.destination);
          } catch (e) {
            this._compressor = null;
            this.masterGain.connect(this.ctx.destination);
          }
        }

        this._noiseBuffer = this._makeNoiseBuffer(2.0);
      } catch (e) {
        console.warn('[SynthBank] init failed', e);
        return;
      }
    }
    // The flat game calls init() ON a gesture, so it resumes here. The VR manager
    // owns resume() explicitly (the context must stay suspended until Enter VR /
    // first trigger), so it passes { resume: false }.
    if (opts.resume !== false && this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  _ensure() {
    if (!this.ctx) this.init();
    if (!this.ctx) return null;
    if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  _makeNoiseBuffer(seconds) {
    const sr = this.ctx.sampleRate;
    const len = Math.max(1, Math.floor(sr * seconds));
    const buf = this.ctx.createBuffer(1, len, sr);
    const data = buf.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buf;
  }

  _noise(loop = true) {
    const src = this.ctx.createBufferSource();
    src.buffer = this._noiseBuffer;
    src.loop = loop;
    return src;
  }

  _scheduleCleanup(nodes, ms) {
    setTimeout(() => {
      for (const n of nodes) { try { n.disconnect(); } catch (e) {} }
    }, ms);
  }

  setMasterVolume(v) {
    this._masterVolume = Math.max(0, Math.min(1, +v || 0));
    if (this.masterGain) this.masterGain.gain.value = this._masterVolume;
  }

  // =========================================================================
  // Weapon SFX
  // =========================================================================

  playShot() {
    const ctx = this._ensure();
    if (!ctx) return;
    if (this._activeShots >= this._maxShots) return;
    this._activeShots++;

    const now = ctx.currentTime;
    const vary = 0.92 + Math.random() * 0.16;       // per-shot level
    const pit  = 1 + (Math.random() - 0.5) * 0.16;  // per-shot pitch

    const out = ctx.createGain(); out.gain.value = 0.5 * vary;
    out.connect(this.masterGain);
    const pre = ctx.createGain(); pre.gain.value = 1;
    pre.connect(out);

    // 1) Sharp transient crack (high-passed noise click).
    const click = this._noise(true);
    const cHp = ctx.createBiquadFilter(); cHp.type = 'highpass'; cHp.frequency.value = 1600;
    const cG = ctx.createGain();
    cG.gain.setValueAtTime(0.0001, now);
    cG.gain.exponentialRampToValueAtTime(0.7, now + 0.002);
    cG.gain.exponentialRampToValueAtTime(0.0001, now + 0.035);
    click.connect(cHp); cHp.connect(cG); cG.connect(pre);
    click.start(now); click.stop(now + 0.05);

    // 2) Tonal pitch-swept body — the "astra" zing (detuned saw + square).
    const dur = 0.09;
    const o1 = ctx.createOscillator(); o1.type = 'sawtooth';
    o1.frequency.setValueAtTime(1500 * pit, now);
    o1.frequency.exponentialRampToValueAtTime(170 * pit, now + dur);
    const o2 = ctx.createOscillator(); o2.type = 'square'; o2.detune.value = -10;
    o2.frequency.setValueAtTime(1080 * pit, now);
    o2.frequency.exponentialRampToValueAtTime(150 * pit, now + dur);
    const bG = ctx.createGain();
    bG.gain.setValueAtTime(0.0001, now);
    bG.gain.exponentialRampToValueAtTime(0.45, now + 0.004);
    bG.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const bLp = ctx.createBiquadFilter(); bLp.type = 'lowpass';
    bLp.frequency.setValueAtTime(7200, now);
    bLp.frequency.exponentialRampToValueAtTime(1500, now + dur);
    o1.connect(bG); o2.connect(bG); bG.connect(bLp); bLp.connect(pre);
    o1.start(now); o2.start(now); o1.stop(now + dur + 0.01); o2.stop(now + dur + 0.01);

    // 3) Bright "divine" ring (short high sine).
    const z = ctx.createOscillator(); z.type = 'sine';
    z.frequency.setValueAtTime(3300 * pit, now);
    z.frequency.exponentialRampToValueAtTime(2300 * pit, now + 0.05);
    const zG = ctx.createGain();
    zG.gain.setValueAtTime(0.0001, now);
    zG.gain.exponentialRampToValueAtTime(0.13, now + 0.003);
    zG.gain.exponentialRampToValueAtTime(0.0001, now + 0.055);
    z.connect(zG); zG.connect(pre);
    z.start(now); z.stop(now + 0.06);

    // 4) Short bright tail (small delay-feedback "room").
    const delay = ctx.createDelay(0.4); delay.delayTime.value = 0.07;
    const fb = ctx.createGain(); fb.gain.value = 0.25;
    const wet = ctx.createGain(); wet.gain.value = 0.22;
    pre.connect(delay); delay.connect(fb); fb.connect(delay); delay.connect(wet); wet.connect(out);

    const nodes = [out, pre, click, cHp, cG, o1, o2, bG, bLp, z, zG, delay, fb, wet];
    // Free the polyphony slot as soon as the shot itself is over (not the tail).
    setTimeout(() => { this._activeShots = Math.max(0, this._activeShots - 1); }, 200);
    this._scheduleCleanup(nodes, 650);
  }

  playEmpty() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const dur = 0.025;

    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain);

    // Dry high click.
    const n = this._noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 2600;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, now);
    ng.gain.exponentialRampToValueAtTime(0.3, now + 0.001);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    n.start(now); n.stop(now + 0.04);

    // Tonal tick (firing-pin).
    const o = ctx.createOscillator(); o.type = 'square';
    o.frequency.setValueAtTime(2400, now);
    o.frequency.exponentialRampToValueAtTime(1400, now + 0.012);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, now);
    og.gain.exponentialRampToValueAtTime(0.12, now + 0.001);
    og.gain.exponentialRampToValueAtTime(0.0001, now + 0.02);
    o.connect(og); og.connect(out);
    o.start(now); o.stop(now + 0.03);

    this._scheduleCleanup([out, n, hp, ng, o, og], 160);
  }

  playReload() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    // Multi-stage mechanical sequence: release → mag out → mag seat → charge → bolt.
    this._reloadChunk(now + 0.00,  92,   0.07, 0.16, false);  // magazine release
    this._reloadChunk(now + 0.14,  70,   0.10, 0.24, false);  // magazine out (thunk)
    this._reloadChunk(now + 0.42,  84,   0.11, 0.30, false);  // magazine seated (hard chunk)
    this._reloadChunk(now + 0.60,  2000, 0.12, 0.18, true);   // charging handle (clink)
    this._reloadChunk(now + 0.70,  2700, 0.06, 0.12, true);   // bolt release (ping)
  }

  _reloadChunk(t, freq, dur, vol, metallic) {
    const ctx = this.ctx;
    if (!ctx) return;

    const nodes = [];
    // Noise body (broadband chunk or metallic clink).
    const noise = this._noise(true);
    const filt = ctx.createBiquadFilter();
    filt.type = metallic ? 'bandpass' : 'lowpass';
    filt.frequency.value = metallic ? freq : 1200;
    filt.Q.value = metallic ? 8 : 1.0;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.exponentialRampToValueAtTime(vol, t + 0.003);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    noise.connect(filt); filt.connect(ng); ng.connect(this.masterGain);
    noise.start(t); noise.stop(t + dur + 0.02);
    nodes.push(noise, filt, ng);

    // Tonal component: low thunk body (mechanical) or metallic ping.
    const osc = ctx.createOscillator(); osc.type = 'sine';
    const og = ctx.createGain();
    if (metallic) {
      osc.frequency.setValueAtTime(freq * 1.5, t);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.7, t + dur);
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(vol * 0.6, t + 0.003);
      og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    } else {
      osc.frequency.setValueAtTime(freq * 1.4, t);
      osc.frequency.exponentialRampToValueAtTime(freq * 0.8, t + dur);
      og.gain.setValueAtTime(0.0001, t);
      og.gain.exponentialRampToValueAtTime(vol * 0.85, t + 0.004);
      og.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    }
    osc.connect(og); og.connect(this.masterGain);
    osc.start(t); osc.stop(t + dur + 0.02);
    nodes.push(osc, og);

    const delayMs = ((t - ctx.currentTime) + dur + 0.3) * 1000;
    this._scheduleCleanup(nodes, Math.max(60, delayMs));
  }

  playHit() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const vary = 0.85 + Math.random() * 0.3;

    const out = ctx.createGain(); out.gain.value = 0.6 * vary; out.connect(this.masterGain);

    // 1) Low thud (punch).
    const dur = 0.22;
    const thud = ctx.createOscillator(); thud.type = 'sine';
    thud.frequency.setValueAtTime(230 + Math.random() * 40, now);
    thud.frequency.exponentialRampToValueAtTime(48, now + dur);
    const thudG = ctx.createGain();
    thudG.gain.setValueAtTime(0.0001, now);
    thudG.gain.exponentialRampToValueAtTime(0.5, now + 0.006);
    thudG.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    thud.connect(thudG); thudG.connect(out);
    thud.start(now); thud.stop(now + dur + 0.02);

    // 2) Mid body (meat).
    const body = ctx.createOscillator(); body.type = 'triangle';
    body.frequency.setValueAtTime(150, now);
    body.frequency.exponentialRampToValueAtTime(70, now + 0.12);
    const bodyG = ctx.createGain();
    bodyG.gain.setValueAtTime(0.0001, now);
    bodyG.gain.exponentialRampToValueAtTime(0.25, now + 0.005);
    bodyG.gain.exponentialRampToValueAtTime(0.0001, now + 0.13);
    body.connect(bodyG); bodyG.connect(out);
    body.start(now); body.stop(now + 0.15);

    // 3) Wet splat (low noise burst).
    const splat = this._noise(true);
    const sLp = ctx.createBiquadFilter(); sLp.type = 'lowpass'; sLp.frequency.value = 700 + Math.random() * 300;
    const sG = ctx.createGain();
    sG.gain.setValueAtTime(0.0001, now);
    sG.gain.exponentialRampToValueAtTime(0.3, now + 0.004);
    sG.gain.exponentialRampToValueAtTime(0.0001, now + 0.1);
    splat.connect(sLp); sLp.connect(sG); sG.connect(out);
    splat.start(now); splat.stop(now + 0.12);

    // 4) Short clink (bandpassed noise — armor/bone bite).
    const clink = this._noise(true);
    const cBp = ctx.createBiquadFilter(); cBp.type = 'bandpass';
    cBp.frequency.value = 1800 + Math.random() * 900; cBp.Q.value = 6;
    const ckG = ctx.createGain();
    ckG.gain.setValueAtTime(0.0001, now + 0.004);
    ckG.gain.exponentialRampToValueAtTime(0.14, now + 0.01);
    ckG.gain.exponentialRampToValueAtTime(0.0001, now + 0.06);
    clink.connect(cBp); cBp.connect(ckG); ckG.connect(out);
    clink.start(now); clink.stop(now + 0.08);

    this._scheduleCleanup([out, thud, thudG, body, bodyG, splat, sLp, sG, clink, cBp, ckG], 400);
  }

  // =========================================================================
  // Creature / battlefield SFX
  // =========================================================================

  playRoar() {
    const ctx = this._ensure();
    if (!ctx) return;
    if (this._activeRoars >= this._maxRoars) return;   // keep the ≤4 cap
    this._activeRoars++;

    const now = ctx.currentTime;
    const big = Math.random() < 0.4;                    // some roars are big/low
    const dur = (big ? 0.5 : 0.3) + Math.random() * 0.25;
    const base = (big ? 55 : 80) + Math.random() * 40;

    const out = ctx.createGain(); out.gain.value = 0.45; out.connect(this.masterGain);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(0.5, now + 0.05);
    env.gain.linearRampToValueAtTime(0.4, now + dur * 0.6);
    env.gain.exponentialRampToValueAtTime(0.001, now + dur);
    env.connect(out);

    // Growl (sawtooth) + harmonic (triangle), swept down.
    const g1 = ctx.createOscillator(); g1.type = 'sawtooth';
    g1.frequency.setValueAtTime(base * 1.3, now);
    g1.frequency.exponentialRampToValueAtTime(base * 0.5, now + dur);
    const g2 = ctx.createOscillator(); g2.type = 'triangle';
    g2.frequency.setValueAtTime(base * 1.9, now);
    g2.frequency.exponentialRampToValueAtTime(base * 0.85, now + dur);

    // Slow pitch wobble for an organic snarl.
    const lfo = ctx.createOscillator(); lfo.frequency.value = 4 + Math.random() * 6;
    const lfoG = ctx.createGain(); lfoG.gain.value = base * 0.12;
    lfo.connect(lfoG); lfoG.connect(g1.frequency);

    // Two sweeping formants → beastly, vowel-like timbre.
    const f1 = ctx.createBiquadFilter(); f1.type = 'bandpass'; f1.Q.value = 5;
    f1.frequency.setValueAtTime(big ? 500 : 750, now);
    f1.frequency.exponentialRampToValueAtTime(big ? 220 : 320, now + dur);
    const f2 = ctx.createBiquadFilter(); f2.type = 'bandpass'; f2.Q.value = 8;
    f2.frequency.setValueAtTime(1300, now);
    f2.frequency.exponentialRampToValueAtTime(700, now + dur);
    const f2g = ctx.createGain(); f2g.gain.value = 0.5;
    g1.connect(f1); g2.connect(f1); f1.connect(env);
    g1.connect(f2); g2.connect(f2); f2.connect(f2g); f2g.connect(env);

    // Rasp: amplitude-gnarled band-passed noise.
    const rasp = this._noise(true);
    const raspBp = ctx.createBiquadFilter(); raspBp.type = 'bandpass'; raspBp.frequency.value = 900; raspBp.Q.value = 2;
    const raspBase = ctx.createGain(); raspBase.gain.value = 0.1;
    const raspAm = ctx.createGain(); raspAm.gain.value = 0;
    const raspLfo = ctx.createOscillator(); raspLfo.type = 'square'; raspLfo.frequency.value = 30 + Math.random() * 30;
    const raspLfoG = ctx.createGain(); raspLfoG.gain.value = 0.12;
    raspLfo.connect(raspLfoG); raspLfoG.connect(raspAm.gain);
    rasp.connect(raspBp); raspBp.connect(raspBase); raspBase.connect(env);
    raspBp.connect(raspAm); raspAm.connect(env);

    // Sub octave gives big roars their size.
    let sub = null, subG = null;
    if (big) {
      sub = ctx.createOscillator(); sub.type = 'sine';
      sub.frequency.setValueAtTime(base * 0.5, now);
      sub.frequency.exponentialRampToValueAtTime(base * 0.35, now + dur);
      subG = ctx.createGain(); subG.gain.value = 0.4;
      sub.connect(subG); subG.connect(env);
    }

    g1.start(now); g2.start(now); lfo.start(now); rasp.start(now); raspLfo.start(now);
    const stopT = now + dur + 0.05;
    g1.stop(stopT); g2.stop(stopT); lfo.stop(stopT); rasp.stop(stopT); raspLfo.stop(stopT);
    if (sub) { sub.start(now); sub.stop(stopT); }

    const nodes = [out, env, g1, g2, lfo, lfoG, f1, f2, f2g, rasp, raspBp, raspBase, raspAm, raspLfo, raspLfoG];
    if (sub) nodes.push(sub, subG);
    // Free the cap slot when the roar is audibly done; disconnect a touch later.
    setTimeout(() => { this._activeRoars = Math.max(0, this._activeRoars - 1); }, (dur + 0.1) * 1000);
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  playWarcry() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const dur = 1.6;
    const f = 104 + Math.random() * 12;

    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain);

    // Resonant lowpass opens then settles → brass-like swell.
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 2.5;
    lp.frequency.setValueAtTime(300, now);
    lp.frequency.linearRampToValueAtTime(1600, now + 0.7);
    lp.frequency.linearRampToValueAtTime(900, now + dur);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0, now);
    env.gain.linearRampToValueAtTime(0.45, now + 0.45);     // slow swell
    env.gain.linearRampToValueAtTime(0.4, now + dur * 0.8);
    env.gain.exponentialRampToValueAtTime(0.001, now + dur);
    lp.connect(env); env.connect(out);

    // Shared vibrato modulating every partial's detune.
    const vib = ctx.createOscillator(); vib.frequency.value = 5.5;
    const vibG = ctx.createGain(); vibG.gain.value = 6;
    vib.connect(vibG);

    // Harmonic stack: sub, fundamental, fifth, octave, high partial.
    const partials = [[0.5, 'sine', 0.5], [1, 'sawtooth', 0.5], [1.5, 'sawtooth', 0.28], [2, 'sawtooth', 0.2], [3, 'sine', 0.1]];
    const oscs = [];
    for (const p of partials) {
      const o = ctx.createOscillator(); o.type = p[1]; o.frequency.value = f * p[0];
      vibG.connect(o.detune);
      const og = ctx.createGain(); og.gain.value = p[2];
      o.connect(og); og.connect(lp);
      oscs.push(o, og);
    }
    // Chorus: a second slightly detuned fundamental for an "army of horns" body.
    const ch = ctx.createOscillator(); ch.type = 'sawtooth'; ch.frequency.value = f; ch.detune.value = 9;
    const chG = ctx.createGain(); chG.gain.value = 0.4;
    vibG.connect(ch.detune);
    ch.connect(chG); chG.connect(lp);
    oscs.push(ch, chG);

    // Breathy attack noise.
    const breath = this._noise(true);
    const bHp = ctx.createBiquadFilter(); bHp.type = 'highpass'; bHp.frequency.value = 600;
    const bG = ctx.createGain();
    bG.gain.setValueAtTime(0.0001, now);
    bG.gain.exponentialRampToValueAtTime(0.08, now + 0.08);
    bG.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
    breath.connect(bHp); bHp.connect(bG); bG.connect(out);
    breath.start(now); breath.stop(now + 0.55);

    vib.start(now);
    for (let i = 0; i < oscs.length; i += 2) oscs[i].start(now);
    const stopT = now + dur + 0.05;
    vib.stop(stopT);
    for (let i = 0; i < oscs.length; i += 2) oscs[i].stop(stopT);

    const nodes = [out, lp, env, vib, vibG, breath, bHp, bG].concat(oscs);
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // =========================================================================
  // Optional one-shots (additive — coordinator may or may not wire these).
  //   weapon.fire could call audio.playExplosion?.() / ships audio.playBeam?.()
  // =========================================================================

  playExplosion() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    // Rate-limit: concurrency cap + min spacing (mass wipes stay punchy, not noisy).
    if (this._activeExplosions >= this._maxExplosions) return;
    if (now - this._lastExplosionT < 0.06) return;
    this._lastExplosionT = now;
    this._activeExplosions++;
    setTimeout(() => { this._activeExplosions = Math.max(0, this._activeExplosions - 1); }, 700);
    const dur = 0.9;

    const out = ctx.createGain(); out.gain.value = 0.7; out.connect(this.masterGain);

    const sub = ctx.createOscillator(); sub.type = 'sine';
    sub.frequency.setValueAtTime(90, now);
    sub.frequency.exponentialRampToValueAtTime(28, now + 0.5);
    const subG = ctx.createGain();
    subG.gain.setValueAtTime(0.0001, now);
    subG.gain.exponentialRampToValueAtTime(0.8, now + 0.01);
    subG.gain.exponentialRampToValueAtTime(0.0001, now + 0.7);
    sub.connect(subG); subG.connect(out);

    const n = this._noise(true);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass';
    lp.frequency.setValueAtTime(2500, now);
    lp.frequency.exponentialRampToValueAtTime(150, now + dur);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, now);
    ng.gain.exponentialRampToValueAtTime(0.6, now + 0.01);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    n.connect(lp); lp.connect(ng); ng.connect(out);

    const cr = this._noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 2000;
    const crg = ctx.createGain();
    crg.gain.setValueAtTime(0.0001, now);
    crg.gain.exponentialRampToValueAtTime(0.3, now + 0.005);
    crg.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    cr.connect(hp); hp.connect(crg); crg.connect(out);

    sub.start(now); sub.stop(now + 0.75);
    n.start(now); n.stop(now + dur + 0.02);
    cr.start(now); cr.stop(now + 0.25);

    this._scheduleCleanup([out, sub, subG, n, lp, ng, cr, hp, crg], (dur + 0.3) * 1000);
  }

  playBeam() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    // Rate-limit: concurrency cap + min spacing (many ships firing stays readable).
    if (this._activeBeams >= this._maxBeams) return;
    if (now - this._lastBeamT < 0.04) return;
    this._lastBeamT = now;
    this._activeBeams++;
    setTimeout(() => { this._activeBeams = Math.max(0, this._activeBeams - 1); }, 220);
    const dur = 0.18;

    const out = ctx.createGain(); out.gain.value = 0.4; out.connect(this.masterGain);
    const o = ctx.createOscillator(); o.type = 'square';
    o.frequency.setValueAtTime(1400, now);
    o.frequency.exponentialRampToValueAtTime(300, now + dur);
    const o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.detune.value = 15;
    o2.frequency.setValueAtTime(2100, now);
    o2.frequency.exponentialRampToValueAtTime(450, now + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.35, now + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1200; bp.Q.value = 3;
    o.connect(g); o2.connect(g); g.connect(bp); bp.connect(out);
    o.start(now); o2.start(now);
    o.stop(now + dur + 0.02); o2.stop(now + dur + 0.02);

    this._scheduleCleanup([out, o, o2, g, bp], (dur + 0.2) * 1000);
  }

  // Rising "charge-up" hum for the Brahmastra (sustained; ramps pitch + level).
  // Idempotent-ish: a second start replaces the first. Stop with stopChargeSound.
  startChargeSound() {
    const ctx = this._ensure();
    if (!ctx) return;
    this.stopChargeSound();
    const now = ctx.currentTime;
    const ramp = 1.4;

    const o = ctx.createOscillator(); o.type = 'sawtooth';
    o.frequency.setValueAtTime(160, now);
    o.frequency.exponentialRampToValueAtTime(900, now + ramp);
    const o2 = ctx.createOscillator(); o2.type = 'sine';
    o2.frequency.setValueAtTime(320, now);
    o2.frequency.exponentialRampToValueAtTime(1900, now + ramp);
    const lfo = ctx.createOscillator(); lfo.frequency.value = 14;
    const lfoG = ctx.createGain(); lfoG.gain.value = 28;
    lfo.connect(lfoG); lfoG.connect(o.frequency);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 4;
    lp.frequency.setValueAtTime(600, now);
    lp.frequency.exponentialRampToValueAtTime(3200, now + ramp);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(0.16, now + ramp);
    o.connect(g); o2.connect(g); g.connect(lp); lp.connect(this.masterGain);
    o.start(now); o2.start(now); lfo.start(now);

    this._chargeVoice = { nodes: [o, o2, lfo, lfoG, lp, g], gain: g, oscs: [o, o2, lfo] };
  }

  stopChargeSound() {
    const v = this._chargeVoice;
    if (!v) return;
    this._chargeVoice = null;
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    try { v.gain.gain.cancelScheduledValues(now); v.gain.gain.setTargetAtTime(0.0001, now, 0.03); } catch (e) {}
    try { for (const o of v.oscs) o.stop(now + 0.15); } catch (e) {}
    setTimeout(() => { for (const n of v.nodes) { try { n.disconnect(); } catch (e) {} } }, 220);
  }

  // Brief two-tick "clack-click" for cycling the weapon fire mode.
  playModeSwitch() {
    const ctx = this._ensure();
    if (!ctx) return;
    const now = ctx.currentTime;
    const out = ctx.createGain(); out.gain.value = 0.4; out.connect(this.masterGain);
    const nodes = [out];
    const tick = (t, f1, f2) => {
      const o = ctx.createOscillator(); o.type = 'square';
      o.frequency.setValueAtTime(f1, t);
      o.frequency.exponentialRampToValueAtTime(f2, t + 0.04);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.25, t + 0.003);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
      o.connect(g); g.connect(out); o.start(t); o.stop(t + 0.06);
      nodes.push(o, g);
    };
    tick(now, 700, 1150);
    tick(now + 0.06, 1100, 1700);
    this._scheduleCleanup(nodes, 220);
  }

  // =========================================================================
  // Ambient battlefield bed (idempotent)
  // =========================================================================

  playAmbient() {
    const ctx = this._ensure();
    if (!ctx) return;
    if (this._ambient) return;          // idempotent

    // --- Airy wind (breathing band-passed noise) ---
    const wind = this._noise(true);
    const windHp = ctx.createBiquadFilter(); windHp.type = 'highpass'; windHp.frequency.value = 90;
    const windLp = ctx.createBiquadFilter(); windLp.type = 'lowpass'; windLp.frequency.value = 700;
    const windGain = ctx.createGain(); windGain.gain.value = 0.06;
    const windLfo = ctx.createOscillator(); windLfo.frequency.value = 0.22;
    const windLfoG = ctx.createGain(); windLfoG.gain.value = 260;
    windLfo.connect(windLfoG); windLfoG.connect(windLp.frequency);
    wind.connect(windHp); windHp.connect(windLp); windLp.connect(windGain); windGain.connect(this.masterGain);

    // --- Low rumble (dust/earth) ---
    const rumble = this._noise(true);
    const rumbleLp = ctx.createBiquadFilter(); rumbleLp.type = 'lowpass'; rumbleLp.frequency.value = 120;
    const rumbleGain = ctx.createGain(); rumbleGain.gain.value = 0.05;
    rumble.connect(rumbleLp); rumbleLp.connect(rumbleGain); rumbleGain.connect(this.masterGain);

    // --- Tonal drone (open fifth, gently beating) ---
    const drone = ctx.createOscillator(); drone.type = 'sine'; drone.frequency.value = 55;
    const drone2 = ctx.createOscillator(); drone2.type = 'sine'; drone2.frequency.value = 82.5;
    const drone3 = ctx.createOscillator(); drone3.type = 'sine'; drone3.frequency.value = 55.4; // beats vs drone
    const droneGain = ctx.createGain(); droneGain.gain.value = 0.022;
    drone.connect(droneGain); drone2.connect(droneGain); drone3.connect(droneGain);
    droneGain.connect(this.masterGain);

    wind.start(); rumble.start(); drone.start(); drone2.start(); drone3.start(); windLfo.start();

    this._ambient = {
      nodes:   [wind, rumble, drone, drone2, drone3, windLfo],
      gains:   [windGain, rumbleGain, droneGain, windLfoG],
      filters: [windHp, windLp, rumbleLp],
      timer:   null,
    };

    // Sparse, distant, low-level events so the field sounds alive (modest CPU).
    this._ambient.timer = setInterval(() => {
      if (!this._ambient || !this.ctx) return;
      const r = Math.random();
      if (r < 0.4)      this._ambDistant('boom');
      else if (r < 0.7) this._ambDistant('roar');
      else if (r < 0.9) this._ambDistant('clash');
      else              this._ambDistant('warcry');
    }, 2600);
  }

  _ambDistant(kind) {
    const ctx = this.ctx;
    if (!ctx || !this._ambient) return;
    const now = ctx.currentTime;

    const out = ctx.createGain(); out.connect(this.masterGain);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 900; // distance muffle
    lp.connect(out);
    const nodes = [out, lp];
    let life = 0.9;

    if (kind === 'boom') {
      out.gain.value = 0.12;
      const o = ctx.createOscillator(); o.type = 'sine';
      o.frequency.setValueAtTime(70, now); o.frequency.exponentialRampToValueAtTime(34, now + 0.6);
      const g = ctx.createGain();
      g.gain.setValueAtTime(0.0001, now); g.gain.exponentialRampToValueAtTime(1, now + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, now + 0.7);
      const n = this._noise(true);
      const nlp = ctx.createBiquadFilter(); nlp.type = 'lowpass'; nlp.frequency.value = 200;
      const ng = ctx.createGain();
      ng.gain.setValueAtTime(0.0001, now); ng.gain.exponentialRampToValueAtTime(0.5, now + 0.02); ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.5);
      o.connect(g); g.connect(lp); n.connect(nlp); nlp.connect(ng); ng.connect(lp);
      o.start(now); o.stop(now + 0.75); n.start(now); n.stop(now + 0.55);
      nodes.push(o, g, n, nlp, ng);
    } else if (kind === 'roar') {
      out.gain.value = 0.1; lp.frequency.value = 700;
      const base = 60 + Math.random() * 30; life = 0.5 + Math.random() * 0.3;
      const o = ctx.createOscillator(); o.type = 'sawtooth';
      o.frequency.setValueAtTime(base * 1.2, now); o.frequency.exponentialRampToValueAtTime(base * 0.6, now + life);
      const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 400; bp.Q.value = 4;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(1, now + 0.08); g.gain.exponentialRampToValueAtTime(0.001, now + life);
      o.connect(bp); bp.connect(g); g.connect(lp);
      o.start(now); o.stop(now + life + 0.05); nodes.push(o, bp, g);
    } else if (kind === 'clash') {
      out.gain.value = 0.1; lp.frequency.value = 3200; life = 0.35;
      for (let k = 0; k < 2; k++) {
        const t = now + k * 0.06;
        const n = this._noise(true);
        const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 2200 + Math.random() * 1500; bp.Q.value = 10;
        const g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(1, t + 0.003); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
        n.connect(bp); bp.connect(g); g.connect(lp);
        n.start(t); n.stop(t + 0.14); nodes.push(n, bp, g);
      }
    } else { // faint warcry
      out.gain.value = 0.07; lp.frequency.value = 600; life = 1.0;
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 100;
      const o2 = ctx.createOscillator(); o2.type = 'sawtooth'; o2.frequency.value = 150;
      const g = ctx.createGain();
      g.gain.setValueAtTime(0, now); g.gain.linearRampToValueAtTime(1, now + 0.3); g.gain.exponentialRampToValueAtTime(0.001, now + life);
      o.connect(g); o2.connect(g); g.connect(lp);
      o.start(now); o2.start(now); o.stop(now + life + 0.05); o2.stop(now + life + 0.05);
      nodes.push(o, o2, g);
    }

    this._scheduleCleanup(nodes, (life + 0.3) * 1000);
  }

  stopAmbient() {
    if (!this._ambient) return;
    const a = this._ambient;
    this._ambient = null;
    if (a.timer) { clearInterval(a.timer); a.timer = null; }
    try { for (const n of a.nodes) n.stop(); } catch (e) {}
    setTimeout(() => {
      try {
        for (const n of a.nodes)   n.disconnect();
        for (const g of a.gains)   g.disconnect();
        for (const f of a.filters) f.disconnect();
      } catch (e) {}
    }, 120);
  }

  // =========================================================================
  // Additive gameplay-depth shared helpers
  //
  // Every new method below is:
  //   * safe before init()  — they all start with this._ensure() and bail on null
  //   * rate-/polyphony-limited — via _gate(key, max, spacing, holdMs)
  //   * leak-free — all created nodes are pushed into a local array and handed to
  //     _scheduleCleanup(), which disconnect()s them after the voice has finished
  //   * master-volume respecting — they connect only to this.masterGain, which
  //     feeds the existing compressor/limiter -> destination chain
  // =========================================================================

  // Generic concurrency + min-spacing gate, lazily keyed by sound name. Returns
  // true (and reserves a slot for holdMs) when a play is allowed, false when the
  // sound is currently rate-limited. Mirrors the explicit _active*/_last* fields
  // the original one-shots use, but keeps the new (large) API tidy.
  _gate(key, max, spacing, holdMs) {
    const ctx = this.ctx;
    const now = ctx ? ctx.currentTime
      : (typeof performance !== 'undefined' && performance.now ? performance.now() / 1000 : Date.now() / 1000);
    if (!this._gates) this._gates = {};
    let g = this._gates[key];
    if (!g) g = this._gates[key] = { active: 0, last: -1e9 };
    if (g.active >= max) return false;
    if (spacing > 0 && (now - g.last) < spacing) return false;
    g.active++;
    g.last = now;
    const hold = Math.max(20, holdMs || 120);
    setTimeout(() => { g.active = Math.max(0, g.active - 1); }, hold);
    return true;
  }

  // Single enveloped oscillator "blip" — building block for melodic stings
  // (level-up, coins, jingles). Pushes its nodes into `nodes` for cleanup.
  _blip(t, freq, dur, peak, type = 'sine', dest = null, nodes = null) {
    const ctx = this.ctx; if (!ctx) return null;
    const o = ctx.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(Math.max(1, freq), t);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), t + Math.min(0.02, dur * 0.3));
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(dest || this.masterGain);
    o.start(t); o.stop(t + dur + 0.02);
    if (nodes) nodes.push(o, g);
    return [o, g];
  }

  // Pitch-swept oscillator voice (the workhorse for zings/whooshes/booms).
  _sweepTone(t, opts) {
    const ctx = this.ctx; if (!ctx) return null;
    const o = ctx.createOscillator();
    o.type = opts.type || 'sine';
    o.detune.value = opts.detune || 0;
    o.frequency.setValueAtTime(Math.max(1, opts.f0), t);
    if (opts.f1 != null) {
      if (opts.curve === 'lin') o.frequency.linearRampToValueAtTime(Math.max(0, opts.f1), t + opts.dur);
      else o.frequency.exponentialRampToValueAtTime(Math.max(1, opts.f1), t + opts.dur);
    }
    const g = ctx.createGain();
    const peak = Math.max(0.0002, opts.peak == null ? 0.3 : opts.peak);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + (opts.attack || 0.005));
    g.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
    o.connect(g); g.connect(opts.dest || this.masterGain);
    o.start(t); o.stop(t + opts.dur + 0.03);
    if (opts.nodes) opts.nodes.push(o, g);
    return { o, g };
  }

  // Filtered noise burst (impacts, whooshes, crackle, sparkle).
  _noiseBurst(t, opts) {
    const ctx = this.ctx; if (!ctx) return null;
    const n = this._noise(true);
    const f = ctx.createBiquadFilter();
    f.type = opts.filter || 'bandpass';
    f.frequency.setValueAtTime(Math.max(1, opts.freq), t);
    if (opts.freqEnd != null) f.frequency.exponentialRampToValueAtTime(Math.max(1, opts.freqEnd), t + opts.dur);
    f.Q.value = opts.q == null ? 4 : opts.q;
    const g = ctx.createGain();
    const peak = Math.max(0.0002, opts.peak == null ? 0.3 : opts.peak);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(peak, t + (opts.attack || 0.004));
    g.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
    n.connect(f); f.connect(g); g.connect(opts.dest || this.masterGain);
    n.start(t); n.stop(t + opts.dur + 0.03);
    if (opts.nodes) opts.nodes.push(n, f, g);
    return [n, f, g];
  }

  // =========================================================================
  // Weapon arsenal SFX (new astras)
  // =========================================================================

  // Sudarshana Chakra — a spinning discus: whirring blade chop that spins up,
  // then a doppler tail as it flies off, capped with a metallic launch zing.
  playChakra() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('chakra', 4, 0.05, 500)) return;
    const now = ctx.currentTime;
    const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);

    const dur = 0.42;
    const spin = ctx.createOscillator(); spin.type = 'sawtooth';
    spin.frequency.setValueAtTime(360, now);
    spin.frequency.exponentialRampToValueAtTime(820, now + 0.18);
    spin.frequency.exponentialRampToValueAtTime(300, now + dur);   // doppler away
    const spinBp = ctx.createBiquadFilter(); spinBp.type = 'bandpass'; spinBp.frequency.value = 1600; spinBp.Q.value = 2.2;
    const spinAmp = ctx.createGain();
    spinAmp.gain.setValueAtTime(0.0001, now);
    spinAmp.gain.exponentialRampToValueAtTime(0.3, now + 0.03);
    spinAmp.gain.setValueAtTime(0.3, now + dur * 0.6);
    spinAmp.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    // Blade-chop tremolo accelerating with the spin.
    const chop = ctx.createOscillator(); chop.type = 'square';
    chop.frequency.setValueAtTime(48, now);
    chop.frequency.exponentialRampToValueAtTime(120, now + 0.18);
    const chopG = ctx.createGain(); chopG.gain.value = 0.26;
    chop.connect(chopG); chopG.connect(spinAmp.gain);
    spin.connect(spinBp); spinBp.connect(spinAmp); spinAmp.connect(out);
    spin.start(now); spin.stop(now + dur + 0.03);
    chop.start(now); chop.stop(now + dur + 0.03);
    nodes.push(spin, spinBp, spinAmp, chop, chopG);

    this._sweepTone(now, { type: 'square', f0: 2600, f1: 3400, dur: 0.12, peak: 0.12, dest: out, nodes });
    this._noiseBurst(now, { filter: 'bandpass', freq: 4200, q: 9, dur: 0.1, peak: 0.18, dest: out, nodes });

    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // One arrow: string twang + release click + flight whoosh. Shared by the
  // single bow shot and the multishot fan.
  _arrow(t, pitchMul, out, nodes) {
    const ctx = this.ctx; if (!ctx) return;
    const o = ctx.createOscillator(); o.type = 'triangle';
    o.frequency.setValueAtTime(420 * pitchMul, t);
    o.frequency.exponentialRampToValueAtTime(180 * pitchMul, t + 0.12);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t);
    og.gain.exponentialRampToValueAtTime(0.3, t + 0.004);
    og.gain.exponentialRampToValueAtTime(0.0001, t + 0.14);
    o.connect(og); og.connect(out); o.start(t); o.stop(t + 0.16);

    const o2 = ctx.createOscillator(); o2.type = 'square';
    o2.frequency.setValueAtTime(1200 * pitchMul, t);
    o2.frequency.exponentialRampToValueAtTime(700 * pitchMul, t + 0.05);
    const o2g = ctx.createGain();
    o2g.gain.setValueAtTime(0.0001, t);
    o2g.gain.exponentialRampToValueAtTime(0.1, t + 0.003);
    o2g.gain.exponentialRampToValueAtTime(0.0001, t + 0.06);
    o2.connect(o2g); o2g.connect(out); o2.start(t); o2.stop(t + 0.07);

    this._noiseBurst(t + 0.01, { filter: 'bandpass', freq: 900, freqEnd: 3000, q: 1.4, dur: 0.22, peak: 0.12, dest: out, nodes });
    nodes.push(o, og, o2, o2g);
  }

  playBowShot() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('bow', 6, 0.03, 250)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._arrow(now, 1 + (Math.random() - 0.5) * 0.12, out, nodes);
    this._scheduleCleanup(nodes, 400);
  }

  // Multishot fan: a few staggered, slightly pitch-spread arrows.
  playMultishot(count = 3) {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('multishot', 3, 0.08, 450)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.42; out.connect(this.masterGain); nodes.push(out);
    const n = Math.max(2, Math.min(5, (count | 0) || 3));
    for (let k = 0; k < n; k++) {
      this._arrow(now + k * 0.045, 0.9 + k * 0.08 + Math.random() * 0.05, out, nodes);
    }
    this._scheduleCleanup(nodes, (n * 0.05 + 0.4) * 1000);
  }

  // Shared fire body for flame weapons: a "whoomp" of lowpassed noise opening
  // then closing, a low roar undertone, and a handful of high crackle bursts.
  _fire(opts) {
    const ctx = this.ctx; if (!ctx) return;
    const dest = opts.dest; const nodes = opts.nodes; const big = !!opts.big;
    const now = ctx.currentTime;
    const dur = big ? 0.85 : 0.5;

    const body = this._noise(true);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass';
    lp.frequency.setValueAtTime(300, now);
    lp.frequency.exponentialRampToValueAtTime(big ? 2600 : 1800, now + 0.08);
    lp.frequency.exponentialRampToValueAtTime(220, now + dur);
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.0001, now);
    bg.gain.exponentialRampToValueAtTime(big ? 0.6 : 0.42, now + 0.05);
    bg.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    body.connect(lp); lp.connect(bg); bg.connect(dest);
    body.start(now); body.stop(now + dur + 0.03);
    nodes.push(body, lp, bg);

    const roar = ctx.createOscillator(); roar.type = 'sawtooth';
    roar.frequency.setValueAtTime(90, now);
    roar.frequency.exponentialRampToValueAtTime(50, now + dur);
    const rlp = ctx.createBiquadFilter(); rlp.type = 'lowpass'; rlp.frequency.value = 400;
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0.0001, now);
    rg.gain.exponentialRampToValueAtTime(big ? 0.3 : 0.2, now + 0.06);
    rg.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    roar.connect(rlp); rlp.connect(rg); rg.connect(dest);
    roar.start(now); roar.stop(now + dur + 0.03);
    nodes.push(roar, rlp, rg);

    const crackles = big ? 5 : 3;
    for (let k = 0; k < crackles; k++) {
      const t = now + 0.02 + Math.random() * dur * 0.7;
      this._noiseBurst(t, { filter: 'highpass', freq: 3000 + Math.random() * 2000, q: 1, dur: 0.05 + Math.random() * 0.05, peak: 0.1, dest, nodes });
    }
  }

  playFlame() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('flame', 4, 0.05, 650)) return;
    const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._fire({ big: false, dest: out, nodes });
    this._scheduleCleanup(nodes, 900);
  }

  // Agneyastra — the big fireball: a larger fire body plus an ignition whoosh
  // and a low boom tail on launch.
  playAgneya() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('agneya', 3, 0.12, 1100)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.6; out.connect(this.masterGain); nodes.push(out);
    this._fire({ big: true, dest: out, nodes });
    this._noiseBurst(now, { filter: 'bandpass', freq: 1200, freqEnd: 400, q: 0.8, dur: 0.3, peak: 0.3, dest: out, nodes });
    this._sweepTone(now, { type: 'sine', f0: 140, f1: 60, dur: 0.5, peak: 0.4, dest: out, nodes });
    this._scheduleCleanup(nodes, 1200);
  }

  // Vajra — Indra's thunderbolt / chain lightning: thunder crack + sub thump,
  // a sizzling electric arc (gated band-passed noise sweeping down), and a few
  // quick "hop" zaps suggesting the bolt chaining between targets.
  playVajra() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('vajra', 4, 0.05, 600)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);

    this._noiseBurst(now, { filter: 'lowpass', freq: 2200, freqEnd: 200, q: 0.7, dur: 0.35, peak: 0.5, dest: out, nodes });
    this._sweepTone(now, { type: 'sine', f0: 120, f1: 40, dur: 0.3, peak: 0.45, dest: out, nodes });

    const dur = 0.4;
    const arc = this._noise(true);
    const abp = ctx.createBiquadFilter(); abp.type = 'bandpass'; abp.Q.value = 6;
    abp.frequency.setValueAtTime(5000, now);
    abp.frequency.exponentialRampToValueAtTime(1800, now + dur);
    const aAmp = ctx.createGain();
    aAmp.gain.setValueAtTime(0.0001, now);
    aAmp.gain.exponentialRampToValueAtTime(0.16, now + 0.01);
    aAmp.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const gate = ctx.createOscillator(); gate.type = 'square';
    gate.frequency.setValueAtTime(70, now);
    gate.frequency.exponentialRampToValueAtTime(180, now + dur);
    const gateG = ctx.createGain(); gateG.gain.value = 0.12;
    gate.connect(gateG); gateG.connect(aAmp.gain);
    arc.connect(abp); abp.connect(aAmp); aAmp.connect(out);
    arc.start(now); arc.stop(now + dur + 0.03);
    gate.start(now); gate.stop(now + dur + 0.03);
    nodes.push(arc, abp, aAmp, gate, gateG);

    const hops = 3 + (Math.random() * 2 | 0);
    for (let k = 0; k < hops; k++) {
      this._sweepTone(now + 0.04 + k * 0.06, {
        type: 'square', f0: 2600 - k * 250 + Math.random() * 200, f1: 1400,
        dur: 0.05, peak: 0.12 * (1 - k * 0.15), dest: out, nodes,
      });
    }
    this._scheduleCleanup(nodes, (dur + 0.4) * 1000);
  }

  // Shared throw for spear/trident: an air-cutting whoosh (with doppler away),
  // a heft thump, and one metallic "shing" per prong.
  _spearThrow(t, opts) {
    const ctx = this.ctx; if (!ctx) return;
    const dest = opts.dest; const nodes = opts.nodes; const prongs = opts.prongs || 1;
    this._noiseBurst(t, { filter: 'bandpass', freq: 700, freqEnd: 2600, q: 1.6, dur: 0.28, peak: 0.16, dest, nodes });
    this._noiseBurst(t + 0.12, { filter: 'bandpass', freq: 2600, freqEnd: 500, q: 1.6, dur: 0.2, peak: 0.1, dest, nodes });
    for (let k = 0; k < prongs; k++) {
      const tk = t + k * 0.02;
      this._sweepTone(tk, { type: 'square', f0: 3000 + k * 400, f1: 2000 + k * 300, dur: 0.12, peak: 0.12, dest, nodes });
      this._noiseBurst(tk, { filter: 'bandpass', freq: 4200 + k * 600, q: 11, dur: 0.12, peak: 0.12, dest, nodes });
    }
    this._sweepTone(t, { type: 'sine', f0: 160, f1: 70, dur: 0.18, peak: 0.22, dest, nodes });
  }

  playSpear() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('spear', 5, 0.04, 400)) return;
    const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._spearThrow(ctx.currentTime, { dest: out, nodes, prongs: 1 });
    this._scheduleCleanup(nodes, 600);
  }

  // Trishula — Shiva's trident: a heavier throw with three prongs and a divine
  // charge shimmer.
  playTrishula() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('trishula', 3, 0.1, 600)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.6; out.connect(this.masterGain); nodes.push(out);
    this._spearThrow(now, { dest: out, nodes, prongs: 3 });
    this._sweepTone(now, { type: 'sine', f0: 1200, f1: 2400, dur: 0.3, peak: 0.1, dest: out, nodes });
    this._scheduleCleanup(nodes, 800);
  }

  // Swapping the active astra: two mechanical clacks + a short rising "ready"
  // confirm. Distinct from the existing playModeSwitch (fire-mode toggle).
  playWeaponSwitch() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('wswitch', 3, 0.06, 300)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.45; out.connect(this.masterGain); nodes.push(out);
    this._noiseBurst(now, { filter: 'bandpass', freq: 1500, q: 3, dur: 0.05, peak: 0.2, dest: out, nodes });
    this._noiseBurst(now + 0.05, { filter: 'bandpass', freq: 2400, q: 4, dur: 0.04, peak: 0.16, dest: out, nodes });
    this._sweepTone(now + 0.06, { type: 'square', f0: 600, f1: 1100, dur: 0.12, peak: 0.14, dest: out, nodes });
    this._sweepTone(now + 0.06, { type: 'sine', f0: 1200, f1: 2200, dur: 0.12, peak: 0.08, dest: out, nodes });
    this._scheduleCleanup(nodes, 350);
  }

  // =========================================================================
  // Ability SFX
  // =========================================================================

  // Dispatcher: callers can use audio.playAbility?.('dash'|'shield'|'timeSlow'|
  // 'shockwave'|'heal'|'ultimate'|...) or the per-ability methods directly.
  playAbility(id) {
    const key = String(id == null ? '' : id).toLowerCase().replace(/[\s_\-]/g, '');
    switch (key) {
      case 'dash': case 'blink': case 'sprint':            return this.playDash();
      case 'shield': case 'barrier': case 'guard':         return this.playShield();
      case 'time': case 'kala': case 'timeslow': case 'slow': case 'bullettime': case 'slowmo': return this.playTimeSlow();
      case 'timeresume': case 'resume': case 'unslow':     return this.playTimeResume();
      case 'shockwave': case 'push': case 'nova': case 'stomp': return this.playShockwave();
      case 'heal': case 'healsurge': case 'regen': case 'lifesurge': return this.playHealSurge();
      case 'ultimate': case 'ult': case 'super':           return this.playUltimate();
      default:                                             return this.playAbilityGeneric();
    }
  }

  // Generic "magic activate" used when an ability id isn't specifically mapped.
  playAbilityGeneric() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('abilitygen', 4, 0.05, 500)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._sweepTone(now, { type: 'sawtooth', f0: 300, f1: 1200, dur: 0.25, peak: 0.18, dest: out, nodes });
    this._sweepTone(now, { type: 'sine', f0: 900, f1: 1800, dur: 0.3, peak: 0.1, dest: out, nodes });
    this._noiseBurst(now, { filter: 'bandpass', freq: 2000, freqEnd: 4500, q: 2, dur: 0.25, peak: 0.08, dest: out, nodes });
    this._scheduleCleanup(nodes, 450);
  }

  playDash() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('dash', 4, 0.05, 350)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._noiseBurst(now, { filter: 'bandpass', freq: 500, freqEnd: 3200, q: 1.2, dur: 0.22, peak: 0.22, dest: out, nodes });
    this._sweepTone(now, { type: 'sawtooth', f0: 200, f1: 900, dur: 0.2, peak: 0.12, dest: out, nodes });
    this._noiseBurst(now + 0.12, { filter: 'bandpass', freq: 3000, freqEnd: 800, q: 1.4, dur: 0.16, peak: 0.1, dest: out, nodes });
    this._scheduleCleanup(nodes, 450);
  }

  // Shield up: a bright rising shimmer chord plus a resonant "dome" ring.
  playShield() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('shield', 3, 0.08, 700)) return;
    const now = ctx.currentTime; const dur = 0.6; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.3, now + 0.12);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    env.connect(out); nodes.push(env);
    for (const [f, lvl] of [[440, 0.4], [660, 0.3], [880, 0.22], [1320, 0.12]]) {
      const o = ctx.createOscillator(); o.type = 'sine';
      o.frequency.setValueAtTime(f * 0.8, now);
      o.frequency.exponentialRampToValueAtTime(f, now + 0.25);
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(env); o.start(now); o.stop(now + dur + 0.03);
      nodes.push(o, g);
    }
    this._noiseBurst(now, { filter: 'bandpass', freq: 1400, q: 8, dur: 0.5, peak: 0.08, dest: out, nodes });
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // Time-slow / bullet-time: a satisfying downward "vwoooom" — detuned saws and
  // a bell all sliding down while a resonant lowpass sweeps down (everything
  // gets thick), with a tremolo that itself slows to sell the time distortion.
  playTimeSlow() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('timeslow', 2, 0.1, 1100)) return;
    const now = ctx.currentTime; const dur = 0.9; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.55; out.connect(this.masterGain); nodes.push(out);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.35, now + 0.06);
    env.gain.exponentialRampToValueAtTime(0.04, now + dur * 0.7);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 6;
    lp.frequency.setValueAtTime(4000, now);
    lp.frequency.exponentialRampToValueAtTime(220, now + dur);
    lp.connect(env); env.connect(out); nodes.push(lp, env);
    for (const [f, det] of [[330, 0], [330, -12], [247, 7]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.detune.value = det;
      o.frequency.setValueAtTime(f, now);
      o.frequency.exponentialRampToValueAtTime(f * 0.4, now + dur);
      const g = ctx.createGain(); g.gain.value = 0.3;
      o.connect(g); g.connect(lp); o.start(now); o.stop(now + dur + 0.03);
      nodes.push(o, g);
    }
    this._noiseBurst(now, { filter: 'bandpass', freq: 3000, freqEnd: 300, q: 1.0, dur: dur * 0.9, peak: 0.12, dest: out, nodes });

    const bell = ctx.createOscillator(); bell.type = 'sine';
    bell.frequency.setValueAtTime(880, now);
    bell.frequency.exponentialRampToValueAtTime(210, now + dur);
    const bg = ctx.createGain();
    bg.gain.setValueAtTime(0.0001, now);
    bg.gain.exponentialRampToValueAtTime(0.12, now + 0.04);
    bg.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const trem = ctx.createOscillator(); trem.type = 'sine';
    trem.frequency.setValueAtTime(14, now);
    trem.frequency.exponentialRampToValueAtTime(3, now + dur);
    const tremG = ctx.createGain(); tremG.gain.value = 0.05;
    trem.connect(tremG); tremG.connect(bg.gain);
    bell.connect(bg); bg.connect(out);
    bell.start(now); bell.stop(now + dur + 0.03); trem.start(now); trem.stop(now + dur + 0.03);
    nodes.push(bell, bg, trem, tremG);
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // Snapping time back to normal (companion to playTimeSlow): upward sweep.
  playTimeResume() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('timeresume', 2, 0.1, 600)) return;
    const now = ctx.currentTime; const dur = 0.45; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 5;
    lp.frequency.setValueAtTime(220, now);
    lp.frequency.exponentialRampToValueAtTime(5000, now + dur);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.3, now + 0.05);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    lp.connect(out); env.connect(lp); nodes.push(lp, env);
    for (const [f, det] of [[200, 0], [200, 10]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.detune.value = det;
      o.frequency.setValueAtTime(f, now);
      o.frequency.exponentialRampToValueAtTime(f * 2.4, now + dur);
      const g = ctx.createGain(); g.gain.value = 0.3;
      o.connect(g); g.connect(env); o.start(now); o.stop(now + dur + 0.03);
      nodes.push(o, g);
    }
    this._noiseBurst(now, { filter: 'bandpass', freq: 400, freqEnd: 3500, q: 1, dur: dur * 0.8, peak: 0.1, dest: out, nodes });
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // Shockwave / force-push: deep sub drop + outward "whoomp" + energy ring.
  playShockwave() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('shockwave', 3, 0.06, 800)) return;
    const now = ctx.currentTime; const dur = 0.7; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.65; out.connect(this.masterGain); nodes.push(out);
    this._sweepTone(now, { type: 'sine', f0: 120, f1: 30, dur: 0.6, peak: 0.8, dest: out, nodes });
    const n = this._noise(true);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass';
    lp.frequency.setValueAtTime(180, now);
    lp.frequency.exponentialRampToValueAtTime(1800, now + 0.12);
    lp.frequency.exponentialRampToValueAtTime(120, now + dur);
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, now);
    ng.gain.exponentialRampToValueAtTime(0.5, now + 0.04);
    ng.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    n.start(now); n.stop(now + dur + 0.03); nodes.push(n, lp, ng);
    this._sweepTone(now + 0.02, { type: 'sine', f0: 600, f1: 180, dur: 0.4, peak: 0.16, dest: out, nodes });
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // Heal surge: a warm ascending major arpeggio + soft pad swell + sparkle.
  playHealSurge() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('heal', 3, 0.08, 800)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    const scale = [392, 523.25, 659.25, 783.99]; // G4 C5 E5 G5
    for (let k = 0; k < scale.length; k++) {
      const t = now + k * 0.09;
      this._blip(t, scale[k], 0.4, 0.18, 'sine', out, nodes);
      this._blip(t, scale[k] * 2, 0.3, 0.05, 'sine', out, nodes);
    }
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.12, now + 0.2);
    env.gain.exponentialRampToValueAtTime(0.0001, now + 0.7);
    env.connect(out); nodes.push(env);
    for (const f of [261.63, 392]) {
      const o = ctx.createOscillator(); o.type = 'triangle'; o.frequency.value = f;
      const g = ctx.createGain(); g.gain.value = 0.4;
      o.connect(g); g.connect(env); o.start(now); o.stop(now + 0.75); nodes.push(o, g);
    }
    this._noiseBurst(now + 0.05, { filter: 'highpass', freq: 6000, q: 1, dur: 0.4, peak: 0.05, dest: out, nodes });
    this._scheduleCleanup(nodes, 900);
  }

  // Ultimate stinger — the showpiece: a riser builds for ~0.5s into a big hit
  // (sub boom + boom-noise + brass chord swell) topped with a shimmer cluster.
  playUltimate() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('ultimate', 2, 0.2, 2000)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.7; out.connect(this.masterGain); nodes.push(out);

    // 1) Reverse-swell riser.
    const rise = this._noise(true);
    const rlp = ctx.createBiquadFilter(); rlp.type = 'bandpass'; rlp.Q.value = 1.2;
    rlp.frequency.setValueAtTime(300, now);
    rlp.frequency.exponentialRampToValueAtTime(5000, now + 0.5);
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0.0001, now);
    rg.gain.exponentialRampToValueAtTime(0.25, now + 0.48);
    rg.gain.exponentialRampToValueAtTime(0.0001, now + 0.62);
    rise.connect(rlp); rlp.connect(rg); rg.connect(out);
    rise.start(now); rise.stop(now + 0.65); nodes.push(rise, rlp, rg);

    // 2) The hit.
    const t0 = now + 0.5;
    this._sweepTone(t0, { type: 'sine', f0: 110, f1: 32, dur: 1.0, peak: 0.9, dest: out, nodes });
    this._noiseBurst(t0, { filter: 'lowpass', freq: 3000, freqEnd: 150, q: 0.8, dur: 0.9, peak: 0.5, dest: out, nodes });
    const chEnv = ctx.createGain();
    chEnv.gain.setValueAtTime(0.0001, t0);
    chEnv.gain.exponentialRampToValueAtTime(0.4, t0 + 0.05);
    chEnv.gain.exponentialRampToValueAtTime(0.12, t0 + 0.5);
    chEnv.gain.exponentialRampToValueAtTime(0.0001, t0 + 1.3);
    const chLp = ctx.createBiquadFilter(); chLp.type = 'lowpass'; chLp.Q.value = 2;
    chLp.frequency.setValueAtTime(600, t0);
    chLp.frequency.linearRampToValueAtTime(2600, t0 + 0.15);
    chLp.frequency.linearRampToValueAtTime(1200, t0 + 1.0);
    chLp.connect(chEnv); chEnv.connect(out); nodes.push(chLp, chEnv);
    const vib = ctx.createOscillator(); vib.frequency.value = 5.5;
    const vibG = ctx.createGain(); vibG.gain.value = 7;
    vib.connect(vibG); vib.start(t0); vib.stop(t0 + 1.4); nodes.push(vib, vibG);
    for (const [mul, lvl] of [[1, 0.5], [1.5, 0.34], [2, 0.26], [3, 0.14]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = 146.83 * mul;
      vibG.connect(o.detune);
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(chLp); o.start(t0); o.stop(t0 + 1.4); nodes.push(o, g);
    }
    // 3) Shimmer tail.
    for (const f of [1174.7, 1567.98, 2349.3]) this._blip(t0 + 0.05, f, 1.0, 0.06, 'sine', out, nodes);
    this._scheduleCleanup(nodes, 2200);
  }

  // =========================================================================
  // Progression / economy SFX
  // =========================================================================

  // Level up: triumphant ascending arpeggio resolving into a chord + sparkle.
  playLevelUp() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('levelup', 2, 0.2, 1300)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.55; out.connect(this.masterGain); nodes.push(out);
    const arp = [523.25, 659.25, 783.99, 1046.5]; // C E G C
    for (let k = 0; k < arp.length; k++) {
      const t = now + k * 0.1;
      this._blip(t, arp[k], 0.3, 0.22, 'triangle', out, nodes);
      this._blip(t, arp[k], 0.3, 0.12, 'square', out, nodes);
    }
    const tc = now + arp.length * 0.1;
    for (const f of arp) this._blip(tc, f, 0.7, 0.14, 'triangle', out, nodes);
    this._noiseBurst(tc, { filter: 'highpass', freq: 7000, q: 1, dur: 0.5, peak: 0.06, dest: out, nodes });
    this._scheduleCleanup(nodes, (arp.length * 0.1 + 0.9) * 1000);
  }

  // Successful purchase: a pleasant two-note "confirm" with a coin shimmer.
  playBuy() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('buy', 4, 0.05, 400)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._blip(now, 784, 0.12, 0.2, 'square', out, nodes);
    this._blip(now + 0.08, 1175, 0.18, 0.2, 'square', out, nodes);
    this._blip(now + 0.08, 2350, 0.18, 0.06, 'sine', out, nodes);
    this._scheduleCleanup(nodes, 350);
  }

  // Denied (not enough currency / locked): a low, dissonant descending buzz.
  playPurchaseDenied() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('denied', 4, 0.05, 400)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.45; out.connect(this.masterGain); nodes.push(out);
    this._blip(now, 220, 0.12, 0.22, 'square', out, nodes);
    this._blip(now, 233, 0.12, 0.14, 'sawtooth', out, nodes);     // beating dissonance
    this._blip(now + 0.13, 175, 0.16, 0.22, 'square', out, nodes);
    this._blip(now + 0.13, 185, 0.16, 0.14, 'sawtooth', out, nodes);
    this._scheduleCleanup(nodes, 350);
  }

  // Coin "ping" — accepts an optional pitch multiplier so a pickup combo can
  // rise in pitch. Rate-limited because lots of coins can drop at once.
  playCoin(pitchMul = 1) {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('coin', 6, 0.02, 200)) return;
    const now = ctx.currentTime;
    const p = Math.max(0.5, Math.min(2, +pitchMul || 1));
    const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.4; out.connect(this.masterGain); nodes.push(out);
    this._blip(now, 988 * p, 0.07, 0.18, 'square', out, nodes);
    this._blip(now + 0.05, 1319 * p, 0.12, 0.18, 'square', out, nodes);
    this._scheduleCleanup(nodes, 250);
  }

  // Currency pickup: a short suction whoosh into a coin chime.
  playPickupCurrency() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('pickup', 6, 0.02, 250)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.4; out.connect(this.masterGain); nodes.push(out);
    this._noiseBurst(now, { filter: 'bandpass', freq: 800, freqEnd: 2600, q: 2, dur: 0.1, peak: 0.1, dest: out, nodes });
    this._blip(now + 0.05, 1175, 0.07, 0.16, 'square', out, nodes);
    this._blip(now + 0.1, 1568, 0.12, 0.16, 'square', out, nodes);
    this._scheduleCleanup(nodes, 300);
  }

  // Achievement unlocked: a bright bell arpeggio + sparkle (shorter than level-up).
  playAchievement() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('achievement', 2, 0.2, 1000)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    const arp = [659.25, 987.77, 1318.5]; // E5 B5 E6
    for (let k = 0; k < arp.length; k++) {
      const t = now + k * 0.08;
      this._blip(t, arp[k], 0.5, 0.16, 'sine', out, nodes);
      this._blip(t, arp[k] * 2.01, 0.4, 0.05, 'sine', out, nodes);
    }
    this._noiseBurst(now + 0.1, { filter: 'highpass', freq: 8000, q: 1, dur: 0.5, peak: 0.05, dest: out, nodes });
    this._scheduleCleanup(nodes, 900);
  }

  // =========================================================================
  // Objective / event SFX
  // =========================================================================

  // New objective appears: a neutral attention "ding-dong" notification.
  playObjectiveStart() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('objstart', 3, 0.1, 700)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._blip(now, 880, 0.25, 0.2, 'sine', out, nodes);
    this._blip(now + 0.16, 1174.7, 0.3, 0.2, 'sine', out, nodes);
    this._scheduleCleanup(nodes, 600);
  }

  // Objective complete: ascending triumphant resolve.
  playObjectiveSuccess() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('objsuccess', 2, 0.15, 1100)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.55; out.connect(this.masterGain); nodes.push(out);
    const arp = [523.25, 659.25, 783.99, 1046.5];
    for (let k = 0; k < arp.length; k++) this._blip(now + k * 0.11, arp[k], 0.45, 0.2, 'triangle', out, nodes);
    this._noiseBurst(now + arp.length * 0.11 - 0.05, { filter: 'highpass', freq: 7000, q: 1, dur: 0.4, peak: 0.05, dest: out, nodes });
    this._scheduleCleanup(nodes, (arp.length * 0.11 + 0.6) * 1000);
  }

  // Objective failed: a descending minor figure with a low buzz tail.
  playObjectiveFail() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('objfail', 2, 0.15, 1100)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    const arp = [392, 311.13, 233.08]; // G4 -> Eb4 -> Bb3
    for (let k = 0; k < arp.length; k++) this._blip(now + k * 0.16, arp[k], 0.4, 0.2, 'sawtooth', out, nodes);
    this._sweepTone(now + 0.5, { type: 'sine', f0: 140, f1: 60, dur: 0.5, peak: 0.3, dest: out, nodes });
    this._scheduleCleanup(nodes, (arp.length * 0.16 + 0.7) * 1000);
  }

  // Countdown tick — pass urgent=true for the final, higher/louder seconds.
  playCountdownTick(urgent = false) {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('tick', 3, 0.05, 200)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = urgent ? 0.5 : 0.4; out.connect(this.masterGain); nodes.push(out);
    this._blip(now, urgent ? 1400 : 900, 0.06, 0.22, 'square', out, nodes);
    this._noiseBurst(now, { filter: 'highpass', freq: 4000, q: 1, dur: 0.03, peak: 0.1, dest: out, nodes });
    this._scheduleCleanup(nodes, 200);
  }

  // Relic / divine pickup: mystical rising glissando + bell cluster + airy bed.
  playRelic() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('relic', 2, 0.15, 1200)) return;
    const now = ctx.currentTime; const dur = 1.0; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.5; out.connect(this.masterGain); nodes.push(out);
    this._sweepTone(now, { type: 'sine', f0: 400, f1: 1600, dur: 0.7, peak: 0.16, dest: out, nodes });
    this._sweepTone(now + 0.05, { type: 'sine', f0: 600, f1: 2400, dur: 0.7, peak: 0.1, dest: out, nodes });
    for (const f of [1046.5, 1396.9, 2093]) this._blip(now + 0.3, f, 0.8, 0.08, 'sine', out, nodes);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.08, now + 0.3);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    env.connect(out); nodes.push(env);
    const sh = this._noise(true);
    const shbp = ctx.createBiquadFilter(); shbp.type = 'bandpass'; shbp.frequency.value = 3000; shbp.Q.value = 2;
    sh.connect(shbp); shbp.connect(env); sh.start(now); sh.stop(now + dur + 0.03); nodes.push(sh, shbp);
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // =========================================================================
  // Enemy depth SFX
  // =========================================================================

  // Generic enemy projectile: a darker descending "pew" with a growl layer.
  playEnemyProjectile() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('enemyproj', 6, 0.03, 250)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.42; out.connect(this.masterGain); nodes.push(out);
    this._sweepTone(now, { type: 'square', f0: 700, f1: 180, dur: 0.18, peak: 0.2, dest: out, nodes });
    this._sweepTone(now, { type: 'sawtooth', f0: 520, f1: 150, dur: 0.18, peak: 0.12, detune: -12, dest: out, nodes });
    this._noiseBurst(now, { filter: 'bandpass', freq: 1200, freqEnd: 400, q: 2, dur: 0.16, peak: 0.08, dest: out, nodes });
    this._scheduleCleanup(nodes, 350);
  }

  // Acid spit / venom: a wet "ptoo" — lowpassed noise + downward gloopy tone.
  playSpit() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('spit', 5, 0.03, 250)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.42; out.connect(this.masterGain); nodes.push(out);
    this._noiseBurst(now, { filter: 'lowpass', freq: 1800, freqEnd: 500, q: 1, dur: 0.12, peak: 0.22, dest: out, nodes });
    this._sweepTone(now, { type: 'sine', f0: 500, f1: 120, dur: 0.16, peak: 0.18, dest: out, nodes });
    this._noiseBurst(now + 0.1, { filter: 'lowpass', freq: 700, q: 1, dur: 0.1, peak: 0.1, dest: out, nodes });
    this._scheduleCleanup(nodes, 350);
  }

  // Dark summon: a rising detuned-saw swell into a low impact, with a whispery
  // band-passed "choir" bed.
  playSummon() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('summon', 3, 0.1, 1200)) return;
    const now = ctx.currentTime; const dur = 1.0; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.55; out.connect(this.masterGain); nodes.push(out);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.exponentialRampToValueAtTime(0.3, now + dur * 0.8);
    env.gain.exponentialRampToValueAtTime(0.0001, now + dur + 0.1);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 3;
    lp.frequency.setValueAtTime(300, now);
    lp.frequency.exponentialRampToValueAtTime(1400, now + dur * 0.8);
    lp.connect(env); env.connect(out); nodes.push(lp, env);
    for (const [f, det] of [[55, 0], [58, 0], [82.5, -8], [110, 6]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.detune.value = det;
      o.frequency.setValueAtTime(f, now);
      o.frequency.exponentialRampToValueAtTime(f * 1.5, now + dur * 0.8);
      const g = ctx.createGain(); g.gain.value = 0.25;
      o.connect(g); g.connect(lp); o.start(now); o.stop(now + dur + 0.1); nodes.push(o, g);
    }
    this._noiseBurst(now, { filter: 'bandpass', freq: 600, freqEnd: 1800, q: 3, dur: dur * 0.8, peak: 0.08, dest: out, nodes });
    this._sweepTone(now + dur * 0.8, { type: 'sine', f0: 120, f1: 35, dur: 0.5, peak: 0.6, dest: out, nodes });
    this._noiseBurst(now + dur * 0.8, { filter: 'lowpass', freq: 1800, freqEnd: 150, q: 0.8, dur: 0.5, peak: 0.3, dest: out, nodes });
    this._scheduleCleanup(nodes, (dur + 0.6) * 1000);
  }

  // Enemy heal pulse: an ominous tremolo ring (distinct from the player's warm
  // heal surge) rising slightly in pitch.
  playHealPulse() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('healpulse', 4, 0.06, 700)) return;
    const now = ctx.currentTime; const dur = 0.6; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.45; out.connect(this.masterGain); nodes.push(out);
    const o = ctx.createOscillator(); o.type = 'triangle';
    o.frequency.setValueAtTime(330, now); o.frequency.linearRampToValueAtTime(392, now + dur);
    const o2 = ctx.createOscillator(); o2.type = 'sine';
    o2.frequency.setValueAtTime(660, now); o2.frequency.linearRampToValueAtTime(784, now + dur);
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.exponentialRampToValueAtTime(0.22, now + 0.06);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const trem = ctx.createOscillator(); trem.type = 'sine'; trem.frequency.value = 11;
    const tremG = ctx.createGain(); tremG.gain.value = 0.12;
    trem.connect(tremG); tremG.connect(amp.gain);
    o.connect(amp); o2.connect(amp); amp.connect(out);
    o.start(now); o2.start(now); trem.start(now);
    o.stop(now + dur + 0.03); o2.stop(now + dur + 0.03); trem.stop(now + dur + 0.03);
    nodes.push(o, o2, amp, trem, tremG);
    this._sweepTone(now, { type: 'sine', f0: 800, f1: 1600, dur: 0.4, peak: 0.06, dest: out, nodes });
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // Mini-boss / boss arrival stinger: low rumble + ominous minor brass stab +
  // sub boom with a long tail. Hard-gated so it can't double-trigger.
  playMiniBossIntro() {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('minibossintro', 1, 0.5, 1800)) return;
    const now = ctx.currentTime; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.65; out.connect(this.masterGain); nodes.push(out);

    const rum = this._noise(true);
    const rlp = ctx.createBiquadFilter(); rlp.type = 'lowpass'; rlp.frequency.value = 120;
    const rg = ctx.createGain();
    rg.gain.setValueAtTime(0.0001, now);
    rg.gain.exponentialRampToValueAtTime(0.35, now + 0.1);
    rg.gain.exponentialRampToValueAtTime(0.0001, now + 1.4);
    rum.connect(rlp); rlp.connect(rg); rg.connect(out);
    rum.start(now); rum.stop(now + 1.5); nodes.push(rum, rlp, rg);

    const chEnv = ctx.createGain();
    chEnv.gain.setValueAtTime(0.0001, now);
    chEnv.gain.exponentialRampToValueAtTime(0.4, now + 0.04);
    chEnv.gain.exponentialRampToValueAtTime(0.12, now + 0.6);
    chEnv.gain.exponentialRampToValueAtTime(0.0001, now + 1.4);
    const chLp = ctx.createBiquadFilter(); chLp.type = 'lowpass'; chLp.Q.value = 2.5;
    chLp.frequency.setValueAtTime(400, now);
    chLp.frequency.linearRampToValueAtTime(1800, now + 0.12);
    chLp.frequency.linearRampToValueAtTime(700, now + 1.2);
    chLp.connect(chEnv); chEnv.connect(out); nodes.push(chLp, chEnv);
    for (const [f, lvl] of [[82.41, 0.5], [98, 0.34], [123.47, 0.26], [164.81, 0.16]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = f; o.detune.value = Math.random() * 10 - 5;
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(chLp); o.start(now); o.stop(now + 1.45); nodes.push(o, g);
    }
    this._sweepTone(now, { type: 'sine', f0: 90, f1: 30, dur: 1.0, peak: 0.7, dest: out, nodes });
    this._scheduleCleanup(nodes, 1700);
  }

  // Attack telegraph / wind-up warning. intensity (~0.3..1.5) scales pitch+length.
  playTelegraph(intensity = 1) {
    const ctx = this._ensure(); if (!ctx) return;
    if (!this._gate('telegraph', 4, 0.06, 700)) return;
    const now = ctx.currentTime;
    const I = Math.max(0.3, Math.min(1.5, +intensity || 1));
    const dur = 0.45 * I; const nodes = [];
    const out = ctx.createGain(); out.gain.value = 0.45; out.connect(this.masterGain); nodes.push(out);
    this._sweepTone(now, { type: 'sawtooth', f0: 200, f1: 200 + 600 * I, dur, peak: 0.16, dest: out, nodes, curve: 'lin' });
    const o = ctx.createOscillator(); o.type = 'square'; o.frequency.value = 180;
    const amp = ctx.createGain();
    amp.gain.setValueAtTime(0.0001, now);
    amp.gain.exponentialRampToValueAtTime(0.12, now + 0.05);
    amp.gain.exponentialRampToValueAtTime(0.0001, now + dur);
    const trem = ctx.createOscillator(); trem.type = 'square';
    trem.frequency.setValueAtTime(10, now);
    trem.frequency.exponentialRampToValueAtTime(24, now + dur);
    const tremG = ctx.createGain(); tremG.gain.value = 0.1;
    trem.connect(tremG); tremG.connect(amp.gain);
    o.connect(amp); amp.connect(out); o.start(now); trem.start(now);
    o.stop(now + dur + 0.03); trem.stop(now + dur + 0.03);
    nodes.push(o, amp, trem, tremG);
    this._scheduleCleanup(nodes, (dur + 0.3) * 1000);
  }

  // =========================================================================
  // Dynamic music layers (procedural, crossfaded by intensity)
  //
  //   setMusicIntensity(0..1)  — calm <-> tension <-> combat crossfade
  //   playBossMusic() / stopBossMusic() — toggle the boss layer
  //   stopMusic()              — tear the whole engine down
  //
  // Continuous drones (sine/saw — cheap) run on per-layer "bus" gains. Combat
  // percussion + bassline are scheduled by one lightweight setInterval, and are
  // only generated when the effective combat level is audible (CPU stays modest
  // on an A54). Everything routes through this.masterGain so it obeys
  // setMasterVolume and the master limiter, and never clips combat.
  // =========================================================================

  _buildMusic() {
    const ctx = this._ensure(); if (!ctx) return null;
    if (this._music) return this._music;

    const mkBus = () => { const g = ctx.createGain(); g.gain.value = 0.0001; g.connect(this.masterGain); return g; };
    const calmBus = mkBus(), tensionBus = mkBus(), combatBus = mkBus(), bossBus = mkBus();
    const nodes = [];
    const calmOscs = [], tensionOscs = [], bossOscs = [];

    // CALM: soft low open-fifth drone with a gentle beating partial.
    for (const [f, type, lvl] of [[55, 'sine', 0.5], [82.5, 'sine', 0.32], [110, 'sine', 0.16], [164.81, 'triangle', 0.06]]) {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = f;
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(calmBus); o.start();
      calmOscs.push(o); nodes.push(o, g);
    }

    // TENSION: A-minor saw pad behind a slowly drifting lowpass (unease).
    const tLp = ctx.createBiquadFilter(); tLp.type = 'lowpass'; tLp.Q.value = 3; tLp.frequency.value = 600; tLp.connect(tensionBus);
    const tLfo = ctx.createOscillator(); tLfo.frequency.value = 0.08;
    const tLfoG = ctx.createGain(); tLfoG.gain.value = 300; tLfo.connect(tLfoG); tLfoG.connect(tLp.frequency); tLfo.start();
    for (const [f, lvl] of [[110, 0.12], [130.81, 0.1], [164.81, 0.08]]) { // A C E
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = f; o.detune.value = Math.random() * 10 - 5;
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(tLp); o.start();
      tensionOscs.push(o); nodes.push(o, g);
    }
    nodes.push(tLp, tLfo, tLfoG);

    // BOSS: ominous detuned low brass drone (gain mostly driven by bossBus).
    const bLp = ctx.createBiquadFilter(); bLp.type = 'lowpass'; bLp.Q.value = 2; bLp.frequency.value = 500; bLp.connect(bossBus);
    for (const [f, type, lvl] of [[41.2, 'sawtooth', 0.18], [61.74, 'sawtooth', 0.12], [55, 'square', 0.05]]) {
      const o = ctx.createOscillator(); o.type = type; o.frequency.value = f; o.detune.value = Math.random() * 14 - 7;
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(bLp); o.start();
      bossOscs.push(o); nodes.push(o, g);
    }
    nodes.push(bLp);

    this._music = { calmBus, tensionBus, combatBus, bossBus, nodes, calmOscs, tensionOscs, bossOscs, beat: 0, tempo: 104, beatTimer: null };
    const stepMs = (60 / this._music.tempo / 2) * 1000; // eighth notes
    this._music.beatTimer = setInterval(() => this._musicTick(), stepMs);
    this._applyMusicMix();
    return this._music;
  }

  // Crossfade the layer buses toward the current intensity / boss state.
  _applyMusicMix() {
    const m = this._music; const ctx = this.ctx;
    if (!m || !ctx) return;
    const now = ctx.currentTime;
    const i = Math.max(0, Math.min(1, this._musicIntensity));
    const boss = this._bossMusic ? 1 : 0;
    const tc = 0.6; // smooth musical crossfade
    const set = (g, v) => { try { g.gain.cancelScheduledValues(now); g.gain.setTargetAtTime(Math.max(0.00001, v), now, tc); } catch (e) {} };
    set(m.calmBus, (1 - Math.min(1, i * 1.2)) * 0.45 * (1 - 0.8 * boss));
    set(m.tensionBus, Math.sin(Math.PI * i) * 0.42 * (1 - 0.6 * boss));
    set(m.combatBus, (boss ? Math.max(i, 0.8) : i) * 0.55);
    set(m.bossBus, boss * 0.6);
  }

  _musicTick() {
    const m = this._music; const ctx = this.ctx;
    if (!m || !ctx || ctx.state === 'suspended') return;
    const t = ctx.currentTime + 0.02;
    const step = m.beat % 8;
    const boss = this._bossMusic;
    const level = boss ? 1 : this._musicIntensity;

    if (level > 0.28) {
      if (step === 0 || step === 4) this._mKick(t, m.combatBus, 1.0);
      if (boss && (step === 2 || step === 6)) this._mKick(t, m.bossBus, 0.85);
    }
    if (level > 0.5 || boss) {
      if (step === 2 || step === 6) this._mSnare(t, boss ? m.bossBus : m.combatBus, 0.7);
    }
    if (level > 0.62) {
      if (step % 2 === 1) this._mHat(t, m.combatBus, 0.5);
    }
    if (level > 0.4) {
      const bass = [55, 0, 55, 0, 73.42, 0, 49, 0][step]; // A1 .. D2 .. G1 riff
      if (bass) this._mBass(t, bass, m.combatBus, 0.3);
    }
    if (boss && step === 0 && (Math.floor(m.beat / 8) % 2 === 0)) {
      this._mStab(t, 110, m.bossBus, 0.5);
    }
    m.beat++;
  }

  _mKick(t, bus, peak = 1.0) {
    const ctx = this.ctx; if (!ctx) return;
    const o = ctx.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(140, t); o.frequency.exponentialRampToValueAtTime(45, t + 0.12);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.9 * peak, t + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    o.connect(g); g.connect(bus); o.start(t); o.stop(t + 0.2);
    const n = this._noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 1500;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t); ng.gain.exponentialRampToValueAtTime(0.3 * peak, t + 0.002); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.03);
    n.connect(hp); hp.connect(ng); ng.connect(bus); n.start(t); n.stop(t + 0.05);
    this._scheduleCleanup([o, g, n, hp, ng], 280);
  }

  _mSnare(t, bus, peak = 0.7) {
    const ctx = this.ctx; if (!ctx) return;
    const n = this._noise(true);
    const bp = ctx.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = 1900; bp.Q.value = 1.2;
    const ng = ctx.createGain();
    ng.gain.setValueAtTime(0.0001, t); ng.gain.exponentialRampToValueAtTime(0.6 * peak, t + 0.003); ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    n.connect(bp); bp.connect(ng); ng.connect(bus); n.start(t); n.stop(t + 0.18);
    const o = ctx.createOscillator(); o.type = 'triangle';
    o.frequency.setValueAtTime(330, t); o.frequency.exponentialRampToValueAtTime(180, t + 0.1);
    const og = ctx.createGain();
    og.gain.setValueAtTime(0.0001, t); og.gain.exponentialRampToValueAtTime(0.25 * peak, t + 0.004); og.gain.exponentialRampToValueAtTime(0.0001, t + 0.12);
    o.connect(og); og.connect(bus); o.start(t); o.stop(t + 0.14);
    this._scheduleCleanup([n, bp, ng, o, og], 260);
  }

  _mHat(t, bus, peak = 0.5) {
    const ctx = this.ctx; if (!ctx) return;
    const n = this._noise(true);
    const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 7000;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.25 * peak, t + 0.002); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.04);
    n.connect(hp); hp.connect(g); g.connect(bus); n.start(t); n.stop(t + 0.06);
    this._scheduleCleanup([n, hp, g], 140);
  }

  _mBass(t, freq, bus, peak = 0.3) {
    const ctx = this.ctx; if (!ctx) return;
    const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.setValueAtTime(freq, t);
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 4;
    lp.frequency.setValueAtTime(700, t); lp.frequency.exponentialRampToValueAtTime(300, t + 0.22);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    o.connect(lp); lp.connect(g); g.connect(bus); o.start(t); o.stop(t + 0.3);
    this._scheduleCleanup([o, lp, g], 360);
  }

  _mStab(t, freq, bus, peak = 0.5) {
    const ctx = this.ctx; if (!ctx) return;
    const nodes = [];
    const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.Q.value = 3;
    lp.frequency.setValueAtTime(400, t); lp.frequency.linearRampToValueAtTime(1400, t + 0.08); lp.frequency.linearRampToValueAtTime(600, t + 0.5);
    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, t); env.gain.exponentialRampToValueAtTime(peak, t + 0.02); env.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    lp.connect(env); env.connect(bus);
    for (const [mul, lvl] of [[1, 0.5], [1.5, 0.3], [2, 0.2]]) {
      const o = ctx.createOscillator(); o.type = 'sawtooth'; o.frequency.value = freq * mul; o.detune.value = Math.random() * 8 - 4;
      const g = ctx.createGain(); g.gain.value = lvl;
      o.connect(g); g.connect(lp); o.start(t); o.stop(t + 0.65); nodes.push(o, g);
    }
    nodes.push(lp, env);
    this._scheduleCleanup(nodes, 750);
  }

  // Set the calm->combat crossfade target (0..1). Safe before init(): the value
  // is stored and applied once the engine is built (on a later gesture).
  setMusicIntensity(v) {
    this._musicIntensity = Math.max(0, Math.min(1, +v || 0));
    const ctx = this._ensure();
    if (!ctx) return;
    this._buildMusic();
    this._applyMusicMix();
  }

  // Read-only helper for callers that want the current target intensity.
  getMusicIntensity() { return this._musicIntensity; }

  // Bring the boss layer in (also guarantees high intensity for energy).
  playBossMusic() {
    const ctx = this._ensure(); if (!ctx) return;
    this._buildMusic();
    this._bossMusic = true;
    if (this._musicIntensity < 0.8) this._musicIntensity = 1;
    this._applyMusicMix();
  }

  // Fade the boss layer back out (combat/calm layers keep playing).
  stopBossMusic() {
    this._bossMusic = false;
    if (!this._music || !this.ctx) return;
    this._applyMusicMix();
  }

  // Full teardown: stop the scheduler, fade buses, then disconnect everything.
  stopMusic() {
    const m = this._music; if (!m) return;
    this._music = null; this._bossMusic = false;
    if (m.beatTimer) { clearInterval(m.beatTimer); m.beatTimer = null; }
    const ctx = this.ctx; const now = ctx ? ctx.currentTime : 0;
    try {
      for (const bus of [m.calmBus, m.tensionBus, m.combatBus, m.bossBus]) {
        bus.gain.cancelScheduledValues(now); bus.gain.setTargetAtTime(0.00001, now, 0.2);
      }
    } catch (e) {}
    setTimeout(() => {
      try { for (const o of m.calmOscs) o.stop(); } catch (e) {}
      try { for (const o of m.tensionOscs) o.stop(); } catch (e) {}
      try { for (const o of m.bossOscs) o.stop(); } catch (e) {}
      for (const n of m.nodes) { try { n.disconnect(); } catch (e) {} }
      try { m.calmBus.disconnect(); m.tensionBus.disconnect(); m.combatBus.disconnect(); m.bossBus.disconnect(); } catch (e) {}
    }, 500);
  }

  // =========================================================================
  // Thin compatibility aliases
  //
  // Sibling systems (progression / abilities / objectives) call a few cue names
  // that don't map 1:1 onto the methods above. Every such call site is a guarded
  // `audio.<name>?.()`, so these aliases are OPTIONAL — they simply make those
  // cues audible by routing to the closest existing synth. No existing public
  // method is changed.
  // =========================================================================

  // Progression: shop economy.
  playDenied() { return this.playPurchaseDenied(); }     // not enough Punya / locked
  playShopOpen() { return this.playObjectiveStart(); }   // War Council opened
  playShopClose() { return this.playModeSwitch(); }      // returned to battle

  // Abilities: Sanjivani heal surge (abilities.js calls audio.playHeal).
  playHeal() { return this.playHealSurge(); }

  // Objectives + GameDirector pickup chime (they call audio.playPickup).
  playPickup() { return this.playPickupCurrency(); }
}

export default SynthBank;
