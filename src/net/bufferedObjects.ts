import type { EngineSnapshot, ObjectiveSnapshot, PhysicsBodySnapshot } from '../engine/protocol';
import type { GameFrameSampling } from '../games/types';
import { ingestHistory, interpolateTimed, type Timed } from './snapshotHistory';

type MovingCircle = { x: number; y: number; vx: number; vy: number; radius: number };
type Position = { x: number; y: number };

/** Delayed authoritative motion. A score reset or a new scene starts a fresh history. */
export class BufferedObjects {
  private readonly bodyHistory = new Map<string, Array<Timed<PhysicsBodySnapshot>>>();
  private readonly objectiveHistory = new Map<string, Array<Timed<ObjectiveSnapshot>>>();

  constructor(private readonly tickRate: number, private readonly sampling?: GameFrameSampling,
    private readonly blocked?: (position: Position, radius: number) => boolean) {}

  body(body: PhysicsBodySnapshot, renderTick: number): PhysicsBodySnapshot {
    return this.interpolateCircle(body, this.bodyHistory.get(body.bodyId), renderTick);
  }

  objective(objective: ObjectiveSnapshot, renderTick: number): ObjectiveSnapshot {
    return this.interpolateCircle(objective, this.objectiveHistory.get(objective.objectiveId), renderTick);
  }

  sample(snapshot: EngineSnapshot, renderTick: number) {
    return {
      physicsBodies: snapshot.physicsBodies.map(body => this.body(body, renderTick)),
      objectives: snapshot.objectives.map(objective => this.objective(objective, renderTick)),
    };
  }

  observe(snapshot: EngineSnapshot, previousSnapshot?: EngineSnapshot): string[] {
    const resets: string[] = [];
    if (!previousSnapshot) {
      this.bodyHistory.clear();
      this.objectiveHistory.clear();
    }
    const elapsedTicks = snapshot.tick - (previousSnapshot?.tick ?? snapshot.tick);
    for (const objective of snapshot.objectives) {
      const previous = previousSnapshot?.objectives.find((entry) => entry.objectiveId === objective.objectiveId);
      if (!previous) continue;
      if (previous.bodyId !== objective.bodyId || this.sampling?.objectiveReset?.(previous, objective, elapsedTicks)) {
        resets.push(objective.objectiveId);
        this.objectiveHistory.delete(objective.objectiveId);
        if (previous.bodyId) this.bodyHistory.delete(previous.bodyId);
        if (objective.bodyId) this.bodyHistory.delete(objective.bodyId);
      }
    }
    ingestHistory(this.bodyHistory, snapshot.tick, snapshot.physicsBodies, (body) => body.bodyId);
    ingestHistory(this.objectiveHistory, snapshot.tick, snapshot.objectives, (objective) => objective.objectiveId);
    return resets;
  }

  private interpolateCircle<T extends MovingCircle>(current: T, history: Array<Timed<T>> | undefined, renderTick: number): T {
    if (!history?.length) return current;
    const result = interpolateTimed(history, renderTick, this.tickRate, (older, newer, t, extrapolateSeconds, spanSeconds = 0) => {
      // Dynamic contacts are authoritative. Hold at the newest anchor during a gap.
      if (extrapolateSeconds !== undefined) return newer;
      const point = {
        x: hermite(older.x, newer.x, older.vx, newer.vx, spanSeconds, t),
        y: hermite(older.y, newer.y, older.vy, newer.vy, spanSeconds, t),
      };
      const position = this.safeCirclePosition(point, older, newer, t);
      return { ...newer, ...position, vx: lerp(older.vx, newer.vx, t), vy: lerp(older.vy, newer.vy, t) };
    });
    // Keep lifetime and other gameplay fields at the latest authoritative state.
    return { ...current, x: result.value.x, y: result.value.y, vx: result.value.vx, vy: result.value.vy };
  }

  private safeCirclePosition(point: { x: number; y: number }, older: MovingCircle, newer: MovingCircle, t: number): { x: number; y: number } {
    if (!this.blocked?.(point, newer.radius)) return point;
    const linear = { x: lerp(older.x, newer.x, t), y: lerp(older.y, newer.y, t) };
    if (!this.blocked(linear, newer.radius)) return linear;
    return t < 0.5 ? { x: older.x, y: older.y } : { x: newer.x, y: newer.y };
  }
}

function hermite(start: number, end: number, startVelocity: number, endVelocity: number, seconds: number, t: number): number {
  const s2 = t * t, s3 = s2 * t;
  return (2 * s3 - 3 * s2 + 1) * start + (s3 - 2 * s2 + t) * startVelocity * seconds +
    (-2 * s3 + 3 * s2) * end + (s3 - s2) * endVelocity * seconds;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}
