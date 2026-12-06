import { BufferedObjects } from './bufferedObjects';
import type { EngineSnapshot, PlayerInput } from '../engine/protocol';
import type { ClientPredictor, GameClientModule, GameFrameSampling } from '../games/types';
import { sameScene, interpolatePresentation, interpolateDirection } from '../render/frameInterpolation';
import { interpolateTimed, ingestHistory, MAX_EXTRAPOLATION_SECONDS, trimHistory, type Timed } from './snapshotHistory';

export const REMOTE_BUFFER_TICKS = 2;
export const MAX_REMOTE_BUFFER_TICKS = 4.5;
export const MIN_CLOCK_DILATION = 0.98;
export const MAX_CLOCK_DILATION = 1.02;
const JITTER_DEADZONE_MS = 4;
const MAX_JITTER_DELTA_MS = 250;
const PI_KP = 0.12;
const PI_KI = 0.03;
const PI_INTEGRAL_CLAMP = 2;
export type AlignedPrediction = Readonly<{ tick: number; x: number; y: number }>;
type PlayerSnapshot = EngineSnapshot['players'][number];
type ProjectileSnapshot = EngineSnapshot['projectiles'][number];
export type SnapshotSmoothingStats = {
  predictionErrorEwma: number;
  predictionErrorMax: number;
  snapCorrections: number;
  pendingInputs: number;
  remoteExtrapolationEvents: number;
  remoteExtrapolationSeconds: number;
  snapshotGapEwma: number;
  snapshotGapMax: number;
  arrivalJitterMs: number;
  targetBufferTicks: number;
  clockDilation: number;
  relicRollbacks: number;
  relicSnapCorrections: number;
};

export class SnapshotSmoother {
  private latest?: EngineSnapshot;
  private previousAuthoritative?: EngineSnapshot;
  private latestReceivedAtMs?: number;
  private lastVisualTick?: number;
  private snapshotCount = 0;
  private arrivalJitterMs = 0;
  private renderTick?: number;
  private bufferErrorIntegral = 0;
  private clockDilation = 1;
  private readonly playerHistory = new Map<string, Array<Timed<PlayerSnapshot>>>();
  private readonly projectileHistory = new Map<string, Array<Timed<ProjectileSnapshot>>>();
  private readonly extrapolatingIds = new Set<string>();
  private lastRenderAtMs?: number;
  private remoteExtrapolationEvents = 0;
  private remoteExtrapolationSeconds = 0;
  private snapshotGapEwma = 0;
  private snapshotGapMax = 0;
  private pendingInputCount = 0;
  private readonly bufferedObjects: BufferedObjects;
  private predictor?: ClientPredictor;
  private destroyed = false;
  readonly ready: Promise<void>;

  constructor(
    private readonly tickRate: number,
    private localPlayerId?: string,
    private readonly game?: GameFrameSampling & Pick<GameClientModule, 'createClientPredictor'>,
  ) {
    this.bufferedObjects = new BufferedObjects(tickRate, game);
    this.ready = this.loadPredictor().catch((error: unknown) => console.warn('Client prediction unavailable', error));
  }

  private async loadPredictor(): Promise<void> {
    const created = this.game?.createClientPredictor?.();
    const predictor = created instanceof Promise ? await created : created;
    if (!predictor) return;
    if (this.destroyed) predictor.destroy();
    else {
      this.predictor = predictor;
      if (this.latest) predictor.observeSnapshot?.(this.latest, undefined, this.localPlayerId);
    }
    await predictor.ready;
  }

  destroy(): void {
    this.destroyed = true;
    this.predictor?.destroy();
    this.predictor = undefined;
  }

  setLocalPlayer(playerId: string | undefined): void {
    this.localPlayerId = playerId;
    this.predictor?.resetLocalPlayer?.();
  }

  latestAuthoritative(): EngineSnapshot | undefined {
    return this.latest;
  }

  pushAuthoritative(snapshot: EngineSnapshot, receivedAtMs = performance.now()): void {
    if (this.latest && snapshot.tick <= this.latest.tick) return;
    const previous = this.latest && sameScene(this.latest, snapshot, this.game) ? this.latest : undefined;
    if (this.latest && !previous) {
      this.playerHistory.clear();
      this.projectileHistory.clear();
      this.extrapolatingIds.clear();
      this.renderTick = undefined;
      this.predictor?.resetLocalPlayer?.();
    }
    this.predictor?.observeSnapshot?.(snapshot, previous, this.localPlayerId);
    if (!this.predictor?.sampleObjects) this.bufferedObjects.observe(snapshot, previous);
    if (this.latest) this.observeArrival(snapshot.tick - this.latest.tick, receivedAtMs);
    this.previousAuthoritative = previous && snapshot.tick === previous.tick + 1 ? previous : undefined;
    this.latest = snapshot;
    this.latestReceivedAtMs = receivedAtMs;
    this.snapshotCount += 1;
    this.ingestPlayers(snapshot);
    ingestHistory(this.projectileHistory, snapshot.tick, snapshot.projectiles, p => p.projectileId);
  }

  private observeArrival(tickDelta: number, receivedAtMs: number): void {
    const gap = tickDelta / this.tickRate;
    this.snapshotGapEwma = this.snapshotGapEwma * 0.9 + gap * 0.1;
    this.snapshotGapMax = Math.max(this.snapshotGapMax, gap);
    if (this.latestReceivedAtMs === undefined) return;
    const elapsedMs = receivedAtMs - this.latestReceivedAtMs;
    if (elapsedMs < 0 || elapsedMs > 1_000) return;
    const transitDeltaMs = Math.min(MAX_JITTER_DELTA_MS, Math.abs(elapsedMs - gap * 1_000));
    // RFC 3550 snapshot inter-arrival jitter EWMA.
    this.arrivalJitterMs += (transitDeltaMs - this.arrivalJitterMs) / 16;
  }

  predictionAtTick(tick: number): AlignedPrediction | undefined {
    const aligned = this.predictor?.diagnostics?.().aligned;
    return aligned?.tick === tick ? aligned : undefined;
  }

  render(nowMs: number, pendingInputs: readonly PlayerInput[] = []): EngineSnapshot | undefined {
    if (!this.latest) {
      return undefined;
    }

    const dt = this.lastRenderAtMs === undefined ? 0 : Math.max(0, Math.min(0.1, (nowMs - this.lastRenderAtMs) / 1000));
    this.lastRenderAtMs = nowMs;
    this.pendingInputCount = pendingInputs.length;

    const snapshot = { ...this.latest };
    const renderTick = this.advanceRenderTick(nowMs, dt);
    const localAlpha =
      this.previousAuthoritative && this.latestReceivedAtMs !== undefined
        ? clamp(((nowMs - this.latestReceivedAtMs) / 1_000) * this.tickRate, 0, 1)
        : 1;
    this.lastVisualTick = this.previousAuthoritative
      ? this.previousAuthoritative.tick + localAlpha * (this.latest.tick - this.previousAuthoritative.tick)
      : this.latest.tick;
    if (this.previousAuthoritative && localAlpha < 1) {
      Object.assign(snapshot, interpolatePresentation(snapshot, this.previousAuthoritative, 1 - localAlpha, this.game));
    }
    snapshot.players = snapshot.players.map(player => {
      if (player.playerId !== this.localPlayerId) return this.interpolatePlayer(player, renderTick, dt);
      const predicted = this.predictor?.predictLocalPlayer?.(player, pendingInputs, dt, this.latest!);
      return predicted ? { ...player, ...predicted } : player;
    });
    snapshot.projectiles = snapshot.projectiles.map(projectile => this.interpolateProjectile(projectile, renderTick, dt));
    const objects = this.predictor?.sampleObjects?.({
      authoritative: this.latest, players: snapshot.players, localPlayerId: this.localPlayerId,
      pendingInputs, dtSeconds: dt, renderTick,
    });
    return { ...snapshot, ...(objects ?? this.bufferedObjects.sample(this.latest, renderTick)) };
  }

  private targetBufferTicks(): number {
    if (this.snapshotCount < 3) return REMOTE_BUFFER_TICKS;
    const effectiveJitterMs = Math.max(0, this.arrivalJitterMs - JITTER_DEADZONE_MS);
    const jitterTicks = (2 * effectiveJitterMs * this.tickRate) / 1_000;
    return Math.min(MAX_REMOTE_BUFFER_TICKS, REMOTE_BUFFER_TICKS + jitterTicks);
  }

  private advanceRenderTick(nowMs: number, dt: number): number {
    const latest = this.latest!;
    const elapsedTicks = this.latestReceivedAtMs !== undefined
      ? Math.max(0, ((nowMs - this.latestReceivedAtMs) / 1_000) * this.tickRate)
      : 0;
    const targetTick = latest.tick + elapsedTicks - this.targetBufferTicks();
    if (this.renderTick === undefined) {
      this.renderTick = targetTick;
      this.clockDilation = 1;
      this.bufferErrorIntegral = 0;
      return this.renderTick;
    }
    const nominalAdvance = dt * this.tickRate;
    const errorTicks = targetTick - (this.renderTick + nominalAdvance);
    const snapThreshold = Math.max(6, this.tickRate * 0.25);
    if (Math.abs(errorTicks) > snapThreshold) {
      this.renderTick = targetTick;
      this.clockDilation = 1;
      this.bufferErrorIntegral = 0;
      return this.renderTick;
    }
    if (dt > 0) {
      this.bufferErrorIntegral = clamp(this.bufferErrorIntegral + errorTicks * dt, -PI_INTEGRAL_CLAMP, PI_INTEGRAL_CLAMP);
      this.clockDilation = clamp(1 + PI_KP * errorTicks + PI_KI * this.bufferErrorIntegral, MIN_CLOCK_DILATION, MAX_CLOCK_DILATION);
      this.renderTick += nominalAdvance * this.clockDilation;
    }
    return this.renderTick;
  }

  /** Continuous fractional visual tick between the previous and latest authoritative ticks. */
  visualTick(): number | undefined {
    return this.lastVisualTick;
  }

  /** Effective tick sampled for remote players on the latest render(), clamped to buffered history. */
  remoteRenderTick(): number | undefined {
    if (!this.latest || this.renderTick === undefined) return undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [playerId, history] of this.playerHistory) {
      if (playerId === this.localPlayerId || history.length <= 1) continue;
      if (history[0].tick < oldest) oldest = history[0].tick;
    }
    if (!Number.isFinite(oldest)) return this.latest.tick;
    const extrapolatesRemotes = Boolean(this.predictor?.predictRemotePlayer);
    const upper = extrapolatesRemotes
      ? this.latest.tick + MAX_EXTRAPOLATION_SECONDS * this.tickRate
      : this.latest.tick;
    return clamp(this.renderTick, oldest, upper);
  }

  stats(): SnapshotSmoothingStats {
    const prediction = this.predictor?.diagnostics?.();
    return {
      predictionErrorEwma: prediction?.errorEwma ?? 0,
      predictionErrorMax: prediction?.errorMax ?? 0,
      snapCorrections: prediction?.snapCorrections ?? 0,
      pendingInputs: this.pendingInputCount,
      remoteExtrapolationEvents: this.remoteExtrapolationEvents,
      remoteExtrapolationSeconds: this.remoteExtrapolationSeconds,
      snapshotGapEwma: this.snapshotGapEwma,
      snapshotGapMax: this.snapshotGapMax,
      arrivalJitterMs: this.arrivalJitterMs,
      targetBufferTicks: this.targetBufferTicks(),
      clockDilation: this.clockDilation,
      relicRollbacks: prediction?.objectRollbacks ?? 0,
      relicSnapCorrections: prediction?.objectSnapCorrections ?? 0,
    };
  }

  private ingestPlayers(snapshot: EngineSnapshot): void {
    const liveIds = new Set<string>();
    for (const player of snapshot.players) {
      liveIds.add(player.playerId);
      const history = this.playerHistory.get(player.playerId) ?? [];
      const previous = history.at(-1)?.value;
      if (previous?.respawnTick !== player.respawnTick || previous.alive !== player.alive) history.length = 0;
      if (history[history.length - 1]?.tick !== snapshot.tick) {
        history.push({ tick: snapshot.tick, value: { ...player } });
      }
      trimHistory(history);
      this.playerHistory.set(player.playerId, history);
    }
    for (const playerId of this.playerHistory.keys()) {
      if (!liveIds.has(playerId)) {
        this.playerHistory.delete(playerId);
      }
    }
  }

  private interpolatePlayer(player: PlayerSnapshot, renderTick: number, dt: number): PlayerSnapshot {
    const history = this.playerHistory.get(player.playerId);
    if (!history || history.length === 0) {
      return player;
    }
    const result = interpolateTimed(history, renderTick, this.tickRate, (older, newer, t, extrapolateSeconds) => {
      const facing = extrapolateSeconds === undefined
        ? interpolateDirection(older.facingDx, older.facingDy, newer.facingDx, newer.facingDy, t)
        : normalizeOr(newer.facingDx, newer.facingDy, { x: newer.facingDx, y: newer.facingDy });
      const isFacingAim = this.predictor?.aimFollowsFacing;
      const aim = isFacingAim
        ? facing
        : extrapolateSeconds === undefined
          ? interpolateDirection(older.aimDx, older.aimDy, newer.aimDx, newer.aimDy, t)
          : normalizeOr(newer.aimDx, newer.aimDy, { x: newer.aimDx, y: newer.aimDy });
      const predicted = extrapolateSeconds === undefined
        ? undefined
        : this.predictor?.predictRemotePlayer?.(newer, extrapolateSeconds);

      return {
        ...newer,
        x: extrapolateSeconds === undefined ? lerp(older.x, newer.x, t) : predicted?.x ?? newer.x,
        y: extrapolateSeconds === undefined ? lerp(older.y, newer.y, t) : predicted?.y ?? newer.y,
        vx: predicted?.vx ?? newer.vx,
        vy: predicted?.vy ?? newer.vy,
        aimDx: aim.x,
        aimDy: aim.y,
        facingDx: facing.x,
        facingDy: facing.y,
      };
    });
    this.noteExtrapolation(`player:${player.playerId}`, result.extrapolating, result.extrapolatedSeconds, dt);
    return result.value;
  }

  private interpolateProjectile(projectile: ProjectileSnapshot, renderTick: number, dt: number): ProjectileSnapshot {
    const history = this.projectileHistory.get(projectile.projectileId);
    if (!history || history.length === 0) {
      return projectile;
    }
    const result = interpolateTimed(history, renderTick, this.tickRate, (older, newer, t, extrapolateSeconds) => {
      if (extrapolateSeconds === undefined) {
        return {
          ...newer,
          x: lerp(older.x, newer.x, t),
          y: lerp(older.y, newer.y, t),
        };
      }
      const tickSeconds = Math.max(1 / this.tickRate, (newestTick(history) - olderTick(history)) / this.tickRate);
      return {
        ...newer,
        x: newer.x + ((newer.x - older.x) / tickSeconds) * extrapolateSeconds,
        y: newer.y + ((newer.y - older.y) / tickSeconds) * extrapolateSeconds,
      };
    });
    this.noteExtrapolation(`projectile:${projectile.projectileId}`, result.extrapolating, result.extrapolatedSeconds, dt);
    return result.value;
  }

  private noteExtrapolation(id: string, extrapolating: boolean, extrapolatedSeconds: number, dt: number): void {
    if (!extrapolating) {
      this.extrapolatingIds.delete(id);
      return;
    }
    if (!this.extrapolatingIds.has(id)) {
      this.remoteExtrapolationEvents += 1;
      this.extrapolatingIds.add(id);
    }
    this.remoteExtrapolationSeconds += dt > 0 ? Math.min(dt, extrapolatedSeconds) : extrapolatedSeconds;
  }
}

function newestTick<T>(history: Array<Timed<T>>): number {
  return history[history.length - 1]?.tick ?? 0;
}

function olderTick<T>(history: Array<Timed<T>>): number {
  return history[history.length - 2]?.tick ?? newestTick(history);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * Math.max(0, Math.min(1, t));
}

function normalized(x: number, y: number): { x: number; y: number } | undefined {
  const mag = Math.hypot(x, y);
  return mag > 0.001 ? { x: x / mag, y: y / mag } : undefined;
}

function normalizeOr(x: number, y: number, fallback: { x: number; y: number }): { x: number; y: number } {
  return normalized(x, y) ?? fallback;
}
