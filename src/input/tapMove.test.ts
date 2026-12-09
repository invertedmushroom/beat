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
    expect(state.rejectedTarget).toBeUndefined();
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
    expect(state.rejectedTarget).toBeUndefined();
  });

  it('follows A* planned waypoints across walk, jump, oneWayDrop, and arrival without stray end-hops', () => {
    const state = createTapMoveState();
    setTapMoveTarget(
      state,
      { x: 6, y: 2.0 },
      { x: 0, y: 2.0 },
      [
        { x: 2.0, y: 2.0, action: 'walk' },
        { x: 3.5, y: 0.4, action: 'jump' },
        { x: 4.0, y: 2.0, action: 'oneWayDrop' },
        { x: 6.0, y: 2.0, action: 'walk' },
      ],
    );

    // Waypoint 0: walk right toward x = 2.0 without jumping.
    const w0 = applyTapMove(state, neutralInput(), { x: 0, y: 2.0, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    expect(w0.moveX).toBe(1);
    expect(w0.slotPresses).toEqual([]);

    // Arrive at waypoint 0 -> advances to waypoint 1 (jump to 3.5, 0.4) and triggers takeoff jump.
    const w1 = applyTapMove(state, neutralInput(), { x: 2.0, y: 2.0, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 1 } }, { movementMode: 'platform' });
    expect(w1.moveX).toBe(1);
    expect(w1.slotPresses).toEqual([0]);

    // Land at waypoint 1 -> advances to waypoint 2 (oneWayDrop at x = 4.0) and presses down.
    const w2 = applyTapMove(state, neutralInput(), { x: 3.55, y: 0.42, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 2 } }, { movementMode: 'platform' });
    expect(w2.moveY).toBe(1);
    expect(w2.slotPresses).toEqual([]);

    // Drop down to y = 2.0 -> advances to final walk waypoint (6.0, 2.0), walks there, and stops cleanly.
    const w3Walk = applyTapMove(state, neutralInput(), { x: 4.0, y: 2.0, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 3 } }, { movementMode: 'platform' });
    expect(w3Walk.moveX).toBe(1);
    expect(w3Walk.slotPresses).toEqual([]);

    const done = applyTapMove(state, neutralInput(), { x: 5.9, y: 2.0, vx: 4, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 4 } }, { movementMode: 'platform' });
    expect(done.moveX).toBe(0);
    expect(done.slotPresses).toEqual([]);
    expect(state.target).toBeUndefined();
    expect(state.waypoints).toEqual([]);
  });

  it('starts toward the shaft when the route to an overhead platform begins with a walk', () => {
    const state = createTapMoveState();
    const rider = { x: -30, y: 5.29, vx: 0, vy: 0, facingDx: 1, facingDy: 0 };
    const goal = { x: -30, y: -2.31 };
    setTapMoveTarget(state, goal, rider, [
      { x: -27, y: rider.y, action: 'walk' }, { ...goal, action: 'doubleJump' },
    ]);
    const input = applyTapMove(state, neutralInput(), rider, { movementMode: 'platform' });
    expect(input.moveX).toBe(1);
    expect(input.slotPresses).toEqual([]);
  });

  it('executes apex-timed doubleJump waypoints only when still below the planned ledge', () => {
    const state = createTapMoveState();
    setTapMoveTarget(
      state,
      { x: 2.2, y: -2.8 },
      { x: 0, y: 0 },
      [{ x: 2.2, y: -2.8, action: 'doubleJump' }],
    );

    const takeoff = applyTapMove(state, neutralInput(), { x: 0, y: 0, vx: 2, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    expect(takeoff.slotPresses).toEqual([0]);

    for (let i = 0; i < 9; i++) {
      const rising = applyTapMove(state, neutralInput(), { x: 0.8 + i * 0.1, y: -1.4, vx: 3, vy: -3, facingDx: 1, facingDy: 0, anim: { clip: 'jump', startTick: 1 } }, { movementMode: 'platform' });
      expect(rising.slotPresses).toEqual([]);
    }

    const airJump = applyTapMove(state, neutralInput(), { x: 1.8, y: -1.5, vx: 3, vy: 0.7, facingDx: 1, facingDy: 0, anim: { clip: 'fall', startTick: 10 } }, { movementMode: 'platform' });
    expect(airJump.slotPresses).toEqual([0]);
  });

  it('cancels active tap target immediately on level transition or respawn (pass.beat regression)', () => {
    const state = createTapMoveState();
    setTapMoveTarget(state, { x: 16, y: 2.29 }, { x: 12, y: 2.29, respawnTick: 0 });
    const moving = applyTapMove(state, neutralInput(), { x: 14.2, y: 2.29, vx: 6.4, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 10 }, respawnTick: 0 }, { movementMode: 'platform' });
    expect(moving.moveX).toBe(1);

    // Stage transition teleports rider to next stage spawn (-56, 1.9) with new respawnTick.
    const transitioned = applyTapMove(state, neutralInput(), { x: -56, y: 1.9, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 594 }, respawnTick: 594 }, { movementMode: 'platform' });
    expect(transitioned.moveX).toBe(0);
    expect(transitioned.slotPresses).toEqual([]);
    expect(state.target).toBeUndefined();
    expect(state.rejectedTarget).toBeUndefined();
  });

  it('never jumps repeatedly in place when unreachable or blocked on a jump waypoint', () => {
    // A closed gate can make a destination unreachable.
    const gated = createTapMoveState();
    setTapMoveTarget(gated, { x: 8, y: 2.0 }, { x: 0, y: 2.0 }, []);
    expect(gated.target).toBeUndefined();
    expect(gated.rejectedTarget).toEqual({ x: 8, y: 2 });

    // 2. Blocked jump waypoint caps retries at 2 instead of looping 5+ jumps in place.
    const blockedWp = createTapMoveState();
    setTapMoveTarget(blockedWp, { x: 0, y: -3.0 }, { x: 0, y: 0 }, [{ x: 0, y: -3.0, action: 'jump' }]);
    let wpJumps = 0;
    for (let i = 0; i < 120; i++) {
      // Simulate landing every 10 ticks at the same position with no progress.
      const grounded = i % 10 === 0;
      const out = applyTapMove(blockedWp, neutralInput(), {
        x: 0,
        y: grounded ? 0 : -1.0,
        vx: 0,
        vy: grounded ? 0 : -2,
        facingDx: 1,
        facingDy: 0,
        anim: { clip: grounded ? 'idle' : 'jump', startTick: i },
      }, { movementMode: 'platform' });
      if (out.slotPresses.includes(0)) wpJumps += 1;
    }
    expect(wpJumps).toBeLessThanOrEqual(2);
    expect(blockedWp.target).toBeUndefined();
    expect(blockedWp.rejectedTarget).toEqual({ x: 0, y: -3 });
  });

  it('stops a blocked walk without turning the tap into a jump', () => {
    const state = createTapMoveState();
    const rider = { x: 0, y: 2, vx: 0, vy: 0, facingDx: 1, facingDy: 0 };
    const goal = { x: 3, y: 2 };
    setTapMoveTarget(state, goal, rider, [{ ...goal, action: 'walk' }]);
    for (let i = 0; i < 30; i++) {
      expect(applyTapMove(state, neutralInput(), rider, { movementMode: 'platform' }).slotPresses).toEqual([]);
    }
    expect(state.target).toBeUndefined();
  });

  it('walks without jumping for loosely high horizontal taps, rejects high taps behind closed gates, and preserves upper-ledge A* routes', () => {
    // 1. Loose horizontal tap 1.45 m above rider center (under 1.65 m sky threshold) -> follows floor walk with 0 jumps.
    const looseWalk = createTapMoveState();
    const rider = { x: 0, y: 2.29, vx: 0, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'idle', startTick: 0 } };
    setTapMoveTarget(looseWalk, { x: 6, y: 0.84 }, rider, [{ x: 6, y: 2.29, action: 'walk' }]);
    expect(looseWalk.jumpTapPhase).toBeUndefined();
    const step1 = applyTapMove(looseWalk, neutralInput(), { ...rider, x: 3.0 }, { movementMode: 'platform' });
    expect(step1.moveX).toBe(1);
    expect(step1.slotPresses).toEqual([]);
    const step2 = applyTapMove(looseWalk, neutralInput(), { ...rider, x: 5.0 }, { movementMode: 'platform' });
    expect(step2.moveX).toBe(1);
    expect(step2.slotPresses).toEqual([]);

    // 2. High tap behind a closed gate (planner returned empty route) while grounded -> rejected cleanly, no run-up jump.
    const closedGate = createTapMoveState();
    setTapMoveTarget(closedGate, { x: 8, y: -0.5 }, rider, []);
    expect(closedGate.target).toBeUndefined();
    expect(closedGate.jumpTapPhase).toBeUndefined();

    // 3. Tapping an upper ledge whose nearest graph node is 1.8 m away horizontally -> keeps the A* cave route.
    const ledgeRoute = createTapMoveState();
    const waypoints = [
      { x: 4, y: 2.29, action: 'walk' as const },
      { x: 2.2, y: -1.5, action: 'doubleJump' as const },
    ];
    setTapMoveTarget(ledgeRoute, { x: 0.4, y: -1.5 }, rider, waypoints);
    expect(ledgeRoute.jumpTapPhase).toBeUndefined();
    expect(ledgeRoute.waypoints).toEqual(waypoints);
  });

  it('fires an immediate sideways double-jump when tapping open air above while already airborne', () => {
    const state = createTapMoveState();
    const airborneRider = { x: 0, y: 0.4, vx: 1.5, vy: -2.0, facingDx: 1, facingDy: 0, anim: { clip: 'jump', startTick: 4 } };
    // Tapping diagonally up-right in open air while airborne triggers 'airJump' right away.
    setTapMoveTarget(state, { x: 4.0, y: -1.0 }, airborneRider, [{ x: 4.0, y: 2.29, action: 'walk' }]);
    expect(state.jumpTapPhase).toBe('airJump');

    const first = applyTapMove(state, neutralInput(), airborneRider, { movementMode: 'platform' });
    expect(first.slotPresses).toEqual([0]);
    expect(first.moveX).toBe(1);
    expect(state.jumpTapPhase).toBe('steer');

    // Subsequent ticks steer smoothly toward x = 4.0 with no extra jump pulses.
    const steer = applyTapMove(state, neutralInput(), { ...airborneRider, x: 1.8, y: -0.6, vy: -4.0 }, { movementMode: 'platform' });
    expect(steer.slotPresses).toEqual([]);
    expect(steer.moveX).toBe(1);
  });

  it('walks the final offset without a stray hop after landing on an upper jump waypoint', () => {
    const state = createTapMoveState();
    setTapMoveTarget(
      state,
      { x: 3.5, y: 0.4 },
      { x: 1.8, y: 2.0 },
      [{ x: 3.5, y: 0.4, action: 'jump' }],
    );

    // Takeoff from lower floor fires exactly one jump.
    const takeoff = applyTapMove(state, neutralInput(), { x: 1.8, y: 2.0, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 0 } }, { movementMode: 'platform' });
    expect(takeoff.slotPresses).toEqual([0]);

    // Advance airborne ticks so ticksSinceJump >= 7 when landing.
    for (let i = 1; i <= 8; i++) {
      applyTapMove(state, neutralInput(), { x: 1.8 + i * 0.14, y: 0.6, vx: 3, vy: i < 5 ? -3 : 2, facingDx: 1, facingDy: 0, anim: { clip: i < 5 ? 'jump' : 'fall', startTick: 1 } }, { movementMode: 'platform' });
    }

    // Land on the upper platform 0.55 m short of the final waypoint (outside 0.45 m arrival tolerance):
    // must walk cleanly to x = 3.5 without firing a second stray jump!
    const landedShort = applyTapMove(state, neutralInput(), { x: 2.95, y: 0.4, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 9 } }, { movementMode: 'platform' });
    expect(landedShort.moveX).toBe(1);
    expect(landedShort.slotPresses).toEqual([]);

    const arrived = applyTapMove(state, neutralInput(), { x: 3.4, y: 0.4, vx: 3, vy: 0, facingDx: 1, facingDy: 0, anim: { clip: 'run', startTick: 10 } }, { movementMode: 'platform' });
    expect(arrived.moveX).toBe(0);
    expect(arrived.slotPresses).toEqual([]);
    expect(state.target).toBeUndefined();
  });
});
