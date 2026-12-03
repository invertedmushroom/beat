import RAPIER from '@dimforge/rapier2d-compat';
import { canStartCharge } from '../engine/charge';
import { displacePlayer, isArenaPositionBlocked, movementMultiplier, nextPlayerMovement, playerAim } from '../engine/playerMovement';
import type { ObjectiveSnapshot, PlayerInput, PlayerSnapshot, RelicPushObjective, Ruleset } from '../engine/protocol';
import { initializeRapier } from '../engine/rapier';

export const MAX_RELIC_ROLLBACK_TICKS = 10;
export const RELIC_HISTORY_CAPACITY = 64;
export const RELIC_POS_DIVERGENCE_M = 0.04;
export const RELIC_VEL_DIVERGENCE_MPS = 0.2;
export const RELIC_SMOOTH_DECAY_RATE = 25; // 3.0 / 0.12 -> ~95% settled in 120 ms
export const RELIC_SNAP_DISTANCE_M = 2.4;

export type AuthoritativeRelicState = Readonly<{
  objectiveId: string;
  bodyId?: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  reset?: boolean;
}>;

export type PredictedRelicPose = Readonly<{
  objectiveId: string;
  bodyId?: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
}>;

export type RelicRollbackStats = Readonly<{
  rollbacks: number;
  snapCorrections: number;
  maxDivergenceMeters: number;
}>;

type RelicHistoryEntry = {
  tick: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
};

type RelicTrack = {
  definition: RelicPushObjective;
  body: RAPIER.RigidBody;
  bodyId?: string;
  history: RelicHistoryEntry[];
  visualOffset: { x: number; y: number };
  initialized: boolean;
};

/**
 * Isolated client Rapier2D world for bounded local prediction & rollback of
 * dynamic Relic Push bodies (1-3 dynamic balls + local player + static arena).
 */
export class RelicRollbackPredictor {
  private readonly world: RAPIER.World;
  private readonly playerBody: RAPIER.RigidBody;
  private readonly relics = new Map<string, RelicTrack>();
  private lastAuthTick = -1;
  private lastPredictedTick = -1;
  private lastReplayedSequence = -1;
  private rollbacks = 0;
  private snapCorrections = 0;
  private maxDivergenceMeters = 0;
  private destroyed = false;

  static async create(rules: Ruleset): Promise<RelicRollbackPredictor | undefined> {
    const relicDefs = rules.objectives.filter((o): o is RelicPushObjective => o.kind === 'relicPush');
    if (relicDefs.length === 0) return undefined;
    await initializeRapier();
    return new RelicRollbackPredictor(rules, relicDefs);
  }

  private constructor(private readonly rules: Ruleset, relicDefs: RelicPushObjective[]) {
    const gravity = rules.player.movement.mode === 'platform' ? rules.player.movement.platform.gravity : 0;
    this.world = new RAPIER.World({ x: 0, y: gravity });
    this.world.timestep = 1 / rules.tickRate;

    const halfW = rules.arena.width / 2;
    const halfH = rules.arena.height / 2;
    const wall = 0.55;
    for (const box of [
      { x: 0, y: -halfH - wall, halfWidth: halfW + wall, halfHeight: wall },
      { x: 0, y: halfH + wall, halfWidth: halfW + wall, halfHeight: wall },
      { x: -halfW - wall, y: 0, halfWidth: wall, halfHeight: halfH + wall },
      { x: halfW + wall, y: 0, halfWidth: wall, halfHeight: halfH + wall },
      ...rules.obstacles,
    ]) {
      this.world.createCollider(RAPIER.ColliderDesc.cuboid(box.halfWidth, box.halfHeight).setTranslation(box.x, box.y));
    }

    this.playerBody = this.world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setLinearDamping(rules.player.damping)
        .setAngularDamping(10)
        .setCcdEnabled(true)
        .lockRotations()
        .setCanSleep(false),
    );
    this.world.createCollider(
      RAPIER.ColliderDesc.ball(rules.player.radius).setFriction(0).setRestitution(0),
      this.playerBody,
    );

    for (const definition of relicDefs) {
      const spec = definition.body;
      const body = this.world.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(definition.spawn.x, definition.spawn.y)
          .setLinearDamping(spec.linearDamping)
          .setAngularDamping(spec.linearDamping)
          .setCcdEnabled(true)
          .setCanSleep(true),
      );
      this.world.createCollider(
        RAPIER.ColliderDesc.ball(spec.radius)
          .setMass(spec.mass)
          .setFriction(spec.friction)
          .setRestitution(spec.restitution),
        body,
      );
      this.relics.set(definition.id, {
        definition,
        body,
        history: [],
        visualOffset: { x: 0, y: 0 },
        initialized: false,
      });
    }
  }

  hasRelics(): boolean {
    return this.relics.size > 0;
  }

  reset(): void {
    this.lastAuthTick = -1;
    this.lastPredictedTick = -1;
    this.lastReplayedSequence = -1;
    for (const track of this.relics.values()) {
      track.initialized = false;
      track.bodyId = undefined;
      track.history.length = 0;
      track.visualOffset = { x: 0, y: 0 };
    }
  }

  /**
   * Reconcile against authoritative relic state at `authTick`, run bounded replay
   * (<= MAX_RELIC_ROLLBACK_TICKS) of unacknowledged local inputs when needed, and
   * advance per-relic exponential visual smoothing by `dtSeconds`.
   */
  predict(params: {
    authTick: number;
    localPlayer: PlayerSnapshot;
    authRelics: readonly AuthoritativeRelicState[];
    pendingInputs: readonly PlayerInput[];
    dtSeconds: number;
  }): Map<string, PredictedRelicPose> {
    const result = new Map<string, PredictedRelicPose>();
    if (this.destroyed || this.relics.size === 0) return result;

    const { authTick, localPlayer, authRelics, pendingInputs, dtSeconds } = params;
    const unacked = pendingInputs
      .filter((entry) => entry.sequence > localPlayer.lastInputSequence)
      .sort((a, b) => a.sequence - b.sequence)
      .slice(0, MAX_RELIC_ROLLBACK_TICKS);
    const newestSeq = unacked.length > 0 ? unacked[unacked.length - 1].sequence : localPlayer.lastInputSequence;
    const newAuthArrived = authTick > this.lastAuthTick;

    // 1. Evaluate reset / divergence per relic whenever a new authoritative tick arrives.
    let requiresRollback = false;
    const resetIds = new Set<string>();
    const prevVisualById = new Map<string, { x: number; y: number }>();

    for (const auth of authRelics) {
      const track = this.relics.get(auth.objectiveId);
      if (!track) continue;

      if (track.initialized) {
        const pos = track.body.translation();
        prevVisualById.set(auth.objectiveId, {
          x: pos.x + track.visualOffset.x,
          y: pos.y + track.visualOffset.y,
        });
      }

      const bodyChanged = Boolean(auth.bodyId && track.bodyId && auth.bodyId !== track.bodyId);
      if (!track.initialized || auth.reset || bodyChanged) {
        resetIds.add(auth.objectiveId);
        track.bodyId = auth.bodyId;
        track.history.length = 0;
        track.visualOffset = { x: 0, y: 0 };
        track.initialized = true;
        requiresRollback = true;
        continue;
      }

      if (auth.bodyId) track.bodyId = auth.bodyId;

      if (newAuthArrived) {
        const past = findHistoryAtTick(track.history, authTick);
        if (!past) {
          requiresRollback = true;
        } else {
          const posErr = Math.hypot(past.x - auth.x, past.y - auth.y);
          const velErr = Math.hypot(past.vx - auth.vx, past.vy - auth.vy);
          this.maxDivergenceMeters = Math.max(this.maxDivergenceMeters, posErr);
          if (posErr > RELIC_POS_DIVERGENCE_M || velErr > RELIC_VEL_DIVERGENCE_MPS) {
            requiresRollback = true;
          }
        }
      }
    }

    if (newAuthArrived) {
      this.lastAuthTick = authTick;
      // Prune validated history older than authTick.
      for (const track of this.relics.values()) {
        pruneHistoryBefore(track.history, authTick);
      }
    }

    // 2. Bounded rollback or fresh replay only when authoritative state diverged/reset or new inputs extend the tip.
    const predictionTick = authTick + unacked.length;
    const shouldReplay = requiresRollback || newestSeq !== this.lastReplayedSequence || predictionTick !== this.lastPredictedTick;
    if (shouldReplay) {
      const wasDivergentRollback = requiresRollback && resetIds.size === 0 && prevVisualById.size > 0;
      if (wasDivergentRollback) {
        this.rollbacks += 1;
      }

      this.restoreAuthoritativeWorld(localPlayer, authRelics, authTick);
      this.replayInputs(localPlayer, unacked, authTick);
      this.lastReplayedSequence = newestSeq;
      this.lastPredictedTick = predictionTick;

      // Accumulate visual residuals from the previously rendered visual position (avoiding snap on consecutive rollbacks).
      if (requiresRollback) {
        for (const auth of authRelics) {
          const track = this.relics.get(auth.objectiveId);
          if (!track || resetIds.has(auth.objectiveId)) continue;
          const prevVisual = prevVisualById.get(auth.objectiveId);
          if (!prevVisual) continue;
          const nextPos = track.body.translation();
          const errX = prevVisual.x - nextPos.x;
          const errY = prevVisual.y - nextPos.y;
          const errDist = Math.hypot(errX, errY);
          if (errDist > RELIC_SNAP_DISTANCE_M) {
            track.visualOffset = { x: 0, y: 0 };
            this.snapCorrections += 1;
          } else if (errDist <= 0.001) {
            track.visualOffset = { x: 0, y: 0 };
          } else {
            track.visualOffset = { x: errX, y: errY };
          }
        }
      }
    }

    // 3. Exponential visual error decay (independent of frame rate) + static geometry guard.
    const decay = dtSeconds > 0 ? Math.exp(-RELIC_SMOOTH_DECAY_RATE * dtSeconds) : 1;
    for (const auth of authRelics) {
      const track = this.relics.get(auth.objectiveId);
      if (!track || !track.initialized) continue;
      track.visualOffset.x *= decay;
      track.visualOffset.y *= decay;
      if (Math.hypot(track.visualOffset.x, track.visualOffset.y) <= 0.001) {
        track.visualOffset.x = 0;
        track.visualOffset.y = 0;
      }
      const physPos = track.body.translation();
      const physVel = track.body.linvel();
      let renderX = physPos.x + track.visualOffset.x;
      let renderY = physPos.y + track.visualOffset.y;
      if (
        (track.visualOffset.x !== 0 || track.visualOffset.y !== 0) &&
        isArenaPositionBlocked({ x: renderX, y: renderY }, track.definition.body.radius, this.rules)
      ) {
        track.visualOffset.x = 0;
        track.visualOffset.y = 0;
        renderX = physPos.x;
        renderY = physPos.y;
        this.snapCorrections += 1;
      }
      result.set(auth.objectiveId, {
        objectiveId: auth.objectiveId,
        bodyId: track.bodyId,
        x: renderX,
        y: renderY,
        vx: physVel.x,
        vy: physVel.y,
      });
    }

    return result;
  }

  stats(): RelicRollbackStats {
    return {
      rollbacks: this.rollbacks,
      snapCorrections: this.snapCorrections,
      maxDivergenceMeters: this.maxDivergenceMeters,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.relics.clear();
    this.world.free();
  }

  private restoreAuthoritativeWorld(
    localPlayer: PlayerSnapshot,
    authRelics: readonly AuthoritativeRelicState[],
    authTick: number,
  ): void {
    this.playerBody.setEnabled(localPlayer.alive);
    this.playerBody.setTranslation({ x: localPlayer.x, y: localPlayer.y }, true);
    this.playerBody.setLinvel({ x: localPlayer.vx, y: localPlayer.vy }, true);
    this.playerBody.resetForces(true);
    this.playerBody.resetTorques(true);

    for (const auth of authRelics) {
      const track = this.relics.get(auth.objectiveId);
      if (!track) continue;
      track.body.setTranslation({ x: auth.x, y: auth.y }, true);
      track.body.setLinvel({ x: auth.vx, y: auth.vy }, true);
      track.body.setAngvel(0, true);
      track.body.resetForces(true);
      track.body.resetTorques(true);
      track.history.length = 0;
      recordRelicHistory(track.history, {
        tick: authTick,
        x: auth.x,
        y: auth.y,
        vx: auth.vx,
        vy: auth.vy,
      });
    }
  }

  private replayInputs(localPlayer: PlayerSnapshot, inputs: readonly PlayerInput[], authTick: number): void {
    if (inputs.length === 0) return;
    const dt = 1 / this.rules.tickRate;
    this.world.timestep = dt;

    let facing = normalizeOr(localPlayer.facingDx, localPlayer.facingDy, { x: 1, y: 0 });
    let aim = normalizeOr(localPlayer.aimDx, localPlayer.aimDy, facing);
    let jumpHeld = localPlayer.jumpHeld ?? false;

    const abilities = this.rules.loadout.abilityIds.map((id) => this.rules.abilities.find((a) => a.id === id));
    const cooldowns = new Map<string, number>();
    abilities.forEach((ability, slot) => {
      if (ability) cooldowns.set(ability.id, Math.max(cooldowns.get(ability.id) ?? 0, localPlayer.slotCooldownTicks[slot] ?? 0));
    });
    const statuses = localPlayer.statuses.map((s) => ({ movementMultiplier: s.movementMultiplier, untilTick: s.remainingTicks }));
    if (localPlayer.status) {
      statuses.push({ movementMultiplier: localPlayer.status.slowMultiplier, untilTick: localPlayer.status.slowTicks });
    }
    const chargedAbility = localPlayer.charging && this.rules.abilities.find((a) => a.id === localPlayer.charging!.abilityId);
    let charging = chargedAbility?.charge && localPlayer.charging
      ? { ability: chargedAbility, slot: localPlayer.charging.slot, startedStep: -localPlayer.charging.chargeTicks }
      : undefined;

    const applyDash = (ability: NonNullable<typeof abilities[number]>) => {
      if (ability.targeting !== 'free-aim' || !localPlayer.alive) return;
      for (const effect of ability.effects ?? []) {
        if (effect.kind !== 'selfDash') continue;
        const pos = this.playerBody.translation();
        const displaced = displacePlayer({ x: pos.x, y: pos.y }, aim, effect.distance, this.rules);
        this.playerBody.setTranslation({ x: displaced.x, y: displaced.y }, true);
      }
    };

    for (let step = 0; step < inputs.length; step++) {
      const input = inputs[step];
      if (localPlayer.alive) {
        for (const slot of input.slotPresses) {
          const ability = abilities[slot];
          if (canStartCharge(ability, Boolean(charging), (cooldowns.get(ability?.id ?? '') ?? 0) - step)) {
            charging = { ability, slot, startedStep: step };
          }
        }
        const pos = this.playerBody.translation();
        const vel = this.playerBody.linvel();
        const next = nextPlayerMovement(
          { position: { x: pos.x, y: pos.y }, velocity: { x: vel.x, y: vel.y }, facing, jumpHeld },
          input,
          this.rules,
          movementMultiplier(statuses, step) * (charging?.ability.charge?.moveSpeedMultiplier ?? 1),
        );
        facing = next.facing;
        aim = playerAim(input, facing, this.rules.player);
        jumpHeld = next.jumpHeld;

        for (const slot of input.castSlots) {
          const ability = abilities[slot];
          if (ability && !ability.charge && (cooldowns.get(ability.id) ?? 0) <= step) {
            cooldowns.set(ability.id, step + ability.cooldownTicks);
            applyDash(ability);
          }
        }
        if (
          charging &&
          (input.slotReleases.includes(charging.slot) ||
            (charging.ability.charge!.autoRelease && step - charging.startedStep >= charging.ability.charge!.maxTicks))
        ) {
          cooldowns.set(charging.ability.id, step + charging.ability.cooldownTicks);
          applyDash(charging.ability);
          charging = undefined;
        }
        this.playerBody.setLinvel(next.velocity, true);
      }

      this.world.step();

      if (localPlayer.alive && this.rules.player.movement.mode === 'platform') {
        const vel = this.playerBody.linvel();
        this.playerBody.setLinvel({ x: vel.x, y: Math.min(vel.y, this.rules.player.movement.platform.maxFallSpeed) }, true);
      }

      const simTick = authTick + step + 1;
      for (const track of this.relics.values()) {
        if (!track.initialized) continue;
        const p = track.body.translation();
        const v = track.body.linvel();
        recordRelicHistory(track.history, { tick: simTick, x: p.x, y: p.y, vx: v.x, vy: v.y });
      }
    }
  }
}

export function extractAuthoritativeRelics(
  objectives: readonly ObjectiveSnapshot[],
  resetObjectiveIds: ReadonlySet<string>,
): AuthoritativeRelicState[] {
  const result: AuthoritativeRelicState[] = [];
  for (const objective of objectives) {
    if (objective.kind !== 'relicPush') continue;
    result.push({
      objectiveId: objective.objectiveId,
      bodyId: objective.bodyId,
      x: objective.x,
      y: objective.y,
      vx: objective.vx,
      vy: objective.vy,
      reset: resetObjectiveIds.has(objective.objectiveId),
    });
  }
  return result;
}

function findHistoryAtTick(history: readonly RelicHistoryEntry[], tick: number): RelicHistoryEntry | undefined {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].tick === tick) return history[i];
    if (history[i].tick < tick) return undefined;
  }
  return undefined;
}

function recordRelicHistory(history: RelicHistoryEntry[], entry: RelicHistoryEntry): void {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].tick === entry.tick) {
      history[i] = entry;
      return;
    }
    if (history[i].tick < entry.tick) {
      history.splice(i + 1, 0, entry);
      while (history.length > RELIC_HISTORY_CAPACITY) history.shift();
      return;
    }
  }
  history.unshift(entry);
  while (history.length > RELIC_HISTORY_CAPACITY) history.shift();
}

function pruneHistoryBefore(history: RelicHistoryEntry[], minTick: number): void {
  let drop = 0;
  while (drop < history.length && history[drop].tick < minTick) drop++;
  if (drop > 0) history.splice(0, drop);
}

function normalizeOr(x: number, y: number, fallback: { x: number; y: number }): { x: number; y: number } {
  const mag = Math.hypot(x, y);
  return mag > 0.001 ? { x: x / mag, y: y / mag } : fallback;
}
