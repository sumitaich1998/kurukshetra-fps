import { defineConfig } from 'vite';

// kurukshetra-fps ships TWO independent engine-profile entries that share this one
// repo + its public/ assets, emitted together by a single `vite build`:
//   - index.html → src/main.js   FLAT game (touch / KBM / Android / macOS)  [UNCHANGED]
//   - xr.html    → src/xr.js     WebXR VR profile (Meta Quest 3); engine in src/profile-xr/*
export default defineConfig({
  base: './',
  build: {
    outDir: 'dist',
    target: 'es2020',
    minify: 'esbuild',
    sourcemap: false,
    rollupOptions: {
      // Multi-entry: the flat game (index.html) + the VR profile (xr.html). Both
      // are emitted to dist/ so one hosted dist/ serves web, the desktop PWA, and
      // (via xr.html) the Quest TWA.
      input: {
        index: './index.html',
        xr: './xr.html',
      },
      output: {
        manualChunks: {
          three: ['three'],
        },
      },
    },
  },
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
});
