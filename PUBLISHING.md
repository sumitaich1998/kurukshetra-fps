# Publishing checklist

<sub>🏠 [Home](README.md) • 🧭 [Docs](docs/README.md) • 📜 [Credits](CREDITS.md) • 🛡️ [Security](SECURITY.md) • 🗒️ [Changelog](CHANGELOG.md)</sub>

---

A maintainer's pre-publish checklist for taking Kurukshetra FPS public on GitHub.
The repo ships with intentional **placeholders** (so the docs/site/badges are ready
to go) — this is the list of things only you can finalize.

> [!IMPORTANT]
> **There is no git in this project yet.** Before the first commit, do the
> [secrets verification](#5-verify-secrets-are-excluded-before-the-first-commit) —
> the signing keystore must never be committed.

## 1. Replace the `OWNER/REPO` placeholder

A single find-and-replace of **`OWNER/REPO`** with your GitHub slug
(e.g. `janedoe/kurukshetra-fps`) wires up the CI/stars/Star-History badges, the
docs-site URL, and the deploy workflow. Occurrences live in:

- `README.md` (badges, docs-site link, Star buttons)
- `CHANGELOG.md` (compare/release links)
- `.github/ISSUE_TEMPLATE/config.yml` (contact links)
- `website/docusaurus.config.js` (**`ORG` / `PROJECT`** constants → `url`, `baseUrl`, `organizationName`, `projectName`)
- `website/scripts/sync-docs.mjs` (the `GH` constant used to rewrite links)
- `website/src/pages/index.js` (the `GITHUB_URL` constant)
- `.github/workflows/deploy-docs.yml` (setup comments)

> Tip: a repo-wide find-and-replace of `OWNER/REPO` covers them all. The generated
> `website/build/`, `website/.docusaurus/` and `website/docs/` also contain the
> placeholder, but they're gitignored and regenerated on build — no need to edit.

> For a GitHub Pages **project** site: `url = https://OWNER.github.io`,
> `baseUrl = /REPO/`. For a **user/org** site (a repo named `OWNER.github.io`),
> set `baseUrl = '/'`.

## 2. Set the copyright holder & contacts

- `LICENSE` — replace **"Kurukshetra FPS contributors"** with the real holder/year.
- `CREDITS.md` — same holder; confirm the year in the in-game credits block.
- `CODE_OF_CONDUCT.md` — set the enforcement contact (`[INSERT CONTACT METHOD …]`).
- `SECURITY.md` — set the security contact email (`[INSERT SECURITY CONTACT EMAIL]`).

## 3. Decide the application IDs

The builds use a `com.cloudai.*` namespace — change it to your own before any store
submission:

| Build | ID | Where |
| --- | --- | --- |
| Android | `com.cloudai.mahabharatfps` | `capacitor.config.json`, `android/app/build.gradle` |
| Quest (VR/MR) | `com.cloudai.kurukshetravr` | `vrx/twa-manifest.json` |
| Desktop (macOS) | `com.cloudai.kurukshetra.desktop` | `pcx/electron-builder.yml` |

## 4. Confirm asset licensing

- **Boss models** (`public/models/boss-*.glb`) ship without embedded license
  metadata. They are almost certainly **CC0** (Quaternius / three.js *Robot
  Expressive*) — confirm provenance and record it in
  [`CREDITS.md`](CREDITS.md#boss-models-gltf--provenance-to-confirm), or replace any
  you can't verify.
- Everything else is already attributed in [`CREDITS.md`](CREDITS.md). The three
  maps are generated from bundled code/assets — no runtime map-data services, so
  no data-provider attribution is required.

## 5. Verify secrets are excluded before the first commit

The repo contains a **signing keystore and its passwords** that must NEVER be
published:

| File | Type | Status |
| --- | --- | --- |
| `android-tools/release-key.jks` | Android signing **keystore** (binary) | ✅ ignored via `*.jks` |
| `android-tools/signing.properties` | Keystore **passwords** (store/key) | ✅ ignored via `signing.properties` |

The root [`.gitignore`](.gitignore) already excludes them. After `git init`,
**double-check** before committing:

```bash
git init
git add -A
git status --porcelain | grep -Ei 'android-tools/(release-key\.jks|signing\.properties)|\.jks$|\.keystore$|signing\.properties' \
  && echo "❌ STOP: a secret is staged — fix .gitignore before committing" \
  || echo "✅ No keystore/secret staged."
```

If anything shows up, unstage it (`git rm --cached <file>`) and confirm `.gitignore`
covers it. (Also note: `android-tools/env.sh` contains a local absolute path — not a
secret, but you may want to localize it.)

> A no-secrets sweep of the source found **no hardcoded API keys or tokens** — the
> game needs no network services at all. The only secrets are the two keystore
> files above.

## 6. Add the visual assets (optional but high-impact)

Drop these in `docs/screenshots/` and uncomment the marked `<img>` placeholders in
`README.md` (and `website/src/pages/index.js`):

| Asset | File | Recommended |
| --- | --- | --- |
| Hero banner | `docs/screenshots/hero-banner.png` | 1280×640, ≤1 MB |
| Logo | `docs/screenshots/logo.png` | ~400×400, transparent PNG |
| Gameplay demo | `docs/screenshots/demo.gif` | ≤8 s, ≤10 MB |

The curated real screenshots are already committed and used across the README and
the docs site.

## 7. Enable GitHub features

- **Pages:** Settings → Pages → Build and deployment → **Source: "GitHub Actions"**.
  Then the [`deploy-docs.yml`](.github/workflows/deploy-docs.yml) workflow publishes
  the site to `https://OWNER.github.io/REPO/` on each push to `main`.
- **Actions:** ensure Actions are enabled so [`ci.yml`](.github/workflows/ci.yml)
  (the build badge) runs.
- **Discussions:** Settings → Features → enable **Discussions** (the issue-template
  chooser links to it).
- Optional: branch protection on `main`, and a repo description + topics
  (e.g. `threejs`, `webxr`, `fps`, `game`, `webgl`, `electron`, `capacitor`).

## 8. First commit

```bash
git init
git add -A
git commit -m "Initial public release: Kurukshetra FPS"
git branch -M main
git remote add origin https://github.com/OWNER/REPO.git
git push -u origin main
```

After pushing: confirm the **CI** badge goes green, enable **Pages** (step 7), and
verify the docs site builds at `https://OWNER.github.io/REPO/`.

## 9. Optional upgrades

- **Algolia DocSearch** instead of the bundled local search (see
  [`website/README.md`](website/README.md)).
- A social-preview image (Settings → Social preview).
- Tag a release (`v1.21.0`) to match `CHANGELOG.md`.

---

When all boxes are checked, you're ready to ship. 🚀
