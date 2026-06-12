/**
 * desktop/settings/store.js — a tiny reactive, localStorage-backed key/value store.
 *
 * This is the persistence primitive for the desktop (PC) build. It keeps a single
 * versioned JSON *document* in one localStorage key and gives every other module a
 * clean, framework-agnostic API:
 *
 *     const store = createStore({ key: 'kurukshetra.pc', version: 1, defaults });
 *     store.get('audio.master', 0.8);          // dot-path read, with fallback
 *     store.set('audio.master', 0.5);          // dot-path write (persisted, debounced)
 *     store.update('progression.kills', n => (n || 0) + 1);
 *     const off = store.subscribe('audio', v => render(v));   // reactive
 *     off();                                                   // unsubscribe
 *
 * Design goals:
 *   - Zero dependencies. Works in any browser; degrades to an in-memory store when
 *     localStorage is unavailable (private mode / disabled), never throwing.
 *   - Atomic + cheap: the whole document is one JSON blob, written behind a small
 *     debounce so dragging a volume/sensitivity slider doesn't thrash storage.
 *   - Reactive: subscribe to a dot-path; child writes notify ancestor subscribers
 *     and vice-versa, plus a '*' wildcard for "anything changed".
 *   - Cross-tab consistent: mirrors the native `storage` event so two open windows
 *     stay in sync.
 *   - Migratable: a `version` + `migrate(doc, fromVersion)` hook lets the schema
 *     evolve without wiping a player's saved settings.
 *   - Bridgeable: `alias(path, { key })` maps a store path onto a *pre-existing*
 *     flat localStorage key (e.g. the graphics lane's `kurukshetra.quality`) so the
 *     store can unify scattered legacy keys WITHOUT those lanes having to change.
 *
 * Nothing here is desktop-specific; `settings.js` builds the game's settings/save
 * facade on top of it. See INTEGRATION.md for how the lanes hook in.
 */

const isBrowser = typeof window !== 'undefined';

/** Detect a usable localStorage (guards private-mode + disabled-storage throws). */
function detectStorage() {
  try {
    if (typeof localStorage === 'undefined' || localStorage == null) return null;
    const probe = '__kpc_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    return localStorage;
  } catch (e) {
    return null;
  }
}

/** Structured-clone with a JSON fallback so callers never share mutable refs. */
function clone(value) {
  if (value == null || typeof value !== 'object') return value;
  try {
    if (typeof structuredClone === 'function') return structuredClone(value);
  } catch (e) { /* fall through to JSON */ }
  try { return JSON.parse(JSON.stringify(value)); } catch (e) { return value; }
}

/** Shallow type check for plain objects (not arrays / null). */
function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

/** Deep-merge `source` into `target` (objects merge, everything else overwrites). */
function deepMerge(target, source) {
  if (!isPlainObject(target) || !isPlainObject(source)) return clone(source);
  const out = clone(target);
  for (const k of Object.keys(source)) {
    const sv = source[k];
    out[k] = isPlainObject(sv) && isPlainObject(out[k]) ? deepMerge(out[k], sv) : clone(sv);
  }
  return out;
}

const PATH_SEP = '.';
const splitPath = (path) => (path == null || path === '' ? [] : String(path).split(PATH_SEP));

function getPath(obj, path) {
  const parts = splitPath(path);
  let cur = obj;
  for (const p of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[p];
  }
  return cur;
}

/** Immutably set `path` to `value`, returning a NEW root (or the same if unchanged). */
function setPath(obj, path, value) {
  const parts = splitPath(path);
  if (parts.length === 0) return value;
  const root = isPlainObject(obj) ? { ...obj } : {};
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    cur[key] = isPlainObject(cur[key]) ? { ...cur[key] } : {};
    cur = cur[key];
  }
  cur[parts[parts.length - 1]] = value;
  return root;
}

/** Immutably delete `path`, returning a NEW root. No-op if the path is absent. */
function deletePath(obj, path) {
  const parts = splitPath(path);
  if (parts.length === 0) return obj;
  if (!isPlainObject(obj)) return obj;
  const root = { ...obj };
  let cur = root;
  for (let i = 0; i < parts.length - 1; i++) {
    const key = parts[i];
    if (!isPlainObject(cur[key])) return root; // nothing to delete
    cur[key] = { ...cur[key] };
    cur = cur[key];
  }
  delete cur[parts[parts.length - 1]];
  return root;
}

/** True when `a` and `b` name the same path or one is an ancestor of the other. */
function pathsRelated(a, b) {
  if (a === b) return true;
  if (a === '' || b === '') return true; // root relates to everything
  return a.startsWith(b + PATH_SEP) || b.startsWith(a + PATH_SEP);
}

function shallowJSONEqual(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (e) { return a === b; }
}

/**
 * Create a store instance.
 *
 * @param {Object}   opts
 * @param {string}   opts.key           localStorage key for the JSON document.
 * @param {number}   [opts.version=1]   schema version (stored as `__v`).
 * @param {Object}   [opts.defaults={}] default document (deep-merged under loaded data).
 * @param {Function} [opts.migrate]     (doc, fromVersion) => doc, run when versions differ.
 * @param {number}   [opts.writeDelay=120] debounce (ms) before persisting writes.
 */
export function createStore(opts = {}) {
  const KEY = opts.key || 'kurukshetra.pc';
  const VERSION = Number.isFinite(opts.version) ? opts.version : 1;
  const defaults = isPlainObject(opts.defaults) ? opts.defaults : {};
  const migrate = typeof opts.migrate === 'function' ? opts.migrate : null;
  const writeDelay = Number.isFinite(opts.writeDelay) ? opts.writeDelay : 120;

  const storage = detectStorage();
  /** path -> { key, decode, encode, defaultValue } for bridged external keys. */
  const aliases = new Map();
  /** external-localStorage-key -> store-path, for the `storage` event reverse map. */
  const aliasByKey = new Map();
  /** path -> Set<callback> */
  const listeners = new Map();

  let doc = loadDocument();
  let writeTimer = null;

  // ── document load / persist ────────────────────────────────────────────────
  function loadDocument() {
    let raw = null;
    if (storage) {
      try { raw = storage.getItem(KEY); } catch (e) { raw = null; }
    }
    let parsed = null;
    if (raw) {
      try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
    }
    if (!isPlainObject(parsed)) {
      return deepMerge(defaults, { __v: VERSION });
    }
    // Run migrations if the persisted schema is older/newer than ours.
    if (parsed.__v !== VERSION && migrate) {
      try {
        const migrated = migrate(clone(parsed), parsed.__v);
        if (isPlainObject(migrated)) parsed = migrated;
      } catch (e) { /* keep the un-migrated doc rather than lose data */ }
    }
    parsed.__v = VERSION;
    // Backfill any new default keys the saved doc predates.
    return deepMerge(defaults, parsed);
  }

  function persistNow() {
    if (writeTimer) { clearTimeout(writeTimer); writeTimer = null; }
    if (!storage) return;
    try { storage.setItem(KEY, JSON.stringify(doc)); } catch (e) { /* quota / disabled */ }
  }

  function schedulePersist() {
    if (!storage) return;
    if (writeDelay <= 0) { persistNow(); return; }
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = setTimeout(persistNow, writeDelay);
  }

  // ── notification ───────────────────────────────────────────────────────────
  function notify(changedPath) {
    for (const [subPath, set] of listeners) {
      if (subPath === '*' || pathsRelated(subPath, changedPath)) {
        const value = subPath === '*' ? snapshot() : get(subPath);
        for (const cb of set) {
          try { cb(value, subPath, changedPath); } catch (e) { /* keep others alive */ }
        }
      }
    }
  }

  // ── aliases (bridge a store path onto a raw external localStorage key) ───────
  function readAlias(a) {
    if (!storage) return a.defaultValue;
    let raw = null;
    try { raw = storage.getItem(a.key); } catch (e) { raw = null; }
    if (raw == null) return a.defaultValue;
    try {
      const v = a.decode ? a.decode(raw) : raw;
      return v == null ? a.defaultValue : v;
    } catch (e) { return a.defaultValue; }
  }

  function writeAlias(a, value) {
    if (!storage) return;
    try {
      if (value == null) { storage.removeItem(a.key); return; }
      const raw = a.encode ? a.encode(value) : String(value);
      storage.setItem(a.key, raw);
    } catch (e) { /* quota / disabled */ }
  }

  /**
   * Bridge `path` onto a pre-existing flat localStorage `key`. Reads/writes of the
   * path go straight to that key (the alias is the source of truth), so the store
   * stays consistent with whichever lane already owns the key — no edits needed
   * there. `decode`/`encode` translate the raw string; `defaultValue` is returned
   * when the key is absent.
   */
  function alias(path, cfg = {}) {
    if (!path || !cfg.key) return api;
    const a = {
      key: cfg.key,
      decode: typeof cfg.decode === 'function' ? cfg.decode : null,
      encode: typeof cfg.encode === 'function' ? cfg.encode : null,
      defaultValue: cfg.defaultValue,
    };
    aliases.set(path, a);
    aliasByKey.set(a.key, path);
    return api;
  }

  // ── core read / write ───────────────────────────────────────────────────────
  function get(path, fallback) {
    if (path == null || path === '') return snapshot();
    const a = aliases.get(path);
    if (a) {
      const v = readAlias(a);
      return v === undefined ? fallback : v;
    }
    const v = getPath(doc, path);
    return v === undefined ? fallback : clone(v);
  }

  function set(path, value) {
    if (path == null || path === '') return api;
    const a = aliases.get(path);
    if (a) {
      const prev = readAlias(a);
      if (shallowJSONEqual(prev, value)) return api;
      writeAlias(a, value);
      notify(path);
      return api;
    }
    const prev = getPath(doc, path);
    if (shallowJSONEqual(prev, value)) return api;
    doc = setPath(doc, path, clone(value));
    schedulePersist();
    notify(path);
    return api;
  }

  function update(path, fn, fallback) {
    const next = typeof fn === 'function' ? fn(get(path, fallback)) : fn;
    return set(path, next);
  }

  function has(path) {
    const a = aliases.get(path);
    if (a) {
      if (!storage) return false;
      try { return storage.getItem(a.key) != null; } catch (e) { return false; }
    }
    return getPath(doc, path) !== undefined;
  }

  function remove(path) {
    if (path == null || path === '') return api;
    const a = aliases.get(path);
    if (a) { writeAlias(a, null); notify(path); return api; }
    if (getPath(doc, path) === undefined) return api;
    doc = deletePath(doc, path);
    schedulePersist();
    notify(path);
    return api;
  }

  /** Reset the whole document (or a subtree) back to its default value. */
  function reset(path) {
    if (path == null || path === '') {
      doc = deepMerge(defaults, { __v: VERSION });
      schedulePersist();
      notify('');
      return api;
    }
    return set(path, clone(getPath(defaults, path)));
  }

  /** Deep copy of the document merged with current alias values. */
  function snapshot() {
    const out = clone(doc);
    for (const [path, a] of aliases) {
      const v = readAlias(a);
      if (v !== undefined) setIntoSnapshot(out, path, v);
    }
    return out;
  }
  function setIntoSnapshot(root, path, value) {
    const parts = splitPath(path);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!isPlainObject(cur[parts[i]])) cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = value;
  }

  // ── subscriptions ────────────────────────────────────────────────────────────
  function subscribe(path, cb) {
    // subscribe(cb) === subscribe everything.
    if (typeof path === 'function') { cb = path; path = '*'; }
    if (typeof cb !== 'function') return () => {};
    const key = path == null || path === '' ? '*' : path;
    if (!listeners.has(key)) listeners.set(key, new Set());
    listeners.get(key).add(cb);
    return () => {
      const set = listeners.get(key);
      if (set) { set.delete(cb); if (set.size === 0) listeners.delete(key); }
    };
  }

  // ── export / import (save backups) ───────────────────────────────────────────
  function exportJSON(pretty = false) {
    return JSON.stringify(snapshot(), null, pretty ? 2 : 0);
  }

  function importData(input, { merge = true } = {}) {
    let data = input;
    if (typeof input === 'string') {
      try { data = JSON.parse(input); } catch (e) { return false; }
    }
    if (!isPlainObject(data)) return false;
    // Route aliased paths to their external keys; everything else into the doc.
    const docPart = clone(data);
    for (const [path, a] of aliases) {
      const v = getPath(data, path);
      if (v !== undefined) { writeAlias(a, v); }
      // strip alias paths from the doc copy so they don't double-store
      stripPath(docPart, path);
    }
    doc = merge ? deepMerge(doc, docPart) : deepMerge(defaults, docPart);
    doc.__v = VERSION;
    persistNow();
    notify('');
    return true;
  }
  function stripPath(root, path) {
    const parts = splitPath(path);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      if (!isPlainObject(cur[parts[i]])) return;
      cur = cur[parts[i]];
    }
    if (isPlainObject(cur)) delete cur[parts[parts.length - 1]];
  }

  // ── cross-tab + lifecycle wiring ─────────────────────────────────────────────
  function onStorage(e) {
    if (!e) return;
    if (e.key === KEY) {
      const before = doc;
      doc = loadDocument();
      if (!shallowJSONEqual(before, doc)) notify('');
      return;
    }
    if (e.key != null && aliasByKey.has(e.key)) {
      notify(aliasByKey.get(e.key));
    }
  }
  function onHide() { persistNow(); }

  if (isBrowser) {
    try {
      window.addEventListener('storage', onStorage);
      window.addEventListener('pagehide', onHide);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') persistNow();
      });
    } catch (e) { /* non-DOM host */ }
  }

  function destroy() {
    persistNow();
    listeners.clear();
    if (isBrowser) {
      try {
        window.removeEventListener('storage', onStorage);
        window.removeEventListener('pagehide', onHide);
      } catch (e) { /* noop */ }
    }
  }

  const api = {
    get, set, update, has, remove, reset,
    subscribe, snapshot, alias,
    keys: () => Object.keys(doc).filter((k) => k !== '__v'),
    flush: persistNow,
    export: exportJSON, import: importData,
    destroy,
    get persistent() { return storage != null; },
    get version() { return VERSION; },
    get storageKey() { return KEY; },
  };
  return api;
}

export default createStore;
