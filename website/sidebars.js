// @ts-check
// Manual sidebar mirroring the canonical docs order. Doc IDs are the synced
// filenames (see scripts/sync-docs.mjs), which copies ../docs/*.md plus the
// root CONTRIBUTING.md / CREDITS.md into ./docs/ at build time.

/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  docsSidebar: [
    { type: 'doc', id: 'intro', label: '🚀 Getting Started' },
    { type: 'doc', id: 'GAMEPLAY', label: '🎮 Gameplay' },
    { type: 'doc', id: 'ARCHITECTURE', label: '📐 Architecture' },
    { type: 'doc', id: 'BUILD', label: '🔨 Build & Deploy' },
    { type: 'doc', id: 'CONTRIBUTING', label: '🤝 Contributing' },
    { type: 'doc', id: 'ROADMAP', label: '🛣️ Roadmap' },
    { type: 'doc', id: 'FAQ', label: '❓ FAQ' },
    { type: 'doc', id: 'CREDITS', label: '📜 Credits' },
  ],
};

module.exports = sidebars;
