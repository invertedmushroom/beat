import type { EngineSnapshot, Ruleset } from '../engine/protocol';
import { createArenaClassicClientModule } from '../games/arenaClassic/render';
import type { GameClientModule } from '../games/types';
import {
  computeLookAheadTarget,
  createCameraState,
  stepCameraFollow,
  viewportToWorld,
  worldToViewport,
  type CameraState,
  type GameCameraSpec,
  type Vec2,
  type WorldBounds,
} from './camera';

export type PickedActor = {
  id: string;
  role: EngineSnapshot['players'][number]['role'];
  x: number;
  y: number;
  distance: number;
};

/**
 * Game-agnostic Viewport & Camera Host.
 * Manages DPR sizing, rAF scheduling, smooth scrolling camera, coordinate projection,
 * and delegates world-layer rendering to the active `GameClientModule`.
 */
export class CanvasRenderer {
  private readonly ctx: CanvasRenderingContext2D;
  private snapshot?: EngineSnapshot;
  private ruleset?: Ruleset;
  private gameModule?: GameClientModule;
  private frame?: number;
  private localPlayerId?: string;
  private emptyMessage = 'No room active';
  private snapshotProvider?: () => EngineSnapshot | undefined;
  private renderTickProvider?: () => number | undefined;
  private visualTickProvider?: () => number | undefined;
  private cameraZoom = 1;
  private cameraSpec: GameCameraSpec = { mode: 'fit-world' };
  private cameraFollowPos?: Vec2;
  private sceneId?: string;
  private lastDrawAtMs?: number;
  private holdFrameUntil = 0;
  private pendingHoldMs = 0;
  private aimGhost?: Vec2;
  private predictionGhost?: { playerId: string; x: number; y: number };

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new Error('2d canvas unavailable');
    }
    this.ctx = context;
    this.resize();
    window.addEventListener('resize', this.resize);
  }

  /** Attach a pluggable GameClientModule (sets active renderer, bounds, and default camera spec). */
  setGameModule(module: GameClientModule | undefined, ruleset?: Ruleset): void {
    this.pendingHoldMs = 0;
    this.holdFrameUntil = 0;
    this.gameModule = module;
    this.ruleset = ruleset;
    this.cameraSpec = module ? { ...module.camera } : { mode: 'fit-world' };
    this.cameraFollowPos = undefined;
    this.lastDrawAtMs = undefined;
    if (!module) {
      this.snapshot = undefined;
      this.predictionGhost = undefined;
    }
  }

  /** Convenience helper for Arena Classic: wraps Ruleset behind the Arena Classic GameClientModule. */
  setRuleset(ruleset: Ruleset | undefined): void {
    this.setGameModule(ruleset ? createArenaClassicClientModule(ruleset) : undefined, ruleset);
  }

  setLocalPlayer(playerId: string | undefined): void {
    this.localPlayerId = playerId;
    this.cameraFollowPos = undefined;
  }

  setCameraSpec(spec: GameCameraSpec | undefined): void {
    this.cameraSpec = spec ? { ...spec } : { mode: 'fit-world' };
    this.cameraFollowPos = undefined;
    this.lastDrawAtMs = undefined;
  }

  setEmptyMessage(message: string): void {
    this.emptyMessage = message;
  }

  setSnapshotProvider(
    provider: (() => EngineSnapshot | undefined) | undefined,
    renderTickProvider?: () => number | undefined,
    visualTickProvider?: () => number | undefined,
  ): void {
    this.snapshotProvider = provider;
    this.renderTickProvider = provider ? renderTickProvider : undefined;
    this.visualTickProvider = provider ? visualTickProvider : undefined;
  }

  /**
   * Sets a transient world-space aim preview marker (e.g. pen hover).
   * Pass `undefined` to clear. Rendered on top of the snapshot but below HUD.
   */
  setAimGhost(point: Vec2 | undefined): void {
    this.aimGhost = point ? { x: point.x, y: point.y } : undefined;
  }

  setPredictionGhost(ghost: { playerId: string; x: number; y: number } | undefined): void {
    this.predictionGhost = ghost;
  }

  resizeNow(): void {
    this.resize();
  }

  worldToClient(x: number, y: number): { x: number; y: number } | undefined {
    const camera = this.cameraForCurrentViewport();
    if (!camera) {
      return undefined;
    }
    const rect = this.canvas.getBoundingClientRect();
    const point = worldToViewport(camera, x, y);
    return {
      x: rect.left + point.x,
      y: rect.top + point.y,
    };
  }

  clientToWorld(clientX: number, clientY: number): Vec2 | undefined {
    const camera = this.cameraForCurrentViewport();
    if (!camera) {
      return undefined;
    }
    const rect = this.canvas.getBoundingClientRect();
    return viewportToWorld(camera, clientX - rect.left, clientY - rect.top);
  }

  setCameraZoom(zoom: number): void {
    this.cameraZoom = Math.max(0.1, Math.min(8, zoom));
  }

  pickActorAtClient(clientX: number, clientY: number): PickedActor | undefined {
    const world = this.clientToWorld(clientX, clientY);
    const snapshot = this.snapshot;
    if (!world || !snapshot || !this.gameModule) {
      return undefined;
    }
    const pickRadius = this.gameModule.pickRadius ?? (this.ruleset ? this.ruleset.player.radius * 1.35 : 0.7);
    let picked: PickedActor | undefined;
    for (const player of snapshot.players) {
      const distance = Math.hypot(player.x - world.x, player.y - world.y);
      if (distance <= pickRadius && (!picked || distance < picked.distance)) {
        picked = {
          id: player.playerId,
          role: player.role,
          x: player.x,
          y: player.y,
          distance,
        };
      }
    }
    return picked;
  }

  update(snapshot: EngineSnapshot): void {
    this.snapshot = snapshot;
  }

  triggerHitStop(durationMs: number): void {
    if (!Number.isFinite(durationMs) || performance.now() < this.holdFrameUntil) return;
    this.pendingHoldMs = Math.max(this.pendingHoldMs, Math.min(60, durationMs));
  }

  start(): void {
    const loop = () => {
      this.draw();
      this.frame = requestAnimationFrame(loop);
    };
    loop();
  }

  destroy(): void {
    if (this.frame !== undefined) {
      cancelAnimationFrame(this.frame);
    }
    window.removeEventListener('resize', this.resize);
  }

  private readonly resize = (): void => {
    const rect = this.canvas.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    this.canvas.width = Math.max(1, Math.floor(rect.width * scale));
    this.canvas.height = Math.max(1, Math.floor(rect.height * scale));
    this.ctx.setTransform(scale, 0, 0, scale, 0, 0);
  };

  private draw(): void {
    const providedSnapshot = this.snapshotProvider?.();
    if (providedSnapshot) {
      this.snapshot = providedSnapshot;
    }

    const nowMs = performance.now();
    if (nowMs < this.holdFrameUntil) return;
    this.holdFrameUntil = nowMs + this.pendingHoldMs;
    this.pendingHoldMs = 0;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    this.ctx.clearRect(0, 0, width, height);
    this.ctx.fillStyle = '#141414';
    this.ctx.fillRect(0, 0, width, height);

    if (!this.gameModule) {
      this.drawCentered(this.emptyMessage);
      return;
    }

    const dtSeconds = this.lastDrawAtMs === undefined ? 0 : Math.max(0, Math.min(0.1, (nowMs - this.lastDrawAtMs) / 1_000));
    this.lastDrawAtMs = nowMs;
    const camera = this.cameraForFrame(width, height, dtSeconds);

    this.gameModule.render(this.ctx, camera, this.snapshot, {
      localPlayerId: this.localPlayerId,
      ruleset: this.ruleset,
      aimGhost: this.aimGhost,
      predictionGhost: this.predictionGhost,
      renderTick: this.renderTickProvider?.(),
      visualTick: this.visualTickProvider?.(),
    });

    this.ctx.font = '12px ui-monospace, monospace';
    this.ctx.textAlign = 'left';
    this.ctx.fillStyle = '#b9b4a8';
    this.ctx.fillText(`tick ${this.snapshot?.tick ?? 0}`, 16, height - 18);
  }

  private worldBounds(): WorldBounds | undefined {
    const scene = this.snapshot && this.gameModule?.sceneForSnapshot?.(this.snapshot);
    if (scene?.id !== this.sceneId) {
      this.cameraFollowPos = undefined;
      this.sceneId = scene?.id;
    }
    return scene?.worldBounds ?? this.gameModule?.worldBounds ?? (this.ruleset ? this.ruleset.arena : undefined);
  }

  private cameraForCurrentViewport(): CameraState | undefined {
    const bounds = this.worldBounds();
    if (!bounds) {
      return undefined;
    }
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (width <= 0 || height <= 0) {
      return undefined;
    }
    const target = this.cameraSpec.mode === 'follow-local' ? (this.cameraFollowPos ?? this.desiredCameraTarget()) : this.cameraTarget();
    return createCameraState(bounds, width, height, target, this.cameraZoom, this.cameraSpec);
  }

  private cameraForFrame(width: number, height: number, dtSeconds: number): CameraState {
    const bounds = this.worldBounds();
    if (!bounds) {
      throw new Error('camera unavailable without active game module');
    }
    if (this.cameraSpec.mode === 'follow-local') {
      const desired = this.desiredCameraTarget();
      if (desired) {
        this.cameraFollowPos = stepCameraFollow(this.cameraFollowPos, desired, dtSeconds, this.cameraSpec.followDamping ?? 0);
      }
      return createCameraState(bounds, width, height, this.cameraFollowPos ?? desired, this.cameraZoom, this.cameraSpec);
    }
    return createCameraState(bounds, width, height, this.cameraTarget(), this.cameraZoom, this.cameraSpec);
  }

  private desiredCameraTarget(): Vec2 | undefined {
    const player = this.snapshot?.players.find((candidate) => candidate.playerId === this.localPlayerId && candidate.alive)
      ?? this.snapshot?.players.find(candidate => candidate.alive);
    if (!player) {
      return this.cameraFollowPos;
    }
    const lookAhead = this.cameraSpec.lookAheadMeters ?? 0;
    if (lookAhead <= 0) {
      return { x: player.x, y: player.y };
    }
    const velocityMag = Math.hypot(player.vx, player.vy);
    const direction = velocityMag > 0.25 ? { x: player.vx, y: player.vy } : { x: player.aimDx, y: player.aimDy };
    return computeLookAheadTarget(player, direction, lookAhead);
  }

  private cameraTarget(): Vec2 | undefined {
    return this.snapshot?.players.find((player) => player.playerId === this.localPlayerId && player.alive);
  }

  private drawCentered(text: string): void {
    this.ctx.font = '16px ui-sans-serif, system-ui';
    this.ctx.fillStyle = '#b9b4a8';
    this.ctx.textAlign = 'center';
    this.ctx.fillText(text, this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
  }
}
