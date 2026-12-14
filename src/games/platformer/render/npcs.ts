import { worldToViewport, type CameraState } from '../../../render/camera';
import type { PlatformerArt } from './artwork';
import type { NpcSpec } from '../levelSchema';
import { DRONE_CHARGE_TICKS } from '../npcs';
import type { NpcState, PlatformerState } from '../state';

type Ctx = CanvasRenderingContext2D;

// Socket centers in the right-facing 128 × 104 SVGs.
const appearance = {
  walker: { x: 97, y: 52, eye: '#ffe58f', shell: '#b8423a' },
  climber: { x: 97, y: 52, eye: '#9ef3ce', shell: '#3d6b82' },
  drone: { x: 84, y: 52, eye: '#ff5e5b', shell: '#3a4a5e' },
};

function drawAim(c: Ctx, live: NpcState, scale: number) {
  const ticks = live.chargeTicks ?? 0;
  if (ticks <= 0 || live.aimDx === undefined || live.aimDy === undefined) return;
  const ratio = Math.min(1, ticks / DRONE_CHARGE_TICKS);
  c.save();
  c.strokeStyle = `rgba(255, 96, 96, ${(0.35 + 0.55 * ratio).toFixed(2)})`;
  c.lineWidth = Math.max(1.5, scale * (0.04 + 0.06 * ratio));
  c.setLineDash([5, 4]);
  c.beginPath();
  c.moveTo(0, 0);
  c.lineTo(live.aimDx * 8.5 * scale, live.aimDy * 8.5 * scale);
  c.stroke();
  c.restore();
}

function drawStun(c: Ctx, w: number, h: number, scale: number, tick: number) {
  c.fillStyle = '#ffe58f';
  for (let i = 0; i < 3; i++) {
    const a = tick * 0.22 + (i * Math.PI * 2) / 3;
    c.beginPath();
    c.arc(Math.cos(a) * w * 0.36, -h * 0.62 + Math.sin(a) * h * 0.12, Math.max(2, scale * 0.065), 0, Math.PI * 2);
    c.fill();
  }
}

function drawNpc(art: PlatformerArt, c: Ctx, cam: CameraState, spec: NpcSpec, live: NpcState, tick: number) {
  const p = worldToViewport(cam, live.x, live.y);
  const w = spec.width * cam.scale;
  const h = spec.height * cam.scale;
  const stunned = (live.stunUntil ?? -1) > tick;
  const style = appearance[spec.kind];
  c.save();
  c.translate(p.x, p.y);
  // Aim is already in world space. Only the body and its eye mirror with facing.
  if (!stunned && spec.kind === 'drone') drawAim(c, live, cam.scale);
  c.save();
  c.scale(live.facing, 1);
  if (stunned) c.globalAlpha *= 0.65;
  if (!art[spec.kind].draw(c, 0, 0, w, h)) {
    c.fillStyle = style.shell;
    c.fillRect(-w / 2, -h / 2, w, h);
  }
  if (!stunned) {
    c.fillStyle = style.eye;
    c.beginPath();
    const radius = spec.kind === 'drone' ? 0.11 : 0.09;
    c.arc(w * (style.x / 128 - 0.5), h * (style.y / 104 - 0.5), Math.max(2.5, cam.scale * radius), 0, Math.PI * 2);
    c.fill();
  }
  c.restore();
  if (stunned) drawStun(c, w, h, cam.scale, tick);
  c.restore();
}

export function drawNpcsAndBolts(art: PlatformerArt, c: Ctx, cam: CameraState, specs: readonly NpcSpec[] | undefined, state: PlatformerState, tick: number) {
  for (const spec of specs ?? []) {
    const live = state.npcs?.[spec.id];
    if (live) drawNpc(art, c, cam, spec, live, tick);
  }
  for (const bolt of state.bolts ?? []) {
    const p = worldToViewport(cam, bolt.x, bolt.y);
    c.save();
    c.fillStyle = '#ff6b5b';
    c.beginPath();
    c.arc(p.x, p.y, Math.max(3.5, cam.scale * 0.2), 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#fff3c4';
    c.beginPath();
    c.arc(p.x, p.y, Math.max(2, cam.scale * 0.1), 0, Math.PI * 2);
    c.fill();
    c.restore();
  }
}
