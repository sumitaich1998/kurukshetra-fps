# Gameplay Guide

<sub>🏠 [Home](../README.md) • 🧭 [Docs](./README.md) • 📐 [Architecture](./ARCHITECTURE.md) • 🔨 [Build](./BUILD.md) • 🛣️ [Roadmap](./ROADMAP.md) • ❓ [FAQ](./FAQ.md)</sub>

---

A complete reference for the weapons, abilities, enemies, progression, economy,
waves, difficulties and modes of **Kurukshetra FPS**. All numbers below are read
directly from the source (`src/engine/weapon.js`, `src/game/abilities.js`,
`src/game/gameplay.js`, `src/game/progression.js`, `src/entities/**`,
`src/main.js`) and reflect the canonical Android/Web build. Per-platform combat is
shared, so the VR and Desktop ports use the same arsenal, abilities and roster
(input differs — see each port's README).

**Contents**

- [The loop](#the-loop)
- [Weapons (6)](#weapons-6)
- [Abilities (6)](#abilities-6)
- [Enemies](#enemies)
- [Difficulty (4)](#difficulty-4)
- [Game modes (4)](#game-modes-4)
- [Waves & spawning](#waves--spawning)
- [Scoring & combos](#scoring--combos)
- [Progression, perks & economy](#progression-perks--economy)
- [Achievements](#achievements)
- [Pickups](#pickups)
- [HUD & radar](#hud--radar)

---

## The loop

You are a lone divine warrior holding ground against unending waves of
**dinosaurs, aliens and robots** (plus atmospheric warrior hordes). Chain kills
for score combos, clear a wave to earn **Punya** (currency) and spend it in the
between-waves **War Council** shop on permanent **perks**. Survive to **wave 10**
for victory (in Endless the waves never stop). Death ends the run; your high score,
account level, perks and achievements persist across runs (localStorage).

A short **spawn-protection grace** (~3.5 s) makes you invulnerable at the start of
each battle so a nearby ranged enemy can't kill you on spawn.

```mermaid
flowchart LR
    S["Start:<br/>map · difficulty · mode"] --> W["Wave N spawns"]
    W --> F["Fight — kill for<br/>score · combo · Punya · XP"]
    F --> C{"All enemies<br/>cleared?"}
    C -->|"no"| F
    C -->|"yes"| SHOP["War Council shop<br/>(spend Punya on perks)"]
    SHOP --> V{"Wave ≥ 10?"}
    V -->|"no"| W
    V -->|"yes"| WIN["🏆 Victory"]
    F -.->|"HP reaches 0"| DEAD["💀 Game Over"]
```

---

## Weapons (6)

Switch weapons with **1–6**, **T** / mouse-wheel (desktop), or the touch buttons.
Each weapon keeps its **own magazine + reserve** — switching preserves ammo. Fire
with **left click / FIRE**; the default weapon also has a **charged secondary**
(hold **right click / ASTRA**). The damage figures are *base* values — progression
perks multiply them, and they all resolve hits through one shared contract so
every kill counts toward score, XP and ability energy.

| # | Weapon | Behavior | Mag / Reserve | Base dmg | Range | Rate (/s) | Signature |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Sharanga** | Hitscan rifle | 30 / 240 | 42 | 240 | 9 | The all-rounder. 3 fire modes + charged **Brahmastra**. |
| 2 | **Sudarshana Chakra** | Piercing disc | 8 / 64 | 72 | 200 | 2.4 | Drills through up to **6** foes in a line, then **ricochets** to 3 more. |
| 3 | **Trishula** | Forward cleave | 18 / 108 | 60 | 16 | 2.0 | Short-range trident sweep; hits up to **6** in a wide wedge. |
| 4 | **Gandiva** | Multishot | 24 / 144 | 25 | 220 | 1.8 | A fan of **5** spread arrows; great vs. loose groups. |
| 5 | **Agneyastra** | Cone of fire | 64 / 256 | 15 | 22 | 7 | Rapid close-range flame cone; melts crowds (up to **8**). |
| 6 | **Vajra** | Chain lightning | 18 / 120 | 42 | 220 | 3 | Arcs between up to **5** nearby foes, weakening each jump. |

### Sharanga fire modes (press **Q** / mode button to cycle)

| Mode | Rate | Damage | Spread | Pellets | Ammo/shot | Use |
| --- | --- | --- | --- | --- | --- | --- |
| **NORMAL** | ×1.0 | ×1.0 | ×1.0 | 1 | 1 | Precise single shot (baseline). |
| **RAPID** | ×1.6 | ×0.62 | ×1.7 | 1 | 1 | Fast, weaker, looser — swarm clearing. |
| **TRISHULA** | ×0.7 | ×0.55 | ×3.0 | 4 | 2 | Shotgun-like burst; brutal up close. |

### Charged secondary — "Brahmastra"

Hold fire (right-click / ASTRA) ~**1.2 s** to fully charge, then release to fire a
**piercing astra beam** that damages every target in a charge-widened column.
Damage scales **~2×–8×** the weapon's base with charge; a full charge costs **5
ammo**, produces a big AoE explosion on impact, and is available on every weapon
(each defines its own charge cost). Reloading or weapon-switching safely cancels a
charge.

> Missed shots ray-march against the terrain so they kick up dirt/decals where
> they land, and the weapon auto-reloads when you dry-fire with reserves left.

---

## Abilities (6)

Six "divine powers" sit on a dedicated ability bar. Five run on individual
cooldowns; the **Ultimate** is gated by an **energy meter** that fills over time
(~55 s idle) and on kills (+3% per kill, ~34 kills to full). The **Inner Focus**
perk lowers all cooldowns *and* speeds energy regen.

| Ability | Key | Cooldown | Effect |
| --- | --- | --- | --- |
| **Vayu Dash** | `F` | 5 s | Wind-blink ~9 m along your facing (with a motion streak). |
| **Kavacha** | `G` | 16 s | Divine shield: **invulnerable for 5 s**. |
| **Kala** | `C` | 22 s | Bullet-time: the world/enemy sim slows to **0.35×** for 5 s (you stay full-speed). |
| **Bhumi Astra** | `E` | 12 s | Shockwave nova: **70 dmg** + knockback to all foes within ~18 m. |
| **Sanjivani** | `H` | 18 s | Heal surge: restore **3500** Prana. |
| **Pashupatastra** | `X` | Energy-gated | **Ultimate** — screen-clearing astra; massive damage to every foe within ~95 m. |

Abilities are usable only during active, unpaused play; casting one also flashes
the screen in its theme color. Kala scales **only** the simulation timestep — your
weapon, cooldowns and HUD stay on real time.

---

## Enemies

Three hostile factions share the battlefield, all procedurally built and
instanced (no external meshes for the rank-and-file). Each faction carries
**elite** champions, escalating **bosses** and multi-phase **mini-bosses**.
Boss-rank units wear a glowing **crown + rune circle**; the top bosses use skinned
glTF "hybrid" models (`public/models/boss-*.glb`). Bosses are **carved from the
existing population** (a dead grunt is re-promoted) so they don't balloon the
head-count — except on **Kurukshetra**, which fields a deliberate **10× boss/mini-boss
population** (every other map keeps 1×).

### Dinosaur Horde — `src/entities/dinosaurs.js`

- **6 species:** Raptor, T-Rex, Triceratops, Stegosaurus, Brontosaurus, Pterodactyl.
- **Roles** (carved by index, no extra spawns): **Screechers** (pterosaurs loose
  ranged sonic blasts and swoop) and **Flankers** (half the raptors spiral in from
  the side instead of beelining).
- **Elite — "Alpha Titan":** a couple of oversized, war-painted, glowing T-Rex
  apexes (HP ×5, damage ×2).
- **Boss — "Colossus":** a towering, vastly tankier T-Rex (HP ×5.5, damage ×3,
  ~2.8× scale); up to 5 can coexist (×10 on Kurukshetra).
- **Mini-boss — "Apex Ravager":** a promoted Raptor with telegraphed specials —
  screech volley → charge → ground slam → summon the pack.

### Alien Invasion — `src/entities/aliens.js`

- **Grunts** on foot plus a small, hard-capped pool of **ships** (4, shared across
  maps — the dominant ship reduction).
- **Boss — "Mega-Warlord"** (skinned `boss-alien.glb`) and **mini-boss — "Hive
  Tyrant"**, both boss-rank (crown/aura/screen-filling death FX).

### Robot Legion — `src/entities/robots.js`

- **Grunts** (Sentry / Recon), **Heavy** units and exploding **Juggernauts**.
- **Boss — "Titan-Mech"** (skinned `boss-robot.glb`, overcharged cyan core) and
  **mini-boss — "Arc Warden"**, both boss-rank.

### Ambient Warriors — `src/entities/warriors.js`

Atmospheric Mahabharata-era warrior hordes that populate the field for spectacle
(they are not part of the kill economy / radar). Density is tier-scaled.

### Starting populations (per `src/main.js`)

| Faction | Base count | Notes |
| --- | --- | --- |
| Dinosaurs | 6 | + boss headroom on Kurukshetra |
| Alien grunts | 44 | + boss headroom on Kurukshetra |
| Alien ships | 4 | hard cap (shared across maps) |
| Robots | 52 | + boss headroom on Kurukshetra |

Populations were deliberately cut (~5× grunts, ~10× ships) from earlier builds for
mobile performance; the VR build trims a further ~2× for the stereo budget.

---

## Difficulty (4)

Chosen at the start of a run (and changeable from Pause). Difficulty sets your max
HP, an incoming-damage multiplier and a score multiplier. (Default in the shipped
build is **Pilgrim**.)

| Difficulty | Player HP | Enemy damage | Score | Flavor |
| --- | --- | --- | --- | --- |
| **Pilgrim** | 10,000 (∞-feel) | ×0.5 | ×0.5 | A gentle pilgrimage — near-invincible. |
| **Warrior** | 600 | ×1.0 | ×1.0 | A fair and honest battle. |
| **Maharathi** | 300 | ×1.6 | ×1.5 | For seasoned champions. |
| **Chakravyuha** | 150 | ×2.4 | ×2.25 | The inescapable formation — insane. |

---

## Game modes (4)

| Mode | Rules |
| --- | --- |
| **Endless** | Survive escalating waves without end (default). |
| **Time Attack** | Score as high as possible in **3:00**. |
| **Last Stand** | **One life**, **no pickups**, tougher foes (enemy HP ×1.35). |
| **Boss Rush** | Relentless back-to-back boss waves (boss cadence ×3). |

---

## Waves & spawning

When every hostile is cleared, the next wave spawns and a **"Wave N approaches!"**
banner plays. Reinforcements scale with the wave number:

- Dinosaurs: `16 + wave×4`
- Alien grunts: `12 + wave×2` (plus a few ships)
- Robots: `12 + wave×2`

Clearing a wave rewards Punya + XP and opens the **War Council** shop (which
freezes the sim). Reaching **wave 10** (`victoryWave`) triggers **VICTORY** in the
wave-based modes.

---

## Scoring & combos

- **100 points per kill**, multiplied by your combo and the difficulty's score
  multiplier.
- **Combo** rises **+1 every 3 kills** (max **×10**) and resets if you go **3 s**
  without a kill.
- **Combo callouts:** ×3 **BLOODTHIRST**, ×5 **RAMPAGE**, ×10 **DIVINE WRATH**.
- **Score milestones** (1k, 2.5k, 5k, 10k, 25k, 50k, 100k, 250k, 500k) pop a toast.
- **Last Stand** also awards **+10 points per second survived**; **Time Attack**
  shows a countdown.
- Your **high score** persists across runs.

---

## Progression, perks & economy

A persistent account layer (`src/game/progression.js`) spans every run and map.

- **XP** (base **12/kill**) levels up your account on an `80 × 1.32^level` curve;
  each level-up grants Punya.
- **Punya** (❖, base **6/kill**) is the currency. Bosses pay **×6**, elites **×2.5**,
  alien ships **×1.6**. Wave clears pay `60 + wave×22` Punya and `40 + wave×18` XP.
  New accounts start with **100** Punya.
- **War Council shop** (between waves, or from the level HUD): buy multi-tier
  **perks**. Modifiers apply live to the running game and stack on the equipped
  weapon/difficulty.

### Perks (14)

| Perk | Effect per level | Max | Modifier |
| --- | --- | --- | --- |
| **Vitality** | +10% max HP | 6 | `hpMul` |
| **Astra Might** | +10% damage | 8 | `dmgMul` |
| **Rapid Volley** | +8% fire rate | 6 | `fireRateMul` |
| **Swift Hands** | −10% reload time | 5 | `reloadMul` |
| **Fleet of Foot** | +7% move speed | 5 | `speedMul` |
| **Deep Quiver** | +12% magazine & reserve | 6 | `ammoMul` |
| **Lodestone** | +18% pickup radius | 4 | `pickupRadiusMul` |
| **Wisdom** | +12% XP per kill | 5 | `xpMul` |
| **Inner Focus** | −10% ability cooldown | 5 | `abilityCdMul` |
| **Eagle Eye** | +5% crit chance | 6 | `critChance` |
| **Soul Siphon** | +4% life-steal | 5 | `lifeSteal` |
| **Kavacha** | +6% damage reduction (cap 60%) | 5 | `damageReduction` |
| **Sanjivani** | +0.4%/s HP regen | 5 | `hpRegen` |
| **Fortune** | +12% Punya earned | 5 | `coinMul` |

Perk costs scale `baseCost × growth^level` per perk. Everything (level, XP, Punya,
perks, stats, achievements) is saved under a private `kurukshetra.prog.*`
localStorage namespace; the profile panel can reset progress (two-tap confirm).

---

## Achievements

22 achievements unlock from lifetime stats — first blood, 100/500/1,000/5,000
kills, 1/10/50 bosses, 10/50 elites, clearing waves 5/10/20, reaching levels
5/10/25, buying your first / 10th perk, maxing a perk, banking 1,000 Punya,
spending 5,000, and earning 25,000 lifetime. Each grants **+150 Punya** and a
slide-in toast; the full grid lives in the **Chronicle** profile panel.

---

## Pickups

The director spawns floating pickups near the player (off in Last Stand):

- **Green gem → Health** (+1,500 Prana)
- **Gold crate → Ammo** (+60 reserve)

Ambient pickups appear about every **7.5 s** (max 8 live), kills have an **8%**
bonus-drop chance, and each new wave drops a small ammo reward. The pickup type is
biased toward whatever you're low on.

---

## HUD & radar

- **Top-left:** Slain / Remaining / Wave.
- **Bottom-left:** **Prana** (health) bar.
- **Bottom-right:** ammo (current / reserve), charge bar, fire-mode label.
- **Top-center:** Score · Best · combo multiplier, plus the objective / mode timer.
- **Account HUD:** level + XP bar + Punya (click to open the Chronicle).
- **Ability bar:** the six abilities with cooldown shrouds / the ult energy fill.
- **Radar / minimap:** a world-space minimap (range ~120 m) with color-coded blips
  for dinos / aliens / robots / bosses + health/ammo pickups (`src/game/radar.js`).
- **Damage / heal feedback:** red / green screen vignette + haptics (mobile).
- **Settings (gear):** quality tier (Auto/Low/Medium/High/Ultra) + FPS counter.
- **Pause (Esc / P):** master volume, look sensitivity, haptics toggle, mode &
  difficulty switchers, How-To-Play.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for how these systems are wired together,
and the per-platform READMEs for control schemes.
