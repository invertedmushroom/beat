import { platformerFrameSampling } from './frameSampling';
import type { EngineSnapshot } from '../../engine/protocol';
import { SpriteAtlas } from '../../assets/spriteAtlas';
import { worldToViewport, type CameraState } from '../../render/camera';
import type { GameClientModule, GameRenderOptions } from '../types';
import { platformer, type PlatformerConfig } from './descriptor';
import { findLevel, levelById } from './levels';
import {
  areExitSwitchesActive,
  doorRequirements,
  ferryX,
  isDoorOpen,
  isSwitchActive,
  type AnchorSpec,
  type CrateSpec,
  type NpcSpec,
  type PickupSpec,
  type PlatformerLevel,
  type Rect,
} from './levelSchema';
import { plannedBossAttack } from './boss';
import { activeEncounterBubbles } from './encounters';
import { DRONE_CHARGE_TICKS, npcTraversalProfile } from './npcs';
import { findTapNavPath, getPlatformerNavGraph, prepareLandingWalk, type NavEdgeAction } from './navGraph';
import { groundJumpForTap } from './airTap';
import { aimVector, hasFeather, hasSwift, TETHER_RANGE, THROW_SPEED } from './physics';
import { isPlatformerState, type PlatformerState } from './state';
import manifest from './rider.json' with { type: 'json' };

type Ctx = CanvasRenderingContext2D;
function block(c: Ctx, cam: CameraState, rect: Rect, fill: string, trim: string) {
  const p = worldToViewport(cam, rect.x, rect.y);
  const w = rect.width * cam.scale, h = rect.height * cam.scale;
  c.save();
  c.translate(p.x, p.y);
  c.rotate(rect.angle ?? 0);
  c.fillStyle = fill;
  c.fillRect(-w / 2, -h / 2, w, h);
  c.fillStyle = trim;
  c.fillRect(-w / 2, -h / 2, w, Math.min(h, cam.scale * 0.12));
  c.restore();
}

function harbour(c: Ctx, cam: CameraState, palette: PlatformerLevel['sky']) {
  const { viewportWidth: w, viewportHeight: h } = cam;
  const sky = c.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, palette[0]); sky.addColorStop(0.65, palette[1]); sky.addColorStop(1, palette[2]);
  c.fillStyle = sky; c.fillRect(0, 0, w, h);
  c.fillStyle = '#ffdb99';
  c.beginPath(); c.arc(w * 0.73 - cam.x * 2, h * 0.27, h * 0.07, 0, Math.PI * 2); c.fill();
  for (const [layer, color] of ['#77657a', '#51576a'].entries()) {
    c.fillStyle = color; c.beginPath(); c.moveTo(-2, h);
    const unit = cam.scale * 2.4;
    for (let i = -10; i < w / unit + 12; i++) {
      const px = i * unit - cam.x * (2 + 3 * layer);
      c.lineTo(px, h * (0.50 + layer * 0.09 + Math.sin(i * 2.1 + layer) * 0.045));
    }
    c.lineTo(w + 2, h); c.closePath(); c.fill();
  }
  const water = worldToViewport(cam, 0, 5.4).y;
  c.fillStyle = '#28606b'; c.fillRect(0, water, w, h);
  c.fillStyle = '#78b6ac';
  for (let i = 0; i < 17; i++) c.fillRect(((i * 131 - cam.x * 7) % w + w) % w, water + (i % 5) * 9, 14 + i % 4 * 8, 2);
}

function portal(c: Ctx, cam: CameraState, rect: Rect, lit: boolean) {
  const { x, y } = worldToViewport(cam, rect.x, rect.y);
  const s = cam.scale;
  c.strokeStyle = lit ? '#9ef3ce' : '#829998'; c.lineWidth = s * 0.13;
  c.beginPath(); c.moveTo(x - s * 0.72, y + s); c.lineTo(x - s * 0.72, y - s * 0.45);
  c.arc(x, y - s * 0.45, s * 0.72, Math.PI, 2 * Math.PI); c.lineTo(x + s * 0.72, y + s); c.stroke();
}

function quay(c: Ctx, cam: CameraState, rect: Rect) {
  block(c, cam, rect, '#314550', '#cab594');
  if (rect.height < 1 || rect.angle) return;
  const { x, y } = worldToViewport(cam, rect.x - rect.width / 2, rect.y - rect.height / 2);
  const s = cam.scale;
  c.save();
  c.beginPath(); c.rect(x, y, rect.width * s, rect.height * s); c.clip();
  c.strokeStyle = '#243941'; c.lineWidth = Math.max(1, s * 0.045); c.beginPath();
  for (let row = 0; row * 0.72 < rect.height; row++) {
    const top = y + (0.25 + row * 0.72) * s;
    c.moveTo(x, top); c.lineTo(x + rect.width * s, top);
    for (let i = row % 2 * 0.86; i < rect.width; i += 1.72) {
      c.moveTo(x + i * s, top); c.lineTo(x + i * s, top + 0.72 * s);
    }
  }
  c.stroke(); c.restore();
}

function drawFerry(c: Ctx, cam: CameraState, deck: Rect) {
  const p = worldToViewport(cam, deck.x, deck.y);
  const s = cam.scale, half = deck.width * s / 2;
  c.fillStyle = '#924d3c'; c.beginPath();
  c.moveTo(p.x - half, p.y); c.lineTo(p.x - half + s * 0.38, p.y + s * 0.57);
  c.lineTo(p.x + half - s * 0.38, p.y + s * 0.57); c.lineTo(p.x + half, p.y); c.closePath(); c.fill();
  block(c, cam, deck, '#ac6850', '#f0d7a1');
  c.strokeStyle = '#463d42'; c.lineWidth = s * 0.09;
  for (const offset of [-0.95, 0.95]) {
    c.beginPath(); c.arc(p.x + offset * s, p.y + s * 0.14, s * 0.18, 0, Math.PI * 2); c.stroke();
  }
}

function particles(c: Ctx, cam: CameraState, snapshot: EngineSnapshot, tick: number) {
  for (const e of snapshot.events ?? []) {
    const age = tick - e.tick;
    if (age < 0 || age > 14) continue;
    const p = worldToViewport(cam, e.x, e.y);
    if (e.kind === 'barrelBlast') {
      const progress = age / 14;
      const radius = (0.4 + progress * 3.1) * cam.scale;
      c.save();
      c.strokeStyle = `rgba(255, 145, 72, ${(1 - progress).toFixed(2)})`;
      c.lineWidth = Math.max(2, cam.scale * (0.22 * (1 - progress * 0.6)));
      c.beginPath();
      c.arc(p.x, p.y, radius, 0, Math.PI * 2);
      c.stroke();
      c.fillStyle = `rgba(255, 224, 130, ${(0.55 * (1 - progress)).toFixed(2)})`;
      c.beginPath();
      c.arc(p.x, p.y, radius * 0.52, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = '#ff9d5c';
      for (let i = 0; i < 10; i++) {
        const a = (i * Math.PI * 2) / 10 + 0.3;
        const d = radius * (0.6 + (i % 3) * 0.22);
        c.fillRect(p.x + Math.cos(a) * d - 2, p.y + Math.sin(a) * d - 2, 4, 4);
      }
      c.restore();
      continue;
    }
    if (age > 12) continue;
    c.fillStyle = e.kind === 'blockBreak' ? '#d98a5f' : e.kind === 'crateRespawn' ? '#9ef3ce' : '#ffe4a0';
    for (let i = 0; i < 7; i++) {
      const a = i * 0.49 + Math.PI;
      const d = age * cam.scale / 13;
      c.fillRect(p.x + Math.cos(a) * d, p.y + Math.sin(a) * d, 3, 3);
    }
  }
}

function drawMachinery(c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState) {
  for (const deck of level.oneWay) block(c, cam, deck, '#437377', '#acded0');
  for (const pad of level.bouncePads) {
    block(c, cam, pad, '#a35b33', '#ffe290');
    const p = worldToViewport(cam, pad.x, pad.y);
    c.strokeStyle = '#ffe290'; c.lineWidth = cam.scale * 0.075;
    c.beginPath(); c.moveTo(p.x - cam.scale * 0.3, p.y - cam.scale * 0.24);
    c.lineTo(p.x, p.y - cam.scale * 0.53); c.lineTo(p.x + cam.scale * 0.3, p.y - cam.scale * 0.24); c.stroke();
  }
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

export function wayfindingPostTopY(level: PlatformerLevel): number {
  const spawn = level.spawns[0];
  const signX = spawn.x + 3;
  let bestGroundY: number | undefined;
  for (const solid of level.solids) {
    if ((solid.angle ?? 0) !== 0) continue;
    if (signX < solid.x - solid.width / 2 || signX > solid.x + solid.width / 2) continue;
    const topY = solid.y - solid.height / 2;
    if (topY >= spawn.y - 0.1 && (bestGroundY === undefined || topY < bestGroundY)) {
      bestGroundY = topY;
    }
  }
  const groundY = bestGroundY ?? (spawn.y + 0.72);
  return groundY - 2.6;
}

function wayfinding(c: Ctx, cam: CameraState, level: PlatformerLevel) {
  const pos = worldToViewport(cam, level.spawns[0].x + 3, wayfindingPostTopY(level));
  c.textAlign = 'center'; c.font = 'bold 14px system-ui';
  const w = c.measureText(level.name).width + 20;
  c.fillStyle = '#524238'; c.fillRect(pos.x - 3, pos.y, 6, cam.scale * 2.6);
  c.fillStyle = '#273e46'; c.fillRect(pos.x - w / 2, pos.y - 21, w, 26);
  c.fillStyle = '#ffe5ae'; c.fillText(level.name, pos.x, pos.y - 3);
}

function drawPickups(c: Ctx, cam: CameraState, pickups: readonly PickupSpec[] | undefined, state: PlatformerState, tick: number) {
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

function drawAnchors(c: Ctx, cam: CameraState, anchors: readonly AnchorSpec[] | undefined, tick: number) {
  if (!anchors?.length) return;
  for (const anchor of anchors) {
    const p = worldToViewport(cam, anchor.x, anchor.y);
    const r = (anchor.radius ?? 0.45) * cam.scale;
    const pulse = 0.85 + 0.15 * Math.sin(tick * 0.16 + anchor.x);
    c.save();
    c.strokeStyle = '#ffda79';
    c.lineWidth = Math.max(2, cam.scale * 0.09);
    c.beginPath();
    c.arc(p.x, p.y, r * 0.78, 0, Math.PI * 2);
    c.stroke();
    c.fillStyle = `rgba(255, 226, 138, ${(0.32 * pulse).toFixed(2)})`;
    c.beginPath();
    c.arc(p.x, p.y, r * 0.46, 0, Math.PI * 2);
    c.fill();
    c.restore();
  }
}

function drawBreakables(c: Ctx, cam: CameraState, breakables: readonly Rect[] | undefined, state: PlatformerState) {
  if (!breakables?.length) return;
  for (const r of breakables) {
    if (state.broken?.[r.id] !== undefined) continue;
    block(c, cam, r, '#7b4c3a', '#e3a874');
    const p = worldToViewport(cam, r.x, r.y);
    const w = r.width * cam.scale;
    const h = r.height * cam.scale;
    c.save();
    c.translate(p.x, p.y);
    c.strokeStyle = '#2d1c17';
    c.lineWidth = Math.max(1.5, cam.scale * 0.065);
    c.beginPath();
    c.moveTo(-w * 0.34, -h * 0.28);
    c.lineTo(-w * 0.05, -h * 0.04);
    c.lineTo(-w * 0.22, h * 0.22);
    c.moveTo(-w * 0.05, -h * 0.04);
    c.lineTo(w * 0.28, h * 0.14);
    c.moveTo(w * 0.12, -h * 0.3);
    c.lineTo(w * 0.02, -h * 0.06);
    c.stroke();
    c.strokeStyle = 'rgba(255, 206, 130, 0.55)';
    c.lineWidth = Math.max(1, cam.scale * 0.035);
    c.strokeRect(-w / 2 + 1, -h / 2 + 1, w - 2, h - 2);
    c.restore();
  }
}

function drawCrates(c: Ctx, cam: CameraState, specs: readonly CrateSpec[] | undefined, state: PlatformerState, tick: number) {
  if (!specs?.length || !state.crates) return;
  for (const spec of specs) {
    const live = state.crates[spec.id];
    if (!live) continue;
    const isBarrel = spec.kind === 'barrel';
    const w = spec.width * cam.scale;
    const h = spec.height * cam.scale;
    if (live.respawnAt !== undefined) {
      // Spent/shattered crate or barrel: draw a dashed ghost silhouette & progress ring at its pad.
      const pad = worldToViewport(cam, spec.x, spec.y);
      c.save();
      c.translate(pad.x, pad.y);
      c.strokeStyle = isBarrel ? 'rgba(255, 132, 102, 0.45)' : 'rgba(216, 165, 103, 0.42)';
      c.lineWidth = Math.max(1.25, cam.scale * 0.05);
      c.setLineDash([4, 4]);
      c.strokeRect(-w / 2 + 1, -h / 2 + 1, w - 2, h - 2);
      c.setLineDash([]);
      if (live.respawnAt > 0 && spec.respawnTicks) {
        const progress = Math.max(0, Math.min(1, 1 - (live.respawnAt - tick) / spec.respawnTicks));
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
      continue;
    }
    const p = worldToViewport(cam, live.x, live.y);
    c.save();
    c.translate(p.x, p.y);
    if (isBarrel) {
      // Exploding powder barrel: crimson staves, iron hoops, hazard diamond, glowing fuse spark.
      c.fillStyle = live.heldBy ? '#c94338' : '#a1312a';
      c.beginPath();
      c.roundRect(-w / 2, -h / 2, w, h, Math.max(3, cam.scale * 0.18));
      c.fill();
      c.fillStyle = '#333b45';
      c.fillRect(-w / 2 + 1, -h * 0.3, w - 2, Math.max(2.5, h * 0.12));
      c.fillRect(-w / 2 + 1, h * 0.18, w - 2, Math.max(2.5, h * 0.12));
      c.strokeStyle = live.heldBy ? '#ffe599' : '#ff9f7a';
      c.lineWidth = Math.max(1.5, cam.scale * 0.065);
      c.stroke();
      const d = Math.min(w, h) * 0.18;
      c.fillStyle = '#ffd166';
      c.beginPath();
      c.moveTo(0, -d);
      c.lineTo(d, 0);
      c.lineTo(0, d);
      c.lineTo(-d, 0);
      c.closePath();
      c.fill();
      const sparkR = Math.max(2, cam.scale * (0.075 + 0.025 * Math.sin(tick * 0.45 + spec.x)));
      c.fillStyle = '#fff1a8';
      c.beginPath();
      c.arc(0, -h / 2 - sparkR * 0.5, sparkR, 0, Math.PI * 2);
      c.fill();
    } else {
      c.fillStyle = live.heldBy ? '#b9783f' : '#8f5830';
      c.fillRect(-w / 2, -h / 2, w, h);
      c.strokeStyle = live.heldBy ? '#ffe599' : '#d8a567';
      c.lineWidth = Math.max(1.5, cam.scale * 0.075);
      c.strokeRect(-w / 2 + 1, -h / 2 + 1, w - 2, h - 2);
      c.beginPath();
      c.moveTo(-w / 2 + 2, -h / 2 + 2);
      c.lineTo(w / 2 - 2, h / 2 - 2);
      c.moveTo(w / 2 - 2, -h / 2 + 2);
      c.lineTo(-w / 2 + 2, h / 2 - 2);
      c.stroke();
    }
    c.restore();
  }
}

function drawNpcsAndBolts(c: Ctx, cam: CameraState, specs: readonly NpcSpec[] | undefined, state: PlatformerState, tick: number) {
  if (specs?.length && state.npcs) {
    for (const spec of specs) {
      const live = state.npcs[spec.id];
      if (!live) continue;
      const p = worldToViewport(cam, live.x, live.y);
      const w = spec.width * cam.scale;
      const h = spec.height * cam.scale;
      const stunned = (live.stunUntil ?? -1) > tick;
      c.save();
      c.translate(p.x, p.y);
      if (spec.kind === 'walker' || spec.kind === 'climber') {
        // Armored beetle (walker = crimson) or agile cave stalker (climber = teal-violet).
        const activeFill = spec.kind === 'climber' ? '#3d6b82' : '#b8423a';
        const activeStroke = spec.kind === 'climber' ? '#8cf0e0' : '#ffb88c';
        c.fillStyle = stunned ? '#8c765a' : activeFill;
        c.beginPath();
        c.roundRect(-w / 2, -h / 2, w, h * 0.82, Math.max(4, cam.scale * 0.24));
        c.fill();
        c.strokeStyle = stunned ? '#ffe599' : activeStroke;
        c.lineWidth = Math.max(1.5, cam.scale * 0.065);
        c.stroke();
        if (!stunned) {
          c.fillStyle = spec.kind === 'climber' ? '#9ef3ce' : '#ffe58f';
          c.beginPath();
          c.arc(live.facing * w * 0.26, -h * 0.08, Math.max(2.5, cam.scale * 0.09), 0, Math.PI * 2);
          c.fill();
        }
      } else {
        // Hover Sentinel drone: bronze chassis + glowing eye + pulsing telegraph beam while charging a lead shot.
        if (!stunned && (live.chargeTicks ?? 0) > 0 && live.aimDx !== undefined && live.aimDy !== undefined) {
          const chargeRatio = Math.min(1, (live.chargeTicks ?? 0) / DRONE_CHARGE_TICKS);
          const end = worldToViewport(cam, live.x + live.aimDx * 8.5, live.y + live.aimDy * 8.5);
          c.save();
          c.translate(-p.x, -p.y);
          c.strokeStyle = `rgba(255, 96, 96, ${(0.35 + 0.55 * chargeRatio).toFixed(2)})`;
          c.lineWidth = Math.max(1.5, cam.scale * (0.04 + 0.06 * chargeRatio));
          c.setLineDash([5, 4]);
          c.beginPath();
          c.moveTo(p.x, p.y);
          c.lineTo(end.x, end.y);
          c.stroke();
          c.restore();
        }
        c.fillStyle = stunned ? '#6b6f78' : '#3a4a5e';
        c.strokeStyle = stunned ? '#ffe599' : '#ff7b6b';
        c.lineWidth = Math.max(1.5, cam.scale * 0.075);
        c.beginPath();
        c.ellipse(0, 0, w * 0.5, h * 0.44, 0, 0, Math.PI * 2);
        c.fill();
        c.stroke();
        c.fillStyle = stunned ? '#cbd5e1' : '#ff5e5b';
        c.beginPath();
        c.arc(live.facing * w * 0.16, 0, Math.max(2.5, cam.scale * 0.11), 0, Math.PI * 2);
        c.fill();
      }
      if (stunned) {
        c.fillStyle = '#ffe58f';
        for (let i = 0; i < 3; i++) {
          const a = tick * 0.22 + (i * Math.PI * 2) / 3;
          c.beginPath();
          c.arc(Math.cos(a) * w * 0.36, -h * 0.62 + Math.sin(a) * h * 0.12, Math.max(2, cam.scale * 0.065), 0, Math.PI * 2);
          c.fill();
        }
      }
      c.restore();
    }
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

function drawTethers(c: Ctx, cam: CameraState, snapshot: EngineSnapshot, state: PlatformerState) {
  for (const p of snapshot.players) {
    const motor = state.riders.find(r => r.playerId === p.playerId);
    if (!motor) continue;
    const origin = worldToViewport(cam, p.x, p.y - 0.15);
    if (motor.tether) {
      const tip = worldToViewport(cam, motor.tether.x, motor.tether.y);
      c.save();
      c.strokeStyle = motor.tether.kind === 'miss' ? 'rgba(255, 224, 150, 0.55)' : '#ffe082';
      c.lineWidth = Math.max(2, cam.scale * 0.085);
      c.beginPath();
      c.moveTo(origin.x, origin.y);
      c.lineTo(tip.x, tip.y);
      c.stroke();
      c.fillStyle = '#fff5cc';
      c.beginPath();
      c.arc(tip.x, tip.y, Math.max(3, cam.scale * 0.14), 0, Math.PI * 2);
      c.fill();
      c.restore();
    } else if (motor.aimingTether) {
      const dir = aimVector(p);
      c.save();
      if (motor.heldCrate || motor.heldNpc) {
        const gentleDrop = Boolean(motor.downHeld) || dir.y > 0.72;
        if (gentleDrop) {
          const drop = worldToViewport(cam, p.x + p.facingDx * 0.92, p.y + 0.15);
          c.strokeStyle = '#ffe599';
          c.setLineDash([4, 4]);
          c.lineWidth = 2;
          c.beginPath();
          c.arc(drop.x, drop.y, cam.scale * 0.36, 0, Math.PI * 2);
          c.stroke();
        } else {
          const sx = p.x + dir.x * 0.52;
          const sy = p.y - 0.88;
          const vx = dir.x * THROW_SPEED + p.vx * 0.25;
          const vy = dir.y * THROW_SPEED - 2.2;
          c.fillStyle = 'rgba(255, 229, 153, 0.85)';
          for (let step = 1; step <= 8; step++) {
            const t = step * 0.07;
            const pt = worldToViewport(cam, sx + vx * t, sy + vy * t + 0.5 * 28 * t * t);
            c.beginPath();
            c.arc(pt.x, pt.y, Math.max(2, cam.scale * 0.075), 0, Math.PI * 2);
            c.fill();
          }
        }
      } else {
        const end = worldToViewport(cam, p.x + dir.x * TETHER_RANGE, p.y - 0.15 + dir.y * TETHER_RANGE);
        c.strokeStyle = 'rgba(255, 226, 138, 0.78)';
        c.setLineDash([6, 5]);
        c.lineWidth = Math.max(1.5, cam.scale * 0.055);
        c.beginPath();
        c.moveTo(origin.x, origin.y);
        c.lineTo(end.x, end.y);
        c.stroke();
        c.setLineDash([]);
        c.beginPath();
        c.arc(end.x, end.y, Math.max(3, cam.scale * 0.16), 0, Math.PI * 2);
        c.stroke();
      }
      c.restore();
    }
  }
}

function drawLevel(c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState, tick: number, open: boolean) {
  for (const r of level.solids) quay(c, cam, r);
  drawBreakables(c, cam, level.breakables, state);
  wayfinding(c, cam, level);
  drawMachinery(c, cam, level, state);
  drawAnchors(c, cam, level.anchors, tick);
  drawPickups(c, cam, level.pickups, state, tick);
  for (const r of level.switches) {
    const pressed = isSwitchActive(r, state.switches, tick);
    const mode = r.mode ?? 'latch';
    const baseFill = mode === 'pressure' ? '#495a63' : '#644b42';
    const padTrim = pressed ? '#a7f3bd' : mode === 'timed' ? '#7dd3fc' : '#ffc76b';
    block(c, cam, { ...r, y: r.y + 0.55, height: 0.27 }, baseFill, '#85663e');
    block(c, cam, { ...r, y: r.y + (pressed ? 0.45 : 0.37), width: Math.max(1.05, r.width * 0.8), height: 0.16 }, '#b78951', padTrim);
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
  for (const r of level.doors) {
    const raised = isDoorOpen(r, level, state.switches, tick);
    block(c, cam, { ...r, y: raised ? r.y - r.height : r.y }, '#9e533d', '#ffce90');
    block(c, cam, { ...r, y: r.y - r.height / 2, width: r.width + 0.36, height: 0.22 }, '#523f3b', '#a28c6d');
    const reqs = doorRequirements(r);
    if (reqs.length > 1) {
      const header = worldToViewport(cam, r.x, r.y - r.height / 2);
      const spacing = Math.max(6, cam.scale * 0.22);
      const startX = header.x - ((reqs.length - 1) * spacing) / 2;
      reqs.forEach((id, idx) => {
        const sw = level.switches.find(s => s.id === id);
        const lit = sw ? isSwitchActive(sw, state.switches, tick) : state.switches[id] !== undefined;
        c.fillStyle = lit ? '#a7f3bd' : '#3a2c2b';
        c.beginPath();
        c.arc(startX + idx * spacing, header.y, Math.max(2.5, cam.scale * 0.07), 0, Math.PI * 2);
        c.fill();
      });
    }
  }
  for (const r of level.checkpoints) {
    block(c, cam, { ...r, width: 0.08 }, '#acc1af', '#acc1af');
    block(c, cam, { ...r, x: r.x + 0.25, y: r.y - 0.56, width: 0.53, height: 0.32 }, '#f1a65f', '#ffd28a');
  }
  for (const r of level.movingPlatforms) drawFerry(c, cam, { ...r, x: ferryX(r, tick, state.switches[r.startsWhen]) });
  drawCrates(c, cam, level.crates, state, tick);
  drawNpcsAndBolts(c, cam, level.npcs, state, tick);
  drawBoss(c, cam, level, state, tick);
  portal(c, cam, level.exit, open);
}

function drawBoss(c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState, tick: number) {
  const spec = level.boss;
  const boss = state.boss;
  if (!spec || !boss) return;

  const p = worldToViewport(cam, boss.x, boss.y);
  const s = cam.scale;
  const w = spec.width * s;
  const h = spec.height * s;
  const phaseColor = boss.phase === 3 ? '#ff5d6c' : boss.phase === 2 ? '#ffb347' : '#f5d061';
  const flashing = boss.invulnUntil !== undefined && boss.invulnUntil > tick && Math.floor(tick / 2) % 2 === 0;

  c.save();
  // Attack telegraphs drawn behind the boss body.
  if (boss.state === 'telegraph') {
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

  if (boss.state === 'defeated') {
    c.globalAlpha = 0.52;
    c.fillStyle = '#332c38';
    c.fillRect(p.x - w / 2, p.y + h * 0.08, w, h * 0.42);
    c.fillStyle = '#5c4e61';
    c.fillRect(p.x - w * 0.36, p.y + h * 0.15, w * 0.72, h * 0.14);
    c.restore();
    return;
  }

  // Heavy bronze-iron clockwork chassis.
  c.fillStyle = flashing ? '#fff3d6' : boss.state === 'vulnerable' ? '#364d59' : '#4a3040';
  c.fillRect(p.x - w / 2, p.y - h / 2, w, h);
  c.strokeStyle = boss.state === 'vulnerable' ? '#67e8f9' : phaseColor;
  c.lineWidth = Math.max(2, s * 0.08);
  c.strokeRect(p.x - w / 2, p.y - h / 2, w, h);

  // Armored shoulder trim & core furnace window.
  c.fillStyle = flashing ? '#ffffff' : '#73424c';
  c.fillRect(p.x - w * 0.48, p.y - h * 0.46, w * 0.96, h * 0.2);
  c.fillStyle = boss.state === 'dormant' ? '#667580' : phaseColor;
  const eyeX = p.x + boss.facing * w * 0.18;
  c.beginPath();
  c.arc(eyeX, p.y - h * 0.12, s * 0.28, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = '#1b1426';
  c.beginPath();
  c.arc(eyeX + boss.facing * s * 0.08, p.y - h * 0.12, s * 0.11, 0, Math.PI * 2);
  c.fill();

  // Exposed glowing crown during vulnerable stomp window.
  if (boss.state === 'vulnerable') {
    const pulse = 0.78 + Math.sin(tick * 0.38) * 0.22;
    c.fillStyle = `rgba(103, 232, 249, ${pulse.toFixed(2)})`;
    c.beginPath();
    c.moveTo(p.x - w * 0.34, p.y - h * 0.5);
    c.lineTo(p.x - w * 0.18, p.y - h * 0.72);
    c.lineTo(p.x, p.y - h * 0.54);
    c.lineTo(p.x + w * 0.18, p.y - h * 0.72);
    c.lineTo(p.x + w * 0.34, p.y - h * 0.5);
    c.closePath();
    c.fill();
    c.fillStyle = '#cffafe';
    c.font = 'bold 11px system-ui';
    c.textAlign = 'center';
    c.fillText('STOMP!', p.x, p.y - h * 0.78);
  }
  c.restore();
}

function drawBossHud(c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState) {
  const spec = level.boss;
  const boss = state.boss;
  if (!spec || !boss || boss.state === 'dormant' || boss.state === 'defeated') return;
  const w = Math.min(280, cam.viewportWidth - 36);
  const x = (cam.viewportWidth - w) / 2;
  const y = cam.viewportWidth < 370 ? 184 : 122;
  c.save();
  c.fillStyle = 'rgba(22, 16, 30, 0.88)';
  c.fillRect(x, y, w, 34);
  c.strokeStyle = boss.phase === 3 ? '#ff5d6c' : boss.phase === 2 ? '#ffb347' : '#f5d061';
  c.lineWidth = 1.5;
  c.strokeRect(x, y, w, 34);
  c.fillStyle = '#ffe5ae';
  c.font = 'bold 11px system-ui';
  c.textAlign = 'left';
  const roman = boss.phase === 3 ? 'III' : boss.phase === 2 ? 'II' : 'I';
  c.fillText(`${spec.name.toUpperCase()} · PHASE ${roman}`, x + 10, y + 13);
  c.textAlign = 'right';
  c.fillStyle = boss.state === 'vulnerable' ? '#67e8f9' : '#d7e7ea';
  c.fillText(boss.state === 'intro' ? 'AWAKENING' : boss.state === 'vulnerable' ? 'EXPOSED' : `${boss.hp}/${boss.maxHp}`, x + w - 10, y + 13);
  const segGap = 4;
  const barW = w - 20;
  const segW = (barW - segGap * (boss.maxHp - 1)) / boss.maxHp;
  for (let i = 0; i < boss.maxHp; i++) {
    c.fillStyle = i < boss.hp
      ? (boss.phase === 3 ? '#ff5d6c' : boss.phase === 2 ? '#ffb347' : '#9ef3ce')
      : 'rgba(255, 255, 255, 0.14)';
    c.fillRect(x + 10 + i * (segW + segGap), y + 19, segW, 9);
  }
  c.restore();
}

export function alignRemoteRiderX(
  playerX: number,
  support: string,
  level: PlatformerLevel,
  switches: Record<string, number>,
  snapshotTick: number,
  renderTick: number | undefined,
): number {
  if (renderTick === undefined || !support) return playerX;
  const deck = level.movingPlatforms.find(p => p.id === support);
  if (!deck) return playerX;
  const start = switches[deck.startsWhen];
  return playerX + ferryX(deck, snapshotTick, start) - ferryX(deck, renderTick, start);
}

function drawRiders(
  c: Ctx,
  cam: CameraState,
  snapshot: EngineSnapshot,
  state: PlatformerState,
  level: PlatformerLevel,
  atlas: SpriteAtlas,
  options: GameRenderOptions,
  drawTick: number,
) {
  const primary = snapshot.players.find(p => p.playerId === options.localPlayerId) ?? snapshot.players[0];
  for (const p of snapshot.players) {
    const motor = state.riders.find(r => r.playerId === p.playerId);
    const support = p.playerId !== options.localPlayerId ? motor?.support ?? '' : '';
    const x = alignRemoteRiderX(p.x, support, level, state.switches, drawTick, options.renderTick);
    const pos = worldToViewport(cam, x, p.y);
    const anim = p.anim ?? { clip: 'idle', startTick: 0 };
    if (motor && (hasSwift(motor, snapshot.tick) || hasFeather(motor, snapshot.tick))) {
      c.save();
      c.strokeStyle = hasFeather(motor, snapshot.tick) ? '#9ef3ce' : '#67e8f9';
      c.lineWidth = Math.max(2, cam.scale * 0.07);
      c.globalAlpha = 0.75;
      c.beginPath();
      c.arc(pos.x, pos.y, cam.scale * 0.72, 0, Math.PI * 2);
      c.stroke();
      c.restore();
    }
    c.save();
    if (p !== primary) c.filter = 'hue-rotate(155deg)';
    if (!atlas.draw(c, anim.clip, snapshot.tick - anim.startTick, pos.x, pos.y, cam.scale * 1.18, cam.scale * 1.48, !!anim.flipX)) {
      c.fillStyle = '#ffbe64'; c.fillRect(pos.x - cam.scale * 0.32, pos.y - cam.scale * 0.67, cam.scale * 0.64, cam.scale * 1.34);
    }
    c.restore();
    c.textAlign = 'center'; c.font = 'bold 12px system-ui'; c.fillStyle = p === primary ? '#fff2d6' : '#9ee5ff';
    c.fillText(p.displayName, pos.x, pos.y - cam.scale * 0.87);
  }
}

function crossingReadout(tick: number, finishedTick: number | null, localPlayerId?: string): string {
  const seconds = Math.floor((finishedTick ?? tick) / platformer.tickRate);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  if (finishedTick !== null) return `Finish time ${time}`;
  if (!localPlayerId) return `${time} · ${platformer.name}`;
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  const controls = touch
    ? 'Left pad to move · Skill 1 jump · Skill 2 drag to tether'
    : 'A / D move · Space jump · 2 or Right-click hold/release tether';
  return `${time} · ${controls}`;
}

function drawGoal(c: Ctx, cam: CameraState, goal: string, readout: string) {
  c.textAlign = 'left'; c.font = '12px system-ui';
  const readoutWidth = c.measureText(readout).width;
  c.font = 'bold 15px system-ui';
  const top = cam.viewportWidth < 370 ? 130 : 68;
  const box = Math.min(cam.viewportWidth - 24, Math.max(readoutWidth, c.measureText(goal).width) + 20);
  c.fillStyle = '#162a36ed'; c.fillRect(14, top, box, 46);
  c.fillStyle = '#ffe5ae'; c.fillText(goal, 24, top + 19, box - 20);
  c.fillStyle = '#c9dddd'; c.font = '12px system-ui';
  c.fillText(readout, 24, top + 36, box - 20);
}

function readNavDebugMode(): 'rider' | 'climber' | undefined {
  if (typeof location === 'undefined') return undefined;
  const params = new URLSearchParams(location.search);
  if (!params.has('navdebug')) return undefined;
  return params.get('navdebug') === 'climber' ? 'climber' : 'rider';
}

const NAV_EDGE_COLORS: Record<NavEdgeAction, string> = {
  walk: 'rgba(110, 215, 255, 0.35)',
  jump: 'rgba(110, 245, 165, 0.55)',
  doubleJump: 'rgba(255, 210, 90, 0.5)',
  bouncePad: 'rgba(240, 125, 255, 0.65)',
  drop: 'rgba(255, 155, 85, 0.45)',
  oneWayDrop: 'rgba(255, 185, 110, 0.5)',
};

function drawNavDebug(
  c: Ctx,
  cam: CameraState,
  level: PlatformerLevel,
  state: PlatformerState,
  tick: number,
  mode: 'rider' | 'climber',
) {
  const climberSpec = mode === 'climber' ? level.npcs?.find(n => n.kind === 'climber') : undefined;
  const graph = climberSpec
    ? getPlatformerNavGraph(level, npcTraversalProfile(climberSpec))
    : getPlatformerNavGraph(level);
  c.save();
  c.lineWidth = Math.max(1, cam.scale * 0.045);
  for (let fromId = 0; fromId < graph.nodes.length; fromId++) {
    const a = graph.nodes[fromId];
    const pa = worldToViewport(cam, a.x, a.y);
    for (const edge of graph.edges[fromId]) {
      const b = graph.nodes[edge.to];
      const pb = worldToViewport(cam, b.x, b.y);
      const blocked = edge.doorIds.some(id => {
        const door = graph.doorsById.get(id);
        return door && !isDoorOpen(door, level, state.switches, tick);
      }) || edge.breakableIds.some(id => state.broken?.[id] === undefined);
      c.strokeStyle = blocked ? 'rgba(255, 95, 95, 0.35)' : NAV_EDGE_COLORS[edge.action];
      c.setLineDash(blocked || edge.action === 'doubleJump' ? [5, 4] : edge.action === 'oneWayDrop' || edge.action === 'drop' ? [2, 3] : []);
      c.beginPath();
      c.moveTo(pa.x, pa.y);
      if (edge.action === 'jump' || edge.action === 'doubleJump' || edge.action === 'bouncePad') {
        const ctrl = worldToViewport(cam, (a.x + b.x) / 2, Math.min(a.y, b.y) - 0.65);
        c.quadraticCurveTo(ctrl.x, ctrl.y, pb.x, pb.y);
      } else {
        c.lineTo(pb.x, pb.y);
      }
      c.stroke();
    }
  }
  c.setLineDash([]);
  const r = Math.max(2.5, cam.scale * 0.09);
  for (const node of graph.nodes) {
    const p = worldToViewport(cam, node.x, node.y);
    c.fillStyle = node.bouncePad ? '#f472b6' : node.oneWay ? '#9ef3ce' : '#e0f2fe';
    c.beginPath();
    c.arc(p.x, p.y, r, 0, Math.PI * 2);
    c.fill();
  }
  const legend: Array<{ label: string; color: string; dash: number[] }> = [
    { label: 'walk', color: '#6ed7ff', dash: [] },
    { label: 'jump', color: '#6ef5a5', dash: [] },
    { label: '2x', color: '#ffd25a', dash: [4, 3] },
    { label: 'pad', color: '#f07dff', dash: [] },
    { label: 'drop', color: '#ff9b55', dash: [2, 2] },
    { label: 'gate', color: '#ff5f5f', dash: [4, 3] },
  ];
  const boxW = Math.min(cam.viewportWidth - 28, 390);
  const boxY = cam.viewportHeight - 44;
  c.fillStyle = 'rgba(15, 28, 38, 0.88)';
  c.fillRect(14, boxY, boxW, 34);
  c.fillStyle = '#9ef3ce';
  c.font = 'bold 11px monospace';
  c.textAlign = 'left';
  c.fillText(`NAV DEBUG · ${climberSpec ? climberSpec.id : 'rider'} (${graph.nodes.length})`, 20, boxY + 13);
  let lx = 20;
  c.font = '10px monospace';
  c.lineWidth = 2;
  for (const item of legend) {
    if (lx + 54 > 14 + boxW) break;
    c.strokeStyle = item.color;
    c.setLineDash(item.dash);
    c.beginPath();
    c.moveTo(lx, boxY + 25);
    c.lineTo(lx + 14, boxY + 25);
    c.stroke();
    c.setLineDash([]);
    c.fillStyle = '#d7e7ea';
    c.fillText(item.label, lx + 17, boxY + 28);
    lx += 22 + c.measureText(item.label).width + 8;
  }
  c.restore();
}

export function createPlatformerClient(config: PlatformerConfig, version = platformer.version): GameClientModule {
  const start = levelById(config.levelId);
  const atlas = new SpriteAtlas(new URL('./ferry-riders.atlas.png?no-inline', import.meta.url).href, manifest);
  const navDebugMode = readNavDebugMode();
  return { id: platformer.id, version, camera: platformer.camera, worldBounds: start.worldBounds,
    skillSlots: [
      { name: 'Jump', color: '#9ef3ce' },
      { name: 'Tether', color: '#f5b858', cooldownTicks: 10 },
    ],
    feedback: {
      switch: { sound: 'sweep', haptic: 'light' },
      pickup: { sound: 'chime', haptic: 'light' },
      doubleJump: { sound: 'sweep' },
      wallJump: { sound: 'sweep', haptic: 'light' },
      tetherCast: { sound: 'sweep' },
      tetherLatch: { sound: 'chime', haptic: 'light' },
      crateCatch: { sound: 'impact', haptic: 'light' },
      crateThrow: { sound: 'sweep', haptic: 'light' },
      npcStun: { sound: 'impact', haptic: 'light', hitStopMs: 28 },
      boltFire: { sound: 'sweep' },
      bossIntro: { sound: 'sweep', haptic: 'heavy' },
      bossSlam: { sound: 'impact', haptic: 'heavy', hitStopMs: 32 },
      bossHit: { sound: 'impact', haptic: 'heavy', hitStopMs: 42 },
      bossDefeat: { sound: 'chime', haptic: 'goal', hitStopMs: 65 },
      barrelBlast: { sound: 'noise', haptic: 'heavy', hitStopMs: 44 },
      blockBreak: { sound: 'impact', haptic: 'light', hitStopMs: 22 },
      crateRespawn: { sound: 'chime' },
      checkpoint: { sound: 'chime' },
      land: { sound: 'impact' },
      hazard: { sound: 'noise', haptic: 'heavy', hitStopMs: 40 },
      arrival: { sound: 'chime', haptic: 'goal' },
      exit: { sound: 'chime', haptic: 'goal', hitStopMs: 48 },
    },
    ...platformerFrameSampling,
    planNavPath(from, to, snapshot) {
      if (!isPlatformerState(snapshot.gameState)) return undefined;
      const level = findLevel(snapshot.gameState.levelId);
      if (!level) return undefined;
      const rider = from.playerId !== undefined ? snapshot.players.find(p => p.playerId === from.playerId)
        : snapshot.players.find(p => Math.hypot(p.x - from.x, p.y - from.y) < 0.05);
      const riderState = rider ? snapshot.gameState.riders.find(r => r.playerId === rider.playerId) : undefined;
      const feather = riderState ? hasFeather(riderState, snapshot.tick) : false;
      const groundJump = groundJumpForTap(level, snapshot.gameState, rider, riderState, snapshot.tick, platformer.tickRate);
      return findTapNavPath(level, from, to, snapshot.gameState.switches, snapshot.tick, { feather, groundJump, broken: snapshot.gameState.broken });
    },
    prepareLandingWalk(landing, tap, snapshot) {
      const state = snapshot.gameState;
      if (!isPlatformerState(state)) return undefined;
      const level = findLevel(state.levelId);
      return level && prepareLandingWalk(level, landing, tap, state.switches, snapshot.tick, platformer.tickRate, state.broken);
    },
    resolveActorAnchor(actorId, snapshot, options) {
      if (!isPlatformerState(snapshot.gameState)) return undefined;
      const state = snapshot.gameState;
      const level = findLevel(state.levelId);
      if (!level) return undefined;
      if (level.boss && state.boss && (actorId === 'boss' || actorId === level.boss.id)) {
        return { x: state.boss.x, y: state.boss.y - level.boss.height / 2 - 0.35 };
      }
      const npcSpec = (level.npcs ?? []).find(n => n.id === actorId);
      const npcState = npcSpec ? state.npcs?.[npcSpec.id] : undefined;
      if (npcSpec && npcState) {
        return { x: npcState.x, y: npcState.y - npcSpec.height / 2 - 0.28 };
      }
      const player = snapshot.players.find(p => p.playerId === actorId || p.peerId === actorId);
      if (player) {
        const motor = state.riders.find(r => r.playerId === player.playerId);
        const drawTick = options.visualTick ?? snapshot.tick;
        const x = player.playerId === options.localPlayerId
          ? player.x
          : alignRemoteRiderX(player.x, motor?.support ?? '', level, state.switches, drawTick, options.renderTick);
        return { x, y: player.y - 1.05 };
      }
      const trigger = (level.encounters ?? []).find(t => t.id === actorId);
      if (trigger) {
        return { x: trigger.x, y: trigger.y - trigger.height / 2 - 0.35 };
      }
      return undefined;
    },
    speechBubblesForSnapshot(snapshot, options) {
      if (!isPlatformerState(snapshot.gameState)) return [];
      const level = findLevel(snapshot.gameState.levelId);
      if (!level) return [];
      const drawTick = options.visualTick ?? snapshot.tick;
      return activeEncounterBubbles(level, snapshot.gameState, drawTick, snapshot);
    },
    createClientPredictor: async () => (await import('./predictor')).createPlatformerPredictor(config),
    render(c, cam, snapshot, options) {
      const level = findLevel(snapshot?.gameState?.levelId) ?? start;
      harbour(c, cam, level.sky);
      if (!snapshot || !isPlatformerState(snapshot.gameState)) return;
      const state = snapshot.gameState;
      const open = areExitSwitchesActive(level, state.switches, snapshot.tick);
      const drawTick = options.visualTick ?? snapshot.tick;
      drawLevel(c, cam, level, state, drawTick, open);
      if (navDebugMode) drawNavDebug(c, cam, level, state, snapshot.tick, navDebugMode);
      drawTethers(c, cam, snapshot, state);
      drawRiders(c, cam, snapshot, state, level, atlas, options, drawTick);
      particles(c, cam, snapshot, drawTick);
      const goal = snapshot.match.finished ? 'Beacon reached · Crossing complete' : open ? level.goal.open : level.goal.locked;
      drawGoal(c, cam, goal, crossingReadout(snapshot.tick, state.finishedTick, options.localPlayerId));
      drawBossHud(c, cam, level, state);
    },
  };
}
