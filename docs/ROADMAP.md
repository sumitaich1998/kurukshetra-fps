# Roadmap

<sub>🏠 [Home](../README.md) • 🧭 [Docs](./README.md) • 📐 [Architecture](./ARCHITECTURE.md) • 🎮 [Gameplay](./GAMEPLAY.md) • 🔨 [Build](./BUILD.md) • ❓ [FAQ](./FAQ.md)</sub>

---

Where Kurukshetra FPS is and where it's headed across its three builds
(Android/Web · Quest 3 VR/MR · Desktop). This is **aspirational and
community-driven** — no dates are promised, and priorities shift with
contributions and feedback. Want something here sooner? Open a
[feature request](../.github/ISSUE_TEMPLATE/feature_request.md) or a PR
([CONTRIBUTING](../CONTRIBUTING.md)).

Legend: ✅ shipped · 🔧 in progress / needs hardware · 🗓️ planned · 🔭 exploring

---

## ✅ Shipped

- **Three worlds** — Kurukshetra (the mythic battlefield), Mumbai and SVNIT Surat,
  all procedurally generated behind one shared world contract.
- **Full combat** — 6 weapons, 6 abilities, three enemy factions with elites,
  bosses and multi-phase mini-bosses.
- **Meta layer** — account levels, the Punya economy, a 14-perk shop, 22
  achievements, 4 difficulties, 4 modes, score/combos, radar.
- **Adaptive quality** — LOW/MEDIUM/HIGH/ULTRA tiers + an FPS auto-tuner.
- **VR (Quest 3)** — the full game ported to WebXR with a 72 Hz pipeline, plus an
  additive `immersive-ar` color-passthrough **Mixed Reality** mode (pass 1) that
  spawns enemies into your real room.
- **Desktop** — Chrome PWA + a standalone macOS app (Electron, Apple Silicon) with
  rebindable KBM, mouse-native menus, ULTRA+ presets, and an optional realism pass
  (CC0/CC-BY models + HDRI).

## 🔧 In progress / needs hardware

- **VR on-device bring-up** — build/sideload the Bubblewrap TWA APK (needs a hosted
  HTTPS URL + a physical Quest 3) and tune real **72 Hz** across all maps
  (populations / entity LOD / FX caps / foveation). Frame rate is the central VR
  risk and can't be measured headlessly.
- **On-device mobile FPS** — confirm smoothness (incl. boss-death) on the target
  Samsung Galaxy A54; headless QA uses software GL (SwiftShader).
- **Desktop/macOS on-device tuning** — a hands-on play-test→tune loop on Apple
  Silicon at HIGH/ULTRA (render-scale, dynamic resolution, shadow/LOD levers).

## 🗓️ Planned

- **Signed Android release refresh** — fold the latest boss fixes + enemy realism
  into the signed release APK/AAB.
- **Desktop polish** — render-scale + post-FX UI sliders, live ability-key remaps,
  and swapping cars + street crowds to realism models (an InstancedMesh refactor;
  the manifest + layer API are ready).
- **VR comfort menu** — teleport option, turn/vignette tuning, world-space
  settings/shop panels + the system VR keyboard.

## 🔭 Exploring

- **WebGPU + multiview** (single-pass stereo) and Application SpaceWarp for VR as
  they mature for WebXR.
- **More content** — additional weapons, enemies, bosses and built-in maps.
- **A photoreal rigged human** for a desktop realism pass (needs a licensed
  source — no CC0/no-login photoreal rigged human exists today).
- **Desktop realism pass** — the original desktop fork's optional glTF/HDRI/PBR
  pipeline wasn't ported (large asset downloads); bring it in capability-gated.
- **iOS device build** — the Capacitor `ios/` scaffold is in-repo; a signed
  `.ipa` needs an Apple Developer account ([BUILD.md](./BUILD.md#ios-capacitor)).

---

See the [CHANGELOG](../CHANGELOG.md) for what's already landed. For the
real-world-map spin-off (incl. its Mixed-Reality mode), see
[google-map-fps](https://github.com/sumitaich1998/google-maps-fps).
