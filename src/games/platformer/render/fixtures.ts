import type { CanvasArtwork } from '../../../assets/canvasArtwork';
import { worldToViewport, type CameraState } from '../../../render/camera';
import type { PlatformerArt } from './artwork';
import { doorRequirements, isDoorOpen, isSwitchActive, type DoorSpec, type PlatformerLevel, type Rect, type SwitchSpec } from '../levelSchema';
import type { PlatformerState } from '../state';

type Ctx = CanvasRenderingContext2D;

export function block(c: Ctx, cam: CameraState, rect: Rect, fill: string, trim: string, sprite?: CanvasArtwork) {
  const p = worldToViewport(cam, rect.x, rect.y);
  const w = rect.width * cam.scale, h = rect.height * cam.scale;
  c.save();
  c.translate(p.x, p.y);
  c.rotate(rect.angle ?? 0);
  if (!sprite?.draw(c, 0, 0, w, h)) {
    c.fillStyle = fill;
    c.fillRect(-w / 2, -h / 2, w, h);
    c.fillStyle = trim;
    c.fillRect(-w / 2, -h / 2, w, Math.min(h, cam.scale * 0.12));
  }
  c.restore();
}

function drawBouncePad(art: PlatformerArt, c: Ctx, cam: CameraState, pad: Rect) {
  // The bottom 22 of 70 units are the physical deck. The chevron sits above it.
  const h = pad.height * cam.scale;
  const p = worldToViewport(cam, pad.x, pad.y);
  c.save();
  c.translate(p.x, p.y);
  c.rotate(pad.angle ?? 0);
  const drawn = art.bouncePad.draw(c, 0, -h * 24 / 22, pad.width * cam.scale, h * 70 / 22);
  if (!drawn) {
    c.strokeStyle = '#ffe290';
    c.lineWidth = cam.scale * 0.075;
    c.beginPath();
    c.moveTo(-cam.scale * 0.3, -cam.scale * 0.24);
    c.lineTo(0, -cam.scale * 0.53);
    c.lineTo(cam.scale * 0.3, -cam.scale * 0.24);
    c.stroke();
  }
  c.restore();
  if (!drawn) block(c, cam, pad, '#a35b33', '#ffe290');
}

export function drawMachinery(art: PlatformerArt, c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState) {
  for (const deck of level.oneWay) block(c, cam, deck, '#437377', '#acded0');
  for (const pad of level.bouncePads) drawBouncePad(art, c, cam, pad);
  for (const spec of level.presses) {
    const y = state.presses![spec.id].y;
    const mount = worldToViewport(cam, spec.x, spec.y - 2);
    const ram = worldToViewport(cam, spec.x, y - spec.height / 2);
    c.strokeStyle = '#e2ba88'; c.lineWidth = cam.scale * 0.10;
    c.beginPath(); c.moveTo(mount.x, mount.y);
    for (let n = 1; n <= 12; n++) c.lineTo(mount.x + (n % 2 - 0.5) * cam.scale * 0.63, mount.y + (ram.y - mount.y) * n / 12);
    c.stroke();
    block(c, cam, { ...spec, y: spec.y - 2, height: 0.28 }, '#485257', '#bd9e75');
    block(c, cam, { ...spec, y }, '#753f39', '#ffc674');
  }
}

function drawSwitch(art: PlatformerArt, c: Ctx, cam: CameraState, r: SwitchSpec, state: PlatformerState, tick: number) {
  const pressed = isSwitchActive(r, state.switches, tick);
  const mode = r.mode ?? 'latch';
  const baseFill = mode === 'pressure' ? '#495a63' : '#644b42';
  const padTrim = pressed ? '#a7f3bd' : mode === 'timed' ? '#7dd3fc' : '#ffc76b';
  block(c, cam, { ...r, y: r.y + 0.55, height: 0.27 }, baseFill, '#85663e', art.switchBase);
  block(c, cam, { ...r, y: r.y + (pressed ? 0.45 : 0.37), width: Math.max(1.05, r.width * 0.8), height: 0.16 }, mode === 'pressure' ? baseFill : '#b78951', padTrim);
  if (mode === 'timed' && pressed && state.switches[r.id] !== undefined) {
    const duration = r.durationTicks ?? 150;
    const ratio = Math.max(0, Math.min(1, 1 - (tick - state.switches[r.id]) / duration));
    const bar = worldToViewport(cam, r.x, r.y - 0.15);
    const bw = cam.scale * 1.1;
    c.fillStyle = '#182b34';
    c.fillRect(bar.x - bw / 2, bar.y, bw, 4);
    c.fillStyle = '#7dd3fc';
    c.fillRect(bar.x - bw / 2, bar.y, bw * ratio, 4);
  }
}

function drawDoor(art: PlatformerArt, c: Ctx, cam: CameraState, r: DoorSpec, level: PlatformerLevel, state: PlatformerState, tick: number) {
  const raised = isDoorOpen(r, level, state.switches, tick);
  block(c, cam, { ...r, y: raised ? r.y - r.height : r.y }, '#9e533d', '#ffce90', art.door);
  block(c, cam, { ...r, y: r.y - r.height / 2, width: r.width + 0.36, height: 0.22 }, '#523f3b', '#a28c6d', art.header);
  const reqs = doorRequirements(r);
  if (reqs.length > 1) {
    const header = worldToViewport(cam, r.x, r.y - r.height / 2);
    const spacing = Math.max(6, cam.scale * 0.22);
    const startX = header.x - ((reqs.length - 1) * spacing) / 2;
    reqs.forEach((id, idx) => {
      const sw = level.switches.find(s => s.id === id);
      const lit = sw ? isSwitchActive(sw, state.switches, tick) : state.switches[id] !== undefined;
      c.fillStyle = lit ? '#a7f3bd' : '#8c6358';
      c.beginPath();
      c.arc(startX + idx * spacing, header.y, Math.max(2.5, cam.scale * 0.07), 0, Math.PI * 2);
      c.fill();
    });
  }
}

export function drawFixtures(art: PlatformerArt, c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState, tick: number) {
  for (const r of level.switches) drawSwitch(art, c, cam, r, state, tick);
  for (const r of level.doors) drawDoor(art, c, cam, r, level, state, tick);
  for (const r of level.checkpoints) {
    // The pole is 10 units into an 80-unit-wide page.
    const p = worldToViewport(cam, r.x + r.height * 30 / 160, r.y);
    const h = r.height * cam.scale;
    if (art.checkpoint.draw(c, p.x, p.y, h / 2, h)) continue;
    block(c, cam, { ...r, width: 0.08 }, '#acc1af', '#acc1af');
    block(c, cam, { ...r, x: r.x + 0.25, y: r.y - 0.56, width: 0.53, height: 0.32 }, '#f1a65f', '#ffd28a');
  }
}
