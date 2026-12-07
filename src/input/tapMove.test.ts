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
  it('emits rising-edge jump for tall ledges and apex-timed double jump only when still short', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 2.0, y: -2.8 }, { x: 0, y: 0 });

    // Grounded approach within 3.8 m runway -> pulses slot 0 jump while moving right.
    const first = applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    expect(first.moveX).toBe(1);
    expect(first.slotPresses).toEqual([0]);

    // While ascending (even near apex vy=0 with clip='jump') -> must NOT waste double jump.
    for (let i = 0; i < 10; i++) {
      const rising = applyTapMove(state, neutralInput(), { x: 0.4 + i * 0.1, y: -1.4, vx: 3, vy: i === 9 ? 0 : -4, facingDx: 1, facingDy: 0, anim: { clip: 'jump', startTick: 1 } }, { movementMode: 'platform' });
      expect(rising.slotPresses).toEqual([]);
    }

    // Once descending past apex while still > 1.15 m below the tall ledge -> triggers double jump.
    const doubleJump = applyTapMove(state, neutralInput(), { x: 1.5, y: -1.4, vx: 3, vy: 0.8, facingDx: 1, facingDy: 0, anim: { clip: 'fall', startTick: 11 } }, { movementMode: 'platform' });
    expect(doubleJump.slotPresses).toEqual([0]);
  });

  it('does not double-jump mid-air or hop at arrival after tapping up then tapping a distant floor spot', () => {
    const state = createTapMoveState();
    // 1. Explicit tap directly above -> jumps cleanly.
    setTapMoveTarget(state, { x: 0, y: -2.0 }, { x: 0, y: 2.29 });
    const jumpUp = applyTapMove(state, neutralInput(), { x: 0, y: 2.29, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 0 } }, { movementMode: 'platform' });
    expect(jumpUp.slotPresses).toEqual([0]);

    // 2. While falling in mid-air, tap a distant floor spot at head height (y = 1.6 vs center 2.29 -> dy = -0.69).
    setTapMoveTarget(state, { x: 6.0, y: 1.6 }, { x: 0, y: 1.2 });
    const falling = applyTapMove(state, neutralInput(), { x: 0, y: 1.2, vx: 0, vy: 3.5, facingDx: 1, facingDy: 0, anim: { clip: 'fall', startTick: 5 } }, { movementMode: 'platform' });
    // Must NOT fire a stray mid-air gap jump while landing from an intentional jump!
    expect(falling.slotPresses).toEqual([]);
    expect(falling.moveX).toBe(1);

    // 3. Upon landing and reaching x = 6.0, must arrive cleanly with ZERO stray end-hop.
    const arrived = applyTapMove(state, neutralInput(), { x: 5.8, y: 2.29, vx: 6, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 12 } }, { movementMode: 'platform' });
    expect(arrived.slotPresses).toEqual([]);
    expect(arrived.moveX).toBe(0);
    expect(state.target).toBeUndefined();
  });

  it('clears a modest wall in a single jump without wasting double jump', () => {
    const state = createTapMoveState();
    // Small 1.5 m step/wall ahead: single jump reaches y = 0.5, target top is y = 0.6.
    setTapMoveTarget(state, { x: 2.2, y: 0.6 }, { x: 0, y: 2.29 });
    const takeoff = applyTapMove(state, neutralInput(), { x: 0, y: 2.29, vx: 5, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    expect(takeoff.slotPresses).toEqual([0]);

    // Near apex at y = 0.55 (already at target elevation) -> descending does NOT trigger double jump.
    for (let i = 0; i < 11; i++) {
      const mid = applyTapMove(state, neutralInput(), { x: 1.4, y: 0.55, vx: 5, vy: i < 9 ? -2 : 0.8, facingDx: 1, facingDy: 0, anim: { clip: i < 9 ? 'jump' : 'fall', startTick: 1 } }, { movementMode: 'platform' });
      expect(mid.slotPresses).toEqual([]);
    }
  });

  it('drops through one-way ledges when tapping below and coyote-jumps when walking off a ledge', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 0.1, y: 1.5 }, { x: 0, y: 0 });
    const drop = applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 0 } }, { movementMode: 'platform' });
    expect(drop.moveY).toBe(1);
    expect(state.target).toBeUndefined();

    // Grounded running right, then walking off an edge toward a target across a chasm -> triggers gap jump.
    setTapMoveTarget(state, { x: 5.0, y: 0 }, { x: -1, y: 0 });
    applyTapMove(state, neutralInput(), { x: -0.5, y: 0, vx: 5, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    const gapJump = applyTapMove(state, neutralInput(), { x: 0, y: 0.2, vx: 5, vy: 2.0, facingDx: 1, facingDy: 0, anim: { clip: 'fall', startTick: 1 } }, { movementMode: 'platform' });
    expect(gapJump.moveX).toBe(1);
    expect(gapJump.slotPresses).toEqual([0]);
  });

  it('cancels unreachable targets after prolonged obstruction and yields to manual input', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 8, y: 0 }, { x: 0, y: 0 });
    for (let i = 0; i < 26; i++) {
      applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 0 } }, { movementMode: 'platform' });
    }
    expect(state.target).toBeUndefined();

    // Explicit manual moveX immediately cancels an active tap target.
    setTapMoveTarget(state, { x: 8, y: 0 }, { x: 0, y: 0 });
    const manual = applyTapMove(state, { ...neutralInput(), moveX: -1 }, { x: 0, y: 0, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 0 } }, { movementMode: 'platform' });
    expect(manual.moveX).toBe(-1);
    expect(state.target).toBeUndefined();
  });
});
