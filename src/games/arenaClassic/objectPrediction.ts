import type { EngineSnapshot, PlayerSnapshot, Ruleset } from '../../engine/protocol';
import { isArenaPositionBlocked } from '../../engine/playerMovement';
import { BufferedObjects } from '../../net/bufferedObjects';
import type { GameFrameSampling, ObjectPredictionFrame } from '../types';
import type { RelicRollbackPredictor, AuthoritativeRelicState } from './relicRollback';

type ObjectiveSnapshot = EngineSnapshot['objectives'][number];
type MovingCircle = { x: number; y: number; vx: number; vy: number; radius: number };

// The render clock comes from the network. Wall geometry, goal resets and contact rollback belong to Arena.
export class ArenaObjectPrediction {
  private readonly buffered: BufferedObjects;
  private readonly pendingRelicResetIds = new Set<string>();

  constructor(private readonly ruleset: Ruleset, sampling: GameFrameSampling) {
    this.buffered = new BufferedObjects(ruleset.tickRate, sampling, (point, radius) => isArenaPositionBlocked(point, radius, ruleset));
  }

  resetLocalPlayer(): void {
    this.pendingRelicResetIds.clear();
  }

  sample(frame: ObjectPredictionFrame, relicRollback?: RelicRollbackPredictor) {
    const snapshot = frame.authoritative;
    const localAuthPlayer = frame.localPlayerId
      ? snapshot.players.find((entry) => entry.playerId === frame.localPlayerId)
      : undefined;
    const predictedRelics = this.predictRelics(frame, localAuthPlayer, relicRollback);
    const predictedRelicsByBodyId = new Map<string, { x: number; y: number; vx: number; vy: number }>();
    for (const pose of predictedRelics?.values() ?? []) {
      if (pose.bodyId) predictedRelicsByBodyId.set(pose.bodyId, pose);
    }

    const physicsBodies = snapshot.physicsBodies.map((body) => {
      const predicted = predictedRelicsByBodyId.get(body.bodyId);
      if (predicted && this.inLocalContactRange(body, localAuthPlayer, frame.players)) {
        return { ...body, x: predicted.x, y: predicted.y, vx: predicted.vx, vy: predicted.vy };
      }
      return this.buffered.body(body, frame.renderTick);
    });
    const bodies = new Map(physicsBodies.map((body) => [body.bodyId, body]));
    const objectives = snapshot.objectives.map((objective) => {
      if (objective.kind !== 'relicPush') return objective;
      const body = objective.bodyId ? bodies.get(objective.bodyId) : undefined;
      const position = body ?? predictedRelics?.get(objective.objectiveId) ?? this.buffered.objective(objective, frame.renderTick);
      return { ...objective, x: position.x, y: position.y, vx: position.vx, vy: position.vy };
    });
    return { physicsBodies, objectives };
  }

  private predictRelics(frame: ObjectPredictionFrame, local: PlayerSnapshot | undefined, rollback?: RelicRollbackPredictor) {
    if (!local || !rollback?.hasRelics()) return undefined;
    const { authoritative, pendingInputs, dtSeconds } = frame;
    const predicted = rollback.predict({
      authTick: authoritative.tick, localPlayer: local,
      authRelics: extractAuthoritativeRelics(authoritative.objectives, this.pendingRelicResetIds),
      pendingInputs, dtSeconds,
    });
    this.pendingRelicResetIds.clear();
    return predicted;
  }

  observe(snapshot: EngineSnapshot, previousSnapshot?: EngineSnapshot): void {
    for (const id of this.buffered.observe(snapshot, previousSnapshot)) this.pendingRelicResetIds.add(id);
  }

  private inLocalContactRange(body: MovingCircle, local: PlayerSnapshot | undefined, players: readonly PlayerSnapshot[]): boolean {
    if (!local?.alive) return false;
    const tip = players.find(p => p.playerId === local.playerId) ?? local;
    const dx = tip.x - local.x, dy = tip.y - local.y;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq ? Math.max(0, Math.min(1, ((body.x - local.x) * dx + (body.y - local.y) * dy) / lengthSq)) : 0;
    const reach = body.radius + this.ruleset.player.radius + this.ruleset.player.speed / this.ruleset.tickRate;
    return Math.hypot(body.x - local.x - dx * t, body.y - local.y - dy * t) <= reach;
  }

}

function extractAuthoritativeRelics(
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
