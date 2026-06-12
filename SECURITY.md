# Security Policy

Kurukshetra FPS is a **client-side** game (it runs entirely in the browser / a
WebView / Electron). It has **no backend and no user accounts** — all state lives
in the player's own `localStorage`, all three maps are generated locally from
bundled code/assets, and the game makes **no runtime network requests**.

## Supported versions

| Version | Supported |
| --- | --- |
| Latest `main` / `1.x` | ✅ |
| Older snapshots | ❌ |

Security fixes land on the latest version; please test against current `main`.

## Reporting a vulnerability

**Please do not open a public issue for security reports.**

- Preferred: open a **private GitHub Security Advisory**
  (*Security → Report a vulnerability*) on the repository.
- Or email the maintainer at **[INSERT SECURITY CONTACT EMAIL]**.

Please include:

- affected build (Android/Web · VR/MR · Desktop) and version,
- a clear description and reproduction steps (and a PoC if possible),
- the potential impact.

We aim to acknowledge reports within a few business days and to keep you updated
as we investigate. Please give us a reasonable window to ship a fix before public
disclosure; we're happy to credit you.

## Scope & notes

In scope:

- XSS / code-injection via untrusted input or locally cached data,
- the Android (Capacitor) and Desktop (Electron) shells and their permissions,
- the service worker / PWA caching used by the Desktop and VR builds.

Out of scope / by design:

- there is **no server** to attack and **no authentication**; data is local,
- third-party data services' own availability or content,
- denial-of-service from supplying extreme inputs to a purely local game,
- the bundled test/QA harnesses (`tools/`) which are dev-only.

> Maintainers: never commit signing secrets (`android-tools/release-key.jks`,
> `signing.properties`) or any keystore to a public repository. See
> [`docs/BUILD.md`](docs/BUILD.md) and [`CREDITS.md`](CREDITS.md).
