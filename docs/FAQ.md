# FAQ

<sub>🏠 [Home](../README.md) • 🧭 [Docs](./README.md) • 📐 [Architecture](./ARCHITECTURE.md) • 🎮 [Gameplay](./GAMEPLAY.md) • 🔨 [Build](./BUILD.md) • 🛣️ [Roadmap](./ROADMAP.md)</sub>

---

## General

<details open>
<summary><strong>What is Kurukshetra FPS?</strong></summary>

A browser-native first-person shooter built on Three.js where dinosaurs, aliens
and robots collide on the mythic battlefield of Kurukshetra. It ships three
hand-built worlds — Kurukshetra, Mumbai and SVNIT Surat — across three builds:
Android/Web, Meta Quest 3 (VR + Mixed Reality) and Desktop (Chrome + macOS). See
the [README](../README.md).
</details>

<details>
<summary><strong>Is it free and open source?</strong></summary>

The **source code** is open under the [MIT License](../LICENSE). Bundled assets
have their own licenses — see [CREDITS.md](../CREDITS.md). Most of what you see is
generated procedurally at runtime; a few bundled 3D models are CC-BY (attribution
required).
</details>

<details>
<summary><strong>Do I need an account or a server?</strong></summary>

No. There's **no backend and no accounts** — everything runs client-side and your
progress is saved in your browser's `localStorage`. There is no network use during
play.
</details>

<details>
<summary><strong>What maps are there?</strong></summary>

Three: **Kurukshetra** (the default mythic battlefield, which fields a 10× boss
population), **Mumbai** (Marine Drive & the Taj), and **SVNIT Surat** (a campus
siege). Pick one on the start screen; all three share the same weapons, abilities,
enemies and progression.
</details>

## Platforms & performance

<details>
<summary><strong>What can I play it on?</strong></summary>

- **Android / Web** — the canonical build (any modern browser; APK via Capacitor).
- **Meta Quest 3** — a WebXR VR port with a Mixed Reality (passthrough) mode.
- **Desktop** — Chrome (installable PWA) and a standalone macOS app (Apple Silicon).

See [BUILD.md](./BUILD.md) for how to build/run each.
</details>

<details>
<summary><strong>Will it run smoothly on my device?</strong></summary>

There are four quality tiers (Low/Medium/High/Ultra) plus an **FPS auto-tuner** that
adapts in real time. The mobile target is a mid-range phone (Samsung Galaxy A54);
desktop/VR light up the higher tiers. Pick a tier in **Settings**, or use **Auto**.
</details>

<details>
<summary><strong>Is there an iOS build?</strong></summary>

Not currently — iOS was dropped (it needs a full Xcode/CocoaPods toolchain). The web
build still runs in mobile Safari, but it isn't a packaged/optimized target.
</details>

<details>
<summary><strong>Is there a Mixed Reality mode on Quest?</strong></summary>

Not in this game — its three maps are fixed battlefields, which don't suit
color-passthrough MR. The sibling project
[google-map-fps](https://github.com/sumitaich1998/google-maps-fps) makes MR the
headline mode: enemies spawn into your **real room** via Quest 3 passthrough.
This game ships full **immersive VR** (`xr.html`) on Quest 3.
</details>

## Contributing & assets

<details>
<summary><strong>How do I add a map / weapon / enemy / ability?</strong></summary>

There are step-by-step recipes in [CONTRIBUTING.md](../CONTRIBUTING.md#recipes). The
arsenal, abilities and perks are data-driven, and maps just need to return the
[world contract](./ARCHITECTURE.md#the-world-contract).
</details>

<details>
<summary><strong>Can I reuse the assets?</strong></summary>

Check [CREDITS.md](../CREDITS.md) — it lists every third-party asset and its
license. Bundled textures are CC0; some desktop models are CC-BY (attribution
required).
</details>

<details>
<summary><strong>Why dinosaurs, aliens, robots AND the Mahabharata?</strong></summary>

It's an unapologetically over-the-top "forgotten war" mash-up — a divine warrior
with mythic astras (the Sharanga, Sudarshana Chakra, Brahmastra, Pashupatastra…)
fighting cross-era invaders. The theming draws on public-domain Mahabharata lore.
</details>

## Troubleshooting

<details>
<summary><strong>The game won't capture my mouse / pointer lock issues (desktop).</strong></summary>

Click the game canvas to (re)capture the mouse; press <kbd>Esc</kbd> to release it
and open the pause menu. Some browsers require a user gesture to re-lock.
</details>

---

Didn't find your answer? Open a
[Discussion or issue](../.github/ISSUE_TEMPLATE/) — and if the project's useful to
you, please ⭐ **star the repo**.
