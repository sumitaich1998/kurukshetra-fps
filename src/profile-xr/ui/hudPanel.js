/**
 * hudPanel.js — world-space VR wrist HUD (replaces the flat 2D DOM HUD).
 *
 * Rendered onto a CanvasTexture quad attached to the off-hand controller: shows
 * wave/kills, health, the active WEAPON + ammo (or RELOADING), the selected
 * ABILITY + cooldown/energy, and the active reload mode. A fixed-pose 3D quad
 * (real stereo depth) — allowed under the true-3D rule (see guard3d.js).
 */

import * as THREE from 'three';

export function createHudPanel() {
  const W = 320;
  const H = 224;
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;

  const geo = new THREE.PlaneGeometry(0.18, 0.18 * (H / W));
  const mat = new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthTest: true, toneMapped: false });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'wrist-hud';

  const state = {
    hp: 100, maxHp: 100, ammo: 30, reserve: 240, wave: 1, kills: 0,
    reloading: false, reloadProgress: 0, reloadMode: 'button',
    weaponName: 'Sharanga', abilityName: 'Vayu Dash', abilityCd: 0, abilityReady: true,
    abilityEnergy: 0, abilityUlt: false, abilityColor: '#7fe0ff',
  };
  let dirty = true;

  function set(next) { Object.assign(state, next); dirty = true; }

  function rounded(x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function redraw() {
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(24, 9, 5, 0.84)';
    rounded(4, 4, W - 8, H - 8, 16); ctx.fill();
    ctx.lineWidth = 2; ctx.strokeStyle = '#b8860b';
    rounded(4, 4, W - 8, H - 8, 16); ctx.stroke();
    ctx.textBaseline = 'middle'; ctx.textAlign = 'left';

    // Wave + kills.
    ctx.fillStyle = '#d4a55a'; ctx.font = '600 16px Georgia, serif';
    ctx.fillText('WAVE', 22, 28); ctx.fillText('SLAIN', 168, 28);
    ctx.fillStyle = '#fff3d0'; ctx.font = 'bold 22px Georgia, serif';
    ctx.fillText(String(state.wave), 86, 28); ctx.fillText(String(state.kills), 240, 28);

    // Health bar.
    const pct = Math.max(0, Math.min(1, state.hp / state.maxHp));
    ctx.fillStyle = '#d4a55a'; ctx.font = '600 14px Georgia, serif';
    ctx.fillText('PRANA', 22, 60);
    ctx.fillStyle = '#240a05'; rounded(22, 72, W - 44, 18, 8); ctx.fill();
    const grad = ctx.createLinearGradient(22, 0, W - 22, 0);
    grad.addColorStop(0, '#c0392b'); grad.addColorStop(0.7, '#e67e22'); grad.addColorStop(1, '#f3b95a');
    ctx.fillStyle = grad; rounded(22, 72, (W - 44) * pct, 18, 8); ctx.fill();
    ctx.fillStyle = '#fff3d0'; ctx.font = 'bold 14px Georgia, serif'; ctx.textAlign = 'right';
    ctx.fillText(String(Math.round(Math.max(0, state.hp))), W - 28, 81); ctx.textAlign = 'left';

    // Weapon + ammo.
    ctx.fillStyle = '#ffd76b'; ctx.font = 'bold 16px Georgia, serif';
    ctx.fillText(state.weaponName, 22, 112);
    if (state.reloading) {
      ctx.fillStyle = '#ffb27a'; ctx.font = 'bold 16px Georgia, serif'; ctx.textAlign = 'right';
      ctx.fillText('RELOADING', W - 22, 112); ctx.textAlign = 'left';
      ctx.fillStyle = '#240a05'; rounded(22, 122, W - 44, 7, 3); ctx.fill();
      ctx.fillStyle = '#ffb27a'; rounded(22, 122, (W - 44) * Math.max(0, Math.min(1, state.reloadProgress)), 7, 3); ctx.fill();
    } else {
      ctx.fillStyle = state.ammo <= 0 ? '#ff7a5a' : '#fff3d0'; ctx.font = 'bold 22px Georgia, serif'; ctx.textAlign = 'right';
      ctx.fillText(String(state.ammo) + '  / ' + state.reserve, W - 22, 114); ctx.textAlign = 'left';
    }

    // Ability + cooldown / energy.
    ctx.fillStyle = state.abilityColor || '#c9a0ff'; ctx.font = '600 13px Georgia, serif';
    ctx.fillText('ASTRA-SHAKTI', 22, 150);
    ctx.fillStyle = '#fff3d0'; ctx.font = 'bold 16px Georgia, serif';
    ctx.fillText(state.abilityName, 22, 170);
    // bar: ready (full color), cooldown (depleting), or ult energy.
    ctx.fillStyle = '#240a05'; rounded(22, 182, W - 44, 8, 4); ctx.fill();
    let frac, barCol;
    if (state.abilityUlt) { frac = state.abilityEnergy; barCol = state.abilityReady ? '#ff5a5a' : '#7a3030'; }
    else { frac = 1 - Math.max(0, Math.min(1, state.abilityCd)); barCol = state.abilityReady ? (state.abilityColor || '#6dffae') : '#5a4a2a'; }
    ctx.fillStyle = barCol; rounded(22, 182, (W - 44) * Math.max(0, Math.min(1, frac)), 8, 4); ctx.fill();

    // Reload-mode tag.
    ctx.fillStyle = '#7a5a32'; ctx.font = '600 11px Georgia, serif';
    ctx.fillText(state.reloadMode === 'gesture' ? 'RELOAD: REACH-TO-HIP' : 'RELOAD: A BUTTON', 22, 206);

    texture.needsUpdate = true;
  }

  function update() { if (dirty) { redraw(); dirty = false; } }

  redraw();
  return { mesh, set, update, texture };
}

export default createHudPanel;
