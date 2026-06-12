# Kurukshetra FPS — Documentation site

A [Docusaurus v3](https://docusaurus.io/) site that publishes the project docs as a
polished, searchable website. The repo's top-level `README.md` and `docs/*.md`
remain the **canonical, GitHub-browsable source**; this site is generated from them.

## How it sources the docs (no duplication)

`docs/` (and the root `CONTRIBUTING.md` / `CREDITS.md`) are the single source of
truth. A small build step, [`scripts/sync-docs.mjs`](scripts/sync-docs.mjs), copies
them into `website/docs/` and `website/static/screenshots/` and lightly transforms
the markdown for Docusaurus (strips the GitHub nav bar, rewrites relative links,
converts `> [!NOTE]` alerts into admonitions, and generates a Getting Started page).

It runs automatically via the `prebuild` / `prestart` npm hooks, so you never edit
the generated copies — **edit the canonical files in `../docs/`** (and the root
`CONTRIBUTING.md` / `CREDITS.md`). The generated `website/docs/` and
`website/static/screenshots/` are gitignored.

## Run locally

```bash
cd website
npm install
npm start            # dev server with live reload (runs sync first) → http://localhost:3000
# or build the static site:
npm run build        # outputs website/build/
npm run serve        # serve the production build locally
```

> Requires Node.js ≥ 18 (the CI uses Node 20).

## Features

- 🌒 Dark, game-y theme (`src/css/custom.css`) + a custom landing page
  (`src/pages/index.js`) leading with the game's hook and feature highlights.
- 🔎 **Local, offline search** via `@easyops-cn/docusaurus-search-local` — no signup.
- 🧜 **Mermaid diagrams** rendered from the docs' code blocks.
- 🧭 Sidebar: Getting Started → Gameplay → Architecture → Build →
  Contributing → Roadmap → FAQ → Credits.

## Deploy (GitHub Pages)

A workflow at [`../.github/workflows/deploy-docs.yml`](../.github/workflows/deploy-docs.yml)
builds and deploys on every push to `main`/`master`.

**Maintainer setup:**

1. Find-and-replace **`OWNER/REPO`** with your GitHub slug in
   `docusaurus.config.js` (and elsewhere — see [`../PUBLISHING.md`](../PUBLISHING.md)).
   - Project site: `url = https://OWNER.github.io`, `baseUrl = /REPO/`.
   - User/org site (repo `OWNER.github.io`): `baseUrl = /`.
2. Repo → **Settings → Pages → Source: "GitHub Actions"**.
3. Push to `main` — the site deploys to `https://OWNER.github.io/REPO/`.

## Optional: Algolia DocSearch

Local search ships by default. To upgrade to hosted [Algolia DocSearch](https://docsearch.algolia.com/):
apply for DocSearch (free for open source), then remove the
`@easyops-cn/docusaurus-search-local` theme and add the `algolia` block to
`themeConfig` with your `appId` / `apiKey` / `indexName`.
