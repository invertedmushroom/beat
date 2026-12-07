import { describe, expect, it } from 'vitest';
import type { PlayerInput } from '../engine/protocol';
import { applyTapMove, createTapMoveState, setTapMoveTarget } from './tapMove';

function neutralInput(): PlayerInput {
  return {
    sequence: 1,
    moveX: 0,
    moveY: 0,
    aimDx: 1,
    aimDy: 0,
    sampledAtMs: 0,
    castSlots: [],
    slotPresses: [],
    slotReleases: [],
  };
}

describe('platformer tap-to-move hardening', () => {
  it('emits rising-edge jump pulses (slot 0) for elevated ledges and mid-air double jumps', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 2.0, y: -1.8 });

    // Grounded approach within 3.6 m runway -> pulses slot 0 jump while moving right.
    const first = applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 3, vy: 0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(first.moveX).toBe(1);
    expect(first.slotPresses).toEqual([0]);

    // Next tick immediately after jump -> does NOT spam jump again during cooldown.
    const next = applyTapMove(state, neutralInput(), { x: 0.3, y: -0.4, vx: 3, vy: -8, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(next.slotPresses).toEqual([]);

    // After 7 ticks when starting to fall while still well below target -> triggers mid-air double-jump pulse.
    for (let i = 0; i < 6; i++) {
      applyTapMove(state, neutralInput(), { x: 0.8 + i * 0.1, y: -0.6, vx: 3, vy: -2, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    }
    const doubleJump = applyTapMove(state, neutralInput(), { x: 1.5, y: -0.5, vx: 3, vy: 1.0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(doubleJump.slotPresses).toEqual([0]);
  });

  it('drops through one-way ledges when tapping below and jumps across unexpected gaps', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 0.1, y: 1.5 });
    const drop = applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(drop.moveY).toBe(1);
    expect(state.target).toBeUndefined();

    // Stepping off an edge while running toward a target across a chasm triggers a gap jump.
    setTapMoveTarget(state, { x: 5.0, y: 0 });
    const gapJump = applyTapMove(state, neutralInput(), { x: 0, y: 0.2, vx: 5, vy: 2.0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(gapJump.moveX).toBe(1);
    expect(gapJump.slotPresses).toEqual([0]);
  });

  it('cancels unreachable targets after prolonged obstruction and yields to manual input', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 8, y: 0 });
    for (let i = 0; i < 26; i++) {
      applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    }
    expect(state.target).toBeUndefined();

    // Explicit manual moveX immediately cancels an active tap target.
    setTapMoveTarget(state, { x: 8, y: 0 });
    const manual = applyTapMove(state, { ...neutralInput(), moveX: -1 }, { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0 }, { movementMode: 'platform' });
    expect(manual.moveX).toBe(-1);
    expect(state.target).toBeUndefined();
  });
});
