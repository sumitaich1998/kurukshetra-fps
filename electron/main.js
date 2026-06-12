/**
 * electron/main.js — macOS shell for "Kurukshetra FPS" (desktop web build).
 *
 * This is an ES module: the app's package.json has `"type": "module"`, and the
 * Electron MAIN process honours that (Electron >= 28). Preload scripts do NOT
 * honour it — see electron/preload.js, which is loaded as CommonJS.
 *
 * LOAD STRATEGY (production): the Vite build emits hashed ES-module chunks under
 * `dist/assets/*`, the index references them with `crossorigin`, and the game
 * loads models from ABSOLUTE paths (e.g. `/models/boss-robot.glb`). Plain
 * `file://` breaks all of that (absolute paths resolve to the disk root, module
 * MIME/CORS checks fail, WebGL asset loads fail). So instead we register a
 * privileged, standard, secure custom scheme `app://` and serve `dist/` through
 * `protocol.handle()`. The page loads from `app://local/` so every relative
 * (`./assets/…`, `textures/…`) and absolute (`/models/…`) URL resolves against
 * the same origin and maps straight onto a file in `dist/`.
 *
 * In DEV (VITE_DEV=1) we skip all of the above and load the Vite dev server.
 */
import { app, BrowserWindow, Menu, protocol, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ESM has no __dirname; derive it from import.meta.url.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const isDev = process.env.VITE_DEV === '1';
const DEV_URL = process.env.VITE_DEV_URL || 'http://localhost:5173';

// Custom scheme details. `local` is just an opaque host so URLs have an origin.
const APP_SCHEME = 'app';
const APP_HOST = 'local';
const APP_URL = `${APP_SCHEME}://${APP_HOST}/index.html`;

// The built web app. app.getAppPath() resolves to the project root in dev and to
// the (asar) app root once packaged; `dist/` sits beside this file's parent.
const DIST_DIR = path.join(app.getAppPath(), 'dist');

// Make the runtime app name match the packaged productName so the macOS app menu
// / About panel read "Kurukshetra FPS" even when launched in dev via `electron .`.
app.setName('Kurukshetra FPS');

/**
 * Register `app://` as a standard + secure scheme BEFORE the app is ready.
 * - standard      → real origin semantics so relative/absolute URLs resolve.
 * - secure        → treated as a secure context (WebGL/crypto/etc. all happy).
 * - supportFetchAPI + corsEnabled + stream → three.js GLTF/Texture loaders fetch
 *   freely from the same origin.
 * We deliberately do NOT enable `allowServiceWorkers`: the PWA service worker
 * then simply fails to register inside Electron (the page already `.catch()`es
 * it), which is exactly the "skip/no-op the SW" behaviour we want.
 */
protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.txt': 'text/plain; charset=utf-8',
};

function mimeFor(filePath) {
  return MIME_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

// A no-op service worker. If the SW ever does register (e.g. on a future Electron
// that allows it on custom schemes) this body installs nothing and immediately
// unregisters itself, so it can never intercept fetches or serve stale assets.
const SW_NOOP =
  "self.addEventListener('install',()=>self.skipWaiting());" +
  "self.addEventListener('activate',(e)=>{e.waitUntil((async()=>{" +
  "try{await self.registration.unregister();}catch(_){}})());});";

const CORS_HEADER = { 'access-control-allow-origin': '*' };

/** Serve the built `dist/` tree over the custom `app://` scheme. */
function registerAppProtocol() {
  protocol.handle(APP_SCHEME, async (request) => {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url).pathname);
    } catch {
      return new Response('Bad request', { status: 400, headers: CORS_HEADER });
    }

    if (pathname === '/' || pathname === '') pathname = '/index.html';

    // Neutralise the PWA service worker regardless of scheme behaviour.
    if (pathname === '/sw.js') {
      return new Response(SW_NOOP, {
        status: 200,
        headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store', ...CORS_HEADER },
      });
    }

    // Resolve within DIST_DIR and refuse anything that escapes it.
    const filePath = path.join(DIST_DIR, pathname.replace(/^\/+/, ''));
    const within = path.relative(DIST_DIR, filePath);
    if (within.startsWith('..') || path.isAbsolute(within)) {
      return new Response('Forbidden', { status: 403, headers: CORS_HEADER });
    }

    try {
      const data = await fs.promises.readFile(filePath);
      return new Response(data, {
        status: 200,
        headers: { 'content-type': mimeFor(filePath), 'cache-control': 'no-cache', ...CORS_HEADER },
      });
    } catch (err) {
      // SPA-style fallback: extension-less misses fall back to the app shell.
      if (err && err.code === 'ENOENT' && !path.extname(filePath)) {
        try {
          const shellHtml = await fs.promises.readFile(path.join(DIST_DIR, 'index.html'));
          return new Response(shellHtml, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache', ...CORS_HEADER },
          });
        } catch {
          /* fall through to 404 */
        }
      }
      return new Response('Not found', { status: 404, headers: CORS_HEADER });
    }
  });
}

/**
 * Auto-approve exactly the permissions the FPS needs:
 *  - pointerLock → the mouse-look controller calls requestPointerLock().
 *  - fullscreen  → the in-game Settings "Fullscreen" toggle uses the HTML
 *                  Fullscreen API.
 * Everything else is denied.
 */
function setupPermissions(ses) {
  const ALLOWED = new Set(['pointerLock', 'fullscreen']);
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(ALLOWED.has(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => ALLOWED.has(permission));
}

/** Proper macOS menu: app menu (Quit ⌘Q), Edit roles, View, Window. */
function buildMenu() {
  const viewSubmenu = [{ role: 'togglefullscreen' }];
  if (isDev) {
    viewSubmenu.push(
      { type: 'separator' },
      { role: 'reload' },
      { role: 'forceReload' },
      { role: 'toggleDevTools' },
    );
  }

  const template = [
    { role: 'appMenu' }, // About/Hide/Quit (⌘Q) — labelled with app.setName().
    { role: 'editMenu' }, // standard Undo/Redo/Cut/Copy/Paste/Select All.
    { label: 'View', submenu: viewSubmenu },
    { role: 'windowMenu' },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

let mainWindow = null;

function loadDev(win) {
  win.loadURL(DEV_URL).catch(() => {});
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#1a0a05', // matches the game's dark battlefield theme.
    title: 'Kurukshetra FPS',
    show: false, // avoid a white flash; reveal on ready-to-show.
    resizable: true,
    fullscreenable: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webgl: true,
      backgroundThrottling: false, // keep the render loop full-speed.
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => mainWindow.show());

  const wc = mainWindow.webContents;

  // Open real http(s) links in the user's browser; never spawn child windows.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  // Keep the window pinned to the app (or the dev server); send stray external
  // navigations to the default browser instead.
  wc.on('will-navigate', (event, url) => {
    const allowed = url.startsWith(`${APP_SCHEME}://`) || (isDev && url.startsWith(DEV_URL));
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  if (isDev) {
    // The dev server may not be up yet when Electron starts; retry on failure.
    wc.on('did-fail-load', (_e, errorCode, _desc, _validatedURL, isMainFrame) => {
      // -3 == ERR_ABORTED, a normal side effect of re-navigation; ignore it.
      if (isDev && isMainFrame && errorCode !== -3) {
        setTimeout(() => {
          if (!mainWindow || mainWindow.isDestroyed()) return;
          loadDev(mainWindow);
        }, 600);
      }
    });
    loadDev(mainWindow);
  } else {
    mainWindow.loadURL(APP_URL);
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Single-instance: focus the existing window instead of opening a second copy.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    if (!isDev) registerAppProtocol();
    setupPermissions(session.defaultSession);
    buildMenu();
    createWindow();

    // macOS: re-create a window when the dock icon is clicked with none open.
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // macOS convention: stay alive after the last window closes (quit via ⌘Q).
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
