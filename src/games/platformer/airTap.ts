import type { Vec2 } from '../../render/camera';
import type { AirTapWaypoint, GameNavWaypoint, WalkWaypoint } from '../types';
import type { EngineSnapshot, PlayerSnapshot } from '../../engine/protocol';
import { ferryX, isDoorOpen, type PlatformerLevel, type Rect } from './levelSchema';
import { isPlatformerState, type PlatformerState, type RiderState } from './state';
import type { NavSpan, PlatformerNavGraph } from './navGraph';
import { FEATHER_JUMP_MULTIPLIER, RIDER_RADIUS, riderRunSpeed } from './riderKinematics';
import { isTapNearSurface, riderSweepsRect, type TapSurface } from './tapSurface';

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
  return riderMovementForTap(level, state, motor, tickRate);
}

function riderMovementForTap(level: PlatformerLevel, state: PlatformerState, motor: RiderState, tickRate: number): GroundJump {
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

function withinJumpRange(trial: Trial, start: Vec2, tick: number, vy: number): boolean {
  const gravity = trial.graph.profile.gravity;
  const discriminant = vy * vy + 2 * gravity * (trial.target.y - start.y);
  if (discriminant < 0) return false;
  const maxTime = (-vy + Math.sqrt(discriminant)) / gravity;
  return Math.abs(trial.target.x - start.x) <= riderRunSpeed(trial.launch.boostUntil, tick) * maxTime + 0.15;
}

function jumpVelocity(trial: Trial, tick: number): number {
  const feather = (trial.launch.featherUntil ?? -1) > tick ? FEATHER_JUMP_MULTIPLIER : 1;
  return -trial.graph.profile.jumpSpeed * feather;
}

function crossesTarget(trial: Trial, from: Vec2, to: Vec2, tick: number): boolean {
  if (from.y > trial.target.y) return false;
  const fraction = (trial.target.y - from.y) / (to.y - from.y);
  const crossing = { x: from.x + fraction * (to.x - from.x), y: trial.target.y };
  return Math.abs(crossing.x - trial.target.x) <= 0.15 && trial.clear(from, crossing, tick);
}

function arrivalTick(trial: Trial, start: Vec2, takeoffTick: number, steerAtY = Infinity): number | undefined {
  const { launch, graph, target } = trial;
  let vy = jumpVelocity(trial, takeoffTick);
  if (!withinJumpRange(trial, start, takeoffTick, vy)) return undefined;
  let pos = start;
  for (let i = 0; i < 2 * launch.tickRate; i++) {
    const tick = takeoffTick + i;
    vy += graph.profile.gravity / launch.tickRate;
    const x = pos.y <= steerAtY ? nextX(trial, pos.x, target.x, tick) : pos.x;
    const next = { x, y: pos.y + vy / launch.tickRate };
    if (vy > 0 && next.y >= target.y) return crossesTarget(trial, pos, next, tick) ? tick : undefined;
    if (!trial.clear(pos, next, tick)) return undefined;
    pos = next;
  }
  return undefined;
}

function findTakeoff(trial: Trial, span: NavSpan, lipX: number): AirTapWaypoint[] {
  let pos = trial.from;
  for (let i = 1; i < 360; i++) {
    const tick = trial.startTick + i;
    if (arrivalTick(trial, pos, tick) !== undefined) {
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

function ledgeSteeringHeights(jump: Trial): number[] {
  const tick = jump.startTick + 1;
  let vy = jumpVelocity(jump, tick);
  if (!withinJumpRange(jump, jump.from, tick, vy) || arrivalTick(jump, jump.from, tick) !== undefined) return [];
  const heights: number[] = [];
  let y = jump.from.y;
  while (y > jump.target.y) {
    vy += jump.graph.profile.gravity / jump.launch.tickRate;
    if (vy >= 0) return [];
    const nextY = y + vy / jump.launch.tickRate;
    // A height between samples triggers on the same rising tick despite small pose rounding.
    heights.push(Math.max(jump.target.y, (y + nextY) / 2));
    y = nextY;
  }
  // Prefer extra clearance, then try steering earlier if the remaining airtime is too short.
  return heights.reverse();
}

function clearWalkAfterLanding(trial: Pick<Trial, 'clear' | 'launch'>, landing: Vec2, target: Vec2, landingTick: number): boolean {
  let at = landing;
  // The follower confirms grounding for one input tick before starting its final walk.
  for (let i = 0; i < 110; i++) {
    if (Math.abs(target.x - at.x) <= 0.45) return true;
    const tick = landingTick + 2 + i;
    const speed = riderRunSpeed(trial.launch.boostUntil, tick);
    const next = { x: at.x + Math.sign(target.x - at.x) * speed / trial.launch.tickRate, y: at.y };
    if (!trial.clear(at, next, tick)) return false;
    at = next;
  }
  return false;
}

export function planWalkOnTouchdown(
  graph: PlatformerNavGraph, level: PlatformerLevel, goal: TapSurface,
  from: Pick<PlayerSnapshot, 'x' | 'y' | 'playerId'>, snapshot: EngineSnapshot, tickRate: number,
): WalkWaypoint | undefined {
  const state = snapshot.gameState;
  if (!isPlatformerState(state) || state.levelId !== level.id) return undefined;
  if (from.x < goal.span.minX || from.x > goal.span.maxX || Math.abs(from.y - goal.standY) >= 0.1) return undefined;
  const motor = state.riders.find(r => r.playerId === from.playerId);
  if (!motor || motor.support) return undefined;
  const launch = riderMovementForTap(level, state, motor, tickRate);
  const clear = stepValidator(graph, level, state.switches, state.broken, launch.obstacles);
  const standing = { x: from.x, y: goal.standY };
  if (!clearWalkAfterLanding({ launch, clear }, standing, goal.point, snapshot.tick)) return undefined;
  return { ...goal.point, action: 'walk' };
}

function ledgeLanding(trial: Trial, floor: TapSurface, level: PlatformerLevel): Vec2 | undefined {
  const solid = level.solids.find(rect => rect.id === floor.node.surfaceId);
  if (!solid || solid.angle) return undefined;
  const span = floor.span;
  if (trial.from.x >= span.minX && trial.from.x <= span.maxX) return undefined;
  // Keep the accepted crossing and the entire rider over the landing surface.
  const inset = RIDER_RADIUS + 0.15;
  if (span.maxX - span.minX < 2 * inset) return undefined;
  const x = trial.from.x < span.minX ? span.minX + inset : span.maxX - inset;
  return { x, y: floor.standY };
}

/** A flat solid ledge can block a diagonal ascent from beside its lip. */
function planLedgeJump(trial: Trial, floor: TapSurface, level: PlatformerLevel): GameNavWaypoint[] | undefined {
  const landing = ledgeLanding(trial, floor, level);
  if (!landing) return undefined;
  const jump = { ...trial, target: landing };
  for (const steerAtY of ledgeSteeringHeights(jump)) {
    const tick = arrivalTick(jump, trial.from, trial.startTick + 1, steerAtY);
    if (tick === undefined) continue;
    if (!clearWalkAfterLanding(trial, landing, floor.point, tick)) return undefined;
    return [{ ...landing, action: 'jumpToLedge', steerAtY, stride: trial.stride }, { ...floor.point, action: 'walk' }];
  }
  return undefined;
}

function planAirJump(trial: Trial, span: NavSpan): AirTapWaypoint[] | undefined {
  const { from, target } = trial;
  const dir = Math.sign(target.x - from.x);
  const lip = dir > 0 ? span.maxX : span.minX;
  if ((target.x - lip) * dir <= trial.graph.profile.halfWidth) return undefined;
  // Keep the entire run-up supported, including riders already closer than one radius to the lip.
  const runUp = Math.max(0, (lip - from.x) * dir - RIDER_RADIUS);
  return findTakeoff(trial, span, from.x + dir * runUp);
}

/** Undefined delegates to surface navigation. An empty route rejects a recognized but blocked air tap. */
export function planGroundJumpForTap(
  graph: PlatformerNavGraph, level: PlatformerLevel, from: Vec2, target: Vec2,
  floor: TapSurface | undefined, switches: Readonly<Record<string, number>>, tick: number,
  launch: GroundJump, broken?: Readonly<Record<string, number>>,
): GameNavWaypoint[] | undefined {
  if (target.y > from.y + graph.profile.halfHeight) return undefined;
  const surface = isTapNearSurface(floor, target) ? floor : undefined;
  if (surface && surface.standY >= from.y - 0.02) return undefined;
  const span = graph.spans.find(s => from.x >= s.minX && from.x <= s.maxX
    && Math.abs(from.y - spanHeight(graph, s, from.x)) <= 0.12);
  if (!span || graph.nodes[span.nodeIds[0]].bouncePad) return undefined;
  const trial: Trial = { graph, from, target, launch, startTick: tick,
    stride: riderRunSpeed(launch.boostUntil, tick) / launch.tickRate,
    clear: stepValidator(graph, level, switches, broken, launch.obstacles) };
  return surface ? planLedgeJump(trial, surface, level) : planAirJump(trial, span);
}
