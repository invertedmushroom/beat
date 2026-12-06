import type RAPIER from '@dimforge/rapier2d-compat';
import type { PlayerInput, PlayerSnapshot, PlayerSpawn } from '../../engine/protocol';
import type { GameInitContext, GameRapierEvents } from '../types';
import type { PlatformerConfig } from './descriptor';
import { ferryX, type PickupSpec, type PlatformerLevel, type Rect } from './levelSchema';
import { GuidedPress, type PressStates } from './springPress';
import type { RiderState } from './state';

type Context = Pick<GameInitContext<PlatformerConfig>, 'world' | 'rapier' | 'tickRate'>;
export const RUN_SPEED = 6.4;
export const SWIFT_SPEED_MULTIPLIER = 1.38;
const JUMP_SPEED = 10.2;
const FEATHER_JUMP_MULTIPLIER = 1.14;
const AIR_JUMP_SPEED = 9.4;
const WALL_JUMP_Y_SPEED = 9.8;
const WALL_JUMP_X_SPEED = RUN_SPEED * 1.15;
const WALL_SLIDE_MAX_FALL = 3.2;
const BASE_AIR_JUMPS = 1;
const CAPSULE_HALF_HEIGHT = 0.69;
const KCC_OFFSET = 0.02;

type Rider = { body: RAPIER.RigidBody; collider: RAPIER.Collider; player: PlayerSnapshot; motor: RiderState };
type Trigger = { kind: 'switch' | 'checkpoint' | 'hazard' | 'exit' | 'pickup'; rect: Rect; pickup?: PickupSpec };
export type MovementCue = { kind: 'doubleJump' | 'wallJump'; x: number; y: number; playerId: string };

export class PlatformerWorld {
  readonly riders = new Map<string, Rider>();
  private readonly byCollider = new Map<number, Rider>();
  private readonly triggers = new Map<number, Trigger>();
  private readonly doors = new Map<string, RAPIER.Collider>();
  private readonly ferries = new Map<string, RAPIER.RigidBody>();
  private readonly supports = new Map<number, string>();
  private readonly fixedGeometry: RAPIER.Collider[] = [];
  private readonly ledgeTops = new Map<number, number>();
  private readonly pads = new Set<number>();
  private readonly presses: GuidedPress[];
  private readonly controller: RAPIER.KinematicCharacterController;
  private readonly pendingCues: MovementCue[] = [];

  constructor(private readonly ctx: Context, readonly level: PlatformerLevel, tick: number, switches: Record<string, number>, motions?: PressStates) {
    const { world, rapier } = ctx;
    this.controller = world.createCharacterController(KCC_OFFSET);
    this.controller.setUp({ x: 0, y: -1 });
    this.controller.enableAutostep(0.28, 0.18, false);
    this.controller.enableSnapToGround(0.18);
    this.controller.setMaxSlopeClimbAngle(Math.PI / 4);
    for (const rect of level.solids) this.fixed(rect);
    for (const ledge of level.oneWay) this.ledgeTops.set(this.fixed(ledge).handle, ledge.y - ledge.height / 2);
    for (const pad of level.bouncePads) this.pads.add(this.fixed(pad).handle);
    for (const door of level.doors) this.doors.set(door.id, this.fixed(door));
    this.updateDoors(switches);
    for (const ferry of level.movingPlatforms) {
      const body = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(ferryX(ferry, tick, switches[ferry.startsWhen]), ferry.y));
      const collider = world.createCollider(rapier.ColliderDesc.cuboid(ferry.width / 2, ferry.height / 2), body);
      this.ferries.set(ferry.id, body);
      this.supports.set(collider.handle, ferry.id);
    }
    for (const rect of level.switches) this.sensor('switch', rect);
    for (const rect of level.checkpoints) this.sensor('checkpoint', rect);
    for (const rect of level.hazards) this.sensor('hazard', rect);
    for (const pickup of level.pickups ?? []) this.sensor('pickup', pickup, pickup);
    this.sensor('exit', level.exit);
    this.presses = level.presses.map(spec => new GuidedPress(ctx, spec, tick, motions?.[spec.id]));
    // Populate Rapier's query pipeline without advancing dynamic presses before the first KCC movement.
    this.syncQueries();
  }

  private syncQueries() {
    const { world, tickRate } = this.ctx;
    world.timestep = 0;
    world.step();
    world.timestep = 1 / tickRate;
  }

  dispose() {
    for (const id of this.riders.keys()) this.remove(id);
    for (const body of this.ferries.values()) this.ctx.world.removeRigidBody(body);
    for (const press of this.presses) press.dispose();
    for (const collider of this.fixedGeometry) this.ctx.world.removeCollider(collider, false);
    this.ctx.world.removeCharacterController(this.controller);
  }

  drainCues(): MovementCue[] {
    return this.pendingCues.splice(0);
  }

  pressState(): { presses?: PressStates } {
    if (!this.presses.length) return {};
    return { presses: Object.fromEntries(this.presses.map(p => [p.spec.id, p.read()])) };
  }

  private fixed(rect: Rect) {
    const collider = this.ctx.world.createCollider(this.ctx.rapier.ColliderDesc.cuboid(rect.width / 2, rect.height / 2)
      .setTranslation(rect.x, rect.y).setRotation(rect.angle ?? 0));
    this.fixedGeometry.push(collider);
    return collider;
  }
  private sensor(kind: Trigger['kind'], rect: Rect, pickup?: PickupSpec) {
    const collider = this.fixed(rect);
    collider.setSensor(true);
    collider.setActiveEvents(this.ctx.rapier.ActiveEvents.COLLISION_EVENTS);
    collider.setActiveCollisionTypes(this.ctx.rapier.ActiveCollisionTypes.ALL);
    this.triggers.set(collider.handle, { kind, rect, pickup });
  }
  updateDoors(switches: Record<string, number>) {
    for (const door of this.level.doors) this.doors.get(door.id)!.setEnabled(switches[door.opensWhen] === undefined);
  }

  applyPickup(rider: Rider, pickup: PickupSpec, tick: number) {
    if (pickup.kind === 'swift') {
      rider.motor.boostUntil = Math.max(rider.motor.boostUntil ?? 0, tick + pickup.durationTicks);
    } else if (pickup.kind === 'feather') {
      rider.motor.featherUntil = Math.max(rider.motor.featherUntil ?? 0, tick + pickup.durationTicks);
      const maxJumps = maxAirJumps(rider.motor, tick);
      rider.motor.airJumpsLeft = Math.min(maxJumps, (rider.motor.airJumpsLeft ?? BASE_AIR_JUMPS) + 1);
    }
  }

  resetPrediction(player: PlayerSnapshot, motor: RiderState, tick: number, switches: Record<string, number>, motions?: PressStates) {
    this.updateDoors(switches);
    for (const ferry of this.level.movingPlatforms) {
      const body = this.ferries.get(ferry.id)!;
      const pos = { x: ferryX(ferry, tick, switches[ferry.startsWhen]), y: ferry.y };
      body.setTranslation(pos, true);
      body.setNextKinematicTranslation(pos);
    }
    this.add({ ...player, local: true }, player, motor);
    const r = this.riders.get(player.playerId)!;
    r.player = structuredClone(player);
    r.motor = { ...motor };
    r.body.setTranslation(player, true);
    r.body.setNextKinematicTranslation(player);
    if (motions) for (const press of this.presses) press.reset(tick, motions[press.spec.id]);
    this.syncQueries();
    return r;
  }

  add(spawn: PlayerSpawn, restored?: PlayerSnapshot, motor?: RiderState) {
    if (this.riders.has(spawn.playerId)) return;
    const pos = restored ?? spawn.spawnPoint ?? this.level.spawns[this.riders.size % this.level.spawns.length];
    const { world, rapier } = this.ctx;
    const body = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(pos.x, pos.y));
    const collider = world.createCollider(rapier.ColliderDesc.capsule(0.37, 0.32).setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL), body);
    const player: PlayerSnapshot = restored ? structuredClone(restored) : {
      playerId: spawn.playerId, peerId: spawn.peerId, displayName: spawn.displayName, hue: spawn.hue,
      x: pos.x, y: pos.y, vx: 0, vy: 0, facingDx: 1, facingDy: 0, aimDx: 1, aimDy: 0,
      role: 'player', team: 'players', hp: 1, maxHp: 1, alive: true, respawnTick: 0, lastUsedSlot: -1,
      statuses: [], resources: [], slotCooldownTicks: [], lastInputSequence: 0, anim: { clip: 'idle', startTick: 0 },
    };
    const rider = { body, collider, player, motor: motor ? { ...motor } : { playerId: spawn.playerId,
      move: 0, jumpUntil: -10, lastGroundTick: -10, checkpoint: '', support: '' } };
    this.riders.set(spawn.playerId, rider);
    this.byCollider.set(collider.handle, rider);
  }
  remove(id: string) {
    const r = this.riders.get(id);
    if (!r) return;
    this.byCollider.delete(r.collider.handle);
    this.ctx.world.removeRigidBody(r.body);
    this.riders.delete(id);
  }
  input(id: string, input: PlayerInput, tick: number) {
    const r = this.riders.get(id);
    if (!r || input.sequence <= r.player.lastInputSequence) return;
    const up = input.moveY < -0.5;
    const down = input.moveY > 0.5;
    const jumpPressed = (up && !r.player.jumpHeld) || input.slotPresses.includes(0);
    const freshDown = down && !r.motor.downHeld;
    const onOneWay = this.standingOnOneWay(r);
    if ((down && jumpPressed) || (freshDown && onOneWay)) {
      r.motor.dropThroughUntil = tick + 8;
      r.motor.jumpUntil = -10;
      if (onOneWay) r.player.vy = Math.max(r.player.vy, 1.8);
    } else if (jumpPressed) {
      r.motor.jumpUntil = tick + 4;
    }
    r.player.lastInputSequence = input.sequence;
    r.player.jumpHeld = up;
    r.motor.downHeld = down || undefined;
    r.motor.move = Math.max(-1, Math.min(1, input.moveX));
  }

  advance(tick: number, switches: Record<string, number>) {
    for (const press of this.presses) press.advance(tick);
    const carry = new Map<string, number>();
    for (const ferry of this.level.movingPlatforms) {
      const body = this.ferries.get(ferry.id)!;
      const x = ferryX(ferry, tick, switches[ferry.startsWhen]);
      carry.set(ferry.id, x - body.translation().x);
      body.setNextKinematicTranslation({ x, y: ferry.y });
    }
    for (const rider of this.riders.values()) this.move(rider, tick, carry.get(rider.motor.support) ?? 0);
  }

  private move(rider: Rider, tick: number, carry: number) {
    const { motor, player, collider, body } = rider;
    const dt = 1 / this.ctx.tickRate;
    const pos = body.translation();
    const { vy, wallJumped, doubleJumped } = resolveVerticalSpeed(player, motor, tick, dt);
    if (wallJumped) {
      this.pendingCues.push({ kind: 'wallJump', x: pos.x, y: pos.y, playerId: player.playerId });
    } else if (doubleJumped) {
      this.pendingCues.push({ kind: 'doubleJump', x: pos.x, y: pos.y + 0.55, playerId: player.playerId });
    }

    const speed = RUN_SPEED * (hasSwift(motor, tick) ? SWIFT_SPEED_MULTIPLIER : 1);
    const vxDesired = (motor.wallJumpLockUntil ?? -10) > tick && motor.wallJumpVx !== undefined
      ? motor.wallJumpVx
      : motor.move * speed;
    const stride = vxDesired * dt;
    const dropThrough = (motor.dropThroughUntil ?? -10) >= tick;
    const deck = this.riddenDeck(rider, vy, pos.x + stride);
    const desiredX = stride + carry;

    // On a horizontal deck, resolve walking in deck coordinates with the deck collider
    // excluded (avoiding Rapier double-carry). Keep a 2 mm clearance above KCC_OFFSET so
    // stepping off onto a flush quay never starts inside Rapier's offset skin.
    const deckRestY = deck ? deck.y - deck.height / 2 - CAPSULE_HALF_HEIGHT - KCC_OFFSET - 0.002 : 0;
    const desiredY = deck ? Math.min(0, deckRestY - pos.y) : vy * dt;
    this.controller.computeColliderMovement(collider, { x: desiredX, y: desiredY },
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, other =>
        this.canCollide(other, pos.y + CAPSULE_HALF_HEIGHT, vy, deck?.id, dropThrough));
    let delta = this.controller.computedMovement();
    let computedGrounded = this.controller.computedGrounded();
    let hitSupport = this.support();
    let hitPad = this.pads.size > 0 && this.onPad();
    let hitWall = this.wallContact();
    let steppedOntoQuay = false;
    if (Math.abs(stride) > 0.001 && Math.abs(delta.x - desiredX) > 0.005) {
      if (deck) {
        const lifted = this.tryDeckStepUp(body, collider, pos, desiredX, vy, deck.id, dropThrough);
        if (lifted && Math.abs(lifted.x) > Math.abs(delta.x) + 0.005) {
          delta = lifted;
          steppedOntoQuay = true;
          hitSupport = '';
          hitPad = this.pads.size > 0 && this.onPad();
        }
      } else if (hitWall === 0 && this.floorContact()) {
        const unstuck = this.tryFloorSkinUnstick(body, collider, pos, desiredX, vy, dropThrough);
        if (unstuck && Math.abs(unstuck.x) > Math.abs(delta.x) + 0.005) {
          delta = unstuck;
          computedGrounded = this.controller.computedGrounded();
          hitSupport = this.support();
          hitPad = this.pads.size > 0 && this.onPad();
          hitWall = this.wallContact();
        }
      }
    }

    const nextX = pos.x + delta.x;
    const nextFerryX = deck ? this.ferries.get(deck.id)!.translation().x + carry : 0;
    const walkingOffEdge = deck !== undefined && Math.abs(stride) > 0.001
      && (nextX - nextFerryX) * stride > 0
      && Math.abs(nextX - nextFerryX) > deck.width / 2 - 0.18
      && this.hasSolidUnder(nextX, pos.y + delta.y + CAPSULE_HALF_HEIGHT);
    const keepDeck = deck !== undefined && !steppedOntoQuay && !walkingOffEdge;
    const grounded = keepDeck || steppedOntoQuay || (computedGrounded && vy >= 0);
    const landed = grounded && tick - motor.lastGroundTick > 4;
    motor.support = '';
    player.vy = delta.y / dt;
    if (grounded) {
      this.land(rider, tick, keepDeck ? deck.id : hitSupport, hitPad);
    } else {
      if (hitWall !== 0) {
        motor.wallDir = hitWall;
        motor.wallTouchUntil = tick + 3;
      } else if ((motor.wallTouchUntil ?? -10) < tick) {
        motor.wallDir = undefined;
      }
    }

    player.vx = delta.x / dt;
    body.setNextKinematicTranslation({ x: Math.max(-this.level.worldBounds.width / 2 + 0.36,
      Math.min(this.level.worldBounds.width / 2 - 0.36, nextX)), y: pos.y + delta.y });
    cleanExpiredTimers(motor, tick);
    animate(player, motor.move, grounded && player.vy === 0, landed, tick);
  }

  private land({ player, motor }: Rider, tick: number, support: string, bounce: boolean) {
    motor.support = support;
    player.vy = bounce ? -16 : 0;
    motor.lastGroundTick = bounce ? -10 : tick;
    motor.airJumpsLeft = maxAirJumps(motor, tick);
    motor.wallDir = undefined;
    motor.wallTouchUntil = undefined;
    motor.wallJumpLockUntil = undefined;
    motor.wallJumpVx = undefined;
  }

  private canCollide(other: RAPIER.Collider, feet: number, vy: number, deck: string | undefined, dropThrough: boolean) {
    if (this.byCollider.has(other.handle) || (deck && this.supports.get(other.handle) === deck)) return false;
    const top = this.ledgeTops.get(other.handle);
    return top === undefined || (!dropThrough && vy >= 0 && feet <= top + 0.04);
  }

  private tryDeckStepUp(
    body: RAPIER.RigidBody,
    collider: RAPIER.Collider,
    pos: { x: number; y: number },
    desiredX: number,
    vy: number,
    deckId: string,
    dropThrough: boolean,
  ): { x: number; y: number } | undefined {
    const feetY = pos.y + CAPSULE_HALF_HEIGHT;
    const probeX = pos.x + desiredX + Math.sign(desiredX) * 0.34;
    let bestTop: number | undefined;
    for (const solid of this.level.solids) {
      if ((solid.angle ?? 0) !== 0) continue;
      const left = solid.x - solid.width / 2;
      const right = solid.x + solid.width / 2;
      if (probeX < left - 0.05 || probeX > right + 0.05) continue;
      const top = solid.y - solid.height / 2;
      const stepHeight = feetY - top;
      if (stepHeight >= -0.05 && stepHeight <= 0.28) {
        if (bestTop === undefined || top < bestTop) bestTop = top;
      }
    }
    if (bestTop === undefined) return undefined;
    const targetY = bestTop - CAPSULE_HALF_HEIGHT - KCC_OFFSET - 0.002;
    const liftY = Math.min(-0.02, targetY - pos.y - 0.01);
    const filter = (other: RAPIER.Collider) => this.canCollide(other, feetY, vy, deckId, dropThrough);
    // 1. Lift straight up first so the capsule bottom clears the quay lip before sweeping horizontally.
    this.controller.computeColliderMovement(collider, { x: 0, y: liftY },
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, filter);
    const up = this.controller.computedMovement();
    if (-up.y < 0.01) return undefined;
    // 2. Sweep horizontally from the lifted elevation, syncing the collider transform
    // immediately so Rapier queries from the lifted pose, then restore before returning.
    body.setTranslation({ x: pos.x, y: pos.y + up.y }, false);
    this.ctx.world.propagateModifiedBodyPositionsToColliders();
    try {
      this.controller.computeColliderMovement(collider, { x: desiredX, y: 0 },
        this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, filter);
      const across = this.controller.computedMovement();
      return { x: across.x, y: Math.max(up.y + across.y, targetY - pos.y) };
    } finally {
      body.setTranslation(pos, false);
      this.ctx.world.propagateModifiedBodyPositionsToColliders();
    }
  }

  private tryFloorSkinUnstick(
    body: RAPIER.RigidBody,
    collider: RAPIER.Collider,
    pos: { x: number; y: number },
    desiredX: number,
    vy: number,
    dropThrough: boolean,
  ): { x: number; y: number } | undefined {
    const feetY = pos.y + CAPSULE_HALF_HEIGHT;
    const filter = (other: RAPIER.Collider) => this.canCollide(other, feetY, vy, undefined, dropThrough);
    this.controller.computeColliderMovement(collider, { x: 0, y: -0.02 },
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, filter);
    const up = this.controller.computedMovement();
    if (-up.y < 0.004) return undefined;
    body.setTranslation({ x: pos.x, y: pos.y + up.y }, false);
    this.ctx.world.propagateModifiedBodyPositionsToColliders();
    try {
      this.controller.computeColliderMovement(collider, { x: desiredX, y: 0.015 },
        this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, filter);
      const across = this.controller.computedMovement();
      return { x: across.x, y: up.y + across.y };
    } finally {
      body.setTranslation(pos, false);
      this.ctx.world.propagateModifiedBodyPositionsToColliders();
    }
  }

  private floorContact(): boolean {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (hit?.collider && hit.normal1.y < -0.7) return true;
    }
    return false;
  }

  private hasSolidUnder(x: number, feetY: number): boolean {
    return this.level.solids.some(solid => {
      if ((solid.angle ?? 0) !== 0) return false;
      const top = solid.y - solid.height / 2;
      return Math.abs(x - solid.x) <= solid.width / 2 + 0.12 && Math.abs(feetY - top) <= 0.18;
    });
  }

  private standingOnOneWay(rider: Rider): boolean {
    if (!this.level.oneWay.length) return false;
    const pos = rider.body.translation();
    const feet = pos.y + CAPSULE_HALF_HEIGHT;
    return this.level.oneWay.some(ledge => {
      const top = ledge.y - ledge.height / 2;
      return Math.abs(pos.x - ledge.x) <= ledge.width / 2 + 0.32 && Math.abs(feet - top) <= 0.08;
    });
  }

  private onPad() {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (hit?.collider && hit.normal1.y < -0.5 && this.pads.has(hit.collider.handle)) return true;
    }
    return false;
  }

  private wallContact(): -1 | 0 | 1 {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (!hit?.collider) continue;
      if (this.ledgeTops.has(hit.collider.handle) || this.pads.has(hit.collider.handle) || this.supports.has(hit.collider.handle)) continue;
      if (hit.normal1.x > 0.7) return -1;
      if (hit.normal1.x < -0.7) return 1;
    }
    return 0;
  }

  private riddenDeck(rider: Rider, vy: number, x: number) {
    if (vy < 0) return undefined;
    const deck = this.level.movingPlatforms.find(p => p.id === rider.motor.support);
    if (deck && Math.abs(x - this.ferries.get(deck.id)!.translation().x) <= deck.width / 2) return deck;
    return undefined;
  }

  private support(): string {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (hit?.collider && hit.normal1.y < -0.5 && this.supports.has(hit.collider.handle)) return this.supports.get(hit.collider.handle)!;
    }
    return '';
  }

  private impacts(events: GameRapierEvents, activate: (r: Rider, trigger: Trigger) => void) {
    for (const hit of events.contactForces) {
      const press = this.presses.find(p => p.struck(hit));
      const rider = this.byCollider.get(hit.handleA) ?? this.byCollider.get(hit.handleB);
      if (press && rider) activate(rider, { kind: 'hazard', rect: press.spec });
    }
  }

  contacts(events: GameRapierEvents, activate: (r: Rider, trigger: Trigger) => void) {
    this.impacts(events, activate);
    for (const hit of events.contacts) {
      if (!hit.started || !hit.sensor) continue;
      const rider = this.byCollider.get(hit.handleA) ?? this.byCollider.get(hit.handleB);
      const trigger = this.triggers.get(hit.handleA) ?? this.triggers.get(hit.handleB);
      if (rider && trigger) activate(rider, trigger);
    }
  }

  respawn(r: Rider, tick: number) {
    const pad = this.level.checkpoints.find(p => p.id === r.motor.checkpoint);
    const pos = pad ?? this.level.spawns[0];
    r.body.setTranslation(pos, true);
    r.body.setNextKinematicTranslation(pos);
    Object.assign(r.player, { vx: 0, vy: 0, respawnTick: tick, anim: { clip: 'hurt', startTick: tick } });
    Object.assign(r.motor, {
      support: '', jumpUntil: -10, lastGroundTick: -10,
      airJumpsLeft: BASE_AIR_JUMPS, wallDir: undefined, wallTouchUntil: undefined,
      wallJumpLockUntil: undefined, wallJumpVx: undefined, dropThroughUntil: undefined,
      boostUntil: undefined, featherUntil: undefined,
    });
  }
}

export function hasSwift(motor: RiderState, tick: number): boolean {
  return (motor.boostUntil ?? -1) > tick;
}

export function hasFeather(motor: RiderState, tick: number): boolean {
  return (motor.featherUntil ?? -1) > tick;
}

function maxAirJumps(motor: RiderState, tick: number): number {
  return BASE_AIR_JUMPS + (hasFeather(motor, tick) ? 1 : 0);
}

function resolveVerticalSpeed(player: PlayerSnapshot, motor: RiderState, tick: number, dt: number) {
  const feather = hasFeather(motor, tick) ? FEATHER_JUMP_MULTIPLIER : 1;
  if (motor.jumpUntil >= tick) {
    // 1. Ground or coyote-time jump.
    if (tick - motor.lastGroundTick <= 4) {
      motor.jumpUntil = -10;
      motor.lastGroundTick = -10;
      return { vy: -JUMP_SPEED * feather + 27 * dt, wallJumped: false, doubleJumped: false };
    }
    // 2. Wall jump off a vertical solid wall.
    const wallDir = motor.wallDir ?? 0;
    if (wallDir !== 0 && (motor.wallTouchUntil ?? -10) >= tick) {
      motor.jumpUntil = -10;
      motor.wallDir = undefined;
      motor.wallTouchUntil = undefined;
      motor.wallJumpLockUntil = tick + 5;
      motor.wallJumpVx = -wallDir * WALL_JUMP_X_SPEED;
      player.facingDx = -wallDir;
      return { vy: -WALL_JUMP_Y_SPEED * feather + 27 * dt, wallJumped: true, doubleJumped: false };
    }
    // 3. Mid-air double jump.
    const jumpsLeft = motor.airJumpsLeft ?? BASE_AIR_JUMPS;
    if (jumpsLeft > 0) {
      motor.jumpUntil = -10;
      motor.airJumpsLeft = jumpsLeft - 1;
      motor.wallJumpLockUntil = undefined;
      motor.wallJumpVx = undefined;
      return { vy: -AIR_JUMP_SPEED * feather + 27 * dt, wallJumped: false, doubleJumped: true };
    }
  }
  const wallSliding = (motor.wallDir ?? 0) !== 0 && (motor.wallTouchUntil ?? -10) >= tick
    && player.vy >= 0 && motor.move * (motor.wallDir!) > 0.1;
  const maxFall = wallSliding ? WALL_SLIDE_MAX_FALL : 18;
  return { vy: Math.min(maxFall, player.vy + 27 * dt), wallJumped: false, doubleJumped: false };
}

function cleanExpiredTimers(motor: RiderState, tick: number) {
  if (motor.wallJumpLockUntil !== undefined && motor.wallJumpLockUntil <= tick) {
    motor.wallJumpLockUntil = undefined;
    motor.wallJumpVx = undefined;
  }
  if (motor.dropThroughUntil !== undefined && motor.dropThroughUntil < tick) {
    motor.dropThroughUntil = undefined;
  }
  if (motor.boostUntil !== undefined && motor.boostUntil <= tick) {
    motor.boostUntil = undefined;
  }
  if (motor.featherUntil !== undefined && motor.featherUntil <= tick) {
    motor.featherUntil = undefined;
  }
}

function animate(p: PlayerSnapshot, move: number, grounded: boolean, landed: boolean, tick: number) {
  if (move) p.facingDx = Math.sign(move);
  if (playingImpact(p, tick)) return;
  const airClip = p.vy < 0 ? 'jump' : 'fall';
  const base = Math.abs(move) > 0.1 ? 'run' : 'idle';
  const clip = landed ? 'land' : grounded ? base : airClip;
  if (p.anim?.clip !== clip) p.anim = { clip, startTick: tick };
  p.anim.flipX = p.facingDx < 0;
}

function playingImpact(p: PlayerSnapshot, tick: number) {
  return p.anim && ['hurt', 'land'].includes(p.anim.clip) && tick - p.anim.startTick < 4;
}
