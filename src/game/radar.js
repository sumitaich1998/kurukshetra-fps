/**
 * Radar — a self-contained circular minimap for "Kurukshetra: Dinosaur Yuddha".
 *
 * Pure 2D <canvas> drawing (no three.js / no other module). Themed gold/maroon,
 * fixed top-left under the stats panel. It is "view-up": the top of the radar is
 * the direction the player faces (blips rotate with camera yaw), with the player
 * drawn as a static wedge at the centre.
 *
 * Data arrives through a single callback so the radar stays decoupled:
 *   getBlips() -> { blips: [{ x, z, kind }], px, pz, yaw }
 *     - x, z   world position of the blip (XZ plane)
 *     - kind   'dino' | 'alien' | 'ship' | 'robot' | 'boss' | 'health' | 'ammo'
 *     - px, pz player world position; yaw = atan2(forward.x, forward.z)
 *
 * Public API:
 *   new Radar(opts)   opts = { getBlips, range=120, size=120, hz=11, maxBlips=40 }
 *   update(dt)        throttled redraw (~hz), caps to the nearest maxBlips
 *   setVisible(v)
 *   dispose()
 */

const TAU = Math.PI * 2;
const EMPTY = [];

// Faction-coded, readable against the dark disc.
const COLORS = {
  dino: '#e2683a',   // earthy orange-red
  alien: '#c08bff',  // violet
  ship: '#5fd0e0',   // cyan
  robot: '#b8c0cc',  // steel
  boss: '#ff3b30',   // bright red (large + pulsing)
  health: '#6dffae', // green (plus)
  ammo: '#ffd76b',   // gold (diamond)
};

const RADAR_STYLE = `
#gd-radar { position:fixed; top:96px; left:14px; z-index:40; pointer-events:none;
  border-radius:50%; border:1px solid #b8860b; overflow:hidden;
  background:radial-gradient(circle at center, rgba(44,18,9,0.55), rgba(18,7,4,0.66));
  box-shadow:0 4px 16px rgba(0,0,0,0.5), inset 0 0 14px rgba(0,0,0,0.45); }
#gd-radar canvas { display:block; }
`;

export class Radar {
  constructor(opts = {}) {
    this.opts = opts;
    this.getBlips = opts.getBlips || null;
    this.range = opts.range || 120;
    this.size = opts.size || 120;
    this.hz = opts.hz || 11;
    this.maxBlips = opts.maxBlips || 40;

    this._interval = 1 / this.hz;
    this._accum = this._interval; // draw on the very first update
    this._t = 0;
    this._visible = true;
    this._disposed = false;

    // reused scratch (no per-frame allocation)
    this._idx = [];
    this._d2 = [];
    this._cmp = (a, b) => this._d2[a] - this._d2[b];

    this._dpr = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
    this._build();
  }

  _build() {
    if (typeof document === 'undefined') return;
    if (!document.getElementById('gd-radar-style')) {
      const st = document.createElement('style');
      st.id = 'gd-radar-style';
      st.textContent = RADAR_STYLE;
      document.head.appendChild(st);
      this._style = st;
    }
    const wrap = document.createElement('div');
    wrap.id = 'gd-radar';
    wrap.style.width = this.size + 'px';
    wrap.style.height = this.size + 'px';
    const cv = document.createElement('canvas');
    cv.width = Math.round(this.size * this._dpr);
    cv.height = Math.round(this.size * this._dpr);
    cv.style.width = this.size + 'px';
    cv.style.height = this.size + 'px';
    wrap.appendChild(cv);
    document.body.appendChild(wrap);
    this._wrap = wrap;
    this._cv = cv;
    this._ctx = cv.getContext ? cv.getContext('2d') : null;
  }

  update(dt) {
    if (this._disposed || !this._visible || !this.getBlips || !this._ctx) return;
    const d = (dt > 0 && dt < 1) ? dt : 0.016;
    this._t += d;
    this._accum += d;
    if (this._accum < this._interval) return; // throttle to ~hz
    this._accum = 0;
    let data;
    try { data = this.getBlips(); } catch (e) { return; }
    if (data) this._draw(data);
  }

  _draw(data) {
    const ctx = this._ctx;
    const S = this.size;
    const cx = S / 2, cy = S / 2, R = S / 2 - 4;

    ctx.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    ctx.clearRect(0, 0, S, S);

    // rim + mid ring + cross ticks
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(184,134,11,0.40)';
    ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.stroke();
    ctx.strokeStyle = 'rgba(184,134,11,0.22)';
    ctx.beginPath(); ctx.arc(cx, cy, R * 0.5, 0, TAU); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(cx, cy - R); ctx.lineTo(cx, cy + R);
    ctx.moveTo(cx - R, cy); ctx.lineTo(cx + R, cy);
    ctx.stroke();

    const px = data.px || 0, pz = data.pz || 0, yaw = data.yaw || 0;
    const blips = data.blips || EMPTY;
    const n = blips.length;
    const sin = Math.sin(yaw), cos = Math.cos(yaw);
    const scale = R / this.range;

    // nearest-N selection (reused index + distance scratch)
    if (this._idx.length !== n) this._idx.length = n;
    if (this._d2.length !== n) this._d2.length = n;
    for (let i = 0; i < n; i++) {
      const b = blips[i];
      const dx = b.x - px, dz = b.z - pz;
      this._d2[i] = dx * dx + dz * dz;
      this._idx[i] = i;
    }
    if (n > 1) this._idx.sort(this._cmp);
    const lim = Math.min(this.maxBlips, n);
    const pulse = 0.5 + 0.5 * Math.sin(this._t * 6.0);

    for (let k = 0; k < lim; k++) {
      const b = blips[this._idx[k]];
      const dx = b.x - px, dz = b.z - pz;
      // view-up projection: forward -> up, player-right -> right
      const ahead = dx * sin + dz * cos;
      const side = dx * cos - dz * sin;
      let ox = -side * scale;
      let oy = -ahead * scale;
      const isBoss = b.kind === 'boss';
      const blipR = isBoss ? (4 + pulse * 2) : 2.3;
      const maxLen = R - blipR - 1;
      const len = Math.sqrt(ox * ox + oy * oy);
      if (len > maxLen) { const f = maxLen / (len || 1); ox *= f; oy *= f; } // clamp to rim
      this._blip(ctx, cx + ox, cy + oy, b.kind, blipR, pulse);
    }

    this._player(ctx, cx, cy);
  }

  _blip(ctx, x, y, kind, r, pulse) {
    const col = COLORS[kind] || '#dddddd';
    if (kind === 'boss') {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(255,220,120,' + (0.45 + 0.45 * pulse).toFixed(3) + ')';
      ctx.beginPath(); ctx.arc(x, y, r + 2.5, 0, TAU); ctx.stroke();
    } else if (kind === 'health') {
      ctx.fillStyle = col;
      ctx.fillRect(x - 0.9, y - 3, 1.8, 6);
      ctx.fillRect(x - 3, y - 0.9, 6, 1.8); // plus
    } else if (kind === 'ammo') {
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(x, y - 2.7); ctx.lineTo(x + 2.7, y);
      ctx.lineTo(x, y + 2.7); ctx.lineTo(x - 2.7, y);
      ctx.closePath(); ctx.fill(); // diamond
    } else {
      ctx.fillStyle = col;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
    }
  }

  _player(ctx, cx, cy) {
    ctx.fillStyle = '#ffd76b';
    ctx.beginPath();
    ctx.moveTo(cx, cy - 5.5);
    ctx.lineTo(cx - 3.6, cy + 4);
    ctx.lineTo(cx + 3.6, cy + 4);
    ctx.closePath();
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(26,10,5,0.85)';
    ctx.stroke();
  }

  setVisible(v) {
    this._visible = !!v;
    if (this._wrap) this._wrap.style.display = v ? 'block' : 'none';
  }

  dispose() {
    this._disposed = true;
    if (this._wrap && this._wrap.parentNode) this._wrap.parentNode.removeChild(this._wrap);
    if (this._style && this._style.parentNode) this._style.parentNode.removeChild(this._style);
  }
}

export default Radar;
