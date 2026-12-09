import type { EngineSnapshot, PlayerInput, PlayerMovementMode, PlayerSnapshot } from '../engine/protocol';
import type { AirTapWaypoint, GameClientModule, GameNavWaypoint, LandingWalkPlanner, LedgeJumpWaypoint } from '../games/types';
import type { Vec2 } from '../render/camera';

export type TapMoveState = {
  target?: Vec2;
  walkOnLanding?: { plan: LandingWalkPlanner; playerId: string };
  /** Original tap position when planning or following the route failed. */
  rejectedTarget?: Vec2;
  /** Optional A*-planned waypoints supplied by the active GameClientModule. */
  waypoints: readonly GameNavWaypoint[];
  waypointIndex: number;
  waypointTicks: number;
  waypointJumpAttempts: number;
  jumpTapPhase?: 'approach' | 'airJump' | 'steer';
  allowChasmAirJump: boolean;
  stuckTicks: number;
  noProgressTicks: number;
  bestDistToGoal: number;
  obstacleJumpsUsed: number;
  ticksSinceJump: number;
  ticksSinceGrounded: number;
  jumpedSinceGround: boolean;
  totalTicks: number;
  lastRespawnTick?: number;
  lastPlayerPos?: Vec2;
};

export function createTapMoveState(): TapMoveState {
  return {
    target: undefined,
    waypoints: [],
    waypointIndex: 0,
    waypointTicks: 0,
    waypointJumpAttempts: 0,
    allowChasmAirJump: false,
    stuckTicks: 0,
    noProgressTicks: 0,
    bestDistToGoal: Infinity,
    obstacleJumpsUsed: 0,
    ticksSinceJump: 99,
    ticksSinceGrounded: 99,
    jumpedSinceGround: false,
    totalTicks: 0,
    lastRespawnTick: undefined,
    lastPlayerPos: undefined,
  };
}

/** A new world tap can change the walk following a jump already in flight. */
export function requestTapMove(
  state: TapMoveState, target: Vec2, playerId: string | undefined,
  game: Pick<GameClientModule, 'planNavPath' | 'prepareLandingWalk'> | undefined, snapshot: EngineSnapshot | undefined,
): void {
  const player = snapshot?.players.find(p => p.playerId === playerId);
  if (player && snapshot && game?.planNavPath) {
    const landing = activeLedgeLanding(state, player);
    const walk = landing && game.prepareLandingWalk?.(landing, target, snapshot);
    if (walk) {
      state.target = { ...target };
      state.walkOnLanding = { plan: walk, playerId: player.playerId };
      return;
    }
    setTapMoveTarget(state, target, player, game.planNavPath(player, target, snapshot) ?? []);
    return;
  }
  setTapMoveTarget(state, target, player);
}

function activeLedgeLanding(state: TapMoveState, player: PlayerSnapshot): LedgeJumpWaypoint | undefined {
  const wp = state.waypoints[state.waypointIndex];
  if (wp?.action !== 'jumpToLedge' || state.waypointJumpAttempts === 0) return undefined;
  return isTapAirborne(state, player) ? wp : undefined;
}

export function setTapMoveTarget(
  state: TapMoveState,
  target: Vec2 | undefined,
  player?: Pick<PlayerSnapshot, 'x' | 'y'> & Partial<Pick<PlayerSnapshot, 'vy' | 'anim'>> & { respawnTick?: number },
  // An empty route means the game could not reach the tap. Omit it for games without a planner.
  waypoints?: readonly GameNavWaypoint[],
): void {
  state.walkOnLanding = undefined;
  const airborne = isTapAirborne(state, player);
  state.jumpTapPhase = target && player ? classifyJumpTap(target, player, airborne, waypoints) : undefined;
  state.allowChasmAirJump = Boolean(
    airborne && waypoints?.length === 0 && (state.jumpTapPhase === 'steer' || state.jumpTapPhase === 'airJump'),
  );
  const point = target && { ...target };
  const accepted = waypoints?.length !== 0 || state.jumpTapPhase !== undefined;
  state.target = accepted ? point : undefined;
  state.rejectedTarget = accepted ? undefined : point;
  state.waypoints = state.jumpTapPhase ? [] : waypoints ?? [];
  state.waypointIndex = 0;
  state.waypointTicks = 0;
  state.waypointJumpAttempts = 0;
  state.stuckTicks = 0;
  state.noProgressTicks = 0;
  state.bestDistToGoal = Infinity;
  state.obstacleJumpsUsed = 0;
  state.ticksSinceJump = 99;
  state.totalTicks = 0;
  if (player) {
    state.lastPlayerPos = { x: player.x, y: player.y };
    if (player.respawnTick !== undefined) state.lastRespawnTick = player.respawnTick;
  }
}

function rejectTapMove(state: TapMoveState): void {
  const rejected = state.target;
  setTapMoveTarget(state, undefined);
  state.rejectedTarget = rejected;
}

function isTapAirborne(
  state: TapMoveState,
  player?: Partial<Pick<PlayerSnapshot, 'vy' | 'anim'>>,
): boolean {
  if (!player) return false;
  if (player.anim?.clip === 'jump' || player.anim?.clip === 'fall') return true;
  if (player.vy !== undefined) return Math.abs(player.vy) >= 0.05;
  return state.ticksSinceGrounded > 0 && state.ticksSinceGrounded < 99;
}

function classifyJumpTap(
  target: Vec2,
  player: Vec2,
  airborne: boolean,
  route?: readonly GameNavWaypoint[],
): 'approach' | 'airJump' | 'steer' | undefined {
  if (route?.some(isPlannedJump)) return undefined;
  const rise = player.y - target.y;
  if (route?.length === 0) {
    if (!airborne) return undefined;
    return rise > 0.85 ? 'airJump' : 'steer';
  }
  return elevatedJumpTap(target, player, airborne, route?.at(-1));
}

function elevatedJumpTap(target: Vec2, player: Vec2, airborne: boolean, landing?: Vec2): 'approach' | 'airJump' | undefined {
  const overhead = Math.abs(target.x - player.x) <= 1.2;
  const minRise = airborne || overhead ? 0.85 : 1.65;
  if (player.y - target.y <= minRise) return undefined;
  if (landing && reachesTappedLedge(landing, target, player)) return undefined;
  if (airborne) return 'airJump';
  return overhead || landing ? 'approach' : undefined;
}

function reachesTappedLedge(landing: Vec2, target: Vec2, player: Vec2): boolean {
  return landing.y < player.y - 0.85 && Math.abs(landing.y - target.y) <= 1.5 && Math.abs(landing.x - target.x) <= 2.5;
}

export type TapMoveContext = {
  snapshot?: EngineSnapshot;
  movementMode: PlayerMovementMode | undefined;
  turnSpeedDegrees?: number;
  tickRate?: number;
};

/**
 * Pure, stateful tap-to-move input override supporting twinStick, tank, and hardened
 * platformer traversal:
 * - When the active game provides an A* Link-Graph route (`waypoints`), follows exact
 *   walk / drop / oneWayDrop / jump / doubleJump / bouncePad actions across multi-tier caves.
 * - Uses local movement heuristics for games without a planner.
 */
export function applyTapMove(
  state: TapMoveState,
  input: PlayerInput,
  player: (Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'facingDx' | 'facingDy' | 'anim'> & { respawnTick?: number }) | undefined,
  ctx: TapMoveContext,
): PlayerInput {
  if (!state.target) {
    state.stuckTicks = 0;
    state.totalTicks = 0;
    if (player) {
      trackGroundState(state, player);
      state.lastPlayerPos = { x: player.x, y: player.y };
      if (player.respawnTick !== undefined) state.lastRespawnTick = player.respawnTick;
    }
    return input;
  }
  // Any explicit manual movement cancels the tap destination immediately.
  if (Math.abs(input.moveX) > 0.1 || (ctx.movementMode !== 'platform' && Math.abs(input.moveY) > 0.1)) {
    setTapMoveTarget(state, undefined, player);
    return input;
  }
  if (!player) {
    return input;
  }

  // Cancel active tap route immediately across stage transitions, teleports, or hazard respawns.
  const respawned = player.respawnTick !== undefined
    && state.lastRespawnTick !== undefined
    && player.respawnTick !== state.lastRespawnTick;
  const teleported = state.lastPlayerPos !== undefined
    && Math.hypot(player.x - state.lastPlayerPos.x, player.y - state.lastPlayerPos.y) > 4.5;
  state.lastPlayerPos = { x: player.x, y: player.y };
  if (player.respawnTick !== undefined) state.lastRespawnTick = player.respawnTick;
  if (respawned || teleported) {
    setTapMoveTarget(state, undefined, player);
    return { ...input, moveX: 0, moveY: 0 };
  }

  state.ticksSinceJump += 1;
  state.totalTicks += 1;
  const grounded = trackGroundState(state, player);

  if (ctx.movementMode === 'platform' && state.waypoints.length > 0) {
    return followPlannedPlatformWaypoints(state, input, player, grounded, ctx.snapshot);
  }

  const dx = state.target.x - player.x;
  const dy = state.target.y - player.y;
  const dist = Math.hypot(dx, dy);

  if (ctx.movementMode === 'platform') {
    const HORIZ_ARRIVAL = 0.45;
    if (state.jumpTapPhase) return steerJumpTap(state, input, dx, dy, player.vx, player.vy, grounded);
    // Standing rider body spans ~0.7 m above center; require a tap clearly above head
    // height before treating it as an elevated ledge climb.
    const ELEVATED_THRESHOLD = -1.15;
    const descending = !grounded && player.vy >= 0.4;

    // 1. Horizontal arrival at the tapped column.
    if (Math.abs(dx) <= HORIZ_ARRIVAL) {
      if (dy > 0.85 && grounded) {
        // Tap directly below while standing: drop through one-way ledge.
        setTapMoveTarget(state, undefined);
        return { ...input, moveX: 0, moveY: 1 };
      }
      // Within standing/head envelope or grounded at target X: arrive cleanly with no stray hop!
      if (dy >= ELEVATED_THRESHOLD || grounded) {
        setTapMoveTarget(state, undefined);
        return { ...input, moveX: 0, moveY: 0 };
      }
    }

    // 2. Track horizontal obstruction / progress so unreachable points cancel cleanly without jump loops.
    const stuckThisTick = Math.abs(player.vx) < 0.2 && Math.abs(dx) > HORIZ_ARRIVAL;
    state.stuckTicks = stuckThisTick ? state.stuckTicks + 1 : 0;
    const goalDist = Math.abs(dx);
    if (goalDist < state.bestDistToGoal - 0.3) {
      state.bestDistToGoal = goalDist;
      state.noProgressTicks = 0;
    } else {
      state.noProgressTicks += 1;
    }
    if (state.stuckTicks >= 26 || state.noProgressTicks >= 45 || state.totalTicks >= 180) {
      rejectTapMove(state);
      return { ...input, moveX: 0, moveY: 0 };
    }

    const moveX = Math.abs(dx) > HORIZ_ARRIVAL ? Math.sign(dx) : 0;

    // 3. Tapped onto a lower floor nearby: drop through one-way ledge while steering horizontally.
    if (dy > 1.0 && Math.abs(dx) < 1.8 && grounded) {
      return { ...input, moveX, moveY: 1 };
    }

    // 4. Principled rising-edge jump pulses (Slot 0):
    const wantsGroundedClimb =
      grounded && dy < ELEVATED_THRESHOLD && Math.abs(dx) <= 3.8 && state.ticksSinceJump >= 7;
    const wantsDoubleJump =
      descending && dy < ELEVATED_THRESHOLD && Math.abs(dx) <= 3.5 && state.ticksSinceJump >= 10;
    const walkedOffLedge = !grounded && !state.jumpedSinceGround && state.ticksSinceGrounded <= 5;
    const wantsGapJump =
      walkedOffLedge && player.vy > 0.9 && dy < 0.7 && Math.abs(dx) > 1.1 && state.ticksSinceJump >= 8;
    // Allow at most one exploratory step-hop when no nav graph exists; never hop repeatedly against closed gates.
    const wantsObstacleJump =
      state.obstacleJumpsUsed < 1 && state.stuckTicks >= 5 && grounded && state.ticksSinceJump >= 10;

    if (wantsGroundedClimb || wantsDoubleJump || wantsGapJump || wantsObstacleJump) {
      if (wantsObstacleJump) state.obstacleJumpsUsed += 1;
      state.ticksSinceJump = 0;
      state.jumpedSinceGround = true;
      return queueJumpPulse(input, moveX);
    }

    return { ...input, moveX, moveY: 0 };
  }

  const ARRIVAL_RADIUS = 0.4;
  if (dist <= ARRIVAL_RADIUS) {
    setTapMoveTarget(state, undefined);
    return { ...input, moveX: 0, moveY: 0 };
  }

  if (ctx.movementMode === 'tank') {
    const targetAngle = Math.atan2(dy, dx);
    const currentAngle = Math.atan2(player.facingDy, player.facingDx);
    let diff = targetAngle - currentAngle;
    while (diff < -Math.PI) diff += 2 * Math.PI;
    while (diff > Math.PI) diff -= 2 * Math.PI;

    const turnSpeedDegrees = ctx.turnSpeedDegrees ?? 180;
    const tickRate = ctx.tickRate ?? 30;
    const turnRadians = (turnSpeedDegrees * Math.PI) / 180 / tickRate;

    const moveX = Math.min(1, Math.max(-1, diff / turnRadians));
    const moveY = Math.abs(diff) > Math.PI / 3 ? 0 : -1;
    return { ...input, moveX, moveY };
  }

  return { ...input, moveX: dx / dist, moveY: dy / dist };
}

function steerJumpTap(
  state: TapMoveState,
  input: PlayerInput,
  dx: number,
  dy: number,
  vx: number,
  vy: number,
  grounded: boolean,
): PlayerInput {
  const distance = Math.abs(dx);
  const moveX = distance <= 0.45 ? 0 : Math.sign(dx);
  const canGroundTakeoff = grounded || state.ticksSinceGrounded <= 4;
  // Grounded diagonal taps take off within 1.65 m; airborne taps fire the double-jump immediately.
  const takeoff =
    (state.jumpTapPhase === 'airJump' && dy < -0.85)
    || (state.jumpTapPhase === 'approach' && distance <= 1.65 && canGroundTakeoff);
  // Airborne tap across an unroutable chasm (e.g. after tether zip): fire one rescue air-jump if falling past target height.
  const chasmRescueJump =
    state.allowChasmAirJump && !grounded && vy > 1.0 && dy <= -0.15 && distance > 1.2 && state.ticksSinceJump >= 6;
  if (takeoff) state.jumpTapPhase = 'steer';
  state.stuckTicks = Math.abs(vx) < 0.2 ? state.stuckTicks + 1 : 0;
  if (!moveX) setTapMoveTarget(state, undefined);
  else if (state.stuckTicks >= 26 || state.totalTicks >= 180) rejectTapMove(state);
  if ((takeoff && dy < -0.85) || chasmRescueJump) {
    if (chasmRescueJump) state.allowChasmAirJump = false;
    state.jumpedSinceGround = true;
    state.ticksSinceJump = 0;
    return queueJumpPulse(input, moveX);
  }
  return { ...input, moveX: state.target ? moveX : 0, moveY: 0 };
}

function followPlannedPlatformWaypoints(
  state: TapMoveState,
  input: PlayerInput,
  player: Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy'>,
  grounded: boolean,
  snapshot?: EngineSnapshot,
): PlayerInput {
  // Advance past any already-reached waypoints.
  while (state.waypointIndex < state.waypoints.length) {
    const wp = state.waypoints[state.waypointIndex];
    if (isPlannedJump(wp)) return followPlannedJump(state, wp, player, grounded, input, snapshot);
    const nextAction = state.waypoints[state.waypointIndex + 1]?.action;
    const mustLandHere =
      nextAction === 'jump'
      || nextAction === 'doubleJump'
      || nextAction === 'oneWayDrop'
      || nextAction === 'bouncePad';
    if (mustLandHere && !grounded) break;
    const isFinal = state.waypointIndex === state.waypoints.length - 1;
    const tolX = isFinal ? 0.45 : 0.65;
    const isUpwardJump = wp.action === 'jump' || wp.action === 'doubleJump';
    // Never mark an upward jump/doubleJump waypoint reached while airborne underneath the ledge
    // (e.g., peaking 0.08 m below a shelf before firing the second jump).
    const belowTolY = isUpwardJump ? (grounded ? 0.35 : -0.02) : (wp.action === 'oneWayDrop' || wp.action === 'drop' ? 0.85 : 1.05);
    const aboveTolY = wp.action === 'oneWayDrop' || wp.action === 'drop' ? 0.85 : 1.05;
    const dyFromWp = player.y - wp.y;
    if (Math.abs(wp.x - player.x) <= tolX && dyFromWp <= belowTolY && -dyFromWp <= aboveTolY) {
      advanceWaypoint(state);
    } else {
      break;
    }
  }

  if (state.waypointIndex >= state.waypoints.length) {
    setTapMoveTarget(state, undefined);
    return { ...input, moveX: 0, moveY: 0 };
  }

  state.waypointTicks += 1;
  const wp = state.waypoints[state.waypointIndex];
  const dx = wp.x - player.x;
  const dy = wp.y - player.y;
  const distToWp = Math.hypot(dx, dy);
  const moveX = Math.abs(dx) > 0.25 ? Math.sign(dx) : 0;

  if (distToWp < state.bestDistToGoal - 0.35) {
    state.bestDistToGoal = distToWp;
    state.noProgressTicks = 0;
  } else {
    state.noProgressTicks += 1;
  }

  const stuckThisTick = Math.abs(player.vx) < 0.18 && Math.abs(dx) > 0.35 && grounded;
  state.stuckTicks = stuckThisTick ? state.stuckTicks + 1 : 0;
  if (state.stuckTicks >= 24 || state.noProgressTicks >= 42 || state.waypointTicks >= 110 || state.totalTicks >= 360) {
    rejectTapMove(state);
    return { ...input, moveX: 0, moveY: 0 };
  }

  if (wp.action === 'oneWayDrop') {
    if (grounded && dy > 0.35) {
      return { ...input, moveX, moveY: 1 };
    }
    return { ...input, moveX, moveY: 0 };
  }

  if (wp.action === 'drop' || wp.action === 'walk' || wp.action === 'bouncePad') {
    // If starting airborne over a chasm (e.g. after tether zip) and dropping well below a walk waypoint's
    // floor height while still horizontally short, jump once. Never fire on post-climb walk waypoints.
    if (
      wp.action === 'walk'
      && state.waypointIndex === 0
      && !grounded
      && player.vy > 1.0
      && dy <= -0.45
      && Math.abs(dx) > 1.2
      && state.waypointJumpAttempts < 1
      && state.ticksSinceJump >= 6
    ) {
      state.waypointJumpAttempts += 1;
      state.ticksSinceJump = 0;
      state.jumpedSinceGround = true;
      return queueJumpPulse(input, moveX);
    }
    return { ...input, moveX, moveY: 0 };
  }

  // Once we have already jumped and landed on the target's elevation (dy >= -0.35),
  // walk the remaining horizontal distance instead of firing a stray extra jump at the end.
  const stillNeedsTakeoff = dy < -0.35 || (state.waypointJumpAttempts === 0 && Math.abs(dx) > 1.2);
  if (grounded && stillNeedsTakeoff && state.ticksSinceJump >= 7) {
    if (state.waypointJumpAttempts >= 2) {
      rejectTapMove(state);
      return { ...input, moveX: 0, moveY: 0 };
    }
    state.waypointJumpAttempts += 1;
    state.ticksSinceJump = 0;
    state.jumpedSinceGround = true;
    return queueJumpPulse(input, moveX);
  }
  const descending = !grounded && player.vy >= 0.35;
  if (wp.action === 'doubleJump' && descending && dy < -0.15 && state.ticksSinceJump >= 9) {
    state.ticksSinceJump = 0;
    state.jumpedSinceGround = true;
    return queueJumpPulse(input, moveX);
  }
  return { ...input, moveX, moveY: 0 };
}

function advanceWaypoint(state: TapMoveState): void {
  state.waypointIndex++;
  state.waypointTicks = 0;
  state.waypointJumpAttempts = 0;
  state.stuckTicks = 0;
  state.noProgressTicks = 0;
  state.bestDistToGoal = Infinity;
}

function isPlannedJump(wp: GameNavWaypoint): wp is AirTapWaypoint | LedgeJumpWaypoint {
  return wp.action === 'jumpToAir' || wp.action === 'jumpToLedge';
}

function followPlannedJump(
  state: TapMoveState, wp: AirTapWaypoint | LedgeJumpWaypoint, player: Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy'>,
  grounded: boolean, input: PlayerInput, snapshot?: EngineSnapshot,
): PlayerInput {
  return wp.action === 'jumpToLedge' ? followLedgeJump(state, wp, player, grounded, input, snapshot) : followAirTap(state, wp, player, grounded, input);
}

function finishLedgeJump(state: TapMoveState, wp: LedgeJumpWaypoint, player: Vec2, snapshot?: EngineSnapshot): void {
  if (Math.abs(player.y - wp.y) >= 0.1 || Math.abs(player.x - wp.x) > 0.35) {
    rejectTapMove(state);
    return;
  }
  const pending = state.walkOnLanding;
  if (pending) {
    const walk = snapshot && pending.plan({ x: player.x, y: player.y, playerId: pending.playerId }, snapshot);
    if (!walk) {
      rejectTapMove(state);
      return;
    }
    state.waypoints = [...state.waypoints.slice(0, state.waypointIndex + 1), walk];
    state.walkOnLanding = undefined;
  }
  advanceWaypoint(state);
}

function followLedgeJump(
  state: TapMoveState, wp: LedgeJumpWaypoint, player: Vec2, grounded: boolean, input: PlayerInput, snapshot?: EngineSnapshot,
): PlayerInput {
  const idle = { ...input, moveX: 0, moveY: 0 };
  if (state.waypointJumpAttempts === 0) {
    if (!grounded) {
      rejectTapMove(state);
      return idle;
    }
    state.waypointJumpAttempts++;
    state.jumpedSinceGround = true;
    state.ticksSinceJump = 0;
    return queueJumpPulse(idle, 0);
  }
  if (grounded && state.ticksSinceJump > 4) {
    finishLedgeJump(state, wp, player, snapshot);
    return idle;
  }
  if (state.ticksSinceJump > 60) {
    rejectTapMove(state);
    return idle;
  }
  return player.y <= wp.steerAtY ? { ...idle, moveX: Math.max(-1, Math.min(1, (wp.x - player.x) / wp.stride)) } : idle;
}

function followAirTap(
  state: TapMoveState, wp: AirTapWaypoint, player: Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy'>,
  grounded: boolean, input: PlayerInput,
): PlayerInput {
  if (state.waypointJumpAttempts === 0) return approachAirTakeoff(state, wp, player, grounded, input);
  const dy = player.y - wp.y;
  if (player.vy > 0 && dy >= -0.15) {
    if (dy > 0.45) rejectTapMove(state);
    else if (Math.abs(player.x - wp.x) <= 0.25) setTapMoveTarget(state, undefined);
  } else if ((grounded && state.ticksSinceJump > 4) || state.ticksSinceJump > 60) {
    rejectTapMove(state);
  }
  const moveX = state.target ? Math.max(-1, Math.min(1, (wp.x - player.x) / wp.stride)) : 0;
  return { ...input, moveX, moveY: 0 };
}

function approachAirTakeoff(
  state: TapMoveState, wp: AirTapWaypoint, player: Vec2 & { vx: number }, grounded: boolean, input: PlayerInput,
): PlayerInput {
  state.stuckTicks = Math.abs(player.vx) < 0.18 ? state.stuckTicks + 1 : 0;
  if (grounded && state.totalTicks < 360 && state.stuckTicks < 24) {
    const dx = wp.takeoff.x - player.x;
    if (Math.abs(dx) > 0.06) {
      return { ...input, moveX: Math.max(-1, Math.min(1, dx / wp.stride)), moveY: 0 };
    }
    if (Math.abs(wp.takeoff.y - player.y) <= 0.15) {
      state.waypointJumpAttempts++;
      state.jumpedSinceGround = true;
      state.ticksSinceJump = 0;
      return queueJumpPulse(input, Math.max(-1, Math.min(1, (wp.x - player.x) / wp.stride)));
    }
  }
  rejectTapMove(state);
  return { ...input, moveX: 0, moveY: 0 };
}

function trackGroundState(
  state: TapMoveState,
  player: Pick<PlayerSnapshot, 'vy' | 'anim'>,
): boolean {
  const airborneClip = player.anim?.clip === 'jump' || player.anim?.clip === 'fall';
  const grounded = !airborneClip && Math.abs(player.vy) < 0.05;
  if (grounded) {
    state.ticksSinceGrounded = 0;
    state.jumpedSinceGround = false;
  } else {
    state.ticksSinceGrounded += 1;
  }
  return grounded;
}

function queueJumpPulse(input: PlayerInput, moveX: number): PlayerInput {
  const slotPresses = input.slotPresses.includes(0) ? input.slotPresses : [...input.slotPresses, 0];
  return { ...input, moveX, moveY: 0, slotPresses };
}
