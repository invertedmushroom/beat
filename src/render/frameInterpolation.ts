import type { EngineSnapshot, ObjectiveSnapshot, PlayerSnapshot } from '../engine/protocol';

export interface InterpolatedFrame {
  readonly snapshot: EngineSnapshot;
  readonly visualTick: number;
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

  constructor(private readonly tickRate: number) {}

  push(snapshot: EngineSnapshot, nowMs = performance.now()): void {
    const prevLevel = readLevelId(this.curr);
    const nextLevel = readLevelId(snapshot);
    const continuous =
      this.curr !== undefined &&
      snapshot.tick === this.curr.tick + 1 &&
      snapshot.gameId === this.curr.gameId &&
      prevLevel === nextLevel;

    if (continuous) {
      this.prev = this.curr;
    } else {
      this.prev = undefined;
    }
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
    return interpolateSnapshots(this.prev, this.curr, alpha);
  }
}

/** Interpolate gameState.presses `{ [id]: { y, vy } }` between two snapshots when present. */
export function interpolateGameStatePresses(
  prevState: Record<string, unknown> | undefined,
  currState: Record<string, unknown> | undefined,
  alpha: number,
): Record<string, unknown> | undefined {
  if (!currState || !prevState || alpha >= 1) return currState;
  const prevPresses = prevState.presses;
  const currPresses = currState.presses;
  if (!isRecord(prevPresses) || !isRecord(currPresses)) return currState;

  let changed = false;
  const nextPresses: Record<string, unknown> = {};
  for (const [id, currMotion] of Object.entries(currPresses)) {
    const prevMotion = prevPresses[id];
    if (
      isRecord(currMotion) &&
      isRecord(prevMotion) &&
      typeof currMotion.y === 'number' &&
      typeof prevMotion.y === 'number' &&
      typeof currMotion.vy === 'number' &&
      typeof prevMotion.vy === 'number'
    ) {
      nextPresses[id] = {
        ...currMotion,
        y: lerp(prevMotion.y, currMotion.y, alpha),
        vy: lerp(prevMotion.vy, currMotion.vy, alpha),
      };
      changed = true;
    } else {
      nextPresses[id] = currMotion;
    }
  }
  return changed ? { ...currState, presses: nextPresses } : currState;
}

export function interpolateSnapshots(prev: EngineSnapshot, curr: EngineSnapshot, alpha: number): EngineSnapshot {
  const prevPlayers = new Map(prev.players.map((p) => [p.playerId, p]));
  const prevProjectiles = new Map(prev.projectiles.map((p) => [p.projectileId, p]));
  const prevBodies = new Map(prev.physicsBodies.map((b) => [b.bodyId, b]));
  const prevObjectives = new Map(prev.objectives.map((o) => [o.objectiveId, o]));
  const prevConstraints = new Map(prev.constraints.map((c) => [c.constraintId, c]));
  const prevEffects = new Map(prev.effects.map((e) => [e.effectId, e]));
  const prevTexts = new Map(prev.combatTexts.map((t) => [t.textId, t]));

  const players = curr.players.map((currPlayer) => interpolatePlayer(prevPlayers.get(currPlayer.playerId), currPlayer, alpha));
  const projectiles = curr.projectiles.map((currProj) => {
    const prevProj = prevProjectiles.get(currProj.projectileId);
    if (!prevProj) return currProj;
    return { ...currProj, x: lerp(prevProj.x, currProj.x, alpha), y: lerp(prevProj.y, currProj.y, alpha) };
  });
  const physicsBodies = curr.physicsBodies.map((currBody) => {
    const prevBody = prevBodies.get(currBody.bodyId);
    if (!prevBody) return currBody;
    return {
      ...currBody,
      x: lerp(prevBody.x, currBody.x, alpha),
      y: lerp(prevBody.y, currBody.y, alpha),
      vx: lerp(prevBody.vx, currBody.vx, alpha),
      vy: lerp(prevBody.vy, currBody.vy, alpha),
    };
  });
  const objectives = curr.objectives.map((currObj) => interpolateObjective(prevObjectives.get(currObj.objectiveId), currObj, alpha));
  const constraints = curr.constraints.map((currCon) => {
    const prevCon = prevConstraints.get(currCon.constraintId);
    if (!prevCon) return currCon;
    return {
      ...currCon,
      anchorX: lerp(prevCon.anchorX, currCon.anchorX, alpha),
      anchorY: lerp(prevCon.anchorY, currCon.anchorY, alpha),
    };
  });
  const effects = curr.effects.map((currFx) => {
    const prevFx = prevEffects.get(currFx.effectId);
    if (!prevFx) return currFx;
    return { ...currFx, ageTicks: lerp(prevFx.ageTicks, currFx.ageTicks, alpha) };
  });
  const combatTexts = curr.combatTexts.map((currTxt) => {
    const prevTxt = prevTexts.get(currTxt.textId);
    if (!prevTxt) return currTxt;
    return { ...currTxt, ageTicks: lerp(prevTxt.ageTicks, currTxt.ageTicks, alpha) };
  });
  const gameState = interpolateGameStatePresses(prev.gameState, curr.gameState, alpha);

  return {
    ...curr,
    players,
    projectiles,
    physicsBodies,
    objectives,
    constraints,
    effects,
    combatTexts,
    ...(gameState !== undefined ? { gameState } : {}),
  };
}

function interpolatePlayer(prev: PlayerSnapshot | undefined, curr: PlayerSnapshot, alpha: number): PlayerSnapshot {
  // Snap without streaking on spawn, death/respawn, hazard reset, or level transition.
  if (!prev || prev.respawnTick !== curr.respawnTick || prev.alive !== curr.alive) {
    return curr;
  }
  const facing = lerpDirection(prev.facingDx, prev.facingDy, curr.facingDx, curr.facingDy, alpha);
  const aim = lerpDirection(prev.aimDx, prev.aimDy, curr.aimDx, curr.aimDy, alpha);
  return {
    ...curr,
    x: lerp(prev.x, curr.x, alpha),
    y: lerp(prev.y, curr.y, alpha),
    vx: lerp(prev.vx, curr.vx, alpha),
    vy: lerp(prev.vy, curr.vy, alpha),
    facingDx: facing.x,
    facingDy: facing.y,
    aimDx: aim.x,
    aimDy: aim.y,
  };
}

function interpolateObjective(prev: ObjectiveSnapshot | undefined, curr: ObjectiveSnapshot, alpha: number): ObjectiveSnapshot {
  if (!prev || curr.kind !== 'relicPush' || prev.bodyId !== curr.bodyId || curr.scoreCooldownTicks > prev.scoreCooldownTicks) {
    return curr;
  }
  return {
    ...curr,
    x: lerp(prev.x, curr.x, alpha),
    y: lerp(prev.y, curr.y, alpha),
    vx: lerp(prev.vx, curr.vx, alpha),
    vy: lerp(prev.vy, curr.vy, alpha),
  };
}

function lerpDirection(ax: number, ay: number, bx: number, by: number, t: number): { x: number; y: number } {
  const x = lerp(ax, bx, t);
  const y = lerp(ay, by, t);
  const len = Math.hypot(x, y);
  return len > 1e-4 ? { x: x / len, y: y / len } : { x: bx, y: by };
}

function readLevelId(snapshot: EngineSnapshot | undefined): unknown {
  return snapshot?.gameState?.levelId;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
