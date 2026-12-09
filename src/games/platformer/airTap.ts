import type { Vec2 } from '../../render/camera';
import type { AirTapWaypoint } from '../types';
import type { PlayerSnapshot } from '../../engine/protocol';
import { ferryX, isDoorOpen, type PlatformerLevel, type Rect } from './levelSchema';
import type { PlatformerState, RiderState } from './state';
import type { NavDestination, NavSpan, PlatformerNavGraph } from './navGraph';
import { FEATHER_JUMP_MULTIPLIER, RIDER_RADIUS, riderRunSpeed } from './riderKinematics';
import { riderSweepsRect } from './tapSurface';

export type GroundJump = {
  tickRate: number;
  boostUntil?: number;
  featherUntil?: number;
  obstacles: readonly Rect[];
};

export function groundJumpForTap(
  level: PlatformerLevel, state: PlatformerState, rider: PlayerSnapshot | undefined, motor: RiderState | undefined,
  tick: number, tickRate: number,
): GroundJump | undefined {
  if (!rider || !motor || motor.support || tick - motor.lastGroundTick > 2) return undefined;
  if (Math.abs(rider.vy) >= 0.05 || ['jump', 'fall'].includes(rider.anim?.clip ?? '')) return undefined;
  const crates = (level.crates ?? []).flatMap(spec => {
    const pose = state.crates?.[spec.id];
    return pose && !pose.heldBy && pose.respawnAt === undefined ? [{ ...spec, x: pose.x, y: pose.y }] : [];
  });
  const presses = level.presses.map(spec => ({ ...spec, y: state.presses?.[spec.id]?.y ?? spec.y }));
  return { tickRate, boostUntil: motor.boostUntil, featherUntil: motor.featherUntil, obstacles: [...crates, ...presses] };
}

function spanHeight(graph: PlatformerNavGraph, span: NavSpan, x: number): number {
  const first = graph.nodes[span.nodeIds[0]];
  const last = graph.nodes[span.nodeIds[span.nodeIds.length - 1]];
  if (first.x === last.x) return first.y;
  return first.y + (last.y - first.y) * (x - first.x) / (last.x - first.x);
}

function landsOnShelf(from: Vec2, to: Vec2, rect: Rect, halfW: number, halfH: number): boolean {
  const standY = rect.y - rect.height / 2 - halfH;
  if (to.y <= from.y || standY < from.y || standY > to.y) return false;
  const x = from.x + (to.x - from.x) * (standY - from.y) / (to.y - from.y);
  return Math.abs(x - rect.x) <= rect.width / 2 + halfW;
}

type ClearStep = (from: Vec2, to: Vec2, tick: number) => boolean;

function stepValidator(
  graph: PlatformerNavGraph, level: PlatformerLevel, switches: Readonly<Record<string, number>>,
  broken: Readonly<Record<string, number>> | undefined, obstacles: readonly Rect[],
): ClearStep {
  const { halfHeight } = graph.profile;
  const fixed = [...level.solids, ...level.bouncePads, ...level.hazards, ...obstacles,
    ...(level.breakables ?? []).filter(block => broken?.[block.id] === undefined)];
  return (from, to, tick) => {
    if (to.y < -level.worldBounds.height / 2 + halfHeight + 0.1 || Math.abs(to.x) > level.worldBounds.width / 2 - 0.36) return false;
    const hits = (rect: Rect) => riderSweepsRect(from, to, rect);
    if (fixed.some(hits) || level.doors.some(door => !isDoorOpen(door, level, switches, tick) && hits(door))) return false;
    if (level.oneWay.some(shelf => landsOnShelf(from, to, shelf, RIDER_RADIUS, halfHeight))) return false;
    return !level.movingPlatforms.some(deck => {
      const start = switches[deck.startsWhen];
      const x = ferryX(deck, tick, start);
      const relativeFrom = { x: from.x + x - ferryX(deck, tick - 1, start), y: from.y };
      return riderSweepsRect(relativeFrom, to, { ...deck, x });
    });
  };
}

type Trial = {
  graph: PlatformerNavGraph;
  launch: GroundJump;
  from: Vec2;
  target: Vec2;
  startTick: number;
  stride: number;
  clear: ClearStep;
};

function nextX(trial: Trial, x: number, goalX: number, tick: number): number {
  const moveX = Math.max(-1, Math.min(1, (goalX - x) / trial.stride));
  return x + moveX * riderRunSpeed(trial.launch.boostUntil, tick) / trial.launch.tickRate;
}

function reachesAirTarget(trial: Trial, start: Vec2, takeoffTick: number): boolean {
  const { launch, graph, target } = trial;
  const boost = (launch.featherUntil ?? -1) > takeoffTick ? FEATHER_JUMP_MULTIPLIER : 1;
  let vy = -graph.profile.jumpSpeed * boost;
  const gravity = graph.profile.gravity;
  const discriminant = vy * vy + 2 * gravity * (target.y - start.y);
  if (discriminant < 0) return false;
  const maxTime = (-vy + Math.sqrt(discriminant)) / gravity;
  if (Math.abs(target.x - start.x) > riderRunSpeed(launch.boostUntil, takeoffTick) * maxTime + 0.15) return false;
  let pos = start;
  // The target can be at most one body half-height below takeoff. Two seconds covers the full jump.
  for (let i = 0; i < 2 * launch.tickRate; i++) {
    const tick = takeoffTick + i;
    vy += graph.profile.gravity / launch.tickRate;
    const next = { x: nextX(trial, pos.x, target.x, tick), y: pos.y + vy / launch.tickRate };
    if (!trial.clear(pos, next, tick)) return false;
    if (vy > 0 && next.y >= target.y) {
      if (pos.y > target.y) return false;
      const fraction = (target.y - pos.y) / (next.y - pos.y);
      return Math.abs(pos.x + fraction * (next.x - pos.x) - target.x) <= 0.15;
    }
    pos = next;
  }
  return false;
}

function findTakeoff(trial: Trial, span: NavSpan, lipX: number): AirTapWaypoint[] {
  let pos = trial.from;
  for (let i = 1; i < 360; i++) {
    const tick = trial.startTick + i;
    if (reachesAirTarget(trial, pos, tick)) {
      return [{ ...trial.target, action: 'jumpToAir', takeoff: { x: pos.x, y: pos.y }, stride: trial.stride }];
    }
    if (Math.abs(lipX - pos.x) <= 0.06) break;
    const x = nextX(trial, pos.x, lipX, tick);
    const next = { x, y: spanHeight(trial.graph, span, x) };
    if (!trial.clear(pos, next, tick)) break;
    pos = next;
  }
  return [];
}

/** Undefined delegates to normal surface navigation. An empty route rejects a recognized but blocked air tap. */
export function planSidewaysAirTap(
  graph: PlatformerNavGraph, level: PlatformerLevel, from: Vec2, target: Vec2,
  floor: NavDestination | undefined, switches: Readonly<Record<string, number>>, tick: number,
  launch: GroundJump, broken?: Readonly<Record<string, number>>,
): AirTapWaypoint[] | undefined {
  if (target.y > from.y + graph.profile.halfHeight || (floor && floor.standY - target.y <= 1.25)) return undefined;
  const span = graph.spans.find(s => from.x >= s.minX && from.x <= s.maxX
    && Math.abs(from.y - spanHeight(graph, s, from.x)) <= 0.12);
  if (!span || graph.nodes[span.nodeIds[0]].bouncePad) return undefined;
  const dir = Math.sign(target.x - from.x);
  const lip = dir > 0 ? span.maxX : span.minX;
  if ((target.x - lip) * dir <= graph.profile.halfWidth) return undefined;
  const trial: Trial = { graph, from, target, launch, startTick: tick,
    stride: riderRunSpeed(launch.boostUntil, tick) / launch.tickRate,
    clear: stepValidator(graph, level, switches, broken, launch.obstacles) };
  // Keep the entire run-up supported, including riders already closer than one radius to the lip.
  const runUp = Math.max(0, (lip - from.x) * dir - RIDER_RADIUS);
  return findTakeoff(trial, span, from.x + dir * runUp);
}
