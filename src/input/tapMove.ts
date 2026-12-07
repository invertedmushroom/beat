import type { PlayerInput, PlayerMovementMode, PlayerSnapshot } from '../engine/protocol';
import type { Vec2 } from '../render/camera';

export type TapMoveState = {
  target?: Vec2;
  /** True only when the tap started directly overhead (explicit vertical hop intent). */
  directJumpIntent: boolean;
  stuckTicks: number;
  ticksSinceJump: number;
  ticksSinceGrounded: number;
  jumpedSinceGround: boolean;
  totalTicks: number;
};

export function createTapMoveState(): TapMoveState {
  return {
    target: undefined,
    directJumpIntent: false,
    stuckTicks: 0,
    ticksSinceJump: 99,
    ticksSinceGrounded: 99,
    jumpedSinceGround: false,
    totalTicks: 0,
  };
}

export function setTapMoveTarget(
  state: TapMoveState,
  target: Vec2 | undefined,
  player?: Pick<PlayerSnapshot, 'x' | 'y'>,
): void {
  state.target = target ? { x: target.x, y: target.y } : undefined;
  state.directJumpIntent = Boolean(
    target && player && Math.abs(target.x - player.x) <= 1.2 && target.y < player.y - 0.85,
  );
  state.stuckTicks = 0;
  state.ticksSinceJump = 99;
  state.totalTicks = 0;
}

export type TapMoveContext = {
  movementMode: PlayerMovementMode | undefined;
  turnSpeedDegrees?: number;
  tickRate?: number;
};

/**
 * Pure, stateful tap-to-move input override supporting twinStick, tank, and hardened
 * platformer traversal:
 * - Distinguishes floor-walk destinations (including head-height taps) from climb targets
 *   so arriving at a floor spot never triggers a stray hop.
 * - Uses grounded animation/velocity state and post-apex checks so single jumps that
 *   already reach a wall/ledge never waste a double jump, while tall ledges still get an
 *   apex-timed double jump.
 * - Only triggers gap/coyote jumps when walking off a ledge, never when falling from an
 *   intentional jump after re-tapping a distant floor spot.
 */
export function applyTapMove(
  state: TapMoveState,
  input: PlayerInput,
  player: Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'facingDx' | 'facingDy' | 'anim'> | undefined,
  ctx: TapMoveContext,
): PlayerInput {
  if (!state.target) {
    state.stuckTicks = 0;
    state.totalTicks = 0;
    if (player) trackGroundState(state, player);
    return input;
  }
  // Any explicit manual movement cancels the tap destination immediately.
  if (Math.abs(input.moveX) > 0.1 || (ctx.movementMode !== 'platform' && Math.abs(input.moveY) > 0.1)) {
    setTapMoveTarget(state, undefined);
    return input;
  }
  if (!player) {
    return input;
  }

  state.ticksSinceJump += 1;
  state.totalTicks += 1;
  const grounded = trackGroundState(state, player);

  const dx = state.target.x - player.x;
  const dy = state.target.y - player.y;
  const dist = Math.hypot(dx, dy);

  if (ctx.movementMode === 'platform') {
    const HORIZ_ARRIVAL = 0.45;
    // Standing rider body spans ~0.7 m above center; require a tap clearly above head
    // height before treating it as an elevated ledge climb.
    const ELEVATED_THRESHOLD = -1.15;
    const descending = !grounded && player.vy >= 0.4;

    // 1. Horizontal arrival at the tapped column.
    if (Math.abs(dx) <= HORIZ_ARRIVAL) {
      if (state.directJumpIntent && dy < -0.75) {
        // Explicit overhead tap: pulse a single clean jump and finish.
        setTapMoveTarget(state, undefined);
        state.jumpedSinceGround = true;
        state.ticksSinceJump = 0;
        return queueJumpPulse(input, 0);
      }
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

    // 2. Track horizontal obstruction / stuck timeout so unreachable points cancel cleanly.
    const stuckThisTick = Math.abs(player.vx) < 0.2 && Math.abs(dx) > HORIZ_ARRIVAL;
    state.stuckTicks = stuckThisTick ? state.stuckTicks + 1 : 0;
    if (state.stuckTicks >= 26 || state.totalTicks >= 180) {
      setTapMoveTarget(state, undefined);
      return { ...input, moveX: 0, moveY: 0 };
    }

    const moveX = Math.abs(dx) > HORIZ_ARRIVAL ? Math.sign(dx) : 0;

    // 3. Tapped onto a lower floor nearby: drop through one-way ledge while steering horizontally.
    if (dy > 1.0 && Math.abs(dx) < 1.8 && grounded) {
      return { ...input, moveX, moveY: 1 };
    }

    // 4. Principled rising-edge jump pulses (Slot 0):
    //    - Grounded climb: target is genuinely above head height within jump-arc runway.
    //    - Apex-timed double jump: only after passing apex (descending) if still well below target.
    //    - Walk-off gap jump: stepped off a ledge (grounded recently without jumping) toward a non-lower target.
    //    - Obstacle / wall-climb jump: obstructed horizontally for several ticks (grounded or wall-sliding).
    const wantsGroundedClimb =
      grounded && dy < ELEVATED_THRESHOLD && Math.abs(dx) <= 3.8 && state.ticksSinceJump >= 7;
    const wantsDoubleJump =
      descending && dy < ELEVATED_THRESHOLD && Math.abs(dx) <= 3.5 && state.ticksSinceJump >= 10;
    const walkedOffLedge = !grounded && !state.jumpedSinceGround && state.ticksSinceGrounded <= 5;
    const wantsGapJump =
      walkedOffLedge && player.vy > 0.9 && dy < 0.7 && Math.abs(dx) > 1.1 && state.ticksSinceJump >= 8;
    const wantsObstacleJump =
      state.stuckTicks >= 5 && (grounded || descending) && state.ticksSinceJump >= 10;

    if (wantsGroundedClimb || wantsDoubleJump || wantsGapJump || wantsObstacleJump) {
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
