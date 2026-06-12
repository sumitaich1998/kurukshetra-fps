import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as THREE from 'three';
import { AbilitySystem } from '../../src/game/abilities.js';

function player(x = 0, y = 1.7, z = 0) { const o = new THREE.Object3D(); o.position.set(x, y, z); return o; }
function foe(x, y, z) { return { position: new THREE.Vector3(x, y, z), radius: 1, alive: true, onHit: vi.fn() }; }
function advance(a, t, step = 0.1) { let acc = 0; while (acc < t) { a.update(step); acc += step; } }

let made = [];
afterEach(() => { for (const a of made) { try { a.dispose(); } catch (e) {} } made = []; });
function make(opts = {}) { const a = new AbilitySystem(opts); made.push(a); return a; }

describe('ability FX + knockback + shake branches', () => {
  it('nova fires shockwave/shockRing + knockback; ult fires explosions + onShake', () => {
    const near = foe(0, 1, 4); const near2 = foe(2, 1, 2); const far = foe(0, 1, 200);
    const fx = { shockwave: vi.fn(), shockRing: vi.fn(), explosion: vi.fn() };
    const applyKnockback = vi.fn(); const onShake = vi.fn();
    const a = make({ getPlayer: () => player(), getTargets: () => [near, near2, far], effects: fx, applyKnockback, onShake });
    a.trigger('nova');
    expect(fx.shockwave).toHaveBeenCalled();
    expect(fx.shockRing).toHaveBeenCalled();
    expect(applyKnockback).toHaveBeenCalled();
    a.notifyKill(100);
    a.trigger('ult');
    expect(fx.explosion).toHaveBeenCalled();
    expect(onShake).toHaveBeenCalled();
  });

  it('dash uses worldHalfSize clamp + motionTrail FX', () => {
    const fx = { motionTrail: vi.fn() };
    const p = player();
    const a = make({ getPlayer: () => p, effects: fx, worldHalfSize: 3, dashDistance: 100 });
    a.trigger('dash');
    advance(a, 0.3);
    expect(fx.motionTrail).toHaveBeenCalled();
    expect(Math.abs(p.position.x)).toBeLessThanOrEqual(3 + 1e-6);
  });
});

describe('cooldown modifiers + energy economy branches', () => {
  it('cooldownMul from getModifiers scales cooldown + energy regen', () => {
    const a = make({ getModifiers: () => ({ cooldownMul: 0.5 }) });
    a.trigger('nova');
    expect(a._slotById.nova.cd).toBeCloseTo(a._slotById.nova.def.cooldown * 0.5, 5);
    advance(a, 5);
    expect(a.energy).toBeGreaterThan(0);
  });
  it('getModifiersSafe tolerates a throwing hook (falls back to mul 1)', () => {
    const a = make({ getModifiers: () => { throw new Error('x'); } });
    expect(() => a.trigger('nova')).not.toThrow();
    expect(a._slotById.nova.cd).toBeCloseTo(a._slotById.nova.def.cooldown, 5);
  });
});

describe('activation guards + feedback DOM', () => {
  it('re-triggering an active duration ability is ignored', () => {
    const a = make();
    expect(a.trigger('shield')).toBe(true);
    expect(a.trigger('shield')).toBe(false); // already active
  });
  it('ult denied without energy fires the deny feedback', () => {
    const a = make();
    expect(a.trigger('ult')).toBe(false);
  });
  it('triggers each ability so every flash colour + _rgba path runs', () => {
    const a = make({ getPlayer: () => player(), getTargets: () => [foe(0, 1, 3)], healPlayer: vi.fn(), setInvulnerable: vi.fn(), setTimeScale: vi.fn() });
    for (const id of ['dash', 'shield', 'time', 'nova', 'heal']) { a.trigger(id); advance(a, 0.2); a.reset(); }
    a.notifyKill(100); a.trigger('ult');
    advance(a, 0.5);
  });
  it('touch on a slot triggers + suppresses the synthetic click', () => {
    const healPlayer = vi.fn();
    const a = make({ healPlayer });
    const healSlot = a._slotById.heal.el;
    healSlot.dispatchEvent(new Event('touchstart', { bubbles: true }));
    expect(healPlayer).toHaveBeenCalled();
    healPlayer.mockClear();
    healSlot.dispatchEvent(new MouseEvent('click', { bubbles: true })); // within 500ms -> ignored
    expect(healPlayer).not.toHaveBeenCalled();
  });
});

describe('lifecycle with live effects', () => {
  it('reset + dispose restore invuln + time-scale when an effect is live', () => {
    const setInvulnerable = vi.fn(); const setTimeScale = vi.fn();
    const a = make({ setInvulnerable, setTimeScale });
    a.trigger('shield'); a.trigger('time');
    a.dispose();
    expect(setInvulnerable).toHaveBeenLastCalledWith(false);
    expect(setTimeScale).toHaveBeenLastCalledWith(1);
  });
  it('setVisible toggles + isReady/isActive report state', () => {
    const a = make();
    a.setVisible(false); a.setVisible(true);
    expect(a.isReady('dash')).toBe(true);
    a.trigger('shield');
    expect(a.isActive('shield')).toBe(true);
    expect(a.isReady('nope')).toBe(false);
    expect(a.isActive('nope')).toBe(false);
  });
});
