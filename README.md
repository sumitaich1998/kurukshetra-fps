<!--
  ┌───────────────────────────────────────────────────────────────────────────┐
  │ MAINTAINER — DO THIS BEFORE PUBLISHING:                                      │
  │  1. Find-and-replace  OWNER/REPO  with your GitHub slug (e.g. you/kurukshetra-fps) │
  │     so the CI badge, stars badge and Star-History chart resolve.            │
  │  2. Add the 3 marked image assets (see the HTML comments below):            │
  │       • docs/screenshots/hero-banner.png   (HERO BANNER)                    │
  │       • docs/screenshots/logo.png          (LOGO)                           │
  │       • docs/screenshots/demo.gif          (GAMEPLAY DEMO GIF)              │
  │  3. Confirm the boss-model license note in CREDITS.md.                      │
  └───────────────────────────────────────────────────────────────────────────┘
-->

<div align="center">

<!-- ░░░ LOGO PLACEHOLDER ░░░
     Add docs/screenshots/logo.png (a square mark / wordmark, transparent PNG,
     ~400×400). Then replace this comment with:
     <img src="docs/screenshots/logo.png" alt="Kurukshetra FPS logo" width="140" />
-->

# ⚔️ KURUKSHETRA FPS

### Fight dinosaurs, aliens & robots across three battlefields.

**A Three.js first-person shooter where a lone divine warrior holds the line against unending waves of dinosaurs, aliens and robots — across three hand-built worlds: Kurukshetra, Mumbai and SVNIT Surat.**
Ships on **Android/Web**, **Meta Quest 3 (VR + Mixed Reality)** and **Desktop (Chrome + macOS)**.

<!-- Primary badge row (these are always valid). OWNER/REPO badges light up once you set the slug. -->
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/OWNER/REPO/actions/workflows/ci.yml/badge.svg)](https://github.com/OWNER/REPO/actions/workflows/ci.yml)
[![PRs welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](CONTRIBUTING.md)
[![Contributor Covenant](https://img.shields.io/badge/Contributor%20Covenant-2.1-purple.svg)](CODE_OF_CONDUCT.md)
[![Stars](https://img.shields.io/github/stars/OWNER/REPO?style=social)](https://github.com/OWNER/REPO/stargazers)
[![Docs site](https://img.shields.io/badge/docs-site-2ea44f.svg)](https://OWNER.github.io/REPO/)

[![Android | Web](https://img.shields.io/badge/Android%20%7C%20Web-3DDC84?logo=android&logoColor=white)](docs/BUILD.md#android-capacitor)
[![Meta Quest 3 — VR + MR](https://img.shields.io/badge/Meta%20Quest%203-VR%20%2B%20MR-0467DF?logo=meta&logoColor=white)](docs/BUILD.md#quest-3-vr--mr-bubblewrap-pwa--twa)
[![Desktop — macOS](https://img.shields.io/badge/Desktop-macOS-000000?logo=apple&logoColor=white)](docs/BUILD.md#desktop-chrome-pwa--macos-app-electron)
[![Three.js](https://img.shields.io/badge/Three.js-000000?logo=threedotjs&logoColor=white)](https://threejs.org/)
[![WebXR](https://img.shields.io/badge/WebXR-FF3B30)](https://immersiveweb.dev/)

[**▶️ Quick Start**](#-quick-start) · [**🌐 Maps**](#-maps) · [**🎮 Gameplay**](docs/GAMEPLAY.md) · [**📖 Documentation site**](https://OWNER.github.io/REPO/) · [**🛣️ Roadmap**](docs/ROADMAP.md) · [**🤝 Contribute**](CONTRIBUTING.md)

<!-- ░░░ HERO BANNER PLACEHOLDER ░░░
     Add a wide title/banner image at docs/screenshots/hero-banner.png
     (recommended 1280×640, ≤1 MB). Then replace this comment with:
     <img src="docs/screenshots/hero-banner.png" alt="Kurukshetra FPS" width="100%" /> -->

</div>

---

> [!NOTE]
> **The hook in one line:** a lone divine warrior wielding mythic astras holds the
> line against unending waves of **dinosaurs, aliens and robots** across three
> battlefields — backed by deep roguelite progression, on phone, VR and desktop.

## Table of contents

- [✨ Features](#-features)
- [💻 Platform matrix](#-platform-matrix)
- [🚀 Quick Start](#-quick-start)
- [🌐 Maps](#-maps)
- [🎮 Gameplay at a glance](#-gameplay-at-a-glance)
- [🧩 Tech stack](#-tech-stack)
- [📚 Documentation](#-documentation)
- [🚧 Roadmap](#-roadmap)
- [❓ FAQ](#-faq)
- [🤝 Contributing](#-contributing)
- [⭐ Star this repo](#-star-this-repo)
- [🙏 Acknowledgments](#-acknowledgments)
- [📄 License & attribution](#-license--attribution)

---

## ✨ Features

| | |
| --- | --- |
| 🗺️ **3 battlefields** | Kurukshetra (the mythic field, with a 10× boss population), Mumbai (Marine Drive & the Taj) and SVNIT Surat (a campus siege). |
| ⚔️ **6 divine weapons** | Sharanga (rifle + 3 fire modes + charged *Brahmastra*), Sudarshana Chakra (pierce), Trishula (cleave), Gandiva (multishot), Agneyastra (flame cone), Vajra (chain lightning). |
| ✨ **6 abilities** | Vayu Dash, Kavacha (shield), Kala (bullet-time), Bhumi Astra (nova), Sanjivani (heal), Pashupatastra (ultimate). |
| 🦖 **3 factions + bosses** | Dinosaurs, aliens, robots — each with elites, escalating bosses and multi-phase mini-bosses, plus ambient warriors. |
| 📈 **Roguelite meta** | Account levels, the *Punya* economy, a 14-perk shop, 22 achievements — all persistent. |
| 🌊 **Waves, modes & difficulty** | 4 difficulties (Pilgrim → Chakravyuha) × 4 modes (Endless / Time Attack / Last Stand / Boss Rush). |
| 🎚️ **Adaptive quality** | LOW / MEDIUM / HIGH / ULTRA tiers + a live FPS auto-tuner; mobile-first, scales to desktop/VR. |
| 🎨 **Cinematic rendering** | PBR + IBL, ACES tone-map, bloom, SSAO, SMAA, god-rays, DOF, motion blur — all tier-gated. |
| 🔊 **Zero audio files** | Every sound and the music are synthesized at runtime (Web Audio). |
| 🥽 **VR + Mixed Reality** | Full game on Meta Quest 3 via WebXR, plus a passthrough MR mode that spawns enemies into your real room. |
| 🖥️ **Desktop + macOS app** | Rebindable KBM, mouse-native menus, ULTRA+ presets, an installable PWA and a standalone macOS app. |
| 📦 **Asset-light & open** | Mostly procedural geometry; MIT-licensed code; no game framework, no TypeScript. |

---

## 💻 Platform matrix

One shared Three.js engine — **every platform ships from this repo**:

| Build | Platform | Input | Distribution | Where |
| --- | --- | --- | --- | --- |
| **Android / Web** | Android phone · any modern browser | Touch / KBM | APK (Capacitor) · web | `index.html` + `android/` |
| **Desktop** | Chrome (PWA) + standalone **macOS** app | Keyboard + mouse (rebindable) + gamepad | Installable PWA · `.app`/`.dmg` (Electron, Apple Silicon) | `src/desktop/` + `electron/` |
| **VR** | Meta **Quest 3** | 6DoF + Touch Plus controllers | Installable Quest app (Bubblewrap PWA→TWA) | `xr.html` + `src/profile-xr/` |
| **iOS** | iPhone/iPad (scaffold) | Touch | Xcode archive (needs Apple signing) | `ios/` |

<details>
<summary><strong>Feature availability by platform</strong></summary>

| Feature | Android / Web | Quest 3 VR | Desktop |
| --- | :---: | :---: | :---: |
| All 3 maps | ✅ | ✅ | ✅ |
| 6 weapons · 6 abilities · full roster | ✅ | ✅ | ✅ |
| Progression · economy · waves | ✅ | ✅ | ✅ |
| Quality tiers + FPS auto-tuner | ✅ | ✅ (72 Hz) | ✅ (+ULTRA) |
| Touch controls | ✅ | — | — |
| 6DoF motion controllers | — | ✅ | — |
| Rebindable keyboard + mouse / gamepad | — | — | ✅ |
| Installable app | ✅ APK | ✅ Quest app | ✅ PWA + macOS app |

The flat profile (`src/`) serves Android/Web/Desktop/macOS with runtime input
detection; the VR profile (`src/profile-xr/`) is a self-contained WebXR engine
that reuses the same worlds, entities, weapons, abilities, progression and audio.

</details>

---

## 🚀 Quick Start

Play in a browser in two commands:

```bash
npm install
npm run dev          # open http://localhost:5173
```

…or run the exact production bundle:

```bash
npm run build        # -> dist/
npm run preview      # serves the built app
```

Then pick a battlefield + difficulty and press **BEGIN THE BATTLE**.

<!-- ░░░ GAMEPLAY DEMO GIF PLACEHOLDER ░░░
     A short (≤8 s, ≤10 MB) gameplay GIF/loop is the single highest-converting
     asset for a game repo. Capture: pick a battlefield → wave combat → a boss kill.
     Save as docs/screenshots/demo.gif, then replace this comment with:
     <p align="center"><img src="docs/screenshots/demo.gif" alt="Gameplay demo" width="85%" /></p>
-->

> 📦 **Building for Android, Quest VR/MR or macOS?** Full prerequisites, signing
> and packaging are in **[docs/BUILD.md](docs/BUILD.md)**.

<details>
<summary><strong>Build cheat-sheet (Android · VR · Desktop · iOS)</strong></summary>

```bash
# Android debug APK — needs JDK 17 + Android SDK
npm run build && npm run cap:sync
cd android && JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleDebug

# Quest VR APK — needs a hosted HTTPS URL + a Quest 3
npm run build        # deploy dist/ to HTTPS, edit twa-manifest.json, then:
npm run twa:init && npm run twa:build       # -> app-release-signed.apk

# Desktop macOS app — Apple Silicon
npm run app:build                           # -> release/*.app + *.dmg

# iOS scaffold — needs Xcode + CocoaPods (signing for a device .ipa)
npx cap sync ios && cd ios/App && pod install
```

See [docs/BUILD.md](docs/BUILD.md) for the full instructions.

</details>

---

## 🌐 Maps

| Map | Setting |
| --- | --- |
| **Kurukshetra** (default) | The mythic battlefield — *Dinosaur Yuddha*. Fields a 10× boss population. |
| **Mumbai** | Marine Drive & the Taj — defend the city by the sea. |
| **SVNIT Surat** | A campus siege across academic blocks, hostels and sports grounds. |

All three return the same internal **world contract**, so every weapon, ability,
enemy and wave works identically across them. Architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 🎮 Gameplay at a glance

Hold ground against unending waves of dinosaurs, aliens and robots. Chain kills
for **combo** multipliers, clear waves to earn **Punya**, and spend it between
waves in the **War Council** on permanent **perks**. Climb from *Pilgrim* to
*Chakravyuha* difficulty, switch between Endless / Time Attack / Last Stand / Boss
Rush, and bank your level, perks and achievements across runs.

<details>
<summary><strong>Controls (Android/Web · VR · Desktop)</strong></summary>

**Android / Web** — `WASD`/left-stick move · mouse/right-side look · click/FIRE ·
hold right-click/ASTRA charge · `R` reload · `Space` jump · `1`–`6` weapons · `Q`
fire mode · `F G C E H X` abilities · `Esc` pause.

**Quest 3 VR** — head 6DoF look · left stick locomotion · right stick snap-turn ·
right trigger fire · A/B reload/cycle · left trigger cast ability · X/Y cycle
ability/toggle reload mode · wrist HUD. (MR: you physically walk; enemies come to you.)

**Desktop** — fully rebindable KBM (Settings → Controls) + gamepad.

Full reference: [docs/GAMEPLAY.md](docs/GAMEPLAY.md).

</details>

**→ Weapons, abilities, the full enemy roster, perks, economy & modes: [docs/GAMEPLAY.md](docs/GAMEPLAY.md)**

---

## 🧩 Tech stack

[![Three.js](https://img.shields.io/badge/Three.js-000000?logo=threedotjs&logoColor=white)](https://threejs.org/)
[![Vite](https://img.shields.io/badge/Vite-646CFF?logo=vite&logoColor=white)](https://vitejs.dev/)
[![Capacitor](https://img.shields.io/badge/Capacitor-119EFF?logo=capacitor&logoColor=white)](https://capacitorjs.com/)
[![Electron](https://img.shields.io/badge/Electron-47848F?logo=electron&logoColor=white)](https://www.electronjs.org/)
[![WebXR](https://img.shields.io/badge/WebXR-FF3B30)](https://immersiveweb.dev/)

- **Engine:** Three.js (plain ES modules — no game framework, no TypeScript).
- **Build:** Vite. **Android:** Capacitor. **VR:** WebXR + Bubblewrap (PWA→TWA).
  **Desktop app:** Electron + electron-builder.
- **Audio:** Web Audio API (procedural). **Storage:** `localStorage`.
- **QA:** Puppeteer headless smoke tests + a GitHub Actions [CI workflow](.github/workflows/ci.yml).

Deep dive: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## 📚 Documentation

📖 **Browse the full [documentation site](https://OWNER.github.io/REPO/)** (Docusaurus,
with search) — or read the same docs right here on GitHub. The site is generated from
these files; see [`website/`](website/README.md).

The documentation set lives in **[`docs/`](docs/README.md)**:

| Doc | What's inside |
| --- | --- |
| 🎮 [Gameplay](docs/GAMEPLAY.md) | Weapons, abilities, enemy roster, progression, economy, waves, difficulties, modes. |
| 📐 [Architecture](docs/ARCHITECTURE.md) | Module map, frame loop, the world contract, quality/LOD, rendering, entities. |
| 🔨 [Build & Deploy](docs/BUILD.md) | Web, Android, Quest VR/MR and Desktop builds end-to-end. |
| 🛣️ [Roadmap](docs/ROADMAP.md) · ❓ [FAQ](docs/FAQ.md) | Where it's headed · common questions. |
| 🤝 [Contributing](CONTRIBUTING.md) · 📜 [Credits](CREDITS.md) · 🗒️ [Changelog](CHANGELOG.md) | Get involved · attribution · history. |

---

## 🚧 Roadmap

Shipped: 3 maps, full combat + meta, the VR/MR port, and the Desktop/macOS port.
Next up: on-device 72 Hz VR tuning, deeper Mixed Reality (depth occlusion,
scene-mesh collision), and more content.

**→ Full roadmap: [docs/ROADMAP.md](docs/ROADMAP.md)**

---

## ❓ FAQ

A few quick ones (full list in [docs/FAQ.md](docs/FAQ.md)):

<details>
<summary><strong>What maps are there?</strong></summary>

Three: **Kurukshetra** (the default mythic battlefield, with a 10× boss
population), **Mumbai** (Marine Drive & the Taj) and **SVNIT Surat** (a campus
siege). All three share the same weapons, abilities, enemies and progression.
</details>

<details>
<summary><strong>Is my data tracked? Do I need a server?</strong></summary>

No analytics and no backend of ours. Everything runs client-side and your
progress is saved in your browser's `localStorage`.
</details>

<details>
<summary><strong>What can I run it on?</strong></summary>

Android & any modern browser, Meta Quest 3 (VR + MR), and Desktop (Chrome PWA +
macOS app). iOS isn't a packaged target yet.
</details>

---

## 🤝 Contributing

PRs are very welcome! The arsenal, abilities and perks are data-driven, and new
maps just need to return the world contract — there are copy-paste **recipes** for
adding a map / weapon / enemy / ability in **[CONTRIBUTING.md](CONTRIBUTING.md)**.

- 🐛 [Report a bug](.github/ISSUE_TEMPLATE/bug_report.md) · 💡 [Request a feature](.github/ISSUE_TEMPLATE/feature_request.md)
- 📐 Read the [Architecture](docs/ARCHITECTURE.md) and [Code conventions](CONTRIBUTING.md#code-conventions)
- 💚 Be excellent — [Code of Conduct](CODE_OF_CONDUCT.md)
- 🔐 Found a vulnerability? [Security policy](SECURITY.md)

---

## ⭐ Star this repo

If a gloriously over-the-top mythic FPS — dinosaurs, aliens and robots versus a
divine warrior — made you grin, a **star** helps others find the project and
genuinely fuels development. Thank you! 🙏

<!-- The chart below renders once OWNER/REPO is set to your GitHub slug. -->
[![Star History Chart](https://api.star-history.com/svg?repos=OWNER/REPO&type=Date)](https://star-history.com/#OWNER/REPO&Date)

---

## 🙏 Acknowledgments

Kurukshetra FPS stands on a lot of generous open work:

- **[Three.js](https://threejs.org/)** — the 3D engine that makes all of this possible.
- **[ambientCG](https://ambientcg.com/)** (CC0 textures), **[Poly Haven](https://polyhaven.com/)**
  (CC0 HDRI), **[Quaternius](https://quaternius.com/)** (CC0 models).
- **[Capacitor](https://capacitorjs.com/)**, **[Electron](https://www.electronjs.org/)**,
  **[Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap)**, **[Vite](https://vitejs.dev/)**.

Full per-asset attribution (and required notices) is in **[CREDITS.md](CREDITS.md)**.

---

## 📄 License & attribution

- **Source code:** [MIT](LICENSE) — code only.
- **Assets:** see **[CREDITS.md](CREDITS.md)**. Key obligations:
  - Bundled textures are **CC0**; some desktop models are **CC-BY 4.0** (attribution required).
  - The `public/models/boss-*.glb` files are almost certainly **CC0** but ship
    without embedded license metadata — **maintainers: confirm provenance before
    publishing** ([details](CREDITS.md#items-flagged-for-maintainer-review)).

> Set the real copyright holder in `LICENSE`/`CREDITS.md` and your own application
> IDs before a store release.

<div align="center">

---

*For Dharma. For Bharata. **Defend Kurukshetra.***

<sub>Built with Three.js · Made to be forked, learned from, and extended.</sub>

</div>
