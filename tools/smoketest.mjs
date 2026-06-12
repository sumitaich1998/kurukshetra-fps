// Headless WebGL smoke test for the Kurukshetra FPS.
// Loads the running dev server in Chromium (SwiftShader GLSL compiler), starts
// the game, and reports console/page errors + shader-compile failures + screenshots.
//
// Usage:  SMOKE_URL=http://localhost:5173 SMOKE_TIER=medium node tools/smoketest.mjs
import puppeteer from 'puppeteer';

const URL = process.env.SMOKE_URL || 'http://localhost:5173';
// Empty SMOKE_TIER -> exercise the app's DEFAULT tier (now a fixed HIGH). A
// concrete value (auto|low|medium|high|ultra) is persisted as the saved Settings
// preference so the app honors it on startup, exactly like a real user choice.
const TIER = (process.env.SMOKE_TIER || '').toLowerCase();
const OUT = process.env.SMOKE_OUT || '/tmp';

const browser = await puppeteer.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--ignore-gpu-blocklist',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-webgl',
    '--window-size=1280,720',
  ],
});

const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 1 });

const logs = [];
page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));
page.on('requestfailed', (r) => logs.push(`[requestfailed] ${r.url()} :: ${r.failure()?.errorText}`));

// Always spoof a Samsung A54-class device so the page behaves like the target
// phone (isMobile true; detect() primes the MEDIUM mobile auto-tuner profile).
// The ACTIVE tier is driven by the saved Settings preference below, not detect().
await page.evaluateOnNewDocument(() => {
  Object.defineProperty(navigator, 'userAgent', {
    get: () => 'Mozilla/5.0 (Linux; Android 14; SM-A546B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
  });
  Object.defineProperty(navigator, 'deviceMemory', { get: () => 8 });
  Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 8 });
});

const MAP = process.env.SMOKE_MAP || '';
await page.evaluateOnNewDocument((m, tier) => {
  try {
    if (m) localStorage.setItem('kurukshetra.map', m);
    localStorage.setItem('kurukshetra.howtoSeen', '1'); // skip first-run overlay for a clean capture
    localStorage.setItem('kurukshetra.qa', '1');         // expose __qaQuality for tier confirmation
    // Drive the graphics tier exactly as the Settings panel would: persist the
    // choice. Empty -> leave unset so the app uses its DEFAULT (fixed HIGH).
    if (tier) localStorage.setItem('kurukshetra.quality', tier);
    else localStorage.removeItem('kurukshetra.quality');
  } catch (e) { /* ignore */ }
}, MAP, TIER);

await page.goto(URL, { waitUntil: 'load', timeout: 60000 });
await new Promise((r) => setTimeout(r, 4500));
await page.screenshot({ path: `${OUT}/smoke-start.png` });

try {
  await page.click('#start-btn');
} catch (e) {
  logs.push('[warn] could not click #start-btn: ' + e.message);
}
await new Promise((r) => setTimeout(r, 1500));
// Dismiss the difficulty chooser (pick 'Warrior') with a trusted click to enter gameplay.
try {
  const h = await page.evaluateHandle(() => {
    const labels = ['Warrior', 'Pilgrim', 'Maharathi', 'Chakravyuha'];
    const els = Array.from(document.querySelectorAll('button, div, li, a'));
    return els.find((b) => b.offsetParent && labels.some((l) => (b.textContent || '').trim().startsWith(l)) && (b.textContent || '').trim().length < 160) || null;
  });
  const el = h && h.asElement && h.asElement();
  if (el) await el.click().catch(() => {});
} catch (e) { /* ignore */ }
await new Promise((r) => setTimeout(r, 800));
// Dismiss the first-run How-To overlay if present.
try {
  const h2 = await page.evaluateHandle(() => {
    const els = Array.from(document.querySelectorAll('button, div, a'));
    return els.find((b) => b.offsetParent && /got it|skip|continue/i.test((b.textContent || '').trim()) && (b.textContent || '').trim().length < 40) || null;
  });
  const el2 = h2 && h2.asElement && h2.asElement();
  if (el2) await el2.click().catch(() => {});
} catch (e) { /* ignore */ }
await new Promise((r) => setTimeout(r, 800));
// Let the world render several frames so every material/shader gets compiled.
await new Promise((r) => setTimeout(r, 5000));
const mapName = MAP || 'kurukshetra';
await page.screenshot({ path: `${OUT}/smoke-game.png` });
try { await page.screenshot({ path: `${OUT}/${mapName}.png` }); } catch (e) { /* ignore */ }

// Verify the gameplay-depth systems initialized (own DOM present) and that the
// weapon HUD reflects the arsenal. `objectives` MUST now be false: the dynamic
// objectives system was removed, so its #ob-root HUD must never be injected.
const systems = await page.evaluate(() => ({
  progression: !!document.getElementById('pg-hud'),
  abilities: !!document.getElementById('ab-bar'),
  abilitySlots: document.querySelectorAll('#ab-bar .ab-slot').length,
  objectives: !!document.getElementById('ob-root'),   // expected false (removed)
  weaponLabel: ((document.getElementById('fire-mode-label') || {}).textContent || '').trim(),
}));
console.log('=== SYSTEMS === ' + JSON.stringify(systems));

// Confirm the resolved graphics tier (via the QA hook). Validates the new default
// (HIGH) and that a saved preference is honored.
const quality = await page.evaluate(() => {
  const qm = window.__qaQuality;
  return qm ? { tier: qm.tier, manual: qm.manual } : null;
});
console.log('=== QUALITY === ' + JSON.stringify(quality));

const info = await page.evaluate(() => {
  const c = document.getElementById('game-canvas');
  const gl = c && (c.getContext('webgl2') || c.getContext('webgl'));
  let renderer = '';
  try {
    const d = gl.getExtension('WEBGL_debug_renderer_info');
    renderer = gl.getParameter(d.UNMASKED_RENDERER_WEBGL);
  } catch (e) { /* ignore */ }
  return {
    hasGL: !!gl,
    isWebGL2: !!(c && c.getContext('webgl2')),
    renderer,
    canvasW: c ? c.width : 0,
    canvasH: c ? c.height : 0,
  };
});

console.log('=== TIER (requested) === ' + (TIER || 'default(high)'));
console.log('=== RENDERER ===');
console.log(JSON.stringify(info));
console.log('=== CONSOLE (' + logs.length + ') ===');
console.log(logs.join('\n'));

const errRe = /\[error\]|\[pageerror\]|\[requestfailed\]/;
const shaderRe = /shader|glsl|program|compile|THREE\.WebGL|uniform|varying|attribute/i;
const errors = logs.filter((l) => errRe.test(l));
const shaderIssues = logs.filter((l) => errRe.test(l) && shaderRe.test(l));

console.log('=== SHADER-RELATED ERRORS (' + shaderIssues.length + ') ===');
console.log(shaderIssues.join('\n'));

await browser.close();
console.log(`SMOKE_DONE hasGL=${info.hasGL} errors=${errors.length} shaderIssues=${shaderIssues.length}`);
