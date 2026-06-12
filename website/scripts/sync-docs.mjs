#!/usr/bin/env node
/**
 * sync-docs.mjs — build-time sync of the CANONICAL repo docs into the Docusaurus
 * site, so `docs/` (and the root CONTRIBUTING.md / CREDITS.md) stay the single
 * source of truth and never diverge.
 *
 * It copies ../docs/*.md + ../CONTRIBUTING.md + ../CREDITS.md into ./docs/, and
 * ../docs/screenshots/* into ./static/screenshots/, transforming the markdown so
 * it renders cleanly in Docusaurus:
 *   1. strips the GitHub `<sub>… nav …</sub>` bar (the site has its own sidebar),
 *   2. rewrites relative links — sibling docs stay internal; everything else
 *      (code and root files) points at GitHub via the OWNER/REPO placeholder,
 *   3. converts GitHub `> [!NOTE]` alerts into Docusaurus admonitions,
 *   4. generates an `intro.md` "Getting Started" page.
 *
 * Run automatically via the `prebuild` / `prestart` npm scripts. The generated
 * ./docs/ and ./static/screenshots/ are gitignored.
 *
 * MAINTAINER: the GitHub URLs below use the OWNER/REPO placeholder — they resolve
 * once you find-and-replace OWNER/REPO across the repo (see PUBLISHING.md).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const websiteDir = path.resolve(__dirname, '..');
const repoDir = path.resolve(websiteDir, '..');
const docsOut = path.join(websiteDir, 'docs');
const shotsOut = path.join(websiteDir, 'static', 'screenshots');

const GH = 'https://github.com/sumitaich1998/kurukshetra-fps';

// out filename  ->  repo-relative source path
const SOURCES = [
  { out: 'GAMEPLAY.md', repoPath: 'docs/GAMEPLAY.md' },
  { out: 'ARCHITECTURE.md', repoPath: 'docs/ARCHITECTURE.md' },
  { out: 'BUILD.md', repoPath: 'docs/BUILD.md' },
  { out: 'ROADMAP.md', repoPath: 'docs/ROADMAP.md' },
  { out: 'FAQ.md', repoPath: 'docs/FAQ.md' },
  { out: 'CONTRIBUTING.md', repoPath: 'CONTRIBUTING.md' },
  { out: 'CREDITS.md', repoPath: 'CREDITS.md' },
];

// Doc ids that exist inside the site (sibling links stay internal).
const SYNCED = new Set([
  'intro', 'ARCHITECTURE', 'GAMEPLAY', 'BUILD', 'ROADMAP', 'FAQ', 'CONTRIBUTING', 'CREDITS',
]);

/** Rewrite a single markdown link target for the Docusaurus site. */
function rewriteLink(target, baseDir) {
  const t = target.trim();
  if (/^(https?:|mailto:|tel:|\/\/|\/|#)/.test(t)) return t; // external / absolute / anchor
  const hash = t.indexOf('#');
  const p = hash >= 0 ? t.slice(0, hash) : t;
  const anchor = hash >= 0 ? t.slice(hash) : '';
  if (!p) return t;

  const repoRel = path.posix.normalize(path.posix.join(baseDir, p));
  // Any link escaping the repo root → the README "platform matrix" (safety net).
  if (repoRel.startsWith('..')) return `${GH}#-platform-matrix`;

  if (/\.md$/i.test(p)) {
    const base = path.posix.basename(p).replace(/\.md$/i, '');
    if (repoRel === 'README.md') return '/';                       // main README → site home
    if (repoRel === 'docs/README.md') return './intro.md' + anchor; // docs index → intro
    if (SYNCED.has(base)) return `./${base}.md${anchor}`;          // sibling doc
    return `${GH}/blob/main/${repoRel}${anchor}`;                  // other in-repo .md
  }
  // Non-markdown in-repo file/dir → GitHub blob/tree.
  const isDir = p.endsWith('/');
  return `${GH}/${isDir ? 'tree' : 'blob'}/main/${repoRel.replace(/\/$/, '')}${anchor}`;
}

/** Convert GitHub `> [!NOTE]` alert blocks into Docusaurus admonitions. */
function convertAdmonitions(content) {
  const TYPE = { NOTE: 'note', TIP: 'tip', IMPORTANT: 'info', WARNING: 'warning', CAUTION: 'danger' };
  const lines = content.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/);
    if (!m) { out.push(lines[i]); continue; }
    out.push(`:::${TYPE[m[1]]}`);
    i++;
    while (i < lines.length && /^>/.test(lines[i])) {
      out.push(lines[i].replace(/^>\s?/, ''));
      i++;
    }
    out.push(':::');
    i--; // the for-loop will re-increment
  }
  return out.join('\n');
}

function transform(content, repoPath) {
  const baseDir = path.posix.dirname(repoPath);
  // 1) strip the GitHub nav bar (starts with the 🏠 Home link).
  content = content.replace(/<sub>🏠[\s\S]*?<\/sub>\n?/, '');
  // 2) rewrite markdown links (skips fenced code: mermaid/bash have no `](` ).
  content = content.replace(/\]\(([^)]+)\)/g, (_m, target) => `](${rewriteLink(target, baseDir)})`);
  // 3) GitHub alerts → admonitions.
  content = convertAdmonitions(content);
  return content;
}

function intro() {
  return `---
title: Getting Started
description: Run Kurukshetra FPS — dinosaurs, aliens and robots across three battlefields.
---

# Getting Started

> **Fight dinosaurs, aliens & robots across three battlefields — on phone, VR and desktop.**

**Kurukshetra FPS** is a Three.js first-person shooter where a lone divine warrior
holds the line against unending waves of dinosaurs, aliens and robots across three
hand-built worlds — **Kurukshetra**, **Mumbai** and **SVNIT Surat** — backed by
deep roguelite progression.

## Quick Start (Web)

Play in a browser in two commands:

\`\`\`bash
npm install
npm run dev          # open http://localhost:5173
\`\`\`

…or run the exact production bundle:

\`\`\`bash
npm run build        # -> dist/
npm run preview      # serves the built app
\`\`\`

Then pick a battlefield + difficulty and press **BEGIN THE BATTLE**.

## Build for a platform

Kurukshetra FPS ships on three platforms from one engine:

- **Android / Web** (Capacitor) — the canonical build.
- **Meta Quest 3** (WebXR) — VR + a passthrough **Mixed Reality** mode.
- **Desktop** — Chrome PWA + a standalone macOS app (Electron).

Full prerequisites, signing and packaging are in [**Build & Deploy**](./BUILD.md).

## Where to next

- 🎮 [**Gameplay**](./GAMEPLAY.md) — weapons, abilities, enemies, progression.
- 📐 [**Architecture**](./ARCHITECTURE.md) — how the engine fits together.
- 🤝 [**Contributing**](./CONTRIBUTING.md) — add a map/weapon/enemy/ability.
- 🛣️ [**Roadmap**](./ROADMAP.md) · ❓ [**FAQ**](./FAQ.md) · 📜 [**Credits**](./CREDITS.md)
`;
}

function copyScreenshots() {
  const src = path.join(repoDir, 'docs', 'screenshots');
  if (!fs.existsSync(src)) return 0;
  fs.mkdirSync(shotsOut, { recursive: true });
  let n = 0;
  for (const f of fs.readdirSync(src)) {
    if (!/\.(png|jpe?g|gif|webp|svg)$/i.test(f)) continue;
    fs.copyFileSync(path.join(src, f), path.join(shotsOut, f));
    n++;
  }
  return n;
}

function main() {
  fs.mkdirSync(docsOut, { recursive: true });

  let docCount = 0;
  for (const { out, repoPath } of SOURCES) {
    const abs = path.join(repoDir, repoPath);
    if (!fs.existsSync(abs)) {
      console.warn(`[sync-docs] WARN: missing ${repoPath} — skipped`);
      continue;
    }
    const transformed = transform(fs.readFileSync(abs, 'utf8'), repoPath);
    fs.writeFileSync(path.join(docsOut, out), transformed);
    docCount++;
  }

  fs.writeFileSync(path.join(docsOut, 'intro.md'), intro());
  docCount++;

  const shots = copyScreenshots();
  console.log(`[sync-docs] synced ${docCount} docs + ${shots} screenshots → website/docs, website/static/screenshots`);
}

main();
