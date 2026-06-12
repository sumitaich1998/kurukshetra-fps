# 📚 Documentation

<sub>🏠 [Home](../README.md) • 📐 [Architecture](./ARCHITECTURE.md) • 🎮 [Gameplay](./GAMEPLAY.md) • 🔨 [Build](./BUILD.md) • 🛣️ [Roadmap](./ROADMAP.md) • ❓ [FAQ](./FAQ.md)</sub>

---

Everything you need to play, build, understand, or contribute to **Kurukshetra
FPS**. New here? Start with the [README](../README.md), then dive in below.

## Core docs

| Doc | What's inside |
| --- | --- |
| 🎮 **[Gameplay](./GAMEPLAY.md)** | Weapons, abilities, enemy roster, progression/economy, waves, difficulties, modes — with exact stats. |
| 📐 **[Architecture](./ARCHITECTURE.md)** | Module map, frame loop, the world contract, quality/LOD, rendering, entities, progression — with diagrams. |
| 🔨 **[Build & Deploy](./BUILD.md)** | Web, Android (Capacitor), Quest VR/MR (Bubblewrap), and Desktop (Electron) builds end-to-end. |
| 🛣️ **[Roadmap](./ROADMAP.md)** | What's shipped, in progress, planned and exploratory across all three builds. |
| ❓ **[FAQ](./FAQ.md)** | Maps, performance, platforms, privacy, contributing, troubleshooting. |

## Project & community

| File | Purpose |
| --- | --- |
| 🤝 **[Contributing](../CONTRIBUTING.md)** | Setup, code conventions, and recipes to add a map/weapon/enemy/ability. |
| 📜 **[Credits & Attribution](../CREDITS.md)** | Every third-party asset and its license. |
| 🗒️ **[Changelog](../CHANGELOG.md)** | Notable changes (Keep a Changelog format). |
| ⚖️ **[License](../LICENSE)** | MIT — source code only. |
| 🛡️ **[Security Policy](../SECURITY.md)** | How to report a vulnerability. |
| 💚 **[Code of Conduct](../CODE_OF_CONDUCT.md)** | Contributor Covenant 2.1. |

## Reading paths

- **"I just want to play it"** → [README → Quick Start](../README.md#-quick-start)
  then [Gameplay](./GAMEPLAY.md).
- **"I want to build/ship it"** → [Build & Deploy](./BUILD.md).
- **"I want to contribute"** → [Contributing](../CONTRIBUTING.md) +
  [Architecture](./ARCHITECTURE.md).

## The other platform layers

All platforms ship from this repo — see [BUILD.md](./BUILD.md) for each one:

- 🥽 VR (Meta Quest 3): `xr.html` + `src/profile-xr/` ([build instructions](./BUILD.md#quest-3-vr-bubblewrap-pwa--twa))
- 🖥️ Desktop (Chrome PWA + macOS Electron app): `src/desktop/` + `electron/` ([build instructions](./BUILD.md#desktop-chrome-pwa--macos-app-electron))
- 📱 iOS (Capacitor scaffold): `ios/` ([build instructions](./BUILD.md#ios-capacitor))
