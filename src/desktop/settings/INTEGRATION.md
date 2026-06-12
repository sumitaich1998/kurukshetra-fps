# Desktop persistence + PWA — INTEGRATION notes

This lane (`pc/pwa`) owns three things and **edits no other lane's files**:

| Area | Files |
| --- | --- |
| Service worker (offline + updates) | `public/sw.js` |
| Installable desktop manifest | `public/manifest.webmanifest`, `public/icons/screenshot-*.png` |
| Persistence / settings / save store | `src/desktop/settings/*` |

Everything below is **opt-in**: nothing breaks if the other lanes don't change a
line. The store is wired to the *exact* legacy `localStorage` keys the other lanes
already use (via `store.alias()`), so it's a drop-in superset they can adopt
incrementally. New imports go through the barrel:

```js
import { settings, initPwa, initSettings } from './desktop/settings/index.js';
```

No new npm dependencies were added.

---

## 1. The persistence store (`store.js`)

A tiny reactive, `localStorage`-backed key/value store. One versioned JSON
document lives under the key **`kurukshetra.pc`**.

```js
import { settings } from './desktop/settings/index.js';
const store = settings.store; // the raw store, if you want the generic API

store.get('audio.master', 0.8);              // dot-path read w/ fallback
store.set('audio.master', 0.5);              // write (persisted, debounced ~120ms)
store.update('progression.kills', n => (n||0)+1);
store.has('input.invertY');
store.remove('input.keybinds.reload');
store.reset('audio');                        // back to defaults (subtree or all)

const off = store.subscribe('audio', v => render(v)); // reactive; child writes fire
off();                                                // unsubscribe
store.subscribe('*', () => {});                       // "anything changed"

store.export(true);          // JSON string snapshot (settings + save) for backups
store.import(jsonOrObject);  // restore a snapshot
```

Guarantees:

- **Never throws.** Falls back to an in-memory store in private mode / when
  storage is disabled (`settings.persistent === false` tells you which).
- **Debounced writes** + flush on `pagehide`/tab-hide, so dragging a slider does
  not thrash `localStorage`.
- **Cross-tab sync** via the native `storage` event.
- **Migratable**: `createStore({ version, migrate })` — bump `SCHEMA_VERSION` in
  `settings.js` and add a `migrate(doc, fromVersion)` when the shape changes.

---

## 2. The settings facade (`settings.js`)

Typed, namespaced helpers + the legacy-key bridge. Use the shared singleton:

```js
import { settings } from './desktop/settings/index.js';

settings.graphics.getTier();            // 'ultra' (or saved tier / 'auto')
settings.graphics.setTier('high');
settings.audio.getMaster();             // 0.8
settings.audio.setMaster(0.5);
settings.input.getSensitivity();        // 1.0  (multiplier, 1 = engine default)
settings.input.setInvertY(true);
settings.game.getHighScore();           // 0
settings.progression.getLegacySave();   // decoded kurukshetra.prog.save (or null)
settings.backup.export();               // full settings + save snapshot (JSON)
```

### Bridged vs. native keys

**Bridged** settings read/write the *same* flat `localStorage` keys the other
lanes already own — so reading/writing them through `settings` stays 100%
consistent with un-migrated code:

| `settings` path | Legacy key (unchanged owner) | Default |
| --- | --- | --- |
| `graphics.tier` | `kurukshetra.quality` | `ultra` |
| `graphics.map` | `kurukshetra.map` | `kurukshetra` |
| `audio.master` | `kurukshetra.masterVolume` | `0.8` |
| `input.sensitivity` | `kurukshetra.sensitivity` | `1.0` |
| `input.haptics` | `kurukshetra.haptics` | `true` |
| `game.difficulty` | `kurukshetra.difficulty` | `pilgrim` |
| `game.mode` | `kurukshetra.mode` | `endless` |
| `game.highScore` | `kurukshetra.highScore` | `0` |
| `game.customMapLink` | `kurukshetra.customMapLink` | `''` |
| `game.howtoSeen` | `kurukshetra.howtoSeen` | `false` |
| `saves.progression` | `kurukshetra.prog.save` | `null` |

**Native** settings (new — had no home before; stored inside `kurukshetra.pc`):

- `graphics.fpsCounter`, `graphics.fullscreen`
- `audio.music`, `audio.sfx`, `audio.muted`
- `input.invertY`, `input.smoothing`, `input.keybinds`
- `progression.*` (store-owned progression extras)

---

## 3. How `main.js` hooks in (recommended — 1 import)

Add this once, near the other desktop imports. It registers the service worker
**and** wires the "update available" prompt. `initPwa()` is idempotent, so it is
safe alongside the existing inline `navigator.serviceWorker.register('./sw.js')`
in `index.html` (you can leave that as-is or delete it — your choice).

```js
import { initPwa, initSettings } from './desktop/settings/index.js';

const settings = initSettings(); // shared facade (also just `import { settings }`)
initPwa();                       // SW + themed "A new version is ready — Reload"
```

Optional: drive the update prompt with your own UI instead of the built-in toast:

```js
initPwa({
  showDefaultPrompt: false,
  onUpdateAvailable: (applyUpdate) => myUi.show('Update ready', applyUpdate),
});
```

---

## 4. Per-lane adoption (each is optional, none required)

### Graphics / quality lane (`src/desktop/quality/desktopTier.js`, `main.js`)

It already reads/writes `kurukshetra.quality`. Because the store aliases
`graphics.tier` → that key, you can migrate with zero behavior change:

```js
// before:  const saved = localStorage.getItem('kurukshetra.quality');
// after:
import { settings } from '../settings/index.js';
const saved = settings.graphics.getTier();          // same value, typed default

// before:  localStorage.setItem(QUALITY_PREF_KEY, tier);   // main.js ~L914
// after:
settings.graphics.setTier(tier);                    // writes the same key + notifies
```

Subscribe to react live (e.g. a settings UI in another tab/window):

```js
settings.graphics.subscribe('tier', (tier) => applyTier(tier));
```

### Audio (`engine/audio.js` driven from `main.js` / `GameDirector`)

Master volume is persisted by the GameDirector under `kurukshetra.masterVolume`.
To read it and react through the store:

```js
import { settings } from './desktop/settings/index.js';
audio.setMasterVolume(settings.audio.getMaster());
settings.audio.subscribe('master', (v) => audio.setMasterVolume(v));

// brand-new mixer settings (no legacy key needed):
audio.setMusicVolume(settings.audio.getMusic());
audio.setSfxVolume(settings.audio.getSfx());
```

### Input lane (`src/desktop/input.js`, `main.js`)

`setupDesktopInput()` already exposes `setSensitivityScale(mul)`. Drive it from
the store (sensitivity is bridged to `kurukshetra.sensitivity`):

```js
import { settings } from './desktop/settings/index.js';
const input = setupDesktopInput({ weapon, controller, /* … */ });

input.setSensitivityScale(settings.input.getSensitivity());
settings.input.subscribe('sensitivity', (m) => input.setSensitivityScale(m));

// future remap UI:
settings.input.setKeybind('reload', 'KeyR');
const binds = settings.input.getKeybinds();
```

### Progression (`src/game/progression.js`)

The existing private blob `kurukshetra.prog.save` is left untouched and owned by
that lane. The store exposes it **read-only** for backups and adds a namespace for
any new progression data:

```js
import { settings } from './desktop/settings/index.js';

const save = settings.progression.getLegacySave();   // decoded blob or null
settings.progression.set('totalPlaytimeMs', ms);     // new store-owned data

// "Backup / restore save" (desktop nicety):
const json = settings.backup.export();               // hand to a download
settings.backup.import(json);                         // restore from a file
```

---

## 5. Service worker (`public/sw.js`)

Behavior:

- **Navigations** → network-first, falling back to the cached app shell offline.
- **`/assets/*`, `/icons/*`** (content-hashed/immutable) → cache-first.
- **`/models/*`, `/textures/*`, `manifest`** → stale-while-revalidate.
- **Everything else** (dev modules under `/src`, `/@vite`, `/node_modules`) →
  passthrough, so **Vite dev + HMR are never touched**.
- Cross-origin requests (e.g. OSM tiles for custom maps) are never intercepted.

**Offline precache:** at install it precaches the app shell **and** parses
`index.html` to precache the built JS entry graph (the entry chunk + the
`three.js` modulepreload). Lazy chunks / GLB models / textures are cached on first
use, so after one online session the game plays fully offline.

**Updates (prompt-driven):** a new build installs but **waits** — it never swaps
code under a running match. `initPwa()` detects the waiting worker, prompts the
player, and on accept posts `{type:'SKIP_WAITING'}`; the worker activates, claims
clients, and the page reloads once.

**Cache versioning:** bump `CACHE_VERSION` (and `APP_VERSION`) at the top of
`sw.js` on each release; `activate` deletes every old `kurukshetra-pc-*` cache.

### Testing in Chrome (manual)

```bash
npm run build && npm run preview     # serves the built bundle on :4173
```

1. Open `http://localhost:4173` in Chrome → install via the address-bar
   **Install app** icon (the manifest screenshots/description show in the dialog).
2. Offline test: DevTools → Network → **Offline**, reload — the app shell + cached
   assets serve from the SW.
3. Update test: bump `CACHE_VERSION` in `sw.js`, rebuild, reload twice — the
   "A new version is ready — Reload" prompt appears (from `initPwa()`).
   Fallback without `initPwa()` wired: DevTools → Application → Service Workers →
   **skipWaiting**.

> Dev note: `npm run dev` registers the SW too, but its caching is scoped to
> built `/assets`, `/models`, `/textures`, `/icons` only, so HMR is unaffected.

---

## 6. Manifest (`public/manifest.webmanifest`)

Enriched for a polished desktop-Chrome install: longer `description`, `categories`,
two **wide screenshots**, `orientation: landscape`, `launch_handler:
focus-existing`, and **shortcuts** (jump list / right-click the app icon).

The map shortcuts use `./?map=<id>`. They open the game today (on the last-played
map). To make them authoritative, add this **3 lines** in `main.js` *before* it
reads `kurukshetra.map` (≈ line 87) — optional:

```js
const qpMap = new URL(location.href).searchParams.get('map');
if (qpMap) { try { localStorage.setItem('kurukshetra.map', qpMap); } catch (e) {} }
// …existing: const selectedMap = localStorage.getItem('kurukshetra.map') || 'kurukshetra';
```

> The screenshots in `public/icons/screenshot-*.png` are branded promo art (no
> real capture was possible in this lane's headless environment). Swap in real
> 1536×1024 (or any ≤ 3840×2160, ratio ≈ 1.5) captures anytime — just keep the
> `sizes` in the manifest matching the files.
