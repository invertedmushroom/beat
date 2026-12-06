import type { EngineSnapshot, PlayerInput, PlayerSnapshot, Ruleset } from '../../engine/protocol';
import { isArenaPositionBlocked } from '../../engine/playerMovement';
import type { ClientPredictor, GameFrameSampling, ObjectPredictionFrame } from '../types';
import type { CollisionPrediction } from './collisionPrediction';
import { ArenaObjectPrediction } from './objectPrediction';
import { replayPendingInputs } from './inputPrediction';
import type { RelicRollbackPredictor } from './relicRollback';

const LOCAL_RECONCILE_RATE = 9;
const MAX_PREDICTION_HISTORY = 128;

export class ArenaClientPredictor implements ClientPredictor {
  readonly ready: Promise<void>;
  readonly aimFollowsFacing: boolean;
  private destroyed = false;
  private collisionPrediction?: CollisionPrediction;
  predictRemotePlayer?: ClientPredictor['predictRemotePlayer'];
  private relicRollback?: RelicRollbackPredictor;
  private readonly objects: ArenaObjectPrediction;
  private readonly thresholds: { zero: number; soft: number; hard: number };
  private readonly predictionHistory = new Map<number, { x: number; y: number; sequence: number; respawnTick: number }>();
  private alignedPrediction?: { tick: number; x: number; y: number };
  private correctionOffset = { x: 0, y: 0 };
  private correctionRate = LOCAL_RECONCILE_RATE;
  private predictionErrorEwma = 0;
  private predictionErrorMax = 0;
  private snapCorrections = 0;

  constructor(private readonly ruleset: Ruleset, sampling: GameFrameSampling) {
    this.aimFollowsFacing = ruleset.player.aim.mode === 'facing';
    this.objects = new ArenaObjectPrediction(ruleset, sampling);
    this.thresholds = {
      zero: Math.max(0.001, Math.hypot(ruleset.arena.width, ruleset.arena.height) * 2 / 65535),
      soft: Math.max(0.15, ruleset.player.radius * 0.5),
      hard: Math.max(2.4, ruleset.player.radius * 5),
    };
    this.ready = Promise.all([
      import('./collisionPrediction').then(({ CollisionPrediction }) => CollisionPrediction.create(ruleset)).then(world => {
        if (this.destroyed) world.destroy();
        else {
          this.collisionPrediction = world;
          this.predictRemotePlayer = world.predict.bind(world);
        }
      }),
      import('./relicRollback').then(({ RelicRollbackPredictor }) => RelicRollbackPredictor.create(ruleset)).then(world => {
        if (this.destroyed) world?.destroy();
        else this.relicRollback = world;
      }),
    ]).then(() => undefined);
  }

  sampleObjects(frame: ObjectPredictionFrame) {
    return this.objects.sample(frame, this.relicRollback);
  }

  observeSnapshot(snapshot: EngineSnapshot, previous: EngineSnapshot | undefined, localPlayerId?: string): void {
    this.objects.observe(snapshot, previous);
    const player = snapshot.players.find((entry) => entry.playerId === localPlayerId);
    const previousPlayer = previous?.players.find((entry) => entry.playerId === localPlayerId);
    const sameLife = player?.alive && previousPlayer?.alive && player.respawnTick === previousPlayer.respawnTick;
    const predicted = this.predictionHistory.get(snapshot.tick);
    this.alignedPrediction = undefined;
    if (sameLife && predicted?.sequence === player.lastInputSequence && predicted.respawnTick === player.respawnTick) {
      this.reconcile(snapshot.tick, predicted, player);
    } else {
      // Coalesced inputs, missed predictions, and life changes have no matching
      // timeline. Accept the new anchor without manufacturing an error sample.
      this.correctionOffset = { x: 0, y: 0 };
    }
    if (!sameLife) this.predictionHistory.clear();
    for (const tick of this.predictionHistory.keys()) if (tick <= snapshot.tick) this.predictionHistory.delete(tick);
  }

  private reconcile(tick: number, predicted: { x: number; y: number }, player: PlayerSnapshot): void {
    this.alignedPrediction = { tick: tick, x: predicted.x, y: predicted.y };
    const error = Math.hypot(predicted.x - player.x, predicted.y - player.y);
    this.predictionErrorEwma = this.predictionErrorEwma * 0.9 + error * 0.1;
    this.predictionErrorMax = Math.max(this.predictionErrorMax, error);
    const { zero, soft, hard } = this.thresholds;
    if (error > zero) {
      this.correctionOffset.x += predicted.x - player.x;
      this.correctionOffset.y += predicted.y - player.y;
    }
    const offset = Math.hypot(this.correctionOffset.x, this.correctionOffset.y);
    if (error >= hard || offset >= hard) {
      this.correctionOffset = { x: 0, y: 0 };
      this.snapCorrections++;
    }
    this.correctionRate = LOCAL_RECONCILE_RATE + 15 * Math.max(0, Math.min(1, (offset - soft) / (hard - soft)));
  }

  resetLocalPlayer(): void {
    this.predictionHistory.clear();
    this.alignedPrediction = undefined;
    this.correctionOffset = { x: 0, y: 0 };
    this.relicRollback?.reset();
    this.objects.resetLocalPlayer();
  }

  diagnostics() {
    const relic = this.relicRollback?.stats();
    return { errorEwma: this.predictionErrorEwma, errorMax: this.predictionErrorMax, snapCorrections: this.snapCorrections,
      objectRollbacks: relic?.rollbacks ?? 0, objectSnapCorrections: relic?.snapCorrections ?? 0, aligned: this.alignedPrediction };
  }

  destroy(): void {
    this.destroyed = true;
    this.collisionPrediction?.destroy();
    this.relicRollback?.destroy();
  }

  predictLocalPlayer(player: PlayerSnapshot, pendingInputs: readonly PlayerInput[], dt: number, snapshot: EngineSnapshot): PlayerSnapshot {
    const target = replayPendingInputs(player, pendingInputs, this.ruleset, this.collisionPrediction?.stepLocal, (step) => {
      const tick = snapshot.tick + step.steps;
      this.predictionHistory.set(tick, { x: step.x, y: step.y, sequence: step.sequence, respawnTick: player.respawnTick });
      while (this.predictionHistory.size > MAX_PREDICTION_HISTORY) this.predictionHistory.delete(this.predictionHistory.keys().next().value!);
    });
    const decay = Math.exp(-this.correctionRate * dt);
    this.correctionOffset.x *= decay; this.correctionOffset.y *= decay;
    if (Math.hypot(this.correctionOffset.x, this.correctionOffset.y) <= this.thresholds.zero) this.correctionOffset = { x: 0, y: 0 };
    let next = { x: target.x + this.correctionOffset.x, y: target.y + this.correctionOffset.y };
    if ((this.correctionOffset.x !== 0 || this.correctionOffset.y !== 0) && isArenaPositionBlocked(next, this.ruleset.player.radius, this.ruleset)) {
      this.correctionOffset = { x: 0, y: 0 };
      next = target;
      this.snapCorrections++;
    }

    return {
      ...player, ...target, ...next,
    };
  }
}
