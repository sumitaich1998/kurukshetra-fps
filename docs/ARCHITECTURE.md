# Architecture

<sub>🏠 [Home](../README.md) • 🧭 [Docs](./README.md) • 🎮 [Gameplay](./GAMEPLAY.md) • 🔨 [Build](./BUILD.md) • 🛣️ [Roadmap](./ROADMAP.md) • ❓ [FAQ](./FAQ.md)</sub>

---

How Kurukshetra FPS is put together: the module map, the boot/frame flow, the
**world contract** that decouples maps from the rest of the engine, the
quality-tier / LOD system, the render pipeline, the entity/combat model, and the
gameplay/progression orchestration. This describes the flat profile (`src/`),
which serves Android, Web, Desktop and macOS with runtime input detection; the
VR profile (`src/profile-xr/`, booted from `xr.html`) reuses the same worlds,
entities and game systems with its own WebXR renderer/input shell — see
[BUILD.md](./BUILD.md).

**Contents**

- [High-level overview](#high-level-overview)
- [Code structure](#code-structure)
- [Boot & frame loop](#boot--frame-loop)
- [The world contract](#the-world-contract)
- [World generation](#world-generation)
- [Quality tiers & LOD](#quality-tiers--lod)
- [Render pipeline](#render-pipeline)
- [Entities & combat](#entities--combat)
- [Gameplay, progression & waves](#gameplay-progression--waves)
- [Effects & audio](#effects--audio)
- [Persistence](#persistence)
- [Design principles](#design-principles)

---

## High-level overview

```mermaid
flowchart TB
    subgraph Shell["index.html (DOM HUD, menus, touch controls)"]
      MAIN["src/main.js — orchestrator"]
    end

    subgraph Engine["src/engine/"]
      Q["quality.js<br/>tier + auto-tuner"]
      R["renderer.js + postfx.js<br/>render pipeline"]
      FX["effects.js<br/>pooled VFX"]
      FPS["fpsController.js<br/>player movement"]
      W["weapon.js<br/>6-weapon arsenal"]
      AU["audio.js<br/>procedural audio"]
    end

    subgraph World["src/world/ (one per map)"]
      BF["battlefield (Kurukshetra)"]
      MB["mumbai"]
      SV["svnit"]
    end

    subgraph Entities["src/entities/"]
      DI["dinosaurs"]
      AL["aliens"]
      RO["robots"]
      WA["warriors"]
    end

    subgraph Game["src/game/"]
      GD["gameplay.js (GameDirector)<br/>score · waves · modes · pause"]
      PR["progression.js<br/>XP · perks · economy"]
      AB["abilities.js<br/>6 divine powers"]
      RA["radar.js"]
    end

    MAIN --> Q & R & FX & FPS & W & AU
    MAIN --> World
    MAIN --> Entities
    MAIN --> Game
    World -->|"world contract"| MAIN
    Q -.->|"params (read-only)"| R
    Q -.-> FX
    Q -.-> World
    Q -.-> Entities
    World -->|"terrainSampler / obstacleSampler"| FPS
    World --> Entities
    Entities -->|"getTargets()"| W
    Entities --> AB
    R -->|"setSun / buildEnvironment"| World
```

The orchestrator (`main.js`) owns the `THREE.Scene`, camera and the frame loop, and
wires every subsystem together with **callbacks** — most subsystems
(`GameDirector`, `Progression`, `AbilitySystem`) are self-contained, build their
own scoped DOM, and import nothing from each other, so they stay decoupled and
robust if a dependency is missing.

---

## Code structure

```
kurukshetra-fps/
├── index.html              # DOM shell: HUD, start/settings panels, touch controls
├── src/
│   ├── main.js             # Orchestrator: scene/camera, map select, init, the frame loop
│   ├── engine/
│   │   ├── quality.js      # Shared quality contract: tiers (LOW/MED/HIGH/ULTRA) + FPS auto-tuner
│   │   ├── renderer.js     # EffectComposer cinematic pipeline (tier-gated passes)
│   │   ├── postfx.js       # Custom passes: color grade, FXAA, god-rays, DOF, motion blur, auto-exposure
│   │   ├── effects.js      # Pooled, allocation-free VFX (particles/tracers/smoke/debris/decals/corpses)
│   │   ├── fpsController.js # Player movement, look, jump, terrain/obstacle collision
│   │   ├── weapon.js       # 6-weapon arsenal, fire modes, charged Brahmastra, pooled muzzle/bolt FX
│   │   └── audio.js        # Procedural Web Audio (SFX + ambience), no asset files
│   ├── entities/
│   │   ├── dinosaurs.js    # Dinosaur horde (6 species, elites, Colossus boss, Apex Ravager mini-boss)
│   │   ├── aliens.js       # Alien invasion (grunts + ships, Mega-Warlord, Hive Tyrant)
│   │   ├── robots.js       # Robot legion (Sentry/Recon/Heavy/Juggernaut, Titan-Mech, Arc Warden)
│   │   └── warriors.js     # Ambient Mahabharata warrior hordes (atmosphere)
│   ├── game/
│   │   ├── gameplay.js     # GameDirector: score/combo, waves, modes, difficulty, pickups, pause, radar
│   │   ├── progression.js  # Account level/XP, Punya economy, 14 perks, 22 achievements
│   │   ├── abilities.js    # 6 divine abilities (cooldowns + energy ultimate) + ability bar
│   │   └── radar.js        # World-space minimap
│   └── world/
│       ├── battlefield.js  # Kurukshetra (default, single large procedural file)
│       ├── mumbai/         # Mumbai: city/landmarks/layout/terrainSea/skyLife/textures
│       └── svnit/          # SVNIT Surat campus: academic/hostels/landmarks/terrain/…
├── public/                 # boss-*.glb models, mumbai/svnit CC0 textures
├── tools/                  # headless smoke/QA harnesses (Puppeteer)
├── android/                # Capacitor Android project
└── docs/                   # this documentation
```

> Note: the engine has no separate `ui/` or `systems/` folders — the **HUD/menus**
> live in `index.html` + each game module's self-built scoped DOM, and the
> **systems** are the `game/` + `engine/` modules orchestrated by `main.js`.

---

## Boot & frame loop

1. `main.js` creates the `Scene` + `PerspectiveCamera` (72° FOV).
2. **Quality is resolved first** (saved preference, else default **HIGH**) so
   procedural texture sizes and the renderer pixel ratio are correct from frame 1.
3. The **render pipeline** is built (`createRenderPipeline`).
4. The selected map is resolved (`localStorage 'kurukshetra.map'`, default
   `kurukshetra`). All three maps build **synchronously**. The chooser is wired
   unconditionally so a failed world build falls back to the chooser (never a
   blank screen).
5. `initWorld()` builds the world, feeds the sun/environment to the pipeline, then
   constructs the controller, the three enemy factions, ambient warriors, the
   weapon, effects, GameDirector, Progression and the AbilitySystem — wiring them
   with callbacks.
6. The **frame loop** (`animate`) runs:
   - real `dt` drives the player, weapon, VFX and ability cooldowns;
   - a **`simDt = dt × timeScale`** (timeScale is the Kala bullet-time factor)
     drives the world + enemy simulation;
   - a **unified pause gate** (`GameDirector.isPaused || progression.isOverlayOpen()`)
     freezes the sim during menus/shop;
   - kills are reconciled, the HUD throttle-refreshes, the quality auto-tuner
     samples the frame, and the pipeline renders.

```mermaid
flowchart TD
    F["requestAnimationFrame"] --> DT["dt = clock delta (real time)"]
    DT --> SIM["simDt = dt × timeScale<br/>(Kala bullet-time)"]
    DT --> PAUSE{"paused?<br/>GameDirector.isPaused ||<br/>progression overlay open"}
    PAUSE -->|"yes"| RENDER
    PAUSE -->|"no"| PLAYER["controller + spawn-grace (real dt)"]
    PLAYER --> UPD["world.update(simDt)<br/>enemies.update(simDt)<br/>weapon · fx · abilities (real dt)"]
    UPD --> REC["reconcile kills →<br/>score · XP · ability energy · waves"]
    REC --> HUD["throttled HUD refresh"]
    HUD --> RENDER["qualityManager.sampleFrame(dt)<br/>pipeline.render(dt)"]
    RENDER --> F
```

> The split between **real `dt`** (player, weapon, VFX, cooldowns, HUD) and
> **`simDt`** (world + enemies) is what lets *Kala* slow the battlefield without
> slowing you — and the single pause gate freezes the sim under any menu/shop.

---

## The world contract

Every map returns the **same object**, which is the seam that lets the player,
entities and renderer treat all maps identically:

```js
{
  terrainSampler(x, z) -> y          // ground height at a world XZ (collision, placement)
  obstacleSampler(x, z) -> topY|null // top of the tallest solid at XZ, or null (collision/LOS)
  sun                                // THREE.DirectionalLight (fed to the render pipeline)
  ambient                            // THREE.Light (fill)
  sky                                // sky mesh/dome
  decorations                        // THREE.Group of everything the map added
  update(dt, elapsed)                // per-frame world animation (water, foliage, sky, culls)
}
```

- `terrainSampler` and `obstacleSampler` are read by the **FPS controller** (player
  collision), the **entity AI** (grounding + line-of-sight), the **weapon**
  (ground impacts), and the **GameDirector** (pickup placement) — so everything
  shares one source of truth for the ground and solids.
- `main.js` calls `pipeline.setSun(world.sun)` + `pipeline.buildEnvironment()` so
  the renderer's shadows/IBL match the map, then `world.update()` every unpaused
  frame.

This contract is why a new map can drop in with zero changes to the combat or
render code.

---

## World generation

| Map | Module | Build | Source |
| --- | --- | --- | --- |
| **Kurukshetra** (default) | `world/battlefield.js` | sync | Procedural battlefield (river, dunes, ruins, atmospherics) |
| **Mumbai** | `world/mumbai/` | sync | Procedural city (Marine Drive, landmarks, sea) + CC0 textures |
| **SVNIT Surat** | `world/svnit/` | sync | Procedural campus (academic blocks, hostels, sports) |

All three maps are large procedural generators that emit merged/instanced geometry,
register obstacles, and push per-frame updaters — all behind the world contract.

---

## Quality tiers & LOD

`engine/quality.js` is the **shared performance contract** read (never mutated) by
the renderer, effects, worlds and entities. It exposes a singleton
`qualityManager` with:

- **Four tiers** — `LOW`, `MEDIUM`, `HIGH`, `ULTRA` — each a frozen `params` preset
  describing what every subsystem should do: `pixelRatioCap`, `shadows`, `bloom`,
  `ssao`, `aa`, `env` (IBL), `colorGrade`, `drawDistance`, **`entity` LOD distances**
  (`fullDetailDist` / `midDetailDist` / `cullDist` / `shadowCasterDist`),
  `maxParticles`, `terrainDetail`, god-rays, atmosphere, ground cover, set-dressing,
  DOF/motion-blur, weather and water.
- A **default of fixed HIGH** (a saved Settings choice always wins), with an
  optional **device auto-detect** (GPU string + memory + cores + DPR).
- An **FPS auto-tuner** (`sampleFrame(dt)`): on mobile it defends ~30 fps with a
  short sampling window, pulling the dynamic pixel scale down first, then dropping a
  whole tier under severe deficit, and ramping back up only with sustained headroom.
- Subsystems subscribe via `onChange(cb)` and read `params` + `effectivePixelRatio()`.

The tier knobs are what make the same code run on a Samsung Galaxy A54 (target:
MEDIUM/HIGH) and light up on desktop (ULTRA). The VR port reuses this exact `params`
shape and adds VR knobs (foveation + framebuffer scale) for a 72 Hz tuner.

---

## Render pipeline

`engine/renderer.js` builds a cinematic **EffectComposer** chain whose passes are
added **only when enabled in `params`**, so cost scales with tier:

```
RenderPass → [SSAOPass] → [UnrealBloomPass] → OutputPass (ACES tone-map + sRGB)
           → [SMAA | FXAA] → [GodRays] → [DOF] → [MotionBlur] → ColorGradePass
```

- **Shadows** use a single directional cascade that **follows the player**, so a
  small, crisp shadow map covers the huge world cheaply.
- A **global atmosphere fog patch** (height fog + aerial perspective) is injected
  into the shared fog ShaderChunks once, so it applies to every fogged material
  (including entity/effects meshes) without an extra depth pass.
- `postfx.js` provides the custom passes (display-space filmic color grade, FXAA,
  god-rays, DOF, motion blur, auto-exposure).
- The pipeline exposes `setSun`, `buildEnvironment` (IBL from the sky), `setMood`,
  `setSize`, `render(dt)` and `renderer`.

> **VR difference:** the full-screen post stack does not translate to WebXR stereo,
> so the VR profile (`src/profile-xr/engine/renderer.js`) renders directly with
> MSAA + foveation + framebuffer-scale + in-material effects.

---

## Entities & combat

Each faction (`entities/dinosaurs.js`, `aliens.js`, `robots.js`) is a self-managed
swarm of procedural, **instanced** actors (one `InstancedMesh` per species/part;
allocation-free per-frame matrix composition). Key shared patterns:

- **Ranks carved from the population.** Elites, bosses and multi-phase mini-bosses
  are *promoted* from existing (often dead) units rather than spawned extra, so the
  head-count stays bounded. Kurukshetra is the exception (a deliberate **10× boss
  population** via `bossScale`, with extra "boss material" head-room added).
- **glTF "hybrid" bosses.** Top bosses use skinned `public/models/boss-*.glb`
  models, SkeletonUtils-cloned with their own mixers, hard-capped by a per-faction
  model pool; surplus boss-rank actors render procedurally. All boss-rank units get
  a crown + rune circle.
- **Shared damage contract.** Every faction exposes `getTargets()` returning
  `{ position, radius, alive, onHit(dmg, point) }` spheres. The weapon **and** the
  abilities resolve hits through this one contract, so every kill counts toward
  score, XP and ability energy regardless of source.
- **LOD + culling** read `params.entity` distances: full/mid detail near, frustum +
  distance culling far, animation-LOD on boss models.
- **Targets are cached** in `main.js` (`getAllTargets()`, rebuilt on a timer / when
  dirtied) so the per-shot scan stays cheap.

`fpsController.js` reads `terrainSampler`/`obstacleSampler` for grounded movement,
look, jump and collision; `warriors.js` adds atmospheric (non-combat) warrior
hordes.

---

## Gameplay, progression & waves

Three self-contained modules, each owning its own scoped DOM (`gd-`, `pg-`, `ab-`
prefixes) and persistence, wired into `main.js` via callbacks:

- **GameDirector** (`game/gameplay.js`) — score & combos, the wave banner, **4
  modes** + **4 difficulties**, the pause menu, pickups (instanced health/ammo),
  damage/heal vignette + haptics, the radar, and the win/lose overlays. It exposes
  `isPaused`, `modeRules`, `difficulty`, and callbacks the orchestrator feeds
  (`onKill`, `onWave`, `setRemaining`, `onPlayerDeath`).
- **Progression** (`game/progression.js`) — account level/XP, the **Punya**
  economy, the between-waves **War Council** shop, **14 perks** and **22
  achievements**. It emits a single cached `getModifiers()` object the game applies
  live (weapon stats, max HP, move speed, ability cooldown, crit/leech/armor/regen).
- **AbilitySystem** (`game/abilities.js`) — the **6 divine abilities** (5
  cooldown-based + 1 energy ultimate), their HUD bar, and effects routed through the
  same target contract + effects/audio.

**Wave flow:** when `aliveCount` across all factions hits 0, `main.js` increments
the wave, spawns scaled reinforcements, rewards the cleared wave, and opens the shop
(which freezes the sim via the unified pause gate). Full numbers in
[GAMEPLAY.md](./GAMEPLAY.md).

---

## Effects & audio

- **`engine/effects.js`** — a pooled, allocation-free VFX system (Worker B): one
  `InstancedMesh` draw call per pool for additive glow, velocity streaks, tracers,
  alpha smoke, lit debris/casings, ground decals, plus a corpse pool and enemy
  projectiles. The total transient particle count is hard-capped by
  `params.maxParticles` per tier.
- **`engine/audio.js`** — **fully procedural** Web Audio (oscillators/noise/filters)
  for every weapon, impact, ability, pickup and ambience. There are **no audio
  files** in the project.

---

## Persistence

All state is `localStorage` under the `kurukshetra.*` namespace:

| Key(s) | Owner |
| --- | --- |
| `kurukshetra.quality` | quality tier preference |
| `kurukshetra.map` | selected map |
| `kurukshetra.highScore`, `.difficulty`, `.mode`, `.masterVolume`, `.sensitivity`, `.haptics`, `.howtoSeen` | GameDirector |
| `kurukshetra.prog.save` | Progression (level/XP/Punya/perks/stats/achievements) |

---

## Design principles

These recur throughout the codebase and are worth following when contributing:

1. **One performance contract.** Everything expensive reads `qualityManager.params`;
   nothing hard-codes device assumptions.
2. **Allocation-free hot paths.** Pools + module-scoped scratch vectors; no
   per-frame `new` in update loops.
3. **Decoupled, self-contained systems.** Cross-system effects arrive via guarded
   callbacks; modules build their own scoped DOM and persistence.
4. **The world contract is sacred.** New maps must return it unchanged so the rest
   of the engine just works.
5. **Graceful degradation.** Missing data and absent dependencies fall back
   rather than crash (guarded callbacks, null-checks, clear fallbacks).
6. **Mobile-first budgets.** Merged/instanced geometry, few draw calls, capped
   populations, tier-gated detail.
