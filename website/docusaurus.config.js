// @ts-check
// Docusaurus v3 config for the Kurukshetra FPS documentation site.
//
// ──────────────────────────────────────────────────────────────────────────
// MAINTAINER: before deploying, find-and-replace OWNER/REPO below with your
// GitHub slug (e.g. you / kurukshetra-fps). For a GitHub Pages PROJECT site:
//   url  = https://OWNER.github.io     baseUrl = /REPO/
//   organizationName = OWNER           projectName = REPO
// (For a USER/ORG site repo named OWNER.github.io, set baseUrl = '/'.)
// ──────────────────────────────────────────────────────────────────────────

const { themes: prismThemes } = require('prism-react-renderer');

const ORG = 'OWNER';
const PROJECT = 'REPO';
const GITHUB_URL = `https://github.com/${ORG}/${PROJECT}`;

/** @type {import('@docusaurus/types').Config} */
const config = {
  title: 'Kurukshetra FPS',
  tagline: 'Fight dinosaurs, aliens & robots across three battlefields — on phone, VR and desktop.',
  favicon: 'img/favicon.svg',

  // ── GitHub Pages settings (PLACEHOLDERS — replace OWNER/REPO) ──
  url: `https://${ORG}.github.io`,
  baseUrl: `/${PROJECT}/`,
  organizationName: ORG,
  projectName: PROJECT,
  trailingSlash: false,

  // Broken links are downgraded to warnings so the build always succeeds even
  // before the OWNER/REPO slug is set; sync-docs.mjs rewrites doc links so the
  // rendered site links resolve.
  onBrokenLinks: 'warn',
  onBrokenAnchors: 'warn',

  i18n: { defaultLocale: 'en', locales: ['en'] },

  // CommonMark for .md (lenient: raw HTML, <details>, comments, braces all pass
  // through like GitHub) + Mermaid diagrams.
  markdown: { format: 'detect', mermaid: true, hooks: { onBrokenMarkdownLinks: 'warn' } },

  themes: [
    '@docusaurus/theme-mermaid',
    [
      // Local, offline search (no Algolia signup needed). Algolia DocSearch is
      // an optional upgrade — see website/README.md.
      require.resolve('@easyops-cn/docusaurus-search-local'),
      /** @type {import('@easyops-cn/docusaurus-search-local').PluginOptions} */
      ({
        hashed: true,
        indexBlog: false,
        docsRouteBasePath: '/docs',
        highlightSearchTermsOnTargetPage: true,
        explicitSearchResultPath: true,
      }),
    ],
  ],

  presets: [
    [
      'classic',
      /** @type {import('@docusaurus/preset-classic').Options} */
      ({
        docs: {
          sidebarPath: require.resolve('./sidebars.js'),
          routeBasePath: 'docs',
          // No editUrl: the docs are synced/generated, so an "edit" link would
          // be misleading. Edit the canonical files in ../docs (and the root
          // CONTRIBUTING.md / CREDITS.md) instead.
        },
        blog: false,
        theme: { customCss: require.resolve('./src/css/custom.css') },
      }),
    ],
  ],

  themeConfig:
    /** @type {import('@docusaurus/preset-classic').ThemeConfig} */
    ({
      colorMode: {
        defaultMode: 'dark',
        disableSwitch: false,
        respectPrefersColorScheme: false,
      },
      navbar: {
        title: 'Kurukshetra FPS',
        // To add a logo, drop docs/screenshots/logo.png in place and uncomment:
        // logo: { alt: 'Kurukshetra FPS', src: 'screenshots/logo.png' },
        items: [
          { type: 'docSidebar', sidebarId: 'docsSidebar', position: 'left', label: 'Docs' },
          { to: '/docs/intro', label: 'Get Started', position: 'left' },
          { to: '/docs/GAMEPLAY', label: 'Gameplay', position: 'left' },
          { href: GITHUB_URL, label: 'GitHub', position: 'right' },
          { href: `${GITHUB_URL}/stargazers`, label: '⭐ Star', position: 'right' },
        ],
      },
      footer: {
        style: 'dark',
        links: [
          {
            title: 'Docs',
            items: [
              { label: 'Getting Started', to: '/docs/intro' },
              { label: 'Gameplay', to: '/docs/GAMEPLAY' },
              { label: 'Build & Deploy', to: '/docs/BUILD' },
            ],
          },
          {
            title: 'Project',
            items: [
              { label: 'GitHub', href: GITHUB_URL },
              { label: 'Roadmap', to: '/docs/ROADMAP' },
              { label: 'Contributing', to: '/docs/CONTRIBUTING' },
              { label: 'Credits & Attribution', to: '/docs/CREDITS' },
            ],
          },
          {
            title: 'Engine',
            items: [
              { label: 'Three.js', href: 'https://threejs.org/' },
              { label: 'WebXR', href: 'https://immersiveweb.dev/' },
            ],
          },
        ],
        copyright:
          'Game code: MIT. ' +
          `Built with Docusaurus. © ${new Date().getFullYear()} Kurukshetra FPS contributors.`,
      },
      prism: {
        theme: prismThemes.github,
        darkTheme: prismThemes.dracula,
        additionalLanguages: ['bash', 'json', 'yaml'],
      },
      mermaid: {
        theme: { light: 'neutral', dark: 'dark' },
      },
    }),
};

module.exports = config;
