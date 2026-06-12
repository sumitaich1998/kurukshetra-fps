/**
 * AbilitySystem — self-contained "divine powers" layer for the FPS.
 *
 * Owns its OWN themed HUD ability-bar (built via document.createElement, scoped
 * to an `ab-` id/class prefix + an injected <style>, so it never collides with
 * index.html or the gameplay HUD). It does NOT import or edit any other gameplay
 * module — player/targets/time-scale/knockback/heal/effects/audio all arrive
 * through `opts`, and every external call is null-guarded so the module is
 * robust if a dependency is missing.
 *
 * Six abilities (five on per-ability cooldowns + one energy-gated Ultimate):
 *   - dash   (Vayu Dash)    : a wind-blink burst along your facing. CD ~5s.
 *   - shield (Kavacha)      : temporary invulnerability (duration). CD ~16s.
 *   - time   (Kala)         : time-slow / bullet-time (duration). CD ~22s.
 *   - nova   (Bhumi Astra)  : shockwave that knocks back + damages nearby. CD ~12s.
 *   - heal   (Sanjivani)    : restore a chunk of health. CD ~18s.
 *   - ult    (Pashupatastra): screen-clearing astra; damages every foe in a huge
 *                             radius. Gated by an Energy meter that fills over
 *                             time and on kills (notifyKill).
 *
 * All damage routes through the same {position, radius, alive, onHit} target
 * contract used by the weapon, so Ultimate/Shockwave kills count normally.
 *
 * Public API:
 *   new AbilitySystem(opts)
 *   update(dt)              — REAL (unscaled) dt; ticks cooldowns/durations/energy + HUD
 *   trigger(id)            — activate an ability by id ('dash'|'shield'|'time'|'nova'|'heal'|'ult')
 *   notifyKill(n = 1)      — feed the Ultimate energy meter on kills
 *   setEnabled(on)         — gate input (pause / death)
 *   setVisible(on)         — show/hide the bar
 *   reset()                — clear cooldowns/energy + end active effects (shield/time)
 *   dispose()              — tear down DOM + listeners (restores time-scale/invuln)
 *   getters: energy (0..1), isReady(id), isActive(id), getModifiersSafe()
 *
 * opts = {
 *   getPlayer()   -> object with .position (Vector3) and .quaternion (for dash facing),
 *   getTargets()  -> array of { position, radius, alive, onHit } (e.g. main.getAllTargets()),
 *   setTimeScale(scale)        — Kala: coordinator scales the SIM dt (enemies/world/fx/weapon),
 *   setInvulnerable(on)        — Kavacha: coordinator early-returns from onPlayerDamage while true,
 *   applyKnockback(target, nx, nz, force)  — Shockwave: push a foe outward (best-effort; optional),
 *   healPlayer(amount)         — Sanjivani,
 *   effects, audio,            — effects.js / audio.js (all calls guarded),
 *   getModifiers() -> { cooldownMul } — optional buff hook (e.g. 0.5 = half cooldowns),
 *   worldHalfSize,             — optional dash clamp,
 *   dashDistance = 9, dashDuration = 0.14,
 *   onShake(intensity)         — optional camera shake hook (Ultimate),
 *   keys: { dash, shield, time, nova, heal, ult }  — e.code overrides,
 *   visible = true, enabled = true,
 * }
 */
import * as THREE from 'three';

const LS_PREFIX = 'kurukshetra.ability.';   // reserved (unique) prefix for any future persistence
const TAU = Math.PI * 2;

// --- scratch (no per-frame allocation) ---
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();

// Default energy economy for the Ultimate.
const ENERGY_PER_SEC = 1 / 55;     // ~55s idle to full
const ENERGY_PER_KILL = 0.03;      // ~34 kills to full
const FLASH_DECAY = 2.6;           // ability activation screen-flash fade

// Ability catalog. cooldown in seconds; duration>0 means it stays "active" for
// that long (shield/time). color drives the slot accent + activation flash.
const ABILITIES = [
  {
    id: 'dash', name: 'Vayu Dash', glyph: '\u00BB', key: 'KeyF',
    cooldown: 5, duration: 0, color: '#7fe0ff',
    desc: 'Blink forward on the wind',
  },
  {
    id: 'shield', name: 'Kavacha', glyph: '\u25C8', key: 'KeyG',
    cooldown: 16, duration: 5, color: '#ffd76b',
    desc: 'Divine shield \u2014 temporary invulnerability',
  },
  {
    id: 'time', name: 'Kala', glyph: '\u25F7', key: 'KeyC',
    cooldown: 22, duration: 5, color: '#c9a0ff',
    timeScale: 0.35,
    desc: 'Bend time \u2014 the battlefield crawls',
  },
  {
    id: 'nova', name: 'Bhumi Astra', glyph: '\u2737', key: 'KeyE',
    cooldown: 12, duration: 0, color: '#ff9a4a',
    radius: 18, force: 24, damage: 70,
    desc: 'Shockwave nova \u2014 knock back & wound',
  },
  {
    id: 'heal', name: 'Sanjivani', glyph: '\u271A', key: 'KeyH',
    cooldown: 18, duration: 0, color: '#6dffae',
    heal: 3500,
    desc: 'Heal surge \u2014 restore prana',
  },
  {
    id: 'ult', name: 'Pashupatastra', glyph: '\u2742', key: 'KeyX',
    cooldown: 4, duration: 0, color: '#ff5a5a', ultimate: true,
    radius: 95, damage: 100000,
    desc: 'ULTIMATE \u2014 a screen-clearing astra',
  },
];

// Theme matches index.html / gameplay.js: golden #ffd76b on dark maroon, Georgia.
const STYLE = `
#ab-bar { position:fixed; left:50%; bottom:14px; transform:translateX(-50%);
  display:flex; gap:10px; z-index:58; pointer-events:none;
  font-family:'Georgia','Times New Roman',serif; }
.ab-slot { position:relative; width:54px; height:54px; border-radius:10px;
  background:linear-gradient(135deg, rgba(60,20,10,0.86), rgba(30,10,5,0.86));
  border:1px solid #b8860b; box-shadow:0 3px 12px rgba(0,0,0,0.5);
  overflow:hidden; pointer-events:auto; cursor:pointer; user-select:none;
  -webkit-tap-highlight-color:transparent; transition:transform 0.1s ease, box-shadow 0.2s ease; }
.ab-slot:active { transform:scale(0.93); }
.ab-glyph { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  font-size:26px; line-height:1; color:#f5d089; text-shadow:0 0 8px rgba(255,180,80,0.4);
  transition:color 0.2s ease, text-shadow 0.2s ease; }
.ab-key { position:absolute; top:2px; right:4px; font-size:10px; font-weight:bold;
  color:#d4a55a; font-family:'Courier New',monospace; letter-spacing:0.5px;
  text-shadow:0 1px 2px rgba(0,0,0,0.9); }
.ab-name { position:absolute; left:0; right:0; bottom:2px; text-align:center; font-size:8px;
  letter-spacing:0.5px; color:#c9a565; text-shadow:0 1px 2px rgba(0,0,0,0.9);
  white-space:nowrap; overflow:hidden; text-overflow:ellipsis; padding:0 2px; }
.ab-cd { position:absolute; left:0; right:0; bottom:0; height:0%;
  background:linear-gradient(0deg, rgba(8,3,2,0.82), rgba(8,3,2,0.62));
  pointer-events:none; }
.ab-cdtext { position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
  font-size:17px; font-weight:bold; color:#fff3d0; text-shadow:0 1px 4px rgba(0,0,0,0.95);
  pointer-events:none; }
.ab-fill { position:absolute; left:0; right:0; bottom:0; height:0%;
  background:linear-gradient(0deg, rgba(255,90,90,0.55), rgba(255,160,80,0.30));
  pointer-events:none; }
.ab-slot.ab-ready { border-color:#ffd76b; box-shadow:0 0 12px rgba(255,200,90,0.5), 0 3px 12px rgba(0,0,0,0.5); }
.ab-slot.ab-ready .ab-glyph { color:#fff3d0; text-shadow:0 0 12px rgba(255,200,90,0.85); }
.ab-slot.ab-cool { opacity:0.96; }
.ab-slot.ab-active { border-color:#fff3d0; animation:ab-active-pulse 0.9s ease-in-out infinite; }
.ab-slot.ab-ult { width:60px; height:60px; border-color:#e0633a; }
.ab-slot.ab-ult.ab-ready { border-color:#ff8a5a; box-shadow:0 0 18px rgba(255,90,60,0.7), 0 3px 12px rgba(0,0,0,0.6); }
.ab-slot.ab-ult .ab-glyph { color:#ffb0a0; }
.ab-slot.ab-ult.ab-ready .ab-glyph { color:#fff0ec; text-shadow:0 0 16px rgba(255,90,60,0.9); }
.ab-slot.ab-deny { animation:ab-deny-shake 0.3s ease; }
.ab-slot.ab-fire { animation:ab-fire-pop 0.34s ease; }
@keyframes ab-active-pulse {
  0%,100% { box-shadow:0 0 8px rgba(255,200,120,0.4), 0 3px 12px rgba(0,0,0,0.5); }
  50% { box-shadow:0 0 20px rgba(255,220,150,0.9), 0 3px 12px rgba(0,0,0,0.5); } }
@keyframes ab-deny-shake {
  0%,100% { transform:translateX(0); } 25% { transform:translateX(-3px); } 75% { transform:translateX(3px); } }
@keyframes ab-fire-pop {
  0% { transform:scale(1); } 40% { transform:scale(1.16); } 100% { transform:scale(1); } }
#ab-flash { position:fixed; inset:0; z-index:56; pointer-events:none; opacity:0; }
#ab-shield { position:fixed; inset:0; z-index:54; pointer-events:none; opacity:0;
  transition:opacity 0.25s ease;
  background:radial-gradient(ellipse at center, rgba(255,200,90,0) 55%, rgba(255,190,70,0.28) 100%);
  box-shadow:inset 0 0 120px rgba(255,200,90,0.45); }
#ab-shield.ab-on { opacity:1; animation:ab-shield-breathe 2.2s ease-in-out infinite; }
@keyframes ab-shield-breathe { 0%,100% { opacity:0.75; } 50% { opacity:1; } }
#ab-time { position:fixed; inset:0; z-index:53; pointer-events:none; opacity:0;
  transition:opacity 0.3s ease;
  background:radial-gradient(ellipse at center, rgba(150,110,220,0) 50%, rgba(150,110,220,0.22) 100%); }
#ab-time.ab-on { opacity:1; }
`;

export class AbilitySystem {
  constructor(opts = {}) {
    this.opts = opts || {};
    this._disposed = false;
    this._enabled = opts.enabled !== false;
    this._energy = 0;
    this._energyPerSec = opts.energyPerSec || ENERGY_PER_SEC;
    this._energyPerKill = opts.energyPerKill || ENERGY_PER_KILL;
    this._flashA = 0;
    this._flashKind = '';

    // dash motion state (driven in update)
    this._dashT = 0;
    this._dashVX = 0;
    this._dashVZ = 0;

    // Per-ability runtime slots.
    this._slots = [];
    this._slotById = {};
    const keyOverrides = opts.keys || {};
    for (let i = 0; i < ABILITIES.length; i++) {
      const def = ABILITIES[i];
      const slot = {
        def,
        key: keyOverrides[def.id] || def.key,
        cd: 0,          // cooldown remaining (s)
        active: 0,      // active duration remaining (s)
        // DOM refs + change-tracking
        el: null, glyphEl: null, cdEl: null, cdTextEl: null, fillEl: null,
        _cdShown: -1, _fillShown: -1, _cdText: '\u0000', _stateKey: -1,
        _lastTouch: 0,
      };
      this._slots.push(slot);
      this._slotById[def.id] = slot;
    }

    this._buildDom();
    this._bindKeys();
    if (opts.visible === false) this.setVisible(false);
    this._refreshDom();
    console.log('[AbilitySystem] divine powers ready');
  }

  // ============================================================ DOM
  _el(tag, id, cls, parent) {
    const e = document.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }

  _codeLabel(code) {
    if (!code) return '';
    if (code.indexOf('Key') === 0) return code.slice(3);
    if (code.indexOf('Digit') === 0) return code.slice(5);
    if (code.indexOf('Arrow') === 0) return code.slice(5, 6);
    const map = { ShiftLeft: 'SH', ShiftRight: 'SH', Space: 'SP', ControlLeft: 'CT', ControlRight: 'CT' };
    return map[code] || code;
  }

  _buildDom() {
    this._style = document.createElement('style');
    this._style.id = 'ab-style';
    this._style.textContent = STYLE;
    document.head.appendChild(this._style);

    this._flashEl = this._el('div', 'ab-flash', null, document.body);
    this._shieldEl = this._el('div', 'ab-shield', null, document.body);
    this._timeEl = this._el('div', 'ab-time', null, document.body);

    this._bar = this._el('div', 'ab-bar', null, document.body);
    for (let i = 0; i < this._slots.length; i++) {
      const s = this._slots[i];
      const slot = this._el('div', null, 'ab-slot', this._bar);
      if (s.def.ultimate) slot.classList.add('ab-ult');
      slot.dataset.ability = s.def.id;
      slot.style.setProperty('--ab-accent', s.def.color);
      // Paint order (bottom -> top): glyph, energy fill, cooldown shroud, labels.
      s.glyphEl = this._el('div', null, 'ab-glyph', slot);
      s.glyphEl.textContent = s.def.glyph;
      if (s.def.ultimate) s.fillEl = this._el('div', null, 'ab-fill', slot);
      s.cdEl = this._el('div', null, 'ab-cd', slot);
      const keyEl = this._el('div', null, 'ab-key', slot);
      keyEl.textContent = this._codeLabel(s.key);
      const nameEl = this._el('div', null, 'ab-name', slot);
      nameEl.textContent = s.def.name;
      s.cdTextEl = this._el('div', null, 'ab-cdtext', slot);
      s.el = slot;
      this._bindSlot(slot, s);
    }
  }

  _bindSlot(slot, s) {
    const onTouch = (e) => {
      e.preventDefault();
      s._lastTouch = Date.now();
      this.trigger(s.def.id);
    };
    const onClick = () => {
      if (Date.now() - s._lastTouch < 500) return;   // ignore the synthetic click after touch
      this.trigger(s.def.id);
    };
    slot.addEventListener('touchstart', onTouch, { passive: false });
    slot.addEventListener('click', onClick);
  }

  // ============================================================ input
  _bindKeys() {
    this._onKey = (e) => {
      if (this._disposed || !this._enabled) return;
      if (e.repeat) return;
      const tgt = e.target;
      if (tgt && tgt.tagName && /INPUT|TEXTAREA|SELECT/.test(tgt.tagName)) return;
      for (let i = 0; i < this._slots.length; i++) {
        if (this._slots[i].key === e.code) {
          this.trigger(this._slots[i].def.id);
          if (typeof e.preventDefault === 'function') e.preventDefault();
          return;
        }
      }
    };
    try { window.addEventListener('keydown', this._onKey); } catch (e) { /* noop */ }
  }

  // ============================================================ activation
  trigger(id) {
    if (this._disposed || !this._enabled) return false;
    const s = this._slotById[id];
    if (!s) return false;

    if (s.def.ultimate) {
      if (this._energy < 1) { this._deny(s); return false; }
    } else if (s.cd > 0) {
      this._deny(s); return false;
    }
    if (s.active > 0) return false;   // already running (shield/time)

    let ok = false;
    try { ok = this._activate(s); } catch (e) { ok = false; }
    if (!ok) return false;

    const cdMul = this._cooldownMul();
    s.cd = (s.def.cooldown || 0) * cdMul;
    if (s.def.duration > 0) s.active = s.def.duration;
    if (s.def.ultimate) this._energy = 0;

    this._flash(s.def.color, s.def.ultimate ? 0.55 : 0.26, id);
    this._pulse(s);
    return true;
  }

  _activate(s) {
    switch (s.def.id) {
      case 'dash':   return this._activateDash(s.def);
      case 'shield': return this._activateShield(s.def);
      case 'time':   return this._activateTime(s.def);
      case 'nova':   return this._activateNova(s.def);
      case 'heal':   return this._activateHeal(s.def);
      case 'ult':    return this._activateUlt(s.def);
      default:       return false;
    }
  }

  // Called when a duration-based ability (shield/time) runs out.
  _endAbility(s) {
    if (s.def.id === 'shield') this._endShield();
    else if (s.def.id === 'time') this._endTime();
  }

  // ---- Vayu Dash: a short wind-blink along horizontal facing (driven in update). ----
  _activateDash() {
    const p = this._getPlayer();
    if (!p || !p.quaternion) return false;
    _v1.set(0, 0, -1).applyQuaternion(p.quaternion);
    _v1.y = 0;
    if (_v1.lengthSq() < 1e-6) _v1.set(0, 0, -1);
    _v1.normalize();
    const dist = this.opts.dashDistance || 9;
    const dur = this.opts.dashDuration || 0.14;
    this._dashT = dur;
    this._dashVX = _v1.x * dist / dur;
    this._dashVZ = _v1.z * dist / dur;
    this.opts.audio?.playDash?.();
    // Optional pooled streak so the blink reads in-world.
    const fx = this.opts.effects;
    if (fx && p.position && typeof fx.motionTrail === 'function') {
      _v2.set(p.position.x + _v1.x * dist, p.position.y, p.position.z + _v1.z * dist);
      try { fx.motionTrail(p.position, _v2, 0.5, 0.85, 1.0, 0.2, 0.18); } catch (e) { /* noop */ }
    }
    return true;
  }

  // ---- Kavacha: temporary invulnerability. ----
  _activateShield() {
    if (typeof this.opts.setInvulnerable === 'function') {
      try { this.opts.setInvulnerable(true); } catch (e) { /* noop */ }
    }
    this._setShieldVisual(true);
    this.opts.audio?.playShield?.();
    return true;
  }
  _endShield() {
    if (typeof this.opts.setInvulnerable === 'function') {
      try { this.opts.setInvulnerable(false); } catch (e) { /* noop */ }
    }
    this._setShieldVisual(false);
  }

  // ---- Kala: time-slow / bullet-time. ----
  _activateTime(def) {
    if (typeof this.opts.setTimeScale === 'function') {
      try { this.opts.setTimeScale(def.timeScale || 0.35); } catch (e) { /* noop */ }
    }
    if (this._timeEl) this._timeEl.classList.add('ab-on');
    this.opts.audio?.playAbility?.();
    return true;
  }
  _endTime() {
    if (typeof this.opts.setTimeScale === 'function') {
      try { this.opts.setTimeScale(1); } catch (e) { /* noop */ }
    }
    if (this._timeEl) this._timeEl.classList.remove('ab-on');
  }

  // ---- Bhumi Astra (Shockwave nova): knock back + wound nearby foes. ----
  _activateNova(def) {
    const p = this._getPlayer();
    const list = this._getTargets();
    const px = p && p.position ? p.position.x : 0;
    const py = p && p.position ? p.position.y : 0;
    const pz = p && p.position ? p.position.z : 0;
    const R = def.radius || 18, R2 = R * R;
    const force = def.force || 22, dmg = def.damage || 60;
    const knock = (typeof this.opts.applyKnockback === 'function') ? this.opts.applyKnockback : null;

    if (list) {
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.alive || !t.position) continue;
        const dx = t.position.x - px, dz = t.position.z - pz;
        const d2 = dx * dx + dz * dz;
        if (d2 > R2) continue;
        const dist = Math.sqrt(d2) || 1;
        const nx = dx / dist, nz = dz / dist;
        _v2.set(t.position.x, t.position.y, t.position.z);
        try { t.onHit?.(dmg, _v2.clone()); } catch (e) { /* keep going */ }
        if (knock) {
          try { knock(t, nx, nz, force * (1 - 0.5 * dist / R)); } catch (e) { /* noop */ }
        }
      }
    }

    const fx = this.opts.effects;
    if (fx && p && p.position) {
      _v2.set(px, py, pz);
      try { if (typeof fx.shockwave === 'function') fx.shockwave(_v2, R * 0.5); } catch (e) { /* noop */ }
      try { if (typeof fx.shockRing === 'function') fx.shockRing(_v2, R, 1.0, 0.66, 0.3, { life: 0.5, peak: 0.95 }); } catch (e) { /* noop */ }
    }
    this.opts.audio?.playExplosion?.();
    return true;
  }

  // ---- Sanjivani: heal surge. ----
  _activateHeal(def) {
    if (typeof this.opts.healPlayer === 'function') {
      try { this.opts.healPlayer(def.heal || 3000); } catch (e) { /* noop */ }
    }
    this.opts.audio?.playHeal?.();
    return true;
  }

  // ---- Pashupatastra (Ultimate): damage every foe in a huge radius. ----
  _activateUlt(def) {
    const p = this._getPlayer();
    const list = this._getTargets();
    const px = p && p.position ? p.position.x : 0;
    const py = p && p.position ? p.position.y : 0;
    const pz = p && p.position ? p.position.z : 0;
    const R = def.radius || 90, R2 = R * R;
    const dmg = def.damage || 100000;
    const fx = this.opts.effects;
    const MAX_FX = 7;                 // cap the spectacle so a wipe stays A54-safe
    let fxCount = 0;

    if (list) {
      const stride = Math.max(1, Math.floor((list.length || 1) / MAX_FX));
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (!t || !t.alive || !t.position) continue;
        const dx = t.position.x - px, dz = t.position.z - pz;
        if (dx * dx + dz * dz > R2) continue;
        _v2.set(t.position.x, t.position.y, t.position.z);
        try { t.onHit?.(dmg, _v2.clone()); } catch (e) { /* keep going */ }
        if (fx && fxCount < MAX_FX && (i % stride) === 0 && typeof fx.explosion === 'function') {
          try { fx.explosion(_v2, 2.5); } catch (e) { /* noop */ }
          fxCount++;
        }
      }
    }

    if (fx && p && p.position) {
      _v2.set(px, py, pz);
      try { if (typeof fx.shockwave === 'function') fx.shockwave(_v2, R * 0.22); } catch (e) { /* noop */ }
      try { if (typeof fx.shockRing === 'function') fx.shockRing(_v2, R * 0.7, 1.0, 0.5, 0.4, { life: 0.7, peak: 1.0 }); } catch (e) { /* noop */ }
    }
    this.opts.audio?.playExplosion?.();
    this.opts.audio?.playUltimate?.();
    if (typeof this.opts.onShake === 'function') { try { this.opts.onShake(1.0); } catch (e) { /* noop */ } }
    return true;
  }

  // ============================================================ per-frame
  // dt MUST be the REAL (unscaled) frame delta so cooldowns/durations are wall-
  // clock even while Kala is slowing the sim.
  update(dt) {
    if (this._disposed) return;
    const d = (dt > 0 && dt < 0.5) ? dt : 0.016;

    // Energy regen for the Ultimate (buffs that lower cooldowns also speed it up).
    if (this._energy < 1) {
      const cdMul = this._cooldownMul();
      this._energy = Math.min(1, this._energy + d * (this._energyPerSec / (cdMul || 1)));
    }

    // Dash motion (independent of slot durations).
    if (this._dashT > 0) {
      const step = Math.min(d, this._dashT);
      const p = this._getPlayer();
      if (p && p.position) {
        let nx = p.position.x + this._dashVX * step;
        let nz = p.position.z + this._dashVZ * step;
        const hb = this.opts.worldHalfSize;
        if (hb) {
          if (nx < -hb) nx = -hb; else if (nx > hb) nx = hb;
          if (nz < -hb) nz = -hb; else if (nz > hb) nz = hb;
        }
        p.position.x = nx;
        p.position.z = nz;
      }
      this._dashT -= step;
    }

    // Cooldowns + active durations.
    for (let i = 0; i < this._slots.length; i++) {
      const s = this._slots[i];
      if (s.cd > 0) { s.cd -= d; if (s.cd < 0) s.cd = 0; }
      if (s.active > 0) {
        s.active -= d;
        if (s.active <= 0) { s.active = 0; this._endAbility(s); }
      }
    }

    // Activation flash fade.
    if (this._flashA > 0) {
      this._flashA = Math.max(0, this._flashA - d * FLASH_DECAY);
      if (this._flashEl) this._flashEl.style.opacity = this._flashA.toFixed(3);
    }

    this._refreshDom();
  }

  // ============================================================ HUD refresh
  _refreshDom() {
    for (let i = 0; i < this._slots.length; i++) {
      const s = this._slots[i];
      let ready, cdFrac, cdText;
      if (s.def.ultimate) {
        ready = this._energy >= 1;
        cdFrac = 0;                                // ult uses the bright energy fill, not the dark shroud
        cdText = ready ? '' : Math.round(this._energy * 100) + '%';
        const fillPct = Math.round(this._energy * 100);
        if (s._fillShown !== fillPct && s.fillEl) { s._fillShown = fillPct; s.fillEl.style.height = fillPct + '%'; }
      } else {
        const cdMax = s.def.cooldown || 1;
        ready = s.cd <= 0;
        cdFrac = ready ? 0 : s.cd / cdMax;
        cdText = ready ? '' : (s.cd >= 10 ? String(Math.ceil(s.cd)) : s.cd.toFixed(1));
      }
      const active = s.active > 0;

      const hp = Math.round(cdFrac * 100);
      if (s._cdShown !== hp && s.cdEl) { s._cdShown = hp; s.cdEl.style.height = hp + '%'; }
      if (s._cdText !== cdText && s.cdTextEl) { s._cdText = cdText; s.cdTextEl.textContent = cdText; }

      const stateKey = (ready ? 1 : 0) | (active ? 2 : 0);
      if (s._stateKey !== stateKey) {
        s._stateKey = stateKey;
        s.el.classList.toggle('ab-ready', ready && !active);
        s.el.classList.toggle('ab-active', active);
        s.el.classList.toggle('ab-cool', !ready && !active);
      }
    }
  }

  // ============================================================ feedback
  _flash(color, intensity, kind) {
    if (!this._flashEl) return;
    if (this._flashKind !== kind) {
      this._flashKind = kind;
      this._flashEl.style.background =
        'radial-gradient(ellipse at center, ' + this._rgba(color, 0) + ' 35%, ' + this._rgba(color, 0.75) + ' 100%)';
    }
    this._flashA = Math.max(this._flashA, intensity);
    this._flashEl.style.opacity = this._flashA.toFixed(3);
  }

  _rgba(hex, a) {
    let r = 255, g = 215, b = 107;
    if (typeof hex === 'string' && hex[0] === '#' && hex.length >= 7) {
      r = parseInt(hex.slice(1, 3), 16);
      g = parseInt(hex.slice(3, 5), 16);
      b = parseInt(hex.slice(5, 7), 16);
    }
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
  }

  _pulse(s) {
    const el = s.el;
    if (!el) return;
    el.classList.remove('ab-fire');
    void el.offsetWidth;            // reflow so the animation re-triggers
    el.classList.add('ab-fire');
  }

  _deny(s) {
    const el = s.el;
    if (!el) return;
    el.classList.remove('ab-deny');
    void el.offsetWidth;
    el.classList.add('ab-deny');
  }

  _setShieldVisual(on) {
    if (this._shieldEl) this._shieldEl.classList.toggle('ab-on', !!on);
  }

  // ============================================================ helpers
  _getPlayer() {
    const fn = this.opts.getPlayer;
    if (typeof fn !== 'function') return null;
    try { return fn(); } catch (e) { return null; }
  }

  _getTargets() {
    const fn = this.opts.getTargets;
    if (typeof fn !== 'function') return null;
    try { return fn(); } catch (e) { return null; }
  }

  getModifiersSafe() {
    const fn = this.opts.getModifiers;
    if (typeof fn !== 'function') return null;
    try { return fn(); } catch (e) { return null; }
  }

  _cooldownMul() {
    const m = this.getModifiersSafe();
    const v = m && typeof m.cooldownMul === 'number' ? m.cooldownMul : 1;
    return v > 0 ? v : 1;
  }

  // ============================================================ public misc
  notifyKill(n = 1) {
    const k = (n | 0) || 1;
    this._energy = Math.min(1, this._energy + this._energyPerKill * k);
  }

  get energy() { return this._energy; }

  isReady(id) {
    const s = this._slotById[id];
    if (!s) return false;
    return s.def.ultimate ? this._energy >= 1 : (s.cd <= 0 && s.active <= 0);
  }

  isActive(id) {
    const s = this._slotById[id];
    return s ? s.active > 0 : false;
  }

  setEnabled(on) {
    this._enabled = !!on;
  }

  setVisible(on) {
    if (this._bar) this._bar.style.display = on ? 'flex' : 'none';
  }

  reset() {
    // End any live effects so we never leave the sim slowed / the player immortal.
    this._endShield();
    this._endTime();
    this._dashT = 0;
    this._energy = 0;
    this._flashA = 0;
    if (this._flashEl) this._flashEl.style.opacity = '0';
    for (let i = 0; i < this._slots.length; i++) {
      const s = this._slots[i];
      s.cd = 0; s.active = 0;
      s._cdShown = -1; s._fillShown = -1; s._cdText = '\u0000'; s._stateKey = -1;
    }
    this._refreshDom();
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    // Restore world state in case an effect was live at teardown.
    try { this._endShield(); } catch (e) { /* noop */ }
    try { this._endTime(); } catch (e) { /* noop */ }
    if (this._onKey) { try { window.removeEventListener('keydown', this._onKey); } catch (e) { /* noop */ } }
    const nodes = [this._style, this._bar, this._flashEl, this._shieldEl, this._timeEl];
    for (const n of nodes) { if (n && n.parentNode) n.parentNode.removeChild(n); }
  }
}

export default AbilitySystem;
