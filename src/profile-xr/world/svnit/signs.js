/**
 * signs.js — SVNIT campus shared BUILDING NAME-SIGN system (ADDITIVE).
 *
 * One registry, one baked text ATLAS, one merged static mesh:
 *  - Every builder (academic / hostelsSports / campusLandmarks) registers the
 *    name signs it wants over each building's ENTRANCE via ctx.signs.add(...).
 *  - index.js commits the registry once after all builders have run. commit()
 *    bakes ALL unique names into a SINGLE canvas atlas (one CanvasTexture) and
 *    merges every sign board into ONE BufferGeometry -> ONE Mesh -> ONE draw call.
 *
 * WHY a shared atlas + merged mesh (A54 / MEDIUM @ 30fps):
 *  - Texture budget: a single ~9-12 MB atlas replaces ~40 individual canvas
 *    textures, and is well within SVNIT MEDIUM headroom (~44 MB base -> 120-150 MB).
 *  - Draw calls: one merged board mesh instead of one draw call per sign.
 *  - Static: boards never move -> NO updater, ZERO per-frame allocation.
 *
 * Signs are uniform style (deep institute-blue board, white border, white text)
 * and self-emissive enough to stay legible at MEDIUM in shade. Each board is a
 * thin Box mounted slightly proud of the facade, oriented so its FRONT (+Z before
 * yaw) faces outward over the entrance.
 *
 * MERGE SAFETY: every board part is forced non-indexed before merge so a mixed
 * indexed/non-indexed list can never make three's mergeGeometries return null.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// Uniform board style for every campus building name sign.
const STYLE = Object.freeze({
  bg: '#0b3d91',       // institute blue
  border: '#f4f7ff',
  fg: '#ffffff',
});
// Atlas cell pixels (one name per cell). 384x120 keeps long Bhavan names crisp at
// MEDIUM while bounding the whole atlas to a few MB.
const CELL_W = 384;
const CELL_H = 120;

/**
 * Create a sign registry. Builders call .add({...}); index.js calls .commit().
 * Each request:
 *   text                 display name (required)
 *   x, y, z              world centre of the board (slightly proud of the wall)
 *   yaw | nx,nz          facing: yaw radians, OR an outward normal (nx,nz) in xz
 *   width, height        board size in metres (defaults 6 x 1.1)
 *   depth                board thickness (default 0.16)
 */
export function createSignRegistry() {
  const requests = [];
  return {
    add(req) {
      if (!req || !req.text) return;
      requests.push(req);
    },
    get count() { return requests.length; },
    commit(group, opts) { return commitSigns(group, requests, opts || {}); },
  };
}

// --- canvas text helpers -----------------------------------------------------
function wrapText(g, text, maxW, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const t = cur ? cur + ' ' + w : w;
    if (!cur || g.measureText(t).width <= maxW) { cur = t; }
    else {
      lines.push(cur); cur = w;
      if (lines.length >= maxLines) return null;     // too tall at this font size
    }
  }
  if (cur) lines.push(cur);
  return lines.length <= maxLines ? lines : null;
}

function drawCell(g, x0, y0, W, H, text) {
  g.fillStyle = STYLE.bg; g.fillRect(x0, y0, W, H);
  const bw = Math.max(4, Math.round(W * 0.02));
  g.strokeStyle = STYLE.border; g.lineWidth = bw;
  g.strokeRect(x0 + bw, y0 + bw, W - 2 * bw, H - 2 * bw);
  g.fillStyle = STYLE.fg; g.textAlign = 'center'; g.textBaseline = 'middle';
  const padX = W * 0.085, padY = H * 0.16;
  const maxW = W - 2 * padX, maxH = H - 2 * padY;
  // Largest font (1..3 lines) that fits the cell, so short names read big and
  // long Bhavan names wrap+shrink but stay legible.
  let best = null;
  for (let fs = Math.floor(H * 0.46); fs >= 13; fs -= 2) {
    g.font = 'bold ' + fs + 'px sans-serif';
    const lines = wrapText(g, text, maxW, 3);
    if (!lines) continue;
    const lineH = fs * 1.16;
    if (lines.length * lineH <= maxH) { best = { fs, lines, lineH }; break; }
  }
  if (!best) { g.font = 'bold 13px sans-serif'; best = { fs: 13, lines: [String(text)], lineH: 15 }; }
  const total = best.lines.length * best.lineH;
  let cy = y0 + H / 2 - total / 2 + best.lineH / 2;
  for (const ln of best.lines) { g.fillText(ln, x0 + W / 2, cy, maxW); cy += best.lineH; }
}

// --- geometry helper ---------------------------------------------------------
// Build one board: a thin box whose UVs are remapped into its atlas cell, then
// yaw-rotated so its +Z face points outward, then translated into world space.
function boardGeom(req, cell) {
  const w = req.width || 6;
  const h = req.height || 1.1;
  const d = req.depth || 0.16;
  const g = new THREE.BoxGeometry(w, h, d);
  const uv = g.attributes.uv;
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, cell.u0 + uv.getX(i) * cell.du, cell.v0 + uv.getY(i) * cell.dv);
  }
  uv.needsUpdate = true;
  let yaw = req.yaw;
  if (yaw == null) yaw = Math.atan2(req.nx || 0, req.nz != null ? req.nz : 1); // +Z -> (nx,nz)
  if (yaw) g.rotateY(yaw);
  g.translate(req.x || 0, req.y || 0, req.z || 0);
  return g.index ? g.toNonIndexed() : g;   // merge-safe (consistent index state)
}

function commitSigns(group, requests, opts) {
  if (!group || !requests || !requests.length) return null;

  // Unique names -> atlas cells (boards sharing a name reuse one cell).
  const indexOf = new Map();
  const uniqueTexts = [];
  for (const r of requests) {
    if (!indexOf.has(r.text)) { indexOf.set(r.text, uniqueTexts.length); uniqueTexts.push(r.text); }
  }
  const n = uniqueTexts.length;
  const cols = Math.max(1, Math.ceil(Math.sqrt(n)));
  const rows = Math.max(1, Math.ceil(n / cols));
  const atlasW = cols * CELL_W, atlasH = rows * CELL_H;

  // Bake the atlas (gracefully degrade to a solid-blue board if no DOM canvas).
  let texture = null;
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = atlasW; canvas.height = atlasH;
    const g = canvas.getContext('2d');
    if (g) {
      g.fillStyle = STYLE.bg; g.fillRect(0, 0, atlasW, atlasH);
      for (let i = 0; i < n; i++) {
        const col = i % cols, row = Math.floor(i / cols);
        drawCell(g, col * CELL_W, row * CELL_H, CELL_W, CELL_H, uniqueTexts[i]);
      }
      texture = new THREE.CanvasTexture(canvas);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = Math.max(1, opts.anisotropy || 4);
      texture.generateMipmaps = true;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.magFilter = THREE.LinearFilter;
      texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.needsUpdate = true;
    }
  }

  // Cell UV rects (flipY default true -> canvas top row maps to V near 1).
  const cellRect = (i) => {
    const col = i % cols, row = Math.floor(i / cols);
    return { u0: col / cols, du: 1 / cols, v0: 1 - (row + 1) / rows, dv: 1 / rows };
  };

  const parts = [];
  for (const r of requests) {
    const cell = cellRect(indexOf.get(r.text));
    parts.push(boardGeom(r, cell));
  }
  const merged = parts.length === 1 ? parts[0] : mergeGeometries(parts, false);
  if (!merged) return null;

  const mat = new THREE.MeshStandardMaterial({
    map: texture || null,
    color: texture ? 0xffffff : 0x0b3d91,
    emissiveMap: texture || null,
    emissive: texture ? 0xffffff : 0x0b3d91,
    emissiveIntensity: 0.32,          // legible in shade without blooming out
    roughness: 0.55, metalness: 0.0,
  });
  const mesh = new THREE.Mesh(merged, mat);
  mesh.name = 'svnitBuildingSigns';
  mesh.castShadow = false; mesh.receiveShadow = false;
  group.add(mesh);

  const textureMB = +((atlasW * atlasH * 4 * (4 / 3)) / 1048576).toFixed(1); // +mips
  return { signs: requests.length, uniqueNames: n, atlas: atlasW + 'x' + atlasH, textureMB, drawCalls: 1 };
}

export default createSignRegistry;
