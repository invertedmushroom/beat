import type { PlayerInput, PlayerMovementMode, PlayerSnapshot } from '../engine/protocol';
import type { Vec2 } from '../render/camera';

export type TapMoveState = {
  target?: Vec2;
  stuckTicks: number;
  ticksSinceJump: number;
  totalTicks: number;
};

export function createTapMoveState(): TapMoveState {
  return {
    target: undefined,
    stuckTicks: 0,
    ticksSinceJump: 99,
    totalTicks: 0,
  };
}

export function setTapMoveTarget(state: TapMoveState, target: Vec2 | undefined): void {
  state.target = target ? { x: target.x, y: target.y } : undefined;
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
 * platformer traversal (rising-edge single/double/wall jumps, gap jumps, ledge drops,
 * and unreachable-target timeouts).
 */
export function applyTapMove(
  state: TapMoveState,
  input: PlayerInput,
  player: Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'facingDx' | 'facingDy'> | undefined,
  ctx: TapMoveContext,
): PlayerInput {
  if (!state.target) {
    state.stuckTicks = 0;
    state.totalTicks = 0;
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

  const dx = state.target.x - player.x;
  const dy = state.target.y - player.y;
  const dist = Math.hypot(dx, dy);

  if (ctx.movementMode === 'platform') {
    const HORIZ_ARRIVAL = 0.45;
    const groundedLike = Math.abs(player.vy) < 0.25;
    const falling = player.vy > 0.45;

    // 1. Horizontal arrival over or under the tapped point.
    if (Math.abs(dx) <= HORIZ_ARRIVAL) {
      if (dy < -0.55) {
        // Tap directly above: pulse a clean jump and clear once triggered.
        setTapMoveTarget(state, undefined);
        return queueJumpPulse(input, 0);
      }
      if (dy > 0.85 && groundedLike) {
        // Tap directly below while standing: drop through one-way ledge.
        setTapMoveTarget(state, undefined);
        return { ...input, moveX: 0, moveY: 1 };
      }
      if (Math.abs(dy) <= 1.25 || groundedLike) {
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
    if (dy > 1.0 && Math.abs(dx) < 1.8 && groundedLike) {
      return { ...input, moveX, moveY: 1 };
    }

    // 4. Rising-edge jump pulses (Slot 0) instead of latching moveY = -1:
    //    - Elevated target within jump runway (grounded first jump OR falling double-jump)
    //    - Unexpected fall across a gap while target is ahead and not below
    //    - Blocked against a step or vertical wall
    const wantsElevatedJump =
      dy < -0.75 && Math.abs(dx) <= 3.6 && (groundedLike || (falling && dy < -1.05)) && state.ticksSinceJump >= 7;
    const wantsGapJump =
      player.vy > 1.2 && dy < 0.8 && Math.abs(dx) > 1.1 && state.ticksSinceJump >= 8;
    const wantsObstacleJump = state.stuckTicks >= 5 && state.ticksSinceJump >= 9;

    if (wantsElevatedJump || wantsGapJump || wantsObstacleJump) {
      state.ticksSinceJump = 0;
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

function queueJumpPulse(input: PlayerInput, moveX: number): PlayerInput {
  const slotPresses = input.slotPresses.includes(0) ? input.slotPresses : [...input.slotPresses, 0];
  return { ...input, moveX, moveY: 0, slotPresses };
}
