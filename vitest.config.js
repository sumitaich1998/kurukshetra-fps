import { defineConfig } from 'vitest/config';

// SEPARATE test config — intentionally NOT vite.config.js (which carries the
// multi-entry rollup inputs + the preview block the platform builds depend on).
// This file is ONLY consumed by vitest and never by `vite build`.
export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./test/setup.js'],
    include: ['test/**/*.test.js'],
    // Never let the project's backup copies (*.bak / *.bak.vr / *.bak.tests /
    // *.bak.range …) be discovered as tests OR pollute coverage.
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/release/**',
      '**/android/**',
      '**/ios/**',
      '**/custom-map-qa/**',
      '**/*.bak*',
    ],
    testTimeout: 20000,
    hookTimeout: 20000,
    // Big procedural world/entity construction is CPU-heavy; a small pool keeps
    // total wall-clock sane and avoids oversubscribing the machine.
    pool: 'threads',
    poolOptions: { threads: { singleThread: false, maxThreads: 4, minThreads: 1 } },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**'],
      // ONLY genuinely untestable-headless files are excluded; each is justified
      // in the test report. Backups are excluded so they never count.
      exclude: [
        '**/*.bak*',
        // Import-time, full-game boot orchestrators: they build the live render
        // pipeline (WebGLRenderer), the world, entities and DOM at module load —
        // not unit-testable headlessly. Their constituent modules ARE covered.
        'src/main.js',
        'src/xr.js',
        // Construct a real THREE.WebGLRenderer / WebXR session + RAF render loop;
        // require a live GPU context. Exercised indirectly; not unit-coverable.
        'src/engine/renderer.js',
        'src/profile-xr/engine/renderer.js',
      ],
      // Regression FLOOR set just below the suite's actual achieved coverage
      // (round 2: lines/statements ~92.9%, branches ~80.6%, functions ~90.9%).
      // A small margin absorbs the seeded-RNG variance in the entity AI exercises.
      thresholds: {
        lines: 92,
        functions: 89,
        branches: 79,
        statements: 92,
      },
    },
  },
});
