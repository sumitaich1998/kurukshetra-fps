# Contributing

<sub>🏠 [Home](README.md) • 🧭 [Docs](docs/README.md) • 📐 [Architecture](docs/ARCHITECTURE.md) • 🎮 [Gameplay](docs/GAMEPLAY.md) • 📜 [Credits](CREDITS.md) • 💚 [Code of Conduct](CODE_OF_CONDUCT.md) • 🗒️ [Changelog](CHANGELOG.md)</sub>

---

Thanks for your interest in **Kurukshetra FPS**! This guide covers local setup, the
conventions the codebase follows, and concrete recipes for the most common
extensions (adding a **map**, **weapon**, **enemy** or **ability**). Read
[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) first — it explains the world
contract and the quality/LOD system that almost every change touches.

**Ways to help:** report a [🐛 bug](.github/ISSUE_TEMPLATE/bug_report.md), request a
[✨ feature](.github/ISSUE_TEMPLATE/feature_request.md), improve the docs, or send a
PR (a [template](.github/PULL_REQUEST_TEMPLATE.md) guides you). All participation is
governed by our [Code of Conduct](CODE_OF_CONDUCT.md), and every notable change goes
in the [Changelog](CHANGELOG.md). New contributors and stars are very welcome. ⭐

**Contents**

- [Development setup](#development-setup)
- [Code conventions](#code-conventions)
- [Recipes](#recipes)
  - [Add a map](#add-a-map)
  - [Add a weapon](#add-a-weapon)
  - [Add an enemy faction](#add-an-enemy-faction)
  - [Add an ability or perk](#add-an-ability-or-perk)
- [Testing](#testing)
- [Pull requests](#pull-requests)
- [Working across the three ports](#working-across-the-three-ports)

---

## Development setup

```bash
npm install
npm run dev      # http://localhost:5173 (also reachable from a phone on your LAN)
```

Iterate in the browser; rebuild for the device with `npm run build`. See
[docs/BUILD.md](./docs/BUILD.md) for Android/VR/desktop packaging. No build step or
transpiler beyond Vite is required — the code is plain ES modules.

---

## Code conventions

The codebase is consistent and these patterns are load-bearing for performance and
decoupling — please match them:

- **Plain ES modules + Three.js.** No framework, no TypeScript, no JSX. Import
  Three.js addons from `three/addons/...` / `three/examples/jsm/...`.
- **Read the quality contract; never hard-code device assumptions.** Anything
  expensive must branch on `qualityManager.params` (shadows, particle caps, LOD
  distances, texture sizes, draw distance). Add new tunables to **all four tier
  presets** in [`src/engine/quality.js`](./src/engine/quality.js) and keep the
  `params` shape stable (other systems read it).
- **Allocation-free hot paths.** No `new` inside `update()`/per-frame loops. Use
  module-scoped scratch vectors (`const _v = new THREE.Vector3()`) and **object
  pools** (see `engine/effects.js`, `weapon.js`). Reuse arrays; don't rebuild them
  per frame.
- **Merge / instance geometry.** Worlds and entities build few draw calls via
  `InstancedMesh` and merged `BufferGeometry`. Use the **guarded** `mergeGeometries`
  wrapper the world generators share — raw merges crash on mixed index state.
- **Self-contained systems with scoped DOM.** Gameplay modules build their own DOM
  under a unique id/class prefix (`gd-`, `pg-`, `ab-`) + an injected `<style>`, and
  persist under the `kurukshetra.*` localStorage namespace. They import nothing from
  each other — cross-system effects arrive via **guarded callbacks** in `opts`
  (every external call is null-checked so a missing dependency degrades gracefully).
- **Respect the world contract.** Any map must return
  `{ terrainSampler, obstacleSampler, sun, ambient, sky, decorations, update }`
  unchanged (see [ARCHITECTURE.md](./docs/ARCHITECTURE.md#the-world-contract)).
- **Graceful degradation.** Missing data and absent features should fall back, not
  throw — use guarded callbacks (every external call null-checked) and sensible
  defaults so a missing dependency degrades gracefully.
- **Document modules with a header block.** Match the existing JSDoc-style banner
  comments that state purpose, public API and any FROZEN contracts.
- **Comments explain *why*, not *what*.** Don't narrate the code; note non-obvious
  intent, trade-offs and perf constraints (as the existing code does).
- **One repo, two engine profiles.** The flat game (touch/KBM/Electron) lives in
  `src/`, and the self-contained Quest VR engine lives in `src/profile-xr/`
  (booted from `xr.html`). Shared gameplay changes usually need a matching edit
  in both profiles — the test suite's parity tests will catch drift.

---

## Recipes

### Add a map

1. Create `src/world/<yourmap>/index.js` exporting a factory, e.g.
   `createYourMap(scene, { worldHalfSize, seed })`, that returns the **world
   contract**. Use the existing maps as templates (`world/mumbai/` and
   `world/svnit/` are good multi-file examples; `world/battlefield.js` is the
   single-file one).
2. Inside, build merged/instanced geometry, register solids via
   `ctx.registerObstacle(...)`/your own list, expose `terrainSampler` +
   `obstacleSampler`, and push per-frame work into `update(dt, elapsed)`.
3. Tier-gate detail on `qualityManager.params`.
4. Register it in [`src/main.js`](./src/main.js) `createWorld()` (a new
   `selectedMap === '<yourmap>'` branch) and, if it needs a special render mood,
   `pipeline.setMood(...)`.
5. Add a `<button class="map-opt" data-map="<yourmap>">` to the chooser in
   `index.html` (and an `--accent` color rule). The chooser wiring is automatic.

### Add a weapon

The arsenal is data-driven in [`src/engine/weapon.js`](./src/engine/weapon.js):

1. Add an entry to the array returned by `makeArsenal(astra)` with a unique `id`,
   `name`, a `behavior` (`hitscan`/`chakra`/`cleave`/`multishot`/`cone`/`chain`),
   and its stats (`magSize`, `reserve`, `damage`, `range`, `fireRate`, `spread`,
   `reloadTime`, `chargeCost`, tracer/gem colors, plus behavior-specific fields like
   `pierce`/`chainCount`/`coneAngle`).
2. To add a **new behavior**, add a `case` in `fire()` and a `_fireYourBehavior()`
   that resolves hits via the shared `t.onHit(dmg, point)` contract and reuses the
   pooled bolt/flash VFX (`_fireCommon`, `_spawnBolt`, `_scanRay`, etc.). Keep it
   allocation-free.
3. The number-key/wheel/touch selectors and per-weapon ammo storage handle the new
   weapon automatically. Update [docs/GAMEPLAY.md](./docs/GAMEPLAY.md).

> The UI currently maps weapons to keys **1–6**; if you exceed six, extend the
> selection handling in `main.js`.

### Add an enemy faction

Model a new faction on `src/entities/aliens.js`/`robots.js`:

1. Export a class constructed with
   `{ scene, terrainSampler, obstacleSampler, worldHalfSize, count, audio, seed, bossScale }`.
2. Build **one `InstancedMesh` per species/part**; compose matrices allocation-free
   in `update(dt, playerPos, onPlayerDamage)`.
3. Expose `getTargets()` → `[{ position, radius, alive, onHit(dmg, point) }]` and
   the kill counters (`killedCount`, `bossKilledCount`, `eliteKilledCount`) so the
   weapon, abilities and progression all work for free.
4. Carve elites/bosses/mini-bosses from the population (don't balloon the
   head-count); honor `bossScale` and the per-tier LOD distances in
   `qualityManager.params.entity`.
5. Construct it in `main.js`, add it to `getAllTargets()` / `getBlips()` /
   `aliveCount` totals / `reconcileKills()` / `spawnWave()`.

### Add an ability or perk

- **Ability:** add an entry to the `ABILITIES` array in
  [`src/game/abilities.js`](./src/game/abilities.js) (`id`, `name`, `glyph`, `key`,
  `cooldown`, `duration`, effect fields) and an `_activate<Id>()` handler. Route
  damage/heal/time-scale/knockback through the `opts` callbacks already wired in
  `main.js`. The HUD slot is generated automatically.
- **Perk:** add an entry to the `PERKS` array in
  [`src/game/progression.js`](./src/game/progression.js) mapping to exactly one
  modifier field (`kind` ∈ `mul`/`mul_inv`/`add`/`add_cap`/`regen`). Consume the new
  modifier where it applies (likely in `main.js` `applyProgressionMods` or the
  weapon). The shop card + persistence are automatic.

---

## Testing

There is no unit-test suite; correctness is checked via the headless smoke harness
(Puppeteer + SwiftShader) and manual play. Before sending a change:

```bash
npm run build                                   # must be green
SMOKE_MAP=kurukshetra SMOKE_TIER=high node tools/smoketest.mjs   # repeat for mumbai/svnit
```

- Smoke the maps you touched at HIGH and MEDIUM; expect **0 console errors** and a
  rendered frame.
- Headless GL is software (SwiftShader) — it can't measure real GPU FPS. Perf-
  sensitive changes need an on-device check (the A54 is the mobile target).

Some modules ship a `_selfCheck()` — run/extend it when you change their logic.

---

## Pull requests

- Keep PRs focused; describe **what** changed and **why**, and note any perf impact.
- Match the existing style (ES modules, scoped DOM, allocation-free loops,
  tier-gated detail, JSDoc headers).
- **Don't** commit signing secrets (`android-tools/release-key.jks`,
  `signing.properties`), build artifacts (`dist/`, `android/**/build/`, APKs) or
  `node_modules/`.
- **Don't** add third-party assets without a clear, redistributable license — record
  it in [CREDITS.md](./CREDITS.md). Prefer CC0/MIT; flag anything uncertain.
- Update the relevant docs (`docs/*`, this file, the READMEs) with your change.
- This repo has **no git history** (it's snapshot-based); coordinate with the
  maintainer on how patches are integrated.

---

## Working across the platform layers

All platforms ship from this one repo:

- **Flat profile** (`src/` — engine/world/entities/game/ui) serves Web, Android
  (Capacitor `android/`), iOS (Capacitor `ios/`), and macOS (Electron
  `electron/`). Desktop-only input/UI/quality live isolated under `src/desktop/`
  and are runtime-gated, so the touch path is untouched by desktop changes.
- **VR profile** (`src/profile-xr/` + `xr.html`) is a self-contained WebXR engine
  for Meta Quest 3. It does **not** auto-receive flat changes — port gameplay
  fixes into it deliberately (the Vitest parity/regression tests flag the
  important drifts, e.g. boss HP parity).
