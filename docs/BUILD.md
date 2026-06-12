# Build & Deploy

<sub>🏠 [Home](../README.md) • 🧭 [Docs](./README.md) • 📐 [Architecture](./ARCHITECTURE.md) • 🎮 [Gameplay](./GAMEPLAY.md) • 🛣️ [Roadmap](./ROADMAP.md) • ❓ [FAQ](./FAQ.md)</sub>

---

Complete build, run and packaging instructions. **Every platform ships from this
one repository:**

- **Web** — Vite bundle (`dist/`), playable in any modern browser; on desktop
  Chrome it's an installable **PWA** with keyboard + mouse.
- **Android** — Capacitor wrapper (`android/`).
- **iOS** — Capacitor scaffold (`ios/`; signing required for a device `.ipa`).
- **Meta Quest 3 VR** — a second WebXR entry (`xr.html`, engine in
  `src/profile-xr/`), shippable as a Bubblewrap PWA→TWA APK.
- **macOS** — Electron app (`electron/`, packaged with electron-builder).

```
kurukshetra-fps/
├── index.html            # flat game entry (touch / KBM / Electron)
├── xr.html               # Quest 3 VR entry (WebXR)
├── src/                  # flat engine + world + entities + game systems
│   ├── desktop/          # desktop-only input/UI/quality (runtime-gated)
│   └── profile-xr/       # self-contained VR engine (Quest 3)
├── android/ , ios/       # Capacitor native shells
├── electron/             # macOS shell  (+ electron-builder.yml, build/)
├── twa-manifest.json     # Bubblewrap config for the Quest TWA APK
├── test/                 # Vitest suite (875 tests)
└── website/              # Docusaurus documentation site
```

**Contents**

- [Prerequisites](#prerequisites)
- [Web (Vite)](#web-vite)
- [Android (Capacitor)](#android-capacitor)
- [iOS (Capacitor)](#ios-capacitor)
- [Quest 3 VR (Bubblewrap PWA → TWA)](#quest-3-vr-bubblewrap-pwa--twa)
- [Desktop: Chrome PWA + macOS app (Electron)](#desktop-chrome-pwa--macos-app-electron)
- [Tests & headless QA](#tests--headless-qa)
- [Quick reference](#quick-reference)

---

## Prerequisites

| Tool | Version | Needed for |
| --- | --- | --- |
| **Node.js** | 20.19+ / 22+ (CI uses **24**) | all builds |
| **npm** | bundled with Node | all builds |
| **JDK 17** | e.g. Amazon Corretto 17 | Android + Quest APK |
| **Android SDK** | platform `android-34`, build-tools `34.0.0`, `platform-tools` (adb) | Android + Quest APK |
| **Xcode + CocoaPods** | latest | iOS |
| **macOS (Apple Silicon)** | 11+ | the macOS `.app`/`.dmg` |
| A modern Chromium browser | — | web/desktop play |
| A physical **Meta Quest 3** + public **HTTPS host** | — | installing/running the VR APK |

---

## Web (Vite)

```bash
npm install          # once
npm run dev          # dev server with hot reload (http://localhost:5173)
npm run build        # production bundle -> dist/  (emits index.html AND xr.html)
npm run preview      # serve the built dist/ (http://localhost:4173)
```

The dev server binds `0.0.0.0:5173` so you can open it from a phone on the same
network. `vite.config.js` is **multi-entry** (`index.html` + `xr.html`), outputs
to `dist/` with `base: './'` (so the bundle works from any path, incl. inside the
APK) and splits Three.js into its own chunk.

On desktop browsers the flat entry auto-detects a fine pointer and switches to
keyboard + mouse with mouse-native menus; on touch devices the original mobile
UI is used. The PWA (manifest + service worker in `public/`) installs from
Chrome's address-bar **Install** icon.

---

## Android (Capacitor)

The Android app wraps the `dist/` web build in a Capacitor WebView. App ID:
**`com.cloudai.mahabharatfps`**, app name **"Kurukshetra FPS"**, `versionCode 22` /
`versionName 1.21`.

### One-time environment

A convenience env file is provided at `android-tools/env.sh`:

```bash
source android-tools/env.sh   # sets JAVA_HOME (Corretto 17), ANDROID_HOME, PATH
```

…or set them inline per the debug command below.

### Debug APK

```bash
npm run build            # 1. build the web bundle -> dist/
npm run cap:sync         # 2. copy dist/ into the Android project (npx cap sync android)
cd android && JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleDebug
```

Output: `android/app/build/outputs/apk/debug/app-debug.apk` (~40 MB). Install it:

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

> Always re-run `npm run build && npm run cap:sync` after changing web code — the
> APK ships the snapshot in `dist/`, not your live `src/`.

### Signed release APK / AAB

Release signing is wired in `android/app/build.gradle`, which reads
`android-tools/signing.properties` **if it exists** (so debug builds need no
keystore). Keep the keystore local:

```
android-tools/
├── release-key.jks          # the signing keystore   (gitignored)
└── signing.properties       # store/key passwords    (gitignored)
```

With those present, build a signed release:

```bash
npm run build && npm run cap:sync
cd android
JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleRelease   # signed APK
JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew bundleRelease     # signed AAB (Play Store)
```

Outputs: `android/app/build/outputs/apk/release/app-release.apk` and
`.../bundle/release/app-release.aab`. (`npm run android:assemble` is a shortcut for
`assembleRelease`.)

> [!WARNING]
> `signing.properties` and `release-key.jks` contain **signing secrets**. They are
> excluded by `.gitignore` — never commit them; distribute the keystore
> out-of-band. Generate your own keystore with `keytool` if you don't have one.

---

## iOS (Capacitor)

An `ios/` Capacitor scaffold is included (CocoaPods-based). To sync and open it:

```bash
npm run build
npx cap sync ios
cd ios/App && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install
open App.xcworkspace        # Xcode
```

- An unsigned **simulator** build works out of the box (smoke check).
- A **device `.ipa`** requires an Apple Developer account: set your signing team
  in Xcode (Signing & Capabilities), then archive via *Product → Archive*.

---

## Quest 3 VR (Bubblewrap PWA → TWA)

The VR build lives **in this repo** as a second engine profile:
`src/profile-xr/` (direct-stereo renderer, controller input, world-space menus,
72 Hz tuner) booted from **`xr.html`**. All three maps (Kurukshetra / Mumbai /
SVNIT) are playable in VR. It ships as an **installable Quest app** by wrapping
the PWA as a **Trusted Web Activity (TWA) APK** with Bubblewrap (a plain
WebView APK is **not** viable — WebXR is unreliable there). App package:
**`com.kurukshetrafps.vr`** (`isMetaQuest: true`, `startUrl: /xr.html`).

WebXR needs a **secure context**, so on-headset play requires HTTPS hosting:

```bash
npm run build        # -> dist/ (includes xr.html)
# 1) Deploy dist/ to any static HTTPS host (Netlify/Vercel/Cloudflare/own server).
#    Ensure /xr.webmanifest, /sw.js, /icons/*, /.well-known/assetlinks.json are served.
#    Quick test: open https://<your-host>/xr.html in the Quest Browser -> Enter VR.

# 2) Point Bubblewrap at your host: edit twa-manifest.json ->
#    host, iconUrl, maskableIconUrl, webManifestUrl  (currently REPLACE_WITH_YOUR_HTTPS_HOST)

export JAVA_HOME="$(/usr/libexec/java_home -v 17)"
export ANDROID_HOME="$HOME/Library/Android/sdk"

npm run twa:doctor   # sanity-check the toolchain
npm run twa:init     # generate the Android TWA project (first run accepts SDK licenses)
npm run twa:build    # -> app-release-signed.apk (note the signing SHA-256)

# 3) Put that SHA-256 into public/.well-known/assetlinks.json and redeploy dist/
#    (removes the URL bar + enables verified launch straight into immersive)

# 4) Sideload (Developer Mode ON, USB connected):
"$ANDROID_HOME/platform-tools/adb" install -r app-release-signed.apk
#    (or drag the APK into SideQuest / Meta Quest Developer Hub)
```

The app then appears in the Quest library (filter **Unknown Sources**) and
launches straight into immersive VR.

> What needs the device/host (not automatable): the public HTTPS URL,
> Bubblewrap's first-run Gradle/build-tools download + license acceptance, the
> signing key + assetlinks fingerprint, and the physical Quest 3. **On-device
> frame rate (72 Hz)** is the central VR risk and can only be confirmed on the
> headset. (A Mixed-Reality passthrough mode is deliberately out of scope for
> this game's fixed maps — see the sibling project
> [google-map-fps](https://github.com/sumitaich1998/google-maps-fps), where MR
> is the headline mode.)

---

## Desktop: Chrome PWA + macOS app (Electron)

The desktop layer lives **in this repo**: rebindable keyboard+mouse + gamepad
input, mouse-native menus, desktop graphics tiers (`src/desktop/`), and an
Electron shell (`electron/`).

### Chrome (PWA)

```bash
npm run dev          # http://localhost:5173 (hot reload)
# or the production bundle:
npm run build && npm run preview   # http://localhost:4173
```

To install as a Chrome app: open the URL in desktop Chrome → the **Install**
icon in the address bar. It runs in its own window, installs a service worker
(offline app shell + prompt-driven updates), and can go borderless via
**Settings → Graphics → Fullscreen**.

### Standalone macOS app (`.app` / `.dmg`)

An Electron wrapper around the static Vite build, packaged for **Apple Silicon
(arm64)** via electron-builder (config in `electron-builder.yml`). App ID:
**`com.kurukshetrafps.desktop`**.

```bash
npm run app:build    # vite build + electron-builder --mac --arm64
# (dev: npm run app:dev — runs Vite + Electron together)
```

Outputs (gitignored):

- `release/mac-arm64/Kurukshetra FPS.app` (arm64 app bundle)
- `release/Kurukshetra FPS-<version>-arm64.dmg`

The app is **ad-hoc signed** (`mac.identity: "-"`) with hardened runtime +
entitlements, min macOS **11.0**. It is **not notarized**, so:

- **First launch on the build Mac:** right-click the app → **Open** (Gatekeeper),
  then double-click thereafter.
- **Distribution to other Macs** requires a paid **Apple Developer ID** certificate
  + **notarization** (set `mac.notarize` and a real `identity` in
  `electron-builder.yml`).

---

## Tests & headless QA

```bash
npm test               # 875 Vitest unit + integration tests (~1 min)
npm run test:coverage  # + coverage report (locked thresholds: ~93% lines)
```

A Puppeteer smoke harness also ships for render checks (SwiftShader software GL —
useful for catching build/console/render regressions, **not** real GPU FPS):

```bash
SMOKE_MAP=<kurukshetra|mumbai|svnit> SMOKE_TIER=<low|medium|high|ultra> node tools/smoketest.mjs
```

---

## Quick reference

```bash
# --- Web ---
npm install && npm run dev                  # dev
npm run build && npm run preview            # prod bundle (index.html + xr.html)

# --- Tests ---
npm test                                    # full Vitest suite

# --- Android debug APK ---
npm run build && npm run cap:sync
cd android && JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleDebug

# --- Android signed release (needs android-tools/ keystore) ---
cd android && JAVA_HOME=$(/usr/libexec/java_home -v 17) ./gradlew assembleRelease   # + bundleRelease for AAB

# --- iOS scaffold ---
npx cap sync ios && cd ios/App && pod install   # then open App.xcworkspace in Xcode

# --- Quest VR APK ---
npm run build  # deploy dist/ to HTTPS, edit twa-manifest.json, then:
npm run twa:init && npm run twa:build       # -> app-release-signed.apk

# --- Desktop macOS app ---
npm run app:build                           # -> release/*.app + *.dmg
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for how the shared engine, the desktop
layer and the VR profile fit together.
