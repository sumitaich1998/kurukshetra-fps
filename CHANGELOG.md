# Changelog

<sub>🏠 [Home](README.md) • 🧭 [Docs](docs/README.md) • 📐 [Architecture](docs/ARCHITECTURE.md) • 🎮 [Gameplay](docs/GAMEPLAY.md) • 🔨 [Build](docs/BUILD.md) • 🛣️ [Roadmap](docs/ROADMAP.md) • ❓ [FAQ](docs/FAQ.md)</sub>

---

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project loosely follows [Semantic Versioning](https://semver.org/). The
canonical version number is the Android build's `versionName` (currently **1.21**,
`versionCode 22`).

> **Note:** early development was snapshot-based (not git-tracked), so entries
> below `[1.21.0]` are **reconstructed from development checkpoints** and grouped
> rather than tied to individual historical releases.

## [Unreleased]

### Added

- **All platforms in one repo** — the formerly separate VR and Desktop forks are
  folded in: a desktop layer (`src/desktop/` — rebindable KBM + gamepad,
  mouse-native menus, desktop quality tiers, installable **PWA**), a macOS
  **Electron** shell (`electron/`, `electron-builder.yml`), an **iOS** Capacitor
  scaffold (`ios/`), and a self-contained **Meta Quest 3 VR profile**
  (`src/profile-xr/` + `xr.html` WebXR entry, with Bubblewrap `twa-manifest.json`).
  The mobile/touch path is unchanged.
- **Automated test suite** — 870+ Vitest unit + integration tests with locked
  coverage thresholds (~93% lines / ~81% branches), including regression tests for
  every previously fixed gameplay bug.
- **Comprehensive documentation set**: `README` overhaul, plus
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md),
  [`docs/GAMEPLAY.md`](docs/GAMEPLAY.md), [`docs/BUILD.md`](docs/BUILD.md),
  [`docs/ROADMAP.md`](docs/ROADMAP.md), [`docs/FAQ.md`](docs/FAQ.md), a
  [docs index](docs/README.md), and a Docusaurus site (`website/`).
- **Open-source project files**: [`LICENSE`](LICENSE) (MIT — code only),
  [`CREDITS.md`](CREDITS.md) (full third-party attribution),
  [`CONTRIBUTING.md`](CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md),
  [`SECURITY.md`](SECURITY.md).
- **GitHub community health files**: issue templates, a pull-request template, and
  a **CI workflow** (`.github/workflows/ci.yml`) that builds the bundle, runs the
  test suite and syntax-checks every source module.

### Changed

- **Project split** — the real-world "Custom Map" mode moved to its own game,
  [google-map-fps](https://github.com/sumitaich1998/google-maps-fps). This repo
  is the focused three-map game: **Kurukshetra · Mumbai · SVNIT**.
- **VR boss tuning matches flat** — the VR profile's boss/mini-boss HP
  multipliers were halved to the flat game's values (identical time-to-kill on
  every platform), guarded by VR === flat parity tests.
- **Desktop weapon reach** — on desktop/macOS the hitscan reach now tracks the
  render cull distance, so far-away enemies and ships visible at HIGH/ULTRA are
  actually hittable (mobile reach unchanged).

### Fixed

- **VR entity-port bugs** (caught by the new test suite): dinosaur hit-spheres
  sat at the feet (torso shots missed), promoted alien bosses kept their
  summoner AI, and dead boss husks could be revived as phantom bosses — all
  fixed in `src/profile-xr/entities/` to match the flat game.

## [1.21.0] - 2026-06-02

The current documented feature set across the canonical Android/Web build.

### Added

- ⚔️ **6-weapon divine arsenal** (Sharanga + fire modes + charged Brahmastra,
  Sudarshana Chakra, Trishula, Gandiva, Agneyastra, Vajra) and ✨ **6 abilities**
  (Vayu Dash, Kavacha, Kala, Bhumi Astra, Sanjivani, Pashupatastra).
- 🦖 **Three enemy factions** (dinosaurs/aliens/robots) with elites, escalating
  bosses and multi-phase mini-bosses, plus ambient warrior hordes.
- 📈 **Progression, economy & meta** — account levels, the Punya economy, a
  14-perk War Council shop, 22 achievements, 4 difficulties and 4 game modes.
- 🎚️ **Adaptive quality** — LOW/MEDIUM/HIGH/ULTRA tiers + an FPS auto-tuner.
- 🗺️ **Three map worlds**: Kurukshetra (default), Mumbai, SVNIT Surat.
- 🥽 **VR + Mixed Reality port** (`vrx`) — full game on Meta Quest 3 via WebXR
  (since folded into this repo as `src/profile-xr/` — see Unreleased).
- 🖥️ **Desktop port** (`pcx`) — Chrome PWA + a standalone macOS app (Electron,
  Apple Silicon) with rebindable KBM, mouse-native menus and ULTRA+ presets
  (since folded into this repo as `src/desktop/` + `electron/`).

### Changed

- **Enemy realism overhaul** — richer geometry, materials and articulated
  animations for all factions and shared effects, with detail pushed into the
  HIGH tier.
- **Performance rebalance** — enemy populations cut (~5× grunts, ~10× ships),
  ranged enemy fire made rarer and line-of-sight–gated, plus spawn protection at
  battle start.

### Fixed

- **Hybrid-boss death hitch** — trimmed the one-frame stacked explosion cluster on
  boss/mini-boss death across all factions and maps.
