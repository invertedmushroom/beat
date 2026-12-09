import type { Vec2 } from '../../render/camera';
import { ferryX, isDoorOpen, type DoorSpec, type Ferry, type PlatformerLevel, type Rect } from './levelSchema';
import { isTapNearSurface, projectTapToSurface } from './tapSurface';
import type { GameNavWaypoint, LandingWalkPlanner } from '../types';
import { planGroundJumpForTap, planWalkOnTouchdown, type GroundJump } from './airTap';
import { JUMP_SPEED, RIDER_GRAVITY, RUN_SPEED } from './riderKinematics';

export type NavEdgeAction = 'walk' | 'drop' | 'oneWayDrop' | 'jump' | 'doubleJump' | 'bouncePad';

export type NavWaypoint = {
  readonly x: number;
  readonly y: number;
  readonly action: NavEdgeAction;
};

export type NavNode = {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly surfaceId: string;
  readonly oneWay: boolean;
  readonly bouncePad: boolean;
  readonly leftEdge: boolean;
  readonly rightEdge: boolean;
};

export type NavEdge = {
  readonly to: number;
  readonly action: NavEdgeAction;
  readonly cost: number;
  readonly doorIds: readonly string[];
  readonly breakableIds: readonly string[];
};

export type NavSpan = {
  readonly surfaceId: string;
  readonly minX: number;
  readonly maxX: number;
  readonly nodeIds: readonly number[];
};

export type NavDestination = { node: NavNode; point: Vec2; standY: number };

export type TraversalProfile = {
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly runSpeed: number;
  readonly gravity: number;
  readonly jumpSpeed: number;
  readonly airJumpSpeed: number;
  readonly airJumps: number;
  readonly padJumpSpeed?: number;
};

export const RIDER_TRAVERSAL_PROFILE: TraversalProfile = {
  halfWidth: 0.3,
  halfHeight: 0.69,
  runSpeed: RUN_SPEED,
  gravity: RIDER_GRAVITY,
  jumpSpeed: JUMP_SPEED,
  airJumpSpeed: 9.4,
  airJumps: 1,
  padJumpSpeed: 16.0,
};

export type PlatformerNavGraph = {
  readonly level: PlatformerLevel;
  readonly profile: TraversalProfile;
  readonly nodes: readonly NavNode[];
  readonly spans: readonly NavSpan[];
  readonly edges: ReadonlyArray<readonly NavEdge[]>;
  readonly doorsById: ReadonlyMap<string, DoorSpec>;
};

export type NavSearchOptions = {
  allowDoubleJump?: boolean;
  broken?: Readonly<Record<string, number>>;
};

const FEATHER_JUMP_MAX_RISE = 4.6;

function standOffset(p: TraversalProfile): number {
  return p.halfHeight + 0.02;
}

function singleJumpMaxRise(p: TraversalProfile): number {
  // Match discrete 30 Hz Euler integration peak with safety margin.
  return Math.max(0.2, (p.jumpSpeed * p.jumpSpeed) / (2 * p.gravity) - p.jumpSpeed / 60 - 0.11);
}

function doubleJumpMaxRise(p: TraversalProfile): number {
  if (p.airJumps <= 0) return singleJumpMaxRise(p);
  const airRise = Math.max(0, (p.airJumpSpeed * p.airJumpSpeed) / (2 * p.gravity) - p.airJumpSpeed / 60 - 0.04);
  return singleJumpMaxRise(p) + airRise;
}

function padMaxRise(p: TraversalProfile): number {
  const padVy = p.padJumpSpeed ?? 16.0;
  return Math.max(0.5, (padVy * padVy) / (2 * p.gravity) - 0.15);
}

function profileKey(p: TraversalProfile): string {
  return `${p.halfWidth}|${p.halfHeight}|${p.runSpeed}|${p.gravity}|${p.jumpSpeed}|${p.airJumpSpeed}|${p.airJumps}|${p.padJumpSpeed ?? 16}`;
}

const graphCache = new WeakMap<PlatformerLevel, Map<string, PlatformerNavGraph>>();
const tapGraphCache = new WeakMap<PlatformerLevel, PlatformerNavGraph>();

export type TapNavOptions = {
  feather?: boolean;
  broken?: Readonly<Record<string, number>>;
  groundJump?: GroundJump;
};

export function findTapNavPath(
  level: PlatformerLevel,
  from: Vec2,
  to: Vec2,
  switches: Readonly<Record<string, number>>,
  tick: number,
  options: TapNavOptions = {},
): GameNavWaypoint[] | undefined {
  // A tap on water aims for the water itself, even if a ledge is the nearest graph node.
  if (tapsHazard(level, to)) return [{ ...to, action: 'drop' }];

  const graph = getTapGraph(level);
  const movingRoute = findMovingPlatformPath(graph, from, to, switches, tick, options.broken);
  if (movingRoute?.length) return movingRoute;
  const surface = projectTapToSurface(graph, level, to, switches, tick, options.broken);
  if (movingRoute === undefined && options.groundJump) {
    const jump = planGroundJumpForTap(graph, level, from, to, surface, switches, tick, options.groundJump, options.broken);
    if (jump) return jump.length ? jump : undefined;
  }
  return findTapSurfacePath(graph, from, to, surface, switches, tick, options);
}

function tapsHazard(level: PlatformerLevel, to: Vec2): boolean {
  return level.hazards.some(h => Math.abs(to.x - h.x) <= h.width / 2 && Math.abs(to.y - h.y) <= h.height / 2);
}

export function prepareLandingWalk(
  level: PlatformerLevel, landing: Vec2, tap: Vec2, switches: Readonly<Record<string, number>>,
  tick: number, tickRate: number, broken?: Readonly<Record<string, number>>,
): LandingWalkPlanner | undefined {
  const graph = getTapGraph(level);
  if (tapsHazard(level, tap) || level.movingPlatforms.some(deck =>
    tapsDeck(tap, deck, ferryX(deck, tick, switches[deck.startsWhen]), standOffset(graph.profile)))) return undefined;
  const goal = projectTapToSurface(graph, level, tap, switches, tick, broken);
  if (!isTapNearSurface(goal, tap)) return undefined;
  const start = projectTapToSurface(graph, level, landing, switches, tick, broken);
  if (start?.span !== goal.span || Math.abs(start.standY - landing.y) >= 0.1) return undefined;
  return (from, snapshot) => planWalkOnTouchdown(graph, level, goal, from, snapshot, tickRate);
}

function getTapGraph(level: PlatformerLevel): PlatformerNavGraph {
  const cached = tapGraphCache.get(level);
  if (cached) return cached;
  // Hazard sensors still act in the simulation. Only NPCs treat them as graph obstacles.
  const graph = level.hazards.length ? buildPlatformerNavGraph({ ...level, hazards: [] }) : getPlatformerNavGraph(level);
  tapGraphCache.set(level, graph);
  return graph;
}

function findTapSurfacePath(
  graph: PlatformerNavGraph, from: Vec2, to: Vec2, surface: NavDestination | undefined,
  switches: Readonly<Record<string, number>>, tick: number, options: TapNavOptions,
): NavWaypoint[] | undefined {
  const goal = surface ?? nearestGoal(graph, to);
  if (!goal) return undefined;
  const planned = findPathToGoal(graph, from, goal, switches, tick, { broken: options.broken });
  if (planned) return planned;
  // Static floor nodes don't include dynamic elevations (crates, stunned NPCs, ferries) or feather extra air jumps.
  // Check whether a direct ballistic jump / double-jump from the rider's live `from` reaches a node leading to `to`.
  return findDynamicLaunchPath(graph, from, goal, switches, tick, Boolean(options.feather), options.broken);
}

export function getPlatformerNavGraph(
  level: PlatformerLevel,
  profile: TraversalProfile = RIDER_TRAVERSAL_PROFILE,
): PlatformerNavGraph {
  let byProfile = graphCache.get(level);
  if (!byProfile) {
    byProfile = new Map();
    graphCache.set(level, byProfile);
  }
  const key = profileKey(profile);
  const cached = byProfile.get(key);
  if (cached) return cached;
  const built = buildPlatformerNavGraph(level, profile);
  byProfile.set(key, built);
  return built;
}

export function buildPlatformerNavGraph(
  level: PlatformerLevel,
  profile: TraversalProfile = RIDER_TRAVERSAL_PROFILE,
): PlatformerNavGraph {
  const nodes: NavNode[] = [];
  const doorsById = new Map(level.doors.map(d => [d.id, d]));
  const standOff = standOffset(profile);
  const maxSingleRise = singleJumpMaxRise(profile);
  const maxDoubleRise = doubleJumpMaxRise(profile);
  const maxPadRise = padMaxRise(profile);
  const doubleVy = profile.jumpSpeed + profile.airJumpSpeed * 0.72;

  const spans: NavSpan[] = [];

  const addHorizontalSurface = (rect: Rect, oneWay: boolean, bouncePad: boolean) => {
    const topY = rect.y - rect.height / 2;
    const rawMin = rect.x - rect.width / 2;
    const rawMax = rect.x + rect.width / 2;
    const standY = topY - standOff;
    // Skip ceiling/roof tops that sit outside the playable world bounds.
    if (standY < -level.worldBounds.height / 2 + profile.halfHeight || standY > level.worldBounds.height / 2 - profile.halfHeight) {
      return;
    }
    // Split span around any solid walls resting on or intersecting the standing corridor.
    const freeIntervals = subtractSolidObstructions(rawMin, rawMax, standY, rect.id, level.solids, profile);
    for (const [minX, maxX] of freeIntervals) {
      if (maxX - minX < 0.45) continue;
      const xs = collectSampleXs(minX, maxX, standY, level, bouncePad);
      const nodeIds: number[] = [];
      for (let i = 0; i < xs.length; i++) {
        const x = xs[i];
        if (hitsAnySolid(x, standY, level.solids, profile, rect.id) || inAnyHazard(x, standY, level.hazards, profile)) continue;
        const id = nodes.length;
        nodes.push({
          id,
          x,
          y: standY,
          surfaceId: rect.id,
          oneWay,
          bouncePad,
          leftEdge: i === 0 && minX <= rawMin + 0.15,
          rightEdge: i === xs.length - 1 && maxX >= rawMax - 0.15,
        });
        nodeIds.push(id);
      }
      if (nodeIds.length) {
        spans.push({ surfaceId: rect.id, minX, maxX, nodeIds });
      }
    }
  };

  for (const solid of level.solids) {
    if ((solid.angle ?? 0) === 0) {
      addHorizontalSurface(solid, false, false);
    } else {
      // Sample sloped ramps along their upper surface so A* can walk smoothly up ramps.
      const angle = solid.angle ?? 0;
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      const steps = Math.max(2, Math.ceil(solid.width / 2.2));
      const rampIds: number[] = [];
      for (let i = 0; i <= steps; i++) {
        const localX = -solid.width / 2 + (solid.width * i) / steps;
        const localY = -solid.height / 2;
        const wx = solid.x + localX * cos - localY * sin;
        const wy = solid.y + localX * sin + localY * cos - standOff;
        if (hitsAnySolid(wx, wy, level.solids, profile, solid.id) || inAnyHazard(wx, wy, level.hazards, profile)) continue;
        const id = nodes.length;
        nodes.push({
          id,
          x: wx,
          y: wy,
          surfaceId: solid.id,
          oneWay: false,
          bouncePad: false,
          leftEdge: i === 0,
          rightEdge: i === steps,
        });
        rampIds.push(id);
      }
      if (rampIds.length) {
        spans.push({
          surfaceId: solid.id,
          minX: Math.min(...rampIds.map(id => nodes[id].x)),
          maxX: Math.max(...rampIds.map(id => nodes[id].x)),
          nodeIds: rampIds,
        });
      }
    }
  }
  for (const ledge of level.oneWay) addHorizontalSurface(ledge, true, false);
  for (const pad of level.bouncePads) addHorizontalSurface(pad, false, true);

  const breakables = level.breakables ?? [];
  const edges: NavEdge[][] = nodes.map(() => []);
  const addEdge = (
    from: number,
    to: number,
    action: NavEdgeAction,
    cost: number,
    doorIds: readonly string[],
    breakableIds: readonly string[],
  ) => {
    if (from === to) return;
    const list = edges[from];
    const existing = list.findIndex(e => e.to === to);
    if (existing >= 0) {
      if (cost < list[existing].cost) list[existing] = { to, action, cost, doorIds, breakableIds };
      return;
    }
    list.push({ to, action, cost, doorIds, breakableIds });
  };

  // 1. Walk edges along each span.
  for (const span of spans) {
    for (let i = 0; i + 1 < span.nodeIds.length; i++) {
      const a = nodes[span.nodeIds[i]];
      const b = nodes[span.nodeIds[i + 1]];
      if (!corridorClear(a, b, level, profile, span.surfaceId)) continue;
      const dist = Math.hypot(b.x - a.x, b.y - a.y);
      const doorIds = crossedRects(a, b, level.doors, profile);
      const breakableIds = crossedRects(a, b, breakables, profile);
      addEdge(a.id, b.id, 'walk', dist, doorIds, breakableIds);
      addEdge(b.id, a.id, 'walk', dist, doorIds, breakableIds);
    }
  }

  const spanByNode = new Map<number, NavSpan>();
  for (const span of spans) {
    for (const id of span.nodeIds) spanByNode.set(id, span);
  }

  // 2. Cross-surface links (Pass A): flush walk/ramp connections, one-way drops, edge drops, and bounce pads.
  for (const a of nodes) {
    const spanA = spanByNode.get(a.id);
    for (const b of nodes) {
      if (a.id === b.id || a.surfaceId === b.surfaceId) continue;
      const dx = b.x - a.x;
      const absDx = Math.abs(dx);
      const dy = b.y - a.y; // positive = b is lower, negative = b is higher

      // 2a. Seamless walk / step-up / ramp / bounce-pad handoff across adjacent surfaces.
      const maxWalkHandoff = a.bouncePad || b.bouncePad ? 2.25 : 1.8;
      if (absDx <= maxWalkHandoff && Math.abs(dy) <= 0.45 && corridorClear(a, b, level, profile)) {
        const doorIds = crossedRects(a, b, level.doors, profile);
        const breakableIds = crossedRects(a, b, breakables, profile);
        addEdge(a.id, b.id, 'walk', Math.hypot(dx, dy) + 0.1, doorIds, breakableIds);
        continue;
      }

      // 2b. One-way drop straight through a one-way ledge onto the next lower platform.
      if (
        a.oneWay
        && dy > 0.4
        && dy <= 9.0
        && absDx <= 1.8
        && corridorClear(a, b, level, profile)
        && !interveningOneWayInFall(a, b, level.oneWay, a.surfaceId, b.surfaceId, profile)
        && (b.bouncePad || !landsOnBouncePad(b.x, b.y, level.bouncePads, profile))
      ) {
        const doorIds = crossedRects(a, b, level.doors, profile);
        const breakableIds = crossedRects(a, b, breakables, profile);
        addEdge(a.id, b.id, 'oneWayDrop', Math.hypot(dx, dy) + 0.5, doorIds, breakableIds);
        continue;
      }

      // 2c. Edge drop off a platform onto a lower platform.
      const steppingOffLeft = a.leftEdge && dx < -0.2;
      const steppingOffRight = a.rightEdge && dx > 0.2;
      const maxDropDx = Math.min(4.0, profile.runSpeed * Math.sqrt((2 * Math.max(0.35, dy)) / profile.gravity) * 0.9 + 0.45);
      if ((steppingOffLeft || steppingOffRight) && dy > 0.35 && dy <= 10.0 && absDx <= maxDropDx) {
        // Walk horizontally off the lip before curving downward so the drop arc doesn't self-clip the starting ledge corner.
        const edgeX = steppingOffLeft
          ? (spanA ? spanA.minX - profile.halfWidth - 0.06 : a.x)
          : (spanA ? spanA.maxX + profile.halfWidth + 0.06 : a.x);
        // Require the drop target to clear the starting ledge lip so actors walking toward `b.x` actually fall off.
        const clearsLip = steppingOffLeft ? b.x <= edgeX : b.x >= edgeX;
        const dropStart = { x: edgeX, y: a.y };
        const arcPoints = sampleDropArc(dropStart, b);
        if (
          clearsLip
          && corridorClear(a, dropStart, level, profile, a.surfaceId)
          && arcClearOfSolids(arcPoints, level.solids, level.hazards, profile)
          && !arcBlockedByOneWayDescent(arcPoints, a.y, level.oneWay, b.surfaceId, profile)
          && (b.bouncePad || !landsOnBouncePad(b.x, b.y, level.bouncePads, profile))
        ) {
          const allPts = [a, dropStart, ...arcPoints, b];
          const doorIds = arcCrossedRects(allPts, level.doors, profile);
          const breakableIds = arcCrossedRects(allPts, breakables, profile);
          addEdge(a.id, b.id, 'drop', Math.hypot(dx, dy) + 0.6, doorIds, breakableIds);
          continue;
        }
      }

      // 2d. Bounce-pad launch to elevated platforms.
      const padVy = profile.padJumpSpeed ?? 16.0;
      const padReach = maxHorizontalReach(padVy, dy, profile) / 0.82 + profile.halfWidth + 0.45;
      if (a.bouncePad && dy < -0.5 && -dy <= maxPadRise && absDx <= Math.min(6.5, padReach)) {
        const peakY = Math.min(a.y, b.y) - 0.55;
        const arcPoints = sampleJumpArc(a, b, peakY);
        if (arcClearOfSolids(arcPoints, level.solids, level.hazards, profile)) {
          const doorIds = arcCrossedRects(arcPoints, level.doors, profile);
          const breakableIds = arcCrossedRects(arcPoints, breakables, profile);
          addEdge(a.id, b.id, 'bouncePad', Math.hypot(dx, dy) + 0.8, doorIds, breakableIds);
          continue;
        }
      }
    }
  }

  // 2. Cross-surface links (Pass B): upward/level jumps and double-jumps, plus gap-clearing downward jumps only when no safe edge drop exists.
  for (const a of nodes) {
    // Bounce pads auto-launch at padJumpSpeed; never emit ordinary jump/doubleJump edges out of them.
    if (a.bouncePad) continue;
    const spanA = spanByNode.get(a.id);
    for (const b of nodes) {
      if (a.id === b.id || a.surfaceId === b.surfaceId) continue;
      if (edges[a.id].some(e => e.to === b.id)) continue;
      const dx = b.x - a.x;
      const absDx = Math.abs(dx);
      const dy = b.y - a.y; // positive = b is lower, negative = b is higher

      // Never generate a downward jump/doubleJump landing underneath the starting platform's own footprint.
      const blockedByOwnFloor = dy > 0.35 && spanA !== undefined
        && b.x >= spanA.minX - profile.halfWidth && b.x <= spanA.maxX + profile.halfWidth;
      if (blockedByOwnFloor) continue;

      // Prefer clean edge drops / one-way drops whenever descending to a lower platform;
      // allow a downward jump from a platform edge only toward a lower surface that cannot be reached by dropping from this node.
      if (dy > 0.35) {
        const steppingOffLeft = a.leftEdge && dx < -0.2;
        const steppingOffRight = a.rightEdge && dx > 0.2;
        if (!steppingOffLeft && !steppingOffRight) continue;
        const canDropToSurface = edges[a.id].some(
          e => (e.action === 'drop' || e.action === 'oneWayDrop') && nodes[e.to].surfaceId === b.surfaceId,
        );
        if (canDropToSurface) continue;
      }

      // 2e. Single jump (validated by ballistic reach + ceiling-clearance arc sampling!).
      const rise = -dy;
      const trueSingleRise = (profile.jumpSpeed * profile.jumpSpeed) / (2 * profile.gravity) - profile.jumpSpeed / 60;
      if (
        rise <= maxSingleRise
        && absDx <= maxHorizontalReach(profile.jumpSpeed, dy, profile)
        && (b.bouncePad || !landsOnBouncePad(b.x, b.y, level.bouncePads, profile))
      ) {
        const peakY = Math.min(a.y - trueSingleRise, Math.min(a.y, b.y) - 0.45);
        const apexBias = dy > 0.35
          ? Math.max(0.5, Math.min(0.86, (profile.runSpeed * (profile.jumpSpeed / profile.gravity)) / Math.max(0.25, absDx)))
          : 0.5;
        const arcPoints = sampleJumpArc(a, b, peakY, apexBias);
        if (arcClearOfSolids(arcPoints, level.solids, level.hazards, profile) && !arcBlockedByOneWayDescent(arcPoints, peakY, level.oneWay, b.surfaceId, profile)) {
          const doorIds = arcCrossedRects(arcPoints, level.doors, profile);
          const breakableIds = arcCrossedRects(arcPoints, breakables, profile);
          addEdge(a.id, b.id, 'jump', Math.hypot(dx, dy) + 1.15, doorIds, breakableIds);
          continue;
        }
      }

      // 2f. Double jump (higher cost so A* prefers walking/single-jumping whenever possible).
      if (
        profile.airJumps > 0
        && rise <= maxDoubleRise
        && absDx <= maxHorizontalReach(doubleVy, dy, profile)
        && (b.bouncePad || !landsOnBouncePad(b.x, b.y, level.bouncePads, profile))
      ) {
        const peakY = Math.min(a.y - trueSingleRise, Math.min(a.y, b.y) - 0.48);
        let arcPoints = sampleJumpArc(a, b, peakY);
        let clear = arcClearOfSolids(arcPoints, level.solids, level.hazards, profile)
          && !arcBlockedByOneWayDescent(arcPoints, peakY, level.oneWay, b.surfaceId, profile);
        // When climbing out from under an overhang via double-jump, the rider jumps horizontally out into
        // the shaft before firing the second jump upward (late-apex Bezier).
        if (!clear && dy < -0.5 && absDx >= 1.5) {
          arcPoints = sampleJumpArc(a, b, peakY, 0.72);
          clear = arcClearOfSolids(arcPoints, level.solids, level.hazards, profile)
            && !arcBlockedByOneWayDescent(arcPoints, peakY, level.oneWay, b.surfaceId, profile);
        }
        if (clear) {
          const doorIds = arcCrossedRects(arcPoints, level.doors, profile);
          const breakableIds = arcCrossedRects(arcPoints, breakables, profile);
          addEdge(a.id, b.id, 'doubleJump', Math.hypot(dx, dy) + 2.4, doorIds, breakableIds);
        }
      }
    }
  }

  return { level, profile, nodes, spans, edges, doorsById };
}

function nearestGoal(graph: PlatformerNavGraph, point: Vec2): NavDestination | undefined {
  const id = nearestNodeId(graph.nodes, point, false);
  if (id === undefined) return undefined;
  const node = graph.nodes[id];
  return { node, point, standY: node.y };
}

/**
 * Deterministic A* search over the platformer Link-Graph with live dynamic door gating.
 * Returns an ordered list of waypoints (excluding the starting node) or `undefined` if unreachable.
 */
export function findNavPath(
  graph: PlatformerNavGraph,
  from: Vec2,
  to: Vec2,
  switches: Readonly<Record<string, number>>,
  tick: number,
  options: NavSearchOptions = {},
): NavWaypoint[] | undefined {
  const goal = nearestGoal(graph, to);
  return goal && findPathToGoal(graph, from, goal, switches, tick, options);
}

function findPathToGoal(
  graph: PlatformerNavGraph, from: Vec2, destination: NavDestination,
  switches: Readonly<Record<string, number>>, tick: number, options: NavSearchOptions,
): NavWaypoint[] | undefined {
  const startId = nearestNodeId(graph.nodes, from, true);
  if (startId === undefined) return undefined;

  const broken = options.broken;
  const { node: goal, point: to } = destination;
  if (startId === goal.id) return walkOnGoalNode(graph, from, destination, switches, tick, broken);

  const path = searchEdges(graph, startId, goal, edge =>
    (edge.action !== 'doubleJump' || options.allowDoubleJump !== false)
    && edgeBlockersClear(edge.doorIds, edge.breakableIds, graph, switches, tick, broken));
  if (!path) return undefined;
  const start = graph.nodes[startId];
  if (needsLaunchApproach(path[0].action, from, start) && walkSegmentClear(graph, from, start, switches, tick, broken)) {
    path.unshift({ x: start.x, y: start.y, action: 'walk' });
  }
  if (Math.hypot(to.x - goal.x, to.y - goal.y) > 0.25) {
    const target = finalWalkTarget(graph, goal, destination, switches, tick, broken);
    if (target) path.push(target);
  }
  return path;
}

function walkOnGoalNode(
  graph: PlatformerNavGraph, from: Vec2, destination: NavDestination,
  switches: Readonly<Record<string, number>>, tick: number, broken?: Readonly<Record<string, number>>,
): NavWaypoint[] | undefined {
  const target = finalWalkTarget(graph, from, destination, switches, tick, broken);
  if (target) return [target];
  // A loose tap above this node can initiate a jump if the rider has a clear run-up.
  const { point, node } = destination;
  if (point.y >= node.y - 1.25 || Math.abs(point.x - node.x) > 5) return undefined;
  if (!walkSegmentClear(graph, from, { x: point.x, y: node.y }, switches, tick, broken)) return undefined;
  return [{ x: node.x, y: node.y, action: 'walk' }];
}

/** Walk to a takeoff node before launching. Drops can continue forwards past the inset node. */
function needsLaunchApproach(action: NavEdgeAction, from: Vec2, start: NavNode): boolean {
  return action !== 'walk' && action !== 'drop'
    && Math.abs(from.x - start.x) > 0.22 && Math.abs(from.y - start.y) <= 0.35;
}

function popLowestScore(open: number[], scores: Float64Array): number {
  let best = 0;
  for (let i = 1; i < open.length; i++) {
    const a = open[i];
    const b = open[best];
    if (scores[a] < scores[b] || (scores[a] === scores[b] && a < b)) best = i;
  }
  const node = open[best];
  open[best] = open[open.length - 1];
  open.pop();
  return node;
}

function searchEdges(
  graph: PlatformerNavGraph, startId: number, goal: NavNode, traversable: (edge: NavEdge) => boolean,
): NavWaypoint[] | undefined {
  const n = graph.nodes.length;
  const gScore = new Float64Array(n).fill(Infinity);
  const fScore = new Float64Array(n).fill(Infinity);
  const cameFrom = new Int32Array(n).fill(-1);
  const viaAction: (NavEdgeAction | undefined)[] = new Array(n);
  const closed = new Uint8Array(n);
  const open: number[] = [startId];

  gScore[startId] = 0;
  fScore[startId] = Math.hypot(goal.x - graph.nodes[startId].x, goal.y - graph.nodes[startId].y);

  while (open.length > 0) {
    const current = popLowestScore(open, fScore);
    if (current === goal.id) {
      const path: NavWaypoint[] = [];
      for (let cursor = current; cursor !== startId; cursor = cameFrom[cursor]) {
        const node = graph.nodes[cursor];
        path.push({ x: node.x, y: node.y, action: viaAction[cursor]! });
      }
      return path.reverse();
    }

    closed[current] = 1;

    for (const edge of graph.edges[current]) {
      if (closed[edge.to] || !traversable(edge)) continue;

      const tentativeG = gScore[current] + edge.cost;
      if (tentativeG < gScore[edge.to]) {
        cameFrom[edge.to] = current;
        viaAction[edge.to] = edge.action;
        gScore[edge.to] = tentativeG;
        const nextNode = graph.nodes[edge.to];
        fScore[edge.to] = tentativeG + Math.hypot(goal.x - nextNode.x, goal.y - nextNode.y);
        if (!open.includes(edge.to)) open.push(edge.to);
      }
    }
  }

  return undefined;
}

function finalWalkTarget(
  graph: PlatformerNavGraph,
  from: Vec2,
  destination: NavDestination,
  switches: Readonly<Record<string, number>>,
  tick: number,
  broken?: Readonly<Record<string, number>>,
): NavWaypoint | undefined {
  const { point: to, node: goal, standY } = destination;
  if (Math.abs(to.y - standY) > 1.25 || Math.abs(to.x - goal.x) > 2.4) return undefined;
  const target = { x: to.x, y: standY, action: 'walk' } as const;
  return walkSegmentClear(graph, from, target, switches, tick, broken) ? target : undefined;
}

function walkSegmentClear(
  graph: PlatformerNavGraph, from: Vec2, to: Vec2, switches: Readonly<Record<string, number>>,
  tick: number, broken?: Readonly<Record<string, number>>,
): boolean {
  if (!corridorClear(from, to, graph.level, graph.profile)) return false;
  const doorIds = crossedRects(from, to, graph.level.doors, graph.profile);
  const breakableIds = crossedRects(from, to, graph.level.breakables ?? [], graph.profile);
  return edgeBlockersClear(doorIds, breakableIds, graph, switches, tick, broken);
}

function tapsDeck(to: Vec2, platform: Ferry, fx: number, standOff: number): boolean {
  const deckY = platform.y - platform.height / 2 - standOff;
  const deckBottom = platform.y + platform.height / 2;
  return Math.abs(to.x - fx) <= platform.width / 2 + 0.5 && to.y >= deckY - 1.6 && to.y <= deckBottom + 0.7;
}

function findMovingPlatformPath(
  graph: PlatformerNavGraph,
  from: Vec2,
  to: Vec2,
  switches: Readonly<Record<string, number>>,
  tick: number,
  broken?: Readonly<Record<string, number>>,
): NavWaypoint[] | undefined {
  const { level, profile } = graph;
  if (!level.movingPlatforms.length) return undefined;
  const standOff = standOffset(profile);
  const maxSingleRise = singleJumpMaxRise(profile);
  const breakables = level.breakables ?? [];

  let tappedDeck = false;
  for (const platform of level.movingPlatforms) {
    const fx = ferryX(platform, tick, switches[platform.startsWhen]);
    const halfW = platform.width / 2;
    const deckTop = platform.y - platform.height / 2;
    const deckY = deckTop - standOff;
    if (!tapsDeck(to, platform, fx, standOff)) continue;
    tappedDeck = true;

    const inset = Math.min(0.4, halfW * 0.35);
    const deckX = Math.max(fx - halfW + inset, Math.min(fx + halfW - inset, to.x));
    const dest = { x: deckX, y: deckY };

    // 1. Already standing on this moving platform: walk straight across the deck.
    if (Math.abs(from.x - fx) <= halfW + 0.35 && Math.abs(from.y - deckY) <= 0.65) {
      if (
        corridorClear(from, dest, level, profile)
        && edgeBlockersClear(
          crossedRects(from, dest, level.doors, profile),
          crossedRects(from, dest, breakables, profile),
          graph,
          switches,
          tick,
          broken,
        )
      ) {
        return [{ x: deckX, y: deckY, action: 'walk' }];
      }
    }

    // 2. Route through the static graph to the best reachable dock or jump node adjacent to the live deck.
    let bestPath: NavWaypoint[] | undefined;
    let bestCost = Infinity;

    for (const node of graph.nodes) {
      const entryX = Math.max(fx - halfW + inset, Math.min(fx + halfW - inset, node.x));
      const entry = { x: entryX, y: deckY };
      const gapToDeck = Math.max(0, Math.abs(node.x - fx) - halfW);
      const dx = entry.x - node.x;
      const absDx = Math.abs(dx);
      const dy = deckY - node.y;

      let transferAction: NavEdgeAction | undefined;
      let transferCost = 0;

      if (Math.abs(dy) <= 0.55 && gapToDeck <= 1.15 && corridorClear(node, entry, level, profile)) {
        const doorIds = crossedRects(node, entry, level.doors, profile);
        const breakableIds = crossedRects(node, entry, breakables, profile);
        if (edgeBlockersClear(doorIds, breakableIds, graph, switches, tick, broken)) {
          transferAction = 'walk';
          transferCost = Math.hypot(dx, dy);
        }
      } else if (-dy <= maxSingleRise && absDx <= maxHorizontalReach(profile.jumpSpeed, dy, profile)) {
        const peakY = Math.min(node.y, deckY) - Math.max(0.45, Math.min(1.0, (maxSingleRise - Math.max(0, -dy)) * 0.45 + 0.35));
        const arcPoints = sampleJumpArc(node, entry, peakY);
        if (
          arcClearOfSolids(arcPoints, level.solids, level.hazards, profile)
          && edgeBlockersClear(
            arcCrossedRects(arcPoints, level.doors, profile),
            arcCrossedRects(arcPoints, breakables, profile),
            graph,
            switches,
            tick,
            broken,
          )
        ) {
          transferAction = 'jump';
          transferCost = Math.hypot(dx, dy) + 1.15;
        }
      }
      if (!transferAction) continue;

      const prefix = findNavPath(graph, from, node, switches, tick, { broken });
      if (!prefix) continue;

      const path: NavWaypoint[] = [...prefix];
      const last = path[path.length - 1];
      if (transferAction === 'walk' && last && Math.hypot(last.x - node.x, last.y - node.y) < 0.25 && last.action === 'walk') {
        path.pop();
      }
      if (transferAction === 'walk') {
        if (
          corridorClear(node, dest, level, profile)
          && edgeBlockersClear(
            crossedRects(node, dest, level.doors, profile),
            crossedRects(node, dest, breakables, profile),
            graph,
            switches,
            tick,
            broken,
          )
        ) {
          path.push({ x: deckX, y: deckY, action: 'walk' });
        } else {
          path.push({ x: entry.x, y: entry.y, action: 'walk' });
          if (Math.abs(deckX - entry.x) > 0.25) path.push({ x: deckX, y: deckY, action: 'walk' });
        }
      } else {
        path.push({ x: entry.x, y: entry.y, action: transferAction });
        if (Math.abs(deckX - entry.x) > 0.25) path.push({ x: deckX, y: deckY, action: 'walk' });
      }

      const totalCost = pathLength(from, prefix) + transferCost + Math.abs(deckX - entry.x);
      if (totalCost < bestCost) {
        bestCost = totalCost;
        bestPath = path;
      }
    }

    if (bestPath) return bestPath;
  }

  return tappedDeck ? [] : undefined;
}

function pathLength(from: Vec2, path: readonly NavWaypoint[]): number {
  let len = 0;
  let prev = from;
  for (const wp of path) {
    len += Math.hypot(wp.x - prev.x, wp.y - prev.y);
    prev = wp;
  }
  return len;
}

function findDynamicLaunchPath(
  graph: PlatformerNavGraph,
  from: Vec2,
  goal: NavDestination,
  switches: Readonly<Record<string, number>>,
  tick: number,
  feather: boolean,
  broken?: Readonly<Record<string, number>>,
): NavWaypoint[] | undefined {
  const p = graph.profile;
  const maxSingleRise = singleJumpMaxRise(p);
  const maxRise = feather ? FEATHER_JUMP_MAX_RISE : doubleJumpMaxRise(p);
  const doubleVy = feather ? p.jumpSpeed + p.airJumpSpeed * 1.35 : p.jumpSpeed + p.airJumpSpeed * 0.72;

  let bestPath: NavWaypoint[] | undefined;
  let bestCost = Infinity;

  for (const node of graph.nodes) {
    const dx = node.x - from.x;
    const absDx = Math.abs(dx);
    const dy = node.y - from.y; // negative = node is higher
    const rise = -dy;
    if (rise <= 0.35 || rise > maxRise) continue;

    let action: NavEdgeAction | undefined;
    let peakY = 0;
    if (rise <= maxSingleRise && absDx <= maxHorizontalReach(p.jumpSpeed, dy, p)) {
      action = 'jump';
      peakY = Math.min(from.y, node.y) - Math.max(0.45, Math.min(1.0, (maxSingleRise - rise) * 0.45 + 0.35));
    } else if (p.airJumps > 0 && absDx <= maxHorizontalReach(doubleVy, dy, p)) {
      action = 'doubleJump';
      peakY = Math.min(from.y, node.y) - 0.48;
    }
    if (!action) continue;

    const arcPoints = sampleJumpArc(from, node, peakY);
    if (!arcClearOfSolids(arcPoints, graph.level.solids, graph.level.hazards, p)) continue;
    if (arcBlockedByOneWayDescent(arcPoints, peakY, graph.level.oneWay, node.surfaceId, p)) continue;
    const doorIds = arcCrossedRects(arcPoints, graph.level.doors, p);
    const breakableIds = arcCrossedRects(arcPoints, graph.level.breakables ?? [], p);
    if (!edgeBlockersClear(doorIds, breakableIds, graph, switches, tick, broken)) continue;

    let tail: NavWaypoint[] | undefined;
    if (node.id === goal.node.id) {
      const finalStep = finalWalkTarget(graph, node, goal, switches, tick, broken);
      tail = finalStep && Math.hypot(finalStep.x - node.x, finalStep.y - node.y) > 0.25 ? [finalStep] : [];
    } else {
      tail = findPathToGoal(graph, node, goal, switches, tick, { broken });
    }
    if (!tail) continue;

    const cost = Math.hypot(dx, dy) + (action === 'doubleJump' ? 2.4 : 1.15) + tail.length * 0.5;
    if (cost < bestCost) {
      bestCost = cost;
      bestPath = [{ x: node.x, y: node.y, action }, ...tail];
    }
  }

  return bestPath;
}

function edgeBlockersClear(
  doorIds: readonly string[],
  breakableIds: readonly string[],
  graph: PlatformerNavGraph,
  switches: Readonly<Record<string, number>>,
  tick: number,
  broken?: Readonly<Record<string, number>>,
): boolean {
  for (const id of doorIds) {
    const door = graph.doorsById.get(id);
    if (door && !isDoorOpen(door, graph.level, switches, tick)) return false;
  }
  for (const id of breakableIds) {
    if (!broken || broken[id] === undefined) return false;
  }
  return true;
}

function nearestNodeId(nodes: readonly NavNode[], pt: Vec2, preferSameElevation: boolean): number | undefined {
  let bestId: number | undefined;
  let bestScore = Infinity;
  for (const node of nodes) {
    const dx = node.x - pt.x;
    const dy = node.y - pt.y;
    // Penalize vertical mismatch slightly stronger so taps/positions snap to their own floor tier.
    const score = Math.hypot(dx, dy * (preferSameElevation ? 1.85 : 1.5));
    if (score < bestScore) {
      bestScore = score;
      bestId = node.id;
    }
  }
  return bestScore <= 6.5 ? bestId : undefined;
}

function maxHorizontalReach(jumpVy: number, dy: number, profile: TraversalProfile): number {
  const disc = jumpVy * jumpVy + 2 * profile.gravity * dy;
  if (disc <= 0) return 0;
  const flightTime = (jumpVy + Math.sqrt(disc)) / profile.gravity;
  return Math.min(6.8, profile.runSpeed * flightTime * 0.82);
}

function subtractSolidObstructions(
  minX: number,
  maxX: number,
  standY: number,
  selfId: string,
  solids: readonly Rect[],
  profile: TraversalProfile,
): [number, number][] {
  let intervals: [number, number][] = [[minX, maxX]];
  for (const solid of solids) {
    if (solid.id === selfId || (solid.angle ?? 0) !== 0) continue;
    const sTop = solid.y - solid.height / 2;
    const sBot = solid.y + solid.height / 2;
    // Only carve out if solid overlaps the standing capsule's vertical corridor.
    if (standY + profile.halfHeight - 0.1 <= sTop || standY - profile.halfHeight + 0.1 >= sBot) continue;
    const cutL = solid.x - solid.width / 2 - profile.halfWidth - 0.05;
    const cutR = solid.x + solid.width / 2 + profile.halfWidth + 0.05;
    const next: [number, number][] = [];
    for (const [l, r] of intervals) {
      if (cutR <= l || cutL >= r) {
        next.push([l, r]);
      } else {
        if (cutL > l + 0.35) next.push([l, cutL]);
        if (cutR < r - 0.35) next.push([cutR, r]);
      }
    }
    intervals = next;
  }
  return intervals;
}

function collectSampleXs(
  minX: number,
  maxX: number,
  standY: number,
  level: PlatformerLevel,
  bouncePad: boolean,
): number[] {
  const inset = Math.min(0.45, (maxX - minX) * 0.25);
  const left = minX + inset;
  const right = maxX - inset;
  if (bouncePad || right - left < 0.7) {
    return [(minX + maxX) / 2];
  }
  const raw: number[] = [left, right];
  // Add points of interest near switches, doors, exits, and drop-off landings directly below overhead ledge edges.
  const overheadEdges = [...level.solids, ...level.oneWay]
    .filter(r => (r.angle ?? 0) === 0 && r.y - r.height / 2 < standY - 0.35 && standY - (r.y - r.height / 2) <= 10.0)
    .flatMap(r => [r.x - r.width / 2 - 0.65, r.x + r.width / 2 + 0.65]);
  const poiXs = [
    ...level.switches.filter(s => Math.abs(s.y - standY) < 1.6).map(s => s.x),
    ...level.doors.filter(d => Math.abs(d.y - standY) < 2.6).flatMap(d => [d.x - 0.9, d.x + 0.9]),
    ...(level.breakables ?? []).filter(b => Math.abs(b.y - standY) < 2.6).flatMap(b => [b.x - b.width / 2 - 0.75, b.x + b.width / 2 + 0.75]),
    ...(Math.abs(level.exit.y - standY) < 1.6 ? [level.exit.x] : []),
    ...overheadEdges,
  ];
  for (const x of poiXs) {
    if (x > left + 0.25 && x < right - 0.25) raw.push(x);
  }
  raw.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const x of raw) {
    if (!deduped.length || x - deduped[deduped.length - 1] >= 0.75) deduped.push(x);
  }
  // Subdivide long spans into ~2.5 m steps for clean jump takeoffs & landings.
  const finalXs: number[] = [];
  for (let i = 0; i < deduped.length; i++) {
    finalXs.push(deduped[i]);
    if (i + 1 < deduped.length) {
      const gap = deduped[i + 1] - deduped[i];
      if (gap > 2.8) {
        const count = Math.ceil(gap / 2.5);
        for (let k = 1; k < count; k++) {
          finalXs.push(deduped[i] + (gap * k) / count);
        }
      }
    }
  }
  return finalXs;
}

function hitsAnySolid(x: number, y: number, solids: readonly Rect[], profile: TraversalProfile, ignoreId?: string): boolean {
  for (const s of solids) {
    if (s.id === ignoreId) continue;
    const angle = s.angle ?? 0;
    if (angle === 0) {
      if (Math.abs(x - s.x) < s.width / 2 + profile.halfWidth - 0.04
        && Math.abs(y - s.y) < s.height / 2 + profile.halfHeight - 0.08) {
        return true;
      }
      continue;
    }
    const dx = x - s.x;
    const dy = y - s.y;
    const cos = Math.cos(-angle);
    const sin = Math.sin(-angle);
    const lx = dx * cos - dy * sin;
    const ly = dx * sin + dy * cos;
    const absCos = Math.abs(cos);
    const absSin = Math.abs(sin);
    const projHalfW = profile.halfWidth * absCos + profile.halfHeight * absSin;
    const projHalfH = profile.halfWidth * absSin + profile.halfHeight * absCos;
    if (Math.abs(lx) < s.width / 2 + projHalfW - 0.08
      && Math.abs(ly) < s.height / 2 + projHalfH - 0.08) {
      return true;
    }
  }
  return false;
}

function landsOnBouncePad(x: number, y: number, pads: readonly Rect[], profile: TraversalProfile): boolean {
  const feetY = y + profile.halfHeight;
  for (const pad of pads) {
    const top = pad.y - pad.height / 2;
    if (Math.abs(x - pad.x) <= pad.width / 2 + profile.halfWidth + 0.15
      && feetY >= top - 0.45 && feetY <= pad.y + pad.height / 2 + 0.35) {
      return true;
    }
  }
  return false;
}

function inAnyHazard(x: number, y: number, hazards: readonly Rect[], profile: TraversalProfile): boolean {
  for (const h of hazards) {
    if (Math.abs(x - h.x) < h.width / 2 + profile.halfWidth && Math.abs(y - h.y) < h.height / 2 + profile.halfHeight) {
      return true;
    }
  }
  return false;
}

function corridorClear(a: Vec2, b: Vec2, level: PlatformerLevel, profile: TraversalProfile, ignoreId?: string): boolean {
  const steps = Math.max(4, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.55));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const x = a.x + (b.x - a.x) * t;
    const y = a.y + (b.y - a.y) * t;
    if (hitsAnySolid(x, y, level.solids, profile, ignoreId) || inAnyHazard(x, y, level.hazards, profile)) return false;
  }
  return true;
}

function sampleDropArc(a: Vec2, b: Vec2): Vec2[] {
  const pts: Vec2[] = [];
  const samples = Math.max(8, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.25));
  for (let i = 1; i < samples; i++) {
    const t = i / samples;
    pts.push({
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * (t * t),
    });
  }
  return pts;
}

function sampleJumpArc(a: Vec2, b: Vec2, peakY: number, apexBias = 0.5): Vec2[] {
  // Smooth quadratic Bezier with control point elevated so curve apex hits peakY.
  const ctrlX = a.x + (b.x - a.x) * apexBias;
  const ctrlY = 2 * peakY - 0.5 * (a.y + b.y);
  const approxLen = Math.hypot(ctrlX - a.x, ctrlY - a.y) + Math.hypot(b.x - ctrlX, b.y - ctrlY);
  const pts: Vec2[] = [];
  const samples = Math.max(10, Math.ceil(approxLen / 0.25));
  for (let i = 1; i < samples; i++) {
    const t = i / samples;
    const inv = 1 - t;
    pts.push({
      x: inv * inv * a.x + 2 * inv * t * ctrlX + t * t * b.x,
      y: inv * inv * a.y + 2 * inv * t * ctrlY + t * t * b.y,
    });
  }
  return pts;
}

function arcClearOfSolids(pts: readonly Vec2[], solids: readonly Rect[], hazards: readonly Rect[], profile: TraversalProfile): boolean {
  for (const pt of pts) {
    if (hitsAnySolid(pt.x, pt.y, solids, profile) || inAnyHazard(pt.x, pt.y, hazards, profile)) return false;
  }
  return true;
}

function interveningOneWayInFall(
  a: Vec2,
  b: Vec2,
  oneWay: readonly Rect[],
  startSurfaceId: string,
  endSurfaceId: string,
  profile: TraversalProfile,
): boolean {
  const standOff = standOffset(profile);
  for (const ledge of oneWay) {
    if (ledge.id === startSurfaceId || ledge.id === endSurfaceId) continue;
    const topY = ledge.y - ledge.height / 2;
    const standY = topY - standOff;
    if (standY <= a.y + 0.35 || standY >= b.y - 0.35) continue;
    const t = (standY - a.y) / Math.max(0.001, b.y - a.y);
    const xAtLedge = a.x + (b.x - a.x) * t;
    if (Math.abs(xAtLedge - ledge.x) <= ledge.width / 2 + profile.halfWidth * 0.6) return true;
  }
  return false;
}

function arcBlockedByOneWayDescent(
  pts: readonly Vec2[],
  peakY: number,
  oneWay: readonly Rect[],
  endSurfaceId: string,
  profile: TraversalProfile,
): boolean {
  // If the jump apex rises above an intervening one-way shelf sitting directly over the landing point,
  // descending into the landing will always catch that shelf first.
  const endPt = pts[pts.length - 1];
  if (endPt) {
    const peakFeet = peakY + profile.halfHeight;
    const endFeet = endPt.y + profile.halfHeight;
    for (const ledge of oneWay) {
      if (ledge.id === endSurfaceId) continue;
      const topY = ledge.y - ledge.height / 2;
      if (
        peakFeet <= topY + 0.15
        && endFeet >= topY + 0.35
        && Math.abs(endPt.x - ledge.x) <= ledge.width / 2 + profile.halfWidth * 0.5
      ) {
        return true;
      }
    }
  }
  // Only downward-moving samples after the arc apex can get caught on an intervening one-way ledge.
  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    if (cur.y <= prev.y) continue;
    const prevFeet = prev.y + profile.halfHeight;
    const curFeet = cur.y + profile.halfHeight;
    for (const ledge of oneWay) {
      if (ledge.id === endSurfaceId) continue;
      const topY = ledge.y - ledge.height / 2;
      if (prevFeet <= topY + 0.15 && curFeet >= topY - 0.05) {
        if (Math.abs(cur.x - ledge.x) <= ledge.width / 2 + profile.halfWidth * 0.5) return true;
      }
    }
  }
  return false;
}

function crossedRects(a: Vec2, b: Vec2, rects: readonly Rect[], profile: TraversalProfile): string[] {
  if (!rects.length) return [];
  const pts: Vec2[] = [];
  const steps = Math.max(3, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 0.45));
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
  }
  return arcCrossedRects(pts, rects, profile);
}

function arcCrossedRects(pts: readonly Vec2[], rects: readonly Rect[], profile: TraversalProfile): string[] {
  if (!rects.length) return [];
  const ids: string[] = [];
  for (const rect of rects) {
    for (const pt of pts) {
      if (Math.abs(pt.x - rect.x) <= rect.width / 2 + profile.halfWidth + 0.05
        && Math.abs(pt.y - rect.y) <= rect.height / 2 + profile.halfHeight - 0.05) {
        ids.push(rect.id);
        break;
      }
    }
  }
  return ids;
}
