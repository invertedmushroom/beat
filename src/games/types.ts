import type RAPIER from '@dimforge/rapier2d-compat';
import type { SeededRng } from '../engine/prng';
import type { EngineCheckpoint, EngineSnapshot, PlayerInput, PlayerSnapshot, PlayerSpawn, Ruleset } from '../engine/protocol';
import type { CameraState, GameCameraSpec, Vec2, WorldBounds } from '../render/camera';

export type { CameraState, GameCameraSpec, SeededRng, WorldBounds };

export interface GameRapierContactEvent {
  readonly handleA: number;
  readonly handleB: number;
  readonly started: boolean;
  readonly sensor: boolean;
}

export interface GameRapierContactForceEvent {
  readonly handleA: number;
  readonly handleB: number;
  readonly totalForceMagnitude: number;
}

export interface GameRapierEvents {
  readonly contacts: ReadonlyArray<GameRapierContactEvent>;
  readonly contactForces: ReadonlyArray<GameRapierContactForceEvent>;
}

export interface ColliderRegistry<TMeta = unknown> {
  register(handle: number, meta: TMeta): void;
  get(handle: number): TMeta | undefined;
  unregister(handle: number): void;
  clear(): void;
}

/** Replicated per-actor presentation state (no frame indices on the wire). */
export interface ActorAnimState {
  /** Base locomotion or one-shot semantic clip name (e.g. 'idle', 'run', 'jump', 'fall', 'attack'). */
  clip: string;
  /** Simulation tick when `clip` started; client computes frame index from `snapshot.tick - startTick`. */
  startTick: number;
  flipX?: boolean;
}

/** Monotonic short-lived semantic events driving client SFX, particles, overlays, and shader pulses. */
export interface GamePresentationEvent {
  id: number;
  tick: number;
  kind: string;
  x: number;
  y: number;
  actorId?: string;
  color?: string;
  scale?: number;
}

/** Validated match setup sent once on join (welcome), retained for checkpoints, and stored in .beat metadata. */
export interface GameSetup<TConfig = unknown> {
  readonly gameId: string;
  readonly version: number;
  readonly config: TConfig;
}

/** Shared client/worker metadata and config validation (must NEVER statically import Rapier WASM). */
export interface GameDescriptor<TConfig = unknown> {
  readonly id: string;
  readonly name: string;
  readonly version: number;
  readonly tickRate: number;
  readonly maxPlayers: number;
  readonly worldBounds: WorldBounds;
  readonly camera: GameCameraSpec;
  createDefaultConfig(): TConfig;
  validateConfig(raw: unknown): TConfig;
  resolveWorldBounds(config: TConfig): WorldBounds;
  resolveTickRate?(config: TConfig): number;
  resolveMaxPlayers?(config: TConfig): number;
}

export interface GameInitContext<TConfig = unknown> {
  readonly rapier: typeof RAPIER;
  readonly world: RAPIER.World;
  readonly eventQueue: RAPIER.EventQueue;
  readonly colliders: ColliderRegistry;
  readonly rng: SeededRng;
  readonly config: TConfig;
  readonly tickRate: number;
}

export interface GameStepContext<TState = unknown> {
  readonly tick: number;
  readonly dt: number;
  readonly world: RAPIER.World;
  readonly colliders: ColliderRegistry;
  readonly rng: SeededRng;
  readonly state: TState;
}

export interface GameReadContext<TState = unknown> {
  readonly tick: number;
  readonly nowMs: number;
  readonly rng: SeededRng;
  readonly state: TState;
}

/** Worker-side authoritative game module. */
export interface GameModule<TState = unknown, TConfig = Record<string, unknown>> extends GameDescriptor<TConfig> {
  init(ctx: GameInitContext<TConfig>): TState;
  onPlayerJoin(ctx: GameStepContext<TState>, spawn: PlayerSpawn): void;
  onPlayerLeave(ctx: GameStepContext<TState>, playerId: string): void;
  step(ctx: GameStepContext<TState>, inputs: ReadonlyMap<string, PlayerInput>, events: GameRapierEvents): void;
  readSnapshot(ctx: GameReadContext<TState>): EngineSnapshot;
  checkpointFromSnapshot(snapshot: EngineSnapshot, config: TConfig): EngineCheckpoint;
  restoreCheckpoint(ctx: GameInitContext<TConfig>, checkpoint: EngineCheckpoint, localPlayerId?: string): TState;
}

export interface GameRenderOptions {
  readonly localPlayerId?: string;
  readonly ruleset?: Ruleset;
  readonly aimGhost?: Vec2;
  readonly predictionGhost?: { readonly playerId: string; readonly x: number; readonly y: number };
}

/** Optional per-game client movement/physics predictor consumed by SnapshotSmoother. */
export interface ClientPredictor {
  predictLocalPlayer?(
    authoritative: PlayerSnapshot,
    pendingInputs: readonly PlayerInput[],
    dtSeconds: number,
  ): Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy' | 'aimDx' | 'aimDy' | 'facingDx' | 'facingDy'>;
  predictRemotePlayer?(
    player: PlayerSnapshot,
    extrapolateSeconds: number,
  ): Pick<PlayerSnapshot, 'x' | 'y' | 'vx' | 'vy'>;
  destroy(): void;
}

/** Client-side game presentation module (must NEVER statically import Rapier WASM). */
export interface GameClientModule {
  readonly id: string;
  readonly version: number;
  readonly camera: GameCameraSpec;
  readonly worldBounds: WorldBounds;
  readonly pickRadius?: number;
  render(ctx: CanvasRenderingContext2D, camera: CameraState, snapshot: EngineSnapshot | undefined, options: GameRenderOptions): void;
  createClientPredictor?(): Promise<ClientPredictor>;
}
