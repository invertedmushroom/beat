import type RAPIER from '@dimforge/rapier2d-compat';
import type { PlayerInput, PlayerSnapshot, PlayerSpawn } from '../../engine/protocol';
import type { GameInitContext, GameRapierEvents } from '../types';
import { GatekeeperBoss } from './boss';
import { CrateBody, readCrateStates } from './crates';
import type { PlatformerConfig } from './descriptor';
import { crateRespawnTriggers, ferryX, isDoorOpen, isSwitchActive, type EncounterTriggerSpec, type PickupSpec, type PlatformerLevel, type Rect, type SwitchSpec } from './levelSchema';
import { NpcActor, readNpcStates, type MovingThreat, type TargetPose } from './npcs';
import { GuidedPress, type PressStates } from './springPress';
import type { BoltState, BossState, CrateStates, NpcStates, RiderState } from './state';
import { FEATHER_JUMP_MULTIPLIER, JUMP_SPEED, RIDER_CAPSULE_SEGMENT, RIDER_GRAVITY, RIDER_RADIUS, RUN_SPEED, riderRunSpeed } from './riderKinematics';
export { RUN_SPEED, SWIFT_SPEED_MULTIPLIER } from './riderKinematics';

type Context = Pick<GameInitContext<PlatformerConfig>, 'world' | 'rapier' | 'tickRate'>;
export const TETHER_RANGE = 6.8;
export const THROW_SPEED = 12.2;
export const CARRY_OFFSET_Y = 1.18;
const PUSH_SPEED = 3.6;
const REEL_SPEED = 24;
const ZIP_SPEED = 14.5;
const AIR_JUMP_SPEED = 9.4;
const WALL_JUMP_Y_SPEED = 9.8;
const WALL_JUMP_X_SPEED = RUN_SPEED * 1.15;
const WALL_SLIDE_MAX_FALL = 3.2;
const BASE_AIR_JUMPS = 1;
const CAPSULE_HALF_HEIGHT = RIDER_CAPSULE_SEGMENT + RIDER_RADIUS;
const KCC_OFFSET = 0.02;

type Rider = { body: RAPIER.RigidBody; collider: RAPIER.Collider; player: PlayerSnapshot; motor: RiderState };
type Trigger = { kind: 'switch' | 'checkpoint' | 'hazard' | 'exit' | 'pickup'; rect: Rect; pickup?: PickupSpec };
export type MovementCue = {
  kind:
    | 'doubleJump'
    | 'wallJump'
    | 'tetherCast'
    | 'tetherLatch'
    | 'crateCatch'
    | 'crateThrow'
    | 'npcStun'
    | 'boltFire'
    | 'bossIntro'
    | 'bossSlam'
    | 'bossHit'
    | 'bossDefeat'
    | 'barrelBlast'
    | 'blockBreak'
    | 'crateRespawn';
  x: number;
  y: number;
  playerId?: string;
};

export class PlatformerWorld {
  readonly riders = new Map<string, Rider>();
  readonly crates = new Map<string, CrateBody>();
  readonly npcs = new Map<string, NpcActor>();
  readonly boss?: GatekeeperBoss;
  private readonly byCollider = new Map<number, Rider>();
  private readonly byCrateCollider = new Map<number, CrateBody>();
  private readonly byNpcCollider = new Map<number, NpcActor>();
  private readonly triggers = new Map<number, Trigger>();
  private readonly doors = new Map<string, RAPIER.Collider>();
  private readonly breakables = new Map<string, RAPIER.Collider>();
  private readonly broken: Record<string, number>;
  private readonly firedTriggers = new Set<string>();
  private readonly ferries = new Map<string, RAPIER.RigidBody>();
  private readonly supports = new Map<number, string>();
  private readonly fixedGeometry: RAPIER.Collider[] = [];
  private readonly ledgeTops = new Map<number, number>();
  private readonly pads = new Set<number>();
  private readonly toggleOccupied = new Set<string>();
  private readonly presses: GuidedPress[];
  private readonly controller: RAPIER.KinematicCharacterController;
  private readonly pendingCues: MovementCue[] = [];
  private bolts: BoltState[] = [];
  private nextBoltId = 1;

  constructor(
    private readonly ctx: Context,
    readonly level: PlatformerLevel,
    tick: number,
    switches: Record<string, number>,
    motions?: PressStates,
    crateStates?: CrateStates,
    npcStates?: NpcStates,
    boltStates?: readonly BoltState[],
    bossState?: BossState,
    brokenState?: Readonly<Record<string, number>>,
  ) {
    const { world, rapier } = ctx;
    this.broken = { ...(brokenState ?? {}) };
    this.controller = world.createCharacterController(KCC_OFFSET);
    this.controller.setUp({ x: 0, y: -1 });
    this.controller.enableAutostep(0.28, 0.18, false);
    this.controller.enableSnapToGround(0.18);
    this.controller.setMaxSlopeClimbAngle(Math.PI / 4);
    for (const rect of level.solids) this.fixed(rect);
    for (const ledge of level.oneWay) this.ledgeTops.set(this.fixed(ledge).handle, ledge.y - ledge.height / 2);
    for (const pad of level.bouncePads) this.pads.add(this.fixed(pad).handle);
    for (const door of level.doors) this.doors.set(door.id, this.fixed(door));
    for (const block of level.breakables ?? []) this.breakables.set(block.id, this.fixed(block));
    this.updateDoors(switches, tick);
    this.updateBreakables();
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
    for (const spec of level.crates ?? []) {
      const crate = new CrateBody(ctx, spec, crateStates?.[spec.id]);
      this.crates.set(spec.id, crate);
      this.byCrateCollider.set(crate.collider.handle, crate);
    }
    for (const spec of level.npcs ?? []) {
      const npc = new NpcActor(ctx, spec, npcStates?.[spec.id]);
      this.npcs.set(spec.id, npc);
      this.byNpcCollider.set(npc.collider.handle, npc);
    }
    if (boltStates?.length) {
      this.bolts = boltStates.map(b => ({ ...b }));
      this.nextBoltId = Math.max(1, ...this.bolts.map(b => b.id + 1));
    }
    if (level.boss) {
      this.boss = new GatekeeperBoss(level.boss, bossState);
    }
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
    for (const crate of this.crates.values()) crate.dispose();
    for (const npc of this.npcs.values()) npc.dispose();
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

  crateState(): { crates?: CrateStates } {
    return readCrateStates(this.crates);
  }

  npcState(tick: number): { npcs?: NpcStates } {
    return readNpcStates(this.npcs, tick);
  }

  bossState(): { boss?: BossState } {
    return this.boss ? { boss: this.boss.readState() } : {};
  }

  boltState(): { bolts?: BoltState[] } {
    return this.bolts.length ? { bolts: this.bolts.map(b => ({ ...b })) } : {};
  }

  brokenState(): { broken?: Record<string, number> } {
    return Object.keys(this.broken).length ? { broken: { ...this.broken } } : {};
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
  updateDoors(switches: Record<string, number>, tick = 0) {
    for (const door of this.level.doors) {
      this.doors.get(door.id)!.setEnabled(!isDoorOpen(door, this.level, switches, tick));
    }
  }

  updateBreakables() {
    for (const block of this.level.breakables ?? []) {
      this.breakables.get(block.id)!.setEnabled(this.broken[block.id] === undefined);
    }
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

  resetPrediction(
    player: PlayerSnapshot,
    motor: RiderState,
    tick: number,
    switches: Record<string, number>,
    motions?: PressStates,
    crateStates?: CrateStates,
    npcStates?: NpcStates,
    brokenState?: Readonly<Record<string, number>>,
  ) {
    for (const id of Object.keys(this.broken)) delete this.broken[id];
    if (brokenState) Object.assign(this.broken, brokenState);
    this.updateDoors(switches, tick);
    this.updateBreakables();
    for (const ferry of this.level.movingPlatforms) {
      const body = this.ferries.get(ferry.id)!;
      const pos = { x: ferryX(ferry, tick, switches[ferry.startsWhen]), y: ferry.y };
      body.setTranslation(pos, true);
      body.setNextKinematicTranslation(pos);
    }
    this.add({ ...player, local: true }, player, motor);
    const r = this.riders.get(player.playerId)!;
    r.player = structuredClone(player);
    r.motor = cloneMotor(motor);
    r.body.setTranslation(player, true);
    r.body.setNextKinematicTranslation(player);
    if (motions) for (const press of this.presses) press.reset(tick, motions[press.spec.id]);
    if (crateStates) {
      for (const [id, crate] of this.crates) {
        const state = crateStates[id];
        if (state) crate.reset(state);
      }
    }
    if (npcStates) {
      for (const [id, npc] of this.npcs) {
        const state = npcStates[id];
        if (state) npc.reset(state);
      }
    }
    this.syncQueries();
    return r;
  }

  add(spawn: PlayerSpawn, restored?: PlayerSnapshot, motor?: RiderState) {
    if (this.riders.has(spawn.playerId)) return;
    const pos = restored ?? spawn.spawnPoint ?? this.level.spawns[this.riders.size % this.level.spawns.length];
    const { world, rapier } = this.ctx;
    const body = world.createRigidBody(rapier.RigidBodyDesc.kinematicPositionBased().setTranslation(pos.x, pos.y));
    // Membership 0x0002, filter 0xFFFB: collides with solids/crates/sensors (0x0001) but excludes NPC group (0x0004)
    // so kinematic riders cannot pinch stunned dynamic NPCs against static floors (rider<->NPC is handled in resolveNpcAndBoltInteractions).
    const collider = world.createCollider(
      rapier.ColliderDesc.capsule(RIDER_CAPSULE_SEGMENT, RIDER_RADIUS)
        .setCollisionGroups(0x0002_fffb)
        .setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL),
      body,
    );
    const player: PlayerSnapshot = restored ? structuredClone(restored) : {
      playerId: spawn.playerId, peerId: spawn.peerId, displayName: spawn.displayName, hue: spawn.hue,
      x: pos.x, y: pos.y, vx: 0, vy: 0, facingDx: 1, facingDy: 0, aimDx: 1, aimDy: 0,
      role: 'player', team: 'players', hp: 1, maxHp: 1, alive: true, respawnTick: 0, lastUsedSlot: -1,
      statuses: [], resources: [], slotCooldownTicks: [], lastInputSequence: 0, anim: { clip: 'idle', startTick: 0 },
    };
    const rider = { body, collider, player, motor: motor ? cloneMotor(motor) : { playerId: spawn.playerId,
      move: 0, jumpUntil: -10, lastGroundTick: -10, checkpoint: '', support: '' } };
    this.riders.set(spawn.playerId, rider);
    this.byCollider.set(collider.handle, rider);
  }
  remove(id: string) {
    const r = this.riders.get(id);
    if (!r) return;
    if (r.motor.heldCrate) {
      this.crates.get(r.motor.heldCrate)?.setHeld(undefined);
    }
    if (r.motor.heldNpc) {
      this.npcs.get(r.motor.heldNpc)?.setHeld(undefined);
    }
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
    const aimLen = Math.hypot(input.aimDx, input.aimDy);
    if (aimLen > 0.1) {
      r.player.aimDx = input.aimDx / aimLen;
      r.player.aimDy = input.aimDy / aimLen;
    } else if (Math.abs(r.motor.move) > 0.1) {
      r.player.aimDx = Math.sign(r.motor.move);
      r.player.aimDy = 0;
    }
    if (input.slotPresses.includes(1)) {
      r.motor.aimingTether = true;
      r.player.charging = tetherCharge(r.player);
    }
    if (input.slotReleases.includes(1)) {
      r.motor.aimingTether = undefined;
      r.player.charging = undefined;
      this.fireTether(r, tick);
    }
  }

  advance(tick: number, switches: Record<string, number>) {
    const dt = 1 / this.ctx.tickRate;
    this.firedTriggers.clear();
    for (const press of this.presses) press.advance(tick);
    const carry = new Map<string, number>();
    for (const ferry of this.level.movingPlatforms) {
      const body = this.ferries.get(ferry.id)!;
      const x = ferryX(ferry, tick, switches[ferry.startsWhen]);
      carry.set(ferry.id, x - body.translation().x);
      body.setNextKinematicTranslation({ x, y: ferry.y });
    }
    const reeledCrates = new Set<string>();
    const reeledNpcs = new Set<string>();
    for (const rider of this.riders.values()) {
      if (rider.motor.tether?.kind === 'anchor') {
        this.moveAnchorZip(rider, tick);
      } else {
        this.move(rider, tick, carry.get(rider.motor.support) ?? 0);
      }
      this.advanceTetherBeam(rider, tick, dt, reeledCrates, reeledNpcs);
      this.syncHeldCarry(rider, tick);
      this.syncSkillBarState(rider, tick);
    }
    for (const [id, crate] of this.crates) {
      if (crate.stepFree(tick, dt, this.level.worldBounds, this.level.hazards, reeledCrates.has(id))) {
        this.pendingCues.push({ kind: 'crateRespawn', x: crate.spec.x, y: crate.spec.y });
      }
    }
    if (this.npcs.size > 0 || this.boss) {
      const targetPoses: TargetPose[] = [...this.riders.values()].map(r => {
        const p = r.body.nextTranslation();
        return { id: r.player.playerId, x: p.x, y: p.y, vx: r.player.vx, vy: r.player.vy };
      });
      if (this.npcs.size > 0) {
        const threats: MovingThreat[] = [];
        const crateObstacles: Rect[] = [];
        for (const [crateId, crate] of this.crates) {
          if (crate.heldBy || crate.isSpent()) continue;
          const p = crate.body.translation();
          crateObstacles.push({ id: crateId, x: p.x, y: p.y, width: crate.spec.width, height: crate.spec.height });
          const v = crate.body.linvel();
          if (Math.hypot(v.x, v.y) > 2.5) {
            threats.push({ x: p.x, y: p.y, vx: v.x, vy: v.y, radius: Math.max(crate.spec.width, crate.spec.height) / 2 });
          }
        }
        for (const other of this.npcs.values()) {
          if (other.heldBy || !other.isStunned(tick)) continue;
          const v = other.body.linvel();
          if (Math.hypot(v.x, v.y) > 3.5) {
            const p = other.body.translation();
            threats.push({ x: p.x, y: p.y, vx: v.x, vy: v.y, radius: Math.max(other.spec.width, other.spec.height) / 2 });
          }
        }
        const hasLos = (from: { x: number; y: number }, to: { x: number; y: number }) => {
          const dx = to.x - from.x;
          const dy = to.y - from.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 0.2) return true;
          return this.tetherLineOfSight(from, { x: dx / dist, y: dy / dist }, dist) >= dist - 0.35;
        };
        for (const [id, npc] of this.npcs) {
          npc.step(tick, dt, this.level, switches, targetPoses, threats, reeledNpcs.has(id), hasLos, bolt => {
            this.bolts.push({ id: this.nextBoltId++, ...bolt });
            this.pendingCues.push({ kind: 'boltFire', x: bolt.x, y: bolt.y });
          }, this.broken, crateObstacles);
        }
      }
      if (this.boss) {
        const res = this.boss.step(
          tick,
          dt,
          targetPoses,
          bolt => {
            this.bolts.push({ id: this.nextBoltId++, ...bolt });
          },
          cue => {
            this.pendingCues.push(cue);
            if (cue.kind === 'bossSlam' && this.boss) {
              this.firedTriggers.add(this.boss.spec.id);
            }
          },
        );
        if (res.defeatedSwitch && switches[res.defeatedSwitch] === undefined) {
          switches[res.defeatedSwitch] = tick;
          this.updateDoors(switches, tick);
        }
      }
    }
  }

  resolveNpcAndBoltInteractions(tick: number): Rider[] {
    const hurt = new Set<Rider>();
    const dt = 1 / this.ctx.tickRate;
    const toDetonate: CrateBody[] = [];

    // 0. Check thrown exploding barrels hitting walls, floors, cracked blocks, or boss slams.
    for (const crate of this.crates.values()) {
      if (crate.heldBy || crate.isSpent() || !crate.isBarrel) continue;
      const cv = crate.body.linvel();
      const cp = crate.body.translation();
      const preSpeed = Math.hypot(crate.preStepVx, crate.preStepVy);
      const postSpeed = Math.hypot(cv.x, cv.y);
      const hitWallHard = Math.abs(crate.preStepVx) >= 4.5 && Math.abs(cv.x) <= Math.abs(crate.preStepVx) * 0.55;
      const hitFloorThrown = Math.abs(crate.preStepVx) >= 4.0 && crate.preStepVy > 2.5 && cv.y < 0.9;
      const hitHeavyImpact = preSpeed >= 10.5 && preSpeed - postSpeed >= 4.2;
      let hitBreakable = false;
      if (Math.max(preSpeed, postSpeed) >= 3.5 && this.level.breakables?.length) {
        for (const b of this.level.breakables) {
          if (this.broken[b.id] !== undefined) continue;
          if (Math.abs(cp.x - b.x) <= (crate.spec.width + b.width) / 2 + 0.18
            && Math.abs(cp.y - b.y) <= (crate.spec.height + b.height) / 2 + 0.18) {
            hitBreakable = true;
            break;
          }
        }
      }
      if (hitWallHard || hitFloorThrown || hitHeavyImpact || hitBreakable) {
        toDetonate.push(crate);
      }
    }
    if (this.boss && this.firedTriggers.has(this.boss.spec.id)) {
      const bx = this.boss.x;
      const by = this.boss.y;
      for (const crate of this.crates.values()) {
        if (crate.heldBy || crate.isSpent() || !crate.isBarrel) continue;
        const cp = crate.body.translation();
        if (Math.hypot(cp.x - bx, cp.y - by) <= 4.2) toDetonate.push(crate);
      }
      let brokeAny = false;
      for (const b of this.level.breakables ?? []) {
        if (this.broken[b.id] !== undefined) continue;
        if (rectDistance(bx, by, b) <= 3.2) {
          this.broken[b.id] = tick;
          this.pendingCues.push({ kind: 'blockBreak', x: b.x, y: b.y });
          brokeAny = true;
        }
      }
      if (brokeAny) this.updateBreakables();
    }

    // 1. Thrown crates and fast-thrown stunned NPCs stun active (non-stunned) NPCs once on impact.
    for (const crate of this.crates.values()) {
      if (crate.heldBy || crate.isSpent()) continue;
      const cv = crate.body.linvel();
      // Only an actively moving/thrown crate stuns an NPC; hopping onto a resting floor crate must not self-stun.
      if (Math.hypot(cv.x, cv.y) < 2.2) continue;
      const cp = crate.body.translation();
      for (const npc of this.npcs.values()) {
        if (npc.heldBy || npc.isStunned(tick)) continue;
        const nv = npc.body.linvel();
        const relVx = cv.x - nv.x;
        const relVy = cv.y - nv.y;
        if (Math.hypot(relVx, relVy) < 3.5) continue;
        const np = npc.body.translation();
        if (Math.abs(cp.x - np.x) <= (crate.spec.width + npc.spec.width) / 2 + 0.08
          && Math.abs(cp.y - np.y) <= (crate.spec.height + npc.spec.height) / 2 + 0.08) {
          if (crate.isBarrel) {
            toDetonate.push(crate);
            break;
          }
          const hitFromAbove = cp.y < np.y - 0.15 && relVy > 1.8;
          if (hitFromAbove) {
            npc.stun(tick, 150, relVx * 0.25, Math.max(0, nv.y));
            const deflectDir = Math.sign(cp.x - np.x) || Math.sign(relVx) || 1;
            crate.body.setLinvel({ x: deflectDir * 2.2, y: -3.0 }, true);
          } else {
            npc.stun(tick, 150, Math.sign(relVx || 1) * 4.2, -2.5);
            crate.body.setLinvel({ x: cv.x * 0.35, y: Math.min(cv.y, -1.2) }, true);
          }
          this.pendingCues.push({ kind: 'npcStun', x: np.x, y: np.y });
        }
      }
    }
    const npcList = [...this.npcs.values()];
    for (const attacker of npcList) {
      if (attacker.heldBy || !attacker.isStunned(tick)) continue;
      const av = attacker.body.linvel();
      const ap = attacker.body.translation();
      for (const victim of npcList) {
        if (victim === attacker || victim.heldBy || victim.isStunned(tick)) continue;
        const vv = victim.body.linvel();
        const relVx = av.x - vv.x;
        const relVy = av.y - vv.y;
        if (Math.hypot(relVx, relVy) < 4.5) continue;
        const vp = victim.body.translation();
        if (Math.abs(ap.x - vp.x) <= (attacker.spec.width + victim.spec.width) / 2 + 0.08
          && Math.abs(ap.y - vp.y) <= (attacker.spec.height + victim.spec.height) / 2 + 0.08) {
          victim.stun(tick, 150, Math.sign(relVx || 1) * 4.5, -2.5);
          this.pendingCues.push({ kind: 'npcStun', x: vp.x, y: vp.y });
        }
      }
    }

    // 2. Rider vs NPC stomp-to-stun or hazard contact.
    for (const rider of this.riders.values()) {
      const rp = rider.body.translation();
      for (const npc of this.npcs.values()) {
        if (npc.heldBy || npc.isIgnoringRider(rider.player.playerId, tick)) continue;
        const np = npc.body.translation();
        if (Math.abs(rp.x - np.x) > npc.spec.width / 2 + 0.34
          || Math.abs(rp.y - np.y) > npc.spec.height / 2 + CAPSULE_HALF_HEIGHT - 0.04) {
          continue;
        }
        if (npc.isStunned(tick)) continue;
        const stomped = rider.player.vy > 0.2 && rp.y < np.y - 0.12;
        if (stomped) {
          npc.stun(tick);
          rider.player.vy = -10.5;
          rider.motor.airJumpsLeft = maxAirJumps(rider.motor, tick);
          this.pendingCues.push({ kind: 'npcStun', x: np.x, y: np.y, playerId: rider.player.playerId });
        } else {
          hurt.add(rider);
        }
      }
    }

    // 2b. Boss combat: thrown crates / stunned NPCs deal damage; stomping vulnerable crown deals damage; armored crown safely bounces.
    if (this.boss && this.boss.isActive()) {
      const boss = this.boss;
      for (const crate of this.crates.values()) {
        if (crate.heldBy || crate.isSpent() || !boss.canTakeDamage(tick)) continue;
        const cv = crate.body.linvel();
        // Only an actively thrown/moving crate hurts the boss; leaping/charging past a stationary shelf crate must not self-damage.
        if (Math.hypot(cv.x, cv.y) < 3.5) continue;
        const cp = crate.body.translation();
        const relVx = cv.x - boss.vx;
        const relVy = cv.y - boss.vy;
        if (Math.hypot(relVx, relVy) < 3.5) continue;
        if (Math.abs(cp.x - boss.x) <= crate.spec.width / 2 + boss.halfW + 0.1
          && Math.abs(cp.y - boss.y) <= crate.spec.height / 2 + boss.halfH + 0.1) {
          if (crate.isBarrel) {
            toDetonate.push(crate);
          } else if (boss.applyDamage(tick, Math.sign(cv.x || relVx || 1), cue => this.pendingCues.push(cue))) {
            if (crate.hasCustomRespawnPolicy()) {
              crate.shatter(tick);
              this.pendingCues.push({ kind: 'blockBreak', x: cp.x, y: cp.y });
            } else {
              // Rebound physically off the boss chassis onto the arena floor so players must retrieve or rotate crates.
              const reboundDir = Math.sign(cp.x - boss.x) || -Math.sign(cv.x || 1);
              crate.body.setLinvel({ x: reboundDir * 4.2, y: -4.8 }, true);
            }
          }
        }
      }
      for (const npc of this.npcs.values()) {
        if (npc.heldBy || !npc.isStunned(tick) || !boss.canTakeDamage(tick)) continue;
        const nv = npc.body.linvel();
        if (Math.hypot(nv.x, nv.y) < 4.5) continue;
        const np = npc.body.translation();
        const relVx = nv.x - boss.vx;
        const relVy = nv.y - boss.vy;
        if (Math.hypot(relVx, relVy) < 4.5) continue;
        if (Math.abs(np.x - boss.x) <= npc.spec.width / 2 + boss.halfW + 0.1
          && Math.abs(np.y - boss.y) <= npc.spec.height / 2 + boss.halfH + 0.1) {
          if (boss.applyDamage(tick, Math.sign(relVx || 1), cue => this.pendingCues.push(cue))) {
            npc.body.setLinvel({ x: -Math.sign(relVx || 1) * 3.2, y: -3.2 }, true);
          }
        }
      }
      for (const rider of this.riders.values()) {
        const rp = rider.body.translation();
        if (Math.abs(rp.x - boss.x) > boss.halfW + 0.34
          || Math.abs(rp.y - boss.y) > boss.halfH + CAPSULE_HALF_HEIGHT - 0.04) {
          continue;
        }
        const stomped = rider.player.vy > 0.2 && rp.y < boss.y - boss.halfH * 0.42;
        if (stomped) {
          if (boss.isVulnerableToStomp() && boss.applyDamage(tick, Math.sign(boss.x - rp.x) || 1, cue => this.pendingCues.push(cue))) {
            rider.player.vy = -12.0;
          } else {
            // Armored crown bounces the rider safely upward instead of dealing cheap contact damage.
            rider.player.vy = -9.6;
            this.pendingCues.push({ kind: 'tetherCast', x: boss.x, y: boss.y - boss.halfH, playerId: rider.player.playerId });
          }
          rider.motor.airJumpsLeft = maxAirJumps(rider.motor, tick);
        } else if (!boss.isHarmless()) {
          hurt.add(rider);
        }
      }
    }

    // 3. Advance drone bolts; solid walls, closed doors, and crates block bolts.
    const surviving: BoltState[] = [];
    for (const bolt of this.bolts) {
      if (tick >= bolt.expiresAt) continue;
      const stepX = bolt.vx * dt;
      const stepY = bolt.vy * dt;
      const stepDist = Math.hypot(stepX, stepY);
      if (stepDist > 1e-4) {
        const hitDist = this.boltObstacleHit(bolt, { x: stepX / stepDist, y: stepY / stepDist }, stepDist + 0.2);
        if (hitDist < stepDist + 0.18) continue;
      }
      bolt.x += stepX;
      bolt.y += stepY;
      if (Math.abs(bolt.x) > this.level.worldBounds.width / 2 || Math.abs(bolt.y) > this.level.worldBounds.height / 2) {
        continue;
      }
      // Carried or free crates shield riders from incoming bolts (barrels detonate on bolt impact!).
      let blockedByCrate = false;
      for (const crate of this.crates.values()) {
        if (crate.isSpent()) continue;
        const cp = crate.body.translation();
        if (Math.abs(bolt.x - cp.x) <= crate.spec.width / 2 + 0.24 && Math.abs(bolt.y - cp.y) <= crate.spec.height / 2 + 0.24) {
          blockedByCrate = true;
          if (crate.isBarrel && !crate.heldBy) toDetonate.push(crate);
          break;
        }
      }
      if (blockedByCrate) continue;
      let hitRider = false;
      for (const rider of this.riders.values()) {
        const rp = rider.body.translation();
        if (Math.abs(bolt.x - rp.x) <= 0.44 && Math.abs(bolt.y - rp.y) <= CAPSULE_HALF_HEIGHT + 0.16) {
          hurt.add(rider);
          hitRider = true;
          break;
        }
      }
      if (!hitRider) surviving.push(bolt);
    }
    this.bolts = surviving;

    // 4. Resolve queued barrel explosions and chain reactions deterministically.
    while (toDetonate.length > 0) {
      const barrel = toDetonate.shift()!;
      if (barrel.isSpent()) continue;
      this.detonateBarrel(barrel, tick, toDetonate);
    }
    return [...hurt];
  }

  private detonateBarrel(barrel: CrateBody, tick: number, chainQueue: CrateBody[]) {
    const bp = barrel.body.translation();
    const bx = bp.x;
    const by = bp.y;
    const radius = barrel.spec.blastRadius ?? 3.4;
    if (barrel.heldBy) {
      const carrier = this.riders.get(barrel.heldBy);
      if (carrier?.motor.heldCrate === barrel.spec.id) carrier.motor.heldCrate = undefined;
    }
    barrel.shatter(tick);
    this.pendingCues.push({ kind: 'barrelBlast', x: bx, y: by });

    // Break cracked blocks within blast radius.
    let brokeAny = false;
    for (const block of this.level.breakables ?? []) {
      if (this.broken[block.id] !== undefined) continue;
      if (rectDistance(bx, by, block) <= radius) {
        this.broken[block.id] = tick;
        this.pendingCues.push({ kind: 'blockBreak', x: block.x, y: block.y });
        brokeAny = true;
      }
    }
    if (brokeAny) this.updateBreakables();

    // Stun and knock back NPCs inside blast radius.
    for (const npc of this.npcs.values()) {
      if (npc.heldBy) continue;
      const np = npc.body.translation();
      const dx = np.x - bx;
      const dy = np.y - by;
      const dist = Math.hypot(dx, dy);
      if (dist <= radius + Math.max(npc.spec.width, npc.spec.height) / 2) {
        const dir = dist > 0.05 ? dx / dist : 1;
        npc.stun(tick, 210, dir * 5.2, -4.2);
        this.pendingCues.push({ kind: 'npcStun', x: np.x, y: np.y });
      }
    }

    // Damage boss if inside blast radius.
    if (this.boss && this.boss.isActive() && this.boss.canTakeDamage(tick)) {
      const dx = this.boss.x - bx;
      const dy = this.boss.y - by;
      if (Math.hypot(dx, dy) <= radius + Math.max(this.boss.halfW, this.boss.halfH)) {
        this.boss.applyDamage(tick, Math.sign(dx || 1), cue => this.pendingCues.push(cue));
      }
    }

    // Chain-detonate nearby barrels and shove nearby plain crates radially.
    for (const other of this.crates.values()) {
      if (other === barrel || other.heldBy || other.isSpent()) continue;
      const op = other.body.translation();
      const dx = op.x - bx;
      const dy = op.y - by;
      const dist = Math.hypot(dx, dy);
      if (dist > radius + Math.max(other.spec.width, other.spec.height) / 2) continue;
      if (other.isBarrel) {
        chainQueue.push(other);
      } else {
        const dir = dist > 0.05 ? dx / dist : 1;
        other.body.setLinvel({ x: dir * 6.0, y: -4.2 }, true);
      }
    }
  }

  triggerCrateRespawns(extraTriggers: ReadonlySet<string>, tick: number) {
    if (!this.crates.size) return;
    if (!this.firedTriggers.size && !extraTriggers.size) return;
    for (const crate of this.crates.values()) {
      if (crate.heldBy) continue;
      const refs = crateRespawnTriggers(crate.spec);
      if (!refs.length) continue;
      if (!refs.some(id => this.firedTriggers.has(id) || extraTriggers.has(id))) continue;
      const pos = crate.body.translation();
      if (crate.isSpent() || Math.hypot(pos.x - crate.spec.x, pos.y - crate.spec.y) > 0.35) {
        crate.respawn();
        this.pendingCues.push({ kind: 'crateRespawn', x: crate.spec.x, y: crate.spec.y });
      }
    }
    void tick;
  }

  clampDynamicBodies(tick = 0) {
    for (const crate of this.crates.values()) crate.clampToBounds(this.level.worldBounds, tick);
    for (const npc of this.npcs.values()) npc.clampToBounds(this.level.worldBounds);
  }

  private boltObstacleHit(origin: { x: number; y: number }, dir: { x: number; y: number }, range: number): number {
    const ray = new this.ctx.rapier.Ray(origin, dir);
    const hit = this.ctx.world.castRay(
      ray,
      range,
      true,
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      undefined,
      undefined,
      other => !this.byCollider.has(other.handle)
        && !this.byNpcCollider.has(other.handle)
        && !this.ledgeTops.has(other.handle)
        && !this.byCrateCollider.get(other.handle)?.isSpent(),
    );
    return hit ? hit.timeOfImpact : range;
  }

  evaluateSwitches(switches: Record<string, number>, tick: number): { activated: SwitchSpec[]; pulsed: SwitchSpec[]; changed: boolean } {
    const activated: SwitchSpec[] = [];
    const pulsed: SwitchSpec[] = [];
    let changed = false;
    for (const sw of this.level.switches) {
      const mode = sw.mode ?? 'latch';
      const occupied = this.isSwitchOccupied(sw, tick);
      const wasActive = switches[sw.id] !== undefined;
      if (mode === 'latch') {
        if (occupied && !wasActive) {
          switches[sw.id] = tick;
          activated.push(sw);
          pulsed.push(sw);
          changed = true;
        }
      } else if (mode === 'pressure') {
        if (occupied && !wasActive) {
          switches[sw.id] = tick;
          activated.push(sw);
          pulsed.push(sw);
          changed = true;
        } else if (!occupied && wasActive) {
          delete switches[sw.id];
          changed = true;
        }
      } else if (mode === 'timed') {
        const duration = sw.durationTicks ?? 150;
        if (occupied) {
          if (!wasActive) {
            activated.push(sw);
            pulsed.push(sw);
          }
          switches[sw.id] = tick;
          changed = true;
        } else if (wasActive && tick - switches[sw.id] >= duration) {
          delete switches[sw.id];
          changed = true;
        }
      } else if (mode === 'toggle') {
        const wasOccupied = this.toggleOccupied.has(sw.id);
        if (occupied && !wasOccupied) {
          this.toggleOccupied.add(sw.id);
          if (wasActive) {
            delete switches[sw.id];
          } else {
            switches[sw.id] = tick;
            activated.push(sw);
          }
          pulsed.push(sw);
          changed = true;
        } else if (!occupied && wasOccupied) {
          this.toggleOccupied.delete(sw.id);
        }
      }
    }
    if (changed) this.updateDoors(switches, tick);
    return { activated, pulsed, changed };
  }

  evaluateEncounterTriggers(
    switches: Readonly<Record<string, number>>,
    tick: number,
    fired: Readonly<Record<string, number>>,
  ): EncounterTriggerSpec[] {
    const triggers = this.level.encounters;
    if (!triggers?.length) return [];
    const triggered: EncounterTriggerSpec[] = [];
    for (const spec of triggers) {
      if (fired[spec.encounterId] !== undefined) continue;
      if (spec.requires) {
        const sw = this.level.switches.find(s => s.id === spec.requires);
        const ready = sw ? isSwitchActive(sw, switches, tick) : switches[spec.requires] !== undefined;
        if (!ready) continue;
      }
      const entered = [...this.riders.values()].some(({ body }) => {
        const p = body.translation();
        return Math.abs(p.x - spec.x) <= spec.width / 2 + 0.34
          && Math.abs(p.y - spec.y) <= spec.height / 2 + CAPSULE_HALF_HEIGHT;
      });
      if (entered) triggered.push(spec);
    }
    return triggered;
  }

  private isSwitchOccupied(sw: SwitchSpec, tick: number): boolean {
    for (const rider of this.riders.values()) {
      const pos = rider.body.translation();
      if (Math.abs(pos.x - sw.x) <= sw.width / 2 + 0.34 && Math.abs(pos.y - sw.y) <= sw.height / 2 + CAPSULE_HALF_HEIGHT + 0.04) {
        return true;
      }
    }
    for (const crate of this.crates.values()) {
      if (crate.overlapsRect(sw)) return true;
    }
    for (const npc of this.npcs.values()) {
      if (npc.isStunned(tick) && npc.overlapsRect(sw)) return true;
    }
    return false;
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

    const speed = riderRunSpeed(motor.boostUntil, tick);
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
        this.canCollide(other, pos.y + CAPSULE_HALF_HEIGHT, vy, deck?.id, dropThrough, player.playerId, tick));
    let delta = this.controller.computedMovement();
    let computedGrounded = this.controller.computedGrounded();
    let hitSupport = this.support();
    let hitPad = this.pads.size > 0 && this.onPad();
    let hitWall = this.wallContact();
    this.pushContactedCrates(motor.move);
    let steppedOntoQuay = false;
    if (Math.abs(stride) > 0.001 && Math.abs(delta.x - desiredX) > 0.005) {
      if (deck) {
        const lifted = this.tryDeckStepUp(body, collider, pos, desiredX, vy, deck.id, dropThrough, player.playerId, tick);
        if (lifted && Math.abs(lifted.x) > Math.abs(delta.x) + 0.005) {
          delta = lifted;
          steppedOntoQuay = true;
          hitSupport = '';
          hitPad = this.pads.size > 0 && this.onPad();
        }
      } else if (hitWall === 0 && this.floorContact() && !this.crateSideContact()) {
        const unstuck = this.tryFloorSkinUnstick(body, collider, pos, desiredX, vy, dropThrough, player.playerId, tick);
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
    const minY = -this.level.worldBounds.height / 2 + CAPSULE_HALF_HEIGHT + 0.1;
    const clampedY = Math.max(minY, pos.y + delta.y);
    if (clampedY !== pos.y + delta.y && player.vy < 0) player.vy = 0;
    body.setNextKinematicTranslation({ x: Math.max(-this.level.worldBounds.width / 2 + 0.36,
      Math.min(this.level.worldBounds.width / 2 - 0.36, nextX)), y: clampedY });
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

  private fireTether(rider: Rider, tick: number) {
    const { motor, player, body } = rider;
    const pos = body.translation();
    const dir = aimVector(player);
    // 1. If carrying a crate or stunned NPC overhead, release or throw it along the aimed vector.
    if (motor.heldCrate || motor.heldNpc) {
      const heldCrate = motor.heldCrate ? this.crates.get(motor.heldCrate) : undefined;
      const heldNpc = motor.heldNpc ? this.npcs.get(motor.heldNpc) : undefined;
      motor.heldCrate = undefined;
      motor.heldNpc = undefined;
      motor.tetherCooldownUntil = tick + 8;
      const carried = heldCrate ?? heldNpc;
      if (!carried) return;
      const gentleDrop = Boolean(motor.downHeld) || dir.y > 0.72;
      const desiredSpawn = gentleDrop
        ? { x: pos.x + player.facingDx * 0.92, y: pos.y + 0.06 }
        : { x: pos.x + dir.x * 0.52, y: pos.y - 0.88 };
      const spawn = this.safeCrateReleasePos(pos, desiredSpawn, carried.spec.width, carried.spec.height);
      const vel = gentleDrop
        ? { x: player.facingDx * 2.0, y: 0.4 }
        : { x: dir.x * THROW_SPEED + player.vx * 0.25, y: dir.y * THROW_SPEED - 2.2 };
      carried.ignoreRider(player.playerId, tick + 6);
      if (heldCrate) {
        heldCrate.setHeld(undefined, spawn, vel);
      } else if (heldNpc) {
        heldNpc.setHeld(undefined, spawn, vel, tick);
        // 180 ticks (~6 s) gives a fair sprint window when using a stunned NPC as a living pressure-plate timer.
        heldNpc.stun(tick, 180, vel.x, vel.y);
      }
      this.pendingCues.push({ kind: 'crateThrow', x: spawn.x, y: spawn.y, playerId: player.playerId });
      return;
    }
    if ((motor.tetherCooldownUntil ?? -10) > tick) return;
    const origin = { x: pos.x, y: pos.y - 0.15 };
    const maxDist = this.tetherLineOfSight(origin, dir, TETHER_RANGE);
    const target = this.pickTetherTarget(origin, dir, maxDist, tick);
    if (target?.kind === 'crate') {
      motor.tether = { kind: 'crate', targetId: target.id, x: target.x, y: target.y, untilTick: tick + 14 };
      motor.tetherCooldownUntil = tick + 10;
      this.pendingCues.push({ kind: 'tetherLatch', x: target.x, y: target.y, playerId: player.playerId });
    } else if (target?.kind === 'npc') {
      this.npcs.get(target.id)?.stun(tick);
      motor.tether = { kind: 'npc', targetId: target.id, x: target.x, y: target.y, untilTick: tick + 14 };
      motor.tetherCooldownUntil = tick + 10;
      this.pendingCues.push({ kind: 'tetherLatch', x: target.x, y: target.y, playerId: player.playerId });
    } else if (target?.kind === 'anchor') {
      motor.tether = { kind: 'anchor', targetId: target.id, x: target.x, y: target.y, untilTick: tick + 20 };
      motor.support = '';
      motor.airJumpsLeft = maxAirJumps(motor, tick);
      motor.tetherCooldownUntil = tick + 12;
      this.pendingCues.push({ kind: 'tetherLatch', x: target.x, y: target.y, playerId: player.playerId });
    } else {
      const tipDist = Math.min(maxDist, 4.2);
      const tipX = Math.max(-this.level.worldBounds.width / 2 + 0.2, Math.min(this.level.worldBounds.width / 2 - 0.2, origin.x + dir.x * tipDist));
      const tipY = Math.max(-this.level.worldBounds.height / 2 + 0.2, Math.min(this.level.worldBounds.height / 2 - 0.2, origin.y + dir.y * tipDist));
      motor.tether = { kind: 'miss', x: tipX, y: tipY, untilTick: tick + 5 };
      motor.tetherCooldownUntil = tick + 8;
      this.pendingCues.push({ kind: 'tetherCast', x: tipX, y: tipY, playerId: player.playerId });
    }
  }

  private safeCrateReleasePos(riderPos: { x: number; y: number }, target: { x: number; y: number }, w: number, h: number) {
    const dx = target.x - riderPos.x;
    const dy = target.y - riderPos.y;
    const dist = Math.hypot(dx, dy);
    const maxX = this.level.worldBounds.width / 2 - w / 2 - 0.05;
    const maxY = this.level.worldBounds.height / 2 - h / 2 - 0.05;
    if (dist > 0.05) {
      const hitDist = this.tetherLineOfSight(riderPos, { x: dx / dist, y: dy / dist }, dist + Math.max(w, h) * 0.45);
      if (hitDist < dist + Math.max(w, h) * 0.35) {
        return {
          x: Math.max(-maxX, Math.min(maxX, riderPos.x)),
          y: Math.max(-maxY, Math.min(maxY, riderPos.y - 0.95)),
        };
      }
    }
    return {
      x: Math.max(-maxX, Math.min(maxX, target.x)),
      y: Math.max(-maxY, Math.min(maxY, target.y)),
    };
  }

  private tetherLineOfSight(origin: { x: number; y: number }, dir: { x: number; y: number }, range: number): number {
    const ray = new this.ctx.rapier.Ray(origin, dir);
    const hit = this.ctx.world.castRay(
      ray,
      range,
      true,
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS,
      undefined,
      undefined,
      undefined,
      other => !this.byCollider.has(other.handle)
        && !this.byCrateCollider.has(other.handle)
        && !this.byNpcCollider.has(other.handle)
        && !this.ledgeTops.has(other.handle),
    );
    return hit ? Math.min(range, hit.timeOfImpact) : range;
  }

  private pickTetherTarget(origin: { x: number; y: number }, dir: { x: number; y: number }, maxDist: number, tick: number) {
    let best: { kind: 'crate' | 'npc' | 'anchor'; id: string; x: number; y: number; score: number } | undefined;
    for (const [id, crate] of this.crates) {
      if (crate.heldBy || crate.isSpent()) continue;
      const p = crate.body.translation();
      const dx = p.x - origin.x;
      const dy = p.y - origin.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.05 || dist > maxDist + 0.6) continue;
      const along = dx * dir.x + dy * dir.y;
      const perp = Math.abs(dx * dir.y - dy * dir.x);
      const dot = along / dist;
      if (along < -0.25 || (dist > 1.7 && (dot < 0.78 || perp > 1.25))) continue;
      const score = perp * 2.2 + dist * 0.35;
      if (!best || score < best.score) best = { kind: 'crate', id, x: p.x, y: p.y, score };
    }
    for (const [id, npc] of this.npcs) {
      if (!npc.canBeTethered(tick)) continue;
      const p = npc.body.translation();
      const dx = p.x - origin.x;
      const dy = p.y - origin.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.05 || dist > maxDist + 0.6) continue;
      const along = dx * dir.x + dy * dir.y;
      const perp = Math.abs(dx * dir.y - dy * dir.x);
      const dot = along / dist;
      if (along < -0.25 || (dist > 1.7 && (dot < 0.78 || perp > 1.3))) continue;
      const score = perp * 2.2 + dist * 0.35 + 0.05;
      if (!best || score < best.score) best = { kind: 'npc', id, x: p.x, y: p.y, score };
    }
    for (const anchor of this.level.anchors ?? []) {
      const dx = anchor.x - origin.x;
      const dy = anchor.y - origin.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 0.8 || dist > maxDist + 0.5) continue;
      const along = dx * dir.x + dy * dir.y;
      const perp = Math.abs(dx * dir.y - dy * dir.x);
      const dot = along / dist;
      if (along <= 0 || dot < 0.82 || perp > 1.3) continue;
      const score = perp * 2.2 + dist * 0.35 + 0.15;
      if (!best || score < best.score) best = { kind: 'anchor', id: anchor.id, x: anchor.x, y: anchor.y, score };
    }
    return best;
  }

  private moveAnchorZip(rider: Rider, tick: number) {
    const { motor, player, collider, body } = rider;
    const tether = motor.tether;
    if (!tether || tether.kind !== 'anchor') return;
    const dt = 1 / this.ctx.tickRate;
    const pos = body.translation();
    // Jump-cancel out of an anchor zip for an energetic upward fling.
    if (motor.jumpUntil >= tick) {
      motor.jumpUntil = -10;
      motor.tether = undefined;
      player.vy = -9.6;
      this.pendingCues.push({ kind: 'doubleJump', x: pos.x, y: pos.y + 0.4, playerId: player.playerId });
      this.move(rider, tick, 0);
      return;
    }
    const dx = tether.x - pos.x;
    const dy = (tether.y + 0.35) - pos.y;
    const dist = Math.hypot(dx, dy);
    if (dist <= 0.78 || tick >= tether.untilTick) {
      motor.tether = undefined;
      player.vy = Math.min(player.vy, -3.5);
      this.move(rider, tick, 0);
      return;
    }
    const step = Math.min(dist, ZIP_SPEED * dt);
    const desired = { x: (dx / dist) * step, y: (dy / dist) * step };
    this.controller.computeColliderMovement(collider, desired,
      this.ctx.rapier.QueryFilterFlags.EXCLUDE_SENSORS, undefined, other =>
        this.canCollide(other, pos.y + CAPSULE_HALF_HEIGHT, desired.y / dt, undefined, true, player.playerId, tick));
    const delta = this.controller.computedMovement();
    const moved = Math.hypot(delta.x, delta.y);
    if (moved < step * 0.25) {
      motor.tether = undefined;
      player.vy = Math.min(0, delta.y / dt);
    } else {
      player.vx = delta.x / dt;
      player.vy = delta.y / dt;
    }
    const nextX = Math.max(-this.level.worldBounds.width / 2 + 0.36,
      Math.min(this.level.worldBounds.width / 2 - 0.36, pos.x + delta.x));
    const minY = -this.level.worldBounds.height / 2 + CAPSULE_HALF_HEIGHT + 0.1;
    body.setNextKinematicTranslation({ x: nextX, y: Math.max(minY, pos.y + delta.y) });
    cleanExpiredTimers(motor, tick);
    animate(player, Math.sign(dx), false, false, tick);
  }

  private advanceTetherBeam(
    rider: Rider,
    tick: number,
    dt: number,
    reeledCrates: Set<string>,
    reeledNpcs: Set<string>,
  ) {
    const tether = rider.motor.tether;
    if (!tether) return;
    if (tether.kind === 'miss') {
      if (tick >= tether.untilTick) rider.motor.tether = undefined;
      return;
    }
    if (tether.kind === 'crate' && tether.targetId) {
      const crate = this.crates.get(tether.targetId);
      if (!crate || crate.isSpent() || (crate.heldBy && crate.heldBy !== rider.player.playerId)) {
        rider.motor.tether = undefined;
        return;
      }
      reeledCrates.add(tether.targetId);
      const riderPos = rider.body.nextTranslation();
      const targetX = riderPos.x;
      const targetY = riderPos.y - CARRY_OFFSET_Y;
      const arrived = crate.reelToward(targetX, targetY, REEL_SPEED, dt) || tick >= tether.untilTick;
      if (arrived) {
        rider.motor.heldCrate = tether.targetId;
        rider.motor.tether = undefined;
        crate.setHeld(rider.player.playerId, { x: targetX, y: targetY });
        this.pendingCues.push({ kind: 'crateCatch', x: targetX, y: targetY, playerId: rider.player.playerId });
      } else {
        const p = crate.body.translation();
        tether.x = p.x;
        tether.y = p.y;
      }
      return;
    }
    if (tether.kind === 'npc' && tether.targetId) {
      const npc = this.npcs.get(tether.targetId);
      if (!npc || (npc.heldBy && npc.heldBy !== rider.player.playerId)) {
        rider.motor.tether = undefined;
        return;
      }
      reeledNpcs.add(tether.targetId);
      const riderPos = rider.body.nextTranslation();
      const targetX = riderPos.x;
      const targetY = riderPos.y - CARRY_OFFSET_Y;
      const arrived = npc.reelToward(targetX, targetY, REEL_SPEED, dt, tick) || tick >= tether.untilTick;
      if (arrived) {
        rider.motor.heldNpc = tether.targetId;
        rider.motor.tether = undefined;
        npc.setHeld(rider.player.playerId, { x: targetX, y: targetY }, undefined, tick);
        this.pendingCues.push({ kind: 'crateCatch', x: targetX, y: targetY, playerId: rider.player.playerId });
      } else {
        const p = npc.body.translation();
        tether.x = p.x;
        tether.y = p.y;
      }
    }
  }

  private syncHeldCarry(rider: Rider, tick: number) {
    const next = rider.body.nextTranslation();
    const halfW = this.level.worldBounds.width / 2;
    const halfH = this.level.worldBounds.height / 2;
    if (rider.motor.heldCrate) {
      const crate = this.crates.get(rider.motor.heldCrate);
      if (!crate) {
        rider.motor.heldCrate = undefined;
      } else {
        const cx = Math.max(-halfW + crate.spec.width / 2 + 0.05, Math.min(halfW - crate.spec.width / 2 - 0.05, next.x));
        const cy = Math.max(-halfH + crate.spec.height / 2 + 0.05, next.y - CARRY_OFFSET_Y);
        crate.followCarrier(cx, cy);
      }
    }
    if (rider.motor.heldNpc) {
      const npc = this.npcs.get(rider.motor.heldNpc);
      if (!npc) {
        rider.motor.heldNpc = undefined;
      } else {
        const nx = Math.max(-halfW + npc.spec.width / 2 + 0.05, Math.min(halfW - npc.spec.width / 2 - 0.05, next.x));
        const ny = Math.max(-halfH + npc.spec.height / 2 + 0.05, next.y - CARRY_OFFSET_Y);
        npc.followCarrier(nx, ny, tick);
      }
    }
  }

  private syncSkillBarState(rider: Rider, tick: number) {
    const cd = Math.max(0, (rider.motor.tetherCooldownUntil ?? 0) - tick);
    rider.player.slotCooldownTicks = [0, cd];
    rider.player.charging = rider.motor.aimingTether ? tetherCharge(rider.player) : undefined;
  }

  private pushContactedCrates(moveX: number) {
    if (Math.abs(moveX) < 0.1 || !this.crates.size) return;
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      if (!hit?.collider) continue;
      const crate = this.byCrateCollider.get(hit.collider.handle);
      if (crate && Math.abs(hit.normal1.x) > 0.6 && hit.normal1.x * moveX < 0) {
        crate.pushHorizontal(Math.sign(moveX) * PUSH_SPEED);
      }
    }
  }

  private crateSideContact(): boolean {
    if (!this.crates.size) return false;
    for (let i = 0; i < this.controller.numComputedCollisions(); i++) {
      const hit = this.controller.computedCollision(i);
      const crate = hit?.collider ? this.byCrateCollider.get(hit.collider.handle) : undefined;
      if (crate && !crate.isSpent() && !crate.heldBy && Math.abs(hit!.normal1.x) > 0.5) return true;
    }
    return false;
  }

  private canCollide(
    other: RAPIER.Collider,
    feet: number,
    vy: number,
    deck: string | undefined,
    dropThrough: boolean,
    riderId?: string,
    tick = 0,
  ) {
    if (this.byCollider.has(other.handle) || this.byNpcCollider.has(other.handle) || (deck && this.supports.get(other.handle) === deck)) return false;
    const crate = this.byCrateCollider.get(other.handle);
    if (crate && (crate.heldBy || crate.isSpent() || (riderId && crate.isIgnoringRider(riderId, tick)))) return false;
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
    riderId: string,
    tick: number,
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
    const filter = (other: RAPIER.Collider) => this.canCollide(other, feetY, vy, deckId, dropThrough, riderId, tick);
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
    riderId: string,
    tick: number,
  ): { x: number; y: number } | undefined {
    const feetY = pos.y + CAPSULE_HALF_HEIGHT;
    const filter = (other: RAPIER.Collider) => this.canCollide(other, feetY, vy, undefined, dropThrough, riderId, tick);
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
      if (this.ledgeTops.has(hit.collider.handle) || this.pads.has(hit.collider.handle) || this.supports.has(hit.collider.handle) || this.byCrateCollider.has(hit.collider.handle)) continue;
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
    if (r.motor.heldCrate) {
      this.crates.get(r.motor.heldCrate)?.respawn();
    }
    if (r.motor.heldNpc) {
      this.npcs.get(r.motor.heldNpc)?.respawn();
    }
    const pad = this.level.checkpoints.find(p => p.id === r.motor.checkpoint);
    const pos = pad ?? this.level.spawns[0];
    r.body.setTranslation(pos, true);
    r.body.setNextKinematicTranslation(pos);
    Object.assign(r.player, { vx: 0, vy: 0, respawnTick: tick, charging: undefined, anim: { clip: 'hurt', startTick: tick } });
    Object.assign(r.motor, {
      support: '', jumpUntil: -10, lastGroundTick: -10,
      airJumpsLeft: BASE_AIR_JUMPS, wallDir: undefined, wallTouchUntil: undefined,
      wallJumpLockUntil: undefined, wallJumpVx: undefined, dropThroughUntil: undefined,
      boostUntil: undefined, featherUntil: undefined,
      aimingTether: undefined, tetherCooldownUntil: undefined, heldCrate: undefined, heldNpc: undefined, tether: undefined,
    });
  }
}

function cloneMotor(motor: RiderState): RiderState {
  return { ...motor, ...(motor.tether ? { tether: { ...motor.tether } } : {}) };
}

export function aimVector(player: Pick<PlayerSnapshot, 'aimDx' | 'aimDy' | 'facingDx'>): { x: number; y: number } {
  const len = Math.hypot(player.aimDx, player.aimDy);
  if (len > 0.1) return { x: player.aimDx / len, y: player.aimDy / len };
  return { x: player.facingDx < 0 ? -1 : 1, y: 0 };
}

function tetherCharge(player: Pick<PlayerSnapshot, 'aimDx' | 'aimDy' | 'facingDx'>) {
  const dir = aimVector(player);
  return { slot: 1, abilityId: 'tether', chargeTicks: 1, maxTicks: 1, ratio: 1, aimDx: dir.x, aimDy: dir.y };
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
      return { vy: -JUMP_SPEED * feather + RIDER_GRAVITY * dt, wallJumped: false, doubleJumped: false };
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
      return { vy: -WALL_JUMP_Y_SPEED * feather + RIDER_GRAVITY * dt, wallJumped: true, doubleJumped: false };
    }
    // 3. Mid-air double jump.
    const jumpsLeft = motor.airJumpsLeft ?? BASE_AIR_JUMPS;
    if (jumpsLeft > 0) {
      motor.jumpUntil = -10;
      motor.airJumpsLeft = jumpsLeft - 1;
      motor.wallJumpLockUntil = undefined;
      motor.wallJumpVx = undefined;
      return { vy: -AIR_JUMP_SPEED * feather + RIDER_GRAVITY * dt, wallJumped: false, doubleJumped: true };
    }
  }
  const wallSliding = (motor.wallDir ?? 0) !== 0 && (motor.wallTouchUntil ?? -10) >= tick
    && player.vy >= 0 && motor.move * (motor.wallDir!) > 0.1;
  const maxFall = wallSliding ? WALL_SLIDE_MAX_FALL : 18;
  return { vy: Math.min(maxFall, player.vy + RIDER_GRAVITY * dt), wallJumped: false, doubleJumped: false };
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
  if (motor.tetherCooldownUntil !== undefined && motor.tetherCooldownUntil <= tick) {
    motor.tetherCooldownUntil = undefined;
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

function rectDistance(x: number, y: number, rect: Rect): number {
  const dx = Math.max(0, Math.abs(x - rect.x) - rect.width / 2);
  const dy = Math.max(0, Math.abs(y - rect.y) - rect.height / 2);
  return Math.hypot(dx, dy);
}
