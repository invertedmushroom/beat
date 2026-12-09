import type { EngineSnapshot } from '../engine/protocol';
import type { GameClientModule, GameRenderOptions, GameSpeechBubble, GameSpeechTone } from '../games/types';
import {
  createCameraState,
  stepFollowCamera,
  viewportToWorld,
  worldToViewport,
  type CameraState,
  type GameCameraSpec,
  type Vec2,
  type WorldBounds,
} from './camera';
import { drawSpeechBubbles } from './speechBubbles';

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
  private tapTarget?: Vec2;
  private rejectedTap?: { point: Vec2; untilMs: number };
  private pointerNorm?: Vec2;
  private predictionGhost?: { playerId: string; x: number; y: number };
  private chatBubbles: Array<{
    id: string;
    speakerId: string;
    speakerName: string;
    text: string;
    tone: GameSpeechTone;
    expiresAtMs: number;
  }> = [];

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      throw new Error('2d canvas unavailable');
    }
    this.ctx = context;
    this.resize();
    window.addEventListener('resize', this.resize);
    this.canvas.addEventListener?.('pointermove', this.onPointerMove);
    this.canvas.addEventListener?.('pointerleave', this.onPointerLeave);
  }

  get activeGame(): GameClientModule | undefined {
    return this.gameModule;
  }

  /** Attach a pluggable GameClientModule (sets active renderer, bounds, and default camera spec). */
  setGameModule(module: GameClientModule | undefined): void {
    this.setTapTarget(undefined);
    this.pendingHoldMs = 0;
    this.holdFrameUntil = 0;
    this.gameModule = module;
    this.cameraSpec = module ? { ...module.camera } : { mode: 'fit-world' };
    this.cameraFollowPos = undefined;
    this.lastDrawAtMs = undefined;
    if (!module) {
      this.snapshot = undefined;
      this.predictionGhost = undefined;
    }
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

  setTapTarget(target: Vec2 | undefined): void {
    this.tapTarget = target;
    this.rejectedTap = undefined;
  }

  flashRejectedTap(point: Vec2): void {
    this.tapTarget = undefined;
    this.rejectedTap = { point, untilMs: performance.now() + 400 };
  }

  /**
   * Float an in-world speech bubble above a chatting player (identified by peerId or playerId).
   * Replaces any prior active bubble from the same speaker so rapid messages stay tidy.
   */
  pushChatBubble(input: {
    id: string;
    speakerId: string;
    speakerName: string;
    text: string;
    tone?: GameSpeechTone;
    durationMs?: number;
  }): void {
    const durationMs = input.durationMs ?? (input.tone === 'quick' ? 2_800 : 4_200);
    const expiresAtMs = performance.now() + durationMs;
    this.chatBubbles = this.chatBubbles.filter((b) => b.speakerId !== input.speakerId && b.id !== input.id);
    this.chatBubbles.push({
      id: input.id,
      speakerId: input.speakerId,
      speakerName: input.speakerName,
      text: input.text,
      tone: input.tone ?? 'player',
      expiresAtMs,
    });
  }

  clearChatBubbles(): void {
    this.chatBubbles = [];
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
    const pickRadius = this.gameModule.pickRadius ?? 0.7;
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
    this.canvas.removeEventListener?.('pointermove', this.onPointerMove);
    this.canvas.removeEventListener?.('pointerleave', this.onPointerLeave);
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.pointerType !== 'mouse') return;
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    this.pointerNorm = {
      x: Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1)),
      y: Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1)),
    };
  };

  private readonly onPointerLeave = (): void => {
    this.pointerNorm = undefined;
  };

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

    const renderOptions: GameRenderOptions = {
      localPlayerId: this.localPlayerId,
      aimGhost: this.aimGhost,
      predictionGhost: this.predictionGhost,
      renderTick: this.renderTickProvider?.(),
      visualTick: this.visualTickProvider?.(),
    };
    this.gameModule.render(this.ctx, camera, this.snapshot, renderOptions);
    this.drawTapMarker(camera, nowMs);
    if (this.snapshot) {
      this.drawActiveSpeechBubbles(camera, this.snapshot, renderOptions, nowMs);
    }

    this.ctx.font = '12px ui-monospace, monospace';
    this.ctx.textAlign = 'left';
    this.ctx.fillStyle = '#b9b4a8';
    this.ctx.fillText(`tick ${this.snapshot?.tick ?? 0}`, 16, height - 18);
  }

  private drawTapMarker(camera: CameraState, nowMs: number): void {
    if (this.tapTarget) {
      const p = worldToViewport(camera, this.tapTarget.x, this.tapTarget.y);
      const pulse = 0.85 + 0.15 * Math.sin(nowMs * 0.012);
      const r = Math.max(8, camera.scale * 0.32 * pulse);
      this.ctx.save();
      this.ctx.strokeStyle = 'rgba(158, 243, 206, 0.85)';
      this.ctx.lineWidth = 2;
      this.ctx.beginPath();
      this.ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      this.ctx.stroke();
      this.ctx.fillStyle = 'rgba(158, 243, 206, 0.5)';
      this.ctx.beginPath();
      this.ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
      this.ctx.fill();
      this.ctx.restore();
    }

    if (!this.rejectedTap) return;
    const remaining = this.rejectedTap.untilMs - nowMs;
    if (remaining <= 0) {
      this.rejectedTap = undefined;
      return;
    }
    const { point } = this.rejectedTap;
    const p = worldToViewport(camera, point.x, point.y);
    this.ctx.save();
    this.ctx.globalAlpha = Math.min(1, remaining / 150);
    this.ctx.strokeStyle = '#ff827a';
    this.ctx.lineWidth = 3;
    this.ctx.beginPath();
    this.ctx.moveTo(p.x - 6, p.y - 6);
    this.ctx.lineTo(p.x + 6, p.y + 6);
    this.ctx.moveTo(p.x + 6, p.y - 6);
    this.ctx.lineTo(p.x - 6, p.y + 6);
    this.ctx.stroke();
    this.ctx.restore();
  }

  private worldBounds(): WorldBounds | undefined {
    const scene = this.snapshot && this.gameModule?.sceneForSnapshot?.(this.snapshot);
    if (scene?.id !== this.sceneId) {
      this.cameraFollowPos = undefined;
      this.sceneId = scene?.id;
    }
    return scene?.worldBounds ?? this.gameModule?.worldBounds;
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
    const target = this.cameraSpec.mode === 'follow-local'
      ? (this.cameraFollowPos ?? this.followTargetAnchor(bounds, width, height))
      : this.cameraTarget();
    return createCameraState(bounds, width, height, target, this.cameraZoom, this.cameraSpec);
  }

  private cameraForFrame(width: number, height: number, dtSeconds: number): CameraState {
    const bounds = this.worldBounds();
    if (!bounds) {
      throw new Error('camera unavailable without active game module');
    }
    if (this.cameraSpec.mode === 'follow-local') {
      const player = this.followedPlayer();
      if (player) {
        const probe = createCameraState(bounds, width, height, this.cameraFollowPos ?? player, this.cameraZoom, this.cameraSpec);
        const visibleWidth = width / probe.scale;
        this.cameraFollowPos = stepFollowCamera(
          this.cameraFollowPos,
          player,
          visibleWidth,
          dtSeconds,
          this.cameraSpec,
          this.pointerNorm,
        );
      }
      return createCameraState(bounds, width, height, this.cameraFollowPos ?? player, this.cameraZoom, this.cameraSpec);
    }
    return createCameraState(bounds, width, height, this.cameraTarget(), this.cameraZoom, this.cameraSpec);
  }

  private followTargetAnchor(bounds: WorldBounds, width: number, height: number): Vec2 | undefined {
    const player = this.followedPlayer();
    if (!player) return this.cameraFollowPos;
    const probe = createCameraState(bounds, width, height, player, this.cameraZoom, this.cameraSpec);
    return stepFollowCamera(undefined, player, width / probe.scale, 0, this.cameraSpec, this.pointerNorm);
  }

  private followedPlayer() {
    return this.snapshot?.players.find((candidate) => candidate.playerId === this.localPlayerId && candidate.alive)
      ?? this.snapshot?.players.find(candidate => candidate.alive);
  }

  private cameraTarget(): Vec2 | undefined {
    return this.snapshot?.players.find((player) => player.playerId === this.localPlayerId && player.alive);
  }

  private drawActiveSpeechBubbles(
    camera: CameraState,
    snapshot: EngineSnapshot,
    renderOptions: GameRenderOptions,
    nowMs: number,
  ): void {
    const active: GameSpeechBubble[] = [];
    const scripted = this.gameModule?.speechBubblesForSnapshot?.(snapshot, renderOptions);
    if (scripted?.length) {
      for (const bubble of scripted) active.push(bubble);
    }
    if (this.chatBubbles.length) {
      this.chatBubbles = this.chatBubbles.filter((b) => b.expiresAtMs > nowMs);
      for (const b of this.chatBubbles) {
        const remaining = b.expiresAtMs - nowMs;
        const alpha = remaining < 450 ? Math.max(0, remaining / 450) : 1;
        active.push({
          id: b.id,
          speakerId: b.speakerId,
          speakerName: b.speakerName,
          text: b.text,
          tone: b.tone,
          alpha,
        });
      }
    }
    if (!active.length) return;
    drawSpeechBubbles(this.ctx, camera, active, (bubble) => {
      if (bubble.speakerId) {
        const custom = this.gameModule?.resolveActorAnchor?.(bubble.speakerId, snapshot, renderOptions);
        if (custom) return custom;
        const player = snapshot.players.find(
          (p) => p.playerId === bubble.speakerId || p.peerId === bubble.speakerId,
        );
        if (player) return { x: player.x, y: player.y - 0.95 };
      }
      return bubble.worldPos;
    });
  }

  private drawCentered(text: string): void {
    this.ctx.font = '16px ui-sans-serif, system-ui';
    this.ctx.fillStyle = '#b9b4a8';
    this.ctx.textAlign = 'center';
    this.ctx.fillText(text, this.canvas.clientWidth / 2, this.canvas.clientHeight / 2);
  }
}
