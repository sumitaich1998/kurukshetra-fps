import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createStore } from '../../src/desktop/settings/store.js';
import createStoreDefault from '../../src/desktop/settings/store.js';

beforeEach(() => { try { localStorage.clear(); } catch (e) {} });

function store(opts = {}) {
  return createStore({ key: 'test.pc', version: 1, writeDelay: 0, ...opts });
}

describe('createStore basics', () => {
  it('default export === named export; reports persistence + meta', () => {
    expect(createStoreDefault).toBe(createStore);
    const s = store();
    expect(s.persistent).toBe(true);
    expect(s.version).toBe(1);
    expect(s.storageKey).toBe('test.pc');
  });
  it('get/set with dot paths + fallback', () => {
    const s = store({ defaults: { audio: { master: 0.8 } } });
    expect(s.get('audio.master')).toBe(0.8);
    expect(s.get('missing.key', 42)).toBe(42);
    s.set('audio.master', 0.5);
    expect(s.get('audio.master')).toBe(0.5);
    s.set('a.b.c', 'deep');
    expect(s.get('a.b.c')).toBe('deep');
  });
  it('set is a no-op when the value is unchanged (no notify)', () => {
    const s = store({ defaults: { x: 1 } });
    const cb = vi.fn();
    s.subscribe('x', cb);
    s.set('x', 1); // unchanged
    expect(cb).not.toHaveBeenCalled();
    s.set('x', 2);
    expect(cb).toHaveBeenCalledTimes(1);
  });
  it('update applies a function with fallback', () => {
    const s = store();
    s.update('kills', (n) => (n || 0) + 1, 0);
    s.update('kills', (n) => n + 1);
    expect(s.get('kills')).toBe(2);
  });
  it('has / remove / reset', () => {
    const s = store({ defaults: { a: { b: 1 } } });
    expect(s.has('a.b')).toBe(true);
    expect(s.has('a.z')).toBe(false);
    s.set('a.b', 9);
    s.remove('a.b');
    expect(s.has('a.b')).toBe(false);
    s.set('a.b', 5);
    s.reset('a.b'); // back to default 1
    expect(s.get('a.b')).toBe(1);
    s.set('a.b', 7);
    s.reset(); // whole-doc reset
    expect(s.get('a.b')).toBe(1);
  });
  it('keys() excludes the version marker', () => {
    const s = store({ defaults: { foo: 1, bar: 2 } });
    expect(s.keys().sort()).toEqual(['bar', 'foo']);
  });
});

describe('subscriptions', () => {
  it('ancestor + descendant + wildcard notifications', () => {
    const s = store({ defaults: { audio: { master: 1, sfx: 1 } } });
    const onAudio = vi.fn(); const onMaster = vi.fn(); const onAll = vi.fn();
    s.subscribe('audio', onAudio);
    s.subscribe('audio.master', onMaster);
    s.subscribe(onAll); // wildcard
    s.set('audio.master', 0.3);
    expect(onAudio).toHaveBeenCalled();   // ancestor notified
    expect(onMaster).toHaveBeenCalled();  // exact notified
    expect(onAll).toHaveBeenCalled();     // wildcard notified
  });
  it('unsubscribe stops notifications + isolates throwing listeners', () => {
    const s = store();
    const bad = vi.fn(() => { throw new Error('x'); });
    const good = vi.fn();
    s.subscribe('k', bad);
    const off = s.subscribe('k', good);
    s.set('k', 1);
    expect(good).toHaveBeenCalledTimes(1);
    off();
    s.set('k', 2);
    expect(good).toHaveBeenCalledTimes(1);
  });
});

describe('persistence + migration', () => {
  it('persists to localStorage and reloads into a new instance', () => {
    const s = store({ defaults: { v: 0 } });
    s.set('v', 99);
    s.flush();
    const s2 = store({ defaults: { v: 0 } });
    expect(s2.get('v')).toBe(99);
  });
  it('runs migrate() when the persisted version differs', () => {
    localStorage.setItem('test.pc', JSON.stringify({ __v: 1, old: 5 }));
    const migrate = vi.fn((doc) => ({ ...doc, migrated: true }));
    const s = createStore({ key: 'test.pc', version: 2, migrate, writeDelay: 0 });
    expect(migrate).toHaveBeenCalled();
    expect(s.get('migrated')).toBe(true);
    expect(s.version).toBe(2);
  });
  it('tolerates corrupt persisted JSON', () => {
    localStorage.setItem('test.pc', '{bad json');
    const s = store({ defaults: { ok: 1 } });
    expect(s.get('ok')).toBe(1);
  });
});

describe('aliases (bridge to a flat legacy key)', () => {
  it('reads + writes through the external key', () => {
    const s = store();
    s.alias('graphics.tier', { key: 'kurukshetra.quality', defaultValue: 'ultra' });
    expect(s.get('graphics.tier')).toBe('ultra'); // absent -> default
    s.set('graphics.tier', 'high');
    expect(localStorage.getItem('kurukshetra.quality')).toBe('high');
    expect(s.get('graphics.tier')).toBe('high');
    expect(s.has('graphics.tier')).toBe(true);
    s.remove('graphics.tier');
    expect(localStorage.getItem('kurukshetra.quality')).toBeNull();
  });
  it('encode/decode translate the raw string', () => {
    const s = store();
    s.alias('gfx.scale', { key: 'k.scale', decode: (r) => parseFloat(r), encode: (v) => String(v), defaultValue: 1 });
    s.set('gfx.scale', 1.5);
    expect(s.get('gfx.scale')).toBe(1.5);
    expect(localStorage.getItem('k.scale')).toBe('1.5');
  });
  it('snapshot folds alias values in', () => {
    const s = store({ defaults: { audio: { master: 1 } } });
    s.alias('graphics.tier', { key: 'kurukshetra.quality', defaultValue: 'ultra' });
    s.set('graphics.tier', 'low');
    const snap = s.snapshot();
    expect(snap.graphics.tier).toBe('low');
    expect(snap.audio.master).toBe(1);
  });
});

describe('export / import / destroy', () => {
  it('export then import round-trips', () => {
    const s = store({ defaults: { a: 1 } });
    s.set('a', 5); s.set('b.c', 'x');
    const json = s.export();
    const s2 = store({ defaults: { a: 1 } });
    expect(s2.import(json)).toBe(true);
    expect(s2.get('a')).toBe(5);
    expect(s2.get('b.c')).toBe('x');
    expect(s2.import('{bad')).toBe(false);
    expect(s2.import(42)).toBe(false);
  });
  it('destroy flushes + clears listeners', () => {
    const s = store();
    const cb = vi.fn();
    s.subscribe('x', cb);
    s.destroy();
    s.set('x', 1);
    expect(cb).not.toHaveBeenCalled();
  });
});
