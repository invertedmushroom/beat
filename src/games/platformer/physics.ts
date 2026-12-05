import type RAPIER from '@dimforge/rapier2d-compat';
import type { PlayerInput, PlayerSnapshot, PlayerSpawn } from '../../engine/protocol';
import type { GameInitContext, GameRapierEvents } from '../types';
import type { PlatformerConfig } from './descriptor';
import { ferryX, type PlatformerLevel, type Rect } from './levelSchema';
import { GuidedPress, type PressStates } from './springPress';
import type { RiderState } from './state';

type Context = Pick<GameInitContext<PlatformerConfig>, 'world' | 'rapier' | 'tickRate'>;
export const RUN_SPEED = 6.4;
const JUMP_SPEED = 10.2;
type Rider = { body: RAPIER.RigidBody; collider: RAPIER.Collider; player: PlayerSnapshot; motor: RiderState };
type Trigger = { kind: 'switch' | 'checkpoint' | 'hazard' | 'exit'; rect: Rect };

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

  constructor(private readonly ctx: Context, readonly level: PlatformerLevel, tick: number, switches: Record<string, number>, motions?: PressStates) {
    const { world, rapier } = ctx;
    this.controller = world.createCharacterController(0.02);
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
  private sensor(kind: Trigger['kind'], rect: Rect) {
    const collider = this.fixed(rect);
    collider.setSensor(true);
    collider.setActiveEvents(this.ctx.rapier.ActiveEvents.COLLISION_EVENTS);
    collider.setActiveCollisionTypes(this.ctx.rapier.ActiveCollisionTypes.ALL);
    this.triggers.set(collider.handle, { kind, rect });
  }
  updateDoors(switches: Record<string, number>) {
    for (const door of this.level.doors) this.doors.get(door.id)!.setEnabled(switches[door.opensWhen] === undefined);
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
    if ((up && !r.player.jumpHeld) || input.slotPresses.includes(0)) r.motor.jumpUntil = tick + 4;
    r.player.lastInputSequence = input.sequence;
    r.player.jumpHeld = up;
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
    const vy = verticalSpeed(player, motor, tick, dt);
    const pos = body.translation();
    const stride = motor.move * RUN_SPEED * dt;
    const deck = this.riddenDeck(rider, vy, pos.x + stride);
    // On a horizontal deck, resolve walking in deck coordinates. Sweep the
    // combined displacement against the rest of the world exactly once.
    this.controller.computeColliderMovement(collider, { x: stride + carry, y: deck ? 0 : vy * dt },
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, other =>
        this.canCollide(other, pos.y + 0.69, vy, deck?.id));
    const delta = this.controller.computedMovement();
    const grounded = !!deck || (this.controller.computedGrounded() && vy >= 0);
    const landed = grounded && tick - motor.lastGroundTick > 4;
    motor.support = '';
    player.vy = delta.y / dt;
    if (grounded) this.land(rider, tick, deck?.id);
    player.vx = delta.x / dt;
    body.setNextKinematicTranslation({ x: Math.max(-this.level.worldBounds.width / 2 + 0.36,
      Math.min(this.level.worldBounds.width / 2 - 0.36, pos.x + delta.x)), y: pos.y + delta.y });
    animate(player, motor.move, grounded && player.vy === 0, landed, tick);
  }

  private land({ player, motor }: Rider, tick: number, deck?: string) {
    motor.support = deck ?? this.support();
    const bounce = this.pads.size > 0 && this.onPad();
    player.vy = bounce ? -16 : 0;
    motor.lastGroundTick = bounce ? -10 : tick;
  }

  private canCollide(other: RAPIER.Collider, feet: number, vy: number, deck?: string) {
    if (this.byCollider.has(other.handle) || (deck && this.supports.get(other.handle) === deck)) return false;
    const top = this.ledgeTops.get(other.handle);
    return top === undefined || (vy >= 0 && feet <= top + 0.04);
  }

  private onPad() {
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (hit?.collider && hit.normal1.y < -0.5 && this.pads.has(hit.collider.handle)) return true;
    }
    return false;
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
    Object.assign(r.motor, { support: '', jumpUntil: -10, lastGroundTick: -10 });
  }
}

function verticalSpeed(player: PlayerSnapshot, motor: RiderState, tick: number, dt: number) {
  if (motor.jumpUntil >= tick && tick - motor.lastGroundTick <= 4) {
    motor.jumpUntil = -10;
    motor.lastGroundTick = -10;
    return -JUMP_SPEED + 27 * dt;
  }
  return Math.min(18, player.vy + 27 * dt);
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
