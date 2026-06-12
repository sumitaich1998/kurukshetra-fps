import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { AbilitySystem } from '../../src/game/abilities.js';
import AbilityDefault from '../../src/game/abilities.js';

function player(x = 0, y = 1.7, z = 0) {
  const o = new THREE.Object3D();
  o.position.set(x, y, z);
  return o;
}
function foe(x, y, z, r = 1) {
  return { position: new THREE.Vector3(x, y, z), radius: r, alive: true, onHit: vi.fn() };
}

let made = [];
function make(opts = {}) { const a = new AbilitySystem(opts); made.push(a); return a; }
afterEach(() => { for (const a of made) { try { a.dispose(); } catch (e) {} } made = []; });

// update() treats dt >= 0.5 as a stall (uses 0.016), so advance in small steps.
function advance(a, time, step = 0.1) {
  let t = 0;
  while (t < time) { a.update(step); t += step; }
}

describe('construction', () => {
  it('default export is the class; builds the ability bar', () => {
    expect(AbilityDefault).toBe(AbilitySystem);
    make();
    expect(document.getElementById('ab-bar')).toBeTruthy();
    expect(document.getElementById('ab-shield')).toBeTruthy();
  });
  it('all six abilities are present and start ready except the ult', () => {
    const a = make();
    for (const id of ['dash', 'shield', 'time', 'nova', 'heal']) expect(a.isReady(id)).toBe(true);
    expect(a.isReady('ult')).toBe(false); // energy-gated
    expect(a.energy).toBe(0);
  });
});

describe('cooldown abilities', () => {
  it('nova damages + knocks back nearby foes and goes on cooldown', () => {
    const knock = vi.fn();
    const near = foe(0, 1, 3);
    const far = foe(0, 1, 100);
    const a = make({ getPlayer: () => player(), getTargets: () => [near, far], applyKnockback: knock });
    expect(a.trigger('nova')).toBe(true);
    expect(a.isReady('nova')).toBe(false);
    // the near foe is hit; the distant foe (100u) is out of the 18u radius
    expect(near.onHit).toHaveBeenCalled();
    expect(far.onHit).not.toHaveBeenCalled();
    expect(knock).toHaveBeenCalled();
  });
  it('a cooldown ability is denied while cooling, then ready after the cd elapses', () => {
    const a = make({ getPlayer: () => player(), getTargets: () => [] });
    a.trigger('nova');
    expect(a.trigger('nova')).toBe(false);
    advance(a, 13); // far longer than the 12s cd
    expect(a.isReady('nova')).toBe(true);
  });
  it('heal calls healPlayer', () => {
    const healPlayer = vi.fn();
    const a = make({ healPlayer });
    a.trigger('heal');
    expect(healPlayer).toHaveBeenCalled();
  });
});

describe('shield (duration + invuln)', () => {
  it('toggles invulnerability on then off when the duration ends', () => {
    const setInvulnerable = vi.fn();
    const a = make({ setInvulnerable });
    a.trigger('shield');
    expect(setInvulnerable).toHaveBeenCalledWith(true);
    expect(a.isActive('shield')).toBe(true);
    advance(a, 6); // shield duration is 5s
    expect(setInvulnerable).toHaveBeenLastCalledWith(false);
    expect(a.isActive('shield')).toBe(false);
  });
});

describe('time (bullet-time)', () => {
  it('scales sim time down then restores it', () => {
    const setTimeScale = vi.fn();
    const a = make({ setTimeScale });
    a.trigger('time');
    expect(setTimeScale).toHaveBeenCalledWith(0.35);
    advance(a, 6); // time duration is 5s
    expect(setTimeScale).toHaveBeenLastCalledWith(1);
  });
});

describe('dash', () => {
  it('moves the player along facing over its duration, clamped to world bounds', () => {
    const p = player(0, 1.7, 0);
    const a = make({ getPlayer: () => p, worldHalfSize: 5, dashDistance: 100 });
    expect(a.trigger('dash')).toBe(true);
    a.update(0.1);
    a.update(0.1);
    expect(Math.abs(p.position.x)).toBeLessThanOrEqual(5 + 1e-6);
    expect(Math.abs(p.position.z)).toBeLessThanOrEqual(5 + 1e-6);
  });
  it('dash fails without a player', () => {
    const a = make({ getPlayer: () => null });
    expect(a.trigger('dash')).toBe(false);
  });
});

describe('ultimate (energy gated)', () => {
  it('is denied at <100% energy and fires once full', () => {
    const a = make({ getPlayer: () => player(), getTargets: () => [foe(0, 1, 5)] });
    expect(a.trigger('ult')).toBe(false); // no energy
    a.notifyKill(100); // saturate energy
    expect(a.energy).toBe(1);
    const ok = a.trigger('ult');
    expect(ok).toBe(true);
    expect(a.energy).toBe(0); // consumed
  });
  it('notifyKill accumulates energy', () => {
    const a = make();
    a.notifyKill(1);
    expect(a.energy).toBeGreaterThan(0);
    expect(a.energy).toBeLessThan(1);
  });
  it('energy regenerates over time', () => {
    const a = make();
    advance(a, 10);
    expect(a.energy).toBeGreaterThan(0);
  });
});

describe('cooldown modifiers', () => {
  it('cooldownMul shortens cooldowns', () => {
    const a = make({ getModifiers: () => ({ cooldownMul: 0.5 }) });
    a.trigger('nova');
    const slot = a._slotById.nova;
    expect(slot.cd).toBeCloseTo(slot.def.cooldown * 0.5, 5);
  });
});

describe('input + lifecycle', () => {
  it('key bindings trigger abilities', () => {
    const healPlayer = vi.fn();
    const a = make({ healPlayer });
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH' })); // heal
    expect(healPlayer).toHaveBeenCalled();
  });
  it('key overrides remap an ability', () => {
    const healPlayer = vi.fn();
    const a = make({ healPlayer, keys: { heal: 'KeyZ' } });
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ' }));
    expect(healPlayer).toHaveBeenCalled();
  });
  it('setEnabled(false) gates triggers', () => {
    const healPlayer = vi.fn();
    const a = make({ healPlayer });
    a.setEnabled(false);
    expect(a.trigger('heal')).toBe(false);
    expect(healPlayer).not.toHaveBeenCalled();
  });
  it('reset clears cooldowns + ends live effects', () => {
    const setInvulnerable = vi.fn(); const setTimeScale = vi.fn();
    const a = make({ setInvulnerable, setTimeScale });
    a.trigger('shield'); a.trigger('time'); a.notifyKill(100);
    a.reset();
    expect(a.energy).toBe(0);
    expect(a.isReady('nova')).toBe(true);
    expect(setInvulnerable).toHaveBeenLastCalledWith(false);
    expect(setTimeScale).toHaveBeenLastCalledWith(1);
  });
  it('setVisible toggles the bar display', () => {
    const a = make();
    a.setVisible(false);
    expect(a._bar.style.display).toBe('none');
    a.setVisible(true);
    expect(a._bar.style.display).toBe('flex');
  });
  it('dispose restores world state + removes DOM', () => {
    const setInvulnerable = vi.fn(); const setTimeScale = vi.fn();
    const a = make({ setInvulnerable, setTimeScale });
    a.trigger('shield');
    a.dispose();
    expect(document.getElementById('ab-bar')).toBeNull();
    expect(setInvulnerable).toHaveBeenLastCalledWith(false);
  });
});
