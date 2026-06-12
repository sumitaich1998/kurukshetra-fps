/**
 * electron/preload.js — minimal, context-isolated preload.
 *
 * NOTE: Electron preload scripts intentionally IGNORE package.json
 * `"type": "module"`, so even though the rest of this package is ESM, a `.js`
 * preload is loaded as CommonJS. That is why this file uses `require()` rather
 * than `import` — it works under the sandbox's polyfilled `require`, which can
 * load the `electron` module.
 *
 * With contextIsolation enabled, the page cannot see Node or Electron internals.
 * We expose nothing privileged — only a tiny frozen, read-only marker so the web
 * app could detect that it is running inside the desktop shell if it ever wants
 * to. No IPC, no fs, no remote — nothing the renderer could abuse.
 */
const { contextBridge } = require('electron');

try {
  contextBridge.exposeInMainWorld(
    'kurukshetra',
    Object.freeze({
      isElectron: true,
      platform: process.platform,
    }),
  );
} catch (_err) {
  // Never let a preload failure block the game from booting.
}
