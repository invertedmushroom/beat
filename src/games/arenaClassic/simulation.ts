import { RecentPresentationEvents } from '../presentationEvents';
import { arenaWalls } from './arenaWalls';
import RAPIER from '@dimforge/rapier2d-compat';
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
import { meleesFromSnapshot, projectilesFromSnapshot } from '../../engine/combatCheckpoint';
import { canStartCharge, chargeRatio, scaleAbilityForCharge } from '../../engine/charge';
import { spawnPointForIndex } from '../../engine/defaultRules';
import { displacePlayer, isArenaPositionBlocked, movementMultiplier, nextPlayerMovement, playerAim } from '../../engine/playerMovement';
import {
  computeRewindTicks,
  computeShooterRewindMs,
  PoseHistoryBuffer,
  resolveCompensatedMeleeHits,
  resolveCompensatedProjectileHit,
} from '../../engine/lagCompensation';
import type {
  Ability,
  AbilityEffect,
  AiTraceKind,
  AiTraceSnapshot,
  CombatTextSnapshot,
  ConstraintSnapshot,
  EffectSnapshot,
  EngineCheckpoint,
  EngineSnapshot,
  MechanicAction,
  MechanicCondition,
  MechanicDirectionRef,
  MechanicEventKind,
  MechanicPlayerRef,
  MechanicTraceSnapshot,
  MechanicTraceKind,
  MeleeAbility,
  ObjectiveDefinition,
  ObjectiveSnapshot,
  PhysicsBodySnapshot,
  PhysicsBodySpec,
  PhysicsTraceKind,
  PlayerInput,
  PlayerSpawn,
  ProjectileAbility,
  RuntimeNpcConfig,
  ProjectileSnapshot,
  Ruleset,
  StatusDefinition,
} from '../../engine/protocol';

import type { ColliderEntityMeta } from '../../engine/rapierEvents';
import type { GameInitContext, GameSimulation } from '../types';

type RuntimePlayer = {
  spawn: PlayerSpawn;
  body: RAPIER.RigidBody;
  input: PlayerInput;
  spawnSlot: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  respawnTick: number;
  cooldownUntil: Map<string, number>;
  facing: Vec2;
  team: string;
  npc?: RuntimeNpcState;
  lastUsedSlot: number;
  lastHandledInputSequence: number;
  charging?: RuntimeCharge;
  statuses: Map<string, RuntimeStatus>;
  resources: Map<string, RuntimeResource>;
  wasJumpPressed: boolean;
  generation: number;
  rttMs?: number;
};

type RuntimeProjectile = {
  projectileId: string;
  ownerId: string;
  ability: ProjectileAbility;
  x: number;
  y: number;
  dx: number;
  dy: number;
  ageTicks: number;
  traveled: number;
  rewindTicks: number;
  hitBodies: Set<string>;
};

type RuntimePhysicsBody = {
  bodyId: string;
  ownerId?: string;
  sourceAbilityId?: string;
  body: RAPIER.RigidBody;
  radius: number;
  color: string;
  mass: number;
  friction: number;
  restitution: number;
  linearDamping: number;
  canSleep: boolean;
  createdTick: number;
  lifetimeTicks: number;
  expires: boolean;
};

type RuntimeConstraint = {
  constraintId: string;
  kind: ConstraintSnapshot['kind'];
  targetId: string;
  ownerId?: string;
  sourceAbilityId?: string;
  joint?: RAPIER.ImpulseJoint;
  anchorBodyId?: string;
  anchorPoint?: Vec2;
  hiddenAnchorBody?: RAPIER.RigidBody;
  length: number;
  stiffness: number;
  damping: number;
  color: string;
  createdTick: number;
  lifetimeTicks: number;
};

type RuntimeObjective = {
  definition: ObjectiveDefinition;
  bodyId?: string;
  activeZoneId?: string;
  lastScoreTick: number;
  lastScoredTeamId?: string;
  /** KingZone: team currently holding control (between scoring ticks). */
  controllingTeamId?: string;
  /** KingZone: fractional progress towards next point (0..1) for HUD. */
  contestProgress?: number;
};

type RuntimeMelee = {
  effectId: string;
  ownerId: string;
  ability: MeleeAbility;
  dx: number;
  dy: number;
  startedTick: number;
  rewindTicks: number;
  hitPlayers: Set<string>;
  hitBodies: Set<string>;
};

type RuntimeEffect = {
  effectId: string;
  kind: EffectSnapshot['kind'];
  x: number;
  y: number;
  radius: number;
  color: string;
  createdTick: number;
  lifetimeTicks: number;
};

type RuntimeCombatText = {
  textId: string;
  kind: CombatTextSnapshot['kind'];
  x: number;
  y: number;
  amount: number;
  color: string;
  createdTick: number;
  lifetimeTicks: number;
};

type RuntimeCharge = {
  slot: number;
  ability: Ability;
  startedTick: number;
  aim: Vec2;
};

type RuntimeStatus = {
  id: string;
  name: string;
  color: string;
  tags: string[];
  durationTicks: number;
  untilTick: number;
  appliedTick: number;
  stacks: number;
  maxStacks: number;
  movementMultiplier?: number;
  damageDealtMultiplier?: number;
  damageTakenMultiplier?: number;
  sourceId?: string;
  sourceAbilityId?: string;
  periodic?: StatusDefinition['periodic'];
};

type RuntimeResource = {
  id: string;
  name: string;
  color: string;
  value: number;
  max: number;
  regenPerTick: number;
};

type RuntimeNpcState = {
  config: RuntimeNpcConfig;
  targetId?: string;
  wanderSeed: number;
  steerMemory: Float64Array;
  lastNoTargetTraceTick: number;
  lastMoveTraceTick: number;
  lastBlockedTraceTickBySlot: Map<number, number>;
};

type MechanicEvent = {
  event: MechanicEventKind;
  sourceId?: string;
  targetId?: string;
  ability?: Ability;
  slot?: number;
  statusId?: string;
  objectiveId?: string;
  zoneId?: string;
  scoringTeamId?: string;
  amount?: number;
  direction?: Vec2;
};

type DamageContext = {
  source?: RuntimePlayer;
  ability?: Ability;
  slot?: number;
  direction?: Vec2;
  color?: string;
};

type StatusContext = {
  source?: RuntimePlayer;
  ability?: Ability;
  direction?: Vec2;
  durationTicks?: number;
  stacks?: number;
};

type DirectStatus = {
  id: string;
  name: string;
  color: string;
  tags?: string[];
  durationTicks: number;
  movementMultiplier?: number;
  damageDealtMultiplier?: number;
  damageTakenMultiplier?: number;
};

type Vec2 = { x: number; y: number };

const AIM_ASSIST_CONE_DEGREES = 70;
const MAX_MECHANIC_EVENTS_PER_TICK = 48;
const MAX_MECHANIC_TRACES = 64;
const MAX_AI_TRACES = 64;
const DIRECT_SLOW_STATUS_ID = '__direct_slow';

export function createArenaSimulation(ctx: GameInitContext<Ruleset>, checkpoint?: EngineCheckpoint, localPlayerId?: string): GameSimulation {
  const { world, config: ruleset, colliders: colliderRegistry } = ctx;
  let tick = 0;
  const presentation = new RecentPresentationEvents(checkpoint?.snapshot.events);
  let spawnIndex = 0;
  let projectileIndex = 0;
  let physicsBodyIndex = 0;
  let constraintIndex = 0;
  let effectIndex = 0;
  let combatTextIndex = 0;
  let traceIndex = 0;
  let aiTraceIndex = 0;
  const players = new Map<string, RuntimePlayer>();
  let projectiles: RuntimeProjectile[] = [];
  const physicsBodies = new Map<string, RuntimePhysicsBody>();
  const constraints = new Map<string, RuntimeConstraint>();
  let objectives = new Map<string, RuntimeObjective>();
  let matchScores = initialMatchScores(ruleset);
  let matchFinished = false;
  let winnerTeamId: string | undefined;
  let melees: RuntimeMelee[] = [];
  const effects: RuntimeEffect[] = [];
  const combatTexts: RuntimeCombatText[] = [];
  let mechanicEvents: MechanicEvent[] = [];
  let mechanicTraces: MechanicTraceSnapshot[] = [];
  let aiTraces: AiTraceSnapshot[] = [];
  let processingMechanics = false;
  const poseHistory = new PoseHistoryBuffer();
  const npcContextMap = createContextMap();

  world.gravity = { x: 0, y: ruleset.player.movement.mode === 'platform' ? ruleset.player.movement.platform.gravity : 0 };
  addArenaWalls(ruleset);
  for (const obstacle of ruleset.obstacles) {
    addStaticBox(obstacle.x, obstacle.y, obstacle.halfWidth, obstacle.halfHeight, { kind: 'obstacle', id: obstacle.id });
  }
  resetObjectives(false);
  if (checkpoint) restoreCheckpoint(checkpoint, localPlayerId);
  return {
    addPlayer, removePlayer, beforePhysics, step, readSnapshot, exportCheckpoint,
    submitInput(playerId, input) {
      const player = players.get(playerId);
      if (player) acceptPlayerInput(player, input);
    },
    setPlayerLatency(playerId, rttMs) {
      const player = players.get(playerId);
      if (player && !player.spawn.local && !player.npc && Number.isFinite(rttMs) && rttMs >= 0) player.rttMs = rttMs;
    },
    resetObjectives() { resetObjectives(true); },
    clearTrace() { mechanicTraces = []; aiTraces = []; },
  };

  function exportCheckpoint(): EngineCheckpoint {
    if (!ruleset) {
      throw new Error('Cannot export checkpoint before engine initialization');
    }
    const npcConfigs: Record<string, RuntimeNpcConfig> = {};
    for (const [playerId, player] of players) {
      if (player.npc) {
        npcConfigs[playerId] = {
          ...player.npc.config,
          loadoutAbilityIds: player.npc.config.loadoutAbilityIds.slice(),
          behavior: { ...player.npc.config.behavior },
          casting: { ...player.npc.config.casting, slots: player.npc.config.casting.slots.slice() },
        };
      }
    }
    const checkpoint: EngineCheckpoint = {
      version: 1,
      tick,
      ruleset,
      snapshot: readSnapshot(),
      projectiles: projectiles.map((proj) => ({
        projectileId: proj.projectileId,
        ownerId: proj.ownerId,
        ability: structuredClone(proj.ability),
        x: proj.x,
        y: proj.y,
        dx: proj.dx,
        dy: proj.dy,
        ageTicks: proj.ageTicks,
        traveled: proj.traveled,
        rewindTicks: proj.rewindTicks,
        hitBodies: Array.from(proj.hitBodies),
      })),
      melees: melees.map((melee) => ({
        effectId: melee.effectId,
        ownerId: melee.ownerId,
        ability: structuredClone(melee.ability),
        dx: melee.dx,
        dy: melee.dy,
        startedTick: melee.startedTick,
        rewindTicks: melee.rewindTicks,
        hitPlayers: Array.from(melee.hitPlayers),
        hitBodies: Array.from(melee.hitBodies),
      })),
      physicsBodies: Array.from(physicsBodies.values()).map((entry) => {
        const pos = entry.body.translation();
        const vel = entry.body.linvel();
        return {
          bodyId: entry.bodyId,
          ownerId: entry.ownerId,
          sourceAbilityId: entry.sourceAbilityId,
          x: pos.x,
          y: pos.y,
          vx: vel.x,
          vy: vel.y,
          radius: entry.radius,
          color: entry.color,
          mass: entry.mass,
          friction: entry.friction,
          restitution: entry.restitution,
          linearDamping: entry.linearDamping,
          createdTick: entry.createdTick,
          lifetimeTicks: entry.lifetimeTicks,
          expires: entry.expires,
          canSleep: entry.canSleep,
        };
      }),
      constraints: Array.from(constraints.values()).map((entry) => ({
        constraintId: entry.constraintId,
        kind: entry.kind,
        targetId: entry.targetId,
        ownerId: entry.ownerId,
        sourceAbilityId: entry.sourceAbilityId,
        anchorBodyId: entry.anchorBodyId,
        anchorPoint: entry.anchorPoint ? { ...entry.anchorPoint } : undefined,
        length: entry.length,
        stiffness: entry.stiffness,
        damping: entry.damping,
        color: entry.color,
        createdTick: entry.createdTick,
        lifetimeTicks: entry.lifetimeTicks,
      })),
      npcConfigs,
    };
    return checkpoint;
  }

  function resolveRestoredNpcConfig(
    playerSnap: EngineSnapshot['players'][number],
    nextRuleset: Ruleset,
    checkpointConfigs?: Record<string, RuntimeNpcConfig>,
  ): RuntimeNpcConfig | undefined {
    if (playerSnap.role !== 'npc') return undefined;
    const direct = checkpointConfigs?.[playerSnap.playerId];
    if (direct) return direct;

    // Fallback reconstruction from ruleset spawns/archetypes when promoting from a snapshot alone.
    const allSpawns = [
      ...nextRuleset.npcs.sessionSpawns.map((s) => ({ id: `session-npc-${s.id}`, spawn: s })),
      ...nextRuleset.npcs.labSpawns.map((s) => ({ id: `lab-npc-${s.id}`, spawn: s })),
    ];
    const matchedSpawn = allSpawns.find((entry) => entry.id === playerSnap.playerId)?.spawn;
    const archetype =
      (matchedSpawn && nextRuleset.npcs.archetypes.find((a) => a.id === matchedSpawn.archetypeId)) ??
      nextRuleset.npcs.archetypes.find((a) => a.name === playerSnap.displayName && a.hue === playerSnap.hue) ??
      nextRuleset.npcs.archetypes.find((a) => a.name === playerSnap.displayName) ??
      nextRuleset.npcs.archetypes[0];
    if (!archetype) return undefined;
    return {
      archetypeId: archetype.id,
      team: playerSnap.team ?? matchedSpawn?.team ?? archetype.team,
      hpMultiplier: archetype.hpMultiplier,
      speedMultiplier: archetype.speedMultiplier,
      loadoutAbilityIds: archetype.loadout.abilityIds.slice(),
      behavior: { ...archetype.behavior },
      casting: { ...archetype.casting, slots: archetype.casting.slots.slice() },
    };
  }

  function numericIdSuffix(id: string): number {
    const dash = id.lastIndexOf('-');
    if (dash < 0) return 0;
    const parsed = Number.parseInt(id.slice(dash + 1), 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  function restoreCheckpoint(checkpoint: EngineCheckpoint, localPlayerId?: string): void {
    const nextRuleset = ruleset;
    tick = Math.max(0, Math.floor(checkpoint.tick));

    const snap = checkpoint.snapshot;
    if (snap.match) {
      matchFinished = snap.match.finished;
      winnerTeamId = snap.match.winnerTeamId;
      for (const team of snap.match.teams) {
        matchScores.set(team.id, team.score);
      }
    }

    for (const playerSnap of snap.players) {
      const npcConfig = resolveRestoredNpcConfig(playerSnap, nextRuleset, checkpoint.npcConfigs);
      addPlayer({
        playerId: playerSnap.playerId,
        peerId: playerSnap.peerId,
        displayName: playerSnap.displayName,
        hue: playerSnap.hue,
        local: playerSnap.playerId === localPlayerId,
        role: playerSnap.role,
        team: playerSnap.team,
        npc: npcConfig,
        spawnPoint: playerSnap.role === 'player' ? undefined : { x: playerSnap.x, y: playerSnap.y },
      });
      const runtime = players.get(playerSnap.playerId);
      if (!runtime) continue;
      runtime.hp = playerSnap.hp;
      runtime.maxHp = playerSnap.maxHp;
      runtime.alive = playerSnap.alive;
      runtime.respawnTick = playerSnap.respawnTick;
      runtime.facing = { x: playerSnap.facingDx, y: playerSnap.facingDy };
      runtime.lastUsedSlot = playerSnap.lastUsedSlot;
      runtime.generation = playerSnap.generation ?? runtime.generation;
      runtime.lastHandledInputSequence = playerSnap.lastInputSequence;
      runtime.input.sequence = playerSnap.lastInputSequence;
      runtime.input.aimDx = playerSnap.aimDx;
      runtime.input.aimDy = playerSnap.aimDy;
      runtime.wasJumpPressed = Boolean(playerSnap.jumpHeld);
      runtime.body.setTranslation({ x: playerSnap.x, y: playerSnap.y }, true);
      runtime.body.setLinvel({ x: playerSnap.vx, y: playerSnap.vy }, true);
      runtime.body.setEnabled(playerSnap.alive);

      if (playerSnap.charging) {
        const chargeAbility = nextRuleset.abilities.find((a) => a.id === playerSnap.charging!.abilityId);
        if (chargeAbility) {
          runtime.charging = {
            slot: playerSnap.charging.slot,
            ability: chargeAbility,
            startedTick: Math.max(0, tick - playerSnap.charging.chargeTicks),
            aim: { x: playerSnap.charging.aimDx, y: playerSnap.charging.aimDy },
          };
        }
      }

      const abilityIds = abilityIdsForPlayer(runtime);
      for (let slot = 0; slot < playerSnap.slotCooldownTicks.length; slot++) {
        const remaining = playerSnap.slotCooldownTicks[slot];
        const abilityId = abilityIds[slot];
        if (abilityId && remaining > 0) {
          runtime.cooldownUntil.set(abilityId, tick + remaining);
        }
      }
      runtime.statuses.clear();
      for (const status of playerSnap.statuses) {
        const def = nextRuleset.mechanics.statuses.find((entry) => entry.id === status.id);
        runtime.statuses.set(status.id, {
          id: status.id,
          name: status.name,
          color: status.color,
          tags: status.tags.slice(),
          durationTicks: status.durationTicks,
          untilTick: tick + status.remainingTicks,
          appliedTick: Math.max(0, tick - Math.max(0, status.durationTicks - status.remainingTicks)),
          stacks: status.stacks,
          maxStacks: def?.maxStacks ?? Math.max(1, status.stacks),
          movementMultiplier: status.movementMultiplier,
          damageDealtMultiplier: status.damageDealtMultiplier,
          damageTakenMultiplier: status.damageTakenMultiplier,
          periodic: def?.periodic,
        });
      }
      for (const res of playerSnap.resources) {
        const existing = runtime.resources.get(res.id);
        if (existing) {
          existing.value = res.value;
        }
      }
    }

    // Restore objectives and map original relic body IDs to newly created runtime bodies.
    const objectiveOldBodyIds = new Set<string>();
    const bodyIdAlias = new Map<string, string>();
    for (const objSnap of snap.objectives) {
      const runtimeObj = objectives.get(objSnap.objectiveId);
      if (!runtimeObj) continue;
      runtimeObj.activeZoneId = objSnap.activeZoneId;
      runtimeObj.lastScoredTeamId = objSnap.lastScoredTeamId;
      runtimeObj.controllingTeamId = objSnap.controllingTeamId;
      runtimeObj.contestProgress = objSnap.contestProgress;
      if (runtimeObj.definition.kind === 'relicPush') {
        runtimeObj.lastScoreTick = tick - Math.max(0, runtimeObj.definition.scoreCooldownTicks - objSnap.scoreCooldownTicks);
        const body = runtimeObj.bodyId ? physicsBodies.get(runtimeObj.bodyId) : undefined;
        if (body) {
          body.body.setTranslation({ x: objSnap.x, y: objSnap.y }, true);
          body.body.setLinvel({ x: objSnap.vx, y: objSnap.vy }, true);
          if (objSnap.bodyId) {
            objectiveOldBodyIds.add(objSnap.bodyId);
            bodyIdAlias.set(objSnap.bodyId, body.bodyId);
          }
        }
      }
    }

    // Restore non-objective dynamic physics bodies.
    if (world) {
      if (checkpoint.physicsBodies) {
        for (const saved of checkpoint.physicsBodies) {
          if (objectiveOldBodyIds.has(saved.bodyId)) continue;
          const rb = world.createRigidBody(
            RAPIER.RigidBodyDesc.dynamic()
              .setTranslation(saved.x, saved.y)
              .setLinvel(saved.vx, saved.vy)
              .setLinearDamping(saved.linearDamping)
              .setAngularDamping(saved.linearDamping)
              .setCcdEnabled(true)
              .setCanSleep(saved.canSleep),
          );
          const collider = world.createCollider(
            RAPIER.ColliderDesc.ball(saved.radius)
              .setMass(saved.mass)
              .setFriction(saved.friction)
              .setRestitution(saved.restitution),
            rb,
          );
          colliderRegistry.register(collider.handle, { kind: 'physicsBody', id: saved.bodyId });
          physicsBodies.set(saved.bodyId, {
            bodyId: saved.bodyId,
            ownerId: saved.ownerId,
            sourceAbilityId: saved.sourceAbilityId,
            body: rb,
            radius: saved.radius,
            color: saved.color,
            mass: saved.mass,
            friction: saved.friction,
            restitution: saved.restitution,
            linearDamping: saved.linearDamping,
            canSleep: saved.canSleep,
            createdTick: saved.createdTick,
            lifetimeTicks: saved.lifetimeTicks,
            expires: saved.expires,
          });
          bodyIdAlias.set(saved.bodyId, saved.bodyId);
          physicsBodyIndex = Math.max(physicsBodyIndex, numericIdSuffix(saved.bodyId));
        }
      } else {
        for (const bodySnap of snap.physicsBodies) {
          if (objectiveOldBodyIds.has(bodySnap.bodyId)) continue;
          const spec = findBodySpecForAbility(nextRuleset, bodySnap.sourceAbilityId);
          const mass = spec?.mass ?? 4;
          const friction = spec?.friction ?? 0.2;
          const restitution = spec?.restitution ?? 0.6;
          const linearDamping = spec?.linearDamping ?? 0.5;
          const rb = world.createRigidBody(
            RAPIER.RigidBodyDesc.dynamic()
              .setTranslation(bodySnap.x, bodySnap.y)
              .setLinvel(bodySnap.vx, bodySnap.vy)
              .setLinearDamping(linearDamping)
              .setAngularDamping(linearDamping)
              .setCcdEnabled(true)
              .setCanSleep(false),
          );
          const collider = world.createCollider(
            RAPIER.ColliderDesc.ball(bodySnap.radius).setMass(mass).setFriction(friction).setRestitution(restitution),
            rb,
          );
          colliderRegistry.register(collider.handle, { kind: 'physicsBody', id: bodySnap.bodyId });
          physicsBodies.set(bodySnap.bodyId, {
            bodyId: bodySnap.bodyId,
            ownerId: bodySnap.ownerId,
            sourceAbilityId: bodySnap.sourceAbilityId,
            body: rb,
            radius: bodySnap.radius,
            color: bodySnap.color,
            mass,
            friction,
            restitution,
            linearDamping,
            canSleep: false,
            createdTick: tick,
            lifetimeTicks: Math.max(1, bodySnap.remainingTicks),
            expires: true,
          });
          bodyIdAlias.set(bodySnap.bodyId, bodySnap.bodyId);
          physicsBodyIndex = Math.max(physicsBodyIndex, numericIdSuffix(bodySnap.bodyId));
        }
      }

      // Restore active spring constraints (snares and drag tethers).
      const savedConstraints = checkpoint.constraints ?? snap.constraints.map((c) => {
        const spring = findSpringParamsForAbility(nextRuleset, c.sourceAbilityId, c.kind);
        return {
          constraintId: c.constraintId,
          kind: c.kind,
          targetId: c.targetId,
          ownerId: c.ownerId,
          sourceAbilityId: c.sourceAbilityId,
          anchorBodyId: c.anchorBodyId,
          anchorPoint: c.anchorBodyId ? undefined : { x: c.anchorX, y: c.anchorY },
          length: c.length,
          stiffness: spring.stiffness,
          damping: spring.damping,
          color: c.color,
          createdTick: tick,
          lifetimeTicks: Math.max(1, c.remainingTicks),
        };
      });
      for (const saved of savedConstraints) {
        const target = players.get(saved.targetId);
        if (!target || !target.alive) continue;
        let anchorBody: RAPIER.RigidBody | undefined;
        let anchorBodyId: string | undefined;
        let anchorPoint: Vec2 | undefined;
        let hiddenAnchorBody: RAPIER.RigidBody | undefined;
        if (saved.anchorBodyId) {
          const mappedId = bodyIdAlias.get(saved.anchorBodyId) ?? saved.anchorBodyId;
          const foundBody = physicsBodies.get(mappedId);
          if (!foundBody) continue;
          anchorBody = foundBody.body;
          anchorBodyId = foundBody.bodyId;
        } else if (saved.anchorPoint) {
          hiddenAnchorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(saved.anchorPoint.x, saved.anchorPoint.y));
          anchorBody = hiddenAnchorBody;
          anchorPoint = { ...saved.anchorPoint };
        } else {
          continue;
        }
        const joint = createSpringJoint(target.body, anchorBody, saved.length, saved.stiffness, saved.damping);
        constraints.set(saved.constraintId, {
          constraintId: saved.constraintId,
          kind: saved.kind,
          targetId: saved.targetId,
          ownerId: saved.ownerId,
          sourceAbilityId: saved.sourceAbilityId,
          joint,
          anchorBodyId,
          anchorPoint,
          hiddenAnchorBody,
          length: saved.length,
          stiffness: saved.stiffness,
          damping: saved.damping,
          color: saved.color,
          createdTick: saved.createdTick,
          lifetimeTicks: saved.lifetimeTicks,
        });
        constraintIndex = Math.max(constraintIndex, numericIdSuffix(saved.constraintId));
      }
    }

    for (const saved of checkpoint.projectiles ?? projectilesFromSnapshot(snap, nextRuleset)) {
      projectiles.push({ ...saved, ability: structuredClone(saved.ability), rewindTicks: saved.rewindTicks ?? 0, hitBodies: new Set(saved.hitBodies) });
      projectileIndex = Math.max(projectileIndex, numericIdSuffix(saved.projectileId));
    }
    for (const saved of checkpoint.melees ?? meleesFromSnapshot(snap, nextRuleset)) {
      melees.push({
        ...saved, ability: structuredClone(saved.ability), rewindTicks: saved.rewindTicks ?? 0,
        hitPlayers: new Set(saved.hitPlayers), hitBodies: new Set(saved.hitBodies),
      });
      effectIndex = Math.max(effectIndex, numericIdSuffix(saved.effectId));
    }

    // Restore active visual effects
    for (const eff of snap.effects) {
      effects.push({
        effectId: eff.effectId,
        kind: eff.kind,
        x: eff.x,
        y: eff.y,
        radius: eff.radius,
        color: eff.color,
        createdTick: Math.max(0, tick - eff.ageTicks),
        lifetimeTicks: eff.lifetimeTicks,
      });
      effectIndex = Math.max(effectIndex, numericIdSuffix(eff.effectId));
    }
    for (const txt of snap.combatTexts) {
      combatTexts.push({
        textId: txt.textId,
        kind: txt.kind,
        x: txt.x,
        y: txt.y,
        amount: txt.amount,
        color: txt.color,
        createdTick: Math.max(0, tick - txt.ageTicks),
        lifetimeTicks: txt.lifetimeTicks,
      });
      combatTextIndex = Math.max(combatTextIndex, numericIdSuffix(txt.textId));
    }

    for (const frame of snap.combat?.rewind?.frames ?? []) {
      poseHistory.record(frame.tick, frame.poses);
    }
    recordPoseHistory();
  }

  function findBodySpecForAbility(activeRuleset: Ruleset, abilityId: string | undefined): PhysicsBodySpec | undefined {
    if (!abilityId) return undefined;
    const ability = activeRuleset.abilities.find((entry) => entry.id === abilityId);
    for (const effect of ability?.effects ?? []) {
      if (effect.kind === 'spawnBody' || effect.kind === 'dragBody') return effect.body;
      if (effect.kind === 'snare' && effect.body) return effect.body;
    }
    return undefined;
  }

  function findSpringParamsForAbility(
    activeRuleset: Ruleset,
    abilityId: string | undefined,
    kind: ConstraintSnapshot['kind'],
  ): { stiffness: number; damping: number } {
    const ability = abilityId ? activeRuleset.abilities.find((entry) => entry.id === abilityId) : undefined;
    for (const effect of ability?.effects ?? []) {
      if (kind === 'snare' && effect.kind === 'snare') return { stiffness: effect.stiffness, damping: effect.damping };
      if (kind === 'drag' && effect.kind === 'dragBody') return { stiffness: effect.stiffness, damping: effect.damping };
    }
    return { stiffness: 18, damping: 2 };
  }

  function addArenaWalls(activeRuleset: Ruleset): void {
    for (const wall of arenaWalls(activeRuleset.arena)) {
      addStaticBox(wall.x, wall.y, wall.halfWidth, wall.halfHeight, { kind: 'wall', id: wall.id });
    }
  }

  function addStaticBox(x: number, y: number, halfWidth: number, halfHeight: number, entity: ColliderEntityMeta): void {
    if (!world) {
      return;
    }
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(x, y));
    const collider = world.createCollider(RAPIER.ColliderDesc.cuboid(halfWidth, halfHeight), body);
    colliderRegistry.register(collider.handle, entity);
  }

  function addPlayer(spawn: PlayerSpawn): void {
    if (!world || !ruleset || players.has(spawn.playerId)) {
      return;
    }

    const spawnSlot = spawnIndex++;
    const point = spawn.spawnPoint ?? spawnPointForIndex(spawnSlot);
    const role = spawn.role ?? 'player';
    const team = spawn.team ?? spawn.npc?.team ?? (role === 'player' ? spawn.playerId : 'hostile');
    const maxHp = Math.max(1, Math.round(ruleset.player.maxHp * (spawn.npc?.hpMultiplier ?? 1)));
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(point.x, point.y)
        .setLinearDamping(ruleset.player.damping)
        .setAngularDamping(10)
        .setCanSleep(false),
    );
    body.lockRotations(true, true);
    const collider = world.createCollider(
      RAPIER.ColliderDesc.ball(ruleset.player.radius)
        .setRestitution(0)
        .setFriction(0),
      body,
    );
    colliderRegistry.register(collider.handle, { kind: 'player', id: spawn.playerId });

    players.set(spawn.playerId, {
      spawn,
      body,
      input: neutralInput(),
      spawnSlot,
      hp: maxHp,
      maxHp,
      alive: true,
      respawnTick: 0,
      cooldownUntil: new Map(),
      facing: { x: 1, y: 0 },
      team,
      npc: spawn.npc
        ? {
            config: {
              ...spawn.npc,
              team,
            },
            wanderSeed: stableSeed(spawn.playerId),
            steerMemory: new Float64Array(CONTEXT_SLOTS),
            lastNoTargetTraceTick: -9999,
            lastMoveTraceTick: -9999,
            lastBlockedTraceTickBySlot: new Map(),
          }
        : undefined,
      lastUsedSlot: 0,
      lastHandledInputSequence: 0,
      statuses: new Map(),
      resources: initialResources(),
      wasJumpPressed: false,
      generation: 1,
    });
  }

  function unregisterBodyColliders(body: RAPIER.RigidBody): void {
    const count = body.numColliders();
    for (let i = 0; i < count; i += 1) {
      colliderRegistry.unregister(body.collider(i).handle);
    }
  }

  function removePlayer(playerId: string): void {
    const player = players.get(playerId);
    if (!player || !world) {
      return;
    }
    cleanupPlayerPhysics(playerId, 'cleanup');
    unregisterBodyColliders(player.body);
    world.removeRigidBody(player.body);
    players.delete(playerId);
  }

  function beforePhysics(): void {
    for (const player of players.values()) {
      if (!player.alive && player.respawnTick <= tick) {
        respawnPlayer(player);
      }
      if (!player.alive) {
        player.charging = undefined;
        player.statuses.clear();
        player.body.setLinvel({ x: 0, y: 0 }, true);
        player.lastHandledInputSequence = player.input.sequence;
        continue;
      }
      clearExpiredStatuses(player);
      tickStatusPeriodics(player);
      regenerateResources(player);
      updateNpcInput(player);

      const hasNewInputEvents = player.input.sequence !== player.lastHandledInputSequence;
      const slotPresses = hasNewInputEvents ? player.input.slotPresses : [];
      const castSlots = hasNewInputEvents ? player.input.castSlots : [];
      const slotReleases = hasNewInputEvents ? player.input.slotReleases : [];

      for (const slot of slotPresses) {
        handleSlotPress(player, slot);
      }
      const speedMultiplier =
        (player.charging?.ability.charge?.moveSpeedMultiplier ?? 1) *
        activeMovementMultiplier(player) *
        activePhysicsConstraintMovementMultiplier(player) *
        (player.npc?.config.speedMultiplier ?? 1);
      updateMovementAndFacing(player, speedMultiplier);
      updateChargeAim(player);
      for (const slot of castSlots) {
        castSlot(player, slot);
      }
      for (const slot of slotReleases) {
        releaseCharge(player, slot);
      }
      if (player.charging && player.charging.ability.charge?.autoRelease && chargeTicks(player.charging) >= player.charging.ability.charge.maxTicks) {
        releaseActiveCharge(player);
      }
      player.lastHandledInputSequence = player.input.sequence;
    }

  }

  function step(): void {
    clampPlatformFallSpeeds();
    enforceActiveConstraints();
    recordPoseHistory();
    stepObjectives();
    stepProjectiles();
    stepMelees();
    pruneConstraints();
    prunePhysicsBodies();
    pruneEffects();
    pruneCombatTexts();
    tick += 1;
  }

  function castSlot(player: RuntimePlayer, slot: number): void {
    const ability = abilityForPlayerSlot(player, slot);
    if (!ability || (player.cooldownUntil.get(ability.id) ?? 0) > tick) {
      return;
    }
    player.lastUsedSlot = slot;
    if (ability.charge) {
      return;
    }
    player.cooldownUntil.set(ability.id, tick + ability.cooldownTicks);
    const aim = aimForAbility(player, ability);
    spawnAbility(player, ability, aim);
  }

  function handleSlotPress(player: RuntimePlayer, slot: number): void {
    const ability = abilityForPlayerSlot(player, slot);
    if (!ability) {
      return;
    }
    player.lastUsedSlot = slot;
    if (!canStartCharge(ability, Boolean(player.charging), (player.cooldownUntil.get(ability.id) ?? 0) - tick)) {
      return;
    }
    player.charging = {
      slot,
      ability,
      startedTick: tick,
      aim: aimForAbility(player, ability),
    };
  }

  function releaseCharge(player: RuntimePlayer, slot: number): void {
    if (!player.charging || player.charging.slot !== slot) {
      return;
    }
    releaseActiveCharge(player);
  }

  function releaseActiveCharge(player: RuntimePlayer): void {
    const charge = player.charging;
    if (!charge) {
      return;
    }
    updateChargeAim(player);
    const ability = scaleAbilityForCharge(charge.ability, chargeRatio(chargeTicks(charge), charge.ability.charge?.maxTicks ?? 1));
    player.cooldownUntil.set(charge.ability.id, tick + charge.ability.cooldownTicks);
    player.lastUsedSlot = charge.slot;
    player.charging = undefined;
    const pos = player.body.translation();
    addEffect('impact', pos.x, pos.y, (ruleset?.player.radius ?? 0.5) * 3.2, charge.ability.color, 24);
    spawnAbility(player, ability, charge.aim);
  }

  function spawnAbility(player: RuntimePlayer, ability: Ability, aim: Vec2): void {
    applySelfEffects(player, ability, aim);
    emitMechanicEvent({
      event: 'onCast',
      sourceId: player.spawn.playerId,
      targetId: player.spawn.playerId,
      ability,
      slot: player.lastUsedSlot,
      direction: aim,
    });
    if (ability.shape === 'projectile') {
      spawnProjectile(player, ability, aim);
    } else {
      spawnMelee(player, ability, aim);
    }
  }

  function abilityForPlayerSlot(player: RuntimePlayer, slot: number): Ability | undefined {
    const activeRuleset = ruleset;
    const abilityIds = abilityIdsForPlayer(player);
    if (!activeRuleset || !Number.isInteger(slot) || slot < 0 || slot >= abilityIds.length) {
      return undefined;
    }
    const abilityId = abilityIds[slot];
    return activeRuleset.abilities.find((candidate) => candidate.id === abilityId);
  }

  function abilityIdsForPlayer(player: RuntimePlayer): string[] {
    return player.npc?.config.loadoutAbilityIds ?? ruleset?.loadout.abilityIds ?? [];
  }

  function updateNpcInput(player: RuntimePlayer): void {
    const npc = player.npc;
    if (!npc || !ruleset) {
      return;
    }
    const behavior = npc.config.behavior;
    const baseInput = neutralInput();
    baseInput.sequence = player.input.sequence + 1;
    if (behavior.mode === 'idle') {
      player.input = baseInput;
      return;
    }

    const target = findNpcTarget(player);
    if (target?.spawn.playerId !== npc.targetId) {
      npc.targetId = target?.spawn.playerId;
      if (target) {
        addAiTrace('target', 'acquired', player, {
          targetId: target.spawn.playerId,
          targetName: target.spawn.displayName,
          behavior: behavior.mode,
        });
      }
    }
    if (!target) {
      if (tick - npc.lastNoTargetTraceTick >= Math.max(30, ruleset.tickRate)) {
        npc.lastNoTargetTraceTick = tick;
        addAiTrace('target', 'none', player, {
          behavior: behavior.mode,
          reason: 'no enemy in aggro range',
        });
      }
      const wander = behavior.mode === 'wander' ? steerArenaNpc(player, undefined, 0, undefined) : undefined;
      if (wander) {
        baseInput.moveX = wander.x;
        baseInput.moveY = wander.y;
        baseInput.aimDx = wander.x;
        baseInput.aimDy = wander.y;
        traceNpcMove(player, undefined, behavior.mode);
      }
      player.input = baseInput;
      return;
    }

    const origin = player.body.translation();
    const targetPos = target.body.translation();
    const dx = targetPos.x - origin.x;
    const dy = targetPos.y - origin.y;
    const distance = Math.hypot(dx, dy);
    const directAim = normalized(dx, dy) ?? player.facing;
    const cast = chooseNpcCast(player, target, distance);
    const leadAim = cast?.ability.shape === 'projectile'
      ? solveInterceptLead(origin, targetPos, target.body.linvel(), cast.ability.speed)
      : undefined;
    const aim = leadAim ?? directAim;
    const move = steerArenaNpc(player, target, distance, directAim);
    baseInput.aimDx = aim.x;
    baseInput.aimDy = aim.y;
    if (move) {
      baseInput.moveX = move.x;
      baseInput.moveY = move.y;
      traceNpcMove(player, target, behavior.mode);
    }

    if (cast) {
      if (cast.ability.charge) {
        if (!player.charging) {
          baseInput.slotPresses = [cast.slot];
          addAiTrace('cast', 'cast', player, {
            targetId: target.spawn.playerId,
            targetName: target.spawn.displayName,
            behavior: behavior.mode,
            slot: cast.slot,
            abilityId: cast.ability.id,
          });
        }
      } else {
        baseInput.castSlots = [cast.slot];
        addAiTrace('cast', 'cast', player, {
          targetId: target.spawn.playerId,
          targetName: target.spawn.displayName,
          behavior: behavior.mode,
          slot: cast.slot,
          abilityId: cast.ability.id,
        });
      }
    }
    player.input = baseInput;
  }

  function findNpcTarget(actor: RuntimePlayer): RuntimePlayer | undefined {
    const aggroRange = actor.npc?.config.behavior.aggroRange ?? 0;
    if (aggroRange <= 0) {
      return undefined;
    }
    const origin = actor.body.translation();
    const aggroRangeSq = aggroRange * aggroRange;
    let best: { player: RuntimePlayer; distanceSq: number } | undefined;
    for (const candidate of players.values()) {
      if (candidate.spawn.playerId === actor.spawn.playerId || !candidate.alive || sameTeam(actor, candidate)) {
        continue;
      }
      const pos = candidate.body.translation();
      const dx = pos.x - origin.x;
      const dy = pos.y - origin.y;
      const distanceSq = dx * dx + dy * dy;
      if (distanceSq > aggroRangeSq) {
        continue;
      }
      if (!best || distanceSq < best.distanceSq || (distanceSq === best.distanceSq && candidate.spawn.playerId < best.player.spawn.playerId)) {
        best = { player: candidate, distanceSq };
      }
    }
    return best?.player;
  }

  function steerArenaNpc(
    player: RuntimePlayer,
    target: RuntimePlayer | undefined,
    distance: number,
    directAim: Vec2 | undefined,
  ): Vec2 | undefined {
    const npc = player.npc;
    if (!npc || !ruleset) {
      return undefined;
    }
    const behavior = npc.config.behavior;
    clearContextMap(npcContextMap);
    let hasIntent = false;

    if (target && directAim) {
      if (behavior.mode === 'seek') {
        if (distance > Math.max(0.5, behavior.preferredRange * 0.8)) {
          writeDirectionalInterest(npcContextMap, directAim.x, directAim.y, 1);
          hasIntent = true;
        }
      } else if (behavior.mode === 'kite') {
        if (distance < Math.max(0.5, behavior.preferredRange * 0.85)) {
          writeDirectionalInterest(npcContextMap, -directAim.x, -directAim.y, 1);
          hasIntent = true;
        } else if (distance > behavior.preferredRange * 1.18) {
          writeDirectionalInterest(npcContextMap, directAim.x, directAim.y, 0.95);
          hasIntent = true;
        } else {
          const strafeSign: -1 | 1 = ((Math.floor((tick + npc.wanderSeed) / 45) % 2) === 0 ? 1 : -1);
          writeStrafeInterest(npcContextMap, directAim.x, directAim.y, 0.55, strafeSign);
          hasIntent = true;
        }
      } else if (behavior.mode === 'wander') {
        const wander = npcWanderMove(player);
        if (wander) {
          writeDirectionalInterest(npcContextMap, wander.x, wander.y, 0.85);
          hasIntent = true;
        }
      }
    } else if (behavior.mode === 'wander') {
      const wander = npcWanderMove(player);
      if (wander) {
        writeDirectionalInterest(npcContextMap, wander.x, wander.y, 0.85);
        hasIntent = true;
      }
    }

    const origin = player.body.translation();
    const radius = ruleset.player.radius;

    // 1. Arena boundary danger gradient so bots curve smoothly away from corners.
    const halfW = ruleset.arena.width / 2 - radius;
    const halfH = ruleset.arena.height / 2 - radius;
    const wallMargin = 2.0;
    if (halfW - origin.x < wallMargin) writeDirectionalDanger(npcContextMap, 1, 0, Math.min(1, (wallMargin - (halfW - origin.x)) / wallMargin));
    if (origin.x + halfW < wallMargin) writeDirectionalDanger(npcContextMap, -1, 0, Math.min(1, (wallMargin - (origin.x + halfW)) / wallMargin));
    if (halfH - origin.y < wallMargin) writeDirectionalDanger(npcContextMap, 0, 1, Math.min(1, (wallMargin - (halfH - origin.y)) / wallMargin));
    if (origin.y + halfH < wallMargin) writeDirectionalDanger(npcContextMap, 0, -1, Math.min(1, (wallMargin - (origin.y + halfH)) / wallMargin));

    // 2. Static obstacle clearance danger so bots steer around pillars instead of stalling.
    const obstacleMargin = radius + 1.6;
    for (const obs of ruleset.obstacles) {
      const clampedX = Math.max(obs.x - obs.halfWidth, Math.min(obs.x + obs.halfWidth, origin.x));
      const clampedY = Math.max(obs.y - obs.halfHeight, Math.min(obs.y + obs.halfHeight, origin.y));
      const odx = clampedX - origin.x;
      const ody = clampedY - origin.y;
      const odist = Math.hypot(odx, ody);
      if (odist < obstacleMargin) {
        const dirX = odist > 1e-4 ? odx : obs.x - origin.x;
        const dirY = odist > 1e-4 ? ody : obs.y - origin.y;
        const severity = Math.min(1, Math.max(0.2, 1 - odist / obstacleMargin) * 1.15);
        writeDirectionalDanger(npcContextMap, dirX, dirY, severity, 0.25);
        // Add a committed tangent flank interest around the nearer side of blocking obstacles
        // so symmetric head-on approaches never oscillate across the obstacle centerline.
        if (hasIntent && severity > 0.45 && directAim) {
          const cross = directAim.x * (origin.y - obs.y) - directAim.y * (origin.x - obs.x);
          const flankSign: -1 | 1 = Math.abs(cross) > 0.02 ? (cross > 0 ? 1 : -1) : (npc.wanderSeed % 2 === 0 ? 1 : -1);
          writeStrafeInterest(npcContextMap, dirX, dirY, 0.78 * severity, flankSign);
        }
      }
    }

    // 3. Incoming enemy projectile corridors -> sidestep danger masking + dodge interest.
    let dodgingProjectile = false;
    for (const proj of projectiles.values()) {
      if (proj.ownerId === player.spawn.playerId) continue;
      const owner = players.get(proj.ownerId);
      if (owner && sameTeam(player, owner)) continue;
      const beforeMax = Math.max(...npcContextMap.danger);
      writeThreatCorridorDanger(
        npcContextMap,
        origin,
        { x: proj.x, y: proj.y },
        { x: proj.dx * proj.ability.speed, y: proj.dy * proj.ability.speed },
        radius + proj.ability.radius + 1.25,
        0.85,
      );
      if (Math.max(...npcContextMap.danger) > beforeMax + 0.05) {
        dodgingProjectile = true;
      }
    }

    if (!hasIntent && !dodgingProjectile) {
      npc.steerMemory.fill(0);
      return undefined;
    }
    return resolveContextHeading(npcContextMap, npc.steerMemory);
  }

  function npcWanderMove(player: RuntimePlayer): Vec2 | undefined {
    const npc = player.npc;
    const radius = npc?.config.behavior.wanderRadius ?? 0;
    if (!npc || radius <= 0) {
      return undefined;
    }
    const pos = player.body.translation();
    const anchor = player.spawn.spawnPoint ?? spawnPointForIndex(player.spawnSlot);
    const homeDx = anchor.x - pos.x;
    const homeDy = anchor.y - pos.y;
    if (homeDx * homeDx + homeDy * homeDy > radius * radius) {
      return normalized(homeDx, homeDy);
    }
    const phase = (tick + npc.wanderSeed) / 32;
    return normalized(Math.cos(phase), Math.sin(phase * 0.73 + npc.wanderSeed * 0.01));
  }

  function chooseNpcCast(player: RuntimePlayer, target: RuntimePlayer, distance: number): { slot: number; ability: Ability } | undefined {
    const npc = player.npc;
    if (!npc) {
      return undefined;
    }
    for (const slot of npc.config.casting.slots) {
      const ability = abilityForPlayerSlot(player, slot);
      if (!ability) {
        traceNpcBlockedCast(player, slot, undefined, 'empty slot');
        continue;
      }
      if ((player.cooldownUntil.get(ability.id) ?? 0) > tick || (player.charging && player.charging.slot !== slot)) {
        traceNpcBlockedCast(player, slot, ability.id, 'cooldown');
        continue;
      }
      if (distance < npc.config.casting.minRange || distance > npc.config.casting.maxRange) {
        traceNpcBlockedCast(player, slot, ability.id, 'range');
        continue;
      }
      if (ability.shape === 'melee' && distance > ability.range + (ruleset?.player.radius ?? 0.5) + 0.35) {
        traceNpcBlockedCast(player, slot, ability.id, 'melee range');
        continue;
      }
      if (ability.charge && player.charging) {
        continue;
      }
      return { slot, ability };
    }
    return undefined;
  }

  function traceNpcMove(player: RuntimePlayer, target: RuntimePlayer | undefined, behavior: RuntimeNpcConfig['behavior']['mode']): void {
    const npc = player.npc;
    if (!npc || !ruleset || tick - npc.lastMoveTraceTick < Math.max(20, ruleset.tickRate)) {
      return;
    }
    npc.lastMoveTraceTick = tick;
    addAiTrace('move', 'moved', player, {
      targetId: target?.spawn.playerId,
      targetName: target?.spawn.displayName,
      behavior,
    });
  }

  function traceNpcBlockedCast(player: RuntimePlayer, slot: number, abilityId: string | undefined, reason: string): void {
    const npc = player.npc;
    if (!npc || !ruleset) {
      return;
    }
    const last = npc.lastBlockedTraceTickBySlot.get(slot) ?? -9999;
    if (tick - last < Math.max(18, ruleset.tickRate)) {
      return;
    }
    npc.lastBlockedTraceTickBySlot.set(slot, tick);
    addAiTrace('blocked', 'blocked', player, {
      behavior: npc.config.behavior.mode,
      slot,
      abilityId,
      reason,
    });
  }

  function addAiTrace(
    kind: AiTraceKind,
    result: AiTraceSnapshot['result'],
    actor: RuntimePlayer,
    extra: Partial<Omit<AiTraceSnapshot, 'traceId' | 'tick' | 'kind' | 'result' | 'actorId' | 'actorName'>> = {},
  ): void {
    aiTraces.push({
      traceId: `ai-${++aiTraceIndex}`,
      tick,
      kind,
      actorId: actor.spawn.playerId,
      actorName: actor.spawn.displayName,
      result,
      ...extra,
    });
    if (aiTraces.length > MAX_AI_TRACES) {
      aiTraces = aiTraces.slice(-MAX_AI_TRACES);
    }
  }

  function shooterRewindTicks(player: RuntimePlayer): number {
    if (!ruleset || player.spawn.local || player.npc || player.rttMs === undefined) {
      return 0;
    }
    const rewindMs = computeShooterRewindMs(player.rttMs, ruleset.tickRate);
    return computeRewindTicks(rewindMs, ruleset.tickRate);
  }

  function recordPoseHistory(): void {
    const samples = [];
    for (const player of players.values()) {
      const pos = player.body.translation();
      samples.push({
        playerId: player.spawn.playerId,
        x: pos.x,
        y: pos.y,
        alive: player.alive,
        generation: player.generation,
      });
    }
    poseHistory.record(tick, samples);
  }

  function spawnProjectile(player: RuntimePlayer, ability: ProjectileAbility, aim: Vec2): void {
    const pos = player.body.translation();
    projectiles.push({
      projectileId: `proj-${++projectileIndex}`,
      ownerId: player.spawn.playerId,
      ability,
      x: pos.x + aim.x * (ruleset?.player.radius ?? 0.5),
      y: pos.y + aim.y * (ruleset?.player.radius ?? 0.5),
      dx: aim.x,
      dy: aim.y,
      ageTicks: 0,
      traveled: 0,
      rewindTicks: shooterRewindTicks(player),
      hitBodies: new Set(),
    });
  }

  function spawnMelee(player: RuntimePlayer, ability: MeleeAbility, aim: Vec2): void {
    const pos = player.body.translation();
    const offset = ability.arcDegrees >= 300 ? 0 : ability.range * 0.55;
    melees.push({
      effectId: `melee-${++effectIndex}`,
      ownerId: player.spawn.playerId,
      ability,
      dx: aim.x,
      dy: aim.y,
      startedTick: tick,
      rewindTicks: shooterRewindTicks(player),
      hitPlayers: new Set(),
      hitBodies: new Set(),
    });
    effects.push({
      effectId: `melee-windup-${effectIndex}`,
      kind: 'melee',
      x: pos.x + aim.x * offset,
      y: pos.y + aim.y * offset,
      radius: ability.range,
      color: ability.color,
      createdTick: tick,
      lifetimeTicks: ability.windupTicks + ability.activeTicks + 5,
    });
  }

  function stepProjectiles(): void {
    if (!ruleset) {
      return;
    }
    // Projectile/melee hit detection is deliberately manual (nested loop over
    // players) rather than going through Rapier sensors + EventQueue:
    //   * gameplay is non-physical (statuses, triggers, damage curves) so
    //     collider events would still need a parallel system
    //   * N is small (a handful of projectiles, <= a few dozen players) so the
    //     O(N*M) loop is trivial
    //   * deterministic across browsers without depending on Rapier's broadphase
    //     iteration order
    // If projectile counts ever explode, revisit and migrate to sensors.
    const next: RuntimeProjectile[] = [];
    for (const projectile of projectiles) {
      const from = { x: projectile.x, y: projectile.y };
      const stepDistance = projectile.ability.speed;
      const to = {
        x: projectile.x + projectile.dx * stepDistance,
        y: projectile.y + projectile.dy * stepDistance,
      };
      projectile.x = to.x;
      projectile.y = to.y;
      projectile.ageTicks += 1;
      projectile.traveled += stepDistance;

      stepProjectileBodyHits(projectile, from, to);

      const hitPlayer = findProjectileHit(projectile, from, to);
      if (hitPlayer) {
        const owner = players.get(projectile.ownerId);
        const direction = { x: projectile.dx, y: projectile.dy };
        damagePlayer(hitPlayer, projectile.ability.damage, {
          source: owner,
          ability: projectile.ability,
          direction,
        });
        addImpact(to.x, to.y, projectile.ability.radius * 3.4, projectile.ability.color);
        if (hitPlayer.alive) {
          applyHitEffects(projectile.ability, owner, hitPlayer, direction, to);
        }
        emitMechanicEvent({
          event: 'onHit',
          sourceId: projectile.ownerId,
          targetId: hitPlayer.spawn.playerId,
          ability: projectile.ability,
          direction,
        });
        continue;
      }
      if (
        projectile.ageTicks >= projectile.ability.lifetimeTicks ||
        projectile.traveled >= projectile.ability.range ||
        ((projectile.ability.worldCollision ?? 'despawn') === 'despawn' && hitsArenaOrObstacle(to, projectile.ability.radius))
      ) {
        addImpact(to.x, to.y, projectile.ability.radius * 2.8, projectile.ability.color);
        continue;
      }
      next.push(projectile);
    }
    projectiles = next;
  }

  function stepMelees(): void {
    const next: RuntimeMelee[] = [];
    for (const melee of melees) {
      const age = tick - melee.startedTick;
      const active = age >= melee.ability.windupTicks && age < melee.ability.windupTicks + melee.ability.activeTicks;
      const owner = players.get(melee.ownerId);
      if (active && owner?.alive) {
        const ownerPos = owner.body.translation();
        const minDot = Math.cos((melee.ability.arcDegrees * Math.PI) / 360);
        stepMeleeBodyHits(melee, ownerPos, minDot);
        const candidates = [];
        for (const target of players.values()) {
          if (target.spawn.playerId === melee.ownerId || !target.alive || melee.hitPlayers.has(target.spawn.playerId) || sameTeam(owner, target)) {
            continue;
          }
          const pos = target.body.translation();
          candidates.push({
            playerId: target.spawn.playerId,
            x: pos.x,
            y: pos.y,
            alive: target.alive,
            generation: target.generation,
          });
        }
        const hits = resolveCompensatedMeleeHits({
          ownerPos,
          dir: { x: melee.dx, y: melee.dy },
          range: melee.ability.range,
          arcDegrees: melee.ability.arcDegrees,
          playerRadius: ruleset?.player.radius ?? 0.5,
          currentTick: tick,
          rewindTicks: melee.rewindTicks,
          poseHistory,
          obstacles: ruleset?.obstacles ?? [],
          arena: ruleset?.arena,
          candidates,
        });
        for (const hit of hits) {
          const target = players.get(hit.playerId);
          if (!target || !target.alive || melee.hitPlayers.has(hit.playerId)) {
            continue;
          }
          melee.hitPlayers.add(target.spawn.playerId);
          const dx = hit.x - ownerPos.x;
          const dy = hit.y - ownerPos.y;
          const direction = normalized(dx, dy) ?? { x: melee.dx, y: melee.dy };
          damagePlayer(target, melee.ability.damage, {
            source: owner,
            ability: melee.ability,
            direction,
          });
          addImpact(hit.x, hit.y, melee.ability.radius, melee.ability.color);
          if (target.alive) {
            applyHitEffects(melee.ability, owner, target, direction, { x: hit.x, y: hit.y });
          }
          emitMechanicEvent({
            event: 'onHit',
            sourceId: melee.ownerId,
            targetId: target.spawn.playerId,
            ability: melee.ability,
            direction,
          });
        }
      }
      if (age < melee.ability.windupTicks + melee.ability.activeTicks) {
        next.push(melee);
      }
    }
    melees = next;
  }

  function damagePlayer(player: RuntimePlayer, damage: number, context: DamageContext = {}): void {
    if (!ruleset || !player.alive) {
      return;
    }
    if (context.source && sameTeam(context.source, player)) {
      return;
    }
    const pos = player.body.translation();
    const finalDamage = Math.max(0, damage * damageDealtMultiplier(context.source) * damageTakenMultiplier(player));
    if (finalDamage <= 0) {
      return;
    }
    player.hp = Math.max(0, player.hp - finalDamage);
    addCombatText(pos.x, pos.y - ruleset.player.radius * 1.8, 'damage', finalDamage, context.color ?? '#ffd166');
    emitMechanicEvent({
      event: 'onDamageTaken',
      sourceId: context.source?.spawn.playerId,
      targetId: player.spawn.playerId,
      ability: context.ability,
      slot: context.slot,
      amount: finalDamage,
      direction: context.direction,
    });
    if (player.hp > 0) {
      if (player.hp / player.maxHp <= 0.35) {
        emitMechanicEvent({
          event: 'onLowHp',
          sourceId: context.source?.spawn.playerId,
          targetId: player.spawn.playerId,
          ability: context.ability,
          slot: context.slot,
          amount: finalDamage,
          direction: context.direction,
        });
      }
      return;
    }
    player.charging = undefined;
    player.statuses.clear();
    cleanupPlayerPhysics(player.spawn.playerId, 'cleanup');
    player.alive = false;
    player.respawnTick = tick + ruleset.player.respawnTicks;
    player.body.setLinvel({ x: 0, y: 0 }, true);
    player.body.setEnabled(false);
    presentation.emit(tick + 1, 'death', pos.x, pos.y, player.spawn.playerId);
    addEffect('death', pos.x, pos.y, ruleset.player.radius * 5, '#ffffff', 28);
    emitMechanicEvent({
      event: 'onKill',
      sourceId: context.source?.spawn.playerId,
      targetId: player.spawn.playerId,
      ability: context.ability,
      slot: context.slot,
      amount: finalDamage,
      direction: context.direction,
    });
    creditDeathmatchKill(context.source, player);
  }

  function respawnPlayer(player: RuntimePlayer): void {
    if (!ruleset) {
      return;
    }
    const point = player.spawn.spawnPoint ?? spawnPointForIndex(player.spawnSlot);
    player.hp = player.maxHp;
    player.alive = true;
    player.respawnTick = 0;
    player.generation += 1;
    player.statuses.clear();
    player.resources = initialResources();
    player.cooldownUntil.clear();
    player.body.setEnabled(true);
    player.body.setTranslation(point, true);
    player.body.setLinvel({ x: 0, y: 0 }, true);
    player.wasJumpPressed = false;
    effects.push({
      effectId: `spawn-${++effectIndex}`,
      kind: 'spawn',
      x: point.x,
      y: point.y,
      radius: ruleset.player.radius * 3.4,
      color: '#2fd17c',
      createdTick: tick,
      lifetimeTicks: 24,
    });
  }

  function applySelfEffects(player: RuntimePlayer, ability: Ability, aim: Vec2): void {
    for (const effect of ability.effects ?? []) {
      if (effect.kind === 'heal' && effect.target === 'self') {
        healPlayer(player, effect.amount);
      }
      if (effect.kind === 'selfDash') {
        dashPlayer(player, aim, effect.distance, ability.color);
      }
      if (effect.kind === 'applyStatus' && effect.target === 'self') {
        applyNamedStatus(player, effect.statusId, {
          source: player,
          ability,
          direction: aim,
          durationTicks: effect.durationTicks,
          stacks: effect.stacks,
        });
      }
      if (effect.kind === 'spawnBody' && effect.target === 'self') {
        spawnBodyFromEffect(effect.body, player, ability, player.body.translation(), aim, effect.inheritVelocity ?? 0);
      }
      if (effect.kind === 'dragBody' && effect.target === 'self') {
        applyDragBody(effect, ability, player, player, aim, player.body.translation());
      }
    }
  }

  function applyHitEffects(ability: Ability, source: RuntimePlayer | undefined, target: RuntimePlayer, direction: Vec2, impact: Vec2): void {
    for (const effect of ability.effects ?? []) {
      applyHitEffect(effect, ability, source, target, direction, impact, ability.color);
    }
  }

  function applyHitEffect(
    effect: AbilityEffect,
    ability: Ability,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer,
    direction: Vec2,
    impact: Vec2,
    color: string,
  ): void {
    if (effect.kind === 'knockback') {
      knockbackPlayer(target, direction, effect.force, color);
      return;
    }
    if (effect.kind === 'slow') {
      slowPlayer(target, effect.multiplier, effect.durationTicks, color);
      return;
    }
    if (effect.kind === 'heal' && effect.target === 'hit') {
      healPlayer(target, effect.amount);
    }
    if (effect.kind === 'applyStatus' && effect.target === 'hit') {
      applyNamedStatus(target, effect.statusId, {
        source,
        ability,
        direction,
        durationTicks: effect.durationTicks,
        stacks: effect.stacks,
      });
    }
    if (effect.kind === 'spawnBody' && (effect.target === 'hit' || effect.target === 'impact')) {
      const targetPos = target.body.translation();
      spawnBodyFromEffect(
        effect.body,
        source,
        ability,
        effect.target === 'hit' ? { x: targetPos.x, y: targetPos.y } : impact,
        direction,
        effect.inheritVelocity ?? 0,
      );
    }
    if (effect.kind === 'snare' && effect.target === 'hit') {
      applySnare(effect, ability, source, target, direction, impact);
    }
    if (effect.kind === 'dragBody' && effect.target === 'hit') {
      applyDragBody(effect, ability, source, target, direction, impact);
    }
  }

  function dashPlayer(player: RuntimePlayer, direction: Vec2, distance: number, color: string): void {
    const moved = movePlayerSafely(player, direction, distance);
    if (moved <= 0 || !ruleset) {
      return;
    }
    const pos = player.body.translation();
    addEffect('dash', pos.x, pos.y, ruleset.player.radius * 3.1, color, 16);
  }

  function knockbackPlayer(player: RuntimePlayer, direction: Vec2, force: number, color: string): void {
    const moved = movePlayerSafely(player, direction, force);
    if (moved <= 0 || !ruleset) {
      return;
    }
    const pos = player.body.translation();
    addEffect('knockback', pos.x, pos.y, ruleset.player.radius * 2.8, color, 16);
  }

  function slowPlayer(player: RuntimePlayer, multiplier: number, durationTicks: number, color: string): void {
    if (!player.alive || !ruleset) {
      return;
    }
    applyDirectStatus(player, {
      id: DIRECT_SLOW_STATUS_ID,
      name: 'Slow',
      color,
      tags: ['slow'],
      durationTicks,
      movementMultiplier: multiplier,
    });
    const pos = player.body.translation();
    addEffect('slow', pos.x, pos.y, ruleset.player.radius * 2.5, color, Math.min(34, Math.max(14, durationTicks)));
  }

  function healPlayer(player: RuntimePlayer, amount: number): void {
    if (!player.alive || !ruleset || amount <= 0) {
      return;
    }
    const before = player.hp;
    player.hp = Math.min(player.maxHp, player.hp + amount);
    const healed = player.hp - before;
    if (healed <= 0) {
      return;
    }
    const pos = player.body.translation();
    addCombatText(pos.x, pos.y - ruleset.player.radius * 1.8, 'heal', healed, '#2fd17c');
    addEffect('heal', pos.x, pos.y, ruleset.player.radius * 2.7, '#2fd17c', 18);
  }

  function spawnBodyFromEffect(
    spec: PhysicsBodySpec,
    owner: RuntimePlayer | undefined,
    ability: Ability,
    position: Vec2,
    direction: Vec2,
    inheritVelocity: number,
  ): RuntimePhysicsBody | undefined {
    const inheritSpeed = ability.shape === 'projectile' ? ability.speed : 0.35;
    const velocity = {
      x: direction.x * inheritSpeed * inheritVelocity,
      y: direction.y * inheritSpeed * inheritVelocity,
    };
    return createPhysicsBody(spec, position, velocity, owner?.spawn.playerId, ability.id);
  }

  function initialMatchScores(activeRuleset: Ruleset): Map<string, number> {
    return new Map(activeRuleset.match.teams.map((team) => [team.id, 0]));
  }

  function resetObjectives(resetScores: boolean): void {
    if (!ruleset) {
      return;
    }
    for (const objective of objectives.values()) {
      if (objective.bodyId) {
        removePhysicsBody(objective.bodyId, 'cleanup');
      }
    }
    objectives = new Map();
    if (resetScores) {
      matchScores = initialMatchScores(ruleset);
      matchFinished = false;
      winnerTeamId = undefined;
    }
    for (const definition of ruleset.objectives) {
      const body = createObjectiveBody(definition);
      objectives.set(definition.id, {
        definition,
        bodyId: body?.bodyId,
        lastScoreTick: definition.kind === 'relicPush' ? -definition.scoreCooldownTicks : tick,
      });
    }
  }

  function createObjectiveBody(definition: ObjectiveDefinition): RuntimePhysicsBody | undefined {
    if (definition.kind === 'relicPush') {
      // Relic can come to rest between scoring events; allow it to sleep to save
      // solver work. Projectiles and short-lived effect bodies still keep
      // setCanSleep(false) so they never stall mid-flight.
      return createPhysicsBody(definition.body, definition.spawn, { x: 0, y: 0 }, undefined, undefined, false, true);
    }
    return undefined;
  }

  function createPhysicsBody(
    spec: PhysicsBodySpec,
    position: Vec2,
    velocity: Vec2,
    ownerId: string | undefined,
    sourceAbilityId: string | undefined,
    expires = true,
    canSleep = false,
  ): RuntimePhysicsBody | undefined {
    if (!world || !ruleset) {
      return undefined;
    }
    const spawnPoint = hitsArenaOrObstacle(position, spec.radius) ? nearestOpenPoint(position, spec.radius) : position;
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(spawnPoint.x, spawnPoint.y)
        .setLinvel(velocity.x, velocity.y)
        .setLinearDamping(spec.linearDamping)
        .setAngularDamping(spec.linearDamping)
        .setCcdEnabled(true)
        .setCanSleep(canSleep),
    );
    const collider = world.createCollider(
      RAPIER.ColliderDesc.ball(spec.radius)
        .setMass(spec.mass)
        .setFriction(spec.friction)
        .setRestitution(spec.restitution),
      body,
    );
    const bodyId = `body-${++physicsBodyIndex}`;
    colliderRegistry.register(collider.handle, { kind: 'physicsBody', id: bodyId });
    const physicsBody: RuntimePhysicsBody = {
      bodyId,
      ownerId,
      sourceAbilityId,
      body,
      radius: spec.radius,
      color: spec.color,
      mass: spec.mass,
      friction: spec.friction,
      restitution: spec.restitution,
      linearDamping: spec.linearDamping,
      canSleep,
      createdTick: tick,
      lifetimeTicks: spec.lifetimeTicks,
      expires,
    };
    physicsBodies.set(physicsBody.bodyId, physicsBody);
    addEffect('physics', spawnPoint.x, spawnPoint.y, spec.radius * 2.5, spec.color, 18);
    const source = ownerId ? players.get(ownerId) : undefined;
    addPhysicsTrace('spawnBody', 'applied', source, undefined, abilityById(sourceAbilityId));
    return physicsBody;
  }

  function applySnare(
    effect: Extract<AbilityEffect, { kind: 'snare' }>,
    ability: Ability,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer,
    direction: Vec2,
    impact: Vec2,
  ): void {
    if (!world || !target.alive) {
      return;
    }
    removeConstraintsForTarget(target.spawn.playerId, 'snare');
    const color = effect.color ?? ability.color;
    let anchorBody: RAPIER.RigidBody | undefined;
    let anchorBodyId: string | undefined;
    let anchorPoint: Vec2 | undefined;
    let hiddenAnchorBody: RAPIER.RigidBody | undefined;
    if (effect.anchor === 'body' && effect.body) {
      const physicsBody = createPhysicsBody(effect.body, impact, { x: direction.x * 0.1, y: direction.y * 0.1 }, source?.spawn.playerId, ability.id);
      if (!physicsBody) {
        return;
      }
      anchorBody = physicsBody.body;
      anchorBodyId = physicsBody.bodyId;
    } else {
      hiddenAnchorBody = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(impact.x, impact.y));
      anchorBody = hiddenAnchorBody;
      anchorPoint = impact;
    }
    const joint = createSpringJoint(target.body, anchorBody, effect.radius, effect.stiffness, effect.damping);
    const constraint: RuntimeConstraint = {
      constraintId: `constraint-${++constraintIndex}`,
      kind: 'snare',
      targetId: target.spawn.playerId,
      ownerId: source?.spawn.playerId,
      sourceAbilityId: ability.id,
      joint,
      anchorBodyId,
      anchorPoint,
      hiddenAnchorBody,
      length: effect.radius,
      stiffness: effect.stiffness,
      damping: effect.damping,
      color,
      createdTick: tick,
      lifetimeTicks: effect.durationTicks,
    };
    constraints.set(constraint.constraintId, constraint);
    addEffect('snare', impact.x, impact.y, effect.radius, color, Math.min(34, Math.max(14, effect.durationTicks)));
    addPhysicsTrace('snare', 'applied', source, target, ability);
  }

  function applyDragBody(
    effect: Extract<AbilityEffect, { kind: 'dragBody' }>,
    ability: Ability,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer,
    direction: Vec2,
    impact: Vec2,
  ): void {
    if (!world || !target.alive) {
      return;
    }
    removeConstraintsForTarget(target.spawn.playerId, 'drag');
    const color = effect.color ?? ability.color;
    const targetPos = target.body.translation();
    const anchorPosition = {
      x: targetPos.x - direction.x * effect.leashLength,
      y: targetPos.y - direction.y * effect.leashLength,
    };
    const physicsBody = createPhysicsBody(
      effect.body,
      hitsArenaOrObstacle(anchorPosition, effect.body.radius) ? impact : anchorPosition,
      target.body.linvel(),
      source?.spawn.playerId,
      ability.id,
    );
    if (!physicsBody) {
      return;
    }
    const joint = createSpringJoint(target.body, physicsBody.body, effect.leashLength, effect.stiffness, effect.damping);
    const constraint: RuntimeConstraint = {
      constraintId: `constraint-${++constraintIndex}`,
      kind: 'drag',
      targetId: target.spawn.playerId,
      ownerId: source?.spawn.playerId,
      sourceAbilityId: ability.id,
      joint,
      anchorBodyId: physicsBody.bodyId,
      length: effect.leashLength,
      stiffness: effect.stiffness,
      damping: effect.damping,
      color,
      createdTick: tick,
      lifetimeTicks: effect.durationTicks,
    };
    constraints.set(constraint.constraintId, constraint);
    addEffect('drag', targetPos.x, targetPos.y, effect.leashLength, color, Math.min(34, Math.max(16, effect.durationTicks)));
    addPhysicsTrace('dragBody', 'applied', source, target, ability);
  }

  function createSpringJoint(
    targetBody: RAPIER.RigidBody,
    anchorBody: RAPIER.RigidBody,
    length: number,
    stiffness: number,
    damping: number,
  ): RAPIER.ImpulseJoint | undefined {
    if (!world) {
      return undefined;
    }
    const joint = world.createImpulseJoint(
      RAPIER.JointData.spring(length, stiffness, damping, { x: 0, y: 0 }, { x: 0, y: 0 }),
      targetBody,
      anchorBody,
      true,
    );
    joint.setContactsEnabled(false);
    return joint;
  }

  function stepObjectives(): void {
    if (!ruleset) {
      return;
    }
    if (!matchFinished && tick >= ruleset.match.durationTicks) {
      finishMatch();
    }
    for (const objective of objectives.values()) {
      if (objective.definition.kind === 'relicPush') {
        stepRelicPushObjective(objective);
      } else if (objective.definition.kind === 'kingZone') {
        stepKingZoneObjective(objective);
      }
    }
  }

  function stepRelicPushObjective(objective: RuntimeObjective): void {
    if (!ruleset || objective.definition.kind !== 'relicPush') {
      return;
    }
    let body = objective.bodyId ? physicsBodies.get(objective.bodyId) : undefined;
    if (!body) {
      body = createObjectiveBody(objective.definition);
      objective.bodyId = body?.bodyId;
    }
    if (!body) {
      return;
    }
    const pos = body.body.translation();
    const zone = objective.definition.scoreZones.find((candidate) => {
      const dx = pos.x - candidate.x;
      const dy = pos.y - candidate.y;
      const reach = candidate.radius + body.radius * 0.55;
      return dx * dx + dy * dy <= reach * reach;
    });
    if (zone?.id !== objective.activeZoneId) {
      objective.activeZoneId = zone?.id;
      if (zone) {
        const source = closestAlivePlayerTo({ x: pos.x, y: pos.y });
        emitMechanicEvent({
          event: 'onObjectiveEnter',
          sourceId: source?.spawn.playerId,
          targetId: source?.spawn.playerId,
          objectiveId: objective.definition.id,
          zoneId: zone.id,
          scoringTeamId: zone.team,
        });
      }
    }
    if (!zone || matchFinished) {
      return;
    }
    if (tick % Math.max(10, Math.floor((ruleset.tickRate ?? 30) / 2)) === 0) {
      const source = closestAlivePlayerTo({ x: pos.x, y: pos.y });
      emitMechanicEvent({
        event: 'onObjectiveTick',
        sourceId: source?.spawn.playerId,
        targetId: source?.spawn.playerId,
        objectiveId: objective.definition.id,
        zoneId: zone.id,
        scoringTeamId: zone.team,
      });
    }
    if (tick - objective.lastScoreTick < objective.definition.scoreCooldownTicks) {
      return;
    }
    scoreObjective(objective, zone.id);
  }

  function scoreObjective(objective: RuntimeObjective, zoneId: string): void {
    if (!ruleset || objective.definition.kind !== 'relicPush' || matchFinished) {
      return;
    }
    const zone = objective.definition.scoreZones.find((candidate) => candidate.id === zoneId);
    if (!zone) {
      return;
    }
    const body = objective.bodyId ? physicsBodies.get(objective.bodyId) : undefined;
    const pos = body?.body.translation() ?? objective.definition.spawn;
    const nextScore = (matchScores.get(zone.team) ?? 0) + zone.points;
    matchScores.set(zone.team, nextScore);
    objective.lastScoreTick = tick;
    objective.lastScoredTeamId = zone.team;
    presentation.emit(tick + 1, 'goal', pos.x, pos.y);
    addEffect('trigger', pos.x, pos.y, zone.radius, teamColor(zone.team, zone.color), 28);
    addCombatText(pos.x, pos.y - zone.radius * 0.55, 'resource', zone.points, teamColor(zone.team, zone.color));
    const source = closestAlivePlayerTo({ x: pos.x, y: pos.y }, zone.team);
    emitMechanicEvent({
      event: 'onScore',
      sourceId: source?.spawn.playerId,
      targetId: source?.spawn.playerId,
      objectiveId: objective.definition.id,
      zoneId: zone.id,
      scoringTeamId: zone.team,
      amount: zone.points,
    });
    if (objective.definition.resetOnScore && body) {
      body.body.setTranslation(objective.definition.spawn, true);
      body.body.setLinvel({ x: 0, y: 0 }, true);
      objective.activeZoneId = undefined;
    }
    if (nextScore >= ruleset.match.scoreLimit) {
      finishMatch(zone.team);
    }
  }

  /**
   * Applies points to the killer's team for any active deathmatch objective.
   * Handles self-kills and friendly-fire as configurable penalties. Called
   * after `'onKill'` is emitted so mechanic listeners still see kills even
   * when no deathmatch objective is active.
   */
  function creditDeathmatchKill(killer: RuntimePlayer | undefined, victim: RuntimePlayer): void {
    if (!ruleset || matchFinished) {
      return;
    }
    for (const objective of objectives.values()) {
      const definition = objective.definition;
      if (definition.kind !== 'deathmatch') continue;
      if (!killer) continue;
      const killerTeam = killer.team;
      const isSelfKill = killer.spawn.playerId === victim.spawn.playerId;
      const isFriendlyFire = !isSelfKill && killer.team === victim.team;
      let delta = definition.pointsPerKill;
      if (isSelfKill) {
        delta = -(definition.selfKillPenalty ?? 0);
      } else if (isFriendlyFire) {
        delta = -(definition.friendlyFirePenalty ?? 0);
      }
      if (delta === 0) continue;
      const current = matchScores.get(killerTeam) ?? 0;
      const nextScore = Math.max(0, current + delta);
      matchScores.set(killerTeam, nextScore);
      objective.lastScoreTick = tick;
      objective.lastScoredTeamId = killerTeam;
      emitMechanicEvent({
        event: 'onScore',
        sourceId: killer.spawn.playerId,
        targetId: victim.spawn.playerId,
        objectiveId: definition.id,
        scoringTeamId: killerTeam,
        amount: delta,
      });
      if (delta > 0 && nextScore >= ruleset.match.scoreLimit) {
        finishMatch(killerTeam);
        return;
      }
    }
  }

  /**
   * Tick a KingZone objective: count alive players inside any of its zones per
   * team, decide the controlling team via `contestRule`, and award
   * `pointsPerSecond` once a second of control accrues. Snapshot updates the
   * `controllingTeamId` and `contestProgress` so the HUD can tint the zone.
   */
  function stepKingZoneObjective(objective: RuntimeObjective): void {
    if (!ruleset || objective.definition.kind !== 'kingZone' || matchFinished) {
      objective.contestProgress = 0;
      return;
    }
    const definition = objective.definition;
    const tickRate = Math.max(1, ruleset.tickRate ?? 30);
    const tally = new Map<string, number>();
    for (const player of players.values()) {
      if (!player.alive || player.spawn.role === 'dummy') continue;
      const pos = player.body.translation();
      const inside = definition.zones.some((zone) => {
        const dx = pos.x - zone.x;
        const dy = pos.y - zone.y;
        return dx * dx + dy * dy <= zone.radius * zone.radius;
      });
      if (inside) {
        tally.set(player.team, (tally.get(player.team) ?? 0) + 1);
      }
    }
    let controller: string | undefined;
    if (tally.size === 1) {
      controller = tally.keys().next().value;
    } else if (tally.size > 1) {
      if (definition.contestRule === 'majority') {
        let best: { teamId: string; count: number } | undefined;
        let tied = false;
        for (const [teamId, count] of tally) {
          if (!best || count > best.count) {
            best = { teamId, count };
            tied = false;
          } else if (count === best.count) {
            tied = true;
          }
        }
        controller = tied ? undefined : best?.teamId;
      } else if (definition.contestRule === 'firstIn') {
        controller = objective.controllingTeamId && tally.has(objective.controllingTeamId)
          ? objective.controllingTeamId
          : undefined;
      } else {
        controller = undefined;
      }
    } else if (definition.contestRule === 'firstIn') {
      controller = undefined;
    }
    objective.controllingTeamId = controller;
    if (!controller || definition.pointsPerSecond <= 0) {
      objective.contestProgress = 0;
      return;
    }
    const ticksPerPoint = Math.max(1, Math.round(tickRate / definition.pointsPerSecond));
    const ticksHeld = tick - objective.lastScoreTick;
    objective.contestProgress = Math.min(1, ticksHeld / ticksPerPoint);
    if (ticksHeld < ticksPerPoint) {
      return;
    }
    const nextScore = (matchScores.get(controller) ?? 0) + 1;
    matchScores.set(controller, nextScore);
    objective.lastScoreTick = tick;
    objective.lastScoredTeamId = controller;
    objective.contestProgress = 0;
    const zone = definition.zones[0];
    if (zone) {
      addEffect('trigger', zone.x, zone.y, zone.radius * 0.6, teamColor(controller, zone.color), 20);
      addCombatText(zone.x, zone.y - zone.radius * 0.55, 'resource', 1, teamColor(controller, zone.color));
    }
    emitMechanicEvent({
      event: 'onScore',
      objectiveId: definition.id,
      scoringTeamId: controller,
      amount: 1,
    });
    if (nextScore >= ruleset.match.scoreLimit) {
      finishMatch(controller);
    }
  }

  function finishMatch(preferredWinner?: string): void {
    if (!ruleset || matchFinished) {
      return;
    }
    matchFinished = true;
    winnerTeamId = preferredWinner ?? leadingTeamId();
    const team = winnerTeamId ? ruleset.match.teams.find((candidate) => candidate.id === winnerTeamId) : undefined;
    addEffect('trigger', 0, 0, Math.min(ruleset.arena.width, ruleset.arena.height) * 0.24, team?.color ?? '#ffffff', 60);
  }

  function leadingTeamId(): string | undefined {
    let best: { teamId: string; score: number } | undefined;
    let tied = false;
    for (const [teamId, score] of matchScores) {
      if (!best || score > best.score) {
        best = { teamId, score };
        tied = false;
        continue;
      }
      if (best && score === best.score) {
        tied = true;
      }
    }
    return tied ? undefined : best?.teamId;
  }

  function closestAlivePlayerTo(point: Vec2, preferredTeam?: string): RuntimePlayer | undefined {
    let best: { player: RuntimePlayer; distanceSq: number } | undefined;
    for (const player of players.values()) {
      if (!player.alive || (preferredTeam && player.team !== preferredTeam)) {
        continue;
      }
      const pos = player.body.translation();
      const dx = pos.x - point.x;
      const dy = pos.y - point.y;
      const distanceSq = dx * dx + dy * dy;
      if (!best || distanceSq < best.distanceSq || (distanceSq === best.distanceSq && player.spawn.playerId < best.player.spawn.playerId)) {
        best = { player, distanceSq };
      }
    }
    return best?.player;
  }

  function teamColor(teamId: string, fallback?: string): string {
    return fallback ?? ruleset?.match.teams.find((team) => team.id === teamId)?.color ?? '#f5f3ed';
  }

  function activePhysicsConstraintMovementMultiplier(player: RuntimePlayer): number {
    let multiplier = 1;
    for (const constraint of constraints.values()) {
      if (constraint.targetId !== player.spawn.playerId || tick - constraint.createdTick >= constraint.lifetimeTicks) {
        continue;
      }
      if (constraint.kind === 'drag') {
        multiplier *= 0.68;
      }
      if (constraint.kind === 'snare') {
        multiplier = Math.min(multiplier, 0.86);
      }
    }
    return multiplier;
  }

  function enforceActiveConstraints(): void {
    if (!ruleset) {
      return;
    }
    for (const constraint of constraints.values()) {
      const target = players.get(constraint.targetId);
      const anchor = constraintAnchorPosition(constraint);
      if (!target?.alive || !anchor) {
        continue;
      }
      const pos = target.body.translation();
      const dx = pos.x - anchor.x;
      const dy = pos.y - anchor.y;
      const distance = Math.hypot(dx, dy);
      if (distance <= constraint.length || distance < 0.001) {
        continue;
      }
      const unit = { x: dx / distance, y: dy / distance };
      if (constraint.kind === 'snare') {
        const candidate = {
          x: anchor.x + unit.x * constraint.length,
          y: anchor.y + unit.y * constraint.length,
        };
        if (!hitsArenaOrObstacle(candidate, ruleset.player.radius)) {
          target.body.setTranslation(candidate, true);
        }
        const velocity = target.body.linvel();
        const outward = velocity.x * unit.x + velocity.y * unit.y;
        if (outward > 0) {
          target.body.setLinvel({ x: velocity.x - unit.x * outward, y: velocity.y - unit.y * outward }, true);
        }
      } else {
        const velocity = target.body.linvel();
        const pull = Math.min(2.5, (distance - constraint.length) * 0.22);
        target.body.setLinvel({ x: velocity.x - unit.x * pull, y: velocity.y - unit.y * pull }, true);
      }
    }
  }

  function pruneConstraints(): void {
    for (const constraint of Array.from(constraints.values())) {
      const target = players.get(constraint.targetId);
      if (!target?.alive || tick - constraint.createdTick >= constraint.lifetimeTicks) {
        removeConstraint(constraint.constraintId, 'expire');
      }
    }
  }

  function prunePhysicsBodies(): void {
    for (const physicsBody of Array.from(physicsBodies.values())) {
      if (physicsBody.expires && tick - physicsBody.createdTick >= physicsBody.lifetimeTicks) {
        removePhysicsBody(physicsBody.bodyId, 'expire');
      }
    }
  }

  function cleanupPlayerPhysics(playerId: string, physicsKind: PhysicsTraceKind): void {
    for (const constraint of Array.from(constraints.values())) {
      if (constraint.targetId === playerId || constraint.ownerId === playerId) {
        removeConstraint(constraint.constraintId, physicsKind);
      }
    }
    for (const physicsBody of Array.from(physicsBodies.values())) {
      if (physicsBody.ownerId === playerId) {
        removePhysicsBody(physicsBody.bodyId, physicsKind);
      }
    }
  }

  function removeConstraintsForTarget(targetId: string, kind: ConstraintSnapshot['kind']): void {
    for (const constraint of Array.from(constraints.values())) {
      if (constraint.targetId === targetId && constraint.kind === kind) {
        removeConstraint(constraint.constraintId, 'cleanup');
      }
    }
  }

  function removeConstraint(constraintId: string, physicsKind: PhysicsTraceKind): void {
    const constraint = constraints.get(constraintId);
    if (!constraint) {
      return;
    }
    if (world && constraint.joint?.isValid()) {
      world.removeImpulseJoint(constraint.joint, true);
    }
    if (world && constraint.hiddenAnchorBody) {
      world.removeRigidBody(constraint.hiddenAnchorBody);
    }
    constraints.delete(constraintId);
    addPhysicsTrace(physicsKind, 'applied', players.get(constraint.ownerId ?? ''), players.get(constraint.targetId), abilityById(constraint.sourceAbilityId));
  }

  function removePhysicsBody(bodyId: string, physicsKind: PhysicsTraceKind): void {
    const physicsBody = physicsBodies.get(bodyId);
    if (!physicsBody) {
      return;
    }
    for (const constraint of Array.from(constraints.values())) {
      if (constraint.anchorBodyId === bodyId) {
        removeConstraint(constraint.constraintId, physicsKind);
      }
    }
    if (world) {
      unregisterBodyColliders(physicsBody.body);
      world.removeRigidBody(physicsBody.body);
    }
    physicsBodies.delete(bodyId);
    addPhysicsTrace(physicsKind, 'applied', players.get(physicsBody.ownerId ?? ''), undefined, abilityById(physicsBody.sourceAbilityId));
  }

  function constraintAnchorPosition(constraint: RuntimeConstraint): Vec2 | undefined {
    if (constraint.anchorBodyId) {
      const body = physicsBodies.get(constraint.anchorBodyId);
      if (body) {
        const pos = body.body.translation();
        return { x: pos.x, y: pos.y };
      }
    }
    return constraint.anchorPoint;
  }

  function nearestOpenPoint(point: Vec2, radius: number): Vec2 {
    if (!ruleset) {
      return point;
    }
    const halfW = ruleset.arena.width / 2 - radius;
    const halfH = ruleset.arena.height / 2 - radius;
    const clamped = {
      x: clamp(point.x, -halfW, halfW),
      y: clamp(point.y, -halfH, halfH),
    };
    if (!hitsArenaOrObstacle(clamped, radius)) {
      return clamped;
    }
    const offsets = [
      { x: 0, y: 0 },
      { x: radius * 2, y: 0 },
      { x: -radius * 2, y: 0 },
      { x: 0, y: radius * 2 },
      { x: 0, y: -radius * 2 },
    ];
    for (const offset of offsets) {
      const candidate = {
        x: clamp(clamped.x + offset.x, -halfW, halfW),
        y: clamp(clamped.y + offset.y, -halfH, halfH),
      };
      if (!hitsArenaOrObstacle(candidate, radius)) {
        return candidate;
      }
    }
    return clamped;
  }

  function abilityById(abilityId: string | undefined): Ability | undefined {
    return abilityId ? ruleset?.abilities.find((ability) => ability.id === abilityId) : undefined;
  }

  function addPhysicsTrace(
    physicsKind: PhysicsTraceKind,
    result: MechanicTraceSnapshot['result'],
    source: RuntimePlayer | undefined,
    target: RuntimePlayer | undefined,
    ability: Ability | undefined,
  ): void {
    addMechanicTrace('physics', result, {
      event: 'onCast',
      sourceId: source?.spawn.playerId,
      targetId: target?.spawn.playerId,
      ability,
    }, {
      physicsKind,
    });
  }

  function initialResources(): Map<string, RuntimeResource> {
    const resources = new Map<string, RuntimeResource>();
    for (const resource of ruleset?.mechanics.resources ?? []) {
      resources.set(resource.id, {
        id: resource.id,
        name: resource.name,
        color: resource.color,
        value: resource.start,
        max: resource.max,
        regenPerTick: resource.regenPerTick,
      });
    }
    return resources;
  }

  function applyNamedStatus(player: RuntimePlayer, statusId: string, context: StatusContext = {}): void {
    const definition = ruleset?.mechanics.statuses.find((status) => status.id === statusId);
    if (!definition) {
      return;
    }
    applyRuntimeStatus(
      player,
      {
        id: definition.id,
        name: definition.name,
        color: definition.color,
        tags: definition.tags,
        durationTicks: context.durationTicks ?? definition.durationTicks,
        movementMultiplier: definition.movementMultiplier,
        damageDealtMultiplier: definition.damageDealtMultiplier,
        damageTakenMultiplier: definition.damageTakenMultiplier,
      },
      {
        ...context,
        stacks: context.stacks ?? 1,
      },
      definition,
    );
  }

  function applyDirectStatus(player: RuntimePlayer, status: DirectStatus, context: StatusContext = {}): void {
    applyRuntimeStatus(player, status, context);
  }

  function applyRuntimeStatus(player: RuntimePlayer, status: DirectStatus, context: StatusContext, definition?: StatusDefinition): void {
    if (!player.alive || !ruleset) {
      return;
    }
    const existing = player.statuses.get(status.id);
    const maxStacks = definition?.maxStacks ?? 1;
    const stackMode = definition?.stacking ?? 'refresh';
    const incomingStacks = clamp(Math.floor(context.stacks ?? 1), 1, maxStacks);
    const stacks =
      existing && stackMode === 'stack'
        ? clamp(existing.stacks + incomingStacks, 1, maxStacks)
        : existing
          ? clamp(Math.max(existing.stacks, incomingStacks), 1, maxStacks)
          : incomingStacks;
    const durationTicks = context.durationTicks ?? status.durationTicks;
    const nextStatus: RuntimeStatus = {
      id: status.id,
      name: status.name,
      color: status.color,
      tags: status.tags ?? [],
      durationTicks,
      untilTick: tick + durationTicks,
      appliedTick: tick,
      stacks,
      maxStacks,
      movementMultiplier:
        existing?.movementMultiplier !== undefined && status.movementMultiplier !== undefined
          ? Math.min(existing.movementMultiplier, status.movementMultiplier)
          : status.movementMultiplier ?? existing?.movementMultiplier,
      damageDealtMultiplier: status.damageDealtMultiplier ?? existing?.damageDealtMultiplier,
      damageTakenMultiplier: status.damageTakenMultiplier ?? existing?.damageTakenMultiplier,
      sourceId: context.source?.spawn.playerId ?? existing?.sourceId,
      sourceAbilityId: context.ability?.id ?? existing?.sourceAbilityId,
      periodic: definition?.periodic ?? existing?.periodic,
    };
    player.statuses.set(status.id, nextStatus);
    const pos = player.body.translation();
    addEffect('status', pos.x, pos.y, ruleset.player.radius * (2.1 + stacks * 0.28), status.color, 18);
    emitMechanicEvent({
      event: 'onStatusApplied',
      sourceId: nextStatus.sourceId,
      targetId: player.spawn.playerId,
      ability: context.ability,
      statusId: status.id,
      direction: context.direction,
    });
  }

  function removeStatus(player: RuntimePlayer, statusId: string): void {
    const removed = player.statuses.get(statusId);
    if (!removed) {
      return;
    }
    player.statuses.delete(statusId);
    const pos = player.body.translation();
    addEffect('status', pos.x, pos.y, (ruleset?.player.radius ?? 0.5) * 1.9, removed.color, 14);
  }

  function modifyResource(player: RuntimePlayer, resourceId: string, amount: number): void {
    if (!player.alive || !ruleset || amount === 0) {
      return;
    }
    const resource = player.resources.get(resourceId);
    if (!resource) {
      return;
    }
    const before = resource.value;
    resource.value = clamp(resource.value + amount, 0, resource.max);
    const changed = resource.value - before;
    if (Math.abs(changed) < 0.001) {
      return;
    }
    const pos = player.body.translation();
    addCombatText(pos.x, pos.y - ruleset.player.radius * 2.35, 'resource', changed, resource.color);
    addEffect('resource', pos.x, pos.y, ruleset.player.radius * 2.3, resource.color, 16);
  }

  function emitMechanicEvent(event: MechanicEvent): void {
    if (!ruleset) {
      return;
    }
    addMechanicTrace('event', 'queued', event);
    if (ruleset.mechanics.triggers.length === 0) {
      return;
    }
    mechanicEvents.push(event);
    if (!processingMechanics) {
      processMechanicEvents();
    }
  }

  function processMechanicEvents(): void {
    if (!ruleset) {
      return;
    }
    processingMechanics = true;
    let processed = 0;
    while (mechanicEvents.length > 0 && processed < MAX_MECHANIC_EVENTS_PER_TICK) {
      processed += 1;
      const event = mechanicEvents.shift();
      if (!event) {
        continue;
      }
      const source = event.sourceId ? players.get(event.sourceId) : undefined;
      const target = event.targetId ? players.get(event.targetId) : undefined;
      for (const trigger of ruleset.mechanics.triggers) {
        if (trigger.event !== event.event) {
          continue;
        }
        const failedCondition = firstFailedCondition(trigger.conditions ?? [], event, source, target);
        if (failedCondition) {
          addMechanicTrace('condition-failed', 'skipped', event, {
            triggerId: trigger.id,
            triggerName: trigger.name,
            conditionKind: failedCondition.kind,
          });
          continue;
        }
        addMechanicTrace('trigger', 'fired', event, {
          triggerId: trigger.id,
          triggerName: trigger.name,
        });
        for (const action of trigger.actions) {
          addMechanicTrace('action', 'applied', event, {
            triggerId: trigger.id,
            triggerName: trigger.name,
            actionKind: action.kind,
            statusId: 'statusId' in action ? action.statusId : event.statusId,
            resourceId: 'resourceId' in action ? action.resourceId : undefined,
            amount: 'amount' in action ? action.amount : undefined,
          });
          applyMechanicAction(action, event, source, target);
        }
      }
    }
    if (processed >= MAX_MECHANIC_EVENTS_PER_TICK) {
      mechanicEvents = [];
      addMechanicTrace('guard', 'blocked', {
        event: 'onCast',
      });
      ctx.notice('mechanics trigger loop guard cleared queued events');
    }
    processingMechanics = false;
  }

  function addMechanicTrace(
    kind: MechanicTraceKind,
    result: MechanicTraceSnapshot['result'],
    event: MechanicEvent,
    extra: Partial<Omit<MechanicTraceSnapshot, 'traceId' | 'tick' | 'kind' | 'result' | 'event'>> = {},
  ): void {
    const source = event.sourceId ? players.get(event.sourceId) : undefined;
    const target = event.targetId ? players.get(event.targetId) : undefined;
    mechanicTraces.push({
      traceId: `trace-${++traceIndex}`,
      tick,
      kind,
      event: event.event,
      result,
      sourceId: event.sourceId,
      sourceName: source?.spawn.displayName,
      targetId: event.targetId,
      targetName: target?.spawn.displayName,
      abilityId: event.ability?.id,
      abilityName: event.ability?.name,
      statusId: event.statusId,
      objectiveId: event.objectiveId,
      objectiveName: event.objectiveId ? objectives.get(event.objectiveId)?.definition.name : undefined,
      zoneId: event.zoneId,
      scoringTeamId: event.scoringTeamId,
      amount: event.amount,
      ...extra,
    });
    if (mechanicTraces.length > MAX_MECHANIC_TRACES) {
      mechanicTraces = mechanicTraces.slice(-MAX_MECHANIC_TRACES);
    }
  }

  function firstFailedCondition(
    conditions: MechanicCondition[],
    event: MechanicEvent,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer | undefined,
  ): MechanicCondition | undefined {
    for (const condition of conditions) {
      if (!conditionPasses(condition, event, source, target)) {
        return condition;
      }
    }
    return undefined;
  }

  function conditionPasses(condition: MechanicCondition, event: MechanicEvent, source: RuntimePlayer | undefined, target: RuntimePlayer | undefined): boolean {
    if (condition.kind === 'abilityTag') {
      return Boolean(event.ability?.tags?.includes(condition.tag));
    }
    if (condition.kind === 'slotUsed') {
      return event.slot === condition.slot;
    }
    if (condition.kind === 'objectiveId') {
      return event.objectiveId === condition.objectiveId;
    }
    if (condition.kind === 'scoringTeam') {
      return event.scoringTeamId === condition.teamId;
    }
    const player = playerForRef(condition.target, source, target);
    if (!player) {
      return false;
    }
    if (condition.kind === 'hasStatus') {
      return player.statuses.has(condition.statusId);
    }
    if (condition.kind === 'missingStatus') {
      return !player.statuses.has(condition.statusId);
    }
    if (condition.kind === 'hpBelow') {
      return player.hp / player.maxHp <= condition.ratio;
    }
    if (condition.kind === 'resourceAtLeast') {
      return (player.resources.get(condition.resourceId)?.value ?? 0) >= condition.amount;
    }
    return false;
  }

  function applyMechanicAction(
    action: MechanicAction,
    event: MechanicEvent,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer | undefined,
  ): void {
    const player = playerForRef(action.target, source, target);
    if (!player) {
      return;
    }
    const color = action.kind === 'knockback' || action.kind === 'slow' || action.kind === 'flashEffect' || action.kind === 'dealDamage' ? action.color : undefined;
    if (action.kind === 'applyStatus') {
      applyNamedStatus(player, action.statusId, {
        source,
        ability: event.ability,
        direction: event.direction,
        durationTicks: action.durationTicks,
        stacks: action.stacks,
      });
      return;
    }
    if (action.kind === 'removeStatus') {
      removeStatus(player, action.statusId);
      return;
    }
    if (action.kind === 'dealDamage') {
      damagePlayer(player, action.amount, {
        source,
        ability: event.ability,
        slot: event.slot,
        direction: directionForAction(undefined, event, source, target),
        color: color ?? '#ffd166',
      });
      return;
    }
    if (action.kind === 'heal') {
      healPlayer(player, action.amount);
      return;
    }
    if (action.kind === 'knockback') {
      knockbackPlayer(player, directionForAction(action.direction, event, source, target), action.force, color ?? event.ability?.color ?? '#f5f3ed');
      return;
    }
    if (action.kind === 'slow') {
      slowPlayer(player, action.multiplier, action.durationTicks, color ?? event.ability?.color ?? '#62d2ff');
      return;
    }
    if (action.kind === 'modifyResource') {
      modifyResource(player, action.resourceId, action.amount);
      return;
    }
    if (action.kind === 'flashEffect') {
      const pos = player.body.translation();
      addEffect('trigger', pos.x, pos.y, action.radius, color ?? event.ability?.color ?? '#f5f3ed', 18);
    }
  }

  function playerForRef(ref: MechanicPlayerRef, source: RuntimePlayer | undefined, target: RuntimePlayer | undefined): RuntimePlayer | undefined {
    return ref === 'source' ? source : target;
  }

  function directionForAction(
    direction: MechanicDirectionRef | undefined,
    event: MechanicEvent,
    source: RuntimePlayer | undefined,
    target: RuntimePlayer | undefined,
  ): Vec2 {
    if (direction === 'aim' && event.direction) {
      return event.direction;
    }
    if ((direction === 'sourceToTarget' || direction === undefined) && source && target) {
      const sourcePos = source.body.translation();
      const targetPos = target.body.translation();
      return normalized(targetPos.x - sourcePos.x, targetPos.y - sourcePos.y) ?? event.direction ?? { x: 1, y: 0 };
    }
    if (direction === 'targetToSource' && source && target) {
      const sourcePos = source.body.translation();
      const targetPos = target.body.translation();
      return normalized(sourcePos.x - targetPos.x, sourcePos.y - targetPos.y) ?? event.direction ?? { x: 1, y: 0 };
    }
    return event.direction ?? source?.facing ?? { x: 1, y: 0 };
  }

  function movePlayerSafely(player: RuntimePlayer, direction: Vec2, distance: number): number {
    if (!ruleset || !player.alive) {
      return 0;
    }
    const result = displacePlayer(player.body.translation(), direction, distance, ruleset);
    if (result.moved > 0) {
      player.body.setTranslation(result, true);
    }
    return result.moved;
  }

  function findProjectileHit(projectile: RuntimeProjectile, from: Vec2, to: Vec2): RuntimePlayer | undefined {
    const playerRadius = ruleset?.player.radius ?? 0.5;
    const owner = players.get(projectile.ownerId);
    const candidates = [];
    for (const player of players.values()) {
      if (player.spawn.playerId === projectile.ownerId || !player.alive || sameTeam(owner, player)) {
        continue;
      }
      const pos = player.body.translation();
      candidates.push({
        playerId: player.spawn.playerId,
        x: pos.x,
        y: pos.y,
        alive: player.alive,
        generation: player.generation,
      });
    }
    const hit = resolveCompensatedProjectileHit({
      from,
      to,
      projectileRadius: projectile.ability.radius,
      playerRadius,
      currentTick: tick,
      rewindTicks: projectile.rewindTicks,
      poseHistory,
      obstacles: ruleset?.obstacles ?? [],
      arena: ruleset?.arena,
      candidates,
    });
    return hit ? players.get(hit.playerId) : undefined;
  }

  function stepProjectileBodyHits(projectile: RuntimeProjectile, from: Vec2, to: Vec2): void {
    const direction = { x: projectile.dx, y: projectile.dy };
    for (const body of physicsBodies.values()) {
      if (projectile.hitBodies.has(body.bodyId) || isBodyDraggedByOwner(body.bodyId, projectile.ownerId)) {
        continue;
      }
      const pos = body.body.translation();
      if (distancePointToSegment({ x: pos.x, y: pos.y }, from, to) <= body.radius + projectile.ability.radius) {
        projectile.hitBodies.add(body.bodyId);
        strikePhysicsBody(body, projectile.ability, direction);
      }
    }
  }

  function stepMeleeBodyHits(melee: RuntimeMelee, ownerPos: Vec2, minDot: number): void {
    for (const body of physicsBodies.values()) {
      if (melee.hitBodies.has(body.bodyId) || isBodyDraggedByOwner(body.bodyId, melee.ownerId)) {
        continue;
      }
      const pos = body.body.translation();
      const dx = pos.x - ownerPos.x;
      const dy = pos.y - ownerPos.y;
      const reach = melee.ability.range + body.radius;
      const distanceSq = dx * dx + dy * dy;
      if (distanceSq > reach * reach) {
        continue;
      }
      const distance = Math.sqrt(distanceSq);
      const dot = distance > 0 ? (dx / distance) * melee.dx + (dy / distance) * melee.dy : 1;
      if (dot >= minDot) {
        melee.hitBodies.add(body.bodyId);
        const radial = normalized(dx, dy) ?? { x: melee.dx, y: melee.dy };
        const direction =
          melee.ability.arcDegrees >= 300
            ? radial
            : (normalized(radial.x + melee.dx, radial.y + melee.dy) ?? { x: melee.dx, y: melee.dy });
        strikePhysicsBody(body, melee.ability, direction);
      }
    }
  }

  function strikePhysicsBody(target: RuntimePhysicsBody, ability: Ability, direction: Vec2): void {
    const mass = Math.max(4, target.body.mass());
    const knockback = abilityKnockbackForce(ability);
    const impulse = 36 + ability.damage * 1.15 + knockback * 28;
    const launchSpeed = Math.min(26, impulse / mass);
    const currentVel = target.body.linvel();
    const nextVx = currentVel.x * 0.35 + direction.x * launchSpeed;
    const nextVy = currentVel.y * 0.35 + direction.y * launchSpeed;
    const nextSpeed = Math.hypot(nextVx, nextVy);
    const scale = nextSpeed > 28 ? 28 / nextSpeed : 1;
    target.body.wakeUp();
    target.body.setLinvel({ x: nextVx * scale, y: nextVy * scale }, true);
    const pos = target.body.translation();
    addImpact(pos.x, pos.y, Math.max(target.radius * 2.1, ability.radius * 2.4), ability.color);
  }

  function abilityKnockbackForce(ability: Ability): number {
    let total = 0;
    for (const effect of ability.effects ?? []) {
      if (effect.kind === 'knockback') {
        total += effect.force;
      }
    }
    return total;
  }

  function isBodyDraggedByOwner(bodyId: string, ownerId: string): boolean {
    for (const constraint of constraints.values()) {
      if (constraint.kind === 'drag' && constraint.anchorBodyId === bodyId && constraint.targetId === ownerId) {
        return true;
      }
    }
    return false;
  }

  function hitsArenaOrObstacle(point: Vec2, radius: number): boolean {
    return !ruleset || isArenaPositionBlocked(point, radius, ruleset);
  }

  function addImpact(x: number, y: number, radius: number, color: string): void {
    presentation.emit(tick + 1, 'impact', x, y);
    addEffect('impact', x, y, radius, color, 14);
  }

  function addEffect(kind: EffectSnapshot['kind'], x: number, y: number, radius: number, color: string, lifetimeTicks: number): void {
    effects.push({
      effectId: `${kind}-${++effectIndex}`,
      kind,
      x,
      y,
      radius,
      color,
      createdTick: tick,
      lifetimeTicks,
    });
  }

  function pruneEffects(): void {
    let w = 0;
    for (let i = 0; i < effects.length; i += 1) {
      const effect = effects[i];
      if (tick - effect.createdTick < effect.lifetimeTicks) {
        effects[w++] = effect;
      }
    }
    effects.length = w;
  }

  function addCombatText(x: number, y: number, kind: CombatTextSnapshot['kind'], amount: number, color: string): void {
    combatTexts.push({
      textId: `${kind}-${++combatTextIndex}`,
      kind,
      x,
      y,
      amount,
      color,
      createdTick: tick,
      lifetimeTicks: 28,
    });
  }

  function pruneCombatTexts(): void {
    let w = 0;
    for (let i = 0; i < combatTexts.length; i += 1) {
      const text = combatTexts[i];
      if (tick - text.createdTick < text.lifetimeTicks) {
        combatTexts[w++] = text;
      }
    }
    combatTexts.length = w;
  }

  function clearExpiredStatuses(player: RuntimePlayer): void {
    for (const status of Array.from(player.statuses.values())) {
      if (status.untilTick > tick) {
        continue;
      }
      player.statuses.delete(status.id);
      emitMechanicEvent({
        event: 'onStatusExpired',
        sourceId: status.sourceId,
        targetId: player.spawn.playerId,
        statusId: status.id,
      });
    }
  }

  function tickStatusPeriodics(player: RuntimePlayer): void {
    for (const status of player.statuses.values()) {
      if (!status.periodic || status.untilTick <= tick) {
        continue;
      }
      const elapsed = tick - status.appliedTick;
      if (elapsed <= 0 || elapsed % status.periodic.everyTicks !== 0) {
        continue;
      }
      const source = status.sourceId ? players.get(status.sourceId) : undefined;
      const event: MechanicEvent = {
        event: 'onStatusApplied',
        sourceId: status.sourceId,
        targetId: player.spawn.playerId,
        statusId: status.id,
      };
      for (const action of status.periodic.actions) {
        applyMechanicAction(action, event, source, player);
      }
    }
  }

  function regenerateResources(player: RuntimePlayer): void {
    for (const resource of player.resources.values()) {
      if (resource.regenPerTick === 0) {
        continue;
      }
      resource.value = clamp(resource.value + resource.regenPerTick, 0, resource.max);
    }
  }

  function activeMovementMultiplier(player: RuntimePlayer): number {
    return movementMultiplier(player.statuses.values(), tick);
  }

  function damageDealtMultiplier(player: RuntimePlayer | undefined): number {
    if (!player) {
      return 1;
    }
    let multiplier = 1;
    for (const status of player.statuses.values()) {
      if (status.untilTick > tick && status.damageDealtMultiplier !== undefined) {
        multiplier *= status.damageDealtMultiplier;
      }
    }
    return multiplier;
  }

  function damageTakenMultiplier(player: RuntimePlayer): number {
    let multiplier = 1;
    for (const status of player.statuses.values()) {
      if (status.untilTick > tick && status.damageTakenMultiplier !== undefined) {
        multiplier *= status.damageTakenMultiplier;
      }
    }
    return multiplier;
  }

  function updateMovementAndFacing(player: RuntimePlayer, speedMultiplier: number): void {
    if (!ruleset) return;
    const next = nextPlayerMovement({
      position: player.body.translation(), velocity: player.body.linvel(), facing: player.facing, jumpHeld: player.wasJumpPressed,
    }, player.input, ruleset, speedMultiplier);
    player.body.setLinvel(next.velocity, true);
    player.facing = next.facing;
    player.wasJumpPressed = next.jumpHeld;
  }

  function clampPlatformFallSpeeds(): void {
    if (!ruleset || ruleset.player.movement.mode !== 'platform') {
      return;
    }
    const maxFallSpeed = ruleset.player.movement.platform.maxFallSpeed;
    for (const player of players.values()) {
      if (!player.alive) {
        continue;
      }
      const velocity = player.body.linvel();
      if (velocity.y > maxFallSpeed) {
        player.body.setLinvel({ x: velocity.x, y: maxFallSpeed }, true);
      }
    }
  }

  function snapshotCombat(): NonNullable<EngineSnapshot['combat']> {
    const rewindTicks = Math.max(
      projectiles.reduce((max, shot) => Math.max(max, shot.rewindTicks), 0),
      melees.reduce((max, swing) => Math.max(max, swing.rewindTicks), 0),
    );
    return {
      rewind: rewindTicks > 0 ? { frames: poseHistory.framesSince(tick - Math.ceil(rewindTicks)) } : undefined,
      melees: melees.map(melee => ({
        effectId: melee.effectId, ownerId: melee.ownerId, abilityId: melee.ability.id,
        dx: melee.dx, dy: melee.dy, startedTick: melee.startedTick, rewindTicks: melee.rewindTicks,
        damage: melee.ability.damage, range: melee.ability.range, radius: melee.ability.radius,
        hitPlayers: [...melee.hitPlayers], hitBodies: [...melee.hitBodies],
      })),
    };
  }

  function readSnapshot(): EngineSnapshot {
    const activeRuleset = ruleset;
    if (!activeRuleset) {
      throw new Error('engine snapshot requested before init');
    }

    return {
      tick,
      nowMs: performance.now(),
      events: presentation.at(tick),
      rulesetId: activeRuleset.id,
      match: toMatchSnapshot(activeRuleset),
      objectives: Array.from(objectives.values()).map(toObjectiveSnapshot),
      projectiles: projectiles.map(toProjectileSnapshot),
      combat: snapshotCombat(),
      physicsBodies: Array.from(physicsBodies.values()).map(toPhysicsBodySnapshot),
      constraints: Array.from(constraints.values()).map(toConstraintSnapshot),
      effects: effects.map(toEffectSnapshot),
      combatTexts: combatTexts.map(toCombatTextSnapshot),
      mechanicTraces,
      aiTraces,
      players: Array.from(players.values()).map((player) => {
        const pos = player.body.translation();
        const vel = player.body.linvel();
        const aim = aimForPlayer(player);
        const abilityIds = abilityIdsForPlayer(player);
        return {
          playerId: player.spawn.playerId,
          peerId: player.spawn.peerId,
          generation: player.generation,
          displayName: player.spawn.displayName,
          x: pos.x,
          y: pos.y,
          vx: vel.x,
          vy: vel.y,
          hue: player.spawn.hue,
          hp: player.hp,
          maxHp: player.maxHp,
          alive: player.alive,
          respawnTick: player.respawnTick,
          slotCooldownTicks: abilityIds.map((abilityId) => Math.max(0, (player.cooldownUntil.get(abilityId) ?? 0) - tick)),
          lastUsedSlot: player.lastUsedSlot,
          aimDx: aim.x,
          aimDy: aim.y,
          facingDx: player.facing.x,
          facingDy: player.facing.y,
          role: player.spawn.role ?? 'player',
          team: player.team,
          status: toStatusSnapshot(player),
          statuses: toStatusSnapshots(player),
          resources: toResourceSnapshots(player),
          charging: player.charging ? toChargingSnapshot(player.charging) : undefined,
          lastInputSequence: player.input.sequence,
          jumpHeld: player.wasJumpPressed,
        };
      }),
    };
  }

  function toStatusSnapshot(player: RuntimePlayer): NonNullable<EngineSnapshot['players'][number]['status']> | undefined {
    const slow = strongestMovementSlow(player);
    if (!slow) {
      return undefined;
    }
    return {
      slowMultiplier: slow.movementMultiplier ?? 1,
      slowTicks: Math.max(0, slow.untilTick - tick),
      slowColor: slow.color,
    };
  }

  function toStatusSnapshots(player: RuntimePlayer): NonNullable<EngineSnapshot['players'][number]['statuses']> {
    return Array.from(player.statuses.values())
      .filter((status) => status.untilTick > tick)
      .map((status) => ({
        id: status.id,
        name: status.name,
        color: status.color,
        tags: status.tags,
        stacks: status.stacks,
        remainingTicks: Math.max(0, status.untilTick - tick),
        durationTicks: status.durationTicks,
        movementMultiplier: status.movementMultiplier,
        damageDealtMultiplier: status.damageDealtMultiplier,
        damageTakenMultiplier: status.damageTakenMultiplier,
      }));
  }

  function toResourceSnapshots(player: RuntimePlayer): NonNullable<EngineSnapshot['players'][number]['resources']> {
    return Array.from(player.resources.values()).map((resource) => ({
      id: resource.id,
      name: resource.name,
      color: resource.color,
      value: resource.value,
      max: resource.max,
    }));
  }

  function strongestMovementSlow(player: RuntimePlayer): RuntimeStatus | undefined {
    let slow: RuntimeStatus | undefined;
    for (const status of player.statuses.values()) {
      if (status.untilTick <= tick || status.movementMultiplier === undefined || status.movementMultiplier >= 1) {
        continue;
      }
      if (!slow || status.movementMultiplier < (slow.movementMultiplier ?? 1)) {
        slow = status;
      }
    }
    return slow;
  }

  function toChargingSnapshot(charge: RuntimeCharge): NonNullable<EngineSnapshot['players'][number]['charging']> {
    const maxTicks = charge.ability.charge?.maxTicks ?? 1;
    const ticks = chargeTicks(charge);
    return {
      slot: charge.slot,
      abilityId: charge.ability.id,
      chargeTicks: ticks,
      maxTicks,
      ratio: chargeRatio(ticks, maxTicks),
      aimDx: charge.aim.x,
      aimDy: charge.aim.y,
    };
  }

  function toProjectileSnapshot(projectile: RuntimeProjectile): ProjectileSnapshot {
    return {
      projectileId: projectile.projectileId,
      ownerId: projectile.ownerId,
      abilityId: projectile.ability.id,
      flight: {
        dx: projectile.dx, dy: projectile.dy, ageTicks: projectile.ageTicks, traveled: projectile.traveled,
        rewindTicks: projectile.rewindTicks, hitBodies: [...projectile.hitBodies],
        damage: projectile.ability.damage, range: projectile.ability.range,
      },
      x: projectile.x,
      y: projectile.y,
      radius: projectile.ability.radius,
      color: projectile.ability.color,
    };
  }

  function toMatchSnapshot(activeRuleset: Ruleset): EngineSnapshot['match'] {
    return {
      elapsedTicks: tick,
      remainingTicks: Math.max(0, activeRuleset.match.durationTicks - tick),
      durationTicks: activeRuleset.match.durationTicks,
      scoreLimit: activeRuleset.match.scoreLimit,
      finished: matchFinished,
      winnerTeamId,
      teams: activeRuleset.match.teams.map((team) => ({
        ...team,
        score: matchScores.get(team.id) ?? 0,
      })),
    };
  }

  function toObjectiveSnapshot(objective: RuntimeObjective): ObjectiveSnapshot {
    const definition = objective.definition;
    if (definition.kind === 'deathmatch') {
      return {
        objectiveId: definition.id,
        name: definition.name,
        kind: definition.kind,
        bodyId: undefined,
        x: 0,
        y: 0,
        vx: 0,
        vy: 0,
        radius: 0,
        color: '#000000',
        activeZoneId: undefined,
        lastScoredTeamId: objective.lastScoredTeamId,
        scoreCooldownTicks: 0,
        zones: [],
      };
    }
    if (definition.kind === 'kingZone') {
      const centerZone = definition.zones[0];
      return {
        objectiveId: definition.id,
        name: definition.name,
        kind: definition.kind,
        bodyId: undefined,
        x: centerZone?.x ?? 0,
        y: centerZone?.y ?? 0,
        vx: 0,
        vy: 0,
        radius: centerZone?.radius ?? 0,
        color: teamColor(objective.controllingTeamId ?? '', centerZone?.color) || '#f5f3ed',
        activeZoneId: undefined,
        lastScoredTeamId: objective.lastScoredTeamId,
        scoreCooldownTicks: 0,
        zones: definition.zones.map((zone) => ({
          zoneId: zone.id,
          team: objective.controllingTeamId ?? '',
          x: zone.x,
          y: zone.y,
          radius: zone.radius,
          points: definition.pointsPerSecond,
          color: teamColor(objective.controllingTeamId ?? '', zone.color) || '#f5f3ed',
        })),
        controllingTeamId: objective.controllingTeamId,
        contestProgress: objective.contestProgress ?? 0,
      };
    }
    const body = objective.bodyId ? physicsBodies.get(objective.bodyId) : undefined;
    const pos = body?.body.translation() ?? definition.spawn;
    const vel = body?.body.linvel() ?? { x: 0, y: 0 };
    return {
      objectiveId: definition.id,
      name: definition.name,
      kind: definition.kind,
      bodyId: body?.bodyId,
      x: pos.x,
      y: pos.y,
      vx: vel.x,
      vy: vel.y,
      radius: definition.body.radius,
      color: definition.body.color,
      activeZoneId: objective.activeZoneId,
      lastScoredTeamId: objective.lastScoredTeamId,
      scoreCooldownTicks: Math.max(0, objective.lastScoreTick + definition.scoreCooldownTicks - tick),
      zones: definition.scoreZones.map((zone) => ({
        zoneId: zone.id,
        team: zone.team,
        x: zone.x,
        y: zone.y,
        radius: zone.radius,
        points: zone.points,
        color: teamColor(zone.team, zone.color),
      })),
    };
  }

  function toPhysicsBodySnapshot(physicsBody: RuntimePhysicsBody): PhysicsBodySnapshot {
    const pos = physicsBody.body.translation();
    const vel = physicsBody.body.linvel();
    return {
      bodyId: physicsBody.bodyId,
      ownerId: physicsBody.ownerId,
      sourceAbilityId: physicsBody.sourceAbilityId,
      x: pos.x,
      y: pos.y,
      vx: vel.x,
      vy: vel.y,
      radius: physicsBody.radius,
      color: physicsBody.color,
      remainingTicks: physicsBody.expires ? Math.max(0, physicsBody.createdTick + physicsBody.lifetimeTicks - tick) : 999_999,
    };
  }

  function toConstraintSnapshot(constraint: RuntimeConstraint): ConstraintSnapshot {
    const anchor = constraintAnchorPosition(constraint) ?? players.get(constraint.targetId)?.body.translation() ?? { x: 0, y: 0 };
    return {
      constraintId: constraint.constraintId,
      kind: constraint.kind,
      targetId: constraint.targetId,
      ownerId: constraint.ownerId,
      sourceAbilityId: constraint.sourceAbilityId,
      anchorBodyId: constraint.anchorBodyId,
      anchorX: anchor.x,
      anchorY: anchor.y,
      length: constraint.length,
      color: constraint.color,
      remainingTicks: Math.max(0, constraint.createdTick + constraint.lifetimeTicks - tick),
    };
  }

  function toEffectSnapshot(effect: RuntimeEffect): EffectSnapshot {
    return {
      effectId: effect.effectId,
      kind: effect.kind,
      x: effect.x,
      y: effect.y,
      radius: effect.radius,
      color: effect.color,
      ageTicks: tick - effect.createdTick,
      lifetimeTicks: effect.lifetimeTicks,
    };
  }

  function toCombatTextSnapshot(text: RuntimeCombatText): CombatTextSnapshot {
    return {
      textId: text.textId,
      kind: text.kind,
      x: text.x,
      y: text.y,
      amount: text.amount,
      color: text.color,
      ageTicks: tick - text.createdTick,
      lifetimeTicks: text.lifetimeTicks,
    };
  }

  function neutralInput(): PlayerInput {
    return {
      sequence: 0,
      moveX: 0,
      moveY: 0,
      aimDx: 0,
      aimDy: 0,
      castSlots: [],
      slotPresses: [],
      slotReleases: [],
      sampledAtMs: performance.now(),
    };
  }

  function acceptPlayerInput(player: RuntimePlayer, input: PlayerInput): void {
    if (input.sequence <= player.lastHandledInputSequence) {
      return;
    }

    const currentUnhandled = player.input.sequence > player.lastHandledInputSequence;
    if (input.sequence < player.input.sequence) {
      if (currentUnhandled && hasInputEvents(input)) {
        player.input = mergeInputEvents(player.input, input);
      }
      return;
    }

    if (input.sequence === player.input.sequence) {
      player.input = mergeInputEvents(player.input, input);
      return;
    }

    player.input = currentUnhandled ? mergeInputEvents(input, player.input) : input;
  }

  function hasInputEvents(input: PlayerInput): boolean {
    return input.castSlots.length > 0 || input.slotPresses.length > 0 || input.slotReleases.length > 0;
  }

  function mergeInputEvents(base: PlayerInput, events: PlayerInput): PlayerInput {
    return {
      ...base,
      castSlots: mergeSlots(base.castSlots, events.castSlots),
      slotPresses: mergeSlots(base.slotPresses, events.slotPresses),
      slotReleases: mergeSlots(base.slotReleases, events.slotReleases),
    };
  }

  function mergeSlots(left: number[], right: number[]): number[] {
    return Array.from(new Set([...left, ...right])).sort((a, b) => a - b);
  }

  function updateChargeAim(player: RuntimePlayer): void {
    if (!player.charging) {
      return;
    }
    player.charging.aim = aimForAbility(player, player.charging.ability);
  }

  function chargeTicks(charge: RuntimeCharge): number {
    return Math.max(0, tick - charge.startedTick);
  }

  function aimForAbility(player: RuntimePlayer, ability: Ability): Vec2 {
    const baseAim = aimForPlayer(player);
    if (ability.targeting !== 'aim-assist') {
      return baseAim;
    }
    const target = findAimAssistTarget(player, ability, baseAim);
    if (!target) {
      return baseAim;
    }
    const origin = player.body.translation();
    const targetPos = target.body.translation();
    return normalized(targetPos.x - origin.x, targetPos.y - origin.y) ?? baseAim;
  }

  function findAimAssistTarget(owner: RuntimePlayer, ability: Ability, aim: Vec2): RuntimePlayer | undefined {
    const origin = owner.body.translation();
    const minDot = Math.cos((AIM_ASSIST_CONE_DEGREES * Math.PI) / 360);
    let best: { player: RuntimePlayer; distance: number } | undefined;
    for (const candidate of players.values()) {
      if (candidate.spawn.playerId === owner.spawn.playerId || !candidate.alive || sameTeam(owner, candidate)) {
        continue;
      }
      const pos = candidate.body.translation();
      const dx = pos.x - origin.x;
      const dy = pos.y - origin.y;
      const distance = Math.hypot(dx, dy);
      if (distance < 0.001 || distance > ability.range + (ruleset?.player.radius ?? 0.5)) {
        continue;
      }
      const dot = (dx / distance) * aim.x + (dy / distance) * aim.y;
      if (dot < minDot) {
        continue;
      }
      if (
        !best ||
        distance < best.distance ||
        (distance === best.distance && candidate.spawn.playerId < best.player.spawn.playerId)
      ) {
        best = { player: candidate, distance };
      }
    }
    return best?.player;
  }

  function aimForPlayer(player: RuntimePlayer): Vec2 {
    return ruleset ? playerAim(player.input, player.facing, ruleset.player) : player.facing;
  }

  function sameTeam(a: RuntimePlayer | undefined, b: RuntimePlayer | undefined): boolean {
    if (ruleset?.match.friendlyFire && (a?.spawn.role ?? 'player') === 'player' && (b?.spawn.role ?? 'player') === 'player') {
      return false;
    }
    return Boolean(a && b && a.team.length > 0 && a.team === b.team);
  }

  function stableSeed(value: string): number {
    let hash = 0;
    for (let i = 0; i < value.length; i += 1) {
      hash = (hash * 31 + value.charCodeAt(i)) >>> 0;
    }
    return hash % 10_000;
  }

  function normalized(x: number, y: number): Vec2 | undefined {
    const mag = Math.hypot(x, y);
    if (mag < 0.001) {
      return undefined;
    }
    return { x: x / mag, y: y / mag };
  }

  function distancePointToSegment(point: Vec2, a: Vec2, b: Vec2): number {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const apx = point.x - a.x;
    const apy = point.y - a.y;
    const lengthSq = abx * abx + aby * aby;
    const t = lengthSq > 0 ? clamp((apx * abx + apy * aby) / lengthSq, 0, 1) : 0;
    const x = a.x + abx * t;
    const y = a.y + aby * t;
    return Math.hypot(point.x - x, point.y - y);
  }

  function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
  }
}
