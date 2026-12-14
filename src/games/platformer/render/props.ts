import { worldToViewport, type CameraState } from '../../../render/camera';
import type { PlatformerArt } from './artwork';
import type { CrateSpec, PickupSpec, Rect } from '../levelSchema';
import type { PlatformerState } from '../state';

type Ctx = CanvasRenderingContext2D;

export function drawFerry(art: PlatformerArt, c: Ctx, cam: CameraState, deck: Rect) {
  const p = worldToViewport(cam, deck.x, deck.y);
  const w = deck.width * cam.scale;
  const top = p.y - deck.height * cam.scale / 2;
  // The hull extends beneath the walkable surface.
  const h = (deck.height / 2 + 0.57) * cam.scale;
  if (art.ferry.draw(c, p.x, top + h / 2, w, h)) return;
  c.fillStyle = '#ac6850';
  c.fillRect(p.x - w / 2, top, w, h);
  c.fillStyle = '#f0d7a1';
  c.fillRect(p.x - w / 2, top, w, cam.scale * 0.12);
}

export function drawPickups(art: PlatformerArt, c: Ctx, cam: CameraState, pickups: readonly PickupSpec[] | undefined, state: PlatformerState, tick: number) {
  if (!pickups?.length) return;
  for (const pickup of pickups) {
    const readyAt = state.pickups?.[pickup.id] ?? 0;
    const ready = readyAt <= tick;
    const bob = ready ? Math.sin(tick * 0.14 + pickup.x) * 0.12 : 0;
    const p = worldToViewport(cam, pickup.x, pickup.y + bob);
    const r = cam.scale * 0.34;
    const color = pickup.kind === 'swift' ? '#67e8f9' : '#9ef3ce';
    const trim = pickup.kind === 'swift' ? '#cffafe' : '#fef08a';
    c.save();
    if (!ready) {
      const progress = Math.max(0, Math.min(1, 1 - (readyAt - tick) / pickup.respawnTicks));
      c.strokeStyle = 'rgba(200, 225, 230, 0.35)';
      c.lineWidth = Math.max(1.5, cam.scale * 0.06);
      c.beginPath();
      c.arc(p.x, p.y, r * 0.9, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
      c.stroke();
      c.restore();
      continue;
    }
    if (art[pickup.kind].draw(c, p.x, p.y, r * 2.45, r * 2.45)) {
      c.restore();
      continue;
    }
    c.translate(p.x, p.y);
    c.fillStyle = color;
    c.strokeStyle = trim;
    c.lineWidth = Math.max(1.5, cam.scale * 0.06);
    c.beginPath();
    c.moveTo(0, -r);
    c.lineTo(r * 0.78, 0);
    c.lineTo(0, r);
    c.lineTo(-r * 0.78, 0);
    c.closePath();
    c.fill();
    c.stroke();
    c.restore();
  }
}

function drawRespawnPad(c: Ctx, cam: CameraState, spec: CrateSpec, respawnAt: number, tick: number) {
  const isBarrel = spec.kind === 'barrel';
  const w = spec.width * cam.scale;
  const h = spec.height * cam.scale;
  const pad = worldToViewport(cam, spec.x, spec.y);
  c.save();
  c.translate(pad.x, pad.y);
  c.strokeStyle = isBarrel ? 'rgba(255, 132, 102, 0.45)' : 'rgba(216, 165, 103, 0.42)';
  c.lineWidth = Math.max(1.25, cam.scale * 0.05);
  c.setLineDash([4, 4]);
  c.strokeRect(-w / 2 + 1, -h / 2 + 1, w - 2, h - 2);
  c.setLineDash([]);
  if (respawnAt > 0 && spec.respawnTicks) {
    const progress = Math.max(0, Math.min(1, 1 - (respawnAt - tick) / spec.respawnTicks));
    c.strokeStyle = isBarrel ? '#ff8b6a' : '#ffe599';
    c.lineWidth = Math.max(2, cam.scale * 0.07);
    c.beginPath();
    c.arc(0, 0, Math.min(w, h) * 0.32, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * progress);
    c.stroke();
  } else {
    // Trigger-refilled pad (e.g. switch dispenser or boss slam): subtle waiting diamond.
    const r = Math.min(w, h) * 0.18;
    c.fillStyle = isBarrel ? 'rgba(255, 145, 110, 0.55)' : 'rgba(158, 243, 206, 0.5)';
    c.beginPath();
    c.moveTo(0, -r);
    c.lineTo(r, 0);
    c.lineTo(0, r);
    c.lineTo(-r, 0);
    c.closePath();
    c.fill();
  }
  c.restore();
}

export function drawCrates(art: PlatformerArt, c: Ctx, cam: CameraState, specs: readonly CrateSpec[] | undefined, state: PlatformerState, tick: number) {
  if (!specs?.length || !state.crates) return;
  for (const spec of specs) {
    const live = state.crates[spec.id];
    if (!live) continue;
    if (live.respawnAt !== undefined) {
      drawRespawnPad(c, cam, spec, live.respawnAt, tick);
      continue;
    }
    const isBarrel = spec.kind === 'barrel';
    const w = spec.width * cam.scale;
    const h = spec.height * cam.scale;
    const p = worldToViewport(cam, live.x, live.y);
    c.save();
    const sprite = isBarrel ? art.barrel : art.crate;
    if (!sprite.draw(c, p.x, p.y, w, h)) {
      c.fillStyle = isBarrel ? '#a1312a' : '#8f5830';
      c.fillRect(p.x - w / 2, p.y - h / 2, w, h);
    }
    if (live.heldBy) {
      c.strokeStyle = '#ffe599';
      c.lineWidth = Math.max(2, cam.scale * 0.065);
      c.strokeRect(p.x - w / 2, p.y - h / 2, w, h);
    }
    if (isBarrel) {
      const sparkR = Math.max(2, cam.scale * (0.075 + 0.025 * Math.sin(tick * 0.45 + spec.x)));
      c.fillStyle = '#fff1a8';
      c.beginPath();
      c.arc(p.x, p.y - h / 2 - sparkR * 0.5, sparkR, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  }
}
