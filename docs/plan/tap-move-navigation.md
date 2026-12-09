# Tap-to-move navigation plan

Surface targeting, sideways jumps to airborne destinations, and rejected-tap feedback are implemented. The shared follower is a possible follow-up if an execution defect reproduces or a second NPC movement type needs planned platform routes.

## Problem

Every level can be finished with `tap-move`, but two cases are cumbersome or impossible:

- **Drop-down tap:** the rider stands on a ledge and the floor below is off-screen or far below the tap.
- **Sideways-jump tap:** the rider wants to jump across a gap at roughly the same height.

Keyboard movement handles both cases well.

## Findings

These findings describe the original implementation at `e899140`. The verification below covers the current implementation.

| # | Finding | Where |
| - | ------- | ----- |
| F1 | A tap goal is the nearest node by radius: score `hypot(dx, dy * 1.5)`, limit 6.5. A tap in open air just below the rider's ledge resolves to that ledge. A tap more than 4.3 m above a floor resolves to no node. | [`nearestNodeId`](../../src/games/platformer/navGraph.ts) |
| F2 | When the start node equals the goal node and the tap is more than 1.25 m below the node, `findNavPath` returns `undefined`. | [`findNavPath`, `finalWalkTarget`](../../src/games/platformer/navGraph.ts) |
| F3 | When the planner returns no route and the rider is grounded, `setTapMoveTarget` clears the target. The player sees nothing. Give-ups during a route (stuck, no progress, tick limits) are equally silent. | [`setTapMoveTarget`, `classifyJumpTap`](../../src/input/tapMove.ts) |
| F4 | The "tap below drops through" and gap-jump heuristics in `applyTapMove` run only for games without a planner. The platformer always has a planner. | [`applyTapMove`](../../src/input/tapMove.ts) |
| F5 | A grounded tap becomes a jump only when the tap is more than 1.65 m above the rider (0.85 m when overhead). A level tap across a gap depends entirely on a precomputed `jump` edge. | [`classifyJumpTap`](../../src/input/tapMove.ts) |
| F6 | The rider and the climber each own a waypoint follower. The two followers use different tolerances (table below). | [`followPlannedPlatformWaypoints`](../../src/input/tapMove.ts), [`stepClimber`](../../src/games/platformer/npcs.ts) |
| F7 | Replay playback executes no inputs or physics, so a change to climber navigation leaves existing `.beat` files valid. | [replays.md](../guide/replays.md) |

Current follower tolerances (F6):

| Rule | Rider | Climber |
| ---- | ----- | ------- |
| Horizontal reach before a `jump`, `doubleJump` or `oneWayDrop` | 0.65 m | 0.25 m |
| Horizontal reach otherwise | 0.65 m (0.45 m on the final waypoint) | 0.65 m |
| Below-waypoint reach, upward waypoint | 0.35 m grounded, −0.02 m airborne | 0.35 m |
| Below-waypoint reach, other waypoint | 0.85 m (`drop`, `oneWayDrop`), 1.05 m (rest) | 0.95 m |
| Ground takeoff cooldown | 7 ticks | 8 ticks |
| Air jump condition | `vy >= 0.35`, `dy < -0.15`, 9 ticks | `vy >= 0.25`, once per airtime, 8 ticks |
| `bouncePad` waypoint | walks onto the pad | centres on the safe side of the pad |
| Actuator | `PlayerInput` | Rapier velocity, context steering |

Both followers share the takeoff rule `dy < -0.35 || (noJumpYet && |dx| > 1.2)` and the rule that holds the index while airborne before a launch waypoint.

## Implemented and verified

- A cave rider standing on the upper shaft shelf used to receive a route with no drop for a tap between shelves. The same tap now produces a one-way drop, and the rider comes to rest on the next shelf in Rapier. The campaign audit also checks the destination of open-air taps on ungated drop edges in every level. [Physics regression](../../src/games/platformer/platformer.test.ts) · [Goal audit](../../src/games/platformer/navGraph.test.ts)
- Tap selection checks direct hazard taps and the live ferry first. For static geometry it selects the first surface at or under the tap column, uses the standable span there, and passes its node to both route searches. Where the projection has no standable span, the previous radius-based lookup handles loose taps. A rider can still tap above themselves to jump. NPC chase targets keep their existing position-based lookup. [Tap selection](../../src/games/platformer/tapSurface.ts) · [Route search](../../src/games/platformer/navGraph.ts)
- A rejected tap or a route that exhausts its retries shows a short red cross. The touchscreen browser test taps behind a closed sluice gate and checks the canvas at the finger. [Browser test](../../tests/platformer.spec.ts) · [Control feedback](../guide/controls.md)
- The rider landed from a run-up in both directions across a three-metre gap. All 13 qualifying ungated level-jump edges between disjoint spans also reached their tapped landing from the middle of the approach in the current campaign. [Physics cases](../../src/games/platformer/platformer.test.ts)
- A grounded rider tapping open air beyond a static ledge can request one jump through the raw pointer position. A surface within 1.25 m below the tap (measured to the rider's standing height), or a tap more than a rider half-height below the start, keeps the surface route. The planner tries takeoffs on the current span and checks the descending crossing with the rider's current speed and jump strength. A blocked arc rejects the tap. The Floodgate touchscreen test waits for the ferry to leave, taps three metres over open water, and checks that the rider passes through the point on descent. [Air tap planner](../../src/games/platformer/airTap.ts) · [Physics cases](../../src/games/platformer/platformer.test.ts) · [Browser test](../../tests/platformer.spec.ts)

## Possible shared waypoint follower

The current sideways-gap cases pass with the existing rider timing. Revisit this extraction when a failing route demonstrates duplicated execution logic or a new NPC needs the same platform traversal. Walkers already steer along their ledge and drones steer in free flight.

Extract the shared decision into a pure module, proposed at `src/games/navWaypointFollower.ts` beside `GameNavWaypoint` in [types.ts](../../src/games/types.ts):

- `advanceWaypointIndex(path, index, pose, tolerances)` returns the next index.
- `decideWaypointIntent(path, index, pose, memory, tolerances)` returns `{ moveDir, jump: 'none' | 'ground' | 'air', dropThrough }`.
- `pose` is `{ x, y, vx, vy, grounded }`. `tolerances` is a data record per actor (`RIDER_FOLLOW`, `CLIMBER_FOLLOW`).
- The rider maps the intent to `PlayerInput`. The climber maps the intent to velocity.
- Each caller keeps its own actuator code and failure policy: tap cancel for the rider, replan for the climber, plus the climber's context steering, pad centring, crate hop, lip hop and one-way nudge.

Preserve each actor's tolerances during extraction. Verify both actors with the [Rapier edge audit](../../src/games/platformer/navAudit.test.ts) and the rider's [full-route tests](../../src/games/platformer/platformer.test.ts). Tune a tolerance separately when a failing run-up or landing identifies which actor needs the change.

## Constraints

- Keep each extracted function at cyclomatic complexity 10 or below.
- Actor differences travel as tolerance data. A boolean such as `isNpc` is control coupling and is out.
- `src/input/` stays game-agnostic. The follower takes `GameNavWaypoint` and knows nothing about `PlatformerLevel`.
- Routes stay transient. `PlatformerState` and the snapshot codec gain no fields.

## Validation

```
npx vitest run src/input/tapMove.test.ts src/render/CanvasRenderer.test.ts src/games/platformer/navGraph.test.ts src/games/platformer/navAudit.test.ts src/games/platformer/platformer.test.ts
npm run test:e2e -- tests/platformer.spec.ts -g "Floodgate touch controls"
npm run build
npm run lint:structural
```

## Later, not in this plan

These proposals extend gesture control and visibility on touch devices.

- **Hold to steer:** a held pointer steers straight toward the finger, and a quick tap still plans a route. `PointerWorldAdapter` listens to `pointerdown` only today.
- **Drag path preview.** Surfacer's Godot 3 implementation tracks the raw pointer, the selected position on a surface and a candidate path. Beat could use that distinction to show the landing while the player drags.
- **Touch look-down:** reuse the edge-peek offset in [camera.ts](../../src/render/camera.ts) for a held pointer near the bottom edge. Edge peek is mouse-only today.
- **Nearest reachable fallback:** when the tap goal has no route, walk to the closest reachable point instead of rejecting the tap.
