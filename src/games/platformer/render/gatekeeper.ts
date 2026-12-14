import { worldToViewport, type CameraState } from '../../../render/camera';
import type { PlatformerArt } from './artwork';
import { plannedBossAttack } from '../boss';
import type { BossSpec, PlatformerLevel } from '../levelSchema';
import type { BossState, PlatformerState } from '../state';

type Ctx = CanvasRenderingContext2D;
const phaseColors = { 1: '#f5d061', 2: '#ffb347', 3: '#ff5d6c' };

function drawWarning(c: Ctx, cam: CameraState, spec: BossSpec, boss: BossState) {
  if (boss.state !== 'telegraph') return;
  const p = worldToViewport(cam, boss.x, boss.y);
  const s = cam.scale;
  const w = spec.width * s;
  const h = spec.height * s;
  const upcoming = plannedBossAttack(boss.phase, boss.attackIndex);
  if (upcoming === 'volley') {
    const dx = boss.aimDx ?? boss.facing;
    const dy = boss.aimDy ?? 0;
    const from = worldToViewport(cam, boss.x + dx * (spec.width / 2), boss.y - 0.35 + dy * 0.4);
    const to = worldToViewport(cam, boss.x + dx * 12, boss.y - 0.35 + dy * 12);
    c.strokeStyle = 'rgba(255, 110, 96, 0.72)';
    c.lineWidth = Math.max(1.5, s * 0.06);
    c.setLineDash([7, 5]);
    c.beginPath();
    c.moveTo(from.x, from.y);
    c.lineTo(to.x, to.y);
    c.stroke();
    c.setLineDash([]);
  } else if (upcoming === 'leap' && boss.targetX !== undefined) {
    const land = worldToViewport(cam, boss.targetX, spec.y + spec.height / 2);
    c.strokeStyle = 'rgba(255, 160, 80, 0.85)';
    c.lineWidth = Math.max(2, s * 0.07);
    c.beginPath();
    c.ellipse(land.x, land.y, spec.width * s * 0.55, s * 0.22, 0, 0, Math.PI * 2);
    c.stroke();
  } else if (upcoming === 'charge') {
    const dir = boss.facing;
    const tipX = p.x + dir * (w * 0.9);
    c.strokeStyle = '#ff8b5a';
    c.lineWidth = Math.max(2.5, s * 0.09);
    c.beginPath();
    c.moveTo(p.x + dir * (w * 0.52), p.y - h * 0.12);
    c.lineTo(tipX, p.y);
    c.lineTo(p.x + dir * (w * 0.52), p.y + h * 0.12);
    c.stroke();
  }
}

function armOffset(boss: BossState, tick: number, side: number) {
  switch (boss.state) {
    case 'patrol': return side * 8 * Math.sin(tick * 0.18);
    case 'telegraph': return -16 + 3 * Math.sin(tick * 0.8);
    case 'leap': return -32;
    case 'charge': return side === boss.facing ? -24 : 12;
    case 'slam':
    case 'vulnerable': return 30;
    default: return 0;
  }
}

// Work in the chassis SVG's coordinates so both arms share one mirrored drawing.
function drawMachine(art: PlatformerArt, c: Ctx, boss: BossState, tick: number) {
  if (!art.body.draw(c, 110, 120, 220, 240)) {
    c.fillStyle = '#4a3040';
    c.fillRect(20, 0, 180, 240);
  }
  for (const side of [-1, 1]) {
    c.save();
    c.translate(110 + side * 82, 105 + armOffset(boss, tick, side));
    c.scale(-side, 1);
    if (!art.arm.draw(c, 0, 0, 56, 162)) {
      c.fillStyle = '#73424c';
      c.fillRect(-28, -81, 56, 162);
    }
    c.restore();
  }

  drawLights(art, c, boss);
  if (boss.invulnUntil !== undefined && boss.invulnUntil > tick && Math.floor(tick / 2) % 2 === 0) {
    c.fillStyle = 'rgba(255, 243, 214, 0.65)';
    c.fillRect(20, 0, 180, 240);
  }
}

function drawLights(art: PlatformerArt, c: Ctx, boss: BossState) {
  const eyeX = 110 + boss.facing * 14;
  art.eye.draw(c, eyeX, 80, 80, 72);
  if (boss.state === 'defeated') return;
  const sleeping = boss.state === 'dormant';
  c.fillStyle = sleeping ? '#667580' : boss.state === 'vulnerable' ? '#67e8f9' : phaseColors[boss.phase];
  for (const x of [92, 110, 128]) c.fillRect(x - 5, 144, 10, 26);
  c.beginPath();
  c.ellipse(eyeX, 80, 20, sleeping ? 4 : 20, 0, 0, Math.PI * 2);
  c.fill();
  if (!sleeping) {
    c.fillStyle = '#1b1426';
    c.beginPath();
    c.arc(eyeX + boss.facing * 7, 80, 8, 0, Math.PI * 2);
    c.fill();
  }
}

export function drawBoss(art: PlatformerArt, c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState, tick: number) {
  const spec = level.boss;
  const boss = state.boss;
  if (!spec || !boss) return;

  const p = worldToViewport(cam, boss.x, boss.y);
  const s = cam.scale;
  const w = spec.width * s;
  const h = spec.height * s;
  c.save();
  drawWarning(c, cam, spec, boss);
  c.save();
  c.translate(p.x - w / 2, p.y - h / 2);
  c.scale(w / 220, h / 240);
  if (boss.state === 'defeated') {
    c.globalAlpha = 0.52;
    c.translate(0, 144);
    c.scale(1, 0.4);
  }
  drawMachine(art, c, boss, tick);
  c.restore();

  if (boss.state === 'vulnerable') {
    c.save();
    c.globalAlpha = 0.78 + Math.sin(tick * 0.38) * 0.22;
    if (!art.crown.draw(c, p.x, p.y - h * 0.59, w * 160 / 220, h * 0.25)) {
      c.fillStyle = '#67e8f9';
      c.fillRect(p.x - w * 0.34, p.y - h * 0.56, w * 0.68, h * 0.08);
    }
    c.restore();
    c.fillStyle = '#cffafe';
    c.font = 'bold 11px system-ui';
    c.textAlign = 'center';
    c.fillText('STOMP!', p.x, p.y - h * 0.78);
  }
  c.restore();
}

export function drawBossHud(c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState) {
  const spec = level.boss;
  const boss = state.boss;
  if (!spec || !boss || boss.state === 'dormant' || boss.state === 'defeated') return;
  const w = Math.min(280, cam.viewportWidth - 36);
  const x = (cam.viewportWidth - w) / 2;
  const y = cam.viewportWidth < 370 ? 184 : 122;
  c.save();
  c.fillStyle = 'rgba(22, 16, 30, 0.88)';
  c.fillRect(x, y, w, 34);
  c.strokeStyle = phaseColors[boss.phase];
  c.lineWidth = 1.5;
  c.strokeRect(x, y, w, 34);
  c.fillStyle = '#ffe5ae';
  c.font = 'bold 11px system-ui';
  c.textAlign = 'left';
  const roman = 'I'.repeat(boss.phase);
  c.fillText(`${spec.name.toUpperCase()} · PHASE ${roman}`, x + 10, y + 13);
  c.textAlign = 'right';
  c.fillStyle = boss.state === 'vulnerable' ? '#67e8f9' : '#d7e7ea';
  c.fillText(boss.state === 'intro' ? 'AWAKENING' : boss.state === 'vulnerable' ? 'EXPOSED' : `${boss.hp}/${boss.maxHp}`, x + w - 10, y + 13);
  const segGap = 4;
  const barW = w - 20;
  const segW = (barW - segGap * (boss.maxHp - 1)) / boss.maxHp;
  for (let i = 0; i < boss.maxHp; i++) {
    c.fillStyle = i < boss.hp
      ? (boss.phase === 1 ? '#9ef3ce' : phaseColors[boss.phase])
      : 'rgba(255, 255, 255, 0.14)';
    c.fillRect(x + 10 + i * (segW + segGap), y + 19, segW, 9);
  }
  c.restore();
}
