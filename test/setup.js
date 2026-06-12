/**
 * test/setup.js — global headless mocks for the Kurukshetra FPS suite.
 *
 * Discovered by reading the engine/world/entity/effects code:
 *   - WebGL1/2 context stub (quality.js + desktopTier.js readGpuString()).
 *   - stateful 2D-context stub (CanvasTexture / detail-normal / surface textures /
 *     hudPanel / menuTheme all draw to a 2d canvas; jsdom ships no 2d backend).
 *   - matchMedia (pointer:coarse desktop/mobile detection).
 *   - navigator.xr (isSessionSupported / requestSession).
 *   - AudioContext / webkitAudioContext (the procedural synth bank).
 *   - requestAnimationFrame / cancelAnimationFrame.
 *   - ResizeObserver.
 *   - fetch harness (default: reject unexpected URLs).
 *
 * REAL three is used for vectors/Object3D/geometry/materials/textures so coverage
 * stays honest; only WebGLRenderer is mocked per-module via vi.mock where built.
 */
import { vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// 2D canvas context — a permissive, stateful stub. A Proxy returns a no-op for
// any method we did not explicitly model, so unknown draw calls never throw.
// ---------------------------------------------------------------------------
function makeGradient() {
  return { addColorStop() {} };
}

function make2DContext(canvas) {
  const state = {
    canvas,
    fillStyle: '#000',
    strokeStyle: '#000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    lineWidth: 1,
    lineCap: 'butt',
    lineJoin: 'miter',
    miterLimit: 10,
    font: '10px sans-serif',
    textAlign: 'start',
    textBaseline: 'alphabetic',
    direction: 'ltr',
    shadowBlur: 0,
    shadowColor: 'rgba(0,0,0,0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    imageSmoothingEnabled: true,
    imageSmoothingQuality: 'low',
    lineDashOffset: 0,
    filter: 'none',
  };

  const methods = {
    save() {}, restore() {},
    scale() {}, rotate() {}, translate() {}, transform() {}, setTransform() {}, resetTransform() {},
    beginPath() {}, closePath() {}, moveTo() {}, lineTo() {},
    bezierCurveTo() {}, quadraticCurveTo() {}, arc() {}, arcTo() {}, ellipse() {}, rect() {}, roundRect() {},
    fill() {}, stroke() {}, clip() {},
    fillRect() {}, strokeRect() {}, clearRect() {},
    fillText() {}, strokeText() {},
    setLineDash() {}, getLineDash() { return []; },
    drawImage() {}, drawFocusIfNeeded() {},
    putImageData() {},
    save2() {},
    isPointInPath() { return false; },
    isPointInStroke() { return false; },
    createLinearGradient() { return makeGradient(); },
    createRadialGradient() { return makeGradient(); },
    createConicGradient() { return makeGradient(); },
    createPattern() { return {}; },
    measureText(text) {
      const len = (text == null ? 0 : String(text).length);
      return { width: len * 6, actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2 };
    },
    getImageData(sx, sy, sw, sh) {
      const w = Math.max(1, sw | 0);
      const h = Math.max(1, sh | 0);
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h, colorSpace: 'srgb' };
    },
    createImageData(wArg, hArg) {
      let w; let h;
      if (wArg && typeof wArg === 'object') { w = wArg.width; h = wArg.height; }
      else { w = wArg; h = hArg; }
      w = Math.max(1, w | 0); h = Math.max(1, h | 0);
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h, colorSpace: 'srgb' };
    },
    getContextAttributes() { return { alpha: true }; },
  };

  return new Proxy(state, {
    get(target, prop) {
      if (prop in methods) return methods[prop];
      if (prop in target) return target[prop];
      // Unknown property accessed as a function → no-op; as a value → undefined.
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  });
}

// ---------------------------------------------------------------------------
// WebGL1/2 context — only what quality.js / desktopTier.js readGpuString() needs,
// plus enough no-ops to be polite if anything else pokes at it.
// ---------------------------------------------------------------------------
function makeWebGLContext() {
  return new Proxy({
    canvas: null,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    RENDERER: 0x1F01,
    VENDOR: 0x1F00,
    VERSION: 0x1F02,
  }, {
    get(target, prop) {
      if (prop === 'getExtension') return () => null;
      if (prop === 'getParameter') return () => '';
      if (prop === 'getContextAttributes') return () => ({});
      if (prop === 'getShaderPrecisionFormat') return () => ({ precision: 23, rangeMin: 127, rangeMax: 127 });
      if (prop === 'getSupportedExtensions') return () => [];
      if (prop in target) return target[prop];
      return () => {};
    },
  });
}

// Override getContext for every canvas (jsdom returns null + warns otherwise).
const _origGetContext = window.HTMLCanvasElement.prototype.getContext;
window.HTMLCanvasElement.prototype.getContext = function getContext(type, attrs) {
  if (type === '2d') {
    if (!this.__ctx2d) this.__ctx2d = make2DContext(this);
    return this.__ctx2d;
  }
  if (type === 'webgl' || type === 'webgl2' || type === 'experimental-webgl') {
    if (!this.__ctxGL) { this.__ctxGL = makeWebGLContext(); this.__ctxGL.canvas = this; }
    return this.__ctxGL;
  }
  if (typeof _origGetContext === 'function') {
    try { return _origGetContext.call(this, type, attrs); } catch (e) { return null; }
  }
  return null;
};
// CanvasTexture never calls toDataURL, but be safe for any UI snapshot code.
window.HTMLCanvasElement.prototype.toDataURL = function toDataURL() { return 'data:image/png;base64,'; };

// OffscreenCanvas shim (some texture paths may probe for it).
if (typeof globalThis.OffscreenCanvas === 'undefined') {
  globalThis.OffscreenCanvas = class OffscreenCanvas {
    constructor(w, h) { this.width = w; this.height = h; }
    getContext(type) {
      if (type === '2d') return make2DContext(this);
      if (type === 'webgl' || type === 'webgl2') return makeWebGLContext();
      return null;
    }
    transferToImageBitmap() { return {}; }
  };
}

// ---------------------------------------------------------------------------
// matchMedia — default desktop (pointer:coarse = false). Per-test overridable
// via globalThis.__setCoarsePointer(true/false).
// ---------------------------------------------------------------------------
let _coarsePointer = false;
function installMatchMedia() {
  const mm = (query) => {
    const q = String(query || '');
    let matches = false;
    if (/pointer:\s*coarse/.test(q)) matches = _coarsePointer;
    else if (/pointer:\s*fine/.test(q)) matches = !_coarsePointer;
    else if (/prefers-reduced-motion/.test(q)) matches = false;
    else if (/min-width|max-width|orientation/.test(q)) matches = false;
    return {
      matches,
      media: q,
      onchange: null,
      addEventListener() {}, removeEventListener() {},
      addListener() {}, removeListener() {},
      dispatchEvent() { return false; },
    };
  };
  window.matchMedia = mm;
  globalThis.matchMedia = mm;
}
globalThis.__setCoarsePointer = (v) => { _coarsePointer = !!v; };

// ---------------------------------------------------------------------------
// navigator.xr — minimal session-support harness.
// ---------------------------------------------------------------------------
function makeXRSession() {
  const listeners = {};
  return {
    addEventListener(type, cb) { (listeners[type] || (listeners[type] = [])).push(cb); },
    removeEventListener(type, cb) {
      const arr = listeners[type]; if (!arr) return;
      const i = arr.indexOf(cb); if (i >= 0) arr.splice(i, 1);
    },
    requestReferenceSpace: async () => ({ getOffsetReferenceSpace: () => ({}) }),
    requestAnimationFrame: () => 0,
    cancelAnimationFrame() {},
    updateRenderState() {},
    end: async () => {},
    _emit(type, ev) { (listeners[type] || []).forEach((cb) => cb(ev || {})); },
    inputSources: [],
  };
}
function installXR() {
  if (!('xr' in navigator) || !navigator.xr) {
    Object.defineProperty(navigator, 'xr', {
      configurable: true,
      writable: true,
      value: {
        isSessionSupported: vi.fn(async () => true),
        requestSession: vi.fn(async () => makeXRSession()),
        addEventListener() {}, removeEventListener() {},
      },
    });
  }
}
globalThis.__makeXRSession = makeXRSession;

// ---------------------------------------------------------------------------
// AudioContext / webkitAudioContext — the procedural synth's node graph.
// ---------------------------------------------------------------------------
function makeAudioParam(value = 0) {
  const p = {
    value,
    defaultValue: value,
    minValue: -3.4e38,
    maxValue: 3.4e38,
    setValueAtTime() { return p; },
    linearRampToValueAtTime() { return p; },
    exponentialRampToValueAtTime() { return p; },
    setTargetAtTime() { return p; },
    setValueCurveAtTime() { return p; },
    cancelScheduledValues() { return p; },
    cancelAndHoldAtTime() { return p; },
  };
  return p;
}
function makeMockAudioContext() {
  const ctx = {
    state: 'running',
    currentTime: 0,
    sampleRate: 48000,
    destination: { channelCount: 2, maxChannelCount: 2 },
    listener: {
      positionX: makeAudioParam(), positionY: makeAudioParam(), positionZ: makeAudioParam(),
      forwardX: makeAudioParam(), forwardY: makeAudioParam(), forwardZ: makeAudioParam(),
      upX: makeAudioParam(), upY: makeAudioParam(), upZ: makeAudioParam(),
      setPosition() {}, setOrientation() {},
    },
    resume: vi.fn(async () => { ctx.state = 'running'; }),
    suspend: vi.fn(async () => { ctx.state = 'suspended'; }),
    close: vi.fn(async () => { ctx.state = 'closed'; }),
  };
  const node = (extra = {}) => Object.assign({
    connect: vi.fn((dest) => dest),
    disconnect: vi.fn(),
    channelCount: 2,
    channelCountMode: 'max',
    channelInterpretation: 'speakers',
    context: ctx,
  }, extra);

  ctx.createGain = () => node({ gain: makeAudioParam(1) });
  ctx.createOscillator = () => node({
    frequency: makeAudioParam(440), detune: makeAudioParam(0), type: 'sine',
    start: vi.fn(), stop: vi.fn(), onended: null,
    setPeriodicWave() {},
  });
  ctx.createBufferSource = () => node({
    buffer: null, loop: false, loopStart: 0, loopEnd: 0,
    playbackRate: makeAudioParam(1), detune: makeAudioParam(0),
    start: vi.fn(), stop: vi.fn(), onended: null,
  });
  ctx.createBiquadFilter = () => node({
    frequency: makeAudioParam(350), detune: makeAudioParam(0), Q: makeAudioParam(1),
    gain: makeAudioParam(0), type: 'lowpass', getFrequencyResponse() {},
  });
  ctx.createDynamicsCompressor = () => node({
    threshold: makeAudioParam(-24), knee: makeAudioParam(30), ratio: makeAudioParam(12),
    attack: makeAudioParam(0.003), release: makeAudioParam(0.25), reduction: 0,
  });
  ctx.createDelay = () => node({ delayTime: makeAudioParam(0) });
  ctx.createStereoPanner = () => node({ pan: makeAudioParam(0) });
  ctx.createPanner = () => node({
    positionX: makeAudioParam(), positionY: makeAudioParam(), positionZ: makeAudioParam(),
    orientationX: makeAudioParam(), orientationY: makeAudioParam(), orientationZ: makeAudioParam(),
    setPosition() {}, setOrientation() {}, panningModel: 'HRTF', distanceModel: 'inverse',
    refDistance: 1, maxDistance: 10000, rolloffFactor: 1,
    coneInnerAngle: 360, coneOuterAngle: 360, coneOuterGain: 0,
  });
  ctx.createConvolver = () => node({ buffer: null, normalize: true });
  ctx.createWaveShaper = () => node({ curve: null, oversample: 'none' });
  ctx.createAnalyser = () => node({
    fftSize: 2048, frequencyBinCount: 1024, minDecibels: -100, maxDecibels: -30,
    smoothingTimeConstant: 0.8,
    getByteFrequencyData() {}, getByteTimeDomainData() {},
    getFloatFrequencyData() {}, getFloatTimeDomainData() {},
  });
  ctx.createBuffer = (channels, length, sampleRate) => {
    const len = Math.max(1, length | 0);
    const chans = [];
    for (let i = 0; i < channels; i++) chans.push(new Float32Array(len));
    return {
      numberOfChannels: channels, length: len, sampleRate: sampleRate || ctx.sampleRate,
      duration: len / (sampleRate || ctx.sampleRate),
      getChannelData: (i) => chans[i] || new Float32Array(len),
      copyFromChannel() {}, copyToChannel() {},
    };
  };
  ctx.createPeriodicWave = () => ({});
  ctx.createChannelSplitter = () => node({});
  ctx.createChannelMerger = () => node({});
  ctx.decodeAudioData = async () => ctx.createBuffer(2, 1, ctx.sampleRate);
  return ctx;
}
globalThis.__makeMockAudioContext = makeMockAudioContext;

// ---------------------------------------------------------------------------
// fetch harness — default rejects unexpected URLs. Tests opt in via
// globalThis.__setFetch(fn).
// ---------------------------------------------------------------------------
let _fetchImpl = null;
function defaultFetch(url) {
  return Promise.reject(new Error('[test] unexpected fetch: ' + url));
}
globalThis.__setFetch = (fn) => { _fetchImpl = typeof fn === 'function' ? fn : null; };

// ---------------------------------------------------------------------------
// Install everything fresh before each test so per-test overrides never leak.
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// localStorage — jsdom's implementation is unreliable in this runner, so install
// a clean in-memory Storage. Many modules persist here (progression save, wave
// high score, desktop settings/quality, input config).
// ---------------------------------------------------------------------------
function makeStorage() {
  let store = new Map();
  return {
    getItem(k) { return store.has(String(k)) ? store.get(String(k)) : null; },
    setItem(k, v) { store.set(String(k), String(v)); },
    removeItem(k) { store.delete(String(k)); },
    clear() { store = new Map(); },
    key(i) { return Array.from(store.keys())[i] ?? null; },
    get length() { return store.size; },
  };
}
function installStorage() {
  const ls = makeStorage();
  const ss = makeStorage();
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => ls });
  Object.defineProperty(window, 'sessionStorage', { configurable: true, get: () => ss });
  globalThis.localStorage = ls;
  globalThis.sessionStorage = ss;
}

function installGlobals() {
  installMatchMedia();
  installXR();
  installStorage();

  if (typeof window.devicePixelRatio !== 'number') {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, writable: true, value: 1 });
  }

  window.AudioContext = function AudioContext() { return makeMockAudioContext(); };
  window.webkitAudioContext = window.AudioContext;
  globalThis.AudioContext = window.AudioContext;
  globalThis.webkitAudioContext = window.AudioContext;

  if (typeof globalThis.ResizeObserver === 'undefined') {
    globalThis.ResizeObserver = class ResizeObserver {
      constructor(cb) { this._cb = cb; }
      observe() {} unobserve() {} disconnect() {}
    };
    window.ResizeObserver = globalThis.ResizeObserver;
  }

  const raf = (cb) => setTimeout(() => cb(performance.now()), 0);
  const caf = (id) => clearTimeout(id);
  window.requestAnimationFrame = raf;
  window.cancelAnimationFrame = caf;
  globalThis.requestAnimationFrame = raf;
  globalThis.cancelAnimationFrame = caf;

  globalThis.fetch = (url, opts) => (_fetchImpl ? _fetchImpl(url, opts) : defaultFetch(url));
  window.fetch = globalThis.fetch;

  // three's FileLoader does `new Request(url)`; node's global Request rejects
  // RELATIVE urls (e.g. the entities' '/models/boss-*.glb'), throwing
  // synchronously inside loader.load. Shim Request to resolve relatives against a
  // base so loaders instead fail gracefully via the fetch reject -> onError path
  // (procedural fallback). Keeps the entity sources unmodified + headless-safe.
  const RealRequest = globalThis.Request;
  globalThis.Request = class Request {
    constructor(input, init = {}) {
      let url;
      try { url = typeof input === 'string' ? new URL(input, 'http://localhost/').href : (input && input.url) || String(input); }
      catch (e) { url = String(input); }
      this.url = url;
      this.method = (init && init.method) || 'GET';
      this.headers = (init && init.headers) || {};
      this.credentials = (init && init.credentials) || 'same-origin';
      this._real = RealRequest;
    }
  };
  window.Request = globalThis.Request;

  if (typeof URL.createObjectURL !== 'function') URL.createObjectURL = () => 'blob:mock';
  if (typeof URL.revokeObjectURL !== 'function') URL.revokeObjectURL = () => {};
}

// Silence the modules' chatty boot logs (e.g. "[Weapon] divine astra ready",
// "[svnit] ready") to keep test output readable. warn/error stay visible so real
// problems surface; tests that assert logging spy on these explicitly.
const _noop = () => {};
console.log = _noop;
console.info = _noop;
console.debug = _noop;

installGlobals();

beforeEach(() => {
  _coarsePointer = false;
  _fetchImpl = null;
  installGlobals();
  try { localStorage.clear(); } catch (e) { /* ignore */ }
});
