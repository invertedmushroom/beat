import { platformerFrameSampling } from './frameSampling';
import type { EngineSnapshot } from '../../engine/protocol';
import { SpriteAtlas } from '../../assets/spriteAtlas';
import { worldToViewport, type CameraState } from '../../render/camera';
import type { GameClientModule, GameRenderOptions } from '../types';
import { platformer, type PlatformerConfig } from './descriptor';
import { findLevel, levelById } from './levels';
import {
  areExitSwitchesActive,
  ferryX,
  isDoorOpen,
  type AnchorSpec,
  type PlatformerLevel,
  type Rect,
} from './levelSchema';
import { createArtwork, type PlatformerArt } from './render/artwork';
import { harbour } from './render/environment';
import { drawCrates, drawFerry, drawPickups } from './render/props';
import { drawBoss, drawBossHud } from './render/gatekeeper';
import { activeEncounterBubbles } from './encounters';
import { block, drawFixtures, drawMachinery } from './render/fixtures';
import { drawNpcsAndBolts } from './render/npcs';
import { npcTraversalProfile } from './npcs';
import { findTapNavPath, getPlatformerNavGraph, prepareLandingWalk, type NavEdgeAction } from './navGraph';
import { groundJumpForTap } from './airTap';
import { aimVector, hasFeather, hasSwift, TETHER_RANGE, THROW_SPEED } from './physics';
import { isPlatformerState, type PlatformerState } from './state';
import manifest from './rider.json' with { type: 'json' };

type Ctx = CanvasRenderingContext2D;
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

function drawLevel(art: PlatformerArt, c: Ctx, cam: CameraState, level: PlatformerLevel, state: PlatformerState, tick: number, open: boolean) {
  for (const r of level.solids) quay(c, cam, r);
  drawBreakables(c, cam, level.breakables, state);
  wayfinding(c, cam, level);
  drawMachinery(art, c, cam, level, state);
  drawAnchors(c, cam, level.anchors, tick);
  drawPickups(art, c, cam, level.pickups, state, tick);
  drawFixtures(art, c, cam, level, state, tick);
  for (const r of level.movingPlatforms) drawFerry(art, c, cam, { ...r, x: ferryX(r, tick, state.switches[r.startsWhen]) });
  drawCrates(art, c, cam, level.crates, state, tick);
  drawNpcsAndBolts(art, c, cam, level.npcs, state, tick);
  drawBoss(art, c, cam, level, state, tick);
  portal(c, cam, level.exit, open);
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
  const art = createArtwork();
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
      harbour(art, c, cam, level);
      if (!snapshot || !isPlatformerState(snapshot.gameState)) return;
      const state = snapshot.gameState;
      const open = areExitSwitchesActive(level, state.switches, snapshot.tick);
      const drawTick = options.visualTick ?? snapshot.tick;
      drawLevel(art, c, cam, level, state, drawTick, open);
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
