import type { GameFrameSampling } from '../games/types';
import type { EngineSnapshot, PlayerSnapshot } from '../engine/protocol';

export function sameScene(a: EngineSnapshot, b: EngineSnapshot, game?: GameFrameSampling): boolean {
  return a.gameId === b.gameId && game?.sceneForSnapshot?.(a)?.id === game?.sceneForSnapshot?.(b)?.id;
}

/**
 * Lightweight "Fix Your Timestep" prev <-> curr snapshot interpolator for
 * locally-simulated modes (Solo, Host, Lab) where there is zero network jitter.
 * Adds exactly 1 simulation tick of deterministic visual delay so actors,
 * projectiles, physics bodies, ferries, spring presses, and particles glide at
 * native 60/120/144/165/240 Hz refresh rates without duplicate physics worlds.
 */
export class LocalSnapshotInterpolator {
  private prev?: EngineSnapshot;
  private curr?: EngineSnapshot;
  private currReceivedAtMs?: number;
  private lastVisualTick?: number;

  constructor(private readonly tickRate: number, private readonly game?: GameFrameSampling) {}

  push(snapshot: EngineSnapshot, nowMs = performance.now()): void {
    this.prev = this.curr && snapshot.tick === this.curr.tick + 1 && sameScene(this.curr, snapshot, this.game)
      ? this.curr : undefined;
    this.curr = snapshot;
    this.currReceivedAtMs = nowMs;
  }

  reset(): void {
    this.prev = undefined;
    this.curr = undefined;
    this.currReceivedAtMs = undefined;
    this.lastVisualTick = undefined;
  }

  visualTick(): number | undefined {
    return this.lastVisualTick;
  }

  sample(nowMs = performance.now()): EngineSnapshot | undefined {
    if (!this.curr) return undefined;
    if (!this.prev || this.currReceivedAtMs === undefined) {
      this.lastVisualTick = this.curr.tick;
      return this.curr;
    }
    const intervalMs = 1_000 / Math.max(1, this.tickRate);
    const alpha = clamp((nowMs - this.currReceivedAtMs) / intervalMs, 0, 1);
    this.lastVisualTick = this.prev.tick + alpha * (this.curr.tick - this.prev.tick);
    if (alpha >= 1) return this.curr;
    return interpolateSnapshots(this.curr, this.prev, 1 - alpha, this.game);
  }
}

/** Keep the base tick, roster and events. Only continuous fields move toward the other frame. */
export function interpolateSnapshots(base: EngineSnapshot, other: EngineSnapshot, t: number, game?: GameFrameSampling): EngineSnapshot {
  if (t === 0) return base;
  const baseIsOlder = base.tick <= other.tick;
  return {
    ...base,
    players: blendById(base.players, other.players, p => p.playerId, (p, q) => interpolatePlayer(p, q, t, baseIsOlder)),
    projectiles: blendById(base.projectiles, other.projectiles, p => p.projectileId, (p, q) => ({
      ...p, x: lerp(p.x, q.x, t), y: lerp(p.y, q.y, t),
    })),
    ...interpolateObjects(base, other, t, game),
    ...interpolatePresentation(base, other, t, game),
  };
}

export function interpolateObjects(base: EngineSnapshot, other: EngineSnapshot, t: number, game?: GameFrameSampling) {
  const resetBodies = new Set<string>();
  const objectives = blendById(base.objectives, other.objectives, o => o.objectiveId, (a, b) => {
    const [older, newer] = base.tick <= other.tick ? [a, b] : [b, a];
    if (older.kind !== newer.kind || older.bodyId !== newer.bodyId || game?.objectiveReset?.(older, newer, Math.abs(base.tick - other.tick))) {
      if (a.bodyId) resetBodies.add(a.bodyId);
      return a;
    }
    return interpolateMotion(a, b, t);
  });
  const physicsBodies = blendById(base.physicsBodies, other.physicsBodies, b => b.bodyId,
    (a, b) => resetBodies.has(a.bodyId) ? a : interpolateMotion(a, b, t));
  return { physicsBodies, objectives };
}

export function interpolatePresentation(base: EngineSnapshot, other: EngineSnapshot, t: number, game?: GameFrameSampling) {
  return {
    constraints: blendById(base.constraints, other.constraints, c => c.constraintId, (a, b) => ({
      ...a, anchorX: lerp(a.anchorX, b.anchorX, t), anchorY: lerp(a.anchorY, b.anchorY, t),
    })),
    effects: blendById(base.effects, other.effects, e => e.effectId, (a, b) => ({ ...a, ageTicks: lerp(a.ageTicks, b.ageTicks, t) })),
    combatTexts: blendById(base.combatTexts, other.combatTexts, c => c.textId, (a, b) => ({ ...a, ageTicks: lerp(a.ageTicks, b.ageTicks, t) })),
    gameState: game?.interpolateState?.(base.gameState, other.gameState, t) ?? base.gameState,
  };
}

function blendById<T>(base: T[], other: T[], id: (entry: T) => string, blend: (base: T, other: T) => T): T[] {
  if (!base.length || !other.length) return base;
  const byId = new Map(other.map(entry => [id(entry), entry]));
  return base.map(entry => {
    const match = byId.get(id(entry));
    return match === undefined ? entry : blend(entry, match);
  });
}

function interpolatePlayer(base: PlayerSnapshot, other: PlayerSnapshot, t: number, baseIsOlder: boolean): PlayerSnapshot {
  if (base.respawnTick !== other.respawnTick || base.alive !== other.alive) return base;
  // Always traverse a half-turn in the same chronological direction, including when sampling from the newest tick.
  const [a, b, weight] = baseIsOlder ? [base, other, t] as const : [other, base, 1 - t] as const;
  const facing = interpolateDirection(a.facingDx, a.facingDy, b.facingDx, b.facingDy, weight);
  const aim = interpolateDirection(a.aimDx, a.aimDy, b.aimDx, b.aimDy, weight);
  return { ...interpolateMotion(base, other, t), facingDx: facing.x, facingDy: facing.y, aimDx: aim.x, aimDy: aim.y };
}

function interpolateMotion<T extends { x: number; y: number; vx: number; vy: number }>(a: T, b: T, t: number): T {
  return { ...a, x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), vx: lerp(a.vx, b.vx, t), vy: lerp(a.vy, b.vy, t) };
}

/** Rotate on the shortest 2D arc; an exact half-turn consistently rotates positive. */
export function interpolateDirection(ax: number, ay: number, bx: number, by: number, alpha: number): { x: number; y: number } {
  const lengthA = Math.hypot(ax, ay), lengthB = Math.hypot(bx, by);
  if (lengthA < 0.000001) return lengthB < 0.000001 ? { x: ax, y: ay } : { x: bx / lengthB, y: by / lengthB };
  if (lengthB < 0.000001) return { x: ax / lengthA, y: ay / lengthA };
  ax /= lengthA; ay /= lengthA; bx /= lengthB; by /= lengthB;
  const cross = ax * by - ay * bx, dot = ax * bx + ay * by;
  const angle = (Math.abs(cross) < 1e-12 && dot < 0 ? Math.PI : Math.atan2(cross, dot)) * alpha;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  return { x: ax * cos - ay * sin, y: ax * sin + ay * cos };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
