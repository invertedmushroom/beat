import type { CombatPoseFrame, RectObstacle, Ruleset } from './protocol';

export const POSE_HISTORY_CAPACITY = 64;
export const MAX_LAG_COMPENSATION_MS = 150;
export const DEFAULT_INTERP_BUFFER_TICKS = 2;

export type Vec2 = { x: number; y: number };

export type PlayerPoseSample = Readonly<{
  playerId: string;
  x: number;
  y: number;
  alive: boolean;
  generation: number;
}>;

export type RewoundPlayerPose = Readonly<{
  x: number;
  y: number;
  alive: boolean;
  generation: number;
}>;

type PoseHistoryFrame = {
  tick: number;
  poses: Map<string, PlayerPoseSample>;
};

export type CombatTargetCandidate = Readonly<{
  playerId: string;
  x: number;
  y: number;
  alive: boolean;
  generation: number;
}>;

export type CompensatedProjectileHit = Readonly<{
  playerId: string;
  x: number;
  y: number;
  rewound: boolean;
}>;

export type CompensatedMeleeHit = Readonly<{
  playerId: string;
  x: number;
  y: number;
  rewound: boolean;
}>;

/**
 * Compute bounded shooter lag-compensation window in milliseconds from host-measured RTT.
 * Local players and NPCs pass undefined RTT and receive 0 ms rewind.
 */
export function computeShooterRewindMs(
  rttMs: number | undefined,
  tickRate: number,
  interpBufferTicks = DEFAULT_INTERP_BUFFER_TICKS,
  maxRewindMs = MAX_LAG_COMPENSATION_MS,
): number {
  if (rttMs === undefined || !Number.isFinite(rttMs) || rttMs < 0 || !Number.isFinite(tickRate) || tickRate <= 0) {
    return 0;
  }
  const oneWayMs = rttMs / 2;
  const interpMs = (Math.max(0, interpBufferTicks) * 1_000) / tickRate;
  return Math.max(0, Math.min(maxRewindMs, oneWayMs + interpMs));
}

export function computeRewindTicks(
  rewindMs: number,
  tickRate: number,
  maxRewindMs = MAX_LAG_COMPENSATION_MS,
): number {
  if (!Number.isFinite(rewindMs) || rewindMs <= 0 || !Number.isFinite(tickRate) || tickRate <= 0) {
    return 0;
  }
  const clampedMs = Math.min(maxRewindMs, rewindMs);
  return (clampedMs / 1_000) * tickRate;
}

/**
 * Bounded 64-tick ring buffer of authoritative player poses with respawn-generation guards.
 */
export class PoseHistoryBuffer {
  private readonly frames: PoseHistoryFrame[] = [];

  constructor(private readonly capacity = POSE_HISTORY_CAPACITY) {}

  clear(): void {
    this.frames.length = 0;
  }

  framesSince(firstTick: number): CombatPoseFrame[] {
    return this.frames.filter(frame => frame.tick >= firstTick).map(frame => ({ tick: frame.tick, poses: [...frame.poses.values()] }));
  }

  size(): number {
    return this.frames.length;
  }

  record(tick: number, samples: Iterable<PlayerPoseSample>): void {
    const poses = new Map<string, PlayerPoseSample>();
    for (const sample of samples) {
      poses.set(sample.playerId, sample);
    }
    const last = this.frames[this.frames.length - 1];
    if (last && last.tick === tick) {
      last.poses = poses;
      return;
    }
    this.frames.push({ tick, poses });
    while (this.frames.length > this.capacity) {
      this.frames.shift();
    }
  }

  /**
   * Reconstruct a player's pose at fractional simulation tick `targetTick`.
   * Rejects dead targets, missing records, and any pose whose respawn generation
   * differs from `currentGeneration` (preventing cross-respawn interpolation or phantom hits).
   */
  samplePlayerPose(
    playerId: string,
    targetTick: number,
    currentGeneration: number,
    currentAlive: boolean,
  ): RewoundPlayerPose | undefined {
    if (!currentAlive || this.frames.length === 0 || !Number.isFinite(targetTick)) {
      return undefined;
    }
    const oldest = this.frames[0];
    const newest = this.frames[this.frames.length - 1];
    if (targetTick <= oldest.tick) {
      return validatedPose(oldest.poses.get(playerId), currentGeneration);
    }
    if (targetTick >= newest.tick) {
      return validatedPose(newest.poses.get(playerId), currentGeneration);
    }

    let frameA = oldest;
    let frameB = newest;
    for (let i = 1; i < this.frames.length; i++) {
      const candidate = this.frames[i];
      if (candidate.tick >= targetTick) {
        frameA = this.frames[i - 1];
        frameB = candidate;
        break;
      }
    }

    const poseB = validatedPose(frameB.poses.get(playerId), currentGeneration);
    if (frameB.tick === targetTick) return poseB;
    const poseA = validatedPose(frameA.poses.get(playerId), currentGeneration);
    if (!poseA || !poseB) {
      return undefined;
    }
    const span = frameB.tick - frameA.tick;
    const alpha = span > 0 ? Math.max(0, Math.min(1, (targetTick - frameA.tick) / span)) : 0;
    return {
      x: poseA.x + (poseB.x - poseA.x) * alpha,
      y: poseA.y + (poseB.y - poseA.y) * alpha,
      alive: true,
      generation: currentGeneration,
    };
  }
}

/**
 * Exact slab-method segment vs. static rectangular obstacle (and optional arena boundary) LOS test.
 */
export function hasClearLineOfSight(
  from: Vec2,
  to: Vec2,
  obstacles: readonly RectObstacle[],
  arena?: Ruleset['arena'],
  padding = 0,
): boolean {
  if (arena) {
    const halfW = arena.width / 2;
    const halfH = arena.height / 2;
    if (
      Math.abs(from.x) > halfW ||
      Math.abs(from.y) > halfH ||
      Math.abs(to.x) > halfW ||
      Math.abs(to.y) > halfH
    ) {
      return false;
    }
  }
  const pad = Math.max(0, padding);
  for (let i = 0; i < obstacles.length; i++) {
    const obs = obstacles[i];
    if (
      segmentIntersectsAabb(
        from,
        to,
        obs.x - obs.halfWidth - pad,
        obs.x + obs.halfWidth + pad,
        obs.y - obs.halfHeight - pad,
        obs.y + obs.halfHeight + pad,
      )
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Resolve a swept projectile segment against enemy poses, rewound by `rewindTicks`
 * when lag compensation is active. Picks the earliest hit along `from -> to` and
 * requires static obstacle LOS to prevent hits through cover.
 */
export function resolveCompensatedProjectileHit(params: {
  from: Vec2;
  to: Vec2;
  projectileRadius: number;
  playerRadius: number;
  currentTick: number;
  rewindTicks: number;
  poseHistory: PoseHistoryBuffer;
  obstacles: readonly RectObstacle[];
  arena?: Ruleset['arena'];
  candidates: Iterable<CombatTargetCandidate>;
}): CompensatedProjectileHit | undefined {
  const { from, to, projectileRadius, playerRadius, currentTick, rewindTicks, poseHistory, obstacles, arena, candidates } = params;
  const hitRadius = playerRadius + projectileRadius;
  const useRewind = rewindTicks > 0;
  const targetTick = currentTick - rewindTicks;

  let best: { hit: CompensatedProjectileHit; along: number } | undefined;

  for (const candidate of candidates) {
    if (!candidate.alive) continue;
    let pos: Vec2;
    if (useRewind) {
      const rewound = poseHistory.samplePlayerPose(candidate.playerId, targetTick, candidate.generation, candidate.alive);
      if (!rewound) continue;
      if (!hasClearLineOfSight(from, rewound, obstacles, arena)) continue;
      pos = rewound;
    } else {
      pos = candidate;
    }
    const proj = projectPointToSegment(pos, from, to);
    if (proj.distance <= hitRadius) {
      if (
        !best ||
        proj.t < best.along - 1e-9 ||
        (Math.abs(proj.t - best.along) <= 1e-9 && candidate.playerId < best.hit.playerId)
      ) {
        best = {
          along: proj.t,
          hit: {
            playerId: candidate.playerId,
            x: pos.x,
            y: pos.y,
            rewound: useRewind,
          },
        };
      }
    }
  }

  return best?.hit;
}

/**
 * Resolve melee arc hits against enemy poses, rewound by `rewindTicks` when active,
 * enforcing static obstacle LOS on compensated hits.
 */
export function resolveCompensatedMeleeHits(params: {
  ownerPos: Vec2;
  dir: Vec2;
  range: number;
  arcDegrees: number;
  playerRadius: number;
  currentTick: number;
  rewindTicks: number;
  poseHistory: PoseHistoryBuffer;
  obstacles: readonly RectObstacle[];
  arena?: Ruleset['arena'];
  candidates: Iterable<CombatTargetCandidate>;
}): CompensatedMeleeHit[] {
  const { ownerPos, dir, range, arcDegrees, playerRadius, currentTick, rewindTicks, poseHistory, obstacles, arena, candidates } = params;
  const reach = range + playerRadius;
  const reachSq = reach * reach;
  const minDot = Math.cos((arcDegrees * Math.PI) / 360);
  const useRewind = rewindTicks > 0;
  const targetTick = currentTick - rewindTicks;
  const hits: CompensatedMeleeHit[] = [];

  for (const candidate of candidates) {
    if (!candidate.alive) continue;
    let pos: Vec2;
    if (useRewind) {
      const rewound = poseHistory.samplePlayerPose(candidate.playerId, targetTick, candidate.generation, candidate.alive);
      if (!rewound) continue;
      pos = rewound;
    } else {
      pos = candidate;
    }
    const dx = pos.x - ownerPos.x;
    const dy = pos.y - ownerPos.y;
    const distanceSq = dx * dx + dy * dy;
    if (distanceSq > reachSq) continue;
    const dist = Math.sqrt(distanceSq);
    const dot = dist > 0 ? (dx / dist) * dir.x + (dy / dist) * dir.y : 1;
    if (dot < minDot) continue;
    if (useRewind && !hasClearLineOfSight(ownerPos, pos, obstacles, arena)) continue;
    hits.push({
      playerId: candidate.playerId,
      x: pos.x,
      y: pos.y,
      rewound: useRewind,
    });
  }

  return hits;
}

function validatedPose(sample: PlayerPoseSample | undefined, currentGeneration: number): RewoundPlayerPose | undefined {
  if (!sample || !sample.alive || sample.generation !== currentGeneration) {
    return undefined;
  }
  return {
    x: sample.x,
    y: sample.y,
    alive: true,
    generation: sample.generation,
  };
}

function segmentIntersectsAabb(
  from: Vec2,
  to: Vec2,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
): boolean {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  let tMin = 0;
  let tMax = 1;

  if (Math.abs(dx) < 1e-9) {
    if (from.x < minX || from.x > maxX) return false;
  } else {
    const inv = 1 / dx;
    let t1 = (minX - from.x) * inv;
    let t2 = (maxX - from.x) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return false;
  }

  if (Math.abs(dy) < 1e-9) {
    if (from.y < minY || from.y > maxY) return false;
  } else {
    const inv = 1 / dy;
    let t1 = (minY - from.y) * inv;
    let t2 = (maxY - from.y) * inv;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    tMin = Math.max(tMin, t1);
    tMax = Math.min(tMax, t2);
    if (tMin > tMax) return false;
  }

  return tMax >= tMin && tMax >= 0 && tMin <= 1;
}

function projectPointToSegment(point: Vec2, start: Vec2, end: Vec2): { distance: number; t: number } {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSq = dx * dx + dy * dy;
  if (lengthSq <= 0.000001) {
    return { distance: Math.hypot(point.x - start.x, point.y - start.y), t: 0 };
  }
  const t = Math.max(0, Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSq));
  const closestX = start.x + dx * t;
  const closestY = start.y + dy * t;
  return { distance: Math.hypot(point.x - closestX, point.y - closestY), t };
}
