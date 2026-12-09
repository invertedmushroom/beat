import type RAPIER from '@dimforge/rapier2d-compat';
import {
  CONTEXT_SLOTS,
  clearContextMap,
  createContextMap,
  resolveContextHeading,
  solveInterceptLead,
  writeDirectionalDanger,
  writeDirectionalInterest,
  writeStrafeInterest,
  writeThreatCorridorDanger,
} from '../../engine/contextSteering';
import type { GameInitContext } from '../types';
import { isDoorOpen, type NpcSpec, type PlatformerLevel, type Rect } from './levelSchema';
import { findNavPath, getPlatformerNavGraph, type NavWaypoint, type TraversalProfile } from './navGraph';
import type { BoltState, NpcState, NpcStates } from './state';

type Context = Pick<GameInitContext, 'world' | 'rapier'>;
export type TargetPose = { id: string; x: number; y: number; vx: number; vy: number };
export type MovingThreat = { x: number; y: number; vx: number; vy: number; radius: number };

const GRAVITY = 28;
const MAX_FALL = 16;
const MAX_NPC_SPEED = 18;
const CLIMBER_JUMP_SPEED = 10.5;
const CLIMBER_AIR_JUMP_SPEED = 9.6;
const CLIMBER_PAD_JUMP_SPEED = 16.8;
const NAV_REPLAN_TICKS = 12;
const NAV_FAILED_COOLDOWN_TICKS = 18;
const CHASE_DISENGAGE_MULT = 1.45;
export const DRONE_CHARGE_TICKS = 14;
export const DRONE_BOLT_SPEED = 11.5;
const DRONE_BOLT_LIFETIME = 75;
const STUN_DURATION_TICKS = 150;

export function npcTraversalProfile(spec: NpcSpec): TraversalProfile {
  return {
    halfWidth: spec.width / 2,
    halfHeight: spec.height / 2,
    runSpeed: spec.speed ?? 3.4,
    gravity: GRAVITY,
    jumpSpeed: CLIMBER_JUMP_SPEED,
    airJumpSpeed: CLIMBER_AIR_JUMP_SPEED,
    airJumps: 1,
    padJumpSpeed: CLIMBER_PAD_JUMP_SPEED,
  };
}

export class NpcActor {
  readonly body: RAPIER.RigidBody;
  readonly collider: RAPIER.Collider;
  facing: -1 | 1;
  stunUntil: number | undefined;
  heldBy: string | undefined;
  chargeTicks = 0;
  cooldownUntil = 0;
  aimDx = -1;
  aimDy = 0;
  private ignoreRiderId: string | undefined;
  private ignoreRiderUntil = -10;
  private readonly steerMemory = new Float64Array(CONTEXT_SLOTS);
  private readonly contextMap = createContextMap();
  private readonly traversalProfile: TraversalProfile;
  private navPath: NavWaypoint[] = [];
  private navIndex = 0;
  private navReplannedAt = -999;
  private navUnreachableUntil = -999;
  private lastDoorMask = -1;
  private lastJumpTick = -20;
  private waypointJumped = false;
  private usedAirJump = false;
  private stuckTicks = 0;
  private chasedRiderId: string | undefined;
  private blockedChaseUntil = -999;
  private patrolHomeX: number;
  private patrolHomeY: number;
  private returningHome = false;
  /** Transient counter for diagnostics/tests; never replicated in wire snapshots. */
  navSearchCount = 0;

  constructor(private readonly ctx: Context, readonly spec: NpcSpec, restored?: NpcState) {
    const { world, rapier } = ctx;
    this.traversalProfile = npcTraversalProfile(spec);
    const x = restored?.x ?? spec.x;
    const y = restored?.y ?? spec.y;
    this.patrolHomeX = spec.x;
    this.patrolHomeY = spec.y;
    this.facing = restored?.facing ?? -1;
    this.stunUntil = restored?.stunUntil;
    this.heldBy = restored?.heldBy;
    this.chargeTicks = restored?.chargeTicks ?? 0;
    this.cooldownUntil = restored?.cooldownUntil ?? 0;
    this.aimDx = restored?.aimDx ?? this.facing;
    this.aimDy = restored?.aimDy ?? 0;
    this.body = world.createRigidBody(
      rapier.RigidBodyDesc.dynamic()
        .lockRotations()
        .setCanSleep(false)
        .setLinearDamping(spec.kind === 'drone' ? 0.5 : 0.35)
        .setTranslation(x, y)
        .setLinvel(restored?.vx ?? 0, restored?.vy ?? 0),
    );
    this.collider = world.createCollider(
      rapier.ColliderDesc.cuboid(spec.width / 2, spec.height / 2)
        // Membership 0x0004, filter 0xFFFD: collides with solids/crates/NPCs but excludes kinematic rider capsules (0x0002)
        // so landing on a stunned NPC never triggers a Rapier floor-pinch rocket impulse.
        .setCollisionGroups(0x0004_fffd)
        // Zero effective friction (Min combine rule against default 0.5 walls) prevents dynamic NPC boxes
        // from gluing mid-air to vertical walls; horizontal ground damping is controlled explicitly in step().
        .setFriction(0)
        .setFrictionCombineRule(rapier.CoefficientCombineRule.Min)
        .setRestitution(0.04)
        .setDensity(1.2)
        .setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL)
        .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS),
      this.body,
    );
    if (this.heldBy) this.collider.setEnabled(false);
  }

  isStunned(tick: number): boolean {
    return (this.stunUntil ?? -1) > tick;
  }

  canBeTethered(tick: number): boolean {
    if (this.heldBy) return false;
    return this.spec.kind === 'drone' || this.isStunned(tick);
  }

  stun(tick: number, durationTicks = STUN_DURATION_TICKS, knockVx?: number, knockVy?: number) {
    this.stunUntil = Math.max(this.stunUntil ?? 0, tick + durationTicks);
    this.chargeTicks = 0;
    this.chasedRiderId = undefined;
    const v = this.body.linvel();
    this.body.setLinvel({ x: knockVx ?? v.x * 0.4, y: knockVy ?? Math.min(v.y, -2.5) }, true);
  }

  read(tick: number): NpcState {
    const p = this.body.translation();
    const v = this.body.linvel();
    return {
      x: p.x,
      y: p.y,
      vx: v.x,
      vy: v.y,
      facing: this.facing,
      ...(this.isStunned(tick) ? { stunUntil: this.stunUntil } : {}),
      ...(this.heldBy ? { heldBy: this.heldBy } : {}),
      ...(this.chargeTicks > 0 ? { chargeTicks: this.chargeTicks, aimDx: this.aimDx, aimDy: this.aimDy } : {}),
      ...(this.cooldownUntil > tick ? { cooldownUntil: this.cooldownUntil } : {}),
    };
  }

  reset(state: NpcState) {
    this.facing = state.facing;
    this.stunUntil = state.stunUntil;
    this.heldBy = state.heldBy;
    this.chargeTicks = state.chargeTicks ?? 0;
    this.cooldownUntil = state.cooldownUntil ?? 0;
    this.aimDx = state.aimDx ?? state.facing;
    this.aimDy = state.aimDy ?? 0;
    this.ignoreRiderId = undefined;
    this.ignoreRiderUntil = -10;
    this.steerMemory.fill(0);
    this.navPath = [];
    this.navIndex = 0;
    this.navReplannedAt = -999;
    this.navUnreachableUntil = -999;
    this.lastDoorMask = -1;
    this.lastJumpTick = -20;
    this.waypointJumped = false;
    this.usedAirJump = false;
    this.stuckTicks = 0;
    this.chasedRiderId = undefined;
    this.blockedChaseUntil = -999;
    this.patrolHomeX = this.spec.x;
    this.patrolHomeY = this.spec.y;
    this.returningHome = false;
    this.collider.setEnabled(!this.heldBy);
    this.body.setTranslation({ x: state.x, y: state.y }, true);
    this.body.setLinvel({ x: state.vx, y: state.vy }, true);
  }

  setHeld(playerId: string | undefined, pos?: { x: number; y: number }, vel?: { x: number; y: number }, tick = 0) {
    this.heldBy = playerId;
    this.chargeTicks = 0;
    if (playerId) this.stunUntil = Math.max(this.stunUntil ?? 0, tick + STUN_DURATION_TICKS);
    this.collider.setEnabled(!playerId);
    if (pos) this.body.setTranslation(pos, true);
    this.body.setLinvel(vel ?? { x: 0, y: 0 }, true);
  }

  followCarrier(x: number, y: number, tick: number) {
    this.stunUntil = Math.max(this.stunUntil ?? 0, tick + 60);
    this.body.setTranslation({ x, y }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
  }

  reelToward(targetX: number, targetY: number, speed: number, dt: number, tick: number): boolean {
    this.collider.setEnabled(false);
    this.chargeTicks = 0;
    this.stunUntil = Math.max(this.stunUntil ?? 0, tick + STUN_DURATION_TICKS);
    const pos = this.body.translation();
    const dx = targetX - pos.x;
    const dy = targetY - pos.y;
    const dist = Math.hypot(dx, dy);
    const step = speed * dt;
    if (dist <= Math.max(0.75, step)) {
      this.body.setTranslation({ x: targetX, y: targetY }, true);
      this.body.setLinvel({ x: 0, y: 0 }, true);
      return true;
    }
    this.body.setTranslation({ x: pos.x + (dx / dist) * step, y: pos.y + (dy / dist) * step }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
    return false;
  }

  ignoreRider(riderId: string, untilTick: number) {
    this.ignoreRiderId = riderId;
    this.ignoreRiderUntil = untilTick;
  }

  isIgnoringRider(riderId: string, tick: number): boolean {
    return this.ignoreRiderId === riderId && tick <= this.ignoreRiderUntil;
  }

  overlapsRect(rect: Rect): boolean {
    if (this.heldBy || !this.collider.isEnabled()) return false;
    const pos = this.body.translation();
    return Math.abs(pos.x - rect.x) <= (this.spec.width + rect.width) / 2 + 0.05
      && Math.abs(pos.y - rect.y) <= (this.spec.height + rect.height) / 2 + 0.08;
  }

  respawn() {
    this.heldBy = undefined;
    this.stunUntil = undefined;
    this.chargeTicks = 0;
    this.cooldownUntil = 0;
    this.ignoreRiderId = undefined;
    this.ignoreRiderUntil = -10;
    this.steerMemory.fill(0);
    this.navPath = [];
    this.navIndex = 0;
    this.navReplannedAt = -999;
    this.navUnreachableUntil = -999;
    this.lastDoorMask = -1;
    this.lastJumpTick = -20;
    this.waypointJumped = false;
    this.usedAirJump = false;
    this.stuckTicks = 0;
    this.chasedRiderId = undefined;
    this.blockedChaseUntil = -999;
    this.patrolHomeX = this.spec.x;
    this.patrolHomeY = this.spec.y;
    this.returningHome = false;
    this.collider.setEnabled(true);
    this.body.setTranslation({ x: this.spec.x, y: this.spec.y }, true);
    this.body.setLinvel({ x: 0, y: 0 }, true);
  }

  step(
    tick: number,
    dt: number,
    level: PlatformerLevel,
    switches: Readonly<Record<string, number>>,
    riders: readonly TargetPose[],
    threats: readonly MovingThreat[],
    isBeingReeled: boolean,
    hasLineOfSight: (from: { x: number; y: number }, to: { x: number; y: number }) => boolean,
    spawnBolt: (bolt: Omit<BoltState, 'id'>) => void,
    broken?: Readonly<Record<string, number>>,
    crates: readonly Rect[] = [],
  ) {
    if (this.heldBy || isBeingReeled) return;
    if (!this.collider.isEnabled()) this.collider.setEnabled(true);

    const pos = this.body.translation();
    if (pos.y > level.worldBounds.height / 2 + 0.4 || overlapsAny(pos.x, pos.y, this.spec.width, this.spec.height, level.hazards)) {
      this.respawn();
      return;
    }

    if (this.isStunned(tick)) {
      const v = this.body.linvel();
      const groundedLike = Math.abs(v.y) < 0.3;
      const nextVx = groundedLike ? (Math.abs(v.x) < 0.08 ? 0 : v.x * 0.86) : v.x * 0.99;
      const nextVy = Math.min(MAX_FALL, v.y + GRAVITY * dt);
      this.body.setLinvel({ x: nextVx, y: nextVy }, true);
      this.clampToBounds(level.worldBounds);
      return;
    }
    if (this.stunUntil !== undefined) {
      // Re-anchor patrol to its new area when waking up after being stunned, carried, or thrown.
      this.patrolHomeX = pos.x;
      this.patrolHomeY = pos.y;
      this.returningHome = false;
      this.stunUntil = undefined;
    }

    if (this.spec.kind === 'walker') {
      this.stepWalker(tick, dt, level, switches, riders, broken, crates);
    } else if (this.spec.kind === 'climber') {
      this.stepClimber(tick, dt, level, switches, riders, broken, crates);
    } else {
      this.stepDrone(tick, dt, level, switches, riders, threats, hasLineOfSight, spawnBolt, broken);
    }
    this.clampToBounds(level.worldBounds);
  }

  clampToBounds(bounds: PlatformerLevel['worldBounds']) {
    const pos = this.body.translation();
    if (!this.heldBy && pos.y > bounds.height / 2 + 0.4) {
      this.respawn();
      return;
    }
    const maxX = bounds.width / 2 - this.spec.width / 2 - 0.05;
    const minY = -bounds.height / 2 + this.spec.height / 2 + 0.05;
    const maxY = bounds.height / 2 - this.spec.height / 2 - 0.05;
    const clampedX = Math.max(-maxX, Math.min(maxX, pos.x));
    const clampedY = this.heldBy
      ? Math.max(minY, Math.min(maxY, pos.y))
      : Math.max(minY, pos.y);
    const v = this.body.linvel();
    let vx = clampedX !== pos.x ? 0 : v.x;
    let vy = clampedY !== pos.y && v.y < 0 ? 0 : v.y;
    const speed = Math.hypot(vx, vy);
    if (speed > MAX_NPC_SPEED) {
      const scale = MAX_NPC_SPEED / speed;
      vx *= scale;
      vy *= scale;
    }
    if (clampedX !== pos.x || clampedY !== pos.y) {
      this.body.setTranslation({ x: clampedX, y: clampedY }, true);
    }
    if (vx !== v.x || vy !== v.y) {
      this.body.setLinvel({ x: vx, y: vy }, true);
    }
  }

  private stepWalker(
    tick: number,
    dt: number,
    level: PlatformerLevel,
    switches: Readonly<Record<string, number>>,
    riders: readonly TargetPose[],
    broken?: Readonly<Record<string, number>>,
    crates: readonly Rect[] = [],
  ) {
    const pos = this.body.translation();
    const v = this.body.linvel();
    const aggro = this.spec.aggroRange ?? 7.5;
    const baseSpeed = this.spec.speed ?? 2.6;
    const feetY = pos.y + this.spec.height / 2;
    const grounded = isSupportedByFloor(level, pos.x, feetY, this.spec.width / 2) && Math.abs(v.y) < 0.35;
    const padUnder = this.spec.kind === 'walker' ? bouncePadAt(level, pos.x, feetY) : undefined;
    const target = nearestTarget(pos, riders, aggro, 2.4);

    clearContextMap(this.contextMap);

    // Cliff-drop, hazard, closed-door, bounce-pad lip, and wall Danger Masking (D = 1.0 prevents walking off ledges).
    const blockedDir: Record<-1 | 1, boolean> = { '-1': false, '1': false };
    for (const dir of [-1, 1] as const) {
      const probeX = pos.x + dir * (this.spec.width / 2 + 0.38);
      const safeFloor = hasFloorAt(level, probeX, feetY);
      const entersPad = this.spec.kind === 'walker'
        && !padUnder
        && bouncePadLipAhead(level, pos.x, feetY, dir, this.spec.width / 2);
      const blocked = isHorizontallyBlocked(level, switches, tick, probeX, pos.y, this.spec.height * 0.45, broken) || entersPad;
      const hazardAhead = overlapsAny(probeX, pos.y + 0.4, 0.6, 1.4, level.hazards);
      const outOfBounds = Math.abs(probeX) > level.worldBounds.width / 2 - 0.5;
      if ((!safeFloor && !padUnder) || blocked || hazardAhead || outOfBounds) {
        blockedDir[dir] = true;
        writeDirectionalDanger(this.contextMap, dir, 0, 1, 0.05);
      }
    }

    // Interest: escape off a bounce pad if nudged onto one; otherwise chase reachable riders or patrol safely.
    if (padUnder) {
      const homeClearOfPad = Math.abs(this.patrolHomeX - padUnder.x) > padUnder.width / 2 + 0.5;
      const escapeDir: -1 | 1 = homeClearOfPad
        ? (this.patrolHomeX < padUnder.x ? -1 : 1)
        : (pos.x < padUnder.x ? -1 : 1);
      this.facing = escapeDir;
      this.blockedChaseUntil = tick + 30;
      writeDirectionalInterest(this.contextMap, escapeDir, 0, 1);
    } else if (target && tick >= this.blockedChaseUntil) {
      const chaseDir: -1 | 1 = target.x < pos.x ? -1 : 1;
      if (!blockedDir[chaseDir]) {
        writeDirectionalInterest(this.contextMap, chaseDir, 0, 1);
      } else {
        // Target is blocked by a bounce pad, wall, or cliff: turn around cleanly with hysteresis instead of jittering on the lip.
        const fallbackDir: -1 | 1 = chaseDir === 1 ? -1 : 1;
        this.facing = fallbackDir;
        this.blockedChaseUntil = tick + 30;
        this.steerMemory.fill(0);
        writeDirectionalInterest(this.contextMap, fallbackDir, 0, 0.85);
      }
    } else {
      const offset = pos.x - this.patrolHomeX;
      const opposite: -1 | 1 = this.facing === 1 ? -1 : 1;
      if (blockedDir[this.facing] && !blockedDir[opposite]) {
        this.facing = opposite;
        this.steerMemory.fill(0);
      } else if (this.spec.patrolRadius > 0 && Math.abs(offset) >= this.spec.patrolRadius) {
        this.facing = offset > 0 ? -1 : 1;
      }
      writeDirectionalInterest(this.contextMap, this.facing, 0, 0.85);
    }

    const heading = resolveContextHeading(this.contextMap, this.steerMemory, { hysteresis: 0.72, dangerThreshold: 0.7 });
    let vx = 0;
    if (heading && Math.abs(heading.x) > 0.25) {
      const chosenDir: -1 | 1 = heading.x < 0 ? -1 : 1;
      this.facing = chosenDir;
      vx = chosenDir * (target && !padUnder && !blockedDir[chosenDir] ? baseSpeed * 1.28 : baseSpeed);
    }
    // If two NPCs collide head-on or wedge against a pinned crate while walking, flip cleanly instead of locking up.
    const stalled = grounded && Math.abs(vx) > 0.5 && Math.abs(v.x) < 0.35;
    this.stuckTicks = stalled ? this.stuckTicks + 1 : 0;
    if (this.stuckTicks >= 12 && !padUnder) {
      const opposite: -1 | 1 = this.facing === 1 ? -1 : 1;
      this.stuckTicks = 0;
      if (!blockedDir[opposite]) {
        this.facing = opposite;
        this.blockedChaseUntil = tick + 24;
        this.steerMemory.fill(0);
        vx = opposite * baseSpeed;
      }
    }
    let nextVy = Math.min(MAX_FALL, v.y + GRAVITY * dt);
    if (padUnder && grounded && tick - this.lastJumpTick >= 8) {
      // Hop cleanly off a bounce pad if a walker gets pushed or dropped onto one.
      nextVy = -6.2;
      this.lastJumpTick = tick;
    } else if (
      this.spec.kind === 'climber'
      && grounded
      && Math.abs(vx) > 0.5
      && tick - this.lastJumpTick >= 8
    ) {
      if (crateAhead(crates, pos.x, pos.y, feetY, Math.sign(vx), this.spec.width / 2, this.spec.height / 2)) {
        nextVy = -8.6;
        this.lastJumpTick = tick;
      } else if (bouncePadLipAhead(level, pos.x, feetY, Math.sign(vx), this.spec.width / 2)) {
        nextVy = -6.2;
        this.lastJumpTick = tick;
      }
    }
    this.body.setLinvel({ x: vx, y: nextVy }, true);
  }

  private stepClimber(
    tick: number,
    dt: number,
    level: PlatformerLevel,
    switches: Readonly<Record<string, number>>,
    riders: readonly TargetPose[],
    broken?: Readonly<Record<string, number>>,
    crates: readonly Rect[] = [],
  ) {
    const pos = this.body.translation();
    const v = this.body.linvel();
    const aggro = this.spec.aggroRange ?? 14;
    const baseSpeed = this.spec.speed ?? 3.4;
    const feetY = pos.y + this.spec.height / 2;
    const grounded = isSupportedByFloor(level, pos.x, feetY, this.spec.width / 2) && Math.abs(v.y) < 0.35;
    if (grounded) this.usedAirJump = false;

    let target = nearestTarget(pos, riders, aggro);
    if (!target && this.chasedRiderId) {
      const tracked = riders.find(r => r.id === this.chasedRiderId);
      if (tracked && Math.hypot(tracked.x - pos.x, tracked.y - pos.y) <= aggro * CHASE_DISENGAGE_MULT) {
        target = tracked;
      }
    }
    this.chasedRiderId = target?.id;
    const homeDx = Math.abs(pos.x - this.patrolHomeX);
    const homeDy = Math.abs(pos.y - this.patrolHomeY);
    const enterReturnRadius = this.spec.patrolRadius + 1.5;
    const exitReturnRadius = Math.max(0.8, this.spec.patrolRadius * 0.5);
    if (target) {
      this.returningHome = false;
    } else if (homeDy > 1.2 || homeDx > enterReturnRadius) {
      this.returningHome = true;
    } else if (this.returningHome && homeDy <= 0.65 && homeDx <= exitReturnRadius) {
      this.returningHome = false;
      this.navPath = [];
      this.navIndex = 0;
    }
    const destination = target ?? (this.returningHome ? { x: this.patrolHomeX, y: this.patrolHomeY } : undefined);
    if (!destination) {
      this.navPath = [];
      this.navIndex = 0;
      this.navUnreachableUntil = -999;
      this.stuckTicks = 0;
      this.stepWalker(tick, dt, level, switches, [], broken, crates);
      return;
    }

    // Track dynamic door and breakable state so opening a gate or blasting a wall immediately wakes a climber out of cooldown.
    let doorMask = 0;
    for (let i = 0; i < level.doors.length; i++) {
      if (isDoorOpen(level.doors[i], level, switches, tick)) doorMask |= 1 << i;
    }
    const breakables = level.breakables ?? [];
    for (let i = 0; i < breakables.length; i++) {
      if (broken?.[breakables[i].id] !== undefined) doorMask |= 1 << (level.doors.length + i);
    }
    const doorsChanged = this.lastDoorMask !== -1 && doorMask !== this.lastDoorMask;
    this.lastDoorMask = doorMask;
    if (doorsChanged) this.navUnreachableUntil = -999;

    // Replan deterministic A* route using this NPC's own traversal capabilities.
    // Never replan mid-air during an active jump/pad maneuver, and apply a cooldown when unreachable
    // so blocked targets don't trigger A* on every 30 Hz tick.
    const hasPath = this.navPath.length > 0;
    const shouldReplan = doorsChanged
      || (hasPath
        ? (grounded && (tick - this.navReplannedAt >= NAV_REPLAN_TICKS || this.navIndex >= this.navPath.length)) || this.stuckTicks >= 10
        : tick >= this.navUnreachableUntil);
    if (shouldReplan) {
      const graph = getPlatformerNavGraph(level, this.traversalProfile);
      const planned = findNavPath(graph, pos, destination, switches, tick, { allowDoubleJump: this.traversalProfile.airJumps > 0, broken });
      this.navSearchCount += 1;
      this.navPath = planned ?? [];
      this.navIndex = 0;
      this.waypointJumped = false;
      this.navReplannedAt = tick;
      this.navUnreachableUntil = planned ? -999 : tick + NAV_FAILED_COOLDOWN_TICKS;
      if (this.stuckTicks >= 10) this.stuckTicks = 0;
    }

    // Pathfinding failure is a gameplay state: patrol safely on the current ledge instead of walking into closed gates.
    if (this.navPath.length === 0) {
      this.stepWalker(tick, dt, level, switches, [], broken, crates);
      return;
    }

    while (this.navIndex < this.navPath.length) {
      const wp = this.navPath[this.navIndex];
      const nextAction = this.navPath[this.navIndex + 1]?.action;
      const mustLandHere =
        nextAction === 'jump'
        || nextAction === 'doubleJump'
        || nextAction === 'oneWayDrop'
        || nextAction === 'bouncePad';
      if (mustLandHere && !grounded) break;
      const upwardStep = wp.action === 'jump' || wp.action === 'doubleJump' || wp.action === 'bouncePad';
      const belowTolY = upwardStep ? 0.35 : 0.95;
      if (nextAction === 'bouncePad') {
        // Walk all the way to the safe launch side of the bounce pad (away from the overhanging upper ledge)
        // so approaching from either left or right clears the upper platform edge cleanly.
        const nextWp = this.navPath[this.navIndex + 1];
        const safeSide = nextWp && nextWp.x > wp.x ? pos.x <= wp.x + 0.05 : nextWp && nextWp.x < wp.x ? pos.x >= wp.x - 0.05 : true;
        if (onBouncePad(level, pos.x, feetY) && safeSide && Math.abs(wp.x - pos.x) <= 0.35) {
          this.navIndex += 1;
          this.waypointJumped = false;
          this.steerMemory.fill(0);
        } else {
          break;
        }
      } else {
        // Don't launch/drop 0.65 m early before reaching the takeoff or one-way drop node.
        const tolX = nextAction === 'jump' || nextAction === 'doubleJump' || nextAction === 'oneWayDrop' ? 0.25 : 0.65;
        if (Math.abs(wp.x - pos.x) <= tolX && pos.y - wp.y <= belowTolY && wp.y - pos.y <= 0.95) {
          this.navIndex += 1;
          this.waypointJumped = false;
          if (nextAction === 'jump' || nextAction === 'doubleJump') this.steerMemory.fill(0);
        } else {
          break;
        }
      }
    }

    const wp = this.navPath[this.navIndex];
    const padUnder = bouncePadAt(level, pos.x, feetY);
    const padNeedsCentering = Boolean(
      padUnder
      && wp?.action === 'bouncePad'
      && ((wp.x > padUnder.x && pos.x > padUnder.x + 0.05) || (wp.x < padUnder.x && pos.x < padUnder.x - 0.05)),
    );
    const goalX = padNeedsCentering ? padUnder!.x : (wp ? wp.x : destination.x);
    const goalY = padNeedsCentering ? pos.y : (wp ? wp.y : destination.y);
    const action = padNeedsCentering ? 'walk' : (wp?.action ?? 'walk');
    const dx = goalX - pos.x;
    const dy = goalY - pos.y;

    clearContextMap(this.contextMap);
    const desiredDir = Math.abs(dx) > 0.15 ? Math.sign(dx) : this.facing;
    writeDirectionalInterest(this.contextMap, desiredDir, 0, 1);

    // Mask out-of-bounds, closed doors, and water hazards (allow intentional cliff drops/jumps).
    const nextStep = this.navPath[this.navIndex + 1]?.action;
    const approachingLaunch = action === 'walk' && (nextStep === 'jump' || nextStep === 'doubleJump' || nextStep === 'drop');
    const floorLead = approachingLaunch ? 0.1 : 0.36;
    for (const dir of [-1, 1] as const) {
      const probeX = pos.x + dir * (this.spec.width / 2 + floorLead);
      const blocked = isHorizontallyBlocked(level, switches, tick, probeX, pos.y, this.spec.height * 0.42, broken);
      const hazardAhead = overlapsAny(probeX, pos.y + 0.4, 0.6, 1.4, level.hazards);
      const outOfBounds = Math.abs(probeX) > level.worldBounds.width / 2 - 0.5;
      const cliffGuard = action === 'walk' && grounded && !hasFloorAt(level, probeX, feetY);
      if ((blocked && action === 'walk') || hazardAhead || outOfBounds || cliffGuard) {
        writeDirectionalDanger(this.contextMap, dir, 0, 1, 0.05);
      }
    }

    const heading = resolveContextHeading(this.contextMap, this.steerMemory, { hysteresis: 0.72, dangerThreshold: 0.7 });
    let vx = 0;
    if (heading && Math.abs(heading.x) > 0.2) {
      const chosenDir: -1 | 1 = heading.x < 0 ? -1 : 1;
      this.facing = chosenDir;
      vx = chosenDir * baseSpeed;
    } else if (action !== 'walk' && Math.abs(dx) > 0.2) {
      this.facing = dx < 0 ? -1 : 1;
      vx = this.facing * baseSpeed;
    }

    let nextVy = Math.min(MAX_FALL, v.y + GRAVITY * dt);
    const stalledHorizontally = grounded && Math.abs(vx) > 0.5 && Math.abs(v.x) < 0.35;
    this.stuckTicks = stalledHorizontally ? this.stuckTicks + 1 : 0;

    // Execute Link-Graph vertical actions (bouncePad, jump, doubleJump, oneWayDrop, and low-lip step-hop).
    const onPad = padUnder !== undefined;
    const wantsPadLaunch = onPad && action === 'bouncePad' && tick - this.lastJumpTick >= 8;
    const stillNeedsTakeoff = dy < -0.35 || (!this.waypointJumped && Math.abs(dx) > 1.2);
    const wantsTakeoff = (action === 'jump' || action === 'doubleJump') && grounded && stillNeedsTakeoff && tick - this.lastJumpTick >= 8;
    const needsDoubleBoost = dy < -0.35 || (Math.abs(dx) > 0.55 && pos.y >= goalY - 0.55);
    const wantsAirJump = action === 'doubleJump' && !grounded && !this.usedAirJump && v.y >= 0.25 && needsDoubleBoost && tick - this.lastJumpTick >= 8;
    const wantsCrateHop = !onPad && grounded && Math.abs(vx) > 0.5 && tick - this.lastJumpTick >= 10
      && crateAhead(crates, pos.x, pos.y, feetY, Math.sign(vx), this.spec.width / 2, this.spec.height / 2);
    const wantsLipStepHop = !onPad && grounded && Math.abs(vx) > 0.5 && tick - this.lastJumpTick >= 8
      && (bouncePadLipAhead(level, pos.x, feetY, Math.sign(vx), this.spec.width / 2) || this.stuckTicks >= 5);

    if (wantsPadLaunch) {
      this.steerMemory.fill(0);
      vx = desiredDir * baseSpeed;
      nextVy = -CLIMBER_PAD_JUMP_SPEED;
      this.lastJumpTick = tick;
    } else if (wantsTakeoff) {
      nextVy = -CLIMBER_JUMP_SPEED;
      this.waypointJumped = true;
      this.lastJumpTick = tick;
    } else if (wantsAirJump) {
      nextVy = -CLIMBER_AIR_JUMP_SPEED;
      this.usedAirJump = true;
      this.lastJumpTick = tick;
    } else if (wantsCrateHop) {
      // Hop cleanly over crates blocking the path instead of bulldozing them into corners or off switches.
      nextVy = -8.6;
      this.lastJumpTick = tick;
    } else if (wantsLipStepHop) {
      // Hop cleanly over low floor lips (such as bounce-pad edges) that dynamic cuboids cannot auto-step.
      nextVy = -6.2;
      this.lastJumpTick = tick;
    } else if (action === 'oneWayDrop' && grounded && dy > 0.35 && onOneWayLedge(level, pos.x, feetY, this.spec.width / 2)) {
      // Nudge cleanly below the thin one-way shelf when dropping down a shaft.
      this.body.setTranslation({ x: pos.x, y: pos.y + 0.48 }, true);
      nextVy = Math.max(nextVy, 2.5);
    }

    // Allow jumping UP cleanly through thin one-way ledges without Rapier solid-box bounceback,
    // conserving upward kinetic energy so the climber only clears shelves within its real jump reach.
    const nextY = pos.y + nextVy * dt;
    if (nextVy < -0.5) {
      const halfH = this.spec.height / 2;
      const shelf = level.oneWay.find(
        ledge => Math.abs(pos.x - ledge.x) < (this.spec.width + ledge.width) / 2
          && pos.y > ledge.y - ledge.height / 2 - halfH
          && nextY - halfH <= ledge.y + ledge.height / 2 + 0.04,
      );
      if (shelf) {
        const clearY = shelf.y - shelf.height / 2 - halfH - 0.02;
        const neededRise = Math.max(0, pos.y - clearY);
        const airRise = (nextVy * nextVy) / (2 * GRAVITY);
        if (airRise >= neededRise && !overlapsAny(pos.x, clearY, this.spec.width, this.spec.height, level.solids)) {
          this.body.setTranslation({ x: pos.x + vx * dt, y: clearY }, true);
          nextVy = -Math.sqrt(Math.max(0, nextVy * nextVy - 2 * GRAVITY * neededRise));
        }
      }
    }

    this.body.setLinvel({ x: vx, y: nextVy }, true);
  }

  private stepDrone(
    tick: number,
    dt: number,
    level: PlatformerLevel,
    switches: Readonly<Record<string, number>>,
    riders: readonly TargetPose[],
    threats: readonly MovingThreat[],
    hasLineOfSight: (from: { x: number; y: number }, to: { x: number; y: number }) => boolean,
    spawnBolt: (bolt: Omit<BoltState, 'id'>) => void,
    broken?: Readonly<Record<string, number>>,
  ) {
    const pos = this.body.translation();
    const aggro = this.spec.aggroRange ?? 13;
    const speed = this.spec.speed ?? 3.6;
    const fireCooldown = this.spec.fireCooldownTicks ?? 84;
    let target = nearestTarget(pos, riders, aggro);
    if (!target && this.chasedRiderId) {
      const tracked = riders.find(r => r.id === this.chasedRiderId);
      if (tracked && Math.hypot(tracked.x - pos.x, tracked.y - pos.y) <= aggro * CHASE_DISENGAGE_MULT) {
        target = tracked;
      }
    }
    this.chasedRiderId = target?.id;

    clearContextMap(this.contextMap);
    if (target) {
      const dx = target.x - pos.x;
      const dy = (target.y - 2.0) - pos.y;
      const dist = Math.hypot(dx, dy);
      this.facing = dx < 0 ? -1 : 1;
      if (dist > 6.2) {
        writeDirectionalInterest(this.contextMap, dx, dy, 0.95);
      } else if (dist < 3.4) {
        writeDirectionalInterest(this.contextMap, -dx, -dy, 1);
      } else {
        const orbitSign: -1 | 1 = Math.floor(tick / 60) % 2 === 0 ? 1 : -1;
        writeStrafeInterest(this.contextMap, dx, dy, 0.65, orbitSign);
        writeDirectionalInterest(this.contextMap, 0, dy, 0.35);
      }
      // Pull gently back toward patrol zone so drones don't abandon their sector indefinitely.
      const homeDx = this.spec.x - pos.x;
      const homeDy = this.spec.y - pos.y;
      const homeDist = Math.hypot(homeDx, homeDy);
      if (homeDist > Math.max(4, this.spec.patrolRadius * 1.4)) {
        writeDirectionalInterest(this.contextMap, homeDx, homeDy, 0.75);
      }
    } else {
      const patrolX = this.spec.x + Math.sin(tick * 0.045) * this.spec.patrolRadius;
      const patrolY = this.spec.y + Math.cos(tick * 0.09) * 0.55;
      const dx = patrolX - pos.x;
      const dy = patrolY - pos.y;
      if (Math.abs(dx) > 0.1) this.facing = dx < 0 ? -1 : 1;
      writeDirectionalInterest(this.contextMap, dx, dy, 0.8);
    }

    // World bounds, solid geometry, closed doors, and hazards -> Danger Map.
    const halfW = level.worldBounds.width / 2 - 1.2;
    const halfH = level.worldBounds.height / 2 - 1.2;
    const wallMargin = 1.8;
    if (halfW - pos.x < wallMargin) writeDirectionalDanger(this.contextMap, 1, 0, Math.min(1, (wallMargin - (halfW - pos.x)) / wallMargin));
    if (pos.x + halfW < wallMargin) writeDirectionalDanger(this.contextMap, -1, 0, Math.min(1, (wallMargin - (pos.x + halfW)) / wallMargin));
    if (halfH - pos.y < wallMargin) writeDirectionalDanger(this.contextMap, 0, 1, Math.min(1, (wallMargin - (halfH - pos.y)) / wallMargin));
    if (pos.y + halfH < wallMargin) writeDirectionalDanger(this.contextMap, 0, -1, Math.min(1, (wallMargin - (pos.y + halfH)) / wallMargin));

    const obstacleMargin = Math.max(this.spec.width, this.spec.height) / 2 + 1.15;
    for (const solid of level.solids) {
      writeRectDanger(this.contextMap, pos, solid, obstacleMargin);
    }
    for (const door of level.doors) {
      if (!isDoorOpen(door, level, switches, tick)) {
        writeRectDanger(this.contextMap, pos, door, obstacleMargin);
      }
    }
    for (const block of level.breakables ?? []) {
      if (broken?.[block.id] === undefined) {
        writeRectDanger(this.contextMap, pos, block, obstacleMargin);
      }
    }
    for (const hazard of level.hazards) {
      writeRectDanger(this.contextMap, pos, hazard, 2.2);
    }
    // Dodge incoming thrown crates or thrown stunned NPCs!
    for (const threat of threats) {
      writeThreatCorridorDanger(
        this.contextMap,
        pos,
        threat,
        { x: threat.vx, y: threat.vy },
        threat.radius + Math.max(this.spec.width, this.spec.height) / 2 + 0.9,
        0.75,
      );
    }

    const heading = resolveContextHeading(this.contextMap, this.steerMemory, { hysteresis: 0.65, dangerThreshold: 0.7 });
    const desiredVx = heading ? heading.x * speed : 0;
    const desiredVy = heading ? heading.y * speed : 0;
    const cur = this.body.linvel();
    const blend = Math.min(1, dt * 8);
    this.body.setLinvel({
      x: cur.x + (desiredVx - cur.x) * blend,
      y: cur.y + (desiredVy - cur.y) * blend,
    }, true);

    // Telegraphed quadratic-lead bolt firing.
    if (target && tick >= this.cooldownUntil && hasLineOfSight(pos, target)) {
      const lead = solveInterceptLead(pos, target, { x: target.vx, y: target.vy }, DRONE_BOLT_SPEED, 1.35);
      if (lead) {
        this.aimDx = lead.x;
        this.aimDy = lead.y;
        this.facing = lead.x < 0 ? -1 : 1;
        this.chargeTicks++;
        if (this.chargeTicks >= DRONE_CHARGE_TICKS) {
          this.chargeTicks = 0;
          this.cooldownUntil = tick + fireCooldown;
          spawnBolt({
            x: pos.x + this.aimDx * 0.55,
            y: pos.y + this.aimDy * 0.55,
            vx: this.aimDx * DRONE_BOLT_SPEED,
            vy: this.aimDy * DRONE_BOLT_SPEED,
            expiresAt: tick + DRONE_BOLT_LIFETIME,
          });
        }
      }
    } else if (this.chargeTicks > 0) {
      this.chargeTicks = Math.max(0, this.chargeTicks - 2);
    }
  }

  dispose() {
    this.ctx.world.removeRigidBody(this.body);
  }
}

export function readNpcStates(npcs: ReadonlyMap<string, NpcActor>, tick: number): { npcs?: NpcStates } {
  if (!npcs.size) return {};
  return { npcs: Object.fromEntries([...npcs.entries()].map(([id, npc]) => [id, npc.read(tick)])) };
}

function nearestTarget(pos: { x: number; y: number }, riders: readonly TargetPose[], maxRange: number, maxDy?: number): TargetPose | undefined {
  let best: { rider: TargetPose; distSq: number } | undefined;
  const maxRangeSq = maxRange * maxRange;
  for (const rider of riders) {
    const dx = rider.x - pos.x;
    const dy = rider.y - pos.y;
    if (maxDy !== undefined && Math.abs(dy) > maxDy) continue;
    const distSq = dx * dx + dy * dy;
    if (distSq > maxRangeSq) continue;
    if (!best || distSq < best.distSq || (distSq === best.distSq && rider.id < best.rider.id)) {
      best = { rider, distSq };
    }
  }
  return best?.rider;
}

function hasFloorAt(level: PlatformerLevel, x: number, feetY: number): boolean {
  const check = (rect: Rect) => {
    if ((rect.angle ?? 0) !== 0) return false;
    const top = rect.y - rect.height / 2;
    return x >= rect.x - rect.width / 2 + 0.05 && x <= rect.x + rect.width / 2 - 0.05 && Math.abs(feetY - top) <= 0.32;
  };
  return level.solids.some(check) || level.oneWay.some(check) || level.bouncePads.some(check);
}

/** Matches Rapier's cuboid foot support so climbers overhanging a shelf lip still read as grounded. */
function isSupportedByFloor(level: PlatformerLevel, x: number, feetY: number, halfW: number): boolean {
  const reach = Math.max(0.05, halfW - 0.02);
  const check = (rect: Rect) => {
    if ((rect.angle ?? 0) !== 0) return false;
    const top = rect.y - rect.height / 2;
    return x + reach >= rect.x - rect.width / 2 && x - reach <= rect.x + rect.width / 2 && Math.abs(feetY - top) <= 0.32;
  };
  return level.solids.some(check) || level.oneWay.some(check) || level.bouncePads.some(check);
}

function bouncePadAt(level: PlatformerLevel, x: number, feetY: number): Rect | undefined {
  return level.bouncePads.find(pad => {
    const top = pad.y - pad.height / 2;
    return Math.abs(x - pad.x) <= pad.width / 2 + 0.2 && Math.abs(feetY - top) <= 0.3;
  });
}

function onBouncePad(level: PlatformerLevel, x: number, feetY: number): boolean {
  return bouncePadAt(level, x, feetY) !== undefined;
}

function crateAhead(
  crates: readonly Rect[],
  x: number,
  y: number,
  feetY: number,
  dir: number,
  halfW: number,
  halfH: number,
): boolean {
  if (dir === 0 || !crates.length) return false;
  const frontX = x + dir * (halfW + 0.42);
  return crates.some(c => {
    const top = c.y - c.height / 2;
    const bottom = c.y + c.height / 2;
    return Math.abs(frontX - c.x) <= c.width / 2 + 0.18
      && feetY > top + 0.15
      && y - halfH < bottom - 0.1;
  });
}

function bouncePadLipAhead(level: PlatformerLevel, x: number, feetY: number, dir: number, halfW: number): boolean {
  if (dir === 0) return false;
  const frontX = x + dir * (halfW + 0.22);
  return level.bouncePads.some(pad => {
    const top = pad.y - pad.height / 2;
    const bottom = pad.y + pad.height / 2;
    return Math.abs(frontX - pad.x) <= pad.width / 2 + 0.14 && feetY >= top - 0.05 && feetY <= bottom + 0.18;
  });
}

function isHorizontallyBlocked(
  level: PlatformerLevel,
  switches: Readonly<Record<string, number>>,
  tick: number,
  x: number,
  y: number,
  halfH: number,
  broken?: Readonly<Record<string, number>>,
): boolean {
  const hits = (rect: Rect) =>
    Math.abs(x - rect.x) <= rect.width / 2 + 0.12 && Math.abs(y - rect.y) <= rect.height / 2 + halfH - 0.08;
  for (const solid of level.solids) {
    if ((solid.angle ?? 0) === 0 && hits(solid) && solid.y - solid.height / 2 < y + halfH - 0.25) return true;
  }
  for (const door of level.doors) {
    if (!isDoorOpen(door, level, switches, tick) && hits(door)) return true;
  }
  for (const block of level.breakables ?? []) {
    if (broken?.[block.id] === undefined && hits(block)) return true;
  }
  return false;
}

function writeRectDanger(map: ReturnType<typeof createContextMap>, pos: { x: number; y: number }, rect: Rect, margin: number) {
  const clampedX = Math.max(rect.x - rect.width / 2, Math.min(rect.x + rect.width / 2, pos.x));
  const clampedY = Math.max(rect.y - rect.height / 2, Math.min(rect.y + rect.height / 2, pos.y));
  const dx = clampedX - pos.x;
  const dy = clampedY - pos.y;
  const dist = Math.hypot(dx, dy);
  if (dist < margin) {
    const dirX = dist > 1e-4 ? dx : rect.x - pos.x;
    const dirY = dist > 1e-4 ? dy : rect.y - pos.y;
    const severity = Math.min(1, Math.max(0.25, 1 - dist / margin) * 1.15);
    writeDirectionalDanger(map, dirX, dirY, severity, 0.22);
  }
}

function overlapsAny(x: number, y: number, w: number, h: number, rects: readonly Rect[]): boolean {
  return rects.some(r => Math.abs(x - r.x) < (w + r.width) / 2 && Math.abs(y - r.y) < (h + r.height) / 2);
}

function onOneWayLedge(level: PlatformerLevel, x: number, feetY: number, halfW: number): boolean {
  return level.oneWay.some(ledge => {
    const top = ledge.y - ledge.height / 2;
    return Math.abs(x - ledge.x) <= ledge.width / 2 + halfW + 0.05 && Math.abs(feetY - top) <= 0.28;
  });
}
