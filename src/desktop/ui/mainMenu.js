/**
 * desktop/ui/mainMenu.js — mouse-native MAIN MENU (map select + difficulty +
 * start). Owned by the desktop UI lane (stream "b").
 *
 * A single, self-contained pre-game overlay (scoped #mm-* DOM + injected style)
 * that lets the player, with the mouse only:
 *   - pick the BATTLEFIELD (map cards — mirrors index.html's #map-select),
 *   - pick the DIFFICULTY (mirrors game/gameplay.js DIFFICULTIES),
 *   - read a compact controls reminder, open Settings, and START the battle.
 *
 * It imports NOTHING from other lanes. Map/difficulty choices persist through an
 * injected store (localStorage by default, via the shared KEYS), so the choices
 * survive reloads and feed the rest of the game with NO divergence:
 *   - KEYS.map        ('kurukshetra.map')        read at boot by main.js (selectedMap)
 *   - KEYS.difficulty ('kurukshetra.difficulty') read at construction by GameDirector
 *
 * ============================ INTEGRATION (main.js) =========================
 * This is a drop-in, richer replacement for the static #start-screen. The legacy
 * screen keeps working; opt into this one and hide the old markup.
 *
 *   import { setupMainMenu } from './desktop/ui/mainMenu.js';
 *
 *   const mainMenu = setupMainMenu({
 *     replaceLegacyStartScreen: true,         // hides #start-screen while shown
 *     onSelectMap: (id) => {                  // OPTIONAL immediate hook
 *       if (id === 'custom') { openCustomPanel(); return false; } // false = don't mark active yet
 *       // map change requires a world rebuild, same as the legacy chooser:
 *       if (id !== selectedMap) { localStorage.setItem('kurukshetra.map', id); location.reload(); }
 *     },
 *     onOpenSettings: () => settings.open(),  // wire to settingsMenu.js
 *     onStart: ({ map, difficulty }) => {     // the BEGIN button
 *       // difficulty is already persisted to KEYS.difficulty; GameDirector read it
 *       // at construction. If it differs from the live one, either reload, or just
 *       // start and let the player confirm via the in-game difficulty chooser:
 *       startGame();                          // existing main.js start path
 *     },
 *   });
 *   mainMenu.open();                          // instead of showing #start-screen
 *
 * Recommended boot order for a clean "menu -> start -> build" flow: gate
 * initWorld() behind onStart so GameDirector is constructed AFTER the difficulty
 * pick (then it reads KEYS.difficulty correctly with zero extra wiring). If you
 * keep building at boot, persisting difficulty + reload() on change also works.
 *
 * Difficulty ids/labels default to game/gameplay.js DIFFICULTIES
 * (pilgrim/warrior/maharathi/chakravyuha); pass opts.difficulties to override.
 * Map ids/labels default to index.html's #map-select; pass opts.maps to override.
 *
 * @param {Object} [opts]
 * @param {Array}  [opts.maps]          [{ id, label, sub, accent }]
 * @param {Array}  [opts.difficulties] [{ id, label, desc }]
 * @param {Function}[opts.onStart]       ({ map, difficulty }) => void
 * @param {Function}[opts.onSelectMap]   (id) => (false to veto marking active)
 * @param {Function}[opts.onSelectDifficulty] (id) => void
 * @param {Function}[opts.onOpenSettings] () => void (shows a gear; omitted -> no gear)
 * @param {boolean} [opts.replaceLegacyStartScreen=false] hide #start-screen while shown
 * @param {string}  [opts.title]         default 'KURUKSHETRA'
 * @param {string}  [opts.subtitle]      default 'Dinosaur Yuddha — The Forgotten War'
 * @param {Object}  [opts.store]         persistence adapter (defaults to localStorage)
 * @returns {{ open:()=>void, close:()=>void, isOpen:()=>boolean, setBusy:(b:boolean,label?:string)=>void, refresh:()=>void, dispose:()=>void }}
 */
import { el, injectStyle, removeNode, createDefaultStore, KEYS } from './_shared.js';

const STYLE_ID = 'mm-style';
const STYLE = `
#mm-overlay {
  position: fixed; inset: 0; z-index: 1000; display: none;
  flex-direction: column; justify-content: center; align-items: center;
  text-align: center; padding: 28px 22px; overflow-y: auto; box-sizing: border-box;
  font-family: 'Georgia','Times New Roman',serif; color: #f5d089; user-select: none;
  background:
    radial-gradient(ellipse at 50% 24%, rgba(122,54,22,0.55) 0%, transparent 60%),
    radial-gradient(ellipse at center, #3a1810 0%, #0a0303 100%);
  animation: mm-fade 0.5s ease;
}
#mm-overlay.mm-show { display: flex; }
#mm-overlay::after {
  content: ''; position: fixed; inset: 0; pointer-events: none;
  box-shadow: inset 0 0 220px rgba(0,0,0,0.7);
  background: radial-gradient(ellipse at center, transparent 55%, rgba(0,0,0,0.5) 100%);
}
#mm-overlay > * { position: relative; z-index: 1; }
#mm-title {
  font-size: clamp(38px, 9vw, 80px); font-weight: bold; line-height: 1.04;
  letter-spacing: clamp(3px, 1.4vw, 12px); margin-bottom: 4px;
  background: linear-gradient(180deg, #fff6da 0%, #ffd76b 48%, #c8901c 100%);
  -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent;
  color: #ffd76b; animation: mm-glow 4.5s ease-in-out infinite;
}
#mm-sub {
  font-size: clamp(15px, 3vw, 22px); color: #d4a55a; font-style: italic; letter-spacing: 1px;
  margin-bottom: 18px; padding-bottom: 16px; position: relative;
}
#mm-sub::after {
  content: ''; position: absolute; left: 50%; bottom: 0; transform: translateX(-50%);
  width: min(240px, 60vw); height: 2px;
  background: linear-gradient(90deg, transparent, #b8860b, #ffd76b, #b8860b, transparent);
}
.mm-group-label { color: #d4a55a; font-size: 12px; letter-spacing: 3px; text-transform: uppercase; margin-bottom: 10px; }
.mm-block { width: 100%; max-width: 600px; margin-bottom: 22px; }

/* map cards */
#mm-maps { display: flex; gap: 12px; justify-content: center; flex-wrap: wrap; }
.mm-map {
  position: relative; overflow: hidden; cursor: pointer; pointer-events: auto; font-family: inherit;
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  flex: 1 1 150px; min-width: 140px; max-width: 180px; min-height: 76px; padding: 14px 16px;
  background: linear-gradient(150deg, rgba(46,18,9,0.9), rgba(22,9,5,0.92));
  border: 1px solid #6b3a1a; border-radius: 10px;
  color: #f5d089; font-size: 17px; font-weight: bold; letter-spacing: 1px;
  transition: transform 0.16s ease, box-shadow 0.16s ease, border-color 0.16s ease, background 0.16s ease;
}
.mm-map::before { content: ''; position: absolute; top: 0; left: 0; right: 0; height: 3px;
  background: var(--accent, #b8860b); opacity: 0.45; transition: opacity 0.16s ease; }
.mm-map span { font-size: 11px; font-weight: normal; color: #a07b45; margin-top: 4px; letter-spacing: 0.5px; font-style: italic; }
.mm-map:hover { transform: translateY(-3px); border-color: var(--accent, #b8860b); box-shadow: 0 8px 22px rgba(0,0,0,0.55); }
.mm-map:hover::before { opacity: 1; }
.mm-map:active { transform: translateY(-1px) scale(0.99); }
.mm-map.mm-active {
  background: linear-gradient(150deg, rgba(184,134,11,0.92), rgba(120,80,5,0.92));
  color: #1a0a05; border-color: var(--accent, #ffd76b);
  box-shadow: 0 0 20px var(--accent, #ffd76b), 0 6px 18px rgba(0,0,0,0.5);
}
.mm-map.mm-active::before { opacity: 1; height: 4px; }
.mm-map.mm-active span { color: #3a1c05; }

/* difficulty pills */
#mm-diffs { display: flex; gap: 10px; justify-content: center; flex-wrap: wrap; }
.mm-diff {
  cursor: pointer; pointer-events: auto; font-family: inherit; font-weight: bold; letter-spacing: 0.5px;
  background: rgba(40,16,8,0.9); border: 1px solid #6b3a1a; color: #f5d089;
  border-radius: 9px; padding: 10px 18px; font-size: 14px;
  transition: transform 0.14s ease, box-shadow 0.14s ease, border-color 0.14s ease, background 0.14s ease;
}
.mm-diff:hover { transform: translateY(-2px); border-color: #b8860b; }
.mm-diff.mm-active { background: linear-gradient(135deg,#d9a528,#8b6508); color: #1a0a05; border-color: #ffd76b; box-shadow: 0 0 16px rgba(255,180,80,0.4); }
#mm-diff-desc { margin-top: 10px; min-height: 18px; color: #c9a565; font-size: 13px; font-style: italic; letter-spacing: 0.3px; }

#mm-start {
  position: relative; overflow: hidden; pointer-events: auto;
  background: linear-gradient(135deg, #d9a528, #8b6508); color: #1a0a05; border: 2px solid #ffd76b;
  padding: 16px 48px; font-size: clamp(17px, 3vw, 22px); font-weight: bold; border-radius: 10px;
  cursor: pointer; font-family: inherit; letter-spacing: 2px; margin: 6px 0 18px;
  box-shadow: 0 6px 22px rgba(255,180,80,0.32), inset 0 1px 0 rgba(255,255,255,0.3);
  transition: transform 0.15s ease, box-shadow 0.15s ease, filter 0.15s ease;
}
#mm-start::before { content: ''; position: absolute; top: 0; left: -60%; width: 40%; height: 100%;
  background: linear-gradient(100deg, transparent, rgba(255,255,255,0.5), transparent);
  transform: skewX(-20deg); animation: mm-shine 3.6s ease-in-out infinite; }
#mm-start:hover { transform: translateY(-2px); box-shadow: 0 10px 28px rgba(255,180,80,0.45); }
#mm-start:active { transform: translateY(0) scale(0.97); }
#mm-start[disabled] { filter: grayscale(0.5) brightness(0.8); cursor: default; transform: none; }
#mm-start[disabled]::before { animation: none; }

#mm-hint { margin-top: 4px; font-size: 12px; color: #8b6f3a; line-height: 1.9; letter-spacing: 0.5px; max-width: 620px; }
#mm-gear {
  position: fixed; top: 14px; right: 14px; z-index: 2; width: 42px; height: 42px;
  border-radius: 10px; background: linear-gradient(135deg,#d9a528,#8b6508); border: 1px solid #ffd76b; color: #1a0a05;
  font-size: 21px; cursor: pointer; pointer-events: auto; display: flex; align-items: center; justify-content: center;
  box-shadow: 0 2px 12px rgba(0,0,0,0.5); transition: transform 0.2s ease;
}
#mm-gear:hover { transform: rotate(35deg); } #mm-gear:active { transform: scale(0.93); }

@keyframes mm-fade { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: translateY(0); } }
@keyframes mm-glow {
  0%,100% { filter: drop-shadow(0 3px 10px rgba(0,0,0,0.85)) drop-shadow(0 0 18px rgba(255,180,80,0.30)); }
  50%     { filter: drop-shadow(0 3px 10px rgba(0,0,0,0.85)) drop-shadow(0 0 30px rgba(255,200,110,0.55)); }
}
@keyframes mm-shine { 0% { left: -60%; } 55%, 100% { left: 130%; } }
@media (prefers-reduced-motion: reduce) {
  #mm-overlay, #mm-title, #mm-start::before { animation: none; }
}
`;

// Defaults mirror index.html (#map-select) + game/gameplay.js (DIFFICULTIES).
const DEFAULT_MAPS = [
  { id: 'kurukshetra', label: 'Kurukshetra', sub: 'Dinosaur Yuddha', accent: '#ff9a4d' },
  { id: 'mumbai', label: 'Mumbai', sub: 'Marine Drive & Taj', accent: '#4ab6e0' },
  { id: 'svnit', label: 'SVNIT Surat', sub: 'Campus Siege', accent: '#7fd36a' },
  { id: 'custom', label: 'Custom Map', sub: 'Build any real place', accent: '#c98bff' },
];
const DEFAULT_DIFFICULTIES = [
  { id: 'pilgrim', label: 'Pilgrim', desc: 'A gentle pilgrimage \u2014 near-invincible.' },
  { id: 'warrior', label: 'Warrior', desc: 'A fair and honest battle.' },
  { id: 'maharathi', label: 'Maharathi', desc: 'For seasoned champions.' },
  { id: 'chakravyuha', label: 'Chakravyuha', desc: 'The inescapable formation \u2014 insane.' },
];

const DEFAULT_HINT =
  'WASD / Arrows move \u00b7 Mouse look \u00b7 Click fire \u00b7 Right-click charge \u00b7 R reload<br/>' +
  '1\u20136 weapons \u00b7 T / Wheel cycle \u00b7 Q fire-mode \u00b7 Space jump \u00b7 Shift sprint \u00b7 Esc pause<br/>' +
  'Abilities \u2014 F Dash \u00b7 G Shield \u00b7 C Time \u00b7 E Nova \u00b7 H Heal \u00b7 X Ultimate';

export function setupMainMenu(opts = {}) {
  const store = opts.store || createDefaultStore();
  const maps = Array.isArray(opts.maps) && opts.maps.length ? opts.maps : DEFAULT_MAPS;
  const diffs = Array.isArray(opts.difficulties) && opts.difficulties.length ? opts.difficulties : DEFAULT_DIFFICULTIES;
  const onStart = typeof opts.onStart === 'function' ? opts.onStart : () => {};
  const onSelectMap = typeof opts.onSelectMap === 'function' ? opts.onSelectMap : null;
  const onSelectDifficulty = typeof opts.onSelectDifficulty === 'function' ? opts.onSelectDifficulty : null;
  const onOpenSettings = typeof opts.onOpenSettings === 'function' ? opts.onOpenSettings : null;
  const replaceLegacy = !!opts.replaceLegacyStartScreen;

  let curMap = store.get(KEYS.map, maps[0].id) || maps[0].id;
  if (!maps.some((m) => m.id === curMap)) curMap = maps[0].id;
  let curDiff = store.get(KEYS.difficulty, diffs[0].id) || diffs[0].id;
  if (!diffs.some((d) => d.id === curDiff)) curDiff = diffs[0].id;

  injectStyle(STYLE_ID, STYLE);

  const overlay = el('div', { id: 'mm-overlay', parent: document.body });
  el('div', { id: 'mm-title', text: opts.title || 'KURUKSHETRA', parent: overlay });
  el('div', { id: 'mm-sub', text: opts.subtitle || 'Dinosaur Yuddha \u2014 The Forgotten War', parent: overlay });

  if (onOpenSettings) {
    el('button', {
      id: 'mm-gear', attrs: { type: 'button', 'aria-label': 'Settings' }, html: '&#9881;', parent: overlay,
      on: { click: () => { try { onOpenSettings(); } catch (e) { /* ignore */ } } },
    });
  }

  // --- map block ---
  const mapBlock = el('div', { class: 'mm-block', parent: overlay });
  el('div', { class: 'mm-group-label', text: 'Choose Battlefield', parent: mapBlock });
  const mapRow = el('div', { id: 'mm-maps', parent: mapBlock });
  const mapEls = {};
  for (const m of maps) {
    const b = el('button', {
      class: 'mm-map' + (m.id === curMap ? ' mm-active' : ''), attrs: { type: 'button', 'data-map': m.id },
      style: { '--accent': m.accent || '#b8860b' }, parent: mapRow,
      html: m.label + (m.sub ? '<span>' + m.sub + '</span>' : ''),
    });
    b.addEventListener('click', () => selectMap(m.id));
    mapEls[m.id] = b;
  }

  // --- difficulty block ---
  const diffBlock = el('div', { class: 'mm-block', parent: overlay });
  el('div', { class: 'mm-group-label', text: 'Choose Your Trial', parent: diffBlock });
  const diffRow = el('div', { id: 'mm-diffs', parent: diffBlock });
  const diffEls = {};
  for (const d of diffs) {
    const b = el('button', {
      class: 'mm-diff' + (d.id === curDiff ? ' mm-active' : ''), attrs: { type: 'button', 'data-diff': d.id },
      text: d.label, parent: diffRow,
    });
    b.addEventListener('click', () => selectDifficulty(d.id));
    b.addEventListener('mouseenter', () => { descEl.textContent = descFor(d.id); });
    b.addEventListener('mouseleave', () => { descEl.textContent = descFor(curDiff); });
    diffEls[d.id] = b;
  }
  const descEl = el('div', { id: 'mm-diff-desc', text: descFor(curDiff), parent: diffBlock });

  // --- start + hint ---
  const startBtn = el('button', { id: 'mm-start', attrs: { type: 'button' }, text: 'BEGIN THE BATTLE', parent: overlay });
  startBtn.addEventListener('click', () => start());
  el('div', { id: 'mm-hint', html: opts.controlsHint || DEFAULT_HINT, parent: overlay });

  /* ---------- behaviour ---------- */
  function descFor(id) { const d = diffs.find((x) => x.id === id); return d && d.desc ? d.desc : ''; }

  function selectMap(id) {
    if (onSelectMap) {
      let veto = false;
      try { veto = onSelectMap(id) === false; } catch (e) { /* ignore */ }
      if (veto) return;   // e.g. 'custom' opened a link modal; don't mark active
    }
    curMap = id;
    try { store.set(KEYS.map, id); } catch (e) { /* ignore */ }
    for (const k in mapEls) mapEls[k].classList.toggle('mm-active', k === id);
  }

  function selectDifficulty(id) {
    curDiff = id;
    try { store.set(KEYS.difficulty, id); } catch (e) { /* ignore */ }
    for (const k in diffEls) diffEls[k].classList.toggle('mm-active', k === id);
    descEl.textContent = descFor(id);
    if (onSelectDifficulty) { try { onSelectDifficulty(id); } catch (e) { /* ignore */ } }
  }

  let busy = false;
  function start() {
    if (busy) return;
    try { onStart({ map: curMap, difficulty: curDiff }); } catch (e) { /* ignore */ }
  }

  function legacyStart() { return document.getElementById('start-screen'); }

  let open_ = false;
  function open() {
    overlay.classList.add('mm-show');
    open_ = true;
    if (replaceLegacy) { const s = legacyStart(); if (s) s.style.display = 'none'; }
  }
  function close() {
    overlay.classList.remove('mm-show');
    open_ = false;
  }

  function onKey(e) {
    if (!open_ || busy) return;
    if (e.code === 'Enter' || e.code === 'NumpadEnter') { e.preventDefault(); start(); }
  }
  document.addEventListener('keydown', onKey);

  return {
    open, close,
    isOpen: () => open_,
    /** Disable the START button + relabel while an async world build runs. */
    setBusy(b, label) {
      busy = !!b;
      startBtn.disabled = busy;
      startBtn.textContent = busy ? (label || 'Forging the battlefield\u2026') : 'BEGIN THE BATTLE';
    },
    refresh() {
      for (const k in mapEls) mapEls[k].classList.toggle('mm-active', k === curMap);
      for (const k in diffEls) diffEls[k].classList.toggle('mm-active', k === curDiff);
      descEl.textContent = descFor(curDiff);
    },
    getSelection: () => ({ map: curMap, difficulty: curDiff }),
    dispose() {
      document.removeEventListener('keydown', onKey);
      removeNode(overlay);
      if (replaceLegacy) { const s = legacyStart(); if (s) s.style.display = ''; }
    },
  };
}

export default setupMainMenu;
